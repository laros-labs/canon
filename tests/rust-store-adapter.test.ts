import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkProgram, parse } from '../src/core/index.ts';
import { generateRustAdapterProgram } from '../src/targets/rust/adapter-emitter.ts';
import { generateRustRuntimeFile } from '../src/targets/rust/codegen/runtime-v09.ts';
import { assertRustEdition2024, compileAndRunRustStandalone } from '../src/targets/rust/rs-exec.ts';
import { generateRustStoreFiles } from '../src/targets/rust/store-emitter.ts';

function compileSpec(files: Record<string, string>) {
  const parsed = Object.entries(files).map(([file, src]) => {
    const res = parse(src, file);
    if (res.diagnostics.length > 0 || !res.ast) {
      throw new Error(`Parse failed for ${file}: ${res.diagnostics.map(d => d.message).join('; ')}`);
    }
    return { file, ast: res.ast };
  });
  const checked = checkProgram(parsed);
  const errs = checked.diagnostics.filter(d => d.severity === 'error');
  if (errs.length > 0 || !checked.program) {
    throw new Error(`Check failed: ${errs.map(d => `${d.code}: ${d.message}`).join('; ')}`);
  }
  return checked.program;
}

/** Real emitted `_runtime.canon.rs` (zero stub drift). */
const RUNTIME_RS = generateRustRuntimeFile(new Set(), true);

function withTempCache(fn: (cacheDir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'canon-rs-store-test-'));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('rs-exec.ts', () => {
  test('enforces Edition 2024 only', () => {
    expect(() => assertRustEdition2024(undefined)).not.toThrow();
    expect(() => assertRustEdition2024('2024')).not.toThrow();
    expect(() => assertRustEdition2024('2021')).toThrow(/Edition 2024/);
    expect(() => assertRustEdition2024('2018')).toThrow(/Edition 2024/);
    expect(() => assertRustEdition2024('2015')).toThrow(/Edition 2024/);
  });

  test('compiles standalone Edition 2024 binary, parses JSON stdout, and hits cache', () => {
    withTempCache(cacheDir => {
      const files = [
        {
          path: 'main.rs',
          content: `fn main() { println!("{{\\"ok\\":true,\\"edition\\":2024}}"); }\n`,
        },
      ];
      const first = compileAndRunRustStandalone({ files, cacheDir, parseJson: true });
      expect(first.ok).toBe(true);
      expect(first.cacheHit).toBe(false);
      expect(first.json).toEqual({ ok: true, edition: 2024 });

      const second = compileAndRunRustStandalone({ files, cacheDir, parseJson: true });
      expect(second.ok).toBe(true);
      expect(second.cacheHit).toBe(true);
      expect(second.json).toEqual({ ok: true, edition: 2024 });
    });
  });
});

