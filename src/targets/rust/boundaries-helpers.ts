import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeDiagnostic, makeSpan, type Diagnostic, type DiagnosticCode, type Severity } from '../../core/diagnostics.ts';
import { flattenGeneratedLock, GENERATED_LOCK_REL_PATH, parseGeneratedLock } from '../../core/generated-lock.ts';
import { attachCloneMembers } from '../../core/hygiene-ratchet.ts';
import { matchesFolderPrefix, normalizeOwnedPattern, ownedPathSpecificity, toPosixPath } from '../../core/paths.ts';
import { rsHygieneExemptPolicy } from './canon_rust.rules.canon.ts';
import {
  parseCargoToml,
  parseRustFile,
  type CargoManifestInfo,
  type RsAstFile,
  type RsItem,
  type RsSpan,
  type RsUseTree,
} from './rs-ast/index.ts';

export interface ParsedRustFile {
  readonly path: string;
  readonly content: string;
  readonly ast: RsAstFile;
  readonly lines: number;
}

export interface FlattenedUse {
  readonly fullPath: string;
  readonly segments: readonly string[];
  readonly root: string;
  readonly name?: string;
  readonly alias?: string;
  readonly isGlob: boolean;
  readonly leadingColon: boolean;
  readonly span: RsSpan;
}

export interface CollectedItem {
  readonly item: RsItem;
  readonly inCfgTest: boolean;
  readonly modPrefix: string;
}

export function isRustSourceFile(filePath: string): boolean {
  const norm = toPosixPath(filePath);
  if (!norm.endsWith('.rs')) return false;
  return !norm.startsWith('target/') && !norm.includes('/target/');
}

export function isGeneratedRustPath(filePath: string): boolean {
  return toPosixPath(filePath).endsWith('.canon.rs');
}

export function countLines(content: string): number {
  if (content.length === 0) return 0;
  let count = 1;
  for (let i = 0; i < content.length; i++) {
    if (content[i] === '\n') count++;
  }
  return content.endsWith('\n') ? count - 1 : count;
}

export function makeRsDiag(
  code: DiagnosticCode,
  file: string,
  span: RsSpan,
  message: string,
  opts?: { severity?: Severity; area?: string; hint?: string; cloneMembers?: readonly string[] },
): Diagnostic {
  const diag = makeDiagnostic(
    code,
    toPosixPath(file),
    makeSpan(
      { line: Math.max(1, span.line), col: Math.max(1, span.col), offset: span.start },
      { line: Math.max(1, span.endLine), col: Math.max(1, span.endCol), offset: span.end },
    ),
    message,
    {
      ...(opts?.severity !== undefined ? { severity: opts.severity } : {}),
      ...(opts?.area !== undefined ? { area: opts.area } : {}),
      ...(opts?.hint !== undefined ? { hint: opts.hint } : {}),
    },
  );
  return opts?.cloneMembers !== undefined ? attachCloneMembers(diag, opts.cloneMembers) : diag;
}

export function loadRustLockMap(workspaceRoot: string | undefined): ReadonlyMap<string, string> | null {
  if (!workspaceRoot || workspaceRoot.trim().length === 0) return null;
  const lockPath = join(workspaceRoot, GENERATED_LOCK_REL_PATH);
  if (!existsSync(lockPath)) return null;
  try {
    const parsed = parseGeneratedLock(readFileSync(lockPath, 'utf8'));
    return parsed === null ? null : flattenGeneratedLock(parsed);
  } catch {
    return null;
  }
}

export function isGeneratedExempt(
  filePath: string,
  content: string | undefined,
  genDirs: readonly string[],
  lockMap: ReadonlyMap<string, string> | null,
): boolean {
  const norm = toPosixPath(filePath);
  const hasSuffix = isGeneratedRustPath(norm);
  const inCodegenDir = genDirs.some(dir => matchesFolderPrefix(norm, dir));
  let lockHashMatches = false;
  if (!hasSuffix && !inCodegenDir && lockMap !== null && content !== undefined) {
    const expected = lockMap.get(norm);
    if (expected !== undefined) {
      lockHashMatches = createHash('sha256').update(content.replaceAll('\r\n', '\n'), 'utf8').digest('hex') === expected;
    }
  }
  return rsHygieneExemptPolicy(hasSuffix, inCodegenDir, lockHashMatches);
}

