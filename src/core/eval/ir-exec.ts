import type { Expr } from '../ast.ts';
import { lookupType, type AreaEnv, type ProgramEnv } from '../env.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import type { IrArea, IrExpr, IrOutcome, IrRule } from '../ir/types.ts';
import { unwrapType, type SemType } from '../types.ts';
import { evalIrBuiltin } from './builtins.ts';
import { evalClosureExpr, evalMapOfIrExpr, evalQuantifiedIrExpr } from './builtins-v06.ts';
import { evalV08BuiltinIrExpr } from './builtins-v08.ts';
import { negDecimal } from './decimal.ts';
import { evalCombinatorExpr } from './eval-v09.ts';
import { canonValueToSemTypeHint, isIrPotentiallyAmbiguous, resolveUnresolvedConstructor } from './hints.ts';
import { evalIrBinary } from './ir-binary.ts';
import { resolveIrExprForPureEval } from './ir-cache.ts';
import { evalIrCall } from './ir-exec-call.ts';
import { matchIrPattern } from './patterns.ts';
import { checkValueMatchesType } from './refinement.ts';
import { EvalAbortError, UnresolvedHoleError, makeCanonSet, type CanonValue, type StateReaderHooks } from './values.ts';

/** Evaluates a lowered Core IR expression in the given runtime/pure environment. */
export function evalIrExpr(
  expr: IrExpr,
  env: ReadonlyMap<string, CanonValue>,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  selfVal?: CanonValue,
  depth = 0,
  stateReader?: StateReaderHooks,
  expectedHint?: SemType,
): CanonValue {
  if (depth > 256) throw new EvalAbortError('Maximum evaluation recursion depth exceeded.');
  const ev = (e: IrExpr, nextEnv: ReadonlyMap<string, CanonValue> = env, hint?: SemType): CanonValue =>
    evalIrExpr(e, nextEnv, irArea, area, program, selfVal, depth, stateReader, hint);
  const assertRecordWhere = (recSem: Extract<SemType, { kind: 'record' }>, recVal: CanonValue): void => {
    if (recSem.where === undefined) return;
    const ownerArea = (recSem.area !== undefined ? program.areas.get(recSem.area) : undefined) ?? area;
    const ok = evalPureExpr(recSem.where, new Map(), ownerArea, program, recVal, depth + 1, { kind: 'bool' }, stateReader);
    if (ok.kind !== 'bool' || !ok.value) {
      throw new EvalAbortError(`Record "${recSem.name ?? '<anon>'}" violates its where invariant.`);
    }
  };

  switch (expr.kind) {
    case 'unit':
      return { kind: 'unit' };
    case 'bool':
      return { kind: 'bool', value: expr.value };
    case 'int':
      return { kind: 'int', value: expr.value };
    case 'decimal':
      return { kind: 'decimal', mantissa: expr.mantissa, scale: expr.scale };
    case 'combinator':
      return evalCombinatorExpr(expr, env, irArea, area, program, selfVal, depth, stateReader, evalIrExpr);
    case 'string':
      return { kind: 'string', value: expr.value };
    case 'none':
      return { kind: 'option', value: null };
    case 'local': {
      const bound = env.get(expr.name);
      if (bound === undefined) throw new EvalAbortError(`Unbound local variable "${expr.name}".`);
      return bound;
    }
    case 'self':
      if (selfVal === undefined) throw new EvalAbortError('"self" value is not bound.');
      return selfVal;
    case 'state_field':
      if (stateReader === undefined) throw new EvalAbortError('Impure state field read in pure evaluator.');
      return stateReader.readStateField(expr.field, expr.area);
    case 'unchanged_all':
      throw new EvalAbortError('Impure or temporal construct in pure evaluator.');
    case 'paren':
      return ev(expr.inner, env, expectedHint);
    case 'labeled':
      return ev(expr.expr, env, expectedHint);
    case 'field': {
      const target = ev(expr.target);
      if (target.kind === 'handle') {
        if (stateReader === undefined) throw new EvalAbortError('Entity field read requires state reader hooks.');
        return stateReader.readEntityField(target, expr.field, expr.targetArea);
      }
      if (target.kind === 'interval') {
        if (expr.field === 'start') return target.start;
        if (expr.field === 'end') return target.end;
        throw new EvalAbortError(`Missing field "${expr.field}" on Interval.`);
      }
      if (target.kind !== 'record') throw new EvalAbortError(`Field access on non-record value ${target.kind}.`);
      const f = target.fields.find(entry => entry.name === expr.field);
      if (f === undefined) throw new EvalAbortError(`Missing field "${expr.field}".`);
      return f.value;
    }
    case 'record_lit': {
      const hintU = expectedHint !== undefined ? unwrapType(expectedHint) : undefined;
      const recHint = expr.typeName === undefined && hintU?.kind === 'record' ? hintU : undefined;
      const valByField = new Map<string, CanonValue>();
      for (const f of expr.fields) {
        valByField.set(f.name, ev(f.value, env, expr.schema?.get(f.name) ?? recHint?.fields.get(f.name)));
      }
      if (recHint !== undefined) {
        const fields: { name: string; value: CanonValue }[] = [];
        for (const k of recHint.fields.keys()) {
          const val = valByField.get(k);
          if (val !== undefined) fields.push({ name: k, value: val });
        }
        const recVal: CanonValue = { kind: 'record', ...(recHint.name !== undefined ? { typeName: recHint.name } : {}), fields };
        assertRecordWhere(recHint, recVal);
        return recVal;
      }
      const builtRec: CanonValue = {
        kind: 'record',
        ...(expr.typeName !== undefined ? { typeName: expr.typeName } : {}),
        fields: expr.fields.map(f => ({ name: f.name, value: valByField.get(f.name)! })),
      };
      const builtSem = unwrapType(expr.type);
      if (builtSem.kind === 'record') assertRecordWhere(builtSem, builtRec);
      return builtRec;
    }
    case 'record_update': {
      const target = ev(expr.target);
      if (target.kind !== 'record') throw new EvalAbortError(`"with" update on non-record value ${target.kind}.`);
      const targetSem =
        target.typeName !== undefined
          ? unwrapType(lookupType(area, target.typeName)?.semType ?? { kind: 'error' })
          : expectedHint !== undefined
            ? unwrapType(expectedHint)
            : undefined;
      const recSem = targetSem?.kind === 'record' ? targetSem : undefined;
      const updates = new Map<string, CanonValue>();
      for (const f of expr.fields) {
        updates.set(f.name, ev(f.value, env, expr.schema?.get(f.name) ?? recSem?.fields.get(f.name)));
      }
      const updatedRec: CanonValue = {
        kind: 'record',
        ...(target.typeName !== undefined ? { typeName: target.typeName } : {}),
        fields: target.fields.map(f => ({ name: f.name, value: updates.get(f.name) ?? f.value })),
      };
      if (recSem !== undefined) assertRecordWhere(recSem, updatedRec);
      return updatedRec;
    }
    case 'set_lit':
    case 'list_lit': {
      const k = expr.kind === 'set_lit' ? 'set' : 'list';
      const hintU = expectedHint !== undefined ? unwrapType(expectedHint) : undefined;
      let elemHint: SemType | undefined =
        expr.elemType.kind !== 'error' && expr.elemType.kind !== 'never'
          ? expr.elemType
          : hintU?.kind === k && hintU.elem.kind !== 'error' && hintU.elem.kind !== 'never'
            ? hintU.elem
            : undefined;
      if (elemHint === undefined) {
        for (const el of expr.elements) {
          if (!isIrPotentiallyAmbiguous(el)) {
            elemHint = canonValueToSemTypeHint(ev(el, env, undefined), area, program);
            if (elemHint !== undefined) break;
          }
        }
      }
      const vals = expr.elements.map(el => ev(el, env, elemHint));
      return k === 'set' ? makeCanonSet(vals) : { kind: 'list', elements: vals };
    }
    case 'map_of':
      return evalMapOfIrExpr(expr, env, irArea, area, program, selfVal, depth, stateReader, evalIrExpr);
    case 'tuple_proj': {
      const target = ev(expr.target);
      if (target.kind !== 'tuple') throw new EvalAbortError(`Tuple projection on non-tuple ${target.kind}.`);
      const el = target.elements[expr.index];
      if (el === undefined) throw new EvalAbortError(`Tuple index ${expr.index} out of bounds.`);
      return el;
    }
    case 'tuple_lit':
      return { kind: 'tuple', elements: expr.elements.map(el => ev(el)) };
    case 'set_comp':
    case 'list_comp': {
      const label = expr.kind === 'set_comp' ? 'Set' : 'List';
      const src = ev(expr.iter);
      if (src.kind !== 'list' && src.kind !== 'set') throw new EvalAbortError(`${label} comprehension source is not List/Set (${src.kind}).`);
      const out: CanonValue[] = [];
      for (const item of src.elements) {
        const nextEnv = new Map(env);
        nextEnv.set(expr.item, item);
        if (expr.where !== undefined) {
          const keep = ev(expr.where, nextEnv);
          if (keep.kind !== 'bool' || !keep.value) continue;
        }
        out.push(ev(expr.expr, nextEnv));
      }
      return expr.kind === 'set_comp' ? makeCanonSet(out) : { kind: 'list', elements: out };
    }
    case 'closure':
      return evalClosureExpr(expr, env, irArea, area, program, selfVal, depth, stateReader, evalIrExpr);
    case 'terminal':
    case 'join_over':
      return evalV08BuiltinIrExpr({ expr, env, irArea, area, program, selfVal, depth, stateReader, evalExpr: evalIrExpr });
    case 'quantified':
      return evalQuantifiedIrExpr(expr, env, irArea, area, program, selfVal, depth, stateReader, evalIrExpr);
    case 'unary': {
      const val = ev(expr.operand, env, expr.op === '-' ? expectedHint : undefined);
      if (expr.op === 'not') {
        if (val.kind !== 'bool') throw new EvalAbortError('Unary not requires bool.');
        return { kind: 'bool', value: !val.value };
      }
      if (val.kind === 'duration') return { kind: 'duration', ticks: -val.ticks };
      if (val.kind === 'decimal') return negDecimal(val);
      if (val.kind !== 'int') throw new EvalAbortError('Unary - requires int, decimal, or duration.');
      return { kind: 'int', value: -val.value };
    }
    case 'binary':
      return evalIrBinary(expr, env, irArea, area, program, selfVal, depth, stateReader, evalIrExpr);
    case 'if': {
      const cond = ev(expr.cond);
      if (cond.kind !== 'bool') throw new EvalAbortError('if condition must be Bool.');
      stateReader?.onTraceHit?.(`if:${expr.span.start.line}:${expr.span.start.col}:${cond.value ? 'T' : 'F'}`);
      return cond.value ? ev(expr.thenExpr, env, expectedHint) : ev(expr.elseExpr, env, expectedHint);
    }
    case 'let': {
      const boundVal = ev(expr.value, env, expr.declaredType);
      if (expr.needsRefinement && expr.declaredType !== undefined) {
        const res = checkValueMatchesType(
          boundVal,
          expr.declaredType,
          area,
          program,
          stateReader,
          undefined,
          (whereExpr, ownerArea, prog, selfV, hooks) =>
            evalPureExpr(whereExpr, new Map(), ownerArea, prog, selfV, depth + 1, { kind: 'bool' }, hooks),
        );
        if (!res.ok) throw new EvalAbortError(`let ${expr.name}: ${res.message}`);
      }
      const nextEnv = new Map(env);
      nextEnv.set(expr.name, boundVal);
      return ev(expr.body, nextEnv, expectedHint);
    }
    case 'match': {
      const scrVal = ev(expr.scrutinee);
      for (let armIdx = 0; armIdx < expr.arms.length; armIdx++) {
        const arm = expr.arms[armIdx]!;
        const matched = matchIrPattern(arm.pattern, scrVal);
        if (matched !== null) {
          stateReader?.onTraceHit?.(`match:${expr.span.start.line}:${expr.span.start.col}:${armIdx}`);
          const nextEnv = new Map(env);
          for (const [k, v] of matched) nextEnv.set(k, v);
          return ev(arm.expr, nextEnv, expectedHint);
        }
      }
      throw new EvalAbortError('Non-exhaustive match evaluated at runtime.');
    }
    case 'builtin':
      return evalIrBuiltin(expr.name, expr.args, env, irArea, area, program, selfVal, depth, expectedHint, stateReader, evalIrExpr);
    case 'call':
      return evalIrCall(expr, env, irArea, area, program, selfVal, depth, stateReader, expectedHint, evalIrExpr, evalIrRule);
    case 'ctor_ref': {
      const u = unwrapType(expr.type);
      const ownerArea = u.kind === 'enum' || u.kind === 'lattice' ? u.area : irArea.areaName;
      if (expr.ctorKind === 'enum') {
        const intValue = u.kind === 'enum' || u.kind === 'subset' ? u.intValues?.get(expr.memberOrVariant) : undefined;
        return {
          kind: 'enum',
          area: ownerArea,
          name: expr.typeName,
          member: expr.memberOrVariant,
          ordinal: expr.ordinal,
          ...(intValue !== undefined ? { intValue } : {}),
        };
      }
      if (expr.ctorKind === 'lattice')
        return { kind: 'lattice', area: ownerArea, name: expr.typeName, member: expr.memberOrVariant, ordinal: expr.ordinal };
      return { kind: 'union', typeName: expr.typeName, variant: expr.memberOrVariant, ordinal: expr.ordinal, args: [] };
    }
    case 'type_ref':
      throw new EvalAbortError(`Cannot evaluate type reference "${expr.name}" as a value.`);
    case 'unresolved':
      if (expr.segments.length === 1 && env.has(expr.segments[0]!)) return env.get(expr.segments[0]!)!;
      return resolveUnresolvedConstructor(expr.segments, expr.span, area, program, expectedHint);
    case 'hole':
      throw new UnresolvedHoleError(expr.question);
  }
}

