import { createHash } from 'node:crypto';
import { findMultiCreateAction } from '../../core/adapter-step.ts';
import { collectCodegenOutputDirs } from '../../core/config-codegen.ts';
import {
  extractRawCodecOpts,
  mergeCodecOptions,
  parseAstCodecOpts,
  resolveWireMemberName,
  schemaExpectedMemberNames,
  type CodecOptions,
} from '../../core/config-codec.ts';
import { makeDiagnostic, makeSpan, type Diagnostic, type DiagnosticCode, type Severity } from '../../core/diagnostics.ts';
import {
  collectBarrelRuleDirs,
  evaluateGraphViolation,
  resolveAllowImportRules,
  resolveForbidImportRules,
} from '../../core/config-boundaries-ergonomics.ts';
import { buildGlueOwnershipIndex } from '../../core/glue/ownership-index.ts';
import {
  collectActiveForbidPackages,
  evaluateTargetGlueBoundaries,
  parsePythonImportedPackages,
  type TargetGlueFileImports,
} from '../../core/glue/role-checks.ts';
import { collectBoundAdapterCandidatePaths } from '../../core/hygiene-canon.ts';
import { runTargetHygienePipeline } from '../../core/hygiene-pipeline.ts';
import { isExternalArea } from '../../core/env.ts';
import { loadWorkspaceGeneratedLockMap } from '../shared-lock.ts';
import { attachCloneMembers } from '../../core/hygiene-ratchet.ts';
import { getOrLowerArea } from '../../core/ir/lower.ts';
import type { IrExpr } from '../../core/ir/types.ts';
import { visitIrExpr } from '../../core/ir/visit.ts';
import {
  isConventionalGeneratedFilePath,
  matchesFolderPrefix,
  matchesGlobPattern,
  normalizeOwnedPattern,
  ownedPathSpecificity,
  toPosixPath,
} from '../../core/paths.ts';
import {
  clauseMatchesTarget,
  type ChangedSourceFile,
  type CodeSurfaceDelta,
  type SourceFileInput,
  type TargetAnalysisContext,
  type TargetCodeSurfaceContext,
  type TargetReuseContext,
  type TargetReuseResult,
  type TargetReuseSuggestion,
} from '../../core/target.ts';
import { unwrapType } from '../../core/types.ts';
import { PY_AST_BOUNDARIES_SCRIPT } from './py-ast-boundaries.ts';
import { extractPythonPipelineHygiene } from './py-ast-pipeline.ts';
import { PY_AST_SURFACE_SCRIPT } from './py-ast-surface.ts';
import { analyzePythonCodeHygiene } from './py-code-hygiene.ts';
import { analyzePythonContractHygiene } from './py-contract-hygiene.ts';
import { resolvePythonTargetConfig, runPythonJson } from './py-exec.ts';

interface PyDiag {
  readonly code: DiagnosticCode;
  readonly severity: Severity;
  readonly area?: string;
  readonly file: string;
  readonly line: number;
  readonly col: number;
  readonly endLine: number;
  readonly endCol: number;
  readonly message: string;
  readonly hint?: string;
  readonly cloneMembers?: readonly string[];
}

function toDiagnostic(d: PyDiag): Diagnostic {
  const diag = makeDiagnostic(
    d.code,
    d.file,
    makeSpan({ line: d.line, col: d.col, offset: 0 }, { line: d.endLine, col: d.endCol, offset: 0 }),
    d.message,
    { severity: d.severity, ...(d.area !== undefined ? { area: d.area } : {}), ...(d.hint !== undefined ? { hint: d.hint } : {}) },
  );
  return d.cloneMembers !== undefined ? attachCloneMembers(diag, d.cloneMembers) : diag;
}

function usesTemporalOrState(expr: IrExpr | undefined): boolean {
  if (expr === undefined) return false;
  let found = false;
  visitIrExpr(expr, node => {
    const bName =
      node.kind === 'builtin' ? node.name : node.kind === 'call' && node.target.kind === 'builtin' ? node.target.name : undefined;
    if (node.kind === 'unchanged_all' || bName === 'next' || bName === 'at' || bName === 'unchanged') {
      found = true;
      return false;
    }
  });
  return found;
}

function execPy<TReq, TRes>(workspaceRoot: string, script: string, payload: TReq, configuredPython?: string): TRes {
  const res = runPythonJson<TReq, TRes>(workspaceRoot, script, payload, 120_000, configuredPython);
  if (!res.ok) throw new Error(`Python AST analysis failed: ${res.error}`);
  return res.data;
}

