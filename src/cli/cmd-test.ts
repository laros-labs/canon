import { resolve } from 'node:path';
import {
  buildCoverageReport,
  canonicalTargetId,
  checkProgram,
  formatCoverageReportHuman,
  formatDiagnosticsJson,
  formatFuzzSummaryHuman,
  isExternalArea,
  resolveWorkspaceTargets,
  type Diagnostic,
  type DirectLineCoverageFile,
  type FuzzRunSummary,
  type ObligationOutcome,
  type V8CoveragePayload,
  type WitnessFileInput,
} from '../core/index.ts';
import { getAreaRequiredExterns } from '../core/checker/extern-check.ts';
import { checkLiveExternBindings } from '../core/glue/extern-plan.ts';
import type { AreaRunnerContext, SuiteRunSummary } from '../targets/ts/runner-types.ts';
import { formatCliDiagnosticsHuman, formatCliUsageError, hasHelpFlag, parseCliWithNodeUtil, subcommandUsage } from './args.ts';
import { runTargetAnalysisChecks } from './cmd-check.ts';
import { loadWorkspaceDependencies, mergeLoadedWorkspaceDependencies } from './dependencies.ts';
import { withWorkspaceLockSlot } from './lockdir-node.ts';
import {
  coverageFlagOutcome,
  testEmitsDiagnostic,
  testEmitsHygieneCode,
  witnessCacheCliMode,
  witnessCacheCliValid,
} from './canon_cli.rules.canon.ts';
import type { CoverageFlagOutcome, WitnessCacheCliMode } from './canon_cli.types.canon.ts';
import { testExitCode } from './canon_cli_workspace.rules.canon.ts';
import { executeTsAreasTestRun, parseTargetListFlag } from './target-select.ts';
import {
  emitCanonTestHumanOutput,
  finalizeTestCodeCoverage,
  formatCanonTestJsonOutput,
  resolveTestCodeCoverageOptions,
} from './test-coverage.ts';
import { finalizeTestMutationRun, resolveFuzzAndMutationOptions } from './test-mutation.ts';
import { executePythonAreasTestRun } from './test-python.ts';
import { executeRustAreasTestRun } from './test-rust.ts';
import { loadAndSelectTestSpecs, parseCsvCliFlag, validateSelectedAdapters } from './test-selection.ts';
import { collectWitnessFiles, validateReplayWitnessDir, type WitnessExternEntry } from './witness-loader.ts';
import { isPythonTargetId, isRustTargetId, resolveCliWorkspaceConfig } from './workspace.ts';
import { formatPortRunnerSummary, parsePortProviderFlags, runCliPortScenarios, type PortOpRunReport } from './port-runner.ts';
import { maybeDispatchWorkspaceCommand } from './workspace-dispatch.ts';
import { writeLiveExternProfiles } from './extern-profiles.ts';

export interface CanonTestAreaRunnerHooks {
  readonly runAreaLaws?: (ctx: AreaRunnerContext) => Promise<SuiteRunSummary>;
  readonly runTwinAdapters?: (
    ctx: AreaRunnerContext,
    left: AreaRunnerContext['boundAdapters'][number],
    right: AreaRunnerContext['boundAdapters'][number],
  ) => Promise<SuiteRunSummary>;
  readonly runConcurrency?: (ctx: AreaRunnerContext, bound: AreaRunnerContext['boundAdapters'][number]) => Promise<SuiteRunSummary>;
}

