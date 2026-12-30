/**
 * TypeScript target adapter for Host Glue Slice A checks:
 * - Role-restricted package boundaries (`E827`) with per-package barrel re-export checking and explicit-ban precedence.
 * - Structural role evidence (`E826`) for `store`, `externs`, `ffi`, `surface`, `port(P)`, and `component(C)`.
 * - AST branch-depth measurement for `W829` glue hygiene budgets.
 */

import { existsSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { resolveEffectiveTsAreas } from '../../core/codegen-auto.ts';
import { resolveForbidImportRules } from '../../core/config-boundaries-ergonomics.ts';
import type { Diagnostic } from '../../core/diagnostics.ts';
import { requiredExport } from '../../core/glue/canon_glue_ownership.rules.canon.ts';
import { formatPortInterfaceName } from '../../core/glue/port-codegen-plan.ts';
import {
  buildGlueOwnershipIndex,
  formatCanonicalGlueRole,
  groupGlueOwnershipEntriesByClause,
  matchGlueOwnershipForPath,
  type GlueOwnershipEntry,
  type GlueOwnershipIndex,
  type GlueRole,
} from '../../core/glue/ownership-index.ts';
import {
  buildGluePackageImportDiagnostic,
  evaluateGluePackageImport,
  evaluateGlueRoleEvidence,
  type ExportEvidence,
  type GlueEvidenceKind,
} from '../../core/glue/role-checks.ts';
import { matchesGlobPattern, matchesOwnedPathPattern, toPosixPath } from '../../core/paths.ts';
import type { TargetAnalysisContext } from '../../core/target.ts';
import { clauseMatchesTsFamilyTarget, type TsFamilyTargetFlavor } from './target-match.ts';
import { loadWorkspaceGeneratedLockMap } from '../shared-lock.ts';
import { boundaryRuleApplies } from './canon_typescript.rules.canon.ts';
import {
  analyzeFileGlueEvidence,
  exactGlueTargetSymbolMatches,
  glueTargetTailName,
  summarizeGlueSourceFile,
  type ContractResolutionEnv,
  type FileGlueEvidence,
} from './glue-symbols.ts';
import { collectModuleSpecifiers } from './import-boundaries.ts';
import { addDiagWithDedup, spanFromTsNode, type TsTargetWorkspace } from './ts-program.ts';

function isTestFile(normPath: string, testPatterns: readonly string[]): boolean {
  return testPatterns.some(pat => matchesGlobPattern(normPath, pat));
}

/** Creates a `realpathSync`-backed path normalizer scoped to `workspaceRoot` (handles symlink aliases). */
export function makeWorkspaceRealPathResolver(workspaceRoot: string | undefined): ((rawPath: string) => string) | undefined {
  if (workspaceRoot === undefined) return undefined;
  let realRoot = resolve(workspaceRoot);
  try {
    realRoot = realpathSync(realRoot);
  } catch {
    return undefined;
  }
  const rootPosix = toPosixPath(realRoot).replace(/\/+$/, '');
  return (rawPath: string): string => {
    const posix = toPosixPath(rawPath);
    const abs = resolve(realRoot, posix);
    let probe = abs;
    while (!existsSync(probe)) {
      const parent = dirname(probe);
      if (parent === probe) return posix;
      probe = parent;
    }
    try {
      const resolvedBase = realpathSync(probe);
      const relTail = relative(probe, abs);
      const full = toPosixPath(relTail.length > 0 ? join(resolvedBase, relTail) : resolvedBase);
      if (full === rootPosix) return '.';
      return full.startsWith(`${rootPosix}/`) ? full.slice(rootPosix.length + 1) : full;
    } catch {
      return posix;
    }
  };
}

function isBranchNode(node: ts.Node): boolean {
  return (
    ts.isIfStatement(node) ||
    ts.isSwitchStatement(node) ||
    ts.isForStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isWhileStatement(node) ||
    ts.isDoStatement(node) ||
    ts.isTryStatement(node) ||
    ts.isCatchClause(node) ||
    ts.isConditionalExpression(node)
  );
}

/** Measures maximum control-flow nesting depth in a TypeScript AST (treating `else if` as flat). */
export function measureTsBranchDepth(sf: ts.SourceFile): number {
  let maxDepth = 0;
  const visit = (node: ts.Node, depth: number): void => {
    const isElseIf =
      ts.isIfStatement(node) && node.parent !== undefined && ts.isIfStatement(node.parent) && node.parent.elseStatement === node;
    const nextDepth = isBranchNode(node) && !isElseIf ? depth + 1 : depth;
    if (nextDepth > maxDepth) maxDepth = nextDepth;
    ts.forEachChild(node, child => visit(child, nextDepth));
  };
  visit(sf, 0);
  return maxDepth;
}

/** Collects active explicit package bans (`forbid_imports` + module-like `banned_calls`) for `normPath`. */
function collectExplicitBannedPackages(ctx: TargetAnalysisContext, normPath: string): readonly string[] {
  const banned = new Set<string>();
  const effectiveTsAreas = resolveEffectiveTsAreas(ctx.config, ctx.program);
  for (const rule of resolveForbidImportRules(ctx.config.boundaries.forbid_imports, ctx.program, ctx.config, effectiveTsAreas)) {
    const inFolders = rule.folders.some(f => matchesOwnedPathPattern(normPath, f));
    const inExcept = rule.except.some(f => matchesOwnedPathPattern(normPath, f));
    if (boundaryRuleApplies(inFolders, inExcept)) {
      for (const pkg of rule.packages) banned.add(pkg);
    }
  }
  for (const rule of ctx.config.boundaries.banned_calls) {
    const inFolders = rule.folders.some(f => matchesOwnedPathPattern(normPath, f));
    const inExcept = (rule.except ?? []).some(f => matchesOwnedPathPattern(normPath, f));
    if (boundaryRuleApplies(inFolders, inExcept)) {
      for (const pat of rule.patterns) {
        if (!pat.includes('(') && !pat.startsWith('new ')) banned.add(pat);
      }
    }
  }
  return [...banned];
}

/** Follows local barrel re-exports (`export ... from "..."`) to gather every transitive package specifier. */
function collectReexportPackageChains(ws: TsTargetWorkspace, startRelPath: string, visited = new Set<string>()): readonly string[] {
  if (visited.has(startRelPath)) return [];
  visited.add(startRelPath);
  const sf = ws.sourceFiles.get(startRelPath);
  if (sf === undefined) return [];
  const out: string[] = [];
  for (const stmt of sf.statements) {
    if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier !== undefined && ts.isStringLiteral(stmt.moduleSpecifier)) {
      if (stmt.isTypeOnly) continue;
      const spec = stmt.moduleSpecifier.text;
      const resolved = ws.resolveModule(startRelPath, spec);
      if (resolved === null) {
        out.push(spec);
      } else {
        out.push(...collectReexportPackageChains(ws, resolved, visited));
      }
    }
  }
  return out;
}

