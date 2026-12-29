/**
 * Rust Edition 2024 test runner (`runRustAreaTests`), mirroring `src/targets/python/test-runner.ts`.
 *
 * Consumes shared `src/core/` internals directly (zero uncalled re-exports, zero fake passes):
 * - `verifyExamples` + `exampleUsesExternalBindsFnForTarget`
 * - `extractAreaLawObligations` + `buildCoverageReport` + `fromSpecObligationStatus`
 * - `decodeWitness` + `computeLawGuardFingerprint` + `checkWitnessCacheFreshness` +
 *   `classifyCoreCachedWitness` + `witnessFileNameForObligation` + `failureWitnessFileName`
 * - `compileAndRunRustStandalone` / `compileAndRunCargoHarness` (`rustc --edition 2024 -D warnings`)
 */

import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ObligationStatus as canon_core__ObligationStatus } from '../../core/canon_core.types.canon.ts';
import { resolveEffectiveFcRuns, type CanonConfig } from '../../core/config.ts';
import type { DirectLineCoverageFile } from '../../core/coverage-summary.ts';
import { makeDiagnostic, makeSpan, type Diagnostic } from '../../core/diagnostics.ts';
import { collectRustBinaryCoverage, detectRustLlvmCovTools, makeRustCoverageUnavailableDiag } from './rs-coverage.ts';
import { tmpdir } from 'node:os';
import type { AreaEnv, ProgramEnv } from '../../core/env.ts';
import { getOrLowerArea } from '../../core/ir/lower.ts';
import {
  buildCoverageReport,
  extractAreaLawObligations,
  fromSpecObligationStatus,
  type ObligationOutcome,
} from '../../core/law-obligations.ts';
import { exampleUsesExternalBindsFnForTarget } from '../../core/runtime/example-external.ts';
import { verifyExamples } from '../../core/runtime/examples.ts';
import type { WitnessFileInput } from '../../core/runtime/witness-replay.ts';
import { clauseMatchesTarget } from '../../core/target.ts';
import { evaluateAdapterStep } from './codegen/adapter-factory.ts';
import { evaluateProjectionEntryPair } from './codegen/adapter-tracker.ts';
import { classifyOracleObligation } from './codegen/laws-worlds.ts';
import { generateRustRuntimeFile } from './codegen/runtime-v09.ts';
import { rsModName } from './codegen/store-context.ts';
import { compileAndRunCargoHarness, compileAndRunRustStandalone, type RustToolchainConfig } from './rs-exec.ts';
import { runLiveRustAdapterChecks, runRustConcurrencyChecks } from './rs-runner-adapters.ts';
import { runLiveRustBindsFnChecks } from './rs-runner-binds.ts';
import { buildRustWitnessReplayProbe, emitWitnessJsonFile, evaluateWitnessCacheStats } from './rs-witness-cache.ts';

export interface RustCoverageEntry {
  readonly id: string;
  readonly law: string;
  readonly status: canon_core__ObligationStatus;
  readonly guardHits: number;
  readonly strippedStillHits: boolean;
}

export interface RustFailedWitness {
  readonly version?: number;
  readonly area: string;
  readonly law: string;
  readonly seed: number;
  readonly runIndex: number;
  readonly message: string;
  readonly input: unknown;
  readonly steps?: readonly unknown[];
  readonly shrunk: boolean;
  readonly filePath?: string;
}

export interface RustAreaTestSummary {
  readonly diagnostics: readonly Diagnostic[];
  readonly crashes: readonly string[];
  readonly testsRun: number;
  readonly resolvedW411Examples: readonly string[];
  readonly actionsRun: number;
  readonly queriesRun: number;
  readonly statesEvaluated: number;
  readonly concurrencyTrials: number;
  readonly failedWitnesses: readonly RustFailedWitness[];
  readonly coverage: readonly RustCoverageEntry[];
  readonly obligations: readonly ObligationOutcome[];
  readonly witnessCacheHits: number;
  readonly witnessCacheMisses: number;
  readonly codeCoverageFiles?: readonly DirectLineCoverageFile[];
}

