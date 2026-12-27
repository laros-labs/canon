import type { Diagnostic } from '../../core/diagnostics.ts';
import { runTargetHygienePipeline, type TargetHygieneFileView } from '../../core/hygiene-pipeline.ts';
import type { TargetAnalysisContext } from '../../core/target.ts';
import {
  isGeneratedExempt,
  isTestRustFile,
  loadRustLockMap,
  parseRustWorkspace,
  type ParsedRustFile,
} from './boundaries-helpers.ts';
import { analyzeRustCodeHygiene } from './code-hygiene.ts';
import { analyzeRustContractHygiene } from './contract-hygiene.ts';
import { extractRustPipelineData } from './rs-ast-pipeline.ts';
import type { RsFunctionSkeleton } from './rs-ast/index.ts';

interface ParsedRustHygieneFile extends TargetHygieneFileView, ParsedRustFile {}

/**
 * Analyzes Rust file hygiene: `W514` progressive file line caps, `W515` progressive
 * function and Type-3/pipeline AST clones, contract hygiene, and semantic code hygiene
 * via the shared Core `runTargetHygienePipeline`.
 */
export function analyzeRustHygiene(ctx: TargetAnalysisContext): readonly Diagnostic[] {
  const lockMap = loadRustLockMap(ctx.workspaceRoot);
  return runTargetHygienePipeline<ParsedRustHygieneFile, RsFunctionSkeleton>(ctx, {
    targetId: 'rust',
    lockMap,
    minSizeRatio: 0.65,
    fileKindLabels: { adapter: 'Adapter', test: 'Test', source: 'Code' },
    splitHint: 'Split oversized Rust files into smaller cohesive modules.',
    isExempt: (normPath, content, _ctx, genDirs) => isGeneratedExempt(normPath, content, genDirs, lockMap),
    isCodeFile: normPath => normPath.endsWith('.rs'),
    isTestFile: (normPath, pats) => isTestRustFile(normPath, pats),
    parseFiles: views => {
      const byNorm = new Map(views.map(v => [v.normPath, v]));
      return parseRustWorkspace(views.map(v => ({ path: v.path, content: v.content }))).map(p => {
        const view = byNorm.get(p.path) ?? { path: p.path, normPath: p.path, content: p.content, lines: p.lines };
        return { ...view, ...p };
      });
    },
    extract: (files, floorMinNodes) => extractRustPipelineData(files, floorMinNodes),
    analyzeTail: (tailCtx, files, genDirs, tailLockMap) => [
      ...analyzeRustContractHygiene(tailCtx, files, genDirs, tailLockMap),
      ...analyzeRustCodeHygiene(tailCtx, files, genDirs, tailLockMap),
    ],
  });
}
