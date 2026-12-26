import {
  TokenCursor,
  isIdentLike,
  mergeSpan,
  rawSliceBetween,
} from './parser-common.ts';
import type {
  RsAttr,
  RsConstItem,
  RsDocComment,
  RsEnumDecl,
  RsField,
  RsImplBlock,
  RsItem,
  RsSpan,
  RsStaticItem,
  RsStructDecl,
  RsTraitDecl,
  RsTypeAlias,
  RsVariant,
  RsVisibility,
} from './types.ts';

export type ItemListParser = (
  cur: TokenCursor,
  endPos?: number,
) => { innerAttrs: RsAttr[]; innerDocs: RsDocComment[]; items: RsItem[] };

function parseFields(cur: TokenCursor, end: number, named: boolean): RsField[] {
  const fields: RsField[] = [];
  const sub = new TokenCursor(cur.source, cur.tokens.slice(cur.pos, end));
  while (!sub.eof()) {
    const trivia = sub.parseOuterTrivia();
    if (sub.eof()) break;
    const startTok = sub.peek();
    const vis = sub.parseVisibility();
    let name: string | undefined;
    if (named) {
      const nameTok = sub.next();
      name = nameTok.value;
      sub.eatPunct(':');
    }
    const typeStart = sub.pos;
    let depth = 0;
    while (!sub.eof()) {
      const t = sub.peek();
      if (t.kind === 'punct' && (t.value === '(' || t.value === '[' || t.value === '{' || t.value === '<')) depth++;
      else if (t.kind === 'punct' && (t.value === ')' || t.value === ']' || t.value === '}' || t.value === '>')) depth--;
      else if (t.kind === 'punct' && t.value === '>>' && depth >= 2) depth -= 2;
      else if (depth === 0 && t.kind === 'punct' && t.value === ',') break;
      sub.pos++;
    }
    const typeEnd = sub.pos;
    const endTok = sub.tokens[typeEnd - 1] ?? startTok;
    const typeText = rawSliceBetween(sub.source, sub.tokens, typeStart, typeEnd);
    sub.eatPunct(',');
    fields.push({
      ...(name !== undefined ? { name } : {}),
      vis,
      attrs: trivia.attrs,
      doc: trivia.docs,
      typeText,
      span: mergeSpan(startTok.span, endTok.span),
    });
  }
  cur.pos = end;
  return fields;
}

function parseVariants(cur: TokenCursor, end: number): RsVariant[] {
  const variants: RsVariant[] = [];
  const sub = new TokenCursor(cur.source, cur.tokens.slice(cur.pos, end));
  while (!sub.eof()) {
    const trivia = sub.parseOuterTrivia();
    if (sub.eof()) break;
    const nameTok = sub.next();
    let variantKind: 'unit' | 'tuple' | 'struct' = 'unit';
    let fields: RsField[] = [];
    let endSpan = nameTok.span;
    if (sub.atPunct('(')) {
      variantKind = 'tuple';
      const grp = sub.skipBalanced('(', ')');
      if (grp) {
        const inner = new TokenCursor(sub.source, sub.tokens.slice(grp.start, grp.end));
        fields = parseFields(inner, inner.tokens.length, false);
        endSpan = grp.closeSpan;
      }
    } else if (sub.atPunct('{')) {
      variantKind = 'struct';
      const grp = sub.skipBalanced('{', '}');
      if (grp) {
        const inner = new TokenCursor(sub.source, sub.tokens.slice(grp.start, grp.end));
        fields = parseFields(inner, inner.tokens.length, true);
        endSpan = grp.closeSpan;
      }
    }
    let discriminant: string | undefined;
    if (sub.eatPunct('=')) {
      const dStart = sub.pos;
      while (!sub.eof() && !sub.atPunct(',')) sub.pos++;
      discriminant = rawSliceBetween(sub.source, sub.tokens, dStart, sub.pos);
      const lastTok = sub.tokens[sub.pos - 1];
      if (lastTok) endSpan = lastTok.span;
    }
    sub.eatPunct(',');
    variants.push({
      name: nameTok.value,
      variantKind,
      attrs: trivia.attrs,
      doc: trivia.docs,
      fields,
      ...(discriminant !== undefined ? { discriminant } : {}),
      span: mergeSpan(nameTok.span, endSpan),
    });
  }
  cur.pos = end;
  return variants;
}

