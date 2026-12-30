import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveAreaAppCodec } from '../../core/app-codec.ts';
import { resolveEffectiveFcRuns, type CanonConfig } from '../../core/config.ts';
import { extractRawCodecOpts, mergeCodecOptions, parseAstCodecOpts, type CodecOptions } from '../../core/config-codec.ts';
import { makeDiagnostic, makeSpan, type Diagnostic, type DiagnosticCode, type Position, type Span } from '../../core/diagnostics.ts';
import { fileForSpan, type AreaEnv, type ProgramEnv } from '../../core/env.ts';
import { buildBindsFnWireCodecPlan } from '../../core/ir/binds-codec-plan.ts';
import { getOrLowerArea } from '../../core/ir/lower.ts';
import { ensureAreaExternPlans } from '../../core/checker/extern-check.ts';
import { buildExternParamGuardSteps } from '../../core/glue/contract-expr-emit.ts';
import { isResultSemType } from '../../core/glue/contracts.ts';
import { irExprUsesTemporalOrStateRefs } from '../../core/ir/temporal.ts';
import type { IrExampleStmt, IrPreEffect } from '../../core/ir/types.ts';
import { visitIrExpr } from '../../core/ir/visit.ts';
import { exampleUsesExternalBindsFnForTarget } from '../../core/runtime/example-external.ts';
import { verifyExamples } from '../../core/runtime/examples.ts';
import type { WitnessFileInput } from '../../core/runtime/witness-replay.ts';
import { clauseMatchesTarget } from '../../core/target.ts';
import { pyIdent, pyModuleName } from './codegen/context.ts';
import { resolvePythonTargetConfig, runPythonJson } from './py-exec.ts';
import { buildPythonStateMeta, canonValToJson, serializeIrValue, serializeRuntimeStateForPy, serializeSemType } from './py-payload.ts';
import { PY_RUNNER_ADAPTER_SCRIPT } from './py-runner-adapter.ts';
import { PY_RUNNER_CONCURRENCY_HELPERS_SCRIPT } from './py-runner-concurrency-helpers.ts';
import { PY_RUNNER_CONCURRENCY_SCRIPT } from './py-runner-concurrency.ts';
import { PY_RUNNER_CORE_SCRIPT } from './py-runner-core.ts';
import { PY_RUNNER_EXTERNS_SCRIPT } from './py-runner-externs.ts';
import { PY_RUNNER_EXTRA_SCRIPT } from './py-runner-extra.ts';
import { PY_RUNNER_HELPERS_SCRIPT } from './py-runner-helpers.ts';
import { PY_RUNNER_WITNESS_SCRIPT } from './py-runner-witness.ts';
import {
  attachPythonFailureWitnesses,
  attachPythonVacuousDiagnostics,
  type PyLawHitObs,
  type PyVacuousLawObs,
  type RawPyFailedWitness,
} from './py-witness-out.ts';

export interface PythonAreaTestSummary {
  readonly diagnostics: readonly Diagnostic[];
  readonly crashes: readonly string[];
  readonly testsRun: number;
  readonly resolvedW411Examples: readonly string[];
  readonly actionsRun?: number;
  readonly queriesRun?: number;
  readonly statesEvaluated?: number;
  readonly concurrencyTrials?: number;
  readonly failedWitnesses?: readonly RawPyFailedWitness[];
  readonly vacuousLaws?: readonly PyVacuousLawObs[];
  readonly lawHits?: readonly PyLawHitObs[];
  readonly codeCoverageFiles?: readonly {
    readonly file: string;
    readonly lineHits: Readonly<Record<number, number>>;
    readonly calledFunctions?: readonly { readonly name: string; readonly line: number }[];
  }[];
}

interface RawPyDiagnostic {
  readonly code: string;
  readonly severity?: 'error' | 'warning';
  readonly area?: string;
  readonly file: string;
  readonly span: Span;
  readonly message: string;
  readonly because?: string;
  readonly hint?: string;
}