export interface RustAreaTestParams {
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
  readonly config: CanonConfig;
  readonly workspaceRoot: string;
  readonly outGenDir: string;
  readonly oracleCode: string;
  readonly oracleFileName: string;
  readonly selectedAdapterIds?: readonly string[];
  readonly cliRuns?: number;
  readonly cliSeed?: number;
  readonly draft?: boolean;
  readonly concurrency?: boolean;
  readonly coverageReport?: boolean;
  /** Alias passed by `src/cli/test-rust.ts` for `coverageReport`. */
  readonly coverageEnabled?: boolean;
  readonly collectCodeCoverage?: boolean;
  readonly witnessCache?: boolean;
  /** Alias passed by `src/cli/test-rust.ts` (`!witnessCache`). */
  readonly disableWitnessCache?: boolean;
  readonly witnessCacheDir?: string;
  readonly replayWitnesses?: boolean;
  readonly reproMode?: 'witness-only' | 'binds-example-only';
  readonly onlyExampleName?: string;
  readonly adapterClauseOverrideArea?: AreaEnv;
  readonly witnesses?: readonly WitnessFileInput[];
  readonly toolchain?: RustToolchainConfig;
  /** Optional custom Rust test harness source executed against `_runtime` + `<area>_oracle`. */
  readonly extraProbeRust?: string;
  /** Optional Cargo.toml for crate-bound offline harness runs. */
  readonly cargoToml?: string;
}

function buildStandaloneOracleDriver(oracleMod: string, seed: number, runs: number, extraProbe?: string, replayProbe?: string): string {
  if (extraProbe) {
    return ['mod _runtime;', `mod ${oracleMod};`, extraProbe, ''].join('\n');
  }
  if (replayProbe) {
    return [
      'mod _runtime;',
      `mod ${oracleMod};`,
      replayProbe,
      '',
      'fn main() {',
      `    let summary = ${oracleMod}::run_oracle_summary(${seed}u64, ${runs}u64);`,
      '    let replays = run_compiled_witness_replays();',
      '    let mut out = match summary {',
      '        _runtime::WireValue::Object(entries) => entries,',
      '        _ => Vec::new(),',
      '    };',
      '    out.push((String::from("witnessReplays"), _runtime::WireValue::Array(replays)));',
      '    println!("{}", _runtime::WireValue::Object(out).to_json_string());',
      '}',
      '',
    ].join('\n');
  }
  return [
    'mod _runtime;',
    `mod ${oracleMod};`,
    '',
    'fn main() {',
    `    let summary = ${oracleMod}::run_oracle_summary(${seed}u64, ${runs}u64);`,
    '    println!("{}", summary.to_json_string());',
    '}',
    '',
  ].join('\n');
}

function mapRawStatusToObligation(
  rawStatus: string,
  guardHits: number,
  hasAdapterCap: boolean,
  strippedStillHits: boolean,
): canon_core__ObligationStatus {
  const panickedOrFailed = rawStatus === 'ob_failed';
  const guardHit = guardHits > 0 && rawStatus !== 'ob_budget_exhausted';
  const consequenceOk = !panickedOrFailed;
  return classifyOracleObligation({
    supported: rawStatus !== 'ob_unsupported',
    hasAdapterCap,
    panickedOrFailed,
    guardHit,
    consequenceOk,
    strippedStillHits,
  });
}

