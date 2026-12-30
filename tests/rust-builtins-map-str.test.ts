import { describe, expect, test } from 'bun:test';
import { checkProgram, parse, type CheckedFileInput } from '../src/core/index.ts';
import { emitRustBuiltinCall } from '../src/targets/rust/codegen/expr-builtins.ts';
import type { RsCompileContext } from '../src/targets/rust/codegen/context.ts';
import { compileRustFamily } from '../src/targets/rust/family.ts';
import { runRustGeneratedModule } from './consolidation/observation-runner.ts';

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

describe('Rust codegen builtins: concat_str, Map put / remove / entries / values / map_empty', () => {
  test('rust-app compiles and matches Core semantics on strings, BTreeMaps, custom keys/values, and state fields', async () => {
    const spec = `canon 1.0
area map_str_demo

const PREFIX: String = "cfg:"

pub enum Role = admin | editor | viewer
pub record EntryMeta { label: String, weight: Int }

state {
  default_key: String = "seed",
  default_val: Int = 10,
  items: Map<String, Int> = map_empty(),
}

pub rule make_key(ns: String, name: String) -> String
  because "Combine prefix, namespace, and name using concat_str."
  = concat_str(concat_str(PREFIX, concat_str(ns, "/")), name)

pub rule dup_concat(s: String) -> String
  because "Reuse the same String local in both concat_str operands."
  = concat_str(s, s)

pub rule build_from_empty(k: String, v: Int) -> Map<String, Int>
  because "Construct a map from map_empty using put."
  = let m = put(map_empty(), k, v); m

pub rule put_and_keep_original(m: Map<String, Int>, k: String, v: Int) -> (Int, Int, Option<Int>, Option<Int>)
  because "Verify put is immutable and does not move local arguments."
  = let m2 = put(m, k, v);
    (size(m), size(m2), get(m, k), get(m2, k))

pub rule remove_and_keep_original(m: Map<String, Int>, k: String) -> (Int, Int, Option<Int>, Option<Int>)
  because "Verify remove is immutable and leaves original map intact."
  = let m2 = remove(m, k);
    (size(m), size(m2), get(m, k), get(m2, k))

pub rule sorted_entries(m: Map<String, Int>) -> List<(String, Int)>
  because "Return deterministic sorted entries."
  = entries(m)

pub rule distinct_values(m: Map<String, Int>) -> Set<Int>
  because "Return deduplicated Set of map values matching Core/TS/Python."
  = values(m)

pub rule custom_map_roundtrip(r: Role, lbl: String) -> List<(Role, EntryMeta)>
  because "Verify put/remove/entries on BTreeMap with custom enum key and record value."
  = let m0: Map<Role, EntryMeta> = map_empty();
    let m1 = put(m0, viewer, { label: "v", weight: 1 });
    let m2 = put(m1, admin, { label: concat_str(PREFIX, lbl), weight: 3 });
    let m3 = put(m2, editor, { label: "e", weight: 2 });
    let m4 = remove(m3, viewer);
    let m5 = put(m4, r, { label: concat_str(lbl, "!"), weight: 9 });
    entries(m5)

pub rule chained_ops(m: Map<String, Int>, k1: String, k2: String, v2: Int) -> (List<(String, Int)>, Set<String>, Set<Int>, Bool)
  because "Chain put, remove, entries, keys, values, and is_empty."
  = let out = put(remove(m, k1), k2, v2);
    (entries(out), keys(out), values(out), is_empty(out))

action seed_state() because "Insert state_field key and value into state.items." {
  state.items := put(state.items, state.default_key, state.default_val)
}

action drop_state_key(k: String) because "Remove a key from state.items." {
  state.items := remove(state.items, k)
}

query state_entries() -> List<(String, Int)> because "Read state.items entries." {
  return entries(state.items)
}

example "concat_str prefix and reuse" because "Core ground truth for concat_str." {
  expect make_key("ui", "theme") == "cfg:ui/theme"
  expect dup_concat("ab") == "abab"
}

example "put and remove preserve immutability" because "Core ground truth for put/remove/entries/values." {
  let m = map_of(["c" -> 2, "a" -> 1, "b" -> 2])
  expect put_and_keep_original(m, "d", 4) == (3, 4, none, some(4))
  expect remove_and_keep_original(m, "a") == (3, 2, some(1), none)
  expect remove_and_keep_original(m, "missing") == (3, 3, none, none)
  expect sorted_entries(m) == [("a", 1), ("b", 2), ("c", 2)]
  expect distinct_values(m) == { 1, 2 }
}
`;

    const { files, mods } = compileRustFiles({ 'map_str_demo.canon': spec }, ['app']);
    const appRs = files.find(f => f.path === 'map_str_demo.rs')!.content;
    const rulesSection = appRs.slice(appRs.indexOf('pub fn fn_make_key'));
    expect(rulesSection.split('pub fn step_')[0]!).not.toContain('WireValue::Null');

    const mainRs = `${mods.join('\n')}
use std::collections::{BTreeMap, BTreeSet};
use map_str_demo::*;

fn main() {
  // concat_str
  assert_eq!(fn_make_key("ui".into(), "theme".into()), "cfg:ui/theme");
  assert_eq!(fn_make_key("".into(), "café".into()), "cfg:/café");
  assert_eq!(fn_dup_concat("ab".into()), "abab");

  // map_empty + put
  let built = fn_build_from_empty("alpha".into(), 42);
  assert_eq!(built, BTreeMap::from([("alpha".to_string(), 42i64)]));

  // put immutability & overwrite
  let m = BTreeMap::from([
    ("c".to_string(), 2i64),
    ("a".to_string(), 1i64),
    ("b".to_string(), 2i64),
  ]);
  assert_eq!(fn_put_and_keep_original(m.clone(), "d".into(), 4), (3, 4, None, Some(4)));
  assert_eq!(fn_put_and_keep_original(m.clone(), "a".into(), 9), (3, 3, Some(1), Some(9)));

  // remove immutability & missing key
  assert_eq!(fn_remove_and_keep_original(m.clone(), "a".into()), (3, 2, Some(1), None));
  assert_eq!(fn_remove_and_keep_original(m.clone(), "missing".into()), (3, 3, None, None));

  // entries sorted by BTreeMap key order
  assert_eq!(
    fn_sorted_entries(m.clone()),
    vec![("a".to_string(), 1i64), ("b".to_string(), 2i64), ("c".to_string(), 2i64)],
  );
  assert_eq!(fn_sorted_entries(BTreeMap::new()), Vec::<(String, i64)>::new());

  // values returns deduplicated sorted BTreeSet
  assert_eq!(fn_distinct_values(m.clone()), BTreeSet::from([1i64, 2i64]));

  // custom enum key + record value BTreeMap
  let custom = fn_custom_map_roundtrip(Role::Editor, "ed".into());
  assert_eq!(
    custom,
    vec![
      (Role::Admin, EntryMeta { label: "cfg:ed".into(), weight: 3 }),
      (Role::Editor, EntryMeta { label: "ed!".into(), weight: 9 }),
    ],
  );

  // chained ops
  let (es, ks, vs, empty) = fn_chained_ops(m, "b".into(), "d".into(), 2);
  assert_eq!(es, vec![("a".to_string(), 1), ("c".to_string(), 2), ("d".to_string(), 2)]);
  assert_eq!(ks, BTreeSet::from(["a".to_string(), "c".to_string(), "d".to_string()]));
  assert_eq!(vs, BTreeSet::from([1, 2]));
  assert!(!empty);

  // stateful actions using state_field in put/remove/entries
  let st0 = create_initial_map_str_demo_state();
  let (st1, _) = match step_map_str_demo_action(&st0, ActionInput::SeedState) {
    StepOutcome::Ok { state, outcome } => (state, outcome),
    StepOutcome::Disabled => panic!("seed_state disabled"),
  };
  assert_eq!(
    run_map_str_demo_query(&st1, QueryInput::StateEntries),
    QueryOutcome::StateEntries(vec![("seed".to_string(), 10i64)]),
  );
  let (st2, _) = match step_map_str_demo_action(&st1, ActionInput::DropStateKey { k: "seed".into() }) {
    StepOutcome::Ok { state, outcome } => (state, outcome),
    StepOutcome::Disabled => panic!("drop_state_key disabled"),
  };
  assert_eq!(
    run_map_str_demo_query(&st2, QueryInput::StateEntries),
    QueryOutcome::StateEntries(Vec::new()),
  );

  println!("\\"RUST_APP_MAP_STR_OK\\"");
}
`;
    const run = await runRustGeneratedModule({ files, mainRs, timeoutMs: 60_000 });
    expect(run.compileOk, run.compileOutput).toBe(true);
    expect(run.runStatus, run.stderr).toBe(0);
    expect(run.parsed).toBe('RUST_APP_MAP_STR_OK');
  }, 60_000);

  test('rs-oracle compiles and passes property laws using concat_str, put, remove, entries, and values', async () => {
    const spec = `canon 1.0
area map_str_oracle

law concat_str_len [pure] because "concat_str preserves combined length and order." {
  for any a: String, b: String:
    concat_str(a, b) != "" or (a == "" and b == "")
}

law map_put_get [pure] because "put inserts the binding retrievable by get without mutating original." {
  for any m: Map<String, Int>, k: String, v: Int:
    get(put(m, k, v), k) == some(v)
}

law map_remove_get [pure] because "remove deletes the key so get returns none." {
  for any m: Map<String, Int>, k: String:
    get(remove(m, k), k) == none
}

law map_entries_size [pure] because "entries length matches map size and values is bounded by size." {
  for any m: Map<String, Int>:
    len(entries(m)) == size(m) and size(values(m)) <= size(m)
}

law map_put_remove_empty [pure] because "put then remove on map_empty leaves an empty map." {
  for any k: String, v: Int:
    is_empty(remove(put(map_empty(), k, v), k))
}
`;

    const { files, mods } = compileRustFiles({ 'map_str_oracle.canon': spec }, ['oracle']);
    const oracleRs = files.find(f => f.path === 'map_str_oracle_oracle.rs')!.content;
    expect(oracleRs).toContain('format!("{}{}"');
    expect(oracleRs).toContain('.insert(');
    expect(oracleRs).toContain('.remove(');
    expect(oracleRs).toContain('.iter().map(|(_k, _v)| (_k.clone(), _v.clone())).collect::<Vec<_>>()');

    const mainRs = `${mods.join('\n')}
fn main() {
  let summary = map_str_oracle_oracle::run_oracle_summary(7, 40);
  let json = summary.to_json_string();
  println!("{json}");
}
`;
    const run = await runRustGeneratedModule({ files, mainRs, timeoutMs: 60_000 });
    expect(run.compileOk, run.compileOutput).toBe(true);
    expect(run.runStatus, run.stderr).toBe(0);
    const parsed = run.parsed as {
      obligations: { id: string; law: string; status: string }[];
      witnesses: unknown[];
    };
    expect(parsed.obligations.length).toBe(5);
    expect(parsed.witnesses).toEqual([]);
    for (const ob of parsed.obligations) {
      expect(ob.status, `${ob.law}: ${ob.status}`).toBe('ob_covered');
    }
  }, 60_000);

  test('review fixes: paren/if/match/let owned args, unconstrained map_empty, List concat, Bytes Ord in values, and has parens', async () => {
    const spec = `canon 1.0
area rust_review_fixes

pub record Blob { tag: String, data: Bytes }

pub rule put_paren_reuse(m: Map<String, String>, k: String, v: String) -> (Map<String, String>, String, String)
  because "Unwrap parenthesized args in put without moving k or v."
  = let m2 = put(m, (k), (v));
    (m2, k, v)

pub rule put_if_reuse(m: Map<String, String>, cond: Bool, k1: String, k2: String, v1: String, v2: String) -> (Map<String, String>, String, String, String, String)
  because "Clone move-prone leaves inside if arms passed to put."
  = let m2 = put(m, if cond then k1 else k2, if cond then v1 else v2);
    (m2, k1, k2, v1, v2)

pub rule put_match_let_reuse(m: Map<String, String>, opt: Option<String>, fallback: String, v: String) -> (Map<String, String>, Option<String>, String, String)
  because "Clone move-prone leaves inside match/let passed to put."
  = let m2 = put(m, match opt { | some(let x) => x | none => fallback }, let t = v; t);
    (m2, opt, fallback, v)

pub rule unconstrained_empty_map_ops() -> (Bool, Int, Int, Int, Int, List<(String, Int)>, Set<String>, Set<Int>)
  because "Unconstrained map_empty passed to size/is_empty/keys/values/entries must not fail E0282."
  = (
      is_empty(map_empty()),
      size(map_empty()),
      size(keys(map_empty())),
      size(values(map_empty())),
      len(entries(map_empty())),
      entries(map_empty()),
      keys(map_empty()),
      values(map_empty())
    )

pub rule list_concat_reuse(a: List<Int>, b: List<Int>) -> (List<Int>, List<Int>, List<Int>)
  because "concat lowers as List concatenation without moving operands."
  = let c = concat(a, b);
    (c, a, b)

pub rule blob_map_values(m: Map<String, Blob>) -> (Set<Blob>, List<(String, Blob)>)
  because "Records containing Bytes derive Ord so values() collects into BTreeSet."
  = (values(m), entries(m))
`;

    const { files, mods } = compileRustFiles({ 'rust_review_fixes.canon': spec }, ['app']);
    const mainRs = `${mods.join('\n')}
use std::collections::{BTreeMap, BTreeSet};
use rust_review_fixes::*;

fn main() {
  // HIGH #1: paren / if / match / let owned args
  let m0: BTreeMap<String, String> = BTreeMap::new();
  let (m1, k, v) = fn_put_paren_reuse(m0.clone(), "k".into(), "v".into());
  assert_eq!(m1.get("k").map(String::as_str), Some("v"));
  assert_eq!((k.as_str(), v.as_str()), ("k", "v"));

  let (m2, k1, k2, v1, v2) = fn_put_if_reuse(m0.clone(), true, "a".into(), "b".into(), "va".into(), "vb".into());
  assert_eq!(m2.get("a").map(String::as_str), Some("va"));
  assert_eq!((k1.as_str(), k2.as_str(), v1.as_str(), v2.as_str()), ("a", "b", "va", "vb"));

  let (m3, opt, fb, vv) = fn_put_match_let_reuse(m0.clone(), Some("s".into()), "f".into(), "vv".into());
  assert_eq!(m3.get("s").map(String::as_str), Some("vv"));
  assert_eq!((opt, fb.as_str(), vv.as_str()), (Some("s".to_string()), "f", "vv"));

  let (m4, opt2, fb2, vv2) = fn_put_match_let_reuse(m0, None, "f".into(), "vv".into());
  assert_eq!(m4.get("f").map(String::as_str), Some("vv"));
  assert_eq!((opt2, fb2.as_str(), vv2.as_str()), (None, "f", "vv"));

  // HIGH #2: unconstrained map_empty ops
  let (emp, sz, ksz, vsz, elen, es, ks, vs) = fn_unconstrained_empty_map_ops();
  assert!(emp);
  assert_eq!((sz, ksz, vsz, elen), (0, 0, 0, 0));
  assert!(es.is_empty() && ks.is_empty() && vs.is_empty());

  // HIGH #3: List concat without moving operands
  let (joined, a, b) = fn_list_concat_reuse(vec![1, 2], vec![3, 4]);
  assert_eq!(joined, vec![1, 2, 3, 4]);
  assert_eq!((a, b), (vec![1, 2], vec![3, 4]));

  // MEDIUM #4: Bytes-bearing record supports Ord in BTreeSet via values()
  let b1 = Blob { tag: "t1".into(), data: vec![1u8, 2u8] };
  let b2 = Blob { tag: "t2".into(), data: vec![3u8] };
  let bm = BTreeMap::from([
    ("k1".to_string(), b1.clone()),
    ("k2".to_string(), b1.clone()),
    ("k3".to_string(), b2.clone()),
  ]);
  let (bvals, bentries) = fn_blob_map_values(bm);
  assert_eq!(bvals, BTreeSet::from([b1.clone(), b2.clone()]));
  assert_eq!(bentries.len(), 3);

  println!("\\"RUST_REVIEW_FIXES_OK\\"");
}
`;
    const run = await runRustGeneratedModule({ files, mainRs, timeoutMs: 60_000 });
    expect(run.compileOk, run.compileOutput).toBe(true);
    expect(run.runStatus, run.stderr).toBe(0);
    expect(run.parsed).toBe('RUST_REVIEW_FIXES_OK');

    // LOW: consistent parenthesization in both branches of `has`
    const dummyCtx = {} as RsCompileContext;
    const dummySpan = { start: { line: 1, col: 1, offset: 0 }, end: { line: 1, col: 1, offset: 0 } };
    const mapArg = { kind: 'local' as const, name: 'm', type: { kind: 'map' as const, key: { kind: 'string' as const }, value: { kind: 'int' as const } }, span: dummySpan };
    const setArg = { kind: 'local' as const, name: 's', type: { kind: 'set' as const, elem: { kind: 'string' as const } }, span: dummySpan };
    const keyArg = { kind: 'local' as const, name: 'k', type: { kind: 'string' as const }, span: dummySpan };
    const emit = (e: { kind: string; name?: string }) => e.name ?? 'x';
    expect(emitRustBuiltinCall('has', [mapArg, keyArg], emit as never, dummyCtx)).toBe('(m).contains_key(&(k))');
    expect(emitRustBuiltinCall('has', [setArg, keyArg], emit as never, dummyCtx)).toBe('(s).contains(&(k))');
  }, 60_000);
});
