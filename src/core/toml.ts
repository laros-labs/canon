/**
 * Zero-dependency, null-prototype TOML lexer and parser for `canon.toml`.
 *
 * Pure module (zero `node:` / `bun:` imports).
 */

export class CanonConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CanonConfigError';
  }
}

export class TomlFloatValue {
  readonly value: number;
  constructor(value: number) {
    this.value = value;
  }
}

export type TomlValue =
  | string
  | number
  | TomlFloatValue
  | boolean
  | readonly TomlValue[]
  | TomlTable;

export type TomlTable = { [key: string]: TomlValue };

export function isTomlTable(val: TomlValue | undefined): val is TomlTable {
  return (
    typeof val === 'object' &&
    val !== null &&
    !Array.isArray(val) &&
    !(val instanceof TomlFloatValue)
  );
}

const BASIC_ESCAPES: Readonly<Record<string, string>> = {
  '"': '"',
  '\\': '\\',
  n: '\n',
  r: '\r',
  t: '\t',
};

/**
 * Recursive-descent parser for the `canon.toml` subset of TOML.
 * Constructs null-prototype tables to guard against prototype pollution.
 */
export class TomlParser {
  private pos = 0;
  private line = 1;
  private readonly src: string;

  constructor(source: string) {
    this.src = source.startsWith('\uFEFF') ? source.slice(1) : source;
  }

  parseDocument(): TomlTable {
    const root = Object.create(null) as TomlTable;
    let currentTable: TomlTable = root;
    const seenHeaders = new Set<string>();

    while (!this.eof()) {
      this.skipWhitespaceAndComments(true);
      if (this.eof()) break;

      if (this.peek() === '[') {
        const headerPath = this.parseTableHeader();
        const headerKey = headerPath.join('.');
        if (seenHeaders.has(headerKey)) {
          throw new CanonConfigError(`Duplicate TOML table header "[${headerKey}]" on line ${this.line}.`);
        }
        seenHeaders.add(headerKey);
        currentTable = this.ensureTable(root, headerPath);
        this.skipLineRest();
        continue;
      }

      const keyPath = this.parseKeyPath();
      this.skipSpaces();
      this.expectChar('=');
      this.skipSpaces();
      const value = this.parseValue();
      this.assignKeyPath(currentTable, keyPath, value);
      this.skipLineRest();
    }

    return root;
  }

  private eof(): boolean {
    return this.pos >= this.src.length;
  }

  private peek(offset = 0): string {
    return this.src[this.pos + offset] ?? '';
  }

  private advance(): string {
    const ch = this.src[this.pos] ?? '';
    this.pos++;
    if (ch === '\n') this.line++;
    return ch;
  }

  private expectChar(expected: string): void {
    if (this.peek() !== expected) {
      throw new CanonConfigError(
        `Invalid TOML on line ${this.line}: expected "${expected}", got "${this.peek() || 'EOF'}".`,
      );
    }
    this.advance();
  }

  private skipSpaces(): void {
    while (!this.eof()) {
      const ch = this.peek();
      if (ch === ' ' || ch === '\t') {
        this.advance();
      } else {
        break;
      }
    }
  }

  private skipWhitespaceAndComments(skipNewlines: boolean): void {
    while (!this.eof()) {
      const ch = this.peek();
      if (ch === ' ' || ch === '\t' || (skipNewlines && (ch === '\n' || ch === '\r'))) {
        this.advance();
      } else if (ch === '#') {
        while (!this.eof() && this.peek() !== '\n') {
          this.advance();
        }
      } else {
        break;
      }
    }
  }

  private skipLineRest(): void {
    this.skipSpaces();
    if (this.peek() === '#') {
      while (!this.eof() && this.peek() !== '\n') this.advance();
    }
    if (this.eof()) return;
    if (this.peek() === '\r') this.advance();
    if (this.peek() === '\n') {
      this.advance();
      return;
    }
    throw new CanonConfigError(
      `Invalid TOML on line ${this.line}: unexpected trailing token "${this.peek()}".`,
    );
  }

  private parseTableHeader(): string[] {
    this.expectChar('[');
    if (this.peek() === '[') {
      throw new CanonConfigError(
        `Invalid TOML on line ${this.line}: array-of-tables [[...]] is not needed or supported; use key = [{ ... }].`,
      );
    }
    const path = this.parseKeyPath();
    this.skipSpaces();
    this.expectChar(']');
    return path;
  }

  private parseKeyPath(): string[] {
    const parts: string[] = [];
    while (true) {
      this.skipSpaces();
      parts.push(this.parseKeySegment());
      this.skipSpaces();
      if (this.peek() === '.') {
        this.advance();
        continue;
      }
      break;
    }
    return parts;
  }

  private parseKeySegment(): string {
    const ch = this.peek();
    if (ch === '"') return this.parseBasicString();
    if (ch === "'") return this.parseLiteralString();
    const start = this.pos;
    while (!this.eof() && /[A-Za-z0-9_-]/.test(this.peek())) {
      this.advance();
    }
    const key = this.src.slice(start, this.pos);
    if (key.length === 0) {
      throw new CanonConfigError(`Invalid TOML on line ${this.line}: expected key identifier.`);
    }
    return key;
  }

