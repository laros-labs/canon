import { tokenizeRust } from './lexer.ts';
import { TokenCursor, mergeSpan, rawSliceBetween } from './parser-common.ts';
import {
  parseConst,
  parseEnum,
  parseImpl,
  parseStatic,
  parseStruct,
  parseTrait,
  parseTypeAlias,
} from './parser-items.ts';
import type {
  RsAstFile,
  RsAttr,
  RsDocComment,
  RsFnDecl,
  RsItem,
  RsModDecl,
  RsParam,
  RsSpan,
  RsToken,
  RsUseItem,
  RsVisibility,
} from './types.ts';

function hasCfgTest(attrs: readonly RsAttr[]): boolean {
  return attrs.some(a => a.isCfgTest);
}

function collectPatternBindings(tokens: readonly RsToken[], start: number, end: number): string[] {
  const names: string[] = [];
  for (let i = start; i < end; i++) {
    const t = tokens[i]!;
    if (t.kind === 'keyword' && (t.value === 'mut' || t.value === 'ref' || t.value === 'self')) continue;
    if (t.kind === 'punct' && (t.value === '&' || t.value === '_' || t.value === '(' || t.value === ')' || t.value === ',' || t.value === ':' || t.value === '{' || t.value === '}' || t.value === '@')) continue;
    if (t.kind === 'ident' || t.kind === 'raw_ident') {
      if (t.value === '_') continue;
      const next = tokens[i + 1];
      if (next && next.kind === 'punct' && (next.value === '::' || next.value === '(' || next.value === '{')) continue;
      const prev = tokens[i - 1];
      if (prev && prev.kind === 'punct' && prev.value === '::') continue;
      names.push(t.value);
    }
  }
  return names;
}

function parseParams(source: string, tokens: readonly RsToken[], start: number, end: number): RsParam[] {
  const params: RsParam[] = [];
  let i = start;
  while (i < end) {
    while (i < end && tokens[i]?.kind === 'punct' && tokens[i]?.value === '#') {
      i++;
      while (i < end && tokens[i]?.value !== ']') i++;
      i++;
    }
    const segStart = i;
    let depth = 0;
    let colonPos = -1;
    while (i < end) {
      const t = tokens[i]!;
      if (t.kind === 'punct' && (t.value === '(' || t.value === '[' || t.value === '{' || t.value === '<')) depth++;
      else if (t.kind === 'punct' && (t.value === ')' || t.value === ']' || t.value === '}' || t.value === '>')) depth--;
      else if (t.kind === 'punct' && t.value === '>>' && depth >= 2) depth -= 2;
      else if (depth === 0 && t.kind === 'punct' && t.value === ':' && colonPos === -1) colonPos = i;
      else if (depth === 0 && t.kind === 'punct' && t.value === ',') break;
      i++;
    }
    const segEnd = i;
    if (i < end && tokens[i]?.value === ',') i++;
    if (segStart >= segEnd) continue;

    const span = mergeSpan(tokens[segStart]!.span, tokens[segEnd - 1]!.span);
    const patEnd = colonPos !== -1 ? colonPos : segEnd;
    const pattern = rawSliceBetween(source, tokens, segStart, patEnd);
    const typeText = colonPos !== -1 ? rawSliceBetween(source, tokens, colonPos + 1, segEnd) : undefined;
    const slice = tokens.slice(segStart, patEnd);
    const isSelf = slice.some(t => t.kind === 'keyword' && t.value === 'self');
    const isMut = slice.some(t => t.kind === 'keyword' && t.value === 'mut');
    const localNames = isSelf ? ['self'] : collectPatternBindings(tokens, segStart, patEnd);
    params.push({ pattern, ...(typeText !== undefined ? { typeText } : {}), isSelf, isMut, localNames, span });
  }
  return params;
}

function parseItemList(cur: TokenCursor, endPos?: number): { innerAttrs: RsAttr[]; innerDocs: RsDocComment[]; items: RsItem[] } {
  const limit = endPos ?? cur.tokens.length;
  const sub = endPos !== undefined ? new TokenCursor(cur.source, cur.tokens.slice(cur.pos, limit)) : cur;
  const inner = sub.parseInnerTrivia();
  const items: RsItem[] = [];

  while (!sub.eof()) {
    const itemStartTok = sub.peek();
    const trivia = sub.parseOuterTrivia();
    if (sub.eof()) break;
    const vis = sub.parseVisibility();
    const item = parseSingleItem(sub, itemStartTok.span, vis, trivia.attrs, trivia.docs);
    if (item) {
      items.push(item);
    } else {
      skipUnknownItem(sub);
    }
  }
  if (endPos !== undefined) cur.pos = limit;
  return { innerAttrs: inner.attrs, innerDocs: inner.docs, items };
}

