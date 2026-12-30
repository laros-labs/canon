import type { ProseDecl, SectionDecl } from '../ast.ts';
import { makeSpan } from '../diagnostics.ts';
import type { ParserCursor } from './state.ts';

export function parseSectionDecl(p: ParserCursor): SectionDecl {
  const tok = p.advance();
  const depth = Math.min(3, Math.max(1, tok.text.length)) as 1 | 2 | 3;
  return {
    kind: 'SectionDecl',
    depth,
    title: tok.value ?? '',
    span: tok.span,
  };
}

export function parseProseDecl(p: ParserCursor): ProseDecl | null {
  const kwTok = p.advance(); // ident 'prose'
  const bodyTok = p.peek();
  if (bodyTok.kind !== 'prose_body') {
    p.errorAt('E101', bodyTok.span, `Expected "{" prose block body after "prose", got ${p.describeToken(bodyTok)}.`);
    return null;
  }
  p.advance();
  return {
    kind: 'ProseDecl',
    markdown: bodyTok.value ?? '',
    span: makeSpan(kwTok.span.start, bodyTok.span.end),
  };
}
