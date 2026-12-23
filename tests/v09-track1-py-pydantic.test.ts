import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkProgram, DEFAULT_CANON_CONFIG, parse } from '../src/core/index.ts';
import { generatePythonAppCode, generatePythonPydanticCode, pythonPydanticEmitter } from '../src/targets/python/index.ts';

function checkSpec(source: string, file = 'py_v09.canon') {
  const parsed = parse(source, file);
  const parseErrs = parsed.diagnostics.filter(d => d.severity === 'error');
  expect(parseErrs).toEqual([]);
  expect(parsed.ast).not.toBeNull();
  const checked = checkProgram([{ file, ast: parsed.ast! }]);
  const errs = checked.diagnostics.filter(d => d.severity === 'error');
  expect(errs).toEqual([]);
  return checked.program;
}

function runPy(code: string, args: readonly string[] = [], cwd?: string) {
  return spawnSync('python3', ['-c', code, ...args], { encoding: 'utf8', cwd });
}

function probePydantic(): { readonly cmd: string; readonly prefix: readonly string[]; readonly ok: boolean } {
  const direct = spawnSync('python3', ['-c', 'import pydantic; print(pydantic.__version__)'], { encoding: 'utf8' });
  if (direct.status === 0) return { cmd: 'python3', prefix: [], ok: true };
  const uv = spawnSync('uv', ['run', '--offline', '--with', 'pydantic>=2.7', 'python3', '-c', 'import pydantic; print(pydantic.__version__)'], {
    encoding: 'utf8',
    timeout: 15_000,
  });
  if (uv.status === 0) return { cmd: 'uv', prefix: ['run', '--offline', '--with', 'pydantic>=2.7', 'python3'], ok: true };
  return { cmd: 'python3', prefix: [], ok: false };
}

function withTempDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'canon-py-v09-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const PYDANTIC_ENV = probePydantic();

