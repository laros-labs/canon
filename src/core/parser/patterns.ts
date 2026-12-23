import type { FieldPat, Outcome, Pattern, PatternAtom, QualifiedName, SinglePattern, StringNode, TypeRef } from '../ast.ts';
import { makeSpan } from '../diagnostics.ts';
import { isPascalCase, isSnakeCase } from '../tokens.ts';
import type { ParserCursor } from './state.ts';
import { parseQualifiedName, parseTypeRef, toRecordTypeRef } from './types.ts';

export function parsePattern(p: ParserCursor, inGrid: boolean): Pattern {
  const first = parseSinglePattern(p, inGrid);
  if (!p.atPunct(',')) {
    return first;
  }
  const items: SinglePattern[] = [first];
  while (p.matchPunct(',')) {
    items.push(parseSinglePattern(p, inGrid));
  }
  return { kind: 'any_of', items, span: makeSpan(items[0]!.span.start, items[items.length - 1]!.span.end) };
}

export function parseSinglePattern(p: ParserCursor, inGrid: boolean): SinglePattern {
  const start = p.peek().span.start;
  if (p.matchPunct('_')) {
    return { kind: 'wildcard', span: p.prev().span };
  }
  if (p.matchKw('in')) {
    const subset = parseTypeRef(p, 'pascal');
    return { kind: 'in_subset', subset, span: makeSpan(start, subset.span.end) };
  }
  if (p.matchPunct('(')) {
    const inner = parsePattern(p, inGrid);
    const end = p.expectPunct(')').span.end;
    return { kind: 'paren', inner, span: makeSpan(start, end) };
  }
  return parsePatternAtom(p, inGrid);
}

function checkVariantQualifiedCase(p: ParserCursor, qname: QualifiedName): void {
  const segs = qname.segments;
  if (segs.length === 1) {
    p.checkCase(segs[0]!, 'snake', 'Variant pattern');
  } else if (segs.length === 2) {
    const first = segs[0]!;
    const second = segs[1]!;
    if (first.name !== '__error__' && !isPascalCase(first.name) && !isSnakeCase(first.name)) {
      p.errorAt('E108', first.span, `Qualifier "${first.name}" must be PascalCase (enum) or snake_case (area).`);
    }
    p.checkCase(second, 'snake', 'Variant name');
  } else if (segs.length >= 3) {
    p.checkCase(segs[0]!, 'snake', 'Area qualifier');
    p.checkCase(segs[1]!, 'pascal', 'Enum qualifier');
    p.checkCase(segs[2]!, 'snake', 'Variant name');
  }
}