/** Evaluates a Core IR rule/grid `IrOutcome` (aborting on unresolved `?` holes). */
export function evalIrOutcome(
  outcome: IrOutcome,
  env: ReadonlyMap<string, CanonValue>,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  depth: number,
  stateReader?: StateReaderHooks,
  expectedHint?: SemType,
): CanonValue {
  if (outcome.kind === 'hole') throw new UnresolvedHoleError(outcome.question);
  return evalIrExpr(outcome.expr, env, irArea, area, program, undefined, depth, stateReader, expectedHint);
}

const activeRecRuleBudgets = new Map<string, number>();

function recRuleSccKey(rule: IrRule): string {
  const members = rule.recScc !== undefined && rule.recScc.length > 0 ? [...rule.recScc].sort().join(',') : rule.name;
  return `${rule.area}::${members}`;
}

/** Unified Core IR executor for both `RuleDecl` and `GridDecl` (`IrRule`). */
export function evalIrRule(
  rule: IrRule,
  argVals: readonly CanonValue[],
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  depth: number,
  stateReader?: StateReaderHooks,
): CanonValue {
  if (depth > 256) throw new EvalAbortError('Maximum evaluation recursion depth exceeded.');
  if (rule.isRec === true && rule.maxDepth !== undefined) {
    const sccKey = recRuleSccKey(rule);
    const prev = activeRecRuleBudgets.get(sccKey);
    const next = prev === undefined ? rule.maxDepth : prev - 1;
    if (next < 0) {
      throw new EvalAbortError(`rec rule "${rule.name}" exceeded depth ${rule.maxDepth}`);
    }
    activeRecRuleBudgets.set(sccKey, next);
    try {
      return evalIrRuleBody(rule, argVals, irArea, area, program, depth, stateReader);
    } finally {
      if (prev === undefined) activeRecRuleBudgets.delete(sccKey);
      else activeRecRuleBudgets.set(sccKey, prev);
    }
  }
  return evalIrRuleBody(rule, argVals, irArea, area, program, depth, stateReader);
}

