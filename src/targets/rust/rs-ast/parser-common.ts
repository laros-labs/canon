import type { RsAttr, RsDocComment, RsSpan, RsToken, RsUseTree, RsVisibility } from './types.ts';

export function mergeSpan(start: RsSpan, end: RsSpan): RsSpan {
  return {
    start: start.start,
    end: end.end,
    line: start.line,
    col: start.col,
    endLine: end.endLine,
    endCol: end.endCol,
  };
}

/** Finds the index of the closing delimiter matching `tokens[openIdx]`, or `tokens.length - 1`. */
export function findMatchingDelim(tokens: readonly RsToken[], openIdx: number, open: string, close: string): number {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.kind === 'punct' && t.value === open) depth++;
    else if (t.kind === 'punct' && t.value === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return tokens.length - 1;
}

export function tokensText(tokens: readonly RsToken[], start: number, end: number): string {
  if (start >= end) return '';
  const parts: string[] = [];
  for (let i = start; i < end; i++) {
    const t = tokens[i];
    if (!t || t.kind === 'eof' || t.kind === 'comment') continue;
    parts.push(t.raw);
  }
  return parts
    .join(' ')
    .replace(/\s*([.,:;()[\]{}<>?&])\s*/g, (m, ch: string) => {
      if (ch === ':' || ch === ',' || ch === ';') return ch === ',' ? ', ' : ch;
      return m.trim() === ch ? ch : m;
    })
    .replace(/\s+::\s+/g, '::')
    .replace(/\s+/g, ' ')
    .trim();
}

export function rawSliceBetween(source: string, tokens: readonly RsToken[], start: number, end: number): string {
  if (start >= end) return '';
  const first = tokens[start];
  const last = tokens[end - 1];
  if (!first || !last) return '';
  return source.slice(first.span.start, last.span.end).trim();
}

export function isIdentLike(tok: RsToken | undefined): boolean {
  if (!tok) return false;
  return tok.kind === 'ident' || tok.kind === 'raw_ident';
}

export function isPathIdent(tok: RsToken | undefined): boolean {
  if (!tok) return false;
  return (
    tok.kind === 'ident' ||
    tok.kind === 'raw_ident' ||
    (tok.kind === 'keyword' && (tok.value === 'crate' || tok.value === 'super' || tok.value === 'self' || tok.value === 'Self'))
  );
}

export function extractAttrMeta(name: string, args: string | undefined): {
  isCfgTest: boolean;
  allows: string[];
  derives: string[];
} {
  const allows: string[] = [];
  const derives: string[] = [];
  let isCfgTest = false;
  if (name === 'cfg' && args) {
    const normalized = args.replace(/\s+/g, '');
    if (normalized === 'test' || /(^|[(,])test([,)]|$)/.test(normalized)) {
      isCfgTest = true;
    }
  }
  if (name === 'allow' && args) {
    for (const part of args.split(',')) {
      const trimmed = part.trim();
      if (trimmed) allows.push(trimmed);
    }
  }
  if (name === 'derive' && args) {
    for (const part of args.split(',')) {
      const trimmed = part.trim();
      if (trimmed) derives.push(trimmed);
    }
  }
  return { isCfgTest, allows, derives };
}

export class TokenCursor {
  readonly source: string;
  readonly tokens: readonly RsToken[];
  pos = 0;

  constructor(source: string, tokens: readonly RsToken[]) {
    this.source = source;
    this.tokens = tokens;
  }

  peek(offset = 0): RsToken {
    const idx = this.pos + offset;
    if (idx >= 0 && idx < this.tokens.length) return this.tokens[idx]!;
    const last = this.tokens[this.tokens.length - 1];
    return {
      kind: 'eof',
      value: '',
      raw: '',
      span: last?.span ?? { start: 0, end: 0, line: 1, col: 1, endLine: 1, endCol: 1 },
    };
  }

  next(): RsToken {
    const tok = this.peek();
    if (this.pos < this.tokens.length) this.pos++;
    return tok;
  }

  eof(): boolean {
    return this.pos >= this.tokens.length || this.peek().kind === 'eof';
  }

  atPunct(p: string, offset = 0): boolean {
    const t = this.peek(offset);
    return t.kind === 'punct' && t.value === p;
  }

