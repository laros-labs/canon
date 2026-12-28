import type { Expr } from '../ast.ts';
import type { Span } from '../diagnostics.ts';
import {
  checkAreaImportAllowed,
  ctorType,
  lookupCallable,
  resolveConstructor,
  resolveNamedTypeRef,
  type CallableEntry,
  type ConstructorEntry,
} from '../env.ts';
import {
  BUILTIN_FUNCTION_NAMES,
  containsEntityType,
  containsNeverType,
  formatSemType,
  isSubtype,
  unwrapType,
  type SemType,
} from '../types.ts';
import { matchGenericHintTypeArgs, validateInferredGenericExpr } from './field-match.ts';
import { allEntitiesAllowedInArea, callableEntitiesAllowedInArea } from '../resolver/cross-area.ts';
import { containsTypeParam, inferTypeParams, instantiateGenericType, substituteSemType } from '../resolver/generics.ts';
import { checkBuiltinOrCall } from './builtins.ts';
import { checkStateAccessAllowed, diag, qnameText, type CheckContext, type SynthOps } from './context.ts';
import { isEmptyOrAmbiguousExpr } from './helpers.ts';

export function synthNullaryCtorRef(entry: ConstructorEntry, expectedHint: SemType | undefined, span: Span, ctx: CheckContext): SemType {
  if (entry.kind !== 'union_variant') return ctorType(entry);
  const owner = ctx.program.areas.get(entry.area);
  const tDecl = owner?.types.get(entry.unionName);
  if (tDecl === undefined || tDecl.typeParams === undefined || tDecl.typeParams.length === 0) {
    return ctorType(entry);
  }
  const h = expectedHint !== undefined ? unwrapType(expectedHint) : undefined;
  if (h?.kind === 'union' && h.area === entry.area && (h.genericBaseName ?? h.name) === entry.unionName && h.typeArgs !== undefined) {
    return instantiateGenericType(tDecl, h.typeArgs, owner!, ctx.program, span, ctx.diags);
  }
  diag(ctx, 'E208', span, `Cannot infer type arguments for generic union variant "${entry.name}"; add a type annotation.`);
  return { kind: 'error' };
}

