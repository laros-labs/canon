/**
 * TypeScript target adapter for Host Glue Slice A checks:
 * - Role-restricted package boundaries (`E827`) with per-package barrel re-export checking and explicit-ban precedence.
 * - Structural role evidence (`E826`) for `store`, `externs`, `ffi`, `surface`, `port(P)`, and `component(C)`.
 * - AST branch-depth measurement for `W829` glue hygiene budgets.
 */

import { existsSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';
import type { Diagnostic } from '../../core/diagnostics.ts';
import { requiredExport } from '../../core/glue/canon_glue_ownership.rules.canon.ts';
import {
  buildGlueOwnershipIndex,
  formatCanonicalGlueRole,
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
import { clauseMatchesTarget, type TargetAnalysisContext } from '../../core/target.ts';
import { boundaryRuleApplies } from './canon_typescript.rules.canon.ts';
import { exactGlueTargetSymbolMatches, glueTargetTailName, summarizeGlueSourceFile } from './glue-symbols.ts';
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
  for (const rule of ctx.config.boundaries.forbid_imports ?? []) {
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
function collectReexportPackageChains(
  ws: TsTargetWorkspace,
  startRelPath: string,
  visited = new Set<string>(),
): readonly string[] {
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
  const hasExplicitBans =
    (ctx.config.boundaries.forbid_imports?.length ?? 0) > 0 || ctx.config.boundaries.banned_calls.length > 0;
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
          addDiagWithDedup(
            seen,
            diags,
            'E522',
            normPath,
            span,
            `Forbidden import "${res.offendingPackage ?? targetPkg}" via "${specifier}" in "${normPath}" violates explicit [boundaries].forbid_imports / banned_calls.`,
            ownership.owningArea,
          );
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
  entry: GlueOwnershipEntry,
  role: GlueRole,
  entryFiles: readonly string[],
): { readonly resolved: GlueRole; readonly symbol: ExportEvidence; readonly evidence: GlueEvidenceKind; readonly detail?: string } {
  const queue = [...entryFiles];
  const seenFiles = new Set<string>();
  const allValueImports = new Set<string>();
  const allTypeImports = new Set<string>();
  const allRuntimeRefs = new Set<string>();
  const allExportedSigTypes = new Set<string>();
  const allExports = new Set<string>();
  const summaryByFile = new Map<string, ReturnType<typeof summarizeGlueSourceFile>>();
  const allExportedCallables = new Set<string>();
  const pendingReexports: Array<{ readonly exportedName: string; readonly origName: string }> = [];
  let anyExportedImpl = false;

  while (queue.length > 0) {
    const fp = queue.shift()!;
    if (seenFiles.has(fp)) continue;
    seenFiles.add(fp);
    const sf = ws.sourceFiles.get(fp);
    if (sf === undefined) continue;
    const sum = summarizeGlueSourceFile(sf);
    summaryByFile.set(fp, sum);
    for (const v of sum.valueImports) allValueImports.add(v);
    for (const t of sum.typeImports) allTypeImports.add(t);
    for (const r of sum.runtimeRefs) allRuntimeRefs.add(r);
    for (const tr of sum.exportedSigTypeRefs) allExportedSigTypes.add(tr);
    for (const e of sum.exportedNames) allExports.add(e);
    for (const fn of sum.exportedCallableNames) allExportedCallables.add(fn);
    for (const [exp, orig] of sum.reexportedNames) pendingReexports.push({ exportedName: exp, origName: orig });
    if (sum.hasExportedFactoryOrImpl) anyExportedImpl = true;
    for (const stmt of sf.statements) {
      if (ts.isExportDeclaration(stmt) && !stmt.isTypeOnly && stmt.moduleSpecifier !== undefined && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const res = ws.resolveModule(fp, stmt.moduleSpecifier.text);
        if (res !== null && !seenFiles.has(res)) queue.push(res);
      }
    }
  }
  for (const r of pendingReexports) {
    if (allExportedCallables.has(r.origName)) allExportedCallables.add(r.exportedName);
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
      if (!ts.isExportDeclaration(stmt) || stmt.isTypeOnly || stmt.moduleSpecifier === undefined || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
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
      const runtimeMatch = [...allValueImports].some(s => storeSym(s) && allRuntimeRefs.has(s));
      const sigTypeMatch = [...allTypeImports].some(s => storeSym(s) && allExportedSigTypes.has(s));
      if ((runtimeMatch || sigTypeMatch) && anyExportedImpl) {
        return { resolved: role, symbol: 'store_factory', evidence: 'ev_resolved_contract_and_export' };
      }
      if ([...allTypeImports, ...allValueImports].some(storeSym)) {
        return {
          resolved: emptyResolved,
          symbol: 'store_factory',
          evidence: 'ev_unused_type_import',
          detail: 'store contract imported without runtime usage or exported factory typing',
        };
      }
      return {
        resolved: emptyResolved,
        symbol: 'store_factory',
        evidence: 'ev_none',
        detail: 'no generated store contract reference and factory export',
      };
    },
    bound_export: () => {
      const areaEnv = ctx.program.areas.get(entry.area);
      const boundClauses = (areaEnv?.header.clauses ?? []).filter(
        (c): c is Extract<typeof c, { kind: 'binds_fn' }> => c.kind === 'binds_fn' && clauseMatchesTarget(c.forTarget?.name, 'typescript'),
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
          ws.resolveModule(areaEnv!.file, bc.endpoint.module.value) ??
          toPosixPath(bc.endpoint.module.value).replace(/^(?:\.\/)+/, '');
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
      const matchesTarget = (s: string): boolean => exactGlueTargetSymbolMatches(s, role.target, 'port');
      const runtimeMatch = [...allValueImports].some(s => matchesTarget(s) && allRuntimeRefs.has(s));
      const sigTypeMatch = [...allTypeImports].some(s => matchesTarget(s) && allExportedSigTypes.has(s));
      if ((runtimeMatch || sigTypeMatch) && anyExportedImpl) {
        return { resolved: { kind: 'role_port', target: role.target }, symbol: 'provider_export', evidence: 'ev_resolved_contract_and_export' };
      }
      if ([...allTypeImports, ...allValueImports].some(matchesTarget)) {
        return {
          resolved: { kind: 'role_port', target: null },
          symbol: 'provider_export',
          evidence: 'ev_unused_type_import',
          detail: `port(${role.target}) imported without runtime usage or exported provider typing`,
        };
      }
      return {
        resolved: { kind: 'role_port', target: null },
        symbol: 'provider_export',
        evidence: 'ev_none',
        detail: `no provider export referencing port "${role.target}"`,
      };
    },
    route_contract: () => {
      const schemaSym = (s: string): boolean => /(?:WireSchema|Schema|Codec|Contract)$/i.test(s);
      const runtimeUsed = [...allValueImports].some(s => schemaSym(s) && allRuntimeRefs.has(s));
      if (runtimeUsed) return { resolved: role, symbol: 'route_contract', evidence: 'ev_resolved_contract_and_export' };
      if ([...allTypeImports].some(schemaSym)) {
        return {
          resolved: emptyResolved,
          symbol: 'route_contract',
          evidence: 'ev_unused_type_import',
          detail: 'schema imported as type-only, not validated at runtime',
        };
      }
      return {
        resolved: emptyResolved,
        symbol: 'route_contract',
        evidence: 'ev_none',
        detail: 'no generated wire schema or app contract consumed in runtime position',
      };
    },
    bridge_codec: () => {
      const ffiSym = (s: string): boolean => /(?:Codec|Envelope|Bridge|decode|encode)/i.test(s);
      const hasContract = [...allValueImports].some(s => ffiSym(s) && allRuntimeRefs.has(s));
      if (hasContract && anyExportedImpl) {
        return { resolved: role, symbol: 'bridge_codec', evidence: 'ev_resolved_contract_and_export' };
      }
      if ([...allTypeImports].some(ffiSym) && !hasContract) {
        return {
          resolved: emptyResolved,
          symbol: 'bridge_codec',
          evidence: 'ev_unused_type_import',
          detail: 'envelope codec only imported as type',
        };
      }
      return {
        resolved: emptyResolved,
        symbol: 'bridge_codec',
        evidence: 'ev_none',
        detail: 'no generated envelope codec reference and bridge export',
      };
    },
    typed_driver: () => {
      const tgt = glueTargetTailName(role.target);
      const driverOrMachine = (s: string): boolean =>
        !hasPropsOnly(s) &&
        (tgt.length > 0 ? exactGlueTargetSymbolMatches(s, role.target, 'component') : /(?:Machine|Driver|create.*Controller)/i.test(s));
      const propsOnly =
        [...allTypeImports, ...allValueImports].some(s => hasPropsOnly(s) && (tgt.length === 0 || s === `${tgt}Props`)) &&
        ![...allValueImports, ...allTypeImports].some(driverOrMachine);
      if (propsOnly) {
        return {
          resolved: { kind: 'role_component', target: null },
          symbol: 'typed_driver',
          evidence: 'ev_props_only_import',
          detail: `only props type imported for component(${role.target})`,
        };
      }
      const hasRuntimeDriver = [...allValueImports].some(s => driverOrMachine(s) && allRuntimeRefs.has(s));
      if (hasRuntimeDriver) {
        return {
          resolved: { kind: 'role_component', target: role.target },
          symbol: 'typed_driver',
          evidence: 'ev_resolved_contract_and_export',
        };
      }
      if ([...allTypeImports].some(driverOrMachine)) {
        return {
          resolved: { kind: 'role_component', target: null },
          symbol: 'typed_driver',
          evidence: 'ev_unused_type_import',
          detail: `unused type-only import for component(${role.target})`,
        };
      }
      return {
        resolved: { kind: 'role_component', target: null },
        symbol: 'typed_driver',
        evidence: 'ev_none',
        detail: `no machine/driver reference for component(${role.target})`,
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
): void {
  const testPatterns = ctx.config.hygiene.test_patterns;
  const allNonTestTs = [...ws.sourceFiles.keys()].filter(fp => !isTestFile(fp, testPatterns));

  for (const entry of glueIndex.entries) {
    if (!entry.isGlue) continue;
    const entryFiles = allNonTestTs.filter(fp =>
      matchGlueOwnershipForPath(glueIndex, fp).glueEntries.some(e => e.area === entry.area && e.normalizedPath === entry.normalizedPath),
    );
    for (const role of entry.roles) {
      if (entryFiles.length === 0) {
        const res = evaluateGlueRoleEvidence({
          entry,
          declared: role,
          resolved: { kind: role.kind, target: null },
          symbol: requiredExport(role.kind),
          evidence: 'ev_none',
          analysisSupported: true,
          detail: `no non-test TypeScript files found under glue path "${entry.rawPath}"`,
        });
        if (res.diagnostic !== null) {
          addDiagWithDedup(seen, diags, res.diagnostic.code, res.diagnostic.file, res.diagnostic.span, res.diagnostic.message, res.diagnostic.area);
        }
        continue;
      }
      const obs = classifyRoleInFiles(ctx, ws, entry, role, entryFiles);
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
        addDiagWithDedup(seen, diags, res.diagnostic.code, res.diagnostic.file, res.diagnostic.span, res.diagnostic.message, res.diagnostic.area);
      }
    }
  }
}

export { buildGlueOwnershipIndex, formatCanonicalGlueRole };
