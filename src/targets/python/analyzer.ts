import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { findMultiCreateAction } from '../../core/adapter-step.ts';
import {
  extractRawCodecOpts,
  mergeCodecOptions,
  parseAstCodecOpts,
  resolveWireMemberName,
  type CodecOptions,
} from '../../core/config-codec.ts';
import { makeDiagnostic, makeSpan, type Diagnostic, type DiagnosticCode, type Severity } from '../../core/diagnostics.ts';
import { flattenGeneratedLock, GENERATED_LOCK_REL_PATH, parseGeneratedLock } from '../../core/generated-lock.ts';
import { collectBoundAdapterCandidatePaths } from '../../core/hygiene-canon.ts';
import { attachCloneMembers } from '../../core/hygiene-ratchet.ts';
import { getOrLowerArea } from '../../core/ir/lower.ts';
import type { IrExpr } from '../../core/ir/types.ts';
import { visitIrExpr } from '../../core/ir/visit.ts';
import { normalizeOwnedPattern, ownedPathSpecificity, toPosixPath } from '../../core/paths.ts';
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
import { PY_AST_SURFACE_SCRIPT } from './py-ast-surface.ts';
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

function schemaExpectedNames(semType: ReturnType<typeof unwrapType>): readonly string[] {
  if (semType.kind === 'enum' || semType.kind === 'lattice' || semType.kind === 'subset') return semType.members;
  if (semType.kind === 'record') return [...semType.fields.keys()];
  if (semType.kind === 'union') return [...semType.variants.keys()];
  return [];
}

/**
 * Analyzes Python workspace boundaries, cross-area imports (`E504`), `only_in` (`E512`),
 * `siblings_isolated` (`E511`), `banned_calls` (`E513`), foreign enum branching (`E505`),
 * and `binds` endpoint contracts (`E501`, `E502`, `E510`).
 */
export function analyzePythonBoundaries(ctx: TargetAnalysisContext): readonly Diagnostic[] {
  const manifestCodec: CodecOptions = ctx.config.codec;
  const areas = ctx.program.areaOrder.map(area => {
    const areaCodec = parseAstCodecOpts(extractRawCodecOpts(area.header.clauses.find(c => c.kind === 'codec')));
    const irArea = getOrLowerArea(area, ctx.program);
    const hasMultiCreate = findMultiCreateAction(area, ctx.program) !== null;
    const ownsCodePatterns: string[] = [];
    const importsCodeAreas: string[] = [];
    const bindsSchemas: Record<string, unknown>[] = [];
    const bindsFns: Record<string, unknown>[] = [];
    const bindsAdapters: Record<string, unknown>[] = [];

    for (const clause of area.header.clauses) {
      if (clause.kind === 'owns_code') {
        for (const p of clause.paths) ownsCodePatterns.push(p.value);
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
          expectedNames: unwrapped !== undefined ? schemaExpectedNames(unwrapped) : [],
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
        noCycles: ctx.config.boundaries.no_cycles === true,
        noCyclesRule: ctx.config.boundaries.no_cycles_rule ?? null,
        barrel: ctx.config.boundaries.barrel ?? null,
        barrelRules: ctx.config.boundaries.barrel_rules ?? [],
        enumBranchAllow: ctx.config.boundaries.enum_branch_allow ?? [],
        allowImports: ctx.config.boundaries.allow_imports ?? [],
        testPatterns: ctx.config.hygiene.test_patterns,
      },
      codec: ctx.config.codec,
      skipImportBoundaries: ctx.skipImportBoundaries === true,
    },
    pyBin,
  );
  return out.diagnostics.map(toDiagnostic);
}

/** Checks Python `[hygiene]` line budgets (`W514`) and AST skeleton clones (`W515`). */
export function analyzePythonHygiene(ctx: TargetAnalysisContext): readonly Diagnostic[] {
  const { max_code_lines, max_test_lines, max_adapter_lines, test_patterns, min_clone_nodes, near_clone_pct, clone_allowlist } =
    ctx.config.hygiene;
  const adapterFiles = [...collectBoundAdapterCandidatePaths(ctx.program, true)];
  let filteredFiles = ctx.files;
  const lockPath = ctx.workspaceRoot.trim().length > 0 ? join(ctx.workspaceRoot, GENERATED_LOCK_REL_PATH) : '';
  if (lockPath.length > 0 && existsSync(lockPath)) {
    const parsed = parseGeneratedLock(readFileSync(lockPath, 'utf8'));
    if (parsed !== null) {
      const lockMap = flattenGeneratedLock(parsed);
      filteredFiles = ctx.files.filter(f => {
        const expected = lockMap.get(toPosixPath(f.path));
        if (expected === undefined) return true;
        return createHash('sha256').update(f.content.replaceAll('\r\n', '\n'), 'utf8').digest('hex') !== expected;
      });
    }
  }
  const pyBin = resolvePythonTargetConfig(ctx.config).python;
  const out = execPy<Record<string, unknown>, { readonly diagnostics: readonly PyDiag[] }>(
    ctx.workspaceRoot,
    PY_AST_SURFACE_SCRIPT,
    {
      mode: 'hygiene_and_reuse',
      runLineBudgets: max_code_lines !== undefined || max_test_lines !== undefined || max_adapter_lines !== undefined,
      runReuse: false,
      files: mapFiles(filteredFiles),
      changedFiles: [],
      maxCodeLines: max_code_lines ?? null,
      maxTestLines: max_test_lines ?? null,
      maxAdapterLines: max_adapter_lines ?? null,
      adapterFiles,
      testPatterns: test_patterns,
      genDir: ctx.config.project.gen_dir,
      minCloneNodes: min_clone_nodes ?? null,
      nearCloneThreshold: near_clone_pct !== undefined ? near_clone_pct / 100 : null,
      cloneAllowlist: clone_allowlist ?? [],
      forbidReimplementation: false,
      mustReuseRefs: [],
      domainTypeNames: [],
    },
    pyBin,
  );
  return out.diagnostics.map(toDiagnostic);
}

/** Computes newly added Python exports, classes, DB tables, and patch warnings for `canon diff`. */
export function analyzePythonCodeSurface(ctx: TargetCodeSurfaceContext): CodeSurfaceDelta {
  const pyBin = resolvePythonTargetConfig(ctx.config).python;
  return execPy<Record<string, unknown>, CodeSurfaceDelta>(
    '.',
    PY_AST_SURFACE_SCRIPT,
    {
      mode: 'code_surface',
      changedFiles: mapChanged(ctx.changedFiles),
      workspaceFiles: mapFiles(ctx.workspaceFiles ?? []),
      testPatterns: ctx.config.hygiene.test_patterns,
      genDir: ctx.config.project.gen_dir,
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
      files: mapFiles(ctx.files),
      changedFiles: mapChanged(ctx.changedFiles),
      maxCodeLines: null,
      maxTestLines: null,
      maxAdapterLines: null,
      adapterFiles,
      testPatterns: ctx.config.hygiene.test_patterns,
      genDir: ctx.config.project.gen_dir,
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
