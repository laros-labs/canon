import { findMatchingDelim, isIdentLike, isPathIdent, mergeSpan } from './parser-common.ts';
import type {
  RsCallExpr,
  RsIdentRef,
  RsLocalBinding,
  RsLocalBindingKind,
  RsMatchArm,
  RsMatchExpr,
  RsParam,
  RsPattern,
  RsSpan,
  RsToken,
} from './types.ts';

function tokText(tokens: readonly RsToken[], start: number, end: number): string {
  return tokens
    .slice(start, end)
    .filter(t => t.kind !== 'eof' && t.kind !== 'comment' && t.kind !== 'doc_outer' && t.kind !== 'doc_inner')
    .map(t => t.raw)
    .join(' ')
    .replace(/\s+::\s+/g, '::')
    .replace(/\s*,\s*/g, ', ')
    .replace(/\s*\(\s*/g, '(')
    .replace(/\s*\)\s*/g, ')')
    .trim();
}

function parseSinglePattern(tokens: readonly RsToken[], start: number, end: number): RsPattern {
  const first = tokens[start];
  const last = tokens[end - 1];
  const span: RsSpan = first && last ? mergeSpan(first.span, last.span) : { start: 0, end: 0, line: 1, col: 1, endLine: 1, endCol: 1 };
  const text = tokText(tokens, start, end);
  if (start >= end) {
    return { kind: 'other', text: '', bindings: [], hasWildcard: false, hasRest: false, span };
  }
  const hasRest = tokens.slice(start, end).some(t => t.kind === 'punct' && t.value === '..');
  if (end - start === 1 && first!.value === '_') {
    return { kind: 'wildcard', text: '_', bindings: [], hasWildcard: true, hasRest: false, span };
  }
  // Collect bindings inside pattern
  const bindings: string[] = [];
  let path: string | undefined;
  for (let i = start; i < end; i++) {
    const t = tokens[i]!;
    if (t.kind === 'keyword' && (t.value === 'mut' || t.value === 'ref')) continue;
    if (isPathIdent(t)) {
      const next = tokens[i + 1];
      if (!path && (next?.value === '::' || next?.value === '(' || next?.value === '{' || (t.value[0] && t.value[0] >= 'A' && t.value[0] <= 'Z'))) {
        const segs = [t.value];
        let j = i;
        while (j + 2 < end && tokens[j + 1]?.value === '::' && isPathIdent(tokens[j + 2])) {
          segs.push(tokens[j + 2]!.value);
          j += 2;
        }
        path = segs.join('::');
        i = j;
        continue;
      }
      const prev = tokens[i - 1];
      if (prev?.value !== '::' && t.value !== '_' && t.kind !== 'keyword') {
        bindings.push(t.value);
      }
    }
  }
  const hasOpenParen = tokens.slice(start, end).some(t => t.kind === 'punct' && t.value === '(');
  const hasOpenBrace = tokens.slice(start, end).some(t => t.kind === 'punct' && t.value === '{');
  const isLit = end - start === 1 && (first!.kind === 'number' || first!.kind === 'string' || first!.kind === 'char' || first!.value === 'true' || first!.value === 'false');
  const kind: RsPattern['kind'] = isLit
    ? 'literal'
    : path && hasOpenParen
      ? 'tuple_struct'
      : path && hasOpenBrace
        ? 'struct'
        : path
          ? 'path'
          : first!.value === '('
            ? 'tuple'
            : first!.value === '['
              ? 'slice'
              : bindings.length === 1 && end - start <= 3
                ? 'ident'
                : 'other';

  const hasWildcard = kind === 'ident' && !path && bindings.length === 1;
  return { kind, text, ...(path ? { path } : {}), bindings, hasWildcard, hasRest, span };
}

function splitOrPatterns(tokens: readonly RsToken[], start: number, end: number): RsPattern[] {
  const parts: RsPattern[] = [];
  let depth = 0;
  let segStart = start;
  for (let i = start; i < end; i++) {
    const t = tokens[i]!;
    if (t.kind === 'punct' && (t.value === '(' || t.value === '[' || t.value === '{')) depth++;
    else if (t.kind === 'punct' && (t.value === ')' || t.value === ']' || t.value === '}')) depth--;
    else if (depth === 0 && t.kind === 'punct' && t.value === '|') {
      if (i > segStart) parts.push(parseSinglePattern(tokens, segStart, i));
      segStart = i + 1;
    }
  }
  if (end > segStart) parts.push(parseSinglePattern(tokens, segStart, end));
  return parts;
}

