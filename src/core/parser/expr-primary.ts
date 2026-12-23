import type { Expr, LambdaParam, StringNode, TypeExpr } from '../ast.ts';
import { makeSpan } from '../diagnostics.ts';
import { isPascalCase } from '../tokens.ts';
import type { ParserCursor } from './state.ts';
import { parseQualifiedName, parseTypeExpr, toRecordTypeRef } from './types.ts';

function looksLikeRecordTypeArgsBrace(p: ParserCursor): boolean {
  if (!p.atPunct('<')) return false;
  let angle = 0;
  let parens = 0;
  let braces = 0;
  for (let i = 0; i < 128; i++) {
    const t = p.peek(i);
    if (t.kind === 'eof') return false;
    if (t.kind === 'punct') {
      if (t.text === '<') angle += 1;
      else if (t.text === '>') {
        angle -= 1;
        if (angle === 0 && parens === 0 && braces === 0) return p.atPunct('{', i + 1);
        if (angle < 0) return false;
      } else if (t.text === '>>') {
        angle -= 2;
        if (angle === 0 && parens === 0 && braces === 0) return p.atPunct('{', i + 1);
        if (angle <= 0) return false;
      } else if (t.text === '(') parens += 1;
      else if (t.text === ')') parens -= 1;
      else if (t.text === '{') braces += 1;
      else if (t.text === '}') braces -= 1;
      else if (
        parens === 0 &&
        braces === 0 &&
        (t.text === ';' || t.text === '==' || t.text === '!=' || t.text === '=>' || t.text === '<=' || t.text === '>=')
      ) {
        return false;
      }
    } else if (
      t.kind === 'kw' &&
      parens === 0 &&
      braces === 0 &&
      (t.text === 'then' || t.text === 'else' || t.text === 'implies' || t.text === 'and' || t.text === 'or')
    ) {
      return false;
    }
  }
  return false;
}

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

function looksLikeLambda(p: ParserCursor): boolean {
  if (!p.atKw('fn') || !p.atPunct('(', 1)) return false;
  let depth = 0;
  for (let i = 1; i < 256; i++) {
    const t = p.peek(i);
    if (t.kind === 'eof') return false;
    if (t.kind === 'punct' && t.text === '(') depth += 1;
    else if (t.kind === 'punct' && t.text === ')') {
      depth -= 1;
      if (depth === 0) return p.atPunct('=>', i + 1);
    }
  }
  return false;
}

