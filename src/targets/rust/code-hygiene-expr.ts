/**
 * Rust Pillar 1 (`W534`) token -> pure Core `CodeExprAst` lifter.
 *
 * Handles early-return `if` blocks, `if`/`else if`/`else`, `match`, `matches!`,
 * boolean/comparison/arithmetic operators, `.contains()`, `.iter().any()/.all()`,
 * `.iter().filter().count() > 0`, field access, enum variant paths, and calls.
 */

import type { CodeBinaryOp, CodeExprAst, CodeSwitchCase } from '../../core/code-hygiene/code-ast.ts';
import { findMatchingDelim } from './rs-ast/parser-common.ts';
import type { RsToken } from './rs-ast/types.ts';

const STRIP_KINDS = new Set(['comment', 'doc_outer', 'doc_inner', 'eof', 'lifetime']);

function cleanTokens(tokens: readonly RsToken[]): RsToken[] {
  const out: RsToken[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (STRIP_KINDS.has(t.kind)) continue;
    if (t.kind === 'punct' && t.value === '#' && tokens[i + 1]?.value === '[') {
      i = findMatchingDelim(tokens, i + 1, '[', ']');
      continue;
    }
    out.push(t);
  }
  return out;
}

function unquoteStr(raw: string): string {
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
    return raw.slice(1, -1);
  }
  return raw;
}

function normalizeVariantName(raw: string): string {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase();
}

function splitTopLevel(tokens: readonly RsToken[], sep: string): RsToken[][] | null {
  const parts: RsToken[][] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.kind === 'punct' && (t.value === '(' || t.value === '[' || t.value === '{')) depth++;
    else if (t.kind === 'punct' && (t.value === ')' || t.value === ']' || t.value === '}')) depth--;
    else if (depth === 0 && t.kind === 'punct' && t.value === sep) {
      parts.push(tokens.slice(start, i));
      start = i + 1;
    }
  }
  if (parts.length === 0) return null;
  parts.push(tokens.slice(start));
  return parts;
}

function stripOuterParens(tokens: readonly RsToken[]): readonly RsToken[] {
  let cur = tokens;
  while (cur.length >= 2 && cur[0]!.value === '(' && cur[cur.length - 1]!.value === ')') {
    const close = findMatchingDelim(cur, 0, '(', ')');
    if (close !== cur.length - 1) break;
    cur = cur.slice(1, -1);
  }
  return cur;
}

function stripOuterReturn(tokens: readonly RsToken[]): readonly RsToken[] {
  let cur = tokens;
  while (cur.length > 0 && cur[cur.length - 1]!.value === ';') cur = cur.slice(0, -1);
  if (cur.length > 1 && cur[0]!.kind === 'keyword' && cur[0]!.value === 'return') cur = cur.slice(1);
  return stripOuterParens(cur);
}

function parseClosureBody(tokens: readonly RsToken[]): { readonly item: string; readonly body: readonly RsToken[] } | undefined {
  const inner = stripOuterParens(tokens);
  if (inner.length < 3 || inner[0]!.value !== '|') return undefined;
  const closeBar = inner.findIndex((t, i) => i > 0 && t.value === '|');
  if (closeBar < 2) return undefined;
  let patIdx = 1;
  while (patIdx < closeBar && (inner[patIdx]!.value === '&' || inner[patIdx]!.value === '&&' || inner[patIdx]!.value === 'mut')) patIdx++;
  const itemTok = inner[patIdx];
  if (!itemTok || (itemTok.kind !== 'ident' && itemTok.kind !== 'raw_ident')) return undefined;
  return { item: itemTok.value, body: inner.slice(closeBar + 1) };
}

