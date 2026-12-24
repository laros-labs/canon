import type { Expr } from '../ast.ts';
import { decimalAddPrecisionOk, decimalMulPrecisionOk, decimalParamsValid } from '../canon_core.rules.canon.ts';
import type { Diagnostic, Span } from '../diagnostics.ts';
import { addDiag, fileForSpan, type AreaEnv } from '../env-state.ts';
import { extractConstInt } from '../env-resolve-builtins.ts';
import { diag, type CheckContext, type SynthOps } from '../expr/context.ts';
import { formatSemType, lub, ROUNDING_MODE_TYPE, unwrapType, type SemType } from '../types.ts';

export const MAX_DECIMAL_PRECISION = 38;

export function isValidDecimalParams(precision: number, scale: number): boolean {
  return Number.isInteger(precision) && Number.isInteger(scale) && decimalParamsValid(precision, scale);
}

export function decimalLiteralIntDigits(unscaled: string, scale: number): number {
  const intPart = scale > 0 ? unscaled.slice(0, Math.max(0, unscaled.length - scale)) : unscaled;
  const trimmed = intPart.replace(/^0+/, '');
  return trimmed.length;
}

export function decimalLiteralPrecision(unscaled: string, scale: number): number {
  const intDigits = decimalLiteralIntDigits(unscaled, scale);
  return Math.max(1, intDigits + scale);
}

export function decimalLiteralFitsTarget(unscaled: string, scale: number, targetP: number, targetS: number): boolean {
  if (scale > targetS) return false;
  return decimalLiteralIntDigits(unscaled, scale) <= targetP - targetS;
}

export function isDecimalType(t: SemType): t is Extract<SemType, { kind: 'decimal' }> {
  return unwrapType(t).kind === 'decimal';
}

export function asDecimalType(t: SemType): Extract<SemType, { kind: 'decimal' }> | null {
  const u = unwrapType(t);
  return u.kind === 'decimal' ? u : null;
}

export function resolveDecimalTypeExpr(
  area: AreaEnv,
  decimalParams: readonly Expr[] | undefined,
  span: Span,
  diags: Diagnostic[],
): SemType {
  if (decimalParams === undefined || decimalParams.length !== 2) {
    addDiag(diags, 'E328', fileForSpan(area, span), span, 'Decimal(P, S) requires exactly 2 integer literal arguments: precision (1..38) and scale (0..P).', {
      area: area.areaName,
    });
    return { kind: 'error' };
  }
  const p = extractConstInt(decimalParams[0]!);
  const s = extractConstInt(decimalParams[1]!);
  if (p === null || s === null || !isValidDecimalParams(p, s)) {
    addDiag(
      diags,
      'E328',
      fileForSpan(area, span),
      span,
      `Invalid Decimal parameters Decimal(${p ?? '?'}, ${s ?? '?'}): expected integer literals with 1 <= P <= 38 and 0 <= S <= P.`,
      { area: area.areaName },
    );
    return { kind: 'error' };
  }
  return { kind: 'decimal', precision: p, scale: s };
}

export function isOrdScalarType(t: SemType): boolean {
  const u = unwrapType(t);
  switch (u.kind) {
    case 'bool':
    case 'int':
    case 'decimal':
    case 'string':
    case 'timestamp':
    case 'duration':
    case 'enum':
    case 'subset':
      return true;
    case 'refined':
      return u.base === 'int' || u.base === 'string';
    case 'lattice':
      return u.isPartial !== true;
    case 'error':
      return true;
    default:
      return false;
  }
}

export function isEqType(t: SemType, seen: Set<string> = new Set()): boolean {
  const u = unwrapType(t);
  switch (u.kind) {
    case 'error':
    case 'never':
    case 'unit':
    case 'bool':
    case 'int':
    case 'decimal':
    case 'string':
    case 'timestamp':
    case 'duration':
    case 'refined':
    case 'enum':
    case 'subset':
    case 'lattice':
    case 'atom':
    case 'entity':
      return true;
    case 'option':
    case 'set':
    case 'list':
    case 'interval':
      return isEqType(u.elem, seen);
    case 'result':
      return isEqType(u.ok, seen) && isEqType(u.err, seen);
    case 'tuple':
      return u.elems.every(el => isEqType(el, seen));
    case 'record': {
      const key = u.name !== undefined ? `rec:${u.area ?? ''}::${u.name}` : undefined;
      if (key !== undefined) {
        if (seen.has(key)) return true;
        seen.add(key);
      }
      for (const ft of u.fields.values()) {
        if (!isEqType(ft, seen)) return false;
      }
      return true;
    }
    case 'union': {
      const key = `union:${u.area}::${u.name}`;
      if (seen.has(key)) return true;
      seen.add(key);
      for (const args of u.variants.values()) {
        if (!args.every(a => isEqType(a, seen))) return false;
      }
      return true;
    }
    default:
      return false;
  }
}