/** Runs `canon test` across all checked spec areas and bound TS adapters. */
export async function runTest(args: readonly string[], hooks?: CanonTestAreaRunnerHooks, singleOnly = false): Promise<number> {
  if (!singleOnly) {
    const wsExit = await maybeDispatchWorkspaceCommand('test', args, a => runTest(a, hooks, true));
    if (wsExit !== null) return wsExit;
  }
  if (hasHelpFlag(args)) {
    console.log(subcommandUsage('test'));
    return 0;
  }

  const cwd = process.cwd();
  const cfgRes = resolveCliWorkspaceConfig(args, cwd);
  if (!cfgRes.ok) {
    console.error(formatCliUsageError('test', cfgRes.error));
    return 2;
  }

  const parsed = parseCliWithNodeUtil('test', cfgRes.restArgs, {
    json: { type: 'boolean' },
    draft: { type: 'boolean' },
    area: { type: 'string', multiple: true },
    adapter: { type: 'string', multiple: true },
    target: { type: 'string', multiple: true },
    all: { type: 'boolean' },
    runs: { type: 'string' },
    seed: { type: 'string' },
    concurrency: { type: 'boolean' },
    'replay-witnesses': { type: 'string' },
    'replay-mode': { type: 'string' },
    'port-provider': { type: 'string', multiple: true },
    'coverage-report': { type: 'boolean' },
    coverage: { type: 'boolean' },
    'in-process': { type: 'boolean' },
    'coverage-lcov': { type: 'string' },
    'coverage-ratchet': { type: 'boolean' },
    'coverage-ratchet-update': { type: 'boolean' },
    fuzz: { type: 'boolean' },
    'coverage-guided': { type: 'boolean' },
    'fuzz-corpus-max': { type: 'string' },
    mutation: { type: 'boolean' },
    'mutation-min': { type: 'string' },
    'mutation-max': { type: 'string' },
    'mutation-timeout': { type: 'string' },
    'ratchet-file': { type: 'string' },
    'witness-cache': { type: 'string' },
    'no-witness-cache': { type: 'boolean' },
    'quiet-warnings': { type: 'boolean' },
  });
  if (parsed === null) return 2;

  const cliTargets = parseTargetListFlag(parsed.values.target, 'test');
  if (cliTargets === null) return 2;
  const activeTargets = resolveWorkspaceTargets(cfgRes.config, cliTargets);
  for (const t of activeTargets) {
    const clean = t.trim().toLowerCase();
    if (!isPythonTargetId(clean) && !isRustTargetId(clean) && clean !== 'typescript' && clean !== 'ts' && clean !== 'ts-oracle') {
      console.error(`canon test: Unknown target plugin "${t}". Available target(s): typescript, python, rust`);
      return 2;
    }
  }

  const json = parsed.values.json === true;
  const draft = parsed.values.draft === true;
  const runAll = parsed.values.all === true;
  const concurrency = parsed.values.concurrency === true;
  const quietWarnings = parsed.values['quiet-warnings'] === true;
  const coverageEnabled = parsed.values['coverage-report'] === true;
  const inProcess = parsed.values['in-process'] === true;
  const codeCovOpts = resolveTestCodeCoverageOptions(parsed.values, cwd);
  const fmRes = resolveFuzzAndMutationOptions(parsed.values, cfgRes.config);
  if (!fmRes.ok) {
    console.error(fmRes.error);
    return 2;
  }
  const v8CoveragePayloads: V8CoveragePayload[] = [];
  const fuzzSummaries: FuzzRunSummary[] = [];
  const directCodeCovFiles: DirectLineCoverageFile[] = [];
  const disableWitnessCache = parsed.values['no-witness-cache'] === true;
  const rawWitnessCache = parsed.values['witness-cache'];
  const hasCustomCache = typeof rawWitnessCache === 'string';
  if (!witnessCacheCliValid(hasCustomCache, disableWitnessCache)) {
    console.error(formatCliUsageError('test', '"--witness-cache" cannot be combined with "--no-witness-cache"'));
    return 2;
  }
  if (hasCustomCache && rawWitnessCache.trim().length === 0) {
    console.error(formatCliUsageError('test', '"--witness-cache" requires a non-empty directory path'));
    return 2;
  }
  const cacheCliMode: WitnessCacheCliMode = witnessCacheCliMode(hasCustomCache, disableWitnessCache);
  const witnessCacheDir =
    cacheCliMode === 'cache_disabled'
      ? undefined
      : cacheCliMode === 'cache_custom'
        ? resolve(cwd, (rawWitnessCache as string).trim())
        : resolve(cfgRes.workspaceRoot, '.canon', 'witnesses');

  let cliRuns: number | undefined;
  if (typeof parsed.values.runs === 'string') {
    const n = Number(parsed.values.runs);
    if (!Number.isInteger(n) || n < 1) {
      console.error(formatCliUsageError('test', '"--runs" requires a positive integer'));
      return 2;
    }
    cliRuns = n;
  }

  let cliSeed: number | undefined;
  if (typeof parsed.values.seed === 'string') {
    const rawSeed = parsed.values.seed.trim();
    const n = Number(rawSeed);
    if (!/^-?\d+$/.test(rawSeed) || !Number.isSafeInteger(n)) {
      console.error(formatCliUsageError('test', '"--seed" requires an integer'));
      return 2;
    }
    cliSeed = n;
  }

  const selectedAreas = parseCsvCliFlag(parsed.values.area, 'test', '--area');
  if (selectedAreas === null) return 2;
  const selectedAdapters = parseCsvCliFlag(parsed.values.adapter, 'test', '--adapter');
  if (selectedAdapters === null) return 2;

  let witnesses: readonly WitnessFileInput[] = [];
  let witnessExternEntries: readonly WitnessExternEntry[] = [];
  let simulatedWitnessReplay = false;
  let replayWitnessDir: string | undefined;
  const rawReplayMode = typeof parsed.values['replay-mode'] === 'string' ? parsed.values['replay-mode'].trim().toLowerCase() : undefined;
  const replayMode =
    rawReplayMode === undefined || rawReplayMode === 'exact_live'
      ? 'replay_exact_live'
      : rawReplayMode === 'cross_target' || rawReplayMode === 'semantic_compat'
        ? 'replay_cross_target'
        : rawReplayMode === 'recorded_response'
          ? 'replay_recorded_response'
          : null;
  if (replayMode === null) {
    console.error(
      formatCliUsageError('test', `"--replay-mode" must be exact_live, cross_target, or recorded_response (got "${rawReplayMode}")`),
    );
    return 2;
  }
  if (typeof parsed.values['replay-witnesses'] === 'string') {
    const witnessDir = resolve(cwd, parsed.values['replay-witnesses']);
    replayWitnessDir = witnessDir;
    const loadedWitnesses = collectWitnessFiles(witnessDir);
    if ('error' in loadedWitnesses) {
      console.error(`canon test: ${loadedWitnesses.error}`);
      return 2;
    }
    witnesses = loadedWitnesses.witnesses;
    witnessExternEntries = loadedWitnesses.externEntries ?? [];
  }

  const portProvRes = parsePortProviderFlags(parsed.values['port-provider'] as readonly string[] | undefined, cwd);
  if (!portProvRes.ok) {
    console.error(formatCliUsageError('test', portProvRes.error));
    return 2;
  }
  const usedExplicitFiles = parsed.positionals.length > 0;
  const sel = loadAndSelectTestSpecs({
    explicitFiles: parsed.positionals,
    selectedAreas,
    selectedAdapters,
    runAll,
    cwd,
    workspaceRoot: cfgRes.workspaceRoot,
    hasConfigFile: cfgRes.hasConfigFile,
    specsDir: cfgRes.config.project.specs_dir,
  });
  if (!sel.ok) {
    if (sel.message.length > 0) console.error(sel.message);
    return sel.exitCode;
  }

  const { contents, activeAreaNames, isNarrowed } = sel;
  const parsedSpecs = [...sel.parsedSpecs];
  const specContents = new Map(contents);
  const allDiags: Diagnostic[] = [...sel.parseDiags];

  const depRes = cfgRes.hasConfigFile ? loadWorkspaceDependencies(cfgRes.config, cfgRes.workspaceRoot) : undefined;
  if (depRes !== undefined && !depRes.ok) {
    console.error(`canon test: ${depRes.error}`);
    return 2;
  }
  const originByFile = depRes?.ok ? depRes.originByFile : undefined;
  const depDigestInputs = depRes?.ok ? depRes.depDigestInputs : undefined;
  mergeLoadedWorkspaceDependencies(depRes, parsedSpecs, contents, allDiags, specContents);

  const shouldEmitTestDiag = (d: Diagnostic): boolean => {
    const isHygieneWarn = d.severity !== 'error' && (d.code === 'W514' || d.code === 'W515');
    return testEmitsHygieneCode(true, isHygieneWarn) && testEmitsDiagnostic(isHygieneWarn, quietWarnings, d.severity === 'error');
  };

  const checkRes = checkProgram(parsedSpecs, {
    draft,
    strictImportsOnly: cfgRes.hasConfigFile && !usedExplicitFiles && !isNarrowed,
    ...(originByFile !== undefined && originByFile.size > 0 ? { originByFile } : {}),
  });
  for (const d of checkRes.diagnostics) {
    if (isNarrowed && d.severity !== 'error' && d.area !== undefined && !activeAreaNames.has(d.area)) continue;
    if (!shouldEmitTestDiag(d)) continue;
    allDiags.push(d);
  }

  const localActiveAreaNames = new Set(
    [...activeAreaNames].filter(name => {
      const areaEnv = checkRes.program.areas.get(name);
      return areaEnv === undefined || !isExternalArea(areaEnv);
    }),
  );

  const targetRes = await runTargetAnalysisChecks({
    hasConfigFile: cfgRes.hasConfigFile,
    program: checkRes.program,
    config: cfgRes.config,
    workspaceRoot: cfgRes.workspaceRoot,
    contents,
    targets: cliTargets,
    skipHygiene: true,
    skipImportBoundaries: isNarrowed,
    ...(depDigestInputs !== undefined && depDigestInputs.length > 0 ? { depDigestInputs } : {}),
  });
  if (!targetRes.ok) {
    console.error(`canon test: ${targetRes.error}`);
    return 2;
  }
  for (const d of targetRes.diagnostics) {
    if (!shouldEmitTestDiag(d)) continue;
    allDiags.push(d);
  }

  // #3: Compute reachable externs from tested area(s) via the real transitive call graph (including cross-area deps).
  const reachableByOwnerArea = new Map<string, Set<string>>();
  for (const areaName of localActiveAreaNames) {
    const areaEnv = checkRes.program.areas.get(areaName);
    if (areaEnv === undefined) continue;
    for (const keys of getAreaRequiredExterns(areaEnv).values()) {
      for (const qual of keys) {
        const sep = qual.indexOf('::');
        if (sep === -1) continue;
        const ownerArea = qual.slice(0, sep);
        const fnName = qual.slice(sep + 2);
        let set = reachableByOwnerArea.get(ownerArea);
        if (set === undefined) {
          set = new Set<string>();
          reachableByOwnerArea.set(ownerArea, set);
        }
        set.add(fnName);
      }
    }
  }
  for (const [ownerArea, fnSet] of reachableByOwnerArea) {
    const areaEnv = checkRes.program.areas.get(ownerArea);
    if (areaEnv === undefined || fnSet.size === 0) continue;
    const reachable = [...fnSet];
    for (const targetId of activeTargets) {
      allDiags.push(
        ...checkLiveExternBindings({ area: areaEnv, targetId, targetActive: true, isDraft: draft, reachableExternNames: reachable }),
      );
    }
  }

  if (allDiags.some(d => d.severity === 'error')) {
    const outDiags = allDiags.filter(shouldEmitTestDiag);
    if (json) console.log(formatDiagnosticsJson(outDiags));
    else console.error(formatCliDiagnosticsHuman(outDiags, contents));
    return 1;
  }

  if (replayWitnessDir !== undefined) {
    const knownAreas = new Set<string>([...checkRes.program.areas.keys(), ...sel.allKnownAreaNames]);
    const replayRes = validateReplayWitnessDir({
      replayWitnessDir,
      witnesses,
      witnessExternEntries,
      replayMode,
      knownAreas,
      activeAreaNames,
      localActiveAreaNames,
      reachableByOwnerArea,
      program: checkRes.program,
      targetId: activeTargets[0] ?? 'typescript',
      specVersion: cfgRes.config.project.spec_version ?? '1.0',
      ...(cfgRes.config.codec !== undefined ? { codecTag: JSON.stringify(cfgRes.config.codec) } : {}),
      ...(process.env.CANON_EXTERN_PROVIDER_ID !== undefined ? { explicitProviderId: process.env.CANON_EXTERN_PROVIDER_ID } : {}),
    });
    if (replayRes.simulated) simulatedWitnessReplay = true;
    if (replayRes.diagnostics.length > 0) {
      allDiags.push(...replayRes.diagnostics);
      const outDiags = allDiags.filter(shouldEmitTestDiag);
      if (json) console.log(formatDiagnosticsJson(outDiags));
      else console.error(formatCliDiagnosticsHuman(outDiags, contents));
      return 1;
    }
  }

  const adapterErr = validateSelectedAdapters(checkRes.program, activeTargets, selectedAdapters);
  if (adapterErr !== null) {
    console.error(adapterErr);
    return 2;
  }

  const outGenDir = resolve(cfgRes.workspaceRoot, cfgRes.config.project.gen_dir);
  const crashes: string[] = [];
  const obligationOutcomes: ObligationOutcome[] = [];
  let totalRuns = 0;
  let totalConcurrencyTrials = 0;
  const stripResolvedAreaW411 = (areaName: string, resolved: readonly string[]): void => {
    const resolvedSet = new Set(resolved.map(n => `Example "${n}" skipped`));
    for (let di = allDiags.length - 1; di >= 0; di--) {
      const d = allDiags[di]!;
      if (d.code === 'W411' && d.area === areaName && [...resolvedSet].some(prefix => d.message.startsWith(prefix))) {
        allDiags.splice(di, 1);
      }
    }
  };

  let mutRes: Awaited<ReturnType<typeof finalizeTestMutationRun>> = { diagnostics: [] };
  let portReports: readonly PortOpRunReport[] = [];
  let codeCovRes: ReturnType<typeof finalizeTestCodeCoverage> = { diagnostics: [] };
  try {
    await withWorkspaceLockSlot(cfgRes.workspaceRoot, cfgRes.config.verification.max_parallel_slots, async () => {
      let tsBaselineMs = 0;
      for (const targetId of activeTargets) {
        if (canonicalTargetId(targetId) === 'rust') {
          totalRuns += await executeRustAreasTestRun({
            program: checkRes.program,
            activeAreaNames: localActiveAreaNames,
            config: cfgRes.config,
            workspaceRoot: cfgRes.workspaceRoot,
            outGenDir,
            selectedAdapters,
            ...(cliRuns !== undefined ? { cliRuns } : {}),
            ...(cliSeed !== undefined ? { cliSeed } : {}),
            ...(draft ? { draft: true } : {}),
            ...(concurrency ? { concurrency: true } : {}),
            ...(witnessCacheDir !== undefined ? { witnessCacheDir } : {}),
            ...(disableWitnessCache ? { disableWitnessCache: true } : {}),
            ...(coverageEnabled ? { coverageEnabled: true } : {}),
            ...(codeCovOpts.enabled ? { collectCodeCoverage: true, onDirectCodeCoverage: f => directCodeCovFiles.push(...f) } : {}),
            ...(!json ? { progress: true } : {}),
            witnesses,
            allDiags,
            crashes,
            onResolvedW411: stripResolvedAreaW411,
            onObligationOutcomes: outcomes => {
              obligationOutcomes.push(...outcomes);
            },
            onTelemetry: t => {
              totalConcurrencyTrials += t.concurrencyTrials;
            },
          });
          continue;
        }
        if (canonicalTargetId(targetId) === 'python') {
          totalRuns += await executePythonAreasTestRun({
            program: checkRes.program,
            activeAreaNames: localActiveAreaNames,
            config: cfgRes.config,
            workspaceRoot: cfgRes.workspaceRoot,
            outGenDir,
            selectedAdapters,
            ...(cliRuns !== undefined ? { cliRuns } : {}),
            ...(cliSeed !== undefined ? { cliSeed } : {}),
            ...(draft ? { draft: true } : {}),
            ...(concurrency ? { concurrency: true } : {}),
            ...(witnessCacheDir !== undefined ? { witnessCacheDir } : {}),
            ...(disableWitnessCache ? { disableWitnessCache: true } : {}),
            ...(coverageEnabled ? { coverageEnabled: true } : {}),
            ...(codeCovOpts.enabled ? { collectCodeCoverage: true, onDirectCodeCoverage: f => directCodeCovFiles.push(...f) } : {}),
            ...(!json ? { progress: true } : {}),
            witnesses,
            allDiags,
            crashes,
            onResolvedW411: stripResolvedAreaW411,
            onObligationOutcomes: outcomes => {
              obligationOutcomes.push(...outcomes);
            },
            onTelemetry: t => {
              totalConcurrencyTrials += t.concurrencyTrials;
            },
          });
          continue;
        }
        const tsStartMs = Date.now();
        totalRuns += await executeTsAreasTestRun({
          program: checkRes.program,
          contents: specContents,
          activeAreaNames: localActiveAreaNames,
          config: cfgRes.config,
          workspaceRoot: cfgRes.workspaceRoot,
          outGenDir,
          selectedAdapters,
          ...(cliRuns !== undefined ? { cliRuns } : {}),
          ...(cliSeed !== undefined ? { cliSeed } : {}),
          ...(draft ? { draft: true } : {}),
          ...(concurrency ? { concurrency: true } : {}),
          ...(witnessCacheDir !== undefined ? { witnessCacheDir } : {}),
          ...(disableWitnessCache ? { disableWitnessCache: true } : {}),
          ...(coverageEnabled ? { coverageEnabled: true } : {}),
          ...(inProcess ? { inProcess: true } : {}),
          ...(codeCovOpts.enabled ? { collectV8Coverage: true, onV8Coverage: p => v8CoveragePayloads.push(p) } : {}),
          ...(fmRes.options.coverageGuided
            ? { coverageGuided: true, fuzzCorpusMax: fmRes.options.fuzzCorpusMax, onFuzzSummaries: s => fuzzSummaries.push(...s) }
            : {}),
          ...(!json ? { progress: true } : {}),
          strictImportsOnly: cfgRes.hasConfigFile && !usedExplicitFiles && !isNarrowed,
          witnesses,
          hooks,
          allDiags,
          crashes,
          onResolvedW411: stripResolvedAreaW411,
          onObligationOutcomes: outcomes => {
            obligationOutcomes.push(...outcomes);
          },
          onTelemetry: t => {
            totalConcurrencyTrials += t.concurrencyTrials;
          },
        });
        tsBaselineMs += Date.now() - tsStartMs;
      }

      const baselineDurationMs = Math.ceil(tsBaselineMs / Math.max(1, localActiveAreaNames.size));
      const portRes = await runCliPortScenarios({
        program: checkRes.program,
        activeAreaNames: localActiveAreaNames,
        activeTargets,
        config: cfgRes.config,
        workspaceRoot: cfgRes.workspaceRoot,
        providers: portProvRes.providers,
      });
      portReports = portRes.reports;
      allDiags.push(...portRes.diagnostics);
      totalRuns += portRes.testsRun;
      codeCovRes = finalizeTestCodeCoverage({
        opts: codeCovOpts,
        payloads: v8CoveragePayloads,
        directFiles: directCodeCovFiles,
        workspaceRoot: cfgRes.workspaceRoot,
        program: checkRes.program,
        config: cfgRes.config,
        activeAreas: localActiveAreaNames,
        hasTestFailures: crashes.length > 0 || allDiags.some(d => d.severity === 'error'),
        isAreaFiltered: selectedAreas.length > 0,
      });
      allDiags.push(...codeCovRes.diagnostics);
      mutRes = await finalizeTestMutationRun({
        opts: fmRes.options,
        activeTargets,
        hasBaselineFailures: crashes.length > 0 || allDiags.some(d => d.severity === 'error'),
        program: checkRes.program,
        specContents,
        activeAreas: localActiveAreaNames,
        config: cfgRes.config,
        configFile: resolve(cfgRes.workspaceRoot, cfgRes.configFileName),
        workspaceRoot: cfgRes.workspaceRoot,
        selectedAdapters,
        baselineDurationMs,
        ...(cliRuns !== undefined ? { cliRuns } : {}),
        ...(cliSeed !== undefined ? { cliSeed } : {}),
        ...(draft ? { draft: true } : {}),
        ...(concurrency ? { concurrency: true } : {}),
        strictImportsOnly: cfgRes.hasConfigFile && !usedExplicitFiles && !isNarrowed,
        witnesses,
        json,
      });
      allDiags.push(...mutRes.diagnostics);
      if (mutRes.infraError !== undefined) crashes.push(mutRes.infraError);
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    crashes.push(msg);
  }
  const hasEnvelopeExtras = portReports.length > 0 || codeCovRes.report !== undefined || mutRes.report !== undefined;
  const includeFuzzInJson = fuzzSummaries.length > 0 && (fmRes.options.explicitFuzzFlag || hasEnvelopeExtras);
  const emittedDiags = allDiags.filter(shouldEmitTestDiag);
  const covOutcome: CoverageFlagOutcome = coverageFlagOutcome(coverageEnabled, json);
  const coverageReport = covOutcome !== 'skip_report' ? buildCoverageReport(obligationOutcomes) : undefined;
  if (json) {
    console.log(
      formatCanonTestJsonOutput({
        diagnostics: emittedDiags,
        portReports,
        ...(coverageReport !== undefined && covOutcome === 'emit_json_report' ? { coverageReport } : {}),
        ...(codeCovRes.report !== undefined ? { codeCoverage: codeCovRes.report } : {}),
        ...(includeFuzzInJson ? { fuzzResults: fuzzSummaries } : {}),
        ...(mutRes.report !== undefined ? { mutationReport: mutRes.report } : {}),
      }),
    );
    for (const c of crashes) console.error(`canon test crash: ${c}`);
  } else {
    emitCanonTestHumanOutput({
      emittedDiags,
      allDiags,
      contents,
      crashes,
      areaCount: localActiveAreaNames.size,
      totalRuns,
      concurrency,
      totalConcurrencyTrials,
      portSummary: formatPortRunnerSummary(portReports),
      simulatedWitnessReplay,
      ...(covOutcome === 'emit_human_report' && coverageReport !== undefined
        ? { obligationHumanReport: formatCoverageReportHuman(coverageReport) }
        : {}),
      ...(fuzzSummaries.length > 0 ? { fuzzHumanBlock: formatFuzzSummaryHuman(fuzzSummaries) } : {}),
      ...(codeCovRes.humanBlock !== undefined ? { codeCoverageHumanBlock: codeCovRes.humanBlock } : {}),
      ...(mutRes.humanBlock !== undefined ? { mutationHumanBlock: mutRes.humanBlock } : {}),
      formatHuman: formatCliDiagnosticsHuman,
    });
  }

  const hasErrors = allDiags.some(d => d.severity === 'error');
  if (crashes.length === 0 && !hasErrors && !simulatedWitnessReplay && replayMode !== 'replay_recorded_response') {
    writeLiveExternProfiles({
      outGenDir,
      program: checkRes.program,
      activeAreas: localActiveAreaNames,
      targetId: activeTargets[0] ?? 'typescript',
      specVersion: cfgRes.config.project.spec_version ?? '1.0',
      ...(cfgRes.config.codec !== undefined ? { codecTag: JSON.stringify(cfgRes.config.codec) } : {}),
      ...(process.env.CANON_EXTERN_PROVIDER_ID !== undefined ? { explicitProviderId: process.env.CANON_EXTERN_PROVIDER_ID } : {}),
    });
  }
  const exitVariant = testExitCode(true, crashes.length > 0, hasErrors);
  return exitVariant === 'test_crash_3' ? 3 : exitVariant === 'test_failure_1' ? 1 : exitVariant === 'test_usage_2' ? 2 : 0;
}