const mapFiles = (files: readonly SourceFileInput[]) => files.map(f => ({ path: toPosixPath(f.path), content: f.content }));
const mapChanged = (changed: readonly ChangedSourceFile[]) =>
  changed.map(cf => ({
    path: toPosixPath(cf.path),
    ...(cf.baseContent !== undefined ? { baseContent: cf.baseContent } : {}),
    ...(cf.headContent !== undefined ? { headContent: cf.headContent } : {}),
  }));
const sortPatterns = (patterns: readonly string[]) =>
  [...patterns].map(p => normalizeOwnedPattern(p)).sort((a, b) => ownedPathSpecificity(b) - ownedPathSpecificity(a));

function schemaRefinedFields(semType: ReturnType<typeof unwrapType>): readonly string[] {
  if (semType.kind !== 'record') return [];
  return [...semType.fields.entries()].filter(([, ft]) => ft.kind === 'refined' || ft.kind === 'refined_alias').map(([fn]) => fn);
}

function isGeneratedExempt(
  path: string,
  content: string | undefined,
  genDirs: readonly string[],
  lockMap: ReadonlyMap<string, string> | null,
): boolean {
  const norm = toPosixPath(path);
  if (isConventionalGeneratedFilePath(norm)) return true;
  if (genDirs.some(dir => matchesFolderPrefix(norm, dir))) return true;
  if (lockMap === null || content === undefined) return false;
  const expected = lockMap.get(norm);
  if (expected === undefined) return false;
  return createHash('sha256').update(content.replaceAll('\r\n', '\n'), 'utf8').digest('hex') === expected;
}

/**
 * Analyzes Python workspace boundaries, cross-area imports (`E504`), `only_in` (`E512`),
 * `siblings_isolated` (`E511`), `banned_calls` (`E513`), foreign enum branching (`E505`),
 * and `binds` endpoint contracts (`E501`, `E502`, `E510`).
 */
