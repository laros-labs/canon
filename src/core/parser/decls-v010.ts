/**
 * Canon 0.10 contextual declaration parsers: `const`, `mixin`, and `view`.
 *
 * Pure module (zero `node:` / `bun:` / `typescript` imports).
 * All keywords (`const`, `mixin`, `view`, `of`, `keep`, `drop`, `redact`,
 * `compute`, `as`) are parsed contextually so `KEYWORD_LIST` stays at 115.
 */

import type {
  ConstDecl,
  ContractClause,
  EntityField,
  Expr,
  IdentNode,
  MixinDecl,
  Param,
  QualifiedName,
  StringNode,
  TypeExpr,
  ViewDecl,
  ViewFieldClause,
  WorkflowDecl,
  WorkflowRefuseClause,
  WorkflowStmt,
} from '../ast.ts';
import { makeSpan } from '../diagnostics.ts';
import { isSnakeCase } from '../tokens.ts';
import { parseCreateExpr } from './decls-actions.ts';
import { parseMixinSpread } from './decls-types-entities.ts';
import { parseCodecOpts } from './header.ts';
import { parseArgList, parseExpr } from './expr.ts';
import { parsePattern } from './patterns.ts';
import type { ParserCursor } from './state.ts';
import { parseParamList, parseQualifiedName, parseTypeExpr, parseTypeRef } from './types.ts';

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

function parseWorkflowStepTarget(p: ParserCursor): { readonly target: QualifiedName; readonly portOpDot: boolean } {
  const base = parseQualifiedName(p);
  if (p.matchPunct('.')) {
    const opIdent = p.expectContextualIdent('snake', 'Port operation name');
    return {
      target: {
        segments: [...base.segments, opIdent],
        span: makeSpan(base.span.start, opIdent.span.end),
      },
      portOpDot: true,
    };
  }
  return { target: base, portOpDot: false };
}

function parseWorkflowBlock(p: ParserCursor): readonly WorkflowStmt[] {
  p.expectPunct('{');
  const stmts: WorkflowStmt[] = [];
  while (!p.atPunct('}') && !p.atEof()) {
    const before = p.pos;
    stmts.push(parseWorkflowStmt(p));
    if (p.pos === before && !p.atPunct('}') && !p.atEof()) p.advance();
  }
  p.expectPunct('}');
  return stmts;
}

function parseWorkflowStmt(p: ParserCursor): WorkflowStmt {
  const start = p.peek().span.start;
  if (p.matchKw('let')) {
    const name = p.expectContextualIdent('snake', 'Workflow local binding');
    let type: TypeExpr | undefined;
    if (p.matchPunct(':')) type = parseTypeExpr(p);
    p.expectPunct('=');
    if (p.atKw('create')) {
      const created = parseCreateExpr(p);
      return {
        kind: 'wf_invalid_mutation',
        detail: 'Direct "create" is forbidden inside a workflow; delegate entity creation to an action step.',
        span: makeSpan(start, created.span.end),
      };
    }
    const value = parseExpr(p, true);
    return {
      kind: 'wf_let',
      name,
      ...(type !== undefined ? { type } : {}),
      value,
      span: makeSpan(start, value.span.end),
    };
  }

  if (p.matchKw('step')) {
    let bind: IdentNode | undefined;
    if ((p.peek().kind === 'ident' || p.peek().kind === 'kw') && p.atPunct('=', 1)) {
      bind = p.expectContextualIdent('snake', 'Step result binding');
      p.expectPunct('=');
    }
    const { target, portOpDot } = parseWorkflowStepTarget(p);
    p.expectPunct('(');
    const args = p.atPunct(')') ? [] : parseArgList(p);
    const end = p.expectPunct(')').span.end;
    if (bind === undefined && !portOpDot && target.segments.length === 1 && target.segments[0]!.name === 'sleep') {
      const duration: Expr = args[0] ?? { kind: 'int', raw: '0', value: '0', span: makeSpan(start, end) };
      if (args.length !== 1) {
        p.errorAt('E204', makeSpan(start, end), `Built-in "step sleep(...)" expects exactly 1 argument, got ${args.length}.`);
      }
      return { kind: 'wf_step_sleep', duration, span: makeSpan(start, end) };
    }
    return {
      kind: 'wf_step',
      ...(bind !== undefined ? { bind } : {}),
      target,
      ...(portOpDot ? { portOpDot: true } : {}),
      args,
      span: makeSpan(start, end),
    };
  }

  if (p.matchKw('match')) {
    let byPriority = false;
    if (p.matchKw('by')) {
      p.expectKw('priority');
      byPriority = true;
    }
    const scrutinee = parseExpr(p, false);
    p.expectPunct('{');
    const arms: { readonly pattern: ReturnType<typeof parsePattern>; readonly stmts: readonly WorkflowStmt[]; readonly span: ReturnType<typeof makeSpan> }[] = [];
    while (!p.atPunct('}') && !p.atEof()) {
      const before = p.pos;
      const armStart = p.peek().span.start;
      p.matchPunct('|');
      const pattern = parsePattern(p, false);
      p.expectPunct('=>');
      const stmts = p.atPunct('{') ? parseWorkflowBlock(p) : [parseWorkflowStmt(p)];
      const armEnd = p.prev().span.end;
      arms.push({ pattern, stmts, span: makeSpan(armStart, armEnd) });
      p.matchPunct(',');
      if (p.pos === before && !p.atPunct('}') && !p.atEof()) p.advance();
    }
    const end = p.expectPunct('}').span.end;
    return {
      kind: 'wf_match',
      ...(byPriority ? { byPriority: true } : {}),
      scrutinee,
      arms,
      span: makeSpan(start, end),
    };
  }

  if (p.matchKw('if')) {
    const cond = parseExpr(p, false);
    const thenStmts = parseWorkflowBlock(p);
    let elseStmts: readonly WorkflowStmt[] = [];
    if (p.matchKw('else')) {
      if (p.atKw('if')) {
        elseStmts = [parseWorkflowStmt(p)];
      } else {
        elseStmts = parseWorkflowBlock(p);
      }
    }
    return {
      kind: 'wf_if',
      cond,
      thenStmts,
      elseStmts,
      span: makeSpan(start, p.prev().span.end),
    };
  }

  if (p.matchKw('for') || (atCtxWord(p, 'for') && Boolean(p.advance()))) {
    const binder = p.expectContextualIdent('snake', 'Loop item binding');
    p.expectKw('in');
    const iter = parseExpr(p, false);
    if (atCtxWord(p, 'limit')) {
      p.advance();
    } else {
      const tok = p.peek();
      p.errorAt('E101', tok.span, `Expected "limit" after workflow "for" iterable, got ${p.describeToken(tok)}.`);
    }
    const limit = parseExpr(p, false);
    const body = parseWorkflowBlock(p);
    return {
      kind: 'wf_for',
      binder,
      iter,
      limit,
      body,
      span: makeSpan(start, p.prev().span.end),
    };
  }

  if (p.matchKw('return')) {
    const value = parseExpr(p, true);
    return { kind: 'wf_return', value, span: makeSpan(start, value.span.end) };
  }

  if (p.matchKw('destroy')) {
    const target = parseExpr(p, true);
    return {
      kind: 'wf_invalid_mutation',
      detail: 'Direct "destroy" is forbidden inside a workflow; delegate entity deletion to an action step.',
      span: makeSpan(start, target.span.end),
    };
  }

  if (p.atKw('create')) {
    const created = parseCreateExpr(p);
    return {
      kind: 'wf_invalid_mutation',
      detail: 'Direct "create" is forbidden inside a workflow; delegate entity creation to an action step.',
      span: makeSpan(start, created.span.end),
    };
  }

  const lhs = parseExpr(p, true);
  if (p.matchPunct(':=')) {
    const rhs = parseExpr(p, true);
    return {
      kind: 'wf_invalid_mutation',
      detail: 'Direct state or entity mutation (":=") is forbidden inside a workflow; delegate mutations to an action step.',
      span: makeSpan(start, rhs.span.end),
    };
  }
  p.errorAt('E101', lhs.span, 'Expected workflow statement ("let", "step", "if", or "return").');
  return {
    kind: 'wf_invalid_mutation',
    detail: 'Invalid workflow statement.',
    span: lhs.span,
  };
}

