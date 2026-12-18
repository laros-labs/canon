import type { Expr, FieldInit, TypeRef } from '../ast.ts';
import type { Span } from '../diagnostics.ts';
import { checkAreaImportAllowed, lookupType } from '../env.ts';
import {
  checkExpr,
  cloneContext,
  diag,
  extractNonNoneVarNames,
  narrowCondition,
  synthExpr,
  type CheckContext,
} from '../expr.ts';
import { formatSemType, unwrapType, type SemType } from '../types.ts';

export type OnMatchExpr = NonNullable<CheckContext['onMatchExpr']>;

export function checkCreateExprType(
  entityRef: TypeRef,
  fields: readonly FieldInit[],
  span: Span,
  ctx: CheckContext,
  options?: { readonly allowReadsForeign?: boolean; readonly when?: Expr; readonly requireExplicit?: boolean },
): SemType {
  if (entityRef.area !== undefined) {
    const impErr = checkAreaImportAllowed(ctx.area, entityRef.area.name);
    if (impErr !== null) {
      diag(ctx, 'E504', entityRef.area.span, impErr);
      for (const f of fields) synthExpr(f.value, ctx);
      if (options?.when !== undefined) checkExpr(options.when, { kind: 'bool' }, ctx);
      return { kind: 'error' };
    }
  }
  const tEntry =
    entityRef.area !== undefined
      ? ctx.program.areas.get(entityRef.area.name)?.types.get(entityRef.name.name)
      : lookupType(ctx.area, entityRef.name.name);
  if (tEntry === undefined) {
    const qLabel = entityRef.area !== undefined ? `${entityRef.area.name}::${entityRef.name.name}` : entityRef.name.name;
    diag(ctx, 'E201', entityRef.span, `Unknown entity "${qLabel}" in "create".`);
    for (const f of fields) synthExpr(f.value, ctx);
    if (options?.when !== undefined) checkExpr(options.when, { kind: 'bool' }, ctx);
    return { kind: 'error' };
  }
  const semEntity = unwrapType(tEntry.semType);
  if (semEntity.kind !== 'entity') {
    diag(ctx, 'E205', entityRef.span, `"create" requires an entity type, got ${formatSemType(tEntry.semType)}.`);
    for (const f of fields) synthExpr(f.value, ctx);
    if (options?.when !== undefined) checkExpr(options.when, { kind: 'bool' }, ctx);
    return { kind: 'error' };
  }
  if (tEntry.area !== ctx.area.areaName) {
    if (options?.allowReadsForeign) {
      if (!ctx.area.readsAreas.has(tEntry.area) && !ctx.area.transitiveReadsAreas.has(tEntry.area)) {
        diag(
          ctx,
          'E220',
          span,
          `Cannot seed foreign entity "${tEntry.area}::${tEntry.name}" without "reads ${tEntry.area}".`,
        );
      }
    } else {
      diag(
        ctx,
        'E216',
        span,
        `Cross-area mutation: cannot create entity "${tEntry.name}" owned by area "${tEntry.area}".`,
      );
    }
  }
  let fieldCtx = options?.when !== undefined ? narrowCondition(options.when, ctx).thenCtx : ctx;
  if (options?.when !== undefined) {
    checkExpr(options.when, { kind: 'bool' }, ctx);
    const nonNoneSet = new Set(fieldCtx.nonNoneOptionVars ?? []);
    let added = false;
    for (const varName of extractNonNoneVarNames(options.when)) {
      const curT = fieldCtx.locals.get(varName);
      if (curT !== undefined && unwrapType(curT).kind === 'option' && !nonNoneSet.has(varName)) {
        nonNoneSet.add(varName);
        added = true;
      }
    }
    if (added) {
      fieldCtx = cloneContext(fieldCtx, { nonNoneOptionVars: nonNoneSet });
    }
  }
  const seen = new Set<string>();
  for (const f of fields) {
    if (seen.has(f.name.name)) {
      diag(ctx, 'E221', f.name.span, `Duplicate field "${f.name.name}" in create ${tEntry.name}.`);
      continue;
    }
    seen.add(f.name.name);
    const fInfo = semEntity.fields.get(f.name.name);
    if (fInfo === undefined) {
      diag(ctx, 'E221', f.name.span, `Unknown field "${f.name.name}" on entity "${tEntry.name}".`);
      synthExpr(f.value, fieldCtx);
    } else {
      checkExpr(f.value, fInfo.type, fieldCtx);
    }
  }
  for (const [reqField, info] of semEntity.fields) {
    if (!seen.has(reqField) && (options?.requireExplicit === true || info.defaultValue === undefined)) {
      diag(ctx, 'E221', span, `Missing field "${reqField}" in create ${tEntry.name}.`);
    }
  }
  return options?.when !== undefined ? { kind: 'option', elem: tEntry.semType } : tEntry.semType;
}
