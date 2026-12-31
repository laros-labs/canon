/**
 * Pure Core IR expression (`IrExpr`) -> SMT-LIB2 `SmtTerm` lowering with control flow
 * (`if`/`let`/`match`), structured literals, and bounded pure `rule`/`grid` inlining.
 *
 * Returns explicit `{ supported: false, reason }` for unsupported constructs (never drops constraints).
 *
 * Pure module — zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { AreaEnv, ProgramEnv } from '../env.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import type { IrExpr, IrRule } from '../ir/types.ts';
import { unwrapType, type SemType } from '../types.ts';
import { lowerBinaryToSmt, lowerBuiltinToSmt } from './lower-ops.ts';
import { lowerIrPatListToSmt, lowerIrPatToSmt } from './lower-pat.ts';
import {
  createSmtLowerContext,
  declareSmtVar,
  resolveFiniteSetDomain,
  smtTermEquals,
  smtTermIte,
  type FiniteSetBit,
  type SmtLowerContext,
  type SmtTerm,
} from './lower-type.ts';
import { smtIntLit, smtNot, smtOr, smtStringLit } from './sexpr.ts';
import type { SmtLowerResult } from './types.ts';

export interface SmtEnv {
  readonly locals: ReadonlyMap<string, SmtTerm>;
  readonly self?: SmtTerm;
  readonly inlineDepth: number;
  readonly currentArea: AreaEnv;
  readonly recBudgets?: ReadonlyMap<string, number>;
}

const MAX_SMT_REC_UNROLL_STEPS = 512;

function smtRecRuleSccKey(rule: IrRule): string {
  const members = rule.recScc !== undefined && rule.recScc.length > 0 ? [...rule.recScc].sort().join(',') : rule.name;
  return `${rule.area}::${members}`;
}

export function createSmtContextWithWhere(area: AreaEnv, program: ProgramEnv, maxInlineDepth = 8): SmtLowerContext {
  return createSmtLowerContext(area, program, maxInlineDepth, (irWhere, selfTerm, ownerArea, ctx) =>
    lowerIrExprToSmt(irWhere, { locals: new Map(), self: selfTerm, inlineDepth: 0, currentArea: ownerArea }, ctx),
  );
}

function inlinePureRuleCall(
  irRule: IrRule,
  ownerArea: AreaEnv,
  argTerms: readonly SmtTerm[],
  env: SmtEnv,
  ctx: SmtLowerContext,
): SmtLowerResult<SmtTerm> {
  if (irRule.purity !== 'pure') {
    return { supported: false, reason: `Cannot inline StateReader rule "${irRule.name}" in pure SMT.` };
  }
  let nextRecBudgets = env.recBudgets;
  let nextInlineDepth = env.inlineDepth + 1;
  if (irRule.isRec === true && irRule.maxDepth !== undefined) {
    const sccKey = smtRecRuleSccKey(irRule);
    const prevRem = env.recBudgets?.get(sccKey);
    const nextRem = prevRem === undefined ? irRule.maxDepth : prevRem - 1;
    if (nextRem < 0) {
      const truncTerm = declareSmtVar(`rec_trunc_${irRule.name}`, irRule.returnType, ctx);
      if (!truncTerm.supported) return truncTerm;
      ctx.recTruncatedDepth =
        ctx.recTruncatedDepth === undefined ? irRule.maxDepth : Math.min(ctx.recTruncatedDepth, irRule.maxDepth);
      ctx.recTruncatedRuleNames.add(irRule.name);
      return truncTerm;
    }
    ctx.recUnrollSteps += 1;
    if (ctx.recUnrollSteps > MAX_SMT_REC_UNROLL_STEPS) {
      return {
        supported: false,
        reason: `Recursive rule "${irRule.name}" exceeded SMT unrolling budget (${MAX_SMT_REC_UNROLL_STEPS}).`,
      };
    }
    const updated = new Map(env.recBudgets);
    updated.set(sccKey, nextRem);
    nextRecBudgets = updated;
    nextInlineDepth = env.inlineDepth;
  } else if (env.inlineDepth >= ctx.maxInlineDepth) {
    return { supported: false, reason: `Rule inlining depth exceeded (${ctx.maxInlineDepth}) on "${irRule.name}".` };
  }
  const locals = new Map<string, SmtTerm>();
  for (let i = 0; i < irRule.params.length; i++) {
    locals.set(irRule.params[i]!.name, argTerms[i]!);
  }
  const nextEnv: SmtEnv = {
    locals,
    inlineDepth: nextInlineDepth,
    currentArea: ownerArea,
    ...(nextRecBudgets !== undefined ? { recBudgets: nextRecBudgets } : {}),
  };

  if (irRule.body.kind === 'expr') {
    return lowerIrExprToSmt(irRule.body.expr, nextEnv, ctx);
  }
  if (irRule.body.skips.length > 0) {
    return {
      supported: false,
      reason: `Cannot inline rule/grid "${irRule.name}" with skip-when clauses in SMT.`,
    };
  }

  const branches = irRule.body.branches;
  if (branches.length === 0) return { supported: false, reason: `Rule "${irRule.name}" has no branches.` };

  let acc: SmtTerm | undefined;
  if (irRule.body.otherwise !== undefined) {
    if (irRule.body.otherwise.kind !== 'expr') return { supported: false, reason: `Unresolved hole in "${irRule.name}".` };
    const ow = lowerIrExprToSmt(irRule.body.otherwise.expr, nextEnv, ctx);
    if (!ow.supported) return ow;
    acc = ow.value;
  }

  for (let i = branches.length - 1; i >= 0; i--) {
    const br = branches[i]!;
    if (br.outcome.kind !== 'expr') return { supported: false, reason: `Unresolved hole in "${irRule.name}".` };
    let cond = 'true';
    const branchLocals = new Map(locals);
    if (br.patterns !== undefined) {
      const pm = lowerIrPatListToSmt(br.patterns, argTerms, ctx);
      if (!pm.supported) return pm;
      cond = pm.value.cond;
      for (const [k, v] of pm.value.bindings) branchLocals.set(k, v);
    } else if (br.condition !== undefined) {
      const c = lowerIrExprToSmt(br.condition, nextEnv, ctx);
      if (!c.supported) return c;
      if (c.value.kind !== 'bool') return { supported: false, reason: 'Rule branch condition did not lower to Bool.' };
      cond = c.value.expr;
    }
    const val = lowerIrExprToSmt(br.outcome.expr, { ...nextEnv, locals: branchLocals }, ctx);
    if (!val.supported) return val;
    if (acc === undefined) {
      acc = val.value;
    } else {
      const merged = smtTermIte(cond, val.value, acc);
      if (!merged.supported) return merged;
      acc = merged.value;
    }
  }
  return acc !== undefined ? { supported: true, value: acc } : { supported: false, reason: `Empty rule "${irRule.name}".` };
}

function lowerDefaultPlaceholder(type: SemType, ctx: SmtLowerContext): SmtLowerResult<SmtTerm> {
  const u = unwrapType(type);
  switch (u.kind) {
    case 'bool':
      return { supported: true, value: { kind: 'bool', expr: 'false', type } };
    case 'int':
      return { supported: true, value: { kind: 'int', expr: '0', type } };
    case 'refined':
      if (u.base === 'int') return { supported: true, value: { kind: 'int', expr: smtIntLit(BigInt(u.min ?? 0)), type } };
      ctx.usesStrings = true;
      return { supported: true, value: { kind: 'string', expr: '""', type } };
    case 'string':
      ctx.usesStrings = true;
      return { supported: true, value: { kind: 'string', expr: '""', type } };
    case 'enum':
    case 'lattice':
      return { supported: true, value: { kind: 'enum', expr: '0', type, members: u.members, area: u.area, name: u.name } };
    case 'decimal':
      return { supported: true, value: { kind: 'decimal', expr: '0', precision: u.precision, scale: u.scale, type } };
    case 'interval': {
      const elem = lowerDefaultPlaceholder(u.elem, ctx);
      if (!elem.supported) return elem;
      return { supported: true, value: { kind: 'interval', start: elem.value, end: elem.value, type } };
    }
    case 'tuple': {
      const elements: SmtTerm[] = [];
      for (const el of u.elems) {
        const sub = lowerDefaultPlaceholder(el, ctx);
        if (!sub.supported) return sub;
        elements.push(sub.value);
      }
      return { supported: true, value: { kind: 'tuple', elements, type } };
    }
    case 'record': {
      const fields = new Map<string, SmtTerm>();
      for (const [k, ft] of u.fields) {
        const sub = lowerDefaultPlaceholder(ft, ctx);
        if (!sub.supported) return sub;
        fields.set(k, sub.value);
      }
      return { supported: true, value: { kind: 'record', fields, type } };
    }
    case 'set': {
      const dom = resolveFiniteSetDomain(u.elem, ctx.program);
      if (dom === null) return { supported: false, reason: 'Cannot build placeholder for non-finite Set.' };
      return {
        supported: true,
        value: { kind: 'finite_set', elemType: u.elem, type, bits: dom.map(d => ({ ...d, bit: 'false' })) },
      };
    }
    default:
      return { supported: false, reason: `Unsupported Option element type "${u.kind}" for none placeholder.` };
  }
}

/** Lowers a Core IR expression (`IrExpr`) into an {@link SmtTerm}. */
export function lowerIrExprToSmt(expr: IrExpr, env: SmtEnv, ctx: SmtLowerContext): SmtLowerResult<SmtTerm> {
  const lowerSub = (sub: IrExpr): SmtLowerResult<SmtTerm> => lowerIrExprToSmt(sub, env, ctx);

  switch (expr.kind) {
    case 'paren':
      return lowerSub(expr.inner);
    case 'labeled':
      return lowerSub(expr.expr);
    case 'unit':
      return { supported: true, value: { kind: 'unit', type: expr.type } };
    case 'bool':
      return { supported: true, value: { kind: 'bool', expr: expr.value ? 'true' : 'false', type: expr.type } };
    case 'int':
      return { supported: true, value: { kind: 'int', expr: smtIntLit(expr.value), type: expr.type } };
    case 'decimal': {
      const u = unwrapType(expr.type);
      const precision = u.kind === 'decimal' ? u.precision : Math.max(expr.scale, 18);
      return { supported: true, value: { kind: 'decimal', expr: smtIntLit(expr.mantissa), precision, scale: expr.scale, type: expr.type } };
    }
    case 'string':
      ctx.usesStrings = true;
      return { supported: true, value: { kind: 'string', expr: smtStringLit(expr.value), type: expr.type } };
    case 'none': {
      const u = unwrapType(expr.type);
      if (u.kind !== 'option') return { supported: false, reason: 'none literal without Option type.' };
      const placeholder = lowerDefaultPlaceholder(u.elem, ctx);
      if (!placeholder.supported) return placeholder;
      return { supported: true, value: { kind: 'option', isSome: 'false', value: placeholder.value, type: expr.type } };
    }
    case 'local': {
      const found = env.locals.get(expr.name);
      if (found === undefined) return { supported: false, reason: `Unbound local "${expr.name}" in SMT lowering.` };
      return { supported: true, value: found };
    }
    case 'self':
      if (env.self === undefined) return { supported: false, reason: 'Unbound "self" in SMT lowering.' };
      return { supported: true, value: env.self };
    case 'ctor_ref': {
      if (expr.ctorKind === 'enum' || expr.ctorKind === 'lattice') {
        const u = unwrapType(expr.type);
        const members = u.kind === 'enum' || u.kind === 'lattice' ? u.members : [expr.memberOrVariant];
        const areaName = u.kind === 'enum' || u.kind === 'lattice' ? u.area : env.currentArea.areaName;
        const intValues = u.kind === 'enum' ? u.intValues : undefined;
        return {
          supported: true,
          value: {
            kind: 'enum',
            expr: String(expr.ordinal),
            type: expr.type,
            members,
            area: areaName,
            name: expr.typeName,
            ...(expr.ctorKind === 'lattice' ? { isLattice: true } : {}),
            ...(u.kind === 'lattice' && u.leqMatrix !== undefined ? { leqMatrix: u.leqMatrix } : {}),
            ...(intValues !== undefined ? { intValues } : {}),
          },
        };
      }
      return { supported: false, reason: `Union ctor "${expr.memberOrVariant}" is outside the supported SMT fragment.` };
    }
    case 'field': {
      const tgt = lowerSub(expr.target);
      if (!tgt.supported) return tgt;
      if (tgt.value.kind !== 'record') return { supported: false, reason: `Field projection ".${expr.field}" requires record SMT term.` };
      const fv = tgt.value.fields.get(expr.field);
      return fv !== undefined ? { supported: true, value: fv } : { supported: false, reason: `Unknown field "${expr.field}".` };
    }
    case 'tuple_proj': {
      const tgt = lowerSub(expr.target);
      if (!tgt.supported) return tgt;
      if (tgt.value.kind !== 'tuple' || expr.index >= tgt.value.elements.length) {
        return { supported: false, reason: `Tuple projection .${expr.index} out of bounds.` };
      }
      return { supported: true, value: tgt.value.elements[expr.index]! };
    }
    case 'record_lit': {
      const fields = new Map<string, SmtTerm>();
      for (const f of expr.fields) {
        const lv = lowerSub(f.value);
        if (!lv.supported) return lv;
        fields.set(f.name, lv.value);
      }
      return { supported: true, value: { kind: 'record', fields, type: expr.type } };
    }
    case 'record_update': {
      const tgt = lowerSub(expr.target);
      if (!tgt.supported) return tgt;
      if (tgt.value.kind !== 'record') return { supported: false, reason: 'record_update requires record target.' };
      const fields = new Map(tgt.value.fields);
      for (const f of expr.fields) {
        const lv = lowerSub(f.value);
        if (!lv.supported) return lv;
        fields.set(f.name, lv.value);
      }
      return { supported: true, value: { kind: 'record', fields, type: expr.type } };
    }
    case 'tuple_lit': {
      const elements: SmtTerm[] = [];
      for (const el of expr.elements) {
        const le = lowerSub(el);
        if (!le.supported) return le;
        elements.push(le.value);
      }
      return { supported: true, value: { kind: 'tuple', elements, type: expr.type } };
    }
    case 'set_lit': {
      const dom = resolveFiniteSetDomain(expr.elemType, ctx.program);
      if (dom === null) return { supported: false, reason: 'set_lit over non-finite element type is unsupported in SMT.' };
      const elems: SmtTerm[] = [];
      for (const el of expr.elements) {
        const le = lowerSub(el);
        if (!le.supported) return le;
        elems.push(le.value);
      }
      const bits: FiniteSetBit[] = [];
      for (const d of dom) {
        const dTerm: SmtTerm =
          d.value.kind === 'bool'
            ? { kind: 'bool', expr: d.value.value ? 'true' : 'false', type: expr.elemType }
            : { kind: 'enum', expr: String(d.ordinal), type: expr.elemType, members: [], area: '', name: '' };
        const eqs: string[] = [];
        for (const el of elems) {
          const eq = smtTermEquals(el, dTerm);
          if (!eq.supported) return eq;
          eqs.push(eq.value);
        }
        bits.push({ member: d.member, ordinal: d.ordinal, bit: smtOr(eqs), value: d.value });
      }
      return { supported: true, value: { kind: 'finite_set', bits, elemType: expr.elemType, type: expr.type } };
    }
    case 'unary': {
      const op = lowerSub(expr.operand);
      if (!op.supported) return op;
      if (expr.op === 'not') {
        if (op.value.kind !== 'bool') return { supported: false, reason: 'Unary not requires Bool.' };
        return { supported: true, value: { kind: 'bool', expr: smtNot(op.value.expr), type: expr.type } };
      }
      if (op.value.kind === 'int') return { supported: true, value: { kind: 'int', expr: `(- ${op.value.expr})`, type: expr.type } };
      if (op.value.kind === 'decimal') return { supported: true, value: { ...op.value, expr: `(- ${op.value.expr})` } };
      return { supported: false, reason: `Unary minus on "${op.value.kind}" unsupported in SMT.` };
    }
    case 'binary':
      return lowerBinaryToSmt(expr, lowerSub, ctx);
    case 'if': {
      const c = lowerSub(expr.cond);
      if (!c.supported) return c;
      if (c.value.kind !== 'bool') return { supported: false, reason: 'if condition did not lower to Bool.' };
      const t = lowerSub(expr.thenExpr);
      if (!t.supported) return t;
      const f = lowerSub(expr.elseExpr);
      if (!f.supported) return f;
      return smtTermIte(c.value.expr, t.value, f.value);
    }
    case 'let': {
      const val = lowerSub(expr.value);
      if (!val.supported) return val;
      const nextLocals = new Map(env.locals);
      nextLocals.set(expr.name, val.value);
      return lowerIrExprToSmt(expr.body, { ...env, locals: nextLocals }, ctx);
    }
    case 'match': {
      const scrut = lowerSub(expr.scrutinee);
      if (!scrut.supported) return scrut;
      if (expr.arms.length === 0) return { supported: false, reason: 'Empty match expression.' };
      let acc: SmtTerm | undefined;
      for (let i = expr.arms.length - 1; i >= 0; i--) {
        const arm = expr.arms[i]!;
        const pm = lowerIrPatToSmt(arm.pattern, scrut.value, ctx);
        if (!pm.supported) return pm;
        const armLocals = new Map(env.locals);
        for (const [k, v] of pm.value.bindings) armLocals.set(k, v);
        const body = lowerIrExprToSmt(arm.expr, { ...env, locals: armLocals }, ctx);
        if (!body.supported) return body;
        if (acc === undefined) {
          acc = body.value;
        } else {
          const merged = smtTermIte(pm.value.cond, body.value, acc);
          if (!merged.supported) return merged;
          acc = merged.value;
        }
      }
      return acc !== undefined ? { supported: true, value: acc } : { supported: false, reason: 'Empty match.' };
    }
    case 'builtin':
      return lowerBuiltinToSmt(expr.name, expr.args, expr.type, lowerSub, ctx);
    case 'call': {
      if (expr.target.kind === 'builtin') {
        return lowerBuiltinToSmt(expr.target.name, expr.args, expr.type, lowerSub, ctx);
      }
      if (expr.target.kind === 'rule' || expr.target.kind === 'grid') {
        const ownerArea = (expr.target.area !== undefined ? ctx.program.areas.get(expr.target.area) : undefined) ?? env.currentArea;
        const irArea = getOrLowerArea(ownerArea, ctx.program);
        const irRule = irArea.rulesByName.get(expr.target.name);
        if (irRule === undefined) return { supported: false, reason: `Rule "${expr.target.name}" not found in IR.` };
        const argTerms: SmtTerm[] = [];
        for (const a of expr.args) {
          const la = lowerSub(a);
          if (!la.supported) return la;
          argTerms.push(la.value);
        }
        return inlinePureRuleCall(irRule, ownerArea, argTerms, env, ctx);
      }
      return { supported: false, reason: `Call target "${expr.target.kind}:${expr.target.name}" is outside the supported SMT fragment.` };
    }
    default:
      return { supported: false, reason: `IR expression kind "${expr.kind}" is outside the supported SMT fragment.` };
  }
}
