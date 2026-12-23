import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  checkIrReimplementation,
  collectCitedDecisions,
  collectTaskDomainTypes,
  collectTaskReferencedAreas,
  evaluateTransplantedLawWitnessRepro,
  makeDiagnostic,
  parseCoverageWitnessJson,
  resolveTaskContract,
  resolveTaskVerifyAreas,
  resolveWorkspaceTargets,
  verifyMustReuseCalls,
  verifyScopedDraftHoles,
  verifySpecReproEntries,
  verifyTaskCodeScope,
  verifyTaskSpecDiff,
  type CanonConfig,
  type Diagnostic,
  type ProgramEnv,
  type SourceFileInput,
  type TargetReuseResult,
  type TaskContractFile,
} from '../core/index.ts';
import { loadTargetPlugin, runTargetAnalysisChecks, shouldRunTargetAnalysis } from './cmd-check.ts';
import { emitWorkspaceBindsBarrel } from './binds-barrel.ts';
import type { checkInMemorySpecs } from './cmd-diff.ts';
import { runGovernanceVerify } from './governance.ts';
import { withWorkspaceLockSlot } from './lockdir-node.ts';
import { verifyAdapterReproEntries, type TaskGitSnapshot } from './task-git.ts';
import { verifyBindsReproEntries } from './task-repro-binds.ts';
import { executePythonAreasTestRun } from './test-python.ts';
import { collectWorkspaceTargetFiles, isPythonTargetId } from './workspace.ts';

export interface LoadedTaskSession {
  readonly workspaceRoot: string;
  readonly hasConfigFile: boolean;
  readonly config: CanonConfig;
  readonly draft: boolean;
  readonly taskDiskPath: string;
  readonly taskRelPath: string;
  readonly taskSource: string;
  readonly contract: TaskContractFile;
  readonly git: TaskGitSnapshot;
  readonly baseChecked: ReturnType<typeof checkInMemorySpecs>;
  readonly headChecked: ReturnType<typeof checkInMemorySpecs>;
}

/** Runs target reuse discovery and call-graph/duplication analysis via the active target plugin. */
export async function runOptionalTargetReuse(
  session: LoadedTaskSession,
  mustReuseRefs: readonly { readonly area: string; readonly symbol: string }[],
): Promise<TargetReuseResult | undefined> {
  const { contract, workspaceRoot, config, git, baseChecked, headChecked } = session;
  const { names } = collectTaskDomainTypes(contract, headChecked.program);
  const diagnostics: Diagnostic[] = [];
  const satisfied = new Set<string>();
  const suggestions: TargetReuseResult['suggestions'][number][] = [];
  let ranAny = false;
  for (const targetId of resolveWorkspaceTargets(config)) {
    const loaded = await loadTargetPlugin(targetId, config);
    if (!loaded.ok || loaded.plugin.analyzeReuse === undefined) continue;
    ranAny = true;
    const targetFiles = collectWorkspaceTargetFiles(workspaceRoot, config.project.gen_dir, targetId);
    const res = loaded.plugin.analyzeReuse({
      program: headChecked.program,
      baseProgram: baseChecked.program,
      config,
      workspaceRoot,
      files: targetFiles,
      changedFiles: git.changedTargetFiles,
      domainTypeNames: [...names],
      mustReuseRefs,
      forbidReimplementation: contract.expectDiff.forbidReimplementation,
    });
    diagnostics.push(...res.diagnostics);
    for (const k of res.satisfiedMustReuseKeys) satisfied.add(k);
    suggestions.push(...res.suggestions);
  }
  return ranAny ? { diagnostics, satisfiedMustReuseKeys: [...satisfied], suggestions } : undefined;
}

