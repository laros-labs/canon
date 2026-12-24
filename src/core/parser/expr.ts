import type { BinaryOp, Expr, FieldInit, MapEntry, MatchArm, TypeExpr } from '../ast.ts';
import { makeSpan } from '../diagnostics.ts';
import { parsePrimary } from './expr-primary.ts';
import { parsePattern } from './patterns.ts';
import type { ParserCursor } from './state.ts';
import { parseTypeExpr } from './types.ts';

function parseLeftAssoc(parseOperand: () => Expr, matchOp: () => BinaryOp | undefined): Expr {
  let left = parseOperand();
  while (true) {
    const op = matchOp();
    if (op === undefined) break;
    const right = parseOperand();
    left = { kind: 'binary', op, left, right, span: makeSpan(left.span.start, right.span.end) };
  }
  return left;
}

export function parseExpr(p: ParserCursor, allowTrailingBrace: boolean): Expr {
  if (!allowTrailingBrace) {
    return parseImplies(p, false);
  }

  if (p.matchKw('let')) {
    const start = p.prev().span.start;
    const name = p.expectContextualIdent('snake', 'Let variable');
    let type: TypeExpr | undefined;
    if (p.matchPunct(':')) {
      type = parseTypeExpr(p);
    }
    p.expectPunct('=');
    const value = parseExpr(p, true);
    p.expectPunct(';');
    const body = parseExpr(p, true);
    return { kind: 'let', name, ...(type !== undefined ? { type } : {}), value, body, span: makeSpan(start, body.span.end) };
  }

  if (p.matchKw('if')) {
    const start = p.prev().span.start;
    const cond = parseExpr(p, true);
    p.expectKw('then');
    const thenExpr = parseExpr(p, true);
    p.expectKw('else');
    const elseExpr = parseExpr(p, true);
    return { kind: 'if', cond, thenExpr, elseExpr, span: makeSpan(start, elseExpr.span.end) };
  }

  if (p.matchKw('match')) {
    const start = p.prev().span.start;
    let byPriority = false;
    if (p.matchKw('by')) {
      p.expectKw('priority');
      byPriority = true;
    }
    const scrutinee = parseExpr(p, false); // HeaderExpr
    p.expectPunct('{');
    const arms: MatchArm[] = [];
    while (p.matchPunct('|')) {
      const aStart = p.prev().span.start;
      const pattern = parsePattern(p, false);
      p.expectPunct('=>');
      const expr = parseExpr(p, true);
      arms.push({ pattern, expr, span: makeSpan(aStart, expr.span.end) });
    }
    if (arms.length === 0) {
      p.errorAt('E101', p.peek().span, 'Match expression requires at least one "| pattern => expr" arm.');
    }
    const end = p.expectPunct('}').span.end;
    return { kind: 'match', byPriority, scrutinee, arms, span: makeSpan(start, end) };
  }

  return parseImplies(p, true);
}

function parseImplies(p: ParserCursor, allowBrace: boolean): Expr {
  const left = parseOr(p, allowBrace);
  if (!p.atFieldColonAhead() && p.matchKw('implies')) {
    const right = parseImplies(p, allowBrace);
    return { kind: 'binary', op: 'implies', left, right, span: makeSpan(left.span.start, right.span.end) };
  }
  return left;
}

function parseOr(p: ParserCursor, allowBrace: boolean): Expr {
  return parseLeftAssoc(
    () => parseAnd(p, allowBrace),
    () => (!p.atFieldColonAhead() && p.matchKw('or') ? 'or' : undefined),
  );
}

function parseAnd(p: ParserCursor, allowBrace: boolean): Expr {
  return parseLeftAssoc(
    () => parseLabeledNot(p, allowBrace),
    () => (!p.atFieldColonAhead() && p.matchKw('and') ? 'and' : undefined),
  );
}

function parseLabeledNot(p: ParserCursor, allowBrace: boolean): Expr {
  if (p.matchPunct('@')) {
    const start = p.prev().span.start;
    const label = p.expectIdent('snake', 'Conjunct label');
    p.expectPunct(':');
    const expr = parseNot(p, allowBrace);
    return { kind: 'labeled', label, expr, span: makeSpan(start, expr.span.end) };
  }
  return parseNot(p, allowBrace);
}

function parsePrefixUnary(p: ParserCursor, op: 'not' | '-', matchOp: () => boolean, next: () => Expr): Expr {
  if (matchOp()) {
    const start = p.prev().span.start;
    const operand = parsePrefixUnary(p, op, matchOp, next);
    return { kind: 'unary', op, operand, span: makeSpan(start, operand.span.end) };
  }
  return next();
}

function parseNot(p: ParserCursor, allowBrace: boolean): Expr {
  return parsePrefixUnary(
    p,
    'not',
    () => p.matchKw('not'),
    () => parseCmp(p, allowBrace),
  );
}

function parseCmp(p: ParserCursor, allowBrace: boolean): Expr {
  const left = parsePipe(p, allowBrace);
  let op: BinaryOp | undefined;
  if (p.matchPunct('==')) op = '==';
  else if (p.matchPunct('!=')) op = '!=';
  else if (p.matchPunct('<')) op = '<';
  else if (p.matchPunct('<=')) op = '<=';
  else if (p.matchPunct('>')) op = '>';
  else if (p.matchPunct('>=')) op = '>=';
  else if (!p.atFieldColonAhead() && p.matchKw('in')) op = 'in';
  else if (p.atKw('not') && p.atKw('in', 1) && !p.atFieldColonAhead(2)) {
    p.advance();
    p.advance();
    op = 'not in';
  }

  if (op !== undefined) {
    const right = parsePipe(p, allowBrace);
    return { kind: 'binary', op, left, right, span: makeSpan(left.span.start, right.span.end) };
  }
  return left;
}