function parseMatchArms(tokens: readonly RsToken[], start: number, end: number): RsMatchArm[] {
  const arms: RsMatchArm[] = [];
  let i = start;
  while (i < end) {
    // Skip attributes on match arms
    if (tokens[i]?.kind === 'punct' && tokens[i]?.value === '#' && tokens[i + 1]?.value === '[') {
      i = findMatchingDelim(tokens, i + 1, '[', ']') + 1;
      continue;
    }
    const armStart = i;
    let depth = 0;
    let arrowIdx = -1;
    let ifIdx = -1;
    while (i < end) {
      const t = tokens[i]!;
      if (t.kind === 'punct' && (t.value === '(' || t.value === '[' || t.value === '{')) depth++;
      else if (t.kind === 'punct' && (t.value === ')' || t.value === ']' || t.value === '}')) depth--;
      else if (depth === 0 && t.kind === 'keyword' && t.value === 'if' && ifIdx === -1) ifIdx = i;
      else if (depth === 0 && t.kind === 'punct' && t.value === '=>') { arrowIdx = i; break; }
      i++;
    }
    if (arrowIdx === -1) break;
    const patEnd = ifIdx !== -1 ? ifIdx : arrowIdx;
    const patterns = splitOrPatterns(tokens, armStart, patEnd);
    const guard = ifIdx !== -1 ? tokText(tokens, ifIdx + 1, arrowIdx) : undefined;

    const bodyStart = arrowIdx + 1;
    let bodyEnd = bodyStart;
    if (tokens[bodyStart]?.kind === 'punct' && tokens[bodyStart]?.value === '{') {
      bodyEnd = findMatchingDelim(tokens, bodyStart, '{', '}') + 1;
      i = bodyEnd;
      if (tokens[i]?.kind === 'punct' && tokens[i]?.value === ',') i++;
    } else {
      let bDepth = 0;
      while (bodyEnd < end) {
        const t = tokens[bodyEnd]!;
        if (t.kind === 'punct' && (t.value === '(' || t.value === '[' || t.value === '{')) bDepth++;
        else if (t.kind === 'punct' && (t.value === ')' || t.value === ']' || t.value === '}')) bDepth--;
        else if (bDepth === 0 && t.kind === 'punct' && t.value === ',') break;
        bodyEnd++;
      }
      i = bodyEnd + 1;
    }
    const bFirst = tokens[bodyStart];
    const bLast = tokens[Math.max(bodyStart, bodyEnd - 1)];
    const bodySpan = bFirst && bLast ? mergeSpan(bFirst.span, bLast.span) : tokens[arrowIdx]!.span;
    const armSpan = mergeSpan(tokens[armStart]!.span, bodySpan);
    arms.push({
      patterns,
      ...(guard !== undefined ? { guard } : {}),
      bodySpan,
      bodyTokens: tokens.slice(bodyStart, bodyEnd),
      span: armSpan,
    });
  }
  return arms;
}