function parseRustIntLiteral(raw: string): bigint | undefined {
  const cleaned = raw.replace(/_/g, '').replace(/(?:i|u)(?:8|16|32|64|128|size)$/, '');
  if (/^-?(?:0x[0-9a-fA-F]+|0b[01]+|0o[0-7]+|\d+)$/.test(cleaned)) {
    try {
      return BigInt(cleaned);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function blockHasTerminalReturn(tokens: readonly RsToken[]): boolean {
  const stmts = splitTopLevel(tokens, ';');
  const parts = stmts ?? [tokens];
  for (let i = parts.length - 1; i >= 0; i--) {
    const p = parts[i]!.filter(t => !STRIP_KINDS.has(t.kind));
    if (p.length === 0) continue;
    return p[0]!.kind === 'keyword' && p[0]!.value === 'return';
  }
  return false;
}

function hasTrailingZeroArgCall(toks: readonly RsToken[], method: string): boolean {
  return (
    toks.length >= 4 &&
    toks[toks.length - 1]?.value === ')' &&
    toks[toks.length - 2]?.value === '(' &&
    toks[toks.length - 3]?.value === method &&
    toks[toks.length - 4]?.value === '.'
  );
}

function tryLiftFilterCount(tokens: readonly RsToken[], depth: number): { readonly list: CodeExprAst; readonly item: string; readonly predicate: CodeExprAst } | undefined {
  const cur = stripOuterParens(tokens);
  // Pattern: <list>.iter().filter(|x| pred).count()
  if (cur.length < 10 || !hasTrailingZeroArgCall(cur, 'count')) return undefined;
  const beforeCount = cur.slice(0, -4);
  if (beforeCount[beforeCount.length - 1]?.value !== ')') return undefined;
  let openFilter = -1;
  let d = 0;
  for (let i = beforeCount.length - 1; i >= 0; i--) {
    const v = beforeCount[i]!.value;
    if (v === ')') d++;
    else if (v === '(') {
      d--;
      if (d === 0) { openFilter = i; break; }
    }
  }
  if (openFilter < 5 || beforeCount[openFilter - 1]?.value !== 'filter' || beforeCount[openFilter - 2]?.value !== '.') return undefined;
  const recv = beforeCount.slice(0, openFilter - 2);
  if (!hasTrailingZeroArgCall(recv, 'iter')) return undefined;
  const list = parseExpr(recv.slice(0, -4), depth + 1);
  const cl = parseClosureBody(beforeCount.slice(openFilter + 1, beforeCount.length - 1));
  if (!list || !cl) return undefined;
  const predicate = parseExpr(cl.body, depth + 1);
  if (!predicate) return undefined;
  return { list, item: cl.item, predicate };
}

function tryLiftFilterCountCmp(
  leftToks: readonly RsToken[],
  op: CodeBinaryOp,
  rightToks: readonly RsToken[],
  depth: number,
): CodeExprAst | undefined {
  const right = parseExpr(rightToks, depth + 1);
  if (right?.kind === 'int') {
    const fc = tryLiftFilterCount(leftToks, depth);
    if (fc) {
      if ((op === '>' && right.value === 0n) || (op === '>=' && right.value === 1n) || (op === '!=' && right.value === 0n)) {
        return { kind: 'list_quant', op: 'any', ...fc };
      }
      if ((op === '==' && right.value === 0n) || (op === '<=' && right.value === 0n)) {
        return { kind: 'unary', op: 'not', operand: { kind: 'list_quant', op: 'any', ...fc } };
      }
    }
  }
  const left = parseExpr(leftToks, depth + 1);
  if (left?.kind === 'int') {
    const fc = tryLiftFilterCount(rightToks, depth);
    if (fc) {
      if ((op === '<' && left.value === 0n) || (op === '<=' && left.value === 1n) || (op === '!=' && left.value === 0n)) {
        return { kind: 'list_quant', op: 'any', ...fc };
      }
      if ((op === '==' && left.value === 0n) || (op === '>=' && left.value === 0n)) {
        return { kind: 'unary', op: 'not', operand: { kind: 'list_quant', op: 'any', ...fc } };
      }
    }
  }
  return undefined;
}

function parseBinaryGroup(
  rawTokens: readonly RsToken[],
  ops: readonly (readonly [string, CodeBinaryOp])[],
  next: (t: readonly RsToken[]) => CodeExprAst | undefined,
  recurse: (t: readonly RsToken[]) => CodeExprAst | undefined,
  depth = 0,
): CodeExprAst | undefined {
  const tokens = stripOuterParens(rawTokens);
  let d = 0;
  for (let i = tokens.length - 1; i >= 0; i--) {
    const t = tokens[i]!;
    if (t.kind === 'punct' && (t.value === ')' || t.value === ']' || t.value === '}')) d++;
    else if (t.kind === 'punct' && (t.value === '(' || t.value === '[' || t.value === '{')) d--;
    else if (d === 0 && t.kind === 'punct') {
      const hit = ops.find(([raw]) => raw === t.value);
      if (hit && i > 0 && i < tokens.length - 1) {
        if (hit[0] === '-' && (tokens[i - 1]?.kind === 'punct' || tokens[i - 1]?.kind === 'keyword')) continue;
        const leftToks = tokens.slice(0, i);
        const rightToks = tokens.slice(i + 1);
        if (hit[1] === '>' || hit[1] === '>=' || hit[1] === '<' || hit[1] === '<=' || hit[1] === '==' || hit[1] === '!=') {
          const quant = tryLiftFilterCountCmp(leftToks, hit[1], rightToks, depth);
          if (quant) return quant;
        }
        const left = recurse(leftToks);
        const right = recurse(rightToks);
        if (left && right) return { kind: 'binary', op: hit[1], left, right };
        return undefined;
      }
    }
  }
  return next(tokens);
}

function parsePatternValue(tokens: readonly RsToken[]): CodeExprAst | undefined {
  const cur = stripOuterParens(tokens);
  if (cur.length === 0) return undefined;
  const parenIdx = cur.findIndex(t => t.value === '(');
  if (parenIdx > 0 && findMatchingDelim(cur, parenIdx, '(', ')') === cur.length - 1) {
    const head = cur.slice(0, parenIdx);
    const last = head[head.length - 1];
    if (last && (last.kind === 'ident' || last.kind === 'raw_ident')) {
      return { kind: 'str', value: normalizeVariantName(last.value) };
    }
    return undefined;
  }
  if (cur.length === 1) {
    const t = cur[0]!;
    if (t.value === 'true' || t.value === 'false') return { kind: 'bool', value: t.value === 'true' };
    if (t.kind === 'string' || t.kind === 'raw_string') return { kind: 'str', value: unquoteStr(t.value) };
    if (t.kind === 'number') {
      const n = parseRustIntLiteral(t.value);
      if (n !== undefined) return { kind: 'int', value: n };
    }
    if (t.kind === 'ident' || t.kind === 'raw_ident') return { kind: 'str', value: normalizeVariantName(t.value) };
  }
  if (cur.length >= 3 && cur.some(t => t.value === '::')) {
    const last = cur[cur.length - 1]!;
    if (last.kind === 'ident' || last.kind === 'raw_ident') {
      return { kind: 'str', value: normalizeVariantName(last.value) };
    }
  }
  return undefined;
}

function parseIfExpr(tokens: readonly RsToken[], depth: number): CodeExprAst | undefined {
  if (tokens[0]?.value !== 'if') return undefined;
  const braceStart = tokens.findIndex(t => t.value === '{');
  if (braceStart <= 1) return undefined;
  const braceEnd = findMatchingDelim(tokens, braceStart, '{', '}');
  if (braceEnd <= braceStart) return undefined;
  const cond = parseExpr(tokens.slice(1, braceStart), depth + 1);
  const thenExpr = parseBlockOrExpr(tokens.slice(braceStart + 1, braceEnd), depth + 1);
  if (!cond || !thenExpr) return undefined;
  const rest = tokens.slice(braceEnd + 1);
  let restTrim = rest;
  while (restTrim.length > 0 && restTrim[restTrim.length - 1]!.value === ';') restTrim = restTrim.slice(0, -1);
  if (restTrim[0]?.value === 'else') {
    const afterElse = restTrim.slice(1);
    const elseExpr =
      afterElse[0]?.value === 'if'
        ? parseIfExpr(afterElse, depth + 1)
        : afterElse[0]?.value === '{'
          ? parseBlockOrExpr(afterElse.slice(1, findMatchingDelim(afterElse, 0, '{', '}')), depth + 1)
          : parseExpr(afterElse, depth + 1);
    if (!elseExpr) return undefined;
    return { kind: 'if_expr', cond, thenExpr, elseExpr };
  }
  if (restTrim.length > 0) {
    if (!blockHasTerminalReturn(tokens.slice(braceStart + 1, braceEnd))) return undefined;
    const elseExpr = parseBlockOrExpr(restTrim, depth + 1);
    if (!elseExpr) return undefined;
    return { kind: 'if_expr', cond, thenExpr, elseExpr };
  }
  return undefined;
}

function parseMatchExpr(tokens: readonly RsToken[], depth: number): CodeExprAst | undefined {
  if (tokens[0]?.value !== 'match') return undefined;
  const braceStart = tokens.findIndex(t => t.value === '{');
  if (braceStart <= 1) return undefined;
  const braceEnd = findMatchingDelim(tokens, braceStart, '{', '}');
  if (braceEnd !== tokens.length - 1) return undefined;
  const scrutinee = parseExpr(tokens.slice(1, braceStart), depth + 1);
  if (!scrutinee) return undefined;
  const body = tokens.slice(braceStart + 1, braceEnd);
  const cases: CodeSwitchCase[] = [];
  let defaultExpr: CodeExprAst | undefined;
  let i = 0;
  while (i < body.length) {
    let d = 0;
    let arrow = -1;
    for (let j = i; j < body.length; j++) {
      const t = body[j]!;
      if (t.value === '(' || t.value === '[' || t.value === '{') d++;
      else if (t.value === ')' || t.value === ']' || t.value === '}') d--;
      else if (d === 0 && t.value === '=>') { arrow = j; break; }
    }
    if (arrow < 0) return undefined;
    const patToks = body.slice(i, arrow);
    const armStart = arrow + 1;
    let armEnd = armStart;
    let nextIdx = armStart;
    if (body[armStart]?.value === '{') {
      const closeBrace = findMatchingDelim(body, armStart, '{', '}');
      if (closeBrace < armStart) return undefined;
      armEnd = closeBrace + 1;
      nextIdx = body[armEnd]?.value === ',' ? armEnd + 1 : armEnd;
    } else {
      d = 0;
      while (armEnd < body.length) {
        const t = body[armEnd]!;
        if (t.value === '(' || t.value === '[' || t.value === '{') d++;
        else if (t.value === ')' || t.value === ']' || t.value === '}') d--;
        else if (d === 0 && t.value === ',') break;
        armEnd++;
      }
      nextIdx = armEnd + 1;
    }
    const armExpr = parseBlockOrExpr(body.slice(armStart, armEnd), depth + 1);
    if (!armExpr) return undefined;
    const isWildcardOrBinder =
      patToks.length === 1 &&
      (patToks[0]!.value === '_' ||
        ((patToks[0]!.kind === 'ident' || patToks[0]!.kind === 'raw_ident') &&
          /^[a-z_][a-z0-9_]*$/.test(patToks[0]!.value) &&
          patToks[0]!.value !== 'true' &&
          patToks[0]!.value !== 'false'));
    if (isWildcardOrBinder) {
      defaultExpr = armExpr;
    } else {
      const orPats = splitTopLevel(patToks, '|') ?? [patToks];
      const vals: CodeExprAst[] = [];
      for (const op of orPats) {
        const pv = parsePatternValue(op);
        if (!pv) return undefined;
        vals.push(pv);
      }
      cases.push({ values: vals, body: armExpr });
    }
    i = nextIdx;
  }
  return { kind: 'switch_expr', scrutinee, cases, ...(defaultExpr !== undefined ? { defaultExpr } : {}) };
}

function parsePostfixOrPrimary(tokens: readonly RsToken[], depth: number): CodeExprAst | undefined {
  const cur = stripOuterParens(tokens);
  if (cur.length === 0) return undefined;
  // matches!(expr, P1 | P2)
  if (cur[0]!.value === 'matches' && cur[1]?.value === '!' && cur[2]?.value === '(' && findMatchingDelim(cur, 2, '(', ')') === cur.length - 1) {
    const parts = splitTopLevel(cur.slice(3, -1), ',');
    if (parts && parts.length === 2) {
      const target = parseExpr(parts[0]!, depth + 1);
      const alts = splitTopLevel(parts[1]!, '|') ?? [parts[1]!];
      const items = alts.map(a => parsePatternValue(a));
      if (target && items.every(x => x !== undefined)) {
        return { kind: 'in_list', negated: false, target, items: items as CodeExprAst[] };
      }
    }
    return undefined;
  }
  // Method chain `.contains(...)` / `.iter().any(...)` / `.iter().all(...)`
  let lastDot = -1;
  let d = 0;
  for (let i = cur.length - 1; i >= 0; i--) {
    const t = cur[i]!;
    if (t.value === ')' || t.value === ']' || t.value === '}') d++;
    else if (t.value === '(' || t.value === '[' || t.value === '{') d--;
    else if (d === 0 && t.value === '.') { lastDot = i; break; }
  }
  if (lastDot > 0) {
    const recv = cur.slice(0, lastDot);
    const tail = cur.slice(lastDot + 1);
    if (tail.length >= 3 && tail[1]!.value === '(' && findMatchingDelim(tail, 1, '(', ')') === tail.length - 1) {
      const mName = tail[0]!.value;
      const argToks = tail.slice(2, -1);
      if ((mName === 'any' || mName === 'all') && recv.length > 4 && recv[recv.length - 1]!.value === ')' && recv[recv.length - 2]!.value === '(' && recv[recv.length - 3]!.value === 'iter') {
        const list = parseExpr(recv.slice(0, -4), depth + 1);
        const cl = parseClosureBody(argToks);
        if (list && cl) {
          const pred = parseExpr(cl.body, depth + 1);
          if (pred) return { kind: 'list_quant', op: mName, list, item: cl.item, predicate: pred };
        }
      }
      if (mName === 'contains') {
        const list = parseExpr(recv, depth + 1);
        const argClean = argToks[0]?.value === '&' ? argToks.slice(1) : argToks;
        const val = parseExpr(argClean, depth + 1);
        if (list && val) return { kind: 'call', name: 'contains', args: [list, val] };
      }
      const list = parseExpr(recv, depth + 1);
      const args = argToks.length === 0 ? [] : (splitTopLevel(argToks, ',') ?? [argToks]).map(a => parseExpr(a, depth + 1));
      if (list && args.every(a => a !== undefined)) {
        return { kind: 'call', name: mName, args: [list, ...(args as CodeExprAst[])] };
      }
      return undefined;
    }
    if (tail.length === 1 && (tail[0]!.kind === 'ident' || tail[0]!.kind === 'raw_ident')) {
      const target = parseExpr(recv, depth + 1);
      if (target) return { kind: 'field', target, name: tail[0]!.value };
    }
  }
  // Free call `f(a, b)`
  if (cur.length >= 3 && cur[1]!.value === '(' && findMatchingDelim(cur, 1, '(', ')') === cur.length - 1) {
    const fName = cur[0]!.value;
    const inner = cur.slice(2, -1);
    const args = inner.length === 0 ? [] : (splitTopLevel(inner, ',') ?? [inner]).map(a => parseExpr(a, depth + 1));
    if (args.every(a => a !== undefined)) return { kind: 'call', name: fName, args: args as CodeExprAst[] };
    return undefined;
  }
  // Literals, vars, and enum variant paths
  if (cur.length === 1) {
    const t = cur[0]!;
    if (t.kind === 'keyword' && (t.value === 'true' || t.value === 'false')) return { kind: 'bool', value: t.value === 'true' };
    if (t.kind === 'number') {
      const n = parseRustIntLiteral(t.value);
      if (n !== undefined) return { kind: 'int', value: n };
    }
    if (t.kind === 'string' || t.kind === 'raw_string') return { kind: 'str', value: unquoteStr(t.value) };
    if (t.value === 'None') return { kind: 'null' };
    if (t.kind === 'ident' || t.kind === 'raw_ident') return { kind: 'var', name: t.value };
  }
  if (cur.length >= 3 && cur.every((t, idx) => (idx % 2 === 1 ? t.value === '::' : t.kind === 'ident' || t.kind === 'raw_ident'))) {
    return { kind: 'str', value: normalizeVariantName(cur[cur.length - 1]!.value) };
  }
  return undefined;
}

function parseUnary(tokens: readonly RsToken[], depth: number): CodeExprAst | undefined {
  const cur = stripOuterParens(tokens);
  if (cur.length >= 2 && cur[0]!.value === '!') {
    const op = parseUnary(cur.slice(1), depth + 1);
    return op ? { kind: 'unary', op: 'not', operand: op } : undefined;
  }
  if (cur.length >= 2 && cur[0]!.value === '-') {
    const op = parseUnary(cur.slice(1), depth + 1);
    return op ? { kind: 'unary', op: '-', operand: op } : undefined;
  }
  if (cur.length >= 2 && cur[0]!.value === '*') {
    return parseUnary(cur.slice(1), depth + 1);
  }
  return parsePostfixOrPrimary(cur, depth);
}

function parseExpr(tokens: readonly RsToken[], depth: number): CodeExprAst | undefined {
  if (depth > 24 || tokens.length === 0) return undefined;
  const cur = stripOuterParens(tokens);
  if (cur[0]?.value === 'if') return parseIfExpr(cur, depth);
  if (cur[0]?.value === 'match') return parseMatchExpr(cur, depth);
  const r = (t: readonly RsToken[]) => parseExpr(t, depth + 1);
  return parseBinaryGroup(cur, [['||', 'or']], t1 =>
    parseBinaryGroup(t1, [['&&', 'and']], t2 =>
      parseBinaryGroup(t2, [['==', '=='], ['!=', '!='], ['<=', '<='], ['>=', '>='], ['<', '<'], ['>', '>']], t3 =>
        parseBinaryGroup(t3, [['+', '+'], ['-', '-']], t4 =>
          parseBinaryGroup(t4, [['*', '*']], t5 => parseUnary(t5, depth + 1), r, depth),
        r, depth),
      r, depth),
    r, depth),
  r, depth);
}

function substVar(node: CodeExprAst, name: string, repl: CodeExprAst): CodeExprAst {
  switch (node.kind) {
    case 'var': return node.name === name ? repl : node;
    case 'unary': return { ...node, operand: substVar(node.operand, name, repl) };
    case 'binary': return { ...node, left: substVar(node.left, name, repl), right: substVar(node.right, name, repl) };
    case 'field': return { ...node, target: substVar(node.target, name, repl) };
    case 'call': return { ...node, args: node.args.map(a => substVar(a, name, repl)) };
    case 'in_list': return { ...node, target: substVar(node.target, name, repl), items: node.items.map(i => substVar(i, name, repl)) };
    case 'list_quant': return { ...node, list: substVar(node.list, name, repl), predicate: node.item === name ? node.predicate : substVar(node.predicate, name, repl) };
    case 'if_expr': return { ...node, cond: substVar(node.cond, name, repl), thenExpr: substVar(node.thenExpr, name, repl), elseExpr: substVar(node.elseExpr, name, repl) };
    case 'switch_expr': return {
      ...node,
      scrutinee: substVar(node.scrutinee, name, repl),
      cases: node.cases.map(c => ({ values: c.values.map(v => substVar(v, name, repl)), body: substVar(c.body, name, repl) })),
      ...(node.defaultExpr ? { defaultExpr: substVar(node.defaultExpr, name, repl) } : {}),
    };
    default: return node;
  }
}

function parseBlockOrExpr(tokens: readonly RsToken[], depth: number): CodeExprAst | undefined {
  if (depth > 24 || tokens.length === 0) return undefined;
  let cur = tokens;
  if (cur[0]?.value === '{' && findMatchingDelim(cur, 0, '{', '}') === cur.length - 1) {
    cur = cur.slice(1, -1);
  }
  while (cur.length > 0 && cur[cur.length - 1]!.value === ';') cur = cur.slice(0, -1);
  if (cur[0]?.kind === 'keyword' && cur[0]?.value === 'let') {
    const eqIdx = cur.findIndex(t => t.value === '=');
    let semiIdx = -1;
    let d = 0;
    for (let j = eqIdx + 1; eqIdx > 0 && j < cur.length; j++) {
      const v = cur[j]!.value;
      if (v === '(' || v === '[' || v === '{') d++;
      else if (v === ')' || v === ']' || v === '}') d--;
      else if (d === 0 && v === ';') { semiIdx = j; break; }
    }
    if (eqIdx >= 2 && semiIdx > eqIdx) {
      const nameTok = cur[1]!.value === 'mut' ? cur[2] : cur[1];
      if (nameTok && (nameTok.kind === 'ident' || nameTok.kind === 'raw_ident')) {
        const init = parseExpr(cur.slice(eqIdx + 1, semiIdx), depth + 1);
        const rest = parseBlockOrExpr(cur.slice(semiIdx + 1), depth + 1);
        if (init && rest) return substVar(rest, nameTok.value, init);
      }
    }
    return undefined;
  }
  if (cur[0]?.value === 'if') return parseIfExpr(cur, depth);
  if (cur[0]?.value === 'match') return parseMatchExpr(cur, depth);
  return parseExpr(stripOuterReturn(cur), depth);
}

/** Lifts a pure Rust function body token slice into Core `CodeExprAst`, or `undefined` if non-pure/unsupported. */
export function liftRustExprTokens(tokens: readonly RsToken[]): CodeExprAst | undefined {
  const cleaned = cleanTokens(tokens);
  if (cleaned.length === 0) return undefined;
  return parseBlockOrExpr(cleaned, 0);
}
