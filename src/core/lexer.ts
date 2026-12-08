import {
  makeDiagnostic,
  makeSpan,
  type Diagnostic,
  type Position,
  type Span,
} from './diagnostics.ts';
import { KEYWORDS, KEYWORDS_V06, type Token } from './tokens.ts';

const TWO_CHAR_PUNCTS = new Set(['::', '..', '->', '=>', ':=', '==', '!=', '<=', '>=']);
const ONE_CHAR_PUNCTS = new Set([
  '(',
  ')',
  '{',
  '}',
  '[',
  ']',
  ',',
  ':',
  ';',
  '.',
  '=',
  '<',
  '>',
  '+',
  '-',
  '*',
  '|',
  '!',
  '?',
  '@',
]);

export interface Comment {
  readonly kind: 'line' | 'block';
  readonly text: string;
  readonly span: Span;
}

export interface LexResult {
  readonly tokens: readonly Token[];
  readonly comments: readonly Comment[];
  readonly diagnostics: readonly Diagnostic[];
}

function isDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9';
}

function isIdentStart(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_';
}

function isIdentContinue(ch: string): boolean {
  return isIdentStart(ch) || isDigit(ch);
}

function isHexDigit(ch: string): boolean {
  return (
    (ch >= '0' && ch <= '9') ||
    (ch >= 'a' && ch <= 'f') ||
    (ch >= 'A' && ch <= 'F')
  );
}

