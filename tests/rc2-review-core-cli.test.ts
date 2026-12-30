import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  checkProgram,
  DEFAULT_CANON_CONFIG,
  parse,
  parseCanonConfig,
  type AreaEnv,
  type CanonValue,
  type ProgramEnv,
} from '../src/core/index.ts';
import { isPureBarrelSource } from '../src/core/coverage-format.ts';
import { defaultPlaceholderValue } from '../src/core/eval/enumerate.ts';
import { evalIrExpr, type StateReaderHooks } from '../src/core/evaluator.ts';
import { formatExternTargetType, type ExternTypeTable } from '../src/core/glue/contracts.ts';
import { resolveExternTsCodecTable } from '../src/core/glue/extern-types.ts';
import { checkSpecIslandsHygiene } from '../src/core/hygiene/spec-islands.ts';
import { getOrLowerArea } from '../src/core/ir/lower.ts';
import { createRuntimeInitialState } from '../src/core/runtime/state.ts';
import { verifyWorkflowCrashStop } from '../src/core/workflow/interleave.ts';
import { createMarkdownPolicy } from '../src/targets/markdown/emitter.ts';
import { parseCanonAreaHeaderName } from '../src/cli/workspace-dispatch.ts';

const REPO_ROOT = resolve(import.meta.dir, '..');
const BIN = join(REPO_ROOT, 'src/cli/bin.ts');
const TEMP_DIRS: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

function writeFiles(root: string, files: Readonly<Record<string, string>>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
}

