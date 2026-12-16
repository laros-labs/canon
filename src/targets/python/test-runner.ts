import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CanonConfig } from '../../core/config.ts';
import { extractRawCodecOpts, mergeCodecOptions, parseAstCodecOpts, type CodecOptions } from '../../core/config-codec.ts';
import { makeDiagnostic, makeSpan, type Diagnostic, type DiagnosticCode, type Position, type Span } from '../../core/diagnostics.ts';
import { fileForSpan, type AreaEnv, type ProgramEnv } from '../../core/env.ts';
import type { CanonValue } from '../../core/eval/values.ts';
import { needsBoxedOption } from '../../core/ir/canonical.ts';
import { getOrLowerArea } from '../../core/ir/lower.ts';
import { irExprUsesTemporalOrStateRefs } from '../../core/ir/temporal.ts';
import type { IrExampleStmt, IrPreEffect } from '../../core/ir/types.ts';
import { exampleUsesExternalBindsFnForTarget } from '../../core/runtime/example-external.ts';
import { verifyExamples } from '../../core/runtime/examples.ts';
import type { WitnessFileInput } from '../../core/runtime/witness-replay.ts';
import { clauseMatchesTarget } from '../../core/target.ts';
import { unwrapType, type SemType } from '../../core/types.ts';
import { pyIdent, pyModuleName } from './codegen/context.ts';
import { resolvePythonTargetConfig, runPythonJson } from './py-exec.ts';
import { PY_RUNNER_ADAPTER_SCRIPT } from './py-runner-adapter.ts';
import { PY_RUNNER_CONCURRENCY_HELPERS_SCRIPT } from './py-runner-concurrency-helpers.ts';
import { PY_RUNNER_CONCURRENCY_SCRIPT } from './py-runner-concurrency.ts';
import { PY_RUNNER_CORE_SCRIPT } from './py-runner-core.ts';
import { PY_RUNNER_EXTRA_SCRIPT } from './py-runner-extra.ts';
import { PY_RUNNER_WITNESS_SCRIPT } from './py-runner-witness.ts';
import { attachPythonFailureWitnesses, type RawPyFailedWitness } from './py-witness-out.ts';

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
}

function serializeSemType(t: SemType, seen: Set<SemType> = new Set()): Record<string, unknown> {
  if (seen.has(t)) {
    const n = t as { readonly area?: string; readonly name?: string };
    return { kind: 'ref', ...(n.area !== undefined ? { area: n.area } : {}), ...(n.name !== undefined ? { name: n.name } : {}) };
  }
  if (t.kind === 'refined_alias') {
    const next = new Set(seen);
    next.add(t);
    return {
      kind: 'refined_alias',
      area: t.area,
      name: t.name,
      pyName: pyIdent(t.name),
      base: serializeSemType(t.base, next),
    };
  }
  const u = unwrapType(t);
  const pyName = 'name' in u && typeof u.name === 'string' ? pyIdent(u.name) : undefined;
  const next = new Set(seen);
  next.add(t);
  next.add(u);
  const mapObj = (entries: Iterable<[string, SemType]>): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of entries) out[k] = serializeSemType(v, next);
    return out;
  };
  switch (u.kind) {
    case 'tuple': return { kind: 'tuple', elems: u.elems.map((e) => serializeSemType(e, next)) };
    case 'option': return { kind: 'option', elem: serializeSemType(u.elem, next), boxed: needsBoxedOption(u.elem) };
    case 'result': return { kind: 'result', ok: serializeSemType(u.ok, next), err: serializeSemType(u.err, next) };
    case 'list': return { kind: 'list', elem: serializeSemType(u.elem, next), ...(u.lenBounds !== undefined ? { lenBounds: u.lenBounds } : {}) };
    case 'set': return { kind: 'set', elem: serializeSemType(u.elem, next) };
    case 'map': return { kind: 'map', key: serializeSemType(u.key, next), value: serializeSemType(u.value, next) };
    case 'record': return { kind: 'record', ...(u.area !== undefined ? { area: u.area } : {}), ...(u.name !== undefined ? { name: u.name, pyName } : {}), fields: mapObj(u.fields) };
    case 'atom': return { kind: 'atom', area: u.area, name: u.name, fields: mapObj(u.fields) };
    case 'entity': return { kind: 'entity', area: u.area, name: u.name, fields: mapObj([...u.fields].map(([k, f]) => [k, f.type])) };
    case 'enum': case 'subset': case 'lattice':
      return { kind: u.kind, area: u.area, name: u.name, ...(pyName !== undefined ? { pyName } : {}), members: [...u.members] };
    case 'union': {
      const variants: Record<string, unknown[]> = {};
      for (const [vn, ats] of u.variants) variants[vn] = ats.map((at) => serializeSemType(at, next));
      return { kind: 'union', ...(u.area !== undefined ? { area: u.area } : {}), name: u.name, ...(pyName !== undefined ? { pyName } : {}), variants };
    }
    default: return { ...u, ...(pyName !== undefined ? { pyName } : {}) } as Record<string, unknown>;
  }
}

