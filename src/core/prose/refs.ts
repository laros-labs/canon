import { makeSpan, type Span } from '../diagnostics.ts';

export type ProseRefSyntaxKind = 'inline' | 'embed';

export interface ProseReference {
  readonly syntax: ProseRefSyntaxKind;
  readonly raw: string;
  readonly area?: string;
  readonly owner?: string;
  readonly name: string;
  readonly isExampleTitle: boolean;
  readonly span: Span;
}

const AREA_OWNER_MEMBER_RE = /^([a-z][a-z0-9_]*)::([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)$/;
const AREA_SYMBOL_RE = /^([a-z][a-z0-9_]*)::([A-Za-z_][A-Za-z0-9_]*)$/;
const OWNER_MEMBER_RE = /^([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)$/;
const SYMBOL_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function isRefBoundaryBefore(ch: string | undefined): boolean {
  if (ch === undefined) return true;
  return !((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch === '_');
}

function unquoteExampleTitle(raw: string): string | null {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) return null;
  let out = '';
  for (let i = 1; i < raw.length - 1; i++) {
    const ch = raw[i]!;
    if (ch === '\\' && i + 1 < raw.length - 1) {
      out += raw[i + 1]!;
      i += 1;
    } else {
      out += ch;
    }
  }
  return out;
}

function parseTarget(inner: string): Omit<ProseReference, 'syntax' | 'raw' | 'span'> | null {
  const trimmed = inner.trim();
  if (trimmed.length === 0) return null;

  const quoted = unquoteExampleTitle(trimmed);
  if (quoted !== null) {
    return quoted.length === 0 ? null : { name: quoted, isExampleTitle: true };
  }

  let m = AREA_OWNER_MEMBER_RE.exec(trimmed);
  if (m !== null) {
    return { area: m[1]!, owner: m[2]!, name: m[3]!, isExampleTitle: false };
  }
  m = AREA_SYMBOL_RE.exec(trimmed);
  if (m !== null) {
    return { area: m[1]!, name: m[2]!, isExampleTitle: false };
  }
  m = OWNER_MEMBER_RE.exec(trimmed);
  if (m !== null) {
    return { owner: m[1]!, name: m[2]!, isExampleTitle: false };
  }
  if (SYMBOL_RE.test(trimmed)) {
    return { name: trimmed, isExampleTitle: false };
  }
  return { name: trimmed, isExampleTitle: true };
}

function countBackticks(text: string, from: number): number {
  let i = from;
  while (i < text.length && text[i] === '`') i += 1;
  return i - from;
}

function findMatchingDelimiter(text: string, startAfterOpen: number, closeChar: string): number {
  let i = startAfterOpen;
  while (i < text.length && text[i] === ' ' ) i += 1;
  if (i < text.length && text[i] === '"') {
    i += 1;
    while (i < text.length && text[i] !== '\n') {
      if (text[i] === '\\' && i + 1 < text.length) {
        i += 2;
        continue;
      }
      if (text[i] === '"') {
        i += 1;
        while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i += 1;
        return i < text.length && text[i] === closeChar ? i : -1;
      }
      i += 1;
    }
    return -1;
  }
  while (i < text.length && text[i] !== '\n') {
    if (text[i] === closeChar) return i;
    i += 1;
  }
  return -1;
}

function computeSpan(baseSpan: Span, startLine: number, startCol: number, startOff: number, endLine: number, endCol: number, endOff: number): Span {
  const maxOffset = baseSpan.end.offset;
  return makeSpan(
    {
      line: baseSpan.start.line + startLine,
      col: startCol,
      offset: Math.min(maxOffset, baseSpan.start.offset + startOff),
    },
    {
      line: baseSpan.start.line + endLine,
      col: endCol,
      offset: Math.min(maxOffset, baseSpan.start.offset + endOff),
    },
  );
}

/**
 * Extracts `@[target]` and `@embed(target)` references from normalized prose Markdown,
 * skipping fenced code blocks and inline backtick code spans.
 */
export function parseProseReferences(markdown: string, baseSpan: Span): readonly ProseReference[] {
  const refs: ProseReference[] = [];
  let i = 0;
  let line = 0;
  let col = 1;
  let inFenceChar: '`' | '~' | '' = '';
  let inFenceLen = 0;
  let atLineStart = true;

  const advance = (count = 1): void => {
    for (let k = 0; k < count && i < markdown.length; k++) {
      if (markdown[i] === '\n') {
        line += 1;
        col = 1;
        atLineStart = true;
      } else {
        col += 1;
        if (markdown[i] !== ' ' && markdown[i] !== '\t') atLineStart = false;
      }
      i += 1;
    }
  };

  while (i < markdown.length) {
    const ch = markdown[i]!;
    if (ch === '\n') {
      advance();
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      advance();
      continue;
    }

    if (inFenceLen > 0) {
      if (atLineStart && ch === inFenceChar) {
        let run = 0;
        while (i + run < markdown.length && markdown[i + run] === inFenceChar) run += 1;
        if (run >= inFenceLen) {
          let k = i + run;
          while (k < markdown.length && (markdown[k] === ' ' || markdown[k] === '\t')) k += 1;
          if (k >= markdown.length || markdown[k] === '\n') {
            inFenceChar = '';
            inFenceLen = 0;
            advance(k - i);
            continue;
          }
        }
      }
      advance();
      continue;
    }

    if (atLineStart && (ch === '`' || ch === '~')) {
      let run = 0;
      while (i + run < markdown.length && markdown[i + run] === ch) run += 1;
      if (run >= 3) {
        let k = i + run;
        let hasBacktickOnInfo = false;
        while (k < markdown.length && markdown[k] !== '\n') {
          if (ch === '`' && markdown[k] === '`') hasBacktickOnInfo = true;
          k += 1;
        }
        if (!hasBacktickOnInfo) {
          inFenceChar = ch;
          inFenceLen = run;
          advance(k - i);
          continue;
        }
      }
    }

    if (ch === '`') {
      const ticks = countBackticks(markdown, i);
      // Inline code span: scan for exact matching backtick run (stop at blank-line paragraph break).
      const savedI = i;
      const savedLine = line;
      const savedCol = col;
      const savedAtStart: boolean = atLineStart;
      advance(ticks);
      let matched = false;
      while (i < markdown.length) {
        if (markdown[i] === '\n') {
          let k = i + 1;
          while (k < markdown.length && (markdown[k] === ' ' || markdown[k] === '\t')) k += 1;
          if (k < markdown.length && markdown[k] === '\n') break;
          advance();
        } else if (markdown[i] === '`') {
          const run = countBackticks(markdown, i);
          advance(run);
          if (run === ticks) {
            matched = true;
            break;
          }
        } else {
          advance();
        }
      }
      if (!matched) {
        i = savedI;
        line = savedLine;
        col = savedCol;
        atLineStart = savedAtStart;
        advance(ticks);
      }
      continue;
    }

    if (ch === '\\' && i + 1 < markdown.length && markdown[i + 1] !== '\n') {
      advance(2);
      continue;
    }

    const tryConsumeRef = (syntax: ProseRefSyntaxKind, prefixLen: number, closeChar: string): boolean => {
      const closeIdx = findMatchingDelimiter(markdown, i + prefixLen, closeChar);
      if (closeIdx < 0) return false;
      const raw = markdown.slice(i, closeIdx + 1);
      const inner = markdown.slice(i + prefixLen, closeIdx);
      const parsed = parseTarget(inner);
      const startLine = line;
      const startCol = col;
      const startOff = i;
      advance(closeIdx + 1 - i);
      if (parsed !== null) {
        refs.push({
          syntax,
          raw,
          ...parsed,
          span: computeSpan(baseSpan, startLine, startCol, startOff, line, col, i),
        });
      }
      return true;
    };

    if (ch === '@' && isRefBoundaryBefore(i > 0 ? markdown[i - 1] : undefined)) {
      if (markdown[i + 1] === '[' && tryConsumeRef('inline', 2, ']')) continue;
      if (markdown.startsWith('@embed(', i) && tryConsumeRef('embed', 7, ')')) continue;
    }

    advance();
  }

  return refs;
}
