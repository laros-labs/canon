import type { Expr } from '../ast.ts';
import type { Span } from '../diagnostics.ts';
import { resolveNamedTypeRef } from '../env.ts';
import {
  formatSemType,
  lub,
  unwrapType,
  type SemType,
} from '../types.ts';
import {
  diag,
  qnameText,
  type CheckContext,
  type SynthOps,
} from './context.ts';
import { checkV06Builtin } from './builtins-v06.ts';
import { requireBuiltinArity } from './helpers.ts';

/** Typechecks standard (non-temporal/state) built-in functions. Returns undefined for unknown names. */
export function checkStdBuiltin(
  name: string,
  args: readonly Expr[],
  span: Span,
  ctx: CheckContext,
  ops: SynthOps,
  expectedHint?: SemType,
): SemType | undefined {
  const v06Res = checkV06Builtin(name, args, span, ctx, ops, expectedHint);
  if (v06Res !== undefined) return v06Res;
  const requireArity = (n: number): boolean => requireBuiltinArity(name, args, n, span, ctx, ops);

  const hintUnwrapped = expectedHint !== undefined ? unwrapType(expectedHint) : undefined;

  switch (name) {
    case 'some': {
      if (!requireArity(1)) return { kind: 'error' };
      const elemHint = hintUnwrapped?.kind === 'option' ? hintUnwrapped.elem : undefined;
      const t = elemHint !== undefined ? ops.checkExpr(args[0]!, elemHint, ctx) : ops.synthExpr(args[0]!, ctx);
      return { kind: 'option', elem: t };
    }
    case 'ok': {
      if (!requireArity(1)) return { kind: 'error' };
      const okHint = hintUnwrapped?.kind === 'result' ? hintUnwrapped.ok : undefined;
      const t = okHint !== undefined ? ops.checkExpr(args[0]!, okHint, ctx) : ops.synthExpr(args[0]!, ctx);
      return { kind: 'result', ok: t, err: { kind: 'never' } };
    }
    case 'err': {
      if (!requireArity(1)) return { kind: 'error' };
      const errHint = hintUnwrapped?.kind === 'result' ? hintUnwrapped.err : undefined;
      const t = errHint !== undefined ? ops.checkExpr(args[0]!, errHint, ctx) : ops.synthExpr(args[0]!, ctx);
      return { kind: 'result', ok: { kind: 'never' }, err: t };
    }
    case 'is_ok':
    case 'is_err': {
      if (!requireArity(1)) return { kind: 'bool' };
      const t = unwrapType(ops.synthExpr(args[0]!, ctx));
      if (t.kind !== 'error' && t.kind !== 'result' && t.kind !== 'any_result') {
        diag(
          ctx,
          'E205',
          args[0]!.span,
          `"${name}" expects a Result value, got ${formatSemType(t)}.`,
        );
      }
      return { kind: 'bool' };
    }
    case 'bottom':
    case 'top': {
      if (!requireArity(1)) return { kind: 'error' };
      const arg = args[0]!;
      if (arg.kind !== 'ref') {
        diag(ctx, 'E205', arg.span, `"${name}" expects a lattice type name.`);
        ops.synthExpr(arg, ctx);
        return { kind: 'error' };
      }
      const ref =
        arg.name.segments.length === 2
          ? { area: arg.name.segments[0]!, name: arg.name.segments[1]!, span: arg.name.span }
          : arg.name.segments.length === 1
            ? { name: arg.name.segments[0]!, span: arg.name.span }
            : null;
      if (ref === null) {
        diag(ctx, 'E201', arg.span, `Invalid lattice type reference "${qnameText(arg.name)}".`);
        return { kind: 'error' };
      }
      const lt = resolveNamedTypeRef(ctx.area, ctx.program, ref, ctx.diags);
      if (lt.kind !== 'error' && unwrapType(lt).kind !== 'lattice') {
        diag(ctx, 'E205', arg.span, `"${name}" requires a lattice type, got ${formatSemType(lt)}.`);
        return { kind: 'error' };
      }
      return lt;
    }
    case 'min':
    case 'max': {
      if (!requireArity(2)) return { kind: 'error' };
      const t1 = ops.synthExpr(args[0]!, ctx);
      const t2 = ops.synthExpr(args[1]!, ctx, unwrapType(t1).kind === 'lattice' ? t1 : undefined);
      const joined = lub(t1, t2);
      if (joined === null) {
        diag(
          ctx,
          'E205',
          span,
          `Incompatible operands to "${name}": ${formatSemType(t1)} and ${formatSemType(t2)}.`,
        );
        return { kind: 'error' };
      }
      const ju = unwrapType(joined);
      if (ju.kind === 'lattice' && ju.isPartial) {
        diag(
          ctx,
          'E226',
          span,
          `"${name}" cannot be used on partial-order lattice "${ju.name}"; use "${name === 'min' ? 'meet' : 'join'}" instead.`,
        );
        return { kind: 'error' };
      }
      if (
        ju.kind !== 'error' &&
        ju.kind !== 'int' &&
        !(ju.kind === 'refined' && ju.base === 'int') &&
        ju.kind !== 'timestamp' &&
        ju.kind !== 'duration' &&
        ju.kind !== 'lattice'
      ) {
        diag(
          ctx,
          'E205',
          span,
          `"${name}" requires Int, Timestamp, Duration, or linear lattice values, got ${formatSemType(joined)}.`,
        );
        return { kind: 'error' };
      }
      return ju.kind === 'refined' ? { kind: 'int' } : joined;
    }
    case 'min_of':
    case 'max_of': {
      if (!requireArity(2)) return { kind: 'error' };
      const colT = unwrapType(ops.synthExpr(args[0]!, ctx));
      let elemHint: SemType | undefined;
      if (colT.kind === 'set' || colT.kind === 'list') {
        elemHint = colT.elem;
      } else if (colT.kind !== 'error') {
        diag(
          ctx,
          'E205',
          args[0]!.span,
          `"${name}" first argument must be Set or List, got ${formatSemType(colT)}.`,
        );
      }
      const defT =
        elemHint !== undefined && elemHint.kind !== 'never' && elemHint.kind !== 'error'
          ? ops.checkExpr(args[1]!, elemHint, ctx)
          : ops.synthExpr(args[1]!, ctx);
      const targetT =
        elemHint !== undefined && elemHint.kind !== 'never'
          ? lub(elemHint, defT) ?? { kind: 'error' as const }
          : defT;
      const tu = unwrapType(targetT);
      if (tu.kind === 'lattice' && tu.isPartial) {
        diag(
          ctx,
          'E226',
          span,
          `"${name}" cannot be used on partial-order lattice "${tu.name}"; use "${name === 'min_of' ? 'meet_of' : 'join_of'}" instead.`,
        );
        return { kind: 'error' };
      }
      if (
        tu.kind !== 'error' &&
        tu.kind !== 'never' &&
        tu.kind !== 'int' &&
        !(tu.kind === 'refined' && tu.base === 'int') &&
        tu.kind !== 'timestamp' &&
        tu.kind !== 'duration' &&
        tu.kind !== 'lattice'
      ) {
        diag(
          ctx,
          'E205',
          span,
          `"${name}" element type must be Int, Timestamp, Duration, or linear lattice, got ${formatSemType(targetT)}.`,
        );
        return { kind: 'error' };
      }
      return tu.kind === 'refined' ? { kind: 'int' } : targetT;
    }
    case 'size':
    case 'is_empty': {
      const retT: SemType = name === 'size' ? { kind: 'int' } : { kind: 'bool' };
      if (!requireArity(1)) return retT;
      const t = unwrapType(ops.synthExpr(args[0]!, ctx));
      if (t.kind !== 'error' && t.kind !== 'set' && t.kind !== 'map') {
        diag(
          ctx,
          'E205',
          args[0]!.span,
          `"${name}" expects Set or Map, got ${formatSemType(t)}.`,
        );
      }
      return retT;
    }
    case 'len': {
      if (!requireArity(1)) return { kind: 'int' };
      const t = unwrapType(ops.synthExpr(args[0]!, ctx));
      if (
        t.kind !== 'error' &&
        t.kind !== 'string' &&
        !(t.kind === 'refined' && t.base === 'string') &&
        t.kind !== 'list'
      ) {
        diag(
          ctx,
          'E205',
          args[0]!.span,
          `"len" expects String or List, got ${formatSemType(t)}.`,
        );
      }
      return { kind: 'int' };
    }
    case 'contains': {
      if (!requireArity(2)) return { kind: 'bool' };
      ops.checkExpr(args[0]!, { kind: 'string' }, ctx);
      ops.checkExpr(args[1]!, { kind: 'string' }, ctx);
      return { kind: 'bool' };
    }
    case 'concat': {
      if (!requireArity(2)) return { kind: 'error' };
      const l1 = unwrapType(ops.synthExpr(args[0]!, ctx));
      const l2 = unwrapType(
        ops.synthExpr(args[1]!, ctx, l1.kind === 'list' && l1.elem.kind !== 'never' ? l1 : undefined),
      );
      if (l1.kind === 'error' || l2.kind === 'error') return { kind: 'error' };
      if (l1.kind !== 'list' || l2.kind !== 'list') {
        diag(
          ctx,
          'E205',
          span,
          `"concat" expects two Lists, got ${formatSemType(l1)} and ${formatSemType(l2)}.`,
        );
        return { kind: 'error' };
      }
      const elemJ = lub(l1.elem, l2.elem);
      if (elemJ === null) {
        diag(
          ctx,
          'E205',
          span,
          `Incompatible List types in "concat": ${formatSemType(l1)} and ${formatSemType(l2)}.`,
        );
        return { kind: 'error' };
      }
      return { kind: 'list', elem: elemJ };
    }
    case 'get': {
      if (!requireArity(2)) return { kind: 'error' };
      const mT = unwrapType(ops.synthExpr(args[0]!, ctx));
      if (mT.kind !== 'map') {
        if (mT.kind !== 'error') {
          diag(ctx, 'E205', args[0]!.span, `"get" expects a Map, got ${formatSemType(mT)}.`);
        }
        ops.synthExpr(args[1]!, ctx);
        return { kind: 'error' };
      }
      ops.checkExpr(args[1]!, mT.key, ctx);
      return { kind: 'option', elem: mT.value };
    }
    case 'put': {
      if (!requireArity(3)) return { kind: 'error' };
      const mT = unwrapType(ops.synthExpr(args[0]!, ctx));
      if (mT.kind !== 'map') {
        if (mT.kind !== 'error') {
          diag(ctx, 'E205', args[0]!.span, `"put" expects a Map, got ${formatSemType(mT)}.`);
        }
        ops.synthExpr(args[1]!, ctx);
        ops.synthExpr(args[2]!, ctx);
        return { kind: 'error' };
      }
      const keyT = mT.key.kind === 'never' ? ops.synthExpr(args[1]!, ctx) : (ops.checkExpr(args[1]!, mT.key, ctx), mT.key);
      const valT = mT.value.kind === 'never' ? ops.synthExpr(args[2]!, ctx) : (ops.checkExpr(args[2]!, mT.value, ctx), mT.value);
      return mT.key.kind === 'never' || mT.value.kind === 'never'
        ? { kind: 'map', key: keyT, value: valT }
        : mT;
    }
    case 'remove': {
      if (!requireArity(2)) return { kind: 'error' };
      const mT = unwrapType(ops.synthExpr(args[0]!, ctx));
      if (mT.kind !== 'map') {
        if (mT.kind !== 'error') {
          diag(ctx, 'E205', args[0]!.span, `"remove" expects a Map, got ${formatSemType(mT)}.`);
        }
        ops.synthExpr(args[1]!, ctx);
        return { kind: 'error' };
      }
      ops.checkExpr(args[1]!, mT.key, ctx);
      return mT;
    }
    case 'keys': {
      if (!requireArity(1)) return { kind: 'error' };
      const t = unwrapType(ops.synthExpr(args[0]!, ctx));
      if (t.kind === 'map') return { kind: 'set', elem: t.key };
      if (t.kind !== 'error') {
        diag(ctx, 'E205', args[0]!.span, `"keys" expects a Map, got ${formatSemType(t)}.`);
      }
      return { kind: 'error' };
    }
    case 'unwrap_or': {
      if (!requireArity(2)) return { kind: 'error' };
      const optT = unwrapType(ops.synthExpr(args[0]!, ctx));
      if (optT.kind !== 'option') {
        if (optT.kind !== 'error') {
          diag(
            ctx,
            'E205',
            args[0]!.span,
            `"unwrap_or" expects Option<T>, got ${formatSemType(optT)}.`,
          );
        }
        ops.synthExpr(args[1]!, ctx);
        return { kind: 'error' };
      }
      if (optT.elem.kind === 'never') {
        return ops.synthExpr(args[1]!, ctx, expectedHint);
      }
      const fbT = ops.synthExpr(args[1]!, ctx, optT.elem);
      const joined = lub(optT.elem, fbT);
      if (joined === null) {
        diag(
          ctx,
          'E205',
          span,
          `Fallback type ${formatSemType(fbT)} is incompatible with ${formatSemType(optT)}.`,
        );
        return { kind: 'error' };
      }
      return joined;
    }
    case 'map_empty': {
      if (!requireArity(0)) return { kind: 'error' };
      return hintUnwrapped?.kind === 'map'
        ? expectedHint!
        : { kind: 'map', key: { kind: 'never' }, value: { kind: 'never' } };
    }
    default:
      return undefined;
  }
}
