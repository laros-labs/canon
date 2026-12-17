import { builtinModules } from 'node:module';
import ts from 'typescript';
import type { Diagnostic } from '../../core/diagnostics.ts';
import {
  matchesFolderPrefix,
  matchesOwnedPathPattern,
  normalizeFolderPrefix,
  normalizeOwnedPattern,
  ownedPathSpecificity,
  toPosixPath,
} from '../../core/paths.ts';
import type { SourceFileInput, TargetAnalysisContext } from '../../core/target.ts';
import { boundaryRuleApplies } from './canon_typescript.rules.canon.ts';
import {
  addDiagWithDedup,
  resolveImportCandidates,
  spanFromTsNode,
  type TsTargetWorkspace,
} from './ts-program.ts';

export interface OwnedFolderEntry {
  readonly prefix: string;
  readonly areaName: string;
}

export interface OwnedFoldersInfo {
  readonly entries: readonly OwnedFolderEntry[];
  readonly prefixesByArea: ReadonlyMap<string, readonly string[]>;
  readonly allowedImportsByArea: ReadonlyMap<string, ReadonlySet<string>>;
}

export interface CollectedModuleSpecifier {
  readonly specifier: string;
  readonly node: ts.StringLiteral | ts.NoSubstitutionTemplateLiteral;
  readonly isTypeOnly: boolean;
}

const NODE_BUILTIN_MODULES = new Set(
  builtinModules.map((m) => (m.startsWith('node:') ? m.slice(5) : m)),
);

function matchRawPackagePattern(specifier: string, pattern: string): boolean {
  if (!pattern.includes('*')) {
    return specifier === pattern || specifier.startsWith(`${pattern}/`);
  }
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*');
  return new RegExp(`^${escaped}$`).test(specifier);
}

/** Matches an import specifier against a package pattern, normalizing `node:` builtins. */
export function matchesPackagePattern(specifier: string, pattern: string): boolean {
  if (matchRawPackagePattern(specifier, pattern)) {
    return true;
  }
  const specBare = specifier.startsWith('node:') ? specifier.slice(5) : specifier;
  const specRoot = specBare.split('/')[0] ?? specBare;
  if (!NODE_BUILTIN_MODULES.has(specBare) && !NODE_BUILTIN_MODULES.has(specRoot)) {
    return false;
  }
  const patBare = pattern.startsWith('node:') ? pattern.slice(5) : pattern;
  return matchRawPackagePattern(specBare, patBare);
}

/** Builds area ownership prefixes and allowed cross-area import graph from specs and `canon.toml`. */
export function buildOwnedFolders(ctx: TargetAnalysisContext): OwnedFoldersInfo {
  const entries: OwnedFolderEntry[] = [];
  const prefixesByArea = new Map<string, string[]>();
  const allowedImportsByArea = new Map<string, Set<string>>();

  const addPrefix = (areaName: string, rawPrefix: string) => {
    const prefix = normalizeOwnedPattern(rawPrefix);
    entries.push({ prefix, areaName });
    const list = prefixesByArea.get(areaName) ?? [];
    if (!list.includes(prefix)) {
      list.push(prefix);
      prefixesByArea.set(areaName, list);
    }
  };

  const sharedSet = new Set(ctx.config.boundaries.shared_areas ?? []);
  for (const area of ctx.program.areaOrder) {
    const allowed = new Set<string>([area.areaName]);
    if (!sharedSet.has(area.areaName)) {
      for (const shared of sharedSet) allowed.add(shared);
    }
    if (area.importsOnly !== null) {
      for (const target of area.importsOnly) allowed.add(target);
    }
    for (const clause of area.header.clauses) {
      if (clause.kind === 'owns_code') {
        for (const p of clause.paths) addPrefix(area.areaName, p.value);
      } else if (clause.kind === 'imports_code') {
        for (const a of clause.areas) allowed.add(a.name);
      }
    }
    const extraCode = ctx.config.code_areas[area.areaName];
    if (extraCode !== undefined) {
      for (const p of extraCode) addPrefix(area.areaName, p);
    }
    allowedImportsByArea.set(area.areaName, allowed);
  }

  for (const [codeAreaName, paths] of Object.entries(ctx.config.code_areas)) {
    if (!ctx.program.areas.has(codeAreaName)) {
      for (const p of paths) addPrefix(codeAreaName, p);
    }
  }

  entries.sort((a, b) => ownedPathSpecificity(b.prefix) - ownedPathSpecificity(a.prefix));
  return { entries, prefixesByArea, allowedImportsByArea };
}

export function findOwningArea(filePath: string, entries: readonly OwnedFolderEntry[]): string | undefined {
  const clean = toPosixPath(filePath);
  for (const entry of entries) {
    if (entry.prefix === '' || matchesOwnedPathPattern(clean, entry.prefix)) {
      return entry.areaName;
    }
  }
  return undefined;
}

function findImportedArea(
  resolvedRel: string,
  entries: readonly OwnedFolderEntry[],
  fileMap: ReadonlyMap<string, SourceFileInput>,
): string | undefined {
  const clean = toPosixPath(resolvedRel);
  for (const cand of resolveImportCandidates(clean)) {
    if (fileMap.has(cand)) {
      return findOwningArea(cand, entries);
    }
  }
  return findOwningArea(clean, entries);
}

function isStringLikeLiteral(
  node: ts.Node,
): node is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral {
  return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node);
}

/**
 * Collects all static module specifiers (`import`, `export ... from`, `import = require`,
 * `require()`, `import()`, and `ts.ImportTypeNode`) in a TypeScript source file.
 */
