/**
 * Pure SMT-LIB2 expression, pattern, builtin, and effect lowering for Z3-BMC.
 *
 * Zero `node:*`, `bun:*`, or `typescript` imports.
 */

import { getOrLowerArea } from "../ir/lower.ts";
import type { IrExpr, IrPat } from "../ir/types.ts";
import { unwrapType, type SemType } from "../types.ts";
import type { ReachTraceQuestion } from "../verification/types.ts";
import type { BmcSymVal, BmcTypeLayout } from "./bmc-types.ts";
import {
  alignDecimalExprs,
  lowerTypeLayout,
  defaultSymForLayout,
  smtAnd,
  smtInt,
  smtOr,
  smtStr,
  stateFieldKey,
  symEq,
  symIte,
  type BmcCtx,
  type Res,
  type StepEnv,
} from "./bmc-layout.ts";
import {
  isIntConstantExpr,
  smtIndexOfRawExpr,
  smtIntToStrExpr,
  smtJoinLiteralExpr,
  smtSliceStrExpr,
  truncDivSmtExpr,
  truncModSmtExpr,
  unwrapIrListLit,
} from "./lower-ops.ts";
import { sumBoolTerms } from "./sexpr.ts";
import { encodeEnumIntValueExpr, encodeLatticeCompare } from "./term-ops.ts";

function compareBmcScalars(
  op: '<' | '<=' | '>' | '>=',
  l: Extract<BmcSymVal, { readonly kind: 'scalar' }>,
  r: Extract<BmcSymVal, { readonly kind: 'scalar' }>,
): Res<string> {
  if (l.layout.kind === 'decimal' && r.layout.kind === 'decimal') {
    const { lhs, rhs } = alignDecimalExprs(l.expr, l.layout.scale, r.expr, r.layout.scale);
    return { ok: true, value: `(${op} ${lhs} ${rhs})` };
  }
  if (l.layout.kind === 'lattice' && r.layout.kind === 'lattice') {
    const matrix = l.layout.leqMatrix ?? r.layout.leqMatrix;
    if (matrix === undefined) return { ok: false, reason: `Lattice "${l.layout.name}" lacks leqMatrix in BMC ordering.` };
    return { ok: true, value: encodeLatticeCompare(op, l.expr, r.expr, matrix) };
  }
  if (l.layout.kind === 'enum' && r.layout.kind === 'enum') {
    const lhs = encodeEnumIntValueExpr(l.expr, l.layout.members, l.layout.intValues);
    const rhs = encodeEnumIntValueExpr(r.expr, r.layout.members, r.layout.intValues);
    return { ok: true, value: `(${op} ${lhs} ${rhs})` };
  }
  if (l.sort === 'Int' && r.sort === 'Int') {
    return { ok: true, value: `(${op} ${l.expr} ${r.expr})` };
  }
  return { ok: false, reason: `Comparison "${op}" on "${l.layout.kind}" unsupported in BMC.` };
}

