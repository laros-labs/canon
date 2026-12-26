import type { RsSpan, RsToken, RsTokenKind } from './types.ts';

/** Rust Edition 2024 keywords (includes `gen` reserved/keyword in 2024). */
export const RUST_2024_KEYWORDS: ReadonlySet<string> = new Set([
  'as', 'async', 'await', 'break', 'const', 'continue', 'crate', 'dyn',
  'else', 'enum', 'extern', 'false', 'fn', 'for', 'gen', 'if', 'impl',
  'in', 'let', 'loop', 'match', 'mod', 'move', 'mut', 'pub', 'ref',
  'return', 'Self', 'self', 'static', 'struct', 'super', 'trait', 'true',
  'type', 'unsafe', 'use', 'where', 'while',
  // Reserved keywords
  'abstract', 'become', 'box', 'do', 'final', 'macro', 'override',
  'priv', 'try', 'typeof', 'unsized', 'virtual', 'yield',
]);

export interface LexOptions {
  readonly includeComments?: boolean;
}

const THREE_CHAR_PUNCT = new Set(['..=', '<<=', '>>=']);
const TWO_CHAR_PUNCT = new Set([
  '::', '->', '=>', '..', '==', '!=', '<=', '>=', '&&', '||',
  '<<', '>>', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=',
]);

function isIdentStart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || ch === '_' || code >= 128;
}

function isIdentContinue(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    ch === '_' ||
    code >= 128
  );
}

function isDigit(ch: string | undefined): boolean {
  if (ch === undefined) return false;
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

export function buildLineOffsets(source: string): number[] {
  const offsets: number[] = [0];
  for (let i = 0; i < source.length; i++) {
    if (source[i] === '\n') offsets.push(i + 1);
  }
  return offsets;
}

export function offsetToLineCol(lineOffsets: readonly number[], offset: number): { line: number; col: number } {
  let lo = 0;
  let hi = lineOffsets.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((lineOffsets[mid] ?? 0) <= offset) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo + 1, col: offset - (lineOffsets[lo] ?? 0) + 1 };
}

class Scanner {
  readonly source: string;
  readonly len: number;
  readonly lineOffsets: number[];
  readonly tokens: RsToken[] = [];
  readonly includeComments: boolean;
  pos = 0;

  constructor(source: string, includeComments: boolean) {
    this.source = source;
    this.len = source.length;
    this.lineOffsets = buildLineOffsets(source);
    this.includeComments = includeComments;
  }

  private span(start: number, end: number): RsSpan {
    const s = offsetToLineCol(this.lineOffsets, start);
    const e = offsetToLineCol(this.lineOffsets, end);
    return { start, end, line: s.line, col: s.col, endLine: e.line, endCol: e.col };
  }

  private push(kind: RsTokenKind, start: number, end: number, value?: string, isRaw?: boolean): void {
    const raw = this.source.slice(start, end);
    const tok: RsToken = { kind, value: value ?? raw, raw, span: this.span(start, end), ...(isRaw ? { isRaw: true } : {}) };
    this.tokens.push(tok);
  }

  private scanLineComment(): void {
    const start = this.pos;
    this.pos += 2;
    const third = this.source[this.pos];
    const fourth = this.source[this.pos + 1];
    let kind: RsTokenKind = 'comment';
    let valueStart = start + 2;
    if (third === '/' && fourth !== '/') {
      kind = 'doc_outer';
      valueStart = start + 3;
    } else if (third === '!') {
      kind = 'doc_inner';
      valueStart = start + 3;
    }
    while (this.pos < this.len && this.source[this.pos] !== '\n') this.pos++;
    if (kind !== 'comment' || this.includeComments) {
      this.push(kind, start, this.pos, this.source.slice(valueStart, this.pos));
    }
  }

  private scanBlockComment(): void {
    const start = this.pos;
    this.pos += 2;
    const third = this.source[this.pos];
    const fourth = this.source[this.pos + 1];
    let kind: RsTokenKind = 'comment';
    if (third === '*' && fourth !== '*' && fourth !== '/') kind = 'doc_outer';
    else if (third === '!') kind = 'doc_inner';

    let depth = 1;
    while (this.pos < this.len && depth > 0) {
      const ch = this.source[this.pos];
      const next = this.source[this.pos + 1];
      if (ch === '/' && next === '*') {
        depth++;
        this.pos += 2;
      } else if (ch === '*' && next === '/') {
        depth--;
        this.pos += 2;
      } else {
        this.pos++;
      }
    }
    if (kind !== 'comment' || this.includeComments) {
      const innerEnd = Math.max(start + 3, this.pos - 2);
      const val = kind === 'comment' ? this.source.slice(start, this.pos) : this.source.slice(start + 3, innerEnd);
      this.push(kind, start, this.pos, val);
    }
  }

