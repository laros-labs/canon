import { hasConfiguredBoundaries } from '../../core/config-boundaries.ts';
import type { Diagnostic } from '../../core/diagnostics.ts';
import { isExternalArea } from '../../core/env.ts';
import { evaluateGraphViolation, resolveForbidImportRules } from '../../core/config-boundaries-ergonomics.ts';
import { buildGlueOwnershipIndex } from '../../core/glue/ownership-index.ts';
import { collectActiveForbidPackages, evaluateTargetGlueBoundaries, type TargetGlueFileImports } from '../../core/glue/role-checks.ts';
import { normalizeOwnedPattern, ownedPathSpecificity, toPosixPath } from '../../core/paths.ts';
import type { TargetAnalysisContext } from '../../core/target.ts';
import {
  collectRustItemsRecursive,
  flattenUseTree,
  isGeneratedRustPath,
  loadCargoManifests,
  makeRsDiag,
  matchesAnyFolder,
  matchOwnerArea,
  parseRustWorkspace,
  resolveModDeclTarget,
  resolveRustUseTarget,
  type ParsedRustFile,
} from './boundaries-helpers.ts';
import {
  checkRustBarrels,
  checkRustBinds,
  checkRustCycles,
  checkRustEnumBranching,
  checkRustExtendedBoundaries,
  checkRustUnusedPub,
} from './boundaries-rules.ts';
import { extractCallExprs } from './rs-ast/index.ts';

function buildAreaOwnership(ctx: TargetAnalysisContext): {
  sortedAreas: Array<{ name: string; patterns: string[] }>;
  importsByArea: Map<string, Set<string>>;
} {
  const sortedAreas: Array<{ name: string; patterns: string[] }> = [];
  const importsByArea = new Map<string, Set<string>>();
  for (const area of ctx.program.areaOrder) {
    if (isExternalArea(area)) continue;
    const patterns: string[] = [];
    const allowed = new Set<string>();
    for (const clause of area.header.clauses) {
      if (clause.kind === 'owns_code') {
        for (const p of clause.paths) patterns.push(normalizeOwnedPattern(p.value));
      } else if (clause.kind === 'imports_code') {
        for (const a of clause.areas) allowed.add(a.name);
      }
    }
    patterns.sort((a, b) => ownedPathSpecificity(b) - ownedPathSpecificity(a));
    if (patterns.length > 0) sortedAreas.push({ name: area.areaName, patterns });
    importsByArea.set(area.areaName, allowed);
  }
  return { sortedAreas, importsByArea };
}

function checkCrossAreaAndSiblings(
  ctx: TargetAnalysisContext,
  parsed: readonly ParsedRustFile[],
  fileSet: ReadonlySet<string>,
  sortedAreas: readonly { readonly name: string; readonly patterns: readonly string[] }[],
  importsByArea: ReadonlyMap<string, ReadonlySet<string>>,
): Diagnostic[] {
  const diags: Diagnostic[] = [];
  const shared = ctx.config.boundaries.shared_areas ?? [];
  const siblings = ctx.config.boundaries.siblings_isolated ?? [];

  for (const file of parsed) {
    if (isGeneratedRustPath(file.path)) continue;
    const fromArea = matchOwnerArea(file.path, sortedAreas);
    const allowed = fromArea ? importsByArea.get(fromArea) : undefined;
    const fromDir = file.path.includes('/') ? file.path.slice(0, file.path.lastIndexOf('/')) : '';

    for (const { item, inCfgTest } of collectRustItemsRecursive(file.ast.items)) {
      if (inCfgTest) continue;
      const targets: Array<{ target: string; label: string; span: typeof item.span }> = [];
      if (item.kind === 'use') {
        for (const u of flattenUseTree(item.tree, item.leadingColon)) {
          const target = resolveRustUseTarget(file.path, u, fileSet);
          if (target) targets.push({ target, label: u.fullPath, span: u.span });
        }
      } else if (item.kind === 'mod' && !item.isInline && !item.isCfgTest) {
        const target = resolveModDeclTarget(file.path, item.name, fileSet);
        if (target) targets.push({ target, label: `mod ${item.name}`, span: item.span });
      }

      for (const { target, label, span } of targets) {
        if (target === file.path) continue;
        const toArea = matchOwnerArea(target, sortedAreas);
        if (fromArea && toArea && fromArea !== toArea && !shared.includes(toArea) && !allowed?.has(toArea)) {
          diags.push(
            makeRsDiag(
              'E504',
              file.path,
              span,
              `Cross-area Rust import "${label}" (${fromArea} -> ${toArea}) violates "imports only" boundary.`,
              { area: fromArea, hint: `Add "${toArea}" to "${fromArea}" imports only clause or remove this import.` },
            ),
          );
        }
        for (const sibRoot of siblings) {
          const root = normalizeOwnedPattern(sibRoot);
          if (matchesAnyFolder(file.path, [root]) && matchesAnyFolder(target, [root])) {
            const relFrom = toPosixPath(file.path).slice(root.length).replace(/^\/+/, '');
            const relTo = toPosixPath(target).slice(root.length).replace(/^\/+/, '');
            const sibFrom = relFrom.split('/')[0];
            const sibTo = relTo.split('/')[0];
            if (sibFrom && sibTo && sibFrom !== sibTo && fromDir !== '') {
              diags.push(
                makeRsDiag(
                  'E511',
                  file.path,
                  span,
                  `Sibling import "${label}" crosses isolated sibling directories "${sibFrom}" -> "${sibTo}".`,
                ),
              );
            }
          }
        }
      }
    }
  }
  return diags;
}