function lowerPatMatch(pat: IrPat, scrut: BmcSymVal, ctx: BmcCtx): Res<{ readonly cond: string; readonly bindings: Map<string, BmcSymVal> }> {
  const bindings = new Map<string, BmcSymVal>();
  switch (pat.kind) {
    case 'wildcard':
      return { ok: true, value: { cond: 'true', bindings } };
    case 'bool':
      return scrut.kind === 'scalar'
        ? { ok: true, value: { cond: `(= ${scrut.expr} ${pat.value ? 'true' : 'false'})`, bindings } }
        : { ok: false, reason: 'Bool pattern on non-bool.' };
    case 'none':
      return scrut.kind === 'option'
        ? { ok: true, value: { cond: `(not ${scrut.isSome})`, bindings } }
        : { ok: false, reason: 'None pattern on non-option.' };
    case 'some': {
      if (scrut.kind !== 'option') return { ok: false, reason: 'Some pattern on non-option.' };
      const inner = lowerPatMatch(pat.inner, scrut.elem, ctx);
      if (!inner.ok) return inner;
      return { ok: true, value: { cond: `(and ${scrut.isSome} ${inner.value.cond})`, bindings: inner.value.bindings } };
    }
    case 'binder': {
      bindings.set(pat.name, scrut);
      if (pat.subset) {
        const sub = unwrapType(pat.subset);
        if (sub.kind === 'subset' && scrut.kind === 'scalar') {
          const parentEntry = ctx.program.areas.get(sub.parentEnum.area)?.types.get(sub.parentEnum.name);
          const parentU = parentEntry ? unwrapType(parentEntry.semType) : undefined;
          if (parentU?.kind !== 'enum') {
            return { ok: false, reason: `Cannot resolve parent enum "${sub.parentEnum.area}::${sub.parentEnum.name}".` };
          }
          const ords = sub.members.map(m => parentU.members.indexOf(m)).filter(i => i >= 0);
          return { ok: true, value: { cond: smtOr(ords.map(o => `(= ${scrut.expr} ${smtInt(o)})`)), bindings } };
        }
      }
      return { ok: true, value: { cond: 'true', bindings } };
    }
    case 'variant': {
      if (pat.targetKind === 'enum' && scrut.kind === 'scalar' && pat.ordinal !== undefined) {
        return { ok: true, value: { cond: `(= ${scrut.expr} ${smtInt(pat.ordinal)})`, bindings } };
      }
      return { ok: false, reason: `Variant pattern "${pat.variantName}" unsupported in BMC.` };
    }
    case 'paren':
      return lowerPatMatch(pat.inner, scrut, ctx);
    default:
      return { ok: false, reason: `Pattern "${pat.kind}" unsupported in BMC.` };
  }
}

