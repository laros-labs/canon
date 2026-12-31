/**
 * Pure Core IR binary operator and builtin lowering into SMT-LIB2 `SmtTerm`s.
 *
 * Pure module — zero `node:*`, `bun:*`, or `typescript` imports.
 */

import { pow10 } from '../eval/decimal.ts';
import type { IrExpr } from '../ir/types.ts';
import { unwrapType, type SemType } from '../types.ts';
import {
  smtTermCompare,
  smtTermEquals,
  smtTermIte,
  type FiniteSetBit,
  type SmtLowerContext,
  type SmtTerm,
} from './lower-type.ts';
import { alignFiniteSetBits } from './term-ops.ts';
import {
  smtAnd,
  smtEq,
  smtImplies,
  smtIntLit,
  smtIte,
  smtNot,
  smtOr,
  smtStringLit,
  sumBoolTerms,
} from './sexpr.ts';
import type { SmtLowerResult } from './types.ts';

export type LowerExprCallback = (expr: IrExpr) => SmtLowerResult<SmtTerm>;

export function isIntConstantExpr(expr: string): bigint | null {
  if (/^[0-9]+$/.test(expr)) return BigInt(expr);
  const neg = /^\(- ([0-9]+)\)$/.exec(expr);
  if (neg) return -BigInt(neg[1]!);
  return null;
}

function isStaticallyNonZeroIntType(type: SemType | undefined): boolean {
  if (type === undefined) return false;
  const u = unwrapType(type);
  if (u.kind !== 'refined' || u.base !== 'int') return false;
  return (u.min !== undefined && u.min > 0) || (u.max !== undefined && u.max < 0);
}

/**
 * Pure Canon truncating-toward-zero integer division in SMT-LIB2.
 * Never mutates global assertion lists; rejects non-constant divisors unless statically non-zero.
 */
export function truncDivSmtExpr(
  a: string,
  b: string,
  bType?: SemType,
  onNonlinear?: () => void,
): SmtLowerResult<string> {
  const bConst = isIntConstantExpr(b);
  if (bConst !== null) {
    if (bConst === 0n) return { supported: false, reason: 'Division by zero constant in SMT lowering.' };
    const absB = smtIntLit(bConst < 0n ? -bConst : bConst);
    const posDiv = smtIte(`(>= ${a} 0)`, `(div ${a} ${absB})`, `(- (div (- ${a}) ${absB}))`);
    return { supported: true, value: bConst > 0n ? posDiv : `(- ${posDiv})` };
  }
  if (!isStaticallyNonZeroIntType(bType)) {
    return {
      supported: false,
      reason: 'Non-constant divisor without non-zero refinement cannot be lowered soundly in SMT (possible division by zero).',
    };
  }
  onNonlinear?.();
  return {
    supported: true,
    value: smtIte(
      `(>= ${a} 0)`,
      smtIte(`(> ${b} 0)`, `(div ${a} ${b})`, `(- (div ${a} (- ${b})))`),
      smtIte(`(> ${b} 0)`, `(- (div (- ${a}) ${b}))`, `(div (- ${a}) (- ${b}))`),
    ),
  };
}

/** Pure Canon truncating-toward-zero integer remainder in SMT-LIB2. */
export function truncModSmtExpr(
  a: string,
  b: string,
  bType?: SemType,
  onNonlinear?: () => void,
): SmtLowerResult<string> {
  const q = truncDivSmtExpr(a, b, bType, onNonlinear);
  if (!q.supported) return q;
  return { supported: true, value: `(- ${a} (* ${b} ${q.value}))` };
}