export function extractMatchExprs(tokens: readonly RsToken[]): RsMatchExpr[] {
  const results: RsMatchExpr[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.kind === 'keyword' && tok.value === 'match') {
      const scrutStart = i + 1;
      let j = scrutStart;
      let depth = 0;
      while (j < tokens.length) {
        const t = tokens[j]!;
        if (t.kind === 'punct' && (t.value === '(' || t.value === '[')) depth++;
        else if (t.kind === 'punct' && (t.value === ')' || t.value === ']')) depth--;
        else if (depth === 0 && t.kind === 'punct' && t.value === '{') break;
        j++;
      }
      if (tokens[j]?.value !== '{') continue;
      const closeBrace = findMatchingDelim(tokens, j, '{', '}');
      const scrutinee = tokText(tokens, scrutStart, j);
      const arms = parseMatchArms(tokens, j + 1, closeBrace);
      const hasWildcard = arms.some(a => a.guard === undefined && a.patterns.some(p => p.hasWildcard));
      results.push({ kind: 'match', scrutinee, arms, hasWildcard, span: mergeSpan(tok.span, tokens[closeBrace]!.span) });
    } else if (isIdentLike(tok) && tok.value === 'matches' && tokens[i + 1]?.value === '!' && tokens[i + 2]?.value === '(') {
      const closeParen = findMatchingDelim(tokens, i + 2, '(', ')');
      let commaIdx = -1;
      let depth = 0;
      for (let j = i + 3; j < closeParen; j++) {
        const t = tokens[j]!;
        if (t.kind === 'punct' && (t.value === '(' || t.value === '[' || t.value === '{')) depth++;
        else if (t.kind === 'punct' && (t.value === ')' || t.value === ']' || t.value === '}')) depth--;
        else if (depth === 0 && t.kind === 'punct' && t.value === ',') { commaIdx = j; break; }
      }
      if (commaIdx !== -1) {
        const scrutinee = tokText(tokens, i + 3, commaIdx);
        let ifIdx = -1;
        let pDepth = 0;
        for (let j = commaIdx + 1; j < closeParen; j++) {
          const t = tokens[j]!;
          if (t.kind === 'punct' && (t.value === '(' || t.value === '[' || t.value === '{')) pDepth++;
          else if (t.kind === 'punct' && (t.value === ')' || t.value === ']' || t.value === '}')) pDepth--;
          else if (pDepth === 0 && t.kind === 'keyword' && t.value === 'if') { ifIdx = j; break; }
        }
        const patEnd = ifIdx !== -1 ? ifIdx : closeParen;
        const patterns = splitOrPatterns(tokens, commaIdx + 1, patEnd);
        const guard = ifIdx !== -1 ? tokText(tokens, ifIdx + 1, closeParen) : undefined;
        const span = mergeSpan(tok.span, tokens[closeParen]!.span);
        const arm: RsMatchArm = { patterns, ...(guard !== undefined ? { guard } : {}), bodySpan: span, bodyTokens: [], span };
        const hasWildcard = guard === undefined && patterns.some(p => p.hasWildcard);
        results.push({ kind: 'matches_macro', scrutinee, arms: [arm], hasWildcard, span });
      }
    }
  }
  return results;
}

function countArgs(tokens: readonly RsToken[], openParen: number, closeParen: number): number {
  let hasContent = false;
  let commas = 0;
  let depth = 0;
  for (let i = openParen + 1; i < closeParen; i++) {
    const t = tokens[i]!;
    if (t.kind === 'eof' || t.kind === 'comment') continue;
    hasContent = true;
    if (t.kind === 'punct' && (t.value === '(' || t.value === '[' || t.value === '{')) depth++;
    else if (t.kind === 'punct' && (t.value === ')' || t.value === ']' || t.value === '}')) depth--;
    else if (depth === 0 && t.kind === 'punct' && t.value === ',') commas++;
  }
  return hasContent ? commas + 1 : 0;
}

