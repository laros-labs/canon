import type { ExampleDecl, LawDecl, SpecFile } from '../ast.ts';
import { checkProgram } from '../checker.ts';
import type { CanonConfig } from '../config.ts';
import { makeDiagnostic, makeSpan, type Diagnostic } from '../diagnostics.ts';
import { fileForSpan, type AreaEnv, type CheckedFileInput, type ProgramEnv } from '../env.ts';
import { parseDecimalFixed, parseDecimalLiteral } from '../eval/decimal.ts';
import { evalIrExpr } from '../eval/ir-exec.ts';
import type { CanonValue } from '../eval/values.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import { unwrapTopImplies } from '../ir/temporal.ts';
import type { IrArea, IrLaw } from '../ir/types.ts';
import { visitIrExpr } from '../ir/visit.ts';
import { parse } from '../parser.ts';
import type { CoverageWitnessFile } from '../runtime/coverage-witness.ts';
import { exampleUsesExternalBindsFn, verifySingleExample } from '../runtime/examples.ts';
import { cloneRuntimeState, createRuntimeInitialState } from '../runtime/state.ts';
import { runRuntimeAction, stepRuntimeQuery } from '../runtime/step.ts';
import { makeStateReaderHooks, type RuntimeState } from '../runtime/types.ts';
import { deserializeCanonJsonValue } from '../runtime/witness-replay.ts';
import type { SourceFileInput } from '../target.ts';
import { unwrapType, type SemType } from '../types.ts';
import { buildCanonicalTraceFromExample } from './repro-trace.ts';
import type { ReproEntry, ReproExampleEntry, ReproLawWitnessEntry, TaskContractFile } from './types.ts';

export { buildCanonicalTraceFromExample };

function mergeMissingHeadUses(baseUses: SpecFile['uses'], headArea: AreaEnv, baseAreaNames: ReadonlySet<string>): SpecFile['uses'] {
  const existingPairs = new Set<string>();
  for (const bu of baseUses) for (const sym of bu.symbols) existingPairs.add(`${bu.area.name}::${sym.name}`);
  const mergedUses = [...baseUses];
  for (const hu of headArea.spec.uses) {
    if (!baseAreaNames.has(hu.area.name)) continue;
    const missing = hu.symbols.filter(s => !existingPairs.has(`${hu.area.name}::${s.name}`));
    if (missing.length === 0) continue;
    for (const s of missing) existingPairs.add(`${hu.area.name}::${s.name}`);
    mergedUses.push({ ...hu, symbols: missing, braced: hu.braced || missing.length > 1 });
  }
  return mergedUses;
}

/** Transplants a HEAD `ExampleDecl` and its missing cross-area `use` imports into parsed `baseSpecFiles`, isolating it from unrelated base examples. */
export function transplantHeadExampleIntoBase(
  entryArea: string,
  _exampleName: string,
  headArea: AreaEnv,
  headExampleAst: ExampleDecl,
  baseSpecFiles: readonly SourceFileInput[],
): {
  readonly transplanted: boolean;
  readonly targetFile?: string;
  readonly inputs: readonly CheckedFileInput[];
  readonly baseOnlyInputs: readonly CheckedFileInput[];
  readonly baseParseDiagnostics: readonly Diagnostic[];
} {
  const parsedList: { readonly file: string; readonly ast: SpecFile }[] = [];
  const baseAreaNames = new Set<string>();
  const baseParseDiagnostics: Diagnostic[] = [];
  for (const bf of baseSpecFiles) {
    const parsed = parse(bf.content, bf.path);
    baseParseDiagnostics.push(...parsed.diagnostics);
    if (parsed.ast === null) continue;
    parsedList.push({ file: bf.path, ast: parsed.ast });
    baseAreaNames.add(parsed.ast.area.name.name);
  }

  const inputs: CheckedFileInput[] = [];
  const baseOnlyInputs: CheckedFileInput[] = [];
  let transplanted = false;
  let targetFile: string | undefined;
  for (const item of parsedList) {
    const declsNoExamples = item.ast.decls.filter(d => d.kind !== 'ExampleDecl');
    baseOnlyInputs.push({ file: item.file, ast: { ...item.ast, decls: declsNoExamples } });
    if (item.ast.area.name.name === entryArea && !item.ast.area.isFragment) {
      transplanted = true;
      targetFile = item.file;
      const mergedUses = mergeMissingHeadUses(item.ast.uses, headArea, baseAreaNames);
      inputs.push({ file: item.file, ast: { ...item.ast, uses: mergedUses, decls: [...declsNoExamples, headExampleAst] } });
    } else {
      inputs.push({ file: item.file, ast: { ...item.ast, decls: declsNoExamples } });
    }
  }

  return { transplanted, ...(targetFile !== undefined ? { targetFile } : {}), inputs, baseOnlyInputs, baseParseDiagnostics };
}

