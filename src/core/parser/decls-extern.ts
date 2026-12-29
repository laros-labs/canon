/**
 * Contextual parser helpers for Canon 1.0 `extern fn` declarations, reusable `requires`/`ensures`
 * contract clauses (shared with Slice C `port` `op`), and `given fn` stub statements.
 *
 * Pure module: zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { ContractClause, Expr, ExternFnDecl, GivenStmt, IdentNode, TypeExpr } from '../ast.ts';
import { makeSpan } from '../diagnostics.ts';
import { isSnakeCase } from '../tokens.ts';
import { parseArgList, parseExpr } from './expr.ts';
import type { ParserCursor } from './state.ts';
import { parseOptionalTypeParams, parseParamList, parseQualifiedName, parseTypeExpr } from './types.ts';

function atCtxWord(p: ParserCursor, word: string, offset = 0): boolean {
  const t = p.peek(offset);
  return t.kind === 'ident' && t.text === word;
}

/**
 * Parses zero or more `requires <Expr>` and `ensures [<snake_ident> =>] <Expr>` clauses.
 * Lookahead rule: consume a result binder only when `<snake_ident>` is immediately followed by `=>`,
 * so `ensures result != 0` and `ensures (result > 0)` both parse as predicates with default `result`.
 */
export function parseContractClauses(p: ParserCursor): readonly ContractClause[] {
  const clauses: ContractClause[] = [];
  while (p.atKw('requires') || atCtxWord(p, 'ensures')) {
    const startTok = p.advance();
    if (startTok.text === 'requires') {
      const expr = parseExpr(p, true);
      clauses.push({ kind: 'requires', expr, span: makeSpan(startTok.span.start, expr.span.end) });
    } else {
      let binder: IdentNode | undefined;
      const ahead = p.peek();
      if (ahead.kind === 'ident' && isSnakeCase(ahead.text) && p.atPunct('=>', 1)) {
        binder = { name: ahead.text, span: ahead.span };
        p.advance();
        p.expectPunct('=>');
      }
      const expr = parseExpr(p, true);
      clauses.push({
        kind: 'ensures',
        ...(binder !== undefined ? { binder } : {}),
        expr,
        span: makeSpan(startTok.span.start, expr.span.end),
      });
    }
  }
  return clauses;
}

/** Parses `[pub] [async] extern fn <snake_ident>[<TypeParams>](<ParamList>) -> <Type> Contract Rationale`. */
export function parseExternFnDecl(p: ParserCursor): ExternFnDecl {
  let isAsync = false;
  let startTok = p.peek();
  if (atCtxWord(p, 'async')) {
    isAsync = true;
    startTok = p.advance(); // contextual 'async'
  }
  const externTok = p.advance(); // contextual 'extern'
  if (!isAsync) startTok = externTok;
  p.expectKw('fn');
  const name = p.expectIdent('snake', 'Extern function name');
  const typeParams = parseOptionalTypeParams(p);
  p.expectPunct('(');
  const params = p.atPunct(')') ? [] : parseParamList(p);
  p.expectPunct(')');
  p.expectPunct('->');
  const returnType = parseTypeExpr(p);
  const contracts = parseContractClauses(p);
  const becauseRes = p.expectBecause();
  return {
    kind: 'ExternFnDecl',
    ...(isAsync ? { isAsync: true } : {}),
    name,
    ...(typeParams !== undefined ? { typeParams } : {}),
    params,
    returnType,
    contracts,
    because: becauseRes.because,
    ...(becauseRes.decisions !== undefined ? { decisions: becauseRes.decisions } : {}),
    ...(becauseRes.decisions !== undefined ? { decisionsEnd: becauseRes.endPos } : {}),
    span: makeSpan(startTok.span.start, becauseRes.endPos),
  };
}

/** Parses `given fn <QualifiedName>[<TypeArgs>](<ClosedArgs>) = <ClosedExpr>` inside an `example`. */
export function parseGivenFnStmt(p: ParserCursor, gStart: GivenStmt['span']['start']): Extract<GivenStmt, { kind: 'given_fn' }> {
  p.expectKw('fn');
  const target = parseQualifiedName(p);
  let typeArgs: TypeExpr[] | undefined;
  if (p.matchPunct('<')) {
    typeArgs = p.parseDelimited('>', () => parseTypeExpr(p), {
      trailingComma: false,
      allowEmpty: false,
      emptyMessage: 'Type argument list "<...>" cannot be empty.',
    });
    p.splitClosingAngleIfNeeded();
    p.expectPunct('>');
  }
  p.expectPunct('(');
  const args: readonly Expr[] = p.atPunct(')') ? [] : parseArgList(p);
  p.expectPunct(')');
  p.expectPunct('=');
  const value = parseExpr(p, true);
  return { kind: 'given_fn', target, ...(typeArgs !== undefined ? { typeArgs } : {}), args, value, span: makeSpan(gStart, value.span.end) };
}
