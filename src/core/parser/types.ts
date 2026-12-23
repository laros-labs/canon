import type { Expr, FieldDecl, FieldInit, FnSig, IdentNode, Param, QualifiedName, StringNode, TypeExpr, TypeRef } from '../ast.ts';
import { makeSpan } from '../diagnostics.ts';
import { isSnakeCase } from '../tokens.ts';
import type { ParserCursor } from './state.ts';

export function parseStringList(p: ParserCursor): readonly StringNode[] {
  const out: StringNode[] = [];
  out.push(p.expectString());
  while (p.matchPunct(',')) {
    out.push(p.expectString());
  }
  return out;
}

export function parseIdentList(p: ParserCursor, caseCheck: 'snake' | 'pascal', ctx: string): readonly IdentNode[] {
  const out: IdentNode[] = [];
  out.push(p.expectIdent(caseCheck, ctx));
  while (p.matchPunct(',')) {
    out.push(p.expectIdent(caseCheck, ctx));
  }
  return out;
}

export function parseFieldDecl(p: ParserCursor): FieldDecl {
  const name = p.expectFieldName(true);
  p.expectPunct(':');
  const type = parseTypeExpr(p);
  p.matchPunct(',');
  return { name, type, span: makeSpan(name.span.start, type.span.end) };
}

export function parseTypeRef(p: ParserCursor, nameCase: 'pascal' | 'none' = 'pascal'): TypeRef {
  const first = p.expectIdent('none', 'Type reference');
  if (p.matchPunct('::')) {
    if (first.name !== '__error__' && !isSnakeCase(first.name)) {
      p.errorAt('E108', first.span, `Area qualifier "${first.name}" must be snake_case.`);
    }
    const second = p.expectIdent(nameCase, 'Type name');
    return { area: first, name: second, span: makeSpan(first.span.start, second.span.end) };
  }
  p.checkCase(first, nameCase, 'Type name');
  return { name: first, span: first.span };
}

export function parseQualifiedName(p: ParserCursor): QualifiedName {
  const segs: IdentNode[] = [];
  segs.push(p.expectContextualIdent('none', 'Qualified name'));
  if (p.matchPunct('::')) {
    segs.push(p.expectContextualIdent('none', 'Qualified name segment'));
    if (p.matchPunct('::')) {
      segs.push(p.expectContextualIdent('none', 'Qualified name segment'));
    }
  }
  return { segments: segs, span: makeSpan(segs[0]!.span.start, segs[segs.length - 1]!.span.end) };
}

export function parseSweepQualifiedName(p: ParserCursor, ctx: string): QualifiedName {
  const qn = parseQualifiedName(p);
  for (const seg of qn.segments) {
    p.checkCase(seg, 'snake', ctx);
  }
  return qn;
}

export function checkRecordTypeRefCase(p: ParserCursor, typeRef: TypeRef): void {
  if (typeRef.area !== undefined && typeRef.area.name !== '__error__' && !isSnakeCase(typeRef.area.name)) {
    p.errorAt('E108', typeRef.area.span, `Area qualifier "${typeRef.area.name}" must be snake_case.`);
  }
  p.checkCase(typeRef.name, 'pascal', 'Record type name');
}

export function toRecordTypeRef(p: ParserCursor, qname: QualifiedName, context: string): TypeRef {
  if (qname.segments.length > 2) {
    p.errorAt('E101', qname.span, `${context} type reference can have at most area::Type.`);
  }
  const typeRef: TypeRef =
    qname.segments.length >= 2
      ? { area: qname.segments[0]!, name: qname.segments[1]!, span: makeSpan(qname.segments[0]!.span.start, qname.segments[1]!.span.end) }
      : { name: qname.segments[0]!, span: qname.segments[0]!.span };
  checkRecordTypeRefCase(p, typeRef);
  return typeRef;
}

export function parseOptionalTypeParams(p: ParserCursor): readonly IdentNode[] | undefined {
  if (!p.matchPunct('<')) return undefined;
  const params = p.parseDelimited('>', () => p.expectIdent('pascal', 'Type parameter'), {
    trailingComma: false,
    allowEmpty: false,
    emptyMessage: 'Type parameter list "<...>" cannot be empty.',
  });
  p.splitClosingAngleIfNeeded();
  p.expectPunct('>');
  return params;
}

