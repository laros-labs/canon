import { chooseSemanticsOutcome } from '../canon_core.rules.canon.ts';
import type { AreaEnv, ProgramEnv } from '../env.ts';
import { evalClosureExpr } from '../eval/builtins-v06.ts';
import { evalCombinatorExpr } from '../eval/eval-v09.ts';
import { evalV08BuiltinIrExpr } from '../eval/builtins-v08.ts';
import { evalIrBuiltin } from '../eval/builtins.ts';
import type { EvalIrExprFn } from '../eval/hints.ts';
import { evalIrOverlayCallOrBuiltin, evalIrOverlayNode } from '../eval/ir-binary.ts';
import { evalIrExpr } from '../eval/ir-exec.ts';
import { evalChooseCandidates } from '../eval/ir-query.ts';
import { canonValueEquals, EvalAbortError, makeCanonMap, makeCanonSet, type CanonValue, type StateReaderHooks } from '../eval/values.ts';
import type { IrArea, IrExpr, IrPreEffect } from '../ir/types.ts';
import { exprHasAllLocalsBound } from '../ir/tx-plan/analyze.ts';
import { visitIrExpr } from '../ir/visit.ts';
import type { SemType } from '../types.ts';
import { checkValueMatchesType, evalIrCreateExpr } from './state.ts';
import type { RuntimeState, TentativeInstance } from './types.ts';

export type PreEffectRunOutcome =
  | { readonly kind: 'ok' }
  | { readonly kind: 'disabled'; readonly detail: string }
  | { readonly kind: 'refused'; readonly error: CanonValue }
  | { readonly kind: 'error'; readonly code: 'E407' | 'eval_error'; readonly message: string };

function registerTentativeInstance(
  inst: TentativeInstance,
  tentativeCreates: TentativeInstance[],
  tentativeByKind: Map<string, Map<number, Map<string, CanonValue>>>,
): void {
  tentativeCreates.push(inst);
  let kindMap = tentativeByKind.get(inst.entityKind);
  if (kindMap === undefined) {
    kindMap = new Map();
    tentativeByKind.set(inst.entityKind, kindMap);
  }
  kindMap.set(inst.id, inst.fields);
}