  private scanQuotedString(kind: RsTokenKind, start: number, contentStart: number): void {
    this.pos = contentStart;
    while (this.pos < this.len) {
      const ch = this.source[this.pos++];
      if (ch === '\\') {
        if (this.pos < this.len) this.pos++;
        continue;
      }
      if (ch === '"') break;
    }
    const contentEnd = this.source[this.pos - 1] === '"' ? this.pos - 1 : this.pos;
    this.push(kind, start, this.pos, this.source.slice(contentStart, contentEnd));
  }

  private tryScanRawString(kind: RsTokenKind, start: number, hashPos: number): boolean {
    let p = hashPos;
    let hashes = 0;
    while (p < this.len && this.source[p] === '#') {
      hashes++;
      p++;
    }
    if (this.source[p] !== '"') return false;
    const contentStart = p + 1;
    this.pos = contentStart;
    const close = '"' + '#'.repeat(hashes);
    const closeIdx = this.source.indexOf(close, this.pos);
    if (closeIdx === -1) {
      this.pos = this.len;
      this.push(kind, start, this.pos, this.source.slice(contentStart, this.pos));
    } else {
      this.pos = closeIdx + close.length;
      this.push(kind, start, this.pos, this.source.slice(contentStart, closeIdx));
    }
    return true;
  }

  private scanCharOrLifetime(kind: 'char' | 'byte', start: number, quotePos: number): void {
    let p = quotePos + 1;
    // Empty or invalid single quote
    if (p >= this.len) {
      this.pos = quotePos + 1;
      this.push('punct', start, this.pos);
      return;
    }
    // Check if it's a valid char/byte literal: '\escape' or 'c'
    if (this.source[p] === '\\') {
      p++;
      while (p < this.len && this.source[p] !== "'" && this.source[p] !== '\n') {
        if (this.source[p] === '\\' && p + 1 < this.len) p += 2;
        else p++;
      }
      if (this.source[p] === "'") {
        this.pos = p + 1;
        this.push(kind, start, this.pos, this.source.slice(quotePos + 1, p));
        return;
      }
    } else if (this.source[p + 1] === "'") {
      this.pos = p + 2;
      this.push(kind, start, this.pos, this.source[p]);
      return;
    }

    // Otherwise, lifetime (only valid when not preceded by `b`)
    if (kind === 'byte') {
      this.pos = quotePos;
      this.push('ident', start, quotePos);
      return;
    }
    // Handle raw lifetime `'r#ident` (Edition 2021/2024)
    if (this.source[p] === 'r' && this.source[p + 1] === '#' && this.source[p + 2] && isIdentStart(this.source[p + 2]!)) {
      p += 2;
      const identStart = p;
      while (p < this.len && isIdentContinue(this.source[p]!)) p++;
      this.pos = p;
      this.push('lifetime', start, this.pos, "'" + this.source.slice(identStart, p), true);
      return;
    }
    if (this.source[p] && isIdentStart(this.source[p]!)) {
      while (p < this.len && isIdentContinue(this.source[p]!)) p++;
      this.pos = p;
      this.push('lifetime', start, this.pos, this.source.slice(start, p));
      return;
    }
    this.pos = quotePos + 1;
    this.push('punct', start, this.pos);
  }

  private scanNumber(): void {
    const start = this.pos;
    if (this.source[this.pos] === '0') {
      const next = this.source[this.pos + 1];
      if (next === 'x' || next === 'X' || next === 'o' || next === 'O' || next === 'b' || next === 'B') {
        this.pos += 2;
        while (this.pos < this.len && (isIdentContinue(this.source[this.pos]!))) this.pos++;
        this.push('number', start, this.pos);
        return;
      }
    }
    while (this.pos < this.len && (isDigit(this.source[this.pos]) || this.source[this.pos] === '_')) this.pos++;
    if (this.source[this.pos] === '.' && this.source[this.pos + 1] !== '.' && this.source[this.pos + 1] && isDigit(this.source[this.pos + 1])) {
      this.pos++;
      while (this.pos < this.len && (isDigit(this.source[this.pos]) || this.source[this.pos] === '_')) this.pos++;
    }
    const exp = this.source[this.pos];
    if (exp === 'e' || exp === 'E') {
      const after = this.source[this.pos + 1];
      if (isDigit(after) || ((after === '+' || after === '-') && isDigit(this.source[this.pos + 2]))) {
        this.pos++;
        if (after === '+' || after === '-') this.pos++;
        while (this.pos < this.len && (isDigit(this.source[this.pos]) || this.source[this.pos] === '_')) this.pos++;
      }
    }
    // Optional numeric suffix (e.g. u32, i64, usize, f64)
    if (this.pos < this.len && isIdentStart(this.source[this.pos]!)) {
      while (this.pos < this.len && isIdentContinue(this.source[this.pos]!)) this.pos++;
    }
    this.push('number', start, this.pos);
  }

