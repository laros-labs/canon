import { chooseSemanticsOutcome } from '../canon_core.rules.canon.ts';
import type { AreaEnv, ProgramEnv } from '../env.ts';
import { evalClosureExpr } from '../eval/builtins-v06.ts';
import { negDecimal } from '../eval/decimal.ts';
import { evalCombinatorExpr } from '../eval/eval-v09.ts';
import { evalV08BuiltinIrExpr } from '../eval/builtins-v08.ts';
import { evalIrBuiltin } from '../eval/builtins.ts';
import type { EvalIrExprFn } from '../eval/hints.ts';
import { evalIrBinary } from '../eval/ir-binary.ts';
import { evalIrExpr } from '../eval/ir-exec.ts';
import { evalChooseCandidates } from '../eval/ir-query.ts';
import { matchIrPattern } from '../eval/patterns.ts';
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
  const evalRet: EvalIrExprFn = (node, curEnv, _ia, _ar, _pr, selfVal, depth = 0, hooks = hooksPre, hint) => {
    if (depth > 256) throw new EvalAbortError('Maximum evaluation recursion depth exceeded.');
    if (!hasNextBuiltin(node)) {
      return evalIrExpr(node, curEnv, irArea, area, program, selfVal, depth, hooks, hint);
    }
    const ev = (
      e: IrExpr,
      nextEnv: ReadonlyMap<string, CanonValue> = curEnv,
      nextHooks: StateReaderHooks = hooks,
      h?: SemType,
    ): CanonValue => evalRet(e, nextEnv, irArea, area, program, selfVal, depth + 1, nextHooks, h);

    switch (node.kind) {
      case 'paren':
        return ev(node.inner, curEnv, hooks, hint);
      case 'labeled':
        return ev(node.expr, curEnv, hooks, hint);
      case 'field': {
        const target = ev(node.target);
        if (target.kind === 'handle') return hooks.readEntityField(target, node.field, node.targetArea);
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
        return { kind: 'tuple', elements: node.elements.map((el, i) => ev(el, curEnv, hooks, node.elemTypes[i])) };
      case 'record_lit':
        return {
          kind: 'record',
          ...(node.typeName !== undefined ? { typeName: node.typeName } : {}),
          fields: node.fields.map(f => ({ name: f.name, value: ev(f.value, curEnv, hooks, node.schema?.get(f.name)) })),
        };
      case 'set_lit':
        return makeCanonSet(node.elements.map(el => ev(el)));
      case 'list_lit':
        return { kind: 'list', elements: node.elements.map(el => ev(el)) };
      case 'unary': {
        const v = ev(node.operand);
        if (node.op === 'not') {
          if (v.kind !== 'bool') throw new EvalAbortError('Unary not requires bool.');
          return { kind: 'bool', value: !v.value };
        }
        if (v.kind === 'decimal') return negDecimal(v);
        return v.kind === 'duration' ? { kind: 'duration', ticks: -v.ticks } : { kind: 'int', value: -(v as { value: bigint }).value };
      }
      case 'binary':
        return evalIrBinary(node, curEnv, irArea, area, program, selfVal, depth, hooks, evalRet);
      case 'if': {
        const c = ev(node.cond);
        if (c.kind !== 'bool') throw new EvalAbortError('if condition must be Bool.');
        return c.value ? ev(node.thenExpr, curEnv, hooks, hint) : ev(node.elseExpr, curEnv, hooks, hint);
      }
      case 'let': {
        const bound = ev(node.value, curEnv, hooks, node.declaredType);
        const nextEnv = new Map(curEnv);
        nextEnv.set(node.name, bound);
        return ev(node.body, nextEnv, hooks, hint);
      }
      case 'match': {
        const sv = ev(node.scrutinee);
        for (const arm of node.arms) {
          const m = matchIrPattern(arm.pattern, sv);
          if (m !== null) {
            const nextEnv = new Map(curEnv);
            for (const [k, v] of m) nextEnv.set(k, v);
            return ev(arm.expr, nextEnv, hooks, hint);
          }
        }
        throw new EvalAbortError('Non-exhaustive match in return.');
      }
      case 'builtin':
      case 'call': {
        const bName = node.kind === 'builtin' ? node.name : node.target.kind === 'builtin' ? node.target.name : '';
        if (bName === 'next') return evalRet(node.args[0]!, curEnv, irArea, area, program, selfVal, depth + 1, hooksPost, hint);
        if (bName !== '') return evalIrBuiltin(bName, node.args, curEnv, irArea, area, program, selfVal, depth, hint, hooks, evalRet);
        if (node.kind === 'call') {
          const subEnv = new Map(curEnv);
          const dummyArgs: IrExpr[] = node.args.map((a, i) => {
            const dn = `__ret_arg_${depth}_${i}`;
            subEnv.set(dn, ev(a, curEnv, hooks, node.target.paramTypes[i]));
            return { kind: 'local', name: dn, type: a.type, span: a.span };
          });
          return evalIrExpr({ ...node, args: dummyArgs }, subEnv, irArea, area, program, selfVal, depth + 1, hooks, hint);
        }
        return evalIrExpr(node, curEnv, irArea, area, program, selfVal, depth, hooks, hint);
      }
      case 'terminal':
      case 'join_over':
        return evalV08BuiltinIrExpr({
          expr: node,
          env: curEnv,
          irArea,
          area,
          program,
          selfVal,
          depth,
          stateReader: hooks,
          evalExpr: evalRet,
        });
      case 'closure':
        return evalClosureExpr(node, curEnv, irArea, area, program, selfVal, depth, hooks, evalRet);
      case 'combinator':
        return evalCombinatorExpr(node, curEnv, irArea, area, program, selfVal, depth, hooks, evalRet);
      default:
        return evalIrExpr(node, curEnv, irArea, area, program, selfVal, depth, hooks, hint);
    }
  };
  return evalRet(expr, env, irArea, area, program, undefined, 0, hooksPre, expectedHint);
}