export function matchesAnyFolder(filePath: string, patterns: readonly string[]): boolean {
  const norm = toPosixPath(filePath);
  return patterns.some(p => {
    const pat = normalizeOwnedPattern(p);
    return matchesFolderPrefix(norm, pat) || norm === pat;
  });
}

export function matchOwnerArea(
  filePath: string,
  sortedAreas: readonly { readonly name: string; readonly patterns: readonly string[] }[],
): string | undefined {
  const norm = toPosixPath(filePath);
  let best: { name: string; spec: number } | undefined;
  for (const area of sortedAreas) {
    for (const pat of area.patterns) {
      if (matchesFolderPrefix(norm, pat) || norm === pat) {
        const spec = ownedPathSpecificity(pat);
        if (!best || spec > best.spec) best = { name: area.name, spec };
      }
    }
  }
  return best?.name;
}

export function parseRustWorkspace(files: readonly { path: string; content: string }[]): ParsedRustFile[] {
  const out: ParsedRustFile[] = [];
  for (const f of files) {
    const norm = toPosixPath(f.path);
    if (!isRustSourceFile(norm)) continue;
    out.push({ path: norm, content: f.content, ast: parseRustFile(f.content, norm), lines: countLines(f.content) });
  }
  return out;
}

export function loadCargoManifests(files: readonly { path: string; content: string }[]): Array<{ path: string; info: CargoManifestInfo }> {
  const out: Array<{ path: string; info: CargoManifestInfo }> = [];
  for (const f of files) {
    const norm = toPosixPath(f.path);
    if (norm === 'Cargo.toml' || norm.endsWith('/Cargo.toml')) {
      out.push({ path: norm, info: parseCargoToml(f.content) });
    }
  }
  return out;
}

export function collectRustItemsRecursive(
  items: readonly RsItem[],
  inCfgTest = false,
  modPrefix = '',
  out: CollectedItem[] = [],
): CollectedItem[] {
  for (const item of items) {
    const cfgTest = inCfgTest || (item.kind === 'mod' && item.isCfgTest) || (item.kind === 'fn' && item.isCfgTest);
    out.push({ item, inCfgTest: cfgTest, modPrefix });
    if (item.kind === 'mod' && item.isInline) {
      collectRustItemsRecursive(item.items, cfgTest, modPrefix ? `${modPrefix}::${item.name}` : item.name, out);
    } else if (item.kind === 'impl') {
      collectRustItemsRecursive(item.items, cfgTest, modPrefix, out);
    } else if (item.kind === 'trait') {
      collectRustItemsRecursive(item.items, cfgTest, modPrefix, out);
    }
  }
  return out;
}

export function flattenUseTree(tree: RsUseTree, leadingColon = false): FlattenedUse[] {
  const out: FlattenedUse[] = [];
  const walk = (node: RsUseTree, prefix: readonly string[]): void => {
    if (node.kind === 'glob') {
      out.push({ fullPath: [...prefix, '*'].join('::'), segments: [...prefix, '*'], root: prefix[0] ?? '*', isGlob: true, leadingColon, span: node.span });
      return;
    }
    if (node.kind === 'self') {
      const segs = [...prefix];
      out.push({ fullPath: segs.join('::'), segments: segs, root: segs[0] ?? 'self', name: segs[segs.length - 1], isGlob: false, leadingColon, span: node.span });
      return;
    }
    if (node.kind === 'name') {
      const segs = node.name ? [...prefix, node.name] : [...prefix];
      out.push({ fullPath: segs.join('::'), segments: segs, root: segs[0] ?? '', name: node.name, isGlob: false, leadingColon, span: node.span });
      return;
    }
    if (node.kind === 'alias') {
      const segs = node.name ? [...prefix, node.name] : [...prefix];
      out.push({ fullPath: segs.join('::'), segments: segs, root: segs[0] ?? '', name: node.name, alias: node.alias, isGlob: false, leadingColon, span: node.span });
      return;
    }
    if (node.kind === 'path') {
      const next = node.name ? [...prefix, node.name] : [...prefix];
      for (const child of node.items ?? []) walk(child, next);
      return;
    }
    if (node.kind === 'group') {
      for (const child of node.items ?? []) walk(child, prefix);
    }
  };
  walk(tree, []);
  return out;
}