async function runVerifyAreasTests(
  session: LoadedTaskSession,
  diags: Diagnostic[],
  crashes: string[],
  resolvedW411ByArea: Map<string, Set<string>>,
): Promise<number> {
  const { contract, workspaceRoot, config, headChecked } = session;
  const verifyAreaNames = new Set(resolveTaskVerifyAreas(contract, headChecked.program));
  if (verifyAreaNames.size === 0) return 0;

  const outGenDir = resolve(workspaceRoot, config.project.gen_dir);
  let totalRuns = 0;

  await withWorkspaceLockSlot(workspaceRoot, config.verification.max_parallel_slots, async () => {
    for (const targetId of resolveWorkspaceTargets(config)) {
      if (isPythonTargetId(targetId)) {
        totalRuns += await executePythonAreasTestRun({
          program: headChecked.program,
          activeAreaNames: verifyAreaNames,
          config,
          workspaceRoot,
          outGenDir,
          selectedAdapters: [],
          ...(session.draft ? { draft: true } : {}),
          ...(contract.verify.concurrency ? { concurrency: true } : {}),
          allDiags: diags,
          crashes,
          onResolvedW411(areaName, resolved) {
            const set = resolvedW411ByArea.get(areaName) ?? new Set<string>();
            for (const name of resolved) set.add(`Example "${name}" skipped`);
            resolvedW411ByArea.set(areaName, set);
          },
        });
        continue;
      }

      const { resolveTsTargetConfig } = await import('../targets/ts/plugin.ts');
      const tsConfigPath = resolveTsTargetConfig(config).tsconfig;
      const { loadAreaBoundAdapters, writeAndLoadAreaOracle } = await import('../targets/ts/oracle-loader.ts');
      const { runAdapterModelTests } = await import('../targets/ts/test-runner.ts');
      const { runAreaLawTests } = await import('../targets/ts/law-runners.ts');
      const { runTwinAdapterTests } = await import('../targets/ts/twin-runner.ts');
      const { runConcurrencyTests } = await import('../targets/ts/concurrency-runner.ts');

      emitWorkspaceBindsBarrel(headChecked.program, outGenDir, workspaceRoot);
      const boundModuleCache = new Map<string, Record<string, unknown>>();

      for (const area of headChecked.program.areaOrder) {
        if (!verifyAreaNames.has(area.areaName)) continue;
        const { oraclePath, oracle } = await writeAndLoadAreaOracle(area, headChecked.program, outGenDir, workspaceRoot, tsConfigPath);
        const loadedAdapters = await loadAreaBoundAdapters(area, workspaceRoot, tsConfigPath, undefined, boundModuleCache, {
          config,
          program: headChecked.program,
        });
        diags.push(...loadedAdapters.diagnostics);

        const areaCtx = {
          area,
          program: headChecked.program,
          config,
          workspaceRoot,
          oracle,
          oraclePath,
          draft: session.draft,
          boundAdapters: loadedAdapters.adapters,
          boundModuleCache,
        };
        const lawRes = await runAreaLawTests(areaCtx);
        if (lawRes.resolvedW411Examples !== undefined && lawRes.resolvedW411Examples.length > 0) {
          const set = resolvedW411ByArea.get(area.areaName) ?? new Set<string>();
          for (const name of lawRes.resolvedW411Examples) set.add(`Example "${name}" skipped`);
          resolvedW411ByArea.set(area.areaName, set);
        }
        diags.push(...lawRes.diagnostics);
        crashes.push(...lawRes.crashes);
        totalRuns += lawRes.testsRun;

        for (const bound of loadedAdapters.adapters) {
          const modelRes = await runAdapterModelTests(areaCtx, bound);
          diags.push(...modelRes.diagnostics);
          crashes.push(...modelRes.crashes);
          totalRuns += modelRes.testsRun;

          if (contract.verify.concurrency) {
            const concRes = await runConcurrencyTests(areaCtx, bound);
            diags.push(...concRes.diagnostics);
            crashes.push(...concRes.crashes);
            totalRuns += concRes.testsRun;
          }
        }

        if (loadedAdapters.adapters.length >= 2) {
          const primary = loadedAdapters.adapters[0]!;
          for (let i = 1; i < loadedAdapters.adapters.length; i++) {
            const twinRes = await runTwinAdapterTests(areaCtx, primary, loadedAdapters.adapters[i]!);
            diags.push(...twinRes.diagnostics);
            crashes.push(...twinRes.crashes);
            totalRuns += twinRes.testsRun;
          }
        }
      }
    }
  });

  return totalRuns;
}

function stripResolvedW411(diags: Diagnostic[], resolvedW411ByArea: ReadonlyMap<string, ReadonlySet<string>>): void {
  if (resolvedW411ByArea.size === 0) return;
  for (let i = diags.length - 1; i >= 0; i--) {
    const d = diags[i]!;
    if (d.code !== 'W411' || d.area === undefined) continue;
    const prefixes = resolvedW411ByArea.get(d.area);
    if (prefixes !== undefined && [...prefixes].some(p => d.message.startsWith(p))) {
      diags.splice(i, 1);
    }
  }
}

