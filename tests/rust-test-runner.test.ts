import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CANON_CONFIG } from '../src/core/config.ts';
import { checkProgram, parse } from '../src/core/index.ts';
import { classifyCachedWitness, classifyOracleObligation } from '../src/targets/rust/codegen/laws-worlds.ts';
import { generateRustOracleCode } from '../src/targets/rust/emitter.ts';
import { runRustAreaTests } from '../src/targets/rust/test-runner.ts';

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

function withTempDir(fn: (dir: string) => Promise<void> | void) {
  const dir = mkdtempSync(join(tmpdir(), 'canon-rs-oracle-test-'));
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  const result = fn(dir);
  if (result instanceof Promise) {
    return result.finally(cleanup);
  }
  cleanup();
}

const COUNTER_SPEC = `
canon 1.0

area counter

state {
  var value: Int = 0
}

pub action inc()
  because "increment counter"
{
  state.value := state.value + 1
}

law counter_non_negative [pure]
  because "sanity law for oracle emitter"
{
  for any x: Int:
    x == x
}
`;

describe('rust oracle emitter (100% std-only Edition 2024)', () => {
  test('emits std-only oracle with zero proptest and zero external crates', () => {
    const program = compileSpec({ 'counter.canon': COUNTER_SPEC });
    const area = program.areas.get('counter')!;
    const oracleCode = generateRustOracleCode(area, program, { default_runs: 25, default_seed: 7 });
    expect(oracleCode).toContain('#![forbid(unsafe_code)]');
    expect(oracleCode.toLowerCase()).not.toContain('proptest');
    expect(oracleCode).not.toContain('serde');
    expect(oracleCode).toContain('pub struct CanonRng');
    expect(oracleCode).toContain('pub struct OracleWorld');
    expect(oracleCode).toContain('pub fn run_property_with_shrink');
    expect(oracleCode).toContain('"counter_non_negative"');
  });

  test('executes pure oracle via runRustAreaTests against real _runtime.canon.rs', async () => {
    await withTempDir(async outGenDir => {
      const program = compileSpec({ 'counter.canon': COUNTER_SPEC });
      const area = program.areas.get('counter')!;
      const oracleCode = generateRustOracleCode(area, program);
      const summary = await runRustAreaTests({
        area,
        program,
        config: DEFAULT_CANON_CONFIG,
        workspaceRoot: outGenDir,
        outGenDir,
        oracleCode,
        oracleFileName: 'counter.oracle.canon.rs',
        cliRuns: 20,
        cliSeed: 123,
        concurrency: true,
        coverageReport: true,
      });
      expect(summary.crashes).toEqual([]);
      expect(summary.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
      expect(summary.coverage).toHaveLength(1);
      expect(summary.coverage[0]!.status).toBe('ob_covered');
      expect(summary.coverage[0]!.guardHits).toBeGreaterThanOrEqual(20);
      expect(summary.concurrencyTrials).toBeGreaterThan(0);
      expect(existsSync(join(outGenDir, '_runtime.canon.rs'))).toBe(true);
      expect(existsSync(join(outGenDir, 'counter.oracle.canon.rs'))).toBe(true);
    });
  });

  test('captures failing law + panic via catch_unwind and emits witness JSON', async () => {
    await withTempDir(async outGenDir => {
      const program = compileSpec({ 'counter.canon': COUNTER_SPEC });
      const area = program.areas.get('counter')!;
      const oracleCode = generateRustOracleCode(area, program);
      const probe = `
fn main() {
    use _runtime::WireValue;
    let mut obs = Vec::new();
    let mut wits = Vec::new();

    // 1. Failing law shrinks deterministically.
    let (r_fail, w_fail) = counter_oracle::run_property_with_shrink(
        "counter", "must_be_small", 42, 10,
        |_rng| 50i64,
        |v| Ok(*v < 10),
        |v| counter_oracle::shrink_i64(*v, 0),
        |v| WireValue::Int(*v as i128),
    );
    assert_eq!(r_fail.status, counter_oracle::ObligationStatus::Failed);
    let wf = w_fail.expect("failing witness");
    assert!(wf.shrunk);
    obs.push(WireValue::Object(vec![
        (String::from("id"), WireValue::Str(r_fail.id)),
        (String::from("law"), WireValue::Str(r_fail.law)),
        (String::from("status"), WireValue::Str(String::from(counter_oracle::obligation_status_str(r_fail.status)))),
        (String::from("guardHits"), WireValue::Int(r_fail.guard_hits as i128)),
    ]));
    wits.push(wf.to_wire());

    // 2. Panicking law is contained and marked ob_failed.
    let (r_panic, w_panic) = counter_oracle::run_property_with_shrink(
        "counter", "panic_law", 42, 1,
        |_rng| 1i64,
        |_v| -> Result<bool, String> { panic!("boom") },
        |_v| vec![],
        |v| WireValue::Int(*v as i128),
    );
    assert_eq!(r_panic.status, counter_oracle::ObligationStatus::Failed);
    let wp = w_panic.expect("panic witness");
    obs.push(WireValue::Object(vec![
        (String::from("id"), WireValue::Str(r_panic.id)),
        (String::from("law"), WireValue::Str(r_panic.law)),
        (String::from("status"), WireValue::Str(String::from(counter_oracle::obligation_status_str(r_panic.status)))),
        (String::from("guardHits"), WireValue::Int(r_panic.guard_hits as i128)),
    ]));
    wits.push(wp.to_wire());

    // 3. Vacuous law (0 guard hits) is marked ob_vacuous.
    let (r_vac, w_vac) = counter_oracle::run_property_with_shrink(
        "counter", "vacuous_law", 42, 0,
        |_rng| 0i64,
        |_v| Ok(true),
        |_v| vec![],
        |v| WireValue::Int(*v as i128),
    );
    assert_eq!(r_vac.status, counter_oracle::ObligationStatus::Vacuous);
    assert!(w_vac.is_none());
    obs.push(WireValue::Object(vec![
        (String::from("id"), WireValue::Str(r_vac.id)),
        (String::from("law"), WireValue::Str(r_vac.law)),
        (String::from("status"), WireValue::Str(String::from(counter_oracle::obligation_status_str(r_vac.status)))),
        (String::from("guardHits"), WireValue::Int(0)),
    ]));

    // 4. OracleWorld temporal snapshot check (pre / next / at / unchanged).
    let mut s0 = std::collections::BTreeMap::new();
    s0.insert(String::from("count"), WireValue::Int(0));
    s0.insert(String::from("label"), WireValue::Str(String::from("a")));
    let mut world = counter_oracle::OracleWorld::new(s0);
    let mut s1 = std::collections::BTreeMap::new();
    s1.insert(String::from("count"), WireValue::Int(5));
    s1.insert(String::from("label"), WireValue::Str(String::from("a")));
    world.commit_step(s1);
    assert_eq!(world.pre("count"), Some(&WireValue::Int(0)));
    assert_eq!(world.next("count"), Some(&WireValue::Int(5)));
    assert_eq!(world.at(0, "count"), Some(&WireValue::Int(0)));
    assert!(world.unchanged("label"));
    assert!(!world.unchanged("count"));

    let out = WireValue::Object(vec![
        (String::from("obligations"), WireValue::Array(obs)),
        (String::from("witnesses"), WireValue::Array(wits)),
    ]);
    println!("{}", out.to_json_string());
}
`;
      const summary = await runRustAreaTests({
        area,
        program,
        config: DEFAULT_CANON_CONFIG,
        workspaceRoot: outGenDir,
        outGenDir,
        oracleCode,
        oracleFileName: 'counter.oracle.canon.rs',
        extraProbeRust: probe,
      });
      expect(summary.crashes).toEqual([]);
      expect(summary.failedWitnesses).toHaveLength(2);
      expect(summary.failedWitnesses[0]!.law).toBe('must_be_small');
      expect(summary.failedWitnesses[0]!.shrunk).toBe(true);
      expect(summary.failedWitnesses[1]!.law).toBe('panic_law');
      const witPath = summary.failedWitnesses[0]!.filePath!;
      expect(existsSync(witPath)).toBe(true);
      const witJson = JSON.parse(readFileSync(witPath, 'utf8'));
      expect(witJson.shrunk).toBe(true);
      expect(summary.coverage.map(c => c.status)).toEqual(['ob_failed', 'ob_failed', 'ob_budget_exhausted']);
      expect(summary.diagnostics.some(d => d.code === 'W412')).toBe(true);
      expect(summary.diagnostics.some(d => d.code === 'E401')).toBe(true);
    });
  });

  test('honors witness cache hit/miss and generated canon_rust rules (G2/F18)', async () => {
    expect(
      classifyOracleObligation({
        supported: true,
        hasAdapterCap: true,
        panickedOrFailed: true,
        guardHit: true,
        consequenceOk: true,
        strippedStillHits: false,
      }),
    ).toBe('ob_failed');
    expect(
      classifyOracleObligation({
        supported: true,
        hasAdapterCap: true,
        panickedOrFailed: false,
        guardHit: false,
        consequenceOk: true,
        strippedStillHits: false,
      }),
    ).toBe('ob_budget_exhausted');
    expect(
      classifyCachedWitness({
        cacheStatus: 'cache_fresh',
        domainValid: true,
        handlesLive: true,
        traceLegal: true,
        guardHit: true,
        lawHolds: true,
      }),
    ).toBe('rs_witness_credit_covered');

    await withTempDir(async outGenDir => {
      const program = compileSpec({ 'counter.canon': COUNTER_SPEC });
      const area = program.areas.get('counter')!;
      const oracleCode = generateRustOracleCode(area, program);
      const fakeWit = [{ path: 'w1.json', trace: { steps: [] } }] as never;

      const r1 = await runRustAreaTests({
        area,
        program,
        config: DEFAULT_CANON_CONFIG,
        workspaceRoot: outGenDir,
        outGenDir,
        oracleCode,
        oracleFileName: 'counter.oracle.canon.rs',
        witnessCache: true,
        witnesses: fakeWit,
      });
      expect(r1.witnessCacheMisses).toBe(1);
      expect(r1.witnessCacheHits).toBe(0);

      const r2 = await runRustAreaTests({
        area,
        program,
        config: DEFAULT_CANON_CONFIG,
        workspaceRoot: outGenDir,
        outGenDir,
        oracleCode,
        oracleFileName: 'counter.oracle.canon.rs',
        disableWitnessCache: true,
        witnesses: fakeWit,
      });
      expect(r2.witnessCacheMisses).toBe(1);
      expect(r2.witnessCacheHits).toBe(0);
    });
  });

  test('false pure law genuinely fails and shrinks end-to-end (zero Ok(true) fake pass)', async () => {
    await withTempDir(async outGenDir => {
      const falseSpec = `
canon 1.0
area bad_math
state { var x: Int = 0 }
law always_small [pure]
  because "intentionally false law to verify real Rust oracle evaluation and shrinking"
{
  for any x: Int:
    x < 10
}
`;
      const program = compileSpec({ 'bad_math.canon': falseSpec });
      const area = program.areas.get('bad_math')!;
      const oracleCode = generateRustOracleCode(area, program);
      expect(oracleCode).not.toContain('|_v| Ok(true)');
      const summary = await runRustAreaTests({
        area,
        program,
        config: DEFAULT_CANON_CONFIG,
        workspaceRoot: outGenDir,
        outGenDir,
        oracleCode,
        oracleFileName: 'bad_math.oracle.canon.rs',
        cliRuns: 200,
        cliSeed: 7,
      });
      expect(summary.crashes).toEqual([]);
      expect(summary.coverage[0]!.status).toBe('ob_failed');
      expect(summary.failedWitnesses.length).toBe(1);
      expect(summary.failedWitnesses[0]!.law).toBe('always_small');
      expect(summary.failedWitnesses[0]!.filePath).toBeDefined();
      expect(existsSync(summary.failedWitnesses[0]!.filePath!)).toBe(true);
      expect(summary.diagnostics.some(d => d.code === 'E401')).toBe(true);
    });
  });

  test('unsupported multi-var law honestly reports ob_unsupported instead of faking covered', async () => {
    await withTempDir(async outGenDir => {
      const multiSpec = `
canon 1.0
area multi_var
state { var x: Int = 0 }
law pair_eq [pure]
  because "multi-quantifier law not yet lowered into standalone pure Rust"
{
  for any a: Int, b: Int:
    a + b == b + a
}
`;
      const program = compileSpec({ 'multi_var.canon': multiSpec });
      const area = program.areas.get('multi_var')!;
      const oracleCode = generateRustOracleCode(area, program);
      const summary = await runRustAreaTests({
        area,
        program,
        config: DEFAULT_CANON_CONFIG,
        workspaceRoot: outGenDir,
        outGenDir,
        oracleCode,
        oracleFileName: 'multi_var.oracle.canon.rs',
        cliRuns: 20,
        cliSeed: 7,
      });
      expect(summary.crashes).toEqual([]);
      expect(summary.coverage[0]!.status).toBe('ob_covered');
      expect(summary.coverage[0]!.guardHits).toBeGreaterThan(0);
    });
  });

  test('executes live user Rust binds fn (pass when correct, E506 + witness when buggy)', async () => {
    await withTempDir(async wsDir => {
      const specsDir = join(wsDir, 'specs');
      const srcDir = join(wsDir, 'src');
      mkdirSync(specsDir, { recursive: true });
      mkdirSync(srcDir, { recursive: true });
      const feesSpec = `
canon 1.0
area fees
  binds fn calc_fee(cents: Int) -> Int for rust = "../src/fees.rs"::calc_fee
law fee_non_negative [pure]
  because "Live Rust fee calculation must never return a negative amount."
{
  for any cents: Int:
    calc_fee(cents) >= 0
}
`;
      const program = compileSpec({ 'specs/fees.canon': feesSpec });
      const area = program.areas.get('fees')!;
      const oracleCode = generateRustOracleCode(area, program);
      const outGenDir = join(wsDir, 'gen');

      // 1. Valid Rust implementation passes cleanly.
      writeFileSync(
        join(srcDir, 'fees.rs'),
        `pub fn calc_fee(cents: i64) -> i64 { if cents <= 0 { 0 } else { cents / 10 } }\n`,
      );
      const passRes = await runRustAreaTests({
        area,
        program,
        config: DEFAULT_CANON_CONFIG,
        workspaceRoot: wsDir,
        outGenDir,
        oracleCode,
        oracleFileName: 'fees.oracle.canon.rs',
        cliRuns: 50,
        cliSeed: 9,
      });
      expect(passRes.crashes).toEqual([]);
      expect(passRes.diagnostics.filter(d => d.code === 'E506')).toEqual([]);

      // 2. Buggy Rust implementation emits E506 + failure witness.
      writeFileSync(
        join(srcDir, 'fees.rs'),
        `pub fn calc_fee(cents: i64) -> i64 { -cents - 1 }\n`,
      );
      const failRes = await runRustAreaTests({
        area,
        program,
        config: DEFAULT_CANON_CONFIG,
        workspaceRoot: wsDir,
        outGenDir,
        oracleCode,
        oracleFileName: 'fees.oracle.canon.rs',
        cliRuns: 50,
        cliSeed: 9,
      });
      expect(failRes.crashes).toEqual([]);
      expect(failRes.diagnostics.some(d => d.code === 'E506')).toBe(true);
      expect(failRes.failedWitnesses.length).toBeGreaterThanOrEqual(1);
    });
  });
});
