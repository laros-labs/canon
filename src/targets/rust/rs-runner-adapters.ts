/**
 * Live Rust `binds adapter` `SpecAdapter` verifier and `std::thread::scope` + `Barrier::new(2)`
 * 2-way `--concurrency` linearizability verifier for `canon test --target rust`.
 *
 * 100% `std`-only Edition 2024, `#![forbid(unsafe_code)]`, zero external crates.
 * - `runLiveRustAdapterChecks`: compiles `<area>.canon.rs` + user adapter, rejects hollow
 *   self-reported boolean adapters (`E506`), and verifies actual outcome (`E506` strictly
 *   before `E509`), created-handle queue (`E509`), refusals, and projected state against
 *   the pure Rust reference model `step_<area>_action`.
 * - `runRustConcurrencyChecks`: samples both 0-arg AND parameterized `ActionInput` ops via
 *   `CanonRng` and checks concurrent `(A || B)` post-state & returns against sequential
 *   `(A then B)` and `(B then A)` on the real generated `step_<area>_action`.
 */

import { existsSync, readFileSync } from 'node:fs';
import { makeDiagnostic, makeSpan, type Diagnostic } from '../../core/diagnostics.ts';
import type { AreaEnv, ProgramEnv } from '../../core/env.ts';
import { formatDecimal } from '../../core/eval/decimal.ts';
import type { CanonValue } from '../../core/eval/values.ts';
import { getOrLowerArea } from '../../core/ir/lower.ts';
import { verifyExamples } from '../../core/runtime/examples.ts';
import type { SemType } from '../../core/types.ts';
import { generateRustAppFiles } from './app-emitter.ts';
import { evaluateAdapterStep } from './codegen/adapter-factory.ts';
import { escapeRustIdent, rsPascalName, rsSnakeName } from './codegen/context.ts';
import { rsModName } from './codegen/store-context.ts';
import { buildRsTypeSampleExpr } from './codegen/v010-emit.ts';
import { compileAndRunCargoHarness, compileAndRunRustStandalone, type RustToolchainConfig } from './rs-exec.ts';
import { resolveRustHeaderEndpoints } from './rs-runner-binds.ts';

export interface ResolvedRustAdapter {
  readonly id: string;
  readonly rsPath: string;
  readonly symbol: string;
  readonly hasCargoToml: boolean;
  readonly cargoDir?: string;
}

export interface RustWitnessOut {
  readonly version: 1;
  readonly area: string;
  readonly law: string;
  readonly seed: number;
  readonly runIndex: number;
  readonly message: string;
  readonly input: unknown;
  readonly steps: readonly unknown[];
  readonly shrunk: boolean;
}

export interface RustAdapterHarnessOutcome {
  readonly diagnostics: readonly Diagnostic[];
  readonly crashes: readonly string[];
  readonly actionsRun: number;
  readonly queriesRun: number;
  readonly witnesses: readonly RustWitnessOut[];
}

export interface RustConcurrencyOutcome {
  readonly diagnostics: readonly Diagnostic[];
  readonly crashes: readonly string[];
  readonly concurrencyTrials: number;
  readonly witnesses: readonly RustWitnessOut[];
}

function genParamExprRs(t: SemType, rngVar: string, areaMod: string): string | null {
  return buildRsTypeSampleExpr(
    t,
    rngVar,
    {
      resolveEnumName: u => `${areaMod}::${rsPascalName(u.name)}`,
      genBool: r => `${r}.gen_bool()`,
      genIntRange: (r, lo, hi) => `${r}.gen_i64_range(${lo}, ${hi})`,
      genString: (r, lo, hi, unbounded) =>
        unbounded ? `${r}.gen_ascii_string(8)` : `${r}.gen_ascii_string_range(${lo}, ${hi})`,
      genBytes: (r, lo, hi) => `${r}.gen_bytes_range(${lo}, ${hi})`,
      genIndex: (r, len) => `${r}.gen_usize(${len})`,
    },
    50,
    12,
  );
}