function isStaticallyOrderedIntervalBounds(a0: SmtTerm, a1: SmtTerm): boolean {
  if (a0.kind !== a1.kind) return false;
  if ('expr' in a0 && 'expr' in a1 && a0.expr === a1.expr) return true;
  if (a0.kind === 'int' && a1.kind === 'int') {
    const c0 = isIntConstantExpr(a0.expr);
    const c1 = isIntConstantExpr(a1.expr);
    if (c0 !== null && c1 !== null) return c0 <= c1;
    const u0 = unwrapType(a0.type);
    const u1 = unwrapType(a1.type);
    if (u0.kind === 'refined' && u0.base === 'int' && u1.kind === 'refined' && u1.base === 'int') {
      if (u0.max !== undefined && u1.min !== undefined && u0.max <= u1.min) return true;
    }
    return false;
  }
  if (a0.kind === 'decimal' && a1.kind === 'decimal') {
    const c0 = isIntConstantExpr(a0.expr);
    const c1 = isIntConstantExpr(a1.expr);
    if (c0 !== null && c1 !== null) {
      const maxS = Math.max(a0.scale, a1.scale);
      const v0 = a0.scale < maxS ? c0 * pow10(maxS - a0.scale) : c0;
      const v1 = a1.scale < maxS ? c1 * pow10(maxS - a1.scale) : c1;
      return v0 <= v1;
    }
  }
  return false;
}

export function lowerDecimalBinOp(
  op: '+' | '-' | '*',
  l: Extract<SmtTerm, { readonly kind: 'decimal' }>,
  r: Extract<SmtTerm, { readonly kind: 'decimal' }>,
  resultType: SemType,
  ctx: SmtLowerContext,
): SmtLowerResult<SmtTerm> {
  const ru = unwrapType(resultType);
  const outPrecision = ru.kind === 'decimal' ? ru.precision : Math.max(l.precision, r.precision);
  if (op === '+' || op === '-') {
    const outScale = Math.max(l.scale, r.scale);
    const lhs = l.scale < outScale ? `(* ${l.expr} ${smtIntLit(pow10(outScale - l.scale))})` : l.expr;
    const rhs = r.scale < outScale ? `(* ${r.expr} ${smtIntLit(pow10(outScale - r.scale))})` : r.expr;
    return { supported: true, value: { kind: 'decimal', expr: `(${op} ${lhs} ${rhs})`, precision: outPrecision, scale: outScale, type: resultType } };
  }
  const outScale = l.scale + r.scale;
  if (isIntConstantExpr(l.expr) === null && isIntConstantExpr(r.expr) === null) ctx.usesNonlinearInt = true;
  return {
    supported: true,
    value: { kind: 'decimal', expr: `(* ${l.expr} ${r.expr})`, precision: outPrecision, scale: outScale, type: resultType },
  };
}

export function lowerSetAlgebra(
  op: 'union' | 'inter' | 'diff',
  l: Extract<SmtTerm, { readonly kind: 'finite_set' }>,
  r: Extract<SmtTerm, { readonly kind: 'finite_set' }>,
): SmtLowerResult<SmtTerm> {
  const aligned = alignFiniteSetBits(l.bits, r.bits);
  if (aligned === null) return { supported: false, reason: 'Mismatched finite set domains in SMT.' };
  const bits: FiniteSetBit[] = aligned.map(ab => {
    const bit =
      op === 'union'
        ? smtOr([ab.leftBit, ab.rightBit])
        : op === 'inter'
          ? smtAnd([ab.leftBit, ab.rightBit])
          : smtAnd([ab.leftBit, smtNot(ab.rightBit)]);
    return { member: ab.member, ordinal: ab.ordinal, value: ab.value, bit };
  });
  return { supported: true, value: { kind: 'finite_set', bits, elemType: l.elemType, type: l.type } };
}

