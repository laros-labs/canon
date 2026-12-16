import type { Expr, FieldInit } from '../ast.ts';
import type { Span } from '../diagnostics.ts';
import { checkAreaImportAllowed, lookupType, resolveTypeExpr } from '../env.ts';
import { containsNeverType, formatSemType, isSubtype, unwrapType, type SemType } from '../types.ts';
import { containsTypeParam, inferTypeParams, instantiateGenericType } from '../resolver/generics.ts';
import {
  checkAssumeAtomArea,
  checkStateAccessAllowed,
  diag,
  resolveNamedTypeRefForExpr,
  type CheckContext,
  type SynthOps,
} from './context.ts';
import { isEmptyOrAmbiguousExpr, pathKeyForExpr } from './helpers.ts';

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
  let rawTgtT = ops.synthExpr(expr.target, ctx);
  if (rawTgtT.kind === 'error') return { kind: 'error' };
  let tgtT = unwrapType(rawTgtT);
  if (tgtT.kind === 'option' && ctx.nonNoneOptionVars !== undefined) {
    let curTgt = expr.target;
    while (curTgt.kind === 'paren') curTgt = curTgt.inner;
    if (curTgt.kind === 'ref' && curTgt.name.segments.length === 1 && ctx.nonNoneOptionVars.has(curTgt.name.segments[0]!.name)) {
      rawTgtT = tgtT.elem;
      tgtT = unwrapType(rawTgtT);
    }
  }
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
  expectedHint?: SemType,
): SemType {
  if (expr.typeRef !== undefined) {
    if (expr.typeRef.area !== undefined) {
      const importErr = checkAreaImportAllowed(ctx.area, expr.typeRef.area.name);
      if (importErr !== null) {
        diag(ctx, 'E504', expr.typeRef.area.span, importErr);
        for (const f of expr.fields) ops.synthExpr(f.value, ctx);
        return { kind: 'error' };
      }
    }
    const entry =
      expr.typeRef.area !== undefined
        ? ctx.program.areas.get(expr.typeRef.area.name)?.types.get(expr.typeRef.name.name)
        : lookupType(ctx.area, expr.typeRef.name.name);
    if (entry !== undefined && entry.typeParams !== undefined && entry.typeParams.length > 0) {
      const owner = ctx.program.areas.get(entry.area) ?? ctx.area;
      const baseRec = unwrapType(entry.semType);
      if (baseRec.kind !== 'record') {
        diag(ctx, 'E205', expr.typeRef.span, `Expected record type, got ${formatSemType(entry.semType)}.`);
        for (const f of expr.fields) ops.synthExpr(f.value, ctx);
        return { kind: 'error' };
      }
      if (expr.typeArgs !== undefined && expr.typeArgs.length > 0) {
        const resolvedArgs = expr.typeArgs.map((ta) => resolveTypeExpr(ctx.area, ctx.program, ta, ctx.diags));
        const inst = instantiateGenericType(entry, resolvedArgs, owner, ctx.program, expr.span, ctx.diags);
        const instU = unwrapType(inst);
        if (instU.kind === 'record') {
          checkRecordFieldsWithOps(expr.fields, instU.fields, inst, expr.span, ctx, ops);
        }
        return inst;
      }
      const h = expectedHint !== undefined ? unwrapType(expectedHint) : undefined;
      if (
        h?.kind === 'record' &&
        h.area === entry.area &&
        (h.genericBaseName ?? h.name) === entry.name &&
        h.typeArgs !== undefined
      ) {
        const inst = instantiateGenericType(entry, h.typeArgs, owner, ctx.program, expr.span, ctx.diags);
        const instU = unwrapType(inst);
        if (instU.kind === 'record') {
          checkRecordFieldsWithOps(expr.fields, instU.fields, inst, expr.span, ctx, ops);
        }
        return inst;
      }
      // Infer type parameters from fields
      const seen = new Set<string>();
      const patTypes: SemType[] = [];
      const argTypes: SemType[] = [];
      const synthMap = new Map<string, SemType>();
      for (const f of expr.fields) {
        const fName = f.name.name;
        if (seen.has(fName)) {
          diag(ctx, 'E221', f.name.span, `Duplicate field "${fName}" in ${entry.name} literal.`);
          continue;
        }
        seen.add(fName);
        const rawFieldT = baseRec.fields.get(fName);
        if (rawFieldT === undefined) {
          diag(ctx, 'E221', f.name.span, `Unknown field "${fName}" on ${entry.name}.`);
          ops.synthExpr(f.value, ctx);
          continue;
        }
        const ft = !containsTypeParam(rawFieldT)
          ? ops.checkExpr(f.value, rawFieldT, ctx)
          : ops.synthExpr(f.value, ctx);
        synthMap.set(fName, ft);
        if (containsTypeParam(rawFieldT)) {
          patTypes.push(rawFieldT);
          argTypes.push(ft);
        }
      }
      const inferred = inferTypeParams(entry.typeParams, patTypes, argTypes);
      if (inferred === null) {
        diag(
          ctx,
          'E208',
          expr.span,
          `Cannot infer type arguments for generic record "${entry.name}"; specify "${entry.name}<...>" or add a type annotation.`,
        );
        return { kind: 'error' };
      }
      const inst = instantiateGenericType(entry, inferred, owner, ctx.program, expr.span, ctx.diags);
      const instU = unwrapType(inst);
      if (instU.kind === 'record') {
        for (const reqName of instU.fields.keys()) {
          if (!seen.has(reqName)) {
            diag(ctx, 'E221', expr.span, `Missing field "${reqName}" in ${formatSemType(inst)} literal.`);
          }
        }
        for (const f of expr.fields) {
          const rawFieldT = baseRec.fields.get(f.name.name);
          const instFieldT = instU.fields.get(f.name.name);
          const sType = synthMap.get(f.name.name);
          if (rawFieldT === undefined || instFieldT === undefined || sType === undefined) continue;
          if (!containsTypeParam(rawFieldT)) continue;
          if (isEmptyOrAmbiguousExpr(f.value, ctx) || containsNeverType(sType)) {
            ops.checkExpr(f.value, instFieldT, ctx);
          } else if (sType.kind !== 'error' && !isSubtype(sType, instFieldT)) {
            diag(ctx, 'E205', f.value.span, `Expected ${formatSemType(instFieldT)}, got ${formatSemType(sType)}.`);
          }
        }
      }
      return inst;
    }

    const rawRefT = resolveNamedTypeRefForExpr(ctx, expr.typeRef);
    if (expr.typeArgs !== undefined && expr.typeArgs.length > 0 && rawRefT.kind !== 'error') {
      diag(ctx, 'E205', expr.typeRef.span, `Type "${expr.typeRef.name.name}" does not take type arguments.`);
    }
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
