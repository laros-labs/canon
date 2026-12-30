import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { checkProgram, parse, parseCanonConfig, type CheckedFileInput, type SourceFileInput } from '../src/core/index.ts';
import {
  analyzePythonBoundaries,
  analyzePythonCodeSurface,
  analyzePythonHygiene,
  analyzePythonReuse,
} from '../src/targets/python/analyzer.ts';
import { resolvePythonBin } from './helpers/runtime-env.ts';

const PY_BIN = resolvePythonBin();
const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function makeWorkspace(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'canon-w2-py-'));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

function loadProgram(specs: Record<string, string>) {
  const inputs: CheckedFileInput[] = Object.entries(specs).map(([file, source]) => {
    const p = parse(source, file, { checkFileName: false });
    expect(p.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    expect(p.ast).not.toBeNull();
    return { file, ast: p.ast! };
  });
  const checked = checkProgram(inputs);
  expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  return checked.program;
}

function parseCfg(toml: string) {
  return parseCanonConfig(`${toml}\n[targets.python]\npython = ${JSON.stringify(PY_BIN)}\n`);
}

function toSourceFiles(map: Record<string, string>): SourceFileInput[] {
  return Object.entries(map).map(([path, content]) => ({ path, content }));
}

function sha256(text: string): string {
  return createHash('sha256').update(text.replaceAll('\r\n', '\n'), 'utf8').digest('hex');
}

describe('Wave 2: Python [boundaries] parity', () => {
  test('shared_areas allows non-shared -> shared (E504) while blocking shared -> non-shared and peer -> peer', () => {
    const specs = {
      'specs/shared.canon': `canon 1.0\narea shared\n  owns code "src/shared/"\n`,
      'specs/billing.canon': `canon 1.0\narea billing\n  owns code "src/billing/"\n`,
      'specs/orders.canon': `canon 1.0\narea orders\n  owns code "src/orders/"\n`,
    };
    const pyFiles = {
      'src/shared/ids.py': `from src.orders.repo import get_order\n\ndef new_id() -> str:\n    return "id"\n`,
      'src/billing/svc.py': `from src.shared.ids import new_id\nfrom src.orders.repo import get_order\n`,
      'src/orders/repo.py': `from src.shared.ids import new_id\n\ndef get_order() -> int:\n    return 1\n`,
    };
    const ws = makeWorkspace({ ...specs, ...pyFiles });
    const cfg = parseCfg(`[project]\ntarget = "python"\n[boundaries]\nshared_areas = ["shared"]\n`);
    const diags = analyzePythonBoundaries({ program: loadProgram(specs), config: cfg, workspaceRoot: ws, files: toSourceFiles(pyFiles) });
    const e504 = diags.filter(d => d.code === 'E504');
    // billing -> shared and orders -> shared are allowed; billing -> orders and shared -> orders are blocked
    expect(e504.map(d => d.file).sort()).toEqual(['src/billing/svc.py', 'src/shared/ids.py']);
  });

  test('only_in (E512) and banned_calls (E513) honor except, glob folders, and first-class banned callable references', () => {
    const specs = { 'specs/app.canon': `canon 1.0\narea app\n  owns code "src/"\n` };
    const pyFiles = {
      'src/a/clients/ok.py': `import httpx\n`,
      'src/a/clients/excluded.py': `import httpx\n`,
      'src/a/ops/bad.py': `import os\n\ndef run(xs):\n    return list(map(os.system, xs))\n`,
      'src/a/ops/allowed_exec.py': `import os\n\ndef run(xs):\n    return list(map(os.system, xs))\n`,
    };
    const ws = makeWorkspace({ ...specs, ...pyFiles });
    const cfg = parseCfg(`[project]
target = "python"
[boundaries]
only_in = [{ packages = ["httpx"], folders = ["src/**/clients/*.py"], except = ["src/a/clients/excluded.py"] }]
banned_calls = [{ folders = ["src/**/ops/*.py"], patterns = ["os.system"], except = ["src/a/ops/allowed_exec.py"] }]
`);
    const diags = analyzePythonBoundaries({ program: loadProgram(specs), config: cfg, workspaceRoot: ws, files: toSourceFiles(pyFiles) });
    expect(diags.filter(d => d.code === 'E512').map(d => d.file)).toEqual(['src/a/clients/excluded.py']);
    expect(diags.filter(d => d.code === 'E513').map(d => d.file)).toEqual(['src/a/ops/bad.py']);
  });

  test('require_owned (E519), test_location_strict (E521), forbid_imports and allow_imports.allow_dynamic (E522)', () => {
    const specs = { 'specs/core.canon': `canon 1.0\narea core\n  owns code "src/core/"\n` };
    const genCode = `def generated() -> int:\n    return 1\n`;
    const lockedCode = `def locked() -> int:\n    return 2\n`;
    const pyFiles = {
      'src/core/ok.py': `import importlib\n\ndef dyn(name: str):\n    return importlib.import_module(name)\n`,
      'src/core/forbid_hit.py': `import requests\nfrom src.secret.vault import key\n`,
      'src/core/forbid_except.py': `import requests\n`,
      'src/core/test_misplaced.py': `def test_x():\n    assert True\n`,
      'src/core/uses_pytest.py': `import pytest\n`,
      'src/orphan.py': `x = 1\n`,
      'src/gen_py/models.py': genCode,
      'src/locked_file.py': lockedCode,
      'src/secret/vault.py': `key = "k"\n`,
      'tests/test_ok.py': `import pytest\n`,
    };
    const lockJson = JSON.stringify({ version: 1, targets: { python: { 'src/locked_file.py': sha256(lockedCode) } } });
    const ws = makeWorkspace({ ...specs, ...pyFiles, 'canon.lock.json': lockJson });
    const cfg = parseCfg(`[project]
target = "python"
[codegen.python]
out_dir = "src/gen_py"
[hygiene]
test_patterns = ["tests/**"]
[boundaries]
require_owned = ["src/"]
test_location_strict = true
forbid_imports = [{ folders = ["src/core/"], packages = ["requests"], targets = ["src/secret/"], except = ["src/core/forbid_except.py"] }]
allow_imports = [{ folders = ["src/core/ok.py"], local_only = false, allow_packages = ["importlib"], allow_dynamic = false }]
`);
    const diags = analyzePythonBoundaries({ program: loadProgram(specs), config: cfg, workspaceRoot: ws, files: toSourceFiles(pyFiles) });
    // E519: src/orphan.py and src/secret/vault.py are unowned; src/gen_py/models.py and src/locked_file.py are exempt
    const e519Files = diags
      .filter(d => d.code === 'E519')
      .map(d => d.file)
      .sort();
    expect(e519Files).toEqual(['src/orphan.py', 'src/secret/vault.py']);
    // E521: misplaced test filename and test framework import outside tests/**
    const e521Files = diags
      .filter(d => d.code === 'E521')
      .map(d => d.file)
      .sort();
    expect(e521Files).toEqual(['src/core/test_misplaced.py', 'src/core/uses_pytest.py']);
    // E522: forbid_imports (requests + src/secret/) + allow_imports.allow_dynamic=false (importlib.import_module)
    const e522Files = diags
      .filter(d => d.code === 'E522')
      .map(d => d.file)
      .sort();
    expect(e522Files).toEqual(['src/core/forbid_hit.py', 'src/core/forbid_hit.py', 'src/core/ok.py']);
  });

  test('owns enum (E505) flags partial if x == Status.ACTIVE and single Status.ACTIVE / aliased references', () => {
    const specs = {
      'specs/orders.canon': `canon 1.0\narea orders\n  owns code "src/orders/"\n  owns enum Status\n  binds schema Status = "../src/orders/model.py"::Status\n\nenum Status = active | closed | archived\n`,
      'specs/ui.canon': `canon 1.0\narea ui\n  owns code "src/ui/"\n  imports code orders\n`,
    };
    const pyFiles = {
      'src/orders/model.py': `from enum import Enum\n\nclass Status(Enum):\n    ACTIVE = "active"\n    CLOSED = "closed"\n    ARCHIVED = "archived"\n\ndef ok_own(x):\n    return x == Status.ACTIVE\n`,
      'src/ui/partial.py': `from src.orders.model import Status\n\ndef check(x):\n    if x == Status.ACTIVE:\n        return 1\n    return 0\n`,
      'src/ui/single_ref.py': `from src.orders.model import Status as S\n\nDEFAULT = S.CLOSED\n`,
      'src/ui/allowed.py': `from src.orders.model import Status\n\nOK = Status.ACTIVE\n`,
    };
    const ws = makeWorkspace({ ...specs, ...pyFiles });
    const cfg = parseCfg(`[project]
target = "python"
[boundaries]
enum_branch_allow = [{ enum = "Status", folders = ["src/ui/allowed.py"] }]
`);
    const diags = analyzePythonBoundaries({ program: loadProgram(specs), config: cfg, workspaceRoot: ws, files: toSourceFiles(pyFiles) });
    expect(
      diags
        .filter(d => d.code === 'E505')
        .map(d => d.file)
        .sort(),
    ).toEqual(['src/ui/partial.py', 'src/ui/single_ref.py']);
  });
});

describe('Wave 2: Python binds fn / binds adapter / binds schema', () => {
  test('binds fn excludes kwonlyargs from mx, fails required kwonlyargs, and accepts callable ClassDef', () => {
    const specs = {
      'specs/fn.canon': `canon 1.0
area fn_area
  binds fn ok_kw(a: Int) -> Int = "../src/fns.py"::ok_kw
  binds fn bad_kw_mx(a: Int, b: Int) -> Int = "../src/fns.py"::ok_kw
  binds fn bad_req_kw(a: Int) -> Int = "../src/fns.py"::req_kw
  binds fn ok_cls(a: Int, b: Int) -> Int = "../src/fns.py"::PairCls
  binds fn bad_cls(a: Int) -> Int = "../src/fns.py"::PairCls
  binds fn ok_new(a: Int) -> Int = "../src/fns.py"::NewCls
`,
    };
    const pyFiles = {
      'src/fns.py': `def ok_kw(a: int, *, flag: bool = False) -> int:\n    return a\n\ndef req_kw(a: int, *, must_pass: bool) -> int:\n    return a\n\nclass PairCls:\n    def __init__(self, a: int, b: int):\n        self.a = a\n        self.b = b\n\nclass NewCls:\n    def __new__(cls, a: int):\n        return a\n`,
    };
    const ws = makeWorkspace({ ...specs, ...pyFiles });
    const cfg = parseCfg(`[project]\ntarget = "python"\n`);
    const diags = analyzePythonBoundaries({ program: loadProgram(specs), config: cfg, workspaceRoot: ws, files: toSourceFiles(pyFiles) });
    const e502Msgs = diags.filter(d => d.code === 'E502').map(d => d.message);
    expect(e502Msgs.length).toBe(3);
    expect(e502Msgs.some(m => m.includes('bad_kw_mx'))).toBe(true);
    expect(e502Msgs.some(m => m.includes('bad_req_kw'))).toBe(true);
    expect(e502Msgs.some(m => m.includes('bad_cls'))).toBe(true);
  });

  test('binds adapter checks init/step (E502), targeted [any on ...] laws (E510), instance assignments, and inherited base methods', () => {
    const specs = {
      'specs/ad.canon': `canon 1.0
area ad_area
  binds adapter good_inst = "../src/ad.py"::GOOD_ADAPTER
  binds adapter no_step = "../src/ad.py"::NoStepAdapter
  binds adapter no_hyd = "../src/ad.py"::NoHydAdapter

entity Counter bound 2 {
  var n: Int
}

action mk() -> Counter
  because "create"
{
  let c = create Counter { n: 0 }
  return c
}

action bump(c: Counter)
  because "increment"
{
  c.n := c.n + 1
}

law non_neg_unscoped [any]
  because "Unscoped oracle law must not trigger E510 on reachability-only adapters."
{
  all(c in instances(Counter): c.n >= 0)
}

law non_neg [any on good_inst, no_step, no_hyd]
  because "non-negative"
{
  all(c in instances(Counter): c.n >= 0)
}
`,
    };
    const pyFiles = {
      'src/base_ad.py': `class BaseAdapter:\n    def init(self):\n        return {}\n    def step(self, action, args):\n        return None\n    def hydrate(self, st):\n        return None\n    def project(self):\n        return {}\n`,
      'src/ad.py': `from src.base_ad import BaseAdapter\n\nclass GoodSub(BaseAdapter):\n    pass\n\nGOOD_ADAPTER = GoodSub()\n\nclass NoStepAdapter:\n    def init(self):\n        return {}\n    def hydrate(self, st):\n        return None\n    def project(self):\n        return {}\n\nclass NoHydAdapter:\n    def init(self):\n        return {}\n    def step(self, action, args):\n        return None\n`,
    };
    const ws = makeWorkspace({ ...specs, ...pyFiles });
    const cfg = parseCfg(`[project]\ntarget = "python"\n`);
    const diags = analyzePythonBoundaries({ program: loadProgram(specs), config: cfg, workspaceRoot: ws, files: toSourceFiles(pyFiles) });
    // GOOD_ADAPTER inherits init/step/hydrate/project across files -> zero errors
    expect(diags.some(d => d.message.includes('GOOD_ADAPTER'))).toBe(false);
    // NoStepAdapter missing step -> E502
    expect(diags.some(d => d.code === 'E502' && d.message.includes('NoStepAdapter') && d.message.includes('"step"'))).toBe(true);
    // NoHydAdapter missing hydrate & project on bare [any] law -> E510
    expect(diags.some(d => d.code === 'E510' && d.message.includes('NoHydAdapter') && d.message.includes('"hydrate"'))).toBe(true);
    expect(diags.some(d => d.code === 'E510' && d.message.includes('NoHydAdapter') && d.message.includes('"project"'))).toBe(true);
  });

  test('binds schema walks inherited fields, validates unions, and emits W503 on unrefined validators', () => {
    const specs = {
      'specs/sch.canon': `canon 1.0
area sch_area
  binds schema InheritedRec = "../src/models.py"::ChildModel
  binds schema InheritedTD = "../src/models.py"::ChildTD
  binds schema OkEvent = "../src/models.py"::OkEvent
  binds schema PrimEvent = "../src/models.py"::PRIM_EVENT
  binds schema EmptyEvent = "../src/models.py"::EmptyEvent
  binds schema UnrefinedRec = "../src/models.py"::UnrefinedWithVal
  binds schema RefinedRec = "../src/models.py"::RefinedWithVal

record InheritedRec {
  id: String
  amount: Int
}

record InheritedTD {
  id: String
  label: String
}

type OkEvent = created(String) | cancelled(String)
type PrimEvent = a(Int) | b(Int)
type EmptyEvent = a(Int) | b(Int)

type PosInt = Int where self > 0

record UnrefinedRec {
  amount: Int
}

record RefinedRec {
  amount: PosInt
}
`,
    };
    const pyFiles = {
      'src/base_models.py': `from typing import TypedDict\nfrom pydantic import BaseModel\n\nclass BaseRec(BaseModel):\n    id: str\n\nclass BaseTD(TypedDict):\n    id: str\n`,
      'src/models.py': `from typing import Annotated, Literal, Union\nfrom pydantic import BaseModel, Field, field_validator, model_validator\nfrom src.base_models import BaseRec, BaseTD\n\nclass ChildModel(BaseRec):\n    amount: int\n\nclass ChildTD(BaseTD):\n    label: str\n\nclass CreatedEvt(BaseModel):\n    kind: Literal["created"] = "created"\n    id: str\n\nclass CancelledEvt(BaseModel):\n    kind: Literal["cancelled"] = "cancelled"\n    reason: str\n\nOkEvent = Annotated[Union[CreatedEvt, CancelledEvt], Field(discriminator="kind")]\nPRIM_EVENT = 123\n\nclass EmptyEvent:\n    pass\n\nclass UnrefinedWithVal(BaseModel):\n    amount: int\n    @field_validator("amount")\n    @classmethod\n    def check_amt(cls, v):\n        return v\n\nclass RefinedWithVal(BaseModel):\n    amount: int\n    @field_validator("amount")\n    @classmethod\n    def check_pos(cls, v):\n        return v\n`,
    };
    const ws = makeWorkspace({ ...specs, ...pyFiles });
    const cfg = parseCfg(`[project]\ntarget = "python"\n`);
    const diags = analyzePythonBoundaries({ program: loadProgram(specs), config: cfg, workspaceRoot: ws, files: toSourceFiles(pyFiles) });
    expect(diags.some(d => d.message.includes('ChildModel'))).toBe(false);
    expect(diags.some(d => d.message.includes('ChildTD'))).toBe(false);
    expect(diags.some(d => d.message.includes('OkEvent'))).toBe(false);
    expect(diags.some(d => d.code === 'E502' && d.message.includes('PRIM_EVENT'))).toBe(true);
    expect(diags.some(d => d.code === 'E502' && d.message.includes('EmptyEvent'))).toBe(true);
    expect(diags.some(d => d.code === 'W503' && d.severity === 'warning' && d.message.includes('UnrefinedRec'))).toBe(true);
    expect(diags.some(d => d.code === 'W503' && d.message.includes('RefinedRec'))).toBe(false);
  });
});

describe('Wave 2: Python canon.lock.json, cwd, and must_reuse', () => {
  test('exempts locked canon.lock.json and [codegen.python].out_dir in hygiene, code_surface, and reuse; uses ctx.workspaceRoot', () => {
    const specs = { 'specs/app.canon': `canon 1.0\narea app\n  owns code "src/"\n` };
    const bigBody =
      `def dup_fn(a: int, b: int) -> int:\n    x = a + b\n    y = x * 2\n    if y > 10:\n        return y - 1\n    return y + 1\n\n` +
      'z = 1\n'.repeat(15);
    const pyFiles = { 'src/gen_py/models.py': bigBody, 'src/locked.py': bigBody, 'src/hand.py': bigBody };
    const lockJson = JSON.stringify({ version: 1, targets: { python: { 'src/locked.py': sha256(bigBody) } } });
    const ws = makeWorkspace({ ...specs, ...pyFiles, 'canon.lock.json': lockJson });
    const cfg = parseCfg(`[project]
target = "python"
[codegen.python]
out_dir = "src/gen_py"
[hygiene]
max_code_lines = 10
[hygiene.clones]
min_nodes = 15
`);
    const prog = loadProgram(specs);

    const hyg = analyzePythonHygiene({ program: prog, config: cfg, workspaceRoot: ws, files: toSourceFiles(pyFiles) });
    // Only src/hand.py should trigger W514; gen_py and locked.py are exempt (so no W515 clone either)
    expect(hyg.filter(d => d.code === 'W514').map(d => d.file)).toEqual(['src/hand.py']);
    expect(hyg.filter(d => d.code === 'W515')).toEqual([]);

    const surf = analyzePythonCodeSurface({
      program: prog,
      config: cfg,
      workspaceRoot: ws,
      baseRef: 'HEAD',
      changedFiles: Object.entries(pyFiles).map(([path, headContent]) => ({ path, headContent })),
      workspaceFiles: toSourceFiles(pyFiles),
    });
    expect(surf.newExports.every(e => e.startsWith('src/hand.py::'))).toBe(true);

    const reuse = analyzePythonReuse({
      program: prog,
      baseProgram: prog,
      config: cfg,
      workspaceRoot: ws,
      files: toSourceFiles(pyFiles),
      changedFiles: Object.entries(pyFiles).map(([path, headContent]) => ({ path, headContent })),
      domainTypeNames: [],
      mustReuseRefs: [],
      forbidReimplementation: true,
    });
    expect(reuse.diagnostics.filter(d => d.code === 'E709')).toEqual([]);
  });

  test('check_must_reuse requires an actual ast.Call to an imported binding from the bound module', () => {
    const specs = {
      'specs/tax.canon': `canon 1.0
area tax
  owns code "src/tax/"
  binds fn compute_tax(amount: Int) -> Int = "../src/tax/calc.py"::compute_tax
`,
    };
    const prog = loadProgram(specs);
    const cfg = parseCfg(`[project]\ntarget = "python"\n`);
    const baseFiles = { 'src/tax/calc.py': `def compute_tax(amount: int) -> int:\n    return amount // 10\n` };
    const ws = makeWorkspace({ ...specs, ...baseFiles });

    const runReuse = (code: string) =>
      analyzePythonReuse({
        program: prog,
        baseProgram: prog,
        config: cfg,
        workspaceRoot: ws,
        files: toSourceFiles({ ...baseFiles, 'src/tax/use.py': code }),
        changedFiles: [{ path: 'src/tax/use.py', headContent: code }],
        domainTypeNames: [],
        mustReuseRefs: [{ area: 'tax', symbol: 'compute_tax' }],
        forbidReimplementation: false,
      }).satisfiedMustReuseKeys;

    // Rejected: attribute read without call, unrelated object call, wrong module import, non-call reference
    expect(runReuse(`def f(dummy):\n    return dummy.compute_tax\n`)).toEqual([]);
    expect(runReuse(`def f(dummy):\n    return dummy.compute_tax(100)\n`)).toEqual([]);
    expect(runReuse(`from other.mod import compute_tax\ndef f():\n    return compute_tax(100)\n`)).toEqual([]);
    expect(runReuse(`from src.tax.calc import compute_tax\nREF = compute_tax\n`)).toEqual([]);

    // Accepted: actual ast.Call via from-import, alias, relative import, or module import
    expect(runReuse(`from src.tax.calc import compute_tax\ndef f():\n    return compute_tax(100)\n`)).toEqual(['tax::compute_tax']);
    expect(runReuse(`from .calc import compute_tax as ct\ndef f():\n    return ct(100)\n`)).toEqual(['tax::compute_tax']);
    expect(runReuse(`import src.tax.calc as tc\ndef f():\n    return tc.compute_tax(100)\n`)).toEqual(['tax::compute_tax']);
  });
});