  atKeyword(kw: string, offset = 0): boolean {
    const t = this.peek(offset);
    return t.kind === 'keyword' && t.value === kw;
  }

  eatPunct(p: string): boolean {
    if (this.atPunct(p)) {
      this.pos++;
      return true;
    }
    return false;
  }

  eatKeyword(kw: string): boolean {
    if (this.atKeyword(kw)) {
      this.pos++;
      return true;
    }
    return false;
  }

  skipBalanced(open: string, close: string): { start: number; end: number; openSpan: RsSpan; closeSpan: RsSpan } | null {
    if (!this.atPunct(open)) return null;
    const openTok = this.next();
    const start = this.pos;
    let depth = 1;
    while (!this.eof() && depth > 0) {
      if (this.atPunct(open)) depth++;
      else if (this.atPunct(close)) {
        depth--;
        if (depth === 0) {
          const end = this.pos;
          const closeTok = this.next();
          return { start, end, openSpan: openTok.span, closeSpan: closeTok.span };
        }
      }
      this.pos++;
    }
    return { start, end: this.pos, openSpan: openTok.span, closeSpan: this.peek().span };
  }

  skipAngles(): { start: number; end: number } | null {
    if (!this.atPunct('<')) return null;
    const start = this.pos;
    this.pos++;
    let depth = 1;
    while (!this.eof() && depth > 0) {
      const t = this.peek();
      if (t.kind === 'punct' && t.value === '<') {
        depth++;
        this.pos++;
      } else if (t.kind === 'punct' && t.value === '>') {
        depth--;
        this.pos++;
      } else if (t.kind === 'punct' && t.value === '>>') {
        depth -= 2;
        this.pos++;
      } else if (t.kind === 'punct' && t.value === '(') {
        this.skipBalanced('(', ')');
      } else if (t.kind === 'punct' && t.value === '[') {
        this.skipBalanced('[', ']');
      } else if (t.kind === 'punct' && t.value === '{') {
        this.skipBalanced('{', '}');
      } else {
        this.pos++;
      }
    }
    return { start, end: this.pos };
  }

  parseAttr(inner: boolean): RsAttr | null {
    if (!this.atPunct('#')) return null;
    const hashTok = this.next();
    if (inner && !this.eatPunct('!')) return null;
    const grp = this.skipBalanced('[', ']');
    if (!grp) return null;
    const endSpan = grp.closeSpan;
    const span = mergeSpan(hashTok.span, endSpan);
    const raw = this.source.slice(span.start, span.end);

    // Extract attribute path name (e.g. `cfg`, `allow`, `serde::rename`)
    let i = grp.start;
    const nameParts: string[] = [];
    while (i < grp.end) {
      const tok = this.tokens[i]!;
      if (isPathIdent(tok)) {
        nameParts.push(tok.value);
        i++;
        if (i < grp.end && this.tokens[i]?.kind === 'punct' && this.tokens[i]?.value === '::') {
          i++;
          continue;
        }
      }
      break;
    }
    const name = nameParts.join('::');
    let args: string | undefined;
    if (i < grp.end && this.tokens[i]?.kind === 'punct' && this.tokens[i]?.value === '(') {
      const firstArg = this.tokens[i + 1];
      const lastArg = this.tokens[grp.end - 1];
      if (firstArg && lastArg && lastArg.kind === 'punct' && lastArg.value === ')') {
        const endTok = this.tokens[grp.end - 2];
        if (endTok && endTok.span.end >= firstArg.span.start) {
          args = this.source.slice(firstArg.span.start, endTok.span.end).trim();
        }
      }
    } else if (i < grp.end && this.tokens[i]?.kind === 'punct' && this.tokens[i]?.value === '=') {
      args = rawSliceBetween(this.source, this.tokens, i + 1, grp.end);
    }
    const meta = extractAttrMeta(name, args);
    return { inner, name, ...(args !== undefined ? { args } : {}), raw, span, ...meta };
  }