function skipUnknownItem(cur: TokenCursor): void {
  while (!cur.eof()) {
    if (cur.atPunct(';')) { cur.pos++; return; }
    if (cur.atPunct('{')) { cur.skipBalanced('{', '}'); return; }
    if (cur.atPunct('(')) { cur.skipBalanced('(', ')'); continue; }
    if (cur.atPunct('[')) { cur.skipBalanced('[', ']'); continue; }
    cur.pos++;
  }
}

function isFnAhead(cur: TokenCursor): boolean {
  let i = 1;
  while (true) {
    const t = cur.peek(i);
    if (t.kind === 'keyword') {
      const v = t.value;
      if (v === 'fn') return true;
      if (v === 'unsafe' || v === 'async' || v === 'gen') { i++; continue; }
      if (v === 'extern') {
        i++;
        if (cur.peek(i).kind === 'string') i++;
        continue;
      }
    }
    return false;
  }
}

function parseSingleItem(
  cur: TokenCursor,
  startSpan: RsSpan,
  vis: RsVisibility,
  attrs: readonly RsAttr[],
  doc: readonly RsDocComment[],
): RsItem | null {
  if (cur.eatKeyword('use')) return parseUse(cur, startSpan, vis, attrs, doc);
  if (cur.eatKeyword('mod')) return parseMod(cur, startSpan, vis, attrs, doc);
  if (cur.eatKeyword('struct')) return parseStruct(cur, startSpan, vis, attrs, doc);
  if (cur.eatKeyword('enum')) return parseEnum(cur, startSpan, vis, attrs, doc);
  if (cur.eatKeyword('type')) return parseTypeAlias(cur, startSpan, vis, attrs, doc);
  if (cur.eatKeyword('static')) return parseStatic(cur, startSpan, vis, attrs, doc);

  if (cur.atKeyword('const') && !isFnAhead(cur)) {
    cur.pos++;
    return parseConst(cur, startSpan, vis, attrs, doc);
  }

  let isUnsafe = false;
  let isAsync = false;
  let isConst = false;
  let isGen = false;
  let externAbi: string | undefined;

  while (!cur.eof()) {
    if (cur.eatKeyword('unsafe')) isUnsafe = true;
    else if (cur.eatKeyword('async')) isAsync = true;
    else if (cur.eatKeyword('const')) isConst = true;
    else if (cur.eatKeyword('gen')) isGen = true;
    else if (cur.eatKeyword('extern')) {
      if (cur.peek().kind === 'string') externAbi = cur.next().value;
      else externAbi = 'C';
    } else break;
  }

  if (cur.eatKeyword('fn')) {
    return parseFn(cur, startSpan, vis, attrs, doc, { isAsync, isConst, isUnsafe, isGen, ...(externAbi !== undefined ? { externAbi } : {}) });
  }
  if (cur.eatKeyword('trait')) return parseTrait(cur, startSpan, vis, attrs, doc, isUnsafe, parseItemList);
  if (cur.eatKeyword('impl')) return parseImpl(cur, startSpan, attrs, doc, isUnsafe, parseItemList);
  return null;
}

function parseUse(cur: TokenCursor, startSpan: RsSpan, vis: RsVisibility, attrs: readonly RsAttr[], doc: readonly RsDocComment[]): RsUseItem {
  const leadingColon = cur.eatPunct('::');
  const tree = cur.parseUseTree();
  const semi = cur.eatPunct(';') ? cur.tokens[cur.pos - 1]!.span : tree.span;
  return { kind: 'use', vis, attrs, doc, leadingColon, tree, span: mergeSpan(startSpan, semi) };
}