  private parseValue(): TomlValue {
    this.skipSpaces();
    const ch = this.peek();
    if (ch === '"') return this.parseBasicString();
    if (ch === "'") return this.parseLiteralString();
    if (ch === '[') return this.parseArray();
    if (ch === '{') return this.parseInlineTable();

    const startLine = this.line;
    const start = this.pos;
    while (!this.eof() && !/[\s,\]}#]/.test(this.peek())) {
      this.advance();
    }
    const raw = this.src.slice(start, this.pos);
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    if (/^[+-]?(?:0|[1-9](?:_?[0-9])*)$/.test(raw)) {
      const n = Number(raw.replace(/_/g, ''));
      if (!Number.isSafeInteger(n)) {
        throw new CanonConfigError(`Invalid TOML on line ${startLine}: unsafe integer "${raw}".`);
      }
      return n;
    }
    if (/^[+-]?(?:0|[1-9](?:_?[0-9])*)\.[0-9](?:_?[0-9])*$/.test(raw)) {
      return new TomlFloatValue(Number(raw.replace(/_/g, '')));
    }
    throw new CanonConfigError(`Invalid TOML value "${raw || this.peek()}" on line ${startLine}.`);
  }

  private parseBasicString(): string {
    const startLine = this.line;
    this.expectChar('"');
    let out = '';
    while (!this.eof()) {
      const ch = this.advance();
      if (ch === '"') return out;
      if (ch === '\n') {
        throw new CanonConfigError(`Unterminated string on line ${startLine}.`);
      }
      if (ch === '\\') {
        if (this.eof()) {
          throw new CanonConfigError(`Unterminated escape sequence on line ${startLine}.`);
        }
        const esc = this.advance();
        const mapped = BASIC_ESCAPES[esc];
        if (mapped === undefined) {
          throw new CanonConfigError(`Unsupported escape "\\${esc}" in TOML string on line ${startLine}.`);
        }
        out += mapped;
      } else {
        out += ch;
      }
    }
    throw new CanonConfigError(`Unterminated string starting on line ${startLine}.`);
  }

  private parseLiteralString(): string {
    const startLine = this.line;
    this.expectChar("'");
    let out = '';
    while (!this.eof()) {
      const ch = this.advance();
      if (ch === "'") return out;
      if (ch === '\n') {
        throw new CanonConfigError(`Unterminated literal string on line ${startLine}.`);
      }
      out += ch;
    }
    throw new CanonConfigError(`Unterminated literal string starting on line ${startLine}.`);
  }

  private parseDelimited(open: string, close: string, label: string, onItem: () => void): void {
    this.expectChar(open);
    while (true) {
      this.skipWhitespaceAndComments(true);
      if (this.eof()) {
        throw new CanonConfigError(`Unterminated TOML ${label} on line ${this.line}.`);
      }
      if (this.peek() === close) {
        this.advance();
        return;
      }
      onItem();
      this.skipWhitespaceAndComments(true);
      const next = this.peek();
      if (next === ',') {
        this.advance();
        continue;
      }
      if (next === close) {
        this.advance();
        return;
      }
      throw new CanonConfigError(`Invalid TOML ${label} on line ${this.line}: expected "," or "${close}".`);
    }
  }

  private parseArray(): readonly TomlValue[] {
    const items: TomlValue[] = [];
    this.parseDelimited('[', ']', 'array', () => {
      items.push(this.parseValue());
    });
    return items;
  }

  private parseInlineTable(): TomlTable {
    const obj = Object.create(null) as TomlTable;
    this.parseDelimited('{', '}', 'inline table', () => {
      const keyPath = this.parseKeyPath();
      this.skipSpaces();
      this.expectChar('=');
      this.skipSpaces();
      this.assignKeyPath(obj, keyPath, this.parseValue());
    });
    return obj;
  }

  private assertSafeKey(seg: string, path: readonly string[]): void {
    if (seg === '__proto__' || seg === 'constructor' || seg === 'prototype') {
      throw new CanonConfigError(`Unsafe TOML key segment "${seg}" in "${path.join('.')}".`);
    }
  }

  private descendTable(
    root: TomlTable,
    path: readonly string[],
    limit: number,
    conflictMessage: string,
  ): TomlTable {
    let cur = root;
    for (let i = 0; i < limit; i++) {
      const seg = path[i]!;
      this.assertSafeKey(seg, path);
      const existing = Object.hasOwn(cur, seg) ? cur[seg] : undefined;
      if (existing === undefined) {
        const next = Object.create(null) as TomlTable;
        cur[seg] = next;
        cur = next;
      } else if (isTomlTable(existing)) {
        cur = existing;
      } else {
        throw new CanonConfigError(conflictMessage);
      }
    }
    return cur;
  }

  private ensureTable(root: TomlTable, path: readonly string[]): TomlTable {
    return this.descendTable(
      root,
      path,
      path.length,
      `TOML key "${path.join('.')}" conflicts with a non-table value.`,
    );
  }

  private assignKeyPath(root: TomlTable, path: readonly string[], value: TomlValue): void {
    const cur = this.descendTable(
      root,
      path,
      path.length - 1,
      `TOML dotted key "${path.join('.')}" conflicts with non-table.`,
    );
    const leaf = path[path.length - 1]!;
    this.assertSafeKey(leaf, path);
    if (Object.hasOwn(cur, leaf)) {
      throw new CanonConfigError(`Duplicate TOML key "${path.join('.')}".`);
    }
    cur[leaf] = value;
  }
}

/** Parse a TOML document string into a null-prototype table tree. */
export function parseTomlDocument(source: string): TomlTable {
  return new TomlParser(source).parseDocument();
}
