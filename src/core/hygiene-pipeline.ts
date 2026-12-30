/**
 * Unified pure target hygiene runner shared across TS, Python, and Rust targets:
 * 1. `W514` progressive file line-budget checks (`Adapter` / `Test` / `Source`).
 * 2. `W515` progressive function-level exact/near AST clone checks.
 * 3. `W515` Type-3 / pipeline clone checks (`scanPipelineClones`).
 * 4. Optional target-specific tail checks (`analyzeTail`).
 *
 * Pure module (zero `node:` / `bun:` / `typescript` imports).
 */

import { scanClonesProgressive, selectProgressiveBand, type CloneCandidateSkeleton } from './clone-groups.ts';
import {
  canonicalFuncPairKey,
  emitCloneScanDiagnostics,
  scanPipelineClones,
  type PipelineFunctionProfile,
  type SubBlockCloneSkeleton,
} from './clone-pipeline.ts';
import { collectCodegenOutputDirs } from './config-codegen.ts';
import {
  resolveDefaultCloneFloor,
  resolveDefaultNearClonePct,
  resolvePipelineClonesMode,
  shouldUseProgressiveBands,
} from './config-hygiene.ts';
import { makeDiagnostic, makeSpan, type Diagnostic } from './diagnostics.ts';
import { mapFileToOwnsCodeAreas } from './coverage-summary.ts';
import { buildGlueOwnershipIndex, matchGlueOwnershipForPath } from './glue/ownership-index.ts';
import { hasExplicitGlueBudgetOverride } from './glue/role-budgets.ts';
import { estimateGlueBranchDepth, evaluateGlueBudgetDiagnostic } from './glue/role-checks.ts';
import { appendTsJsSourceAliases, collectBoundAdapterCandidatePaths, countLines } from './hygiene-canon.ts';
import { matchesGlobPattern, toPosixPath } from './paths.ts';
import type { TargetAnalysisContext } from './target.ts';

export interface TargetHygieneFileView {
  readonly path: string;
  readonly normPath: string;
  readonly content: string;
  readonly lines: number;
}

export interface TargetHygieneExtractResult<TSkel extends CloneCandidateSkeleton = CloneCandidateSkeleton> {
  readonly skeletons: readonly TSkel[];
  readonly subBlocks: readonly SubBlockCloneSkeleton[];
  readonly pipelineProfiles: readonly PipelineFunctionProfile[];
}

export interface TargetHygieneExtractor<
  TParsed extends TargetHygieneFileView = TargetHygieneFileView,
  TSkel extends CloneCandidateSkeleton = CloneCandidateSkeleton,
> {
  readonly targetId: 'typescript' | 'javascript' | 'python' | 'rust';
  readonly lockMap?: ReadonlyMap<string, string> | null;
  readonly minSizeRatio?: number;
  readonly fileKindLabels?: { readonly adapter: string; readonly test: string; readonly source: string };
  readonly splitHint?: string;
  isExempt(normPath: string, content: string, ctx: TargetAnalysisContext, genDirs: readonly string[]): boolean;
  isCodeFile(normPath: string): boolean;
  isTestFile?(normPath: string, testPatterns: readonly string[]): boolean;
  measureBranchDepth?(file: TParsed): number;
  parseFiles?(files: readonly TargetHygieneFileView[], ctx: TargetAnalysisContext): readonly TParsed[];
  extract(files: readonly TParsed[], floorMinNodes: number, ctx: TargetAnalysisContext): TargetHygieneExtractResult<TSkel>;
  analyzeTail?(
    ctx: TargetAnalysisContext,
    files: readonly TParsed[],
    genDirs: readonly string[],
    lockMap: ReadonlyMap<string, string> | null,
  ): readonly Diagnostic[];
}

const DEFAULT_LABELS = { adapter: 'Adapter', test: 'Test', source: 'Source' } as const;
const LINE_BAND_LADDER: readonly number[] = [1000, 800, 700, 600];
const SPEC_TEST_FILE_RE = /(?:^|\/)[^/]+\.(?:test|spec)\.[^/]+$|(?:^|\/)test_[^/]+\.py$|(?:^|\/)[^/]+_test\.py$/i;
const TS_REL_IMPORT_RE = /(?:import|export)\s+(?:type\s+)?(?:[^'";]+?\s+from\s+)?['"](\.{1,2}\/[^'"]+)['"]/g;
const PY_REL_IMPORT_RE = /^\s*from\s+(\.+[A-Za-z0-9_.]*)\s+import\s+([A-Za-z0-9_,\s()*]+)/gm;
const RS_MOD_IMPORT_RE = /^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_][A-Za-z0-9_]*)\s*;/gm;