export type EvaluatedBaseReproResult =
  | { readonly kind: 'baseline_error'; readonly diagnostic: Diagnostic }
  | { readonly kind: 'example_static_fail' }
  | {
      readonly kind: 'ready';
      readonly program: ProgramEnv;
      readonly area: AreaEnv;
      readonly irArea: ReturnType<typeof getOrLowerArea>;
      readonly irEx: ReturnType<typeof getOrLowerArea>['examples'][number];
    };

/** Evaluates isolated transplanted `entry` against `baseSpecFiles`, surfacing baseline parse/check failures as `E703`. */
export function evaluateTransplantedBaseRepro(params: {
  readonly entry: ReproExampleEntry;
  readonly headArea: AreaEnv;
  readonly headExampleAst: ExampleDecl;
  readonly baseSpecFiles: readonly SourceFileInput[];
  readonly baseSha: string;
  readonly taskFile: string;
  readonly draft?: boolean;
}): EvaluatedBaseReproResult {
  const { entry, headArea, headExampleAst, baseSpecFiles, baseSha, taskFile, draft } = params;
  const shortSha = baseSha.slice(0, 7);
  if (baseSpecFiles.length === 0) {
    return {
      kind: 'baseline_error',
      diagnostic: makeDiagnostic(
        'E703',
        taskFile,
        entry.span,
        `Baseline specs at "${shortSha}" are unavailable for repro ${entry.area}::"${entry.exampleName}".`,
        { area: entry.area },
      ),
    };
  }
  const tx = transplantHeadExampleIntoBase(entry.area, entry.exampleName, headArea, headExampleAst, baseSpecFiles);
  const parseErrs = tx.baseParseDiagnostics.filter(d => d.severity === 'error');
  if (parseErrs.length > 0) {
    return {
      kind: 'baseline_error',
      diagnostic: makeDiagnostic(
        'E703',
        taskFile,
        entry.span,
        `Baseline spec parse error at "${shortSha}" prevents evaluating repro ${entry.area}::"${entry.exampleName}": ${parseErrs.map(d => d.message).join('; ')}`,
        { area: entry.area },
      ),
    };
  }
  const baseOnly = checkProgram(tx.baseOnlyInputs, { draft });
  const baseStaticErrs = baseOnly.diagnostics.filter(d => d.severity === 'error' && !d.code.startsWith('E4'));
  if (baseStaticErrs.length > 0) {
    return {
      kind: 'baseline_error',
      diagnostic: makeDiagnostic(
        'E703',
        taskFile,
        entry.span,
        `Baseline spec check error at "${shortSha}" prevents evaluating repro ${entry.area}::"${entry.exampleName}": ${baseStaticErrs.map(d => d.message).join('; ')}`,
        { area: entry.area },
      ),
    };
  }
  if (!tx.transplanted) {
    return { kind: 'example_static_fail' };
  }
  const txChecked = checkProgram(tx.inputs, { draft });
  if (
    txChecked.diagnostics.some(
      d => d.severity === 'error' && !d.code.startsWith('E4') && (d.area === entry.area || d.file === tx.targetFile),
    )
  ) {
    return { kind: 'example_static_fail' };
  }
  const baseArea = txChecked.program.areas.get(entry.area);
  const baseIr = baseArea !== undefined ? getOrLowerArea(baseArea, txChecked.program) : undefined;
  const baseIrEx = baseIr?.examples.find(e => e.name === entry.exampleName);
  if (baseArea === undefined || baseIr === undefined || baseIrEx === undefined) {
    return { kind: 'example_static_fail' };
  }
  return { kind: 'ready', program: txChecked.program, area: baseArea, irArea: baseIr, irEx: baseIrEx };
}

