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
import { deriveAutoCodegenAreas } from './codegen-auto.ts';
import { collectCodegenOutputDirs } from './config-codegen.ts';
import {
  resolveDefaultCloneFloor,
  resolveDefaultNearClonePct,
  resolvePipelineClonesMode,
  shouldUseProgressiveBands,
} from './config-hygiene.ts';
import { makeDiagnostic, makeSpan, type Diagnostic } from './diagnostics.ts';
import { buildGlueOwnershipIndex, matchGlueOwnershipForPath } from './glue/ownership-index.ts';
import { hasExplicitGlueBudgetOverride } from './glue/role-budgets.ts';
import { estimateGlueBranchDepth, evaluateGlueBudgetDiagnostic } from './glue/role-checks.ts';
import { collectBoundAdapterCandidatePaths, countLines } from './hygiene-canon.ts';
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
  readonly targetId: 'typescript' | 'python' | 'rust';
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
  const derivedTsAreas =
    ctx.config.codegen.ts?.auto_areas === true ? deriveAutoCodegenAreas(ctx.program, ctx.config.codegen.ts.areas) : undefined;
  const genDirs = collectCodegenOutputDirs(ctx.config, derivedTsAreas);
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
    const overItems: Array<{
      readonly file: string;
      readonly contentLength: number;
      readonly lines: number;
      readonly limit: number;
      readonly label: string;
    }> = [];
    for (const file of parsedFiles) {
      const adapterMatch = adapterCandidates.has(file.normPath);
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
