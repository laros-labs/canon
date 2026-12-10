import { resolve } from 'node:path';
import {
  checkProgram,
  formatDiagnosticsJson,
  replayCanonicalTrace,
  type Diagnostic,
  type WitnessFileInput,
} from '../core/index.ts';
import type { AreaRunnerContext, SuiteRunSummary } from '../targets/ts/runner-types.ts';
import {
  formatCliDiagnosticsHuman,
  formatCliUsageError,
  hasHelpFlag,
  parseCliWithNodeUtil,
  subcommandUsage,
} from './args.ts';
import { emitWorkspaceBindsBarrel } from './binds-barrel.ts';
import { runTargetAnalysisChecks } from './cmd-check.ts';
import { withWorkspaceLockSlot } from './lockdir-node.ts';
import { executePythonAreasTestRun } from './test-python.ts';
import { loadAndSelectTestSpecs } from './test-selection.ts';
import { collectWitnessFiles, validateLoadedWitnesses } from './witness-loader.ts';
import { isPythonTargetId, resolveCliWorkspaceConfig } from './workspace.ts';

export interface CanonTestAreaRunnerHooks {
  readonly runAreaLaws?: (ctx: AreaRunnerContext) => Promise<SuiteRunSummary>;
  readonly runTwinAdapters?: (
    ctx: AreaRunnerContext,
    left: AreaRunnerContext['boundAdapters'][number],
    right: AreaRunnerContext['boundAdapters'][number],
  ) => Promise<SuiteRunSummary>;
  readonly runConcurrency?: (
    ctx: AreaRunnerContext,
    bound: AreaRunnerContext['boundAdapters'][number],
  ) => Promise<SuiteRunSummary>;
}