export function lowerExpr(expr: IrExpr, env: StepEnv, ctx: BmcCtx, question: ReachTraceQuestion, depth = 0): Res<BmcSymVal> {
  if (depth > 32) return { ok: false, reason: 'Expression depth limit exceeded in BMC.' };
  switch (expr.kind) {
    case 'unit':
      return { ok: true, value: { kind: 'unit' } };
    case 'bool':
      return { ok: true, value: { kind: 'scalar', sort: 'Bool', expr: expr.value ? 'true' : 'false', layout: { kind: 'bool', semType: expr.type } } };
    case 'int':
      return { ok: true, value: { kind: 'scalar', sort: 'Int', expr: smtInt(expr.value), layout: { kind: 'int', semType: expr.type } } };
    case 'decimal': {
      const u = unwrapType(expr.type);
      const prec = u.kind === 'decimal' ? u.precision : Math.max(expr.scale, 38);
      return { ok: true, value: { kind: 'scalar', sort: 'Int', expr: smtInt(expr.mantissa), layout: { kind: 'decimal', precision: prec, scale: expr.scale, semType: expr.type } } };
    }
    case 'string':
      ctx.usesStrings = true;
      return { ok: true, value: { kind: 'scalar', sort: 'String', expr: smtStr(expr.value), layout: { kind: 'string', semType: expr.type } } };
    case 'none': {
      const l = lowerTypeLayout(expr.type, ctx, question);
      if (!l.ok) return l;
      if (l.value.kind !== 'option') return { ok: false, reason: 'none has non-option type.' };
      return { ok: true, value: { kind: 'option', isSome: 'false', elem: defaultSymForLayout(l.value.elem), layout: l.value } };
    }
    case 'paren':
      return lowerExpr(expr.inner, env, ctx, question, depth + 1);
    case 'labeled':
      return lowerExpr(expr.expr, env, ctx, question, depth + 1);
    case 'local': {
      const found = env.locals.get(expr.name);
      return found ? { ok: true, value: found } : { ok: false, reason: `Unknown local "${expr.name}" in BMC.` };
    }
    case 'state_field': {
      const key = stateFieldKey(expr.area, expr.field);
      const found = env.stateVars.get(key);
      return found ? { ok: true, value: found } : { ok: false, reason: `Unknown state field "${key}" in BMC.` };
    }
    case 'ctor_ref': {
      const l = lowerTypeLayout(expr.type, ctx, question);
      if (!l.ok) return l;
      return { ok: true, value: { kind: 'scalar', sort: 'Int', expr: smtInt(expr.ordinal), layout: l.value } };
    }
    case 'tuple_lit': {
      const l = lowerTypeLayout(expr.type, ctx, question);
      if (!l.ok || l.value.kind !== 'tuple') return { ok: false, reason: 'Tuple literal type unsupported in BMC.' };
      const elems: BmcSymVal[] = [];
      for (const el of expr.elements) {
        const res = lowerExpr(el, env, ctx, question, depth + 1);
        if (!res.ok) return res;
        elems.push(res.value);
      }
      return { ok: true, value: { kind: 'tuple', elems, layout: l.value } };
    }
    case 'record_lit': {
      const l = lowerTypeLayout(expr.type, ctx, question);
      if (!l.ok || l.value.kind !== 'record') return { ok: false, reason: 'Record literal type unsupported in BMC.' };
      const fields: { name: string; val: BmcSymVal }[] = [];
      for (const f of l.value.fields) {
        const init = expr.fields.find(it => it.name === f.name);
        if (!init) return { ok: false, reason: `Missing field "${f.name}" in record literal.` };
        const res = lowerExpr(init.value, env, ctx, question, depth + 1);
        if (!res.ok) return res;
        fields.push({ name: f.name, val: res.value });
      }
      return { ok: true, value: { kind: 'record', fields, layout: l.value } };
    }
    case 'record_update': {
      const base = lowerExpr(expr.target, env, ctx, question, depth + 1);
      if (!base.ok || base.value.kind !== 'record') return { ok: false, reason: 'Record update unsupported in BMC.' };
      const updates = new Map<string, BmcSymVal>();
      for (const f of expr.fields) {
        const res = lowerExpr(f.value, env, ctx, question, depth + 1);
        if (!res.ok) return res;
        updates.set(f.name, res.value);
      }
      return {
        ok: true,
        value: {
          kind: 'record',
          fields: base.value.fields.map(f => ({ name: f.name, val: updates.get(f.name) ?? f.val })),
          layout: base.value.layout,
        },
      };
    }
    case 'set_lit': {
      const l = lowerTypeLayout(expr.type, ctx, question);
      if (!l.ok || l.value.kind !== 'set_enum') return { ok: false, reason: 'Dynamic set literal unsupported in BMC.' };
      const memberBits = l.value.members.map(() => 'false');
      for (const el of expr.elements) {
        const ev = lowerExpr(el, env, ctx, question, depth + 1);
        if (!ev.ok || ev.value.kind !== 'scalar') return { ok: false, reason: 'Set literal element unsupported in BMC.' };
        for (let i = 0; i < l.value.members.length; i++) {
          memberBits[i] = smtOr([memberBits[i]!, `(= ${ev.value.expr} ${smtInt(i)})`]);
        }
      }
      return { ok: true, value: { kind: 'set_enum', bits: memberBits, layout: l.value } };
    }
    case 'field': {
      const tgt = lowerExpr(expr.target, env, ctx, question, depth + 1);
      if (!tgt.ok) return tgt;
      if (tgt.value.kind === 'record') {
        const f = tgt.value.fields.find(it => it.name === expr.field);
        return f ? { ok: true, value: f.val } : { ok: false, reason: `Unknown record field "${expr.field}".` };
      }
      if (expr.targetKind === 'entity' && tgt.value.kind === 'scalar') {
        const entName = expr.targetName ?? (unwrapType(expr.target.type).kind === 'entity' ? (unwrapType(expr.target.type) as { name: string }).name : '');
        const pool = env.entities.get(entName);
        const fVals = pool?.fields.get(expr.field);
        if (!pool || !fVals || fVals.length === 0) return { ok: false, reason: `Unknown entity field "${entName}.${expr.field}" in BMC.` };
        let acc = fVals[0]!;
        for (let s = 1; s < fVals.length; s++) {
          acc = symIte(`(= ${tgt.value.expr} ${smtInt(s + 1)})`, fVals[s]!, acc);
        }
        return { ok: true, value: acc };
      }
      return { ok: false, reason: `Field access on "${expr.targetKind}.${expr.field}" unsupported in BMC.` };
    }
    case 'tuple_proj': {
      const tgt = lowerExpr(expr.target, env, ctx, question, depth + 1);
      if (!tgt.ok || tgt.value.kind !== 'tuple') return { ok: false, reason: 'Tuple projection unsupported.' };
      return { ok: true, value: tgt.value.elems[expr.index]! };
    }
    case 'unary': {
      const op = lowerExpr(expr.operand, env, ctx, question, depth + 1);
      if (!op.ok || op.value.kind !== 'scalar') return { ok: false, reason: 'Unary operand unsupported in BMC.' };
      if (expr.op === 'not') return { ok: true, value: { kind: 'scalar', sort: 'Bool', expr: `(not ${op.value.expr})`, layout: op.value.layout } };
      return { ok: true, value: { kind: 'scalar', sort: 'Int', expr: `(- ${op.value.expr})`, layout: op.value.layout } };
    }
    case 'binary': {
      const l = lowerExpr(expr.left, env, ctx, question, depth + 1);
      if (!l.ok) return l;
      const r = lowerExpr(expr.right, env, ctx, question, depth + 1);
      if (!r.ok) return r;
      if (expr.op === '==') return { ok: true, value: { kind: 'scalar', sort: 'Bool', expr: symEq(l.value, r.value), layout: { kind: 'bool', semType: expr.type } } };
      if (expr.op === '!=') return { ok: true, value: { kind: 'scalar', sort: 'Bool', expr: `(not ${symEq(l.value, r.value)})`, layout: { kind: 'bool', semType: expr.type } } };
      if (expr.op === 'in' || expr.op === 'not in') {
        const lv = l.value;
        const rv = r.value;
        if (lv.kind === 'scalar' && rv.kind === 'set_enum') {
          const hit = smtOr(rv.bits.map((b, i) => `(and ${b} (= ${lv.expr} ${smtInt(i)}))`));
          return { ok: true, value: { kind: 'scalar', sort: 'Bool', expr: expr.op === 'in' ? hit : `(not ${hit})`, layout: { kind: 'bool', semType: expr.type } } };
        }
        return { ok: false, reason: `Membership op "${expr.op}" unsupported in BMC.` };
      }
      if (expr.op === 'union' || expr.op === 'inter' || expr.op === 'diff') {
        const lv = l.value;
        const rv = r.value;
        if (lv.kind === 'set_enum' && rv.kind === 'set_enum') {
          const bits = lv.bits.map((a, i) => {
            const b = rv.bits[i]!;
            return expr.op === 'union' ? `(or ${a} ${b})` : expr.op === 'inter' ? `(and ${a} ${b})` : `(and ${a} (not ${b}))`;
          });
          return { ok: true, value: { kind: 'set_enum', bits, layout: lv.layout } };
        }
      }
      if (l.value.kind !== 'scalar' || r.value.kind !== 'scalar') return { ok: false, reason: `Binary "${expr.op}" requires scalars in BMC.` };
      const bLayout: BmcTypeLayout = { kind: 'bool', semType: expr.type };
      if (expr.op === 'and' || expr.op === 'or' || expr.op === 'implies') {
        const op = expr.op === 'implies' ? '=>' : expr.op;
        return { ok: true, value: { kind: 'scalar', sort: 'Bool', expr: `(${op} ${l.value.expr} ${r.value.expr})`, layout: bLayout } };
      }
      if (expr.op === '<' || expr.op === '<=' || expr.op === '>' || expr.op === '>=') {
        const cmp = compareBmcScalars(expr.op, l.value, r.value);
        return cmp.ok ? { ok: true, value: { kind: 'scalar', sort: 'Bool', expr: cmp.value, layout: bLayout } } : cmp;
      }
      if (expr.op === '+' || expr.op === '-' || expr.op === '*') {
        if (l.value.layout.kind === 'decimal' && r.value.layout.kind === 'decimal') {
          const outPrec = Math.max(l.value.layout.precision, r.value.layout.precision);
          if (expr.op === '*') {
            if (isIntConstantExpr(l.value.expr) === null && isIntConstantExpr(r.value.expr) === null) ctx.usesNonlinearInt = true;
            return {
              ok: true,
              value: {
                kind: 'scalar',
                sort: 'Int',
                expr: `(* ${l.value.expr} ${r.value.expr})`,
                layout: { kind: 'decimal', precision: outPrec, scale: l.value.layout.scale + r.value.layout.scale, semType: expr.type },
              },
            };
          }
          const { lhs, rhs, scale } = alignDecimalExprs(l.value.expr, l.value.layout.scale, r.value.expr, r.value.layout.scale);
          return {
            ok: true,
            value: {
              kind: 'scalar',
              sort: 'Int',
              expr: `(${expr.op} ${lhs} ${rhs})`,
              layout: { kind: 'decimal', precision: outPrec, scale, semType: expr.type },
            },
          };
        }
        if (expr.op === '*' && isIntConstantExpr(l.value.expr) === null && isIntConstantExpr(r.value.expr) === null) {
          ctx.usesNonlinearInt = true;
        }
        return { ok: true, value: { kind: 'scalar', sort: 'Int', expr: `(${expr.op} ${l.value.expr} ${r.value.expr})`, layout: l.value.layout } };
      }
      if (expr.op === 'div' || expr.op === 'mod') {
        if (l.value.layout.kind !== 'int' || r.value.layout.kind !== 'int') {
          return { ok: false, reason: `"${expr.op}" requires Int operands in BMC.` };
        }
        const markNl = (): void => {
          ctx.usesNonlinearInt = true;
        };
        const res =
          expr.op === 'div'
            ? truncDivSmtExpr(l.value.expr, r.value.expr, r.value.layout.semType, markNl)
            : truncModSmtExpr(l.value.expr, r.value.expr, r.value.layout.semType, markNl);
        if (!res.supported) return { ok: false, reason: res.reason };
        return { ok: true, value: { kind: 'scalar', sort: 'Int', expr: res.value, layout: l.value.layout } };
      }
      return { ok: false, reason: `Binary operator "${expr.op}" unsupported in BMC.` };
    }
    case 'if': {
      const c = lowerExpr(expr.cond, env, ctx, question, depth + 1);
      if (!c.ok || c.value.kind !== 'scalar') return { ok: false, reason: 'if condition unsupported in BMC.' };
      const th = lowerExpr(expr.thenExpr, env, ctx, question, depth + 1);
      if (!th.ok) return th;
      const el = lowerExpr(expr.elseExpr, env, ctx, question, depth + 1);
      if (!el.ok) return el;
      return { ok: true, value: symIte(c.value.expr, th.value, el.value) };
    }
    case 'let': {
      const v = lowerExpr(expr.value, env, ctx, question, depth + 1);
      if (!v.ok) return v;
      const nextLocals = new Map(env.locals);
      nextLocals.set(expr.name, v.value);
      return lowerExpr(expr.body, { ...env, locals: nextLocals }, ctx, question, depth + 1);
    }
    case 'match': {
      const scrut = lowerExpr(expr.scrutinee, env, ctx, question, depth + 1);
      if (!scrut.ok) return scrut;
      let acc: BmcSymVal | undefined;
      for (let i = expr.arms.length - 1; i >= 0; i--) {
        const arm = expr.arms[i]!;
        const pm = lowerPatMatch(arm.pattern, scrut.value, ctx);
        if (!pm.ok) return pm;
        const nextLocals = new Map(env.locals);
        for (const [k, v] of pm.value.bindings) nextLocals.set(k, v);
        const body = lowerExpr(arm.expr, { ...env, locals: nextLocals }, ctx, question, depth + 1);
        if (!body.ok) return body;
        acc = acc === undefined ? body.value : symIte(pm.value.cond, body.value, acc);
      }
      return acc ? { ok: true, value: acc } : { ok: false, reason: 'Empty match in BMC.' };
    }
    case 'builtin':
    case 'call': {
      const name = expr.kind === 'builtin' ? expr.name : expr.target.kind === 'builtin' ? expr.target.name : undefined;
      if (name !== undefined) return lowerBuiltin(name, expr.args, expr.type, env, ctx, question, depth);
      if (expr.kind === 'call' && (expr.target.kind === 'rule' || expr.target.kind === 'grid')) {
        const tAreaName = expr.target.area ?? ctx.area.areaName;
        const tArea = ctx.program.areas.get(tAreaName);
        if (!tArea) return { ok: false, reason: `Unknown area "${tAreaName}".` };
        const tIr = getOrLowerArea(tArea, ctx.program);
        const r = tIr.rulesByName.get(expr.target.name);
        if (!r || r.body.kind !== 'expr') return { ok: false, reason: `Rule "${expr.target.name}" unsupported for BMC inlining.` };
        if (r.isRec === true) {
          return {
            ok: false,
            reason: `Recursive rule "${r.name}" (depth ${r.maxDepth ?? '?'}) is unsupported for unbounded BMC inlining.`,
          };
        }
        const nextLocals = new Map<string, BmcSymVal>();
        for (let i = 0; i < r.params.length; i++) {
          const av = lowerExpr(expr.args[i]!, env, ctx, question, depth + 1);
          if (!av.ok) return av;
          nextLocals.set(r.params[i]!.name, av.value);
        }
        return lowerExpr(r.body.expr, { ...env, locals: nextLocals }, ctx, question, depth + 1);
      }
      return { ok: false, reason: `Call unsupported in BMC.` };
    }
    default:
      return { ok: false, reason: `Expression "${expr.kind}" unsupported in BMC fragment.` };
  }
}