/** Verifies all `repro { ... on spec }` entries in `contract` (`E707` / `E708`). */
export function verifySpecReproEntries(
  contract: TaskContractFile,
  headProgram: ProgramEnv,
  baseSpecFiles: readonly SourceFileInput[],
  _config?: CanonConfig,
  taskFile = '.canon/task.canon',
  options?: { readonly deferExternalBinds?: boolean; readonly draft?: boolean },
): readonly Diagnostic[] {
  const diags: Diagnostic[] = [];
  for (const entry of contract.repro) {
    if (entry.kind !== 'law' && entry.target.kind === 'spec') {
      runSingleSpecRepro(entry, headProgram, baseSpecFiles, taskFile, diags, options);
    }
  }
  return diags;
}

function runSingleSpecRepro(
  entry: ReproExampleEntry,
  headProgram: ProgramEnv,
  baseSpecFiles: readonly SourceFileInput[],
  taskFile: string,
  diags: Diagnostic[],
  options?: { readonly deferExternalBinds?: boolean; readonly draft?: boolean },
): void {
  const draft = options?.draft === true;
  const headArea = headProgram.areas.get(entry.area);
  const headExampleAst = headArea?.spec.decls.find((d): d is ExampleDecl => d.kind === 'ExampleDecl' && d.name.value === entry.exampleName);
  if (headArea === undefined || headExampleAst === undefined) {
    diags.push(
      makeDiagnostic('E703', taskFile, entry.span, `Repro example ${entry.area}::"${entry.exampleName}" not found in HEAD.`, {
        area: entry.area,
      }),
    );
    return;
  }

  const headExFile = fileForSpan(headArea, headExampleAst.span);
  const headIr = getOrLowerArea(headArea, headProgram);
  const headIrEx = headIr.examples.find(e => e.name === entry.exampleName);
  if (headIrEx === undefined) {
    diags.push(
      makeDiagnostic('E708', headExFile, headExampleAst.span, `Repro example "${entry.exampleName}" could not be lowered on HEAD.`, {
        area: entry.area,
      }),
    );
    return;
  }
  if (options?.deferExternalBinds === true && exampleUsesExternalBindsFn(headIrEx, headIr, headProgram)) {
    return;
  }

  const headExDiags: Diagnostic[] = [];
  const traceRes = verifySingleExample(headIrEx, headIr, headArea, headProgram, headExDiags, undefined, { draft });
  if (traceRes.skippedW411) {
    diags.push(
      makeDiagnostic(
        'E708',
        headExFile,
        headExampleAst.span,
        `Repro example ${entry.area}::"${entry.exampleName}" calls external "binds fn" and cannot be verified in pure spec-only mode.`,
        { area: entry.area },
      ),
    );
    return;
  }
  if (!traceRes.ok || headExDiags.some(d => d.severity === 'error')) {
    const detail = headExDiags.map(d => d.message).join('; ') || 'example failed';
    diags.push(
      makeDiagnostic(
        'E708',
        headExFile,
        headExampleAst.span,
        `Repro example ${entry.area}::"${entry.exampleName}" fails on HEAD: ${detail}`,
        { area: entry.area },
      ),
    );
    return;
  }

  const shortSha = 'base';
  const baseEval = evaluateTransplantedBaseRepro({ entry, headArea, headExampleAst, baseSpecFiles, baseSha: shortSha, taskFile, draft });
  if (baseEval.kind === 'baseline_error') {
    diags.push(baseEval.diagnostic);
    return;
  }
  let baseFailed = baseEval.kind === 'example_static_fail';
  if (baseEval.kind === 'ready') {
    const baseExDiags: Diagnostic[] = [];
    const baseTrace = verifySingleExample(baseEval.irEx, baseEval.irArea, baseEval.area, baseEval.program, baseExDiags, undefined, {
      draft,
    });
    baseFailed = !baseTrace.ok || baseExDiags.some(d => d.severity === 'error');
  }
  if (!baseFailed) {
    diags.push(
      makeDiagnostic(
        'E707',
        taskFile,
        entry.span,
        `Repro example ${entry.area}::"${entry.exampleName}" already passes on base (expected failure on base, pass on HEAD).`,
        { area: entry.area },
      ),
    );
  }
}

