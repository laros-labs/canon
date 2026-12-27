import type {
  ActionLetStmt,
  CheckCallStmt,
  CheckDecl,
  ChooseExpr,
  CreateEachExpr,
  EffectDecl,
  EffectStmt,
  Expr,
  IdentNode,
  InvalidPhaseStmt,
  PreEffectStmt,
  QueryDecl,
  RefuseClause,
  TypeExpr,
} from '../ast.ts';
import { makeSpan } from '../diagnostics.ts';
import { parseEffectStmt, parsePreEffectLet, parsePreEffectRefuse, parseCheckCallStmt } from './decls-actions.ts';
import { parseExpr, parseFieldInitList } from './expr.ts';
import type { ParserCursor } from './state.ts';
import { parseParamList, parseTypeExpr, parseTypeRef } from './types.ts';

export function parseCreateEachExpr(p: ParserCursor): CreateEachExpr {
  const start = p.expectKw('create_each').span.start;
  const item = p.expectContextualIdent('snake', 'Create-each item');
  p.expectKw('in');
  const iter = parseExpr(p, true);
  p.expectPunct('=>');
  const entityRef = parseTypeRef(p, 'pascal');
  p.expectPunct('{');
  const fields = p.atPunct('}') ? [] : parseFieldInitList(p);
  const end = p.expectPunct('}').span.end;
  return { kind: 'CreateEachExpr', item, iter, entityRef, fields, span: makeSpan(start, end) };
}

export function parseChooseExpr(p: ParserCursor): ChooseExpr {
  const start = p.expectKw('choose').span.start;
  const item = p.expectContextualIdent('snake', 'Choose variable');
  let domain: ChooseExpr['domain'];
  if (p.matchPunct(':')) {
    domain = { kind: 'type', type: parseTypeExpr(p) };
  } else {
    p.expectKw('in');
    domain = { kind: 'in', expr: parseExpr(p, true) };
  }
  let where: Expr | undefined;
  if (p.matchKw('where')) {
    where = parseExpr(p, true);
  }
  return { kind: 'ChooseExpr', item, domain, ...(where !== undefined ? { where } : {}), span: makeSpan(start, p.prev().span.end) };
}

function parseCallableBlockStmts(
  p: ParserCursor,
  kindLabel: string,
  ownerName: string,
  handlers: {
    readonly onLet?: (stmt: ActionLetStmt) => void;
    readonly onRefuse?: (clause: RefuseClause) => void;
    readonly onCheck?: (cc: CheckCallStmt) => void;
    readonly onEffect?: (eff: EffectStmt) => void;
  },
  invalidPhaseStmts: InvalidPhaseStmt[],
): ReturnType<ParserCursor['expectPunct']>['span']['end'] {
  p.expectPunct('{');
  while (!p.atPunct('}') && !p.atEof()) {
    const before = p.pos;
    if (p.matchKw('let')) {
      const stmt = parsePreEffectLet(p, p.prev().span.start);
      if (handlers.onLet !== undefined) handlers.onLet(stmt);
      else
        invalidPhaseStmts.push({
          kind: 'pre_effect',
          message: `"${kindLabel}" "${ownerName}" cannot contain "let" bindings.`,
          span: stmt.span,
        });
    } else if (p.matchKw('refuse')) {
      const clause = parsePreEffectRefuse(p, p.prev().span.start);
      if (handlers.onRefuse !== undefined) handlers.onRefuse(clause);
      else
        invalidPhaseStmts.push({
          kind: 'pre_effect',
          message: `"${kindLabel}" "${ownerName}" cannot contain "refuse" clauses.`,
          span: clause.span,
        });
    } else if (p.atKw('check') && !p.atPunct('.', 1) && !p.atPunct(':=', 1)) {
      p.advance();
      const cc = parseCheckCallStmt(p, p.prev().span.start);
      if (handlers.onCheck !== undefined) handlers.onCheck(cc);
      else
        invalidPhaseStmts.push({
          kind: 'pre_effect',
          message: `"${kindLabel}" "${ownerName}" cannot contain "check" calls.`,
          span: cc.span,
        });
    } else if (p.matchKw('requires')) {
      const expr = parseExpr(p, true);
      invalidPhaseStmts.push({
        kind: 'requires',
        message: `"${kindLabel}" "${ownerName}" cannot contain "requires" clauses.`,
        span: expr.span,
      });
    } else if (p.matchKw('return')) {
      const expr = parseExpr(p, true);
      invalidPhaseStmts.push({
        kind: 'return',
        message: `"${kindLabel}" "${ownerName}" cannot contain "return" statements.`,
        span: expr.span,
      });
    } else {
      const eff = parseEffectStmt(p);
      if (eff !== null) {
        if (handlers.onEffect !== undefined) handlers.onEffect(eff);
        else
          invalidPhaseStmts.push({
            kind: 'effect',
            message: `"${kindLabel}" "${ownerName}" cannot perform state mutations or effects.`,
            span: eff.span,
          });
      }
    }
    if (p.pos === before && !p.atEof()) p.advance();
  }
  return p.expectPunct('}').span.end;
}