function checkOnlyInCrates(
  ctx: TargetAnalysisContext,
  parsed: readonly ParsedRustFile[],
  cargoManifests: ReturnType<typeof loadCargoManifests>,
): Diagnostic[] {
  const rules = ctx.config.boundaries.only_in;
  if (rules.length === 0) return [];
  const diags: Diagnostic[] = [];

  for (const file of parsed) {
    if (isGeneratedRustPath(file.path)) continue;
    for (const { item, inCfgTest } of collectRustItemsRecursive(file.ast.items)) {
      if (inCfgTest || item.kind !== 'use') continue;
      for (const u of flattenUseTree(item.tree, item.leadingColon)) {
        const rootCrate = u.root.replace(/-/g, '_');
        if (
          !rootCrate ||
          rootCrate === 'crate' ||
          rootCrate === 'super' ||
          rootCrate === 'self' ||
          rootCrate === 'std' ||
          rootCrate === 'core' ||
          rootCrate === 'alloc'
        )
          continue;
        for (const rule of rules) {
          const pkgMatch = rule.packages.some(p => p.replace(/-/g, '_') === rootCrate || p === u.root);
          if (!pkgMatch) continue;
          const inAllowed = matchesAnyFolder(file.path, rule.folders);
          const inExcept = rule.except ? matchesAnyFolder(file.path, rule.except) : false;
          if (!inAllowed && !inExcept) {
            diags.push(
              makeRsDiag(
                'E512',
                file.path,
                u.span,
                `Crate "${u.root}" is restricted by [[boundaries.only_in]] to: ${rule.folders.join(', ')}.`,
              ),
            );
          }
        }
      }
    }
  }

  for (const manifest of cargoManifests) {
    const manifestDir = manifest.path.includes('/') ? manifest.path.slice(0, manifest.path.lastIndexOf('/')) : '.';
    const allDeps = [...manifest.info.dependencies, ...manifest.info.buildDependencies, ...manifest.info.workspaceDependencies];
    for (const dep of allDeps) {
      for (const rule of rules) {
        if (!rule.packages.includes(dep.packageName) && !rule.packages.includes(dep.alias)) continue;
        const inAllowed = matchesAnyFolder(manifest.path, rule.folders) || matchesAnyFolder(manifestDir, rule.folders);
        const inExcept = rule.except ? matchesAnyFolder(manifest.path, rule.except) : false;
        if (!inAllowed && !inExcept) {
          diags.push(
            makeRsDiag(
              'E512',
              manifest.path,
              { start: 0, end: 0, line: 1, col: 1, endLine: 1, endCol: 1 },
              `Cargo.toml dependency "${dep.packageName}" in [${dep.section}] is restricted by [[boundaries.only_in]] to: ${rule.folders.join(', ')}.`,
            ),
          );
        }
      }
    }
  }
  return diags;
}

function checkBannedCalls(ctx: TargetAnalysisContext, parsed: readonly ParsedRustFile[]): Diagnostic[] {
  const rules = ctx.config.boundaries.banned_calls;
  if (rules.length === 0) return [];
  const diags: Diagnostic[] = [];

  for (const file of parsed) {
    if (isGeneratedRustPath(file.path)) continue;
    const active = rules.filter(r => matchesAnyFolder(file.path, r.folders) && !(r.except && matchesAnyFolder(file.path, r.except)));
    if (active.length === 0) continue;

    for (const { item, inCfgTest } of collectRustItemsRecursive(file.ast.items)) {
      if (inCfgTest || item.kind !== 'fn' || !item.hasBody) continue;
      const calls = extractCallExprs(item.bodyTokens, item.params);
      for (const call of calls) {
        if (call.shadowed) continue;
        for (const rule of active) {
          const hit = rule.patterns.find(pat => {
            const p = pat.replace(/\(\)$/, '');
            if (p.endsWith('::*')) {
              const prefix = p.slice(0, -3);
              return call.callee === prefix || call.callee.startsWith(`${prefix}::`);
            }
            if (p.endsWith('.*')) {
              const prefix = p.slice(0, -2);
              return call.callee === prefix || call.callee.startsWith(`${prefix}::`);
            }
            return call.callee === p || call.callee.endsWith(`::${p}`);
          });
          if (hit) {
            diags.push(
              makeRsDiag('E513', file.path, call.span, `Banned call "${call.callee}" matches pattern "${hit}" in "${file.path}".`),
            );
          }
        }
      }
    }
  }
  return diags;
}

