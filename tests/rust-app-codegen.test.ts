import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkProgram, parse, parseCanonConfig } from '../src/core/index.ts';
import { buildEmitterProgramBundle } from '../src/core/emitter-sdk.ts';
import { escapeRustIdent, escapeRustIdentUnique } from '../src/targets/rust/codegen/context.ts';
import { generateRustRuntimeFile } from '../src/targets/rust/codegen/runtime-v09.ts';
import { compileRustFamily, rustFamilyEmitter } from '../src/targets/rust/family.ts';
import { rustTargetPlugin } from '../src/targets/rust/plugin.ts';

function compileSpecToProgram(source: string, fileName?: string) {
  const m = /^\s*area\s+([A-Za-z0-9_]+)/m.exec(source);
  const resolved = fileName ?? (m ? `${m[1]}.canon` : 'test.canon');
  const parsed = parse(source, resolved);
  expect(parsed.diagnostics).toEqual([]);
  const checked = checkProgram([parsed.ast!]);
  const errors = checked.diagnostics.filter(d => d.severity === 'error');
  expect(errors).toEqual([]);
  return checked.program;
}

function runRustBinary(files: Record<string, string>, mainRs: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'canon-rust-test-'));
  try {
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(dir, name), content, 'utf8');
    }
    const mainPath = join(dir, 'main.rs');
    const binPath = join(dir, 'test_bin');
    writeFileSync(mainPath, mainRs, 'utf8');
    execFileSync('rustc', ['--edition', '2024', '-D', 'warnings', mainPath, '-o', binPath], { cwd: dir, stdio: 'pipe', encoding: 'utf8' });
    return execFileSync(binPath, [], { cwd: dir, stdio: 'pipe', encoding: 'utf8' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('Rust Edition 2024 app codegen (zero-dep std-only)', () => {
  test('escapes Edition 2024 keywords including gen -> r#gen and unrawable self -> self_', () => {
    expect(escapeRustIdent('gen')).toBe('r#gen');
    expect(escapeRustIdent('match')).toBe('r#match');
    expect(escapeRustIdent('async')).toBe('r#async');
    expect(escapeRustIdent('self')).toBe('self_');
    expect(escapeRustIdent('super')).toBe('super_');
    expect(escapeRustIdent('crate')).toBe('crate_');
    expect(escapeRustIdent('Self')).toBe('Self_');
    expect(escapeRustIdent('normal')).toBe('normal');

    const used = new Set<string>();
    expect(escapeRustIdentUnique('self', used)).toBe('self_');
    expect(escapeRustIdentUnique('self_', used)).toBe('self__1');
    expect(escapeRustIdentUnique('gen', used)).toBe('r#gen');
    expect(escapeRustIdentUnique('gen', used)).toBe('gen_1');
  });

  test('rejects foreign target features (zod, pydantic) and registers id/alias', () => {
    expect(rustFamilyEmitter.id).toBe('rust');
    expect(rustFamilyEmitter.aliases).toContain('rs');
    const prog = compileSpecToProgram('canon 1.0\narea mini\n\npub enum Color = red | blue\n');
    expect(() => compileRustFamily(prog, { features: ['zod' as never] })).toThrow(/not allowed/);
    expect(() => compileRustFamily(prog, { features: ['pydantic' as never] })).toThrow(/not allowed/);
  });

  test('strict Option A isolation: pure app bytes are identical across feature orders/subsets', () => {
    const prog = compileSpecToProgram(`canon 1.0
area iso_demo

pub enum Priority = low | mid | high

pub record Item {
  id: String,
  prio: Priority
}

pub rule is_high(i: Item) -> Bool because "priority check" = i.prio == Priority::high
`);
    const appOnly = compileRustFamily(prog, { features: ['app'] });
    const appThenSerde = compileRustFamily(prog, { features: ['app', 'validator', 'store'] });
    const reversedOrder = compileRustFamily(prog, { features: ['adapter', 'oracle', 'store', 'validator', 'app'] });

    const findApp = (files: readonly { path: string; content: string }[]) => files.find(f => f.path.endsWith('iso_demo.canon.rs'))!.content;

    expect(findApp(appOnly)).toBe(findApp(appThenSerde));
    expect(findApp(appOnly)).toBe(findApp(reversedOrder));
    expect(findApp(appOnly)).toContain('#![forbid(unsafe_code)]');
  });

  test('runtime _runtime.canon.rs compiles and passes F04/F05 Decimal, F16 Duration, F17 Timestamp, Interval, and WireValue tests', () => {
    const runtimeRs = generateRustRuntimeFile(undefined, true);
    expect(runtimeRs).toContain('#![forbid(unsafe_code)]');
    const out = runRustBinary(
      { '_runtime.rs': runtimeRs },
      `
#[path = "_runtime.rs"]
mod _runtime;
use _runtime::*;
use std::collections::{BTreeMap, BTreeSet};

fn main() {
    // --- F04/F05 CanonDecimal (256-bit WideI256) ---
    let z = CanonDecimal::from_int(0, 38, 38).unwrap();
    assert_eq!(z.mantissa, 0);
    assert!(CanonDecimal::from_int(1, 38, 38).is_err());
    assert!(CanonDecimal::from_int(-1, 38, 38).is_err());
    let max_fit = CanonDecimal::parse_fixed("999999999999999999999999999999999999.99", 38, 2).unwrap();
    assert_eq!(max_fit.to_wire_string(), "999999999999999999999999999999999999.99");
    assert!(CanonDecimal::parse_fixed("1000000000000000000000000000000000000.00", 38, 2).is_err());

    // Scale-normalized Eq / Ord / Hash in BTreeSet & BTreeMap
    let d1 = CanonDecimal::parse_literal("1.0").unwrap();
    let d2 = CanonDecimal::parse_literal("1.00").unwrap();
    assert_eq!(d1, d2);
    let mut dset = BTreeSet::new();
    dset.insert(d1);
    dset.insert(d2);
    assert_eq!(dset.len(), 1);
    let mut dmap = BTreeMap::new();
    dmap.insert(d1, "a");
    assert!(dmap.contains_key(&d2));

    // Rounding modes & 256-bit mul/div carry
    let a = CanonDecimal::parse_literal("2.5").unwrap();
    let b = CanonDecimal::parse_literal("3.5").unwrap();
    assert_eq!(a.round_to(0, CanonRoundingMode::HalfEven).unwrap().to_wire_string(), "2");
    assert_eq!(b.round_to(0, CanonRoundingMode::HalfEven).unwrap().to_wire_string(), "4");
    assert_eq!(a.round_to(0, CanonRoundingMode::HalfUp).unwrap().to_wire_string(), "3");
    assert_eq!(a.round_to(0, CanonRoundingMode::HalfDown).unwrap().to_wire_string(), "2");
    assert_eq!(CanonDecimal::parse_literal("-1.1").unwrap().round_to(0, CanonRoundingMode::Floor).unwrap().to_wire_string(), "-2");
    assert_eq!(CanonDecimal::parse_literal("-1.1").unwrap().round_to(0, CanonRoundingMode::Ceil).unwrap().to_wire_string(), "-1");
    assert_eq!(CanonDecimal::parse_literal("-1.9").unwrap().round_to(0, CanonRoundingMode::Trunc).unwrap().to_wire_string(), "-1");

    // 256-bit intermediate mul that would overflow i128 without widening
    let big = CanonDecimal::parse_fixed("10000000000000000000.00", 22, 2).unwrap();
    let tiny = CanonDecimal::parse_fixed("0.00000000000000000010", 21, 20).unwrap();
    assert_eq!(big.mul_dec(tiny, 22, 2, CanonRoundingMode::HalfEven).unwrap().to_wire_string(), "1.00");

    // Div with rounding carry
    let one = CanonDecimal::parse_literal("1").unwrap();
    let three = CanonDecimal::parse_literal("3").unwrap();
    assert_eq!(one.div_dec(three, 10, 2, CanonRoundingMode::HalfEven).unwrap().to_wire_string(), "0.33");
    let two = CanonDecimal::parse_literal("2").unwrap();
    assert_eq!(two.div_dec(three, 10, 2, CanonRoundingMode::HalfEven).unwrap().to_wire_string(), "0.67");

    // Sum decimal with transient wide total canceling back in bounds
    let pos_max = CanonDecimal::parse_fixed("99999999999999999999999999999999999999", 38, 0).unwrap();
    let neg_max = CanonDecimal::parse_fixed("-99999999999999999999999999999999999999", 38, 0).unwrap();
    let s_ok = CanonDecimal::sum_decimal(&[pos_max, pos_max, neg_max], 38, 0).unwrap();
    assert_eq!(s_ok, pos_max);
    assert!(CanonDecimal::sum_decimal(&[pos_max, one], 38, 0).is_err());

    // --- F17 CanonTimestamp ---
    let tz_utc = CanonTimestamp::parse_rfc3339("2025-06-15T12:00:00Z").unwrap();
    let tz_pos = CanonTimestamp::parse_rfc3339("2025-06-15T14:00:00+02:00").unwrap();
    let tz_neg = CanonTimestamp::parse_rfc3339("2025-06-15T06:30:00-05:30").unwrap();
    assert_eq!(tz_utc, tz_pos);
    assert_eq!(tz_utc, tz_neg);
    let sub_a = CanonTimestamp::parse_rfc3339("2025-06-15T12:00:00.000100Z").unwrap();
    let sub_b = CanonTimestamp::parse_rfc3339("2025-06-15T12:00:00.000200Z").unwrap();
    assert!(sub_a < sub_b);
    assert!(CanonTimestamp::parse_rfc3339("2025-06-15T12:00:00").is_err());       // naive rejected
    assert!(CanonTimestamp::parse_rfc3339("2025-06-15").is_err());                // date-only rejected
    assert!(CanonTimestamp::parse_rfc3339("2025-06-15T12:00:00+25:00").is_err()); // bad offset

    // --- F16 CanonDuration ---
    assert_eq!(CanonDuration::parse_iso("P1DT2H3M4.5S").unwrap().total_millis, 93_784_500);
    assert_eq!(CanonDuration::parse_iso("-PT5S").unwrap().total_millis, -5000);
    assert!(CanonDuration::parse_iso("+PT5S").is_err());
    assert!(CanonDuration::parse_iso("P1Y").is_err());
    assert!(CanonDuration::parse_iso("P1M").is_err());
    assert!(CanonDuration::parse_iso("P").is_err());
    assert!(CanonDuration::parse_iso("PT").is_err());
    assert!(CanonDuration::parse_iso("P1DT").is_err());
    assert!(CanonDuration::parse_iso("PT1.1234S").is_err());

    // --- CanonInterval ---
    let iv = CanonInterval::new(10i64, 20i64).unwrap();
    assert!(iv.contains(&15));
    assert!(!iv.contains(&21));
    assert!(CanonInterval::new(20i64, 10i64).is_err());
    assert!(iv.overlaps(&CanonInterval::new(20i64, 30i64).unwrap()));
    assert_eq!(iv.intersect(CanonInterval::new(15i64, 25i64).unwrap()).unwrap(), CanonInterval::new(15i64, 20i64).unwrap());

    // --- WireValue RFC-8259 JSON ---
    assert_eq!(WireValue::parse_json("1").unwrap(), WireValue::Int(1));
    assert_eq!(WireValue::parse_json("1.0").unwrap(), WireValue::Float(1.0));
    let dup = WireValue::parse_json(r#"{"a":1,"a":2}"#).unwrap();
    if let WireValue::Object(entries) = &dup {
        assert_eq!(entries.len(), 2); // preserves duplicates for F14!
    } else {
        panic!("expected object");
    }
    assert_eq!(dup.to_json_string(), r#"{"a":1,"a":2}"#);

    println!("RUNTIME_OK");
}
`,
    );
    expect(out.trim()).toBe('RUNTIME_OK');
  });

  test('emitted area compiles & executes with enums, : Int enums, recursive Box<T>, unions, F14 dup keys, F15 defaults', () => {
    const prog = compileSpecToProgram(`canon 1.0
area billing

pub enum Tier = bronze | silver | gold
pub enum StatusCode: Int = success = 200 | created = 201 | fail = 500

pub record Config {
  retries: Int,
  label: String
}

pub rec type Tree depth 4 = leaf(Int) | node(Tree, Tree)

pub record Ledger {
  balances: Map<Decimal(10, 2), Int>
}

pub rule is_gold(t: Tier) -> Bool because "gold tier check" = t == Tier::gold
`);
    const emitted = compileRustFamily(prog, { features: ['app'], out_dir: '' });
    const files: Record<string, string> = {};
    for (const f of emitted) {
      files[f.path.replace('.canon.rs', '.rs')] = f.content;
    }

    const out = runRustBinary(
      files,
      `
#[path = "_runtime.rs"]
mod _runtime;
#[path = "billing.rs"]
mod billing;

use billing::*;

fn main() {
    // Declaration-order enum
    assert_eq!(Tier::Bronze.ordinal(), 0);
    assert_eq!(Tier::Silver.ordinal(), 1);
    assert_eq!(Tier::Gold.ordinal(), 2);
    assert_eq!(TIER_MEMBERS.len(), 3);
    assert!(fn_is_gold(Tier::Gold));
    assert!(!fn_is_gold(Tier::Bronze));

    // : Int enum
    assert_eq!(StatusCode::Success.value_of(), 200);
    assert_eq!(StatusCode::try_from_int(201), Some(StatusCode::Created));
    assert!(StatusCode::Success < StatusCode::Fail);

    // Strict int & explicit null rejection on records
    let cfg = from_json_config(r#"{"retries":3,"label":"prod"}"#).unwrap();
    assert_eq!(cfg.retries, 3);
    assert_eq!(cfg.label, "prod");
    assert!(from_json_config(r#"{"retries":null,"label":"prod"}"#).is_err());
    assert!(from_json_config(r#"{"retries":3.0,"label":"prod"}"#).is_err());
    assert!(from_json_config(r#"{"label":"prod"}"#).is_err());

    // Recursive Box<T> union roundtrip
    let tree = Tree::Node(Box::new(Tree::Leaf(1)), Box::new(Tree::Leaf(2)));
    let tree_json = to_json_tree(&tree);
    let tree_rt = from_json_tree(&tree_json).unwrap();
    assert_eq!(tree, tree_rt);

    // F14 semantic duplicate map key rejection ("1.00" vs "1.00", [k,v] array & object)
    let ok_ledger = from_json_ledger(r#"{"balances":[["1.00",10],["2.00",20]]}"#).unwrap();
    assert_eq!(ok_ledger.balances.len(), 2);
    assert!(from_json_ledger(r#"{"balances":[["1.00",10],["1.00",20]]}"#).is_err());
    assert!(from_json_ledger(r#"{"balances":{"1.00":10,"1.00":20}}"#).is_err());

    println!("BILLING_OK");
}
`,
    );
    expect(out.trim()).toBe('BILLING_OK');
  });

  test('supports runtime="inline" and split=["types","rules","transitions","machine"]', () => {
    const prog = compileSpecToProgram(`canon 1.0
area mod_demo

pub enum Kind = alpha | beta
pub rule is_alpha(k: Kind) -> Bool because "alpha check" = k == Kind::alpha
`);
    const inlineFiles = compileRustFamily(prog, { features: ['app'], config: { runtime: 'inline' } });
    expect(inlineFiles.some(f => f.path.endsWith('_runtime.canon.rs'))).toBe(false);
    expect(inlineFiles.length).toBe(1);
    const out = runRustBinary(
      { 'mod_demo.rs': inlineFiles[0]!.content },
      `
#[path = "mod_demo.rs"]
mod mod_demo;
fn main() {
    assert!(mod_demo::fn_is_alpha(mod_demo::Kind::Alpha));
    assert!(!mod_demo::fn_is_alpha(mod_demo::Kind::Beta));
    println!("INLINE_OK");
}
`,
    );
    expect(out.trim()).toBe('INLINE_OK');

    const splitFiles = compileRustFamily(prog, { features: ['app'], config: { split: ['types', 'rules', 'transitions', 'machine'] } });
    const names = splitFiles.map(f => f.path);
    expect(names).toContain('mod_demo.types.canon.rs');
    expect(names).toContain('mod_demo.rules.canon.rs');
    expect(names).toContain('mod_demo.transitions.canon.rs');
    expect(names).toContain('mod_demo.machine.canon.rs');
    expect(names).toContain('_runtime.canon.rs');
  });

  test('stateful area with state, action, invariant, and query compiles & executes cleanly', () => {
    const prog = compileSpecToProgram(`canon 1.0
area counter_st

state {
  count: Int = 0
}

invariant non_neg because "count stays non-negative" {
  state.count >= 0
}

action inc(delta: Int) -> Unit because "increment counter" {
  requires delta > 0
  state.count := state.count + delta
}

query current() -> Int because "read current count" {
  return state.count
}
`);
    const emitted = compileRustFamily(prog, { features: ['app'], out_dir: '' });
    const files: Record<string, string> = {};
    for (const f of emitted) files[f.path.replace('.canon.rs', '.rs')] = f.content;
    const out = runRustBinary(
      files,
      `
#[path = "_runtime.rs"]
mod _runtime;
#[path = "counter_st.rs"]
mod counter_st;
fn main() {
    let st = counter_st::create_initial_counter_st_state();
    assert_eq!(st.count, 0);
    assert!(counter_st::check_counter_st_invariants(&st).is_empty());
    let ok = counter_st::step_counter_st_action(&st, counter_st::ActionInput::Inc { delta: 5 });
    assert!(matches!(ok, counter_st::StepOutcome::Ok { .. }));
    let dis = counter_st::step_counter_st_action(&st, counter_st::ActionInput::Inc { delta: -1 });
    assert!(matches!(dis, counter_st::StepOutcome::Disabled));
    println!("STATEFUL_OK");
}
`,
    );
    expect(out.trim()).toBe('STATEFUL_OK');
  });

  test('Canon 1.0 emitter/plugin contract and automatic workflow emission under app (-D warnings clean)', () => {
    expect(rustFamilyEmitter.id).toBe('rust');
    expect(rustFamilyEmitter.aliases).toEqual(['rs']);
    expect(rustFamilyEmitter.kind).toBe('emitter_language');
    expect(rustFamilyEmitter.manifestKey).toBe('rust');
    expect(rustFamilyEmitter.features).toEqual({
      supported: ['app', 'validator', 'store', 'port', 'oracle', 'adapter'],
      defaults: ['app'],
      autoDerive: true,
    });
    expect(rustTargetPlugin.emitter).toBe(rustFamilyEmitter);
    expect(rustTargetPlugin.runtime).toEqual({
      bindsQualifier: 'rust',
      sourceExtensions: ['.rs'],
      skipDirs: ['target'],
      supportsLiveTests: true,
      supportsAdapters: true,
      supportsWorkflows: true,
      supportsConcurrency: true,
    });

    const cfg = parseCanonConfig('[project]\nspec_version = "1.0"\ntarget = "rust"\n[codegen.rust]\nout_dir = "src/gen"\nfeatures = ["app", "validator"]\n');
    expect(rustFamilyEmitter.isConfigured!(cfg)).toBe(true);
    const plainCfg = parseCanonConfig('[project]\nspec_version = "1.0"\ntarget = "rust"\n');
    expect(rustFamilyEmitter.isConfigured!(plainCfg)).toBe(false);
    expect(rustTargetPlugin.cacheInputFingerprint!({ program: compileSpecToProgram('canon 1.0\narea fp_a\n'), config: cfg, workspaceRoot: '/v' })).toContain('edition:2024');

    // Area without workflows emits ZERO .workflows.canon.rs files
    const noWfProg = compileSpecToProgram('canon 1.0\narea plain_rs\npub rule id(x: Int) -> Int because "Returns the input value unchanged." = x\n');
    const noWfBundle = buildEmitterProgramBundle(noWfProg, undefined, 'rust');
    const noWfFiles = rustFamilyEmitter.emitProgram!({ bundle: noWfBundle, options: { features: ['app'] } });
    expect(noWfFiles.some(f => f.path.endsWith('.workflows.canon.rs'))).toBe(false);

    // Area with workflow emits <stem>.workflows.canon.rs automatically under app via EmitProgramInput
    const wfProg = compileSpecToProgram(`canon 1.0
area checkout_wf

state {
  paid: Int = 0
}

query current_paid() -> Int because "read paid amount" {
  return state.paid
}

action record_paid(amount: Int) -> Unit because "record paid amount" {
  requires amount > 0
  state.paid := amount
}

pub workflow settle(amount: Int) -> Int
  requires amount > 0
  refuse when amount > 1000 with "over_limit" because "cap single settlement"
  ensures res => res >= amount
  because "settle payment via query and action"
{
  step prev = current_paid()
  step record_paid(amount)
  return prev + amount
}
`);
    const wfBundle = buildEmitterProgramBundle(wfProg, undefined, 'rust');
    const res = rustFamilyEmitter.resolveOptions!({ config: plainCfg, program: wfProg });
    expect(res.lockKey).toBe('rust');
    const suffixes = rustFamilyEmitter.getGeneratedSuffixes!(res.options);
    expect(suffixes).toContain('.workflows.canon.rs');
    const wfFiles = rustFamilyEmitter.emitProgram!({ bundle: wfBundle, options: { features: ['app'], out_dir: '' } });
    const wfFile = wfFiles.find(f => f.path === 'checkout_wf.workflows.canon.rs');
    expect(wfFile).toBeDefined();
    const rsFiles: Record<string, string> = {};
    for (const f of wfFiles) rsFiles[f.path.replace('.canon.rs', '.rs')] = f.content;

    const out = runRustBinary(
      rsFiles,
      `
#[path = "_runtime.rs"]
mod _runtime;
#[path = "checkout_wf.rs"]
mod checkout_wf;
#[path = "checkout_wf.workflows.rs"]
mod wf;

struct Mock { paid: i64, trace: Vec<&'static str> }
impl wf::SettleDeps for Mock {
    fn query_checkout_wf_current_paid(&mut self) -> i64 { self.trace.push("query"); self.paid }
    fn action_checkout_wf_record_paid(&mut self, amt: i64) { self.trace.push("action"); self.paid = amt; }
    fn begin_tx(&mut self) { self.trace.push("begin_tx"); }
    fn commit_tx(&mut self) { self.trace.push("commit_tx"); }
}

fn main() {
    let mut m = Mock { paid: 10, trace: vec![] };
    assert_eq!(wf::run_settle(&mut m, wf::SettleInput { amount: 0 }), wf::WorkflowOutcome::Disabled);
    assert_eq!(wf::run_settle(&mut m, wf::SettleInput { amount: 2000 }), wf::WorkflowOutcome::Refused("over_limit".to_string()));
    assert_eq!(wf::run_settle(&mut m, wf::SettleInput { amount: 50 }), wf::WorkflowOutcome::Ok(60));
    assert_eq!(m.trace, vec!["query", "begin_tx", "action", "commit_tx"]);
    println!("WF_FAMILY_OK");
}
`,
    );
    expect(out.trim()).toBe('WF_FAMILY_OK');
  });
});