export function lex(source: string, file: string): LexResult {
  const tokens: Token[] = [];
  const comments: Comment[] = [];
  const diagnostics: Diagnostic[] = [];

  let offset = source.charCodeAt(0) === 0xfeff ? 1 : 0;
  let line = 1;
  let col = 1;

  const pos = (): Position => ({ line, col, offset });

  const advance = (count = 1): void => {
    for (let i = 0; i < count; i++) {
      if (offset >= source.length) return;
      const ch = source[offset]!;
      if (ch === '\n') {
        offset += 1;
        line += 1;
        col = 1;
      } else if (ch === '\r') {
        offset += 1;
        if (source[offset] !== '\n') {
          line += 1;
          col = 1;
        }
      } else {
        const code = ch.charCodeAt(0);
        if (code >= 0xd800 && code <= 0xdbff && offset + 1 < source.length) {
          const next = source.charCodeAt(offset + 1);
          if (next >= 0xdc00 && next <= 0xdfff) {
            offset += 2;
            col += 1;
            continue;
          }
        }
        offset += 1;
        col += 1;
      }
    }
  };

  while (offset < source.length) {
    const ch = source[offset]!;

    // Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      advance();
      continue;
    }

    // Line comment: -- ...
    if (ch === '-' && source[offset + 1] === '-') {
      const start = pos();
      advance(2);
      while (offset < source.length && source[offset] !== '\n' && source[offset] !== '\r') {
        advance();
      }
      const end = pos();
      comments.push({
        kind: 'line',
        text: source.slice(start.offset, end.offset),
        span: makeSpan(start, end),
      });
      continue;
    }

    // Non-nesting block comment: /* ... */
    if (ch === '/' && source[offset + 1] === '*') {
      const start = pos();
      advance(2);
      let closed = false;
      while (offset < source.length) {
        if (source[offset] === '*' && source[offset + 1] === '/') {
          advance(2);
          closed = true;
          break;
        }
        advance();
      }
      const end = pos();
      if (!closed) {
        diagnostics.push(
          makeDiagnostic('E101', file, makeSpan(start, end), 'Unterminated block comment.'),
        );
      } else {
        comments.push({
          kind: 'block',
          text: source.slice(start.offset, end.offset),
          span: makeSpan(start, end),
        });
      }
      continue;
    }

    // String literal
    if (ch === '"') {
      const start = pos();
      advance(); // consume opening "
      let value = '';
      let terminated = false;

      while (offset < source.length) {
        const c = source[offset]!;
        if (c === '"') {
          advance();
          terminated = true;
          break;
        }
        if (c === '\n' || c === '\r') {
          break;
        }
        if (c === '\\') {
          const escStart = pos();
          advance();
          if (offset >= source.length) break;
          const esc = source[offset]!;
          if (esc === '\n' || esc === '\r') {
            break;
          }
          if (esc === '"' || esc === '\\') {
            value += esc;
            advance();
          } else if (esc === 'n') {
            value += '\n';
            advance();
          } else if (esc === 'r') {
            value += '\r';
            advance();
          } else if (esc === 't') {
            value += '\t';
            advance();
          } else if (esc === 'u' && source[offset + 1] === '{') {
            advance(2); // skip u{
            let hex = '';
            while (offset < source.length && isHexDigit(source[offset]!)) {
              hex += source[offset]!;
              advance();
            }
            if (source[offset] === '}' && hex.length >= 1 && hex.length <= 6) {
              advance(); // skip }
              const cp = Number.parseInt(hex, 16);
              if (cp >= 0xd800 && cp <= 0xdfff) {
                diagnostics.push(
                  makeDiagnostic(
                    'E102',
                    file,
                    makeSpan(escStart, pos()),
                    `Unicode escape U+${hex.toUpperCase()} is a UTF-16 surrogate, not a valid scalar value.`,
                  ),
                );
              } else if (cp <= 0x10ffff) {
                value += String.fromCodePoint(cp);
              } else {
                diagnostics.push(
                  makeDiagnostic(
                    'E102',
                    file,
                    makeSpan(escStart, pos()),
                    `Unicode escape U+${hex.toUpperCase()} exceeds maximum code point U+10FFFF.`,
                  ),
                );
              }
            } else {
              if (source[offset] === '}') advance();
              diagnostics.push(
                makeDiagnostic(
                  'E102',
                  file,
                  makeSpan(escStart, pos()),
                  'Invalid unicode escape; expected \\u{XXXX} with 1 to 6 hex digits.',
                ),
              );
            }
          } else {
            const escCp = source.codePointAt(offset)!;
            const escText = String.fromCodePoint(escCp);
            advance();
            diagnostics.push(
              makeDiagnostic(
                'E102',
                file,
                makeSpan(escStart, pos()),
                `Unknown string escape sequence "\\${escText}".`,
              ),
            );
          }
          continue;
        }
        const cp = source.codePointAt(offset)!;
        value += String.fromCodePoint(cp);
        advance();
      }

      const end = pos();
      if (!terminated) {
        diagnostics.push(
          makeDiagnostic('E102', file, makeSpan(start, end), 'Unterminated string literal.'),
        );
      } else {
        tokens.push({
          kind: 'string',
          text: source.slice(start.offset, end.offset),
          value,
          span: makeSpan(start, end),
        });
      }
      continue;
    }

    // Unsigned integer literal: [0-9]+(_[0-9]+)* (signs are NEVER part of IntLit)
    if (isDigit(ch)) {
      const start = pos();
      advance();
      while (offset < source.length) {
        const cur = source[offset]!;
        if (isDigit(cur)) {
          advance();
        } else if (cur === '_' && offset + 1 < source.length && isDigit(source[offset + 1]!)) {
          advance();
        } else {
          break;
        }
      }
      const end = pos();
      const raw = source.slice(start.offset, end.offset);
      tokens.push({
        kind: 'int',
        text: raw,
        value: raw.replaceAll('_', ''),
        span: makeSpan(start, end),
      });
      continue;
    }

    // Identifiers, keywords, and standalone `_` wildcard
    if (isIdentStart(ch)) {
      const start = pos();
      advance();
      while (offset < source.length && isIdentContinue(source[offset]!)) {
        advance();
      }
      const end = pos();
      const text = source.slice(start.offset, end.offset);
      if (text === '_') {
        tokens.push({ kind: 'punct', text: '_', span: makeSpan(start, end) });
      } else if (KEYWORDS.has(text)) {
        tokens.push({ kind: 'kw', text, span: makeSpan(start, end) });
      } else {
        tokens.push({ kind: 'ident', text, span: makeSpan(start, end) });
      }
      continue;
    }

    // Two-character punctuators
    if (offset + 1 < source.length) {
      const two = source.slice(offset, offset + 2);
      if (TWO_CHAR_PUNCTS.has(two)) {
        const start = pos();
        advance(2);
        tokens.push({ kind: 'punct', text: two, span: makeSpan(start, pos()) });
        continue;
      }
    }

    // Single-character punctuators
    if (ONE_CHAR_PUNCTS.has(ch)) {
      const start = pos();
      advance();
      tokens.push({ kind: 'punct', text: ch, span: makeSpan(start, pos()) });
      continue;
    }

    // Unexpected character
    const start = pos();
    const cp = source.codePointAt(offset)!;
    const charText = String.fromCodePoint(cp);
    advance();
    diagnostics.push(
      makeDiagnostic(
        'E101',
        file,
        makeSpan(start, pos()),
        `Unexpected character ${JSON.stringify(charText)}.`,
      ),
    );
  }

  const eofPos = pos();
  tokens.push({ kind: 'eof', text: '', span: makeSpan(eofPos, eofPos) });
  // Promote v0.6-only keywords when file header begins with `canon 0.6`
  if (
    tokens[0]?.kind === 'kw' &&
    tokens[0]?.text === 'canon' &&
    tokens[1]?.kind === 'int' &&
    tokens[1]?.value === '0' &&
    tokens[2]?.kind === 'punct' &&
    tokens[2]?.text === '.' &&
    tokens[3]?.kind === 'int' &&
    tokens[3]?.value === '6'
  ) {
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok.kind === 'ident' && KEYWORDS_V06.has(tok.text)) {
        tokens[i] = { kind: 'kw', text: tok.text, span: tok.span };
      }
    }
  }
  return { tokens, comments, diagnostics };
}