function dirnamePosix(p: string): string {
  const idx = p.lastIndexOf('/');
  return idx === -1 ? '' : p.slice(0, idx);
}

function joinPosix(a: string, b: string): string {
  if (!a) return b;
  if (!b) return a;
  return `${a.replace(/\/+$/, '')}/${b.replace(/^\/+/, '')}`;
}

function findCrateSrcRoot(fromFile: string, fileSet: ReadonlySet<string>): string {
  let dir = dirnamePosix(fromFile);
  while (true) {
    if (fileSet.has(joinPosix(dir, 'lib.rs')) || fileSet.has(joinPosix(dir, 'main.rs'))) return dir;
    if (dir.endsWith('/src') || dir === 'src') return dir;
    if (!dir) break;
    dir = dirnamePosix(dir);
  }
  return dirnamePosix(fromFile);
}

export function resolveModuleFile(baseDir: string, segments: readonly string[], fileSet: ReadonlySet<string>): string | undefined {
  if (segments.length === 0) return undefined;
  for (let len = segments.length; len >= 1; len--) {
    const rel = segments.slice(0, len).join('/');
    const direct = joinPosix(baseDir, `${rel}.rs`);
    if (fileSet.has(direct)) return direct;
    const modRs = joinPosix(baseDir, `${rel}/mod.rs`);
    if (fileSet.has(modRs)) return modRs;
  }
  return undefined;
}

export function resolveRustUseTarget(fromFile: string, use: FlattenedUse, fileSet: ReadonlySet<string>): string | undefined {
  if (use.leadingColon || use.segments.length === 0) return undefined;
  const first = use.segments[0]!;
  const rest = use.segments.slice(1).filter(s => s !== '*');
  if (first === 'crate') {
    const root = findCrateSrcRoot(fromFile, fileSet);
    return resolveModuleFile(root, rest, fileSet);
  }
  if (first === 'self') {
    const dir = dirnamePosix(fromFile);
    const stem = fromFile.endsWith('/mod.rs') || fromFile.endsWith('/lib.rs') || fromFile.endsWith('/main.rs') || fromFile === 'mod.rs' || fromFile === 'lib.rs' || fromFile === 'main.rs'
      ? dir
      : fromFile.replace(/\.rs$/, '');
    return resolveModuleFile(stem, rest, fileSet);
  }
  if (first === 'super') {
    let dir = dirnamePosix(fromFile);
    if (!fromFile.endsWith('/mod.rs') && !fromFile.endsWith('/lib.rs') && !fromFile.endsWith('/main.rs')) {
      dir = dirnamePosix(dir);
    }
    let idx = 1;
    while (use.segments[idx] === 'super') {
      dir = dirnamePosix(dir);
      idx++;
    }
    const tail = use.segments.slice(idx).filter(s => s !== '*');
    return resolveModuleFile(dir, tail, fileSet);
  }
  return undefined;
}

export function resolveModDeclTarget(fromFile: string, modName: string, fileSet: ReadonlySet<string>): string | undefined {
  const dir = dirnamePosix(fromFile);
  const isRoot = fromFile.endsWith('/mod.rs') || fromFile.endsWith('/lib.rs') || fromFile.endsWith('/main.rs') || fromFile === 'mod.rs' || fromFile === 'lib.rs' || fromFile === 'main.rs';
  const base = isRoot ? dir : fromFile.replace(/\.rs$/, '');
  return resolveModuleFile(base, [modName], fileSet) ?? resolveModuleFile(dir, [modName], fileSet);
}

export function isTestRustFile(filePath: string, testPatterns: readonly string[]): boolean {
  const norm = toPosixPath(filePath);
  if (norm.endsWith('_test.rs') || norm.startsWith('tests/') || norm.includes('/tests/')) return true;
  return testPatterns.some(pat => {
    const clean = pat.replace(/\*/g, '');
    return clean.length > 0 && norm.includes(clean);
  });
}