export function collectModuleSpecifiers(sf: ts.SourceFile): readonly CollectedModuleSpecifier[] {
  const out: CollectedModuleSpecifier[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && isStringLikeLiteral(node.moduleSpecifier)) {
      const cl = node.importClause;
      const isTypeOnly = cl !== undefined && (
        cl.isTypeOnly ||
        (cl.name === undefined &&
          cl.namedBindings !== undefined &&
          ts.isNamedImports(cl.namedBindings) &&
          cl.namedBindings.elements.length > 0 &&
          cl.namedBindings.elements.every((el) => el.isTypeOnly))
      );
      out.push({ specifier: node.moduleSpecifier.text, node: node.moduleSpecifier, isTypeOnly });
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier !== undefined &&
      isStringLikeLiteral(node.moduleSpecifier)
    ) {
      const isTypeOnly =
        node.isTypeOnly ||
        (node.exportClause !== undefined &&
          ts.isNamedExports(node.exportClause) &&
          node.exportClause.elements.length > 0 &&
          node.exportClause.elements.every((el) => el.isTypeOnly));
      out.push({ specifier: node.moduleSpecifier.text, node: node.moduleSpecifier, isTypeOnly });
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      isStringLikeLiteral(node.moduleReference.expression)
    ) {
      out.push({
        specifier: node.moduleReference.expression.text,
        node: node.moduleReference.expression,
        isTypeOnly: false,
      });
    } else if (
      ts.isCallExpression(node) &&
      node.arguments.length >= 1 &&
      isStringLikeLiteral(node.arguments[0]!) &&
      ((ts.isIdentifier(node.expression) && node.expression.text === 'require') ||
        node.expression.kind === ts.SyntaxKind.ImportKeyword)
    ) {
      out.push({ specifier: node.arguments[0]!.text, node: node.arguments[0]!, isTypeOnly: false });
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      isStringLikeLiteral(node.argument.literal)
    ) {
      out.push({ specifier: node.argument.literal.text, node: node.argument.literal, isTypeOnly: true });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

/**
 * Checks `[boundaries].only_in` (`E512`), `[boundaries].siblings_isolated` (`E511`),
 * and Canon `owns code` / `imports code` / `imports only` (`E504`) across all source files.
 */
export function checkImportBoundaries(
  ctx: TargetAnalysisContext,
  ws: TsTargetWorkspace,
  ownedFolders: OwnedFoldersInfo,
  seen: Set<string>,
  diags: Diagnostic[],
): void {
  const { entries, allowedImportsByArea } = ownedFolders;

  for (const [normPath, sf] of ws.sourceFiles.entries()) {
    const importerArea = findOwningArea(normPath, entries);
    const importSpecs = collectModuleSpecifiers(sf);

    for (const { specifier, node } of importSpecs) {
      const span = spanFromTsNode(sf, node);

      // 1. `[boundaries].only_in` (E512)
      const matchingOnlyInRules = ctx.config.boundaries.only_in.filter((rule) =>
        rule.packages.some((pkg) => matchesPackagePattern(specifier, pkg)),
      );
      if (matchingOnlyInRules.length > 0) {
        const allowed = matchingOnlyInRules.some((rule) => {
          const inFolders = rule.folders.some((folder) => matchesOwnedPathPattern(normPath, folder));
          const inExcept = (rule.except ?? []).some((pat) => matchesOwnedPathPattern(normPath, pat));
          return boundaryRuleApplies(inFolders, inExcept);
        });
        if (!allowed) {
          const allFolders = [...new Set(matchingOnlyInRules.flatMap((r) => r.folders))];
          addDiagWithDedup(
            seen,
            diags,
            'E512',
            normPath,
            span,
            `Package "${specifier}" is restricted to [${allFolders.join(', ')}] and cannot be imported in "${normPath}".`,
          );
        }
      }

      // Resolve relative imports or tsconfig aliases (`paths` / `baseUrl`) via ts.resolveModuleName.
      const resolvedRel = ws.resolveModule(normPath, specifier);
      if (resolvedRel === null) continue;

      // 2. `[boundaries].siblings_isolated` (E511)
      for (const rawRoot of ctx.config.boundaries.siblings_isolated) {
        const root = normalizeFolderPrefix(rawRoot);
        if (root === '' || !normPath.startsWith(root) || !resolvedRel.startsWith(root)) continue;
        const impRest = normPath.slice(root.length);
        const tgtRest = resolvedRel.slice(root.length);
        if (!impRest.includes('/') || !tgtRest.includes('/')) continue;
        const importerChild = impRest.split('/')[0];
        const targetChild = tgtRest.split('/')[0];
        if (
          importerChild !== undefined &&
          targetChild !== undefined &&
          importerChild.length > 0 &&
          targetChild.length > 0 &&
          importerChild !== targetChild
        ) {
          addDiagWithDedup(
            seen,
            diags,
            'E511',
            normPath,
            span,
            `Sibling boundary violation under "${root}": "${importerChild}" cannot import from sibling "${targetChild}".`,
          );
        }
      }

      // 3. Canon `owns code` / `imports code` / `imports only` (E504)
      if (importerArea !== undefined && ctx.program.areas.has(importerArea)) {
        const targetArea = findImportedArea(resolvedRel, entries, ws.fileMap);
        if (targetArea !== undefined && targetArea !== importerArea) {
          const allowedTargets = allowedImportsByArea.get(importerArea);
          if (allowedTargets === undefined || !allowedTargets.has(targetArea)) {
            addDiagWithDedup(
              seen,
              diags,
              'E504',
              normPath,
              span,
              `Unauthorized cross-area import: "${importerArea}" ("${normPath}") cannot import from "${targetArea}" ("${specifier}").`,
              importerArea,
            );
          }
        }
      }
    }
  }
}