  parseOuterTrivia(): { attrs: RsAttr[]; docs: RsDocComment[] } {
    const attrs: RsAttr[] = [];
    const docs: RsDocComment[] = [];
    while (!this.eof()) {
      const t = this.peek();
      if (t.kind === 'doc_outer') {
        docs.push({ inner: false, text: t.value, span: t.span });
        this.pos++;
      } else if (t.kind === 'punct' && t.value === '#' && this.peek(1).value === '[') {
        const attr = this.parseAttr(false);
        if (attr) attrs.push(attr);
      } else {
        break;
      }
    }
    return { attrs, docs };
  }

  parseInnerTrivia(): { attrs: RsAttr[]; docs: RsDocComment[] } {
    const attrs: RsAttr[] = [];
    const docs: RsDocComment[] = [];
    while (!this.eof()) {
      const t = this.peek();
      if (t.kind === 'doc_inner') {
        docs.push({ inner: true, text: t.value, span: t.span });
        this.pos++;
      } else if (t.kind === 'punct' && t.value === '#' && this.peek(1).value === '!' && this.peek(2).value === '[') {
        const attr = this.parseAttr(true);
        if (attr) attrs.push(attr);
      } else {
        break;
      }
    }
    return { attrs, docs };
  }

  parseVisibility(): RsVisibility {
    if (!this.atKeyword('pub')) return { kind: 'private' };
    const pubTok = this.next();
    if (!this.atPunct('(')) return { kind: 'pub', span: pubTok.span };
    const grp = this.skipBalanced('(', ')');
    if (!grp) return { kind: 'pub', span: pubTok.span };
    const span = mergeSpan(pubTok.span, grp.closeSpan);
    const first = this.tokens[grp.start];
    if (first?.value === 'crate') return { kind: 'pub_crate', span };
    if (first?.value === 'super') return { kind: 'pub_super', span };
    if (first?.value === 'self') return { kind: 'pub_self', span };
    if (first?.value === 'in') {
      const path = rawSliceBetween(this.source, this.tokens, grp.start + 1, grp.end);
      return { kind: 'pub_in', path, span };
    }
    return { kind: 'pub', span };
  }

  parseGenerics(): string | undefined {
    if (!this.atPunct('<')) return undefined;
    const range = this.skipAngles();
    if (!range) return undefined;
    return rawSliceBetween(this.source, this.tokens, range.start, range.end);
  }

  parseWhereClause(): string | undefined {
    if (!this.atKeyword('where')) return undefined;
    const start = this.pos++;
    while (!this.eof()) {
      if (this.atPunct('{') || this.atPunct(';')) break;
      if (this.atPunct('(')) { this.skipBalanced('(', ')'); continue; }
      if (this.atPunct('[')) { this.skipBalanced('[', ']'); continue; }
      if (this.atPunct('<')) { this.skipAngles(); continue; }
      this.pos++;
    }
    return rawSliceBetween(this.source, this.tokens, start, this.pos);
  }

  parseUseTree(): RsUseTree {
    const startTok = this.peek();
    if (this.atPunct('*')) {
      this.pos++;
      return { kind: 'glob', span: startTok.span };
    }
    if (this.atPunct('{')) {
      const grp = this.skipBalanced('{', '}');
      const items: RsUseTree[] = [];
      if (grp) {
        const sub = new TokenCursor(this.source, this.tokens.slice(grp.start, grp.end));
        while (!sub.eof()) {
          if (sub.eatPunct(',')) continue;
          items.push(sub.parseUseTree());
          sub.eatPunct(',');
        }
      }
      return { kind: 'group', items, span: mergeSpan(startTok.span, grp?.closeSpan ?? startTok.span) };
    }
    if (isPathIdent(startTok)) {
      const nameTok = this.next();
      if (this.eatPunct('::')) {
        const rest = this.parseUseTree();
        return { kind: 'path', name: nameTok.value, items: [rest], span: mergeSpan(nameTok.span, rest.span) };
      }
      if (this.eatKeyword('as')) {
        const aliasTok = this.next();
        return { kind: 'alias', name: nameTok.value, alias: aliasTok.value, span: mergeSpan(nameTok.span, aliasTok.span) };
      }
      if (nameTok.value === 'self') return { kind: 'self', name: 'self', span: nameTok.span };
      return { kind: 'name', name: nameTok.value, span: nameTok.span };
    }
    this.pos++;
    return { kind: 'name', name: startTok.value, span: startTok.span };
  }
}
