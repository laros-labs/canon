/**
 * Canon 0.10 contextual declaration parsers: `const`, `mixin`, and `view`.
 *
 * Pure module (zero `node:` / `bun:` / `typescript` imports).
 * All keywords (`const`, `mixin`, `view`, `of`, `keep`, `drop`, `redact`,
 * `compute`, `as`) are parsed contextually so `KEYWORD_LIST` stays at 115.
 */

import type { ConstDecl, EntityField, IdentNode, MixinDecl, Param, StringNode, TypeExpr, ViewDecl, ViewFieldClause } from '../ast.ts';
import { makeSpan } from '../diagnostics.ts';
import { parseMixinSpread } from './decls-types-entities.ts';
import { parseCodecOpts } from './header.ts';
import { parseExpr } from './expr.ts';
import type { ParserCursor } from './state.ts';
import { parseParamList, parseTypeExpr, parseTypeRef } from './types.ts';

const UPPER_SNAKE_RE = /^[A-Z][A-Z0-9_]*$/;
const SNAKE_RE = /^[a-z][a-z0-9_]*$/;

function atCtxWord(p: ParserCursor, word: string, offset = 0): boolean {
  const t = p.peek(offset);
  return t.kind === 'ident' && t.text === word;
}

function expectConstIdent(p: ParserCursor): IdentNode {
  const tok = p.peek();
  if (tok.kind === 'ident' && (UPPER_SNAKE_RE.test(tok.text) || SNAKE_RE.test(tok.text))) {
    p.advance();
    return { name: tok.text, span: tok.span };
  }
  p.errorAt(
    'E108',
    tok.span,
    `Const name must be UPPER_SNAKE_CASE or snake_case, got ${p.describeToken(tok)}.`,
  );
  if (tok.kind === 'ident' || tok.kind === 'kw') p.advance();
  return { name: tok.kind === 'ident' ? tok.text : '__error__', span: tok.span };
}

/** Parses `[pub] const NAME: Type [because "..."] = expr`. */
export function parseConstDecl(p: ParserCursor): ConstDecl {
  const startTok = p.advance(); // contextual 'const'
  const name = expectConstIdent(p);
  p.expectPunct(':');
  const type = parseTypeExpr(p);
  let because: StringNode | undefined;
  if (p.matchKw('because')) {
    because = p.expectString();
  }
  p.expectPunct('=');
  const value = parseExpr(p, true);
  return {
    kind: 'ConstDecl',
    name,
    type,
    ...(because !== undefined ? { because } : {}),
    value,
    span: makeSpan(startTok.span.start, value.span.end),
  };
}

/** Parses `[pub] mixin Name { [ghost] [static | var] field: Type [= default], ... ...OtherMixin }`. */
export function parseMixinDecl(p: ParserCursor): MixinDecl {
  const startTok = p.advance(); // contextual 'mixin'
  const name = p.expectIdent('pascal', 'Mixin name');
  p.expectPunct('{');
  const fields: EntityField[] = [];
  const mixins: { readonly target: TypeExpr; readonly span: SpanLike }[] = [];
  while (!p.atPunct('}') && !p.atEof()) {
    const before = p.pos;
    const spread = parseMixinSpread(p, before);
    if (spread !== null) {
      mixins.push(spread);
      continue;
    }
    const fStart = p.peek().span.start;
    let isGhost = false;
    if (!p.atFieldColonAhead() && p.matchKw('ghost')) isGhost = true;
    let isKey = false;
    const tokAfterGhost = p.peek();
    if (
      tokAfterGhost.kind === 'ident' &&
      tokAfterGhost.text === 'key' &&
      !p.atFieldColonAhead(1) &&
      p.atContextualIdent(1) &&
      p.atPunct(':', 2)
    ) {
      p.advance();
      isKey = true;
    }
    let mutability: 'static' | 'var' = 'static';
    let explicitMutability = false;
    if (!isKey && !p.atFieldColonAhead() && p.matchKw('static')) {
      mutability = 'static';
      explicitMutability = true;
    } else if (!isKey && !p.atFieldColonAhead() && p.matchKw('var')) {
      mutability = 'var';
      explicitMutability = true;
    }
    const fName = p.expectFieldName(true);
    p.expectPunct(':');
    const fType = parseTypeExpr(p);
    const defaultValue = p.matchPunct('=') ? parseExpr(p, true) : undefined;
    p.matchPunct(',');
    fields.push({
      ...(isGhost ? { isGhost: true } : {}),
      ...(isKey ? { isKey: true } : {}),
      mutability,
      explicitMutability,
      name: fName,
      type: fType,
      ...(defaultValue !== undefined ? { defaultValue } : {}),
      span: makeSpan(fStart, defaultValue?.span.end ?? fType.span.end),
    });
    if (p.pos === before) p.advance();
  }
  const end = p.expectPunct('}').span.end;
  return {
    kind: 'MixinDecl',
    name,
    fields,
    ...(mixins.length > 0 ? { mixins } : {}),
    span: makeSpan(startTok.span.start, end),
  };
}

type SpanLike = ConstDecl['span'];

