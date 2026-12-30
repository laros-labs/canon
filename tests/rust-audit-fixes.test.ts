import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkProgram, parse, type CheckedFileInput } from '../src/core/index.ts';
import type { IrExpr } from '../src/core/ir/types.ts';
import { emitRustBuiltinCall } from '../src/targets/rust/codegen/expr-builtins.ts';
import type { RsCompileContext } from '../src/targets/rust/codegen/context.ts';
import { compileRustPat } from '../src/targets/rust/codegen/patterns.ts';
import { compileRustFamily } from '../src/targets/rust/family.ts';

function compileRustFiles(
  sources: Readonly<Record<string, string>>,
  features: readonly ('app' | 'oracle' | 'store' | 'validator')[],
) {
  const inputs: CheckedFileInput[] = Object.entries(sources).map(([file, src]) => {
    const p = parse(src, file, { checkFileName: false });
    if (p.ast === null || p.diagnostics.some(d => d.severity === 'error')) {
      throw new Error(`Parse error in ${file}: ${p.diagnostics.map(d => `${d.code}: ${d.message}`).join('; ')}`);
    }
    return { file, ast: p.ast };
  });
  const checked = checkProgram(inputs);
  const errs = checked.diagnostics.filter(d => d.severity === 'error');
  if (errs.length > 0 || checked.program === null) {
    throw new Error(`Check errors: ${errs.map(d => `${d.code}: ${d.message}`).join('; ')}`);
  }
  const emitted = compileRustFamily(checked.program, { features: [...features], defaultOutDir: 'gen' });
  const files: { path: string; content: string }[] = [];
  const mods: string[] = [];
  for (const f of emitted) {
    const base = f.path.split('/').pop()!;
    const modName =
      base === '_runtime.canon.rs'
        ? '_runtime'
        : base
            .replace(/\.oracle\.canon\.rs$/, '_oracle')
            .replace(/\.serde\.canon\.rs$/, '_serde')
            .replace(/\.store\.canon\.rs$/, '_store')
            .replace(/\.canon\.rs$/, '');
    files.push({ path: `${modName}.rs`, content: f.content });
    mods.push(`mod ${modName};`);
  }
  return { files, mods, program: checked.program };
}