describe('Canon 0.9 Track 1: python-app named & untagged unions', () => {
  test('tagged named-field union with tag_field, strip_prefix, field_case, option modes, and default filling', () => {
    const src = `canon 0.9
area tagged_py

enum Scope = scope_local | scope_global

type Command =
  | cmd_fetch {
      target_id: String,
      scope: Scope = scope_local,
      note: Option<String>,
    }
  | cmd_ping {
      echo_text: String,
    }
  codec with {
    tag_field: "kind",
    strip_prefix: "cmd_",
    field_case: "camel",
    option: "omit",
  }

rule get_target(c: Command) -> String
  because "Reads target or echo text."
  = match c {
    | cmd_fetch { let target_id, .. } => target_id
    | cmd_ping { let echo_text } => echo_text
  }
`;
    const program = checkSpec(src, 'tagged_py.canon');
    const area = program.areas.get('tagged_py')!;
    const pyCode = generatePythonAppCode({ area, program, options: { codec: DEFAULT_CANON_CONFIG.codec } });

    withTempDir(dir => {
      const modPath = join(dir, 'tagged_py_contract.py');
      writeFileSync(modPath, pyCode, 'utf8');
      const compileRes = spawnSync('python3', ['-m', 'py_compile', modPath], { encoding: 'utf8' });
      expect(compileRes.stderr).toBe('');
      expect(compileRes.status).toBe(0);

      const res = runPy(
        `
import sys
sys.path.insert(0, sys.argv[1])
import tagged_py_contract as m

# Valid with omitted default and omitted option
r1 = m.decode_command({"kind": "fetch", "targetId": "u-1"})
assert r1.ok, r1
assert r1.value["kind"] == "fetch"
assert r1.value["targetId"] == "u-1"
assert r1.value["scope"] == "scope_local"
assert "note" not in r1.value
assert m.get_target(r1.value) == "u-1"

# Explicit null rejected under option='omit'
r2 = m.decode_command({"kind": "fetch", "targetId": "u-1", "note": None})
assert not r2.ok, r2

# Explicit note and non-default scope preserved
r3 = m.decode_command({"kind": "fetch", "targetId": "u-2", "scope": "scope_global", "note": "hi"})
assert r3.ok and r3.value["scope"] == "scope_global" and r3.value["note"] == "hi"

# Second variant works
r4 = m.decode_command({"kind": "ping", "echoText": "pong"})
assert r4.ok and m.get_target(r4.value) == "pong"

# Unknown tag rejected
r5 = m.decode_command({"kind": "unknown"})
assert not r5.ok
print("TAGGED_OK")
`,
        [dir],
      );
      expect(res.stderr).toBe('');
      expect(res.stdout.trim()).toBe('TAGGED_OK');
    });
  });

  test('untagged_exclusive union enforces strict extra keys, exact 1-match dispatch, and default filling', () => {
    const src = `canon 0.9
area untagged_py

enum Scope = group_only | with_descendants

type Selector =
  | by_id { record_id: String }
  | by_group {
      group_id: String,
      scope: Scope = with_descendants,
    }
  | empty_sel
  | single_num(Int)
  | pair_vals(String, Int)
  codec with {
    union_style: "untagged_exclusive",
    field_case: "camel",
    option: "omit",
  }

rule sel_label(s: Selector) -> String
  because "Summarizes selector."
  = match s {
    | by_id { let record_id } => record_id
    | by_group { let group_id, .. } => group_id
    | empty_sel => "empty"
    | single_num(_) => "num"
    | pair_vals(let k, _) => k
  }
`;
    const program = checkSpec(src, 'untagged_py.canon');
    const area = program.areas.get('untagged_py')!;
    const pyCode = generatePythonAppCode({ area, program, options: { codec: DEFAULT_CANON_CONFIG.codec } });

    withTempDir(dir => {
      const modPath = join(dir, 'untagged_py_contract.py');
      writeFileSync(modPath, pyCode, 'utf8');
      const compileRes = spawnSync('python3', ['-m', 'py_compile', modPath], { encoding: 'utf8' });
      expect(compileRes.stderr).toBe('');
      expect(compileRes.status).toBe(0);

      const res = runPy(
        `
import sys
sys.path.insert(0, sys.argv[1])
import untagged_py_contract as m

r1 = m.decode_selector({"recordId": "r-1"})
assert r1.ok and r1.value == {"recordId": "r-1"}
assert m.sel_label(r1.value) == "r-1"

r2 = m.decode_selector({"groupId": "g-1"})
assert r2.ok and r2.value == {"groupId": "g-1", "scope": "with_descendants"}
assert m.sel_label(r2.value) == "g-1"

# Unit variant
r3 = m.decode_selector("empty_sel")
assert r3.ok and m.sel_label(r3.value) == "empty"

# 1-tuple variant (and bool rejected as int!)
r4 = m.decode_selector(42)
assert r4.ok and m.sel_label(r4.value) == "num"
assert not m.decode_selector(True).ok

# k-tuple variant
r5 = m.decode_selector(["k", 7])
assert r5.ok and m.sel_label(r5.value) == "k"

# Strict extra keys rejected
r_extra = m.decode_selector({"recordId": "r-1", "unexpected": 123})
assert not r_extra.ok

# 0 matches rejected
r_none = m.decode_selector({"nope": 1})
assert not r_none.ok

# Non-overlapping keys cannot both match
r_both = m.decode_selector({"recordId": "r-1", "groupId": "g-1"})
assert not r_both.ok

# Direct _to_i_ / _from_i_ roundtrip
iv = m._to_i_Selector({"groupId": "g-9"})
assert m._from_i_Selector(iv) == {"groupId": "g-9", "scope": "with_descendants"}
print("UNTAGGED_OK")
`,
        [dir],
      );
      expect(res.stderr).toBe('');
      expect(res.stdout.trim()).toBe('UNTAGGED_OK');
    });
  });

  test('untagged_exclusive respects extra_keys strip and passthrough', () => {
    const src = `canon 0.9
area untagged_extra

type Choice =
  | left_opt { left_val: String }
  | right_opt { right_val: Int }
  codec with {
    union_style: "untagged_exclusive",
    extra_keys: "strip",
  }

type PassChoice =
  | p_left { a_key: String }
  | p_right { b_key: Int }
  codec with {
    union_style: "untagged_exclusive",
    extra_keys: "passthrough",
  }
`;
    const program = checkSpec(src, 'untagged_extra.canon');
    const area = program.areas.get('untagged_extra')!;
    const pyCode = generatePythonAppCode({ area, program, options: { codec: DEFAULT_CANON_CONFIG.codec } });
    withTempDir(dir => {
      const modPath = join(dir, 'untagged_extra_contract.py');
      writeFileSync(modPath, pyCode, 'utf8');
      const res = runPy(
        `
import sys
sys.path.insert(0, sys.argv[1])
import untagged_extra_contract as m

rs = m.decode_choice({"left_val": "hi", "junk": 99})
assert rs.ok and rs.value == {"left_val": "hi"}

rp = m.decode_passchoice({"a_key": "hi", "keep": 42})
assert rp.ok and rp.value == {"a_key": "hi", "keep": 42}
print("EXTRA_OK")
`,
        [dir],
      );
      expect(res.stderr).toBe('');
      expect(res.stdout.trim()).toBe('EXTRA_OK');
    });
});

describe('Canon 0.9 Track 1: py-pydantic emitter A × B matrix', () => {
  test('emitter metadata and emitProgram routing', () => {
    expect(pythonPydanticEmitter.id).toBe('py-pydantic');
    expect(pythonPydanticEmitter.aliases).toContain('python-pydantic');
    expect(pythonPydanticEmitter.aliases).toContain('pydantic');
    const src = `canon 0.9
area demo_py
pub enum Status = status_open | status_closed
`;
    const program = checkSpec(src, 'demo_py.canon');
    const files = pythonPydanticEmitter.emitProgram!(program, {
      codec: DEFAULT_CANON_CONFIG.codec,
      codegen: {
        out_dir: 'gen/py',
        pub_only: true,
        file_suffix: '_schema.py',
        areas: { demo_py: 'custom/py' },
        enum_strip_prefix: true,
      },
    });
    expect(files.length).toBe(1);
    expect(files[0]!.path).toBe('custom/py/demo_py_schema.py');
    expect(files[0]!.content).toContain('STATUS_MEMBERS: tuple[Literal["open", "closed"], ...] = ("open", "closed")');
    expect(files[0]!.content).toContain('__all__ = ["Status", "STATUS_MEMBERS"]');
  });

  test('comprehensive A × B feature matrix compiles and validates live with Pydantic v2', () => {
    const src = `canon 0.9
area pydantic_matrix

enum Role = role_admin | role_member | role_guest
subset ActiveRole = role_admin | role_member

pub type PositiveInt = Int where self >= 1 and self <= 1000
pub type EvenPositive = PositiveInt where self mod 2 == 0
pub type BoundedStr = String where len(self) >= 2 and len(self) <= 12
pub type ResidualEvenOdd = Int where self >= 0 and self <= 100 and (self mod 2 == 0 or self mod 5 == 0)
pub type UuidStr = String(format: uuid)
pub type TzStr = String(format: iana_timezone)
pub type TagSet = Set<String>

record InternalHelper {
  helper_id: String
}

pub record UserPayload {
  user_id: UuidStr,
  display_name: BoundedStr,
  tz: TzStr,
  age: EvenPositive,
  tags: TagSet,
  opt_null: Option<String>,
  opt_omit: Option<String>,
  opt_undef: Option<String>,
  opt_nullish: Option<String>,
  role: ActiveRole,
  helper: InternalHelper,
} codec with {
  field_case: "camel",
  extra_keys: "reject",
  field_options: {
    opt_null: "null",
    opt_omit: "omit",
    opt_undef: "undefined",
    opt_nullish: "nullish",
  },
}

pub type TaggedEvt =
  | evt_created { event_id: String, count: PositiveInt = 1 }
  | evt_deleted { event_id: String }
  codec with {
    tag_field: "kind",
    strip_prefix: "evt_",
    field_case: "camel",
  }

pub type UntaggedSel =
  | by_id { record_id: String }
  | by_group { group_id: String, include_nested: Bool = false }
  | sel_all
  codec with {
    union_style: "untagged_exclusive",
    field_case: "camel",
    extra_keys: "reject",
  }

pub rec record TreeNode depth 2 {
  label: String,
  children: List<TreeNode>,
}

pub type IsoDateStr = String(format: iso_date)
pub rec type Expr depth 2 =
  | e_lit { val: Int }
  | e_neg { inner: Expr }
  | e_add { left: Expr, right: Expr }
  codec with {
    tag_field: "op",
    strip_prefix: "e_",
  }
`;
    const program = checkSpec(src, 'pydantic_matrix.canon');
    const area = program.areas.get('pydantic_matrix')!;
    const pyStrCode = generatePythonPydanticCode({
      area,
      program,
      options: {
        codec: DEFAULT_CANON_CONFIG.codec,
        codegen: {
          pub_only: true,
          areas: {},
          enum_strip_prefix: true,
          wire_uuid: 'str',
        },
      },
    });
    const pyUuidCode = generatePythonPydanticCode({
      area,
      program,
      options: {
        codec: DEFAULT_CANON_CONFIG.codec,
        codegen: {
          pub_only: true,
          areas: {},
          enum_strip_prefix: true,
          wire_uuid: 'native',
        },
      },
    });

    // Structural checks
    expect(pyStrCode).toContain('from __future__ import annotations');
    expect(pyStrCode).toContain('ConfigDict(frozen=True, extra="forbid"');
    expect(pyStrCode).toContain('populate_by_name=True');
    expect(pyStrCode).toContain('type PositiveInt = Annotated[int, Field(ge=1, le=1000)]');
    expect(pyStrCode).toContain('type EvenPositive = Annotated[PositiveInt, Field(multiple_of=2)]');
    expect(pyStrCode).toContain('min_length=2, max_length=12');
    expect(pyStrCode).toContain('AfterValidator(_check_ResidualEvenOdd)');
    expect(pyStrCode).toContain('BeforeValidator(_check_unique_items)');
    expect(pyStrCode).toContain('AfterValidator(_check_iana_timezone)');
    expect(pyStrCode).toContain('Field(discriminator="kind")');
    expect(pyStrCode).toContain('WrapValidator(_validate_UntaggedSel)');
    expect(pyStrCode).toContain('PydanticCustomError("untagged_union_ambiguous"');
    expect(pyStrCode).toContain('_measure_depth(self, TreeNode) > 2');
    expect(pyStrCode).toContain('class _InternalHelper(BaseModel):');
    expect(pyStrCode).toContain('__all__ = [');
    expect(pyStrCode).not.toContain('"InternalHelper"');
    expect(pyUuidCode).toContain('from uuid import UUID');
    expect(pyUuidCode).toContain('type UuidStr = Annotated[UUID, BeforeValidator(_coerce_uuid_str)]');

    withTempDir(dir => {
      const modStr = join(dir, 'matrix_str.py');
      const modUuid = join(dir, 'matrix_uuid.py');
      writeFileSync(modStr, pyStrCode, 'utf8');
      writeFileSync(modUuid, pyUuidCode, 'utf8');

      const c1 = spawnSync('python3', ['-m', 'py_compile', modStr], { encoding: 'utf8' });
      expect(c1.stderr).toBe('');
      expect(c1.status).toBe(0);
      const c2 = spawnSync('python3', ['-m', 'py_compile', modUuid], { encoding: 'utf8' });
      expect(c2.stderr).toBe('');
      expect(c2.status).toBe(0);

      if (!PYDANTIC_ENV.ok) {
        console.warn('Skipping live Pydantic v2 runtime assertions (pydantic unavailable)');
        return;
      }

      const rt = spawnSync(
        PYDANTIC_ENV.cmd,
        [
          ...PYDANTIC_ENV.prefix,
          '-c',
          `
import sys
from uuid import UUID
sys.path.insert(0, sys.argv[1])
from pydantic import TypeAdapter, ValidationError
import matrix_str as ms
import matrix_uuid as mu

# Alias chains + multiple_of
ep = TypeAdapter(ms.EvenPositive)
assert ep.validate_python(4) == 4
for bad in [0, 3, 1002]:
    try:
        ep.validate_python(bad)
        raise AssertionError(f"Expected failure for {bad}")
    except ValidationError:
        pass

# Residual where validator
re_ad = TypeAdapter(ms.ResidualEvenOdd)
assert re_ad.validate_python(10) == 10
assert re_ad.validate_python(15) == 15
try:
    re_ad.validate_python(7)
    raise AssertionError("Expected residual failure for 7")
except ValidationError:
    pass

# Set uniqueness BeforeValidator
ts_ad = TypeAdapter(ms.TagSet)
assert ts_ad.validate_python(["a", "b"]) == frozenset({"a", "b"})
try:
    ts_ad.validate_python(["a", "a"])
    raise AssertionError("Expected duplicate failure")
except ValidationError:
    pass

# Record camelCase aliases, 4 option modes, extra="forbid", IANA tz, UUID str
good_user = {
    "userId": "550e8400-e29b-41d4-a716-446655440000",
    "displayName": "Alice",
    "tz": "UTC",
    "age": 30,
    "tags": ["x", "y"],
    "optNull": None,
    "role": "admin",
    "helper": {"helper_id": "h1"},
}
u = ms.UserPayload.model_validate(good_user)
assert u.display_name == "Alice"
assert u.opt_null is None and u.opt_omit is None and u.opt_undef is None and u.opt_nullish is None

# optNullish allows explicit None
u2 = ms.UserPayload.model_validate({**good_user, "optNullish": None})
assert u2.opt_nullish is None

# optOmit and optUndef reject explicit None
for field_key in ["optOmit", "optUndef"]:
    try:
        ms.UserPayload.model_validate({**good_user, field_key: None})
        raise AssertionError(f"Expected {field_key}=None to be rejected")
    except ValidationError:
        pass

# extra="forbid" rejects unknown key
try:
    ms.UserPayload.model_validate({**good_user, "bogus": 1})
    raise AssertionError("Expected extra key failure")
except ValidationError:
    pass

# Invalid timezone rejected
try:
    ms.UserPayload.model_validate({**good_user, "tz": "Not/A_Zone"})
    raise AssertionError("Expected invalid timezone failure")
except ValidationError:
    pass

# Native UUID mode (accepts valid, rejects invalid)
uu = mu.UserPayload.model_validate(good_user)
assert isinstance(uu.user_id, UUID)
try:
    mu.UserPayload.model_validate({**good_user, "userId": "not-a-uuid"})
    raise AssertionError("Expected invalid UUID failure")
except ValidationError:
    pass

# Tagged discriminated union with default filling
te_ad = TypeAdapter(ms.TaggedEvt)
ev1 = te_ad.validate_python({"kind": "created", "eventId": "e1"})
assert ev1.count == 1
ev2 = te_ad.validate_python({"kind": "deleted", "eventId": "e2"})
assert ev2.event_id == "e2"

# Untagged exclusive union with WrapValidator + default filling
us_ad = TypeAdapter(ms.UntaggedSel)
s1 = us_ad.validate_python({"recordId": "r1"})
assert s1.record_id == "r1"
s2 = us_ad.validate_python({"groupId": "g1"})
assert s2.include_nested is False
assert us_ad.validate_python("sel_all") == "sel_all"
for bad in [{"recordId": "r1", "extra": 1}, {"unknown": 1}]:
    try:
        us_ad.validate_python(bad)
        raise AssertionError(f"Expected untagged failure for {bad}")
    except ValidationError:
        pass

# Recursive depth <= 2
ok_tree = ms.TreeNode.model_validate({"label": "root", "children": [{"label": "leaf", "children": []}]})
assert ok_tree.label == "root"
try:
    ms.TreeNode.model_validate({"label": "1", "children": [{"label": "2", "children": [{"label": "3", "children": []}]}]})
    raise AssertionError("Expected depth > 2 failure")
except ValidationError:
    pass

# Cross-variant recursive union depth <= 2
ex_ad = TypeAdapter(ms.Expr)
assert ex_ad.validate_python({"op": "neg", "inner": {"op": "lit", "val": 1}}).op == "neg"
try:
    ex_ad.validate_python({"op": "neg", "inner": {"op": "add", "left": {"op": "lit", "val": 1}, "right": {"op": "lit", "val": 2}}})
    raise AssertionError("Expected cross-variant expr depth > 2 failure")
except ValidationError:
    pass

# iso_date rejects impossible calendar date
iso_ad = TypeAdapter(ms.IsoDateStr)
assert iso_ad.validate_python("2025-06-15") == "2025-06-15"
try:
    iso_ad.validate_python("2025-02-30")
    raise AssertionError("Expected invalid calendar date failure")
except ValidationError:
    pass

# __all__ excludes _InternalHelper
assert "UserPayload" in ms.__all__
assert "InternalHelper" not in ms.__all__
assert "_InternalHelper" not in ms.__all__
assert "TaggedEvt_EvtCreated" in ms.__all__
print("PYDANTIC_RUNTIME_OK")
`,
          dir,
        ],
        { encoding: 'utf8', timeout: 20_000 },
      );
      expect(rt.stderr).toBe('');
      expect(rt.stdout.trim()).toBe('PYDANTIC_RUNTIME_OK');
    });
  });
});

describe('Canon 0.9 Track 1: reviewer #22 regression suite', () => {
  test('py-pydantic fixes: D5 strictness, JSON containers, UUID str, keyword discriminator, Result, boxed Option, record defaults, unhashable Set, variant __all__ collision', () => {
    const src = `canon 0.9
area py_fixes

record Cfg {
  retry_count: Int,
}

pub type D5Union =
  | v_int { val: Int }
  | v_str { val: String }
  | v_pair(String, Int)
  codec with {
    union_style: "untagged_exclusive",
    field_case: "camel",
  }

pub type TagBox =
  | v_tags(Set<String>)
  | v_empty
  codec with {
    union_style: "untagged_exclusive",
  }

pub type KwTagUnion =
  | kw_a { payload: String, cfg: Cfg = Cfg { retry_count: 3 } }
  | kw_b { code: Int }
  codec with {
    tag_field: "from",
    strip_prefix: "kw_",
    field_case: "camel",
  }

pub record CollideA { x: Int }
pub type Collide = | a { y: String }

pub type UuidBox =
  | u_val { id: String(format: uuid) }
  codec with { union_style: "untagged_exclusive" }

pub type NestedOpt = Option<Option<Int>>
pub type UnitOpt = Option<Unit>
pub type UnhashableSet = Set<List<Int>>
pub type ResVal = Result<Int, String>
`;
    const program = checkSpec(src, 'py_fixes.canon');
    const area = program.areas.get('py_fixes')!;
    const pyCode = generatePythonPydanticCode({
      area,
      program,
      options: { codec: DEFAULT_CANON_CONFIG.codec, codegen: { pub_only: true, areas: {}, wire_uuid: 'native' } },
    });

    expect(pyCode).toContain('Field(discriminator="from_")');
    expect(pyCode).toContain('class _CanonResultOk');
    expect(pyCode).toContain('class _CanonBoxNone');
    expect(pyCode).toContain('_check_unique_list_items');
    expect(pyCode).toContain('validate_default=True');

    withTempDir(dir => {
      const modPath = join(dir, 'py_fixes_mod.py');
      writeFileSync(modPath, pyCode, 'utf8');
      const comp = spawnSync('python3', ['-m', 'py_compile', modPath], { encoding: 'utf8' });
      expect(comp.stderr).toBe('');
      expect(comp.status).toBe(0);
      if (!PYDANTIC_ENV.ok) return;

      const rt = spawnSync(
        PYDANTIC_ENV.cmd,
        [
          ...PYDANTIC_ENV.prefix,
          '-c',
          `
import sys
from uuid import UUID
sys.path.insert(0, sys.argv[1])
from pydantic import TypeAdapter, ValidationError
import py_fixes_mod as m

# D5 strictness + JSON containers in untagged_exclusive
d5 = TypeAdapter(m.D5Union)
r_str = d5.validate_python({"val": "42"})
assert isinstance(r_str, m.D5Union_VStr) and r_str.val == "42"
r_int = d5.validate_python({"val": 42})
assert isinstance(r_int, m.D5Union_VInt) and r_int.val == 42
r_pair = d5.validate_python(["k", 7])
assert r_pair == ("k", 7)
tb = TypeAdapter(m.TagBox)
r_tags = tb.validate_python(["a", "b"])
assert r_tags == frozenset({"a", "b"})
assert tb.validate_python("v_empty") == "v_empty"
try:
    d5.validate_python({"val": True})
    raise AssertionError("bool must not match int or str")
except ValidationError:
    pass

# Native UUID string in untagged_exclusive
ub = TypeAdapter(m.UuidBox)
uv = ub.validate_python({"id": "550e8400-e29b-41d4-a716-446655440000"})
assert isinstance(uv.id, UUID)

# Keyword tag_field discriminator + record_lit default (no codec leak + validate_default)
kw = TypeAdapter(m.KwTagUnion)
ka = kw.validate_python({"from": "a", "payload": "hi"})
assert ka.from_ == "a" and ka.cfg.retry_count == 3

# Result wire shape
res_ad = TypeAdapter(m.ResVal)
assert res_ad.validate_python({"ok": True, "value": 7}).value == 7
assert res_ad.validate_python({"ok": False, "value": "boom"}).value == "boom"

# Boxed options
no_ad = TypeAdapter(m.NestedOpt)
assert no_ad.validate_python({"tag": "none"}).tag == "none"
assert no_ad.validate_python({"tag": "some", "value": 5}).value == 5
assert no_ad.validate_python({"tag": "some", "value": None}).value is None
uo_ad = TypeAdapter(m.UnitOpt)
assert uo_ad.validate_python({"tag": "none"}).tag == "none"

# Unhashable Set<List<Int>>
us_ad = TypeAdapter(m.UnhashableSet)
assert us_ad.validate_python([[1, 2], [3]]) == [[1, 2], [3]]
try:
    us_ad.validate_python([[1, 2], [1, 2]])
    raise AssertionError("Expected duplicate list failure")
except ValidationError:
    pass

# Variant model exported in __all__
assert "CollideA" in m.__all__
assert "Collide_A" in m.__all__
print("FIXES_OK")
`,
          dir,
        ],
        { encoding: 'utf8', timeout: 20_000 },
      );
      expect(rt.stderr).toBe('');
      expect(rt.stdout.trim()).toBe('FIXES_OK');
    });
  });

  test('python-app tagged union honors extra_keys reject and omits = none optional defaults', () => {
    const src = `canon 0.9
area py_app_fixes

type Cmd =
  | do_it {
      label: String,
      note: Option<String> = none,
    }
  codec with {
    tag_field: "kind",
    extra_keys: "reject",
    option: "omit",
  }
`;
    const program = checkSpec(src, 'py_app_fixes.canon');
    const area = program.areas.get('py_app_fixes')!;
    const pyCode = generatePythonAppCode({ area, program, options: { codec: DEFAULT_CANON_CONFIG.codec } });
    withTempDir(dir => {
      const modPath = join(dir, 'py_app_fixes_contract.py');
      writeFileSync(modPath, pyCode, 'utf8');
      const res = runPy(
        `
import sys
sys.path.insert(0, sys.argv[1])
import py_app_fixes_contract as m

r1 = m.decode_cmd({"kind": "do_it", "label": "ok"})
assert r1.ok and "note" not in r1.value, r1
# Re-decode roundtrip must succeed!
r2 = m.decode_cmd(r1.value)
assert r2.ok and "note" not in r2.value
# Tagged extra_keys='reject' rejects unknown key
r3 = m.decode_cmd({"kind": "do_it", "label": "ok", "extra": 1})
assert not r3.ok, r3
# Explicit None still rejected under option='omit'
r4 = m.decode_cmd({"kind": "do_it", "label": "ok", "note": None})
assert not r4.ok, r4
print("APP_FIXES_OK")
`,
        [dir],
      );
      expect(res.stderr).toBe('');
      expect(res.stdout.trim()).toBe('APP_FIXES_OK');
    });
  });
  });
});
