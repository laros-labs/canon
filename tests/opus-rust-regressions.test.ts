import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { checkProgram, parse, type CheckedFileInput } from '../src/core/index.ts';
import { compileRustFamily } from '../src/targets/rust/family.ts';
import { runRustGeneratedModule } from './consolidation/observation-runner.ts';

const ROOT = resolve(import.meta.dirname, '..');

function compileRustFiles(sources: Readonly<Record<string, string>>, features: readonly ('app' | 'store' | 'validator')[]) {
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
            .replace(/\.serde\.canon\.rs$/, '_serde')
            .replace(/\.store\.canon\.rs$/, '_store')
            .replace(/\.canon\.rs$/, '');
    files.push({ path: `${modName}.rs`, content: f.content });
    mods.push(`mod ${modName};`);
  }
  return { files, mods };
}

describe('Opus Rust codegen regressions (#177)', () => {
  test('P0 #1, P1 #2/#4/#5/#6/#7/#8/#9/#10, and P2s compile & run under rustc --edition 2024', async () => {
    const mainSpec = `canon 1.0
area shop
  codec with { option: "omit" }
enum ShopErr = locked | dup_code
type Price = Decimal(6, 2)
record Inner { price: Price }
pub record Outer { inner: Inner, note: Option<String> }
pub rec type Expr depth 2 = | lit(Int) | neg(Expr)
pub record Defaults {
  s: Set<Int>,
  o: Option<Int>,
  l: List<Int>,
  t: (Int, Bool),
}
entity Item {
  var id: Int,
  var code: String,
  ghost audit: Int,
  unique by_code(code)
}
state {
  total: Int = 0,
  is_locked: Bool = false,
  defaults: Defaults = { s: { 1, 2 }, o: some(7), l: [3, 4], t: (5, true) },
}
action add_item(c: String) -> Item ! ShopErr because "Create item and update total." {
  refuse when state.is_locked => locked
  let it = create Item { id: 1, code: c, audit: 0 }
  state.total := state.total + 1
  return it
}
action lock_shop() because "Lock shop." { state.is_locked := true }
action rename_item(it: Item, new_code: String) because "Rename item." { it.code := new_code }
action bump_all() because "For-each bump." { for each x in instances(Item) { x.id := x.id + 1 } }
action drop_item(it: Item) because "Destroy item." { destroy it }
query item_count() -> Int because "Scan item count." { return size(scan_all(Item)) }
pub rule roundtrip_outer(o: Outer) -> Outer because "Outer pass-through." = o
`;
    const namesSpec = `canon 1.0
area edge_names
pub enum Collide = | x_1 | x1
pub record Vec { item: Int }
pub record Box { b: BTreeMap }
pub record BTreeMap { s: String }
pub record BTreeSet { n: Int }
`;
    const routing = readFileSync(join(ROOT, 'examples/routing.canon'), 'utf8');
    const mergeGate = readFileSync(join(ROOT, 'examples/merge_gate.canon'), 'utf8');
    const v09Show = readFileSync(join(ROOT, 'examples/v09_showcase.canon'), 'utf8');

    const { files, mods } = compileRustFiles(
      {
        'shop.canon': mainSpec,
        'edge_names.canon': namesSpec,
        'routing.canon': routing,
        'merge_gate.canon': mergeGate,
        'v09_showcase.canon': v09Show,
      },
      ['app', 'store'],
    );
    const mainRs = `${mods.join('\n')}
use shop::*;
use shop_store::{InMemoryShopStore, ShopReadStore, ShopStorePort};
fn main() {
  // P0 #1: stateful step_shop_action, refusal rollback, query, decode_action_input/query_input
  let st0 = create_initial_shop_state();
  let inp = decode_action_input(&_runtime::WireValue::parse_json(r#"{"action":"add_item","args":{"c":"A"}}"#).unwrap()).expect("decode action");
  let q_inp = decode_query_input(&_runtime::WireValue::parse_json(r#"{"query":"item_count","args":{}}"#).unwrap()).expect("decode query");
  let (s1, out1) = match step_shop_action(&st0, inp) { StepOutcome::Ok { state, outcome } => (state, outcome), _ => panic!("add_item disabled") };
  assert!(matches!(out1, ActionOutcome::AddItem(Ok(_))));
  assert_eq!(run_shop_query(&s1, q_inp), QueryOutcome::ItemCount(1));
  let s2 = match step_shop_action(&s1, ActionInput::LockShop) { StepOutcome::Ok { state, .. } => state, _ => panic!("lock disabled") };
  let (s3, out3) = match step_shop_action(&s2, ActionInput::AddItem { c: "B".into() }) { StepOutcome::Ok { state, outcome } => (state, outcome), _ => panic!("refuse disabled") };
  assert_eq!(out3, ActionOutcome::AddItem(Err(ShopErr::Locked)));
  assert_eq!(s3.total, 1);

  // P1 #6: recursive union depth 2 ok, depth 3 rejected
  assert!(from_json_expr(r#"{"kind":"neg","args":[{"kind":"lit","args":[5]}]}"#).is_ok());
  assert!(from_json_expr(r#"{"kind":"neg","args":[{"kind":"neg","args":[{"kind":"lit","args":[5]}]}]}"#).is_err());

  // P1 #7: option:omit emits no null and round-trips
  let o = Outer { inner: Inner { price: _runtime::CanonDecimal::parse_fixed("12.34", 6, 2).unwrap() }, note: None };
  let w = to_json_outer(&o);
  assert!(!w.contains("null"), "unexpected null in {w}");
  assert_eq!(from_json_outer(&w).unwrap(), o);

  // P2: refinement error path $.inner.price
  let bad = from_json_outer(r#"{"inner":{"price":"12.3"}}"#).unwrap_err();
  assert!(bad.path.contains("inner.price"), "bad path: {}", bad.path);

  // P1 #10: 10k nested '[' rejected with max_json_depth_exceeded
  let deep: String = "[".repeat(10_000) + &"]".repeat(10_000);
  let derr = _runtime::WireValue::parse_json(&deep).unwrap_err();
  assert_eq!(derr.code, "invalid_json", "unexpected err: {:?}", derr);
  assert_eq!(derr.message, "max_json_depth_exceeded", "unexpected err: {:?}", derr);

  // P1 #8 & P2: InMemoryShopStore post-state unique commit + swap + numeric handle ordering
  let mk_row = |handle: &str, id: i64, code: &str| shop_store::ItemRow { handle: handle.into(), id, code: code.into() };
  let mut store = InMemoryShopStore::new(shop_store::ShopState::default());
  let mut b0 = store.begin_tx().unwrap();
  let a = b0.create_item(mk_row("", 1, "X")).unwrap();
  let b = b0.create_item(mk_row("", 2, "Y")).unwrap();
  store.commit_tx(b0).unwrap();
  // Duplicate unique update fails on commit and resets tx_open
  let mut b1 = store.begin_tx().unwrap();
  b1.set_item_code(&b, "X".into()).unwrap();
  assert!(store.commit_tx(b1).is_err());
  // Can open fresh tx after failed commit (tx_open reset) and swap A:X->Z + create C:X
  let mut b2 = store.begin_tx().unwrap();
  b2.set_item_code(&a, "Z".into()).unwrap();
  let _c = b2.create_item(mk_row("", 3, "X")).unwrap();
  store.commit_tx(b2).unwrap();
  // Numeric ordering Item#2 < Item#10
  for i in 4..=10 {
    let mut bi = store.begin_tx().unwrap();
    bi.create_item(mk_row("", i, &format!("K{i}"))).unwrap();
    store.commit_tx(bi).unwrap();
  }
  let listed = store.list_item();
  let i2 = listed.iter().position(|r| r.handle == "Item#2").unwrap();
  let i10 = listed.iter().position(|r| r.handle == "Item#10").unwrap();
  assert!(i2 < i10, "expected Item#2 before Item#10");

  println!("\\"RUST_OPUS_OK\\"");
}
`;
    const run = await runRustGeneratedModule({ files, mainRs, timeoutMs: 60_000 });
    expect(run.compileOk, run.compileOutput).toBe(true);
    expect(run.runStatus, run.stderr).toBe(0);
    expect(run.parsed).toBe('RUST_OPUS_OK');
  }, 60_000);

  test('closed P2 nits (#214): envelope option/conflict/extra, duplicate writes, cross-area pub visibility', async () => {
    const extSpec = `canon 1.0
area ext_types
pub record Token { val: String }
`;
    const useSpec = `canon 1.0
area env_dup
  use ext_types::{ Token }
entity Item {
  var score: Int,
}
state { n: Int = 0 }
action ping(note: Option<String>) because "Default option:null param." {
  state.n := state.n + 1
}
action dup_ent(it: Item) because "Duplicate entity write." {
  for each h in [it, it] { h.score := 1 }
}
action dup_alias(a: Item, b: Item) because "Aliased entity write." {
  a.score := 1
  b.score := 2
}
action mk_item(s: Int) -> Item because "Create item." {
  let it = create Item { score: s }
  return it
}
pub rule echo_tok(t: Token) -> Token because "Cross-area pub rule." = t
`;
    const omitSpec = `canon 1.0
area env_omit
  codec with { option: "omit" }
state { n: Int = 0 }
action ping(note: Option<String>) because "Omit option param." {
  state.n := state.n + 1
}
`;
    const { files, mods } = compileRustFiles({ 'ext_types.canon': extSpec, 'env_dup.canon': useSpec, 'env_omit.canon': omitSpec }, ['app']);
    const mainRs = `${mods.join('\n')}
fn main() {
  // 1. Conflicting args + input rejected
  let e1 = env_dup::decode_action_input(&_runtime::WireValue::parse_json(r#"{"action":"ping","args":{"note":null},"input":{"note":null}}"#).unwrap()).unwrap_err();
  assert_eq!(e1.code, "conflicting_args", "got {:?}", e1);

  // 2. Extra top-level key alongside args rejected
  let e2 = env_dup::decode_action_input(&_runtime::WireValue::parse_json(r#"{"action":"ping","args":{"note":null},"extra":1}"#).unwrap()).unwrap_err();
  assert_eq!(e2.code, "extra_key", "got {:?}", e2);

  // 3. Default option:null requires key (missing_field when omitted)
  let e3 = env_dup::decode_action_input(&_runtime::WireValue::parse_json(r#"{"action":"ping","args":{}}"#).unwrap()).unwrap_err();
  assert_eq!(e3.code, "missing_field", "got {:?}", e3);
  assert!(env_dup::decode_action_input(&_runtime::WireValue::parse_json(r#"{"action":"ping","args":{"note":null}}"#).unwrap()).is_ok());

  // 4. option:omit rejects explicit null (explicit_null) and accepts omission
  let e4 = env_omit::decode_action_input(&_runtime::WireValue::parse_json(r#"{"action":"ping","args":{"note":null}}"#).unwrap()).unwrap_err();
  assert_eq!(e4.code, "explicit_null", "got {:?}", e4);
  assert!(env_omit::decode_action_input(&_runtime::WireValue::parse_json(r#"{"action":"ping","args":{}}"#).unwrap()).is_ok());

  // 5. Duplicate simultaneous entity & state writes return StepOutcome::Disabled
  let st0 = env_dup::create_initial_env_dup_state();
  let (st1, out_mk) = match env_dup::step_env_dup_action(&st0, env_dup::ActionInput::MkItem { s: 0 }) {
    env_dup::StepOutcome::Ok { state, outcome } => (state, outcome),
    _ => panic!("mk_item disabled"),
  };
  let it = match out_mk { env_dup::ActionOutcome::MkItem(h) => h, _ => panic!("wrong outcome") };
  assert!(matches!(env_dup::step_env_dup_action(&st1, env_dup::ActionInput::DupEnt { it: it.clone() }), env_dup::StepOutcome::Disabled));
  assert!(matches!(env_dup::step_env_dup_action(&st1, env_dup::ActionInput::DupAlias { a: it.clone(), b: it }), env_dup::StepOutcome::Disabled));

  // 6. Cross-area pub rule compiled with zero private_interfaces warnings
  let tok = env_dup::fn_echo_tok(env_dup::ext_types__Token { val: "ok".into() });
  assert_eq!(tok.val, "ok");

  println!("\\"RUST_NITS_OK\\"");
}
`;
    const envDupRs = files.find(f => f.path === 'env_dup.rs')!.content;
    expect(envDupRs).toContain('_written_state');
    const run = await runRustGeneratedModule({ files, mainRs, timeoutMs: 60_000 });
    expect(run.compileOk, run.compileOutput).toBe(true);
    expect(run.runStatus, run.stderr).toBe(0);
    expect(run.parsed).toBe('RUST_NITS_OK');
  }, 60_000);
});
