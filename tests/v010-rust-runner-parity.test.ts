import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CANON_CONFIG } from '../src/core/config.ts';
import { checkProgram, parse } from '../src/core/index.ts';
import { generateRustAppFiles } from '../src/targets/rust/app-emitter.ts';
import { evaluateAdapterStep } from '../src/targets/rust/codegen/adapter-factory.ts';
import { generateRustRuntimeFile } from '../src/targets/rust/codegen/runtime-v09.ts';
import { generateRustOracleCode } from '../src/targets/rust/emitter.ts';
import { analyzeRustHygiene } from '../src/targets/rust/hygiene.ts';
import { compileAndRunRustStandalone } from '../src/targets/rust/rs-exec.ts';
import { runLiveRustAdapterChecks, runRustConcurrencyChecks } from '../src/targets/rust/rs-runner-adapters.ts';
import { generateRustSerdeCode } from '../src/targets/rust/serde-emitter.ts';
import { runRustAreaTests } from '../src/targets/rust/test-runner.ts';

function compileSpec(src: string, file = 'rs_parity.canon') {
  const p = parse(src, file, { checkFileName: false });
  if (!p.ast || p.diagnostics.some(d => d.severity === 'error')) {
    throw new Error(`Parse failed: ${p.diagnostics.map(d => `${d.code}: ${d.message}`).join('; ')}`);
  }
  const c = checkProgram([{ file, ast: p.ast }]);
  if (!c.program || c.diagnostics.some(d => d.severity === 'error')) {
    throw new Error(
      `Check failed: ${c.diagnostics
        .filter(d => d.severity === 'error')
        .map(d => `${d.code}: ${d.message}`)
        .join('; ')}`,
    );
  }
  return c.program;
}

const SPEC = `canon 1.0

area rs_parity

state {
  var value: Int = 0
}

pub action inc()
  because "Increment counter."
{
  state.value := state.value + 1
}

law sanity [pure]
  because "Sanity law for Rust oracle runner parity."
{
  for any x: Int:
    x == x
}
`;

function withTempDir<T>(fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'canon-v010-rs-parity-'));
  const done = () => rmSync(dir, { recursive: true, force: true });
  return Promise.resolve(fn(dir)).finally(done);
}