function buildCallableSamplerArm(
  cal: { readonly name: string; readonly params: readonly { readonly name: string; readonly type: SemType }[] },
  enumName: 'ActionInput' | 'QueryInput',
  areaMod: string,
  rngVar: string,
): string | null {
  const variant = `${areaMod}::${enumName}::${rsPascalName(cal.name)}`;
  if (cal.params.length === 0) return variant;
  const fieldExprs: string[] = [];
  for (const p of cal.params) {
    const g = genParamExprRs(p.type, rngVar, areaMod);
    if (!g) return null;
    fieldExprs.push(`${escapeRustIdent(rsSnakeName(p.name))}: ${g}`);
  }
  return `${variant} { ${fieldExprs.join(', ')} }`;
}

function serializeStepArgsJson(
  params: readonly { readonly name: string }[],
  argVals: readonly CanonValue[],
): Record<string, unknown> | undefined {
  const args: Record<string, unknown> = {};
  for (let i = 0; i < params.length; i++) {
    const av = argVals[i];
    const j = av !== undefined ? canonValueToWireJson(av) : undefined;
    if (j === undefined) return undefined;
    args[params[i]!.name] = j;
  }
  return args;
}

function canonValueToWireJson(val: CanonValue): unknown | undefined {
  switch (val.kind) {
    case 'unit': return null;
    case 'bool': return val.value;
    case 'int': return Number.isSafeInteger(Number(val.value)) ? Number(val.value) : val.value.toString();
    case 'string': return val.value;
    case 'enum':
    case 'lattice': return val.member;
    case 'timestamp':
    case 'duration': return Number(val.ticks);
    case 'handle': return `${val.entityKind}#${val.id}`;
    case 'decimal': return formatDecimal(val);
    case 'bytes': {
      let bin = '';
      for (const b of val.value) bin += String.fromCharCode(b);
      return btoa(bin);
    }
    case 'interval': {
      const start = canonValueToWireJson(val.start);
      const end = canonValueToWireJson(val.end);
      return start === undefined || end === undefined ? undefined : { start, end };
    }
    case 'result': {
      const inner = canonValueToWireJson(val.value);
      return inner === undefined ? undefined : { ok: val.ok, value: inner };
    }
    case 'union': {
      if (val.args.length === 0) return { kind: val.variant };
      const wireArgs: unknown[] = [];
      for (const arg of val.args) {
        const j = canonValueToWireJson(arg);
        if (j === undefined) return undefined;
        wireArgs.push(j);
      }
      return { kind: val.variant, args: wireArgs };
    }
    case 'option': return val.value === null ? null : canonValueToWireJson(val.value);
    case 'list':
    case 'set':
    case 'tuple': {
      const out: unknown[] = [];
      for (const el of val.elements) {
        const j = canonValueToWireJson(el);
        if (j === undefined) return undefined;
        out.push(j);
      }
      return out;
    }
    case 'map': {
      const out: unknown[] = [];
      for (const e of val.entries) {
        const k = canonValueToWireJson(e.key);
        const v = canonValueToWireJson(e.value);
        if (k === undefined || v === undefined) return undefined;
        out.push([k, v]);
      }
      return out;
    }
    case 'record': {
      const out: Record<string, unknown> = {};
      for (const f of val.fields) {
        const fv = canonValueToWireJson(f.value);
        if (fv === undefined) return undefined;
        out[f.name] = fv;
      }
      return out;
    }
    default: return undefined;
  }
}

const ctorExprPlaceholder = '__CANON_AD_CTOR__';