export function analyzePythonBoundaries(ctx: TargetAnalysisContext): readonly Diagnostic[] {
  const manifestCodec: CodecOptions = ctx.config.codec;
  const areas = ctx.program.areaOrder
    .filter(a => !isExternalArea(a))
    .map(area => {
      const areaCodec = parseAstCodecOpts(extractRawCodecOpts(area.header.clauses.find(c => c.kind === 'codec')));
      const irArea = getOrLowerArea(area, ctx.program);
      const hasMultiCreate = findMultiCreateAction(area, ctx.program) !== null;
      const ownsCodePatterns: string[] = [];
      const ownsGluePatterns: string[] = [];
      const importsCodeAreas: string[] = [];
      const bindsSchemas: Record<string, unknown>[] = [];
      const bindsFns: Record<string, unknown>[] = [];
      const bindsAdapters: Record<string, unknown>[] = [];

      for (const clause of area.header.clauses) {
        if (clause.kind === 'owns_code') {
          for (const p of clause.paths) ownsCodePatterns.push(p.value);
        } else if (clause.kind === 'owns_glue') {
          for (const p of clause.paths) ownsGluePatterns.push(p.value);
        } else if (clause.kind === 'imports_code') {
          for (const a of clause.areas) importsCodeAreas.push(a.name);
        } else if (clause.kind === 'binds_schema') {
          if (!clauseMatchesTarget(clause.forTarget?.name, 'python')) continue;
          const entry = area.types.get(clause.target.name.name);
          const unwrapped = entry !== undefined ? unwrapType(entry.semType) : undefined;
          const merged = mergeCodecOptions(manifestCodec, areaCodec, parseAstCodecOpts(extractRawCodecOpts(clause)));
          bindsSchemas.push({
            name: clause.target.name.name,
            modulePath: clause.endpoint.module.value,
            exportName: clause.endpoint.exportName.name,
            kind: unwrapped?.kind ?? 'unknown',
            expectedNames: unwrapped !== undefined ? schemaExpectedMemberNames(unwrapped) : [],
            isRefined: entry !== undefined && (entry.semType.kind === 'refined' || entry.semType.kind === 'refined_alias'),
            refinedFields: unwrapped !== undefined ? schemaRefinedFields(unwrapped) : [],
            codecFieldCase: merged.field_case ?? 'preserve',
            codecVariants: merged.enum_variants ?? {},
            codecRename: merged.fields ?? {},
            line: clause.span.start.line,
            col: clause.span.start.col,
          });
        } else if (clause.kind === 'binds_fn') {
          if (!clauseMatchesTarget(clause.forTarget?.name, 'python')) continue;
          const callable = area.callables.get(clause.name.name);
          const paramCount = callable !== undefined && 'params' in callable ? callable.params.length : (clause.sig?.params.length ?? 0);
          bindsFns.push({
            name: clause.name.name,
            modulePath: clause.endpoint.module.value,
            exportName: clause.endpoint.exportName.name,
            paramCount,
            line: clause.span.start.line,
            col: clause.span.start.col,
          });
        } else if (clause.kind === 'binds_adapter') {
          if (!clauseMatchesTarget(clause.forTarget?.name, 'python')) continue;
          const anyLaws = irArea.laws.filter(l => l.mode === 'any' && l.adapters.includes(clause.name.name));
          bindsAdapters.push({
            name: clause.name.name,
            modulePath: clause.endpoint.module.value,
            exportName: clause.endpoint.exportName.name,
            needsProject:
              hasMultiCreate || anyLaws.some(l => !l.hasStepQuantifier || usesTemporalOrState(l.where) || usesTemporalOrState(l.body)),
            needsHydrate: anyLaws.length > 0,
            line: clause.span.start.line,
            col: clause.span.start.col,
          });
        }
      }

      const ownsEnums: { readonly name: string; readonly members: readonly string[] }[] = [];
      for (const enumName of area.ownsEnums) {
        const t = area.types.get(enumName);
        if (t !== undefined && t.semType.kind === 'enum') {
          const sc = area.header.clauses.find(
            c => c.kind === 'binds_schema' && c.target.name.name === enumName && clauseMatchesTarget(c.forTarget?.name, 'python'),
          );
          const merged = mergeCodecOptions(manifestCodec, areaCodec, parseAstCodecOpts(extractRawCodecOpts(sc)));
          ownsEnums.push({ name: enumName, members: t.semType.members.map(m => resolveWireMemberName(m, merged)) });
        }
      }
      const sortedPatterns = sortPatterns([...ownsCodePatterns, ...(ctx.config.code_areas[area.areaName] ?? [])]);
      return {
        areaName: area.areaName,
        file: toPosixPath(area.file),
        ownsCodePatterns: sortedPatterns,
        ownsGluePatterns: sortPatterns(ownsGluePatterns),
        ownsEnums,
        importsAreas: area.importsOnly !== null ? [...area.importsOnly] : [],
        importsCodeAreas,
        codeFolders: sortedPatterns,
        bindsSchemas,
        bindsFns,
        bindsAdapters,
      };
    });

  const codeAreas: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(ctx.config.code_areas)) codeAreas[k] = sortPatterns(v);

  const genDirs = collectCodegenOutputDirs(ctx.config, ctx.program);
  const lockMap = (ctx.config.boundaries.require_owned?.length ?? 0) > 0 ? loadWorkspaceGeneratedLockMap(ctx.workspaceRoot) : null;
  const exemptGenFiles =
    (ctx.config.boundaries.require_owned?.length ?? 0) > 0
      ? ctx.files.filter(f => isGeneratedExempt(f.path, f.content, genDirs, lockMap)).map(f => toPosixPath(f.path))
      : [];

  const pyBin = resolvePythonTargetConfig(ctx.config).python;
  const out = execPy<Record<string, unknown>, { readonly diagnostics: readonly PyDiag[] }>(
    ctx.workspaceRoot,
    PY_AST_BOUNDARIES_SCRIPT,
    {
      workspaceRoot: ctx.workspaceRoot,
      files: mapFiles(ctx.files),
      areas,
      codeAreas,
      boundaries: {
        siblingsIsolated: ctx.config.boundaries.siblings_isolated,
        onlyIn: ctx.config.boundaries.only_in,
        bannedCalls: ctx.config.boundaries.banned_calls,
        sharedAreas: ctx.config.boundaries.shared_areas ?? [],
        requireOwned: ctx.config.boundaries.require_owned ?? [],
        testLocationStrict: ctx.config.boundaries.test_location_strict === true,
        forbidImports: resolveForbidImportRules(
          ctx.config.boundaries.forbid_imports,
          ctx.program,
          ctx.config,
          ctx.config.codegen.python?.areas,
        ),
        exemptGenFiles,
        noCycles: ctx.config.boundaries.no_cycles === true,
        noCyclesRule: ctx.config.boundaries.no_cycles_rule ?? null,
        barrel: ctx.config.boundaries.barrel ?? null,
        barrelRules: (
          ctx.config.boundaries.barrel_rules ??
          (ctx.config.boundaries.barrel !== undefined ? [{ file: ctx.config.boundaries.barrel, folders: [], except: [] }] : [])
        ).map(rule => ({
          ...rule,
          resolvedDirs: [
            ...collectBarrelRuleDirs(
              ctx.files.map(f => f.path),
              rule,
            ),
          ],
        })),
        enumBranchAllow: ctx.config.boundaries.enum_branch_allow ?? [],
        allowImports: resolveAllowImportRules(
          ctx.config.boundaries.allow_imports,
          ctx.program,
          ctx.config,
          ctx.config.codegen.python?.areas,
        ),
        testPatterns: ctx.config.hygiene.test_patterns,
      },
      codec: ctx.config.codec,
      skipImportBoundaries: ctx.skipImportBoundaries === true,
    },
    pyBin,
  );
  const pyDiags = out.diagnostics.map(toDiagnostic);
  if (ctx.skipImportBoundaries !== true) {
    const resolvedForbid = resolveForbidImportRules(
      ctx.config.boundaries.forbid_imports,
      ctx.program,
      ctx.config,
      ctx.config.codegen.python?.areas,
    );
    const graphs = ctx.config.boundaries.graphs ?? [];
    const glueIndex = buildGlueOwnershipIndex(ctx.program, ctx.config);
    const pyFiles: TargetGlueFileImports[] = [];
    const pyPaths: string[] = [];
    const pyPathSet = new Set(ctx.files.map(f => toPosixPath(f.path)));
    for (const file of ctx.files) {
      const normPath = toPosixPath(file.path);
      if (!normPath.endsWith('.py')) continue;
      pyPaths.push(file.path);
      if (ctx.config.hygiene.test_patterns.some(tp => matchesGlobPattern(normPath, tp))) continue;
      const bannedPackages = collectActiveForbidPackages(resolvedForbid, normPath);
      const imports = parsePythonImportedPackages(file.content);
      if (graphs.length > 0) {
        const importerDir = normPath.includes('/') ? normPath.slice(0, normPath.lastIndexOf('/')) : '';
        for (const imp of imports) {
          const modPath = imp.specifier.replace(/\./g, '/');
          const candidates = [
            `${modPath}.py`,
            `${modPath}/__init__.py`,
            `${importerDir}/${modPath}.py`,
            `${importerDir}/${modPath}/__init__.py`,
          ];
          const targetPath = candidates.find(c => pyPathSet.has(c.replace(/^\/+/, '')));
          if (targetPath !== undefined) {
            const gViolation = evaluateGraphViolation(normPath, targetPath.replace(/^\/+/, ''), graphs);
            if (gViolation !== null) {
              pyDiags.push(
                makeDiagnostic(
                  'E522',
                  normPath,
                  imp.span,
                  `Graph boundary violation under "${gViolation.root}": "${gViolation.fromNode}" cannot import "${gViolation.toNode}" (allowed: [${gViolation.allowed.join(', ')}]).`,
                ),
              );
            }
          }
        }
      }
      pyFiles.push({ filePath: normPath, imports, bannedPackages });
    }
    pyDiags.push(
      ...evaluateTargetGlueBoundaries({
        glueRoles: ctx.config.boundaries.glue_roles,
        glueIndex,
        files: pyFiles,
        allTargetFilePaths: pyPaths,
      }),
    );
  }
  return pyDiags;
}

