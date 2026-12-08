import type {
  Expr,
  IdentNode,
  IntNode,
  LawDecl,
  LawTarget,
  QuantItem,
  StepParam,
  StringNode,
  SweepDecl,
  SweepSkip,
  TypeExpr,
} from '../ast.ts';
import { makeSpan } from '../diagnostics.ts';
import { parseExpr } from './expr.ts';
import type { ParserCursor } from './state.ts';
import { parseSweepQualifiedName, parseTypeExpr } from './types.ts';

export function parseLawDecl(p: ParserCursor): LawDecl {
  const start = p.expectKw('law').span.start;
  const name = p.expectIdent('snake', 'Law name');
  p.expectPunct('[');

  let mode: 'pure' | 'any' | 'reachable' = 'pure';
  const modeTok = p.peek();
  if (p.matchKw('pure')) mode = 'pure';
  else if (p.matchKw('any')) mode = 'any';
  else if (p.matchKw('reachable')) mode = 'reachable';
  else {
    p.errorAt(
      'E101',
      modeTok.span,
      `Expected law mode ("pure", "any", or "reachable"), got ${p.describeToken(modeTok)}.`,
    );
    p.advance();
  }

  let inductive = false;
  let seenInductive = false;
  let steps: { min: IntNode; max?: IntNode } | undefined;
  let seenSteps = false;
  while (p.matchPunct(',')) {
    if (p.matchKw('inductive')) {
      if (seenInductive) {
        p.errorAt('E101', p.prev().span, 'Duplicate "inductive" modifier in law declaration.');
      }
      seenInductive = true;
      inductive = true;
    } else if (p.matchKw('steps')) {
      const stepsTok = p.prev();
      if (seenSteps) {
        p.errorAt('E101', stepsTok.span, 'Duplicate "steps" modifier in law declaration.');
      }
      seenSteps = true;
      const min = p.expectInt();
      let max: IntNode | undefined;
      if (p.matchPunct('..')) {
        max = p.expectInt();
      }
      steps = max !== undefined ? { min, max } : { min };
    } else {
      const tok = p.peek();
      p.errorAt(
        'E101',
        tok.span,
        `Expected "inductive" or "steps", got ${p.describeToken(tok)}.`,
      );
      p.advance();
    }
  }

  const targets: LawTarget[] = [];
  const adapters: IdentNode[] = [];
  const tagTargets: IdentNode[] = [];
  const parseTarget = (): void => {
    const tStart = p.peek().span.start;
    if (p.matchPunct('@')) {
      const name = p.expectIdent('snake', 'Law tag target');
      targets.push({ kind: 'tag', name, span: makeSpan(tStart, name.span.end) });
      tagTargets.push(name);
    } else {
      const name = p.expectIdent('snake', 'Adapter name');
      targets.push({ kind: 'adapter', name, span: makeSpan(tStart, name.span.end) });
      adapters.push(name);
    }
  };
  if (p.matchKw('on')) {
    parseTarget();
    while (p.matchPunct(',')) {
      parseTarget();
    }
  }
  p.expectPunct(']');
  if (targets.length === 0 && p.matchKw('on')) {
    parseTarget();
    while (p.matchPunct(',')) {
      parseTarget();
    }
  }

  const becauseRes = p.expectBecause();
  p.expectPunct('{');

  const quantifiers: QuantItem[] = [];
  let where: Expr | undefined;
  if (p.matchKw('for')) {
    p.expectKw('any');
    quantifiers.push(parseQuantItem(p));
    while (p.matchPunct(',')) {
      quantifiers.push(parseQuantItem(p));
    }
    if (p.matchKw('where')) {
      where = parseExpr(p, true);
    }
    p.expectPunct(':');
  }

  const body = parseExpr(p, true);
  const end = p.expectPunct('}').span.end;
  return {
    kind: 'LawDecl',
    name,
    mode,
    inductive,
    ...(steps !== undefined ? { steps } : {}),
    targets,
    adapters,
    tagTargets,
    because: becauseRes.because,
    ...(becauseRes.decisions !== undefined
      ? { decisions: becauseRes.decisions, decisionsEnd: becauseRes.endPos }
      : {}),
    quantifiers,
    ...(where !== undefined ? { where } : {}),
    body,
    span: makeSpan(start, end),
  };
}

function parseStepParam(p: ParserCursor): StepParam {
  const name = p.expectContextualIdent('snake', 'Step parameter');
  let type: TypeExpr | undefined;
  if (p.matchPunct(':')) {
    type = parseTypeExpr(p);
  }
  return {
    name,
    ...(type !== undefined ? { type } : {}),
    span: makeSpan(name.span.start, (type ?? name).span.end),
  };
}