function verifyLawWitnessReproEntries(params: {
  readonly contract: TaskContractFile;
  readonly headProgram: ProgramEnv;
  readonly baseSpecFiles: readonly SourceFileInput[];
  readonly workspaceRoot: string;
  readonly baseSha: string;
  readonly taskFile: string;
  readonly draft?: boolean;
}): readonly Diagnostic[] {
  const { contract, headProgram, baseSpecFiles, workspaceRoot, baseSha, taskFile, draft } = params;
  const diags: Diagnostic[] = [];
  for (const entry of contract.repro) {
    if (entry.kind !== 'law') continue;
    if (entry.target.kind !== 'spec') {
      const targetDesc = entry.target.kind === 'adapter' ? `adapter("${entry.target.adapterId}")` : 'binds';
      diags.push(
        makeDiagnostic(
          'E703',
          taskFile,
          entry.span,
          `Repro law witness ${entry.area}::${entry.lawName} specifies "on ${targetDesc}", but law witness repro currently supports "on spec" only.`,
          {
            area: entry.area,
            because: 'Spec-only law witness evaluation must not be substituted for adapter or binds verification.',
            hint: 'Use "on spec" for law witness repro, or an authored example with "on adapter(...)" / "on binds".',
          },
        ),
      );
      continue;
    }
    const absPath = resolve(workspaceRoot, entry.witnessPath);
    if (!existsSync(absPath)) {
      diags.push(
        makeDiagnostic('E703', taskFile, entry.span, `Repro witness file "${entry.witnessPath}" not found.`, {
          area: entry.area,
        }),
      );
      continue;
    }
    let rawText: string;
    try {
      rawText = readFileSync(absPath, 'utf8');
    } catch (err) {
      diags.push(
        makeDiagnostic(
          'E703',
          taskFile,
          entry.span,
          `Failed to read repro witness "${entry.witnessPath}": ${err instanceof Error ? err.message : String(err)}`,
          { area: entry.area },
        ),
      );
      continue;
    }
    let witness;
    try {
      witness = parseCoverageWitnessJson(rawText, entry.witnessPath);
    } catch (err) {
      diags.push(
        makeDiagnostic(
          'E703',
          taskFile,
          entry.span,
          err instanceof Error ? err.message : String(err),
          { area: entry.area },
        ),
      );
      continue;
    }
    const evalRes = evaluateTransplantedLawWitnessRepro({
      entry,
      witness,
      headProgram,
      baseSpecFiles,
      baseSha,
      taskFile,
      draft,
    });
    if (evalRes.kind !== 'ready') {
      diags.push(evalRes.diagnostic);
    }
  }
  return diags;
}