/** Lowers an `IrExpr` binary expression into an {@link SmtTerm}. */
export function lowerBinaryToSmt(
  expr: Extract<IrExpr, { readonly kind: 'binary' }>,
  lowerSub: LowerExprCallback,
  ctx: SmtLowerContext,
): SmtLowerResult<SmtTerm> {
  if ((expr.op === 'in' || expr.op === 'not in') && expr.right.kind === 'type_ref') {
    const lhs = lowerSub(expr.left);
    if (!lhs.supported) return lhs;
    const lhsVal = lhs.value;
    const subU = unwrapType(expr.right.type);
    if (lhsVal.kind !== 'enum' || (subU.kind !== 'subset' && subU.kind !== 'enum')) {
      return { supported: false, reason: `Unsupported "${expr.op}" against type_ref in SMT.` };
    }
    const ords = subU.members.map(m => lhsVal.members.indexOf(m)).filter(o => o >= 0);
    const membership = smtOr(ords.map(o => smtEq(lhsVal.expr, String(o))));
    return { supported: true, value: { kind: 'bool', expr: expr.op === 'in' ? membership : smtNot(membership), type: expr.type } };
  }

  const l = lowerSub(expr.left);
  if (!l.supported) return l;
  const r = lowerSub(expr.right);
  if (!r.supported) return r;

  switch (expr.op) {
    case 'and':
      if (l.value.kind !== 'bool' || r.value.kind !== 'bool') return { supported: false, reason: 'and requires Bool operands.' };
      return { supported: true, value: { kind: 'bool', expr: smtAnd([l.value.expr, r.value.expr]), type: expr.type } };
    case 'or':
      if (l.value.kind !== 'bool' || r.value.kind !== 'bool') return { supported: false, reason: 'or requires Bool operands.' };
      return { supported: true, value: { kind: 'bool', expr: smtOr([l.value.expr, r.value.expr]), type: expr.type } };
    case 'implies':
      if (l.value.kind !== 'bool' || r.value.kind !== 'bool') return { supported: false, reason: 'implies requires Bool operands.' };
      return { supported: true, value: { kind: 'bool', expr: smtImplies(l.value.expr, r.value.expr), type: expr.type } };
    case '==':
    case '!=': {
      const eq = smtTermEquals(l.value, r.value);
      if (!eq.supported) return eq;
      return { supported: true, value: { kind: 'bool', expr: expr.op === '==' ? eq.value : smtNot(eq.value), type: expr.type } };
    }
    case '<':
    case '<=':
    case '>':
    case '>=': {
      const cmp = smtTermCompare(expr.op, l.value, r.value);
      if (!cmp.supported) return cmp;
      return { supported: true, value: { kind: 'bool', expr: cmp.value, type: expr.type } };
    }
    case '+':
    case '-':
    case '*': {
      if (l.value.kind === 'decimal' && r.value.kind === 'decimal') {
        return lowerDecimalBinOp(expr.op, l.value, r.value, expr.type, ctx);
      }
      if (l.value.kind !== 'int' || r.value.kind !== 'int') {
        return { supported: false, reason: `Arithmetic "${expr.op}" on "${l.value.kind}" and "${r.value.kind}" is unsupported in SMT.` };
      }
      if (expr.op === '*' && isIntConstantExpr(l.value.expr) === null && isIntConstantExpr(r.value.expr) === null) {
        ctx.usesNonlinearInt = true;
      }
      return { supported: true, value: { kind: 'int', expr: `(${expr.op} ${l.value.expr} ${r.value.expr})`, type: expr.type } };
    }
    case 'div':
    case 'mod': {
      if (l.value.kind !== 'int' || r.value.kind !== 'int') {
        return { supported: false, reason: `"${expr.op}" requires Int operands in SMT.` };
      }
      const markNl = (): void => {
        ctx.usesNonlinearInt = true;
      };
      const res =
        expr.op === 'div'
          ? truncDivSmtExpr(l.value.expr, r.value.expr, r.value.type, markNl)
          : truncModSmtExpr(l.value.expr, r.value.expr, r.value.type, markNl);
      if (!res.supported) return res;
      return { supported: true, value: { kind: 'int', expr: res.value, type: expr.type } };
    }
    case 'in':
    case 'not in': {
      if (r.value.kind !== 'finite_set') return { supported: false, reason: `"${expr.op}" requires finite Set in SMT.` };
      const matches: string[] = [];
      for (const b of r.value.bits) {
        const bitTerm: SmtTerm =
          b.value.kind === 'bool'
            ? { kind: 'bool', expr: b.value.value ? 'true' : 'false', type: r.value.elemType }
            : { kind: 'enum', expr: String(b.ordinal), type: r.value.elemType, members: [], area: '', name: '' };
        const eq = smtTermEquals(l.value, bitTerm);
        if (!eq.supported) return eq;
        matches.push(smtAnd([eq.value, b.bit]));
      }
      const mem = smtOr(matches);
      return { supported: true, value: { kind: 'bool', expr: expr.op === 'in' ? mem : smtNot(mem), type: expr.type } };
    }
    case 'union':
    case 'inter':
    case 'diff':
      if (l.value.kind !== 'finite_set' || r.value.kind !== 'finite_set') {
        return { supported: false, reason: `Set "${expr.op}" requires finite-enum Set operands in SMT.` };
      }
      return lowerSetAlgebra(expr.op, l.value, r.value);
    default:
      return { supported: false, reason: `Binary operator "${expr.op}" is unsupported in SMT.` };
  }
}