describe('Canon 0.10.0 Rust Edition 2024 runner parity', () => {
  test('deterministic CanonRng shrinking for scalars, decimals, strings, bytes, and delta_debug_trace', async () => {
    await withTempDir(dir => {
      const program = compileSpec(SPEC);
      const area = program.areas.get('rs_parity')!;
      const oracleCode = generateRustOracleCode(area, program, { default_runs: 10, default_seed: 77 });
      const runtimeCode = generateRustRuntimeFile(new Set(), true);
      writeFileSync(join(dir, '_runtime.canon.rs'), runtimeCode);
      writeFileSync(join(dir, 'rs_parity.oracle.canon.rs'), oracleCode);

      const driver = `
#![forbid(unsafe_code)]
#[path = "_runtime.canon.rs"]
#[allow(dead_code, unused_imports)]
pub mod _runtime;
#[path = "rs_parity.oracle.canon.rs"]
#[allow(dead_code, unused_imports)]
pub mod rs_parity_oracle;

use _runtime::{CanonDecimal, WireValue};

fn main() {
    // 1. i64 shrinks to minimal counterexample (10)
    let (r_i64, w_i64) = rs_parity_oracle::run_property_with_shrink(
        "rs_parity", "lt_ten", 77, 10,
        |_rng| 500i64,
        |v| Ok(*v < 10),
        |v| rs_parity_oracle::shrink_i64(*v, 0),
        |v| WireValue::Int(*v as i128),
    );
    let wit = w_i64.expect("expected witness");
    let wit_json = wit.to_json_string();
    assert!(wit_json.contains("\\"version\\":1"), "missing version:1 in {wit_json}");
    assert!(wit.shrunk, "expected shrunk: true");
    assert_eq!(wit.input, WireValue::Int(10), "expected minimal counterexample 10");
    assert_eq!(r_i64.status, rs_parity_oracle::ObligationStatus::Failed);

    // 2. decimal shrinking preserves sign & reduces magnitude
    let dec = CanonDecimal::parse_literal("12.34").expect("dec");
    let dec_cands = rs_parity_oracle::shrink_decimal(&dec);
    assert!(!dec_cands.is_empty());
    assert!(dec_cands.contains(&CanonDecimal::new(0, 0).expect("zero")));

    // 3. string shrinking produces shorter candidates
    let str_cands = rs_parity_oracle::shrink_string("abcdef");
    assert!(str_cands.contains(&String::new()));
    assert!(str_cands.iter().any(|c| c.len() < 6));

    // 4. bytes shrinking reduces length / values
    let b_cands = rs_parity_oracle::shrink_bytes(&[0xFFu8, 0x10u8, 0x05u8]);
    assert!(!b_cands.is_empty());
    assert!(b_cands.iter().any(|c| c.len() < 3));

    // 5. delta_debug_trace deletes irrelevant steps leaving minimal failing subsequence
    let trace = vec![1, 2, 3, 4, 5, 6];
    let (min_trace, dd_shrunk) = rs_parity_oracle::delta_debug_trace(&trace, |s| s.contains(&2) && s.contains(&5));
    assert!(dd_shrunk, "expected delta_debug_trace to shrink");
    assert_eq!(min_trace, vec![2, 5]);

    println!("{{\\"ok\\":true,\\"wit\\":true,\\"minI64\\":10,\\"minTraceLen\\":{}}}", min_trace.len());
}
`;
      const res = compileAndRunRustStandalone({
        entry: 'main.rs',
        files: [
          { path: '_runtime.canon.rs', content: runtimeCode },
          { path: 'rs_parity.oracle.canon.rs', content: oracleCode },
          { path: 'main.rs', content: driver },
        ],
      });
      expect(res.exitCode).toBe(0);
      expect(JSON.parse(res.stdout.trim())).toEqual({ ok: true, wit: true, minI64: 10, minTraceLen: 2 });
    });
  });

  test('replay-witnesses accepts version: 1 and legacy unversioned traces, rejects invalid version', async () => {
    await withTempDir(async dir => {
      const program = compileSpec(SPEC);
      const area = program.areas.get('rs_parity')!;
      const oracleCode = generateRustOracleCode(area, program);
      const good = await runRustAreaTests({
        area,
        program,
        config: DEFAULT_CANON_CONFIG,
        workspaceRoot: dir,
        outGenDir: dir,
        oracleCode,
        oracleFileName: 'rs_parity.oracle.canon.rs',
        replayWitnesses: true,
        witnesses: [
          {
            path: join(dir, 'v1.json'),
            trace: {
              version: 1,
              area: 'rs_parity',
              law: 'sanity',
              seed: 1,
              runIndex: 0,
              message: 'ok',
              input: { x: 1 },
              steps: [{ kind: 'action', action: 'inc' }],
              shrunk: false,
            } as never,
          },
          {
            path: join(dir, 'legacy.json'),
            trace: {
              area: 'rs_parity',
              law: 'sanity',
              seed: 1,
              runIndex: 0,
              message: 'ok',
              input: { x: 1 },
              steps: [{ kind: 'action', action: 'inc' }],
              shrunk: false,
            } as never,
          },
        ],
      });
      expect(good.crashes).toEqual([]);
      expect(good.diagnostics.filter(d => d.severity === 'error')).toEqual([]);

      const bad = await runRustAreaTests({
        area,
        program,
        config: DEFAULT_CANON_CONFIG,
        workspaceRoot: dir,
        outGenDir: dir,
        oracleCode,
        oracleFileName: 'rs_parity.oracle.canon.rs',
        replayWitnesses: true,
        witnesses: [
          {
            path: join(dir, 'bad_ver.json'),
            trace: {
              version: 99,
              area: 'rs_parity',
              law: 'sanity',
              seed: 1,
              runIndex: 0,
              message: 'bad',
              input: { x: 1 },
              steps: [{ kind: 'action', action: 'inc' }],
              shrunk: false,
            } as never,
          },
        ],
      });
      expect(bad.diagnostics.some(d => d.code === 'E401' && d.message.includes('unsupported witness schema version'))).toBe(true);
    });
  });

  test('adapter error precedence checks E506 strictly before E509', () => {
    expect(evaluateAdapterStep(false, false, false, false, false)).toBe('rs_step_outcome_e506');
    expect(evaluateAdapterStep(true, true, true, false, false)).toBe('rs_step_handle_e509');
    expect(evaluateAdapterStep(true, false, false, false, false)).toBe('rs_step_handle_e509');
    expect(evaluateAdapterStep(true, false, false, true, false)).toBe('rs_step_projection_e506');
    expect(evaluateAdapterStep(true, false, false, true, true)).toBe('rs_step_ok');
  });

  test('std::thread::scope 2-way --concurrency runs live trials and emits version: 1 failure witness on crash', async () => {
    await withTempDir(async dir => {
      const program = compileSpec(SPEC);
      const area = program.areas.get('rs_parity')!;
      const oracleCode = generateRustOracleCode(area, program);
      const summary = await runRustAreaTests({
        area,
        program,
        config: DEFAULT_CANON_CONFIG,
        workspaceRoot: dir,
        outGenDir: dir,
        oracleCode,
        oracleFileName: 'rs_parity.oracle.canon.rs',
        cliRuns: 15,
        cliSeed: 99,
        concurrency: true,
        coverageReport: true,
      });
      expect(summary.crashes).toEqual([]);
      expect(summary.concurrencyTrials).toBeGreaterThan(0);

      // Verify serialized witness written to disk includes "version": 1
      const runtimeCode = generateRustRuntimeFile(new Set(), true);
      writeFileSync(join(dir, '_runtime.canon.rs'), runtimeCode);
      const outJson = join(dir, 'wit_out.json');
      const driver = `
#![forbid(unsafe_code)]
#[path = "_runtime.canon.rs"]
#[allow(dead_code, unused_imports)]
pub mod _runtime;
#[path = "rs_parity.oracle.canon.rs"]
#[allow(dead_code, unused_imports)]
pub mod rs_parity_oracle;
use _runtime::WireValue;
fn main() {
    let (_rec, wit) = rs_parity_oracle::run_property_with_shrink(
        "rs_parity", "must_pass", 99, 5,
        |_rng| 42i64,
        |v| Err(format!("boom {v}")),
        |v| rs_parity_oracle::shrink_i64(*v, 0),
        |v| WireValue::Int(*v as i128),
    );
    std::fs::write(${JSON.stringify(outJson)}, wit.unwrap().to_json_string()).unwrap();
}
`;
      const res = compileAndRunRustStandalone({
        entry: 'wit_main.rs',
        files: [
          { path: '_runtime.canon.rs', content: runtimeCode },
          { path: 'rs_parity.oracle.canon.rs', content: oracleCode },
          { path: 'wit_main.rs', content: driver },
        ],
      });
      expect(res.exitCode).toBe(0);
      const parsed = JSON.parse(readFileSync(outJson, 'utf8')) as { version: number; shrunk: boolean; input: number };
      expect(parsed.version).toBe(1);
      expect(parsed.shrunk).toBe(true);
      expect(parsed.input).toBe(0);
    });
  });

  test('Stage 1 audit regressions: HollowAdapter/verifiable adapter E506/E509, parameterized concurrency, guard-miss & pure-rule laws, strict RFC 4648, shrink_i128(MIN), real view 2-safety & Serde', async () => {
    await withTempDir(async dir => {
      // P0 #2: HollowAdapter (self-reported booleans) MUST fail E506; verifiable adapter matching model passes;
      // diverging outcome/state fails E506; refused action with created() handles fails E509.
      const adProg = compileSpec(
        `canon 1.0\narea ad_test\n  binds adapter broken for rust = "./broken.rs"::HollowAdapter\nstate { var n: Int = 0 }\npub action add(k: Int) because "add" { state.n := state.n + k }\n`,
        'ad_test.canon',
      );
      const adArea = adProg.areas.get('ad_test')!;
      const rtRs = generateRustRuntimeFile(new Set(), true);
      const adOracle = generateRustOracleCode(adArea, adProg);
      writeFileSync(
        join(dir, 'broken.rs'),
        'pub struct HollowAdapter;\nimpl HollowAdapter { pub fn new() -> Self { Self } pub fn init(&mut self) {} pub fn step(&mut self) -> bool { true } pub fn project(&mut self) -> bool { true } }\n',
      );
      const hollowRes = runLiveRustAdapterChecks({
        area: adArea,
        program: adProg,
        workspaceRoot: dir,
        runtimeRs: rtRs,
        oracleCode: adOracle,
        seed: 1,
      });
      expect(hollowRes.diagnostics.some(d => d.code === 'E506' && d.message.includes('step_action'))).toBe(true);

      const adOkProg = compileSpec(
        `canon 1.0\narea ad_ok\n  binds adapter good for rust = "./good.rs"::GoodAdapter\n  binds adapter drift for rust = "./drift.rs"::DriftAdapter\n  binds adapter badref for rust = "./badref.rs"::BadRefAdapter\nstate { var n: Int = 0 }\npub enum BadInput = negative_k | other_err\npub action add(k: Int) ! BadInput because "add" {\n  refuse when k < 0 => negative_k\n  state.n := state.n + k\n}\n`,
        'ad_ok.canon',
      );
      const adOkArea = adOkProg.areas.get('ad_ok')!;
      const adOkOracle = generateRustOracleCode(adOkArea, adOkProg);
      writeFileSync(
        join(dir, 'good.rs'),
        [
          'use crate::ad_ok::{ActionInput, ActionOutcome, AdOkState, BadInput};',
          'pub struct GoodAdapter { st: AdOkState }',
          'impl GoodAdapter {',
          '    pub fn new() -> Self { Self { st: AdOkState { n: 0 } } }',
          '    pub fn step_action(&mut self, op: &ActionInput) -> (ActionOutcome, Vec<(String, String)>) {',
          '        match op { ActionInput::Add { k } => if *k < 0 { (ActionOutcome::Add(Err(BadInput::NegativeK)), vec![]) } else { self.st.n += *k; (ActionOutcome::Add(Ok(())), vec![]) } }',
          '    }',
          '    pub fn project_state(&self) -> AdOkState { self.st.clone() }',
          '}',
        ].join('\n'),
      );
      writeFileSync(
        join(dir, 'drift.rs'),
        [
          'use crate::ad_ok::{ActionInput, ActionOutcome, AdOkState, BadInput};',
          'pub struct DriftAdapter { st: AdOkState }',
          'impl DriftAdapter {',
          '    pub fn new() -> Self { Self { st: AdOkState { n: 0 } } }',
          '    pub fn step_action(&mut self, op: &ActionInput) -> (ActionOutcome, Vec<(String, String)>) {',
          '        match op { ActionInput::Add { k } => if *k < 0 { (ActionOutcome::Add(Err(BadInput::NegativeK)), vec![]) } else { self.st.n += *k + 1; (ActionOutcome::Add(Ok(())), vec![]) } }',
          '    }',
          '    pub fn project_state(&self) -> AdOkState { self.st.clone() }',
          '}',
        ].join('\n'),
      );
      writeFileSync(
        join(dir, 'badref.rs'),
        [
          'use crate::ad_ok::{ActionInput, ActionOutcome, AdOkState, BadInput};',
          'pub struct BadRefAdapter { st: AdOkState }',
          'impl BadRefAdapter {',
          '    pub fn new() -> Self { Self { st: AdOkState { n: 0 } } }',
          '    pub fn step_action(&mut self, op: &ActionInput) -> (ActionOutcome, Vec<(String, String)>) {',
          '        match op { ActionInput::Add { k } => if *k < 0 { (ActionOutcome::Add(Err(BadInput::NegativeK)), vec![("Item".into(), "h1".into())]) } else { self.st.n += *k; (ActionOutcome::Add(Ok(())), vec![]) } }',
          '    }',
          '    pub fn project_state(&self) -> AdOkState { self.st.clone() }',
          '}',
        ].join('\n'),
      );
      const goodAdRes = runLiveRustAdapterChecks({
        area: adOkArea,
        program: adOkProg,
        workspaceRoot: dir,
        runtimeRs: rtRs,
        oracleCode: adOkOracle,
        seed: 3,
        selectedAdapterIds: ['good'],
      });
      expect(goodAdRes.diagnostics).toEqual([]);
      expect(goodAdRes.actionsRun).toBeGreaterThan(0);
      expect(goodAdRes.queriesRun).toBeGreaterThan(0);
      const driftAdRes = runLiveRustAdapterChecks({
        area: adOkArea,
        program: adOkProg,
        workspaceRoot: dir,
        runtimeRs: rtRs,
        oracleCode: adOkOracle,
        seed: 3,
        selectedAdapterIds: ['drift'],
      });
      expect(driftAdRes.diagnostics.some(d => d.code === 'E506' && d.message.includes('diverged'))).toBe(true);
      const badRefRes = runLiveRustAdapterChecks({
        area: adOkArea,
        program: adOkProg,
        workspaceRoot: dir,
        runtimeRs: rtRs,
        oracleCode: adOkOracle,
        seed: 3,
        selectedAdapterIds: ['badref'],
      });
      expect(badRefRes.diagnostics.some(d => d.code === 'E509' && d.message.includes('created()'))).toBe(true);

      // P1 #3: Parameterized action concurrency (`pub action add(k: Int)`) runs `trials > 0` and detects race.
      const okConcRes = runRustConcurrencyChecks({
        area: adArea,
        program: adProg,
        runtimeRs: rtRs,
        oracleCode: adOracle,
        seed: 1,
        trials: 6,
      });
      expect(okConcRes.diagnostics).toEqual([]);
      expect(okConcRes.concurrencyTrials).toBe(6);

      const raceRes = runRustConcurrencyChecks({
        area: adArea,
        program: adProg,
        runtimeRs: rtRs,
        oracleCode: adOracle,
        seed: 1,
        trials: 5,
        customConcurrentRunnerRust: 'let mut st = pre.clone(); st.n = 999; (st, None, None)',
      });
      expect(raceRes.diagnostics.some(d => d.code === 'E506' && d.message.includes('linearizability'))).toBe(true);

      // P1 #4: Guard-miss replay fails E506; pure rule call law (`dbl(x) == x * 2`) executes as `ob_covered`.
      const lawProg = compileSpec(
        [
          'canon 1.0',
          'area law_rep',
          'pub rule dbl(x: Int) -> Int because "doubles x" = x * 2',
          'law always_neg [pure] because "checks negative ints" { for any x: Int: x < 0 }',
          'law pos_only [pure] because "guarded law" { for any x: Int: (x > 0) implies (x > 10) }',
          'law dbl_even [pure] because "pure rule law" { for any x: Int: dbl(x) == x * 2 }',
          'law bytes_len_4 [pure] because "checks exact byte len" { for any b: Bytes(len: 4): byte_len(b) == 4 }',
        ].join('\n'),
        'law_rep.canon',
      );
      const lawArea = lawProg.areas.get('law_rep')!;
      const lawOracle = generateRustOracleCode(lawArea, lawProg);
      const badRep = await runRustAreaTests({
        area: lawArea,
        program: lawProg,
        config: DEFAULT_CANON_CONFIG,
        workspaceRoot: dir,
        outGenDir: dir,
        oracleCode: lawOracle,
        oracleFileName: 'law_rep.oracle.canon.rs',
        cliRuns: 1,
        replayWitnesses: true,
        witnesses: [{ path: 'bad.json', trace: { version: 1, area: 'law_rep', law: 'always_neg', input: { x: 42 }, steps: [] } as never }],
      });
      expect(badRep.diagnostics.some(d => d.code === 'E506' && d.message.includes('always_neg'))).toBe(true);

      const guardMissRep = await runRustAreaTests({
        area: lawArea,
        program: lawProg,
        config: DEFAULT_CANON_CONFIG,
        workspaceRoot: dir,
        outGenDir: dir,
        oracleCode: lawOracle,
        oracleFileName: 'law_rep.oracle.canon.rs',
        cliRuns: 1,
        replayWitnesses: true,
        witnesses: [{ path: 'gmiss.json', trace: { version: 1, area: 'law_rep', law: 'pos_only', input: { x: -5 }, steps: [] } as never }],
      });
      expect(guardMissRep.diagnostics.some(d => d.code === 'E506' && d.message.includes('witness did not satisfy law guard'))).toBe(true);

      const okRep = await runRustAreaTests({
        area: lawArea,
        program: lawProg,
        config: DEFAULT_CANON_CONFIG,
        workspaceRoot: dir,
        outGenDir: dir,
        oracleCode: lawOracle,
        oracleFileName: 'law_rep.oracle.canon.rs',
        cliRuns: 1,
        replayWitnesses: true,
        witnesses: [{ path: 'ok.json', trace: { version: 1, area: 'law_rep', law: 'always_neg', input: { x: -1 }, steps: [] } as never }],
      });
      expect(okRep.diagnostics.filter(d => d.message.includes('replay'))).toEqual([]);

      // P0 #1 + P2 #6: Real `check_view_2safety_<view>` passes valid view, catches leaked dropped field,
      // and standalone oracle reports `ob_unsupported` honestly.
      const vProg = compileSpec(
        `canon 1.0\narea vw\n  codec with { field_case: "camel", option: "omit", bytes_encoding: "hex" }\npub record Item { tenant_id: String, display_name: String, secret_val: String, tag: Bytes(len: 4) }\npub view ItemView of Item for (is_admin: Bool) because "Stage 1 view test" {\n  keep tenant_id as tenant_id\n  keep display_name, tag\n  redact secret_val when is_admin\n  compute has_secret: Bool because "Presence bit." = declassify(self.secret_val != "")\n}\n`,
        'vw.canon',
      );
      const vArea = vProg.areas.get('vw')!;
      const vApp = generateRustAppFiles({ area: vArea, program: vProg, runtimeModPath: 'super::_runtime' }).files[0]!.content;
      const vAppLeaked = vApp
        .replace(
          'pub fn project_item_view(self_: &Item, is_admin: bool)',
          'pub fn project_item_view(self_: &Item, _is_admin: bool)',
        )
        .replace(
          'secret_val: if is_admin { Some(self_.secret_val.clone()) } else { Option::<String>::None },',
          'secret_val: Some(self_.secret_val.clone()),',
        );
      expect(vAppLeaked).not.toBe(vApp);
      const vSerde = generateRustSerdeCode({ area: vArea, program: vProg });
      expect(vSerde).toContain('struct SerdeItemView');
      expect(vSerde).toContain('fn from_serde_json_item_view');
      const pRun = compileAndRunRustStandalone({
        files: [
          { path: '_runtime.rs', content: rtRs },
          { path: 'vw.rs', content: vApp },
          { path: 'vw_leak.rs', content: vAppLeaked },
          { path: 'vw_oracle.rs', content: generateRustOracleCode(vArea, vProg) },
          { path: 'law_rep_oracle.rs', content: lawOracle },
          {
            path: 'main.rs',
            content: `
mod _runtime; mod vw; mod vw_leak; mod vw_oracle; mod law_rep_oracle;
fn main() {
    use _runtime::*;
    assert!(bytes_decode_base64url("AAAA======", "$").is_err());
    assert!(bytes_decode_base64url("A", "$").is_err());
    assert!(bytes_decode_base64("AB==", "$").is_err());
    assert!(bytes_decode_base64("AAB=", "$").is_err());
    assert_eq!(bytes_decode_raw(&bytes_encode_raw(&[0xFFu8, 0xFEu8, 0x00u8]), "$").unwrap(), vec![0xFFu8, 0xFEu8, 0x00u8]);
    assert!(vw_oracle::shrink_i128(i128::MIN, 0).contains(&0));
    let mut rng = vw_oracle::CanonRng::new(1);
    for _ in 0..20 { assert!((3..=5).contains(&rng.gen_ascii_string_range(3, 5).len())); assert_eq!(rng.gen_bytes_range(4, 4).len(), 4); }
    let lsum = law_rep_oracle::run_oracle_summary(1, 5).to_json_string();
    assert!(lsum.contains("bytes_len_4") && lsum.contains("ob_covered"), "{lsum}");
    assert!(lsum.contains("\\"law\\":\\"dbl_even\\",\\"status\\":\\"ob_covered\\""), "{lsum}");
    let vsum = vw_oracle::run_oracle_summary(1, 5).to_json_string();
    assert!(vsum.contains("view_2safety::ItemView") && vsum.contains("ob_unsupported"), "{vsum}");
    assert!(vw::check_view_2safety_item_view(1, 20).expect("valid view passes") > 0);
    assert!(vw_leak::check_view_2safety_item_view(1, 20).is_err(), "leaking redacted field must fail 2-safety");
    let item = vw::Item { tenant_id: "t1".into(), display_name: "Ada".into(), secret_val: "shh".into(), tag: vec![1, 2, 3, 4] };
    let pv = vw::project_item_view(&item, false);
    let j = vw::to_json_item_view(&pv);
    assert!(j.contains("\\"tenant_id\\":\\"t1\\"") && j.contains("\\"displayName\\":\\"Ada\\"") && !j.contains("\\"secretVal\\"") && j.contains("\\"hasSecret\\":true"), "{j}");
    assert_eq!(vw::from_json_item_view(&j).expect("rt"), pv);
    println!("{{\\"ok\\":true}}");
}
`,
          },
        ],
        parseJson: true,
      });
      expect(pRun.ok, `${pRun.phase}: ${pRun.error}\n${pRun.stderr}`).toBe(true);
      expect(pRun.json).toEqual({ ok: true });
    });
  });

  test('Gate 2 regressions: oracle pub enum + nested Option<E>, lattice join_over borrow, repeated pure rule law, and progressive W515', async () => {
    await withTempDir(dir => {
      // #483 P1 #2 + P2 #7: pub rule taking Option<Tier> + law calling pure rule dbl() multiple times
      const enumProg = compileSpec(
        [
          'canon 1.0',
          'area g2_rs',
          'pub enum Tier = low | high',
          'pub rule tier_or(o: Tier?) -> Int because "tier score" = match o { | some(low) => 1 | some(high) => 2 | none => 0 }',
          'pub rule dbl(x: Int) -> Int because "doubles x" = x * 2',
          'law tier_nonneg [pure] because "nested enum rule" { for any x: Int: tier_or(if x > 0 then some(high) else none) >= 0 }',
          'law dbl_add [pure] because "repeated pure rule call" { for any x: Int, y: Int: dbl(x) + dbl(y) == dbl(x + y) }',
        ].join('\n'),
        'g2_rs.canon',
      );
      const enumArea = enumProg.areas.get('g2_rs')!;
      const enumOracle = generateRustOracleCode(enumArea, enumProg);
      expect(enumOracle).toContain('pub enum Tier');
      const rtRs = generateRustRuntimeFile(new Set(), true);
      const runEnum = compileAndRunRustStandalone({
        files: [
          { path: '_runtime.rs', content: rtRs },
          { path: 'g2_rs_oracle.rs', content: enumOracle },
          {
            path: 'main.rs',
            content: [
              'mod _runtime; mod g2_rs_oracle;',
              'fn main() {',
              '    let s = g2_rs_oracle::run_oracle_summary(1, 10).to_json_string();',
              '    assert!(s.contains("\\"law\\":\\"tier_nonneg\\",\\"status\\":\\"ob_covered\\""), "{s}");',
              '    assert!(s.contains("\\"law\\":\\"dbl_add\\",\\"status\\":\\"ob_covered\\""), "{s}");',
              '    println!("{{\\"ok\\":true}}");',
              '}',
            ].join('\n'),
          },
        ],
        parseJson: true,
      });
      expect(runEnum.ok).toBe(true);
      expect(runEnum.json).toEqual({ ok: true });

      // #483 P1 #3: lattice join_over must not move `caps` when reused and must init from `::BOTTOM`
      const latProg = compileSpec(
        [
          'canon 1.0',
          'area g2_lat',
          'pub lattice Cap = c_none < c_read < c_all',
          'pub rule all_and_many(caps: Set<Cap>) -> Bool because "reuses caps" = (join_over(c in caps: c) == c_all) and (size(caps) >= 2)',
        ].join('\n'),
        'g2_lat.canon',
      );
      const latArea = latProg.areas.get('g2_lat')!;
      const latApp = generateRustAppFiles({ area: latArea, program: latProg, runtimeModPath: 'super::_runtime' }).files[0]!.content;
      expect(latApp).toContain('Cap::BOTTOM');
      expect(latApp).toContain('.iter().copied()');
      const runLat = compileAndRunRustStandalone({
        files: [
          { path: '_runtime.rs', content: rtRs },
          { path: 'g2_lat.rs', content: latApp },
          {
            path: 'main.rs',
            content: [
              'mod _runtime; mod g2_lat;',
              'use std::collections::BTreeSet;',
              'fn main() {',
              '    let mut s = BTreeSet::new();',
              '    s.insert(g2_lat::Cap::CRead);',
              '    s.insert(g2_lat::Cap::CAll);',
              '    assert!(g2_lat::all_and_many(&s));',
              '    println!("{{\\"ok\\":true}}");',
              '}',
            ].join('\n'),
          },
        ],
        parseJson: true,
      });
      expect(runLat.ok).toBe(true);
      expect(runLat.json).toEqual({ ok: true });

      // Progressive W515 clone scanning (default-on progressive ladder, off disables)
      const makeHeavyFn = (name: string) =>
        [
          `pub fn ${name}(x: i64, y: i64, z: i64) -> i64 {`,
          '    let a = x + y * 2;',
          '    let b = y + z * 3;',
          '    let c = z + x * 4;',
          '    let d = a + b + c;',
          '    let e = d * 2 - a;',
          '    let f = e + b - c;',
          '    let g = if f > 0 { f + d } else { d - f };',
          '    let h = if g > 10 { g + e } else { g + f };',
          '    let i = h + a + b + c + d;',
          '    let j = i * 3 + e - f + g;',
          '    j + h + i',
          '}',
        ].join('\n');
      const files = [
        { path: 'src/a.rs', content: makeHeavyFn('fn_alpha') },
        { path: 'src/b.rs', content: makeHeavyFn('fn_beta') },
      ];
      const progDiags = analyzeRustHygiene({
        program: enumProg,
        config: { ...DEFAULT_CANON_CONFIG, hygiene: { ...DEFAULT_CANON_CONFIG.hygiene, clone_mode: 'progressive' } },
        workspaceRoot: dir,
        files,
      });
      const w515 = progDiags.filter(d => d.code === 'W515');
      expect(w515.length).toBeGreaterThan(0);
      expect(w515[0]!.message).toContain('[tier >=');
      const offDiags = analyzeRustHygiene({
        program: enumProg,
        config: { ...DEFAULT_CANON_CONFIG, hygiene: { ...DEFAULT_CANON_CONFIG.hygiene, clone_mode: 'off' } },
        workspaceRoot: dir,
        files,
      });
      expect(offDiags.filter(d => d.code === 'W515')).toEqual([]);
    });
  });
});