function resolveRelPosix(fromFile: string, spec: string): string | null {
  const slash = fromFile.lastIndexOf('/');
  const baseParts = slash >= 0 ? fromFile.slice(0, slash).split('/').filter(Boolean) : [];
  for (const seg of toPosixPath(spec).split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (baseParts.length === 0) return null;
      baseParts.pop();
    } else {
      baseParts.push(seg);
    }
  }
  return baseParts.join('/');
}

function dirOfPosix(normPath: string): string {
  const slash = normPath.lastIndexOf('/');
  return slash >= 0 ? normPath.slice(0, slash) : '';
}

function collectAdapterHelperPaths(
  adapterCandidates: ReadonlySet<string>,
  parsedFiles: readonly TargetHygieneFileView[],
  testPatterns: readonly string[],
  isTest: (normPath: string, pats: readonly string[]) => boolean,
  targetId: 'typescript' | 'javascript' | 'python' | 'rust',
  ctx: TargetAnalysisContext,
): ReadonlySet<string> {
  const byNorm = new Map<string, TargetHygieneFileView>();
  for (const f of parsedFiles) byNorm.set(f.normPath, f);

  const exts =
    targetId === 'python'
      ? ['', '.py', '/__init__.py']
      : targetId === 'rust'
        ? ['', '.rs', '/mod.rs']
        : ['', '.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '/index.ts'];

  const resolveCandidates = (importer: TargetHygieneFileView): string[] => {
    const out: string[] = [];
    if (targetId === 'typescript') {
      TS_REL_IMPORT_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = TS_REL_IMPORT_RE.exec(importer.content)) !== null) {
        const base = resolveRelPosix(importer.normPath, m[1]!);
        if (base === null) continue;
        for (const ext of exts) out.push(`${base}${ext}`);
        appendTsJsSourceAliases(base, p => out.push(p));
      }
    } else if (targetId === 'python') {
      PY_REL_IMPORT_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = PY_REL_IMPORT_RE.exec(importer.content)) !== null) {
        const raw = m[1]!;
        let dots = 0;
        while (dots < raw.length && raw[dots] === '.') dots++;
        const modRest = raw.slice(dots).replace(/\./g, '/');
        const up = dots > 1 ? '../'.repeat(dots - 1) : './';
        if (modRest.length > 0) {
          const base = resolveRelPosix(importer.normPath, `${up}${modRest}`);
          if (base !== null) {
            for (const ext of exts) out.push(`${base}${ext}`);
          }
        } else {
          // Handle `from . import foo, bar as b`.
          const importedList = m[2]!.replace(/[()]/g, '').split(',');
          for (const rawItem of importedList) {
            const name = rawItem.trim().split(/\s+/)[0];
            if (!name || name === '*') continue;
            const base = resolveRelPosix(importer.normPath, `${up}${name}`);
            if (base === null) continue;
            for (const ext of exts) out.push(`${base}${ext}`);
          }
        }
      }
    } else {
      RS_MOD_IMPORT_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = RS_MOD_IMPORT_RE.exec(importer.content)) !== null) {
        const base = resolveRelPosix(importer.normPath, `./${m[1]!}`);
        if (base === null) continue;
        for (const ext of exts) out.push(`${base}${ext}`);
      }
    }
    return out;
  };

  const helpers = new Set<string>();
  const queue: TargetHygieneFileView[] = parsedFiles.filter(f => adapterCandidates.has(f.normPath));
  const adapterDirs = new Set<string>(queue.map(f => dirOfPosix(f.normPath)));
  const visited = new Set<string>(queue.map(f => f.normPath));

  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const cand of resolveCandidates(cur)) {
      if (visited.has(cand)) continue;
      const target = byNorm.get(cand);
      if (target === undefined) continue;
      visited.add(cand);
      if (SPEC_TEST_FILE_RE.test(target.normPath)) continue;
      const inAdapterDir = adapterDirs.has(dirOfPosix(target.normPath));
      if (!isTest(target.normPath, testPatterns) && !inAdapterDir) continue;
      if (mapFileToOwnsCodeAreas(target.normPath, ctx.program, ctx.config).length > 0) continue;
      helpers.add(target.normPath);
      queue.push(target);
    }
  }
  return helpers;
}

