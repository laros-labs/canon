import type {
  ActionDecl,
  ActionLetStmt,
  AreaClause,
  AreaHeader,
  AssumeDecl,
  AtomDecl,
  BinaryOp,
  CodecOpts,
  CreateExpr,
  Decl,
  EffectStmt,
  Endpoint,
  EntityDecl,
  EntityField,
  EnumDecl,
  EnumSubDecl,
  ExampleDecl,
  ExampleRunStmt,
  Expr,
  FieldDecl,
  FieldInit,
  FieldPat,
  FnSig,
  GivenStmt,
  GridDecl,
  GridRow,
  IdentNode,
  IntNode,
  InvariantDecl,
  LatticeDecl,
  LawDecl,
  MapEntry,
  MatchArm,
  Outcome,
  Param,
  Pattern,
  PatternAtom,
  QualifiedName,
  QuantItem,
  RecordDecl,
  RefuseClause,
  RuleDecl,
  SinglePattern,
  SkipClause,
  SpecFile,
  StateDecl,
  StateField,
  StepBind,
  StringNode,
  SubsetBind,
  SweepDecl,
  SweepSkip,
  TypeDecl,
  TypeExpr,
  TypeRef,
  UseDecl,
  VariantDecl,
  WhenClause,
} from './ast.ts';
import {
  makeDiagnostic,
  makeSpan,
  type Diagnostic,
  type DiagnosticCode,
  type Position,
  type Span,
} from './diagnostics.ts';
import { lex, type Comment } from './lexer.ts';
import { isPascalCase, isSnakeCase, type Token } from './tokens.ts';

export interface ParseOptions {
  readonly checkFileName?: boolean;
}

export interface ParseResult {
  readonly ast: SpecFile | null;
  readonly diagnostics: readonly Diagnostic[];
}

const DECL_START_KEYWORDS = new Set([
  'lattice',
  'enum',
  'record',
  'type',
  'atom',
  'entity',
  'state',
  'assume',
  'invariant',
  'rule',
  'grid',
  'action',
  'law',
  'sweep',
  'example',
]);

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