/** Checks Python `[hygiene]` line budgets (`W514`), AST/pipeline clones (`W515`), contract hygiene (`W518`/`E518`/`W525`/`W526`), and semantic code hygiene (`W534`–`W537`). */
export function analyzePythonHygiene(ctx: TargetAnalysisContext): readonly Diagnostic[] {
  const lockMap = ctx.workspaceRoot !== undefined ? loadWorkspaceGeneratedLockMap(ctx.workspaceRoot) : null;
  const pyBin = resolvePythonTargetConfig(ctx.config).python;
  return runTargetHygienePipeline(ctx, {
    targetId: 'python',
    lockMap,
    minSizeRatio: 0.75,
    isExempt: (normPath, content, _ctx, genDirs) => isGeneratedExempt(normPath, content, genDirs, lockMap),
    isCodeFile: normPath => normPath.endsWith('.py'),
    extract: (codeFiles, floorMinNodes) => extractPythonPipelineHygiene(ctx.workspaceRoot, codeFiles, floorMinNodes, pyBin),
    analyzeTail: (tailCtx, files) => {
      const inputs = files.map(f => ({ path: f.path, content: f.content }));
      return [...analyzePythonContractHygiene(tailCtx, inputs), ...analyzePythonCodeHygiene(tailCtx, inputs)];
    },
  });
}