/** Sequentially executes `IrPreEffect` statements (`let`, `create`, `create_each`, `choose`, `refuse`). */
export function runRuntimePreEffects(
  preEffects: readonly IrPreEffect[],
  stepEnv: Map<string, CanonValue>,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  preState: RuntimeState,
  actionName: string,
  errorType: SemType,
  tentativeCreates: TentativeInstance[],
  tentativeByKind: Map<string, Map<number, Map<string, CanonValue>>>,
  nextIdOffset: Map<string, number>,
  hooksWithTentative: StateReaderHooks,
  witnesses?: ReadonlyMap<string, CanonValue>,
): PreEffectRunOutcome {
  for (let peIdx = 0; peIdx < preEffects.length; peIdx++) {
    const pe = preEffects[peIdx]!;
    switch (pe.kind) {
      case 'let_expr': {
        const val = evalIrExpr(pe.value, stepEnv, irArea, area, program, undefined, 0, hooksWithTentative, pe.declaredType);
        if (pe.declaredType !== undefined) {
          const validLet = checkValueMatchesType(val, pe.declaredType, area, program, hooksWithTentative, preState);
          if (!validLet.ok) return { kind: 'error', code: 'E407', message: `let ${pe.name}: ${validLet.message}` };
        }
        stepEnv.set(pe.name, val);
        break;
      }
      case 'refuse': {
        const cond = evalIrExpr(pe.condition, stepEnv, irArea, area, program, undefined, 0, hooksWithTentative, { kind: 'bool' });
        if (cond.kind !== 'bool') return { kind: 'error', code: 'eval_error', message: 'refuse when guard did not evaluate to Bool.' };
        if (cond.value) {
          hooksWithTentative.onTraceHit?.(`act:${area.areaName}::${actionName}:refuse:${peIdx}`);
          const errVal = evalIrExpr(pe.errorExpr, stepEnv, irArea, area, program, undefined, 0, hooksWithTentative, errorType);
          const validErr = checkValueMatchesType(errVal, errorType, area, program, hooksWithTentative, preState);
          if (!validErr.ok) return { kind: 'error', code: 'E407', message: `refusal of "${actionName}": ${validErr.message}` };
          return { kind: 'refused', error: errVal };
        }
        break;
      }
      case 'choose': {
        const iterScope = new Set<string>(stepEnv.keys());
        const iterOk = pe.domain.kind !== 'in' || exprHasAllLocalsBound(pe.domain.iter, iterScope);
        const whereScope = new Set<string>(iterScope);
        whereScope.add(pe.binderName);
        const whereOk = pe.where === undefined || exprHasAllLocalsBound(pe.where, whereScope);
        const hasDominatingBinding = iterOk && whereOk;
        if (!hasDominatingBinding) {
          const outcome = chooseSemanticsOutcome(false, false, false, false);
          return {
            kind: 'error',
            code: 'eval_error',
            message: `${outcome}: missing dominating binding for choose "${pe.binderName}" in action "${actionName}".`,
          };
        }
        const cands = evalChooseCandidates(pe, stepEnv, irArea, area, program, 0, hooksWithTentative, evalIrExpr);
        const hasExplicitWitness = witnesses !== undefined && witnesses.has(pe.binderName);
        const explicitWitness = hasExplicitWitness ? witnesses.get(pe.binderName) : undefined;
        const witnessValid = explicitWitness !== undefined && cands.some(c => canonValueEquals(c, explicitWitness));
        const outcome = chooseSemanticsOutcome(cands.length > 0, hasExplicitWitness, witnessValid, hasDominatingBinding);
        let picked: CanonValue;
        switch (outcome) {
          case 'choose_disabled_no_write':
            return { kind: 'disabled', detail: `Empty choose domain for "${pe.binderName}" in action "${actionName}".` };
          case 'choose_reject_invalid_witness':
            return {
              kind: 'error',
              code: 'eval_error',
              message: `Invalid choose witness for "${pe.binderName}" in action "${actionName}".`,
            };
          case 'choose_reject_missing_binding':
            return {
              kind: 'error',
              code: 'eval_error',
              message: `Missing dominating binding for choose "${pe.binderName}" in action "${actionName}".`,
            };
          case 'choose_preserved_witness':
            picked = explicitWitness!;
            break;
          case 'choose_selected_canonical':
            picked = cands[0]!;
            break;
        }
        if (pe.declaredType !== undefined) {
          const valid = checkValueMatchesType(picked, pe.declaredType, area, program, hooksWithTentative, preState);
          if (!valid.ok) return { kind: 'error', code: 'E407', message: `choose ${pe.name}: ${valid.message}` };
        }
        stepEnv.set(pe.name, picked);
        break;
      }
      case 'create': {
        if (pe.when !== undefined) {
          const cond = evalIrExpr(pe.when, stepEnv, irArea, area, program, undefined, 0, hooksWithTentative, { kind: 'bool' });
          if (cond.kind !== 'bool') return { kind: 'error', code: 'eval_error', message: 'create when guard must be Bool.' };
          if (!cond.value) {
            stepEnv.set(pe.name, { kind: 'option', value: null });
            break;
          }
        }
        const created = evalIrCreateExpr(
          pe.entityName,
          pe.fields,
          pe.span,
          nextIdOffset,
          stepEnv,
          irArea,
          area,
          program,
          preState,
          hooksWithTentative,
        );
        if ('error' in created) return { kind: 'error', code: 'eval_error', message: created.error };
        registerTentativeInstance(created.instance, tentativeCreates, tentativeByKind);
        const h: CanonValue = { kind: 'handle', entityKind: created.instance.entityKind, id: created.instance.id };
        stepEnv.set(pe.name, pe.when !== undefined ? { kind: 'option', value: h } : h);
        break;
      }
      case 'create_each': {
        const iterVal = evalIrExpr(pe.iter, stepEnv, irArea, area, program, undefined, 0, hooksWithTentative);
        if (iterVal.kind !== 'set' && iterVal.kind !== 'list') {
          return { kind: 'error', code: 'eval_error', message: `create each expects Set or List, got ${iterVal.kind}.` };
        }
        const mapEntries: { readonly key: CanonValue; readonly value: CanonValue }[] = [];
        const listElems: CanonValue[] = [];
        for (const el of iterVal.elements) {
          const loopEnv = new Map(stepEnv);
          loopEnv.set(pe.item, el);
          const created = evalIrCreateExpr(
            pe.entityName,
            pe.fields,
            pe.span,
            nextIdOffset,
            loopEnv,
            irArea,
            area,
            program,
            preState,
            hooksWithTentative,
          );
          if ('error' in created) return { kind: 'error', code: 'eval_error', message: created.error };
          registerTentativeInstance(created.instance, tentativeCreates, tentativeByKind);
          const h: CanonValue = { kind: 'handle', entityKind: created.instance.entityKind, id: created.instance.id };
          if (pe.collectionKind === 'set') mapEntries.push({ key: el, value: h });
          else listElems.push(h);
        }
        stepEnv.set(pe.name, pe.collectionKind === 'set' ? makeCanonMap(mapEntries) : { kind: 'list', elements: listElems });
        break;
      }
    }
  }
  return { kind: 'ok' };
}