function buildRustQueryReplayLines(area: AreaEnv, program: ProgramEnv, areaMod: string): string[] {
  const irArea = getOrLowerArea(area, program);
  if (irArea.queries.length === 0) return [];
  const seedInfo = verifyExamples(area, program, [], undefined, { draft: true, seedCollection: true });
  const plans = (seedInfo.queryReplayPlans ?? []).filter(p => !p.hasCustomSetup);
  const lines: string[] = [];
  for (const plan of plans) {
    const stepStmts: string[] = [];
    let valid = true;
    for (const st of plan.steps) {
      if (st.kind === 'action') {
        const act = irArea.actions.find(a => a.name === st.name);
        const args = act !== undefined ? serializeStepArgsJson(act.params, st.argVals) : undefined;
        if (args === undefined) { valid = false; break; }
        const json = JSON.stringify(JSON.stringify({ action: st.name, args }));
        stepStmts.push(
          `            match WireValue::parse_json(${json}).and_then(|w| ${areaMod}::decode_action_input(&w)) {`,
          '                Ok(_op) => {',
          `                    let (_exp_out, _next_st) = match ${areaMod}::step_${areaMod}_action(&q_ref_state, _op.clone()) { ${areaMod}::StepOutcome::Ok { state, outcome } => (Some(outcome), state), ${areaMod}::StepOutcome::Disabled => (None, q_ref_state.clone()) };`,
          '                    if let Ok((_act_out, _)) = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| ad.step_action(&_op))) {',
          '                        actions_run += 1;',
          '                        if Some(&_act_out) != _exp_out.as_ref() { outcome_ok = false; detail = format!("query replay action outcome mismatch: expected {_exp_out:?}, got {_act_out:?}"); break \'_qreplay; }',
          '                        q_ref_state = _next_st;',
          '                    } else { outcome_ok = false; detail = String::from("query replay step_action panicked"); break \'_qreplay; }',
          '                }',
          '                Err(_e) => { outcome_ok = false; detail = format!("query replay action decode failed: {_e}"); break \'_qreplay; }',
          '            }',
        );
      } else {
        const qry = irArea.queries.find(q => q.name === st.name);
        const args = qry !== undefined ? serializeStepArgsJson(qry.params, st.argVals) : undefined;
        if (args === undefined) { valid = false; break; }
        const json = JSON.stringify(JSON.stringify({ query: st.name, args }));
        stepStmts.push(
          `            match WireValue::parse_json(${json}).and_then(|w| ${areaMod}::decode_query_input(&w)) {`,
          '                Ok(_q) => {',
          `                    let _exp_q = ${areaMod}::run_${areaMod}_query(&q_ref_state, _q.clone());`,
          '                    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| ad.run_query(&_q))) {',
          '                        Ok(_act_q) => { queries_run += 1; if _act_q != _exp_q { projection_ok = false; detail = format!("query replay mismatch: expected {_exp_q:?}, got {_act_q:?}"); break \'_qreplay; } }',
          '                        Err(_) => { projection_ok = false; detail = String::from("query replay run_query panicked"); break \'_qreplay; }',
          '                    }',
          '                }',
          '                Err(_e) => { projection_ok = false; detail = format!("query replay query decode failed: {_e}"); break \'_qreplay; }',
          '            }',
        );
      }
    }
    if (!valid || stepStmts.length === 0) continue;
    lines.push(
      '    if outcome_ok && projection_ok {',
      `        let mut q_ref_state = ${areaMod}::create_initial_${areaMod}_state();`,
      `        if let Ok(ref mut ad) = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| ${ctorExprPlaceholder})) {`,
      "            '_qreplay: {",
      ...stepStmts,
      '            }',
      '        }',
      '    }',
    );
  }
  return lines;
}

/** Collects `binds adapter` clauses targeting Rust (`for rust` / `for rs` or unqualified). */
export function resolveRustAdapters(area: AreaEnv, workspaceRoot: string): readonly ResolvedRustAdapter[] {
  return resolveRustHeaderEndpoints(area, workspaceRoot, 'binds_adapter').map(ep => ({
    id: ep.name,
    rsPath: ep.rsPath,
    symbol: ep.symbol,
    hasCargoToml: ep.hasCargoToml,
    ...(ep.cargoDir !== undefined ? { cargoDir: ep.cargoDir } : {}),
  }));
}