/** Enforces `[boundaries.glue_roles]` (`E827`) checking every barrel-exported package individually. */
export function checkTsGluePackageBoundaries(
  ctx: TargetAnalysisContext,
  ws: TsTargetWorkspace,
  glueIndex: GlueOwnershipIndex,
  seen: Set<string>,
  diags: Diagnostic[],
): void {
  const glueRoles = ctx.config.boundaries.glue_roles;
  const hasExplicitBans = (ctx.config.boundaries.forbid_imports?.length ?? 0) > 0 || ctx.config.boundaries.banned_calls.length > 0;
  if ((glueRoles === undefined || Object.keys(glueRoles).length === 0) && !hasExplicitBans) return;
  const testPatterns = ctx.config.hygiene.test_patterns;

  for (const [normPath, sf] of ws.sourceFiles.entries()) {
    if (isTestFile(normPath, testPatterns)) continue;
    const ownership = matchGlueOwnershipForPath(glueIndex, normPath);
    const banned = collectExplicitBannedPackages(ctx, normPath);
    const specs = collectModuleSpecifiers(sf);

    for (const { specifier, node, isTypeOnly } of specs) {
      if (isTypeOnly) continue;
      const span = spanFromTsNode(sf, node);
      const resolved = ws.resolveModule(normPath, specifier);
      const targets = resolved === null ? [specifier] : collectReexportPackageChains(ws, resolved);
      for (const targetPkg of targets) {
        const res = evaluateGluePackageImport({
          importChain: [targetPkg],
          explicitlyBannedPackages: banned,
          glueRoles,
          filePath: normPath,
          index: glueIndex,
        });
        if (res.verdict === 'pkg_import_reject_explicit_ban') {
          const alreadyFlagged =
            resolved === null &&
            diags.some(
              d =>
                d.code === 'E522' &&
                d.file === normPath &&
                (d.span.start.offset === span.start.offset || d.message.includes(`"${specifier}"`)),
            );
          if (!alreadyFlagged) {
            addDiagWithDedup(
              seen,
              diags,
              'E522',
              normPath,
              span,
              `Forbidden import "${res.offendingPackage ?? targetPkg}" via "${specifier}" in "${normPath}" violates explicit [boundaries].forbid_imports / banned_calls.`,
              ownership.owningArea,
            );
          }
        } else if (res.verdict === 'pkg_import_reject_e827') {
          const diag = buildGluePackageImportDiagnostic({
            filePath: normPath,
            span,
            specifier: res.offendingPackage ?? targetPkg,
            verdict: res.verdict,
            matchedRoles: res.matchedRoles,
            ownership,
          });
          if (diag !== null) {
            addDiagWithDedup(seen, diags, diag.code, diag.file, diag.span, diag.message, diag.area);
          }
        }
      }
    }
  }
}

