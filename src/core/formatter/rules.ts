import type { AssumeDecl, GridDecl, InvariantDecl, RuleDecl } from '../ast.ts';
import { formatBecauseHeader, formatSkipClause } from './because.ts';
import { CommentCursor, appendComments, displayWidth, padEndDisplay, suffixTrailing } from './comments.ts';
import { formatExpr, formatOutcome, formatParams, formatTypeExpr } from './expr.ts';
import { formatPattern } from './patterns.ts';

function formatConstraintDecl(head: string, decl: AssumeDecl | InvariantDecl, cc: CommentCursor): string {
  const lines = [...formatBecauseHeader(head, decl.name.span.end.line, decl.because, cc, decl.decisions, decl.decisionsEnd), '{'];
  appendComments(lines, cc.takeLeading(decl.expr.span.start.offset), '  ');
  lines.push(suffixTrailing(`  ${formatExpr(decl.expr, '  ', cc)}`, cc.takeSameLineTrailing(decl.expr.span.end.line)));
  appendComments(lines, cc.takeLeading(decl.span.end.offset), '  ');
  lines.push('}');
  return lines.join('\n');
}

export function formatAssumeDecl(d: AssumeDecl, cc: CommentCursor): string {
  return formatConstraintDecl(`assume ${d.name.name}`, d, cc);
}

export function formatInvariantDecl(d: InvariantDecl, cc: CommentCursor): string {
  const ind = d.inductive ? ' [inductive]' : '';
  return formatConstraintDecl(`invariant ${d.name.name}${ind}`, d, cc);
}

export function formatRuleDecl(d: RuleDecl, cc: CommentCursor): string {
  const ghost = d.isGhost ? 'ghost ' : '';
  const rec = d.isRec ? 'rec ' : '';
  const tp = d.typeParams !== undefined && d.typeParams.length > 0 ? `<${d.typeParams.map(t => t.name).join(', ')}>` : '';
  const depth = d.maxDepthRef !== undefined ? ` depth ${d.maxDepthRef.name}` : d.maxDepth !== undefined ? ` depth ${d.maxDepth.raw}` : '';
  const prio = d.byPriority ? ' by priority' : '';
  const head = `${ghost}${rec}rule ${d.name.name}${tp}(${formatParams(d.params)}) -> ${formatTypeExpr(d.returnType)}${depth}${prio}`;
  const endLine = d.maxDepthRef?.span.end.line ?? d.maxDepth?.span.end.line ?? d.returnType.span.end.line;
  const headerLines = formatBecauseHeader(head, endLine, d.because, cc, d.decisions, d.decisionsEnd);

  if (d.body.kind === 'expr') {
    const lines: string[] = [...headerLines];
    appendComments(lines, cc.takeLeading(d.body.expr.span.start.offset), '  ');
    lines.push(suffixTrailing(`  = ${formatExpr(d.body.expr, '  ', cc)}`, cc.takeSameLineTrailing(d.body.expr.span.end.line)));
    return lines.join('\n');
  }

  const lines: string[] = [...headerLines, '{'];
  for (const s of d.body.skips) {
    lines.push(...formatSkipClause(s, '  ', cc));
  }
  for (const w of d.body.whens) {
    appendComments(lines, cc.takeLeading(w.span.start.offset), '  ');
    lines.push(
      suffixTrailing(
        `  when ${formatExpr(w.condition, '  ', cc)} => ${formatOutcome(w.outcome, '  ', cc)}`,
        cc.takeSameLineTrailing(w.span.end.line),
      ),
    );
  }
  if (d.body.otherwise !== undefined) {
    appendComments(lines, cc.takeLeading(d.body.otherwise.span.start.offset), '  ');
    lines.push(
      suffixTrailing(
        `  otherwise => ${formatOutcome(d.body.otherwise, '  ', cc)}`,
        cc.takeSameLineTrailing(d.body.otherwise.span.end.line),
      ),
    );
  }
  appendComments(lines, cc.takeLeading(d.span.end.offset), '  ');
  lines.push('}');
  return lines.join('\n');
}

export function formatGridDecl(d: GridDecl, cc: CommentCursor): string {
  const lines: string[] = [
    ...formatBecauseHeader(
      `grid ${d.name.name}(${formatParams(d.params)}) -> ${formatTypeExpr(d.returnType)}`,
      d.returnType.span.end.line,
      d.because,
      cc,
      d.decisions,
      d.decisionsEnd,
    ),
    '{',
  ];
  for (const s of d.skips) {
    lines.push(...formatSkipClause(s, '  ', cc));
  }

  const numCols = d.params.length;
  const colWidths = new Array<number>(numCols).fill(0);
  const headerNames = d.headerParams.map(h => h.name);
  for (let c = 0; c < numCols; c++) {
    colWidths[c] = Math.max(colWidths[c] ?? 0, displayWidth(headerNames[c] ?? ''));
  }

  const formattedRows = d.rows.map(row => ({
    row,
    pats: row.patterns.map(formatPattern),
    outMeasure: `=> ${formatOutcome(row.outcome, '  ')}`,
  }));

  for (const item of formattedRows) {
    for (let c = 0; c < numCols; c++) {
      colWidths[c] = Math.max(colWidths[c] ?? 0, displayWidth(item.pats[c] ?? ''));
    }
  }

  const headerOut = `=> ${d.outcomeLabel.name}`;
  let outWidth = displayWidth(headerOut);
  for (const item of formattedRows) {
    if (!item.outMeasure.includes('\n')) {
      outWidth = Math.max(outWidth, displayWidth(item.outMeasure));
    }
  }

  if (d.headerParams.length > 0) {
    appendComments(lines, cc.takeLeading(d.headerParams[0]!.span.start.offset), '  ');
  }
  const headerCells = headerNames.map((h, c) => padEndDisplay(h, colWidths[c] ?? displayWidth(h)));
  lines.push(
    suffixTrailing(
      `  | ${headerCells.join(' | ')} | ${padEndDisplay(headerOut, outWidth)} |`,
      cc.takeSameLineTrailing(d.outcomeLabel.span.end.line),
    ),
  );

  for (const item of formattedRows) {
    appendComments(lines, cc.takeLeading(item.row.span.start.offset), '  ');
    const cells = item.pats.map((p, c) => padEndDisplay(p, colWidths[c] ?? displayWidth(p)));
    const outText = `=> ${formatOutcome(item.row.outcome, '  ', cc)}`;
    const paddedOut = outText.includes('\n') ? outText : padEndDisplay(outText, outWidth);
    lines.push(suffixTrailing(`  | ${cells.join(' | ')} | ${paddedOut} |`, cc.takeSameLineTrailing(item.row.span.end.line)));
  }

  appendComments(lines, cc.takeLeading(d.span.end.offset), '  ');
  lines.push('}');
  return lines.join('\n');
}