function parsePipe(p: ParserCursor, allowBrace: boolean): Expr {
  let left = parseSet(p, allowBrace);
  while (p.matchPunct('|>')) {
    const pipeTok = p.prev();
    const rhs = parseSet(p, allowBrace);
    if (rhs.kind === 'builtin') {
      left = { kind: 'builtin', name: rhs.name, args: [left, ...rhs.args], span: makeSpan(left.span.start, rhs.span.end) };
    } else if (rhs.kind !== 'call' || rhs.callee.kind !== 'ref') {
      p.errorAt(
        'E109',
        rhs.span,
        'Right-hand side of "|>" must be a call "name(...)" (e.g. "x |> f(a, b)" or "x |> f()").',
      );
      left = { kind: 'call', callee: rhs, args: [left], span: makeSpan(left.span.start, pipeTok.span.end) };
    } else {
      left = { kind: 'call', callee: rhs.callee, args: [left, ...rhs.args], span: makeSpan(left.span.start, rhs.span.end) };
    }
  }
  return left;
}

function parseSet(p: ParserCursor, allowBrace: boolean): Expr {
  return parseLeftAssoc(
    () => parseRange(p, allowBrace),
    () => {
      if ((p.atKw('union') || p.atKw('inter') || (p.atKw('diff') && !p.atPunct('.', 1) && !p.atPunct(':=', 1))) && !p.atFieldColonAhead()) {
        return p.advance().text as 'union' | 'inter' | 'diff';
      }
      return undefined;
    },
  );
}

function parseRange(p: ParserCursor, allowBrace: boolean): Expr {
  const left = parseAdd(p, allowBrace);
  if (p.matchPunct('..')) {
    const dotSpan = p.prev().span;
    const right: Expr =
      p.atPunct(')') || p.atPunct(',')
        ? {
            kind: 'int',
            raw: String(Number.MAX_SAFE_INTEGER),
            value: String(Number.MAX_SAFE_INTEGER),
            span: makeSpan(dotSpan.end, dotSpan.end),
          }
        : parseAdd(p, allowBrace);
    return { kind: 'binary', op: '..', left, right, span: makeSpan(left.span.start, right.span.end) };
  }
  return left;
}

function parseAdd(p: ParserCursor, allowBrace: boolean): Expr {
  return parseLeftAssoc(
    () => parseMul(p, allowBrace),
    () => {
      if (p.atPunct('+') || p.atPunct('-')) {
        return p.advance().text as '+' | '-';
      }
      return undefined;
    },
  );
}

function parseMul(p: ParserCursor, allowBrace: boolean): Expr {
  return parseLeftAssoc(
    () => parseUnary(p, allowBrace),
    () => {
      if (p.atPunct('*') || ((p.atKw('div') || p.atKw('mod')) && !p.atFieldColonAhead())) {
        return p.advance().text as '*' | 'div' | 'mod';
      }
      return undefined;
    },
  );
}

function parseUnary(p: ParserCursor, allowBrace: boolean): Expr {
  return parsePrefixUnary(
    p,
    '-',
    () => p.matchPunct('-'),
    () => parsePostfix(p, allowBrace),
  );
}

function parsePostfix(p: ParserCursor, allowBrace: boolean): Expr {
  let expr = parsePrimary(p, allowBrace);
  while (true) {
    if (p.matchPunct('.')) {
      if (p.peek().kind === 'int') {
        const idxTok = p.advance();
        const index = Number(idxTok.value ?? idxTok.text);
        if (!Number.isSafeInteger(index) || idxTok.text.includes('_')) {
          p.errorAt('E101', idxTok.span, `Invalid tuple projection index ".${idxTok.text}".`);
        }
        expr = {
          kind: 'tuple_proj',
          target: expr,
          index,
          rawIndex: idxTok.text,
          indexSpan: idxTok.span,
          span: makeSpan(expr.span.start, idxTok.span.end),
        };
      } else {
        const field = p.expectFieldName(false);
        expr = { kind: 'field', target: expr, field, span: makeSpan(expr.span.start, field.span.end) };
      }
    } else if (p.matchPunct('(')) {
      const args = p.atPunct(')') ? [] : parseArgList(p);
      const end = p.expectPunct(')').span.end;
      expr = { kind: 'call', callee: expr, args, span: makeSpan(expr.span.start, end) };
    } else if (allowBrace && !p.atFieldColonAhead() && p.matchKw('with')) {
      p.expectPunct('{');
      const fields = p.parseDelimited('}', () => parseFieldInit(p), {
        trailingComma: true,
        allowEmpty: false,
        emptyMessage: 'Record update "with { ... }" cannot be empty.',
      });
      const end = p.expectPunct('}').span.end;
      expr = { kind: 'with', target: expr, fields, span: makeSpan(expr.span.start, end) };
    } else {
      break;
    }
  }
  return expr;
}

export function parseArgList(p: ParserCursor): readonly Expr[] {
  return p.parseDelimited(')', () => parseExpr(p, true), { trailingComma: false, allowEmpty: true });
}

export function parseFieldInit(p: ParserCursor): FieldInit {
  const name = p.expectFieldName(false);
  p.expectPunct(':');
  const value = parseExpr(p, true);
  return { name, value, span: makeSpan(name.span.start, value.span.end) };
}

export function parseFieldInitList(p: ParserCursor): readonly FieldInit[] {
  return p.parseDelimited('}', () => parseFieldInit(p), { trailingComma: true, allowEmpty: true });
}

export function parseMapEntry(p: ParserCursor): MapEntry {
  const key = parseExpr(p, true);
  p.expectPunct('->');
  const value = parseExpr(p, true);
  return { key, value, span: makeSpan(key.span.start, value.span.end) };
}