function classifyRoleInFiles(
  ctx: TargetAnalysisContext,
  ws: TsTargetWorkspace,
  contractEnv: ContractResolutionEnv,
  entry: GlueOwnershipEntry,
  role: GlueRole,
  entryFiles: readonly string[],
  targetFlavor: TsFamilyTargetFlavor = 'typescript',
): { readonly resolved: GlueRole; readonly symbol: ExportEvidence; readonly evidence: GlueEvidenceKind; readonly detail?: string } {
  const queue = [...entryFiles];
  const seenFiles = new Set<string>();
  const summaryByFile = new Map<string, ReturnType<typeof summarizeGlueSourceFile>>();
  const evidenceByFile: FileGlueEvidence[] = [];

  while (queue.length > 0) {
    const fp = queue.shift()!;
    if (seenFiles.has(fp)) continue;
    seenFiles.add(fp);
    const sf = ws.sourceFiles.get(fp);
    if (sf === undefined) continue;
    summaryByFile.set(fp, summarizeGlueSourceFile(sf));
    evidenceByFile.push(analyzeFileGlueEvidence(fp, sf, contractEnv));
    for (const stmt of sf.statements) {
      if (
        ts.isExportDeclaration(stmt) &&
        !stmt.isTypeOnly &&
        stmt.moduleSpecifier !== undefined &&
        ts.isStringLiteral(stmt.moduleSpecifier)
      ) {
        const res = ws.resolveModule(fp, stmt.moduleSpecifier.text);
        if (res !== null && !seenFiles.has(res)) queue.push(res);
      }
    }
  }

  const fileExportsCallable = (filePath: string, exportName: string, visited = new Set<string>()): boolean => {
    const key = `${filePath}::${exportName}`;
    if (visited.has(key)) return false;
    visited.add(key);
    const sf = ws.sourceFiles.get(filePath);
    if (sf === undefined) return false;
    const sum = summaryByFile.get(filePath) ?? summarizeGlueSourceFile(sf);
    summaryByFile.set(filePath, sum);
    if (sum.exportedCallableNames.has(exportName)) return true;
    for (const stmt of sf.statements) {
      if (
        !ts.isExportDeclaration(stmt) ||
        stmt.isTypeOnly ||
        stmt.moduleSpecifier === undefined ||
        !ts.isStringLiteral(stmt.moduleSpecifier)
      )
        continue;
      const target = ws.resolveModule(filePath, stmt.moduleSpecifier.text);
      if (target === null) continue;
      if (stmt.exportClause === undefined) {
        if (fileExportsCallable(target, exportName, visited)) return true;
      } else if (ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          if (!el.isTypeOnly && el.name.text === exportName) {
            const orig = (el.propertyName ?? el.name).text;
            if (fileExportsCallable(target, orig, visited)) return true;
          }
        }
      }
    }
    return false;
  };

  const hasExportedGeneratedUsage = (
    matchSym: (symbolName: string, declaredArea: string | null) => boolean,
    runtimeOnly: boolean,
  ): boolean =>
    evidenceByFile.some(ev =>
      ev.exportedUsages.some(u => {
        if (!u.binding.isGeneratedContract) return false;
        if (runtimeOnly && (u.binding.isTypeOnly || !u.usedInRuntime)) return false;
        if (!runtimeOnly && !u.usedInRuntime && !u.usedInType) return false;
        return matchSym(u.symbolName, u.binding.declaredArea);
      }),
    );

  const hasGeneratedBinding = (matchSym: (symbolName: string, declaredArea: string | null) => boolean): boolean =>
    evidenceByFile.some(ev =>
      ev.bindings.some(b => {
        if (!b.isGeneratedContract) return false;
        if (b.isNamespace) {
          return [...ev.anyRuntimeUsage, ...ev.anyTypeUsage].some(sym => matchSym(sym, b.declaredArea));
        }
        return matchSym(b.importedName, b.declaredArea);
      }),
    );

  const hasNonGeneratedMatchingBinding = (matchSym: (symbolName: string, declaredArea: string | null) => boolean): boolean =>
    evidenceByFile.some(ev => ev.bindings.some(b => !b.isGeneratedContract && !b.isNamespace && matchSym(b.importedName, b.declaredArea)));

  const hasPropsOnly = (name: string): boolean => /Props$/i.test(name);
  const emptyResolved: GlueRole = { kind: role.kind, target: null };
  const expected = requiredExport(role.kind);
  const checkers: Readonly<
    Record<
      ExportEvidence,
      () => { readonly resolved: GlueRole; readonly symbol: ExportEvidence; readonly evidence: GlueEvidenceKind; readonly detail?: string }
    >
  > = {
    store_factory: () => {
      const storeSym = (s: string): boolean => /Store(?:Port|Contract|Factory)?$/i.test(s) || /^create.*Store/i.test(s);
      if (hasExportedGeneratedUsage(storeSym, false)) {
        return { resolved: role, symbol: 'store_factory', evidence: 'ev_resolved_contract_and_export' };
      }
      if (hasGeneratedBinding(storeSym)) {
        return {
          resolved: emptyResolved,
          symbol: 'store_factory',
          evidence: 'ev_unused_type_import',
          detail: 'generated store contract imported without an exported factory/implementation referencing it',
        };
      }
      return {
        resolved: emptyResolved,
        symbol: 'store_factory',
        evidence: 'ev_none',
        detail: hasNonGeneratedMatchingBinding(storeSym)
          ? 'store contract must be imported from a resolved generated contract file'
          : 'no generated store contract reference and factory export',
      };
    },
    bound_export: () => {
      const areaEnv = ctx.program.areas.get(entry.area);
      const boundClauses = (areaEnv?.header.clauses ?? []).filter(
        (c): c is Extract<typeof c, { kind: 'binds_fn' }> =>
          c.kind === 'binds_fn' && clauseMatchesTsFamilyTarget(c.forTarget?.name, targetFlavor),
      );
      if (boundClauses.length === 0) {
        return {
          resolved: emptyResolved,
          symbol: 'bound_export',
          evidence: 'ev_none',
          detail: `area "${entry.area}" declares no TypeScript binds fn exports matching externs glue`,
        };
      }
      const missing: string[] = [];
      for (const bc of boundClauses) {
        const resolvedFile =
          ws.resolveModule(areaEnv!.file, bc.endpoint.module.value) ?? toPosixPath(bc.endpoint.module.value).replace(/^(?:\.\/)+/, '');
        if (!fileExportsCallable(resolvedFile, bc.endpoint.exportName.name)) {
          missing.push(`${resolvedFile}::${bc.endpoint.exportName.name}`);
        }
      }
      if (missing.length === 0) {
        return { resolved: role, symbol: 'bound_export', evidence: 'ev_resolved_contract_and_export' };
      }
      return {
        resolved: emptyResolved,
        symbol: 'bound_export',
        evidence: 'ev_none',
        detail: `missing callable binds fn export(s): ${missing.join(', ')}`,
      };
    },
    provider_export: () => {
      const matchesTarget = (s: string, declaredArea: string | null): boolean => {
        if (exactGlueTargetSymbolMatches(s, role.target, 'port', declaredArea)) return true;
        if (role.target === null) return false;
        const parts = role.target.split(/::|\./).filter(p => p.length > 0);
        if (parts.length > 1) {
          const qualifierArea = parts.slice(0, -1).join('_').toLowerCase();
          if (declaredArea === null || declaredArea.toLowerCase().replace(/::|\./g, '_') !== qualifierArea) return false;
        }
        const tail = parts[parts.length - 1] ?? '';
        return s === `guard${formatPortInterfaceName(tail)}`;
      };
      if (hasExportedGeneratedUsage(matchesTarget, false)) {
        return {
          resolved: { kind: 'role_port', target: role.target },
          symbol: 'provider_export',
          evidence: 'ev_resolved_contract_and_export',
        };
      }
      if (hasGeneratedBinding(matchesTarget)) {
        return {
          resolved: { kind: 'role_port', target: null },
          symbol: 'provider_export',
          evidence: 'ev_unused_type_import',
          detail: `port(${role.target}) imported without an exported provider referencing it`,
        };
      }
      return {
        resolved: { kind: 'role_port', target: null },
        symbol: 'provider_export',
        evidence: 'ev_none',
        detail: `no generated provider export referencing port "${role.target}"`,
      };
    },
    route_contract: () => {
      const schemaSym = (s: string): boolean => /(?:WireSchema|Schema|Codec|Contract)$/i.test(s);
      if (hasExportedGeneratedUsage(schemaSym, true)) {
        return { resolved: role, symbol: 'route_contract', evidence: 'ev_resolved_contract_and_export' };
      }
      if (hasGeneratedBinding(schemaSym)) {
        return {
          resolved: emptyResolved,
          symbol: 'route_contract',
          evidence: 'ev_unused_type_import',
          detail: 'generated schema imported without an exported runtime validator/handler consuming it',
        };
      }
      return {
        resolved: emptyResolved,
        symbol: 'route_contract',
        evidence: 'ev_none',
        detail: hasNonGeneratedMatchingBinding(schemaSym)
          ? 'route schema must be imported from a resolved generated contract file'
          : 'no generated wire schema or app contract consumed in runtime position',
      };
    },
    bridge_codec: () => {
      const ffiSym = (s: string): boolean => /(?:Codec|Envelope|Bridge|decode|encode)/i.test(s);
      if (hasExportedGeneratedUsage(ffiSym, true)) {
        return { resolved: role, symbol: 'bridge_codec', evidence: 'ev_resolved_contract_and_export' };
      }
      if (hasGeneratedBinding(ffiSym)) {
        return {
          resolved: emptyResolved,
          symbol: 'bridge_codec',
          evidence: 'ev_unused_type_import',
          detail: 'generated envelope codec imported without an exported runtime bridge consumer',
        };
      }
      return {
        resolved: emptyResolved,
        symbol: 'bridge_codec',
        evidence: 'ev_none',
        detail: hasNonGeneratedMatchingBinding(ffiSym)
          ? 'envelope codec must be imported from a resolved generated contract file'
          : 'no generated envelope codec reference and bridge export',
      };
    },
    typed_driver: () => {
      const tgt = glueTargetTailName(role.target);
      const driverOrMachine = (s: string, declaredArea: string | null): boolean =>
        !hasPropsOnly(s) &&
        (tgt.length > 0
          ? exactGlueTargetSymbolMatches(s, role.target, 'component', declaredArea)
          : /(?:Machine|Driver|create.*Controller)/i.test(s));
      const propsOnly =
        hasGeneratedBinding(s => hasPropsOnly(s) && (tgt.length === 0 || s === `${tgt}Props`)) && !hasGeneratedBinding(driverOrMachine);
      if (propsOnly) {
        return {
          resolved: { kind: 'role_component', target: null },
          symbol: 'typed_driver',
          evidence: 'ev_props_only_import',
          detail: `only props type imported for component(${role.target})`,
        };
      }
      if (hasExportedGeneratedUsage(driverOrMachine, true)) {
        return {
          resolved: { kind: 'role_component', target: role.target },
          symbol: 'typed_driver',
          evidence: 'ev_resolved_contract_and_export',
        };
      }
      if (hasGeneratedBinding(driverOrMachine)) {
        return {
          resolved: { kind: 'role_component', target: null },
          symbol: 'typed_driver',
          evidence: 'ev_unused_type_import',
          detail: `generated driver/machine for component(${role.target}) not referenced by an exported runtime symbol`,
        };
      }
      return {
        resolved: { kind: 'role_component', target: null },
        symbol: 'typed_driver',
        evidence: 'ev_none',
        detail: `no generated machine/driver reference for component(${role.target})`,
      };
    },
  };
  return checkers[expected]();
}