export function parseStruct(cur: TokenCursor, startSpan: RsSpan, vis: RsVisibility, attrs: readonly RsAttr[], doc: readonly RsDocComment[]): RsStructDecl {
  const nameTok = cur.next();
  const generics = cur.parseGenerics();
  let structKind: 'named' | 'tuple' | 'unit' = 'unit';
  let fields: RsField[] = [];
  let whereClause = cur.parseWhereClause();
  let endSpan = nameTok.span;
  if (cur.atPunct('(')) {
    structKind = 'tuple';
    const grp = cur.skipBalanced('(', ')');
    if (grp) {
      const saved = cur.pos;
      cur.pos = grp.start;
      fields = parseFields(cur, grp.end, false);
      cur.pos = saved;
      endSpan = grp.closeSpan;
    }
    whereClause = cur.parseWhereClause() ?? whereClause;
    if (cur.eatPunct(';')) endSpan = cur.tokens[cur.pos - 1]!.span;
  } else if (cur.atPunct('{')) {
    structKind = 'named';
    const grp = cur.skipBalanced('{', '}');
    if (grp) {
      const saved = cur.pos;
      cur.pos = grp.start;
      fields = parseFields(cur, grp.end, true);
      cur.pos = saved;
      endSpan = grp.closeSpan;
    }
  } else if (cur.eatPunct(';')) {
    endSpan = cur.tokens[cur.pos - 1]!.span;
  }
  return {
    kind: 'struct',
    name: nameTok.value,
    structKind,
    vis,
    attrs,
    doc,
    ...(generics !== undefined ? { generics } : {}),
    ...(whereClause !== undefined ? { whereClause } : {}),
    fields,
    span: mergeSpan(startSpan, endSpan),
  };
}

export function parseEnum(cur: TokenCursor, startSpan: RsSpan, vis: RsVisibility, attrs: readonly RsAttr[], doc: readonly RsDocComment[]): RsEnumDecl {
  const nameTok = cur.next();
  const generics = cur.parseGenerics();
  const whereClause = cur.parseWhereClause();
  let variants: RsVariant[] = [];
  let endSpan = nameTok.span;
  if (cur.atPunct('{')) {
    const grp = cur.skipBalanced('{', '}');
    if (grp) {
      const saved = cur.pos;
      cur.pos = grp.start;
      variants = parseVariants(cur, grp.end);
      cur.pos = saved;
      endSpan = grp.closeSpan;
    }
  }
  return {
    kind: 'enum',
    name: nameTok.value,
    vis,
    attrs,
    doc,
    ...(generics !== undefined ? { generics } : {}),
    ...(whereClause !== undefined ? { whereClause } : {}),
    variants,
    span: mergeSpan(startSpan, endSpan),
  };
}

export function parseTrait(
  cur: TokenCursor,
  startSpan: RsSpan,
  vis: RsVisibility,
  attrs: readonly RsAttr[],
  doc: readonly RsDocComment[],
  isUnsafe: boolean,
  parseItemList: ItemListParser,
): RsTraitDecl {
  const nameTok = cur.next();
  const generics = cur.parseGenerics();
  let superTraits: string | undefined;
  if (cur.eatPunct(':')) {
    const stStart = cur.pos;
    while (!cur.eof() && !cur.atPunct('{') && !cur.atKeyword('where')) {
      if (cur.atPunct('<')) { cur.skipAngles(); continue; }
      cur.pos++;
    }
    superTraits = rawSliceBetween(cur.source, cur.tokens, stStart, cur.pos);
  }
  const whereClause = cur.parseWhereClause();
  const grp = cur.skipBalanced('{', '}');
  let parsed = { innerAttrs: [] as RsAttr[], innerDocs: [] as RsDocComment[], items: [] as RsItem[] };
  if (grp) {
    const saved = cur.pos;
    cur.pos = grp.start;
    parsed = parseItemList(cur, grp.end);
    cur.pos = saved;
  }
  const bodySpan = grp ? mergeSpan(grp.openSpan, grp.closeSpan) : undefined;
  return {
    kind: 'trait',
    name: nameTok.value,
    isUnsafe,
    vis,
    attrs,
    doc,
    ...(generics !== undefined ? { generics } : {}),
    ...(superTraits !== undefined ? { superTraits } : {}),
    ...(whereClause !== undefined ? { whereClause } : {}),
    ...parsed,
    ...(bodySpan ? { bodySpan } : {}),
    span: mergeSpan(startSpan, grp?.closeSpan ?? nameTok.span),
  };
}

export function parseImpl(
  cur: TokenCursor,
  startSpan: RsSpan,
  attrs: readonly RsAttr[],
  doc: readonly RsDocComment[],
  isUnsafe: boolean,
  parseItemList: ItemListParser,
): RsImplBlock {
  const generics = cur.parseGenerics();
  const headStart = cur.pos;
  let forPos = -1;
  let depth = 0;
  while (!cur.eof() && !(depth === 0 && (cur.atPunct('{') || cur.atKeyword('where')))) {
    const t = cur.peek();
    if (t.kind === 'punct' && (t.value === '(' || t.value === '[' || t.value === '<')) depth++;
    else if (t.kind === 'punct' && (t.value === ')' || t.value === ']' || t.value === '>')) depth--;
    else if (t.kind === 'punct' && t.value === '>>' && depth >= 2) depth -= 2;
    else if (depth === 0 && t.kind === 'keyword' && t.value === 'for') forPos = cur.pos;
    cur.pos++;
  }
  const headEnd = cur.pos;
  const traitPath = forPos !== -1 ? rawSliceBetween(cur.source, cur.tokens, headStart, forPos) : undefined;
  const selfType = forPos !== -1
    ? rawSliceBetween(cur.source, cur.tokens, forPos + 1, headEnd)
    : rawSliceBetween(cur.source, cur.tokens, headStart, headEnd);
  const whereClause = cur.parseWhereClause();
  const grp = cur.skipBalanced('{', '}');
  let parsed = { innerAttrs: [] as RsAttr[], innerDocs: [] as RsDocComment[], items: [] as RsItem[] };
  if (grp) {
    const saved = cur.pos;
    cur.pos = grp.start;
    parsed = parseItemList(cur, grp.end);
    cur.pos = saved;
  }
  const bodySpan = grp ? mergeSpan(grp.openSpan, grp.closeSpan) : undefined;
  return {
    kind: 'impl',
    isUnsafe,
    attrs,
    doc,
    ...(generics !== undefined ? { generics } : {}),
    ...(traitPath !== undefined ? { traitPath } : {}),
    selfType,
    ...(whereClause !== undefined ? { whereClause } : {}),
    ...parsed,
    ...(bodySpan ? { bodySpan } : {}),
    span: mergeSpan(startSpan, grp?.closeSpan ?? startSpan),
  };
}