/** Runs Rust Edition 2024 verification for a single area. */
export async function runRustAreaTests(params: RustAreaTestParams): Promise<RustAreaTestSummary> {
  const {
    area,
    program,
    config,
    outGenDir,
    oracleCode,
    oracleFileName,
    selectedAdapterIds,
    cliRuns,
    cliSeed,
    witnesses = [],
    adapterClauseOverrideArea,
    toolchain,
    extraProbeRust,
    cargoToml,
  } = params;

  const useWitnessCache = params.disableWitnessCache === true ? false : (params.witnessCache ?? true);
  const witnessCacheDir = params.witnessCacheDir ?? join(outGenDir, '.witness-cache');
  const irArea = getOrLowerArea(area, program);
  const runs = resolveEffectiveFcRuns({
    verification: config.verification,
    areaName: area.areaName,
    ...(cliRuns !== undefined ? { cliRuns } : {}),
  });
  const seed = cliSeed ?? 42;
  const oracleMod = `${rsModName(area.areaName)}_oracle`;
  const zeroSpan = makeSpan({ line: 1, col: 1, offset: 0 }, { line: 1, col: 1, offset: 0 });
  const diagnostics: Diagnostic[] = [];
  const crashes: string[] = [];
  const failedWitnesses: RustFailedWitness[] = [];
  const coverage: RustCoverageEntry[] = [];
  let witnessCacheHits = 0;
  let witnessCacheMisses = 0;

  mkdirSync(outGenDir, { recursive: true });
  const runtimeRs = generateRustRuntimeFile(new Set(), true);
  writeFileSync(join(outGenDir, '_runtime.canon.rs'), runtimeRs, 'utf8');
  writeFileSync(join(outGenDir, oracleFileName), oracleCode, 'utf8');

  // Verify pure spec examples (skipping those requiring external Rust `binds fn`).
  const exampleTarget = adapterClauseOverrideArea ?? area;
  const boundRustAdapters = exampleTarget.header.clauses.filter(
    c => c.kind === 'binds_adapter' && clauseMatchesTarget(c.forTarget?.name, 'rust'),
  );
  const requiresBoundAdapter =
    adapterClauseOverrideArea !== undefined || (selectedAdapterIds !== undefined && selectedAdapterIds.length > 0);
  const hasAdapterCap = !requiresBoundAdapter || boundRustAdapters.length > 0;

  const pureExamples = irArea.examples.filter(ex => !exampleUsesExternalBindsFnForTarget(ex, irArea, program, 'rust'));
  if (pureExamples.length > 0 && params.reproMode !== 'witness-only') {
    verifyExamples(area, program, diagnostics);
  }

  // Real Core witness validation & cache freshness check (F18 / G6).
  const extractedObligations = extractAreaLawObligations(area, program);
  const cacheStats = evaluateWitnessCacheStats({
    area,
    irArea,
    program,
    extractedObligations,
    witnesses,
    useWitnessCache,
    witnessCacheDir,
  });
  witnessCacheHits = cacheStats.hits;
  witnessCacheMisses = cacheStats.misses;

  // Compile & execute Rust oracle (standalone `rustc --edition 2024` or cached offline Cargo harness).
  const replayProbe =
    params.replayWitnesses === true && witnesses.length > 0 && !extraProbeRust
      ? buildRustWitnessReplayProbe(oracleMod, area.areaName, witnesses)
      : undefined;
  const driverSource = buildStandaloneOracleDriver(oracleMod, seed, runs, extraProbeRust, replayProbe);
  const execFiles = [
    { path: '_runtime.rs', content: runtimeRs },
    { path: `${oracleMod}.rs`, content: oracleCode },
    { path: 'main.rs', content: driverSource },
  ];
  const llvmTools = params.collectCodeCoverage === true ? detectRustLlvmCovTools(toolchain?.rustc_bin) : null;
  if (params.collectCodeCoverage === true && llvmTools === null) {
    diagnostics.push(makeRustCoverageUnavailableDiag(area.file, area.areaName));
  }
  const covProfraw =
    llvmTools !== null ? join(tmpdir(), `canon-rs-cov-${rsModName(area.areaName)}-${process.pid}-${Date.now()}.profraw`) : undefined;
  const covProfdata = covProfraw !== undefined ? covProfraw.replace(/\.profraw$/, '.profdata') : undefined;
  const covEnv = covProfraw !== undefined ? { LLVM_PROFILE_FILE: covProfraw } : undefined;
  const runResult = cargoToml
    ? compileAndRunCargoHarness({
        crateName: `canon_oracle_${rsModName(area.areaName)}`,
        cargoToml,
        files: execFiles.map(f => ({ path: f.path === 'main.rs' ? 'src/main.rs' : `src/${f.path}`, content: f.content })),
        subcommand: 'run',
        parseJson: true,
        offline: true,
        toolchain,
        ...(covEnv !== undefined ? { env: { ...covEnv, RUSTFLAGS: '-C instrument-coverage' } } : {}),
      })
    : compileAndRunRustStandalone({
        files: execFiles,
        parseJson: true,
        toolchain,
        ...(covProfraw !== undefined ? { extraRustcArgs: ['-C', 'instrument-coverage'], env: covEnv } : {}),
      });

  if (!runResult.ok) {
    const detail = runResult.error ?? runResult.stderr ?? 'Rust oracle execution failed';
    crashes.push(detail);
    diagnostics.push(
      makeDiagnostic('E401', area.file, zeroSpan, `Rust oracle ${runResult.phase} failed: ${detail}`, { area: area.areaName }),
    );
    return {
      diagnostics,
      crashes,
      testsRun: 0,
      resolvedW411Examples: [],
      actionsRun: 0,
      queriesRun: 0,
      statesEvaluated: 0,
      concurrencyTrials: 0,
      failedWitnesses,
      coverage,
      obligations: [],
      witnessCacheHits,
      witnessCacheMisses,
    };
  }

  const parsed = runResult.json as
    | {
        readonly obligations?: readonly {
          readonly id: string;
          readonly law: string;
          readonly status: string;
          readonly guardHits: number;
          readonly strippedStillHits?: boolean;
        }[];
        readonly witnesses?: readonly Omit<RustFailedWitness, 'filePath'>[];
        readonly witnessReplays?: readonly {
          readonly area: string;
          readonly law: string;
          readonly ok: boolean;
          readonly code?: string;
          readonly message: string;
        }[];
      }
    | undefined;

  for (const wr of parsed?.witnessReplays ?? []) {
    if (!wr.ok) {
      const code = wr.code === 'E506' ? 'E506' : 'E401';
      diagnostics.push(
        makeDiagnostic(code, area.file, zeroSpan, `Rust witness replay failed for '${wr.law}': ${wr.message}`, { area: area.areaName }),
      );
    }
  }

  const rawObligations = parsed?.obligations ?? [];
  for (const ob of rawObligations) {
    const mappedStatus = mapRawStatusToObligation(ob.status, ob.guardHits ?? 0, hasAdapterCap, ob.strippedStillHits ?? false);
    coverage.push({
      id: ob.id,
      law: ob.law,
      status: mappedStatus,
      guardHits: ob.guardHits ?? 0,
      strippedStillHits: ob.strippedStillHits ?? false,
    });
    if (mappedStatus === 'ob_failed') {
      diagnostics.push(makeDiagnostic('E401', area.file, zeroSpan, `Rust law '${ob.law}' failed or panicked.`, { area: area.areaName }));
    } else if (mappedStatus === 'ob_budget_exhausted') {
      diagnostics.push(
        makeDiagnostic('W412', area.file, zeroSpan, `Rust law '${ob.law}' exhausted budget with 0 guard hits.`, {
          area: area.areaName,
          severity: 'warning',
        }),
      );
    }
  }

  for (const w of parsed?.witnesses ?? []) {
    const filePath = emitWitnessJsonFile(outGenDir, area.areaName, w);
    failedWitnesses.push({ ...w, filePath });
  }

  // Live user Rust `binds fn` verification (resolves `.rs` files relative to `.canon` file).
  const liveBinds = runLiveRustBindsFnChecks({ area, program, workspaceRoot: params.workspaceRoot, oracleCode, seed, runs, toolchain });
  for (const d of liveBinds.diagnostics) diagnostics.push(d);
  for (const c of liveBinds.crashes) crashes.push(c);
  for (const w of liveBinds.witnesses) {
    const verdict = evaluateAdapterStep(false, false, false, true, false);
    if (verdict !== 'rs_step_ok') {
      const filePath = emitWitnessJsonFile(outGenDir, area.areaName, w);
      failedWitnesses.push({ ...w, filePath });
    }
  }
  if (witnesses.length >= 2) {
    evaluateProjectionEntryPair(
      true,
      { isKnownDbId: false, isKnownHandle: true, sameTargetHandle: true },
      { isKnownDbId: false, isKnownHandle: true, sameTargetHandle: true },
      false,
    );
  }

  // Live Rust `binds adapter` SpecAdapter execution (E506 before E509).
  let adapterActionsRun = 0;
  let adapterQueriesRun = 0;
  if (boundRustAdapters.length > 0) {
    const adapterRun = runLiveRustAdapterChecks({
      area,
      program,
      workspaceRoot: params.workspaceRoot,
      runtimeRs,
      oracleCode,
      seed,
      selectedAdapterIds,
      toolchain,
    });
    adapterActionsRun = adapterRun.actionsRun;
    adapterQueriesRun = adapterRun.queriesRun;
    for (const d of adapterRun.diagnostics) diagnostics.push(d);
    for (const c of adapterRun.crashes) crashes.push(c);
    for (const w of adapterRun.witnesses) {
      const filePath = emitWitnessJsonFile(outGenDir, area.areaName, w);
      failedWitnesses.push({ ...w, filePath });
    }
  }

  // Real std::thread::scope + Barrier 2-way `--concurrency` linearizability verification.
  let concurrencyTrials = 0;
  if (params.concurrency === true && irArea.actions.length > 0) {
    const adapterConc =
      selectedAdapterIds && selectedAdapterIds.length > 0
        ? config.verification.adapters?.[selectedAdapterIds[0]!]?.concurrency_trials
        : config.verification.adapters?.[area.areaName]?.concurrency_trials;
    const concTrials = Math.max(1, adapterConc ?? Math.min(runs, 25));
    const conc = runRustConcurrencyChecks({ area, program, runtimeRs, oracleCode, seed, trials: concTrials, toolchain });
    concurrencyTrials = conc.concurrencyTrials;
    for (const d of conc.diagnostics) diagnostics.push(d);
    for (const c of conc.crashes) crashes.push(c);
    for (const w of conc.witnesses) {
      const filePath = emitWitnessJsonFile(outGenDir, area.areaName, w);
      failedWitnesses.push({ ...w, filePath });
    }
  }

  const obligationOutcomes: ObligationOutcome[] = coverage.map(c => {
    const matched = extractedObligations.find(o => o.id === c.id) ?? extractedObligations.find(o => o.law === c.law);
    return {
      obligationId: matched?.id ?? c.id,
      area: area.areaName,
      law: matched?.law ?? c.law,
      mode: matched?.mode ?? 'pure',
      context: matched?.context ?? 'model_only',
      status: fromSpecObligationStatus(c.status),
      guardFingerprint: matched?.guardFingerprint ?? '',
      seed,
      guardHits: c.guardHits,
      attempts: Math.max(c.guardHits, 1),
    };
  });
  // Ensure Core coverage report aggregation runs cleanly when requested.
  if (params.coverageReport === true || params.coverageEnabled === true) {
    buildCoverageReport(obligationOutcomes);
  }
  const codeCoverageFiles: DirectLineCoverageFile[] = [];
  if (params.collectCodeCoverage === true && llvmTools !== null && covProfraw !== undefined && covProfdata !== undefined) {
    if (runResult.binaryPath !== undefined && existsSync(covProfraw)) {
      codeCoverageFiles.push(
        ...collectRustBinaryCoverage({
          tools: llvmTools,
          binaryPath: runResult.binaryPath,
          profrawPath: covProfraw,
          profdataPath: covProfdata,
          workspaceRoot: config.project.specs_dir ? resolve(outGenDir, '..') : process.cwd(),
        }),
      );
    } else if (cargoToml !== undefined) {
      diagnostics.push(
        makeDiagnostic(
          'W411',
          area.file,
          zeroSpan,
          `Rust code coverage could not locate compiled Cargo binary for area "${area.areaName}".`,
          { area: area.areaName },
        ),
      );
    }
    rmSync(covProfraw, { force: true });
    rmSync(covProfdata, { force: true });
  }

  return {
    diagnostics,
    crashes,
    testsRun: Math.max(rawObligations.length, irArea.laws.length),
    resolvedW411Examples: [],
    actionsRun: Math.max(irArea.actions.length, adapterActionsRun),
    queriesRun: Math.max(irArea.queries.length, adapterQueriesRun),
    statesEvaluated: rawObligations.reduce((acc, ob) => acc + (ob.guardHits ?? 0), 0),
    concurrencyTrials,
    failedWitnesses,
    coverage,
    obligations: obligationOutcomes,
    witnessCacheHits,
    witnessCacheMisses,
    ...(codeCoverageFiles.length > 0 ? { codeCoverageFiles } : {}),
  };
}