function checkCallableInvocation(
  entry: CallableEntry,
  args: readonly Expr[],
  span: Span,
  ctx: CheckContext,
  ops: SynthOps,
  expectedHint?: SemType,
): SemType {
  if (entry.kind === 'action') {
    diag(ctx, 'E214', span, `Action "${entry.name}" cannot be called inside an expression; use a "step" statement.`);
    for (const a of args) ops.synthExpr(a, ctx);
    return { kind: 'error' };
  }
  if (entry.kind === 'check' || entry.kind === 'effect') {
    diag(
      ctx,
      'E214',
      span,
      `"${entry.kind}" "${entry.name}" cannot be called as a value expression; use a "${entry.kind} ${entry.name}(...)" statement.`,
    );
    for (const a of args) ops.synthExpr(a, ctx);
    return { kind: 'error' };
  }
  if (entry.kind === 'binds_fn' && entry.area !== ctx.area.areaName && entry.isExternFn !== true) {
    diag(ctx, 'E220', span, `Cannot call external binding "${entry.area}::${entry.name}" across area boundary.`);
  }
  if (entry.kind === 'binds_fn' && entry.external && entry.isExternFn !== true) {
    const allowedExternal = ctx.mode === 'sweep' || ctx.mode === 'law_pure' || ctx.mode === 'example';
    if (!allowedExternal) {
      diag(
        ctx,
        'E219',
        span,
        `External function "${entry.name}" cannot be called inside the TS oracle (${ctx.mode}); external binds fn calls are allowed only in sweep, [pure] law, and example.`,
      );
    }
  }
  if (entry.kind === 'query') {
    if (entry.area !== ctx.area.areaName && !ctx.area.readsAreas.has(entry.area)) {
      diag(ctx, 'E220', span, `Cannot call query "${entry.area}::${entry.name}" across area boundary without "reads ${entry.area}".`);
    }
    checkStateAccessAllowed(span, ctx, `query "${entry.name}"`);
    if (ctx.mode === 'state_rule' || ctx.mode === 'invariant') {
      diag(ctx, 'E214', span, `Query "${entry.name}" cannot be called inside a ${ctx.mode === 'state_rule' ? 'rule' : 'invariant'}.`);
    }
  }
  if (
    entry.area !== ctx.area.areaName &&
    (entry.kind === 'rule' || entry.kind === 'grid' || entry.kind === 'binds_fn' || entry.kind === 'query') &&
    !callableEntitiesAllowedInArea(entry, ctx.area) &&
    (containsEntityType(entry.returnType) || entry.params.some(p => containsEntityType(p.type)))
  ) {
    diag(
      ctx,
      'E220',
      span,
      `Cannot call ${entry.kind === 'binds_fn' ? 'external binding' : entry.kind} "${entry.area}::${entry.name}" across area boundary without "reads".`,
    );
  }
  if (entry.kind === 'rule' && entry.purity === 'state_reader') {
    if (entry.area !== ctx.area.areaName && !ctx.area.readsAreas.has(entry.area)) {
      diag(
        ctx,
        'E220',
        span,
        `Cannot call StateReader rule "${entry.area}::${entry.name}" across area boundary without "reads ${entry.area}".`,
      );
    }
    checkStateAccessAllowed(span, ctx, `StateReader rule "${entry.name}"`);
  }

  if (args.length !== entry.params.length) {
    diag(ctx, 'E205', span, `"${entry.name}" expects ${entry.params.length} argument(s), got ${args.length}.`);
    for (const a of args) ops.synthExpr(a, ctx);
    return { kind: 'error' };
  }

  if (
    (entry.kind === 'rule' || (entry.kind === 'binds_fn' && entry.isExternFn === true)) &&
    entry.typeParams !== undefined &&
    entry.typeParams.length > 0
  ) {
    const argTypes: SemType[] = [];
    for (let i = 0; i < args.length; i++) {
      const pType = entry.params[i]!.type;
      argTypes.push(!containsTypeParam(pType) ? ops.checkExpr(args[i]!, pType, ctx) : ops.synthExpr(args[i]!, ctx));
    }
    const inferred = inferTypeParams(
      entry.typeParams,
      entry.params.map(p => p.type),
      argTypes,
      expectedHint !== undefined && expectedHint.kind !== 'error' ? { pat: entry.returnType, expected: expectedHint } : undefined,
    );
    if (inferred === null) {
      diag(ctx, 'E208', span, `Cannot infer type arguments for generic rule "${entry.name}"; add a type annotation.`);
      return { kind: 'error' };
    }
    const subst = new Map<string, SemType>(entry.typeParams.map((tp, i) => [tp, inferred[i]!]));
    const instParams = entry.params.map(p => substituteSemType(p.type, subst));
    const instRet = substituteSemType(entry.returnType, subst);
    if (
      entry.area !== ctx.area.areaName &&
      (!allEntitiesAllowedInArea(instRet, ctx.area) || instParams.some(pt => !allEntitiesAllowedInArea(pt, ctx.area)))
    ) {
      diag(
        ctx,
        'E220',
        span,
        `Cannot call rule "${entry.area}::${entry.name}" across area boundary because its instantiated signature references a stateful entity outside "reads".`,
      );
    }
    for (let i = 0; i < args.length; i++) {
      const pType = entry.params[i]!.type;
      if (!containsTypeParam(pType)) continue;
      if (isEmptyOrAmbiguousExpr(args[i]!, ctx) || containsNeverType(argTypes[i]!)) {
        ops.checkExpr(args[i]!, instParams[i]!, ctx);
      } else if (argTypes[i]!.kind !== 'error' && !isSubtype(argTypes[i]!, instParams[i]!)) {
        diag(ctx, 'E205', args[i]!.span, `Expected ${formatSemType(instParams[i]!)}, got ${formatSemType(argTypes[i]!)}.`);
      }
    }
    return instRet;
  }

  for (let i = 0; i < args.length; i++) {
    ops.checkExpr(args[i]!, entry.params[i]!.type, ctx);
  }
  if (entry.kind === 'query' && entry.errorType.kind !== 'never') {
    return { kind: 'result', ok: entry.returnType, err: entry.errorType };
  }
  return entry.returnType;
}

