/**
 * Contextual parser for Canon 1.0 `port` declarations and `op` entries.
 * Reuses `parseContractClauses` from Slice B (`decls-extern.ts`).
 * Do NOT add `port` or `op` to the hard reserved keyword table (`E104`).
 *
 * Pure module: zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { PortDecl, PortOpDecl } from '../ast.ts';
import { makeSpan } from '../diagnostics.ts';
import { parseContractClauses } from './decls-extern.ts';
import type { ParserCursor } from './state.ts';
import { parseParamList, parseTypeExpr } from './types.ts';

function atCtxWord(p: ParserCursor, word: string): boolean {
  const t = p.peek();
  return t.kind === 'ident' && t.text === word;
}

function parsePortOpTags(p: ParserCursor): readonly ('read_only' | 'idempotent')[] {
  const tags: ('read_only' | 'idempotent')[] = [];
  while (p.atPunct('@')) {
    const atTok = p.advance();
    const tagTok = p.peek();
    if (tagTok.kind === 'ident' && (tagTok.text === 'read_only' || tagTok.text === 'idempotent')) {
      if (!tags.includes(tagTok.text)) tags.push(tagTok.text);
      p.advance();
    } else {
      p.errorAt('E101', tagTok.span, `Expected port op tag "@read_only" or "@idempotent", got ${p.describeToken(tagTok)}.`);
      if (tagTok.kind !== 'eof') p.advance();
      void atTok;
    }
  }
  return tags;
}

function parsePortOpDecl(p: ParserCursor): PortOpDecl {
  const startPos = p.peek().span.start;
  const tags = parsePortOpTags(p);
  if (!atCtxWord(p, 'op')) {
    p.errorAt('E101', p.peek().span, `Expected "op" declaration inside port body, got ${p.describeToken(p.peek())}.`);
  } else {
    p.advance();
  }
  const name = p.expectIdent('snake', 'Port operation name');
  p.expectPunct('(');
  const params = p.atPunct(')') ? [] : parseParamList(p);
  p.expectPunct(')');
  p.expectPunct('->');
  const returnType = parseTypeExpr(p);
  const contracts = parseContractClauses(p);
  const becauseRes = p.expectBecause();
  return {
    name,
    tags,
    params,
    returnType,
    contracts,
    because: becauseRes.because,
    ...(becauseRes.decisions !== undefined ? { decisions: becauseRes.decisions } : {}),
    ...(becauseRes.decisions !== undefined ? { decisionsEnd: becauseRes.endPos } : {}),
    span: makeSpan(startPos, becauseRes.endPos),
  };
}

/** Parses `[pub] port <PascalIdent> because "..." { <PortOp>* }`. */
export function parsePortDecl(p: ParserCursor): PortDecl {
  const startTok = p.advance(); // contextual 'port'
  const name = p.expectIdent('pascal', 'Port name');
  const becauseRes = p.expectBecause();
  p.expectPunct('{');
  const ops: PortOpDecl[] = [];
  while (!p.atPunct('}') && !p.atEof()) {
    ops.push(parsePortOpDecl(p));
  }
  const closeTok = p.expectPunct('}');
  return {
    kind: 'PortDecl',
    name,
    because: becauseRes.because,
    ...(becauseRes.decisions !== undefined ? { decisions: becauseRes.decisions } : {}),
    ...(becauseRes.decisions !== undefined ? { decisionsEnd: becauseRes.endPos } : {}),
    ops,
    span: makeSpan(startTok.span.start, closeTok.span.end),
  };
}