function parseMod(cur: TokenCursor, startSpan: RsSpan, vis: RsVisibility, attrs: readonly RsAttr[], doc: readonly RsDocComment[]): RsModDecl {
  const nameTok = cur.next();
  if (cur.atPunct('{')) {
    const grp = cur.skipBalanced('{', '}');
    const savedPos = cur.pos;
    let innerAttrs: RsAttr[] = [];
    let innerDocs: RsDocComment[] = [];
    let items: RsItem[] = [];
    let bodySpan: RsSpan | undefined;
    if (grp) {
      bodySpan = mergeSpan(grp.openSpan, grp.closeSpan);
      cur.pos = grp.start;
      const parsed = parseItemList(cur, grp.end);
      innerAttrs = parsed.innerAttrs;
      innerDocs = parsed.innerDocs;
      items = parsed.items;
      cur.pos = savedPos;
    }
    return {
      kind: 'mod',
      name: nameTok.value,
      isInline: true,
      vis,
      attrs,
      doc,
      innerAttrs,
      innerDocs,
      items,
      ...(bodySpan ? { bodySpan } : {}),
      isCfgTest: hasCfgTest(attrs),
      span: mergeSpan(startSpan, grp?.closeSpan ?? nameTok.span),
    };
  }
  const semi = cur.eatPunct(';') ? cur.tokens[cur.pos - 1]!.span : nameTok.span;
  return {
    kind: 'mod',
    name: nameTok.value,
    isInline: false,
    vis,
    attrs,
    doc,
    innerAttrs: [],
    innerDocs: [],
    items: [],
    isCfgTest: hasCfgTest(attrs),
    span: mergeSpan(startSpan, semi),
  };
}

function parseFn(
  cur: TokenCursor,
  startSpan: RsSpan,
  vis: RsVisibility,
  attrs: readonly RsAttr[],
  doc: readonly RsDocComment[],
  modifiers: RsFnDecl['modifiers'],
): RsFnDecl {
  const nameTok = cur.next();
  const generics = cur.parseGenerics();
  let params: RsParam[] = [];
  if (cur.atPunct('(')) {
    const grp = cur.skipBalanced('(', ')');
    if (grp) params = parseParams(cur.source, cur.tokens, grp.start, grp.end);
  }
  let returnType: string | undefined;
  if (cur.eatPunct('->')) {
    const rtStart = cur.pos;
    while (!cur.eof() && !cur.atPunct('{') && !cur.atPunct(';') && !cur.atKeyword('where')) {
      if (cur.atPunct('(')) { cur.skipBalanced('(', ')'); continue; }
      if (cur.atPunct('[')) { cur.skipBalanced('[', ']'); continue; }
      if (cur.atPunct('<')) { cur.skipAngles(); continue; }
      cur.pos++;
    }
    returnType = rawSliceBetween(cur.source, cur.tokens, rtStart, cur.pos);
  }
  const whereClause = cur.parseWhereClause();
  let hasBody = false;
  let bodySpan: RsSpan | undefined;
  let bodyTokens: RsToken[] = [];
  let endSpan = nameTok.span;
  if (cur.atPunct('{')) {
    hasBody = true;
    const grp = cur.skipBalanced('{', '}');
    if (grp) {
      bodySpan = mergeSpan(grp.openSpan, grp.closeSpan);
      bodyTokens = cur.tokens.slice(grp.start, grp.end);
      endSpan = grp.closeSpan;
    }
  } else if (cur.eatPunct(';')) {
    endSpan = cur.tokens[cur.pos - 1]!.span;
  }
  return {
    kind: 'fn',
    name: nameTok.value,
    vis,
    attrs,
    doc,
    modifiers,
    ...(generics !== undefined ? { generics } : {}),
    params,
    ...(returnType !== undefined ? { returnType } : {}),
    ...(whereClause !== undefined ? { whereClause } : {}),
    hasBody,
    ...(bodySpan ? { bodySpan } : {}),
    bodyTokens,
    isCfgTest: hasCfgTest(attrs),
    span: mergeSpan(startSpan, endSpan),
  };
}

export function parseRustFile(source: string, path = '<input>.rs'): RsAstFile {
  const { tokens, lineOffsets } = tokenizeRust(source);
  const cur = new TokenCursor(source, tokens);
  const parsed = parseItemList(cur);
  return { path, source, tokens, innerAttrs: parsed.innerAttrs, innerDocs: parsed.innerDocs, items: parsed.items, lineOffsets };
}
