import { resolve } from 'node:path';
import {
  buildCoverageReport,
  canonicalTargetId,
  checkProgram,
  clauseMatchesTarget,
  formatCoverageReportHuman,
  formatDiagnosticsJson,
  isExternalArea,
  makeDiagnostic,
  resolveWorkspaceTargets,
  serializeCoverageJson,
  type Diagnostic,
  type ObligationOutcome,
  type WitnessFileInput,
} from '../core/index.ts';
import { getAreaRequiredExterns } from '../core/checker/extern-check.ts';
import { checkLiveExternBindings, computeExternProvenance } from '../core/glue/extern-plan.ts';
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
import { executePythonAreasTestRun } from './test-python.ts';
import { executeRustAreasTestRun } from './test-rust.ts';
import { loadAndSelectTestSpecs } from './test-selection.ts';
import {
  collectWitnessFiles,
  extractValidatedRecordedFixtures,
  runRecordedResponseReplayExamples,
  validateLoadedWitnesses,
  validateWitnessExternProvenanceEntries,
  type WitnessExternEntry,
} from './witness-loader.ts';
import { isPythonTargetId, isRustTargetId, resolveCliWorkspaceConfig } from './workspace.ts';
import {
  formatPortRunnerSummary,
  formatPortTestJsonOutput,
  parsePortProviderFlags,
  runCliPortScenarios,
  type PortOpRunReport,
} from './port-runner.ts';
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

  const selectedAreas: string[] = [];
  const rawAreas = Array.isArray(parsed.values.area) ? parsed.values.area : [];
  for (const val of rawAreas) {
    if (typeof val !== 'string') continue;
    const parts = val.split(',').map(s => s.trim());
    if (parts.some(p => p.length === 0)) {
      console.error(formatCliUsageError('test', '"--area" requires a non-empty area name'));
      return 2;
    }
    selectedAreas.push(...parts);
  }

  const selectedAdapters: string[] = [];
  const rawAdapters = Array.isArray(parsed.values.adapter) ? parsed.values.adapter : [];
  for (const val of rawAdapters) {
    if (typeof val !== 'string') continue;
    const parts = val.split(',').map(s => s.trim());
    if (parts.some(p => p.length === 0)) {
      console.error(formatCliUsageError('test', '"--adapter" requires a non-empty adapter id'));
      return 2;
    }
    selectedAdapters.push(...parts);
  }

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
    const witnessAreaDiags = validateLoadedWitnesses(witnesses, knownAreas, activeAreaNames, replayWitnessDir);
    if (replayMode === 'replay_recorded_response' && reachableByOwnerArea.size > 0 && witnessExternEntries.length < witnesses.length) {
      witnessAreaDiags.push(
        makeDiagnostic(
          'E506',
          replayWitnessDir,
          { start: { line: 1, col: 1, offset: 0 }, end: { line: 1, col: 1, offset: 0 } },
          'Recorded-response replay requires externProvenance and validated fixture entries on every witness when extern fn(s) are reachable.',
        ),
      );
    }
    if (witnessExternEntries.length > 0) {
      const currentProvenance = computeExternProvenance({
        program: checkRes.program,
        activeAreas: localActiveAreaNames,
        targetId: activeTargets[0] ?? 'typescript',
        specVersion: cfgRes.config.project.spec_version ?? '1.0',
        ...(cfgRes.config.codec !== undefined ? { codecTag: JSON.stringify(cfgRes.config.codec) } : {}),
        ...(process.env.CANON_EXTERN_PROVIDER_ID !== undefined ? { explicitProviderId: process.env.CANON_EXTERN_PROVIDER_ID } : {}),
      });
      const provRes = validateWitnessExternProvenanceEntries(witnessExternEntries, { mode: replayMode, currentProvenance });
      witnessAreaDiags.push(...provRes.diags);
      if (provRes.simulated) simulatedWitnessReplay = true;
      if (replayMode === 'replay_recorded_response' && reachableByOwnerArea.size > 0 && provRes.diags.length === 0) {
        const fixtureMap = extractValidatedRecordedFixtures(witnessExternEntries);
        if (fixtureMap.size === 0) {
          witnessAreaDiags.push(
            makeDiagnostic(
              'E506',
              replayWitnessDir,
              { start: { line: 1, col: 1, offset: 0 }, end: { line: 1, col: 1, offset: 0 } },
              'Recorded-response replay extracted zero validated fixture entries (failing closed).',
            ),
          );
        } else {
          // Verify every reachable extern fn has at least one validated fixture key (qualified or bare).
          for (const [ownerArea, fnNames] of reachableByOwnerArea) {
            for (const fnName of fnNames) {
              const qual = `${ownerArea}::${fnName}`;
              const matched = [...fixtureMap.keys()].some(
                k => k === qual || k === fnName || k.startsWith(`${qual}(`) || k.startsWith(`${fnName}(`),
              );
              if (!matched) {
                witnessAreaDiags.push(
                  makeDiagnostic(
                    'E506',
                    replayWitnessDir,
                    { start: { line: 1, col: 1, offset: 0 }, end: { line: 1, col: 1, offset: 0 } },
                    `Recorded-response replay missing validated fixture entry for reachable extern fn "${qual}" (failing closed).`,
                    { area: ownerArea },
                  ),
                );
              }
            }
          }
          if (witnessAreaDiags.length === 0) {
            runRecordedResponseReplayExamples(checkRes.program, localActiveAreaNames, fixtureMap, replayWitnessDir, witnessAreaDiags);
          }
        }
      }
    }
    if (witnessAreaDiags.length > 0) {
      allDiags.push(...witnessAreaDiags);
      const outDiags = allDiags.filter(shouldEmitTestDiag);
      if (json) console.log(formatDiagnosticsJson(outDiags));
      else console.error(formatCliDiagnosticsHuman(outDiags, contents));
      return 1;
    }
  }

  if (selectedAdapters.length > 0) {
    const knownAdapterIds = new Set<string>();
    for (const area of checkRes.program.areaOrder) {
      for (const c of area.header.clauses) {
        if (c.kind === 'binds_adapter' && activeTargets.some(t => clauseMatchesTarget(c.forTarget?.name, t))) {
          knownAdapterIds.add(c.name.name);
        }
      }
    }
    for (const reqId of selectedAdapters) {
      if (!knownAdapterIds.has(reqId)) {
        const available = [...knownAdapterIds].join(', ');
        console.error(`canon test: unknown --adapter "${reqId}". Known adapter(s): ${available || '(none)'}`);
        return 2;
      }
    }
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

  try {
    await withWorkspaceLockSlot(cfgRes.workspaceRoot, cfgRes.config.verification.max_parallel_slots, async () => {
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
      }
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    crashes.push(msg);
  }

  const portRes = runCliPortScenarios({
    program: checkRes.program,
    activeAreaNames: localActiveAreaNames,
    activeTargets,
    config: cfgRes.config,
    workspaceRoot: cfgRes.workspaceRoot,
    providers: portProvRes.providers,
  });
  const portReports: readonly PortOpRunReport[] = portRes.reports;
  allDiags.push(...portRes.diagnostics);
  totalRuns += portRes.testsRun;
  const emittedDiags = allDiags.filter(shouldEmitTestDiag);
  const covOutcome: CoverageFlagOutcome = coverageFlagOutcome(coverageEnabled, json);
  const coverageReport = covOutcome !== 'skip_report' ? buildCoverageReport(obligationOutcomes) : undefined;
  if (json) {
    if (portReports.length > 0) console.log(formatPortTestJsonOutput({ diagnostics: emittedDiags, portReports, coverageReport }));
    else if (covOutcome === 'emit_json_report' && coverageReport !== undefined)
      console.log(serializeCoverageJson({ diagnostics: emittedDiags, coverageReport }).trimEnd());
    else console.log(formatDiagnosticsJson(emittedDiags));
    for (const c of crashes) console.error(`canon test crash: ${c}`);
  } else {
    if (emittedDiags.length > 0) {
      console.error(formatCliDiagnosticsHuman(emittedDiags, contents));
    }
    for (const c of crashes) {
      console.error(`canon test crash: ${c}`);
    }
    if (crashes.length === 0 && !allDiags.some(d => d.severity === 'error')) {
      const concNote = concurrency
        ? `, ${totalConcurrencyTrials} concurrency trial(s)${totalConcurrencyTrials === 0 ? ' (no eligible concurrent pairs)' : ''}`
        : '';
      const portNote = portReports.length > 0 ? `, ${formatPortRunnerSummary(portReports)}` : '';
      const simNote = simulatedWitnessReplay ? ' (simulated — not a live pass)' : '';
      console.log(
        `canon test: ${localActiveAreaNames.size} area(s), ${totalRuns} run(s)${concNote}${portNote}${simNote} ${simulatedWitnessReplay ? 'simulated' : 'ok'}`,
      );
    }
    if (covOutcome === 'emit_human_report' && coverageReport !== undefined) {
      console.log(formatCoverageReportHuman(coverageReport));
    }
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
