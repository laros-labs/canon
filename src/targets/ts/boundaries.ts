import type { Diagnostic } from '../../core/diagnostics.ts';
import { isExternalArea } from '../../core/env.ts';
import { clauseMatchesTarget, type TargetAnalysisContext } from '../../core/target.ts';
import { checkBannedCalls } from './banned-calls.ts';
import { checkBindsFnsAndAdapters } from './binds-fn-check.ts';
import { checkExtendedBoundaries } from './boundary-rules.ts';
import { checkOwnedEnumBranching } from './enum-check.ts';
import {
  buildGlueOwnershipIndex,
  checkTsGluePackageBoundaries,
  checkTsGlueRoleEvidence,
  makeWorkspaceRealPathResolver,
} from './glue-checks.ts';
import { buildOwnedFolders, checkImportBoundaries } from './import-boundaries.ts';
import { checkImportCyclesAndBarrels } from './import-cycles.ts';
import { checkBindsSchemas } from './schema-check.ts';
import { createTsTargetWorkspace } from './ts-program.ts';

/**
 * TypeScript target boundary analyzer covering Canon area isolation (`E504`),
 * `owns enum` foreign branching (`E505`), Zod `binds schema` & `binds fn`/`adapter` inspection (`E501`, `E502`, `W503`, `E510`),
 * and generic `canon.toml` `[boundaries]` rules (`E511`, `E512`, `E513`, `E516`, `E517`).
 */
export function analyzeTsBoundaries(ctx: TargetAnalysisContext): readonly Diagnostic[] {
  const ws = createTsTargetWorkspace(ctx);
  const diags: Diagnostic[] = [];
  const seen = new Set<string>();
  const ownedFolders = buildOwnedFolders(ctx);
  const glueIndex = buildGlueOwnershipIndex(ctx.program, ctx.config, { resolveRealPath: makeWorkspaceRealPathResolver(ctx.workspaceRoot) });

  if (ctx.skipImportBoundaries !== true) {
    checkImportBoundaries(ctx, ws, ownedFolders, seen, diags);
    checkExtendedBoundaries({ ctx, ws, ownedFolders, glueIndex, seen, diags });
    checkTsGluePackageBoundaries(ctx, ws, glueIndex, seen, diags);
    if (glueIndex.entries.some(e => e.isGlue)) {
      checkTsGlueRoleEvidence(ctx, ws, glueIndex, seen, diags);
    }
    diags.push(...checkImportCyclesAndBarrels(ctx, ws));
    checkBannedCalls(ctx, ws, seen, diags);
    if (ctx.program.areaOrder.some(a => !isExternalArea(a) && a.ownsEnums.size > 0)) {
      checkOwnedEnumBranching(ctx, ws, ownedFolders.prefixesByArea, diags);
    }
  }
  if (
    ctx.program.areaOrder.some(
      a =>
        !isExternalArea(a) && a.header.clauses.some(c => c.kind === 'binds_schema' && clauseMatchesTarget(c.forTarget?.name, 'typescript')),
    )
  ) {
    checkBindsSchemas(ctx, ws, diags);
  }
  if (
    ctx.program.areaOrder.some(
      a =>
        !isExternalArea(a) &&
        a.header.clauses.some(
          c => (c.kind === 'binds_fn' || c.kind === 'binds_adapter') && clauseMatchesTarget(c.forTarget?.name, 'typescript'),
        ),
    )
  ) {
    checkBindsFnsAndAdapters(ctx, ws, diags);
  }

  return diags;
}