/** Executes the full 6-stage `canon task verify` gate. */
export async function executeTaskVerify(
  session: LoadedTaskSession,
): Promise<{
  readonly diagnostics: readonly Diagnostic[];
  readonly crashes: readonly string[];
  readonly verifiedAreas: readonly string[];
  readonly testsRun: number;
  readonly exitCode: number;
}> {
  const { contract, config, draft, workspaceRoot, taskRelPath, git, baseChecked, headChecked } = session;
  const diags: Diagnostic[] = [];
  const resolvedW411ByArea = new Map<string, Set<string>>();

  // 0. Fail closed on unknown/misconfigured target plugin before running stages
  for (const targetId of resolveWorkspaceTargets(config)) {
    const loadedTarget = await loadTargetPlugin(targetId, config);
    if (!loadedTarget.ok) {
      diags.push(makeDiagnostic('E703', taskRelPath, contract.span, loadedTarget.error));
      return { diagnostics: diags, crashes: [], verifiedAreas: [], testsRun: 0, exitCode: 2 };
    }
  }

  // 1. Resolve task contract against HEAD & base
  diags.push(...resolveTaskContract(contract, headChecked.program, baseChecked.program, config, taskRelPath));

  // 2. Code scope (E704) & spec scope / anti-weakening / completeness (E704-E706)
  diags.push(...verifyTaskCodeScope(contract, git.changedPaths, headChecked.program, config, taskRelPath));
  const specDiffRes = verifyTaskSpecDiff(contract, baseChecked.program, headChecked.program, config, {
    checkCompleteness: true,
    taskFile: taskRelPath,
  });
  diags.push(...specDiffRes.diagnostics);
  diags.push(...verifyScopedDraftHoles(contract, specDiffRes.diff, headChecked.program, headChecked.draftHoles));

  // 3. must_reuse call-graph (E706) & IR + TS anti-reimplementation (E709/W515)
  const mustReuseRefs = contract.expectDiff.mustReuse.map(r => ({ area: r.area, symbol: r.symbol }));
  const shouldRunTargetReuse =
    git.changedTargetFiles.length > 0 || mustReuseRefs.length > 0 || shouldRunTargetAnalysis(session.hasConfigFile, headChecked.program);
  const crashes: string[] = [];
  let targetReuse: TargetReuseResult | undefined;
  if (shouldRunTargetReuse) {
    try {
      targetReuse = await runOptionalTargetReuse(session, mustReuseRefs);
    } catch (err) {
      crashes.push(err instanceof Error ? err.message : String(err));
    }
  }
  diags.push(...verifyMustReuseCalls(contract, specDiffRes.diff, headChecked.program, targetReuse, taskRelPath));
  if (contract.expectDiff.forbidReimplementation) {
    diags.push(...checkIrReimplementation(specDiffRes.diff, baseChecked.program, headChecked.program));
  }
  if (targetReuse !== undefined) diags.push(...targetReuse.diagnostics);

  // 4. Repro red-to-green (E707-E708)
  diags.push(
    ...verifySpecReproEntries(contract, headChecked.program, git.baseSpecs, config, taskRelPath, { deferExternalBinds: true, draft }),
  );
  diags.push(
    ...(await verifyBindsReproEntries({
      contract,
      headProgram: headChecked.program,
      baseSpecFiles: git.baseSpecs,
      config,
      workspaceRoot,
      repoRoot: git.repoRoot,
      baseSha: git.baseSha,
      taskFile: taskRelPath,
      draft,
      resolvedW411ByArea,
    })),
  );
  diags.push(
    ...(await verifyAdapterReproEntries({
      contract,
      headProgram: headChecked.program,
      baseProgram: baseChecked.program,
      baseDiagnostics: baseChecked.diags,
      config,
      workspaceRoot,
      repoRoot: git.repoRoot,
      baseSha: git.baseSha,
      taskFile: taskRelPath,
      draft,
    })),
  );
  diags.push(
    ...verifyLawWitnessReproEntries({
      contract,
      headProgram: headChecked.program,
      baseSpecFiles: git.baseSpecs,
      workspaceRoot,
      baseSha: git.baseSha,
      taskFile: taskRelPath,
      draft,
    }),
  );

  // 5. canon check across workspace specs (filter non-error warnings to task-relevant areas)
  const verifiedAreas = resolveTaskVerifyAreas(contract, headChecked.program);
  const relevantAreas = new Set<string>([...verifiedAreas, ...collectTaskReferencedAreas(contract)]);
  for (const d of headChecked.diags) {
    if (d.severity !== 'error' && d.area !== undefined && relevantAreas.size > 0 && !relevantAreas.has(d.area)) {
      continue;
    }
    diags.push(d);
  }
  stripResolvedW411(diags, resolvedW411ByArea);
  const targetRes = await runTargetAnalysisChecks({
    hasConfigFile: session.hasConfigFile,
    program: headChecked.program,
    config,
    workspaceRoot,
  });
  if (!targetRes.ok) {
    crashes.push(targetRes.error);
  } else {
    diags.push(...targetRes.diagnostics);
  }
  let govFailed = false;
  if (config.governance.enabled && config.governance.verify_cmd !== undefined) {
    const gov = runGovernanceVerify(
      config.governance.verify_cmd,
      { cited_decisions: collectCitedDecisions(headChecked.program) },
      workspaceRoot,
    );
    diags.push(...gov.diagnostics);
    govFailed = !gov.ok;
  }

  // 6. canon test across verify.areas
  let testsRun = 0;
  if (!diags.some(d => d.severity === 'error') && !govFailed) {
    try {
      testsRun = await runVerifyAreasTests(session, diags, crashes, resolvedW411ByArea);
      stripResolvedW411(diags, resolvedW411ByArea);
    } catch (err) {
      crashes.push(err instanceof Error ? err.message : String(err));
    }
  }

  const exitCode = crashes.length > 0 ? 3 : diags.some(d => d.severity === 'error') || govFailed ? 1 : 0;
  return { diagnostics: diags, crashes, verifiedAreas, testsRun, exitCode };
}
