import type { Expr, TypeRef } from '../ast.ts';
import type { Span } from '../diagnostics.ts';
import { lookupType } from '../env.ts';
import { unwrapType, type SemType } from '../types.ts';
import { hasRefinement } from './canonical.ts';
import { withNonNoneUnwraps } from './lower-builtins.ts';
import { lowerExpr, type LowerContext } from './lower-expr.ts';
import type { IrCreateField } from './types.ts';

export function lowerCreateFields(
  entityRef: TypeRef,
  fields: readonly { readonly name: { readonly name: string }; readonly value: Expr; readonly span: Span }[],
  ctx: LowerContext,
  whenExpr?: Expr,
): { readonly entityArea: string; readonly entityName: string; readonly entityType: SemType; readonly irFields: readonly IrCreateField[] } {
  const tEntry =
    entityRef.area !== undefined
      ? ctx.program.areas.get(entityRef.area.name)?.types.get(entityRef.name.name)
      : lookupType(ctx.area, entityRef.name.name);
  const entityType = tEntry?.semType ?? { kind: 'error' as const };
  const entU = unwrapType(entityType);
  const entityArea = tEntry?.area ?? entityRef.area?.name ?? ctx.area.areaName;
  const entityName = entU.kind === 'entity' ? entU.name : entityRef.name.name;
  const entFields = entU.kind === 'entity' ? entU.fields : undefined;
  const fieldCtx = whenExpr !== undefined ? withNonNoneUnwraps(ctx, whenExpr) : ctx;
  const irFields: IrCreateField[] = fields.map(f => {
    const fieldType = entFields?.get(f.name.name)?.type ?? { kind: 'error' as const };
    return {
      name: f.name.name,
      value: lowerExpr(f.value, fieldCtx, fieldType),
      fieldType,
      needsRefinement: hasRefinement(fieldType),
      span: f.span,
    };
  });
  const supplied = new Set(fields.map(f => f.name.name));
  const owner = ctx.program.areas.get(entityArea) ?? ctx.area;
  for (const [name, info] of entFields ?? []) {
    if (supplied.has(name) || info.defaultValue === undefined) continue;
    const defaultCtx: LowerContext = { ...ctx, area: owner, vars: new Map(), varNames: undefined, unwrapOptionVars: undefined };
    irFields.push({
      name,
      value: lowerExpr(info.defaultValue, defaultCtx, info.type),
      fieldType: info.type,
      needsRefinement: hasRefinement(info.type),
      span: info.defaultValue.span,
    });
  }
  return { entityArea, entityName, entityType, irFields };
}