describe('Rust second-pass audit fixes (#15)', () => {
  test('CRITICAL #1 & #2, HIGH #3-#6, MEDIUM #7-#8 compile with -D warnings and match Core semantics', async () => {
    const spec = `canon 1.0
area audit_demo

pub enum Role = admin | editor | viewer
pub enum Perm = read | write | exec
pub lattice Level = low < mid < high
pub type Wrap =
  | w_str(String)
  | w_num(Int)
pub record WithAnon { inner: { x: Int, y: Int } }
pub entity Item {
  label: String,
  secret: String,
}
pub view PublicItem of Item for (is_admin: Bool) because "Public projection for Item." {
  keep label
  redact secret when is_admin
}

type NonEmpty = String where len(self) > 0

state {
  tag: String = "init",
  tags: List<String> = ["a", "b"],
  nums: List<Int> = [1, 2, 3],
  num_set: Set<Int> = {1, 2},
  opt_s: Option<String> = some("hi"),
  iv: Interval<Int> = interval_of(1, 5),
  lvl: Level = low,
  lvls: List<Level> = [low, mid],
}

pub rule str_len(s: String) -> Int
  because "Unicode code point length."
  = len(s)

pub rule refined_str_len(s: NonEmpty) -> Int
  because "Refined string code point length."
  = len(s)

pub rule list_len(xs: List<Int>) -> Int
  because "List length."
  = len(xs)

pub rule bytes_len(b: Bytes) -> Int
  because "Bytes length."
  = len(b)

pub rule set_grid(roles: Set<Role>) -> Int
  because "Multi-row exact-set decision grid."
  = match by priority roles {
    | {} => 0
    | {admin} => 1
    | {editor, viewer} => 2
    | _ => 3
  }

pub rule pair_set_grid(roles: Set<Role>, perms: Set<Perm>) -> Int
  because "Two set patterns in the same row avoid duplicate _set_pat."
  = match by priority (roles, perms) {
    | tuple({admin}, {read, write}) => 10
    | tuple({editor}, {read}) => 20
    | _ => 30
  }

pub rule any_of_sets(roles: Set<Role>) -> Bool
  because "any_of with set patterns expands safely."
  = match by priority roles {
    | {admin}, {editor} => true
    | _ => false
  }

pub enum TinyRole = ra | rb

pub grid role_bool_set_grid(roles: Set<TinyRole>) -> Int
  because "Exhaustive disjoint exact-set grid exercises rules-cases.ts."
{
  | roles    | => code |
  | {}       | => 0    |
  | {ra}     | => 1    |
  | {rb}     | => 2    |
  | {ra, rb} | => 3    |
}

pub rule combinator_reuse(xs: List<String>, init: String) -> (Int, Int, Int, Int, Int, Int, Int, Bool, Bool, Bool, Int, Int, String)
  because "Reuse xs and init across all 14 list_* combinators."
  = let mapped = list_map(xs, fn(x) => len(x));
    let filtered = list_filter(xs, fn(x) => len(x) > 1);
    let flat = list_flat_map(xs, fn(x) => [x, x]);
    let folded = list_fold(xs, init, fn(acc, x) => concat_str(acc, x));
    let any_ok = list_any(xs, fn(x) => len(x) == 2);
    let all_ok = list_all(xs, fn(x) => len(x) >= 1);
    let cnt = list_count(xs, fn(x) => len(x) > 1);
    let found = is_some(list_find(xs, fn(x) => x == "ab"));
    let part = list_partition(xs, fn(x) => x == "a");
    let dedup = list_dedup_by(xs, fn(x) => x);
    let grp = list_group_by(xs, fn(x) => x);
    let sorted = list_sort_by(xs, fn(x) => len(x));
    let min_x = list_min_by(xs, fn(x) => len(x));
    let max_x = list_max_by(xs, fn(x) => len(x));
    (
      len(xs) + len(mapped),
      len(filtered),
      len(flat),
      len(folded) + len(init),
      cnt + len(part.0) + len(part.1),
      len(dedup),
      size(grp),
      any_ok,
      all_ok,
      found,
      len(sorted),
      (if is_some(min_x) then 1 else 0) + (if is_some(max_x) then 1 else 0),
      folded
    )

pub rule collection_reuse(xs: List<String>, opt: Option<String>, iv: Interval<Int>) -> (Int, Int, Int, Int, Bool, Bool, Bool, Bool, Bool)
  because "Comprehensions and extended builtins never move reused locals."
  = let m = map_of([x -> len(x) for x in xs where len(x) > 0]);
    let s = to_set(xs);
    let l = to_list(s);
    let taken = list_take(xs, 1);
    let u = unwrap_or(opt, "fallback");
    let w1 = w_str(concat_str(u, ""));
    let w2 = w_str(u);
    let ov = interval_overlaps(iv, iv);
    let emp = interval_is_empty(iv);
    let ct = interval_contains(iv, iv);
    let ce = interval_contains_elem(iv, 2);
    let adj = interval_adjacent(iv, interval_of(5, 8));
    let span_v = interval_span(iv);
    let inter_v = interval_intersect(iv, interval_of(2, 6));
    let chk = starts_with(if ov then u else "no", "h");
    (
      len(xs) + size(m),
      size(s) + len(l) + len(taken),
      len(u),
      if is_some(inter_v) then span_v else 0,
      ov,
      emp,
      ct,
      ce,
      adj and chk and is_some(some((u))) and w1 == w2
    )

action touch_state(c: Bool) -> String because "Exercise state_field ownership in actions." {
  let o1 = some(state.tag)
  let o2: Result<String, String> = ok(state.tag)
  let o3: Result<String, String> = err(state.tag)
  let m = list_map(state.tags, fn(x) => concat_str(x, state.tag))
  let f = list_fold(state.tags, state.tag, fn(acc, x) => concat_str(acc, x))
  let tk = list_take(state.tags, 1)
  let iv_e = interval_is_empty(state.iv)
  let mx = max_of(state.nums, 0)
  let mn = min_of(state.nums, 0)
  let jo = join_of(state.lvls, state.lvl)
  let me = meet_of(state.lvls, state.lvl)
  let ts = to_set(state.tags)
  let tl = to_list(state.num_set)
  let uo = unwrap_or(state.opt_s, state.tag)
  state.tag := state.tag
  return if c and not iv_e and is_some(o1) and is_ok(o2) and is_err(o3) and mx >= mn and len(m) + len(f) + len(tk) + size(ts) + len(tl) >= 0 and me <= jo then uo else state.tag
}

query read_state_tag() -> String because "Return state_field directly from query." {
  return state.tag
}

query check_item_live(it: Item) -> Bool because "Core builtin live()." {
  return live(it)
}

pub rule empty_literals() -> (Int, Int, Bool, Int, Bool, Bool)
  because "All 6 empty-literal polymorphic cases compile without E0282."
  = (
      len([]),
      size({}),
      is_empty({}),
      size(map_of([])),
      is_none(none),
      is_none(first([]))
    )

pub rule str_case(s: String) -> (String, String)
  because "lower_ascii and upper_ascii."
  = (lower_ascii(s), upper_ascii(s))

pub rule result_checks(r: Result<Int, String>) -> (Bool, Bool)
  because "is_ok and is_err."
  = (is_ok(r), is_err(r))

pub rule list_ops(xs: List<Int>, xss: List<List<Int>>) -> (Option<Int>, Option<Int>, List<Int>, List<Int>, List<Int>)
  because "nth, slice, and flatten."
  = (nth(xs, 1), nth(xs, -1), slice(xs, 1, 3), slice(xs, 3, 1), flatten(xss))

pub rule set_ops(a: Set<Int>, b: Set<Int>, sets: List<Set<Int>>) -> (Bool, Bool, Set<Int>)
  because "subset_of, disjoint, and union_all."
  = (subset_of(a, b), disjoint(a, b), union_all(sets))

pub rule lattice_bounds() -> (Level, Level)
  because "bottom and top."
  = (bottom(Level), top(Level))

pub rule anon_ints() -> { x: Int, y: Int }
  because "Anon record with Int fields."
  = { x: 1, y: 2 }

pub rule anon_strs() -> { x: String, y: String }
  because "Anon record with String fields sharing names with anon_ints."
  = { x: "a", y: "b" }

pub rule values_of_with_anon(m: Map<String, WithAnon>) -> Set<WithAnon>
  because "WithAnon derives Ord even though inner is an anonymous record."
  = values(m)

example "Core ground truth for Unicode len" because "Matches compiled Rust." {
  expect str_len("café") == 4
  expect set_grid({editor, viewer}) == 2
  expect pair_set_grid({admin}, {read, write}) == 10
  expect any_of_sets({editor}) == true
  expect any_of_sets({viewer}) == false
}
`;

    const { files, mods } = compileRustFiles({ 'audit_demo.canon': spec }, ['app']);
    const main = `
use std::collections::{BTreeMap, BTreeSet};
${mods.join('\n')}
use audit_demo::*;

fn main() {
    // CRITICAL #1
    assert_eq!(fn_str_len("café".to_string()), 4);
    assert_eq!(fn_str_len("🚀a".to_string()), 2);
    assert_eq!(fn_refined_str_len("café".to_string()), 4);
    assert_eq!(fn_list_len(vec![1, 2, 3]), 3);
    assert_eq!(fn_bytes_len(vec![0xaa, 0xbb]), 2);

    // CRITICAL #2
    assert_eq!(fn_set_grid(BTreeSet::new()), 0);
    assert_eq!(fn_set_grid(BTreeSet::from([Role::Admin])), 1);
    assert_eq!(fn_set_grid(BTreeSet::from([Role::Editor, Role::Viewer])), 2);
    assert_eq!(fn_set_grid(BTreeSet::from([Role::Viewer])), 3);
    assert_eq!(fn_pair_set_grid(BTreeSet::from([Role::Admin]), BTreeSet::from([Perm::Read, Perm::Write])), 10);
    assert_eq!(fn_pair_set_grid(BTreeSet::from([Role::Editor]), BTreeSet::from([Perm::Read])), 20);
    assert_eq!(fn_pair_set_grid(BTreeSet::from([Role::Viewer]), BTreeSet::from([Perm::Exec])), 30);
    assert_eq!(fn_role_bool_set_grid(BTreeSet::new()), 0);
    assert_eq!(fn_role_bool_set_grid(BTreeSet::from([TinyRole::Ra])), 1);
    assert_eq!(fn_role_bool_set_grid(BTreeSet::from([TinyRole::Rb])), 2);
    assert_eq!(fn_role_bool_set_grid(BTreeSet::from([TinyRole::Ra, TinyRole::Rb])), 3);

    // MEDIUM #7
    assert!(fn_any_of_sets(BTreeSet::from([Role::Admin])));
    assert!(fn_any_of_sets(BTreeSet::from([Role::Editor])));
    assert!(!fn_any_of_sets(BTreeSet::from([Role::Viewer])));
    assert!(!fn_any_of_sets(BTreeSet::new()));

    // HIGH #3
    let comb = fn_combinator_reuse(vec!["a".into(), "ab".into(), "a".into()], "z".into());
    assert_eq!(comb.0, 6);
    assert_eq!(comb.5, 2);
    assert_eq!(comb.6, 2);
    assert_eq!(comb.12, "zaaba");

    let coll = fn_collection_reuse(vec!["hi".into(), "there".into()], Some("hello".into()), _runtime::CanonInterval::new(1, 5).unwrap());
    assert_eq!(coll.0, 4);
    assert!(coll.4 && !coll.5 && coll.6 && coll.7 && coll.8);

    let st = create_initial_audit_demo_state();
    assert_eq!(run_audit_demo_query(&st, QueryInput::ReadStateTag), QueryOutcome::ReadStateTag("init".into()));
    match step_audit_demo_action(&st, ActionInput::TouchState { c: true }) {
        StepOutcome::Ok { state, outcome } => {
            assert_eq!(state.tag, "init");
            assert_eq!(outcome, ActionOutcome::TouchState("hi".into()));
        }
        other => panic!("expected Ok, got {:?}", other),
    }

    // HIGH #4
    assert_eq!(fn_empty_literals(), (0, 0, true, 0, true, true));

    // HIGH #5
    assert_eq!(fn_str_case("AbC".into()), ("abc".into(), "ABC".into()));
    assert_eq!(fn_result_checks(Ok(1)), (true, false));
    assert_eq!(fn_result_checks(Err("e".into())), (false, true));
    assert_eq!(fn_list_ops(vec![10, 20, 30], vec![vec![1, 2], vec![3]]), (Some(20), None, vec![20, 30], vec![], vec![1, 2, 3]));
    assert_eq!(
        fn_set_ops(BTreeSet::from([1, 2]), BTreeSet::from([1, 2, 3]), vec![BTreeSet::from([1]), BTreeSet::from([2, 3])]),
        (true, false, BTreeSet::from([1, 2, 3]))
    );
    assert_eq!(fn_lattice_bounds(), (Level::Low, Level::High));

    // HIGH #6
    let ai = fn_anon_ints();
    let astr = fn_anon_strs();
    assert_eq!((ai.x, ai.y), (1, 2));
    assert_eq!((astr.x.as_str(), astr.y.as_str()), ("a", "b"));
    let mut wm = BTreeMap::new();
    wm.insert("k".into(), WithAnon { inner: ai });
    assert_eq!(fn_values_of_with_anon(wm).len(), 1);

    // MEDIUM #8: View struct derives Eq, PartialOrd, Ord, Hash
    let item_row = ItemRow { label: "lbl".into(), secret: "sec".into() };
    let v = project_public_item(&item_row, false);
    let mut vs: BTreeSet<PublicItem> = BTreeSet::new();
    vs.insert(v);
    assert_eq!(vs.len(), 1);
    let mut rs: BTreeSet<ItemRow> = BTreeSet::new();
    rs.insert(item_row);
    assert_eq!(rs.len(), 1);

    println!("AUDIT_OK");
}
`;
    const dir = mkdtempSync(join(tmpdir(), 'canon-rust-audit-'));
    try {
      for (const f of files) writeFileSync(join(dir, f.path), f.content);
      writeFileSync(join(dir, 'main.rs'), main);
      const bin = join(dir, 'audit_bin');
      execFileSync('rustc', ['--edition', '2024', '-D', 'warnings', join(dir, 'main.rs'), '-o', bin], {
        stdio: 'pipe',
        timeout: 60_000,
      });
      const out = execFileSync(bin, [], { encoding: 'utf8', timeout: 30_000 });
      expect(out.trim()).toBe('AUDIT_OK');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test('MEDIUM #7 & LOW: unit checks for __unwrap_some, any_of guard/unbox preservation, and outer parens', () => {
    const ctx = {
      program: { areas: new Map(), order: [], graph: { deps: new Map(), revDeps: new Map() } },
      areaName: 'a',
      codec: {},
      intType: 'i64',
      stripGhost: false,
      rsNameByKey: new Map(),
      ruleFnByKey: new Map(),
      variantNameByKey: new Map(),
      recursiveTypes: new Set(),
      recursiveEdgeKeys: new Set(),
      usedRuntimeHelpers: new Set(),
      vars: new Map(),
      varTypes: new Map(),
      tmpCounter: { value: 0 },
    } as unknown as RsCompileContext;
    const mkLocal = (name: string, kind: 'string' | 'int' | 'set' | 'option' | 'tuple' = 'string'): IrExpr => ({
      kind: 'local',
      name,
      span: { start: { line: 1, col: 1, offset: 0 }, end: { line: 1, col: 2, offset: 1 } },
      type:
        kind === 'set'
          ? { kind: 'set', elem: { kind: 'int' } }
          : kind === 'option'
            ? { kind: 'option', elem: { kind: 'string' } }
            : kind === 'tuple'
              ? { kind: 'tuple', elems: [{ kind: 'int' }, { kind: 'string' }] }
              : { kind },
    });
    const emit = (e: IrExpr) => (e.kind === 'local' ? e.name : 'x');

    // LOW: outer parens around receivers and arguments
    expect(emitRustBuiltinCall('is_empty', [mkLocal('s', 'set')], emit, ctx)).toBe('(s).is_empty()');
    expect(emitRustBuiltinCall('abs', [mkLocal('n', 'int')], emit, ctx)).toBe('(n).abs()');
    expect(emitRustBuiltinCall('contains', [mkLocal('a'), mkLocal('b')], emit, ctx)).toBe('(a).contains(&(b))');
    expect(emitRustBuiltinCall('starts_with', [mkLocal('a'), mkLocal('b')], emit, ctx)).toBe('(a).starts_with((b).as_str())');
    expect(emitRustBuiltinCall('ends_with', [mkLocal('a'), mkLocal('b')], emit, ctx)).toBe('(a).ends_with((b).as_str())');
    expect(emitRustBuiltinCall('lower_ascii', [mkLocal('a')], emit, ctx)).toBe('(a).to_ascii_lowercase()');
    expect(emitRustBuiltinCall('upper_ascii', [mkLocal('a')], emit, ctx)).toBe('(a).to_ascii_uppercase()');
    expect(emitRustBuiltinCall('trim', [mkLocal('a')], emit, ctx)).toBe('(a).trim().to_string()');
    expect(emitRustBuiltinCall('union', [mkLocal('a', 'set'), mkLocal('b', 'set')], emit, ctx)).toBe('(a).union(&(b)).cloned().collect::<BTreeSet<_>>()');
    expect(emitRustBuiltinCall('intersect', [mkLocal('a', 'set'), mkLocal('b', 'set')], emit, ctx)).toBe('(a).intersection(&(b)).cloned().collect::<BTreeSet<_>>()');
    expect(emitRustBuiltinCall('diff', [mkLocal('a', 'set'), mkLocal('b', 'set')], emit, ctx)).toBe('(a).difference(&(b)).cloned().collect::<BTreeSet<_>>()');
    expect(emitRustBuiltinCall('fst', [mkLocal('p', 'tuple')], emit, ctx)).toBe('(p).0.clone()');
    expect(emitRustBuiltinCall('snd', [mkLocal('p', 'tuple')], emit, ctx)).toBe('(p).1.clone()');
    expect(emitRustBuiltinCall('__unwrap_some', [mkLocal('o', 'option')], emit, ctx)).toContain('(o).clone().expect(');

    // MEDIUM #7: compileRustPat preserves guard & orAlts on any_of with set patterns
    const span = { file: 'a.canon', start: { line: 1, col: 1, offset: 0 }, end: { line: 1, col: 2, offset: 1 } };
    const pat = compileRustPat(
      {
        kind: 'any_of',
        span,
        type: { kind: 'set', elem: { kind: 'string' } },
        items: [
          { kind: 'set', span, type: { kind: 'set', elem: { kind: 'string' } }, items: ['a'], elemType: { kind: 'string' } },
          { kind: 'set', span, type: { kind: 'set', elem: { kind: 'string' } }, items: ['b'], elemType: { kind: 'string' } },
        ],
      },
      ctx,
    );
    expect(pat.guard).toBeDefined();
    expect(pat.orAlts?.length).toBe(2);
    expect(pat.orAlts![0]!.pattern).not.toBe(pat.orAlts![1]!.pattern);
  });
});