function hasNextBuiltin(expr: IrExpr): boolean {
  let found = false;
  visitIrExpr(expr, node => {
    if (found) return false;
    if (
      (node.kind === 'builtin' && node.name === 'next') ||
      (node.kind === 'call' && node.target.kind === 'builtin' && node.target.name === 'next')
    ) {
      found = true;
      return false;
    }
  });
  return found;
}

/** Evaluates an action `returnExpr` supporting `next(...)` post-state reads alongside pre-state reads. */
/** Shared overlay IR evaluator factory for return (`next`) and law (`next`/`once`/`historically`/`unchanged`) contexts. */
export function createOverlayIrEvaluator(options: {
  readonly shouldOverlay: (node: IrExpr) => boolean;
  readonly argPrefix: string;
  readonly exhaustMsg: string;
  readonly fixedContext?: { readonly irArea: IrArea; readonly area: AreaEnv; readonly program: ProgramEnv; readonly defaultHooks: StateReaderHooks };
  readonly onLetBound?: (
    val: CanonValue,
    letExpr: Extract<IrExpr, { kind: 'let' }>,
    area: AreaEnv,
    program: ProgramEnv,
    depth: number,
    stateReader: StateReaderHooks | undefined,
  ) => void;
  readonly handleSpecialBuiltin: (
    bName: string,
    node: Extract<IrExpr, { kind: 'builtin' | 'call' }>,
    env: ReadonlyMap<string, CanonValue>,
    irArea: IrArea,
    area: AreaEnv,
    program: ProgramEnv,
    selfVal: CanonValue | undefined,
    depth: number,
    stateReader: StateReaderHooks | undefined,
    hint: SemType | undefined,
    evalRec: EvalIrExprFn,
  ) => CanonValue | null;
  readonly handleUnionVariant?: (
    t: Extract<IrExpr, { kind: 'call' }>['target'],
    node: Extract<IrExpr, { kind: 'call' }>,
    ev: (e: IrExpr, nextEnv?: ReadonlyMap<string, CanonValue>, hint?: SemType) => CanonValue,
  ) => CanonValue;
  readonly handleExtraNode?: (
    node: IrExpr,
    env: ReadonlyMap<string, CanonValue>,
    irArea: IrArea,
    area: AreaEnv,
    program: ProgramEnv,
    selfVal: CanonValue | undefined,
    depth: number,
    stateReader: StateReaderHooks | undefined,
    hint: SemType | undefined,
    evalRec: EvalIrExprFn,
    ev: (e: IrExpr, nextEnv?: ReadonlyMap<string, CanonValue>, hint?: SemType) => CanonValue,
  ) => CanonValue | null;
}): EvalIrExprFn {
  const evalOverlay: EvalIrExprFn = (node, curEnv, ia, ar, pr, selfVal, depth = 0, hooks, hint) => {
    const irArea = options.fixedContext?.irArea ?? ia;
    const area = options.fixedContext?.area ?? ar;
    const program = options.fixedContext?.program ?? pr;
    const stateReader = hooks ?? options.fixedContext?.defaultHooks;
    if (depth > 256) throw new EvalAbortError('Maximum evaluation recursion depth exceeded.');
    if (!options.shouldOverlay(node)) {
      return evalIrExpr(node, curEnv, irArea, area, program, selfVal, depth, stateReader, hint);
    }
    const ev = (e: IrExpr, nextEnv: ReadonlyMap<string, CanonValue> = curEnv, h?: SemType): CanonValue =>
      evalOverlay(e, nextEnv, irArea, area, program, selfVal, depth + 1, stateReader, h);

    const shared = evalIrOverlayNode(
      node,
      curEnv,
      irArea,
      area,
      program,
      selfVal,
      depth,
      stateReader,
      hint,
      evalOverlay,
      options.exhaustMsg,
      options.onLetBound
        ? (val, letExpr) => options.onLetBound!(val, letExpr, area, program, depth, stateReader)
        : undefined,
    );
    if (shared !== null) return shared;

    if (options.handleExtraNode !== undefined) {
      const extra = options.handleExtraNode(node, curEnv, irArea, area, program, selfVal, depth, stateReader, hint, evalOverlay, ev);
      if (extra !== null) return extra;
    }

    switch (node.kind) {
      case 'builtin':
      case 'call':
        return evalIrOverlayCallOrBuiltin(
          node,
          curEnv,
          `${options.argPrefix}${depth}_`,
          irArea,
          area,
          program,
          selfVal,
          depth,
          stateReader,
          hint,
          evalOverlay,
          evalIrExpr,
          evalIrBuiltin,
          bName =>
            options.handleSpecialBuiltin(bName, node, curEnv, irArea, area, program, selfVal, depth, stateReader, hint, evalOverlay),
          options.handleUnionVariant !== undefined && node.kind === 'call'
            ? t => options.handleUnionVariant!(t, node, ev)
            : undefined,
        );
      case 'terminal':
      case 'join_over':
        return evalV08BuiltinIrExpr({ expr: node, env: curEnv, irArea, area, program, selfVal, depth, stateReader, evalExpr: evalOverlay });
      case 'closure':
        return evalClosureExpr(node, curEnv, irArea, area, program, selfVal, depth, stateReader, evalOverlay);
      case 'combinator':
        return evalCombinatorExpr(node, curEnv, irArea, area, program, selfVal, depth, stateReader, evalOverlay);
      default:
        return evalIrExpr(node, curEnv, irArea, area, program, selfVal, depth, stateReader, hint);
    }
  };
  return evalOverlay;
}

