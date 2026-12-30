import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { checkProgram, DEFAULT_CANON_CONFIG, parse } from '../src/core/index.ts';
import { compilePythonFamily, emitPythonPydanticFiles, generatePythonPydanticCode } from '../src/targets/python/index.ts';
import { runPython } from './helpers/runtime-env.ts';

function checkMultiArea(files: readonly { readonly file: string; readonly source: string }[]) {
  const parsedFiles = files.map(f => {
    const p = parse(f.source, f.file);
    const parseErrs = p.diagnostics.filter(d => d.severity === 'error');
    expect(parseErrs).toEqual([]);
    expect(p.ast).not.toBeNull();
    return { file: f.file, ast: p.ast! };
  });
  const checked = checkProgram(parsedFiles);
  const errs = checked.diagnostics.filter(d => d.severity === 'error');
  expect(errs).toEqual([]);
  return checked.program;
}

function withTempDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'canon-py-w4b-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function writeEmittedFiles(rootDir: string, files: readonly { readonly path: string; readonly content: string }[]): void {
  for (const f of files) {
    const abs = join(rootDir, f.path);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, f.content, 'utf8');
  }
}

const MULTI_AREA_SPECS = [
  {
    file: 'l0.canon',
    source: `canon 1.0
area l0

record PrivateL0Helper {
  secret_code: Int,
}

record UnusedL0Private {
  dead_field: String,
}

pub enum Selector: Int = sel_alpha = 1 | sel_beta = 2

pub type NonEmptyLabel = String where len(self) > 0

pub record SharedRec {
  label: NonEmptyLabel,
  sel: Selector,
  helper: PrivateL0Helper,
}

pub type SharedEvent =
  | ev_open { target: NonEmptyLabel }
  | ev_close { code: Int }
  codec with { tag_field: "kind", strip_prefix: "ev_" }

pub type SharedFilter =
  | by_id { id: NonEmptyLabel }
  | by_sel { sel: Selector }
  codec with { union_style: "untagged_exclusive" }
`,
  },
  {
    file: 'ui.canon',
    source: `canon 1.0
area ui
use l0::{SharedRec, Selector, SharedEvent, SharedFilter, NonEmptyLabel}

record UnusedUiPrivate {
  never_referenced: Int,
}

record UsedUiPrivate {
  tag: String,
}

pub record UiView {
  shared_rec: SharedRec,
  sel: Selector,
  event: SharedEvent,
  flt: SharedFilter,
  title: NonEmptyLabel,
  meta: UsedUiPrivate,
}
`,
  },
  {
    file: 'door.canon',
    source: `canon 1.0
area door
use l0::{SharedRec, Selector, SharedEvent, SharedFilter, NonEmptyLabel}

pub record DoorCommand {
  shared_rec: SharedRec,
  sel: Selector,
  event: SharedEvent,
  flt: SharedFilter,
  note: NonEmptyLabel,
}
`,
  },
] as const;

