import type { ExampleDecl, ExampleRunStmt, FieldInit, GivenStmt, IdentNode, StepBind, TypeExpr } from '../ast.ts';
import { makeSpan } from '../diagnostics.ts';
import { parseCreateExpr } from './decls-actions.ts';
import { parseGivenFnStmt } from './decls-extern.ts';
import { parseArgList, parseExpr, parseFieldInitList } from './expr.ts';
import type { ParserCursor } from './state.ts';
import { parseTypeExpr, parseTypeRef } from './types.ts';

function looksLikeStepBindAssign(p: ParserCursor): boolean {
  if ((p.atKw('ok') || p.atKw('err') || p.atKw('some')) && p.atPunct('(', 1)) {
    let depth = 0;
    for (let i = 1; i < 64; i++) {
      if (p.atPunct('(', i)) depth += 1;
      else if (p.atPunct(')', i)) {
        depth -= 1;
        if (depth === 0) return p.atPunct('=', i + 1);
      } else if (p.peek(i).kind === 'eof') return false;
    }
    return false;
  }
  return (p.atKw('none') || p.atContextualIdent()) && p.atPunct('=', 1);
}

function parseStepBind(p: ParserCursor): StepBind {
  if ((p.atKw('ok') || p.atKw('err') || p.atKw('some')) && p.atPunct('(', 1)) {
    const kwTok = p.advance();
    const kind = kwTok.text as 'ok' | 'err' | 'some';
    p.expectPunct('(');
    const inner = parseStepBind(p);
    const end = p.expectPunct(')').span.end;
    return { kind, inner, span: makeSpan(kwTok.span.start, end) };
  }
  if (p.atKw('none')) {
    const tok = p.advance();
    return { kind: 'none', span: tok.span };
  }
  const bName = p.expectContextualIdent('snake', 'Step result binding');
  return { kind: 'plain', name: bName, span: bName.span };
}

function parseExampleLetStmt(p: ParserCursor, lStart: { line: number; col: number; offset: number }): ExampleRunStmt {
  const isPat = ((p.atKw('ok') || p.atKw('err') || p.atKw('some')) && p.atPunct('(', 1)) || (p.atKw('none') && p.atPunct('=', 1));
  if (isPat) {
    const bind = parseStepBind(p);
    p.expectPunct('=');
    const value = parseExpr(p, true);
    return {
      kind: 'let',
      name: { name: '_', span: bind.span ?? makeSpan(lStart, value.span.end) },
      bind,
      value,
      span: makeSpan(lStart, value.span.end),
    };
  }
  const lName = p.expectContextualIdent('snake', 'Local binding');
  let lType: TypeExpr | undefined;
  if (p.matchPunct(':')) {
    lType = parseTypeExpr(p);
  }
  p.expectPunct('=');
  const value = parseExpr(p, true);
  return { kind: 'let', name: lName, ...(lType !== undefined ? { type: lType } : {}), value, span: makeSpan(lStart, value.span.end) };
}

export function parseExampleDecl(p: ParserCursor): ExampleDecl {
  const start = p.expectKw('example').span.start;
  const name = p.expectString();
  const becauseRes = p.expectBecause();
  p.expectPunct('{');

  const givens: GivenStmt[] = [];
  const stmts: ExampleRunStmt[] = [];
  let seenRunStmt = false;

  while (!p.atPunct('}') && !p.atEof()) {
    const before = p.pos;
    if (p.matchKw('given')) {
      const gStart = p.prev().span.start;
      if (seenRunStmt) {
        p.errorAt('E101', p.prev().span, 'All "given" statements must appear before "let", "step", and "expect" statements.');
      }
      if (p.atKw('fn')) {
        givens.push(parseGivenFnStmt(p, gStart));
      } else if (p.atKw('state') && p.atPunct('.', 1)) {
        p.expectKw('state');
        p.expectPunct('.');
        const field = p.expectContextualIdent('snake', 'State field');
        p.expectPunct('=');
        const value = parseExpr(p, true);
        givens.push({ kind: 'state', field, value, span: makeSpan(gStart, value.span.end) });
      } else if (
        p.atContextualIdent() &&
        p.atPunct('::', 1) &&
        p.peek(2).kind === 'kw' &&
        p.peek(2).text === 'state' &&
        p.atPunct('.', 3)
      ) {
        const area = p.expectContextualIdent('snake', 'Area name');
        p.expectPunct('::');
        p.expectKw('state');
        p.expectPunct('.');
        const field = p.expectContextualIdent('snake', 'State field');
        p.expectPunct('=');
        const value = parseExpr(p, true);
        givens.push({ kind: 'state', area, field, value, span: makeSpan(gStart, value.span.end) });
      } else {
        const gName = p.expectContextualIdent('snake', 'Given binding');
        if (p.matchPunct(':')) {
          const typeRef = parseTypeRef(p, 'pascal');
          let fields: readonly FieldInit[] | undefined;
          if (p.matchPunct('{')) {
            fields = p.atPunct('}') ? [] : parseFieldInitList(p);
            p.expectPunct('}');
          }
          givens.push({
            kind: 'typed',
            name: gName,
            typeRef,
            ...(fields !== undefined ? { fields } : {}),
            span: makeSpan(gStart, p.prev().span.end),
          });
        } else {
          p.expectPunct('=');
          const value = p.atKw('create') ? parseCreateExpr(p) : parseExpr(p, true);
          givens.push({ kind: 'assigned', name: gName, value, span: makeSpan(gStart, value.span.end) });
        }
      }
    } else if (p.matchKw('let')) {
      seenRunStmt = true;
      stmts.push(parseExampleLetStmt(p, p.prev().span.start));
    } else if (p.matchKw('step')) {
      seenRunStmt = true;
      const sStart = p.prev().span.start;
      let bind: StepBind | undefined;
      let action: IdentNode;

      if (looksLikeStepBindAssign(p)) {
        bind = parseStepBind(p);
        p.expectPunct('=');
        action = p.expectContextualIdent('snake', 'Step action');
      } else {
        action = p.expectContextualIdent('snake', 'Step action');
      }

      p.expectPunct('(');
      const args = p.atPunct(')') ? [] : parseArgList(p);
      const sEnd = p.expectPunct(')').span.end;
      stmts.push({ kind: 'step', ...(bind !== undefined ? { bind } : {}), action, args, span: makeSpan(sStart, sEnd) });
    } else if (p.matchKw('expect')) {
      seenRunStmt = true;
      const eStart = p.prev().span.start;
      const expr = parseExpr(p, true);
      stmts.push({ kind: 'expect', expr, span: makeSpan(eStart, expr.span.end) });
    } else {
      const tok = p.peek();
      p.errorAt('E101', tok.span, `Expected example statement ("given", "let", "step", "expect"), got ${p.describeToken(tok)}.`);
    }
    if (p.pos === before && !p.atEof()) {
      p.advance();
    }
  }

  if (stmts.length === 0) {
    p.errorAt('E101', p.peek().span, 'Example block requires at least one "let", "step", or "expect" statement.');
  }

  const end = p.expectPunct('}').span.end;
  return {
    kind: 'ExampleDecl',
    name,
    because: becauseRes.because,
    ...(becauseRes.decisions !== undefined ? { decisions: becauseRes.decisions, decisionsEnd: becauseRes.endPos } : {}),
    givens,
    stmts,
    span: makeSpan(start, end),
  };
}
