import { collectCodegenOutputDirs } from '../../core/config-codegen.ts';
import { groupExactClones, isCloneEntryAllowed, multisetJaccard } from '../../core/clone-groups.ts';
import type { Diagnostic } from '../../core/diagnostics.ts';
import { collectBoundAdapterCandidatePaths } from '../../core/hygiene-canon.ts';
import { toPosixPath } from '../../core/paths.ts';
import type { TargetAnalysisContext } from '../../core/target.ts';
import {
  isGeneratedExempt,
  isTestRustFile,
  loadRustLockMap,
  makeRsDiag,
  parseRustWorkspace,
} from './boundaries-helpers.ts';
import { rsCloneAndLineHygienePolicy } from './canon_rust.rules.canon.ts';
import { analyzeRustCodeHygiene } from './code-hygiene.ts';
import { analyzeRustContractHygiene } from './contract-hygiene.ts';
import { extractRustFileSkeletons, type RsFunctionSkeleton } from './rs-ast/index.ts';

function findNearRustClonePairs(
  skeletons: readonly RsFunctionSkeleton[],
  minNodes: number,
  minSimilarity: number,
  allowlist: readonly string[] | undefined,
): Array<{ similarity: number; a: RsFunctionSkeleton; b: RsFunctionSkeleton }> {
  const allowSet = allowlist && allowlist.length > 0 ? new Set(allowlist) : undefined;
  const eligible = skeletons.filter(s => s.nodeCount >= minNodes);
  const pairs: Array<{ similarity: number; a: RsFunctionSkeleton; b: RsFunctionSkeleton }> = [];
  for (let i = 0; i < eligible.length; i++) {
    const a = eligible[i]!;
    for (let j = i + 1; j < eligible.length; j++) {
      const b = eligible[j]!;
      if (a.exactKey === b.exactKey) continue;
      if (a.file === b.file && a.name === b.name) continue;
      if (isCloneEntryAllowed(a, b, allowSet)) continue;
      const ratio = Math.min(a.nodeCount, b.nodeCount) / Math.max(a.nodeCount, b.nodeCount);
      if (ratio < 0.65) continue;
      const sim = multisetJaccard(a.shingles, b.shingles);
      if (sim >= minSimilarity) pairs.push({ similarity: sim, a, b });
    }
  }
  return pairs;
}

/**
 * Analyzes Rust file hygiene: `W514` file line caps (exempting `.canon.rs` and `canon.lock.json`)
 * and `W515` exact/near AST skeleton clones (via `extractRustFileSkeletons`).
 */
export function analyzeRustHygiene(ctx: TargetAnalysisContext): readonly Diagnostic[] {
  const { max_code_lines, max_test_lines, max_adapter_lines, test_patterns, min_clone_nodes, near_clone_pct, clone_allowlist } = ctx.config.hygiene;
  const genDirs = collectCodegenOutputDirs(ctx.config);
  const lockMap = loadRustLockMap(ctx.workspaceRoot);
  const adapterPaths = collectBoundAdapterCandidatePaths(ctx.program, 'rust');
  const parsed = parseRustWorkspace(ctx.files);
  const diags: Diagnostic[] = [];

  for (const file of parsed) {
    if (isGeneratedExempt(file.path, file.content, genDirs, lockMap)) continue;
    const isAdapter = adapterPaths.has(toPosixPath(file.path));
    const isTest = isTestRustFile(file.path, test_patterns);
    const limit = isAdapter ? max_adapter_lines : isTest ? max_test_lines : max_code_lines;
    const kind = isAdapter ? 'Adapter' : isTest ? 'Test' : 'Code';
    const overLimit = limit !== undefined && file.lines > limit;
    const verdict = rsCloneAndLineHygienePolicy(overLimit, false, false, false);
    if (verdict === 'rs_hygiene_only_w514') {
      diags.push(
        makeRsDiag(
          'W514',
          file.path,
          { start: 0, end: 0, line: 1, col: 1, endLine: file.lines, endCol: 1 },
          `${kind} file "${file.path}" has ${file.lines} lines (limit: ${limit}).`,
          { severity: 'warning', hint: `Split "${file.path}" into smaller cohesive Rust modules.` },
        ),
      );
    }
  }

  if (min_clone_nodes !== undefined) {
    const skeletons: RsFunctionSkeleton[] = [];
    for (const file of parsed) {
      if (isGeneratedExempt(file.path, file.content, genDirs, lockMap)) continue;
      if (isTestRustFile(file.path, test_patterns)) continue;
      skeletons.push(...extractRustFileSkeletons(file.ast, min_clone_nodes));
    }

    const allowSet = clone_allowlist && clone_allowlist.length > 0 ? new Set(clone_allowlist) : undefined;
    const groups = groupExactClones(skeletons, min_clone_nodes, allowSet);
    for (const group of groups) {
      const anchor = group.members[0]!;
      const verdict = rsCloneAndLineHygienePolicy(false, true, false, false);
      if (verdict !== 'rs_hygiene_only_w515' && verdict !== 'rs_hygiene_w514_and_w515') continue;
      const peers = group.members
        .slice(1, 4)
        .map(m => `"${m.name}" (${m.file}:${m.line})`)
        .join(', ');
      const cloneMembers = group.members.map(m => `${m.file}::${m.name}`);
      diags.push(
        makeRsDiag(
          'W515',
          anchor.file,
          { start: 0, end: 0, line: anchor.line, col: 1, endLine: anchor.endLine, endCol: 1 },
          `Duplicate Rust AST skeleton (${anchor.nodeCount} nodes): "${anchor.name}" in "${anchor.file}:${anchor.line}" matches ${peers}.`,
          { severity: 'warning', cloneMembers },
        ),
      );
    }

    if (near_clone_pct !== undefined) {
      const nearPairs = findNearRustClonePairs(skeletons, min_clone_nodes, near_clone_pct / 100, clone_allowlist);
      for (const pair of nearPairs) {
        const pct = Math.round(pair.similarity * 100);
        diags.push(
          makeRsDiag(
            'W515',
            pair.a.file,
            { start: 0, end: 0, line: pair.a.line, col: 1, endLine: pair.a.endLine, endCol: 1 },
            `Near-duplicate Rust AST skeleton (${pct}% similar, ${pair.a.nodeCount}/${pair.b.nodeCount} nodes): "${pair.a.name}" in "${pair.a.file}:${pair.a.line}" resembles "${pair.b.name}" in "${pair.b.file}:${pair.b.line}".`,
            { severity: 'warning', cloneMembers: [`${pair.a.file}::${pair.a.name}`, `${pair.b.file}::${pair.b.name}`] },
          ),
        );
      }
    }
  }

  diags.push(...analyzeRustContractHygiene(ctx, parsed, genDirs, lockMap));
  diags.push(...analyzeRustCodeHygiene(ctx, parsed, genDirs, lockMap));

  return diags;
}