export function parsePrimary(p: ParserCursor, allowBrace: boolean): Expr {
  const tok = p.peek();

  if (tok.kind === 'int') {
    const dot = p.peek(1);
    const frac = p.peek(2);
    if (
      dot.kind === 'punct' &&
      dot.text === '.' &&
      frac.kind === 'int' &&
      tok.span.end.offset === dot.span.start.offset &&
      dot.span.end.offset === frac.span.start.offset
    ) {
      p.advance();
      p.advance();
      p.advance();
      const intDigits = tok.value ?? tok.text;
      const fracDigits = frac.value ?? frac.text;
      return {
        kind: 'decimal',
        raw: `${tok.text}.${frac.text}`,
        unscaled: `${intDigits}${fracDigits}`,
        scale: fracDigits.length,
        span: makeSpan(tok.span.start, frac.span.end),
      };
    }
    p.advance();
    return { kind: 'int', raw: tok.text, value: tok.value ?? tok.text, span: tok.span };
  }
  if (looksLikeLambda(p)) {
    const start = p.advance().span.start;
    p.expectPunct('(');
    const params: LambdaParam[] = p.atPunct(')')
      ? []
      : p.parseDelimited(
          ')',
          () => {
            const pName = p.expectContextualIdent('snake', 'Lambda parameter');
            let pType: TypeExpr | undefined;
            if (p.matchPunct(':')) pType = parseTypeExpr(p);
            return {
              name: pName,
              ...(pType !== undefined ? { type: pType } : {}),
              span: makeSpan(pName.span.start, pType?.span.end ?? pName.span.end),
            };
          },
          { trailingComma: false, allowEmpty: true },
        );
    p.expectPunct(')');
    p.expectPunct('=>');
    const body = p.hooks.parseExpr(p, true);
    return { kind: 'lambda', params, body, span: makeSpan(start, body.span.end) };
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
  if (p.matchPunct('?')) {
    let question: StringNode | undefined;
    if (p.matchPunct('(')) {
      question = p.expectString();
      p.expectPunct(')');
    }
    return { kind: 'hole', ...(question !== undefined ? { question } : {}), span: makeSpan(tok.span.start, p.prev().span.end) };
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
    return { kind: 'state_field', field, span: makeSpan(tok.span.start, field.span.end) };
  }

  if (tok.kind === 'kw' && tok.text === 'map_of') {
    p.advance();
    p.expectPunct('(');
    p.expectPunct('[');
    if (p.matchPunct(']')) {
      const end = p.expectPunct(')').span.end;
      return { kind: 'map_of', entries: [], span: makeSpan(tok.span.start, end) };
    }
    const first = p.hooks.parseMapEntry(p);
    if (p.matchKw('for')) {
      const item = p.expectContextualIdent('snake', 'Comprehension variable');
      p.expectKw('in');
      const iter = p.hooks.parseExpr(p, true);
      const where = p.matchKw('where') ? p.hooks.parseExpr(p, true) : undefined;
      p.expectPunct(']');
      const end = p.expectPunct(')').span.end;
      return {
        kind: 'map_of',
        entries: [],
        comp: { key: first.key, value: first.value, item, iter, ...(where !== undefined ? { where } : {}) },
        span: makeSpan(tok.span.start, end),
      };
    }
    const entries = [first];
    while (p.matchPunct(',')) {
      if (p.atPunct(']')) break;
      entries.push(p.hooks.parseMapEntry(p));
    }
    p.expectPunct(']');
    const end = p.expectPunct(')').span.end;
    return { kind: 'map_of', entries, span: makeSpan(tok.span.start, end) };
  }

  if (tok.kind === 'kw' && BUILTIN_CALL_KEYWORDS.has(tok.text) && (tok.text !== 'err' || p.atPunct('(', 1))) {
    p.advance();
    p.expectPunct('(');
    const args = p.atPunct(')') ? [] : p.hooks.parseArgList(p);
    const end = p.expectPunct(')').span.end;
    return { kind: 'builtin', name: tok.text, args, span: makeSpan(tok.span.start, end) };
  }

  if (p.atKw('all') || p.atKw('exists')) {
    const qTok = p.advance();
    const quantifier = qTok.text as 'all' | 'exists';
    p.expectPunct('(');
    const item = p.expectContextualIdent('snake', 'Quantifier variable');
    p.expectKw('in');
    const iter = p.hooks.parseExpr(p, true);
    p.expectPunct(':');
    const body = p.hooks.parseExpr(p, true);
    const end = p.expectPunct(')').span.end;
    return { kind: 'quantified', quantifier, item, iter, body, span: makeSpan(qTok.span.start, end) };
  }

  if (p.atKw('closure') || p.atKw('closure_inclusive')) {
    const cTok = p.advance();
    const inclusive = cTok.text === 'closure_inclusive';
    p.expectPunct('(');
    const item = p.expectContextualIdent('snake', 'Closure variable');
    p.expectKw('in');
    const roots = p.hooks.parseExpr(p, true);
    p.expectPunct(':');
    const step = p.hooks.parseExpr(p, true);
    const end = p.expectPunct(')').span.end;
    return { kind: 'closure', inclusive, item, roots, step, span: makeSpan(cTok.span.start, end) };
  }

  if (tok.kind === 'ident' && (tok.text === 'terminal' || tok.text === 'join_over') && p.atPunct('(', 1) && p.atKw('in', 3)) {
    const head = p.advance();
    p.expectPunct('(');
    const item = p.expectContextualIdent('snake', head.text === 'terminal' ? 'Terminal variable' : 'Join variable');
    p.expectKw('in');
    const first = p.hooks.parseExpr(p, true);
    p.expectPunct(':');
    const second = p.hooks.parseExpr(p, true);
    const end = p.expectPunct(')').span.end;
    return head.text === 'terminal'
      ? { kind: 'terminal', item, start: first, step: second, span: makeSpan(head.span.start, end) }
      : { kind: 'join_over', item, iter: first, body: second, span: makeSpan(head.span.start, end) };
  }

  if (p.matchPunct('(')) {
    const first = p.hooks.parseExpr(p, true);
    if (p.matchPunct(',')) {
      const elements: Expr[] = [first];
      elements.push(p.hooks.parseExpr(p, true));
      while (p.matchPunct(',')) {
        elements.push(p.hooks.parseExpr(p, true));
      }
      const end = p.expectPunct(')').span.end;
      return { kind: 'tuple_lit', elements, span: makeSpan(tok.span.start, end) };
    }
    const end = p.expectPunct(')').span.end;
    return { kind: 'paren', inner: first, span: makeSpan(tok.span.start, end) };
  }

  if (p.matchPunct('{')) {
    if (p.matchPunct('}')) {
      return { kind: 'set_lit', elements: [], span: makeSpan(tok.span.start, p.prev().span.end) };
    }
    if ((p.atIdent() || p.peek().kind === 'kw') && p.atPunct(':', 1)) {
      const fields = p.parseDelimited('}', () => p.hooks.parseFieldInit(p), { trailingComma: true, allowEmpty: false });
      const end = p.expectPunct('}').span.end;
      if (!p.inCodecOpts && fields.length < 2) {
        p.errorAt(
          'E101',
          makeSpan(tok.span.start, end),
          'Anonymous record literals must have at least two fields.',
          'Prefix single-field record literals with their type name: TypeName { field: value }.',
        );
      }
      return { kind: 'record_lit', fields, span: makeSpan(tok.span.start, end) };
    }
    const first = p.hooks.parseExpr(p, true);
    if (p.matchKw('for')) {
      const item = p.expectContextualIdent('snake', 'Comprehension variable');
      p.expectKw('in');
      const iter = p.hooks.parseExpr(p, true);
      let where: Expr | undefined;
      if (p.matchKw('where')) {
        where = p.hooks.parseExpr(p, true);
      }
      const end = p.expectPunct('}').span.end;
      return { kind: 'set_comp', expr: first, item, iter, ...(where !== undefined ? { where } : {}), span: makeSpan(tok.span.start, end) };
    }
    const elements: Expr[] = [first];
    while (p.matchPunct(',')) {
      if (p.atPunct('}')) break;
      const before = p.pos;
      elements.push(p.hooks.parseExpr(p, true));
      if (p.pos === before) p.advance();
    }
    const end = p.expectPunct('}').span.end;
    return { kind: 'set_lit', elements, span: makeSpan(tok.span.start, end) };
  }

  if (p.matchPunct('[')) {
    if (p.matchPunct(']')) {
      return { kind: 'list_lit', elements: [], span: makeSpan(tok.span.start, p.prev().span.end) };
    }
    const first = p.hooks.parseExpr(p, true);
    if (p.matchKw('for')) {
      const item = p.expectContextualIdent('snake', 'Comprehension variable');
      p.expectKw('in');
      const iter = p.hooks.parseExpr(p, true);
      let where: Expr | undefined;
      if (p.matchKw('where')) {
        where = p.hooks.parseExpr(p, true);
      }
      const end = p.expectPunct(']').span.end;
      return { kind: 'list_comp', expr: first, item, iter, ...(where !== undefined ? { where } : {}), span: makeSpan(tok.span.start, end) };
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

  if (p.atContextualIdent()) {
    if (p.atPunct('::', 1) && p.atKw('state', 2)) {
      const area = p.expectContextualIdent('snake', 'Area qualifier');
      p.expectPunct('::');
      p.expectKw('state');
      p.expectPunct('.');
      const field = p.expectFieldName(false);
      return { kind: 'state_field', area, field, span: makeSpan(area.span.start, field.span.end) };
    }
    const qname = parseQualifiedName(p);
    const lastSeg = qname.segments[qname.segments.length - 1]!;
    if (allowBrace && isPascalCase(lastSeg.name) && looksLikeRecordTypeArgsBrace(p)) {
      p.expectPunct('<');
      const typeArgs: TypeExpr[] = p.parseDelimited('>', () => parseTypeExpr(p), {
        trailingComma: false,
        allowEmpty: false,
        emptyMessage: 'Type argument list "<...>" cannot be empty.',
      });
      p.splitClosingAngleIfNeeded();
      p.expectPunct('>');
      p.expectPunct('{');
      const typeRef = toRecordTypeRef(p, qname, 'Record literal');
      const fields = p.atPunct('}') ? [] : p.hooks.parseFieldInitList(p);
      const end = p.expectPunct('}').span.end;
      return { kind: 'record_lit', typeRef, typeArgs, fields, span: makeSpan(tok.span.start, end) };
    }
    if (allowBrace && p.matchPunct('{')) {
      if (!isPascalCase(lastSeg.name)) {
        const fields = p.atPunct('}') ? [] : p.hooks.parseFieldInitList(p);
        const end = p.expectPunct('}').span.end;
        return { kind: 'named_variant_lit', name: qname, fields, span: makeSpan(tok.span.start, end) };
      }
      const typeRef = toRecordTypeRef(p, qname, 'Record literal');
      const fields = p.atPunct('}') ? [] : p.hooks.parseFieldInitList(p);
      const end = p.expectPunct('}').span.end;
      return { kind: 'record_lit', typeRef, fields, span: makeSpan(tok.span.start, end) };
    }

    return { kind: 'ref', name: qname, span: qname.span };
  }

  if (tok.kind === 'kw') {
    p.advance();
    p.errorAt('E104', tok.span, `Reserved keyword "${tok.text}" cannot be used in an expression here.`);
    return { kind: 'ref', name: { segments: [{ name: tok.text, span: tok.span }], span: tok.span }, span: tok.span };
  }

  p.errorAt('E101', tok.span, `Unexpected token ${p.describeToken(tok)} in expression.`);
  if (!p.atEof()) p.advance();
  return { kind: 'ref', name: { segments: [{ name: '__error__', span: tok.span }], span: tok.span }, span: tok.span };
}