describe('rust store-emitter (100% std-only Edition 2024)', () => {
  const LEDGER_SPEC = `
canon 0.9

area ledger

enum Role = owner | staff | guest
subset Admin = owner | staff

type Filter = by_id { id: String } | everything

entity Account bound 8 {
  code: String
  var balance: Int
  ghost var ghost_note: String
}

state {
  var open: Bool = true
  ghost var ghost_audit: Int = 0
}

pub action noop()
  because "minimal action for emitter smoke test"
{
  state.open := state.open
}
`;

  test('erases ghost fields/state (F01) and emits std-only ReadStore/StorePort', () => {
    const program = compileSpec({ 'ledger.canon': LEDGER_SPEC });
    const files = generateRustStoreFiles(program);
    expect(files).toHaveLength(1);
    const out = files[0]!;
    expect(out.path).toBe('ledger.store.canon.rs');
    expect(out.content).toContain('#![forbid(unsafe_code)]');
    expect(out.content).not.toContain('serde');
    expect(out.content).toContain('pub trait LedgerReadStore');
    expect(out.content).toContain('pub trait LedgerStorePort: LedgerReadStore');
    expect(out.content).toContain('pub struct LedgerStoreBatch');
    expect(out.content).toContain('pub struct InMemoryLedgerStore');
    // F01 ghost erasure
    expect(out.content).not.toContain('ghost_note');
    expect(out.content).not.toContain('ghost_audit');
  });

  test('compiles and executes StorePort tx rollback, next_seq, create+destroy, auth, F06/F07/F08/F09, acyclic', () => {
    const program = compileSpec({ 'ledger.canon': LEDGER_SPEC });
    const [storeFile] = generateRustStoreFiles(program);

    const driverRs = `
mod _runtime;
mod ledger_store;

use std::collections::BTreeSet;
use _runtime::WireValue;
use ledger_store::*;

fn main() {
    let mut store = InMemoryLedgerStore::new(LedgerState { open: true });

    // 1. Atomic commit increments next_seq and stores row.
    let h1 = store.run_tx(|tx| {
        let h = tx.create_account(AccountRow {
            handle: String::new(),
            code: String::from("acct-1"),
            balance: 100,
        })?;
        Ok(h)
    }).expect("commit ok");
    assert_eq!(store.current_seq(), 1);
    assert_eq!(store.get_account(&h1).unwrap().balance, 100);

    // 2. Refusal rolls back staged writes AND next_seq.
    let err = store.run_tx(|tx| {
        let _ = tx.create_account(AccountRow {
            handle: String::new(),
            code: String::from("acct-2"),
            balance: 200,
        })?;
        tx.set_account_balance(&h1, 999)?;
        Err::<(), _>(StoreError::Refused {
            code: String::from("insufficient"),
            detail: String::from("boom"),
        })
    });
    assert!(matches!(err, Err(StoreError::Refused { .. })));
    assert_eq!(store.current_seq(), 1, "next_seq must roll back on refusal");
    assert_eq!(store.list_account().len(), 1, "staged create must roll back");
    assert_eq!(store.get_account(&h1).unwrap().balance, 100, "staged update must roll back");

    // 3. Same-key create + destroy cancels cleanly.
    store.run_tx(|tx| {
        let tmp = tx.create_account(AccountRow {
            handle: String::new(),
            code: String::from("tmp"),
            balance: 0,
        })?;
        tx.destroy_account(&tmp)?;
        assert!(tx.staged_account.is_empty() || tx.list_account_canonical().len() == 1);
        Ok(())
    }).expect("create+destroy cancels");
    assert_eq!(store.list_account().len(), 1);

    // 4. Duplicate simultaneous field write rejects.
    let dup = store.run_tx(|tx| {
        tx.set_account_balance(&h1, 150)?;
        tx.set_account_balance(&h1, 200)?;
        Ok(())
    });
    assert!(matches!(dup, Err(StoreError::DuplicateEffectWrite { .. })));
    assert_eq!(store.get_account(&h1).unwrap().balance, 100);

    // 5. Gate G4: subset & exact-set auth + index dispatch.
    assert!(can_match_admin("owner"));
    assert!(can_match_admin("staff"));
    assert!(!can_match_admin("guest"));
    let rw: BTreeSet<String> = ["read", "write"].into_iter().map(String::from).collect();
    let r_only: BTreeSet<String> = ["read"].into_iter().map(String::from).collect();
    assert!(auth_exact_set_matches(&r_only, &["read"]));
    assert!(!auth_exact_set_matches(&rw, &["read"]));
    assert_eq!(resolve_index_dispatch(true, "key", true, false, false).unwrap(), StoreIndexDispatch::ByKey);
    assert_eq!(resolve_index_dispatch(true, "key", false, true, false).unwrap(), StoreIndexDispatch::ByKeys);
    assert!(matches!(resolve_index_dispatch(false, "index", false, false, false), Err(StoreError::UncoveredScan { .. })));
    assert_eq!(resolve_index_dispatch(false, "index", false, false, true).unwrap(), StoreIndexDispatch::ScanAll);

    // 6. Access mode check (rs_trait_no_access).
    assert_eq!(store_trait_access_mode(true, false), StoreTraitAccessMode::ReadWriteBatch);
    assert_eq!(store_trait_access_mode(false, true), StoreTraitAccessMode::ReadOnlyRef);
    assert_eq!(store_trait_access_mode(false, false), StoreTraitAccessMode::NoAccess);

    // 7. Acyclic cycle detection.
    let ok_dag = check_acyclic("a", |n| match n { "a" => Some(String::from("b")), _ => None }, 16);
    assert!(ok_dag.is_ok());
    let cyc = check_acyclic("a", |n| match n { "a" => Some(String::from("b")), "b" => Some(String::from("a")), _ => None }, 16);
    assert!(matches!(cyc, Err(StoreError::CycleDetected { .. })));

    // 8. F06 named-union query (ignores positional args).
    let uv = WireValue::Object(vec![
        (String::from("tag"), WireValue::Str(String::from("by_id"))),
        (String::from("id"), WireValue::Str(String::from("u-42"))),
    ]);
    assert_eq!(match_filter_by_id(&uv, "id"), Some(WireValue::Str(String::from("u-42"))));
    assert_eq!(match_filter_by_id(&uv, "missing"), None);

    // 9. F07/F09 declaration-order enum set algebra.
    let a: BTreeSet<String> = ["guest", "owner"].into_iter().map(String::from).collect();
    let b: BTreeSet<String> = ["staff", "owner"].into_iter().map(String::from).collect();
    assert_eq!(enum_set_union(&a, &b, ROLE_DECL_ORDER), vec!["owner", "staff", "guest"]);
    assert_eq!(enum_set_inter(&a, &b, ROLE_DECL_ORDER), vec!["owner"]);
    assert_eq!(enum_set_diff(&a, &b, ROLE_DECL_ORDER), vec!["guest"]);

    // 10. F08 canonical-order choose + empty domain.
    let picked = choose_canonical(&[3i64, 1, 2, 1], |x| *x >= 1, |x| *x);
    assert_eq!(picked, Some(1));
    let empty: Option<i64> = choose_canonical(&[1i64, 2], |x| *x > 99, |x| *x);
    assert_eq!(empty, None);

    println!("{{\\"ok\\":true,\\"checks\\":10}}");
}
`;

    withTempCache(cacheDir => {
      const res = compileAndRunRustStandalone({
        cacheDir,
        parseJson: true,
        files: [
          { path: '_runtime.rs', content: RUNTIME_RS },
          { path: 'ledger_store.rs', content: storeFile!.content },
          { path: 'main.rs', content: driverRs },
        ],
      });
      if (!res.ok) {
        throw new Error(`Store test failed (${res.phase}): ${res.error}\n${res.stderr}`);
      }
      expect(res.json).toEqual({ ok: true, checks: 10 });
    });
  });

  test('generates Reads<' + "'a" + '> containing only declared reads deps and omitting unauthorized areas', () => {
    const program = compileSpec({
      'auth.canon': `
canon 0.9
area auth
state { ready: Bool = true }
`,
      'secret.canon': `
canon 0.9
area secret
state { token: String = "x" }
`,
      'orders.canon': `
canon 0.9
area orders
reads auth
state { var count: Int = 0 }
`,
    });
    const files = generateRustStoreFiles(program);
    const orders = files.find(f => f.path === 'orders.store.canon.rs')!;
    expect(orders.content).toContain('pub auth: &\'a dyn super::auth_store::AuthReadStore');
    expect(orders.content).not.toContain('secret');
  });
});