export function evalActionReturnExpr(
  expr: IrExpr,
  env: ReadonlyMap<string, CanonValue>,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  hooksPre: StateReaderHooks,
  hooksPost: StateReaderHooks,
  expectedHint?: SemType,
): CanonValue {
  const evalRet = createOverlayIrEvaluator({
    shouldOverlay: hasNextBuiltin,
    argPrefix: '__ret_arg_',
    exhaustMsg: 'Non-exhaustive match in return.',
    fixedContext: { irArea, area, program, defaultHooks: hooksPre },
    handleSpecialBuiltin: (bName, node, curEnv, ia, ar, pr, sv, depth, _sr, hint, rec) =>
      bName === 'next' ? rec(node.args[0]!, curEnv, ia, ar, pr, sv, depth + 1, hooksPost, hint) : null,
    handleExtraNode: (node, curEnv, _ia, _ar, _pr, _sv, _depth, hooks, _hint, _rec, ev) => {
      switch (node.kind) {
        case 'field': {
          const target = ev(node.target);
          if (target.kind === 'handle') return hooks!.readEntityField(target, node.field, node.targetArea);
          if (target.kind === 'interval') {
            if (node.field === 'start') return target.start;
            if (node.field === 'end') return target.end;
            throw new EvalAbortError(`Missing field "${node.field}" on Interval.`);
          }
          if (target.kind !== 'record') throw new EvalAbortError(`Field access on non-record ${target.kind}.`);
          const f = target.fields.find(x => x.name === node.field);
          if (f === undefined) throw new EvalAbortError(`Missing field "${node.field}".`);
          return f.value;
        }
        case 'tuple_proj': {
          const target = ev(node.target);
          if (target.kind !== 'tuple') throw new EvalAbortError(`Tuple projection on ${target.kind}.`);
          return target.elements[node.index]!;
        }
        case 'tuple_lit':
          return { kind: 'tuple', elements: node.elements.map((el, i) => ev(el, curEnv, node.elemTypes[i])) };
        case 'record_lit':
          return {
            kind: 'record',
            ...(node.typeName !== undefined ? { typeName: node.typeName } : {}),
            fields: node.fields.map(f => ({ name: f.name, value: ev(f.value, curEnv, node.schema?.get(f.name)) })),
          };
        case 'set_lit':
          return makeCanonSet(node.elements.map(el => ev(el)));
        case 'list_lit':
          return { kind: 'list', elements: node.elements.map(el => ev(el)) };
        default:
          return null;
      }
    },
  });
  return evalRet(expr, env, irArea, area, program, undefined, 0, hooksPre, expectedHint);
}
