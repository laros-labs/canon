import type { SkipClause, StringNode } from '../ast.ts';
import type { Position } from '../diagnostics.ts';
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
  decisionsEnd?: Position,
): string[] {
  const pre = cc.takeLeading(because.span.start.offset);
  const sameLine: Comment[] = [];
  const between: Comment[] = [];
  for (const c of pre) {
    if (c.span.start.line <= headerEndLine) sameLine.push(c);
    else between.push(c);
  }
  const trailing: Comment[] = [];
  if (decisions !== undefined && decisions.length > 0) {
    const lastEnd = decisions[decisions.length - 1]!.span.end;
    between.push(...cc.takeLeading(lastEnd.offset));
    if (decisionsEnd !== undefined && decisionsEnd.line > lastEnd.line) {
      trailing.push(...cc.takeSameLineTrailing(lastEnd.line));
    }
    if (decisionsEnd !== undefined) {
      between.push(...cc.takeLeading(decisionsEnd.offset));
    }
  } else if (decisionsEnd !== undefined) {
    between.push(...cc.takeLeading(decisionsEnd.offset));
  }
  const out = [suffixTrailing(headLine, sameLine)];
  appendComments(out, between, '  ');
  const endLine =
    decisions !== undefined && decisions.length > 0
      ? Math.max(
          because.span.end.line,
          decisionsEnd?.line ?? 0,
          ...decisions.map((d) => d.span.end.line),
        )
      : Math.max(because.span.end.line, decisionsEnd?.line ?? 0);
  trailing.push(...cc.takeSameLineTrailing(endLine));
  out.push(
    suffixTrailing(
      `  ${formatBecauseText(because, decisions)}`,
      trailing,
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
      s.decisions !== undefined ? s.span.end : undefined,
    ),
  );
  return out;
}