export type EvaluatedLawWitnessReproResult =
  | { readonly kind: 'baseline_error'; readonly diagnostic: Diagnostic }
  | { readonly kind: 'head_error'; readonly diagnostic: Diagnostic }
  | { readonly kind: 'already_passes_on_base'; readonly diagnostic: Diagnostic }
  | { readonly kind: 'ready'; readonly baseFailed: true; readonly headPassed: true; readonly reason: string };

const TEMPORAL_BUILTIN_NAMES = new Set(['next', 'once', 'historically', 'unchanged']);

function lawHasTemporalOps(irLaw: IrLaw): boolean {
  let found = false;
  const check = (expr: IrLaw['body']): void => {
    if (found) return;
    visitIrExpr(expr, node => {
      if (found) return false;
      if (
        node.kind === 'unchanged_all' ||
        (node.kind === 'builtin' && TEMPORAL_BUILTIN_NAMES.has(node.name)) ||
        (node.kind === 'call' && node.target.kind === 'builtin' && TEMPORAL_BUILTIN_NAMES.has(node.target.name))
      ) {
        found = true;
        return false;
      }
    });
  };
  if (irLaw.where !== undefined) check(irLaw.where);
  check(irLaw.body);
  return found;
}

function reviveWitnessValueForType(raw: unknown, semType: SemType, area: AreaEnv): CanonValue {
  const val = deserializeCanonJsonValue(raw);
  const u = unwrapType(semType);
  if (u.kind === 'option') {
    if (val === null || val === undefined) return { kind: 'option', value: null };
    return { kind: 'option', value: reviveWitnessValueForType(val, u.elem, area) };
  }
  if (val === null || val === undefined) return { kind: 'unit' };
  if (typeof val === 'boolean') return { kind: 'bool', value: val };
  if (typeof val === 'bigint') return { kind: 'int', value: val };
  if (typeof val === 'number' && Number.isInteger(val)) return { kind: 'int', value: BigInt(val) };
  if (typeof val === 'string') {
    if (u.kind === 'decimal') return parseDecimalFixed(val, u.precision, u.scale);
    if (u.kind === 'enum') return { kind: 'enum', area: u.area, name: u.name, member: val, ordinal: Math.max(0, u.members.indexOf(val)) };
    if (u.kind === 'lattice') return { kind: 'lattice', area: u.area, name: u.name, member: val, ordinal: Math.max(0, u.members.indexOf(val)) };
    if (u.kind === 'entity') {
      const m = /^([^#]+)#(\d+)$/.exec(val);
      return { kind: 'handle', entityKind: m ? m[1]! : u.name, id: m ? Number(m[2]!) : 0 };
    }
    if (u.kind === 'atom') return { kind: 'opaque_val', area: u.area, typeName: u.name, id: val };
    if (u.kind === 'union') {
      const vIdx = [...u.variants.keys()].indexOf(val);
      return { kind: 'union', typeName: u.name, variant: val, ordinal: Math.max(0, vIdx), args: [] };
    }
    return { kind: 'string', value: val };
  }
  if (Array.isArray(val)) {
    const elemType: SemType = u.kind === 'list' || u.kind === 'set' ? u.elem : { kind: 'unit' };
    const elems = val.map((item, idx) => reviveWitnessValueForType(item, u.kind === 'tuple' ? (u.elems[idx] ?? { kind: 'unit' }) : elemType, area));
    return u.kind === 'set' ? { kind: 'set', elements: elems } : u.kind === 'tuple' ? { kind: 'tuple', elements: elems } : { kind: 'list', elements: elems };
  }
  if (typeof val === 'object') {
    const rec = val as Record<string, unknown>;
    if (u.kind === 'decimal' && typeof rec['$decimal'] === 'string') return parseDecimalLiteral(rec['$decimal']);
    if (u.kind === 'result' && typeof rec['ok'] === 'boolean') {
      return { kind: 'result', ok: rec['ok'], value: reviveWitnessValueForType(rec['value'], rec['ok'] ? u.ok : u.err, area) };
    }
    if (u.kind === 'map') {
      const entries = Object.entries(rec).map(([k, v]) => ({
        key: reviveWitnessValueForType(k, u.key, area),
        value: reviveWitnessValueForType(v, u.value, area),
      }));
      return { kind: 'map', entries };
    }
    if (u.kind === 'union') {
      const vName = typeof rec['variant'] === 'string' ? rec['variant'] : typeof rec['tag'] === 'string' ? rec['tag'] : typeof rec['kind'] === 'string' ? rec['kind'] : '';
      const vIdx = [...u.variants.keys()].indexOf(vName);
      const payloads = u.variants.get(vName) ?? [];
      const rawArgs = Array.isArray(rec['args']) ? rec['args'] : [];
      const args = payloads.map((pt, i) => reviveWitnessValueForType(rawArgs[i], pt, area));
      return { kind: 'union', typeName: u.name, variant: vName, ordinal: Math.max(0, vIdx), args };
    }
    if (u.kind === 'record') {
      return { kind: 'record', typeName: u.name, fields: [...u.fields.entries()].map(([fn, ft]) => ({ name: fn, value: reviveWitnessValueForType(rec[fn], ft, area) })) };
    }
    return { kind: 'record', fields: Object.entries(rec).map(([fn, fv]) => ({ name: fn, value: reviveWitnessValueForType(fv, { kind: 'unit' }, area) })) };
  }
  return { kind: 'unit' };
}

function hydratePools(
  target: Map<string, { live: Map<number, Map<string, CanonValue>>; nextId: number }>,
  rawPools: Readonly<Record<string, Readonly<Record<string, unknown>>>> | undefined,
  area: AreaEnv,
  getFieldType: (kind: string, fn: string) => SemType,
  nextIds?: Readonly<Record<string, number>>,
): void {
  for (const [kind, rows] of Object.entries(rawPools ?? {})) {
    const pool = target.get(kind) ?? { live: new Map<number, Map<string, CanonValue>>(), nextId: 1 };
    target.set(kind, pool);
    for (const [handle, row] of Object.entries(rows)) {
      const id = Number(handle.slice(handle.lastIndexOf('#') + 1));
      if (!Number.isInteger(id)) continue;
      const fMap = new Map<string, CanonValue>();
      if (row !== null && typeof row === 'object' && !Array.isArray(row)) {
        for (const [fn, fv] of Object.entries(row as Record<string, unknown>)) fMap.set(fn, reviveWitnessValueForType(fv, getFieldType(kind, fn), area));
      }
      pool.live.set(id, fMap);
      if (id >= pool.nextId) pool.nextId = id + 1;
    }
  }
  for (const [kind, n] of Object.entries(nextIds ?? {})) {
    const pool = target.get(kind);
    if (pool !== undefined && Number.isInteger(n) && n > pool.nextId) pool.nextId = n;
  }
}

function evalLawWithWitness(
  irLaw: IrLaw,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  witness: CoverageWitnessFile,
): { readonly ok: boolean; readonly unsupported?: boolean; readonly guardHit: boolean; readonly message?: string } {
  if (irLaw.hasStepQuantifier || irLaw.quantifiers.some(q => q.kind === 'step')) {
    return { ok: false, unsupported: true, guardHit: false, message: `Step-quantified law "${irLaw.name}" cannot be evaluated by law witness repro.` };
  }
  if (lawHasTemporalOps(irLaw)) {
    return { ok: false, unsupported: true, guardHit: false, message: `Temporal law "${irLaw.name}" cannot be evaluated by law witness repro.` };
  }
  const env = new Map<string, CanonValue>();
  const varSpecs: { readonly name: string; readonly type: SemType }[] = [];
  for (const q of irLaw.quantifiers) {
    if (q.kind === 'vars') for (const vn of q.names) varSpecs.push({ name: vn, type: q.varType });
  }
  if (varSpecs.length > 0 && witness.pureArgs === undefined) {
    return { ok: false, guardHit: false, message: `Law "${irLaw.name}" expects ${varSpecs.length} pureArgs, but witness provides none.` };
  }

  let runtimeState: RuntimeState | undefined;
  if (witness.trace !== undefined) {
    const init = createRuntimeInitialState(area, program);
    if ('error' in init) return { ok: false, guardHit: false, message: init.error.message };
    runtimeState = cloneRuntimeState(init.state, true, true);
    if (witness.trace.initialState?.state !== undefined) {
      for (const [fn, rawVal] of Object.entries(witness.trace.initialState.state)) {
        const sf = area.stateFields.get(fn);
        if (sf !== undefined) runtimeState.state.set(fn, reviveWitnessValueForType(rawVal, sf.type, area));
      }
    }
    const entityFieldType = (kind: string, fn: string): SemType => {
      const t = area.types.get(kind)?.semType;
      return t?.kind === 'entity' ? (t.fields.get(fn)?.type ?? { kind: 'unit' }) : { kind: 'unit' };
    };
    const atomFieldType = (kind: string, fn: string): SemType => {
      const t = area.types.get(kind)?.semType;
      return t?.kind === 'atom' ? (t.fields.get(fn) ?? { kind: 'unit' }) : { kind: 'unit' };
    };
    hydratePools(runtimeState.entities, witness.trace.initialState?.entities, area, entityFieldType, witness.trace.initialState?.nextEntityIds);
    if (runtimeState.atomFields !== undefined && witness.trace.atomFields !== undefined) {
      for (const [kind, rows] of Object.entries(witness.trace.atomFields)) {
        const pool = runtimeState.atomFields.get(kind) ?? new Map<number, ReadonlyMap<string, CanonValue>>();
        runtimeState.atomFields.set(kind, pool);
        for (const [handle, row] of Object.entries(rows)) {
          const id = Number(handle.slice(handle.lastIndexOf('#') + 1));
          if (!Number.isInteger(id) || row === null || typeof row !== 'object' || Array.isArray(row)) continue;
          pool.set(id, new Map(Object.entries(row as Record<string, unknown>).map(([fn, fv]) => [fn, reviveWitnessValueForType(fv, atomFieldType(kind, fn), area)])));
        }
      }
    }

    for (const step of witness.trace.steps) {
      const revArgsObj = (deserializeCanonJsonValue(step.args ?? {}) ?? {}) as Record<string, unknown>;
      if (step.kind === 'query' || step.query !== undefined) {
        const qName = step.query ?? step.action ?? '';
        const qEntry = area.callables.get(qName);
        if (qEntry === undefined || qEntry.kind !== 'query') return { ok: false, guardHit: false, message: `Unknown query "${qName}" in witness trace.` };
        const res = stepRuntimeQuery(qEntry, qEntry.params.map(p => reviveWitnessValueForType(revArgsObj[p.name], p.type, area)), runtimeState, area, program);
        if (res.status !== 'ok') return { ok: false, guardHit: false, message: `Query "${qName}" failed: ${res.status}` };
        continue;
      }
      const actName = step.action ?? '';
      const actEntry = area.callables.get(actName);
      if (actEntry === undefined || actEntry.kind !== 'action') return { ok: false, guardHit: false, message: `Unknown action "${actName}" in witness trace.` };
      const res = runRuntimeAction(actEntry, actEntry.params.map(p => reviveWitnessValueForType(revArgsObj[p.name], p.type, area)), runtimeState, area, program);
      if (res.status !== 'ok') return { ok: false, guardHit: false, message: `Action "${actName}" failed: ${res.status}` };
      runtimeState = res.nextState;
    }
  }

  if (witness.pureArgs !== undefined) {
    if (witness.pureArgs.length < varSpecs.length) {
      return { ok: false, guardHit: false, message: `Expected ${varSpecs.length} pureArgs, got ${witness.pureArgs.length}.` };
    }
    for (let i = 0; i < varSpecs.length; i++) env.set(varSpecs[i]!.name, reviveWitnessValueForType(witness.pureArgs[i], varSpecs[i]!.type, area));
  }

  const hooks = runtimeState !== undefined ? makeStateReaderHooks(runtimeState, area) : undefined;
  const evalExpr = (expr: IrLaw['body']): CanonValue => evalIrExpr(expr, env, irArea, area, program, undefined, 0, hooks, { kind: 'bool' });
  try {
    if (irLaw.where !== undefined) {
      const wVal = evalExpr(irLaw.where);
      if (wVal.kind !== 'bool' || !wVal.value) return { ok: true, guardHit: false };
    }
    const topImp = unwrapTopImplies(irLaw.body);
    if (topImp !== null) {
      const antVal = evalExpr(topImp.antecedent);
      if (antVal.kind !== 'bool' || !antVal.value) return { ok: true, guardHit: false };
      const consVal = evalExpr(topImp.consequent);
      return consVal.kind === 'bool' && consVal.value
        ? { ok: true, guardHit: true }
        : { ok: false, guardHit: true, message: `Law "${irLaw.name}" consequent evaluated to false.` };
    }
    const bodyVal = evalExpr(irLaw.body);
    return bodyVal.kind === 'bool' && bodyVal.value
      ? { ok: true, guardHit: true }
      : { ok: false, guardHit: true, message: `Law "${irLaw.name}" evaluated to false.` };
  } catch (err) {
    return { ok: false, guardHit: true, message: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Evaluates a `repro { law area::law_name witness "..." on spec|binds|adapter(...) }` entry
 * by checking `witness` (pure args or trace) against HEAD and `baseSpecFiles`, requiring
 * the witness to pass on HEAD and fail on base without needing an authored `example`.
 */
export function evaluateTransplantedLawWitnessRepro(params: {
  readonly entry: ReproLawWitnessEntry;
  readonly witness: CoverageWitnessFile;
  readonly headProgram: ProgramEnv;
  readonly baseSpecFiles: readonly SourceFileInput[];
  readonly baseSha: string;
  readonly taskFile: string;
  readonly draft?: boolean;
}): EvaluatedLawWitnessReproResult {
  const { entry, witness, headProgram, baseSpecFiles, baseSha, taskFile, draft } = params;
  const shortSha = baseSha.slice(0, 7);
  const errDiag = (kind: 'baseline_error' | 'head_error' | 'already_passes_on_base', code: 'E703' | 'E707' | 'E708', msg: string) => ({
    kind,
    diagnostic: makeDiagnostic(code, taskFile, entry.span, msg, { area: entry.area }),
  });

  if (witness.area !== entry.area || witness.law !== entry.lawName) {
    return errDiag('head_error', 'E703', `Repro witness "${entry.witnessPath}" targets ${witness.area}::${witness.law}, not ${entry.area}::${entry.lawName}.`);
  }
  if (witness.pureArgs === undefined && witness.trace === undefined) {
    return errDiag('head_error', 'E703', `Repro witness "${entry.witnessPath}" for ${entry.area}::${entry.lawName} contains neither pureArgs nor trace.`);
  }
  const headArea = headProgram.areas.get(entry.area);
  const headIr = headArea !== undefined ? getOrLowerArea(headArea, headProgram) : undefined;
  const headLaw = headIr?.laws.find(l => l.name === entry.lawName);
  const headLawAst = headArea?.spec.decls.find((d): d is LawDecl => d.kind === 'LawDecl' && d.name.name === entry.lawName);
  if (headArea === undefined || headIr === undefined || headLaw === undefined || headLawAst === undefined) {
    return errDiag('head_error', 'E703', `Repro law ${entry.area}::${entry.lawName} not found in HEAD.`);
  }
  const headRes = evalLawWithWitness(headLaw, headIr, headArea, headProgram, witness);
  if (!headRes.ok) {
    return errDiag('head_error', headRes.unsupported ? 'E703' : 'E708', `Repro witness "${entry.witnessPath}" fails law ${entry.area}::${entry.lawName} on HEAD: ${headRes.message ?? 'law failed'}`);
  }
  if (witness.kind === 'coverage' && !headRes.guardHit) {
    return errDiag('head_error', 'E708', `Repro coverage witness "${entry.witnessPath}" does not hit the guard of ${entry.area}::${entry.lawName} on HEAD.`);
  }
  if (baseSpecFiles.length === 0) {
    return errDiag('baseline_error', 'E703', `Baseline specs at "${shortSha}" are unavailable for law repro ${entry.area}::${entry.lawName}.`);
  }

  const parsedList: { readonly file: string; readonly ast: SpecFile }[] = [];
  const baseAreaNames = new Set<string>();
  const parseErrs: Diagnostic[] = [];
  for (const bf of baseSpecFiles) {
    const parsed = parse(bf.content, bf.path);
    parseErrs.push(...parsed.diagnostics.filter(d => d.severity === 'error'));
    if (parsed.ast !== null) { parsedList.push({ file: bf.path, ast: parsed.ast }); baseAreaNames.add(parsed.ast.area.name.name); }
  }
  if (parseErrs.length > 0) {
    return errDiag('baseline_error', 'E703', `Baseline spec parse error at "${shortSha}" prevents evaluating law repro ${entry.area}::${entry.lawName}: ${parseErrs.map(d => d.message).join('; ')}`);
  }
  const baseInputs: CheckedFileInput[] = parsedList.map(item => ({ file: item.file, ast: { ...item.ast, decls: item.ast.decls.filter(d => d.kind !== 'ExampleDecl') } }));
  const baseChecked = checkProgram(baseInputs, { draft });
  const baseStaticErrs = baseChecked.diagnostics.filter(d => d.severity === 'error' && !d.code.startsWith('E4'));
  if (baseStaticErrs.length > 0) {
    return errDiag('baseline_error', 'E703', `Baseline spec check error at "${shortSha}" prevents evaluating law repro ${entry.area}::${entry.lawName}: ${baseStaticErrs.map(d => d.message).join('; ')}`);
  }

  let evalProgram = baseChecked.program;
  let evalArea = evalProgram.areas.get(entry.area);
  let evalIr = evalArea !== undefined ? getOrLowerArea(evalArea, evalProgram) : undefined;
  let evalLaw = evalIr?.laws.find(l => l.name === entry.lawName);
  if (evalArea === undefined || evalIr === undefined || evalLaw === undefined) {
    // Transplant newly-added HEAD law into base so trivial always-true new laws cannot falsely pass repro.
    let targetFile: string | undefined;
    const txInputs: CheckedFileInput[] = parsedList.map(item => {
      const declsNoExamples = item.ast.decls.filter(d => d.kind !== 'ExampleDecl');
      if (item.ast.area.name.name === entry.area && !item.ast.area.isFragment) {
        targetFile = item.file;
        return { file: item.file, ast: { ...item.ast, uses: mergeMissingHeadUses(item.ast.uses, headArea, baseAreaNames), decls: [...declsNoExamples, headLawAst] } };
      }
      return { file: item.file, ast: { ...item.ast, decls: declsNoExamples } };
    });
    if (targetFile === undefined) return { kind: 'ready', baseFailed: true, headPassed: true, reason: `Area ${entry.area} does not exist on base.` };
    const txChecked = checkProgram(txInputs, { draft });
    if (txChecked.diagnostics.some(d => d.severity === 'error' && !d.code.startsWith('E4') && (d.area === entry.area || d.file === targetFile))) {
      return { kind: 'ready', baseFailed: true, headPassed: true, reason: `Transplanted law ${entry.area}::${entry.lawName} fails static check on base.` };
    }
    evalProgram = txChecked.program;
    evalArea = evalProgram.areas.get(entry.area);
    evalIr = evalArea !== undefined ? getOrLowerArea(evalArea, evalProgram) : undefined;
    evalLaw = evalIr?.laws.find(l => l.name === entry.lawName);
    if (evalArea === undefined || evalIr === undefined || evalLaw === undefined) {
      return { kind: 'ready', baseFailed: true, headPassed: true, reason: `Transplanted law ${entry.area}::${entry.lawName} could not be lowered on base.` };
    }
  }

  const baseRes = evalLawWithWitness(evalLaw, evalIr, evalArea, evalProgram, witness);
  if (!baseRes.ok) {
    return { kind: 'ready', baseFailed: true, headPassed: true, reason: baseRes.message ?? `Witness failed law ${entry.area}::${entry.lawName} on base.` };
  }
  return errDiag('already_passes_on_base', 'E707', `Repro law witness ${entry.area}::${entry.lawName} ("${entry.witnessPath}") already passes on base (expected failure on base, pass on HEAD).`);
}

export function makeZeroReproSpan() {
  return makeSpan({ line: 1, col: 1, offset: 0 }, { line: 1, col: 1, offset: 0 });
}