export function isKeyableType(t: SemType): boolean {
  const u = unwrapType(t);
  switch (u.kind) {
    case 'error':
    case 'bool':
    case 'int':
    case 'decimal':
    case 'string':
    case 'timestamp':
    case 'duration':
    case 'refined':
    case 'enum':
    case 'subset':
    case 'lattice':
    case 'atom':
    case 'entity':
      return true;
    case 'tuple':
      return u.elems.every(isKeyableType);
    case 'option':
      return isKeyableType(u.elem);
    default:
      return false;
  }
}

export function checkDecimalBinaryOp(
  op: '+' | '-' | '*' | 'div' | 'mod',
  lt: SemType,
  rt: SemType,
  span: Span,
  ctx: CheckContext,
): SemType | null {
  const ld = asDecimalType(lt);
  const rd = asDecimalType(rt);
  if (ld === null && rd === null) return null;
  if (ld === null || rd === null) {
    diag(ctx, 'E205', span, `Operator "${op}" cannot mix ${formatSemType(lt)} and ${formatSemType(rt)}.`);
    return { kind: 'error' };
  }
  if (op === 'div' || op === 'mod') {
    diag(
      ctx,
      'E330',
      span,
      `Operator "${op}" is not allowed on Decimal values; use div_decimal(num, den, scale, mode) instead.`,
    );
    return { kind: 'error' };
  }
  if (op === '*') {
    const precision = ld.precision + rd.precision;
    const scale = ld.scale + rd.scale;
    if (!decimalMulPrecisionOk(ld.precision, rd.precision) || scale > MAX_DECIMAL_PRECISION) {
      diag(
        ctx,
        'E329',
        span,
        `Decimal multiplication overflows maximum precision 38: ${formatSemType(ld)} * ${formatSemType(rt)} requires Decimal(${precision}, ${scale}).`,
      );
      return { kind: 'error' };
    }
    return { kind: 'decimal', precision, scale };
  }
  const scale = Math.max(ld.scale, rd.scale);
  const intDigits = Math.max(ld.precision - ld.scale, rd.precision - rd.scale) + 1;
  const precision = intDigits + scale;
  if (!decimalAddPrecisionOk(ld.precision, ld.scale, rd.precision, rd.scale)) {
    diag(
      ctx,
      'E329',
      span,
      `Decimal ${op === '+' ? 'addition' : 'subtraction'} overflows maximum precision 38: ${formatSemType(ld)} ${op} ${formatSemType(rt)} requires Decimal(${precision}, ${scale}).`,
    );
    return { kind: 'error' };
  }
  return { kind: 'decimal', precision, scale };
}

function checkScaleArg(expr: Expr, ctx: CheckContext, ops: SynthOps): number | null {
  const val = extractConstInt(expr);
  if (val === null || !Number.isInteger(val) || val < 0 || val > MAX_DECIMAL_PRECISION) {
    ops.synthExpr(expr, ctx);
    diag(ctx, 'E328', expr.span, `Decimal scale must be an integer literal in 0..38, got ${val ?? 'non-literal'}.`);
    return null;
  }
  return val;
}