export function smtIntToStrExpr(id: number, nExpr: string): string {
  return `(let ((_ci_${id} ${nExpr})) (ite (< _ci_${id} 0) (str.++ "-" (str.from_int (- _ci_${id}))) (str.from_int _ci_${id})))`;
}

export function smtSliceStrExpr(id: number, sExpr: string, startExpr: string, endExpr: string): string {
  return `(let ((_cs_${id} ${sExpr}) (_cst_${id} ${startExpr}) (_cen_${id} ${endExpr})) (let ((_cn_${id} (str.len _cs_${id}))) (let ((_clo_${id} (ite (< _cst_${id} 0) 0 (ite (> _cst_${id} _cn_${id}) _cn_${id} _cst_${id})))) (let ((_chi_${id} (ite (< _cen_${id} _clo_${id}) _clo_${id} (ite (> _cen_${id} _cn_${id}) _cn_${id} _cen_${id})))) (str.substr _cs_${id} _clo_${id} (- _chi_${id} _clo_${id}))))))`;
}

export function smtIndexOfRawExpr(id: number, sExpr: string, subExpr: string, fromExpr: string): string {
  return `(let ((_is_${id} ${sExpr}) (_isub_${id} ${subExpr}) (_if_${id} ${fromExpr})) (let ((_in_${id} (str.len _is_${id})) (_ist_${id} (ite (< _if_${id} 0) 0 _if_${id}))) (ite (> _ist_${id} _in_${id}) (- 1) (ite (= _isub_${id} "") _ist_${id} (str.indexof _is_${id} _isub_${id} _ist_${id})))))`;
}

export function smtJoinLiteralExpr(id: number, elemExprs: readonly string[], sepExpr: string): string {
  if (elemExprs.length === 0) return smtStringLit('');
  if (elemExprs.length === 1) return elemExprs[0]!;
  const sepVar = `_jsep_${id}`;
  let acc = elemExprs[0]!;
  for (let i = 1; i < elemExprs.length; i++) {
    acc = `(str.++ ${acc} (str.++ ${sepVar} ${elemExprs[i]!}))`;
  }
  return `(let ((${sepVar} ${sepExpr})) ${acc})`;
}

export function unwrapIrListLit(expr: IrExpr | undefined): Extract<IrExpr, { kind: 'list_lit' }> | null {
  let cur = expr;
  while (cur !== undefined && (cur.kind === 'paren' || cur.kind === 'labeled')) {
    cur = cur.kind === 'paren' ? cur.inner : cur.expr;
  }
  return cur?.kind === 'list_lit' ? cur : null;
}

