/**
 * Pure wildcard/glob intersection helpers shared by `GlueOwnershipIndex` (`E825`).
 *
 * Handles `*`, `?`, `**`, `[...]` classes, and slash-less basename globs (`*.ts` matching at any depth).
 * Pure module: zero `node:*`, `bun:*`, or `typescript` imports.
 */

import { pathsOverlap } from './canon_glue_ownership.rules.canon.ts';

function sequencesIntersect(
  a: readonly string[],
  b: readonly string[],
  wildcard: string,
  elemIntersect: (x: string, y: string) => boolean,
): boolean {
  const la = a.length;
  const lb = b.length;
  const dp: boolean[][] = Array.from({ length: la + 1 }, () => Array<boolean>(lb + 1).fill(false));
  dp[0]![0] = true;
  for (let i = 0; i <= la; i++) {
    for (let j = 0; j <= lb; j++) {
      if (!dp[i]![j]) continue;
      const x = i < la ? a[i]! : undefined;
      const y = j < lb ? b[j]! : undefined;
      if (x === wildcard) dp[i + 1]![j] = true;
      if (y === wildcard) dp[i]![j + 1] = true;
      if (x === wildcard && y === wildcard) {
        dp[i + 1]![j + 1] = true;
      } else if (x === wildcard && y !== undefined) {
        dp[i]![j + 1] = true;
        dp[i + 1]![j + 1] = true;
      } else if (y === wildcard && x !== undefined) {
        dp[i + 1]![j] = true;
        dp[i + 1]![j + 1] = true;
      } else if (x !== undefined && y !== undefined && elemIntersect(x, y)) {
        dp[i + 1]![j + 1] = true;
      }
    }
  }
  return dp[la]![lb] === true;
}

function tokenizeGlobSegment(pat: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < pat.length; i++) {
    if (pat[i] === '[') {
      const end = pat.indexOf(']', i + 1);
      if (end !== -1) {
        out.push(pat.slice(i, end + 1));
        i = end;
        continue;
      }
    }
    out.push(pat[i]!);
  }
  return out;
}

function globClassMatches(tok: string, ch: string): boolean {
  if (tok.startsWith('[') && tok.endsWith(']')) {
    const inner = tok.slice(1, -1);
    const neg = inner.startsWith('!') || inner.startsWith('^');
    const body = neg ? inner.slice(1) : inner;
    let hit = false;
    for (let i = 0; i < body.length; i++) {
      if (i + 2 < body.length && body[i + 1] === '-') {
        if (ch >= body[i]! && ch <= body[i + 2]!) hit = true;
        i += 2;
      } else if (body[i] === ch) {
        hit = true;
      }
    }
    return neg ? !hit : hit;
  }
  return tok === '?' || tok === ch;
}

function globCharTokensIntersect(x: string, y: string): boolean {
  if (x === '?' || y === '?') return true;
  if (x.length === 1 && y.length === 1) return x === y;
  if (x.length === 1) return globClassMatches(y, x);
  if (y.length === 1) return globClassMatches(x, y);
  for (let c = 32; c < 127; c++) {
    const ch = String.fromCharCode(c);
    if (ch !== '/' && globClassMatches(x, ch) && globClassMatches(y, ch)) return true;
  }
  return false;
}

function segmentCharsIntersect(a: string, b: string): boolean {
  if (a === b || a === '*' || b === '*') return true;
  return sequencesIntersect(tokenizeGlobSegment(a), tokenizeGlobSegment(b), '*', globCharTokensIntersect);
}

/**
 * Returns true if two normalized path/glob entries share any concrete file path.
 * Slash-less basename globs (e.g. `*.ts`) match at any depth, consistent with `src/core/paths.ts`.
 */
export function ownershipPatternsOverlap(a: {
  readonly segments: readonly string[];
  readonly isAbsolute: boolean;
  readonly isGlob: boolean;
}, b: {
  readonly segments: readonly string[];
  readonly isAbsolute: boolean;
  readonly isGlob: boolean;
}): boolean {
  if (a.isAbsolute !== b.isAbsolute) return false;
  if (!a.isGlob && !b.isGlob) return pathsOverlap(a.segments, b.segments);
  const expand = (e: { readonly segments: readonly string[]; readonly isGlob: boolean }): readonly string[] => {
    if (!e.isGlob) return [...e.segments, '**'];
    if (e.segments.length === 1 && e.segments[0] !== '**') return ['**', e.segments[0]!];
    return e.segments;
  };
  return sequencesIntersect(expand(a), expand(b), '**', segmentCharsIntersect);
}