/**
 * Parses `[pub] workflow <snake_ident>(<ParamList>) -> <Type> {requires} {refuse when ... with ... Rationale} {ensures} Rationale { {WorkflowStmt} }`.
 * Contextual keyword `workflow` is NOT reserved in `KEYWORD_LIST`.
 */
export function parseWorkflowDecl(p: ParserCursor): WorkflowDecl {
  const startTok = p.advance(); // contextual 'workflow'
  const name = p.expectIdent('snake', 'Workflow name');
  p.expectPunct('(');
  const params = p.atPunct(')') ? [] : parseParamList(p);
  p.expectPunct(')');
  p.expectPunct('->');
  const returnType = parseTypeExpr(p);

  const requires: Expr[] = [];
  const refuses: WorkflowRefuseClause[] = [];
  const ensures: ContractClause[] = [];

  while (p.atKw('requires') || p.atKw('refuse') || atCtxWord(p, 'ensures')) {
    if (p.matchKw('requires')) {
      requires.push(parseExpr(p, true));
    } else if (p.matchKw('refuse')) {
      const rStart = p.prev().span.start;
      p.expectKw('when');
      const condition = parseExpr(p, false);
      p.expectKw('with');
      const errorExpr = parseExpr(p, true);
      const rBecause = p.expectBecause();
      refuses.push({
        condition,
        errorExpr,
        because: rBecause.because,
        ...(rBecause.decisions !== undefined ? { decisions: rBecause.decisions } : {}),
        ...(rBecause.decisions !== undefined ? { decisionsEnd: rBecause.endPos } : {}),
        span: makeSpan(rStart, rBecause.endPos),
      });
    } else {
      const eTok = p.advance(); // contextual 'ensures'
      let binder: IdentNode | undefined;
      const ahead = p.peek();
      if (ahead.kind === 'ident' && isSnakeCase(ahead.text) && p.atPunct('=>', 1)) {
        binder = { name: ahead.text, span: ahead.span };
        p.advance();
        p.expectPunct('=>');
      }
      const expr = parseExpr(p, true);
      ensures.push({
        kind: 'ensures',
        ...(binder !== undefined ? { binder } : {}),
        expr,
        span: makeSpan(eTok.span.start, expr.span.end),
      });
    }
  }

  const becauseRes = p.expectBecause();
  const body = parseWorkflowBlock(p);
  const endPos = p.prev().span.end;
  return {
    kind: 'WorkflowDecl',
    name,
    params,
    returnType,
    requires,
    refuses,
    ensures,
    because: becauseRes.because,
    ...(becauseRes.decisions !== undefined ? { decisions: becauseRes.decisions } : {}),
    ...(becauseRes.decisions !== undefined ? { decisionsEnd: becauseRes.endPos } : {}),
    body,
    span: makeSpan(startTok.span.start, endPos),
  };
}