/**
 * Generates and runs a `std`-only Rust model-vs-adapter verifier against `<area>.canon.rs`.
 * Rejects hollow adapters returning self-reported booleans (`E506`).
 * Verifiable adapters must implement `step_action(&mut self, &ActionInput) -> (ActionOutcome, Vec<(String, String)>)`
 * and `project_state(&self) -> <Area>State`; enforces `E506` strictly before `E509`.
 */
export function runLiveRustAdapterChecks(params: {
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
  readonly workspaceRoot: string;
  readonly runtimeRs: string;
  readonly oracleCode: string;
  readonly seed: number;
  readonly selectedAdapterIds?: readonly string[];
  readonly toolchain?: RustToolchainConfig;
}): RustAdapterHarnessOutcome {
  const { area, program, workspaceRoot, runtimeRs, oracleCode, seed, selectedAdapterIds, toolchain } = params;
  const zeroSpan = makeSpan({ line: 1, col: 1, offset: 0 }, { line: 1, col: 1, offset: 0 });
  const allAdapters = resolveRustAdapters(area, workspaceRoot);
  const selected =
    selectedAdapterIds && selectedAdapterIds.length > 0
      ? allAdapters.filter(a => selectedAdapterIds.includes(a.id))
      : allAdapters;
  if (selected.length === 0) {
    return { diagnostics: [], crashes: [], actionsRun: 0, queriesRun: 0, witnesses: [] };
  }

  const irArea = getOrLowerArea(area, program);
  const appCode = generateRustAppFiles({ area, program, runtimeModPath: 'super::_runtime' }).files[0]?.content ?? '';
  const areaMod = rsModName(area.areaName);
  const areaPascal = rsPascalName(area.areaName);
  const oracleMod = `${areaMod}_oracle`;
  const samplableActions = irArea.actions
    .map(a => buildCallableSamplerArm(a, 'ActionInput', areaMod, 'rng'))
    .filter((s): s is string => s !== null);
  const samplableQueries = irArea.queries
    .map(q => buildCallableSamplerArm(q, 'QueryInput', areaMod, 'rng'))
    .filter((s): s is string => s !== null);
  const queryReplayLinesRaw = buildRustQueryReplayLines(area, program, areaMod);
  const diagnostics: Diagnostic[] = [];
  const crashes: string[] = [];
  const witnesses: RustWitnessOut[] = [];
  let actionsRun = 0;
  let queriesRun = 0;

  for (const ad of selected) {
    if (!existsSync(ad.rsPath)) {
      diagnostics.push(makeDiagnostic('E501', area.file, zeroSpan, `Bound Rust adapter file "${ad.rsPath}" for '${ad.id}' does not exist.`, { area: area.areaName }));
      continue;
    }
    const adSrc = readFileSync(ad.rsPath, 'utf8');
    const hasStepAction = /\bfn\s+step_action\s*\(/.test(adSrc);
    const hasProjectState = /\bfn\s+project_state\s*\(/.test(adSrc);
    if (!hasStepAction || !hasProjectState) {
      const msg = `Adapter '${ad.id}' does not expose verifiable step_action(&mut self, &ActionInput) and project_state(&self) -> ${areaPascal}State methods (cannot verify against reference model; self-reported booleans are rejected).`;
      diagnostics.push(makeDiagnostic('E506', area.file, zeroSpan, msg, { area: area.areaName }));
      witnesses.push({ version: 1, area: area.areaName, law: `adapter::${ad.id}`, seed, runIndex: 0, message: msg, input: { adapter: ad.id }, steps: [], shrunk: false });
      continue;
    }

    const hasNew = /\bfn\s+new\s*\(/.test(adSrc);
    const hasRunQuery = /\bfn\s+run_query\s*\(/.test(adSrc);
    const ctor = hasNew ? `user_adapter::${ad.symbol}::new()` : `user_adapter::${ad.symbol}::default()`;
    const queryReplayLines = hasRunQuery ? queryReplayLinesRaw.map(l => l.replaceAll(ctorExprPlaceholder, ctor)) : [];
    const sampleArm =
      samplableActions.length > 0
        ? `match rng.gen_usize(${samplableActions.length}) { ${samplableActions.map((s, i) => `${i} => ${s},`).join(' ')} _ => unreachable!() }`
        : '';
    const querySweepLines =
      hasRunQuery && samplableQueries.length > 0
        ? [
            `        for _qi in 0..${samplableQueries.length} {`,
            `            if !outcome_ok || !projection_ok { break; }`,
            `            let _q = match _qi { ${samplableQueries.map((s, i) => `${i} => ${s},`).join(' ')} _ => unreachable!() };`,
            `            let _exp_q_res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| ${areaMod}::run_${areaMod}_query(&ref_state, _q.clone())));`,
            `            let Ok(_exp_q) = _exp_q_res else { continue; };`,
            '            match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| ad.run_query(&_q))) {',
            '                Ok(_act_q) => { queries_run += 1; if _act_q != _exp_q { projection_ok = false; detail = format!("query mismatch: expected {_exp_q:?}, got {_act_q:?}"); break; } }',
            '                Err(_) => { projection_ok = false; detail = String::from("adapter run_query() panicked"); break; }',
            '            }',
            '        }',
          ]
        : [];
    const driver = [
      '#![forbid(unsafe_code)]',
      '#![allow(dead_code, unused_imports, unused_variables, unused_mut)]',
      'mod _runtime;',
      `mod ${areaMod};`,
      `mod ${oracleMod};`,
      `#[path = ${JSON.stringify(ad.rsPath)}]`,
      'mod user_adapter;',
      '',
      'fn main() {',
      '    use _runtime::WireValue;',
      `    let mut rng = ${oracleMod}::CanonRng::new(${seed}u64);`,
      `    let mut ref_state = ${areaMod}::create_initial_${areaMod}_state();`,
      `    let mut outcome_ok = true; let mut is_refused = false; let mut queue_ok = true; let mut projection_ok = true;`,
      '    let mut actions_run: i128 = 0; let mut queries_run: i128 = 0; let mut detail = String::new();',
      `    let mut ad_res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| ${ctor}));`,
      '    if let Ok(ref mut ad) = ad_res {',
      ...(sampleArm
        ? [
            '        for _step in 0..5 {',
            `            let op = ${sampleArm};`,
            `            let model_step = ${areaMod}::step_${areaMod}_action(&ref_state, op.clone());`,
            `            let (expected_outcome, next_ref_state) = match model_step {`,
            `                ${areaMod}::StepOutcome::Ok { state, outcome } => (Some(outcome), state),`,
            `                ${areaMod}::StepOutcome::Disabled => (None, ref_state.clone()),`,
            '            };',
            '            let actual = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| ad.step_action(&op)));',
            '            match actual {',
            '                Err(_) => { outcome_ok = false; detail = String::from("adapter step_action() panicked"); break; }',
            '                Ok((act_out, act_created)) => {',
            '                    actions_run += 1;',
            '                    if Some(&act_out) != expected_outcome.as_ref() {',
            '                        outcome_ok = false; detail = format!("outcome mismatch: expected {expected_outcome:?}, got {act_out:?}"); break;',
            '                    }',
            '                    let _dbg = format!("{act_out:?}");',
            '                    let _is_err_out = _dbg.find(\'(\').is_some_and(|i| _dbg[i + 1..].starts_with("Err("));',
            '                    if !act_created.is_empty() && (_is_err_out || expected_outcome.is_none()) {',
            '                        is_refused = true; queue_ok = false; detail = String::from("refused action recorded created() handles"); break;',
            '                    }',
            '                    ref_state = next_ref_state;',
            '                    let proj = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| ad.project_state()));',
            '                    match proj {',
            '                        Err(_) => { projection_ok = false; detail = String::from("adapter project_state() panicked"); break; }',
            '                        Ok(st) => { queries_run += 1; if st != ref_state { projection_ok = false; detail = String::from("projected adapter state diverged from reference model"); break; } }',
            '                    }',
            '                }',
            '            }',
            '        }',
          ]
        : []),
      ...querySweepLines,
      '    } else { outcome_ok = false; detail = String::from("adapter constructor panicked"); }',
      ...queryReplayLines,
      '    let out = WireValue::Object(vec![',
      '        (String::from("outcomeOk"), WireValue::Bool(outcome_ok)),',
      '        (String::from("isRefused"), WireValue::Bool(is_refused)),',
      '        (String::from("queueOk"), WireValue::Bool(queue_ok)),',
      '        (String::from("projectionOk"), WireValue::Bool(projection_ok)),',
      '        (String::from("actionsRun"), WireValue::Int(actions_run)),',
      '        (String::from("queriesRun"), WireValue::Int(queries_run)),',
      '        (String::from("detail"), WireValue::Str(detail)),',
      '    ]);',
      '    println!("{}", out.to_json_string());',
      '}',
      '',
    ].join('\n');

    const files = [
      { path: '_runtime.rs', content: runtimeRs },
      { path: `${areaMod}.rs`, content: appCode },
      { path: `${oracleMod}.rs`, content: oracleCode },
      { path: 'main.rs', content: driver },
    ];
    const res = ad.hasCargoToml
      ? compileAndRunCargoHarness({
          crateName: `canon_adapter_${rsModName(ad.id)}`,
          cargoToml: `[package]\nname = "canon_adapter_${rsModName(ad.id)}"\nversion = "0.1.0"\nedition = "2024"\n`,
          files: files.map(f => ({ path: f.path === 'main.rs' ? 'src/main.rs' : `src/${f.path}`, content: f.content })),
          subcommand: 'run',
          parseJson: true,
          offline: true,
          toolchain,
        })
      : compileAndRunRustStandalone({ files, parseJson: true, toolchain });

    if (!res.ok) {
      const msg = res.error ?? res.stderr ?? `Rust adapter '${ad.id}' execution failed`;
      crashes.push(msg);
      diagnostics.push(makeDiagnostic('E506', area.file, zeroSpan, `Rust adapter '${ad.id}' ${res.phase} failed: ${msg}`, { area: area.areaName }));
      witnesses.push({ version: 1, area: area.areaName, law: `adapter::${ad.id}`, seed, runIndex: 0, message: msg, input: { adapter: ad.id, symbol: ad.symbol }, steps: [], shrunk: false });
      continue;
    }

    const parsed = res.json as { outcomeOk?: boolean; isRefused?: boolean; queueOk?: boolean; projectionOk?: boolean; actionsRun?: number; queriesRun?: number; detail?: string } | undefined;
    actionsRun += parsed?.actionsRun ?? 0;
    queriesRun += parsed?.queriesRun ?? 0;
    const verdict = evaluateAdapterStep(parsed?.outcomeOk ?? true, parsed?.isRefused ?? false, !(parsed?.queueOk ?? true), parsed?.queueOk ?? true, parsed?.projectionOk ?? true);
    if (verdict !== 'rs_step_ok') {
      const code = verdict === 'rs_step_handle_e509' ? 'E509' : 'E506';
      const detail = parsed?.detail && parsed.detail.length > 0 ? parsed.detail : `Adapter verdict ${verdict}`;
      diagnostics.push(makeDiagnostic(code, area.file, zeroSpan, `Rust adapter '${ad.id}' failed (${verdict}): ${detail}`, { area: area.areaName }));
      witnesses.push({ version: 1, area: area.areaName, law: `adapter::${ad.id}`, seed, runIndex: 0, message: detail, input: { adapter: ad.id, verdict }, steps: [], shrunk: false });
    }
  }
  return { diagnostics, crashes, actionsRun, queriesRun, witnesses };
}

/**
 * Runs a `std`-only `std::thread::scope` + `Barrier::new(2)` 2-way `--concurrency`
 * linearizability check across BOTH 0-arg AND parameterized `ActionInput` actions
 * directly against the area's REAL generated `step_<area>_action`.
 */
export function runRustConcurrencyChecks(params: {
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
  readonly runtimeRs: string;
  readonly oracleCode: string;
  readonly seed: number;
  readonly trials: number;
  readonly toolchain?: RustToolchainConfig;
  readonly customConcurrentRunnerRust?: string;
}): RustConcurrencyOutcome {
  const { area, program, runtimeRs, oracleCode, seed, trials, toolchain, customConcurrentRunnerRust } = params;
  const irArea = getOrLowerArea(area, program);
  if (trials <= 0 || irArea.actions.length === 0) {
    return { diagnostics: [], crashes: [], concurrencyTrials: 0, witnesses: [] };
  }

  const zeroSpan = makeSpan({ line: 1, col: 1, offset: 0 }, { line: 1, col: 1, offset: 0 });
  const appCode = generateRustAppFiles({ area, program, runtimeModPath: 'super::_runtime' }).files[0]?.content ?? '';
  const areaMod = rsModName(area.areaName);
  const areaPascal = rsPascalName(area.areaName);
  const oracleMod = `${areaMod}_oracle`;
  const samplableActions = irArea.actions
    .map(a => buildCallableSamplerArm(a, 'ActionInput', areaMod, 'rng'))
    .filter((s): s is string => s !== null);
  const canRun = samplableActions.length > 0 && appCode.includes(`pub fn step_${areaMod}_action`);
  if (!canRun) {
    return { diagnostics: [], crashes: [], concurrencyTrials: 0, witnesses: [] };
  }

  const sampleArm = `match rng.gen_usize(${samplableActions.length}) { ${samplableActions.map((s, i) => `${i} => ${s},`).join(' ')} _ => unreachable!() }`;
  const defaultConcurrentBody = [
    '        let shared = Arc::new(Mutex::new(pre.clone()));',
    '        let barrier = Arc::new(Barrier::new(2));',
    '        let (res_a, res_b) = thread::scope(|scope| {',
    '            let s1 = Arc::clone(&shared); let b1 = Arc::clone(&barrier); let op1 = op_a.clone();',
    `            let h1 = scope.spawn(move || { b1.wait(); let mut g = s1.lock().unwrap(); match ${areaMod}::step_${areaMod}_action(&g, op1) { ${areaMod}::StepOutcome::Ok { state, outcome } => { *g = state; Some(outcome) } ${areaMod}::StepOutcome::Disabled => None } });`,
    '            let s2 = Arc::clone(&shared); let b2 = Arc::clone(&barrier); let op2 = op_b.clone();',
    `            let h2 = scope.spawn(move || { b2.wait(); let mut g = s2.lock().unwrap(); match ${areaMod}::step_${areaMod}_action(&g, op2) { ${areaMod}::StepOutcome::Ok { state, outcome } => { *g = state; Some(outcome) } ${areaMod}::StepOutcome::Disabled => None } });`,
    '            (h1.join().unwrap(), h2.join().unwrap())',
    '        });',
    '        let post = shared.lock().unwrap().clone();',
    '        (post, res_a, res_b)',
  ].join('\n');

  const driver = [
    '#![forbid(unsafe_code)]',
    '#![allow(dead_code, unused_imports, unused_variables)]',
    'mod _runtime;',
    `mod ${areaMod};`,
    `mod ${oracleMod};`,
    'use std::sync::{Arc, Barrier, Mutex};',
    'use std::thread;',
    'use _runtime::WireValue;',
    `fn apply_seq(st: &${areaMod}::${areaPascal}State, op: ${areaMod}::ActionInput) -> (${areaMod}::${areaPascal}State, Option<${areaMod}::ActionOutcome>) {`,
    `    match ${areaMod}::step_${areaMod}_action(st, op) {`,
    `        ${areaMod}::StepOutcome::Ok { state, outcome } => (state, Some(outcome)),`,
    `        ${areaMod}::StepOutcome::Disabled => (st.clone(), None),`,
    '    }',
    '}',
    'fn main() {',
    `    let trials: u64 = ${Math.max(1, Math.trunc(trials))}u64;`,
    `    let mut rng = ${oracleMod}::CanonRng::new(${seed}u64.wrapping_add(0xC0C0));`,
    '    let mut executed: u64 = 0;',
    '    let mut violations: Vec<WireValue> = Vec::new();',
    `    let pre = ${areaMod}::create_initial_${areaMod}_state();`,
    '    for t in 0..trials {',
    `        let op_a = ${sampleArm};`,
    `        let op_b = ${sampleArm};`,
    '        let (s1_ab, ra_ab) = apply_seq(&pre, op_a.clone());',
    '        let (s2_ab, rb_ab) = apply_seq(&s1_ab, op_b.clone());',
    '        let (s1_ba, rb_ba) = apply_seq(&pre, op_b.clone());',
    '        let (s2_ba, ra_ba) = apply_seq(&s1_ba, op_a.clone());',
    '        let (post, ret_a, ret_b) = {',
    customConcurrentRunnerRust ?? defaultConcurrentBody,
    '        };',
    '        let ok_ab = post == s2_ab && ret_a == ra_ab && ret_b == rb_ab;',
    '        let ok_ba = post == s2_ba && ret_b == rb_ba && ret_a == ra_ba;',
    '        executed += 1;',
    '        if !ok_ab && !ok_ba {',
    '            violations.push(WireValue::Object(vec![',
    '                (String::from("version"), WireValue::Int(1)),',
    `                (String::from("area"), WireValue::Str(String::from(${JSON.stringify(area.areaName)}))),`,
    '                (String::from("law"), WireValue::Str(String::from("concurrency::linearizable"))),',
    `                (String::from("seed"), WireValue::Int(${seed}i128)),`,
    '                (String::from("runIndex"), WireValue::Int(t as i128)),',
    '                (String::from("message"), WireValue::Str(String::from("concurrent post-state matched neither A->B nor B->A"))),',
    '                (String::from("input"), WireValue::Array(vec![WireValue::Int(t as i128)])),',
    '                (String::from("steps"), WireValue::Array(Vec::new())),',
    '                (String::from("shrunk"), WireValue::Bool(false)),',
    '            ]));',
    '            break;',
    '        }',
    '    }',
    '    println!("{}", WireValue::Object(vec![(String::from("concurrencyTrials"), WireValue::Int(executed as i128)), (String::from("violations"), WireValue::Array(violations))]).to_json_string());',
    '}',
    '',
  ].join('\n');

  const res = compileAndRunRustStandalone({
    files: [
      { path: '_runtime.rs', content: runtimeRs },
      { path: `${areaMod}.rs`, content: appCode },
      { path: `${oracleMod}.rs`, content: oracleCode },
      { path: 'main.rs', content: driver },
    ],
    parseJson: true,
    toolchain,
  });

  if (!res.ok) {
    const msg = res.error ?? res.stderr ?? 'Rust concurrency harness failed';
    return {
      diagnostics: [makeDiagnostic('E506', area.file, zeroSpan, `Rust concurrency harness failed: ${msg}`, { area: area.areaName })],
      crashes: [msg],
      concurrencyTrials: 0,
      witnesses: [],
    };
  }
  const parsed = res.json as { concurrencyTrials?: number; violations?: readonly RustWitnessOut[] } | undefined;
  const witnesses = parsed?.violations ?? [];
  const diagnostics = witnesses.map(v =>
    makeDiagnostic('E506', area.file, zeroSpan, `Rust concurrency linearizability violation: ${v.message}`, { area: area.areaName }),
  );
  return { diagnostics, crashes: [], concurrencyTrials: parsed?.concurrencyTrials ?? 0, witnesses };
}