export function parseTypeAlias(cur: TokenCursor, startSpan: RsSpan, vis: RsVisibility, attrs: readonly RsAttr[], doc: readonly RsDocComment[]): RsTypeAlias {
  const nameTok = cur.next();
  const generics = cur.parseGenerics();
  let bounds: string | undefined;
  if (cur.eatPunct(':')) {
    const bStart = cur.pos;
    while (!cur.eof() && !cur.atPunct('=') && !cur.atPunct(';') && !cur.atKeyword('where')) {
      if (cur.atPunct('<')) { cur.skipAngles(); continue; }
      cur.pos++;
    }
    bounds = rawSliceBetween(cur.source, cur.tokens, bStart, cur.pos);
  }
  const whereClause = cur.parseWhereClause();
  let targetType: string | undefined;
  if (cur.eatPunct('=')) {
    const tStart = cur.pos;
    while (!cur.eof() && !cur.atPunct(';')) cur.pos++;
    targetType = rawSliceBetween(cur.source, cur.tokens, tStart, cur.pos);
  }
  const semi = cur.eatPunct(';') ? cur.tokens[cur.pos - 1]!.span : nameTok.span;
  return {
    kind: 'type',
    name: nameTok.value,
    vis,
    attrs,
    doc,
    ...(generics !== undefined ? { generics } : {}),
    ...(bounds !== undefined ? { bounds } : {}),
    ...(whereClause !== undefined ? { whereClause } : {}),
    ...(targetType !== undefined ? { targetType } : {}),
    span: mergeSpan(startSpan, semi),
  };
}

export function parseConst(cur: TokenCursor, startSpan: RsSpan, vis: RsVisibility, attrs: readonly RsAttr[], doc: readonly RsDocComment[]): RsConstItem {
  const nameTok = isIdentLike(cur.peek()) || cur.peek().value === '_' ? cur.next() : cur.next();
  cur.eatPunct(':');
  const tyStart = cur.pos;
  while (!cur.eof() && !cur.atPunct('=') && !cur.atPunct(';')) cur.pos++;
  const typeText = rawSliceBetween(cur.source, cur.tokens, tyStart, cur.pos);
  let valueText: string | undefined;
  if (cur.eatPunct('=')) {
    const vStart = cur.pos;
    while (!cur.eof() && !cur.atPunct(';')) {
      if (cur.atPunct('{')) { cur.skipBalanced('{', '}'); continue; }
      cur.pos++;
    }
    valueText = rawSliceBetween(cur.source, cur.tokens, vStart, cur.pos);
  }
  const semi = cur.eatPunct(';') ? cur.tokens[cur.pos - 1]!.span : nameTok.span;
  return { kind: 'const', name: nameTok.value, vis, attrs, doc, typeText, ...(valueText !== undefined ? { valueText } : {}), span: mergeSpan(startSpan, semi) };
}

export function parseStatic(cur: TokenCursor, startSpan: RsSpan, vis: RsVisibility, attrs: readonly RsAttr[], doc: readonly RsDocComment[]): RsStaticItem {
  const isMut = cur.eatKeyword('mut');
  const nameTok = cur.next();
  cur.eatPunct(':');
  const tyStart = cur.pos;
  while (!cur.eof() && !cur.atPunct('=') && !cur.atPunct(';')) cur.pos++;
  const typeText = rawSliceBetween(cur.source, cur.tokens, tyStart, cur.pos);
  let valueText: string | undefined;
  if (cur.eatPunct('=')) {
    const vStart = cur.pos;
    while (!cur.eof() && !cur.atPunct(';')) {
      if (cur.atPunct('{')) { cur.skipBalanced('{', '}'); continue; }
      cur.pos++;
    }
    valueText = rawSliceBetween(cur.source, cur.tokens, vStart, cur.pos);
  }
  const semi = cur.eatPunct(';') ? cur.tokens[cur.pos - 1]!.span : nameTok.span;
  return { kind: 'static', name: nameTok.value, isMut, vis, attrs, doc, typeText, ...(valueText !== undefined ? { valueText } : {}), span: mergeSpan(startSpan, semi) };
}
