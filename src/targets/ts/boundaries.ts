import type { Diagnostic } from '../../core/diagnostics.ts';
import type { TargetAnalysisContext } from '../../core/target.ts';
import { checkBannedCalls } from './banned-calls.ts';
import { checkBindsFnsAndAdapters } from './binds-fn-check.ts';
import { checkOwnedEnumBranching } from './enum-check.ts';
import { buildOwnedFolders, checkImportBoundaries } from './import-boundaries.ts';
import { checkBindsSchemas } from './schema-check.ts';
import { createTsTargetWorkspace } from './ts-program.ts';

/**
 * TypeScript target boundary analyzer covering Canon area isolation (`E504`),
 * `owns enum` foreign branching (`E505`), Zod `binds schema` & `binds fn`/`adapter` inspection (`E501`, `E502`, `W503`, `E510`),
 * and generic `canon.toml` `[boundaries]` rules (`E511`, `E512`, `E513`).
 */
export function analyzeTsBoundaries(ctx: TargetAnalysisContext): readonly Diagnostic[] {
  const ws = createTsTargetWorkspace(ctx);
  const diags: Diagnostic[] = [];
  const seen = new Set<string>();
  const ownedFolders = buildOwnedFolders(ctx);

  checkImportBoundaries(ctx, ws, ownedFolders, seen, diags);
  checkBannedCalls(ctx, ws, seen, diags);
  if (ctx.program.areaOrder.some((a) => a.ownsEnums.size > 0)) {
    checkOwnedEnumBranching(ctx, ws, ownedFolders.prefixesByArea, diags);
  }
  if (ctx.program.areaOrder.some((a) => a.header.clauses.some((c) => c.kind === 'binds_schema'))) {
    checkBindsSchemas(ctx, ws, diags);
  }
  if (ctx.program.areaOrder.some((a) => a.header.clauses.some((c) => c.kind === 'binds_fn' || c.kind === 'binds_adapter'))) {
    checkBindsFnsAndAdapters(ctx, ws, diags);
  }

  return diags;
}
