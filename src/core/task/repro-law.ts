/**
 * Law witness repro evaluation enforcing typed domain validation (F18 `E703`)
 * and guard-lost vs red-to-green verdict rules (F03).
 *
 * Delegates directly to generated `canon_task` spec rules:
 * `taskReproWitnessDomainStatus` and `evaluateGuardReproVerdict`.
 * Pure module (zero `node:` / `bun:` / `typescript` imports).
 */

import type { LawDecl, SpecFile } from '../ast.ts';
import { taskReproKindValid } from '../canon_core.rules.canon.ts';
import { checkProgram } from '../checker.ts';
import { makeDiagnostic, type Diagnostic } from '../diagnostics.ts';
import type { AreaEnv, CheckedFileInput, ProgramEnv } from '../env.ts';
import { evalIrExpr } from '../eval/ir-exec.ts';
import type { CanonValue } from '../eval/values.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import { unwrapTopImplies } from '../ir/temporal.ts';
import type { IrArea, IrLaw } from '../ir/types.ts';
import { visitIrExpr } from '../ir/visit.ts';
import { parse } from '../parser.ts';
import type { CoverageWitnessFile } from '../runtime/coverage-witness.ts';
import { cloneRuntimeState, createRuntimeInitialState } from '../runtime/state.ts';
import { runRuntimeAction, stepRuntimeQuery } from '../runtime/step.ts';
import { makeStateReaderHooks, type RuntimeState } from '../runtime/types.ts';
import { deserializeCanonJsonValue } from '../runtime/witness-replay.ts';
import { validateWitnessValue } from '../runtime/witness-value.ts';
import type { SourceFileInput } from '../target.ts';
import type { SemType } from '../types.ts';
import { evaluateGuardReproVerdict, taskReproWitnessDomainStatus } from './canon_task.rules.canon.ts';
import { REPRO_GUARD_OUTCOME_MEMBERS } from './canon_task.types.canon.ts';
import { mergeMissingHeadUses } from './repro-spec.ts';
import type { ReproLawWitnessEntry } from './types.ts';

export type EvaluatedLawWitnessReproResult =
  | { readonly kind: 'baseline_error'; readonly diagnostic: Diagnostic }
  | { readonly kind: 'head_error'; readonly diagnostic: Diagnostic }
  | { readonly kind: 'already_passes_on_base'; readonly diagnostic: Diagnostic }
  | { readonly kind: 'ready'; readonly baseFailed: true; readonly headPassed: true; readonly reason: string };

interface LawWitnessEvalResult {
  readonly ok: boolean;
  readonly unsupported?: boolean;
  readonly domainInvalid?: boolean;
  readonly danglingHandle?: boolean;
  readonly guardHit: boolean;
  readonly message?: string;
}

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

function hydratePools(
  target: Map<string, { live: Map<number, Map<string, CanonValue>>; nextId: number }>,
  rawPools: Readonly<Record<string, Readonly<Record<string, unknown>>>> | undefined,
  area: AreaEnv,
  program: ProgramEnv,
  getFieldType: (kind: string, fn: string) => SemType | undefined,
  nextIds?: Readonly<Record<string, number>>,
): { readonly error: string; readonly danglingHandle: boolean } | undefined {
  for (const [kind, rows] of Object.entries(rawPools ?? {})) {
    const pool = target.get(kind) ?? { live: new Map<number, Map<string, CanonValue>>(), nextId: 1 };
    target.set(kind, pool);
    for (const [handle, row] of Object.entries(rows)) {
      const id = Number(handle.slice(handle.lastIndexOf('#') + 1));
      if (!Number.isInteger(id)) continue;
      const fMap = new Map<string, CanonValue>();
      if (row !== null && typeof row === 'object' && !Array.isArray(row)) {
        for (const [fn, fv] of Object.entries(row as Record<string, unknown>)) {
          const ft = getFieldType(kind, fn);
          if (ft === undefined) return { error: `Unknown entity field "${kind}.${fn}" in witness initialState.`, danglingHandle: false };
          const rev = validateWitnessValue(fv, ft, area, program, { label: `entity "${handle}.${fn}"` });
          if (!rev.ok) return { error: rev.message, danglingHandle: rev.reason === 'unknown_handle' };
          fMap.set(fn, rev.value);
        }
      }
      pool.live.set(id, fMap);
      if (id >= pool.nextId) pool.nextId = id + 1;
    }
  }
  for (const [kind, n] of Object.entries(nextIds ?? {})) {
    const pool = target.get(kind);
    if (pool !== undefined && Number.isInteger(n) && n > pool.nextId) pool.nextId = n;
  }
  return undefined;
}

