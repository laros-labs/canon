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