function parseSimpleCallableHeader(p: ParserCursor, kw: 'check' | 'effect', label: string) {
  const start = p.expectKw(kw).span.start;
  const name = p.expectIdent('snake', `${label} name`);
  p.expectPunct('(');
  const params = p.atPunct(')') ? [] : parseParamList(p);
  p.expectPunct(')');
  return { start, name, params };
}

export function parseCheckDecl(p: ParserCursor): CheckDecl {
  const { start, name, params } = parseSimpleCallableHeader(p, 'check', 'Check');
  p.expectPunct('!');
  const errorType = parseTypeExpr(p);
  const becauseRes = p.expectBecause();

  const preEffects: PreEffectStmt[] = [];
  const invalidPhaseStmts: InvalidPhaseStmt[] = [];
  const end = parseCallableBlockStmts(
    p,
    'check',
    name.name,
    {
      onLet: stmt => {
        if (stmt.value.kind === 'CreateExpr' || stmt.value.kind === 'CreateEachExpr' || stmt.value.kind === 'ChooseExpr') {
          invalidPhaseStmts.push({
            kind: 'alloc_let',
            message: `"check" "${name.name}" cannot use create, create_each, or choose.`,
            span: stmt.span,
          });
        }
        preEffects.push({ kind: 'let', stmt, span: stmt.span });
      },
      onRefuse: clause => preEffects.push({ kind: 'refuse', clause, span: clause.span }),
      onCheck: cc => preEffects.push(cc),
    },
    invalidPhaseStmts,
  );

  return {
    kind: 'CheckDecl',
    name,
    params,
    errorType,
    because: becauseRes.because,
    ...(becauseRes.decisions !== undefined ? { decisions: becauseRes.decisions, decisionsEnd: becauseRes.endPos } : {}),
    preEffects,
    ...(invalidPhaseStmts.length > 0 ? { invalidPhaseStmts } : {}),
    span: makeSpan(start, end),
  };
}

export function parseEffectDecl(p: ParserCursor): EffectDecl {
  const { start, name, params } = parseSimpleCallableHeader(p, 'effect', 'Effect');
  const becauseRes = p.expectBecause();

  const effects: EffectStmt[] = [];
  const invalidPhaseStmts: InvalidPhaseStmt[] = [];
  const end = parseCallableBlockStmts(p, 'effect', name.name, { onEffect: eff => effects.push(eff) }, invalidPhaseStmts);

  return {
    kind: 'EffectDecl',
    name,
    params,
    because: becauseRes.because,
    ...(becauseRes.decisions !== undefined ? { decisions: becauseRes.decisions, decisionsEnd: becauseRes.endPos } : {}),
    effects,
    ...(invalidPhaseStmts.length > 0 ? { invalidPhaseStmts } : {}),
    span: makeSpan(start, end),
  };
}