export function checkDecimalOrIntervalBuiltin(
  name: string,
  args: readonly Expr[],
  span: Span,
  ctx: CheckContext,
  ops: SynthOps,
  _expectedHint?: SemType,
): SemType | undefined {
  const expectArity = (n: number): boolean => {
    if (args.length !== n) {
      diag(ctx, 'E205', span, `"${name}" expects ${n} argument(s), got ${args.length}.`);
      for (const a of args) ops.synthExpr(a, ctx);
      return false;
    }
    return true;
  };

  switch (name) {
    case 'div_decimal': {
      if (!expectArity(4)) return { kind: 'error' };
      const nt = ops.synthExpr(args[0]!, ctx);
      const dt = ops.synthExpr(args[1]!, ctx);
      const nd = asDecimalType(nt);
      const dd = asDecimalType(dt);
      if (nt.kind !== 'error' && nd === null) diag(ctx, 'E205', args[0]!.span, `Expected Decimal numerator, got ${formatSemType(nt)}.`);
      if (dt.kind !== 'error' && dd === null) diag(ctx, 'E205', args[1]!.span, `Expected Decimal denominator, got ${formatSemType(dt)}.`);
      const scale = checkScaleArg(args[2]!, ctx, ops);
      ops.checkExpr(args[3]!, ROUNDING_MODE_TYPE, ctx);
      if (scale === null) return { kind: 'error' };
      const precision =
        nd !== null && dd !== null
          ? Math.min(MAX_DECIMAL_PRECISION, Math.max(1, (nd.precision - nd.scale) + dd.scale + scale + 1))
          : MAX_DECIMAL_PRECISION;
      return { kind: 'decimal', precision, scale };
    }
    case 'round_decimal': {
      if (!expectArity(3)) return { kind: 'error' };
      const vt = ops.synthExpr(args[0]!, ctx);
      const vd = asDecimalType(vt);
      if (vt.kind !== 'error' && vd === null) diag(ctx, 'E205', args[0]!.span, `Expected Decimal value, got ${formatSemType(vt)}.`);
      const scale = checkScaleArg(args[1]!, ctx, ops);
      ops.checkExpr(args[2]!, ROUNDING_MODE_TYPE, ctx);
      if (scale === null || vd === null) return { kind: 'error' };
      const precision = Math.min(MAX_DECIMAL_PRECISION, Math.max(1, (vd.precision - vd.scale) + scale + 1));
      return { kind: 'decimal', precision, scale };
    }
    case 'fit_decimal': {
      if (!expectArity(3)) return { kind: 'error' };
      const vt = ops.synthExpr(args[0]!, ctx);
      if (vt.kind !== 'error' && asDecimalType(vt) === null) {
        diag(ctx, 'E205', args[0]!.span, `Expected Decimal value, got ${formatSemType(vt)}.`);
      }
      const p = extractConstInt(args[1]!);
      const s = extractConstInt(args[2]!);
      if (p === null || s === null || !isValidDecimalParams(p, s)) {
        ops.synthExpr(args[1]!, ctx);
        ops.synthExpr(args[2]!, ctx);
        diag(
          ctx,
          'E328',
          span,
          `fit_decimal requires integer literal precision/scale with 1 <= P <= 38 and 0 <= S <= P, got (${p ?? '?'}, ${s ?? '?'}).`,
        );
        return { kind: 'error' };
      }
      return { kind: 'result', ok: { kind: 'decimal', precision: p, scale: s }, err: { kind: 'string' } };
    }
    case 'decimal_from_int': {
      if (!expectArity(2)) return { kind: 'error' };
      ops.checkExpr(args[0]!, { kind: 'int' }, ctx);
      const scale = checkScaleArg(args[1]!, ctx, ops);
      if (scale === null) return { kind: 'error' };
      return { kind: 'decimal', precision: Math.min(MAX_DECIMAL_PRECISION, 19 + scale), scale };
    }
    case 'abs_decimal': {
      if (!expectArity(1)) return { kind: 'error' };
      const vt = ops.synthExpr(args[0]!, ctx);
      const vd = asDecimalType(vt);
      if (vt.kind !== 'error' && vd === null) {
        diag(ctx, 'E205', args[0]!.span, `Expected Decimal value, got ${formatSemType(vt)}.`);
        return { kind: 'error' };
      }
      return vd ?? { kind: 'error' };
    }
    case 'interval_of': {
      if (!expectArity(2)) return { kind: 'error' };
      const st = ops.synthExpr(args[0]!, ctx);
      const et = ops.synthExpr(args[1]!, ctx, st.kind !== 'error' && st.kind !== 'never' ? st : undefined);
      if (st.kind === 'error' || et.kind === 'error') return { kind: 'error' };
      if (!isOrdScalarType(st)) {
        diag(ctx, 'E325', args[0]!.span, `Interval element type ${formatSemType(st)} does not satisfy Ord.`);
        return { kind: 'error' };
      }
      if (!isOrdScalarType(et)) {
        diag(ctx, 'E325', args[1]!.span, `Interval element type ${formatSemType(et)} does not satisfy Ord.`);
        return { kind: 'error' };
      }
      const us = unwrapType(st);
      const ue = unwrapType(et);
      if (us.kind === 'decimal' && ue.kind === 'decimal') {
        if (us.scale !== ue.scale) {
          diag(ctx, 'E205', span, `Interval bounds have mismatched Decimal scales: ${formatSemType(us)} vs ${formatSemType(ue)}.`);
          return { kind: 'error' };
        }
        return { kind: 'interval', elem: { kind: 'decimal', precision: Math.max(us.precision, ue.precision), scale: us.scale } };
      }
      const joined = lub(st, et);
      if (joined === null) {
        diag(ctx, 'E205', span, `Interval bounds have incompatible types: ${formatSemType(st)} and ${formatSemType(et)}.`);
        return { kind: 'error' };
      }
      const ju = unwrapType(joined);
      const elem = ju.kind === 'refined' ? { kind: ju.base } : joined;
      return { kind: 'interval', elem };
    }
    case 'interval_is_empty': {
      if (!expectArity(1)) return { kind: 'bool' };
      const it = unwrapType(ops.synthExpr(args[0]!, ctx));
      if (it.kind !== 'error' && it.kind !== 'interval') {
        diag(ctx, 'E205', args[0]!.span, `Expected Interval<T>, got ${formatSemType(it)}.`);
      }
      return { kind: 'bool' };
    }
    case 'interval_overlaps':
    case 'interval_contains':
    case 'interval_adjacent': {
      if (!expectArity(2)) return { kind: 'bool' };
      const at = unwrapType(ops.synthExpr(args[0]!, ctx));
      const bt = unwrapType(ops.synthExpr(args[1]!, ctx, at.kind === 'interval' ? at : undefined));
      if (at.kind !== 'error' && at.kind !== 'interval') {
        diag(ctx, 'E205', args[0]!.span, `Expected Interval<T>, got ${formatSemType(at)}.`);
      }
      if (bt.kind !== 'error' && bt.kind !== 'interval') {
        diag(ctx, 'E205', args[1]!.span, `Expected Interval<T>, got ${formatSemType(bt)}.`);
      }
      if (at.kind === 'interval' && bt.kind === 'interval') {
        const ae = unwrapType(at.elem);
        const be = unwrapType(bt.elem);
        if (ae.kind === 'decimal' && be.kind === 'decimal') {
          if (ae.scale !== be.scale) {
            diag(ctx, 'E205', span, `"${name}" Decimal Interval scales must match: ${formatSemType(at)} vs ${formatSemType(bt)}.`);
          }
        } else if (lub(at.elem, bt.elem) === null) {
          diag(ctx, 'E205', span, `"${name}" requires compatible Interval element types, got ${formatSemType(at)} and ${formatSemType(bt)}.`);
        }
      }
      return { kind: 'bool' };
    }
    case 'interval_contains_elem': {
      if (!expectArity(2)) return { kind: 'bool' };
      const it = unwrapType(ops.synthExpr(args[0]!, ctx));
      if (it.kind === 'interval') {
        ops.checkExpr(args[1]!, it.elem, ctx);
      } else {
        if (it.kind !== 'error') diag(ctx, 'E205', args[0]!.span, `Expected Interval<T>, got ${formatSemType(it)}.`);
        ops.synthExpr(args[1]!, ctx);
      }
      return { kind: 'bool' };
    }
    case 'interval_intersect': {
      if (!expectArity(2)) return { kind: 'error' };
      const at = unwrapType(ops.synthExpr(args[0]!, ctx));
      const bt = unwrapType(ops.synthExpr(args[1]!, ctx, at.kind === 'interval' ? at : undefined));
      if (at.kind === 'error' || bt.kind === 'error') return { kind: 'error' };
      if (at.kind !== 'interval' || bt.kind !== 'interval') {
        diag(ctx, 'E205', span, `"interval_intersect" requires two Interval<T> arguments.`);
        return { kind: 'error' };
      }
      const ae = unwrapType(at.elem);
      const be = unwrapType(bt.elem);
      if (ae.kind === 'decimal' && be.kind === 'decimal') {
        if (ae.scale !== be.scale) {
          diag(ctx, 'E205', span, `"interval_intersect" Decimal Interval scales must match: ${formatSemType(at)} vs ${formatSemType(bt)}.`);
          return { kind: 'error' };
        }
        return {
          kind: 'option',
          elem: { kind: 'interval', elem: { kind: 'decimal', precision: Math.max(ae.precision, be.precision), scale: ae.scale } },
        };
      }
      const joined = lub(at.elem, bt.elem);
      if (joined === null) {
        diag(ctx, 'E205', span, `"interval_intersect" requires compatible Interval element types, got ${formatSemType(at)} and ${formatSemType(bt)}.`);
        return { kind: 'error' };
      }
      return { kind: 'option', elem: { kind: 'interval', elem: joined } };
    }
    case 'interval_span': {
      if (!expectArity(1)) return { kind: 'error' };
      const it = unwrapType(ops.synthExpr(args[0]!, ctx));
      if (it.kind === 'error') return { kind: 'error' };
      if (it.kind !== 'interval') {
        diag(ctx, 'E205', args[0]!.span, `Expected Interval<T>, got ${formatSemType(it)}.`);
        return { kind: 'error' };
      }
      const eu = unwrapType(it.elem);
      if (eu.kind === 'int' || (eu.kind === 'refined' && eu.base === 'int')) return { kind: 'int' };
      if (eu.kind === 'timestamp') return { kind: 'duration' };
      if (eu.kind === 'decimal') {
        return { kind: 'decimal', precision: Math.min(MAX_DECIMAL_PRECISION, eu.precision + 1), scale: eu.scale };
      }
      diag(
        ctx,
        'E205',
        args[0]!.span,
        `"interval_span" is only supported for Interval<Int>, Interval<Timestamp>, and Interval<Decimal(P, S)>, got ${formatSemType(it)}.`,
      );
      return { kind: 'error' };
    }
    default:
      return undefined;
  }
}
