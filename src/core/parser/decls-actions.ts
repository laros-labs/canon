import type {
  ActionDecl,
  ActionLetStmt,
  CheckCallStmt,
  CreateExpr,
  EffectStmt,
  Expr,
  IdentNode,
  PreEffectStmt,
  RefuseClause,
  StringNode,
  TypeExpr,
} from '../ast.ts';
import { makeSpan, type Position } from '../diagnostics.ts';
import { parseChooseExpr, parseCreateEachExpr } from './decls-callable-v06.ts';
import { parseArgList, parseExpr, parseFieldInitList } from './expr.ts';
import type { ParserCursor } from './state.ts';
import { parseParamList, parseQualifiedName, parseTypeExpr, parseTypeRef } from './types.ts';

export function parsePreEffectLet(p: ParserCursor, start: Position): ActionLetStmt {
  const lName = p.expectContextualIdent('snake', 'Local binding');
  let lType: TypeExpr | undefined;
  if (p.matchPunct(':')) lType = parseTypeExpr(p);
  p.expectPunct('=');
  const value = p.atKw('create')
    ? parseCreateExpr(p)
    : p.atKw('create_each')
      ? parseCreateEachExpr(p)
      : p.atKw('choose')
        ? parseChooseExpr(p)
        : parseExpr(p, true);
  return { name: lName, ...(lType !== undefined ? { type: lType } : {}), value, span: makeSpan(start, value.span.end) };
}

export function parsePreEffectRefuse(p: ParserCursor, start: Position): RefuseClause {
  p.expectKw('when');
  const condition = parseExpr(p, true);
  p.expectPunct('=>');
  const errorExpr = parseExpr(p, true);
  return { condition, errorExpr, span: makeSpan(start, errorExpr.span.end) };
}

export function parseCheckCallStmt(p: ParserCursor, start: Position): CheckCallStmt {
  const target = parseQualifiedName(p);
  for (const seg of target.segments) p.checkCase(seg, 'snake', 'Check name');
  p.expectPunct('(');
  const args = p.atPunct(')') ? [] : parseArgList(p);
  const end = p.expectPunct(')').span.end;
  return { kind: 'check_call', target, args, span: makeSpan(start, end) };
}

export function parseActionDecl(
  p: ParserCursor,
  prefix: { readonly isEnv: boolean; readonly tags: readonly IdentNode[]; readonly startPos?: Position } = { isEnv: false, tags: [] },
): ActionDecl {
  const start = prefix.startPos ?? p.peek().span.start;
  p.expectKw('action');
  const name = p.expectIdent('snake', 'Action name');
  p.expectPunct('(');
  const params = p.atPunct(')') ? [] : parseParamList(p);
  p.expectPunct(')');
  let returnType: TypeExpr | undefined;
  if (p.matchPunct('->')) returnType = parseTypeExpr(p);
  let errorType: TypeExpr | undefined;
  if (p.matchPunct('!')) errorType = parseTypeExpr(p);
  const becauseRes = p.expectBecause();
  p.expectPunct('{');

  const requires: Expr[] = [];
  const preEffects: PreEffectStmt[] = [];
  const effects: EffectStmt[] = [];
  let returnExpr: Expr | undefined;

  let stage = 0; // 0: requires, 1: preEffects (let/refuse/check interleaved), 2: effect, 3: done
  while (!p.atPunct('}') && !p.atEof()) {
    const before = p.pos;
    if (p.matchKw('requires')) {
      if (stage > 0) {
        p.errorAt('E101', p.prev().span, '"requires" clauses must precede let, refuse, check, effect, and return statements.');
      }
      requires.push(parseExpr(p, true));
    } else if (p.matchKw('let')) {
      if (stage > 1) p.errorAt('E101', p.prev().span, '"let" bindings must precede effect and return statements.');
      stage = Math.max(stage, 1);
      const stmt = parsePreEffectLet(p, p.prev().span.start);
      preEffects.push({ kind: 'let', stmt, span: stmt.span });
    } else if (p.matchKw('refuse')) {
      if (stage > 1) p.errorAt('E101', p.prev().span, '"refuse" clauses must precede effect and return statements.');
      stage = Math.max(stage, 1);
      const clause = parsePreEffectRefuse(p, p.prev().span.start);
      preEffects.push({ kind: 'refuse', clause, span: clause.span });
    } else if (p.atKw('check') && !p.atPunct('.', 1) && !p.atPunct(':=', 1)) {
      p.advance();
      if (stage > 1) p.errorAt('E101', p.prev().span, '"check" calls must precede effect and return statements.');
      stage = Math.max(stage, 1);
      preEffects.push(parseCheckCallStmt(p, p.prev().span.start));
    } else if (p.matchKw('return')) {
      if (stage >= 3) p.errorAt('E101', p.prev().span, 'An action may have at most one "return" statement at the end.');
      stage = 3;
      returnExpr = parseExpr(p, true);
    } else {
      if (stage >= 3) p.errorAt('E101', p.peek().span, 'Statements cannot follow "return" in an action.');
      stage = Math.max(stage, 2);
      const eff = parseEffectStmt(p);
      if (eff !== null) effects.push(eff);
    }
    if (p.pos === before && !p.atEof()) p.advance();
  }

  const end = p.expectPunct('}').span.end;
  return {
    kind: 'ActionDecl',
    isEnv: prefix.isEnv,
    tags: prefix.tags,
    name,
    params,
    ...(returnType !== undefined ? { returnType } : {}),
    ...(errorType !== undefined ? { errorType } : {}),
    because: becauseRes.because,
    ...(becauseRes.decisions !== undefined ? { decisions: becauseRes.decisions, decisionsEnd: becauseRes.endPos } : {}),
    requires,
    preEffects,
    effects,
    ...(returnExpr !== undefined ? { returnExpr } : {}),
    span: makeSpan(start, end),
  };
}