function fileStem(path: string): string {
  const normalized = path.replaceAll('\\', '/');
  const base = normalized.slice(normalized.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(0, dot) : base;
}

class Parser {
  private readonly tokens: Token[];
  private readonly comments: readonly Comment[];
  private readonly file: string;
  private readonly diagnostics: Diagnostic[];
  private pos = 0;
  private areaName?: string;

  constructor(
    tokens: readonly Token[],
    comments: readonly Comment[],
    file: string,
    initialDiagnostics: readonly Diagnostic[],
  ) {
    this.tokens = [...tokens];
    this.comments = comments;
    this.file = file;
    this.diagnostics = [...initialDiagnostics];
  }

  getDiagnostics(): readonly Diagnostic[] {
    return this.diagnostics;
  }

  private peek(offset = 0): Token {
    const idx = this.pos + offset;
    if (idx < this.tokens.length) {
      return this.tokens[idx]!;
    }
    return this.tokens[this.tokens.length - 1]!;
  }

  private prev(): Token {
    if (this.pos > 0) {
      return this.tokens[this.pos - 1]!;
    }
    return this.tokens[0]!;
  }

  private atEof(): boolean {
    return this.peek().kind === 'eof';
  }

  private atKw(kw: string, offset = 0): boolean {
    const t = this.peek(offset);
    return t.kind === 'kw' && t.text === kw;
  }

  private atPunct(p: string, offset = 0): boolean {
    const t = this.peek(offset);
    return t.kind === 'punct' && t.text === p;
  }

  private atIdent(offset = 0): boolean {
    return this.peek(offset).kind === 'ident';
  }

  private advance(): Token {
    const cur = this.peek();
    if (!this.atEof()) {
      this.pos += 1;
    }
    return cur;
  }

  private errorAt(code: DiagnosticCode, span: Span, message: string, hint?: string): void {
    this.diagnostics.push(
      makeDiagnostic(code, this.file, span, message, {
        ...(this.areaName !== undefined ? { area: this.areaName } : {}),
        ...(hint !== undefined ? { hint } : {}),
      }),
    );
  }

  private backfillAreaOnDiagnostics(area: string): void {
    for (let i = 0; i < this.diagnostics.length; i++) {
      const d = this.diagnostics[i]!;
      if (d.area === undefined) {
        this.diagnostics[i] = { ...d, area };
      }
    }
  }

  private matchKw(kw: string): boolean {
    if (this.atKw(kw)) {
      this.advance();
      return true;
    }
    return false;
  }

  private matchPunct(p: string): boolean {
    if (this.atPunct(p)) {
      this.advance();
      return true;
    }
    return false;
  }

  private expectKw(kw: string): Token {
    if (this.atKw(kw)) {
      return this.advance();
    }
    const tok = this.peek();
    this.errorAt('E101', tok.span, `Expected keyword "${kw}", got ${this.describeToken(tok)}.`);
    return tok;
  }

  private expectPunct(p: string): Token {
    if (this.atPunct(p)) {
      return this.advance();
    }
    const tok = this.peek();
    this.errorAt('E101', tok.span, `Expected "${p}", got ${this.describeToken(tok)}.`);
    return tok;
  }

  private describeToken(tok: Token): string {
    if (tok.kind === 'eof') return 'end of file';
    if (tok.kind === 'string') return `string ${tok.text}`;
    return `"${tok.text}"`;
  }

  private expectIdent(caseCheck?: 'snake' | 'pascal' | 'none', context?: string): IdentNode {
    const tok = this.peek();
    if (tok.kind === 'ident') {
      this.advance();
      const node: IdentNode = { name: tok.text, span: tok.span };
      this.checkCase(node, caseCheck, context);
      return node;
    }
    if (tok.kind === 'kw') {
      this.advance();
      this.errorAt(
        'E104',
        tok.span,
        `Reserved keyword "${tok.text}" cannot be used as an identifier${context ? ` (${context})` : ''}.`,
      );
      return { name: tok.text, span: tok.span };
    }
    this.errorAt(
      'E101',
      tok.span,
      `Expected identifier${context ? ` (${context})` : ''}, got ${this.describeToken(tok)}.`,
    );
    return { name: '__error__', span: tok.span };
  }

  private expectFieldName(enforceSnake = false): IdentNode {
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

  private checkCase(
    node: IdentNode,
    mode: 'snake' | 'pascal' | 'none' | undefined,
    context?: string,
  ): void {
    if (node.name === '__error__' || mode === undefined || mode === 'none') return;
    if (mode === 'pascal' && !isPascalCase(node.name)) {
      this.errorAt('E108', node.span, `${context ?? 'Type name'} "${node.name}" must be PascalCase.`);
    } else if (mode === 'snake' && !isSnakeCase(node.name)) {
      this.errorAt('E108', node.span, `${context ?? 'Identifier'} "${node.name}" must be snake_case.`);
    }
  }

  private expectString(): StringNode {
    const tok = this.peek();
    if (tok.kind === 'string') {
      this.advance();
      return { value: tok.value ?? '', span: tok.span };
    }
    this.errorAt('E101', tok.span, `Expected string literal, got ${this.describeToken(tok)}.`);
    return { value: '', span: tok.span };
  }

  private splitClosingAngleIfNeeded(): void {
    const tok = this.peek();
    if (tok.kind === 'punct' && (tok.text === '>=' || tok.text === '>>')) {
      const mid: Position = {
        line: tok.span.start.line,
        col: tok.span.start.col + 1,
        offset: tok.span.start.offset + 1,
      };
      const closeTok: Token = {
        kind: 'punct',
        text: '>',
        span: makeSpan(tok.span.start, mid),
      };
      const restTok: Token = {
        kind: 'punct',
        text: tok.text.slice(1),
        span: makeSpan(mid, tok.span.end),
      };
      this.tokens.splice(this.pos, 1, closeTok, restTok);
    }
  }

  private expectInt(): IntNode {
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

  private expectBecause(): {
    readonly because: StringNode;
    readonly decisions?: readonly StringNode[];
    readonly endPos: Position;
  } {
    this.expectKw('because');
    const because = this.expectString();
    if (!this.matchPunct('[')) {
      return { because, endPos: because.span.end };
    }
    const openStart = this.prev().span.start;
    const decisions = this.parseDelimited(']', () => this.expectString(), {
      trailingComma: true,
      allowEmpty: true,
    });
    const closeTok = this.expectPunct(']');
    if (decisions.length === 0) {
      this.errorAt(
        'E217',
        makeSpan(openStart, closeTok.span.end),
        'Decision provenance list after "because" cannot be empty.',
      );
    }
    return { because, decisions, endPos: closeTok.span.end };
  }

  /**
   * Parses comma-delimited items up to `closePunct` with guaranteed token progress
   * on malformed input so loops can never spin forever.
   */
  private parseDelimited<T>(
    closePunct: string,
    parseItem: () => T,
    options?: {
      readonly trailingComma?: boolean;
      readonly allowEmpty?: boolean;
      readonly emptyMessage?: string;
    },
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
          this.errorAt(
            'E101',
            tok.span,
            `Expected "," or "${closePunct}", got ${this.describeToken(tok)}.`,
          );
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

  private parseLeftAssoc(
    parseOperand: () => Expr,
    matchOp: () => BinaryOp | undefined,
  ): Expr {
    let left = parseOperand();
    while (true) {
      const op = matchOp();
      if (op === undefined) break;
      const right = parseOperand();
      left = {
        kind: 'binary',
        op,
        left,
        right,
        span: makeSpan(left.span.start, right.span.end),
      };
    }
    return left;
  }

  private synchronizeTopLevel(): void {
    while (!this.atEof()) {
      const tok = this.peek();
      if (tok.kind === 'kw' && (DECL_START_KEYWORDS.has(tok.text) || tok.text === 'use')) {
        return;
      }
      this.advance();
    }
  }

  parseSpecFile(checkFileName: boolean): SpecFile | null {
    const startPos = this.peek().span.start;

    const version = this.parseVersionHeader();
    if (version === null) {
      return null;
    }

    if (!this.atKw('area')) {
      const tok = this.peek();
      this.errorAt('E101', tok.span, `Expected "area" header, got ${this.describeToken(tok)}.`);
      return null;
    }

    const area = this.parseAreaHeader(checkFileName);
    const uses: UseDecl[] = [];
    while (this.atKw('use')) {
      uses.push(this.parseUseDecl());
    }

    const decls: Decl[] = [];
    while (!this.atEof()) {
      const prevPos = this.pos;
      const decl = this.parseDecl();
      if (decl !== null) {
        decls.push(decl);
      } else {
        this.synchronizeTopLevel();
        if (this.pos === prevPos && !this.atEof()) {
          this.advance();
        }
      }
    }

    const endPos = this.prev().span.end;
    return {
      kind: 'SpecFile',
      version,
      area,
      uses,
      decls,
      comments: this.comments,
      span: makeSpan(startPos, endPos),
    };
  }

  private parseVersionHeader(): SpecFile['version'] | null {
    const start = this.peek().span.start;
    if (!this.atKw('canon')) {
      const tok = this.peek();
      this.errorAt(
        'E103',
        tok.span,
        `Expected version header "canon 0.5", got ${this.describeToken(tok)}.`,
      );
      if (tok.kind === 'ident' && tok.text === 'spec' && this.peek(1).kind === 'int') {
        this.advance();
      } else {
        return null;
      }
    } else {
      this.advance();
    }
    const major = this.expectInt();
    this.expectPunct('.');
    const minor = this.expectInt();
    const span = makeSpan(start, minor.span.end);
    if (major.raw !== '0' || minor.raw !== '5') {
      this.errorAt(
        'E103',
        span,
        `Unsupported spec version ${major.raw}.${minor.raw}; expected canon 0.5.`,
      );
    }
    return { major: major.value, minor: minor.value, span };
  }

  private parseAreaHeader(checkFileName: boolean): AreaHeader {
    const startTok = this.expectKw('area');
    const name = this.expectIdent('snake', 'Area name');
    this.areaName = name.name;
    this.backfillAreaOnDiagnostics(name.name);

    if (checkFileName && name.name !== '__error__') {
      const stem = fileStem(this.file);
      if (stem !== name.name) {
        this.errorAt(
          'E105',
          name.span,
          `Area name "${name.name}" does not match filename stem "${stem}".`,
          `Rename file to "${name.name}.canon" or rename the area to "${stem}".`,
        );
      }
    }

    const clauses: AreaClause[] = [];
    while (
      this.atKw('owns') ||
      this.atKw('guarded') ||
      this.atKw('imports') ||
      this.atKw('binds')
    ) {
      clauses.push(this.parseAreaClause());
    }

    const end = clauses.length > 0 ? clauses[clauses.length - 1]!.span.end : name.span.end;
    return {
      kind: 'AreaHeader',
      name,
      clauses,
      span: makeSpan(startTok.span.start, end),
    };
  }

  private parseAreaClause(): AreaClause {
    const start = this.peek().span.start;
    if (this.matchKw('owns')) {
      if (this.matchKw('code')) {
        const paths = this.parseStringList();
        return { kind: 'owns_code', paths, span: makeSpan(start, this.prev().span.end) };
      }
      if (this.matchKw('enum')) {
        const enums = this.parseIdentList('pascal', 'Owned enum');
        return { kind: 'owns_enum', enums, span: makeSpan(start, this.prev().span.end) };
      }
      const tok = this.peek();
      this.errorAt(
        'E101',
        tok.span,
        `Expected "code" or "enum" after "owns", got ${this.describeToken(tok)}.`,
      );
      return { kind: 'owns_code', paths: [], span: makeSpan(start, tok.span.end) };
    }

    if (this.matchKw('guarded')) {
      const paths = this.parseStringList();
      return { kind: 'guarded', paths, span: makeSpan(start, this.prev().span.end) };
    }

    if (this.matchKw('imports')) {
      if (this.matchKw('only')) {
        const areas = this.parseIdentList('snake', 'Imported area');
        return { kind: 'imports_only', areas, span: makeSpan(start, this.prev().span.end) };
      }
      if (this.matchKw('code')) {
        const areas = this.parseIdentList('snake', 'Imported code area');
        return { kind: 'imports_code', areas, span: makeSpan(start, this.prev().span.end) };
      }
      const tok = this.peek();
      this.errorAt(
        'E101',
        tok.span,
        `Expected "only" or "code" after "imports", got ${this.describeToken(tok)}.`,
      );
      return { kind: 'imports_only', areas: [], span: makeSpan(start, tok.span.end) };
    }

    this.expectKw('binds');
    if (this.matchKw('schema')) {
      const target = this.parseTypeRef('pascal');
      this.expectPunct('=');
      const endpoint = this.parseEndpoint();
      const codecOpts = this.atKw('with') ? this.parseCodecOpts() : undefined;
      return {
        kind: 'binds_schema',
        target,
        endpoint,
        ...(codecOpts !== undefined ? { codecOpts } : {}),
        span: makeSpan(start, this.prev().span.end),
      };
    }
    if (this.matchKw('fn')) {
      const name = this.expectIdent('snake', 'Bound function');
      const sig = this.atPunct('(') ? this.parseFnSig() : undefined;
      this.expectPunct('=');
      const endpoint = this.parseEndpoint();
      const codecOpts = this.atKw('with') ? this.parseCodecOpts() : undefined;
      return {
        kind: 'binds_fn',
        name,
        ...(sig !== undefined ? { sig } : {}),
        endpoint,
        ...(codecOpts !== undefined ? { codecOpts } : {}),
        span: makeSpan(start, this.prev().span.end),
      };
    }
    if (this.matchKw('adapter')) {
      const name = this.expectIdent('snake', 'Bound adapter');
      this.expectPunct('=');
      const endpoint = this.parseEndpoint();
      return {
        kind: 'binds_adapter',
        name,
        endpoint,
        span: makeSpan(start, this.prev().span.end),
      };
    }

    const tok = this.peek();
    this.errorAt(
      'E101',
      tok.span,
      `Expected "schema", "fn", or "adapter" after "binds", got ${this.describeToken(tok)}.`,
    );
    return {
      kind: 'binds_adapter',
      name: { name: '__error__', span: tok.span },
      endpoint: { module: { value: '', span: tok.span }, exportName: { name: '', span: tok.span }, span: tok.span },
      span: makeSpan(start, tok.span.end),
    };
  }

  private parseFnSig(): FnSig {
    const start = this.expectPunct('(').span.start;
    const params = this.atPunct(')') ? [] : this.parseParamList();
    this.expectPunct(')');
    this.expectPunct('->');
    const returnType = this.parseTypeExpr();
    return { params, returnType, span: makeSpan(start, returnType.span.end) };
  }

  private parseEndpoint(): Endpoint {
    const mod = this.expectString();
    this.expectPunct('::');
    const exportName = this.expectIdent('none', 'TypeScript export name');
    return {
      module: mod,
      exportName,
      span: makeSpan(mod.span.start, exportName.span.end),
    };
  }

  private parseCodecOpts(): CodecOpts {
    const start = this.expectKw('with').span.start;
    this.expectPunct('{');
    const fields = this.parseDelimited('}', () => this.parseFieldInit(), {
      trailingComma: true,
      allowEmpty: false,
      emptyMessage: 'Codec options "with { ... }" cannot be empty.',
    });
    const end = this.expectPunct('}').span.end;
    return { fields, span: makeSpan(start, end) };
  }

  private parseStringList(): readonly StringNode[] {
    const out: StringNode[] = [];
    out.push(this.expectString());
    while (this.matchPunct(',')) {
      out.push(this.expectString());
    }
    return out;
  }

  private parseIdentList(caseCheck: 'snake' | 'pascal', ctx: string): readonly IdentNode[] {
    const out: IdentNode[] = [];
    out.push(this.expectIdent(caseCheck, ctx));
    while (this.matchPunct(',')) {
      out.push(this.expectIdent(caseCheck, ctx));
    }
    return out;
  }

  private parseUseDecl(): UseDecl {
    const start = this.expectKw('use').span.start;
    const area = this.expectIdent('snake', 'Area name');
    this.expectPunct('::');
    let symbols: IdentNode[] = [];
    let braced = false;
    if (this.matchPunct('{')) {
      braced = true;
      symbols = this.parseDelimited('}', () => this.expectIdent('none', 'Imported symbol'), {
        trailingComma: true,
        allowEmpty: false,
        emptyMessage: 'Braced "use" import list cannot be empty.',
      });
      this.expectPunct('}');
    } else {
      symbols.push(this.expectIdent('none', 'Imported symbol'));
    }
    return {
      kind: 'UseDecl',
      area,
      symbols,
      braced,
      span: makeSpan(start, this.prev().span.end),
    };
  }

  private parseDecl(): Decl | null {
    const tok = this.peek();
    if (tok.kind !== 'kw') {
      this.errorAt(
        'E101',
        tok.span,
        `Expected top-level declaration, got ${this.describeToken(tok)}.`,
      );
      this.advance();
      return null;
    }

    switch (tok.text) {
      case 'lattice':
        return this.parseLatticeDecl();
      case 'enum':
        return this.parseEnumDecl();
      case 'record':
        return this.parseRecordDecl();
      case 'type':
        return this.parseTypeDecl();
      case 'atom':
        return this.parseAtomDecl();
      case 'entity':
        return this.parseEntityDecl();
      case 'state':
        return this.parseStateDecl();
      case 'assume':
        return this.parseAssumeDecl();
      case 'invariant':
        return this.parseInvariantDecl();
      case 'rule':
        return this.parseRuleDecl();
      case 'grid':
        return this.parseGridDecl();
      case 'action':
        return this.parseActionDecl();
      case 'law':
        return this.parseLawDecl();
      case 'sweep':
        return this.parseSweepDecl();
      case 'example':
        return this.parseExampleDecl();
      default:
        this.errorAt('E101', tok.span, `Unexpected keyword "${tok.text}" at top level.`);
        this.advance();
        return null;
    }
  }

  private parseLatticeDecl(): LatticeDecl {
    const start = this.expectKw('lattice').span.start;
    const name = this.expectIdent('pascal', 'Lattice name');
    this.expectPunct('=');
    const rungs: IdentNode[] = [];
    rungs.push(this.expectIdent('snake', 'Lattice rung'));
    this.expectPunct('<');
    rungs.push(this.expectIdent('snake', 'Lattice rung'));
    while (this.matchPunct('<')) {
      rungs.push(this.expectIdent('snake', 'Lattice rung'));
    }
    return { kind: 'LatticeDecl', name, rungs, span: makeSpan(start, this.prev().span.end) };
  }

  private parseEnumDecl(): EnumDecl {
    const start = this.expectKw('enum').span.start;
    const name = this.expectIdent('pascal', 'Enum name');
    this.expectPunct('=');
    const variants: IdentNode[] = [];
    variants.push(this.expectIdent('snake', 'Enum variant'));
    while (this.matchPunct('|')) {
      variants.push(this.expectIdent('snake', 'Enum variant'));
    }
    const subDecls: EnumSubDecl[] = [];
    while (this.atKw('subset') || this.atKw('partition')) {
      if (this.matchKw('subset')) {
        const sStart = this.prev().span.start;
        const sName = this.expectIdent('pascal', 'Subset name');
        this.expectPunct('=');
        const members: IdentNode[] = [this.expectIdent('snake', 'Subset member')];
        while (this.matchPunct('|')) {
          members.push(this.expectIdent('snake', 'Subset member'));
        }
        subDecls.push({
          kind: 'subset',
          name: sName,
          members,
          span: makeSpan(sStart, this.prev().span.end),
        });
      } else {
        const pStart = this.expectKw('partition').span.start;
        const pName = this.expectIdent('pascal', 'Partition name');
        this.expectPunct('{');
        const arms = this.parseDelimited(
          '}',
          (): SubsetBind => {
            const armName = this.expectIdent('pascal', 'Partition arm subset');
            this.expectPunct('=');
            const members: IdentNode[] = [this.expectIdent('snake', 'Partition member')];
            while (this.matchPunct('|')) {
              members.push(this.expectIdent('snake', 'Partition member'));
            }
            return {
              name: armName,
              members,
              span: makeSpan(armName.span.start, this.prev().span.end),
            };
          },
          {
            trailingComma: true,
            allowEmpty: false,
            emptyMessage: 'Partition block requires at least one subset arm.',
          },
        );
        const pEnd = this.expectPunct('}').span.end;
        subDecls.push({
          kind: 'partition',
          name: pName,
          arms,
          span: makeSpan(pStart, pEnd),
        });
      }
    }
    return {
      kind: 'EnumDecl',
      name,
      variants,
      subDecls,
      span: makeSpan(start, this.prev().span.end),
    };
  }

  private parseRecordDecl(): RecordDecl {
    const start = this.expectKw('record').span.start;
    const name = this.expectIdent('pascal', 'Record name');
    this.expectPunct('{');
    const fields: FieldDecl[] = [];
    while (!this.atPunct('}') && !this.atEof()) {
      const before = this.pos;
      fields.push(this.parseFieldDecl());
      if (this.pos === before) {
        this.advance();
      }
    }
    const end = this.expectPunct('}').span.end;
    return { kind: 'RecordDecl', name, fields, span: makeSpan(start, end) };
  }

  private parseTypeDecl(): TypeDecl {
    const start = this.expectKw('type').span.start;
    const name = this.expectIdent('pascal', 'Type name');
    this.expectPunct('=');

    if (this.looksLikeTaggedUnion()) {
      const variants: VariantDecl[] = [];
      variants.push(this.parseVariantDecl());
      while (this.matchPunct('|')) {
        variants.push(this.parseVariantDecl());
      }
      return {
        kind: 'TypeDecl',
        name,
        def: { kind: 'union', variants },
        span: makeSpan(start, this.prev().span.end),
      };
    }

    const base = this.parseTypeExpr();
    let where: Expr | undefined;
    if (this.matchKw('where')) {
      where = this.parseExpr(true);
    }
    return {
      kind: 'TypeDecl',
      name,
      def: { kind: 'alias', base, ...(where !== undefined ? { where } : {}) },
      span: makeSpan(start, this.prev().span.end),
    };
  }

  private looksLikeTaggedUnion(): boolean {
    if (!this.atIdent()) return false;
    let offset = 1;
    if (this.atPunct('(', offset)) {
      let depth = 1;
      offset += 1;
      while (depth > 0) {
        const t = this.peek(offset);
        if (t.kind === 'eof') return false;
        if (t.kind === 'punct' && t.text === '(') depth += 1;
        else if (t.kind === 'punct' && t.text === ')') depth -= 1;
        offset += 1;
      }
    }
    return this.atPunct('|', offset);
  }

  private parseVariantDecl(): VariantDecl {
    const name = this.expectIdent('snake', 'Union variant constructor');
    let payload: TypeExpr[] = [];
    if (this.matchPunct('(')) {
      payload = this.parseDelimited(')', () => this.parseTypeExpr(), {
        trailingComma: false,
        allowEmpty: false,
        emptyMessage: 'Union variant parentheses cannot be empty.',
      });
      this.expectPunct(')');
    }
    return { name, payload, span: makeSpan(name.span.start, this.prev().span.end) };
  }

  private parseFieldDecl(): FieldDecl {
    const name = this.expectFieldName(true);
    this.expectPunct(':');
    const type = this.parseTypeExpr();
    this.matchPunct(',');
    return { name, type, span: makeSpan(name.span.start, type.span.end) };
  }

  private parseTypeRef(nameCase: 'pascal' | 'none' = 'pascal'): TypeRef {
    const first = this.expectIdent('none', 'Type reference');
    if (this.matchPunct('::')) {
      if (first.name !== '__error__' && !isSnakeCase(first.name)) {
        this.errorAt('E108', first.span, `Area qualifier "${first.name}" must be snake_case.`);
      }
      const second = this.expectIdent(nameCase, 'Type name');
      return {
        area: first,
        name: second,
        span: makeSpan(first.span.start, second.span.end),
      };
    }
    this.checkCase(first, nameCase, 'Type name');
    return { name: first, span: first.span };
  }

  private parseQualifiedName(): QualifiedName {
    const segs: IdentNode[] = [];
    segs.push(this.expectIdent('none', 'Qualified name'));
    if (this.matchPunct('::')) {
      segs.push(this.expectIdent('none', 'Qualified name segment'));
      if (this.matchPunct('::')) {
        segs.push(this.expectIdent('none', 'Qualified name segment'));
      }
    }
    return {
      segments: segs,
      span: makeSpan(segs[0]!.span.start, segs[segs.length - 1]!.span.end),
    };
  }

  private parseTypeExpr(): TypeExpr {
    const start = this.peek().span.start;
    if (this.matchPunct('{')) {
      const fields: FieldDecl[] = [];
      if (!this.atPunct('}')) {
        while (!this.atPunct('}') && !this.atEof()) {
          const before = this.pos;
          fields.push(this.parseFieldDecl());
          if (this.pos === before) {
            this.advance();
          }
        }
      } else {
        this.errorAt('E101', this.peek().span, 'Inline record type requires at least one field.');
      }
      this.expectPunct('}');
      const optional = this.matchPunct('?');
      return {
        kind: 'inline_record',
        fields,
        optional,
        span: makeSpan(start, this.prev().span.end),
      };
    }

    const ref = this.parseTypeRef('pascal');
    if (!this.atFieldColonAhead() && this.matchKw('in')) {
      this.expectPunct('{');
      const members = this.parseDelimited(
        '}',
        () => this.expectIdent('snake', 'Enum subset member'),
        {
          trailingComma: false,
          allowEmpty: false,
          emptyMessage: 'Inline enum subset requires at least one member.',
        },
      );
      this.expectPunct('}');
      if (this.matchPunct('?')) {
        this.errorAt(
          'E101',
          this.prev().span,
          'Inline subset types ("Enum in { ... }") cannot carry "?"; declare a named subset instead.',
        );
      }
      return {
        kind: 'inline_subset',
        enumRef: ref,
        members,
        optional: false,
        span: makeSpan(start, this.prev().span.end),
      };
    }

    let typeArgs: TypeExpr[] = [];
    if (this.matchPunct('<')) {
      typeArgs = this.parseDelimited('>', () => this.parseTypeExpr(), {
        trailingComma: false,
        allowEmpty: false,
        emptyMessage: 'Type argument list "<...>" cannot be empty.',
      });
      this.splitClosingAngleIfNeeded();
      this.expectPunct('>');
    }

    let bounds: readonly FieldInit[] | undefined;
    if (this.matchPunct('(')) {
      bounds = this.parseDelimited(')', () => this.parseFieldInit(), {
        trailingComma: true,
        allowEmpty: false,
        emptyMessage: 'Type bounds "(...)" cannot be empty.',
      });
      this.expectPunct(')');
    }

    const optional = this.matchPunct('?');
    return {
      kind: 'named',
      ref,
      typeArgs,
      ...(bounds !== undefined ? { bounds } : {}),
      optional,
      span: makeSpan(start, this.prev().span.end),
    };
  }

  private parseParamList(): readonly Param[] {
    const params: Param[] = [];
    params.push(this.parseParam());
    while (this.matchPunct(',')) {
      params.push(this.parseParam());
    }
    return params;
  }

  private parseParam(): Param {
    const name = this.expectIdent('snake', 'Parameter name');
    this.expectPunct(':');
    const type = this.parseTypeExpr();
    return { name, type, span: makeSpan(name.span.start, type.span.end) };
  }

  private parseRuleDecl(): RuleDecl {
    const start = this.expectKw('rule').span.start;
    const name = this.expectIdent('snake', 'Rule name');
    this.expectPunct('(');
    const params = this.atPunct(')') ? [] : this.parseParamList();
    this.expectPunct(')');
    this.expectPunct('->');
    const returnType = this.parseTypeExpr();

    let byPriority = false;
    if (this.matchKw('by')) {
      this.expectKw('priority');
      byPriority = true;
    }

    const becauseRes = this.expectBecause();

    if (this.matchPunct('=')) {
      const expr = this.parseExpr(true);
      return {
        kind: 'RuleDecl',
        name,
        params,
        returnType,
        byPriority,
        because: becauseRes.because,
        ...(becauseRes.decisions !== undefined ? { decisions: becauseRes.decisions } : {}),
        body: { kind: 'expr', expr },
        span: makeSpan(start, expr.span.end),
      };
    }

    this.expectPunct('{');
    const skips: SkipClause[] = [];
    while (this.atKw('skip')) {
      skips.push(this.parseSkipClause());
    }
    const whens: WhenClause[] = [];
    while (this.atKw('when')) {
      const wStart = this.advance().span.start;
      const cond = this.parseExpr(true);
      this.expectPunct('=>');
      const outcome = this.parseOutcome();
      whens.push({
        condition: cond,
        outcome,
        span: makeSpan(wStart, outcome.span.end),
      });
    }
    if (whens.length === 0) {
      this.errorAt('E101', this.peek().span, 'Rule block requires at least one "when" clause.');
    }
    let otherwise: Outcome | undefined;
    if (this.matchKw('otherwise')) {
      const oTok = this.prev();
      if (!byPriority) {
        this.errorAt(
          'E101',
          oTok.span,
          '"otherwise" is only allowed on rules declared with "by priority".',
        );
      }
      this.expectPunct('=>');
      otherwise = this.parseOutcome();
    }
    const end = this.expectPunct('}').span.end;
    return {
      kind: 'RuleDecl',
      name,
      params,
      returnType,
      byPriority,
      because: becauseRes.because,
      ...(becauseRes.decisions !== undefined ? { decisions: becauseRes.decisions } : {}),
      body: {
        kind: 'cases',
        skips,
        whens,
        ...(otherwise !== undefined ? { otherwise } : {}),
      },
      span: makeSpan(start, end),
    };
  }

  private parseSkipClause(): SkipClause {
    const start = this.expectKw('skip').span.start;
    this.expectKw('when');
    const condition = this.parseExpr(true);
    const becauseRes = this.expectBecause();
    return {
      condition,
      because: becauseRes.because,
      ...(becauseRes.decisions !== undefined ? { decisions: becauseRes.decisions } : {}),
      span: makeSpan(start, becauseRes.endPos),
    };
  }

  private parseGridDecl(): GridDecl {
    const start = this.expectKw('grid').span.start;
    const name = this.expectIdent('snake', 'Grid name');
    this.expectPunct('(');
    const params = this.atPunct(')') ? [] : this.parseParamList();
    this.expectPunct(')');
    if (params.length === 0) {
      this.errorAt('E106', name.span, 'Grid declaration requires at least one parameter.');
    }
    this.expectPunct('->');
    const returnType = this.parseTypeExpr();
    const becauseRes = this.expectBecause();
    this.expectPunct('{');

    const skips: SkipClause[] = [];
    while (this.atKw('skip')) {
      skips.push(this.parseSkipClause());
    }

    const headerStart = this.expectPunct('|').span.start;
    const headerParams: IdentNode[] = [];
    while (!this.atPunct('=>') && !this.atPunct('}') && !this.atEof()) {
      const before = this.pos;
      headerParams.push(this.expectIdent('snake', 'Grid header parameter'));
      this.expectPunct('|');
      if (this.pos === before) {
        this.advance();
      }
    }
    this.expectPunct('=>');
    const outcomeLabel = this.expectIdent('snake', 'Grid outcome label');
    const headerEnd = this.expectPunct('|').span.end;
    const headerSpan = makeSpan(headerStart, headerEnd);

    if (headerParams.length !== params.length) {
      this.errorAt(
        'E106',
        headerSpan,
        `Grid header has ${headerParams.length} parameter column(s), but grid declares ${params.length}.`,
      );
    } else {
      for (let i = 0; i < params.length; i++) {
        if (headerParams[i]!.name !== params[i]!.name.name) {
          this.errorAt(
            'E106',
            headerParams[i]!.span,
            `Grid header column ${i + 1} is "${headerParams[i]!.name}", expected "${params[i]!.name.name}".`,
          );
        }
      }
    }

    const rows: GridRow[] = [];
    while (this.atPunct('|')) {
      const rStart = this.advance().span.start;
      const patterns: Pattern[] = [];
      while (!this.atPunct('=>') && !this.atPunct('}') && !this.atEof()) {
        const before = this.pos;
        patterns.push(this.parsePattern(true));
        this.expectPunct('|');
        if (this.pos === before) {
          this.advance();
        }
      }
      this.expectPunct('=>');
      const outcome = this.parseOutcome();
      const rEnd = this.expectPunct('|').span.end;
      const rSpan = makeSpan(rStart, rEnd);
      if (patterns.length !== params.length) {
        this.errorAt(
          'E106',
          rSpan,
          `Grid row has ${patterns.length} pattern cell(s), expected ${params.length}.`,
        );
      }
      rows.push({ patterns, outcome, span: rSpan });
    }

    if (rows.length === 0) {
      this.errorAt('E101', this.peek().span, 'Grid requires at least one row.');
    }

    const end = this.expectPunct('}').span.end;
    return {
      kind: 'GridDecl',
      name,
      params,
      returnType,
      because: becauseRes.because,
      ...(becauseRes.decisions !== undefined ? { decisions: becauseRes.decisions } : {}),
      skips,
      headerParams,
      outcomeLabel,
      rows,
      span: makeSpan(start, end),
    };
  }

  private parsePattern(inGrid: boolean): Pattern {
    const first = this.parseSinglePattern(inGrid);
    if (!this.atPunct(',')) {
      return first;
    }
    const items: SinglePattern[] = [first];
    while (this.matchPunct(',')) {
      items.push(this.parseSinglePattern(inGrid));
    }
    return {
      kind: 'any_of',
      items,
      span: makeSpan(items[0]!.span.start, items[items.length - 1]!.span.end),
    };
  }

  private parseSinglePattern(inGrid: boolean): SinglePattern {
    const start = this.peek().span.start;
    if (this.matchPunct('_')) {
      return { kind: 'wildcard', span: this.prev().span };
    }
    if (this.matchKw('in')) {
      const subset = this.parseTypeRef('pascal');
      return { kind: 'in_subset', subset, span: makeSpan(start, subset.span.end) };
    }
    if (this.matchPunct('(')) {
      const inner = this.parsePattern(inGrid);
      const end = this.expectPunct(')').span.end;
      return { kind: 'paren', inner, span: makeSpan(start, end) };
    }
    return this.parsePatternAtom(inGrid);
  }

  private checkRecordTypeRefCase(typeRef: TypeRef): void {
    if (
      typeRef.area !== undefined &&
      typeRef.area.name !== '__error__' &&
      !isSnakeCase(typeRef.area.name)
    ) {
      this.errorAt('E108', typeRef.area.span, `Area qualifier "${typeRef.area.name}" must be snake_case.`);
    }
    this.checkCase(typeRef.name, 'pascal', 'Record type name');
  }

  private toRecordTypeRef(qname: QualifiedName, context: string): TypeRef {
    if (qname.segments.length > 2) {
      this.errorAt('E101', qname.span, `${context} type reference can have at most area::Type.`);
    }
    const typeRef: TypeRef =
      qname.segments.length >= 2
        ? {
            area: qname.segments[0]!,
            name: qname.segments[1]!,
            span: makeSpan(qname.segments[0]!.span.start, qname.segments[1]!.span.end),
          }
        : { name: qname.segments[0]!, span: qname.segments[0]!.span };
    this.checkRecordTypeRefCase(typeRef);
    return typeRef;
  }

  private checkVariantQualifiedCase(qname: QualifiedName): void {
    const segs = qname.segments;
    if (segs.length === 1) {
      this.checkCase(segs[0]!, 'snake', 'Variant pattern');
    } else if (segs.length === 2) {
      const first = segs[0]!;
      const second = segs[1]!;
      if (first.name !== '__error__' && !isPascalCase(first.name) && !isSnakeCase(first.name)) {
        this.errorAt(
          'E108',
          first.span,
          `Qualifier "${first.name}" must be PascalCase (enum) or snake_case (area).`,
        );
      }
      this.checkCase(second, 'snake', 'Variant name');
    } else if (segs.length >= 3) {
      this.checkCase(segs[0]!, 'snake', 'Area qualifier');
      this.checkCase(segs[1]!, 'pascal', 'Enum qualifier');
      this.checkCase(segs[2]!, 'snake', 'Variant name');
    }
  }

  private parsePatternAtom(inGrid: boolean): PatternAtom {
    const start = this.peek().span.start;
    if (this.matchKw('true')) {
      return { kind: 'bool', value: true, span: this.prev().span };
    }
    if (this.matchKw('false')) {
      return { kind: 'bool', value: false, span: this.prev().span };
    }
    if (this.matchKw('none')) {
      return { kind: 'none', span: this.prev().span };
    }
    if (this.matchKw('let')) {
      const name = this.expectIdent('snake', 'Pattern binder');
      let subset: TypeRef | undefined;
      if (this.matchKw('in')) {
        subset = this.parseTypeRef('pascal');
      }
      const span = makeSpan(start, this.prev().span.end);
      if (inGrid) {
        this.errorAt(
          'E107',
          span,
          `Pattern binder "let ${name.name}" is not allowed inside a grid row.`,
        );
      }
      return {
        kind: 'binder',
        name,
        ...(subset !== undefined ? { subset } : {}),
        span,
      };
    }
    if (this.matchKw('some')) {
      this.expectPunct('(');
      const inner = this.parsePattern(inGrid);
      const end = this.expectPunct(')').span.end;
      return { kind: 'some', inner, span: makeSpan(start, end) };
    }
    if (this.matchKw('ok')) {
      this.expectPunct('(');
      const inner = this.parsePattern(inGrid);
      const end = this.expectPunct(')').span.end;
      return { kind: 'ok', inner, span: makeSpan(start, end) };
    }
    if (this.matchKw('err')) {
      this.expectPunct('(');
      const inner = this.parsePattern(inGrid);
      const end = this.expectPunct(')').span.end;
      return { kind: 'err', inner, span: makeSpan(start, end) };
    }
    if (this.matchPunct('{')) {
      const items = this.parseDelimited('}', () => this.expectIdent('snake', 'Set pattern member'), {
        trailingComma: false,
        allowEmpty: true,
      });
      const end = this.expectPunct('}').span.end;
      return { kind: 'set', items, span: makeSpan(start, end) };
    }

    const qname = this.parseQualifiedName();
    if (this.matchPunct('{')) {
      const typeRef = this.toRecordTypeRef(qname, 'Record pattern');

      const fields = this.parseDelimited(
        '}',
        (): FieldPat => {
          const fName = this.expectFieldName(true);
          this.expectPunct(':');
          const pattern = this.parseSinglePattern(inGrid);
          return {
            name: fName,
            pattern,
            span: makeSpan(fName.span.start, pattern.span.end),
          };
        },
        { trailingComma: true, allowEmpty: true },
      );
      const end = this.expectPunct('}').span.end;
      return { kind: 'record', typeRef, fields, span: makeSpan(start, end) };
    }

    this.checkVariantQualifiedCase(qname);
    if (this.matchPunct('(')) {
      const args = this.parseDelimited(')', () => this.parseSinglePattern(inGrid), {
        trailingComma: false,
        allowEmpty: false,
        emptyMessage: 'Variant pattern parentheses cannot be empty.',
      });
      const end = this.expectPunct(')').span.end;
      return { kind: 'variant', name: qname, args, span: makeSpan(start, end) };
    }

    return { kind: 'variant', name: qname, args: [], span: qname.span };
  }

  private parseOutcome(): Outcome {
    if (this.matchPunct('?')) {
      const start = this.prev().span.start;
      let question: StringNode | undefined;
      if (this.matchPunct('(')) {
        question = this.expectString();
        this.expectPunct(')');
      }
      return {
        kind: 'hole',
        ...(question !== undefined ? { question } : {}),
        span: makeSpan(start, this.prev().span.end),
      };
    }
    const expr = this.parseExpr(true);
    return { kind: 'expr', expr, span: expr.span };
  }

  private parseAtomDecl(): AtomDecl {
    const start = this.expectKw('atom').span.start;
    const name = this.expectIdent('pascal', 'Atom name');
    let bound: IntNode | undefined;
    if (this.matchKw('bound')) {
      bound = this.expectInt();
    }
    const fields: FieldDecl[] = [];
    let hasBraces = false;
    if (this.matchPunct('{')) {
      hasBraces = true;
      while (!this.atPunct('}') && !this.atEof()) {
        const before = this.pos;
        fields.push(this.parseFieldDecl());
        if (this.pos === before) {
          this.advance();
        }
      }
      this.expectPunct('}');
    }
    return {
      kind: 'AtomDecl',
      name,
      ...(bound !== undefined ? { bound } : {}),
      fields,
      hasBraces,
      span: makeSpan(start, this.prev().span.end),
    };
  }

  private parseEntityDecl(): EntityDecl {
    const start = this.expectKw('entity').span.start;
    const name = this.expectIdent('pascal', 'Entity name');
    let bound: IntNode | undefined;
    if (this.matchKw('bound')) {
      bound = this.expectInt();
    }
    this.expectPunct('{');
    const fields: EntityField[] = [];
    while (!this.atPunct('}') && !this.atEof()) {
      const before = this.pos;
      const fStart = this.peek().span.start;
      let mutability: 'static' | 'var' = 'static';
      let explicitMutability = false;
      if (!this.atFieldColonAhead() && this.matchKw('static')) {
        mutability = 'static';
        explicitMutability = true;
      } else if (!this.atFieldColonAhead() && this.matchKw('var')) {
        mutability = 'var';
        explicitMutability = true;
      }
      const fName = this.expectFieldName(true);
      this.expectPunct(':');
      const fType = this.parseTypeExpr();
      this.matchPunct(',');
      fields.push({
        mutability,
        explicitMutability,
        name: fName,
        type: fType,
        span: makeSpan(fStart, fType.span.end),
      });
      if (this.pos === before) {
        this.advance();
      }
    }
    const end = this.expectPunct('}').span.end;
    return {
      kind: 'EntityDecl',
      name,
      ...(bound !== undefined ? { bound } : {}),
      fields,
      span: makeSpan(start, end),
    };
  }

  private parseStateDecl(): StateDecl {
    const start = this.expectKw('state').span.start;
    this.expectPunct('{');
    const fields: StateField[] = [];
    if (!this.atPunct('}')) {
      while (!this.atPunct('}') && !this.atEof()) {
        const before = this.pos;
        const fName = this.expectFieldName(true);
        this.expectPunct(':');
        const type = this.parseTypeExpr();
        this.expectPunct('=');
        const init = this.parseExpr(true);
        this.matchPunct(',');
        fields.push({
          name: fName,
          type,
          init,
          span: makeSpan(fName.span.start, init.span.end),
        });
        if (this.pos === before) {
          this.advance();
        }
      }
    } else {
      this.errorAt('E101', this.peek().span, 'State block requires at least one field.');
    }
    const end = this.expectPunct('}').span.end;
    return { kind: 'StateDecl', fields, span: makeSpan(start, end) };
  }

  private parseAssumeDecl(): AssumeDecl {
    const start = this.expectKw('assume').span.start;
    const name = this.expectIdent('snake', 'Assume name');
    const becauseRes = this.expectBecause();
    this.expectPunct('{');
    const expr = this.parseExpr(true);
    const end = this.expectPunct('}').span.end;
    return {
      kind: 'AssumeDecl',
      name,
      because: becauseRes.because,
      ...(becauseRes.decisions !== undefined ? { decisions: becauseRes.decisions } : {}),
      expr,
      span: makeSpan(start, end),
    };
  }

  private parseInvariantDecl(): InvariantDecl {
    const start = this.expectKw('invariant').span.start;
    const name = this.expectIdent('snake', 'Invariant name');
    let inductive = false;
    if (this.matchPunct('[')) {
      this.expectKw('inductive');
      this.expectPunct(']');
      inductive = true;
    }
    const becauseRes = this.expectBecause();
    this.expectPunct('{');
    const expr = this.parseExpr(true);
    const end = this.expectPunct('}').span.end;
    return {
      kind: 'InvariantDecl',
      name,
      inductive,
      because: becauseRes.because,
      ...(becauseRes.decisions !== undefined ? { decisions: becauseRes.decisions } : {}),
      expr,
      span: makeSpan(start, end),
    };
  }

  private parseActionDecl(): ActionDecl {
    const start = this.expectKw('action').span.start;
    const name = this.expectIdent('snake', 'Action name');
    this.expectPunct('(');
    const params = this.atPunct(')') ? [] : this.parseParamList();
    this.expectPunct(')');
    let returnType: TypeExpr | undefined;
    if (this.matchPunct('->')) {
      returnType = this.parseTypeExpr();
    }
    let errorType: TypeExpr | undefined;
    if (this.matchPunct('!')) {
      errorType = this.parseTypeExpr();
    }
    const becauseRes = this.expectBecause();
    this.expectPunct('{');

    const requires: Expr[] = [];
    const lets: ActionLetStmt[] = [];
    const refuses: RefuseClause[] = [];
    const effects: EffectStmt[] = [];
    let returnExpr: Expr | undefined;

    let stage = 0; // 0: requires, 1: let, 2: refuse, 3: effect, 4: done
    while (!this.atPunct('}') && !this.atEof()) {
      const before = this.pos;
      if (this.matchKw('requires')) {
        if (stage > 0) {
          this.errorAt(
            'E101',
            this.prev().span,
            '"requires" clauses must precede let, refuse, effect, and return statements.',
          );
        }
        requires.push(this.parseExpr(true));
      } else if (this.matchKw('let')) {
        if (stage > 1) {
          this.errorAt(
            'E101',
            this.prev().span,
            '"let" bindings must precede refuse, effect, and return statements.',
          );
        }
        stage = Math.max(stage, 1);
        const lStart = this.prev().span.start;
        const lName = this.expectIdent('snake', 'Local binding');
        let lType: TypeExpr | undefined;
        if (this.matchPunct(':')) {
          lType = this.parseTypeExpr();
        }
        this.expectPunct('=');
        const value = this.atKw('create') ? this.parseCreateExpr() : this.parseExpr(true);
        lets.push({
          name: lName,
          ...(lType !== undefined ? { type: lType } : {}),
          value,
          span: makeSpan(lStart, value.span.end),
        });
      } else if (this.matchKw('refuse')) {
        if (stage > 2) {
          this.errorAt(
            'E101',
            this.prev().span,
            '"refuse" clauses must precede effect and return statements.',
          );
        }
        stage = Math.max(stage, 2);
        const rStart = this.prev().span.start;
        this.expectKw('when');
        const condition = this.parseExpr(true);
        this.expectPunct('=>');
        const errorExpr = this.parseExpr(true);
        refuses.push({ condition, errorExpr, span: makeSpan(rStart, errorExpr.span.end) });
      } else if (this.matchKw('return')) {
        if (stage >= 4) {
          this.errorAt(
            'E101',
            this.prev().span,
            'An action may have at most one "return" statement at the end.',
          );
        }
        stage = 4;
        returnExpr = this.parseExpr(true);
      } else {
        if (stage >= 4) {
          this.errorAt('E101', this.peek().span, 'Statements cannot follow "return" in an action.');
        }
        stage = Math.max(stage, 3);
        const eff = this.parseEffectStmt();
        if (eff !== null) {
          effects.push(eff);
        }
      }
      if (this.pos === before && !this.atEof()) {
        this.advance();
      }
    }

    const end = this.expectPunct('}').span.end;
    return {
      kind: 'ActionDecl',
      name,
      params,
      ...(returnType !== undefined ? { returnType } : {}),
      ...(errorType !== undefined ? { errorType } : {}),
      because: becauseRes.because,
      ...(becauseRes.decisions !== undefined ? { decisions: becauseRes.decisions } : {}),
      requires,
      lets,
      refuses,
      effects,
      ...(returnExpr !== undefined ? { returnExpr } : {}),
      span: makeSpan(start, end),
    };
  }

  private parseCreateExpr(): CreateExpr {
    const start = this.expectKw('create').span.start;
    const entityName = this.expectIdent('pascal', 'Created entity');
    this.expectPunct('{');
    const fields = this.atPunct('}') ? [] : this.parseFieldInitList();
    const end = this.expectPunct('}').span.end;
    return { kind: 'CreateExpr', entityName, fields, span: makeSpan(start, end) };
  }

  private parseEffectBlock(): readonly EffectStmt[] {
    this.expectPunct('{');
    const stmts: EffectStmt[] = [];
    while (!this.atPunct('}') && !this.atEof()) {
      const before = this.pos;
      const eff = this.parseEffectStmt();
      if (eff !== null) {
        stmts.push(eff);
      }
      if (this.pos === before && !this.atEof()) {
        this.advance();
      }
    }
    this.expectPunct('}');
    return stmts;
  }

  private parseEffectStmt(): EffectStmt | null {
    if (this.matchKw('destroy')) {
      const start = this.prev().span.start;
      const target = this.expectIdent('snake', 'Destroyed entity');
      return { kind: 'destroy', target, span: makeSpan(start, target.span.end) };
    }
    if (this.matchKw('if')) {
      const start = this.prev().span.start;
      const condition = this.parseExpr(false);
      const thenEffects = this.parseEffectBlock();
      const thenEndOffset = this.prev().span.start.offset;
      let elseEffects: readonly EffectStmt[] | undefined;
      if (this.matchKw('else')) {
        elseEffects = this.parseEffectBlock();
      }
      return {
        kind: 'if',
        condition,
        thenEffects,
        thenEndOffset,
        ...(elseEffects !== undefined ? { elseEffects } : {}),
        span: makeSpan(start, this.prev().span.end),
      };
    }
    if (this.matchKw('for')) {
      const start = this.prev().span.start;
      this.expectKw('each');
      const item = this.expectIdent('snake', 'Loop variable');
      this.expectPunct(':');
      const entityRef = this.parseTypeRef('pascal');
      let where: Expr | undefined;
      if (this.matchKw('where')) {
        where = this.parseExpr(false);
      }
      const effects = this.parseEffectBlock();
      return {
        kind: 'for_each',
        item,
        entityRef,
        ...(where !== undefined ? { where } : {}),
        effects,
        span: makeSpan(start, this.prev().span.end),
      };
    }

    if (this.atKw('state') || this.atIdent()) {
      const start = this.peek().span.start;
      const root: IdentNode | 'state' = this.matchKw('state')
        ? 'state'
        : this.expectIdent('snake', 'Mutation target');
      this.expectPunct('.');
      const field = this.expectFieldName(true);
      this.expectPunct(':=');
      const value = this.parseExpr(true);
      return {
        kind: 'assign',
        target: { root, field, span: makeSpan(start, field.span.end) },
        value,
        span: makeSpan(start, value.span.end),
      };
    }

    const tok = this.peek();
    this.errorAt('E101', tok.span, `Expected action statement, got ${this.describeToken(tok)}.`);
    return null;
  }

  private parseLawDecl(): LawDecl {
    const start = this.expectKw('law').span.start;
    const name = this.expectIdent('snake', 'Law name');
    this.expectPunct('[');

    let mode: 'pure' | 'any' | 'reachable' = 'pure';
    const modeTok = this.peek();
    if (this.matchKw('pure')) mode = 'pure';
    else if (this.matchKw('any')) mode = 'any';
    else if (this.matchKw('reachable')) mode = 'reachable';
    else {
      this.errorAt(
        'E101',
        modeTok.span,
        `Expected law mode ("pure", "any", or "reachable"), got ${this.describeToken(modeTok)}.`,
      );
      this.advance();
    }

    let inductive = false;
    let seenInductive = false;
    let steps: { min: IntNode; max?: IntNode } | undefined;
    let seenSteps = false;
    while (this.matchPunct(',')) {
      if (this.matchKw('inductive')) {
        if (seenInductive) {
          this.errorAt('E101', this.prev().span, 'Duplicate "inductive" modifier in law declaration.');
        }
        seenInductive = true;
        inductive = true;
      } else if (this.matchKw('steps')) {
        const stepsTok = this.prev();
        if (seenSteps) {
          this.errorAt('E101', stepsTok.span, 'Duplicate "steps" modifier in law declaration.');
        }
        seenSteps = true;
        const min = this.expectInt();
        let max: IntNode | undefined;
        if (this.matchPunct('..')) {
          max = this.expectInt();
        }
        steps = max !== undefined ? { min, max } : { min };
      } else {
        const tok = this.peek();
        this.errorAt(
          'E101',
          tok.span,
          `Expected "inductive" or "steps", got ${this.describeToken(tok)}.`,
        );
        this.advance();
      }
    }

    const adapters: IdentNode[] = [];
    if (this.matchKw('on')) {
      adapters.push(this.expectIdent('snake', 'Adapter name'));
      while (this.matchPunct(',')) {
        adapters.push(this.expectIdent('snake', 'Adapter name'));
      }
    }
    this.expectPunct(']');

    const becauseRes = this.expectBecause();
    this.expectPunct('{');

    const quantifiers: QuantItem[] = [];
    let where: Expr | undefined;
    if (this.matchKw('for')) {
      this.expectKw('any');
      quantifiers.push(this.parseQuantItem());
      while (this.matchPunct(',')) {
        quantifiers.push(this.parseQuantItem());
      }
      if (this.matchKw('where')) {
        where = this.parseExpr(true);
      }
      this.expectPunct(':');
    }

    const body = this.parseExpr(true);
    const end = this.expectPunct('}').span.end;
    return {
      kind: 'LawDecl',
      name,
      mode,
      inductive,
      ...(steps !== undefined ? { steps } : {}),
      adapters,
      because: becauseRes.because,
      ...(becauseRes.decisions !== undefined ? { decisions: becauseRes.decisions } : {}),
      quantifiers,
      ...(where !== undefined ? { where } : {}),
      body,
      span: makeSpan(start, end),
    };
  }

  private parseQuantItem(): QuantItem {
    const start = this.peek().span.start;
    if (this.matchKw('step')) {
      let action: IdentNode | undefined;
      let args: IdentNode[] | undefined;
      if (this.atIdent()) {
        action = this.expectIdent('snake', 'Action name');
        this.expectPunct('(');
        args = this.parseDelimited(')', () => this.expectIdent('snake', 'Step argument variable'), {
          trailingComma: false,
          allowEmpty: true,
        });
        this.expectPunct(')');
      }
      let resultVar: IdentNode | undefined;
      if (this.matchPunct('->')) {
        resultVar = this.expectIdent('snake', 'Step result variable');
      }
      return {
        kind: 'step',
        ...(action !== undefined ? { action } : {}),
        ...(args !== undefined ? { args } : {}),
        ...(resultVar !== undefined ? { resultVar } : {}),
        span: makeSpan(start, this.prev().span.end),
      };
    }

    const names: IdentNode[] = [];
    names.push(this.expectIdent('snake', 'Quantified variable'));
    while (this.matchPunct(',')) {
      names.push(this.expectIdent('snake', 'Quantified variable'));
    }
    this.expectPunct(':');
    let domain: Extract<QuantItem, { kind: 'vars' }>['domain'];
    if (this.matchKw('state')) {
      domain = { kind: 'state' };
    } else if (this.matchKw('permutation')) {
      this.expectPunct('(');
      const expr = this.parseExpr(true);
      this.expectPunct(')');
      domain = { kind: 'permutation', expr };
    } else {
      domain = { kind: 'type', type: this.parseTypeExpr() };
    }
    return {
      kind: 'vars',
      names,
      domain,
      span: makeSpan(start, this.prev().span.end),
    };
  }

  private parseSweepQualifiedName(ctx: string): QualifiedName {
    const qn = this.parseQualifiedName();
    for (const seg of qn.segments) {
      this.checkCase(seg, 'snake', ctx);
    }
    return qn;
  }

  private parseSweepDecl(): SweepDecl {
    const start = this.expectKw('sweep').span.start;
    const name = this.expectIdent('snake', 'Sweep name');
    this.expectKw('on');
    const target = this.parseSweepQualifiedName('Sweep target');
    const becauseRes = this.expectBecause();
    this.expectPunct('{');

    this.expectKw('seeds');
    this.expectPunct('[');
    const seeds = this.parseDelimited(']', () => this.expectString(), {
      trailingComma: true,
      allowEmpty: false,
      emptyMessage: 'Sweep "seeds" requires at least one string.',
    });
    this.expectPunct(']');

    this.expectKw('axes');
    this.expectPunct('[');
    const axes = this.parseDelimited(']', () => this.parseSweepQualifiedName('Sweep axis'), {
      trailingComma: true,
      allowEmpty: false,
      emptyMessage: 'Sweep "axes" requires at least one axis.',
    });
    this.expectPunct(']');

    const skips: SweepSkip[] = [];
    while (this.matchKw('skips')) {
      const skStart = this.prev().span.start;
      this.expectPunct('[');
      const skAxes = this.parseDelimited(']', () => this.parseSweepQualifiedName('Skipped axis'), {
        trailingComma: false,
        allowEmpty: false,
        emptyMessage: 'Sweep "skips" requires at least one axis.',
      });
      this.expectPunct(']');
      const skBecauseRes = this.expectBecause();
      skips.push({
        axes: skAxes,
        because: skBecauseRes.because,
        ...(skBecauseRes.decisions !== undefined ? { decisions: skBecauseRes.decisions } : {}),
        span: makeSpan(skStart, skBecauseRes.endPos),
      });
    }

    let mustStay: StringNode[] = [];
    if (this.matchKw('must_stay')) {
      this.expectPunct('[');
      mustStay = this.parseDelimited(']', () => this.expectString(), {
        trailingComma: true,
        allowEmpty: false,
        emptyMessage: 'Sweep "must_stay" requires at least one string.',
      });
      this.expectPunct(']');
    }

    this.expectKw('expect');
    this.expectPunct('(');
    const p1 = this.expectIdent('snake', 'Sweep expect parameter');
    this.expectPunct(',');
    const p2 = this.expectIdent('snake', 'Sweep expect parameter');
    this.expectPunct(',');
    const p3 = this.expectIdent('snake', 'Sweep expect parameter');
    this.expectPunct(')');
    this.expectPunct(':');
    const expectExpr = this.parseExpr(true);
    const end = this.expectPunct('}').span.end;

    return {
      kind: 'SweepDecl',
      name,
      target,
      because: becauseRes.because,
      ...(becauseRes.decisions !== undefined ? { decisions: becauseRes.decisions } : {}),
      seeds,
      axes,
      skips,
      mustStay,
      expectParams: [p1, p2, p3],
      expectExpr,
      span: makeSpan(start, end),
    };
  }

  private parseExampleDecl(): ExampleDecl {
    const start = this.expectKw('example').span.start;
    const name = this.expectString();
    const becauseRes = this.expectBecause();
    this.expectPunct('{');

    const givens: GivenStmt[] = [];
    const stmts: ExampleRunStmt[] = [];
    let seenRunStmt = false;

    while (!this.atPunct('}') && !this.atEof()) {
      const before = this.pos;
      if (this.matchKw('given')) {
        const gStart = this.prev().span.start;
        if (seenRunStmt) {
          this.errorAt(
            'E101',
            this.prev().span,
            'All "given" statements must appear before "let", "step", and "expect" statements.',
          );
        }
        const gName = this.expectIdent('snake', 'Given binding');
        if (this.matchPunct(':')) {
          const typeRef = this.parseTypeRef('pascal');
          let fields: readonly FieldInit[] | undefined;
          if (this.matchPunct('{')) {
            fields = this.atPunct('}') ? [] : this.parseFieldInitList();
            this.expectPunct('}');
          }
          givens.push({
            kind: 'typed',
            name: gName,
            typeRef,
            ...(fields !== undefined ? { fields } : {}),
            span: makeSpan(gStart, this.prev().span.end),
          });
        } else {
          this.expectPunct('=');
          const value = this.atKw('create') ? this.parseCreateExpr() : this.parseExpr(true);
          givens.push({
            kind: 'assigned',
            name: gName,
            value,
            span: makeSpan(gStart, value.span.end),
          });
        }
      } else if (this.matchKw('let')) {
        seenRunStmt = true;
        const lStart = this.prev().span.start;
        const lName = this.expectIdent('snake', 'Local binding');
        let lType: TypeExpr | undefined;
        if (this.matchPunct(':')) {
          lType = this.parseTypeExpr();
        }
        this.expectPunct('=');
        const value = this.parseExpr(true);
        stmts.push({
          kind: 'let',
          name: lName,
          ...(lType !== undefined ? { type: lType } : {}),
          value,
          span: makeSpan(lStart, value.span.end),
        });
      } else if (this.matchKw('step')) {
        seenRunStmt = true;
        const sStart = this.prev().span.start;
        let bind: StepBind | undefined;
        let action: IdentNode;

        if ((this.atKw('ok') || this.atKw('err')) && this.atPunct('(', 1)) {
          const isOk = this.advance().text === 'ok';
          this.expectPunct('(');
          const bName = this.expectIdent('snake', 'Step result binding');
          this.expectPunct(')');
          this.expectPunct('=');
          bind = { kind: isOk ? 'ok' : 'err', name: bName };
          action = this.expectIdent('snake', 'Step action');
        } else if (this.atIdent() && this.atPunct('=', 1)) {
          const bName = this.expectIdent('snake', 'Step result binding');
          this.expectPunct('=');
          bind = { kind: 'plain', name: bName };
          action = this.expectIdent('snake', 'Step action');
        } else {
          action = this.expectIdent('snake', 'Step action');
        }

        this.expectPunct('(');
        const args = this.atPunct(')') ? [] : this.parseArgList();
        const sEnd = this.expectPunct(')').span.end;
        stmts.push({
          kind: 'step',
          ...(bind !== undefined ? { bind } : {}),
          action,
          args,
          span: makeSpan(sStart, sEnd),
        });
      } else if (this.matchKw('expect')) {
        seenRunStmt = true;
        const eStart = this.prev().span.start;
        const expr = this.parseExpr(true);
        stmts.push({
          kind: 'expect',
          expr,
          span: makeSpan(eStart, expr.span.end),
        });
      } else {
        const tok = this.peek();
        this.errorAt(
          'E101',
          tok.span,
          `Expected example statement ("given", "let", "step", "expect"), got ${this.describeToken(tok)}.`,
        );
      }
      if (this.pos === before && !this.atEof()) {
        this.advance();
      }
    }

    if (stmts.length === 0) {
      this.errorAt(
        'E101',
        this.peek().span,
        'Example block requires at least one "let", "step", or "expect" statement.',
      );
    }

    const end = this.expectPunct('}').span.end;
    return {
      kind: 'ExampleDecl',
      name,
      because: becauseRes.because,
      ...(becauseRes.decisions !== undefined ? { decisions: becauseRes.decisions } : {}),
      givens,
      stmts,
      span: makeSpan(start, end),
    };
  }

  // --- Expressions ---

  private parseExpr(allowTrailingBrace: boolean): Expr {
    if (!allowTrailingBrace) {
      return this.parseImplies(false);
    }

    if (this.matchKw('let')) {
      const start = this.prev().span.start;
      const name = this.expectIdent('snake', 'Let variable');
      let type: TypeExpr | undefined;
      if (this.matchPunct(':')) {
        type = this.parseTypeExpr();
      }
      this.expectPunct('=');
      const value = this.parseExpr(true);
      this.expectPunct(';');
      const body = this.parseExpr(true);
      return {
        kind: 'let',
        name,
        ...(type !== undefined ? { type } : {}),
        value,
        body,
        span: makeSpan(start, body.span.end),
      };
    }

    if (this.matchKw('if')) {
      const start = this.prev().span.start;
      const cond = this.parseExpr(true);
      this.expectKw('then');
      const thenExpr = this.parseExpr(true);
      this.expectKw('else');
      const elseExpr = this.parseExpr(true);
      return {
        kind: 'if',
        cond,
        thenExpr,
        elseExpr,
        span: makeSpan(start, elseExpr.span.end),
      };
    }

    if (this.matchKw('match')) {
      const start = this.prev().span.start;
      let byPriority = false;
      if (this.matchKw('by')) {
        this.expectKw('priority');
        byPriority = true;
      }
      const scrutinee = this.parseExpr(false); // HeaderExpr
      this.expectPunct('{');
      const arms: MatchArm[] = [];
      while (this.matchPunct('|')) {
        const aStart = this.prev().span.start;
        const pattern = this.parsePattern(false);
        this.expectPunct('=>');
        const expr = this.parseExpr(true);
        arms.push({
          pattern,
          expr,
          span: makeSpan(aStart, expr.span.end),
        });
      }
      if (arms.length === 0) {
        this.errorAt(
          'E101',
          this.peek().span,
          'Match expression requires at least one "| pattern => expr" arm.',
        );
      }
      const end = this.expectPunct('}').span.end;
      return {
        kind: 'match',
        byPriority,
        scrutinee,
        arms,
        span: makeSpan(start, end),
      };
    }

    return this.parseImplies(true);
  }

  private atFieldColonAhead(offset = 1): boolean {
    const next = this.peek(offset);
    return next.kind === 'punct' && next.text === ':';
  }

  private parseImplies(allowBrace: boolean): Expr {
    const left = this.parseOr(allowBrace);
    if (!this.atFieldColonAhead() && this.matchKw('implies')) {
      const right = this.parseImplies(allowBrace);
      return {
        kind: 'binary',
        op: 'implies',
        left,
        right,
        span: makeSpan(left.span.start, right.span.end),
      };
    }
    return left;
  }

  private parseOr(allowBrace: boolean): Expr {
    return this.parseLeftAssoc(
      () => this.parseAnd(allowBrace),
      () => (!this.atFieldColonAhead() && this.matchKw('or') ? 'or' : undefined),
    );
  }

  private parseAnd(allowBrace: boolean): Expr {
    return this.parseLeftAssoc(
      () => this.parseLabeledNot(allowBrace),
      () => (!this.atFieldColonAhead() && this.matchKw('and') ? 'and' : undefined),
    );
  }

  private parseLabeledNot(allowBrace: boolean): Expr {
    if (this.matchPunct('@')) {
      const start = this.prev().span.start;
      const label = this.expectIdent('snake', 'Conjunct label');
      this.expectPunct(':');
      const expr = this.parseNot(allowBrace);
      return {
        kind: 'labeled',
        label,
        expr,
        span: makeSpan(start, expr.span.end),
      };
    }
    return this.parseNot(allowBrace);
  }

  private parseNot(allowBrace: boolean): Expr {
    if (this.matchKw('not')) {
      const start = this.prev().span.start;
      const operand = this.parseNot(allowBrace);
      return {
        kind: 'unary',
        op: 'not',
        operand,
        span: makeSpan(start, operand.span.end),
      };
    }
    return this.parseCmp(allowBrace);
  }

  private parseCmp(allowBrace: boolean): Expr {
    const left = this.parseSet(allowBrace);
    let op: BinaryOp | undefined;
    if (this.matchPunct('==')) op = '==';
    else if (this.matchPunct('!=')) op = '!=';
    else if (this.matchPunct('<')) op = '<';
    else if (this.matchPunct('<=')) op = '<=';
    else if (this.matchPunct('>')) op = '>';
    else if (this.matchPunct('>=')) op = '>=';
    else if (!this.atFieldColonAhead() && this.matchKw('in')) op = 'in';
    else if (this.atKw('not') && this.atKw('in', 1) && !this.atFieldColonAhead(2)) {
      this.advance();
      this.advance();
      op = 'not in';
    }

    if (op !== undefined) {
      const right = this.parseSet(allowBrace);
      return {
        kind: 'binary',
        op,
        left,
        right,
        span: makeSpan(left.span.start, right.span.end),
      };
    }
    return left;
  }

  private parseSet(allowBrace: boolean): Expr {
    return this.parseLeftAssoc(
      () => this.parseRange(allowBrace),
      () => {
        if ((this.atKw('union') || this.atKw('inter') || this.atKw('diff')) && !this.atFieldColonAhead()) {
          return this.advance().text as 'union' | 'inter' | 'diff';
        }
        return undefined;
      },
    );
  }

  private parseRange(allowBrace: boolean): Expr {
    const left = this.parseAdd(allowBrace);
    if (this.matchPunct('..')) {
      const right = this.parseAdd(allowBrace);
      return {
        kind: 'binary',
        op: '..',
        left,
        right,
        span: makeSpan(left.span.start, right.span.end),
      };
    }
    return left;
  }

  private parseAdd(allowBrace: boolean): Expr {
    return this.parseLeftAssoc(
      () => this.parseMul(allowBrace),
      () => {
        if (this.atPunct('+') || this.atPunct('-')) {
          return this.advance().text as '+' | '-';
        }
        return undefined;
      },
    );
  }

  private parseMul(allowBrace: boolean): Expr {
    return this.parseLeftAssoc(
      () => this.parseUnary(allowBrace),
      () => {
        if (this.atPunct('*') || ((this.atKw('div') || this.atKw('mod')) && !this.atFieldColonAhead())) {
          return this.advance().text as '*' | 'div' | 'mod';
        }
        return undefined;
      },
    );
  }

  private parseUnary(allowBrace: boolean): Expr {
    if (this.matchPunct('-')) {
      const start = this.prev().span.start;
      const operand = this.parseUnary(allowBrace);
      return {
        kind: 'unary',
        op: '-',
        operand,
        span: makeSpan(start, operand.span.end),
      };
    }
    return this.parsePostfix(allowBrace);
  }

  private parsePostfix(allowBrace: boolean): Expr {
    let expr = this.parsePrimary(allowBrace);
    while (true) {
      if (this.matchPunct('.')) {
        const field = this.expectFieldName(false);
        expr = {
          kind: 'field',
          target: expr,
          field,
          span: makeSpan(expr.span.start, field.span.end),
        };
      } else if (this.matchPunct('(')) {
        const args = this.atPunct(')') ? [] : this.parseArgList();
        const end = this.expectPunct(')').span.end;
        expr = {
          kind: 'call',
          callee: expr,
          args,
          span: makeSpan(expr.span.start, end),
        };
      } else if (allowBrace && !this.atFieldColonAhead() && this.matchKw('with')) {
        this.expectPunct('{');
        const fields = this.parseDelimited('}', () => this.parseFieldInit(), {
          trailingComma: true,
          allowEmpty: false,
          emptyMessage: 'Record update "with { ... }" cannot be empty.',
        });
        const end = this.expectPunct('}').span.end;
        expr = {
          kind: 'with',
          target: expr,
          fields,
          span: makeSpan(expr.span.start, end),
        };
      } else {
        break;
      }
    }
    return expr;
  }

  private parsePrimary(allowBrace: boolean): Expr {
    const tok = this.peek();

    if (tok.kind === 'int') {
      this.advance();
      return { kind: 'int', raw: tok.text, value: tok.value ?? tok.text, span: tok.span };
    }
    if (tok.kind === 'string') {
      this.advance();
      return { kind: 'string', value: tok.value ?? '', span: tok.span };
    }
    if (this.matchKw('true')) {
      return { kind: 'bool', value: true, span: tok.span };
    }
    if (this.matchKw('false')) {
      return { kind: 'bool', value: false, span: tok.span };
    }
    if (this.matchKw('unit')) {
      return { kind: 'unit', span: tok.span };
    }
    if (this.matchKw('none')) {
      return { kind: 'none', span: tok.span };
    }
    if (this.matchKw('self')) {
      return { kind: 'self', span: tok.span };
    }
    if (this.matchKw('unchanged_all')) {
      return { kind: 'unchanged_all', span: tok.span };
    }
    if (this.matchKw('state')) {
      this.expectPunct('.');
      const field = this.expectFieldName(false);
      return {
        kind: 'state_field',
        field,
        span: makeSpan(tok.span.start, field.span.end),
      };
    }

    if (tok.kind === 'kw' && tok.text === 'map_of') {
      this.advance();
      this.expectPunct('(');
      this.expectPunct('[');
      const entries = this.parseDelimited(']', () => this.parseMapEntry(), {
        trailingComma: true,
        allowEmpty: true,
      });
      this.expectPunct(']');
      const end = this.expectPunct(')').span.end;
      return { kind: 'map_of', entries, span: makeSpan(tok.span.start, end) };
    }

    if (tok.kind === 'kw' && BUILTIN_CALL_KEYWORDS.has(tok.text)) {
      this.advance();
      this.expectPunct('(');
      const args = this.atPunct(')') ? [] : this.parseArgList();
      const end = this.expectPunct(')').span.end;
      return {
        kind: 'builtin',
        name: tok.text,
        args,
        span: makeSpan(tok.span.start, end),
      };
    }

    if (this.atKw('all') || this.atKw('exists')) {
      const qTok = this.advance();
      const quantifier = qTok.text as 'all' | 'exists';
      this.expectPunct('(');
      const item = this.expectIdent('snake', 'Quantifier variable');
      this.expectKw('in');
      const iter = this.parseExpr(true);
      this.expectPunct(':');
      const body = this.parseExpr(true);
      const end = this.expectPunct(')').span.end;
      return {
        kind: 'quantified',
        quantifier,
        item,
        iter,
        body,
        span: makeSpan(qTok.span.start, end),
      };
    }

    if (this.matchPunct('(')) {
      const inner = this.parseExpr(true);
      const end = this.expectPunct(')').span.end;
      return { kind: 'paren', inner, span: makeSpan(tok.span.start, end) };
    }

    if (this.matchPunct('{')) {
      if (this.matchPunct('}')) {
        return { kind: 'set_lit', elements: [], span: makeSpan(tok.span.start, this.prev().span.end) };
      }
      if ((this.atIdent() || this.peek().kind === 'kw') && this.atPunct(':', 1)) {
        const fields = this.parseDelimited('}', () => this.parseFieldInit(), {
          trailingComma: true,
          allowEmpty: false,
        });
        const end = this.expectPunct('}').span.end;
        if (fields.length < 2) {
          this.errorAt(
            'E101',
            makeSpan(tok.span.start, end),
            'Anonymous record literals must have at least two fields.',
            'Prefix single-field record literals with their type name: TypeName { field: value }.',
          );
        }
        return { kind: 'record_lit', fields, span: makeSpan(tok.span.start, end) };
      }
      const elements = this.parseDelimited('}', () => this.parseExpr(true), {
        trailingComma: true,
        allowEmpty: true,
      });
      const end = this.expectPunct('}').span.end;
      return { kind: 'set_lit', elements, span: makeSpan(tok.span.start, end) };
    }

    if (this.matchPunct('[')) {
      if (this.matchPunct(']')) {
        return { kind: 'list_lit', elements: [], span: makeSpan(tok.span.start, this.prev().span.end) };
      }
      const first = this.parseExpr(true);
      if (this.matchKw('for')) {
        const item = this.expectIdent('snake', 'Comprehension variable');
        this.expectKw('in');
        const iter = this.parseExpr(true);
        let where: Expr | undefined;
        if (this.matchKw('where')) {
          where = this.parseExpr(true);
        }
        const end = this.expectPunct(']').span.end;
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
      while (this.matchPunct(',')) {
        if (this.atPunct(']')) break;
        const before = this.pos;
        elements.push(this.parseExpr(true));
        if (this.pos === before) this.advance();
      }
      const end = this.expectPunct(']').span.end;
      return { kind: 'list_lit', elements, span: makeSpan(tok.span.start, end) };
    }

    if (tok.kind === 'ident') {
      const qname = this.parseQualifiedName();
      if (allowBrace && this.matchPunct('{')) {
        const typeRef = this.toRecordTypeRef(qname, 'Record literal');
        const fields = this.atPunct('}') ? [] : this.parseFieldInitList();
        const end = this.expectPunct('}').span.end;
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
      this.advance();
      this.errorAt('E104', tok.span, `Reserved keyword "${tok.text}" cannot be used in an expression here.`);
      return {
        kind: 'ref',
        name: { segments: [{ name: tok.text, span: tok.span }], span: tok.span },
        span: tok.span,
      };
    }

    this.errorAt('E101', tok.span, `Unexpected token ${this.describeToken(tok)} in expression.`);
    if (!this.atEof()) this.advance();
    return {
      kind: 'ref',
      name: { segments: [{ name: '__error__', span: tok.span }], span: tok.span },
      span: tok.span,
    };
  }

  private parseArgList(): readonly Expr[] {
    return this.parseDelimited(')', () => this.parseExpr(true), {
      trailingComma: false,
      allowEmpty: true,
    });
  }

  private parseFieldInit(): FieldInit {
    const name = this.expectFieldName(false);
    this.expectPunct(':');
    const value = this.parseExpr(true);
    return { name, value, span: makeSpan(name.span.start, value.span.end) };
  }

  private parseFieldInitList(): readonly FieldInit[] {
    return this.parseDelimited('}', () => this.parseFieldInit(), {
      trailingComma: true,
      allowEmpty: true,
    });
  }

  private parseMapEntry(): MapEntry {
    const key = this.parseExpr(true);
    this.expectPunct('->');
    const value = this.parseExpr(true);
    return { key, value, span: makeSpan(key.span.start, value.span.end) };
  }
}

export function parse(source: string, file: string, options?: ParseOptions): ParseResult {
  const { tokens, comments, diagnostics: lexDiags } = lex(source, file);
  const checkFileName = options?.checkFileName ?? file.endsWith('.canon');
  const parser = new Parser(tokens, comments, file, lexDiags);
  const ast = parser.parseSpecFile(checkFileName);
  return {
    ast,
    diagnostics: parser.getDiagnostics(),
  };
}
