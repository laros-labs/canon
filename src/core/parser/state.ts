import type { Expr, FieldInit, IdentNode, IntNode, MapEntry, StringNode } from '../ast.ts';
import { makeDiagnostic, makeSpan, type Diagnostic, type DiagnosticCode, type Position, type Span } from '../diagnostics.ts';
import type { Comment } from '../lexer.ts';
import { CONTEXTUAL_VALUE_KEYWORDS, isPascalCase, isSnakeCase, type Token } from '../tokens.ts';

export interface ParserHooks {
  readonly parseExpr: (p: ParserCursor, allowTrailingBrace: boolean) => Expr;
  readonly parseArgList: (p: ParserCursor) => readonly Expr[];
  readonly parseFieldInit: (p: ParserCursor) => FieldInit;
  readonly parseFieldInitList: (p: ParserCursor) => readonly FieldInit[];
  readonly parseMapEntry: (p: ParserCursor) => MapEntry;
}

/**
 * Mutable token stream cursor, diagnostic sink, and shared primitive/combinator
 * helpers used across all parser submodules.
 */
export class ParserCursor {
  private readonly tokens: Token[];
  readonly comments: readonly Comment[];
  readonly file: string;
  readonly diagnostics: Diagnostic[];
  readonly hooks: ParserHooks;
  pos = 0;
  areaName?: string;
  inCodecOpts = false;

  constructor(
    tokens: readonly Token[],
    comments: readonly Comment[],
    file: string,
    initialDiagnostics: readonly Diagnostic[],
    hooks: ParserHooks,
  ) {
    this.tokens = [...tokens];
    this.comments = comments;
    this.file = file;
    this.diagnostics = [...initialDiagnostics];
    this.hooks = hooks;
  }

  peek(offset = 0): Token {
    const idx = this.pos + offset;
    if (idx < this.tokens.length) {
      return this.tokens[idx]!;
    }
    return this.tokens[this.tokens.length - 1]!;
  }

  prev(): Token {
    if (this.pos > 0) {
      return this.tokens[this.pos - 1]!;
    }
    return this.tokens[0]!;
  }

  atEof(): boolean {
    return this.peek().kind === 'eof';
  }

  atKw(kw: string, offset = 0): boolean {
    const t = this.peek(offset);
    return t.kind === 'kw' && t.text === kw;
  }

  atPunct(p: string, offset = 0): boolean {
    const t = this.peek(offset);
    return t.kind === 'punct' && t.text === p;
  }

  atIdent(offset = 0): boolean {
    return this.peek(offset).kind === 'ident';
  }

  atContextualIdent(offset = 0): boolean {
    const t = this.peek(offset);
    return t.kind === 'ident' || (t.kind === 'kw' && CONTEXTUAL_VALUE_KEYWORDS.has(t.text));
  }

  atFieldColonAhead(offset = 1): boolean {
    const next = this.peek(offset);
    return next.kind === 'punct' && next.text === ':';
  }

  advance(): Token {
    const cur = this.peek();
    if (!this.atEof()) {
      this.pos += 1;
    }
    return cur;
  }

  errorAt(code: DiagnosticCode, span: Span, message: string, hint?: string): void {
    this.diagnostics.push(
      makeDiagnostic(code, this.file, span, message, {
        ...(this.areaName !== undefined ? { area: this.areaName } : {}),
        ...(hint !== undefined ? { hint } : {}),
      }),
    );
  }

  backfillAreaOnDiagnostics(area: string): void {
    for (let i = 0; i < this.diagnostics.length; i++) {
      const d = this.diagnostics[i]!;
      if (d.area === undefined) {
        this.diagnostics[i] = { ...d, area };
      }
    }
  }

  matchKw(kw: string): boolean {
    if (this.atKw(kw)) {
      this.advance();
      return true;
    }
    return false;
  }

  matchPunct(p: string): boolean {
    if (this.atPunct(p)) {
      this.advance();
      return true;
    }
    return false;
  }

  expectKw(kw: string): Token {
    if (this.atKw(kw)) {
      return this.advance();
    }
    const tok = this.peek();
    this.errorAt('E101', tok.span, `Expected keyword "${kw}", got ${this.describeToken(tok)}.`);
    return tok;
  }

  expectPunct(p: string): Token {
    if (this.atPunct(p)) {
      return this.advance();
    }
    const tok = this.peek();
    this.errorAt('E101', tok.span, `Expected "${p}", got ${this.describeToken(tok)}.`);
    return tok;
  }

  describeToken(tok: Token): string {
    if (tok.kind === 'eof') return 'end of file';
    if (tok.kind === 'string') return `string ${tok.text}`;
    return `"${tok.text}"`;
  }

  expectIdent(caseCheck?: 'snake' | 'pascal' | 'none', context?: string): IdentNode {
    const tok = this.peek();
    if (tok.kind === 'ident') {
      this.advance();
      const node: IdentNode = { name: tok.text, span: tok.span };
      this.checkCase(node, caseCheck, context);
      return node;
    }
    if (tok.kind === 'kw') {
      this.advance();
      this.errorAt('E104', tok.span, `Reserved keyword "${tok.text}" cannot be used as an identifier${context ? ` (${context})` : ''}.`);
      return { name: tok.text, span: tok.span };
    }
    this.errorAt('E101', tok.span, `Expected identifier${context ? ` (${context})` : ''}, got ${this.describeToken(tok)}.`);
    return { name: '__error__', span: tok.span };
  }