function serializeIrValue(val: unknown): unknown {
  if (typeof val === 'bigint') return { $int: val.toString() };
  if (val === null || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map(serializeIrValue);
  if (val instanceof Map) return Object.fromEntries([...val].map(([k, v]) => [String(k), serializeIrValue(v)]));
  if (val instanceof Set) return [...val].map(serializeIrValue);
  const rec = val as Record<string, unknown>;
  if (typeof rec['kind'] === 'string' && (rec['fields'] instanceof Map || rec['variants'] instanceof Map)) {
    return serializeSemType(val as SemType);
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    if ((k === 'type' || k === 'declaredType') && v !== null && typeof v === 'object' && 'kind' in v) out[k] = serializeSemType(v as SemType);
    else if (v !== undefined) out[k] = serializeIrValue(v);
  }
  return out;
}

function canonValToJson(v: CanonValue): unknown {
  switch (v.kind) {
    case 'unit': return null;
    case 'bool': case 'string': return v.value;
    case 'int': return Number(v.value);
    case 'timestamp': case 'duration': return Number(v.ticks);
    case 'enum': case 'lattice': return v.member;
    case 'handle': return `${v.entityKind}#${v.id}`;
    case 'opaque_val': return v.id;
    case 'opaque': return v.typeLabel;
    case 'option': return v.value === null ? null : canonValToJson(v.value);
    case 'result': return { ok: v.ok, value: canonValToJson(v.value) };
    case 'set': case 'list': case 'tuple': return v.elements.map(canonValToJson);
    case 'map': return v.entries.map((e) => [canonValToJson(e.key), canonValToJson(e.value)]);
    case 'record': return Object.fromEntries(v.fields.map((f) => [f.name, canonValToJson(f.value)]));
    case 'union': return { kind: v.variant, args: v.args.map(canonValToJson) };
  }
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
  readonly witnesses?: readonly WitnessFileInput[];
  readonly reproMode?: 'witness-only' | 'binds-example-only';
  readonly onlyExampleName?: string;
  readonly onlySchemaNames?: readonly string[];
  readonly customWireSamplesBySchema?: Readonly<Record<string, readonly unknown[]>>;
  readonly pythonBinOverride?: string;
  readonly adapterClauseOverrideArea?: AreaEnv;
  readonly extraSchemaClauses?: readonly { readonly ownerArea: AreaEnv; readonly clause: Extract<AreaEnv['header']['clauses'][number], { kind: 'binds_schema' }> }[];
}): Promise<PythonAreaTestSummary> {
  const {
    area, program, config, workspaceRoot, outGenDir, oracleCode, oracleFileName,
    selectedAdapterIds, cliRuns, cliSeed, draft, concurrency, witnesses = [],
    reproMode, onlyExampleName, onlySchemaNames, customWireSamplesBySchema,
    pythonBinOverride, adapterClauseOverrideArea, extraSchemaClauses,
  } = params;

  mkdirSync(outGenDir, { recursive: true });
  writeFileSync(join(outGenDir, oracleFileName), oracleCode, 'utf8');

  const irArea = getOrLowerArea(area, program);
  let areaCodec: CodecOptions = config.codec;
  const schemas: unknown[] = [];
  const bindsFns: unknown[] = [];
  const adapters: unknown[] = [];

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
        targetName, targetArea: targetArea.areaName, specFile: area.file, targetPyName: pyIdent(targetName), semType: serializeSemType(tEntry.semType),
        modulePath: clause.endpoint.module.value, exportName: clause.endpoint.exportName.name,
        span: clause.span, codec: parseAstCodecOpts(extractRawCodecOpts(clause)),
        ...(customWireSamples !== undefined ? { customWireSamples } : {}),
      });
    } else if (clause.kind === 'binds_fn') {
      if (!clauseMatchesTarget(clause.forTarget?.name, 'python')) continue;
      const fnEntry = area.callables.get(clause.name.name);
      if (fnEntry?.kind !== 'binds_fn') continue;
      bindsFns.push({
        name: fnEntry.name, pyName: pyIdent(fnEntry.name),
        paramTypes: fnEntry.params.map((p) => serializeSemType(p.type)),
        returnType: serializeSemType(fnEntry.returnType),
        modulePath: clause.endpoint.module.value, exportName: clause.endpoint.exportName.name,
        span: clause.span, codec: parseAstCodecOpts(extractRawCodecOpts(clause)),
      });
    } else if (clause.kind === 'binds_adapter' && adapterClauseOverrideArea === undefined) {
      if (!clauseMatchesTarget(clause.forTarget?.name, 'python')) continue;
      const adName = clause.name.name;
      if (selectedAdapterIds !== undefined && !selectedAdapterIds.includes(adName)) continue;
      adapters.push({ name: adName, modulePath: clause.endpoint.module.value, exportName: clause.endpoint.exportName.name, span: clause.span, specFile: area.file });
    }
  }

  if (adapterClauseOverrideArea !== undefined) {
    for (const clause of adapterClauseOverrideArea.header.clauses) {
      if (clause.kind !== 'binds_adapter') continue;
      if (!clauseMatchesTarget(clause.forTarget?.name, 'python')) continue;
      const adName = clause.name.name;
      if (selectedAdapterIds !== undefined && !selectedAdapterIds.includes(adName)) continue;
      adapters.push({ name: adName, modulePath: clause.endpoint.module.value, exportName: clause.endpoint.exportName.name, span: clause.span, specFile: adapterClauseOverrideArea.file });
    }
  }

  if (extraSchemaClauses !== undefined) {
    for (const extra of extraSchemaClauses) {
      if (!clauseMatchesTarget(extra.clause.forTarget?.name, 'python')) continue;
      const targetName = extra.clause.target.name.name;
      if (onlySchemaNames !== undefined && !onlySchemaNames.includes(targetName)) continue;
      const tArea = extra.clause.target.area !== undefined ? (program.areas.get(extra.clause.target.area.name) ?? extra.ownerArea) : extra.ownerArea;
      const tEntry = tArea.types.get(targetName) ?? extra.ownerArea.types.get(targetName);
      if (tEntry === undefined) continue;
      const customWireSamples = customWireSamplesBySchema?.[targetName];
      schemas.push({
        targetName, targetArea: tArea.areaName, specFile: extra.ownerArea.file, targetPyName: pyIdent(targetName), semType: serializeSemType(tEntry.semType),
        modulePath: extra.clause.endpoint.module.value, exportName: extra.clause.endpoint.exportName.name,
        span: extra.clause.span, codec: parseAstCodecOpts(extractRawCodecOpts(extra.clause)),
        ...(customWireSamples !== undefined ? { customWireSamples } : {}),
      });
    }
  }

  const externalExamples = irArea.examples
    .filter((ex) => (onlyExampleName !== undefined ? ex.name === onlyExampleName : exampleUsesExternalBindsFnForTarget(ex, irArea, program, 'python')))
    .map((ex) => ({
      name: ex.name, specFile: fileForSpan(area, ex.span), span: ex.span, givens: ex.givens.map(serializeIrValue),
      stmts: ex.stmts.map((st: IrExampleStmt) => {
        if (st.kind !== 'step') return serializeIrValue(st);
        const owner = st.actionArea !== undefined ? (program.areas.get(st.actionArea) ?? area) : area;
        const cEntry = owner.callables.get(st.actionName) ?? area.callables.get(st.actionName) ?? area.importedCallables.get(st.actionName);
        const paramNames = cEntry !== undefined && 'params' in cEntry ? cEntry.params.map((p) => p.name) : [];
        return { ...(serializeIrValue(st) as Record<string, unknown>), paramNames };
      }),
    }));

  const seedInfo = reproMode !== undefined ? undefined : verifyExamples(area, program, [], undefined, draft ? { draft: true } : undefined);
  const exampleTraces = (seedInfo?.exampleActionTraces ?? []).map((tr) =>
    tr.map((step) => {
      const act = irArea.actions.find((a) => a.name === step.action);
      const args = Object.fromEntries(step.argVals.map((av, idx) => [act?.params[idx]?.name ?? `arg${idx}`, canonValToJson(av)]));
      return { action: step.action, args };
    }),
  );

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
    workspaceRoot, outGenDir,
    oracleModuleName: oracleFileName.endsWith('.py') ? oracleFileName.slice(0, -3) : pyModuleName(area.areaName),
    areaName: area.areaName, specFile: adapterClauseOverrideArea?.file ?? area.file, areaSpan: area.header.span,
    draft: Boolean(draft), codec: areaCodec,
    ...(reproMode !== undefined ? { reproMode } : {}),
    verification: {
      fc_runs: cliRuns ?? config.verification.fc_runs,
      fc_seed: cliSeed ?? config.verification.fc_seed ?? 42,
      fc_max_steps: config.verification.fc_max_steps,
      ...(cliRuns !== undefined ? { cli_runs: cliRuns } : {}),
      ...(cliSeed !== undefined ? { cli_seed: cliSeed } : {}),
      concurrency: Boolean(concurrency),
      adapters: config.verification.adapters,
    },
    schemas, bindsFns, adapters, externalExamples, exampleTraces,
    lawSpans, lawFiles,
    hasUnboundReachableLaws: irArea.laws.some((l) => l.mode === 'reachable' && l.adapters.length === 0) || irArea.invariants.length > 0,
    anyLawsMeta: irArea.laws.filter((l) => l.mode === 'any').map((l) => ({
      name: l.name,
      adapters: [...l.adapters],
      hasStepQuantifier: l.hasStepQuantifier,
      needsProject: !l.hasStepQuantifier || irExprUsesTemporalOrStateRefs(l.where) || irExprUsesTemporalOrStateRefs(l.body),
      hasQueryStep: l.quantifiers.some((q) => q.kind === 'step' && q.targets?.some((t) => t.kind === 'query') === true),
    })),
    actionArgTypes: Object.fromEntries(irArea.actions.map((a) => [a.name, a.params.map((p) => [p.name, serializeSemType(p.type)])])),
    actionWitnessTypes: Object.fromEntries(irArea.actions.map((a) => [
      a.name,
      Object.fromEntries(a.preEffects.filter((pe): pe is Extract<IrPreEffect, { kind: 'choose' }> => pe.kind === 'choose').map((pe) => [pe.binderName, serializeSemType(pe.itemType)])),
    ])),
    actionResultTypes: Object.fromEntries(irArea.actions.map((a) => [
      a.name, serializeSemType(a.errorType.kind !== 'never' ? { kind: 'result', ok: a.returnType, err: a.errorType } : a.returnType),
    ])),
    queryArgTypes: Object.fromEntries(irArea.queries.map((q) => [q.name, q.params.map((p) => [p.name, serializeSemType(p.type)])])),
    queryResultTypes: Object.fromEntries(irArea.queries.map((q) => [
      q.name, serializeSemType(q.returnType),
    ])),
    witnesses: witnesses.filter((w) => w.trace.area === area.areaName).map((w) => ({ path: w.path, trace: serializeIrValue(w.trace) })),
    stateMeta: Object.fromEntries(program.areaOrder.map((a) => {
      const entityTypes: Record<string, unknown> = {};
      const atomTypes: Record<string, unknown> = {};
      for (const [, te] of a.types) {
        if (te.area !== a.areaName) continue;
        if (te.semType.kind === 'entity') {
          entityTypes[te.name] = { pyName: pyIdent(te.name), fields: Object.fromEntries([...te.semType.fields].map(([fn, fi]) => [fn, serializeSemType(fi.type)])) };
        } else if (te.semType.kind === 'atom') {
          atomTypes[te.name] = { pyName: pyIdent(te.name), fields: Object.fromEntries([...te.semType.fields].map(([fn, ft]) => [fn, serializeSemType(ft)])) };
        }
      }
      const stateTypes = Object.fromEntries([...a.stateFields].map(([fn, sf]) => [fn, serializeSemType(sf.type)]));
      return [a.areaName, { entityTypes, atomTypes, stateTypes }];
    })),
  };

  const pyBin = pythonBinOverride ?? resolvePythonTargetConfig(config).python;
  const res = runPythonJson<typeof payload, PyRunnerResponse>(
    workspaceRoot,
    `${PY_RUNNER_CORE_SCRIPT}\n${PY_RUNNER_WITNESS_SCRIPT}\n${PY_RUNNER_ADAPTER_SCRIPT}\n${PY_RUNNER_CONCURRENCY_HELPERS_SCRIPT}\n${PY_RUNNER_EXTRA_SCRIPT}\n${PY_RUNNER_CONCURRENCY_SCRIPT}`,
    payload,
    120_000,
    pyBin,
  );
  if (!res.ok) return { diagnostics: [], crashes: [res.error], testsRun: 0, resolvedW411Examples: [] };

  const diagnostics = (res.data.diagnostics ?? []).map((d) => {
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

  return {
    diagnostics,
    crashes: res.data.crashes ?? [],
    testsRun: res.data.testsRun ?? 0,
    resolvedW411Examples: res.data.resolvedW411Examples ?? [],
    actionsRun: res.data.actionsRun ?? 0,
    queriesRun: res.data.queriesRun ?? 0,
    statesEvaluated: res.data.statesEvaluated ?? 0,
    concurrencyTrials: res.data.concurrencyTrials ?? 0,
  };
}