export function extractCallExprs(tokens: readonly RsToken[], initialParams: readonly RsParam[] = []): RsCallExpr[] {
  const calls: RsCallExpr[] = [];
  const scopes: Map<string, RsLocalBinding>[] = [new Map()];
  const addBinding = (name: string, kind: RsLocalBindingKind, span: RsSpan): void => {
    if (!name || name === '_') return;
    scopes[scopes.length - 1]!.set(name, { name, kind, scopeDepth: scopes.length - 1, span });
  };
  const lookup = (name: string): RsLocalBinding | undefined => {
    for (let s = scopes.length - 1; s >= 0; s--) {
      const found = scopes[s]!.get(name);
      if (found) return found;
    }
    return undefined;
  };

  for (const p of initialParams) {
    for (const n of p.localNames) addBinding(n, 'param', p.span);
  }

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.kind === 'punct' && t.value === '{') {
      scopes.push(new Map());
      continue;
    }
    if (t.kind === 'punct' && t.value === '}') {
      if (scopes.length > 1) scopes.pop();
      continue;
    }
    // `let pat = ...` / `if let pat = ...` / `while let pat = ...`
    if (t.kind === 'keyword' && t.value === 'let') {
      const prev = tokens[i - 1];
      const kind: RsLocalBindingKind = prev?.value === 'if' ? 'if_let' : prev?.value === 'while' ? 'while_let' : 'let';
      let j = i + 1;
      while (j < tokens.length && tokens[j]!.value !== ':' && tokens[j]!.value !== '=' && tokens[j]!.value !== ';') j++;
      const pat = parseSinglePattern(tokens, i + 1, j);
      for (const n of pat.bindings) addBinding(n, kind, pat.span);
      continue;
    }
    // `for pat in ...`
    if (t.kind === 'keyword' && t.value === 'for') {
      let j = i + 1;
      while (j < tokens.length && tokens[j]!.value !== 'in' && tokens[j]!.value !== '{') j++;
      const pat = parseSinglePattern(tokens, i + 1, j);
      for (const n of pat.bindings) addBinding(n, 'for', pat.span);
      continue;
    }
    // Closure `|a, b|`
    if (t.kind === 'punct' && t.value === '|' && tokens[i - 1]?.value !== '|') {
      let closeBar = -1;
      for (let j = i + 1; j < Math.min(tokens.length, i + 40); j++) {
        if (tokens[j]!.kind === 'punct' && tokens[j]!.value === '|') { closeBar = j; break; }
        if (tokens[j]!.value === ';' || tokens[j]!.value === '{' || tokens[j]!.value === '}') break;
      }
      if (closeBar !== -1) {
        for (let j = i + 1; j < closeBar; j++) {
          const p = tokens[j]!;
          if (isIdentLike(p) && tokens[j - 1]?.value !== ':' && p.value !== 'mut' && p.value !== '_') {
            addBinding(p.value, 'closure', p.span);
          }
        }
      }
    }
    // Call expression detection: `ident(...)`, `path::ident(...)`, `x.method(...)`, `macro!(...)`
    if (isPathIdent(t)) {
      const next = tokens[i + 1];
      const isMacro = next?.kind === 'punct' && next.value === '!' && tokens[i + 2]?.value === '(';
      const isDirectCall = next?.kind === 'punct' && next.value === '(';
      if (!isDirectCall && !isMacro) continue;
      if (tokens[i - 1]?.value === 'fn') continue;

      const openParen = isMacro ? i + 2 : i + 1;
      const closeParen = findMatchingDelim(tokens, openParen, '(', ')');
      const isMethod = tokens[i - 1]?.kind === 'punct' && tokens[i - 1]?.value === '.';

      const segs = [t.value];
      let sIdx = i;
      while (sIdx >= 2 && tokens[sIdx - 1]?.value === '::' && isPathIdent(tokens[sIdx - 2])) {
        segs.unshift(tokens[sIdx - 2]!.value);
        sIdx -= 2;
      }
      const callee = segs.join('::');
      const shadow = !isMethod && !isMacro && segs.length === 1 ? lookup(t.value) : undefined;
      calls.push({
        callee,
        segments: segs,
        isMethod,
        isMacro,
        argCount: countArgs(tokens, openParen, closeParen),
        shadowed: shadow !== undefined,
        ...(shadow ? { shadowKind: shadow.kind } : {}),
        span: mergeSpan(tokens[sIdx]!.span, tokens[closeParen]!.span),
      });
    }
  }
  return calls;
}

export function collectIdentRefs(tokens: readonly RsToken[]): RsIdentRef[] {
  const refs: RsIdentRef[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (!isIdentLike(t)) continue;
    if (t.value === '_') continue;
    if (tokens[i - 1]?.value === '::') continue;
    if (tokens[i + 1]?.value === '::') {
      const segs = [t.value];
      let j = i;
      while (j + 2 < tokens.length && tokens[j + 1]?.value === '::' && isPathIdent(tokens[j + 2])) {
        segs.push(tokens[j + 2]!.value);
        j += 2;
      }
      refs.push({ name: segs[segs.length - 1]!, path: segs.join('::'), span: mergeSpan(t.span, tokens[j]!.span) });
      i = j;
      continue;
    }
    refs.push({ name: t.value, span: t.span });
  }
  return refs;
}

export function getBodyLineSpan(item: { span: RsSpan; bodySpan?: RsSpan }): { startLine: number; endLine: number; lines: number } {
  const s = item.bodySpan ?? item.span;
  return { startLine: s.line, endLine: s.endLine, lines: s.endLine - s.line + 1 };
}