function isViewClauseStart(p: ParserCursor): boolean {
  return atCtxWord(p, 'keep') || atCtxWord(p, 'drop') || atCtxWord(p, 'redact') || atCtxWord(p, 'compute');
}

/** Parses `[pub] view ViewName of SrcTypeRef [for (p: T, ...)] [codec with { ... }] because "..." ["DEC"] { ... }`. */
export function parseViewDecl(p: ParserCursor): ViewDecl {
  const startTok = p.advance(); // contextual 'view'
  const name = p.expectIdent('pascal', 'View name');
  if (atCtxWord(p, 'of')) {
    p.advance();
  } else {
    const tok = p.peek();
    p.errorAt('E101', tok.span, `Expected "of" after view name "${name.name}", got ${p.describeToken(tok)}.`);
  }
  const source = parseTypeRef(p);
  let params: readonly Param[] = [];
  if (p.matchKw('for')) {
    p.expectPunct('(');
    params = p.atPunct(')') ? [] : parseParamList(p);
    p.expectPunct(')');
  }
  const codecOpts = p.matchKw('codec') ? parseCodecOpts(p) : undefined;
  const becauseRes = p.expectBecause();
  p.expectPunct('{');
  const clauses: ViewFieldClause[] = [];
  while (!p.atPunct('}') && !p.atEof()) {
    const before = p.pos;
    while (p.matchPunct(';') || p.matchPunct(',')) {
      // Allow optional clause separators
    }
    if (p.atPunct('}') || p.atEof()) break;
    if (atCtxWord(p, 'keep')) {
      const kTok = p.advance();
      while (!p.atPunct('}') && !p.atPunct(';') && !p.atEof()) {
        if (clauses.length > 0 && isViewClauseStart(p) && !p.atFieldColonAhead()) break;
        const field = p.expectFieldName(true);
        let wireAlias: IdentNode | undefined;
        if (atCtxWord(p, 'as')) {
          p.advance();
          wireAlias = p.expectFieldName(true);
        }
        clauses.push({
          kind: 'keep',
          field,
          ...(wireAlias !== undefined ? { wireAlias } : {}),
          span: makeSpan(kTok.span.start, wireAlias?.span.end ?? field.span.end),
        });
        if (!p.matchPunct(',')) break;
        if (isViewClauseStart(p)) break;
      }
      p.matchPunct(';');
    } else if (atCtxWord(p, 'drop')) {
      const dTok = p.advance();
      while (!p.atPunct('}') && !p.atPunct(';') && !p.atEof()) {
        const field = p.expectFieldName(true);
        clauses.push({ kind: 'drop', field, span: makeSpan(dTok.span.start, field.span.end) });
        if (!p.matchPunct(',')) break;
        if (isViewClauseStart(p)) break;
      }
      p.matchPunct(';');
    } else if (atCtxWord(p, 'redact')) {
      const rTok = p.advance();
      const field = p.expectFieldName(true);
      let outType: TypeExpr | undefined;
      if (atCtxWord(p, 'as')) {
        p.advance();
        outType = parseTypeExpr(p);
      }
      p.expectKw('when');
      const whenExpr = parseExpr(p, true);
      if (outType !== undefined || p.atPunct('=>')) {
        p.expectPunct('=>');
        const thenExpr = parseExpr(p, true);
        p.expectKw('else');
        const elseExpr = parseExpr(p, true);
        clauses.push({
          kind: 'redact',
          field,
          ...(outType !== undefined ? { outType } : {}),
          whenExpr,
          thenExpr,
          elseExpr,
          shorthand: false,
          span: makeSpan(rTok.span.start, elseExpr.span.end),
        });
      } else {
        clauses.push({
          kind: 'redact',
          field,
          whenExpr,
          shorthand: true,
          span: makeSpan(rTok.span.start, whenExpr.span.end),
        });
      }
      p.matchPunct(';');
      p.matchPunct(',');
    } else if (atCtxWord(p, 'compute')) {
      const cTok = p.advance();
      const cName = p.expectFieldName(true);
      p.expectPunct(':');
      const cType = parseTypeExpr(p);
      let cBecause: StringNode | undefined;
      if (p.matchKw('because')) {
        cBecause = p.expectString();
      }
      p.expectPunct('=');
      const expr = parseExpr(p, true);
      clauses.push({
        kind: 'compute',
        name: cName,
        type: cType,
        ...(cBecause !== undefined ? { because: cBecause } : {}),
        expr,
        span: makeSpan(cTok.span.start, expr.span.end),
      });
      p.matchPunct(';');
      p.matchPunct(',');
    } else {
      const bad = p.peek();
      p.errorAt('E101', bad.span, `Expected "keep", "drop", "redact", or "compute" inside view "${name.name}", got ${p.describeToken(bad)}.`);
      p.advance();
    }
    if (p.pos === before) p.advance();
  }
  const end = p.expectPunct('}').span.end;
  return {
    kind: 'ViewDecl',
    name,
    source,
    params,
    ...(codecOpts !== undefined ? { codecOpts } : {}),
    because: becauseRes.because,
    ...(becauseRes.decisions !== undefined ? { decisions: becauseRes.decisions } : {}),
    clauses,
    span: makeSpan(startTok.span.start, end),
  };
}