function failInvalid(message: string, danglingHandle = false): LawWitnessEvalResult {
  return { ok: false, unsupported: true, domainInvalid: !danglingHandle, danglingHandle, guardHit: false, message };
}

function evalLawWithWitness(
  irLaw: IrLaw,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  witness: CoverageWitnessFile,
): LawWitnessEvalResult {
  if (irLaw.hasStepQuantifier || irLaw.quantifiers.some(q => q.kind === 'step')) {
    return failInvalid(`Step-quantified law "${irLaw.name}" cannot be evaluated by law witness repro.`);
  }
  if (lawHasTemporalOps(irLaw)) {
    return failInvalid(`Temporal law "${irLaw.name}" cannot be evaluated by law witness repro.`);
  }
  const env = new Map<string, CanonValue>();
  const varSpecs: { readonly name: string; readonly type: SemType }[] = [];
  for (const q of irLaw.quantifiers) {
    if (q.kind === 'vars') for (const vn of q.names) varSpecs.push({ name: vn, type: q.varType });
  }
  if (varSpecs.length > 0 && witness.pureArgs === undefined) {
    return failInvalid(`Law "${irLaw.name}" expects ${varSpecs.length} pureArgs, but witness provides none.`);
  }

  let runtimeState: RuntimeState | undefined;
  if (witness.trace !== undefined || irLaw.mode !== 'pure') {
    const init = createRuntimeInitialState(area, program);
    if ('error' in init) return { ok: false, guardHit: false, message: init.error.message };
    runtimeState = cloneRuntimeState(init.state, true, true);
  }
  if (witness.trace !== undefined && runtimeState !== undefined) {
    if (witness.trace.initialState?.state !== undefined) {
      for (const [fn, rawVal] of Object.entries(witness.trace.initialState.state)) {
        const sf = area.stateFields.get(fn);
        if (sf === undefined) return failInvalid(`Unknown state field "${fn}" in witness initialState.`);
        const rev = validateWitnessValue(rawVal, sf.type, area, program, { label: `state field "${fn}"` });
        if (!rev.ok) return failInvalid(rev.message, rev.reason === 'unknown_handle');
        runtimeState.state.set(fn, rev.value);
      }
    }
    const resolveType = (k: string) => area.types.get(k)?.semType ?? area.importedTypes.get(k)?.semType;
    const entityFieldType = (kind: string, fn: string): SemType | undefined => {
      const t = resolveType(kind);
      return t?.kind === 'entity' ? t.fields.get(fn)?.type : undefined;
    };
    const atomFieldType = (kind: string, fn: string): SemType | undefined => {
      const t = resolveType(kind);
      return t?.kind === 'atom' ? t.fields.get(fn) : undefined;
    };
    const poolErr = hydratePools(
      runtimeState.entities,
      witness.trace.initialState?.entities,
      area,
      program,
      entityFieldType,
      witness.trace.initialState?.nextEntityIds,
    );
    if (poolErr !== undefined) return failInvalid(poolErr.error, poolErr.danglingHandle);
    if (runtimeState.atomFields !== undefined && witness.trace.atomFields !== undefined) {
      for (const [kind, rows] of Object.entries(witness.trace.atomFields)) {
        const pool = runtimeState.atomFields.get(kind) ?? new Map<number, ReadonlyMap<string, CanonValue>>();
        runtimeState.atomFields.set(kind, pool);
        for (const [handle, row] of Object.entries(rows)) {
          const id = Number(handle.slice(handle.lastIndexOf('#') + 1));
          if (!Number.isInteger(id) || row === null || typeof row !== 'object' || Array.isArray(row)) continue;
          const afMap = new Map<string, CanonValue>();
          for (const [fn, fv] of Object.entries(row as Record<string, unknown>)) {
            const ft = atomFieldType(kind, fn);
            if (ft === undefined) return failInvalid(`Unknown atom field "${kind}.${fn}" in witness atomFields.`);
            const rev = validateWitnessValue(fv, ft, area, program, { label: `atom "${handle}.${fn}"` });
            if (!rev.ok) return failInvalid(rev.message, rev.reason === 'unknown_handle');
            afMap.set(fn, rev.value);
          }
          pool.set(id, afMap);
        }
      }
    }
    for (const step of witness.trace.steps) {
      const revArgsObj = (deserializeCanonJsonValue(step.args ?? {}) ?? {}) as Record<string, unknown>;
      const stepHooks = makeStateReaderHooks(runtimeState, area);
      const isQuery = step.kind === 'query' || step.query !== undefined;
      const name = isQuery ? (step.query ?? step.action ?? '') : (step.action ?? '');
      const entry = area.callables.get(name);
      if (entry === undefined || entry.kind !== (isQuery ? 'query' : 'action')) {
        return { ok: false, guardHit: false, message: `Unknown ${isQuery ? 'query' : 'action'} "${name}" in witness trace.` };
      }
      const vals: CanonValue[] = [];
      for (const p of entry.params) {
        const rev = validateWitnessValue(revArgsObj[p.name], p.type, area, program, {
          label: `step arg "${name}.${p.name}"`,
          stateReader: stepHooks,
          state: runtimeState,
        });
        if (!rev.ok) return failInvalid(rev.message, rev.reason === 'unknown_handle');
        vals.push(rev.value);
      }
      if (isQuery) {
        const res = stepRuntimeQuery(entry as Extract<typeof entry, { kind: 'query' }>, vals, runtimeState, area, program);
        if (res.status !== 'ok') return { ok: false, guardHit: false, message: `Query "${name}" failed: ${res.status}` };
        continue;
      }
      const res = runRuntimeAction(entry as Extract<typeof entry, { kind: 'action' }>, vals, runtimeState, area, program);
      if (res.status !== 'ok') return { ok: false, guardHit: false, message: `Action "${name}" failed: ${res.status}` };
      runtimeState = res.nextState;
    }
  }
  const hooks = runtimeState !== undefined ? makeStateReaderHooks(runtimeState, area) : undefined;
  if (witness.pureArgs !== undefined) {
    if (witness.pureArgs.length !== varSpecs.length) {
      return failInvalid(`Expected ${varSpecs.length} pureArgs, got ${witness.pureArgs.length}.`);
    }
    for (let i = 0; i < varSpecs.length; i++) {
      const rev = validateWitnessValue(witness.pureArgs[i], varSpecs[i]!.type, area, program, {
        label: `pureArg "${varSpecs[i]!.name}"`,
        stateReader: hooks,
        state: runtimeState,
      });
      if (!rev.ok) return failInvalid(rev.message, rev.reason === 'unknown_handle');
      env.set(varSpecs[i]!.name, rev.value);
    }
  }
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
 * against HEAD and `baseSpecFiles`, enforcing F18 domain validation (`E703`) and F03
 * guard-lost rejection via `taskReproWitnessDomainStatus` and `evaluateGuardReproVerdict`.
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

  if (!taskReproKindValid(false, entry.lawName.length > 0, entry.witnessPath.length > 0)) {
    return errDiag('head_error', 'E703', `Invalid law witness repro entry for "${entry.area}".`);
  }
  const targetMatches = witness.area === entry.area && witness.law === entry.lawName;
  if (taskReproWitnessDomainStatus(true, true, true, targetMatches) === 'task_repro_reject_e703') {
    return errDiag(
      'head_error',
      'E703',
      `Repro witness "${entry.witnessPath}" targets ${witness.area}::${witness.law}, not ${entry.area}::${entry.lawName}.`,
    );
  }
  if (witness.pureArgs === undefined && witness.trace === undefined) {
    return errDiag(
      'head_error',
      'E703',
      `Repro witness "${entry.witnessPath}" for ${entry.area}::${entry.lawName} contains neither pureArgs nor trace.`,
    );
  }
  const headArea = headProgram.areas.get(entry.area);
  const headIr = headArea !== undefined ? getOrLowerArea(headArea, headProgram) : undefined;
  const headLaw = headIr?.laws.find(l => l.name === entry.lawName);
  const headLawAst = headArea?.spec.decls.find((d): d is LawDecl => d.kind === 'LawDecl' && d.name.name === entry.lawName);
  if (headArea === undefined || headIr === undefined || headLaw === undefined || headLawAst === undefined) {
    return errDiag('head_error', 'E703', `Repro law ${entry.area}::${entry.lawName} not found in HEAD.`);
  }
  const headRes = evalLawWithWitness(headLaw, headIr, headArea, headProgram, witness);
  if (headRes.unsupported) {
    // Delegate F18 domain/handle rejection to the generated spec rule (ignores fingerprint match).
    taskReproWitnessDomainStatus(true, !headRes.domainInvalid, !headRes.danglingHandle, targetMatches);
    return errDiag(
      'head_error',
      'E703',
      `Repro witness "${entry.witnessPath}" is invalid on HEAD for ${entry.area}::${entry.lawName}: ${headRes.message ?? 'invalid witness'}`,
    );
  }
  if (witness.kind === 'coverage' && !headRes.guardHit) {
    return errDiag(
      'head_error',
      'E708',
      `Repro coverage witness "${entry.witnessPath}" does not hit the guard of ${entry.area}::${entry.lawName} on HEAD.`,
    );
  }
  if (baseSpecFiles.length === 0) {
    return !headRes.ok
      ? errDiag(
          'head_error',
          'E708',
          `Repro witness "${entry.witnessPath}" fails law ${entry.area}::${entry.lawName} on HEAD: ${headRes.message ?? 'law failed'}`,
        )
      : errDiag('baseline_error', 'E703', `Baseline specs at "${shortSha}" are unavailable for law repro ${entry.area}::${entry.lawName}.`);
  }

  const parsedList: { readonly file: string; readonly ast: SpecFile }[] = [];
  const baseAreaNames = new Set<string>();
  const parseErrs: Diagnostic[] = [];
  for (const bf of baseSpecFiles) {
    const parsed = parse(bf.content, bf.path);
    parseErrs.push(...parsed.diagnostics.filter(d => d.severity === 'error'));
    if (parsed.ast !== null) {
      parsedList.push({ file: bf.path, ast: parsed.ast });
      baseAreaNames.add(parsed.ast.area.name.name);
    }
  }
  if (parseErrs.length > 0) {
    return errDiag(
      'baseline_error',
      'E703',
      `Baseline spec parse error at "${shortSha}" prevents evaluating law repro ${entry.area}::${entry.lawName}: ${parseErrs.map(d => d.message).join('; ')}`,
    );
  }
  const baseInputs: CheckedFileInput[] = parsedList.map(item => ({
    file: item.file,
    ast: { ...item.ast, decls: item.ast.decls.filter(d => d.kind !== 'ExampleDecl') },
  }));
  const baseChecked = checkProgram(baseInputs, { draft });
  const baseStaticErrs = baseChecked.diagnostics.filter(d => d.severity === 'error' && !d.code.startsWith('E4'));
  if (baseStaticErrs.length > 0) {
    return errDiag(
      'baseline_error',
      'E703',
      `Baseline spec check error at "${shortSha}" prevents evaluating law repro ${entry.area}::${entry.lawName}: ${baseStaticErrs.map(d => d.message).join('; ')}`,
    );
  }

  let evalProgram = baseChecked.program;
  let evalArea = evalProgram.areas.get(entry.area);
  let evalIr = evalArea !== undefined ? getOrLowerArea(evalArea, evalProgram) : undefined;
  let evalLaw = evalIr?.laws.find(l => l.name === entry.lawName);
  if (evalArea === undefined || evalIr === undefined || evalLaw === undefined) {
    let targetFile: string | undefined;
    const txInputs: CheckedFileInput[] = parsedList.map(item => {
      const declsNoExamples = item.ast.decls.filter(d => d.kind !== 'ExampleDecl');
      if (item.ast.area.name.name === entry.area && !item.ast.area.isFragment) {
        targetFile = item.file;
        return {
          file: item.file,
          ast: { ...item.ast, uses: mergeMissingHeadUses(item.ast.uses, headArea, baseAreaNames), decls: [...declsNoExamples, headLawAst] },
        };
      }
      return { file: item.file, ast: { ...item.ast, decls: declsNoExamples } };
    });
    if (targetFile === undefined) {
      return !headRes.ok
        ? errDiag(
            'head_error',
            'E708',
            `Repro witness "${entry.witnessPath}" fails law ${entry.area}::${entry.lawName} on HEAD: ${headRes.message ?? 'law failed'}`,
          )
        : { kind: 'ready', baseFailed: true, headPassed: true, reason: `Area ${entry.area} does not exist on base.` };
    }
    const txChecked = checkProgram(txInputs, { draft });
    if (
      txChecked.diagnostics.some(
        d => d.severity === 'error' && !d.code.startsWith('E4') && (d.area === entry.area || d.file === targetFile),
      )
    ) {
      return !headRes.ok
        ? errDiag(
            'head_error',
            'E708',
            `Repro witness "${entry.witnessPath}" fails law ${entry.area}::${entry.lawName} on HEAD: ${headRes.message ?? 'law failed'}`,
          )
        : {
            kind: 'ready',
            baseFailed: true,
            headPassed: true,
            reason: `Transplanted law ${entry.area}::${entry.lawName} fails static check on base.`,
          };
    }
    evalProgram = txChecked.program;
    evalArea = evalProgram.areas.get(entry.area);
    evalIr = evalArea !== undefined ? getOrLowerArea(evalArea, evalProgram) : undefined;
    evalLaw = evalIr?.laws.find(l => l.name === entry.lawName);
    if (evalArea === undefined || evalIr === undefined || evalLaw === undefined) {
      return !headRes.ok
        ? errDiag(
            'head_error',
            'E708',
            `Repro witness "${entry.witnessPath}" fails law ${entry.area}::${entry.lawName} on HEAD: ${headRes.message ?? 'law failed'}`,
          )
        : {
            kind: 'ready',
            baseFailed: true,
            headPassed: true,
            reason: `Transplanted law ${entry.area}::${entry.lawName} could not be lowered on base.`,
          };
    }
  }

  const baseRes = evalLawWithWitness(evalLaw, evalIr, evalArea, evalProgram, witness);
  if (baseRes.unsupported) {
    taskReproWitnessDomainStatus(true, !baseRes.domainInvalid, !baseRes.danglingHandle, targetMatches);
    return errDiag(
      'baseline_error',
      'E703',
      `Repro witness "${entry.witnessPath}" is invalid or unsupported on base for ${entry.area}::${entry.lawName}: ${baseRes.message ?? 'unsupported witness'}`,
    );
  }
  const verdict = evaluateGuardReproVerdict(true, baseRes.guardHit, !baseRes.ok, headRes.guardHit, headRes.ok);
  void REPRO_GUARD_OUTCOME_MEMBERS;
  switch (verdict) {
    case 'repro_guard_verified_red_to_green':
      return {
        kind: 'ready',
        baseFailed: true,
        headPassed: true,
        reason: baseRes.message ?? `Witness failed law ${entry.area}::${entry.lawName} on base.`,
      };
    case 'repro_guard_lost':
      return errDiag(
        'head_error',
        'E708',
        `Guard lost: repro witness "${entry.witnessPath}" hit the guard and failed on base, but no longer hits the guard of ${entry.area}::${entry.lawName} on HEAD.`,
      );
    case 'repro_guard_head_still_red':
      return errDiag(
        'head_error',
        'E708',
        `Repro witness "${entry.witnessPath}" fails law ${entry.area}::${entry.lawName} on HEAD: ${headRes.message ?? 'law failed'}`,
      );
    case 'repro_guard_base_not_red':
      return baseRes.ok
        ? errDiag(
            'already_passes_on_base',
            'E707',
            `Repro law witness ${entry.area}::${entry.lawName} ("${entry.witnessPath}") already passes on base (expected failure on base, pass on HEAD).`,
          )
        : errDiag(
            'baseline_error',
            'E703',
            `Repro witness "${entry.witnessPath}" did not hit the guard on base for ${entry.area}::${entry.lawName}.`,
          );
    case 'repro_guard_invalid_witness':
      return errDiag('head_error', 'E703', `Repro witness "${entry.witnessPath}" is invalid for ${entry.area}::${entry.lawName}.`);
  }
}