export function parseCreateExpr(p: ParserCursor): CreateExpr {
  const start = p.expectKw('create').span.start;
  const entityRef = parseTypeRef(p, 'pascal');
  p.expectPunct('{');
  const fields = p.atPunct('}') ? [] : parseFieldInitList(p);
  let end = p.expectPunct('}').span.end;
  let when: Expr | undefined;
  if (p.matchKw('when')) {
    when = parseExpr(p, true);
    end = when.span.end;
  }
  return { kind: 'CreateExpr', entityRef, fields, ...(when !== undefined ? { when } : {}), span: makeSpan(start, end) };
}

function parseEffectBlock(p: ParserCursor): readonly EffectStmt[] {
  p.expectPunct('{');
  const stmts: EffectStmt[] = [];
  while (!p.atPunct('}') && !p.atEof()) {
    const before = p.pos;
    const eff = parseEffectStmt(p);
    if (eff !== null) stmts.push(eff);
    if (p.pos === before && !p.atEof()) p.advance();
  }
  p.expectPunct('}');
  return stmts;
}

export function parseEffectStmt(p: ParserCursor): EffectStmt | null {
  if (p.matchPunct('?')) {
    const start = p.prev().span.start;
    let question: StringNode | undefined;
    if (p.matchPunct('(')) {
      question = p.expectString();
      p.expectPunct(')');
    }
    return { kind: 'hole', ...(question !== undefined ? { question } : {}), span: makeSpan(start, p.prev().span.end) };
  }
  if (p.matchKw('ghost')) {
    const start = p.prev().span.start;
    const effects = parseEffectBlock(p);
    return { kind: 'ghost_block', effects, span: makeSpan(start, p.prev().span.end) };
  }
  if (p.matchKw('destroy')) {
    const start = p.prev().span.start;
    const target = p.expectContextualIdent('snake', 'Destroyed entity');
    return { kind: 'destroy', target, span: makeSpan(start, target.span.end) };
  }
  if (p.atKw('effect') && !p.atPunct('.', 1) && !p.atPunct(':=', 1)) {
    const start = p.advance().span.start;
    const target = parseQualifiedName(p);
    for (const seg of target.segments) p.checkCase(seg, 'snake', 'Effect name');
    p.expectPunct('(');
    const args = p.atPunct(')') ? [] : parseArgList(p);
    const end = p.expectPunct(')').span.end;
    return { kind: 'effect_call', target, args, span: makeSpan(start, end) };
  }
  if (p.matchKw('if')) {
    const start = p.prev().span.start;
    const condition = parseExpr(p, false);
    const thenEffects = parseEffectBlock(p);
    const thenEndOffset = p.prev().span.start.offset;
    let elseEffects: readonly EffectStmt[] | undefined;
    if (p.matchKw('else')) elseEffects = parseEffectBlock(p);
    return {
      kind: 'if',
      condition,
      thenEffects,
      thenEndOffset,
      ...(elseEffects !== undefined ? { elseEffects } : {}),
      span: makeSpan(start, p.prev().span.end),
    };
  }
  if (p.matchKw('for')) {
    const start = p.prev().span.start;
    p.expectKw('each');
    const item = p.expectContextualIdent('snake', 'Loop variable');
    if (p.matchKw('in')) {
      const iter = parseExpr(p, false);
      const effects = parseEffectBlock(p);
      return { kind: 'for_each_in', item, iter, effects, span: makeSpan(start, p.prev().span.end) };
    }
    p.expectPunct(':');
    const entityRef = parseTypeRef(p, 'pascal');
    let where: Expr | undefined;
    if (p.matchKw('where')) where = parseExpr(p, false);
    const effects = parseEffectBlock(p);
    return {
      kind: 'for_each',
      item,
      entityRef,
      ...(where !== undefined ? { where } : {}),
      effects,
      span: makeSpan(start, p.prev().span.end),
    };
  }
  if (p.atContextualIdent() && p.atPunct('::', 1)) {
    const area = p.expectContextualIdent('snake', 'Area qualifier');
    p.expectPunct('::');
    p.expectKw('state');
    p.expectPunct('.');
    const field = p.expectFieldName(true);
    if (p.atPunct('=')) {
      const eqTok = p.advance();
      p.errorAt('E101', eqTok.span, 'Expected ":=" in assignment; use ":=" instead of "=".');
      parseExpr(p, true);
      return null;
    }
    p.expectPunct(':=');
    const value = parseExpr(p, true);
    return {
      kind: 'assign',
      target: { area, root: 'state', field, span: makeSpan(area.span.start, field.span.end) },
      value,
      span: makeSpan(area.span.start, value.span.end),
    };
  }
  if (p.atKw('state') || p.atContextualIdent()) {
    const start = p.peek().span.start;
    const root: IdentNode | 'state' = p.matchKw('state') ? 'state' : p.expectContextualIdent('snake', 'Mutation target');
    p.expectPunct('.');
    const field = p.expectFieldName(true);
    if (p.atPunct('=')) {
      const eqTok = p.advance();
      p.errorAt('E101', eqTok.span, 'Expected ":=" in assignment; use ":=" instead of "=".');
      parseExpr(p, true);
      return null;
    }
    p.expectPunct(':=');
    const value = parseExpr(p, true);
    return { kind: 'assign', target: { root, field, span: makeSpan(start, field.span.end) }, value, span: makeSpan(start, value.span.end) };
  }
  const tok = p.peek();
  p.errorAt('E101', tok.span, `Expected action statement, got ${p.describeToken(tok)}.`);
  return null;
}