/**
 * Analyzes Rust workspace boundaries (`E501`, `E502`, `E504`, `E505`, `E511`, `E512`, `E513`, `E516`, `E517`, `E518`).
 */
export function analyzeRustBoundaries(ctx: TargetAnalysisContext): readonly Diagnostic[] {
  const parsed = parseRustWorkspace(ctx.files);
  if (parsed.length === 0) return [];
  const fileSet = new Set(parsed.map(f => f.path));
  const cargoManifests = loadCargoManifests(ctx.files);
  const { sortedAreas, importsByArea } = buildAreaOwnership(ctx);
  const glueIndex = buildGlueOwnershipIndex(ctx.program, ctx.config);

  const diags: Diagnostic[] = [];
  diags.push(...checkRustBinds(ctx, parsed));
  if (
    !ctx.skipImportBoundaries &&
    (hasConfiguredBoundaries(ctx.config.boundaries) || sortedAreas.length > 0 || glueIndex.entries.some(e => e.isGlue))
  ) {
    diags.push(...checkCrossAreaAndSiblings(ctx, parsed, fileSet, sortedAreas, importsByArea));
    diags.push(...checkOnlyInCrates(ctx, parsed, cargoManifests));
    diags.push(...checkBannedCalls(ctx, parsed));
    diags.push(...checkRustEnumBranching(ctx, parsed, sortedAreas));
    diags.push(...checkRustCycles(ctx, parsed, fileSet));
    diags.push(...checkRustBarrels(ctx, parsed, fileSet));
    diags.push(...checkRustUnusedPub(ctx, parsed, sortedAreas));
    diags.push(...checkRustExtendedBoundaries(ctx, parsed, sortedAreas, glueIndex));
    const resolvedForbid = resolveForbidImportRules(
      ctx.config.boundaries.forbid_imports,
      ctx.program,
      ctx.config,
      ctx.config.codegen.rust?.areas,
    );
    const graphs = ctx.config.boundaries.graphs ?? [];
    const rsFiles: TargetGlueFileImports[] = [];
    const rsPaths: string[] = [];
    for (const file of parsed) {
      if (isGeneratedRustPath(file.path)) continue;
      rsPaths.push(file.path);
      const bannedPackages = collectActiveForbidPackages(resolvedForbid, file.path);
      const imports: {
        specifier: string;
        span: { start: { line: number; col: number; offset: number }; end: { line: number; col: number; offset: number } };
      }[] = [];
      for (const { item, inCfgTest } of collectRustItemsRecursive(file.ast.items)) {
        if (inCfgTest || item.kind !== 'use') continue;
        for (const u of flattenUseTree(item.tree, item.leadingColon)) {
          const resolvedUse = resolveRustUseTarget(file.path, u, fileSet);
          if (resolvedUse != null) {
            if (graphs.length > 0) {
              const gViolation = evaluateGraphViolation(file.path, resolvedUse, graphs);
              if (gViolation !== null) {
                diags.push(
                  makeRsDiag(
                    'E522',
                    file.path,
                    u.span,
                    `Graph boundary violation under "${gViolation.root}": "${gViolation.fromNode}" cannot import "${gViolation.toNode}" (allowed: [${gViolation.allowed.join(', ')}]).`,
                  ),
                );
              }
            }
            continue;
          }
          imports.push({
            specifier: u.fullPath.replace(/^::/, '').split('::')[0] ?? u.fullPath,
            span: {
              start: { line: u.span.line, col: u.span.col, offset: u.span.start },
              end: { line: u.span.endLine, col: u.span.endCol, offset: u.span.end },
            },
          });
        }
      }
      rsFiles.push({ filePath: file.path, imports, bannedPackages });
    }
    diags.push(
      ...evaluateTargetGlueBoundaries({
        glueRoles: ctx.config.boundaries.glue_roles,
        glueIndex,
        files: rsFiles,
        allTargetFilePaths: rsPaths,
      }),
    );
  }
  return diags;
}