function checkSpecs(files: Readonly<Record<string, string>>) {
  const specs = Object.entries(files).map(([file, src]) => {
    const p = parse(src, file);
    expect(p.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    return { file, ast: p.ast! };
  });
  return checkProgram(specs);
}

afterEach(() => {
  while (TEMP_DIRS.length > 0) rmSync(TEMP_DIRS.pop()!, { recursive: true, force: true });
});

describe('Review #110 Core/CLI/Markdown fixes (9 items)', () => {
  test('#110-2: defaultPlaceholderValue handles refined_alias before unwrapType', () => {
    const checked = checkSpecs({
      'specs/ref_alias.canon': `canon 1.0
area ref_alias

pub type PosInt = Int where self > 0
pub type EvenSmall = Int(min: 1, max: 10) where self mod 2 == 0
pub type PosEven = PosInt where self mod 2 == 0
`,
    });
    expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const area = checked.program.areas.get('ref_alias')!;

    const posVal = defaultPlaceholderValue(area.types.get('PosInt')!.semType, area, checked.program);
    expect(posVal).toEqual({ kind: 'int', value: 1n });

    const evenSmallVal = defaultPlaceholderValue(area.types.get('EvenSmall')!.semType, area, checked.program);
    expect(evenSmallVal).toEqual({ kind: 'int', value: 2n });

    const posEvenVal = defaultPlaceholderValue(area.types.get('PosEven')!.semType, area, checked.program);
    expect(posEvenVal).toEqual({ kind: 'int', value: 2n });
  });

  test('#110-7: evalIrViewProjection passes source entity area to readEntityField on cross-area entity views', () => {
    const checked = checkSpecs({
      'specs/accounts.canon': `canon 1.0
area accounts

pub entity Account {
  key id: String
  email: String
  secret_hash: String
}
`,
      'specs/portal.canon': `canon 1.0
area portal
reads accounts

pub view PublicAccount of accounts::Account for (is_admin: Bool)
  because "Projects public account fields."
{
  keep id
  redact email when is_admin
  drop secret_hash
}

pub rule read_public(a: accounts::Account, admin: Bool) -> PublicAccount
  because "Calls cross-area entity view."
  = PublicAccount(a, admin)
`,
    });
    expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const portalArea = checked.program.areas.get('portal')!;
    const portalIr = getOrLowerArea(portalArea, checked.program);
    const readPublic = portalIr.rulesByName.get('read_public')!;
    expect(readPublic.body.kind).toBe('expr');
    if (readPublic.body.kind !== 'expr') return;

    const readCalls: Array<{ field: string; areaName: string | undefined }> = [];
    const stateReader: StateReaderHooks = {
      readStateField: () => {
        throw new Error('unexpected state read');
      },
      readEntityField: (_handle, field, areaName) => {
        readCalls.push({ field, areaName });
        if (field === 'id') return { kind: 'string', value: 'acc_1' };
        if (field === 'email') return { kind: 'string', value: 'a@example.com' };
        return { kind: 'string', value: 'hash' };
      },
      instancesOf: () => [],
      isLive: () => true,
    };

    const env = new Map<string, CanonValue>([
      ['a', { kind: 'handle', entityKind: 'Account', id: 1 }],
      ['admin', { kind: 'bool', value: true }],
    ]);
    const res = evalIrExpr(readPublic.body.expr, env, portalIr, portalArea, checked.program, undefined, 0, stateReader);
    expect(res.kind).toBe('record');
    expect(readCalls.length).toBeGreaterThanOrEqual(2);
    expect(readCalls.every(c => c.areaName === 'accounts')).toBe(true);
  });

  test('#110-3: wf_match expands subset patterns, checks union payload catch-alls, emits E302 on primitive/tuple, and blocks stmtsAlwaysReturn when non-exhaustive', () => {
    // 1. Subset / subset-binder coverage over enum -> exhaustive, zero E302 / E832
    const subsetOk = checkSpecs({
      'specs/wf_sub.canon': `canon 1.0
area wf_sub

pub enum JobState =
  | js_queued
  | js_running
  | js_done
  subset Active = js_queued | js_running

pub workflow classify(s: JobState) -> Int
  because "Covers enum via subset binder + remaining variant."
{
  match s {
    | let a in Active => return 1
    | js_done => return 0
  }
}

pub workflow classify_in(s: JobState) -> Int
  because "Covers enum via in_subset + remaining variant."
{
  match s {
    | in Active => return 1
    | js_done => return 0
  }
}
`,
    });
    expect(subsetOk.diagnostics.filter(d => d.severity === 'error')).toEqual([]);

    // 2. Union match with non-catch-all payload pattern -> E302 AND E832
    const unionBad = checkSpecs({
      'specs/wf_union_bad.canon': `canon 1.0
area wf_union_bad

pub type FlagOrEmpty =
  | flag(Bool)
  | empty

pub workflow check_flag(v: FlagOrEmpty) -> Int
  because "Incomplete payload match."
{
  match v {
    | flag(true) => return 1
    | empty => return 0
  }
}
`,
    });
    const unionCodes = unionBad.diagnostics.filter(d => d.severity === 'error').map(d => d.code);
    expect(unionCodes).toContain('E302');
    expect(unionCodes).toContain('E832');

    // 3. Primitive / tuple match without catch-all -> E302 AND E832
    const primBad = checkSpecs({
      'specs/wf_prim_bad.canon': `canon 1.0
area wf_prim_bad

pub workflow check_pair(p: (Bool, Bool)) -> Int
  because "Incomplete tuple match."
{
  match p {
    | (true, true) => return 1
  }
}
`,
    });
    const primCodes = primBad.diagnostics.filter(d => d.severity === 'error').map(d => d.code);
    expect(primCodes).toContain('E302');
    expect(primCodes).toContain('E832');

    // 4. by priority without catch-all -> suppresses E302, still reports E832 (non-exhaustive return)
    const prioBad = checkSpecs({
      'specs/wf_prio_bad.canon': `canon 1.0
area wf_prio_bad

pub enum Color = | red | blue

pub workflow pick(c: Color) -> Int
  because "Priority match missing blue."
{
  match by priority c {
    | red => return 1
  }
}
`,
    });
    const prioCodes = prioBad.diagnostics.filter(d => d.severity === 'error').map(d => d.code);
    expect(prioCodes).not.toContain('E302');
    expect(prioCodes).toContain('E832');
  });

  test('#110-8: isPureBarrelSource rejects trailing executable statements after export type / export interface / import type', () => {
    expect(isPureBarrelSource(`export type Foo = number; sideEffect();\nexport * from './a';`)).toBe(false);
    expect(isPureBarrelSource(`export interface Foo { a: number; } sideEffect();\nexport * from './a';`)).toBe(false);
    expect(isPureBarrelSource(`import type { Foo } from './foo'; sideEffect();\nexport * from './a';`)).toBe(false);
    expect(isPureBarrelSource(`export type Foo = number\nsideEffect()\nexport * from './a'`)).toBe(false);

    expect(
      isPureBarrelSource(`
        'use strict';
        // re-exports
        import type { Foo } from './foo';
        export type Alias =
          | Foo
          | string;
        export interface Box {
          readonly a: number;
          readonly b: string;
        }
        export { alpha, beta } from './mod';
        export * from './other';
      `),
    ).toBe(true);
  });

  test('#110-Low-2: verifyWorkflowCrashStop includes sleep steps as crash-stop boundaries', () => {
    const checked = checkSpecs({
      'specs/sleep_crash.canon': `canon 1.0
area sleep_crash

state {
  var count: Int = 0
}

invariant non_neg
  because "Count stays non-negative."
{
  state.count >= 0
}

action bump() -> Int
  because "Increments count."
{
  state.count := state.count + 1
  return state.count
}

pub workflow delayed_bump() -> Int
  because "Sleeps before bumping."
{
  step sleep(50)
  step c = bump()
  return c
}
`,
    });
    expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const area: AreaEnv = checked.program.areas.get('sleep_crash')!;
    const program: ProgramEnv = checked.program;
    const irArea = getOrLowerArea(area, program);
    const wf = irArea.workflows!.find(w => w.name === 'delayed_bump')!;
    const initRes = createRuntimeInitialState(area, program);
    expect('state' in initRes).toBe(true);
    if (!('state' in initRes)) return;

    const report = verifyWorkflowCrashStop({
      workflow: wf,
      args: [],
      initialState: initRes.state,
      area,
      program,
      portHandler: () => ({ kind: 'unit' }),
    });
    expect(report.ok).toBe(true);
    expect(report.checkedCrashPoints).toBe(1);
  });

  test('#110-Low-3: spec-islands hygiene includes wf_step_port so workflow-called private ports do not trigger W529', () => {
    const checked = checkSpecs({
      'specs/port_wf.canon': `canon 1.0
area port_wf

port NotifyPort
  because "Internal notification port used by workflow."
{
  @read_only
  op send(msg: String) -> Result<Bool, String>
    because "Sends notification."
}

pub workflow notify_user(msg: String) -> Result<Bool, String>
  because "Sends a user notification."
{
  step sent = NotifyPort.send(msg)
  return sent
}
`,
    });
    expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const cfg = { ...DEFAULT_CANON_CONFIG, hygiene: { ...DEFAULT_CANON_CONFIG.hygiene, spec_islands: 'warn' as const } };
    const w529 = checkSpecIslandsHygiene(checked.program, cfg).filter(d => d.code === 'W529');
    expect(w529.some(d => d.message.includes('NotifyPort'))).toBe(false);
  });

  test('#110-4 (core): ExternTypeTable maps duration to table.duration or table.int instead of fallback', () => {
    const tsTable = resolveExternTsCodecTable({ int: 'number' });
    expect(formatExternTargetType({ kind: 'duration' }, tsTable)).toBe('number');

    const tsBigIntTable = resolveExternTsCodecTable({ int: 'bigint' });
    expect(formatExternTargetType({ kind: 'duration' }, tsBigIntTable)).toBe('bigint');

    const pyTable: ExternTypeTable = {
      bool: 'bool',
      int: 'int',
      decimal: 'Decimal',
      string: 'str',
      bytes: 'bytes',
      unit: 'None',
      fallback: 'Any',
      option: x => `Optional[${x}]`,
      list: x => `list[${x}]`,
      set: x => `set[${x}]`,
      result: (o, e) => `${o} | ${e}`,
    };
    expect(formatExternTargetType({ kind: 'duration' }, pyTable)).toBe('int');

    const rsExplicitTable: ExternTypeTable = {
      bool: 'bool',
      int: 'i64',
      duration: 'i64',
      decimal: 'CanonDecimal',
      string: 'String',
      bytes: 'Vec<u8>',
      unit: '()',
      fallback: 'String',
      option: x => `Option<${x}>`,
      list: x => `Vec<${x}>`,
      set: x => `BTreeSet<${x}>`,
      result: (o, e) => `Result<${o}, ${e}>`,
    };
    expect(formatExternTargetType({ kind: 'duration' }, rsExplicitTable)).toBe('i64');
  });

  test('#110-Low-4: workspace --area dispatch skips literate # heading lines in parseCanonAreaHeaderName', () => {
    expect(
      parseCanonAreaHeaderName(`# Literate Specification Title
## Overview heading
canon 1.0
# Area heading
area lit_models
`),
    ).toBe('lit_models');
    expect(
      parseCanonAreaHeaderName(`# Fragment heading
canon 1.0
fragment area lit_frag
`),
    ).toBe('lit_frag');

    const ws = makeTempDir('canon-rc2-lit-ws-');
    writeFiles(ws, {
      'canon.toml': `[project]
spec_version = "1.0"

[workspace]
members = ["packages/lit", "packages/other"]
`,
      'packages/lit/canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = "gen"
`,
      'packages/lit/specs/lit_models.canon': `canon 1.0
area lit_models

# Overview heading

pub rule inc(x: Int) -> Int
  because "Increments x."
  = x + 1
`,
      'packages/other/canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = "gen"
`,
      'packages/other/specs/other_area.canon': `canon 1.0
area other_area

pub rule dec(x: Int) -> Int
  because "Decrements x."
  = x - 1
`,
    });

    const res = spawnSync(process.execPath, [BIN, 'check', '--area', 'lit_models'], {
      cwd: ws,
      encoding: 'utf8',
      timeout: 30000,
    });
    expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
    expect(res.stdout).toContain('==> packages/lit');
    expect(res.stdout).not.toContain('==> packages/other');
  });

  test('#110-9: markdown createMarkdownPolicy resolves enum_strip_prefix with ?? so explicit false overrides true', () => {
    const cfgDefaultTrueTsFalse = parseCanonConfig(`
[project]
spec_version = "1.0"

[codegen]
enum_strip_prefix = true

[codegen.ts]
enum_strip_prefix = false
`);
    const p1 = createMarkdownPolicy({ fullCodegen: cfgDefaultTrueTsFalse.codegen }, { audience: 'user', targetLang: 'ts' });
    expect(p1.enumStripPrefix).toBeUndefined();

    const p2 = createMarkdownPolicy(
      { codegen: { enum_strip_prefix: false }, fullCodegen: { ts: { enum_strip_prefix: true } } },
      { audience: 'user', targetLang: 'ts' },
    );
    expect(p2.enumStripPrefix).toBeUndefined();

    const p3 = createMarkdownPolicy(
      { fullCodegen: { defaults: { enum_strip_prefix: false }, python: { enum_strip_prefix: true } } },
      { audience: 'user', targetLang: 'ts' },
    );
    expect(p3.enumStripPrefix).toBeUndefined();

    const p4 = createMarkdownPolicy(
      { fullCodegen: { ts: { enum_strip_prefix: true } } },
      { audience: 'user', targetLang: 'js' },
    );
    expect(p4.enumStripPrefix).toBe(true);
  });
});