/** Computes newly added Python exports, classes, DB tables, and patch warnings for `canon diff`. */
export function analyzePythonCodeSurface(ctx: TargetCodeSurfaceContext): CodeSurfaceDelta {
  const genDirs = collectCodegenOutputDirs(ctx.config, ctx.program);
  const lockMap = ctx.workspaceRoot !== undefined ? loadWorkspaceGeneratedLockMap(ctx.workspaceRoot) : null;
  const filteredChanged = ctx.changedFiles.filter(cf => !isGeneratedExempt(cf.path, cf.headContent, genDirs, lockMap));
  const filteredWorkspace = (ctx.workspaceFiles ?? []).filter(f => !isGeneratedExempt(f.path, f.content, genDirs, lockMap));
  const pyBin = resolvePythonTargetConfig(ctx.config).python;
  return execPy<Record<string, unknown>, CodeSurfaceDelta>(
    ctx.workspaceRoot ?? '.',
    PY_AST_SURFACE_SCRIPT,
    {
      mode: 'code_surface',
      changedFiles: mapChanged(filteredChanged),
      workspaceFiles: mapFiles(filteredWorkspace),
      testPatterns: ctx.config.hygiene.test_patterns,
      genDir: ctx.config.project.gen_dir,
      genDirs,
      minCloneNodes: ctx.config.hygiene.min_clone_nodes ?? null,
      cloneAllowlist: ctx.config.hygiene.clone_allowlist ?? [],
    },
    pyBin,
  );
}

/** Performs Python reuse discovery, `must_reuse` checks, and duplicate detection (`W515`/`E709`). */
export function analyzePythonReuse(ctx: TargetReuseContext): TargetReuseResult {
  const mustReuseRefs = ctx.mustReuseRefs.map(ref => {
    const clause = ctx.program.areas
      .get(ref.area)
      ?.header.clauses.find(c => c.kind === 'binds_fn' && c.name.name === ref.symbol && clauseMatchesTarget(c.forTarget?.name, 'python'));
    return {
      area: ref.area,
      symbol: ref.symbol,
      ...(clause !== undefined && clause.kind === 'binds_fn'
        ? { modulePath: clause.endpoint.module.value, exportName: clause.endpoint.exportName.name }
        : {}),
    };
  });
  const adapterFiles = [...collectBoundAdapterCandidatePaths(ctx.program, true)];
  const genDirs = collectCodegenOutputDirs(ctx.config, ctx.program);
  const lockMap = ctx.workspaceRoot !== undefined ? loadWorkspaceGeneratedLockMap(ctx.workspaceRoot) : null;
  const filteredFiles = ctx.files.filter(f => !isGeneratedExempt(f.path, f.content, genDirs, lockMap));
  const filteredChanged = ctx.changedFiles.filter(cf => !isGeneratedExempt(cf.path, cf.headContent, genDirs, lockMap));
  const pyBin = resolvePythonTargetConfig(ctx.config).python;
  const out = execPy<
    Record<string, unknown>,
    {
      readonly diagnostics: readonly PyDiag[];
      readonly satisfiedMustReuseKeys: readonly string[];
      readonly suggestions: readonly TargetReuseSuggestion[];
    }
  >(
    ctx.workspaceRoot,
    PY_AST_SURFACE_SCRIPT,
    {
      mode: 'hygiene_and_reuse',
      runLineBudgets: false,
      runReuse: true,
      files: mapFiles(filteredFiles),
      changedFiles: mapChanged(filteredChanged),
      maxCodeLines: null,
      maxTestLines: null,
      maxAdapterLines: null,
      adapterFiles,
      testPatterns: ctx.config.hygiene.test_patterns,
      genDir: ctx.config.project.gen_dir,
      genDirs,
      minCloneNodes: ctx.config.hygiene.min_clone_nodes ?? 20,
      cloneAllowlist: ctx.config.hygiene.clone_allowlist ?? [],
      forbidReimplementation: ctx.forbidReimplementation,
      mustReuseRefs,
      domainTypeNames: ctx.domainTypeNames,
    },
    pyBin,
  );
  return {
    diagnostics: out.diagnostics.map(toDiagnostic),
    satisfiedMustReuseKeys: out.satisfiedMustReuseKeys,
    suggestions: out.suggestions,
  };
}
