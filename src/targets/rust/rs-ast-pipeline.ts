/**
 * Type-3 / pipeline clone extraction for Rust Edition 2024 source files.
 *
 * Extracts:
 * 1. `SubBlockCloneSkeleton[]`: compound `if`/`for`/`while`/`loop`/`match` blocks
 *    (`>= 60` normalized nodes) inside large functions (`>= 250` normalized nodes).
 * 2. `PipelineFunctionProfile[]`: ordered upstream `<module>::<symbol>` call sequences
 *    resolved from `use` declarations and explicit `crate::`/`super::`/external paths,
 *    excluding same-file and same-directory local helpers.
 */

import { buildTokenShingles } from '../../core/clone-groups.ts';
import type { PipelineFunctionProfile, SubBlockCloneSkeleton } from '../../core/clone-pipeline.ts';
import { toPosixPath } from '../../core/paths.ts';
import { collectRustItemsRecursive, flattenUseTree, type ParsedRustFile } from './boundaries-helpers.ts';
import { findMatchingDelim } from './rs-ast/parser-common.ts';
import { buildNormalizedTokens, collectFnDecls, extractRustFileSkeletons } from './rs-ast/index.ts';
import type { RsFnDecl, RsFunctionSkeleton, RsItem, RsToken } from './rs-ast/types.ts';

const SHINGLE_WIDTH = 4;
const MIN_PARENT_NODES = 250;
const MIN_SUBBLOCK_NODES = 60;
const COMPOUND_KEYWORDS = new Set(['if', 'for', 'while', 'loop', 'match']);

function dirOf(normPath: string): string {
  const idx = normPath.lastIndexOf('/');
  return idx >= 0 ? normPath.slice(0, idx) : '';
}

function isSameDirModule(modPath: string, fileDir: string): boolean {
  if (!modPath) return true;
  if (modPath === 'self') return true;
  if (fileDir && (modPath === fileDir || modPath === dirOf(fileDir))) return false;
  return false;
}

/**
 * Computes a sibling group key for files nested under `<prefix>/<group>/<sibling>/...`,
 * e.g. `src/targets/ts/hygiene.ts` -> `src/targets`, `crates/foo/src/lib.rs` -> `crates`.
 */
function computeSiblingGroupKey(normPath: string): string | null {
  const parts = toPosixPath(normPath).split('/').filter(Boolean);
  if (parts.length < 3) return null;
  if (parts[0] === 'crates' || parts[0] === 'packages' || parts[0] === 'targets') {
    return parts[0]!;
  }
  if (parts[0] === 'src' && parts.length >= 4 && (parts[1] === 'targets' || parts[1] === 'plugins' || parts[1] === 'adapters')) {
    return `${parts[0]}/${parts[1]}`;
  }
  return null;
}

function normalizeRustModulePath(segments: readonly string[], fileNorm: string): string | null {
  if (segments.length === 0) return null;
  if (segments[0] === 'self') return null;
  if (segments[0] === 'std' || segments[0] === 'core' || segments[0] === 'alloc') return null;
  if (segments[0] === 'super') {
    const fileDir = dirOf(fileNorm);
    const parent = dirOf(fileDir);
    const rest = segments.slice(1).join('::');
    if (parent === fileDir) return null;
    return rest ? `super::${rest}` : 'super';
  }
  return segments.join('::');
}

function buildUseBindings(astItems: readonly RsItem[], fileNorm: string): {
  readonly imports: Map<string, string>;
  readonly modPrefixes: Map<string, string>;
} {
  const imports = new Map<string, string>();
  const modPrefixes = new Map<string, string>();
  const collected = collectRustItemsRecursive(astItems);
  for (const { item, inCfgTest } of collected) {
    if (inCfgTest || item.kind !== 'use') continue;
    for (const u of flattenUseTree(item.tree, item.leadingColon)) {
      if (u.isGlob || u.segments.length < 2) continue;
      if (u.segments[0] === 'self') continue;
      const modSegs = u.segments.slice(0, -1);
      const sym = u.segments[u.segments.length - 1]!;
      const local = u.alias ?? sym;
      const modPath = normalizeRustModulePath(modSegs, fileNorm);
      if (modPath === null) continue;
      // Exclude direct same-dir `super::sibling` without deeper path when it points inside the same crate module dir.
      if (u.segments[0] === 'super' && u.segments.length === 2) continue;
      imports.set(local, `${modPath}::${sym}`);
      if (local !== '*') modPrefixes.set(local, `${modPath}::${sym}`);
    }
  }
  return { imports, modPrefixes };
}