/**
 * Runs the shared target hygiene pipeline (`W514`, function `W515`, pipeline `W515`, and `analyzeTail`).
 */
export function runTargetHygienePipeline<TSkel extends CloneCandidateSkeleton = CloneCandidateSkeleton>(
  ctx: TargetAnalysisContext,
  extractor: TargetHygieneExtractor<TargetHygieneFileView, TSkel>,
): readonly Diagnostic[];
export function runTargetHygienePipeline<
  TParsed extends TargetHygieneFileView,
  TSkel extends CloneCandidateSkeleton = CloneCandidateSkeleton,
>(
  ctx: TargetAnalysisContext,
  extractor: TargetHygieneExtractor<TParsed, TSkel> & {
    parseFiles(files: readonly TargetHygieneFileView[], ctx: TargetAnalysisContext): readonly TParsed[];
  },
): readonly Diagnostic[];
export function runTargetHygienePipeline(
  ctx: TargetAnalysisContext,
  extractor: TargetHygieneExtractor<TargetHygieneFileView, CloneCandidateSkeleton>,
): readonly Diagnostic[] {
  const isPresetNone = ctx.config.hygiene.preset === 'none';
  if (isPresetNone && !hasExplicitGlueBudgetOverride(ctx.config.hygiene, ctx.config.boundaries.glue_roles)) return [];
  const diags: Diagnostic[] = [];
  const {
    max_code_lines,
    max_test_lines,
    max_adapter_lines,
    test_patterns,
    min_clone_nodes,
    clone_allowlist,
    clone_mode,
    clone_steps,
    near_clone_pct,
  } = ctx.config.hygiene;
  const adapterCandidates = collectBoundAdapterCandidatePaths(ctx.program, extractor.targetId);
  const genDirs = collectCodegenOutputDirs(ctx.config, ctx.program);
  const lockMap = extractor.lockMap ?? null;
  const isTest = extractor.isTestFile ?? ((normPath, pats) => pats.some(pat => matchesGlobPattern(normPath, pat)));
  const labels = extractor.fileKindLabels ?? DEFAULT_LABELS;

  const baseFiles: TargetHygieneFileView[] = [];
  for (const file of ctx.files) {
    const normPath = toPosixPath(file.path);
    if (extractor.isExempt(normPath, file.content, ctx, genDirs)) continue;
    baseFiles.push({ path: file.path, normPath, content: file.content, lines: countLines(file.content) });
  }
  const parsedFiles = extractor.parseFiles !== undefined ? extractor.parseFiles(baseFiles, ctx) : baseFiles;

  const glueIndex = buildGlueOwnershipIndex(ctx.program, ctx.config);
  if (glueIndex.entries.some(e => e.isGlue)) {
    for (const file of parsedFiles) {
      if (!extractor.isCodeFile(file.normPath)) continue;
      if (isTest(file.normPath, test_patterns)) continue;
      const match = matchGlueOwnershipForPath(glueIndex, file.normPath);
      if (!match.isGlue) continue;
      const depth =
        extractor.measureBranchDepth !== undefined
          ? extractor.measureBranchDepth(file)
          : estimateGlueBranchDepth(file.content, file.normPath);
      const budgetDiag = evaluateGlueBudgetDiagnostic({
        filePath: file.path,
        lines: file.lines,
        branchDepth: depth,
        contentLength: file.content.length,
        hygiene: ctx.config.hygiene,
        roles: [...match.roleKinds],
        ...(ctx.config.boundaries.glue_roles !== undefined ? { boundaryGlueRoles: ctx.config.boundaries.glue_roles } : {}),
        ...(match.owningArea !== undefined ? { area: match.owningArea } : {}),
      });
      if (budgetDiag !== null) diags.push(budgetDiag);
    }
  }

  if (isPresetNone) return diags;

  if (max_code_lines !== undefined || max_test_lines !== undefined || max_adapter_lines !== undefined) {
    const adapterHelperPaths =
      max_adapter_lines !== undefined
        ? collectAdapterHelperPaths(adapterCandidates, parsedFiles, test_patterns, isTest, extractor.targetId, ctx)
        : new Set<string>();
    const overItems: Array<{
      readonly file: string;
      readonly contentLength: number;
      readonly lines: number;
      readonly limit: number;
      readonly label: string;
    }> = [];
    for (const file of parsedFiles) {
      const adapterMatch = adapterCandidates.has(file.normPath) || adapterHelperPaths.has(file.normPath);
      const testMatch = isTest(file.normPath, test_patterns);
      const limit = adapterMatch && max_adapter_lines !== undefined ? max_adapter_lines : testMatch ? max_test_lines : max_code_lines;
      if (limit === undefined || file.lines <= limit) continue;
      const label = adapterMatch && max_adapter_lines !== undefined ? labels.adapter : testMatch ? labels.test : labels.source;
      overItems.push({ file: file.path, contentLength: file.content.length, lines: file.lines, limit, label });
    }
    const baseFloor = overItems.length > 0 ? Math.min(...overItems.map(x => x.limit)) : 600;
    const band = selectProgressiveBand(overItems, x => x.lines, LINE_BAND_LADDER, baseFloor, shouldUseProgressiveBands(ctx.config.hygiene));
    for (const item of band.items) {
      const span = makeSpan({ line: item.limit + 1, col: 1, offset: 0 }, { line: item.lines, col: 1, offset: item.contentLength });
      const tierTag = band.activeTier > item.limit ? ` [tier >= ${band.activeTier} lines, limit ${item.limit}]` : '';
      diags.push(
        makeDiagnostic(
          'W514',
          item.file,
          span,
          `${item.label} file "${item.file}" has ${item.lines} lines (limit ${item.limit})${tierTag}.`,
          { severity: 'warning', ...(extractor.splitHint !== undefined ? { hint: extractor.splitHint } : {}) },
        ),
      );
    }
  }

  const floorMinNodes = resolveDefaultCloneFloor(min_clone_nodes ?? null);
  const mode = clone_mode ?? 'progressive';
  const pipelineMode = resolvePipelineClonesMode(ctx.config.hygiene);
  const nearPct = resolveDefaultNearClonePct(near_clone_pct ?? null);
  const allowSet = clone_allowlist !== undefined && clone_allowlist.length > 0 ? new Set(clone_allowlist) : undefined;
  const matchedFuncPairs = new Set<string>();

  if ((mode !== 'off' && floorMinNodes > 0) || pipelineMode !== 'off') {
    const codeFiles = parsedFiles.filter(f => {
      if (!extractor.isCodeFile(f.normPath)) return false;
      const adapterMatch = adapterCandidates.has(f.normPath);
      return adapterMatch || !isTest(f.normPath, test_patterns);
    });
    const extracted = extractor.extract(codeFiles, floorMinNodes, ctx);

    if (mode !== 'off' && floorMinNodes > 0) {
      const res = scanClonesProgressive(extracted.skeletons, {
        mode,
        ...(clone_steps !== undefined ? { steps: clone_steps } : {}),
        floorMinNodes,
        nearClonePct: nearPct,
        minSizeRatio: extractor.minSizeRatio ?? 0.7,
        ...(allowSet !== undefined ? { allowSet } : {}),
      });
      diags.push(
        ...emitCloneScanDiagnostics({
          result: res,
          exactLabel: 'Duplicate AST skeleton',
          nearLabel: 'Near-duplicate AST skeleton',
          severity: 'warning',
          onExactGroup: members => {
            for (let i = 0; i < members.length; i++) {
              for (let j = i + 1; j < members.length; j++) {
                const mi = members[i]!;
                const mj = members[j]!;
                matchedFuncPairs.add(canonicalFuncPairKey(mi.file, mi.name, mj.file, mj.name));
              }
            }
          },
          onNearPair: (a, b) => {
            matchedFuncPairs.add(canonicalFuncPairKey(a.file, a.name, b.file, b.name));
          },
        }),
      );
    }

    if (pipelineMode !== 'off') {
      diags.push(
        ...scanPipelineClones({
          subBlocks: extracted.subBlocks,
          pipelineProfiles: extracted.pipelineProfiles,
          matchedFuncPairs,
          hygiene: ctx.config.hygiene,
          severity: pipelineMode === 'error' ? 'error' : 'warning',
          nearClonePct: nearPct,
          ...(allowSet !== undefined ? { allowSet } : {}),
        }),
      );
    }
  }

  if (extractor.analyzeTail !== undefined) {
    diags.push(...extractor.analyzeTail(ctx, parsedFiles, genDirs, lockMap));
  }
  return diags;
}
