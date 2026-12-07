import type { Comment } from '../lexer.ts';

export function escapeString(value: string): string {
  let out = '"';
  for (const ch of value) {
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else {
      const cp = ch.codePointAt(0)!;
      if (cp < 0x20) {
        out += `\\u{${cp.toString(16)}}`;
      } else {
        out += ch;
      }
    }
  }
  out += '"';
  return out;
}

export class CommentCursor {
  private readonly comments: readonly Comment[];
  private idx = 0;

  constructor(comments: readonly Comment[]) {
    this.comments = comments;
  }

  takeLeading(beforeOffset: number): readonly Comment[] {
    const out: Comment[] = [];
    while (this.idx < this.comments.length) {
      const c = this.comments[this.idx]!;
      if (c.span.start.offset < beforeOffset) {
        out.push(c);
        this.idx += 1;
      } else {
        break;
      }
    }
    return out;
  }

  takeSameLineTrailing(line: number): readonly Comment[] {
    const out: Comment[] = [];
    while (this.idx < this.comments.length) {
      const c = this.comments[this.idx]!;
      if (c.span.start.line === line) {
        out.push(c);
        this.idx += 1;
      } else {
        break;
      }
    }
    return out;
  }

  takeRemaining(): readonly Comment[] {
    const out = this.comments.slice(this.idx);
    this.idx = this.comments.length;
    return out;
  }
}

export function appendComments(
  lines: string[],
  comments: readonly Comment[],
  indent: string,
): void {
  for (const c of comments) {
    lines.push(`${indent}${c.text}`);
  }
}

export function suffixTrailing(lineText: string, trailing: readonly Comment[]): string {
  if (trailing.length === 0) return lineText;
  return `${lineText} ${trailing.map((c) => c.text).join(' ')}`;
}

const ZERO_WIDTH_RE = /^[\p{Mn}\p{Me}\p{Cf}]$/u;
const EXTENDED_PICTOGRAPHIC_RE = /^\p{Extended_Pictographic}$/u;

function isWideCodePoint(cp: number, ch: string): boolean {
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xa000 && cp <= 0xa4cf) ||
    (cp >= 0xa960 && cp <= 0xa97f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff01 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x2fffd) ||
    (cp >= 0x30000 && cp <= 0x3fffd)
  ) {
    return true;
  }
  return EXTENDED_PICTOGRAPHIC_RE.test(ch);
}

/** Computes terminal column display width for a string (CJK/emoji = 2, combining = 0). */
export function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (cp >= 0x20 && cp <= 0x7e) {
      width += 1;
      continue;
    }
    if (
      cp < 0x20 ||
      (cp >= 0x7f && cp < 0xa0) ||
      (cp >= 0xfe00 && cp <= 0xfe0f) ||
      (cp >= 0xe0100 && cp <= 0xe01ef) ||
      ZERO_WIDTH_RE.test(ch)
    ) {
      continue;
    }
    width += isWideCodePoint(cp, ch) ? 2 : 1;
  }
  return width;
}

/** Pads `text` on the right with spaces to reach `width` terminal display columns. */
export function padEndDisplay(text: string, width: number): string {
  const cur = displayWidth(text);
  if (cur >= width) return text;
  return `${text}${' '.repeat(width - cur)}`;
}

export function attachLeadingBlock(
  leading: readonly Comment[],
  text: string,
  trailing: readonly Comment[],
): string {
  const lines: string[] = [];
  appendComments(lines, leading, '');
  const bodyLines = text.split('\n');
  bodyLines[bodyLines.length - 1] = suffixTrailing(bodyLines[bodyLines.length - 1]!, trailing);
  lines.push(...bodyLines);
  return lines.join('\n');
}
