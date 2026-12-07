import type { Expr, FieldInit } from '../ast.ts';
import type { Span } from '../diagnostics.ts';
import { formatSemType, unwrapType, type SemType } from '../types.ts';
import {
  checkAssumeAtomArea,
  checkStateAccessAllowed,
  diag,
  resolveNamedTypeRefForExpr,
  type CheckContext,
  type SynthOps,
} from './context.ts';
import { pathKeyForExpr } from './helpers.ts';

export function checkRecordFieldsWithOps(
  inits: readonly FieldInit[],
  schemaFields: ReadonlyMap<string, SemType>,
  ownerType: SemType,
  span: Span,
  ctx: CheckContext,
  ops: SynthOps,
): void {
  const seen = new Set<string>();
  for (const f of inits) {
    const fName = f.name.name;
    if (seen.has(fName)) {
      diag(
        ctx,
        'E221',
        f.name.span,
        `Duplicate field "${fName}" in ${formatSemType(ownerType)} literal.`,
      );
      continue;
    }
    seen.add(fName);
    const expectedFieldT = schemaFields.get(fName);
    if (expectedFieldT === undefined) {
      diag(
        ctx,
        'E221',
        f.name.span,
        `Unknown field "${fName}" on ${formatSemType(ownerType)}.`,
      );
      ops.synthExpr(f.value, ctx);
    } else {
      ops.checkExpr(f.value, expectedFieldT, ctx);
    }
  }
  for (const reqName of schemaFields.keys()) {
    if (!seen.has(reqName)) {
      diag(
        ctx,
        'E221',
        span,
        `Missing field "${reqName}" in ${formatSemType(ownerType)} literal.`,
      );
    }
  }
}

export function synthFieldExpr(
  expr: Extract<Expr, { kind: 'field' }>,
  ctx: CheckContext,
  ops: SynthOps,
): SemType {
  const pk = pathKeyForExpr(expr);
  const rawTgtT = ops.synthExpr(expr.target, ctx);
  if (rawTgtT.kind === 'error') return { kind: 'error' };
  const tgtT = unwrapType(rawTgtT);
  const fName = expr.field.name;
  if (tgtT.kind === 'atom' && ctx.mode === 'assume') {
    checkAssumeAtomArea(tgtT, expr.span, ctx);
  }
  if (tgtT.kind === 'record' || tgtT.kind === 'atom') {
    const fT = tgtT.fields.get(fName);
    if (fT === undefined) {
      diag(
        ctx,
        'E201',
        expr.field.span,
        `Unknown field "${fName}" on ${formatSemType(rawTgtT)}.`,
      );
      return { kind: 'error' };
    }
    return (pk !== null ? ctx.narrowedPaths.get(pk) : undefined) ?? fT;
  }
  if (tgtT.kind === 'entity') {
    const fInfo = tgtT.fields.get(fName);
    if (fInfo === undefined) {
      diag(
        ctx,
        'E201',
        expr.field.span,
        `Unknown field "${fName}" on entity "${tgtT.name}".`,
      );
      return { kind: 'error' };
    }
    if (fInfo.mutability === 'var' || ctx.mode === 'assume') {
      checkStateAccessAllowed(expr.span, ctx, `entity "${tgtT.name}"`);
    }
    return (pk !== null ? ctx.narrowedPaths.get(pk) : undefined) ?? fInfo.type;
  }
  diag(
    ctx,
    'E205',
    expr.field.span,
    `Cannot access field "${fName}" on non-record type ${formatSemType(rawTgtT)}.`,
  );
  return { kind: 'error' };
}

export function synthRecordLitExpr(
  expr: Extract<Expr, { kind: 'record_lit' }>,
  ctx: CheckContext,
  ops: SynthOps,
): SemType {
  if (expr.typeRef !== undefined) {
    const rawRefT = resolveNamedTypeRefForExpr(ctx, expr.typeRef);
    if (rawRefT.kind === 'error') {
      for (const f of expr.fields) ops.synthExpr(f.value, ctx);
      return { kind: 'error' };
    }
    const refT = unwrapType(rawRefT);
    if (refT.kind === 'entity') {
      diag(
        ctx,
        'E205',
        expr.span,
        `Entity "${refT.name}" must be instantiated with "create ${refT.name} { ... }".`,
      );
      for (const f of expr.fields) ops.synthExpr(f.value, ctx);
      return { kind: 'error' };
    }
    if (refT.kind === 'atom') {
      diag(
        ctx,
        'E205',
        expr.span,
        `Atom "${refT.name}" cannot be constructed as a record literal; atoms are initialized only in "given" declarations.`,
      );
      for (const f of expr.fields) ops.synthExpr(f.value, ctx);
      return { kind: 'error' };
    }
    if (refT.kind !== 'record') {
      diag(
        ctx,
        'E205',
        expr.typeRef.span,
        `Expected record type, got ${formatSemType(rawRefT)}.`,
      );
      for (const f of expr.fields) ops.synthExpr(f.value, ctx);
      return { kind: 'error' };
    }
    checkRecordFieldsWithOps(expr.fields, refT.fields, rawRefT, expr.span, ctx, ops);
    return rawRefT;
  }

  const fields = new Map<string, SemType>();
  for (const f of expr.fields) {
    if (fields.has(f.name.name)) {
      diag(
        ctx,
        'E221',
        f.name.span,
        `Duplicate field "${f.name.name}" in anonymous record literal.`,
      );
      continue;
    }
    fields.set(f.name.name, ops.synthExpr(f.value, ctx));
  }
  return { kind: 'record', fields };
}

export function synthWithExpr(
  expr: Extract<Expr, { kind: 'with' }>,
  ctx: CheckContext,
  ops: SynthOps,
): SemType {
  const rawTgtT = ops.synthExpr(expr.target, ctx);
  if (rawTgtT.kind === 'error') {
    for (const f of expr.fields) ops.synthExpr(f.value, ctx);
    return { kind: 'error' };
  }
  const tgtT = unwrapType(rawTgtT);
  if (tgtT.kind !== 'record') {
    diag(
      ctx,
      'E205',
      expr.target.span,
      `"with" update requires a record value, got ${formatSemType(rawTgtT)}.`,
    );
    for (const f of expr.fields) ops.synthExpr(f.value, ctx);
    return { kind: 'error' };
  }
  const seen = new Set<string>();
  for (const f of expr.fields) {
    if (seen.has(f.name.name)) {
      diag(ctx, 'E221', f.name.span, `Duplicate field "${f.name.name}" in "with" update.`);
      continue;
    }
    seen.add(f.name.name);
    const fT = tgtT.fields.get(f.name.name);
    if (fT === undefined) {
      diag(
        ctx,
        'E221',
        f.name.span,
        `Unknown field "${f.name.name}" on ${formatSemType(rawTgtT)}.`,
      );
      ops.synthExpr(f.value, ctx);
    } else {
      ops.checkExpr(f.value, fT, ctx);
    }
  }
  return rawTgtT.kind === 'refined_alias' ? tgtT : rawTgtT;
}
