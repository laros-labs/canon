/**
 * Pure POSIX path normalization, folder-prefix matching, and glob utilities shared
 * across `src/core/`, `src/targets/`, and `src/cli/` (zero `node:` / `bun:` imports).
 */

import { ownsSpecificityScore } from './canon_core.rules.canon.ts';

export function toPosixPath(p: string): string {
  return p
    .replaceAll('\\', '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/\/+/g, '/');
}

export function normalizeFolderPrefix(raw: string): string {
  const clean = toPosixPath(raw).replace(/\/+$/, '');
  if (clean === '.' || clean === '') return '';
  return `${clean}/`;
}

export function matchesFolderPrefix(filePath: string, folder: string): boolean {
  const cleanFile = toPosixPath(filePath);
  const cleanFolder = toPosixPath(folder).replace(/\/+$/, '');
  if (cleanFolder === '' || cleanFolder === '.') return true;
  return cleanFile === cleanFolder || cleanFile.startsWith(`${cleanFolder}/`);
}

export function globToRegExp(glob: string): RegExp {
  const clean = toPosixPath(glob);
  let regexStr = '^';
  let i = 0;
  while (i < clean.length) {
    if (clean[i] === '*' && clean[i + 1] === '*') {
      if (clean[i + 2] === '/') {
        regexStr += '(?:.*/)?';
        i += 3;
      } else {
        regexStr += '.*';
        i += 2;
      }
    } else if (clean[i] === '*') {
      regexStr += '[^/]*';
      i += 1;
    } else if (clean[i] === '?') {
      regexStr += '[^/]';
      i += 1;
    } else {
      regexStr += clean[i]!.replace(/[.+^${}()|[\]\\]/g, '\\$&');
      i += 1;
    }
  }
  regexStr += '$';
  return new RegExp(regexStr);
}

export function matchesGlobPattern(filePath: string, pattern: string): boolean {
  const norm = toPosixPath(filePath);
  const base = norm.split('/').pop() ?? norm;
  const clean = toPosixPath(pattern);
  if (clean.length === 0) return false;
  const hasWildcard = clean.includes('*') || clean.includes('?');
  if (!hasWildcard) {
    if (clean.endsWith('/')) {
      const dir = clean.replace(/\/+$/, '');
      return norm.startsWith(`${dir}/`) || norm.includes(`/${dir}/`);
    }
    if (!clean.includes('/')) {
      return norm.includes(clean);
    }
  }
  const re = globToRegExp(clean);
  if (re.test(norm)) return true;
  return !clean.includes('/') && re.test(base);
}

/** Matches `filePath` against an ownership entry (folder prefix, exact file, or glob pattern). */
export function matchesOwnedPathPattern(filePath: string, pattern: string): boolean {
  const clean = toPosixPath(pattern).replace(/\/+$/, '');
  if (clean === '' || clean === '.') return true;
  return clean.includes('*') || clean.includes('?') ? matchesGlobPattern(filePath, clean) : matchesFolderPrefix(filePath, clean);
}

/** Normalizes a raw `owns code` path entry (preserving trailing `/` on directories and globs). */
export function normalizeOwnedPattern(rawPattern: string): string {
  const isGlob = rawPattern.includes('*') || rawPattern.includes('?');
  if (isGlob) return toPosixPath(rawPattern);
  return rawPattern.trim().endsWith('/') ? normalizeFolderPrefix(rawPattern) : toPosixPath(rawPattern).replace(/\/+$/, '');
}

/** Computes specificity score (`literalLen * 4 + kindRank`) so exact files outrank globs and prefixes. */
export function ownedPathSpecificity(rawPattern: string): number {
  const p = normalizeOwnedPattern(rawPattern);
  const literalLen = p.replace(/[*?]/g, '').length;
  const isGlob = p.includes('*') || p.includes('?');
  const isExactFile = !isGlob && !p.endsWith('/') && (p.split('/').pop()?.includes('.') ?? false);
  return ownsSpecificityScore(literalLen, isExactFile ? 'exact_file_pat' : isGlob ? 'glob_pat' : 'dir_prefix_pat');
}

/** Computes a POSIX module-import relative path from directory `fromDir` to file `toFile`. */
export function relativePosixPath(fromDir: string, toFile: string): string {
  const splitNorm = (raw: string): string[] => {
    const clean = toPosixPath(raw).replace(/\/+$/, '');
    if (clean === '' || clean === '.') return [];
    const segs: string[] = [];
    for (const s of clean.split('/')) {
      if (s === '' || s === '.') continue;
      if (s === '..' && segs.length > 0 && segs[segs.length - 1] !== '..') {
        segs.pop();
      } else {
        segs.push(s);
      }
    }
    return segs;
  };
  const fromSegs = splitNorm(fromDir);
  const toSegs = splitNorm(toFile);
  let common = 0;
  while (common < fromSegs.length && common < toSegs.length && fromSegs[common] === toSegs[common]) {
    common++;
  }
  const ups = Array.from({ length: fromSegs.length - common }, () => '..');
  const tail = toSegs.slice(common);
  const rel = [...ups, ...tail].join('/');
  return ups.length === 0 ? `./${rel}` : rel;
}

const CONVENTIONAL_GENERATED_FILE_RE = /(?:^|\/)[^/]+\.generated\.(?:[mc]?[jt]sx?|d\.[mc]?ts|pyi?|rs)$/i;

/** Returns `true` for conventionally named generated files (`*.generated.{ts,js,d.ts,py,rs,...}`). */
export function isConventionalGeneratedFilePath(normPath: string): boolean {
  return CONVENTIONAL_GENERATED_FILE_RE.test(toPosixPath(normPath));
}