interface PyRunnerResponse {
  readonly diagnostics: readonly RawPyDiagnostic[];
  readonly crashes: readonly string[];
  readonly testsRun: number;
  readonly resolvedW411Examples: readonly string[];
  readonly actionsRun?: number;
  readonly queriesRun?: number;
  readonly statesEvaluated?: number;
  readonly concurrencyTrials?: number;
  readonly failedWitnesses?: readonly RawPyFailedWitness[];
  readonly vacuousLaws?: readonly PyVacuousLawObs[];
  readonly lawHits?: readonly PyLawHitObs[];
  readonly codeCoverageFiles?: readonly {
    readonly file: string;
    readonly lineHits: Readonly<Record<number, number>>;
    readonly calledFunctions?: readonly { readonly name: string; readonly line: number }[];
  }[];
}

const toPos = (p: Position | undefined): Position => ({ line: p?.line ?? 1, col: p?.col ?? 1, offset: p?.offset ?? 0 });

/** Writes the generated Python oracle module into `outGenDir` and runs Python verification checks. */
export async function runPythonAreaTests(params: {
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
  readonly progress?: boolean;
  readonly collectCodeCoverage?: boolean;
  readonly witnesses?: readonly WitnessFileInput[];
  readonly reproMode?: 'witness-only' | 'binds-example-only';
  readonly onlyExampleName?: string;
  readonly onlySchemaNames?: readonly string[];
  readonly customWireSamplesBySchema?: Readonly<Record<string, readonly unknown[]>>;
  readonly pythonBinOverride?: string;
  readonly adapterClauseOverrideArea?: AreaEnv;
  readonly extraSchemaClauses?: readonly {
    readonly ownerArea: AreaEnv;
    readonly clause: Extract<AreaEnv['header']['clauses'][number], { kind: 'binds_schema' }>;
  }[];
}): Promise<PythonAreaTestSummary> {
  const {
    area,
    program,
    config,
    workspaceRoot,
    outGenDir,
    oracleCode,
    oracleFileName,
    selectedAdapterIds,
    cliRuns,
    cliSeed,
    draft,
    concurrency,
    progress,
    collectCodeCoverage,
    witnesses = [],
    reproMode,
    onlyExampleName,
    onlySchemaNames,
    customWireSamplesBySchema,
    pythonBinOverride,
    adapterClauseOverrideArea,
    extraSchemaClauses,
  } = params;

  mkdirSync(outGenDir, { recursive: true });
  writeFileSync(join(outGenDir, oracleFileName), oracleCode, 'utf8');

  const irArea = getOrLowerArea(area, program);
  const pyCfg = config.codegen.python;
  const pyEnumStripCfg =
    pyCfg?.enum_strip_prefix === true || (pyCfg?.enum_prefixes !== undefined && Object.keys(pyCfg.enum_prefixes).length > 0)
      ? {
          runtime_roots: [] as readonly string[],
          areas: {} as Readonly<Record<string, string>>,
          imports: {} as Readonly<Record<string, string>>,
          ...(pyCfg.enum_strip_prefix !== undefined ? { enum_strip_prefix: pyCfg.enum_strip_prefix } : {}),
          ...(pyCfg.enum_prefixes !== undefined ? { enum_prefixes: pyCfg.enum_prefixes } : {}),
        }
      : undefined;
  const areaAppCodecMeta = resolveAreaAppCodec(area, config.codec, 'python', program, pyEnumStripCfg);
  let areaCodec: CodecOptions = config.codec;
  const schemas: unknown[] = [];
  const bindsFns: unknown[] = [];
  const externFns: unknown[] = [];
  const adapters: unknown[] = [];
  const areaExternPlans = ensureAreaExternPlans(area, program);
  const areaHasOkExpectation = (() => {
    let found = false;
    for (const law of irArea.laws) {
      for (const expr of [law.where, law.body]) {
        if (expr === undefined) continue;
        visitIrExpr(expr, node => {
          if (node.kind === 'builtin' && (node.name === 'ok' || node.name === 'is_ok')) found = true;
          if (node.kind === 'match' && node.arms.some(a => a.pattern.kind === 'ok')) found = true;
        });
      }
    }
    return found;
  })();

  for (const clause of area.header.clauses) {
    if (clause.kind === 'codec') {
      areaCodec = mergeCodecOptions(areaCodec, parseAstCodecOpts(extractRawCodecOpts(clause)));
    } else if (clause.kind === 'binds_schema') {
      if (!clauseMatchesTarget(clause.forTarget?.name, 'python')) continue;
      const targetName = clause.target.name.name;
      if (onlySchemaNames !== undefined && !onlySchemaNames.includes(targetName)) continue;
      const targetArea = clause.target.area !== undefined ? (program.areas.get(clause.target.area.name) ?? area) : area;
      const tEntry = targetArea.types.get(targetName) ?? area.types.get(targetName) ?? area.importedTypes.get(targetName);
      if (tEntry === undefined) continue;
      const customWireSamples = customWireSamplesBySchema?.[targetName];
      schemas.push({
        targetName,
        targetArea: targetArea.areaName,
        specFile: area.file,
        targetPyName: pyIdent(targetName),
        semType: serializeSemType(tEntry.semType),
        modulePath: clause.endpoint.module.value,
        exportName: clause.endpoint.exportName.name,
        span: clause.span,
        codec: parseAstCodecOpts(extractRawCodecOpts(clause)),
        ...(customWireSamples !== undefined ? { customWireSamples } : {}),
      });
    } else if (clause.kind === 'binds_fn') {
      if (!clauseMatchesTarget(clause.forTarget?.name, 'python')) continue;
      const fnEntry = area.callables.get(clause.name.name);
      if (fnEntry?.kind !== 'binds_fn') continue;
      const externPlan = fnEntry.isExternFn === true ? areaExternPlans.get(fnEntry.name) : undefined;
      const effParams = externPlan !== undefined ? externPlan.params : fnEntry.params;
      const effReturnType = externPlan !== undefined ? externPlan.returnType : fnEntry.returnType;
      const wireCodecPlan = buildBindsFnWireCodecPlan(
        externPlan !== undefined
          ? {
              ...fnEntry,
              params: externPlan.params.map(p => ({ name: p.name, type: p.type, span: fnEntry.span })),
              returnType: effReturnType,
            }
          : fnEntry,
        areaAppCodecMeta,
      );
      bindsFns.push({
        name: fnEntry.name,
        pyName: pyIdent(fnEntry.name),
        paramTypes: effParams.map(p => serializeSemType(p.type)),
        returnType: serializeSemType(effReturnType),
        modulePath: clause.endpoint.module.value,
        exportName: clause.endpoint.exportName.name,
        span: clause.span,
        codec: parseAstCodecOpts(extractRawCodecOpts(clause)),
        ...(wireCodecPlan.hasAnyTransform ? { wireCodecPlan } : {}),
      });
      if (externPlan !== undefined) {
        const pyGuards = buildExternParamGuardSteps(externPlan, 'python', { area, program });
        const hasGivenOk = irArea.examples.some(ex =>
          ex.givens.some(g => g.kind === 'given_fn' && g.targetArea === area.areaName && g.fnName === fnEntry.name),
        );
        const givenVecs = irArea.examples.flatMap(ex =>
          ex.givens
            .filter(
              (g): g is Extract<typeof g, { kind: 'given_fn' }> =>
                g.kind === 'given_fn' && g.targetArea === area.areaName && g.fnName === fnEntry.name,
            )
            .map(g => ({ args: g.args.map(serializeIrValue), value: serializeIrValue(g.value) })),
        );
        externFns.push({
          name: fnEntry.name,
          qualifiedName: externPlan.qualifiedName,
          specFile: fileForSpan(area, externPlan.span),
          span: externPlan.span,
          paramNames: externPlan.params.map(p => p.name),
          paramTypes: externPlan.params.map(p => serializeSemType(p.type)),
          returnType: serializeSemType(externPlan.returnType),
          isResultReturn: isResultSemType(externPlan.returnType),
          isAsync: externPlan.isAsync === true,
          hasPositiveExpectation: areaHasOkExpectation || hasGivenOk,
          knownVectors: givenVecs,
          ...(pyGuards.unsupportedPredicates.length === 0
            ? {
                requiresChecks: pyGuards.requiresChecks,
                ensuresChecks: pyGuards.ensuresChecks,
                returnChecks: pyGuards.returnChecks,
                helpers: pyGuards.helperDefs,
                usesDecimal: pyGuards.usesDecimal,
              }
            : {}),
        });
      }
    } else if (clause.kind === 'binds_adapter' && adapterClauseOverrideArea === undefined) {
      if (!clauseMatchesTarget(clause.forTarget?.name, 'python')) continue;
      const adName = clause.name.name;
      if (selectedAdapterIds !== undefined && !selectedAdapterIds.includes(adName)) continue;
      adapters.push({
        name: adName,
        modulePath: clause.endpoint.module.value,
        exportName: clause.endpoint.exportName.name,
        span: clause.span,
        specFile: area.file,
      });
    }
  }

  if (adapterClauseOverrideArea !== undefined) {
    for (const clause of adapterClauseOverrideArea.header.clauses) {
      if (clause.kind !== 'binds_adapter') continue;
      if (!clauseMatchesTarget(clause.forTarget?.name, 'python')) continue;
      const adName = clause.name.name;
      if (selectedAdapterIds !== undefined && !selectedAdapterIds.includes(adName)) continue;
      adapters.push({
        name: adName,
        modulePath: clause.endpoint.module.value,
        exportName: clause.endpoint.exportName.name,
        span: clause.span,
        specFile: adapterClauseOverrideArea.file,
      });
    }
  }

  if (extraSchemaClauses !== undefined) {
    for (const extra of extraSchemaClauses) {
      if (!clauseMatchesTarget(extra.clause.forTarget?.name, 'python')) continue;
      const targetName = extra.clause.target.name.name;
      if (onlySchemaNames !== undefined && !onlySchemaNames.includes(targetName)) continue;
      const tArea =
        extra.clause.target.area !== undefined ? (program.areas.get(extra.clause.target.area.name) ?? extra.ownerArea) : extra.ownerArea;
      const tEntry = tArea.types.get(targetName) ?? extra.ownerArea.types.get(targetName);
      if (tEntry === undefined) continue;
      const customWireSamples = customWireSamplesBySchema?.[targetName];
      schemas.push({
        targetName,
        targetArea: tArea.areaName,
        specFile: extra.ownerArea.file,
        targetPyName: pyIdent(targetName),
        semType: serializeSemType(tEntry.semType),
        modulePath: extra.clause.endpoint.module.value,
        exportName: extra.clause.endpoint.exportName.name,
        span: extra.clause.span,
        codec: parseAstCodecOpts(extractRawCodecOpts(extra.clause)),
        ...(customWireSamples !== undefined ? { customWireSamples } : {}),
      });
    }
  }

  const externalExamples = irArea.examples
    .filter(ex =>
      onlyExampleName !== undefined ? ex.name === onlyExampleName : exampleUsesExternalBindsFnForTarget(ex, irArea, program, 'python'),
    )
    .map(ex => ({
      name: ex.name,
      specFile: fileForSpan(area, ex.span),
      span: ex.span,
      givens: ex.givens.map(serializeIrValue),
      stmts: ex.stmts.map((st: IrExampleStmt) => {
        if (st.kind !== 'step') return serializeIrValue(st);
        const owner = st.actionArea !== undefined ? (program.areas.get(st.actionArea) ?? area) : area;
        const cEntry = owner.callables.get(st.actionName) ?? area.callables.get(st.actionName) ?? area.importedCallables.get(st.actionName);
        const paramNames = cEntry !== undefined && 'params' in cEntry ? cEntry.params.map(p => p.name) : [];
        return { ...(serializeIrValue(st) as Record<string, unknown>), paramNames };
      }),
    }));

  const seedInfo =
    reproMode !== undefined ? undefined : verifyExamples(area, program, [], undefined, { draft: true, seedCollection: true });
  const serializeStepForPy = (step: {
    readonly action: string;
    readonly argVals: readonly import('../../core/eval/values.ts').CanonValue[];
  }) => {
    const act = irArea.actions.find(a => a.name === step.action);
    const args = Object.fromEntries(
      step.argVals.map((av, idx) => [act?.params[idx]?.name ?? `arg${idx}`, canonValToJson(av, act?.params[idx]?.type)]),
    );
    return { action: step.action, args };
  };
  const exampleTraces = (seedInfo?.exampleActionTraces ?? []).map(tr => tr.map(serializeStepForPy));
  const hydrateTraces = (seedInfo?.customSetupExamples ?? []).map(ex => ({
    initialTrace: serializeRuntimeStateForPy(ex.initialState, area, program),
    steps: ex.steps.map(serializeStepForPy),
  }));
  const queryReplayPlans = (seedInfo?.queryReplayPlans ?? []).map(qp => ({
    exampleName: qp.exampleName,
    hasCustomSetup: qp.hasCustomSetup,
    ...(qp.hasCustomSetup && qp.initialState !== undefined
      ? { initialTrace: serializeRuntimeStateForPy(qp.initialState, area, program) }
      : {}),
    steps: qp.steps.map(st => {
      if (st.kind === 'action') {
        const act = irArea.actions.find(a => a.name === st.name);
        const args = Object.fromEntries(
          st.argVals.map((av, idx) => [act?.params[idx]?.name ?? `arg${idx}`, canonValToJson(av, act?.params[idx]?.type)]),
        );
        return { kind: 'action', action: st.name, args };
      }
      const qry = irArea.queries.find(q => q.name === st.name);
      const args = Object.fromEntries(
        st.argVals.map((av, idx) => [qry?.params[idx]?.name ?? `arg${idx}`, canonValToJson(av, qry?.params[idx]?.type)]),
      );
      return { kind: 'query', query: st.name, args };
    }),
  }));

  const lawSpans: Record<string, Span> = {};
  const lawFiles: Record<string, string> = {};
  for (const l of irArea.laws) {
    lawSpans[l.name] = l.span;
    lawFiles[l.name] = fileForSpan(area, l.span);
  }
  for (const inv of irArea.invariants) {
    lawSpans[inv.name] = inv.span;
    lawFiles[inv.name] = fileForSpan(area, inv.span);
  }

  const payload = {
    workspaceRoot,
    outGenDir,
    oracleModuleName: oracleFileName.endsWith('.py') ? oracleFileName.slice(0, -3) : pyModuleName(area.areaName),
    areaName: area.areaName,
    specFile: adapterClauseOverrideArea?.file ?? area.file,
    areaSpan: area.header.span,
    draft: Boolean(draft),
    codec: areaCodec,
    ...(collectCodeCoverage ? { collectCodeCoverage: true } : {}),
    ...(reproMode !== undefined ? { reproMode } : {}),
    verification: {
      fc_runs: resolveEffectiveFcRuns({ cliRuns, verification: config.verification, areaName: area.areaName }),
      fc_seed: cliSeed ?? config.verification.fc_seed ?? 42,
      fc_max_steps: config.verification.fc_max_steps,
      ...(cliRuns !== undefined ? { cli_runs: cliRuns } : {}),
      ...(cliSeed !== undefined ? { cli_seed: cliSeed } : {}),
      concurrency: Boolean(concurrency),
      progress: Boolean(progress),
      areas: config.verification.areas,
      adapters: config.verification.adapters,
    },
    schemas,
    bindsFns,
    externFns,
    adapters,
    externalExamples,
    exampleTraces,
    hydrateTraces,
    queryReplayPlans,
    lawSpans,
    lawFiles,
    pureLawsOrder: irArea.laws.filter(l => l.mode === 'pure').map(l => l.name),
    hasUnboundReachableLaws: irArea.laws.some(l => l.mode === 'reachable' && l.adapters.length === 0) || irArea.invariants.length > 0,
    anyLawsMeta: irArea.laws
      .filter(l => l.mode === 'any')
      .map(l => ({
        name: l.name,
        adapters: [...l.adapters],
        hasStepQuantifier: l.hasStepQuantifier,
        needsProject: !l.hasStepQuantifier || irExprUsesTemporalOrStateRefs(l.where) || irExprUsesTemporalOrStateRefs(l.body),
        hasQueryStep: l.quantifiers.some(q => q.kind === 'step' && q.targets?.some(t => t.kind === 'query') === true),
      })),
    actionArgTypes: Object.fromEntries(irArea.actions.map(a => [a.name, a.params.map(p => [p.name, serializeSemType(p.type)])])),
    actionWitnessTypes: Object.fromEntries(
      irArea.actions.map(a => [
        a.name,
        Object.fromEntries(
          a.preEffects
            .filter((pe): pe is Extract<IrPreEffect, { kind: 'choose' }> => pe.kind === 'choose')
            .map(pe => [pe.binderName, serializeSemType(pe.itemType)]),
        ),
      ]),
    ),
    actionResultTypes: Object.fromEntries(
      irArea.actions.map(a => [
        a.name,
        serializeSemType(a.errorType.kind !== 'never' ? { kind: 'result', ok: a.returnType, err: a.errorType } : a.returnType),
      ]),
    ),
    queryArgTypes: Object.fromEntries(irArea.queries.map(q => [q.name, q.params.map(p => [p.name, serializeSemType(p.type)])])),
    queryResultTypes: Object.fromEntries(irArea.queries.map(q => [q.name, serializeSemType(q.returnType)])),
    witnesses: witnesses.filter(w => w.trace.area === area.areaName).map(w => ({ path: w.path, trace: serializeIrValue(w.trace) })),
    stateMeta: buildPythonStateMeta(program),
  };

  const pyBin = pythonBinOverride ?? resolvePythonTargetConfig(config).python;
  const res = runPythonJson<typeof payload, PyRunnerResponse>(
    workspaceRoot,
    `${PY_RUNNER_CORE_SCRIPT}\n${PY_RUNNER_EXTERNS_SCRIPT}\n${PY_RUNNER_HELPERS_SCRIPT}\n${PY_RUNNER_WITNESS_SCRIPT}\n${PY_RUNNER_ADAPTER_SCRIPT}\n${PY_RUNNER_CONCURRENCY_HELPERS_SCRIPT}\n${PY_RUNNER_EXTRA_SCRIPT}\n${PY_RUNNER_CONCURRENCY_SCRIPT}`,
    payload,
    120_000,
    pyBin,
    progress === true,
  );
  if (!res.ok) return { diagnostics: [], crashes: [res.error], testsRun: 0, resolvedW411Examples: [] };

  const diagnostics = (res.data.diagnostics ?? []).map(d => {
    const rawSpan = makeSpan(toPos(d.span?.start), toPos(d.span?.end));
    const lawMatch = /(?:Conditional law|initial law|Adapter '[^']+' law) '([^']+)'/.exec(d.message);
    const matchedLawName = lawMatch?.[1];
    const matchedLawFile = matchedLawName !== undefined ? lawFiles[matchedLawName] : undefined;
    const diagSpan =
      matchedLawName !== undefined && matchedLawFile !== undefined && rawSpan.start.offset === area.header.span.start.offset
        ? (lawSpans[matchedLawName] ?? rawSpan)
        : rawSpan;
    const resolvedFile = (d.file && d.file !== area.file ? d.file : undefined) ?? matchedLawFile ?? (d.file || area.file);
    return makeDiagnostic(d.code as DiagnosticCode, resolvedFile, diagSpan, d.message, {
      ...(d.severity !== undefined ? { severity: d.severity } : {}),
      area: d.area ?? area.areaName,
      ...(d.because !== undefined ? { because: d.because } : {}),
      ...(d.hint !== undefined ? { hint: d.hint } : {}),
    });
  });

  attachPythonFailureWitnesses({
    failedWitnesses: res.data.failedWitnesses,
    diagnostics,
    outGenDir,
    workspaceRoot,
    areaName: area.areaName,
  });

  attachPythonVacuousDiagnostics({ vacuousLaws: res.data.vacuousLaws, diagnostics, area, program, workspaceRoot });

  return {
    diagnostics,
    crashes: res.data.crashes ?? [],
    testsRun: res.data.testsRun ?? 0,
    resolvedW411Examples: res.data.resolvedW411Examples ?? [],
    actionsRun: res.data.actionsRun ?? 0,
    queriesRun: res.data.queriesRun ?? 0,
    statesEvaluated: res.data.statesEvaluated ?? 0,
    concurrencyTrials: res.data.concurrencyTrials ?? 0,
    ...(res.data.failedWitnesses !== undefined ? { failedWitnesses: res.data.failedWitnesses } : {}),
    ...(res.data.vacuousLaws !== undefined ? { vacuousLaws: res.data.vacuousLaws } : {}),
    ...(res.data.lawHits !== undefined ? { lawHits: res.data.lawHits } : {}),
    ...(res.data.codeCoverageFiles !== undefined ? { codeCoverageFiles: res.data.codeCoverageFiles } : {}),
  };
}