function evalIrRuleBody(
  rule: IrRule,
  argVals: readonly CanonValue[],
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  depth: number,
  stateReader?: StateReaderHooks,
): CanonValue {
  const callEnv = new Map<string, CanonValue>();
  for (let i = 0; i < rule.params.length; i++) callEnv.set(rule.params[i]!.name, argVals[i]!);
  if (rule.body.kind === 'expr') {
    return evalIrExpr(rule.body.expr, callEnv, irArea, area, program, undefined, depth, stateReader, rule.returnType);
  }
  const label = rule.sourceKind === 'grid' ? 'Grid' : 'Rule';
  for (const sk of rule.body.skips) {
    const skipped = evalIrExpr(sk.condition, callEnv, irArea, area, program, undefined, depth, stateReader);
    if (skipped.kind === 'bool' && skipped.value) throw new EvalAbortError(`${label} "${rule.name}" hit a skipped input.`);
  }
  for (let brIdx = 0; brIdx < rule.body.branches.length; brIdx++) {
    const branch = rule.body.branches[brIdx]!;
    let branchEnv = callEnv;
    if (branch.patterns !== undefined) {
      let matched = true;
      let nextEnv: Map<string, CanonValue> | undefined;
      for (let i = 0; i < branch.patterns.length; i++) {
        const bindings = matchIrPattern(branch.patterns[i]!, argVals[i]!);
        if (bindings === null) {
          matched = false;
          break;
        }
        if (bindings.size > 0) {
          nextEnv ??= new Map(callEnv);
          for (const [k, v] of bindings) nextEnv.set(k, v);
        }
      }
      if (!matched) continue;
      if (nextEnv !== undefined) branchEnv = nextEnv;
    }
    if (branch.condition !== undefined) {
      const cond = evalIrExpr(branch.condition, branchEnv, irArea, area, program, undefined, depth, stateReader);
      if (cond.kind !== 'bool' || !cond.value) continue;
    }
    stateReader?.onTraceHit?.(`rule:${rule.area}::${rule.name}:b${brIdx}`);
    return evalIrOutcome(branch.outcome, branchEnv, irArea, area, program, depth, stateReader, rule.returnType);
  }
  if (rule.body.otherwise !== undefined) {
    stateReader?.onTraceHit?.(`rule:${rule.area}::${rule.name}:otherwise`);
    return evalIrOutcome(rule.body.otherwise, callEnv, irArea, area, program, depth, stateReader, rule.returnType);
  }
  throw new EvalAbortError(
    rule.sourceKind === 'grid' ? `Grid "${rule.name}" had no matching row.` : `Rule "${rule.name}" had no matching clause.`,
  );
}

/** Evaluates a pure (or state-reader-hooked) AST expression via cached Core IR lowering. */
export function evalPureExpr(
  expr: Expr,
  env: ReadonlyMap<string, CanonValue>,
  area: AreaEnv,
  program: ProgramEnv,
  selfVal?: CanonValue,
  depth = 0,
  expectedHint?: SemType,
  stateReader?: StateReaderHooks,
): CanonValue {
  if (depth > 256) throw new EvalAbortError('Maximum evaluation recursion depth exceeded.');
  const irArea = getOrLowerArea(area, program);
  const irExpr = resolveIrExprForPureEval(expr, env, irArea, area, program, selfVal, expectedHint);
  return evalIrExpr(irExpr, env, irArea, area, program, selfVal, depth, stateReader, expectedHint);
}
