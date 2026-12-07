import type { FieldInit, IdentNode } from '../ast.ts';
import type { Span } from '../diagnostics.ts';
import {
  checkExpr,
  diag,
  synthExpr,
  type CheckContext,
} from '../expr.ts';
import { formatSemType, unwrapType, type SemType } from '../types.ts';

export type OnMatchExpr = NonNullable<CheckContext['onMatchExpr']>;

export function checkCreateExprType(
  entityName: IdentNode,
  fields: readonly FieldInit[],
  span: Span,
  ctx: CheckContext,
): SemType {
  const tEntry =
    ctx.area.types.get(entityName.name) ?? ctx.area.importedTypes.get(entityName.name);
  if (tEntry === undefined) {
    diag(ctx, 'E201', entityName.span, `Unknown entity "${entityName.name}" in "create".`);
    for (const f of fields) synthExpr(f.value, ctx);
    return { kind: 'error' };
  }
  const semEntity = unwrapType(tEntry.semType);
  if (semEntity.kind !== 'entity') {
    diag(
      ctx,
      'E205',
      entityName.span,
      `"create" requires an entity type, got ${formatSemType(tEntry.semType)}.`,
    );
    for (const f of fields) synthExpr(f.value, ctx);
    return { kind: 'error' };
  }
  if (tEntry.area !== ctx.area.areaName) {
    diag(
      ctx,
      'E216',
      span,
      `Cross-area mutation: cannot create entity "${tEntry.name}" owned by area "${tEntry.area}".`,
    );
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
      diag(
        ctx,
        'E221',
        f.name.span,
        `Unknown field "${f.name.name}" on entity "${tEntry.name}".`,
      );
      synthExpr(f.value, ctx);
    } else {
      checkExpr(f.value, fInfo.type, ctx);
    }
  }
  for (const reqField of semEntity.fields.keys()) {
    if (!seen.has(reqField)) {
      diag(
        ctx,
        'E221',
        span,
        `Missing field "${reqField}" in create ${tEntry.name}.`,
      );
    }
  }
  return tEntry.semType;
}