function checkParameterizedVariant(
  entry: Extract<ConstructorEntry, { kind: 'union_variant' }>,
  args: readonly Expr[],
  span: Span,
  ctx: CheckContext,
  ops: SynthOps,
  expectedHint?: SemType,
): SemType {
  const baseU = unwrapType(entry.unionType);
  if (baseU.kind === 'union' && baseU.namedVariants?.has(entry.name)) {
    diag(ctx, 'E205', span, `Variant "${entry.name}" declares named fields; use "${entry.name} { ... }" construction syntax.`);
    for (const a of args) ops.synthExpr(a, ctx);
    return { kind: 'error' };
  }
  if (args.length !== entry.argTypes.length) {
    diag(ctx, 'E205', span, `Variant "${entry.name}" expects ${entry.argTypes.length} argument(s), got ${args.length}.`);
    for (const a of args) ops.synthExpr(a, ctx);
    return { kind: 'error' };
  }
  const owner = ctx.program.areas.get(entry.area);
  const tDecl = owner?.types.get(entry.unionName);
  if (tDecl === undefined || tDecl.typeParams === undefined || tDecl.typeParams.length === 0) {
    for (let i = 0; i < args.length; i++) {
      ops.checkExpr(args[i]!, entry.argTypes[i]!, ctx);
    }
    return entry.unionType;
  }

  const hintArgs = matchGenericHintTypeArgs(expectedHint, 'union', entry.area, entry.unionName);
  let typeArgs: readonly SemType[] | null = null;
  let argTypes: SemType[] | null = null;
  if (hintArgs !== undefined) {
    typeArgs = hintArgs;
  } else {
    argTypes = args.map((a, i) =>
      !containsTypeParam(entry.argTypes[i]!) ? ops.checkExpr(a, entry.argTypes[i]!, ctx) : ops.synthExpr(a, ctx),
    );
    typeArgs = inferTypeParams(
      tDecl.typeParams,
      entry.argTypes,
      argTypes,
      expectedHint !== undefined && expectedHint.kind !== 'error' ? { pat: entry.unionType, expected: expectedHint } : undefined,
    );
  }
  if (typeArgs === null) {
    diag(ctx, 'E208', span, `Cannot infer type arguments for generic variant "${entry.name}"; add a type annotation.`);
    return { kind: 'error' };
  }
  const instUnion = instantiateGenericType(tDecl, typeArgs, owner!, ctx.program, span, ctx.diags);
  const uInst = unwrapType(instUnion);
  const instArgTypes = uInst.kind === 'union' ? (uInst.variants.get(entry.name) ?? entry.argTypes) : entry.argTypes;
  for (let i = 0; i < args.length; i++) {
    if (argTypes === null) {
      ops.checkExpr(args[i]!, instArgTypes[i]!, ctx);
    } else {
      validateInferredGenericExpr(args[i]!, entry.argTypes[i]!, argTypes[i], instArgTypes[i], ctx, ops);
    }
  }
  return instUnion;
}

