import { buildTokenShingles } from '../../../core/clone-groups.ts';
import { findMatchingDelim } from './parser-common.ts';
import type { RsAstFile, RsFnDecl, RsFunctionSkeleton, RsItem, RsToken } from './types.ts';

const DEFAULT_MIN_NODES = 25;
const SHINGLE_WIDTH = 4;

const STRIPPED_KINDS = new Set(['comment', 'doc_outer', 'doc_inner', 'eof', 'lifetime']);

function skipTypeAnnotation(tokens: readonly RsToken[], start: number): number {
  let i = start;
  let depth = 0;
  while (i < tokens.length) {
    const t = tokens[i]!;
    if (t.kind === 'punct' && (t.value === '(' || t.value === '[' || t.value === '<')) depth++;
    else if (t.kind === 'punct' && (t.value === ')' || t.value === ']' || t.value === '>')) depth--;
    else if (t.kind === 'punct' && t.value === '>>' && depth >= 2) depth -= 2;
    else if (depth === 0 && t.kind === 'punct' && (t.value === '=' || t.value === ';' || t.value === ',' || t.value === '{')) break;
    i++;
  }
  return i;
}

function normalizeToken(tok: RsToken): string | null {
  if (STRIPPED_KINDS.has(tok.kind)) return null;
  if (tok.kind === 'ident' || tok.kind === 'raw_ident') return 'ID';
  if (tok.kind === 'string' || tok.kind === 'raw_string' || tok.kind === 'byte_string' || tok.kind === 'raw_byte_string' || tok.kind === 'c_string' || tok.kind === 'raw_c_string') return 'STR';
  if (tok.kind === 'char' || tok.kind === 'byte') return 'CHAR';
  if (tok.kind === 'number') return 'NUM';
  if (tok.kind === 'keyword') {
    if (tok.value === 'true' || tok.value === 'false') return 'BOOL';
    return tok.value;
  }
  return tok.value;
}

/**
 * Builds a normalized, alpha-equivalent structural skeleton from Rust function body tokens.
 * Identifiers and literals are normalized while preserving control flow, match/call structure,
 * and operators, matching Canon's TS/Python clone-detection semantics.
 */
export function buildNormalizedTokens(tokens: readonly RsToken[]): readonly string[] {
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    // Strip attributes `#[...]` inside bodies
    if (t.kind === 'punct' && t.value === '#' && tokens[i + 1]?.value === '[') {
      i = findMatchingDelim(tokens, i + 1, '[', ']');
      continue;
    }
    // Strip turbofish `::<T>`
    if (t.kind === 'punct' && t.value === '::' && tokens[i + 1]?.value === '<') {
      i = findMatchingDelim(tokens, i + 1, '<', '>');
      continue;
    }
    // Strip `let x: Type = ...` type annotations
    if (t.kind === 'punct' && t.value === ':' && tokens[i - 1]?.kind === 'ident') {
      const prev2 = tokens[i - 2];
      if (prev2?.value === 'let' || prev2?.value === 'mut') {
        i = skipTypeAnnotation(tokens, i + 1) - 1;
        continue;
      }
    }
    // Collapse nested `fn inner(...) { ... }` bodies as `FN_CHILD`
    if (t.kind === 'keyword' && t.value === 'fn') {
      out.push('FN_CHILD');
      while (i < tokens.length && tokens[i]?.value !== '{' && tokens[i]?.value !== ';') i++;
      if (tokens[i]?.value === '{') i = findMatchingDelim(tokens, i, '{', '}');
      continue;
    }
    const norm = normalizeToken(t);
    if (norm !== null) out.push(norm);
  }
  return out;
}

export function extractRustSkeleton(fn: RsFnDecl, filePath = '<input>.rs'): RsFunctionSkeleton {
  const tokens = buildNormalizedTokens(fn.bodyTokens);
  const startLine = fn.span.line;
  const endLine = fn.span.endLine;
  return {
    file: filePath,
    name: fn.name,
    line: startLine,
    endLine,
    lines: endLine - startLine + 1,
    paramCount: fn.params.length,
    nodeCount: tokens.length,
    tokens,
    exactKey: tokens.join('|'),
    shingles: buildTokenShingles(tokens, SHINGLE_WIDTH),
  };
}

function collectFnDecls(items: readonly RsItem[], prefix: string, out: Array<{ fn: RsFnDecl; qualified: string }>): void {
  for (const item of items) {
    if (item.kind === 'fn' && item.hasBody) {
      out.push({ fn: item, qualified: prefix ? `${prefix}::${item.name}` : item.name });
    } else if (item.kind === 'impl') {
      const implName = item.traitPath ? `<${item.selfType} as ${item.traitPath}>` : item.selfType;
      collectFnDecls(item.items, prefix ? `${prefix}::${implName}` : implName, out);
    } else if (item.kind === 'mod' && item.isInline) {
      collectFnDecls(item.items, prefix ? `${prefix}::${item.name}` : item.name, out);
    } else if (item.kind === 'trait') {
      collectFnDecls(item.items, prefix ? `${prefix}::${item.name}` : item.name, out);
    }
  }
}

export function extractRustFileSkeletons(
  ast: RsAstFile,
  minNodes = DEFAULT_MIN_NODES,
): readonly RsFunctionSkeleton[] {
  const fns: Array<{ fn: RsFnDecl; qualified: string }> = [];
  collectFnDecls(ast.items, '', fns);
  const results: RsFunctionSkeleton[] = [];
  for (const { fn, qualified } of fns) {
    const skel = extractRustSkeleton(fn, ast.path);
    if (skel.nodeCount >= minNodes) {
      results.push({ ...skel, name: qualified });
    }
  }
  return results;
}
