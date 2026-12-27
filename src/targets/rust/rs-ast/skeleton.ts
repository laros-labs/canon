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
function unwrapGroup(toks: readonly string[]): string[] {
  let out = [...toks];
  while (out.length >= 2 && out[0] === '(' && out[out.length - 1] === ')') {
    let depth = 0;
    let wrapsAll = true;
    for (let i = 0; i < out.length - 1; i++) {
      if (out[i] === '(') depth++;
      else if (out[i] === ')') depth--;
      if (depth === 0) { wrapsAll = false; break; }
    }
    if (!wrapsAll) break;
    out = out.slice(1, -1);
  }
  return out;
}

function splitTopLevel(toks: readonly string[], sep: string): string[][] | null {
  const parts: string[][] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    if (t === '(' || t === '[' || t === '{') depth++;
    else if (t === ')' || t === ']' || t === '}') depth--;
    else if (depth === 0 && t === sep) {
      parts.push(toks.slice(start, i));
      start = i + 1;
    }
  }
  if (parts.length === 0) return null;
  parts.push(toks.slice(start));
  return parts;
}

function isZeroToken(raw: string): boolean {
  return /^0(?:_?0)*(?:[iu](?:8|16|32|64|128|size))?$/.test(raw);
}

function findReceiverStart(toks: readonly string[], endIdx: number): number {
  let i = endIdx - 1;
  while (i >= 0) {
    const t = toks[i]!;
    if (t === ')' || t === ']') {
      const open = t === ')' ? '(' : '[';
      let d = 1;
      i--;
      while (i >= 0 && d > 0) {
        if (toks[i] === t) d++;
        else if (toks[i] === open) d--;
        i--;
      }
      continue;
    }
    if (t === 'ID' || t === '.' || t === '::') {
      i--;
      continue;
    }
    break;
  }
  return i + 1;
}

function blockEndsWithReturn(toks: readonly string[]): boolean {
  const stmts = splitTopLevel(toks, ';') ?? [toks];
  for (let i = stmts.length - 1; i >= 0; i--) {
    const s = stmts[i]!;
    if (s.length === 0) continue;
    return s[0] === 'return';
  }
  return false;
}

function rewriteCondOrMatches(toks: readonly string[], raws: readonly string[]): string[] {
  const unwrapped = unwrapGroup(toks);
  const startOff = toks.length > unwrapped.length ? Math.floor((toks.length - unwrapped.length) / 2) : 0;
  const rUnw = raws.slice(startOff, startOff + unwrapped.length);
  if (rUnw[0] === 'matches' && unwrapped[1] === '!' && unwrapped[2] === '(' && unwrapped[unwrapped.length - 1] === ')') {
    const inner = splitTopLevel(unwrapped.slice(3, -1), ',');
    if (inner !== null && inner.length === 2) {
      const lhs = inner[0]!.join('');
      const alts = splitTopLevel(inner[1]!, '|') ?? [inner[1]!];
      return ['MATCHES_EQ', lhs, 'IN', ...alts.map(() => 'PAT')];
    }
  }
  const orTop = splitTopLevel(unwrapped, '||');
  const rOrTop = splitTopLevel(rUnw, '||');
  if (orTop !== null && orTop.length >= 2 && rOrTop !== null && rOrTop.length === orTop.length) {
    const eqTargets: string[] = [];
    let firstRawLhs: string | null = null;
    let firstNormLhs: string | null = null;
    let allEq = true;
    for (let k = 0; k < orTop.length; k++) {
      const p = unwrapGroup(orTop[k]!);
      const rp = unwrapGroup(rOrTop[k]!);
      const eqIdx = p.indexOf('==');
      if (eqIdx <= 0 || eqIdx >= p.length - 1 || rp[eqIdx] !== '==') { allEq = false; break; }
      const rawLhs = rp.slice(0, eqIdx).join('');
      const normLhs = p.slice(0, eqIdx).join('');
      const rhs = p.slice(eqIdx + 1).join('');
      if (firstRawLhs === null) {
        firstRawLhs = rawLhs;
        firstNormLhs = normLhs;
      } else if (firstRawLhs !== rawLhs) {
        allEq = false;
        break;
      }
      eqTargets.push(rhs);
    }
    if (allEq && firstNormLhs !== null) {
      return ['MATCHES_EQ', firstNormLhs, 'IN', ...eqTargets.map(() => 'PAT')];
    }
  }
  return [...toks];
}

