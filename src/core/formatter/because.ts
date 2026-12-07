import type { SkipClause, StringNode } from '../ast.ts';
import type { Comment } from '../lexer.ts';
import {
  CommentCursor,
  appendComments,
  escapeString,
  suffixTrailing,
} from './comments.ts';
import { formatExpr } from './expr.ts';

export function formatBecauseText(
  because: StringNode,
  decisions?: readonly StringNode[],
): string {
  const base = `because ${escapeString(because.value)}`;
  if (decisions === undefined || decisions.length === 0) return base;
  return `${base} [${decisions.map((d) => escapeString(d.value)).join(', ')}]`;
}

export function formatBecauseHeader(
  headLine: string,
  headerEndLine: number,
  because: StringNode,
  cc: CommentCursor,
  decisions?: readonly StringNode[],
): string[] {
  const pre = cc.takeLeading(because.span.start.offset);
  const sameLine: Comment[] = [];
  const between: Comment[] = [];
  for (const c of pre) {
    if (c.span.start.line <= headerEndLine) sameLine.push(c);
    else between.push(c);
  }
  if (decisions !== undefined && decisions.length > 0) {
    between.push(...cc.takeLeading(decisions[decisions.length - 1]!.span.end.offset));
  }
  const out = [suffixTrailing(headLine, sameLine)];
  appendComments(out, between, '  ');
  const endLine =
    decisions !== undefined && decisions.length > 0
      ? Math.max(because.span.end.line, ...decisions.map((d) => d.span.end.line))
      : because.span.end.line;
  out.push(
    suffixTrailing(
      `  ${formatBecauseText(because, decisions)}`,
      cc.takeSameLineTrailing(endLine),
    ),
  );
  return out;
}

export function formatSkipClause(s: SkipClause, indent: string, cc: CommentCursor): string[] {
  const out: string[] = [];
  appendComments(out, cc.takeLeading(s.span.start.offset), indent);
  out.push(
    ...formatBecauseHeader(
      `${indent}skip when ${formatExpr(s.condition, indent, cc)}`,
      s.condition.span.end.line,
      s.because,
      cc,
      s.decisions,
    ),
  );
  return out;
}
