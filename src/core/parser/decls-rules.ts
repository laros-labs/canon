import type {
  AssumeDecl,
  GridDecl,
  GridRow,
  IdentNode,
  InvariantDecl,
  Outcome,
  Pattern,
  RuleDecl,
  SkipClause,
  WhenClause,
} from '../ast.ts';
import { makeSpan, type Position } from '../diagnostics.ts';
import { parseRecDepthClause } from './decls-types.ts';
import { parseExpr } from './expr.ts';
import { parseOutcome, parsePattern } from './patterns.ts';
import type { ParserCursor } from './state.ts';
import { parseOptionalTypeParams, parseParamList, parseTypeExpr } from './types.ts';

export function parseSkipClause(p: ParserCursor): SkipClause {
  const start = p.expectKw('skip').span.start;
  p.expectKw('when');
  const condition = parseExpr(p, true);
  const becauseRes = p.expectBecause();
  return {
    condition,
    because: becauseRes.because,
    ...(becauseRes.decisions !== undefined ? { decisions: becauseRes.decisions } : {}),
    span: makeSpan(start, becauseRes.endPos),
  };
}

export function parseRuleDecl(p: ParserCursor, recStart?: Position): RuleDecl {
  const start = p.expectKw('rule').span.start;
  const name = p.expectIdent('snake', 'Rule name');
  const typeParams = parseOptionalTypeParams(p);
  p.expectPunct('(');
  const params = p.atPunct(')') ? [] : parseParamList(p);
  p.expectPunct(')');
  p.expectPunct('->');
  const returnType = parseTypeExpr(p);
  const { maxDepth, maxDepthRef } = parseRecDepthClause(p, recStart, 'rule', name);
  const recMeta = {
    ...(recStart !== undefined ? { isRec: true } : {}),
    ...(maxDepth !== undefined ? { maxDepth } : {}),
    ...(maxDepthRef !== undefined ? { maxDepthRef } : {}),
  };

  let byPriority = false;
  if (p.matchKw('by')) {
    p.expectKw('priority');
    byPriority = true;
  }

  const becauseRes = p.expectBecause();

  if (p.matchPunct('=')) {
    const expr = parseExpr(p, true);
    return {
      kind: 'RuleDecl',
      ...recMeta,
      name,
      ...(typeParams !== undefined ? { typeParams } : {}),
      params,
      returnType,
      byPriority,
      because: becauseRes.because,
      ...(becauseRes.decisions !== undefined ? { decisions: becauseRes.decisions, decisionsEnd: becauseRes.endPos } : {}),
      body: { kind: 'expr', expr },
      span: makeSpan(recStart ?? start, expr.span.end),
    };
  }

  p.expectPunct('{');
  const skips: SkipClause[] = [];
  while (p.atKw('skip')) {
    skips.push(parseSkipClause(p));
  }
  const whens: WhenClause[] = [];
  while (p.atKw('when')) {
    const wStart = p.advance().span.start;
    const cond = parseExpr(p, true);
    p.expectPunct('=>');
    const outcome = parseOutcome(p);
    whens.push({ condition: cond, outcome, span: makeSpan(wStart, outcome.span.end) });
  }
  if (whens.length === 0) {
    p.errorAt('E101', p.peek().span, 'Rule block requires at least one "when" clause.');
  }
  let otherwise: Outcome | undefined;
  if (p.matchKw('otherwise')) {
    const oTok = p.prev();
    if (!byPriority) {
      p.errorAt('E101', oTok.span, '"otherwise" is only allowed on rules declared with "by priority".');
    }
    p.expectPunct('=>');
    otherwise = parseOutcome(p);
  }
  const end = p.expectPunct('}').span.end;
  return {
    kind: 'RuleDecl',
    ...recMeta,
    name,
    ...(typeParams !== undefined ? { typeParams } : {}),
    params,
    returnType,
    byPriority,
    because: becauseRes.because,
    ...(becauseRes.decisions !== undefined ? { decisions: becauseRes.decisions, decisionsEnd: becauseRes.endPos } : {}),
    body: { kind: 'cases', skips, whens, ...(otherwise !== undefined ? { otherwise } : {}) },
    span: makeSpan(recStart ?? start, end),
  };
}

