import type {
  ActionDecl,
  ActionLetStmt,
  CreateExpr,
  EffectStmt,
  Expr,
  IdentNode,
  RefuseClause,
  TypeExpr,
} from '../ast.ts';
import { makeSpan } from '../diagnostics.ts';
import { parseExpr, parseFieldInitList } from './expr.ts';
import type { ParserCursor } from './state.ts';
import { parseParamList, parseTypeExpr, parseTypeRef } from './types.ts';

export function parseActionDecl(p: ParserCursor): ActionDecl {
  const start = p.expectKw('action').span.start;
  const name = p.expectIdent('snake', 'Action name');
  p.expectPunct('(');
  const params = p.atPunct(')') ? [] : parseParamList(p);
  p.expectPunct(')');
  let returnType: TypeExpr | undefined;
  if (p.matchPunct('->')) {
    returnType = parseTypeExpr(p);
  }
  let errorType: TypeExpr | undefined;
  if (p.matchPunct('!')) {
    errorType = parseTypeExpr(p);
  }
  const becauseRes = p.expectBecause();
  p.expectPunct('{');

  const requires: Expr[] = [];
  const lets: ActionLetStmt[] = [];
  const refuses: RefuseClause[] = [];
  const effects: EffectStmt[] = [];
  let returnExpr: Expr | undefined;

  let stage = 0; // 0: requires, 1: let, 2: refuse, 3: effect, 4: done
  while (!p.atPunct('}') && !p.atEof()) {
    const before = p.pos;
    if (p.matchKw('requires')) {
      if (stage > 0) {
        p.errorAt(
          'E101',
          p.prev().span,
          '"requires" clauses must precede let, refuse, effect, and return statements.',
        );
      }
      requires.push(parseExpr(p, true));
    } else if (p.matchKw('let')) {
      if (stage > 1) {
        p.errorAt(
          'E101',
          p.prev().span,
          '"let" bindings must precede refuse, effect, and return statements.',
        );
      }
      stage = Math.max(stage, 1);
      const lStart = p.prev().span.start;
      const lName = p.expectIdent('snake', 'Local binding');
      let lType: TypeExpr | undefined;
      if (p.matchPunct(':')) {
        lType = parseTypeExpr(p);
      }
      p.expectPunct('=');
      const value = p.atKw('create') ? parseCreateExpr(p) : parseExpr(p, true);
      lets.push({
        name: lName,
        ...(lType !== undefined ? { type: lType } : {}),
        value,
        span: makeSpan(lStart, value.span.end),
      });
    } else if (p.matchKw('refuse')) {
      if (stage > 2) {
        p.errorAt(
          'E101',
          p.prev().span,
          '"refuse" clauses must precede effect and return statements.',
        );
      }
      stage = Math.max(stage, 2);
      const rStart = p.prev().span.start;
      p.expectKw('when');
      const condition = parseExpr(p, true);
      p.expectPunct('=>');
      const errorExpr = parseExpr(p, true);
      refuses.push({ condition, errorExpr, span: makeSpan(rStart, errorExpr.span.end) });
    } else if (p.matchKw('return')) {
      if (stage >= 4) {
        p.errorAt(
          'E101',
          p.prev().span,
          'An action may have at most one "return" statement at the end.',
        );
      }
      stage = 4;
      returnExpr = parseExpr(p, true);
    } else {
      if (stage >= 4) {
        p.errorAt('E101', p.peek().span, 'Statements cannot follow "return" in an action.');
      }
      stage = Math.max(stage, 3);
      const eff = parseEffectStmt(p);
      if (eff !== null) {
        effects.push(eff);
      }
    }
    if (p.pos === before && !p.atEof()) {
      p.advance();
    }
  }

  const end = p.expectPunct('}').span.end;
  return {
    kind: 'ActionDecl',
    name,
    params,
    ...(returnType !== undefined ? { returnType } : {}),
    ...(errorType !== undefined ? { errorType } : {}),
    because: becauseRes.because,
    ...(becauseRes.decisions !== undefined
      ? { decisions: becauseRes.decisions, decisionsEnd: becauseRes.endPos }
      : {}),
    requires,
    lets,
    refuses,
    effects,
    ...(returnExpr !== undefined ? { returnExpr } : {}),
    span: makeSpan(start, end),
  };
}

export function parseCreateExpr(p: ParserCursor): CreateExpr {
  const start = p.expectKw('create').span.start;
  const entityName = p.expectIdent('pascal', 'Created entity');
  p.expectPunct('{');
  const fields = p.atPunct('}') ? [] : parseFieldInitList(p);
  const end = p.expectPunct('}').span.end;
  return { kind: 'CreateExpr', entityName, fields, span: makeSpan(start, end) };
}

function parseEffectBlock(p: ParserCursor): readonly EffectStmt[] {
  p.expectPunct('{');
  const stmts: EffectStmt[] = [];
  while (!p.atPunct('}') && !p.atEof()) {
    const before = p.pos;
    const eff = parseEffectStmt(p);
    if (eff !== null) {
      stmts.push(eff);
    }
    if (p.pos === before && !p.atEof()) {
      p.advance();
    }
  }
  p.expectPunct('}');
  return stmts;
}

function parseEffectStmt(p: ParserCursor): EffectStmt | null {
  if (p.matchKw('destroy')) {
    const start = p.prev().span.start;
    const target = p.expectIdent('snake', 'Destroyed entity');
    return { kind: 'destroy', target, span: makeSpan(start, target.span.end) };
  }
  if (p.matchKw('if')) {
    const start = p.prev().span.start;
    const condition = parseExpr(p, false);
    const thenEffects = parseEffectBlock(p);
    const thenEndOffset = p.prev().span.start.offset;
    let elseEffects: readonly EffectStmt[] | undefined;
    if (p.matchKw('else')) {
      elseEffects = parseEffectBlock(p);
    }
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
    const item = p.expectIdent('snake', 'Loop variable');
    p.expectPunct(':');
    const entityRef = parseTypeRef(p, 'pascal');
    let where: Expr | undefined;
    if (p.matchKw('where')) {
      where = parseExpr(p, false);
    }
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

  if (p.atKw('state') || p.atIdent()) {
    const start = p.peek().span.start;
    const root: IdentNode | 'state' = p.matchKw('state')
      ? 'state'
      : p.expectIdent('snake', 'Mutation target');
    p.expectPunct('.');
    const field = p.expectFieldName(true);
    p.expectPunct(':=');
    const value = parseExpr(p, true);
    return {
      kind: 'assign',
      target: { root, field, span: makeSpan(start, field.span.end) },
      value,
      span: makeSpan(start, value.span.end),
    };
  }

  const tok = p.peek();
  p.errorAt('E101', tok.span, `Expected action statement, got ${p.describeToken(tok)}.`);
  return null;
}