export function parsePatternAtom(p: ParserCursor, inGrid: boolean): PatternAtom {
  const start = p.peek().span.start;
  if (p.matchKw('true')) {
    return { kind: 'bool', value: true, span: p.prev().span };
  }
  if (p.matchKw('false')) {
    return { kind: 'bool', value: false, span: p.prev().span };
  }
  if (p.matchKw('none')) {
    return { kind: 'none', span: p.prev().span };
  }
  if (p.matchKw('let')) {
    const name = p.expectContextualIdent('snake', 'Pattern binder');
    let subset: TypeRef | undefined;
    if (p.matchKw('in')) {
      subset = parseTypeRef(p, 'pascal');
    }
    const span = makeSpan(start, p.prev().span.end);
    if (inGrid) {
      p.errorAt('E107', span, `Pattern binder "let ${name.name}" is not allowed inside a grid row.`);
    }
    return { kind: 'binder', name, ...(subset !== undefined ? { subset } : {}), span };
  }
  if (p.matchKw('some')) {
    p.expectPunct('(');
    const inner = parsePattern(p, inGrid);
    const end = p.expectPunct(')').span.end;
    return { kind: 'some', inner, span: makeSpan(start, end) };
  }
  if (p.matchKw('ok')) {
    p.expectPunct('(');
    const inner = parsePattern(p, inGrid);
    const end = p.expectPunct(')').span.end;
    return { kind: 'ok', inner, span: makeSpan(start, end) };
  }
  if (p.atKw('err') && p.atPunct('(', 1)) {
    p.advance();
    p.expectPunct('(');
    const inner = parsePattern(p, inGrid);
    const end = p.expectPunct(')').span.end;
    return { kind: 'err', inner, span: makeSpan(start, end) };
  }
  if (p.matchKw('tuple')) {
    p.expectPunct('(');
    const elements = p.parseDelimited(')', () => parsePattern(p, inGrid), {
      trailingComma: false,
      allowEmpty: false,
      emptyMessage: 'Tuple pattern requires at least 2 elements.',
    });
    const end = p.expectPunct(')').span.end;
    if (elements.length < 2) {
      p.errorAt('E101', makeSpan(start, end), 'Tuple pattern "tuple(p1, p2, ...)" requires at least 2 elements.');
    }
    return { kind: 'tuple', elements, span: makeSpan(start, end) };
  }
  if (p.matchPunct('{')) {
    const items = p.parseDelimited('}', () => p.expectContextualIdent('snake', 'Set pattern member'), {
      trailingComma: false,
      allowEmpty: true,
    });
    const end = p.expectPunct('}').span.end;
    return { kind: 'set', items, span: makeSpan(start, end) };
  }

  const qname = parseQualifiedName(p);
  if (p.matchPunct('{')) {
    const lastSeg = qname.segments[qname.segments.length - 1]!;
    if (!isPascalCase(lastSeg.name)) {
      checkVariantQualifiedCase(p, qname);
      const namedFields: FieldPat[] = [];
      let hasRest = false;
      while (!p.atPunct('}') && !p.atEof()) {
        const before = p.pos;
        if (p.matchPunct('..')) {
          hasRest = true;
          p.matchPunct(',');
          if (!p.atPunct('}')) {
            p.errorAt('E101', p.peek().span, '".." must be the last item in a named variant pattern.');
          }
          break;
        }
        if (p.matchKw('let')) {
          const letStart = p.prev().span.start;
          const fName = p.expectContextualIdent('snake', 'Pattern binder');
          const fSpan = makeSpan(letStart, fName.span.end);
          if (inGrid) {
            p.errorAt('E107', fSpan, `Pattern binder "let ${fName.name}" is not allowed inside a grid row.`);
          }
          namedFields.push({ name: fName, pattern: { kind: 'binder', name: fName, span: fSpan }, span: fSpan });
        } else {
          const fName = p.expectFieldName(true);
          p.expectPunct(':');
          const pattern = parseSinglePattern(p, inGrid);
          namedFields.push({ name: fName, pattern, span: makeSpan(fName.span.start, pattern.span.end) });
        }
        if (!p.matchPunct(',')) {
          if (!p.atPunct('}')) {
            p.errorAt('E101', p.peek().span, `Expected "," or "}" in named variant pattern, got ${p.describeToken(p.peek())}.`);
          }
          break;
        }
        if (p.pos === before && !p.atEof()) p.advance();
      }
      const end = p.expectPunct('}').span.end;
      return {
        kind: 'variant',
        name: qname,
        args: [],
        namedFields,
        ...(hasRest ? { hasRest: true } : {}),
        span: makeSpan(start, end),
      };
    }
    const typeRef = toRecordTypeRef(p, qname, 'Record pattern');

    const fields = p.parseDelimited(
      '}',
      (): FieldPat => {
        const fName = p.expectFieldName(true);
        p.expectPunct(':');
        const pattern = parseSinglePattern(p, inGrid);
        return { name: fName, pattern, span: makeSpan(fName.span.start, pattern.span.end) };
      },
      { trailingComma: true, allowEmpty: true },
    );
    const end = p.expectPunct('}').span.end;
    return { kind: 'record', typeRef, fields, span: makeSpan(start, end) };
  }

  checkVariantQualifiedCase(p, qname);
  if (p.matchPunct('(')) {
    const args = p.parseDelimited(')', () => parseSinglePattern(p, inGrid), {
      trailingComma: false,
      allowEmpty: false,
      emptyMessage: 'Variant pattern parentheses cannot be empty.',
    });
    const end = p.expectPunct(')').span.end;
    return { kind: 'variant', name: qname, args, span: makeSpan(start, end) };
  }

  return { kind: 'variant', name: qname, args: [], span: qname.span };
}

export function parseOutcome(p: ParserCursor): Outcome {
  if (p.matchPunct('?')) {
    const start = p.prev().span.start;
    let question: StringNode | undefined;
    if (p.matchPunct('(')) {
      question = p.expectString();
      p.expectPunct(')');
    }
    return { kind: 'hole', ...(question !== undefined ? { question } : {}), span: makeSpan(start, p.prev().span.end) };
  }
  const expr = p.hooks.parseExpr(p, true);
  return { kind: 'expr', expr, span: expr.span };
}