export function synthCallExpr(expr: Extract<Expr, { kind: 'call' }>, ctx: CheckContext, ops: SynthOps, expectedHint?: SemType): SemType {
  if (expr.callee.kind !== 'ref') {
    diag(ctx, 'E205', expr.callee.span, 'Call target must be a named function or variant constructor.');
    for (const a of expr.args) ops.synthExpr(a, ctx);
    return { kind: 'error' };
  }
  const qname = expr.callee.name;
  const segs = qname.segments;
  if (segs.length === 1 || segs.length === 2) {
    const vArea = segs.length === 2 ? ctx.program.areas.get(segs[0]!.name) : ctx.area;
    const rawNm = segs.length === 2 ? segs[1]!.name : segs[0]!.name;
    const vInfo =
      vArea?.views?.get(rawNm) ?? (rawNm.startsWith('project_') ? vArea?.views?.get(rawNm.slice('project_'.length)) : undefined);
    if (vArea !== undefined && vInfo !== undefined) {
      for (const a of expr.args) ops.synthExpr(a, ctx);
      const tEntry = vArea.types.get(vInfo.name);
      return tEntry?.semType ?? { kind: 'record', area: vArea.areaName, name: vInfo.name, fields: vInfo.outputFields };
    }
  }
  if (segs.length === 1 && !ctx.area.callables.has(segs[0]!.name) && !ctx.area.importedCallables.has(segs[0]!.name)) {
    const fnName = segs[0]!.name;
    if (fnName === 'next_seq') {
      const allowedMode = ctx.mode === 'action_pre' || ctx.mode === 'action_effect' || ctx.mode === 'effect';
      if (!allowedMode || ctx.inCombinatorLambda === true) {
        diag(
          ctx,
          'E424',
          expr.span,
          '"next_seq" is only allowed inside actions and effects (not rules, queries, invariants, laws, examples, or combinator lambdas).',
        );
        for (const a of expr.args) ops.synthExpr(a, ctx);
        return { kind: 'int' };
      }
      if (expr.args.length !== 1 || expr.args[0]!.kind !== 'state_field') {
        diag(ctx, 'E424', expr.span, '"next_seq" expects a single local state field argument: next_seq(state.<field>).');
        for (const a of expr.args) ops.synthExpr(a, ctx);
        return { kind: 'int' };
      }
      const sfNode = expr.args[0]!;
      if (sfNode.area !== undefined && sfNode.area.name !== ctx.area.areaName) {
        diag(ctx, 'E424', sfNode.span, `"next_seq" cannot allocate from foreign state "${sfNode.area.name}::state.${sfNode.field.name}".`);
        return { kind: 'int' };
      }
      const sf = ctx.area.stateFields.get(sfNode.field.name);
      if (sf === undefined) {
        diag(ctx, 'E424', sfNode.field.span, `Unknown state field "state.${sfNode.field.name}" in next_seq.`);
        return { kind: 'int' };
      }
      if (sf.isGhost) {
        diag(ctx, 'E424', sfNode.span, `next_seq target "state.${sfNode.field.name}" cannot be a ghost field.`);
      } else if (sf.mutability !== 'var') {
        diag(ctx, 'E424', sfNode.span, `next_seq target "state.${sfNode.field.name}" must be declared "var".`);
      }
      const su = unwrapType(sf.type);
      if (su.kind !== 'error' && su.kind !== 'int') {
        diag(ctx, 'E424', sfNode.span, `next_seq target "state.${sfNode.field.name}" must have type Int, got ${formatSemType(sf.type)}.`);
      }
      return { kind: 'int' };
    }
    if (fnName === 'scan_all') {
      if (expr.args.length !== 1 || expr.args[0]!.kind !== 'ref') {
        diag(ctx, 'E205', expr.span, '"scan_all(E)" expects a single entity type name.');
        for (const a of expr.args) ops.synthExpr(a, ctx);
        return { kind: 'error' };
      }
      const arg = expr.args[0]!;
      const ref =
        arg.name.segments.length === 2
          ? { area: arg.name.segments[0]!, name: arg.name.segments[1]!, span: arg.name.span }
          : arg.name.segments.length === 1
            ? { name: arg.name.segments[0]!, span: arg.name.span }
            : null;
      if (ref === null) {
        diag(ctx, 'E201', arg.span, `Invalid type reference "${qnameText(arg.name)}" in scan_all(...).`);
        return { kind: 'error' };
      }
      if (ref.area !== undefined) {
        const impErr = checkAreaImportAllowed(ctx.area, ref.area.name);
        if (impErr !== null) {
          diag(ctx, 'E504', ref.area.span, impErr);
          return { kind: 'error' };
        }
      }
      const t = resolveNamedTypeRef(ctx.area, ctx.program, ref, ctx.diags);
      if (t.kind === 'error') return { kind: 'error' };
      const tu = unwrapType(t);
      if (tu.kind !== 'entity' && tu.kind !== 'atom') {
        diag(ctx, 'E205', arg.span, `"scan_all(E)" expects an entity type, got ${formatSemType(t)}.`);
        return { kind: 'error' };
      }
      if (tu.kind === 'entity') checkStateAccessAllowed(expr.span, ctx, `scan_all(${tu.name})`);
      return { kind: 'set', elem: t };
    }
  }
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
    return checkCallableInvocation(callLookup.entry, expr.args, expr.span, ctx, ops, expectedHint);
  }
  if (callLookup.code === 'E504') {
    diag(ctx, 'E504', expr.callee.span, callLookup.error!);
    for (const a of expr.args) ops.synthExpr(a, ctx);
    return { kind: 'error' };
  }
  const ctor = resolveConstructor(ctx.area, ctx.program, qname, expectedHint);
  if (ctor.entry !== undefined) {
    if (ctor.entry.kind !== 'union_variant') {
      diag(ctx, 'E205', expr.span, `"${qnameText(qname)}" is not a function or parameterized variant constructor.`);
      for (const a of expr.args) ops.synthExpr(a, ctx);
      return { kind: 'error' };
    }
    return checkParameterizedVariant(ctor.entry, expr.args, expr.span, ctx, ops, expectedHint);
  }
  if (ctor.code === 'E504') {
    diag(ctx, 'E504', expr.callee.span, ctor.error!);
  } else if (ctor.ambiguous) {
    diag(ctx, 'E204', expr.callee.span, ctor.error!);
  } else {
    diag(ctx, 'E201', expr.callee.span, callLookup.error ?? `Unknown function or variant "${qnameText(qname)}".`);
  }
  for (const a of expr.args) ops.synthExpr(a, ctx);
  return { kind: 'error' };
}