function parseQuantItem(p: ParserCursor): QuantItem {
  const start = p.peek().span.start;
  if (p.matchKw('step')) {
    let action: IdentNode | undefined;
    let stepParams: StepParam[] | undefined;
    if (p.atIdent()) {
      action = p.expectIdent('snake', 'Action or query name');
    }
    if (p.matchPunct('(')) {
      stepParams = p.parseDelimited(')', () => parseStepParam(p), {
        trailingComma: false,
        allowEmpty: true,
      });
      p.expectPunct(')');
    }
    let resultVar: IdentNode | undefined;
    if (p.matchPunct('->')) {
      resultVar = p.expectContextualIdent('snake', 'Step result variable');
    }
    return {
      kind: 'step',
      ...(action !== undefined ? { action } : {}),
      ...(stepParams !== undefined ? { stepParams } : {}),
      ...(resultVar !== undefined ? { resultVar } : {}),
      span: makeSpan(start, p.prev().span.end),
    };
  }

  const names: IdentNode[] = [];
  names.push(p.expectContextualIdent('snake', 'Quantified variable'));
  while (p.matchPunct(',')) {
    names.push(p.expectContextualIdent('snake', 'Quantified variable'));
  }
  p.expectPunct(':');
  let domain: Extract<QuantItem, { kind: 'vars' }>['domain'];
  if (p.matchKw('state')) {
    domain = { kind: 'state' };
  } else if (p.matchKw('permutation')) {
    p.expectPunct('(');
    const expr = parseExpr(p, true);
    p.expectPunct(')');
    domain = { kind: 'permutation', expr };
  } else {
    domain = { kind: 'type', type: parseTypeExpr(p) };
  }
  return {
    kind: 'vars',
    names,
    domain,
    span: makeSpan(start, p.prev().span.end),
  };
}

export function parseSweepDecl(p: ParserCursor): SweepDecl {
  const start = p.expectKw('sweep').span.start;
  const name = p.expectIdent('snake', 'Sweep name');
  p.expectKw('on');
  const target = parseSweepQualifiedName(p, 'Sweep target');
  const becauseRes = p.expectBecause();
  p.expectPunct('{');

  p.expectKw('seeds');
  p.expectPunct('[');
  const seeds = p.parseDelimited(']', () => p.expectString(), {
    trailingComma: true,
    allowEmpty: false,
    emptyMessage: 'Sweep "seeds" requires at least one string.',
  });
  p.expectPunct(']');

  p.expectKw('axes');
  p.expectPunct('[');
  const axes = p.parseDelimited(']', () => parseSweepQualifiedName(p, 'Sweep axis'), {
    trailingComma: true,
    allowEmpty: false,
    emptyMessage: 'Sweep "axes" requires at least one axis.',
  });
  p.expectPunct(']');

  const skips: SweepSkip[] = [];
  while (p.matchKw('skips')) {
    const skStart = p.prev().span.start;
    p.expectPunct('[');
    const skAxes = p.parseDelimited(']', () => parseSweepQualifiedName(p, 'Skipped axis'), {
      trailingComma: false,
      allowEmpty: false,
      emptyMessage: 'Sweep "skips" requires at least one axis.',
    });
    p.expectPunct(']');
    const skBecauseRes = p.expectBecause();
    skips.push({
      axes: skAxes,
      because: skBecauseRes.because,
      ...(skBecauseRes.decisions !== undefined ? { decisions: skBecauseRes.decisions } : {}),
      span: makeSpan(skStart, skBecauseRes.endPos),
    });
  }

  let mustStay: StringNode[] = [];
  if (p.matchKw('must_stay')) {
    p.expectPunct('[');
    mustStay = p.parseDelimited(']', () => p.expectString(), {
      trailingComma: true,
      allowEmpty: false,
      emptyMessage: 'Sweep "must_stay" requires at least one string.',
    });
    p.expectPunct(']');
  }

  p.expectKw('expect');
  p.expectPunct('(');
  const p1 = p.expectIdent('snake', 'Sweep expect parameter');
  p.expectPunct(',');
  const p2 = p.expectIdent('snake', 'Sweep expect parameter');
  p.expectPunct(',');
  const p3 = p.expectIdent('snake', 'Sweep expect parameter');
  p.expectPunct(')');
  p.expectPunct(':');
  const expectExpr = parseExpr(p, true);
  const end = p.expectPunct('}').span.end;

  return {
    kind: 'SweepDecl',
    name,
    target,
    because: becauseRes.because,
    ...(becauseRes.decisions !== undefined
      ? { decisions: becauseRes.decisions, decisionsEnd: becauseRes.endPos }
      : {}),
    seeds,
    axes,
    skips,
    mustStay,
    expectParams: [p1, p2, p3],
    expectExpr,
    span: makeSpan(start, end),
  };
}
