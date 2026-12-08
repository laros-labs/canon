import type { AssumeDecl, GridDecl, InvariantDecl, RuleDecl } from '../ast.ts';
import { formatBecauseHeader, formatSkipClause } from './because.ts';
import {
  CommentCursor,
  appendComments,
  displayWidth,
  padEndDisplay,
  suffixTrailing,
} from './comments.ts';
import { formatExpr, formatOutcome, formatParams, formatTypeExpr } from './expr.ts';
import { formatPattern } from './patterns.ts';

export function formatAssumeDecl(d: AssumeDecl, cc: CommentCursor): string {
  const lines = [
    ...formatBecauseHeader(
      `assume ${d.name.name}`,
      d.name.span.end.line,
      d.because,
      cc,
      d.decisions,
      d.decisionsEnd,
    ),
    '{',
  ];
  appendComments(lines, cc.takeLeading(d.expr.span.start.offset), '  ');
  lines.push(
    suffixTrailing(
      `  ${formatExpr(d.expr, '  ', cc)}`,
      cc.takeSameLineTrailing(d.expr.span.end.line),
    ),
  );
  appendComments(lines, cc.takeLeading(d.span.end.offset), '  ');
  lines.push('}');
  return lines.join('\n');
}

export function formatInvariantDecl(d: InvariantDecl, cc: CommentCursor): string {
  const ind = d.inductive ? ' [inductive]' : '';
  const lines = [
    ...formatBecauseHeader(
      `invariant ${d.name.name}${ind}`,
      d.name.span.end.line,
      d.because,
      cc,
      d.decisions,
      d.decisionsEnd,
    ),
    '{',
  ];
  appendComments(lines, cc.takeLeading(d.expr.span.start.offset), '  ');
  lines.push(
    suffixTrailing(
      `  ${formatExpr(d.expr, '  ', cc)}`,
      cc.takeSameLineTrailing(d.expr.span.end.line),
    ),
  );
  appendComments(lines, cc.takeLeading(d.span.end.offset), '  ');
  lines.push('}');
  return lines.join('\n');
}

export function formatRuleDecl(d: RuleDecl, cc: CommentCursor): string {
  const tp = d.typeParams !== undefined && d.typeParams.length > 0
    ? `<${d.typeParams.map((t) => t.name).join(', ')}>`
    : '';
  const prio = d.byPriority ? ' by priority' : '';
  const head = `rule ${d.name.name}${tp}(${formatParams(d.params)}) -> ${formatTypeExpr(d.returnType)}${prio}`;
  const headerLines = formatBecauseHeader(
    head,
    d.returnType.span.end.line,
    d.because,
    cc,
    d.decisions,
    d.decisionsEnd,
  );

  if (d.body.kind === 'expr') {
    const lines: string[] = [...headerLines];
    appendComments(lines, cc.takeLeading(d.body.expr.span.start.offset), '  ');
    lines.push(
      suffixTrailing(
        `  = ${formatExpr(d.body.expr, '  ', cc)}`,
        cc.takeSameLineTrailing(d.body.expr.span.end.line),
      ),
    );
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
  const headerNames = d.headerParams.map((h) => h.name);
  for (let c = 0; c < numCols; c++) {
    colWidths[c] = Math.max(colWidths[c] ?? 0, displayWidth(headerNames[c] ?? ''));
  }

  const formattedRows = d.rows.map((row) => ({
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
  const headerCells = headerNames.map((h, c) =>
    padEndDisplay(h, colWidths[c] ?? displayWidth(h)),
  );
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
    lines.push(
      suffixTrailing(
        `  | ${cells.join(' | ')} | ${paddedOut} |`,
        cc.takeSameLineTrailing(item.row.span.end.line),
      ),
    );
  }

  appendComments(lines, cc.takeLeading(d.span.end.offset), '  ');
  lines.push('}');
  return lines.join('\n');
}
