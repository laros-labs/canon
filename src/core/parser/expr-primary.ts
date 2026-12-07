import type { Expr } from '../ast.ts';
import { makeSpan } from '../diagnostics.ts';
import type { ParserCursor } from './state.ts';
import { parseQualifiedName, toRecordTypeRef } from './types.ts';

const BUILTIN_CALL_KEYWORDS = new Set([
  'some',
  'ok',
  'err',
  'is_ok',
  'is_err',
  'live',
  'instances',
  'bottom',
  'top',
  'at',
  'next',
  'once',
  'historically',
  'map_empty',
  'unchanged',
]);

export function parsePrimary(p: ParserCursor, allowBrace: boolean): Expr {
  const tok = p.peek();

  if (tok.kind === 'int') {
    p.advance();
    return { kind: 'int', raw: tok.text, value: tok.value ?? tok.text, span: tok.span };
  }
  if (tok.kind === 'string') {
    p.advance();
    return { kind: 'string', value: tok.value ?? '', span: tok.span };
  }
  if (p.matchKw('true')) {
    return { kind: 'bool', value: true, span: tok.span };
  }
  if (p.matchKw('false')) {
    return { kind: 'bool', value: false, span: tok.span };
  }
  if (p.matchKw('unit')) {
    return { kind: 'unit', span: tok.span };
  }
  if (p.matchKw('none')) {
    return { kind: 'none', span: tok.span };
  }
  if (p.matchKw('self')) {
    return { kind: 'self', span: tok.span };
  }
  if (p.matchKw('unchanged_all')) {
    return { kind: 'unchanged_all', span: tok.span };
  }
  if (p.matchKw('state')) {
    p.expectPunct('.');
    const field = p.expectFieldName(false);
    return {
      kind: 'state_field',
      field,
      span: makeSpan(tok.span.start, field.span.end),
    };
  }

  if (tok.kind === 'kw' && tok.text === 'map_of') {
    p.advance();
    p.expectPunct('(');
    p.expectPunct('[');
    const entries = p.parseDelimited(']', () => p.hooks.parseMapEntry(p), {
      trailingComma: true,
      allowEmpty: true,
    });
    p.expectPunct(']');
    const end = p.expectPunct(')').span.end;
    return { kind: 'map_of', entries, span: makeSpan(tok.span.start, end) };
  }

  if (tok.kind === 'kw' && BUILTIN_CALL_KEYWORDS.has(tok.text)) {
    p.advance();
    p.expectPunct('(');
    const args = p.atPunct(')') ? [] : p.hooks.parseArgList(p);
    const end = p.expectPunct(')').span.end;
    return {
      kind: 'builtin',
      name: tok.text,
      args,
      span: makeSpan(tok.span.start, end),
    };
  }

  if (p.atKw('all') || p.atKw('exists')) {
    const qTok = p.advance();
    const quantifier = qTok.text as 'all' | 'exists';
    p.expectPunct('(');
    const item = p.expectIdent('snake', 'Quantifier variable');
    p.expectKw('in');
    const iter = p.hooks.parseExpr(p, true);
    p.expectPunct(':');
    const body = p.hooks.parseExpr(p, true);
    const end = p.expectPunct(')').span.end;
    return {
      kind: 'quantified',
      quantifier,
      item,
      iter,
      body,
      span: makeSpan(qTok.span.start, end),
    };
  }

  if (p.matchPunct('(')) {
    const inner = p.hooks.parseExpr(p, true);
    const end = p.expectPunct(')').span.end;
    return { kind: 'paren', inner, span: makeSpan(tok.span.start, end) };
  }

  if (p.matchPunct('{')) {
    if (p.matchPunct('}')) {
      return { kind: 'set_lit', elements: [], span: makeSpan(tok.span.start, p.prev().span.end) };
    }
    if ((p.atIdent() || p.peek().kind === 'kw') && p.atPunct(':', 1)) {
      const fields = p.parseDelimited('}', () => p.hooks.parseFieldInit(p), {
        trailingComma: true,
        allowEmpty: false,
      });
      const end = p.expectPunct('}').span.end;
      if (fields.length < 2) {
        p.errorAt(
          'E101',
          makeSpan(tok.span.start, end),
          'Anonymous record literals must have at least two fields.',
          'Prefix single-field record literals with their type name: TypeName { field: value }.',
        );
      }
      return { kind: 'record_lit', fields, span: makeSpan(tok.span.start, end) };
    }
    const elements = p.parseDelimited('}', () => p.hooks.parseExpr(p, true), {
      trailingComma: true,
      allowEmpty: true,
    });
    const end = p.expectPunct('}').span.end;
    return { kind: 'set_lit', elements, span: makeSpan(tok.span.start, end) };
  }

  if (p.matchPunct('[')) {
    if (p.matchPunct(']')) {
      return { kind: 'list_lit', elements: [], span: makeSpan(tok.span.start, p.prev().span.end) };
    }
    const first = p.hooks.parseExpr(p, true);
    if (p.matchKw('for')) {
      const item = p.expectIdent('snake', 'Comprehension variable');
      p.expectKw('in');
      const iter = p.hooks.parseExpr(p, true);
      let where: Expr | undefined;
      if (p.matchKw('where')) {
        where = p.hooks.parseExpr(p, true);
      }
      const end = p.expectPunct(']').span.end;
      return {
        kind: 'list_comp',
        expr: first,
        item,
        iter,
        ...(where !== undefined ? { where } : {}),
        span: makeSpan(tok.span.start, end),
      };
    }
    const elements: Expr[] = [first];
    while (p.matchPunct(',')) {
      if (p.atPunct(']')) break;
      const before = p.pos;
      elements.push(p.hooks.parseExpr(p, true));
      if (p.pos === before) p.advance();
    }
    const end = p.expectPunct(']').span.end;
    return { kind: 'list_lit', elements, span: makeSpan(tok.span.start, end) };
  }

  if (tok.kind === 'ident') {
    const qname = parseQualifiedName(p);
    if (allowBrace && p.matchPunct('{')) {
      const typeRef = toRecordTypeRef(p, qname, 'Record literal');
      const fields = p.atPunct('}') ? [] : p.hooks.parseFieldInitList(p);
      const end = p.expectPunct('}').span.end;
      return {
        kind: 'record_lit',
        typeRef,
        fields,
        span: makeSpan(tok.span.start, end),
      };
    }

    return {
      kind: 'ref',
      name: qname,
      span: qname.span,
    };
  }

  if (tok.kind === 'kw') {
    p.advance();
    p.errorAt('E104', tok.span, `Reserved keyword "${tok.text}" cannot be used in an expression here.`);
    return {
      kind: 'ref',
      name: { segments: [{ name: tok.text, span: tok.span }], span: tok.span },
      span: tok.span,
    };
  }

  p.errorAt('E101', tok.span, `Unexpected token ${p.describeToken(tok)} in expression.`);
  if (!p.atEof()) p.advance();
  return {
    kind: 'ref',
    name: { segments: [{ name: '__error__', span: tok.span }], span: tok.span },
    span: tok.span,
  };
}