function canonicalizeSemanticTokens(
  raw: readonly string[],
  rawValues: readonly string[],
  rawBoolValues: readonly (boolean | null)[],
): readonly string[] {
  // Rewrite `x == true` -> `x`, `x.flag == false` -> `! x.flag`, `x != true` -> `! x`, `x != false` -> `x`
  const out: string[] = [];
  const outRaw: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const tok = raw[i]!;
    const next = raw[i + 1];
    const bVal = rawBoolValues[i + 2];
    if ((next === '==' || next === '!=') && bVal !== null && bVal !== undefined) {
      const keepPos = (next === '==' && bVal) || (next === '!=' && !bVal);
      if (keepPos) {
        out.push(tok);
        outRaw.push(rawValues[i]!);
      } else {
        out.push(tok);
        outRaw.push(rawValues[i]!);
        const start = findReceiverStart(out, out.length);
        out.splice(start, 0, '!');
        outRaw.splice(start, 0, '!');
      }
      i += 2;
      continue;
    }
    out.push(tok);
    outRaw.push(rawValues[i]!);
  }

  // Rewrite `.iter().filter(p).count() > 0` -> `.iter().any(p)` (and `== 0` -> `!<recv>.iter().any(p)`)
  const filtered: string[] = [];
  const filteredRaw: string[] = [];
  for (let i = 0; i < out.length; i++) {
    if (
      out[i] === '.' && outRaw[i + 1] === 'iter' && out[i + 2] === '(' && out[i + 3] === ')' &&
      out[i + 4] === '.' && outRaw[i + 5] === 'filter' && out[i + 6] === '('
    ) {
      let depth = 0;
      let closeIdx = -1;
      for (let j = i + 6; j < out.length; j++) {
        if (out[j] === '(') depth++;
        else if (out[j] === ')') { depth--; if (depth === 0) { closeIdx = j; break; } }
      }
      if (
        closeIdx > 0 && out[closeIdx + 1] === '.' && outRaw[closeIdx + 2] === 'count' &&
        out[closeIdx + 3] === '(' && out[closeIdx + 4] === ')' &&
        ((out[closeIdx + 5] === '>' && out[closeIdx + 6] === 'NUM') || (out[closeIdx + 5] === '==' && out[closeIdx + 6] === 'NUM')) &&
        isZeroToken(outRaw[closeIdx + 6] ?? '')
      ) {
        if (out[closeIdx + 5] === '==') {
          const recvStart = findReceiverStart(filtered, filtered.length);
          filtered.splice(recvStart, 0, '!');
          filteredRaw.splice(recvStart, 0, '!');
        }
        filtered.push('.', 'ID', '(', ')', '.', 'ID', ...out.slice(i + 6, closeIdx + 1));
        filteredRaw.push('.', 'iter', '(', ')', '.', 'any', ...outRaw.slice(i + 6, closeIdx + 1));
        i = closeIdx + 6;
        continue;
      }
    }
    filtered.push(out[i]!);
    filteredRaw.push(outRaw[i]!);
  }

  // Normalize simple `if C { return A ; } B` -> `if C { A } else { B }` (only if `then` ends with `return`)
  let norm = filtered;
  let normRaw = filteredRaw;
  if (norm[0] === 'if') {
    const braceStart = norm.indexOf('{');
    if (braceStart > 1) {
      let depth = 0;
      let braceEnd = -1;
      for (let j = braceStart; j < norm.length; j++) {
        if (norm[j] === '{') depth++;
        else if (norm[j] === '}') { depth--; if (depth === 0) { braceEnd = j; break; } }
      }
      const condNorm = rewriteCondOrMatches(norm.slice(1, braceStart), normRaw.slice(1, braceStart));
      if (braceEnd > braceStart && braceEnd + 1 < norm.length && norm[braceEnd + 1] !== 'else') {
        const rawThen = norm.slice(braceStart + 1, braceEnd);
        if (blockEndsWithReturn(rawThen)) {
          const thenToks = rawThen.filter(t => t !== 'return' && t !== ';');
          const elseToks = norm.slice(braceEnd + 1).filter(t => t !== 'return' && t !== ';');
          norm = ['if', ...condNorm, '{', ...thenToks, '}', 'else', '{', ...elseToks, '}'];
          normRaw = norm;
        }
      } else if (braceEnd > braceStart && norm[braceEnd + 1] === 'else') {
        const thenToks = norm.slice(braceStart + 1, braceEnd).filter(t => t !== 'return' && t !== ';');
        const rest = norm.slice(braceEnd + 1).filter(t => t !== 'return' && t !== ';');
        norm = ['if', ...condNorm, '{', ...thenToks, '}', ...rest];
        normRaw = norm;
      }
    }
  }

  // Normalize De Morgan `!(a && b)` -> `! a || ! b` and `!(a || b)` -> `! a && ! b`
  const demorgan: string[] = [];
  for (let i = 0; i < norm.length; i++) {
    if (norm[i] === '!' && norm[i + 1] === '(') {
      let depth = 0;
      let closeIdx = -1;
      for (let j = i + 1; j < norm.length; j++) {
        if (norm[j] === '(') depth++;
        else if (norm[j] === ')') { depth--; if (depth === 0) { closeIdx = j; break; } }
      }
      if (closeIdx > i + 2) {
        const inner = unwrapGroup(norm.slice(i + 2, closeIdx));
        const andParts = splitTopLevel(inner, '&&');
        const orParts = andParts === null ? splitTopLevel(inner, '||') : null;
        if (andParts !== null && andParts.length >= 2) {
          for (let k = 0; k < andParts.length; k++) {
            if (k > 0) demorgan.push('||');
            demorgan.push('!', ...andParts[k]!);
          }
          i = closeIdx;
          continue;
        }
        if (orParts !== null && orParts.length >= 2) {
          for (let k = 0; k < orParts.length; k++) {
            if (k > 0) demorgan.push('&&');
            demorgan.push('!', ...orParts[k]!);
          }
          i = closeIdx;
          continue;
        }
      }
    }
    demorgan.push(norm[i]!);
  }

  return rewriteCondOrMatches(demorgan, demorgan.length === normRaw.length ? normRaw : demorgan);
}