/** Lowers a Canon builtin call into an {@link SmtTerm}. */
export function lowerBuiltinToSmt(
  name: string,
  args: readonly IrExpr[],
  resultType: SemType,
  lowerSub: LowerExprCallback,
  ctx: SmtLowerContext,
): SmtLowerResult<SmtTerm> {
  if (name === 'declassify' && args.length >= 1) return lowerSub(args[0]!);
  if (name === 'join_str') {
    if (args.length !== 2) return { supported: false, reason: 'join_str expects 2 arguments.' };
    const lit = unwrapIrListLit(args[0]);
    if (lit === null) {
      return { supported: false, reason: 'join_str over open symbolic List<String> is outside the supported SMT fragment.' };
    }
    const sep = lowerSub(args[1]!);
    if (!sep.supported) return sep;
    if (sep.value.kind !== 'string') return { supported: false, reason: 'join_str separator must be String in SMT.' };
    const elemExprs: string[] = [];
    for (const el of lit.elements) {
      const le = lowerSub(el);
      if (!le.supported) return le;
      if (le.value.kind !== 'string') return { supported: false, reason: 'join_str elements must be String in SMT.' };
      elemExprs.push(le.value.expr);
    }
    ctx.usesStrings = true;
    const id = ++ctx.nextId;
    return { supported: true, value: { kind: 'string', expr: smtJoinLiteralExpr(id, elemExprs, sep.value.expr), type: resultType } };
  }
  const loweredArgs: SmtTerm[] = [];
  for (const a of args) {
    const la = lowerSub(a);
    if (!la.supported) return la;
    loweredArgs.push(la.value);
  }
  const a0 = loweredArgs[0];
  const a1 = loweredArgs[1];
  const a2 = loweredArgs[2];

  switch (name) {
    case 'abs':
    case 'abs_decimal':
      if (a0?.kind === 'int') return { supported: true, value: { kind: 'int', expr: `(abs ${a0.expr})`, type: resultType } };
      if (a0?.kind === 'decimal') return { supported: true, value: { ...a0, expr: `(abs ${a0.expr})`, type: resultType } };
      return { supported: false, reason: `"${name}" expects Int or Decimal in SMT.` };
    case 'min':
    case 'max': {
      if (a0 === undefined || a1 === undefined) return { supported: false, reason: `"${name}" expects 2 arguments.` };
      const cmp = smtTermCompare(name === 'min' ? '<=' : '>=', a0, a1);
      if (!cmp.supported) return cmp;
      return smtTermIte(cmp.value, a0, a1);
    }
    case 'some':
      if (a0 === undefined) return { supported: false, reason: 'some() expects 1 argument.' };
      return { supported: true, value: { kind: 'option', isSome: 'true', value: a0, type: resultType } };
    case 'is_some':
    case 'is_none':
      if (a0?.kind !== 'option') return { supported: false, reason: `"${name}" expects Option.` };
      return { supported: true, value: { kind: 'bool', expr: name === 'is_some' ? a0.isSome : smtNot(a0.isSome), type: resultType } };
    case 'unwrap_or':
      if (a0?.kind !== 'option' || a1 === undefined) return { supported: false, reason: 'unwrap_or expects Option and fallback.' };
      return smtTermIte(a0.isSome, a0.value, a1);
    case 'fst':
      if (a0?.kind !== 'tuple' || a0.elements.length < 1) return { supported: false, reason: 'fst expects Tuple.' };
      return { supported: true, value: a0.elements[0]! };
    case 'snd':
      if (a0?.kind !== 'tuple' || a0.elements.length < 2) return { supported: false, reason: 'snd expects Tuple.' };
      return { supported: true, value: a0.elements[1]! };
    case 'len':
    case 'size':
    case 'count':
      if (a0?.kind === 'string') {
        ctx.usesStrings = true;
        return { supported: true, value: { kind: 'int', expr: `(str.len ${a0.expr})`, type: resultType } };
      }
      if (a0?.kind === 'finite_set') {
        return { supported: true, value: { kind: 'int', expr: sumBoolTerms(a0.bits.map(b => b.bit)), type: resultType } };
      }
      return { supported: false, reason: `"${name}" on "${a0?.kind}" is unsupported in SMT.` };
    case 'is_empty':
      if (a0?.kind === 'string') {
        ctx.usesStrings = true;
        return { supported: true, value: { kind: 'bool', expr: smtEq(`(str.len ${a0.expr})`, '0'), type: resultType } };
      }
      if (a0?.kind === 'finite_set') {
        return { supported: true, value: { kind: 'bool', expr: smtAnd(a0.bits.map(b => smtNot(b.bit))), type: resultType } };
      }
      return { supported: false, reason: `is_empty on "${a0?.kind}" is unsupported in SMT.` };
    case 'contains':
      if (a0?.kind === 'string' && a1?.kind === 'string') {
        ctx.usesStrings = true;
        return { supported: true, value: { kind: 'bool', expr: `(str.contains ${a0.expr} ${a1.expr})`, type: resultType } };
      }
      return { supported: false, reason: 'contains in SMT requires String operands.' };
    case 'starts_with':
      if (a0?.kind === 'string' && a1?.kind === 'string') {
        ctx.usesStrings = true;
        return { supported: true, value: { kind: 'bool', expr: `(str.prefixof ${a1.expr} ${a0.expr})`, type: resultType } };
      }
      return { supported: false, reason: 'starts_with in SMT requires String operands.' };
    case 'ends_with':
      if (a0?.kind === 'string' && a1?.kind === 'string') {
        ctx.usesStrings = true;
        return { supported: true, value: { kind: 'bool', expr: `(str.suffixof ${a1.expr} ${a0.expr})`, type: resultType } };
      }
      return { supported: false, reason: 'ends_with in SMT requires String operands.' };
    case 'concat_str':
      if (a0?.kind === 'string' && a1?.kind === 'string') {
        ctx.usesStrings = true;
        return { supported: true, value: { kind: 'string', expr: `(str.++ ${a0.expr} ${a1.expr})`, type: resultType } };
      }
      return { supported: false, reason: 'concat_str in SMT requires String operands.' };
    case 'int_to_str':
      if (a0?.kind === 'int') {
        ctx.usesStrings = true;
        const id = ++ctx.nextId;
        return { supported: true, value: { kind: 'string', expr: smtIntToStrExpr(id, a0.expr), type: resultType } };
      }
      return { supported: false, reason: 'int_to_str in SMT requires an Int operand.' };
    case 'slice_str':
      if (a0?.kind === 'string' && a1?.kind === 'int' && a2?.kind === 'int') {
        ctx.usesStrings = true;
        const id = ++ctx.nextId;
        return { supported: true, value: { kind: 'string', expr: smtSliceStrExpr(id, a0.expr, a1.expr, a2.expr), type: resultType } };
      }
      return { supported: false, reason: 'slice_str in SMT requires (String, Int, Int).' };
    case 'index_of_str': {
      if (a0?.kind !== 'string' || a1?.kind !== 'string' || (a2 !== undefined && a2.kind !== 'int')) {
        return { supported: false, reason: 'index_of_str in SMT requires (String, String[, Int]).' };
      }
      ctx.usesStrings = true;
      const id = ++ctx.nextId;
      const sym = `_c_idx_${id}`;
      const raw = smtIndexOfRawExpr(id, a0.expr, a1.expr, a2 !== undefined ? a2.expr : '0');
      ctx.declarations.push(`(declare-const ${sym} Int)`);
      ctx.assertions.push(`(assert (= ${sym} ${raw}))`);
      return {
        supported: true,
        value: {
          kind: 'option',
          isSome: `(>= ${sym} 0)`,
          value: { kind: 'int', expr: `(ite (>= ${sym} 0) ${sym} 0)`, type: { kind: 'int' } },
          type: resultType,
        },
      };
    }
    case 'subset_of':
    case 'disjoint':
      if (a0?.kind === 'finite_set' && a1?.kind === 'finite_set') {
        const aligned = alignFiniteSetBits(a0.bits, a1.bits);
        if (aligned === null) return { supported: false, reason: `Mismatched finite set domains in ${name}.` };
        const clauses =
          name === 'subset_of'
            ? aligned.map(ab => smtImplies(ab.leftBit, ab.rightBit))
            : aligned.map(ab => smtNot(smtAnd([ab.leftBit, ab.rightBit])));
        return { supported: true, value: { kind: 'bool', expr: smtAnd(clauses), type: resultType } };
      }
      return { supported: false, reason: `${name} requires finite Set operands in SMT.` };
    case 'union':
    case 'intersect':
    case 'diff':
      if (a0?.kind === 'finite_set' && a1?.kind === 'finite_set') {
        return lowerSetAlgebra(name === 'intersect' ? 'inter' : name, a0, a1);
      }
      return { supported: false, reason: `Set "${name}" requires finite Set operands in SMT.` };
    case 'interval_of': {
      if (a0 === undefined || a1 === undefined) return { supported: false, reason: 'interval_of expects 2 args.' };
      if (!isStaticallyOrderedIntervalBounds(a0, a1)) {
        return {
          supported: false,
          reason: 'interval_of(start, end) with dynamic bounds cannot be lowered soundly in SMT without definedness guards.',
        };
      }
      return { supported: true, value: { kind: 'interval', start: a0, end: a1, type: resultType } };
    }
    case 'interval_is_empty': {
      if (a0?.kind !== 'interval') return { supported: false, reason: 'interval_is_empty expects Interval.' };
      const eq = smtTermEquals(a0.start, a0.end);
      if (!eq.supported) return eq;
      return { supported: true, value: { kind: 'bool', expr: eq.value, type: resultType } };
    }
    case 'interval_overlaps': {
      if (a0?.kind !== 'interval' || a1?.kind !== 'interval') return { supported: false, reason: 'interval_overlaps expects Intervals.' };
      const c1 = smtTermCompare('<', a0.start, a0.end);
      const c2 = smtTermCompare('<', a1.start, a1.end);
      const c3 = smtTermCompare('<', a0.start, a1.end);
      const c4 = smtTermCompare('<', a1.start, a0.end);
      if (!c1.supported || !c2.supported || !c3.supported || !c4.supported) return { supported: false, reason: 'Unsupported interval_overlaps elem.' };
      return { supported: true, value: { kind: 'bool', expr: smtAnd([c1.value, c2.value, c3.value, c4.value]), type: resultType } };
    }
    case 'interval_contains_elem': {
      if (a0?.kind !== 'interval' || a1 === undefined) return { supported: false, reason: 'interval_contains_elem expects Interval & elem.' };
      const c1 = smtTermCompare('<=', a0.start, a1);
      const c2 = smtTermCompare('<', a1, a0.end);
      if (!c1.supported || !c2.supported) return { supported: false, reason: 'Unsupported interval_contains_elem elem.' };
      return { supported: true, value: { kind: 'bool', expr: smtAnd([c1.value, c2.value]), type: resultType } };
    }
    case 'interval_contains': {
      if (a0?.kind !== 'interval' || a1?.kind !== 'interval') return { supported: false, reason: 'interval_contains expects Intervals.' };
      const c1 = smtTermCompare('<=', a0.start, a1.start);
      const c2 = smtTermCompare('<=', a1.end, a0.end);
      if (!c1.supported || !c2.supported) return { supported: false, reason: 'Unsupported interval_contains elem.' };
      return { supported: true, value: { kind: 'bool', expr: smtAnd([c1.value, c2.value]), type: resultType } };
    }
    case 'interval_adjacent': {
      if (a0?.kind !== 'interval' || a1?.kind !== 'interval') return { supported: false, reason: 'interval_adjacent expects Intervals.' };
      const c1 = smtTermEquals(a0.end, a1.start);
      const c2 = smtTermEquals(a1.end, a0.start);
      if (!c1.supported || !c2.supported) return { supported: false, reason: 'Unsupported interval_adjacent elem.' };
      return { supported: true, value: { kind: 'bool', expr: smtOr([c1.value, c2.value]), type: resultType } };
    }
    case 'interval_intersect': {
      if (a0?.kind !== 'interval' || a1?.kind !== 'interval') return { supported: false, reason: 'interval_intersect expects Intervals.' };
      const ge = smtTermCompare('>=', a0.start, a1.start);
      const le = smtTermCompare('<=', a0.end, a1.end);
      if (!ge.supported || !le.supported) return { supported: false, reason: 'Unsupported interval_intersect elem.' };
      const s = smtTermIte(ge.value, a0.start, a1.start);
      const e = smtTermIte(le.value, a0.end, a1.end);
      if (!s.supported || !e.supported) return { supported: false, reason: 'Unsupported interval_intersect ite.' };
      const nonEmpty = smtTermCompare('<', s.value, e.value);
      if (!nonEmpty.supported) return nonEmpty;
      const uRes = unwrapType(resultType);
      const ivType = uRes.kind === 'option' ? uRes.elem : a0.type;
      return {
        supported: true,
        value: {
          kind: 'option',
          isSome: nonEmpty.value,
          value: { kind: 'interval', start: s.value, end: e.value, type: ivType },
          type: resultType,
        },
      };
    }
    case 'interval_span': {
      if (a0?.kind !== 'interval') return { supported: false, reason: 'interval_span expects Interval.' };
      if (a0.start.kind === 'int' && a0.end.kind === 'int') {
        return { supported: true, value: { kind: 'int', expr: `(- ${a0.end.expr} ${a0.start.expr})`, type: resultType } };
      }
      if (a0.start.kind === 'decimal' && a0.end.kind === 'decimal') {
        return lowerDecimalBinOp('-', a0.end, a0.start, resultType, ctx);
      }
      return { supported: false, reason: `Unsupported interval_span element "${a0.start.kind}" in SMT.` };
    }
    default:
      return { supported: false, reason: `Builtin "${name}" is outside the supported SMT fragment.` };
  }
}
