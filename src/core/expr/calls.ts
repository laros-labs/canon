import type { Expr } from '../ast.ts';
import type { Span } from '../diagnostics.ts';
import {
  lookupCallable,
  resolveConstructor,
  type CallableEntry,
} from '../env.ts';
import {
  BUILTIN_FUNCTION_NAMES,
  containsEntityType,
  type SemType,
} from '../types.ts';
import { checkBuiltinOrCall } from './builtins.ts';
import {
  checkStateAccessAllowed,
  diag,
  qnameText,
  type CheckContext,
  type SynthOps,
} from './context.ts';

function checkCallableInvocation(
  entry: CallableEntry,
  args: readonly Expr[],
  span: Span,
  ctx: CheckContext,
  ops: SynthOps,
): SemType {
  if (entry.kind === 'action') {
    diag(
      ctx,
      'E214',
      span,
      `Action "${entry.name}" cannot be called inside an expression; use a "step" statement.`,
    );
    for (const a of args) ops.synthExpr(a, ctx);
    return { kind: 'error' };
  }
  if (entry.kind === 'binds_fn' && entry.area !== ctx.area.areaName) {
    diag(
      ctx,
      'E220',
      span,
      `Cannot call external binding "${entry.area}::${entry.name}" across area boundary.`,
    );
  }
  if (entry.kind === 'binds_fn' && entry.external) {
    const allowedExternal =
      ctx.mode === 'sweep' || ctx.mode === 'law_pure' || ctx.mode === 'example';
    if (!allowedExternal) {
      diag(
        ctx,
        'E219',
        span,
        `External function "${entry.name}" cannot be called inside the TS oracle (${ctx.mode}); external binds fn calls are allowed only in sweep, [pure] law, and example.`,
      );
    }
  }
  if (
    entry.area !== ctx.area.areaName &&
    (entry.kind === 'rule' || entry.kind === 'grid' || entry.kind === 'binds_fn') &&
    (containsEntityType(entry.returnType) || entry.params.some((p) => containsEntityType(p.type)))
  ) {
    diag(
      ctx,
      'E220',
      span,
      `Cannot call ${entry.kind === 'binds_fn' ? 'external binding' : entry.kind} "${entry.area}::${entry.name}" across area boundary because its signature references a stateful entity.`,
    );
  }
  if (entry.kind === 'rule' && entry.purity === 'state_reader') {
    if (entry.area !== ctx.area.areaName) {
      diag(
        ctx,
        'E220',
        span,
        `Cannot call StateReader rule "${entry.area}::${entry.name}" across area boundary.`,
      );
    }
    checkStateAccessAllowed(span, ctx, `StateReader rule "${entry.name}"`);
  }

  if (args.length !== entry.params.length) {
    diag(
      ctx,
      'E205',
      span,
      `"${entry.name}" expects ${entry.params.length} argument(s), got ${args.length}.`,
    );
  }
  for (let i = 0; i < args.length; i++) {
    const param = entry.params[i];
    if (param !== undefined) {
      ops.checkExpr(args[i]!, param.type, ctx);
    } else {
      ops.synthExpr(args[i]!, ctx);
    }
  }
  return entry.returnType;
}

export function synthCallExpr(
  expr: Extract<Expr, { kind: 'call' }>,
  ctx: CheckContext,
  ops: SynthOps,
  expectedHint?: SemType,
): SemType {
  if (expr.callee.kind !== 'ref') {
    diag(
      ctx,
      'E205',
      expr.callee.span,
      'Call target must be a named function or variant constructor.',
    );
    for (const a of expr.args) ops.synthExpr(a, ctx);
    return { kind: 'error' };
  }
  const qname = expr.callee.name;
  const segs = qname.segments;
  if (
    segs.length === 1 &&
    BUILTIN_FUNCTION_NAMES.has(segs[0]!.name) &&
    !ctx.area.callables.has(segs[0]!.name) &&
    !ctx.area.importedCallables.has(segs[0]!.name)
  ) {
    return checkBuiltinOrCall(segs[0]!.name, expr.args, expr.span, ctx, ops, expectedHint);
  }
  const callLookup = lookupCallable(ctx.area, ctx.program, qname);
  if (callLookup.entry !== undefined) {
    return checkCallableInvocation(callLookup.entry, expr.args, expr.span, ctx, ops);
  }
  if (callLookup.code === 'E504') {
    diag(ctx, 'E504', expr.callee.span, callLookup.error!);
    for (const a of expr.args) ops.synthExpr(a, ctx);
    return { kind: 'error' };
  }
  const ctor = resolveConstructor(ctx.area, ctx.program, qname, expectedHint);
  if (ctor.entry !== undefined) {
    if (ctor.entry.kind !== 'union_variant') {
      diag(
        ctx,
        'E205',
        expr.span,
        `"${qnameText(qname)}" is not a function or parameterized variant constructor.`,
      );
      for (const a of expr.args) ops.synthExpr(a, ctx);
      return { kind: 'error' };
    }
    if (expr.args.length !== ctor.entry.argTypes.length) {
      diag(
        ctx,
        'E205',
        expr.span,
        `Variant "${ctor.entry.name}" expects ${ctor.entry.argTypes.length} argument(s), got ${expr.args.length}.`,
      );
    }
    for (let i = 0; i < expr.args.length; i++) {
      const argT = ctor.entry.argTypes[i];
      if (argT !== undefined) {
        ops.checkExpr(expr.args[i]!, argT, ctx);
      } else {
        ops.synthExpr(expr.args[i]!, ctx);
      }
    }
    return ctor.entry.unionType;
  }
  if (ctor.code === 'E504') {
    diag(ctx, 'E504', expr.callee.span, ctor.error!);
  } else if (ctor.ambiguous) {
    diag(ctx, 'E204', expr.callee.span, ctor.error!);
  } else {
    diag(
      ctx,
      'E201',
      expr.callee.span,
      callLookup.error ?? `Unknown function or variant "${qnameText(qname)}".`,
    );
  }
  for (const a of expr.args) ops.synthExpr(a, ctx);
  return { kind: 'error' };
}