export function buildNormalizedTokens(tokens: readonly RsToken[]): readonly string[] {
  const out: string[] = [];
  const rawValues: string[] = [];
  const boolVals: (boolean | null)[] = [];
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
      rawValues.push('FN_CHILD');
      boolVals.push(null);
      while (i < tokens.length && tokens[i]?.value !== '{' && tokens[i]?.value !== ';') i++;
      if (tokens[i]?.value === '{') i = findMatchingDelim(tokens, i, '{', '}');
      continue;
    }
    const norm = normalizeToken(t);
    if (norm !== null) {
      out.push(norm);
      rawValues.push(t.value);
      boolVals.push(t.kind === 'keyword' && t.value === 'true' ? true : t.kind === 'keyword' && t.value === 'false' ? false : null);
    }
  }
  return canonicalizeSemanticTokens(out, rawValues, boolVals);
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

export function collectFnDecls(
  items: readonly RsItem[],
  prefix: string,
  out: Array<{ fn: RsFnDecl; qualified: string }>,
  skipCfgTest = false,
): void {
  for (const item of items) {
    if (item.kind === 'fn' && item.hasBody && !(skipCfgTest && item.isCfgTest)) {
      out.push({ fn: item, qualified: prefix ? `${prefix}::${item.name}` : item.name });
    } else if (item.kind === 'impl') {
      const implName = item.traitPath ? `<${item.selfType} as ${item.traitPath}>` : item.selfType;
      collectFnDecls(item.items, prefix ? `${prefix}::${implName}` : implName, out, skipCfgTest);
    } else if (item.kind === 'mod' && item.isInline && !(skipCfgTest && item.isCfgTest)) {
      collectFnDecls(item.items, prefix ? `${prefix}::${item.name}` : item.name, out, skipCfgTest);
    } else if (item.kind === 'trait') {
      collectFnDecls(item.items, prefix ? `${prefix}::${item.name}` : item.name, out, skipCfgTest);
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