/** Verifies structural role evidence (`E826`) for every `owns glue` declaration across TS source files. */
export function checkTsGlueRoleEvidence(
  ctx: TargetAnalysisContext,
  ws: TsTargetWorkspace,
  glueIndex: GlueOwnershipIndex,
  seen: Set<string>,
  diags: Diagnostic[],
  targetFlavor: TsFamilyTargetFlavor = 'typescript',
): void {
  const testPatterns = ctx.config.hygiene.test_patterns;
  const allNonTestTs = [...ws.sourceFiles.keys()].filter(fp => !isTestFile(fp, testPatterns));
  const contractEnv: ContractResolutionEnv = {
    config: ctx.config,
    program: ctx.program,
    lockMap: loadWorkspaceGeneratedLockMap(ctx.workspaceRoot),
    resolveModule: (importerRel, specifier) => ws.resolveModule(importerRel, specifier),
  };

  for (const groupEntries of groupGlueOwnershipEntriesByClause(glueIndex.entries)) {
    const entry = groupEntries[0]!;
    const entryFiles = allNonTestTs.filter(fp => {
      const m = matchGlueOwnershipForPath(glueIndex, fp).glueEntries;
      return groupEntries.some(ge => m.some(e => e.area === ge.area && e.normalizedPath === ge.normalizedPath));
    });
    const rawPaths = groupEntries.map(e => `"${e.rawPath}"`).join(', ');
    for (const role of entry.roles) {
      if (entryFiles.length === 0) {
        const res = evaluateGlueRoleEvidence({
          entry,
          declared: role,
          resolved: { kind: role.kind, target: null },
          symbol: requiredExport(role.kind),
          evidence: 'ev_none',
          analysisSupported: true,
          detail: `no non-test TypeScript files found under glue path(s) ${rawPaths}`,
        });
        if (res.diagnostic !== null) {
          addDiagWithDedup(
            seen,
            diags,
            res.diagnostic.code,
            res.diagnostic.file,
            res.diagnostic.span,
            res.diagnostic.message,
            res.diagnostic.area,
          );
        }
        continue;
      }
      const obs = classifyRoleInFiles(ctx, ws, contractEnv, entry, role, entryFiles, targetFlavor);
      const res = evaluateGlueRoleEvidence({
        entry,
        declared: role,
        resolved: obs.resolved,
        symbol: obs.symbol,
        evidence: obs.evidence,
        analysisSupported: true,
        ...(obs.detail !== undefined ? { detail: obs.detail } : {}),
      });
      if (res.diagnostic !== null) {
        addDiagWithDedup(
          seen,
          diags,
          res.diagnostic.code,
          res.diagnostic.file,
          res.diagnostic.span,
          res.diagnostic.message,
          res.diagnostic.area,
        );
      }
    }
  }
}

export { buildGlueOwnershipIndex, formatCanonicalGlueRole };
