import type { Span } from './diagnostics.ts';

export type TokenKind = 'kw' | 'ident' | 'int' | 'string' | 'punct' | 'eof';

export interface Token {
  readonly kind: TokenKind;
  readonly text: string;
  readonly value?: string;
  readonly span: Span;
}

/**
 * Exact 114 hard-reserved keywords specified in DESIGN.md §3.1 (alphabetical).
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
  'check',
  'choose',
  'closure',
  'closure_inclusive',
  'code',
  'codec',
  'create',
  'create_each',
  'depth',
  'destroy',
  'diff',
  'div',
  'each',
  'effect',
  'else',
  'entity',
  'enum',
  'env',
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
  'opaque',
  'or',
  'otherwise',
  'owns',
  'partition',
  'permutation',
  'priority',
  'pure',
  'query',
  'reachable',
  'reads',
  'rec',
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
  'tuple',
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
 * Subset of `KEYWORDS` (declarations, header clauses, law tags, and metadata keywords)
 * permitted in value identifier, parameter, variant, binder, and grid header positions
 * without emitting `E104`. Core control-flow, operator, and literal keywords (`refuse`,
 * `ok`, `some`, `none`, `if`, `then`, `else`, `match`, `let`, `and`, `or`, `not`, `in`, ...)
 * remain hard-reserved (`E104`).
 */
export const CONTEXTUAL_VALUE_KEYWORDS: ReadonlySet<string> = new Set([
  'action',
  'adapter',
  'area',
  'assume',
  'atom',
  'axes',
  'binds',
  'bound',
  'check',
  'code',
  'codec',
  'depth',
  'diff',
  'effect',
  'entity',
  'enum',
  'env',
  'err',
  'example',
  'fn',
  'guarded',
  'imports',
  'inductive',
  'invariant',
  'lattice',
  'law',
  'must_stay',
  'only',
  'opaque',
  'owns',
  'partition',
  'priority',
  'pure',
  'query',
  'reachable',
  'reads',
  'rec',
  'record',
  'rule',
  'schema',
  'seeds',
  'skip',
  'skips',
  'steps',
  'subset',
  'sweep',
  'type',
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