function lowerBuiltin(
  name: string,
  args: readonly IrExpr[],
  resType: SemType,
  env: StepEnv,
  ctx: BmcCtx,
  question: ReachTraceQuestion,
  depth: number,
): Res<BmcSymVal> {
  const bBool = (e: string): Res<BmcSymVal> => ({ ok: true, value: { kind: 'scalar', sort: 'Bool', expr: e, layout: { kind: 'bool', semType: resType } } });
  const bInt = (e: string): Res<BmcSymVal> => ({ ok: true, value: { kind: 'scalar', sort: 'Int', expr: e, layout: { kind: 'int', semType: resType } } });
  switch (name) {
    case 'some': {
      const a0 = lowerExpr(args[0]!, env, ctx, question, depth + 1);
      if (!a0.ok) return a0;
      const l = lowerTypeLayout(resType, ctx, question);
      if (!l.ok || l.value.kind !== 'option') return { ok: false, reason: 'some type unsupported.' };
      return { ok: true, value: { kind: 'option', isSome: 'true', elem: a0.value, layout: l.value } };
    }
    case 'is_some':
    case 'is_none': {
      const a0 = lowerExpr(args[0]!, env, ctx, question, depth + 1);
      if (!a0.ok || a0.value.kind !== 'option') return { ok: false, reason: `${name} expects Option.` };
      return bBool(name === 'is_some' ? a0.value.isSome : `(not ${a0.value.isSome})`);
    }
    case 'unwrap_or': {
      const a0 = lowerExpr(args[0]!, env, ctx, question, depth + 1);
      if (!a0.ok || a0.value.kind !== 'option') return { ok: false, reason: 'unwrap_or expects Option.' };
      const a1 = lowerExpr(args[1]!, env, ctx, question, depth + 1);
      if (!a1.ok) return a1;
      return { ok: true, value: symIte(a0.value.isSome, a0.value.elem, a1.value) };
    }
    case 'abs': {
      const a0 = lowerExpr(args[0]!, env, ctx, question, depth + 1);
      if (!a0.ok || a0.value.kind !== 'scalar') return { ok: false, reason: 'abs expects scalar.' };
      return bInt(`(ite (< ${a0.value.expr} 0) (- ${a0.value.expr}) ${a0.value.expr})`);
    }
    case 'min':
    case 'max': {
      const a0 = lowerExpr(args[0]!, env, ctx, question, depth + 1);
      const a1 = lowerExpr(args[1]!, env, ctx, question, depth + 1);
      if (!a0.ok || !a1.ok || a0.value.kind !== 'scalar' || a1.value.kind !== 'scalar') return { ok: false, reason: `${name} expects scalars.` };
      const cmp = compareBmcScalars(name === 'min' ? '<=' : '>=', a0.value, a1.value);
      if (!cmp.ok) return cmp;
      return { ok: true, value: symIte(cmp.value, a0.value, a1.value) };
    }
    case 'live':
    case 'is_live': {
      const a0 = lowerExpr(args[0]!, env, ctx, question, depth + 1);
      if (!a0.ok || a0.value.kind !== 'scalar') return { ok: false, reason: `${name} expects entity handle.` };
      const handleExpr = a0.value.expr;
      const au = unwrapType(args[0]!.type);
      const pool = au.kind === 'entity' ? env.entities.get(au.name) : undefined;
      if (!pool) return { ok: false, reason: `Unknown entity pool for ${name}.` };
      return bBool(smtOr(pool.live.map((lv, i) => `(and (= ${handleExpr} ${smtInt(i + 1)}) ${(lv as { expr: string }).expr})`)));
    }
    case 'contains':
    case 'starts_with':
    case 'ends_with': {
      const a0 = lowerExpr(args[0]!, env, ctx, question, depth + 1);
      const a1 = lowerExpr(args[1]!, env, ctx, question, depth + 1);
      if (!a0.ok || !a1.ok || a0.value.kind !== 'scalar' || a1.value.kind !== 'scalar') return { ok: false, reason: `${name} expects strings.` };
      ctx.usesStrings = true;
      const op = name === 'contains' ? 'str.contains' : name === 'starts_with' ? 'str.prefixof' : 'str.suffixof';
      return bBool(name === 'contains' ? `(${op} ${a0.value.expr} ${a1.value.expr})` : `(${op} ${a1.value.expr} ${a0.value.expr})`);
    }
    case 'concat_str': {
      const a0 = lowerExpr(args[0]!, env, ctx, question, depth + 1);
      const a1 = lowerExpr(args[1]!, env, ctx, question, depth + 1);
      if (!a0.ok || !a1.ok || a0.value.kind !== 'scalar' || a1.value.kind !== 'scalar') return { ok: false, reason: 'concat_str expects strings.' };
      ctx.usesStrings = true;
      return { ok: true, value: { kind: 'scalar', sort: 'String', expr: `(str.++ ${a0.value.expr} ${a1.value.expr})`, layout: { kind: 'string', semType: resType } } };
    }
    case 'int_to_str': {
      const a0 = lowerExpr(args[0]!, env, ctx, question, depth + 1);
      if (!a0.ok || a0.value.kind !== 'scalar' || a0.value.sort !== 'Int') return { ok: false, reason: 'int_to_str expects Int.' };
      ctx.usesStrings = true;
      const id = ++ctx.tmpSeq;
      return { ok: true, value: { kind: 'scalar', sort: 'String', expr: smtIntToStrExpr(id, a0.value.expr), layout: { kind: 'string', semType: resType } } };
    }
    case 'slice_str': {
      const a0 = lowerExpr(args[0]!, env, ctx, question, depth + 1);
      const a1 = lowerExpr(args[1]!, env, ctx, question, depth + 1);
      const a2 = lowerExpr(args[2]!, env, ctx, question, depth + 1);
      if (!a0.ok || !a1.ok || !a2.ok || a0.value.kind !== 'scalar' || a0.value.sort !== 'String' || a1.value.kind !== 'scalar' || a1.value.sort !== 'Int' || a2.value.kind !== 'scalar' || a2.value.sort !== 'Int') {
        return { ok: false, reason: 'slice_str expects (String, Int, Int).' };
      }
      ctx.usesStrings = true;
      const id = ++ctx.tmpSeq;
      return { ok: true, value: { kind: 'scalar', sort: 'String', expr: smtSliceStrExpr(id, a0.value.expr, a1.value.expr, a2.value.expr), layout: { kind: 'string', semType: resType } } };
    }
    case 'join_str': {
      const lit = unwrapIrListLit(args[0]);
      if (lit === null) return { ok: false, reason: 'join_str over open symbolic List<String> is outside the supported BMC fragment.' };
      const sep = lowerExpr(args[1]!, env, ctx, question, depth + 1);
      if (!sep.ok || sep.value.kind !== 'scalar' || sep.value.sort !== 'String') return { ok: false, reason: 'join_str separator must be String.' };
      const elemExprs: string[] = [];
      for (const el of lit.elements) {
        const le = lowerExpr(el, env, ctx, question, depth + 1);
        if (!le.ok) return le;
        if (le.value.kind !== 'scalar' || le.value.sort !== 'String') return { ok: false, reason: 'join_str elements must be String.' };
        elemExprs.push(le.value.expr);
      }
      ctx.usesStrings = true;
      const id = ++ctx.tmpSeq;
      return { ok: true, value: { kind: 'scalar', sort: 'String', expr: smtJoinLiteralExpr(id, elemExprs, sep.value.expr), layout: { kind: 'string', semType: resType } } };
    }
    case 'index_of_str': {
      const a0 = lowerExpr(args[0]!, env, ctx, question, depth + 1);
      const a1 = lowerExpr(args[1]!, env, ctx, question, depth + 1);
      const a2 = args[2] !== undefined ? lowerExpr(args[2], env, ctx, question, depth + 1) : undefined;
      let fromExpr = '0';
      if (a2 !== undefined) {
        if (!a2.ok) return a2;
        if (a2.value.kind !== 'scalar' || a2.value.sort !== 'Int') return { ok: false, reason: 'index_of_str expects (String, String[, Int]).' };
        fromExpr = a2.value.expr;
      }
      if (!a0.ok || !a1.ok) return { ok: false, reason: 'index_of_str argument unsupported in BMC.' };
      if (a0.value.kind !== 'scalar' || a0.value.sort !== 'String' || a1.value.kind !== 'scalar' || a1.value.sort !== 'String') {
        return { ok: false, reason: 'index_of_str expects (String, String[, Int]).' };
      }
      const l = lowerTypeLayout(resType, ctx, question);
      if (!l.ok || l.value.kind !== 'option') return { ok: false, reason: 'index_of_str return type unsupported.' };
      ctx.usesStrings = true;
      const id = ++ctx.tmpSeq;
      const sym = `_bmc_idx_${id}`;
      const raw = smtIndexOfRawExpr(id, a0.value.expr, a1.value.expr, fromExpr);
      ctx.decls.push(`(declare-const ${sym} Int)`);
      ctx.asserts.push(`(assert (= ${sym} ${raw}))`);
      return {
        ok: true,
        value: {
          kind: 'option',
          isSome: `(>= ${sym} 0)`,
          elem: { kind: 'scalar', sort: 'Int', expr: `(ite (>= ${sym} 0) ${sym} 0)`, layout: l.value.elem },
          layout: l.value,
        },
      };
    }
    case 'len': {
      const a0 = lowerExpr(args[0]!, env, ctx, question, depth + 1);
      if (!a0.ok || a0.value.kind !== 'scalar' || a0.value.sort !== 'String') return { ok: false, reason: 'len on non-string unsupported in BMC.' };
      ctx.usesStrings = true;
      return bInt(`(str.len ${a0.value.expr})`);
    }
    case 'size':
    case 'count':
    case 'is_empty': {
      const a0 = lowerExpr(args[0]!, env, ctx, question, depth + 1);
      if (!a0.ok || a0.value.kind !== 'set_enum') return { ok: false, reason: `${name} on dynamic collection unsupported in BMC.` };
      if (name === 'is_empty') return bBool(smtAnd(a0.value.bits.map(b => `(not ${b})`)));
      return bInt(sumBoolTerms(a0.value.bits));
    }
    case 'subset_of':
    case 'disjoint': {
      const a0 = lowerExpr(args[0]!, env, ctx, question, depth + 1);
      const a1 = lowerExpr(args[1]!, env, ctx, question, depth + 1);
      if (!a0.ok || !a1.ok || a0.value.kind !== 'set_enum' || a1.value.kind !== 'set_enum') return { ok: false, reason: `${name} expects finite enum sets.` };
      const b0 = a0.value.bits;
      const b1 = a1.value.bits;
      return bBool(
        name === 'subset_of'
          ? smtAnd(b0.map((a, i) => `(=> ${a} ${b1[i]!})`))
          : smtAnd(b0.map((a, i) => `(not (and ${a} ${b1[i]!}))`)),
      );
    }
    case 'declassify':
      return lowerExpr(args[0]!, env, ctx, question, depth + 1);
    default:
      return { ok: false, reason: `Builtin "${name}" unsupported in BMC fragment.` };
  }
}