  expectContextualIdent(caseCheck?: 'snake' | 'pascal' | 'none', context?: string): IdentNode {
    const tok = this.peek();
    if (tok.kind === 'kw' && CONTEXTUAL_VALUE_KEYWORDS.has(tok.text)) {
      this.advance();
      const node: IdentNode = { name: tok.text, span: tok.span };
      this.checkCase(node, caseCheck, context);
      return node;
    }
    return this.expectIdent(caseCheck, context);
  }

  expectFieldName(enforceSnake = false): IdentNode {
    const tok = this.peek();
    if (tok.kind === 'ident' || tok.kind === 'kw') {
      this.advance();
      const node: IdentNode = { name: tok.text, span: tok.span };
      if (enforceSnake && tok.kind === 'ident' && !isSnakeCase(node.name)) {
        this.errorAt('E108', node.span, `Field name "${node.name}" must be snake_case.`);
      }
      return node;
    }
    this.errorAt('E101', tok.span, `Expected field name, got ${this.describeToken(tok)}.`);
    return { name: '__error__', span: tok.span };
  }

  checkCase(node: IdentNode, mode: 'snake' | 'pascal' | 'none' | undefined, context?: string): void {
    if (node.name === '__error__' || mode === undefined || mode === 'none') return;
    if (mode === 'pascal' && !isPascalCase(node.name)) {
      this.errorAt('E108', node.span, `${context ?? 'Type name'} "${node.name}" must be PascalCase.`);
    } else if (mode === 'snake' && !isSnakeCase(node.name)) {
      this.errorAt('E108', node.span, `${context ?? 'Identifier'} "${node.name}" must be snake_case.`);
    }
  }

  expectString(): StringNode {
    const tok = this.peek();
    if (tok.kind === 'string') {
      this.advance();
      return { value: tok.value ?? '', span: tok.span };
    }
    this.errorAt('E101', tok.span, `Expected string literal, got ${this.describeToken(tok)}.`);
    return { value: '', span: tok.span };
  }

  splitClosingAngleIfNeeded(): void {
    const tok = this.peek();
    if (tok.kind === 'punct' && (tok.text === '>=' || tok.text === '>>')) {
      const mid: Position = { line: tok.span.start.line, col: tok.span.start.col + 1, offset: tok.span.start.offset + 1 };
      const closeTok: Token = { kind: 'punct', text: '>', span: makeSpan(tok.span.start, mid) };
      const restTok: Token = { kind: 'punct', text: tok.text.slice(1), span: makeSpan(mid, tok.span.end) };
      this.tokens.splice(this.pos, 1, closeTok, restTok);
    }
  }

  expectInt(): IntNode {
    const tok = this.peek();
    if (tok.kind === 'int') {
      this.advance();
      const raw = tok.value ?? tok.text;
      const val = Number(raw);
      if (!Number.isSafeInteger(val)) {
        this.errorAt('E101', tok.span, `Integer literal "${raw}" exceeds safe integer range.`);
      }
      return { value: val, raw: tok.text, span: tok.span };
    }
    this.errorAt('E101', tok.span, `Expected integer literal, got ${this.describeToken(tok)}.`);
    return { value: 0, raw: '0', span: tok.span };
  }

  expectBecause(): { readonly because: StringNode; readonly decisions?: readonly StringNode[]; readonly endPos: Position } {
    if (!this.matchKw('because')) {
      const tok = this.peek();
      this.errorAt(
        'E101',
        tok.span,
        `Expected keyword "because", got ${this.describeToken(tok)}.`,
        `Add 'because "rationale"' before '=' or '{'`,
      );
      return { because: { value: '__missing_because__', span: tok.span }, endPos: tok.span.start };
    }
    const because = this.expectString();
    if (!this.matchPunct('[')) {
      return { because, endPos: because.span.end };
    }
    const openStart = this.prev().span.start;
    const decisions = this.parseDelimited(']', () => this.expectString(), { trailingComma: true, allowEmpty: true });
    const closeTok = this.expectPunct(']');
    if (decisions.length === 0) {
      this.errorAt('E217', makeSpan(openStart, closeTok.span.end), 'Decision provenance list after "because" cannot be empty.');
    }
    return { because, decisions, endPos: closeTok.span.end };
  }

  /**
   * Parses comma-delimited items up to `closePunct` with guaranteed token progress
   * on malformed input so loops can never spin forever.
   */
  parseDelimited<T>(
    closePunct: string,
    parseItem: () => T,
    options?: { readonly trailingComma?: boolean; readonly allowEmpty?: boolean; readonly emptyMessage?: string },
  ): T[] {
    const items: T[] = [];
    const trailing = options?.trailingComma ?? true;
    const allowEmpty = options?.allowEmpty ?? true;
    const openEnd = this.prev().span.end;
    const isAtClose = (): boolean => {
      if (closePunct === '>') {
        this.splitClosingAngleIfNeeded();
      }
      return this.atPunct(closePunct);
    };

    while (!isAtClose() && !this.atEof()) {
      const before = this.pos;
      items.push(parseItem());
      if (this.matchPunct(',')) {
        if (!trailing && isAtClose()) {
          this.errorAt('E101', this.prev().span, `Unexpected trailing "," before "${closePunct}".`);
          break;
        }
      } else {
        if (!isAtClose() && !this.atEof()) {
          const tok = this.peek();
          this.errorAt('E101', tok.span, `Expected "," or "${closePunct}", got ${this.describeToken(tok)}.`);
          if (this.pos === before) {
            this.advance();
          }
          continue;
        }
        break;
      }
      if (this.pos === before && !this.atEof()) {
        this.advance();
      }
    }

    if (!allowEmpty && items.length === 0) {
      this.errorAt(
        'E101',
        makeSpan(openEnd, this.peek().span.end),
        options?.emptyMessage ?? `Expected at least one item before "${closePunct}".`,
      );
    }

    return items;
  }
}