  private scanIdentOrPrefix(): void {
    const start = this.pos;
    const ch = this.source[start]!;
    const n1 = this.source[start + 1];
    const n2 = this.source[start + 2];

    // Prefixed raw strings: r"...", r#"...", br"...", br#"...", cr"...", cr#"..."
    if (ch === 'r' && (n1 === '"' || n1 === '#')) {
      if (this.tryScanRawString('raw_string', start, start + 1)) return;
    }
    if (ch === 'b' && n1 === 'r' && (n2 === '"' || n2 === '#')) {
      if (this.tryScanRawString('raw_byte_string', start, start + 2)) return;
    }
    if (ch === 'c' && n1 === 'r' && (n2 === '"' || n2 === '#')) {
      if (this.tryScanRawString('raw_c_string', start, start + 2)) return;
    }
    // Regular prefixed strings & byte literals
    if (ch === 'b' && n1 === '"') {
      this.scanQuotedString('byte_string', start, start + 2);
      return;
    }
    if (ch === 'c' && n1 === '"') {
      this.scanQuotedString('c_string', start, start + 2);
      return;
    }
    if (ch === 'b' && n1 === "'") {
      this.scanCharOrLifetime('byte', start, start + 1);
      return;
    }
    // Raw identifier r#ident (Edition 2024: includes r#gen, r#match, etc.)
    if (ch === 'r' && n1 === '#' && n2 !== undefined && isIdentStart(n2)) {
      this.pos = start + 2;
      while (this.pos < this.len && isIdentContinue(this.source[this.pos]!)) this.pos++;
      this.push('raw_ident', start, this.pos, this.source.slice(start + 2, this.pos), true);
      return;
    }

    while (this.pos < this.len && isIdentContinue(this.source[this.pos]!)) this.pos++;
    const word = this.source.slice(start, this.pos);
    this.push(RUST_2024_KEYWORDS.has(word) ? 'keyword' : 'ident', start, this.pos, word);
  }

  run(): { tokens: RsToken[]; lineOffsets: number[] } {
    while (this.pos < this.len) {
      const ch = this.source[this.pos]!;
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
        this.pos++;
        continue;
      }
      if (ch === '/' && this.source[this.pos + 1] === '/') {
        this.scanLineComment();
        continue;
      }
      if (ch === '/' && this.source[this.pos + 1] === '*') {
        this.scanBlockComment();
        continue;
      }
      if (ch === '"') {
        this.scanQuotedString('string', this.pos, this.pos + 1);
        continue;
      }
      if (ch === "'") {
        this.scanCharOrLifetime('char', this.pos, this.pos);
        continue;
      }
      if (isDigit(ch)) {
        this.scanNumber();
        continue;
      }
      if (isIdentStart(ch)) {
        this.scanIdentOrPrefix();
        continue;
      }
      const start = this.pos;
      const three = this.source.slice(start, start + 3);
      if (THREE_CHAR_PUNCT.has(three)) {
        this.pos += 3;
        this.push('punct', start, this.pos);
        continue;
      }
      const two = this.source.slice(start, start + 2);
      if (TWO_CHAR_PUNCT.has(two)) {
        this.pos += 2;
        this.push('punct', start, this.pos);
        continue;
      }
      this.pos++;
      this.push('punct', start, this.pos);
    }
    this.push('eof', this.len, this.len, '');
    return { tokens: this.tokens, lineOffsets: this.lineOffsets };
  }
}

export function tokenizeRust(source: string, options?: LexOptions): { tokens: RsToken[]; lineOffsets: number[] } {
  return new Scanner(source, options?.includeComments ?? false).run();
}