export function parseTypeExpr(p: ParserCursor): TypeExpr {
  const start = p.peek().span.start;
  if (p.matchPunct('(')) {
    const elems = p.parseDelimited(')', () => parseTypeExpr(p), {
      trailingComma: false,
      allowEmpty: false,
      emptyMessage: 'Tuple type requires at least 2 elements.',
    });
    const closeEnd = p.expectPunct(')').span.end;
    if (elems.length < 2) {
      p.errorAt('E101', makeSpan(start, closeEnd), 'Tuple type "(T1, T2, ...)" requires at least 2 elements.');
    }
    const optional = p.matchPunct('?');
    return { kind: 'tuple', elems, optional, span: makeSpan(start, p.prev().span.end) };
  }
  if (p.matchPunct('{')) {
    const fields: FieldDecl[] = [];
    if (!p.atPunct('}')) {
      while (!p.atPunct('}') && !p.atEof()) {
        const before = p.pos;
        fields.push(parseFieldDecl(p));
        if (p.pos === before) {
          p.advance();
        }
      }
    } else {
      p.errorAt('E101', p.peek().span, 'Inline record type requires at least one field.');
    }
    p.expectPunct('}');
    const optional = p.matchPunct('?');
    return { kind: 'inline_record', fields, optional, span: makeSpan(start, p.prev().span.end) };
  }

  const ref = parseTypeRef(p, 'pascal');
  if (!p.atFieldColonAhead() && p.matchKw('in')) {
    p.expectPunct('{');
    const members = p.parseDelimited('}', () => p.expectContextualIdent('snake', 'Enum subset member'), {
      trailingComma: false,
      allowEmpty: false,
      emptyMessage: 'Inline enum subset requires at least one member.',
    });
    p.expectPunct('}');
    if (p.matchPunct('?')) {
      p.errorAt('E101', p.prev().span, 'Inline subset types ("Enum in { ... }") cannot carry "?"; declare a named subset instead.');
    }
    return { kind: 'inline_subset', enumRef: ref, members, optional: false, span: makeSpan(start, p.prev().span.end) };
  }

  let typeArgs: TypeExpr[] = [];
  if (p.matchPunct('<')) {
    typeArgs = p.parseDelimited('>', () => parseTypeExpr(p), {
      trailingComma: false,
      allowEmpty: false,
      emptyMessage: 'Type argument list "<...>" cannot be empty.',
    });
    p.splitClosingAngleIfNeeded();
    p.expectPunct('>');
  }

  let bounds: readonly FieldInit[] | undefined;
  let decimalParams: readonly Expr[] | undefined;
  if (p.matchPunct('(')) {
    const isNamedBound = (p.atIdent() || p.peek().kind === 'kw') && p.atPunct(':', 1);
    if (ref.area === undefined && ref.name.name === 'Decimal' && !isNamedBound) {
      decimalParams = p.parseDelimited(')', () => p.hooks.parseExpr(p, true), {
        trailingComma: false,
        allowEmpty: false,
        emptyMessage: 'Decimal(P, S) requires precision and scale arguments.',
      });
    } else {
      bounds = p.parseDelimited(')', () => p.hooks.parseFieldInit(p), {
        trailingComma: true,
        allowEmpty: false,
        emptyMessage: 'Type bounds "(...)" cannot be empty.',
      });
    }
    p.expectPunct(')');
  }

  const optional = p.matchPunct('?');
  return {
    kind: 'named',
    ref,
    typeArgs,
    ...(bounds !== undefined ? { bounds } : {}),
    ...(decimalParams !== undefined ? { decimalParams } : {}),
    optional,
    span: makeSpan(start, p.prev().span.end),
  };
}

export function parseParamList(p: ParserCursor): readonly Param[] {
  const params: Param[] = [];
  params.push(parseParam(p));
  while (p.matchPunct(',')) {
    params.push(parseParam(p));
  }
  return params;
}

export function parseParam(p: ParserCursor): Param {
  const name = p.expectContextualIdent('snake', 'Parameter name');
  p.expectPunct(':');
  const type = parseTypeExpr(p);
  return { name, type, span: makeSpan(name.span.start, type.span.end) };
}

export function parseFnSig(p: ParserCursor): FnSig {
  const start = p.expectPunct('(').span.start;
  const params = p.atPunct(')') ? [] : parseParamList(p);
  p.expectPunct(')');
  p.expectPunct('->');
  const returnType = parseTypeExpr(p);
  return { params, returnType, span: makeSpan(start, returnType.span.end) };
}