describe('Wave 4B Python Pydantic parity (Laros Bugs 1, 2, 3)', () => {
  test('Bug 3: same-dir multi-area imports eliminate duplicate classes and preserve nominal identity (top-level & package)', () => {
    const program = checkMultiArea(MULTI_AREA_SPECS);
    const files = compilePythonFamily(program, { features: ['validator'], codec: DEFAULT_CANON_CONFIG.codec, exports: 'pub_only' });

    const byPath = new Map(files.map(f => [f.path, f.content] as const));
    const l0Py = byPath.get('l0_pydantic_canon.py')!;
    const uiPy = byPath.get('ui_pydantic_canon.py')!;
    const doorPy = byPath.get('door_pydantic_canon.py')!;
    expect(l0Py).toBeDefined();
    expect(uiPy).toBeDefined();
    expect(doorPy).toBeDefined();

    // No duplicate class/type re-declarations in ui or door
    for (const consumerPy of [uiPy, doorPy]) {
      expect(consumerPy).toContain('from .l0_pydantic_canon import');
      expect(consumerPy).toContain('from l0_pydantic_canon import');
      expect(consumerPy).not.toContain('class _Selector');
      expect(consumerPy).not.toContain('class _SharedRec');
      expect(consumerPy).not.toContain('class _SharedEvent_');
      expect(consumerPy).not.toContain('class _SharedFilter_');
      expect(consumerPy).not.toContain('type _NonEmptyLabel =');
      expect(consumerPy).not.toContain('_PrivateL0Helper');
      expect(consumerPy).not.toContain('_UnusedL0Private');
    }

    // Bug 1 pruning: unreferenced private types pruned, referenced private types kept
    expect(l0Py).toContain('class _PrivateL0Helper(BaseModel):');
    expect(l0Py).not.toContain('UnusedL0Private');
    expect(uiPy).toContain('class _UsedUiPrivate(BaseModel):');
    expect(uiPy).not.toContain('UnusedUiPrivate');

    // Execute via direct sys.path top-level import
    withTempDir(dir => {
      writeEmittedFiles(dir, files);
      const res = runPython([
        '-c',
        `
import sys
sys.path.insert(0, sys.argv[1])
import l0_pydantic_canon as l0
import ui_pydantic_canon as ui
import door_pydantic_canon as door

assert ui._SharedRec is l0.SharedRec
assert door._SharedRec is l0.SharedRec
assert ui._Selector is l0.Selector
assert door._Selector is l0.Selector
assert ui._SharedEvent is l0.SharedEvent
assert door._SharedEvent is l0.SharedEvent
assert ui._SharedFilter is l0.SharedFilter
assert door._SharedFilter is l0.SharedFilter
assert ui._NonEmptyLabel is l0.NonEmptyLabel
assert door._NonEmptyLabel is l0.NonEmptyLabel

payload = {
    "shared_rec": {"label": "main", "sel": 1, "helper": {"secret_code": 7}},
    "sel": 2,
    "event": {"kind": "open", "target": "gate"},
    "flt": {"id": "abc"},
    "title": "hello",
    "meta": {"tag": "v1"},
}
u = ui.UiView.model_validate(payload)
assert isinstance(u.shared_rec, l0.SharedRec)
assert isinstance(u.sel, l0.Selector)
assert u.sel == l0.Selector.sel_beta

d = door.DoorCommand.model_validate({
    "shared_rec": {"label": "side", "sel": 2, "helper": {"secret_code": 9}},
    "sel": 1,
    "event": {"kind": "close", "code": 0},
    "flt": {"sel": 1},
    "note": "ok",
})
assert isinstance(d.shared_rec, l0.SharedRec)
assert type(u.shared_rec) is type(d.shared_rec)
assert not hasattr(l0, "_UnusedL0Private")
assert not hasattr(ui, "_UnusedUiPrivate")
`,
        dir,
      ]);
      expect(res.stderr).toBe('');
      expect(res.status).toBe(0);
    });

    // Execute via package import (__init__.py)
    withTempDir(dir => {
      const pkgDir = join(dir, 'gen_pkg');
      mkdirSync(pkgDir, { recursive: true });
      writeFileSync(join(pkgDir, '__init__.py'), '', 'utf8');
      writeEmittedFiles(pkgDir, files);
      const res = runPython([
        '-c',
        `
import sys
sys.path.insert(0, sys.argv[1])
from gen_pkg import l0_pydantic_canon as l0, ui_pydantic_canon as ui, door_pydantic_canon as door

assert ui._SharedRec is l0.SharedRec
assert door._SharedRec is l0.SharedRec
assert ui._Selector is l0.Selector
u = ui.UiView.model_validate({
    "shared_rec": {"label": "pkg", "sel": 1, "helper": {"secret_code": 3}},
    "sel": 1,
    "event": {"kind": "open", "target": "pkg"},
    "flt": {"sel": 2},
    "title": "pkg-title",
    "meta": {"tag": "t"},
})
assert isinstance(u.shared_rec, l0.SharedRec)
assert isinstance(u.sel, l0.Selector)
`,
        dir,
      ]);
      expect(res.stderr).toBe('');
      expect(res.status).toBe(0);
    });
  });

  test('Bug 3: cross-directory [codegen.python.areas] and [codegen.python.imports] execute cleanly with nominal identity', () => {
    const program = checkMultiArea(MULTI_AREA_SPECS);

    // Subcase A: nested valid Python package directories
    const pkgFiles = compilePythonFamily(program, {
      features: ['validator'],
      codec: DEFAULT_CANON_CONFIG.codec,
      exports: 'pub_only',
      areas: { l0: 'pkg/l0', ui: 'pkg/ui', door: 'pkg/door' },
    });
    const uiPkgPy = pkgFiles.find(f => f.path === 'pkg/ui/ui_pydantic_canon.py')!.content;
    expect(uiPkgPy).toContain('from ..l0.l0_pydantic_canon import');

    withTempDir(dir => {
      writeEmittedFiles(dir, pkgFiles);
      for (const p of ['pkg/__init__.py', 'pkg/l0/__init__.py', 'pkg/ui/__init__.py', 'pkg/door/__init__.py']) {
        writeFileSync(join(dir, p), '', 'utf8');
      }
      const res = runPython([
        '-c',
        `
import sys
sys.path.insert(0, sys.argv[1])
from pkg.l0 import l0_pydantic_canon as l0
from pkg.ui import ui_pydantic_canon as ui
from pkg.door import door_pydantic_canon as door

assert ui._SharedRec is l0.SharedRec
assert door._SharedRec is l0.SharedRec
u = ui.UiView.model_validate({
    "shared_rec": {"label": "x", "sel": 1, "helper": {"secret_code": 1}},
    "sel": 1,
    "event": {"kind": "close", "code": 200},
    "flt": {"id": "k"},
    "title": "ok",
    "meta": {"tag": "m"},
})
assert isinstance(u.shared_rec, l0.SharedRec)
`,
        dir,
      ]);
      expect(res.stderr).toBe('');
      expect(res.status).toBe(0);
    });

    // Subcase B: non-identifier directory names (importlib fallback)
    const kebabFiles = compilePythonFamily(program, {
      features: ['validator'],
      codec: DEFAULT_CANON_CONFIG.codec,
      exports: 'pub_only',
      areas: { l0: 'shared-l0', ui: 'app-ui', door: 'app-door' },
    });
    withTempDir(dir => {
      writeEmittedFiles(dir, kebabFiles);
      const res = runPython([
        '-c',
        `
import sys
from pathlib import Path
root = Path(sys.argv[1])
sys.path.insert(0, str(root / "shared-l0"))
sys.path.insert(0, str(root / "app-ui"))
sys.path.insert(0, str(root / "app-door"))
import l0_pydantic_canon as l0
import ui_pydantic_canon as ui
import door_pydantic_canon as door

assert ui._SharedRec is l0.SharedRec
assert door._SharedRec is l0.SharedRec
assert ui._Selector is door._Selector is l0.Selector
`,
        dir,
      ]);
      expect(res.stderr).toBe('');
      expect(res.status).toBe(0);
    });

    // Subcase C: explicit [codegen.python.imports] package override
    const importOverrideFiles = compilePythonFamily(program, {
      features: ['validator'],
      codec: DEFAULT_CANON_CONFIG.codec,
      exports: 'pub_only',
      imports: { l0: 'custom_pkg.schemas' },
    });
    const uiOverridePy = importOverrideFiles.find(f => f.path === 'ui_pydantic_canon.py')!.content;
    expect(uiOverridePy).toContain('from custom_pkg.schemas.l0_pydantic_canon import');
    expect(uiOverridePy).not.toContain('if __package__:');

    withTempDir(dir => {
      const customL0Dir = join(dir, 'custom_pkg', 'schemas');
      mkdirSync(customL0Dir, { recursive: true });
      writeFileSync(join(dir, 'custom_pkg', '__init__.py'), '', 'utf8');
      writeFileSync(join(customL0Dir, '__init__.py'), '', 'utf8');
      writeFileSync(
        join(customL0Dir, 'l0_pydantic_canon.py'),
        importOverrideFiles.find(f => f.path === 'l0_pydantic_canon.py')!.content,
        'utf8',
      );
      writeFileSync(join(dir, 'ui_pydantic_canon.py'), uiOverridePy, 'utf8');
      const res = runPython([
        '-c',
        `
import sys
sys.path.insert(0, sys.argv[1])
from custom_pkg.schemas import l0_pydantic_canon as l0
import ui_pydantic_canon as ui

assert ui._SharedRec is l0.SharedRec
assert ui._Selector is l0.Selector
`,
        dir,
      ]);
      expect(res.stderr).toBe('');
      expect(res.status).toBe(0);
    });
  });

  test('Bug 1 & 2: wire_only pruning and lazy _ADAPTERS_* initialization for untagged unions', () => {
    const program = checkMultiArea([
      {
        file: 'lazy_mod.canon',
        source: `canon 1.0
area lazy_mod

record DeadInternal {
  x: Int,
}

pub record SimpleModel {
  name: String,
}

pub type UsedUnion =
  | u_a { a: Int }
  | u_b { b: String }
  codec with { union_style: "untagged_exclusive" }

pub type UnusedUnion =
  | v_x { x: Bool }
  | v_y { y: Int }
  codec with { union_style: "untagged_exclusive" }
`,
      },
    ]);

    const files = compilePythonFamily(program, { features: ['validator'], codec: DEFAULT_CANON_CONFIG.codec, wire_only: true });
    const py = files.find(f => f.path === 'lazy_mod_pydantic_canon.py')!.content;

    expect(py).not.toContain('DeadInternal');
    expect(py).toContain('_ADAPTERS_UsedUnion: tuple[tuple[str, Any, Any], ...] | None = None');
    expect(py).toContain('def _get_adapters_UsedUnion() -> tuple[tuple[str, Any, Any], ...]:');
    expect(py).toContain('_ADAPTERS_UnusedUnion: tuple[tuple[str, Any, Any], ...] | None = None');
    expect(py).toContain('def _get_adapters_UnusedUnion() -> tuple[tuple[str, Any, Any], ...]:');

    withTempDir(dir => {
      writeEmittedFiles(dir, files);
      const res = runPython([
        '-c',
        `
import sys
sys.path.insert(0, sys.argv[1])
from pydantic import TypeAdapter
import lazy_mod_pydantic_canon as m

# At import time, both untagged union adapter caches must be None
assert m._ADAPTERS_UsedUnion is None
assert m._ADAPTERS_UnusedUnion is None

# Using SimpleModel leaves both caches None
s = m.SimpleModel.model_validate({"name": "ok"})
assert s.name == "ok"
assert m._ADAPTERS_UsedUnion is None
assert m._ADAPTERS_UnusedUnion is None

# Validating UsedUnion populates only _ADAPTERS_UsedUnion
ta = TypeAdapter(m.UsedUnion)
v = ta.validate_python({"a": 42})
assert v.a == 42
assert m._ADAPTERS_UsedUnion is not None
assert m._ADAPTERS_UnusedUnion is None
`,
        dir,
      ]);
      expect(res.stderr).toBe('');
      expect(res.status).toBe(0);
    });
  });

  test('Standalone generatePythonPydanticCode fallback without peerCatalog still inlines external types', () => {
    const program = checkMultiArea(MULTI_AREA_SPECS);
    const uiArea = program.areas.get('ui')!;
    const standalonePy = generatePythonPydanticCode({ area: uiArea, program, options: { codec: DEFAULT_CANON_CONFIG.codec } });
    expect(standalonePy).not.toContain('from .l0_pydantic_canon');
    expect(standalonePy).toContain('class _l0__SharedRec(BaseModel):');
    expect(standalonePy).toContain('class _l0__Selector(enum.IntEnum):');

    // Also verify emitPythonPydanticFiles directly builds peerCatalog
    const emitted = emitPythonPydanticFiles(program, { codec: DEFAULT_CANON_CONFIG.codec });
    const uiModular = emitted.find(f => f.path === 'ui_pydantic_canon.py')!.content;
    expect(uiModular).toContain('from .l0_pydantic_canon import');
    expect(uiModular).not.toContain('class _SharedRec(BaseModel):');
  });
});