export function parseQueryDecl(
  p: ParserCursor,
  prefix: {
    readonly isEnv: boolean;
    readonly tags: readonly IdentNode[];
    readonly startPos?: ReturnType<ParserCursor['peek']>['span']['start'];
  } = { isEnv: false, tags: [] },
): QueryDecl {
  const start = prefix.startPos ?? p.peek().span.start;
  const qTok = p.expectKw('query');
  const name = p.expectIdent('snake', 'Query name');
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
  const invalidPhaseStmts: InvalidPhaseStmt[] = [];
  if (prefix.isEnv) {
    invalidPhaseStmts.push({ kind: 'env_query', message: `"query" "${name.name}" cannot be marked "env".`, span: qTok.span });
  }
  let returnExpr: Expr | undefined;
  let stage = 0; // 0: requires, 1: pre-effects, 2: return

  while (!p.atPunct('}') && !p.atEof()) {
    const before = p.pos;
    if (p.matchKw('requires')) {
      if (stage > 0) {
        p.errorAt('E101', p.prev().span, '"requires" clauses must precede let, check, refuse, and return statements.');
      }
      requires.push(parseExpr(p, true));
    } else if (p.matchKw('let')) {
      if (stage >= 2) p.errorAt('E101', p.prev().span, 'Statements cannot follow "return" in a query.');
      stage = Math.max(stage, 1);
      const stmt = parsePreEffectLet(p, p.prev().span.start);
      if (stmt.value.kind === 'CreateExpr' || stmt.value.kind === 'CreateEachExpr' || stmt.value.kind === 'ChooseExpr') {
        invalidPhaseStmts.push({
          kind: 'alloc_let',
          message: `"query" "${name.name}" cannot use create, create_each, or choose.`,
          span: stmt.span,
        });
      }
      preEffects.push({ kind: 'let', stmt, span: stmt.span });
    } else if (p.matchKw('check')) {
      if (stage >= 2) p.errorAt('E101', p.prev().span, 'Statements cannot follow "return" in a query.');
      stage = Math.max(stage, 1);
      preEffects.push(parseCheckCallStmt(p, p.prev().span.start));
    } else if (p.matchKw('refuse')) {
      if (stage >= 2) p.errorAt('E101', p.prev().span, 'Statements cannot follow "return" in a query.');
      stage = Math.max(stage, 1);
      const clause = parsePreEffectRefuse(p, p.prev().span.start);
      preEffects.push({ kind: 'refuse', clause, span: clause.span });
    } else if (p.matchKw('return')) {
      if (stage >= 2) p.errorAt('E101', p.prev().span, 'A query may have at most one "return" statement at the end.');
      stage = 2;
      returnExpr = parseExpr(p, true);
    } else {
      const eff = parseEffectStmt(p);
      if (eff !== null) {
        invalidPhaseStmts.push({
          kind: 'effect',
          message: `"query" "${name.name}" cannot perform state mutations or effects.`,
          span: eff.span,
        });
      }
    }
    if (p.pos === before && !p.atEof()) p.advance();
  }

  const end = p.expectPunct('}').span.end;
  return {
    kind: 'QueryDecl',
    tags: prefix.tags,
    name,
    params,
    ...(returnType !== undefined ? { returnType } : {}),
    ...(errorType !== undefined ? { errorType } : {}),
    because: becauseRes.because,
    ...(becauseRes.decisions !== undefined ? { decisions: becauseRes.decisions, decisionsEnd: becauseRes.endPos } : {}),
    requires,
    preEffects,
    ...(returnExpr !== undefined ? { returnExpr } : {}),
    ...(invalidPhaseStmts.length > 0 ? { invalidPhaseStmts } : {}),
    span: makeSpan(start, end),
  };
}
