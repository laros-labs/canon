import type { Span } from './diagnostics.ts';

export type TokenKind = 'kw' | 'ident' | 'int' | 'string' | 'punct' | 'eof';

export interface Token {
  readonly kind: TokenKind;
  readonly text: string;
  readonly value?: string;
  readonly span: Span;
}

/**
 * Exact 100 hard-reserved keywords specified in DESIGN.md §3.1 (alphabetical).
 * Contextual GenBounds keys (`len`, `alphabet`, `ascii_printable`, `utf8`, `digits`, `hex`)
 * are intentionally excluded so `len(x)` and variables like `digits`/`hex` parse cleanly.
 */
export const KEYWORD_LIST = [
  'action',
  'adapter',
  'all',
  'and',
  'any',
  'area',
  'assume',
  'at',
  'atom',
  'axes',
  'because',
  'binds',
  'bottom',
  'bound',
  'by',
  'canon',
  'code',
  'create',
  'destroy',
  'diff',
  'div',
  'each',
  'else',
  'entity',
  'enum',
  'err',
  'example',
  'exists',
  'expect',
  'false',
  'fn',
  'for',
  'given',
  'grid',
  'guarded',
  'historically',
  'if',
  'implies',
  'imports',
  'in',
  'inductive',
  'instances',
  'inter',
  'invariant',
  'is_err',
  'is_ok',
  'lattice',
  'law',
  'let',
  'live',
  'map_empty',
  'map_of',
  'match',
  'mod',
  'must_stay',
  'next',
  'none',
  'not',
  'ok',
  'on',
  'once',
  'only',
  'or',
  'otherwise',
  'owns',
  'partition',
  'permutation',
  'priority',
  'pure',
  'reachable',
  'record',
  'refuse',
  'requires',
  'return',
  'rule',
  'schema',
  'seeds',
  'self',
  'skip',
  'skips',
  'some',
  'state',
  'static',
  'step',
  'steps',
  'subset',
  'sweep',
  'then',
  'top',
  'true',
  'type',
  'unchanged',
  'unchanged_all',
  'union',
  'unit',
  'use',
  'var',
  'when',
  'where',
  'with',
] as const;

export const KEYWORDS: ReadonlySet<string> = new Set(KEYWORD_LIST);

/**
 * Exact 14 additional hard-reserved keywords in `canon 0.6` (alphabetical, bringing total to 114).
 * Gated in `lex()` by the `canon 0.6` header so `canon 0.5` specs remain unaffected.
 */
export const KEYWORD_LIST_V06_ADDITIONS = [
  'check',
  'choose',
  'closure',
  'closure_inclusive',
  'codec',
  'create_each',
  'depth',
  'effect',
  'env',
  'opaque',
  'query',
  'reads',
  'rec',
  'tuple',
] as const;

export const KEYWORDS_V06: ReadonlySet<string> = new Set([
  ...KEYWORD_LIST,
  ...KEYWORD_LIST_V06_ADDITIONS,
]);

export function isSnakeCase(name: string): boolean {
  return /^[a-z][a-z0-9_]*$/.test(name);
}

export function isPascalCase(name: string): boolean {
  return /^[A-Z][A-Za-z0-9]*$/.test(name);
}

/**
 * Compares two strings by Unicode scalar code-point order (UTF-32),
 * matching DESIGN.md §4.4 `<_canon` rather than JS UTF-16 code units.
 */
export function compareCodePoints(a: string, b: string): number {
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const cpA = a.codePointAt(i)!;
    const cpB = b.codePointAt(j)!;
    if (cpA !== cpB) return cpA < cpB ? -1 : 1;
    i += cpA > 0xffff ? 2 : 1;
    j += cpB > 0xffff ? 2 : 1;
  }
  if (i < a.length) return 1;
  if (j < b.length) return -1;
  return 0;
}
