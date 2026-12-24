import type * as fc from 'fast-check';
import type { OracleStateLike } from '../../core/adapter-step.ts';
import type { CodecOptions } from '../../core/config-codec.ts';
import { unwrapTopImplies } from '../../core/ir/temporal.ts';
import { resolveEffectiveFcRuns } from '../../core/config.ts';
import { makeDiagnostic, type Diagnostic } from '../../core/diagnostics.ts';
import { clauseMatchesTarget } from '../../core/target.ts';
import { fileForSpan, type AreaEnv } from '../../core/env.ts';
import { UnresolvedHoleError, type StateReaderHooks } from '../../core/eval/values.ts';
import { getOrLowerArea } from '../../core/ir/lower.ts';
import { exampleUsesExternalBindsFnForTarget } from '../../core/runtime/example-external.ts';
import { exampleUsesExternalBindsFn, irExprUsesExternalBindsFn, verifySingleExample } from '../../core/runtime/examples.ts';
import { unwrapType, type SemType } from '../../core/types.ts';
import {
  canonValueToWire,
  isSchemaValidatorLike,
  marshalOracleValueToWire,
  resolveEffectiveCodecOptions,
  validateAgainstBoundSchema,
  validateAgainstBoundSchemaSync,
  wireToCanonValue,
} from './codec-marshal.ts';
import { evaluateExternalOrHyperLaw, runAdapterAnyLaws } from './law-runners-hyper.ts';
import { runUnboundReachableOracleLaws } from './law-runners-reachable.ts';
import { importBoundExport } from './oracle-loader.ts';
import { resolveTsTargetConfig } from './config.ts';
import { runLawObligations } from './law-obligations-runner.ts';
import type { AreaRunnerContext, SuiteRunSummary } from './runner-types.ts';
import type { LawCoverageObservation } from '../../core/law-coverage.ts';
import {
  buildConditionalLawW406Diagnostic,
  pushLawFailureDiagnostic,
  resolveEffectiveSeed,
  safeSample,
  synthesizeReachableStates,
} from './runner-utils.ts';

interface LoadedFnEntry {
  readonly fn: (...args: unknown[]) => unknown;
  readonly ownerArea: AreaEnv;
  readonly codecOpts: CodecOptions;
  readonly paramTypes: readonly SemType[];
  readonly returnType: SemType;
}