/** Runs `canon test` across all checked spec areas and bound TS adapters. */
export async function runTest(
  args: readonly string[],
  hooks?: CanonTestAreaRunnerHooks,
): Promise<number> {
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
    all: { type: 'boolean' },
    runs: { type: 'string' },
    seed: { type: 'string' },
    concurrency: { type: 'boolean' },
    'replay-witnesses': { type: 'string' },
  });
  if (parsed === null) return 2;

  const json = parsed.values.json === true;
  const draft = parsed.values.draft === true;
  const runAll = parsed.values.all === true;
  const concurrency = parsed.values.concurrency === true;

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
    const parts = val.split(',').map((s) => s.trim());
    if (parts.some((p) => p.length === 0)) {
      console.error(formatCliUsageError('test', '"--area" requires a non-empty area name'));
      return 2;
    }
    selectedAreas.push(...parts);
  }

  const selectedAdapters: string[] = [];
  const rawAdapters = Array.isArray(parsed.values.adapter) ? parsed.values.adapter : [];
  for (const val of rawAdapters) {
    if (typeof val !== 'string') continue;
    const parts = val.split(',').map((s) => s.trim());
    if (parts.some((p) => p.length === 0)) {
      console.error(formatCliUsageError('test', '"--adapter" requires a non-empty adapter id'));
      return 2;
    }
    selectedAdapters.push(...parts);
  }

  let witnesses: readonly WitnessFileInput[] = [];
  let replayWitnessDir: string | undefined;
  if (typeof parsed.values['replay-witnesses'] === 'string') {
    const witnessDir = resolve(cwd, parsed.values['replay-witnesses']);
    replayWitnessDir = witnessDir;
    const loadedWitnesses = collectWitnessFiles(witnessDir);
    if ('error' in loadedWitnesses) {
      console.error(`canon test: ${loadedWitnesses.error}`);
      return 2;
    }
    witnesses = loadedWitnesses.witnesses;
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

  const { contents, parsedSpecs, activeAreaNames, isNarrowed } = sel;
  const allDiags: Diagnostic[] = [...sel.parseDiags];

  const checkRes = checkProgram(parsedSpecs, {
    draft,
    strictImportsOnly: cfgRes.hasConfigFile && !usedExplicitFiles && !isNarrowed,
  });
  for (const d of checkRes.diagnostics) {
    if (isNarrowed && d.severity !== 'error' && d.area !== undefined && !activeAreaNames.has(d.area)) continue;
    allDiags.push(d);
  }

  const targetRes = await runTargetAnalysisChecks({
    hasConfigFile: cfgRes.hasConfigFile,
    program: checkRes.program,
    config: cfgRes.config,
    workspaceRoot: cfgRes.workspaceRoot,
    contents,
  });
  if (!targetRes.ok) {
    console.error(`canon test: ${targetRes.error}`);
    return 2;
  }
  allDiags.push(...targetRes.diagnostics);

  if (allDiags.some((d) => d.severity === 'error')) {
    if (json) console.log(formatDiagnosticsJson(allDiags));
    else console.error(formatCliDiagnosticsHuman(allDiags, contents));
    return 1;
  }

  if (replayWitnessDir !== undefined) {
    const knownAreas = new Set<string>([...checkRes.program.areas.keys(), ...sel.allKnownAreaNames]);
    const witnessAreaDiags = validateLoadedWitnesses(witnesses, knownAreas, activeAreaNames, replayWitnessDir);
    if (witnessAreaDiags.length > 0) {
      allDiags.push(...witnessAreaDiags);
      if (json) console.log(formatDiagnosticsJson(allDiags));
      else console.error(formatCliDiagnosticsHuman(allDiags, contents));
      return 1;
    }
  }

  if (selectedAdapters.length > 0) {
    const knownAdapterIds = new Set<string>();
    for (const area of checkRes.program.areaOrder) {
      for (const c of area.header.clauses) {
        if (c.kind === 'binds_adapter') knownAdapterIds.add(c.name.name);
      }
    }
    for (const reqId of selectedAdapters) {
      if (!knownAdapterIds.has(reqId)) {
        const available = [...knownAdapterIds].join(', ');
        console.error(
          `canon test: unknown --adapter "${reqId}". Known adapter(s): ${available || '(none)'}`,
        );
        return 2;
      }
    }
  }

  const outGenDir = resolve(cfgRes.workspaceRoot, cfgRes.config.project.gen_dir);
  const crashes: string[] = [];
  let totalRuns = 0;
  let totalConcurrencyTrials = 0;
  const stripResolvedAreaW411 = (areaName: string, resolved: readonly string[]): void => {
    const resolvedSet = new Set(resolved.map((n) => `Example "${n}" skipped`));
    for (let di = allDiags.length - 1; di >= 0; di--) {
      const d = allDiags[di]!;
      if (d.code === 'W411' && d.area === areaName && [...resolvedSet].some((prefix) => d.message.startsWith(prefix))) {
        allDiags.splice(di, 1);
      }
    }
  };

  try {
    await withWorkspaceLockSlot(
      cfgRes.workspaceRoot,
      cfgRes.config.verification.max_parallel_slots,
      async () => {
        if (isPythonTargetId(cfgRes.config.project.target)) {
          totalRuns += await executePythonAreasTestRun({
            program: checkRes.program,
            activeAreaNames,
            config: cfgRes.config,
            workspaceRoot: cfgRes.workspaceRoot,
            outGenDir,
            selectedAdapters,
            ...(cliRuns !== undefined ? { cliRuns } : {}),
            ...(cliSeed !== undefined ? { cliSeed } : {}),
            ...(draft ? { draft: true } : {}),
            ...(concurrency ? { concurrency: true } : {}),
            witnesses,
            allDiags,
            crashes,
            onResolvedW411: stripResolvedAreaW411,
            onTelemetry: (t) => { totalConcurrencyTrials += t.concurrencyTrials; },
          });
          return;
        }
        emitWorkspaceBindsBarrel(checkRes.program, outGenDir, cfgRes.workspaceRoot);
        const { shouldUseTsSubprocessWorker, executeTsAreasInSubprocess } = await import('../targets/ts/ts-exec.ts');
        if (hooks === undefined && shouldUseTsSubprocessWorker(cfgRes.config)) {
          const specFiles = [...contents.entries()].map(([file, content]) => ({ file, content }));
          const subRes = executeTsAreasInSubprocess({
            specFiles,
            config: cfgRes.config,
            workspaceRoot: cfgRes.workspaceRoot,
            outGenDir,
            activeAreaNames: [...activeAreaNames],
            selectedAdapters,
            ...(cliRuns !== undefined ? { cliRuns } : {}),
            ...(cliSeed !== undefined ? { cliSeed } : {}),
            ...(draft ? { draft: true } : {}),
            ...(concurrency ? { concurrency: true } : {}),
            strictImportsOnly: cfgRes.hasConfigFile && !usedExplicitFiles && !isNarrowed,
            witnesses,
          });
          for (const [areaName, resolved] of Object.entries(subRes.resolvedW411ByArea)) {
            stripResolvedAreaW411(areaName, resolved);
          }
          allDiags.push(...subRes.diagnostics);
          crashes.push(...subRes.crashes);
          totalRuns += subRes.testsRun;
          totalConcurrencyTrials += subRes.concurrencyTrials;
          return;
        }
        const { resolveTsTargetConfig } = await import('../targets/ts/plugin.ts');
        const tsConfigPath = resolveTsTargetConfig(cfgRes.config).tsconfig;
        const { loadAreaBoundAdapters, writeAndLoadAreaOracle } = await import('../targets/ts/oracle-loader.ts');
        const { runAdapterModelTests } = await import('../targets/ts/test-runner.ts');
        const { runAreaLawTests } = await import('../targets/ts/law-runners.ts');
        const { runTwinAdapterTests } = await import('../targets/ts/twin-runner.ts');
        const { runConcurrencyTests } = await import('../targets/ts/concurrency-runner.ts');
        const runAreaLaws = hooks?.runAreaLaws ?? runAreaLawTests;
        const runTwinAdapters = hooks?.runTwinAdapters ?? runTwinAdapterTests;
        const runConcurrency = hooks?.runConcurrency ?? runConcurrencyTests;

        const boundModuleCache = new Map<string, Record<string, unknown>>();
        for (const area of checkRes.program.areaOrder) {
          if (!activeAreaNames.has(area.areaName)) continue;
          const { oraclePath, oracle } = await writeAndLoadAreaOracle(
            area,
            checkRes.program,
            outGenDir,
            cfgRes.workspaceRoot,
            tsConfigPath,
          );
          const loadedAdapters = await loadAreaBoundAdapters(
            area,
            cfgRes.workspaceRoot,
            tsConfigPath,
            selectedAdapters,
            boundModuleCache,
            { config: cfgRes.config, program: checkRes.program },
          );
          allDiags.push(...loadedAdapters.diagnostics);

          const areaCtx: AreaRunnerContext = {
            area,
            program: checkRes.program,
            config: cfgRes.config,
            workspaceRoot: cfgRes.workspaceRoot,
            oracle,
            oraclePath,
            ...(cliRuns !== undefined ? { cliRuns } : {}),
            ...(cliSeed !== undefined ? { cliSeed } : {}),
            ...(draft ? { draft: true } : {}),
            ...(selectedAdapters.length > 0 ? { selectedAdapterIds: selectedAdapters } : {}),
            boundAdapters: loadedAdapters.adapters,
            boundModuleCache,
          };

          for (const w of witnesses) {
            if (w.trace.area !== area.areaName) continue;
            const repOracle = await replayCanonicalTrace({ trace: w.trace, filePath: w.path, area, oracle });
            allDiags.push(...repOracle.diagnostics);
            for (const b of loadedAdapters.adapters) {
              const repAdapter = await replayCanonicalTrace({
                trace: w.trace,
                filePath: w.path,
                area,
                oracle,
                adapter: b.adapter,
              });
              allDiags.push(...repAdapter.diagnostics);
            }
          }

          const lawRes = await runAreaLaws(areaCtx);
          if (lawRes.resolvedW411Examples !== undefined && lawRes.resolvedW411Examples.length > 0) {
            stripResolvedAreaW411(area.areaName, lawRes.resolvedW411Examples);
          }
          allDiags.push(...lawRes.diagnostics);
          crashes.push(...lawRes.crashes);
          totalRuns += lawRes.testsRun;

          for (const bound of loadedAdapters.adapters) {
            const modelRes = await runAdapterModelTests(areaCtx, bound);
            allDiags.push(...modelRes.diagnostics);
            crashes.push(...modelRes.crashes);
            totalRuns += modelRes.testsRun;

            if (concurrency) {
              const concRes = await runConcurrency(areaCtx, bound);
              allDiags.push(...concRes.diagnostics);
              crashes.push(...concRes.crashes);
              totalRuns += concRes.testsRun;
              totalConcurrencyTrials += concRes.concurrencyTrials ?? concRes.testsRun;
            }
          }

          if (loadedAdapters.adapters.length >= 2) {
            const primary = loadedAdapters.adapters[0]!;
            for (let i = 1; i < loadedAdapters.adapters.length; i++) {
              const twinRes = await runTwinAdapters(areaCtx, primary, loadedAdapters.adapters[i]!);
              allDiags.push(...twinRes.diagnostics);
              crashes.push(...twinRes.crashes);
              totalRuns += twinRes.testsRun;
            }
          }
        }
      },
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    crashes.push(msg);
  }

  if (json) {
    console.log(formatDiagnosticsJson(allDiags));
    for (const c of crashes) console.error(`canon test crash: ${c}`);
  } else {
    if (allDiags.length > 0) {
      console.error(formatCliDiagnosticsHuman(allDiags, contents));
    }
    for (const c of crashes) {
      console.error(`canon test crash: ${c}`);
    }
    if (crashes.length === 0 && !allDiags.some((d) => d.severity === 'error')) {
      const concNote = concurrency
        ? `, ${totalConcurrencyTrials} concurrency trial(s)${totalConcurrencyTrials === 0 ? ' (no eligible concurrent pairs)' : ''}`
        : '';
      console.log(`canon test: ${activeAreaNames.size} area(s), ${totalRuns} run(s)${concNote} ok`);
    }
  }

  if (crashes.length > 0) return 3;
  return allDiags.some((d) => d.severity === 'error') ? 1 : 0;
}