export function parseGridDecl(p: ParserCursor): GridDecl {
  const start = p.expectKw('grid').span.start;
  const name = p.expectIdent('snake', 'Grid name');
  p.expectPunct('(');
  const params = p.atPunct(')') ? [] : parseParamList(p);
  p.expectPunct(')');
  if (params.length === 0) {
    p.errorAt('E106', name.span, 'Grid declaration requires at least one parameter.');
  }
  p.expectPunct('->');
  const returnType = parseTypeExpr(p);
  const becauseRes = p.expectBecause();
  p.expectPunct('{');

  const skips: SkipClause[] = [];
  while (p.atKw('skip')) {
    skips.push(parseSkipClause(p));
  }

  const headerStart = p.expectPunct('|').span.start;
  const headerParams: IdentNode[] = [];
  while (!p.atPunct('=>') && !p.atPunct('}') && !p.atEof()) {
    const before = p.pos;
    headerParams.push(p.expectContextualIdent('snake', 'Grid header parameter'));
    p.expectPunct('|');
    if (p.pos === before) {
      p.advance();
    }
  }
  p.expectPunct('=>');
  const outcomeLabel = p.expectContextualIdent('snake', 'Grid outcome label');
  const headerEnd = p.expectPunct('|').span.end;
  const headerSpan = makeSpan(headerStart, headerEnd);

  if (headerParams.length !== params.length) {
    p.errorAt(
      'E106',
      headerSpan,
      `Grid header has ${headerParams.length} parameter column(s), but grid declares ${params.length}.`,
      'Format grid header as: | col1 | col2 => out |',
    );
  } else {
    for (let i = 0; i < params.length; i++) {
      if (headerParams[i]!.name === '__error__') continue;
      if (headerParams[i]!.name !== params[i]!.name.name) {
        p.errorAt(
          'E106',
          headerParams[i]!.span,
          `Grid header column ${i + 1} is "${headerParams[i]!.name}", expected "${params[i]!.name.name}".`,
          'Format grid header as: | col1 | col2 => out |',
        );
      }
    }
  }

  const rows: GridRow[] = [];
  while (p.atPunct('|')) {
    const rStart = p.advance().span.start;
    const patterns: Pattern[] = [];
    while (!p.atPunct('=>') && !p.atPunct('}') && !p.atEof()) {
      const before = p.pos;
      patterns.push(parsePattern(p, true));
      p.expectPunct('|');
      if (p.pos === before) {
        p.advance();
      }
    }
    p.expectPunct('=>');
    const outcome = parseOutcome(p);
    const rEnd = p.expectPunct('|').span.end;
    const rSpan = makeSpan(rStart, rEnd);
    if (patterns.length !== params.length) {
      p.errorAt('E106', rSpan, `Grid row has ${patterns.length} pattern cell(s), expected ${params.length}.`);
    }
    rows.push({ patterns, outcome, span: rSpan });
  }

  if (rows.length === 0) {
    p.errorAt('E101', p.peek().span, 'Grid requires at least one row.');
  }

  const end = p.expectPunct('}').span.end;
  return {
    kind: 'GridDecl',
    name,
    params,
    returnType,
    because: becauseRes.because,
    ...(becauseRes.decisions !== undefined ? { decisions: becauseRes.decisions, decisionsEnd: becauseRes.endPos } : {}),
    skips,
    headerParams,
    outcomeLabel,
    rows,
    span: makeSpan(start, end),
  };
}

function parseConstraintBody(
  p: ParserCursor,
  kw: 'assume' | 'invariant',
  label: string,
  allowInductive: boolean,
): {
  readonly start: ReturnType<ParserCursor['expectKw']>['span']['start'];
  readonly name: IdentNode;
  readonly inductive: boolean;
  readonly becauseRes: ReturnType<ParserCursor['expectBecause']>;
  readonly expr: ReturnType<typeof parseExpr>;
  readonly end: ReturnType<ParserCursor['expectPunct']>['span']['end'];
} {
  const start = p.expectKw(kw).span.start;
  const name = p.expectIdent('snake', label);
  let inductive = false;
  if (allowInductive && p.matchPunct('[')) {
    p.expectKw('inductive');
    p.expectPunct(']');
    inductive = true;
  }
  const becauseRes = p.expectBecause();
  p.expectPunct('{');
  const expr = parseExpr(p, true);
  const end = p.expectPunct('}').span.end;
  return { start, name, inductive, becauseRes, expr, end };
}

export function parseAssumeDecl(p: ParserCursor): AssumeDecl {
  const { start, name, becauseRes, expr, end } = parseConstraintBody(p, 'assume', 'Assume name', false);
  return {
    kind: 'AssumeDecl',
    name,
    because: becauseRes.because,
    ...(becauseRes.decisions !== undefined ? { decisions: becauseRes.decisions, decisionsEnd: becauseRes.endPos } : {}),
    expr,
    span: makeSpan(start, end),
  };
}

export function parseInvariantDecl(p: ParserCursor): InvariantDecl {
  const { start, name, inductive, becauseRes, expr, end } = parseConstraintBody(p, 'invariant', 'Invariant name', true);
  return {
    kind: 'InvariantDecl',
    name,
    inductive,
    because: becauseRes.because,
    ...(becauseRes.decisions !== undefined ? { decisions: becauseRes.decisions, decisionsEnd: becauseRes.endPos } : {}),
    expr,
    span: makeSpan(start, end),
  };
}