async function runSchemaRuntimeChecks(
  ctx: AreaRunnerContext,
  baseState: OracleStateLike,
  numRuns: number,
  diagnostics: Diagnostic[],
  addTestRun: () => void,
): Promise<void> {
  const { area, program, config, oracle, workspaceRoot } = ctx;
  for (const clause of area.header.clauses) {
    if (clause.kind !== 'binds_schema') continue;
    if (!clauseMatchesTarget(clause.forTarget?.name, 'typescript')) continue;
    const targetName = clause.target.name.name;
    const loaded = await importBoundExport(
      clause.endpoint,
      area,
      workspaceRoot,
      resolveTsTargetConfig(config).tsconfig,
      'schema',
      targetName,
    );
    if (!loaded.ok) {
      diagnostics.push(loaded.diagnostic);
      continue;
    }
    const typeEntry = area.types.get(targetName);
    if (typeEntry === undefined) continue;
    const codecOpts = resolveEffectiveCodecOptions(config, area.header, clause);
    const arbFactory = oracle.arbitraries[targetName];
    const samples =
      arbFactory !== undefined
        ? safeSample(
            arbFactory(baseState) as fc.Arbitrary<unknown>,
            Math.min(numRuns, 20),
            resolveEffectiveSeed(ctx.cliSeed, undefined, ctx.config.verification.fc_seed),
          )
        : [];

    try {
      if (samples.length === 0) {
        addTestRun();
        const chk = await validateAgainstBoundSchema(loaded.value, {});
        if (!chk.ok && chk.invalidInterface === true) {
          diagnostics.push(
            makeDiagnostic(
              'E502',
              area.file,
              clause.span,
              `Bound schema "${clause.endpoint.exportName.name}" for "${targetName}": ${chk.message}`,
              { area: area.areaName },
            ),
          );
        }
        continue;
      }
      for (const sample of samples) {
        addTestRun();
        const wireVal = marshalOracleValueToWire(sample, typeEntry.semType, codecOpts, area, program);
        const chk = await validateAgainstBoundSchema(loaded.value, wireVal);
        if (!chk.ok) {
          diagnostics.push(
            makeDiagnostic(
              'E502',
              area.file,
              clause.span,
              `Bound schema "${clause.endpoint.exportName.name}" rejected valid Canon "${targetName}" value: ${chk.message}`,
              { area: area.areaName },
            ),
          );
          break;
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      diagnostics.push(
        makeDiagnostic(
          'E506',
          area.file,
          clause.span,
          `Bound schema "${clause.endpoint.exportName.name}" for "${targetName}" threw during validation: ${msg}`,
          { area: area.areaName },
        ),
      );
    }
  }
}

export async function loadBoundExternalFns(
  ctx: Pick<AreaRunnerContext, 'area' | 'program' | 'config' | 'workspaceRoot'> & {
    readonly boundModuleCache?: Map<string, Record<string, unknown>>;
  },
  diagnostics: Diagnostic[],
): Promise<{ readonly callExternalFn: StateReaderHooks['callExternalFn'] | undefined; readonly failedFns: ReadonlySet<string> }> {
  const { area, program, config, workspaceRoot } = ctx;
  const moduleCache = ctx.boundModuleCache ?? new Map<string, Record<string, unknown>>();
  const loadedMap = new Map<string, LoadedFnEntry>();
  const failedFns = new Set<string>();

  for (const ownerArea of program.areaOrder) {
    for (const clause of ownerArea.header.clauses) {
      if (clause.kind !== 'binds_fn') continue;
      if (!clauseMatchesTarget(clause.forTarget?.name, 'typescript')) continue;
      const fnName = clause.name.name;
      const fnKey = `${ownerArea.areaName}::${fnName}`;
      const loaded = await importBoundExport(
        clause.endpoint,
        ownerArea,
        workspaceRoot,
        resolveTsTargetConfig(config).tsconfig,
        'function',
        fnName,
        moduleCache,
      );
      if (!loaded.ok) {
        failedFns.add(fnKey);
        if (ownerArea.areaName === area.areaName) diagnostics.push(loaded.diagnostic);
        continue;
      }
      const callable = ownerArea.callables.get(fnName);
      if (callable === undefined || callable.kind !== 'binds_fn') continue;
      let resolvedFn: ((...args: unknown[]) => unknown) | undefined;
      if (typeof loaded.value === 'function') {
        resolvedFn = loaded.value as (...args: unknown[]) => unknown;
      } else if (callable.params.length === 1 && unwrapType(callable.returnType).kind === 'bool' && isSchemaValidatorLike(loaded.value)) {
        const schemaObj = loaded.value;
        resolvedFn = (wireArg: unknown): boolean => {
          const res = validateAgainstBoundSchemaSync(schemaObj, wireArg);
          if (res === null) {
            throw new Error(
              `Bound schema "${clause.endpoint.exportName.name}" for "${fnName}" must be synchronous (Zod .safeParse or sync ~standard).`,
            );
          }
          return res.ok;
        };
      }
      if (resolvedFn === undefined) {
        failedFns.add(fnKey);
        if (ownerArea.areaName === area.areaName) {
          diagnostics.push(
            makeDiagnostic(
              'E502',
              ownerArea.file,
              clause.span,
              `Bound fn "${clause.endpoint.exportName.name}" for "${fnName}" is not a function.`,
              { area: ownerArea.areaName },
            ),
          );
        }
        continue;
      }
      loadedMap.set(fnKey, {
        fn: resolvedFn,
        ownerArea,
        codecOpts: resolveEffectiveCodecOptions(config, ownerArea.header, clause),
        paramTypes: callable.params.map(p => p.type),
        returnType: callable.returnType,
      });
    }
  }

  if (loadedMap.size === 0) return { callExternalFn: undefined, failedFns };
  const callExternalFn: StateReaderHooks['callExternalFn'] = (areaName, fnName, argVals) => {
    const entry = loadedMap.get(`${areaName}::${fnName}`);
    if (entry === undefined) {
      throw new Error(`External bound function "${areaName}::${fnName}" is not loaded.`);
    }
    const wireArgs = argVals.map((v, i) =>
      canonValueToWire(v, entry.paramTypes[i] ?? { kind: 'unit' }, entry.codecOpts, entry.ownerArea, program),
    );
    const rawOut = entry.fn(...wireArgs);
    return wireToCanonValue(rawOut, entry.returnType, entry.codecOpts, entry.ownerArea, program);
  };
  return { callExternalFn, failedFns };
}

/** Runs `binds schema` runtime validation, `[pure]` laws (including `binds fn`), and `[any]` hyperproperties. */
export async function runAreaLawTests(ctx: AreaRunnerContext): Promise<SuiteRunSummary> {
  const { area, program, config, oracle } = ctx;
  const irArea = getOrLowerArea(area, program);
  const numRuns = resolveEffectiveFcRuns({ cliRuns: ctx.cliRuns, verification: config.verification, areaName: area.areaName });
  const seed = resolveEffectiveSeed(ctx.cliSeed, undefined, config.verification.fc_seed);
  const diagnostics: Diagnostic[] = [];
  const crashes: string[] = [];
  let testsRun = 0;
  const addTestRun = (): void => {
    testsRun++;
  };

  const baseStates = synthesizeReachableStates(oracle, Math.max(4, numRuns), config.verification.fc_max_steps, true, seed);
  const baseState = baseStates[0] ?? oracle.createInitialState();

  await runSchemaRuntimeChecks(ctx, baseState, numRuns, diagnostics, addTestRun);
  const { callExternalFn, failedFns } = await loadBoundExternalFns(ctx, diagnostics);

  const hits: Record<string, number> = {};
  const cov: Record<string, LawCoverageObservation> = {};
  const runnableAnyLaws = new Set<string>();
  const resolvedW411Examples: string[] = [];
  const skippedFailedBindLaws = new Set<string>();
  const failedLaws = new Set<string>();
  const usesExternal = (l: (typeof irArea.laws)[number], targetKeys?: ReadonlySet<string>): boolean =>
    (l.where !== undefined && irExprUsesExternalBindsFn(l.where, irArea, program, new Set(), targetKeys)) ||
    irExprUsesExternalBindsFn(l.body, irArea, program, new Set(), targetKeys);

  // Execute `example` blocks that call `binds fn` (previously W411-skipped in static check)
  for (const ex of irArea.examples) {
    if (!exampleUsesExternalBindsFnForTarget(ex, irArea, program, 'typescript')) continue;
    if (failedFns.size > 0 && exampleUsesExternalBindsFn(ex, irArea, program, failedFns)) continue;
    if (callExternalFn === undefined) continue;
    addTestRun();
    try {
      const tr = verifySingleExample(ex, irArea, area, program, diagnostics, undefined, { callExternalFn, draft: ctx.draft === true });
      if (!tr.skippedW411) resolvedW411Examples.push(ex.name);
    } catch (err) {
      if (err instanceof UnresolvedHoleError) continue;
      const msg = err instanceof Error ? err.message : String(err);
      diagnostics.push(
        makeDiagnostic('E401', fileForSpan(area, ex.span), ex.span, `Example "${ex.name}" threw during execution: ${msg}`, {
          area: area.areaName,
        }),
      );
    }
  }

  // [pure] laws (oracle-compiled + external binds_fn laws)
  const pureStats = { runs: 0 };
  const pureFail = oracle.checkPureLaws({ numRuns, seed, hits, cov, stats: pureStats });
  const oraclePureOrder = irArea.laws.filter(l => l.mode === 'pure' && !usesExternal(l)).map(l => l.name);
  const pureFailIdx = pureFail !== null ? oraclePureOrder.indexOf(pureFail.law) : -1;
  const skippedOraclePure = new Set(pureFail === null ? [] : pureFailIdx >= 0 ? oraclePureOrder.slice(pureFailIdx) : oraclePureOrder);
  testsRun += pureStats.runs;
  if (pureFail !== null) {
    const failSpan = irArea.laws.find(l => l.name === pureFail.law)?.span ?? area.header.span;
    diagnostics.push(
      makeDiagnostic(
        'E506',
        fileForSpan(area, failSpan),
        failSpan,
        `Pure law "${pureFail.law}" failed: ${pureFail.label ?? 'falsified'} (${oracle.serializeCanonJson(pureFail.witness)})`,
        { area: area.areaName },
      ),
    );
  }
  for (const law of irArea.laws.filter(l => l.mode === 'pure' && usesExternal(l))) {
    if ((failedFns.size > 0 && usesExternal(law, failedFns)) || callExternalFn === undefined) {
      skippedFailedBindLaws.add(law.name);
      continue;
    }
    try {
      await evaluateExternalOrHyperLaw({ law, ctx, states: [baseState], hits, cov, callExternalFn, numRuns, seed, addTestRun });
    } catch (err) {
      failedLaws.add(law.name);
      pushLawFailureDiagnostic(err, area, law.span, `Law "${law.name}" threw`, diagnostics);
    }
  }

  // [any] laws (untargeted oracle check)
  let skippedOracleAny = new Set<string>();
  const untargetedAny = irArea.laws.filter(l => l.mode === 'any' && l.adapters.length === 0);
  if (untargetedAny.length > 0 && baseStates.length > 0) {
    for (const l of untargetedAny) runnableAnyLaws.add(l.name);
    const anyStats = { runs: 0 };
    const anyFail = oracle.checkAnyLaws(baseStates, { numRuns, seed, hits, cov, stats: anyStats });
    const oracleAnyOrder = untargetedAny.filter(l => !usesExternal(l)).map(l => l.name);
    const anyFailIdx = anyFail !== null ? oracleAnyOrder.indexOf(anyFail.law) : -1;
    skippedOracleAny = new Set(anyFail === null ? [] : anyFailIdx >= 0 ? oracleAnyOrder.slice(anyFailIdx) : oracleAnyOrder);
    testsRun += anyStats.runs;
    if (anyFail !== null) {
      const failSpan = irArea.laws.find(l => l.name === anyFail.law)?.span ?? area.header.span;
      diagnostics.push(
        makeDiagnostic(
          'E506',
          fileForSpan(area, failSpan),
          failSpan,
          `Any-state law "${anyFail.law}" failed: ${anyFail.label ?? 'falsified'} (${oracle.serializeCanonJson(anyFail.witness)})`,
          { area: area.areaName },
        ),
      );
    }
    for (const law of untargetedAny.filter(l => usesExternal(l))) {
      if ((failedFns.size > 0 && usesExternal(law, failedFns)) || callExternalFn === undefined) {
        skippedFailedBindLaws.add(law.name);
        continue;
      }
      try {
        await evaluateExternalOrHyperLaw({ law, ctx, states: baseStates, hits, cov, callExternalFn, numRuns, seed, addTestRun });
      } catch (err) {
        failedLaws.add(law.name);
        pushLawFailureDiagnostic(err, area, law.span, `Law "${law.name}" threw`, diagnostics);
      }
    }
  }

  // [any] laws per bound adapter with isolated per-adapter hits/cov
  const condMeta = oracle.CONDITIONAL_LAWS ?? [];
  const isCondLaw = (law: (typeof irArea.laws)[number], meta: typeof condMeta): boolean =>
    law.where !== undefined || unwrapTopImplies(law.body) !== null || meta.some(c => c.name === law.name);
  for (const bound of ctx.boundAdapters) {
    const adHits: Record<string, number> = {};
    const adCov: Record<string, LawCoverageObservation> = {};
    const adRes = await runAdapterAnyLaws({
      ctx,
      bound,
      states: baseStates,
      hits: adHits,
      cov: adCov,
      callExternalFn,
      failedFns,
      diagnostics,
      crashes,
      addTestRun,
    });
    const adOracleOrder = adRes.runnableNonStep.filter(ln => {
      const law = irArea.laws.find(l => l.name === ln);
      return law !== undefined && !usesExternal(law);
    });
    const adFailIdx = adRes.nonStepFailLaw !== null ? adOracleOrder.indexOf(adRes.nonStepFailLaw) : -1;
    const adSkippedNonStep = new Set(
      adRes.nonStepAborted
        ? adOracleOrder
        : adRes.nonStepFailLaw === null
          ? []
          : adFailIdx >= 0
            ? adOracleOrder.slice(adFailIdx)
            : adOracleOrder,
    );
    const emitAdapterW406 = (lawNames: readonly string[], skipSet: ReadonlySet<string>): void => {
      for (const ln of lawNames) {
        const law = irArea.laws.find(l => l.name === ln);
        if (law === undefined || !isCondLaw(law, condMeta)) continue;
        if (skipSet.has(ln) || adRes.failedLaws.has(ln)) continue;
        if ((adHits[ln] ?? 0) === 0) {
          const wDiag = buildConditionalLawW406Diagnostic({
            area,
            program,
            workspaceRoot: ctx.workspaceRoot,
            lawName: ln,
            runs: adRes.numRuns,
            adapterName: bound.adapter.name,
            ...(adCov[ln] !== undefined ? { obs: adCov[ln] } : {}),
          });
          if (wDiag !== null) diagnostics.push(wDiag);
        }
      }
    };
    emitAdapterW406(adRes.runnableNonStep, adSkippedNonStep);
    emitAdapterW406(adRes.runnableStep, adRes.failedLaws);
  }

  if (ctx.boundAdapters.length === 0) {
    runUnboundReachableOracleLaws({ ctx, hits, cov, numRuns, seed, diagnostics, crashes, addTestRun });
  }

  // W406 VacuousLaw on conditional [pure] and untargeted [any] laws
  for (const law of irArea.laws) {
    if (law.mode !== 'pure' && !(law.mode === 'any' && law.adapters.length === 0)) continue;
    if (skippedFailedBindLaws.has(law.name) || failedLaws.has(law.name)) continue;
    if ((law.mode === 'pure' && skippedOraclePure.has(law.name)) || (law.mode === 'any' && skippedOracleAny.has(law.name))) continue;
    if (!isCondLaw(law, condMeta)) continue;
    if (law.mode === 'any' && !runnableAnyLaws.has(law.name)) continue;
    if ((hits[law.name] ?? 0) === 0) {
      const wDiag = buildConditionalLawW406Diagnostic({
        area,
        program,
        workspaceRoot: ctx.workspaceRoot,
        lawName: law.name,
        runs: numRuns,
        ...(cov[law.name] !== undefined ? { obs: cov[law.name] } : {}),
      });
      if (wDiag !== null) diagnostics.push(wDiag);
    }
  }

  const hasConditionalLaws = irArea.laws.some(
    l =>
      (l.mode === 'pure' || (l.mode === 'any' && l.adapters.length === 0) || (l.mode === 'reachable' && l.adapters.length === 0)) &&
      isCondLaw(l, condMeta),
  );
  if (ctx.collectCoverage === true || hasConditionalLaws || (ctx.witnessCacheDir !== undefined && ctx.disableWitnessCache !== true)) {
    const obRes = await runLawObligations(ctx, {
      ...(ctx.witnessCacheDir !== undefined && ctx.disableWitnessCache !== true ? { witnessCacheDir: ctx.witnessCacheDir } : {}),
      ...(ctx.disableWitnessCache !== undefined ? { disableWitnessCache: ctx.disableWitnessCache } : {}),
      includeModel: true,
      adapters: [],
    });
    const coveredLaws = new Set(obRes.outcomes.filter(o => o.status === 'covered').map(o => o.law));
    const mergedDiags = diagnostics.filter(d => !(d.code === 'W406' && d.coverage?.law !== undefined && coveredLaws.has(d.coverage.law)));
    for (const d of obRes.diagnostics) {
      if (!mergedDiags.some(m => m.code === d.code && m.span.start.offset === d.span.start.offset && m.message === d.message)) {
        mergedDiags.push(d);
      }
    }
    return {
      diagnostics: mergedDiags,
      testsRun,
      crashes,
      ...(resolvedW411Examples.length > 0 ? { resolvedW411Examples } : {}),
      obligationOutcomes: obRes.outcomes,
      coverageReport: obRes.report,
    };
  }
  return { diagnostics, testsRun, crashes, ...(resolvedW411Examples.length > 0 ? { resolvedW411Examples } : {}) };
}
