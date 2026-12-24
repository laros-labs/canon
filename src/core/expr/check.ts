import type { Expr } from '../ast.ts';
import { extractConstInt, resolveConstructor } from '../env.ts';
import { matchesPattern, matchesStringFormat } from '../string-formats.ts';
import { formatSemType, isSubtype, unwrapType, type SemType } from '../types.ts';
import { decimalLiteralFitsTarget } from '../checker/decimal-check.ts';
import { synthNullaryCtorRef } from './calls.ts';
import { bindLocal, cloneContext, diag, recordLabel, type CheckContext, type SynthOps } from './context.ts';
import { checkLetBinding, checkMatchExpr } from './forms.ts';
import { matchesAlphabet } from './helpers.ts';
import { narrowCondition } from './narrowing.ts';
import { checkRecordFieldsWithOps } from './records.ts';
import { synthMapCompExpr } from './v06-synth.ts';

export function checkExprImpl(expr: Expr, expected: SemType, ctx: CheckContext, ops: SynthOps): SemType {
  if (expected.kind === 'error') {
    return ops.synthExpr(expr, ctx);
  }

  // Handle `refined_alias` target: literals and constructors check against underlying base;
  // general expressions must satisfy isSubtype(inferred, expected).
  const effExpected = unwrapType(expected);

  if (effExpected.kind === 'refined') {
    if (effExpected.base === 'int') {
      const val = extractConstInt(expr);
      if (val !== null) {
        if (val < effExpected.min || val > effExpected.max) {
          diag(ctx, 'E205', expr.span, `Integer literal ${val} is outside expected bounds ${effExpected.min}..${effExpected.max}.`);
          return { kind: 'error' };
        }
        return expected;
      }
    } else if (effExpected.base === 'string' && expr.kind === 'string') {
      const len = [...expr.value].length;
      if (len < effExpected.min || len > effExpected.max) {
        diag(ctx, 'E205', expr.span, `String literal length ${len} is outside expected bounds ${effExpected.min}..${effExpected.max}.`);
        return { kind: 'error' };
      }
      if (effExpected.alphabet !== undefined && !matchesAlphabet(expr.value, effExpected.alphabet)) {
        diag(ctx, 'E205', expr.span, `String literal does not conform to alphabet "${effExpected.alphabet}".`);
        return { kind: 'error' };
      }
      if (effExpected.format !== undefined && !matchesStringFormat(expr.value, effExpected.format)) {
        diag(ctx, 'E205', expr.span, `String literal does not conform to format "${effExpected.format}".`);
        return { kind: 'error' };
      }
      if (effExpected.pattern !== undefined && !matchesPattern(expr.value, effExpected.pattern)) {
        diag(ctx, 'E205', expr.span, `String literal does not conform to pattern ${JSON.stringify(effExpected.pattern)}.`);
        return { kind: 'error' };
      }
      return expected;
    }
  }

  switch (expr.kind) {
    case 'paren':
      return checkExprImpl(expr.inner, expected, ctx, ops);

    case 'labeled':
      recordLabel(expr.label, ctx);
      return checkExprImpl(expr.expr, expected, ctx, ops);

    case 'decimal': {
      if (effExpected.kind === 'decimal') {
        if (!decimalLiteralFitsTarget(expr.unscaled, expr.scale, effExpected.precision, effExpected.scale)) {
          diag(
            ctx,
            'E205',
            expr.span,
            `Decimal literal "${expr.raw}" does not fit in ${formatSemType(effExpected)}.`,
          );
          return { kind: 'error' };
        }
        return expected;
      }
      break;
    }

    case 'lambda':
      diag(ctx, 'E322', expr.span, 'Lambdas "fn(...) => ..." are only allowed in lambda argument slots of built-in list_* combinators.');
      return { kind: 'error' };

    case 'unary': {
      if (expr.op === '-' && effExpected.kind === 'decimal') {
        let inner = expr.operand;
        while (inner.kind === 'paren') inner = inner.inner;
        if (inner.kind === 'decimal') {
          if (!decimalLiteralFitsTarget(inner.unscaled, inner.scale, effExpected.precision, effExpected.scale)) {
            diag(ctx, 'E205', expr.span, `Decimal literal "-${inner.raw}" does not fit in ${formatSemType(effExpected)}.`);
            return { kind: 'error' };
          }
          return expected;
        }
      }
      if (extractConstInt(expr) === null) break;
      if (expected.kind === 'refined_alias') {
        const inferred = ops.synthExpr(expr, ctx);
        if (inferred.kind !== 'error' && isSubtype(inferred, effExpected)) {
          return expected;
        }
        diag(ctx, 'E205', expr.span, `Expected ${formatSemType(expected)}, got ${formatSemType(inferred)}.`);
        return { kind: 'error' };
      }
      break;
    }
    case 'int':
    case 'string':
    case 'bool':
    case 'unit': {
      if (expected.kind === 'refined_alias') {
        const inferred = ops.synthExpr(expr, ctx);
        if (inferred.kind !== 'error' && isSubtype(inferred, effExpected)) {
          return expected;
        }
        diag(ctx, 'E205', expr.span, `Expected ${formatSemType(expected)}, got ${formatSemType(inferred)}.`);
        return { kind: 'error' };
      }
      break;
    }

    case 'none': {
      if (effExpected.kind === 'option') return expected;
      diag(ctx, 'E205', expr.span, `Expected ${formatSemType(expected)}, got "none" (Option value).`);
      return { kind: 'error' };
    }

    case 'set_lit': {
      if (effExpected.kind === 'set') {
        for (const el of expr.elements) {
          checkExprImpl(el, effExpected.elem, ctx, ops);
        }
        return expected;
      }
      break;
    }

    case 'list_lit': {
      if (effExpected.kind === 'list') {
        if (effExpected.lenBounds !== undefined) {
          if (expr.elements.length < effExpected.lenBounds.min || expr.elements.length > effExpected.lenBounds.max) {
            diag(
              ctx,
              'E205',
              expr.span,
              `List literal length ${expr.elements.length} is outside expected bounds ${effExpected.lenBounds.min}..${effExpected.lenBounds.max}.`,
            );
          }
        }
        for (const el of expr.elements) {
          checkExprImpl(el, effExpected.elem, ctx, ops);
        }
        return expected;
      }
      break;
    }

    case 'tuple_lit': {
      if (effExpected.kind === 'tuple') {
        if (expr.elements.length !== effExpected.elems.length) {
          diag(ctx, 'E205', expr.span, `Expected ${effExpected.elems.length}-tuple, got ${expr.elements.length}-tuple.`);
          for (const el of expr.elements) ops.synthExpr(el, ctx);
          return { kind: 'error' };
        }
        for (let i = 0; i < expr.elements.length; i++) {
          checkExprImpl(expr.elements[i]!, effExpected.elems[i]!, ctx, ops);
        }
        return expected;
      }
      break;
    }

    case 'map_of': {
      if (effExpected.kind === 'map') {
        if (expr.comp !== undefined) {
          synthMapCompExpr(expr, ctx, effExpected, ops);
          return expected;
        }
        for (const e of expr.entries) {
          checkExprImpl(e.key, effExpected.key, ctx, ops);
          checkExprImpl(e.value, effExpected.value, ctx, ops);
        }
        return expected;
      }
      break;
    }

    case 'builtin': {
      if (expr.name === 'some' && effExpected.kind === 'option' && expr.args.length === 1) {
        checkExprImpl(expr.args[0]!, effExpected.elem, ctx, ops);
        return expected;
      }
      if (expr.name === 'ok' && effExpected.kind === 'result' && expr.args.length === 1) {
        checkExprImpl(expr.args[0]!, effExpected.ok, ctx, ops);
        return expected;
      }
      if (expr.name === 'err' && effExpected.kind === 'result' && expr.args.length === 1) {
        checkExprImpl(expr.args[0]!, effExpected.err, ctx, ops);
        return expected;
      }
      if (expr.name === 'map_empty' && effExpected.kind === 'map' && expr.args.length === 0) {
        return expected;
      }
      break;
    }

    case 'record_lit': {
      if (expr.typeRef === undefined && effExpected.kind === 'record') {
        checkRecordFieldsWithOps(expr.fields, effExpected.fields, expected, expr.span, ctx, ops);
        return expected;
      }
      break;
    }

    case 'ref': {
      if (expr.name.segments.length === 1 && ctx.locals.has(expr.name.segments[0]!.name)) {
        const localName = expr.name.segments[0]!.name;
        if (effExpected.kind !== 'option' && ctx.nonNoneOptionVars?.has(localName)) {
          const localU = unwrapType(ctx.locals.get(localName)!);
          if (localU.kind === 'option' && isSubtype(localU.elem, expected)) {
            return expected;
          }
        }
        break;
      }
      const ctor = resolveConstructor(ctx.area, ctx.program, expr.name, effExpected);
      if (ctor.entry !== undefined) {
        if (ctor.entry.kind === 'union_variant' && ctor.entry.argTypes.length > 0) {
          diag(ctx, 'E205', expr.span, `Variant "${ctor.entry.name}" expects ${ctor.entry.argTypes.length} argument(s).`);
          return { kind: 'error' };
        }
        const cType = synthNullaryCtorRef(ctor.entry, effExpected, expr.span, ctx);
        if (cType.kind === 'error') return { kind: 'error' };
        if (
          ctor.entry.kind === 'enum_member' &&
          effExpected.kind === 'subset' &&
          effExpected.parentEnum.area === ctor.entry.area &&
          effExpected.parentEnum.name === ctor.entry.enumName
        ) {
          if (!effExpected.members.includes(ctor.entry.name)) {
            diag(ctx, 'E205', expr.span, `Enum member "${ctor.entry.name}" is not in subset ${formatSemType(effExpected)}.`);
            return { kind: 'error' };
          }
          return expected;
        }
        if (isSubtype(cType, effExpected)) {
          return expected;
        }
        diag(ctx, 'E205', expr.span, `Expected ${formatSemType(expected)}, got ${formatSemType(cType)}.`);
        return { kind: 'error' };
      }
      if (ctor.code === 'E504') {
        diag(ctx, 'E504', expr.span, ctor.error!);
        return { kind: 'error' };
      }
      if (ctor.ambiguous) {
        diag(ctx, 'E204', expr.span, ctor.error!);
        return { kind: 'error' };
      }
      break;
    }

    case 'if': {
      checkExprImpl(expr.cond, { kind: 'bool' }, ctx, ops);
      const { thenCtx, elseCtx } = narrowCondition(expr.cond, ctx);
      checkExprImpl(expr.thenExpr, expected, thenCtx, ops);
      checkExprImpl(expr.elseExpr, expected, elseCtx, ops);
      return expected;
    }

    case 'let': {
      const valT = checkLetBinding(expr, ctx, ops);
      const bodyCtx = cloneContext(ctx);
      bindLocal(bodyCtx, expr.name, valT, 'Local variable');
      return checkExprImpl(expr.body, expected, bodyCtx, ops);
    }

    case 'match':
      return checkMatchExpr(expr, expected, ctx, ops);

    case 'hole': {
      diag(
        ctx,
        'E305',
        expr.span,
        expr.question !== undefined
          ? `Open question: ${expr.question.value}`
          : 'Open question hole "?" requires resolution before verification.',
      );
      return expected;
    }

    default:
      break;
  }

  const inferred = ops.synthExpr(expr, ctx, effExpected);
  if (inferred.kind === 'error') {
    return expected;
  }
  if (!isSubtype(inferred, expected)) {
    diag(ctx, 'E205', expr.span, `Expected ${formatSemType(expected)}, got ${formatSemType(inferred)}.`);
    return { kind: 'error' };
  }
  return expected;
}
