import { validSectionHeadingDepth } from './canon_guardrails.rules.canon.ts';
import { makeDiagnostic, makeSpan, type Diagnostic, type Position, type Span } from './diagnostics.ts';
import { KEYWORDS, type Token } from './tokens.ts';

const TWO_CHAR_PUNCTS = new Set(['::', '..', '->', '=>', ':=', '==', '!=', '<=', '>=', '|>']);
const ONE_CHAR_PUNCTS = new Set(['(', ')', '{', '}', '[', ']', ',', ':', ';', '.', '=', '<', '>', '+', '-', '*', '|', '!', '?', '@']);
const PROSE_NON_DECL_PREV_PUNCTS = new Set(['=', '|', '=>', '(', ',', ':', '.', '::']);
const PROSE_NON_DECL_PREV_KWS = new Set([
  'match', 'if', 'then', 'else', 'let', 'in', 'return', 'expect', 'given',
  'when', 'where', 'with', 'and', 'or', 'not', 'while', 'for', 'step',
  'requires', 'ensures', 'invariant',
]);

function isBlankLineBreakAt(src: string, idx: number): boolean {
  let k = idx;
  if (src[k] === '\r' && src[k + 1] === '\n') k += 2;
  else if (src[k] === '\n' || src[k] === '\r') k += 1;
  else return false;
  while (k < src.length && (src[k] === ' ' || src[k] === '\t')) k += 1;
  return k < src.length && (src[k] === '\n' || src[k] === '\r');
}

function normalizeProseMarkdown(raw: string): string {
  const lines = raw.replaceAll('\r\n', '\n').replaceAll('\r', '\n').split('\n').map(l => l.replace(/[ \t]+$/, ''));
  let start = 0;
  while (start < lines.length && lines[start]!.length === 0) start += 1;
  let end = lines.length;
  while (end > start && lines[end - 1]!.length === 0) end -= 1;
  if (start >= end) return '';
  const trimmed = lines.slice(start, end);
  let minIndent = Number.POSITIVE_INFINITY;
  for (const line of trimmed) {
    if (line.length === 0) continue;
    let spaces = 0;
    while (spaces < line.length && line[spaces] === ' ') spaces += 1;
    if (spaces < minIndent) minIndent = spaces;
  }
  const dedent = Number.isFinite(minIndent) ? minIndent : 0;
  return trimmed.map(line => (line.length === 0 ? '' : line.slice(dedent))).join('\n');
}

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
  return (ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f') || (ch >= 'A' && ch <= 'F');
}