function extractSubBlocks(
  fn: RsFnDecl,
  qualifiedName: string,
  fileNorm: string,
  parentNodeCount: number,
  out: SubBlockCloneSkeleton[],
): void {
  if (parentNodeCount < MIN_PARENT_NODES) return;
  const toks = fn.bodyTokens;
  let blockIdx = 0;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    if (t.kind !== 'keyword' || !COMPOUND_KEYWORDS.has(t.value)) continue;
    // Locate opening `{` of this compound expression/statement (stopping on `;` or closing brace).
    let braceIdx = -1;
    let parenDepth = 0;
    for (let j = i + 1; j < toks.length; j++) {
      const tj = toks[j]!;
      if (tj.value === '(') parenDepth++;
      else if (tj.value === ')') parenDepth = Math.max(0, parenDepth - 1);
      else if (parenDepth === 0 && tj.value === '{') { braceIdx = j; break; }
      else if (parenDepth === 0 && (tj.value === ';' || tj.value === '}')) break;
    }
    if (braceIdx < 0) continue;
    const endIdx = findMatchingDelim(toks, braceIdx, '{', '}');
    if (endIdx <= braceIdx) continue;
    const slice = toks.slice(i, endIdx + 1);
    const norm = buildNormalizedTokens(slice);
    if (norm.length >= MIN_SUBBLOCK_NODES) {
      const endTok = toks[endIdx]!;
      out.push({
        file: fileNorm,
        parentName: qualifiedName,
        name: `${qualifiedName}#${t.value}@${t.span.line}_${blockIdx++}`,
        line: t.span.line,
        endLine: endTok.span.endLine,
        nodeCount: norm.length,
        exactKey: norm.join('|'),
        shingles: buildTokenShingles(norm, SHINGLE_WIDTH),
      });
    }
    // Advance past header only so nested large compound blocks can also be considered.
    i = braceIdx;
  }
}

function extractUpstreamCalls(
  toks: readonly RsToken[],
  fileNorm: string,
  useBindings: { readonly imports: Map<string, string>; readonly modPrefixes: Map<string, string> },
): readonly string[] {
  const fileDir = dirOf(fileNorm);
  const calls: string[] = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    if (t.kind !== 'ident' && !(t.kind === 'keyword' && (t.value === 'crate' || t.value === 'super'))) continue;
    // Check qualified call path: `a::b::func(`.
    if (toks[i + 1]?.value === '::') {
      const segs: string[] = [t.value];
      let j = i + 1;
      while (toks[j]?.value === '::' && (toks[j + 1]?.kind === 'ident' || toks[j + 1]?.kind === 'keyword')) {
        segs.push(toks[j + 1]!.value);
        j += 2;
      }
      if (toks[j]?.value === '(' || (toks[j]?.value === '!' && toks[j + 1]?.value === '(')) {
        const modSegs = segs.slice(0, -1);
        const sym = segs[segs.length - 1]!;
        if (modSegs.length === 1 && useBindings.modPrefixes.has(modSegs[0]!)) {
          const target = `${useBindings.modPrefixes.get(modSegs[0]!)}::${sym}`;
          if (!isSameDirModule(modSegs[0]!, fileDir)) calls.push(target);
        } else {
          const modPath = normalizeRustModulePath(modSegs, fileNorm);
          if (modPath !== null && !(modSegs[0] === 'super' && modSegs.length === 1)) {
            calls.push(`${modPath}::${sym}`);
          }
        }
        i = j;
        continue;
      }
      continue;
    }
    // Check direct imported call: `helper(`.
    if (t.kind === 'ident' && toks[i + 1]?.value === '(') {
      const prev = toks[i - 1]?.value;
      if (prev === '.' || prev === 'fn' || prev === '::') continue;
      const resolved = useBindings.imports.get(t.value);
      if (resolved !== undefined) calls.push(resolved);
    }
  }
  return calls;
}

/** Extracts function skeletons, compound sub-block skeletons, and pipeline profiles for Rust files. */
export function extractRustPipelineData(
  files: readonly ParsedRustFile[],
  floorMinNodes: number,
): {
  readonly skeletons: readonly RsFunctionSkeleton[];
  readonly subBlocks: readonly SubBlockCloneSkeleton[];
  readonly pipelineProfiles: readonly PipelineFunctionProfile[];
} {
  const skeletons: RsFunctionSkeleton[] = [];
  const subBlocks: SubBlockCloneSkeleton[] = [];
  const pipelineProfiles: PipelineFunctionProfile[] = [];

  for (const file of files) {
    const fileNorm = toPosixPath(file.path);
    skeletons.push(...extractRustFileSkeletons(file.ast, floorMinNodes));
    const useBindings = buildUseBindings(file.ast.items, fileNorm);
    const siblingGroupKey = computeSiblingGroupKey(fileNorm);
    const inDirectSiblingRoot =
      siblingGroupKey !== null &&
      fileNorm.slice(siblingGroupKey.length + 1).split('/').filter(Boolean).length === 2;
    const fns: Array<{ fn: RsFnDecl; qualified: string }> = [];
    collectFnDecls(file.ast.items, '', fns, true);
    for (const { fn, qualified } of fns) {
      const norm = buildNormalizedTokens(fn.bodyTokens);
      extractSubBlocks(fn, qualified, fileNorm, norm.length, subBlocks);
      const upstreamCalls = extractUpstreamCalls(fn.bodyTokens, fileNorm, useBindings);
      const isExportedHook = inDirectSiblingRoot && fn.vis.kind === 'pub';
      if (upstreamCalls.length > 0 || isExportedHook) {
        pipelineProfiles.push({
          file: fileNorm,
          name: qualified,
          line: fn.span.line,
          endLine: fn.span.endLine,
          nodeCount: norm.length,
          isExportedHook,
          siblingGroupKey,
          upstreamCalls,
        });
      }
    }
  }

  return { skeletons, subBlocks, pipelineProfiles };
}