describe('rust adapter-emitter (100% std-only Edition 2024)', () => {
  const SPEC_NO_GHOST = `
canon 0.9
area a_none
entity Item bound 4 { label: String }
state { var count: Int = 0 }
pub action tick()
  because "increment counter"
{ state.count := state.count + 1 }
`;
  const SPEC_GHOST_ENTITY = `
canon 0.9
area a_ge
entity Item bound 4 { label: String, ghost var g: Int }
state { var count: Int = 0 }
pub action tick()
  because "increment counter"
{ state.count := state.count + 1 }
`;
  const SPEC_GHOST_STATE = `
canon 0.9
area a_gs
entity Item bound 4 { label: String }
state { var count: Int = 0, ghost var g_state: Int = 0 }
pub action tick()
  because "increment counter"
{ state.count := state.count + 1 }
`;
  const SPEC_BOTH_GHOST = `
canon 0.9
area a_both
entity Item bound 4 { label: String, ghost var g: Int }
state { var count: Int = 0, ghost var g_state: Int = 0 }
pub action tick()
  because "increment counter"
{ state.count := state.count + 1 }
`;

  test('emits GhostWitnesses iff hasGhostEntity || hasGhostState (all 4 combos)', () => {
    const pNone = generateRustAdapterProgram(compileSpec({ 'a_none.canon': SPEC_NO_GHOST }))[0]!;
    expect(pNone.content).not.toContain('pub trait GhostWitnesses');
    expect(pNone.content).not.toContain('pub ghost_witnesses:');
    expect(pNone.content).toContain('HAS_GHOST_ENTITY: bool = false');
    expect(pNone.content).toContain('HAS_GHOST_STATE: bool = false');

    const pGe = generateRustAdapterProgram(compileSpec({ 'a_ge.canon': SPEC_GHOST_ENTITY }))[0]!;
    expect(pGe.content).toContain('pub trait GhostWitnesses<Driver>');
    expect(pGe.content).toContain('pub ghost_witnesses: Box<dyn GhostWitnesses<Driver>>');
    expect(pGe.content).toContain('HAS_GHOST_ENTITY: bool = true');
    expect(pGe.content).toContain('HAS_GHOST_STATE: bool = false');

    const pGs = generateRustAdapterProgram(compileSpec({ 'a_gs.canon': SPEC_GHOST_STATE }))[0]!;
    expect(pGs.content).toContain('pub trait GhostWitnesses<Driver>');
    expect(pGs.content).toContain('pub ghost_witnesses: Box<dyn GhostWitnesses<Driver>>');
    expect(pGs.content).toContain('HAS_GHOST_ENTITY: bool = false');
    expect(pGs.content).toContain('HAS_GHOST_STATE: bool = true');

    const pBoth = generateRustAdapterProgram(compileSpec({ 'a_both.canon': SPEC_BOTH_GHOST }))[0]!;
    expect(pBoth.content).toContain('pub trait GhostWitnesses<Driver>');
    expect(pBoth.content).toContain('pub ghost_witnesses: Box<dyn GhostWitnesses<Driver>>');
    expect(pBoth.content).toContain('HAS_GHOST_ENTITY: bool = true');
    expect(pBoth.content).toContain('HAS_GHOST_STATE: bool = true');
  });

  test('compiles and executes HandleTracker (F02 dual-order, F10 plain-String vs ref, E506-before-E509, E510)', () => {
    const adapterFile = generateRustAdapterProgram(compileSpec({ 'a_none.canon': SPEC_NO_GHOST }))[0]!;
    const driverRs = `
mod _runtime;
mod a_none_adapter;

use _runtime::WireValue;
use a_none_adapter::*;

fn main() {
    let adapter = create_a_none_spec_adapter(ANoneSpecAdapterHooks {
        name: String::from("test"),
        init: Box::new(|_| 0i64),
        apply: Box::new(|_d, _a, _args, _h| WireValue::Null),
        project: Box::new(|_d, _h| WireValue::Object(vec![])),
        hydrate: None,
        query: None,
        teardown: None,
        capabilities: AdapterCapabilities::default(),
    });

    // 1. E506 strictly before E509.
    assert_eq!(adapter.verify_step(false, false, &[], &[(String::from("Item"), String::from("Item#1"))], false).code(), Some("E506"));
    // 2. Refused outcome with created() -> E509.
    assert_eq!(adapter.verify_step(true, true, &[(String::from("Item"), String::from("Item#1"))], &[], true).code(), Some("E509"));
    // 3. Mismatched creation queue on ok outcome -> E509.
    assert_eq!(adapter.verify_step(true, false, &[], &[(String::from("Item"), String::from("Item#1"))], true).code(), Some("E509"));
    // 4. Projection mismatch after queue ok -> E506.
    assert_eq!(adapter.verify_step(true, false, &[], &[], false).code(), Some("E506"));
    // 5. E510 missing hydrate.
    assert_eq!(adapter.check_capabilities(true, true).code(), Some("E510"));

    // 6. F02 pre-BTreeMap order-independent collision checks.
    let mut tracker = HandleTracker::new();
    let h1 = tracker.created("User", "db-1");
    let _h2 = tracker.created("Order", "db-1"); // equal raw DB ID across distinct entity kinds!
    let ok_user = tracker.validate_and_map_projection("User", &[(String::from("db-1"), WireValue::Int(1))]).unwrap();
    let ok_order = tracker.validate_and_map_projection("Order", &[(String::from("db-1"), WireValue::Int(2))]).unwrap();
    assert_eq!(ok_user.len(), 1);
    assert_eq!(ok_order.len(), 1);

    let err_order_1 = tracker.validate_and_map_projection("User", &[
        (String::from("db-1"), WireValue::Int(1)),
        (h1.clone(), WireValue::Int(1)),
    ]);
    let err_order_2 = tracker.validate_and_map_projection("User", &[
        (h1.clone(), WireValue::Int(1)),
        (String::from("db-1"), WireValue::Int(1)),
    ]);
    assert!(matches!(err_order_1, Err(ProjBatchError::DuplicateCanonicalHandle { .. })));
    assert!(matches!(err_order_2, Err(ProjBatchError::DuplicateCanonicalHandle { .. })));
    assert!(matches!(
        tracker.validate_and_map_projection("User", &[(String::from("missing-id"), WireValue::Int(0))]),
        Err(ProjBatchError::UnknownId { .. })
    ));

    // Dual-mapped ambiguity: DB ID string collides with a different canonical handle!
    let mut amb = HandleTracker::new();
    amb.bind("Item#1", "Item#2");
    amb.bind("Item#2", "db-x");
    assert!(matches!(
        amb.validate_and_map_projection("Item", &[(String::from("Item#2"), WireValue::Int(0))]),
        Err(ProjBatchError::AmbiguousKey { .. })
    ));

    // 7. F10 plain String preserved verbatim even when spelling matches mapped DB ID.
    for ch in [
        AdapterChannel::Init,
        AdapterChannel::Hydrate,
        AdapterChannel::Apply,
        AdapterChannel::Query,
        AdapterChannel::Projection,
    ] {
        let raw = WireValue::Str(String::from("db-1"));
        assert_eq!(tracker.remap_wire_value(ch, &RemapShape::Plain, &raw, true), raw);
        assert_eq!(
            tracker.remap_wire_value(ch, &RemapShape::EntityRef("User"), &raw, true),
            WireValue::Str(h1.clone())
        );
        let opt_ref = tracker.remap_wire_value(
            ch,
            &RemapShape::Option(Box::new(RemapShape::EntityRef("User"))),
            &raw,
            true,
        );
        assert_eq!(opt_ref, WireValue::Str(h1.clone()));
    }

    println!("{{\\"ok\\":true,\\"checks\\":7}}");
}
`;

    withTempCache(cacheDir => {
      const res = compileAndRunRustStandalone({
        cacheDir,
        parseJson: true,
        files: [
          { path: '_runtime.rs', content: RUNTIME_RS },
          { path: 'a_none_adapter.rs', content: adapterFile.content },
          { path: 'main.rs', content: driverRs },
        ],
      });
      if (!res.ok) {
        throw new Error(`Adapter test failed (${res.phase}): ${res.error}\n${res.stderr}`);
      }
      expect(res.json).toEqual({ ok: true, checks: 7 });
    });
  });
});