export function lex(source: string, file: string): LexResult {
  const tokens: Token[] = [];
  const comments: Comment[] = [];
  const diagnostics: Diagnostic[] = [];

  let offset = source.charCodeAt(0) === 0xfeff ? 1 : 0;
  let line = 1;
  let col = 1;
  let braceDepth = 0;
  let lineHasNonWs = false;

  const pos = (): Position => ({ line, col, offset });

  const advance = (count = 1): void => {
    for (let i = 0; i < count; i++) {
      if (offset >= source.length) return;
      const ch = source[offset]!;
      if (ch === '\n') {
        offset += 1;
        line += 1;
        col = 1;
        lineHasNonWs = false;
      } else if (ch === '\r') {
        offset += 1;
        if (source[offset] !== '\n') {
          line += 1;
          col = 1;
          lineHasNonWs = false;
        }
      } else {
        if (ch !== ' ' && ch !== '\t') lineHasNonWs = true;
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

  const countCharRun = (target: string, from = offset): number => {
    let i = from;
    while (i < source.length && source[i] === target) i += 1;
    return i - from;
  };

  const scanToEol = (): void => {
    while (offset < source.length && source[offset] !== '\n' && source[offset] !== '\r') {
      advance();
    }
  };

  const scanInlineCodeSpan = (tickCount: number): void => {
    advance(tickCount);
    const saved = { offset, line, col, lineHasNonWs };
    while (offset < source.length) {
      if (isBlankLineBreakAt(source, offset)) break;
      if (source[offset] === '`') {
        const run = countCharRun('`');
        advance(run);
        if (run === tickCount) return;
      } else {
        advance();
      }
    }
    offset = saved.offset;
    line = saved.line;
    col = saved.col;
    lineHasNonWs = saved.lineHasNonWs;
  };

  const tryLexProseBody = (): void => {
    const prevTok = tokens.length >= 2 ? tokens[tokens.length - 2] : undefined;
    if (braceDepth !== 0) return;
    if (prevTok !== undefined && prevTok.kind === 'punct' && PROSE_NON_DECL_PREV_PUNCTS.has(prevTok.text)) return;
    if (prevTok !== undefined && prevTok.kind === 'kw' && PROSE_NON_DECL_PREV_KWS.has(prevTok.text)) return;

    const saved = { offset, line, col, lineHasNonWs };
    const pendingComments: Comment[] = [];
    while (offset < source.length) {
      const c = source[offset]!;
      if (c === ' ' || c === '\t' || c === '\r' || c === '\n') {
        advance();
        continue;
      }
      if (c === '-' && source[offset + 1] === '-') {
        const cs = pos();
        advance(2);
        scanToEol();
        const ce = pos();
        pendingComments.push({ kind: 'line', text: source.slice(cs.offset, ce.offset), span: makeSpan(cs, ce) });
        continue;
      }
      if (c === '/' && source[offset + 1] === '*') {
        const cs = pos();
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
        if (!closed) {
          offset = saved.offset;
          line = saved.line;
          col = saved.col;
          lineHasNonWs = saved.lineHasNonWs;
          return;
        }
        const ce = pos();
        pendingComments.push({ kind: 'block', text: source.slice(cs.offset, ce.offset), span: makeSpan(cs, ce) });
        continue;
      }
      break;
    }

    if (offset >= source.length || source[offset] !== '{') {
      offset = saved.offset;
      line = saved.line;
      col = saved.col;
      lineHasNonWs = saved.lineHasNonWs;
      return;
    }

    comments.push(...pendingComments);
    const bodyStart = pos();
    advance(); // consume '{'
    let depth = 1;
    let inFenceChar: '`' | '~' | '' = '';
    let inFenceLen = 0;
    let atLineStart = false;

    while (offset < source.length) {
      const c = source[offset]!;
      if (c === '\n' || c === '\r') {
        const prevLine = line;
        advance();
        if (line > prevLine) atLineStart = true;
        continue;
      }
      if (c === ' ' || c === '\t') {
        advance();
        continue;
      }
      if (inFenceLen > 0) {
        if (atLineStart && c === inFenceChar) {
          const run = countCharRun(inFenceChar);
          if (run >= inFenceLen) {
            let k = offset + run;
            while (k < source.length && (source[k] === ' ' || source[k] === '\t')) k += 1;
            if (k >= source.length || source[k] === '\n' || source[k] === '\r') {
              inFenceChar = '';
              inFenceLen = 0;
              advance(k - offset);
              atLineStart = false;
              continue;
            }
          }
        }
        advance();
        atLineStart = false;
        continue;
      }
      if (atLineStart && (c === '`' || c === '~')) {
        const run = countCharRun(c);
        if (run >= 3) {
          let k = offset + run;
          let hasBacktickOnInfo = false;
          while (k < source.length && source[k] !== '\n' && source[k] !== '\r') {
            if (c === '`' && source[k] === '`') hasBacktickOnInfo = true;
            k += 1;
          }
          if (!hasBacktickOnInfo) {
            inFenceChar = c;
            inFenceLen = run;
            advance(k - offset);
            atLineStart = false;
            continue;
          }
        }
      }
      if (c === '`') {
        const run = countCharRun('`');
        scanInlineCodeSpan(run);
        atLineStart = false;
        continue;
      }
      if (c === '\\' && offset + 1 < source.length && source[offset + 1] !== '\n' && source[offset + 1] !== '\r') {
        advance(2);
        atLineStart = false;
        continue;
      }
      if (c === '{') {
        depth += 1;
        advance();
        atLineStart = false;
        continue;
      }
      if (c === '}') {
        depth -= 1;
        if (depth === 0) {
          const innerEnd = pos();
          advance();
          const bodyEnd = pos();
          const rawSlice = source.slice(bodyStart.offset, bodyEnd.offset);
          const innerRaw = source.slice(bodyStart.offset + 1, innerEnd.offset);
          tokens.push({
            kind: 'prose_body',
            text: rawSlice,
            value: normalizeProseMarkdown(innerRaw),
            span: makeSpan(bodyStart, bodyEnd),
          });
          return;
        }
        advance();
        atLineStart = false;
        continue;
      }
      advance();
      atLineStart = false;
    }

    diagnostics.push(makeDiagnostic('E101', file, makeSpan(bodyStart, pos()), 'Unterminated prose block.'));
  };

  while (offset < source.length) {
    const ch = source[offset]!;

    // Section heading: line-start `#`..`###` at top level (`braceDepth === 0`)
    if (ch === '#') {
      const start = pos();
      const canStartSection = !lineHasNonWs && braceDepth === 0;
      const hashCount = countCharRun('#');
      if (canStartSection && validSectionHeadingDepth(hashCount) && (source[offset + hashCount] === ' ' || source[offset + hashCount] === '\t')) {
        advance(hashCount);
        while (offset < source.length && (source[offset] === ' ' || source[offset] === '\t')) {
          advance();
        }
        const titleStart = offset;
        scanToEol();
        const end = pos();
        const trimmedTitle = source.slice(titleStart, offset).trim();
        if (trimmedTitle.length > 0) {
          tokens.push({
            kind: 'section',
            text: '#'.repeat(hashCount),
            value: trimmedTitle,
            span: makeSpan(start, end),
          });
        } else {
          diagnostics.push(makeDiagnostic('E101', file, makeSpan(start, end), 'Section heading title cannot be empty.'));
        }
      } else {
        scanToEol();
        const end = pos();
        const msg = !canStartSection
          ? 'Section heading "#" is only allowed at the start of a top-level line.'
          : !validSectionHeadingDepth(hashCount)
            ? `Invalid section heading depth (${hashCount}); expected 1 to 3 "#" characters.`
            : 'Section heading requires whitespace after "#" before its title.';
        diagnostics.push(makeDiagnostic('E101', file, makeSpan(start, end), msg));
      }
      continue;
    }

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
      comments.push({ kind: 'line', text: source.slice(start.offset, end.offset), span: makeSpan(start, end) });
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
        diagnostics.push(makeDiagnostic('E101', file, makeSpan(start, end), 'Unterminated block comment.'));
      } else {
        comments.push({ kind: 'block', text: source.slice(start.offset, end.offset), span: makeSpan(start, end) });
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
            diagnostics.push(makeDiagnostic('E102', file, makeSpan(escStart, pos()), `Unknown string escape sequence "\\${escText}".`));
          }
          continue;
        }
        const cp = source.codePointAt(offset)!;
        value += String.fromCodePoint(cp);
        advance();
      }

      const end = pos();
      if (!terminated) {
        diagnostics.push(makeDiagnostic('E102', file, makeSpan(start, end), 'Unterminated string literal.'));
      } else {
        tokens.push({ kind: 'string', text: source.slice(start.offset, end.offset), value, span: makeSpan(start, end) });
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
      tokens.push({ kind: 'int', text: raw, value: raw.replaceAll('_', ''), span: makeSpan(start, end) });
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
        if (text === 'prose') {
          tryLexProseBody();
        }
      }
      continue;
    }

    // Three-character punctuator (`...` record mixin spread — must precede `..`)
    if (offset + 2 < source.length && source.slice(offset, offset + 3) === '...') {
      const start = pos();
      advance(3);
      tokens.push({ kind: 'punct', text: '...', span: makeSpan(start, pos()) });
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
      if (ch === '{') braceDepth += 1;
      else if (ch === '}' && braceDepth > 0) braceDepth -= 1;
      tokens.push({ kind: 'punct', text: ch, span: makeSpan(start, pos()) });
      continue;
    }

    // Unexpected character
    const start = pos();
    const cp = source.codePointAt(offset)!;
    const charText = String.fromCodePoint(cp);
    advance();
    diagnostics.push(makeDiagnostic('E101', file, makeSpan(start, pos()), `Unexpected character ${JSON.stringify(charText)}.`));
  }

  const eofPos = pos();
  tokens.push({ kind: 'eof', text: '', span: makeSpan(eofPos, eofPos) });
  return { tokens, comments, diagnostics };
}
