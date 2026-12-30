import type { ExampleDecl, ExampleRunStmt, GivenStmt, LawDecl, QuantItem, StepBind, SweepDecl } from '../ast.ts';
import { formatCreateExpr } from './actions.ts';
import { formatBecauseHeader, formatBecauseText } from './because.ts';
import { CommentCursor, appendComments, escapeString, suffixTrailing } from './comments.ts';
import { formatExpr, formatFieldInitsInline, formatTypeExpr } from './expr.ts';
import { formatQualifiedName, formatTypeRef } from './patterns.ts';

export function formatQuantItem(q: QuantItem, indent = '', cc?: CommentCursor): string {
  if (q.kind === 'step') {
    let s = 'step';
    if (q.action !== undefined) {
      s += ` ${q.action.name}`;
    }
    if (q.stepParams !== undefined) {
      const pList = q.stepParams.map(sp =>
        sp.type !== undefined ? `${sp.name.name}: ${formatTypeExpr(sp.type, indent, cc)}` : sp.name.name,
      );
      s += `(${pList.join(', ')})`;
    }
    if (q.resultVar !== undefined) {
      s += ` -> ${q.resultVar.name}`;
    }
    return s;
  }
  const names = q.names.map(n => n.name).join(', ');
  if (q.domain.kind === 'state') return `${names}: state`;
  if (q.domain.kind === 'permutation') {
    return `${names}: permutation(${formatExpr(q.domain.expr, indent, cc)})`;
  }
  return `${names}: ${formatTypeExpr(q.domain.type, indent, cc)}`;
}

export function formatLawDecl(d: LawDecl, cc: CommentCursor): string {
  const mods: string[] = [d.mode];
  if (d.inductive) mods.push('inductive');
  if (d.steps !== undefined) {
    mods.push(d.steps.max !== undefined ? `steps ${d.steps.min.raw}..${d.steps.max.raw}` : `steps ${d.steps.min.raw}`);
  }
  const targetList = d.targets.map(t => (t.kind === 'tag' ? `@${t.name.name}` : t.name.name));
  const onPart = targetList.length > 0 ? ` on ${targetList.join(', ')}` : '';
  const lines: string[] = [
    ...formatBecauseHeader(
      `law ${d.name.name} [${mods.join(', ')}${onPart}]`,
      d.name.span.end.line,
      d.because,
      cc,
      d.decisions,
      d.decisionsEnd,
    ),
    '{',
  ];
  if (d.quantifiers.length > 0) {
    appendComments(lines, cc.takeLeading(d.quantifiers[0]!.span.start.offset), '  ');
    const w = d.where !== undefined ? ` where ${formatExpr(d.where, '  ', cc)}` : '';
    lines.push(`  for any ${d.quantifiers.map(q => formatQuantItem(q, '  ', cc)).join(', ')}${w}:`);
    appendComments(lines, cc.takeLeading(d.body.span.start.offset), '    ');
    lines.push(suffixTrailing(`    ${formatExpr(d.body, '    ', cc)}`, cc.takeSameLineTrailing(d.body.span.end.line)));
  } else {
    appendComments(lines, cc.takeLeading(d.body.span.start.offset), '  ');
    lines.push(suffixTrailing(`  ${formatExpr(d.body, '  ', cc)}`, cc.takeSameLineTrailing(d.body.span.end.line)));
  }
  appendComments(lines, cc.takeLeading(d.span.end.offset), '  ');
  lines.push('}');
  return lines.join('\n');
}

export function formatSweepDecl(d: SweepDecl, cc: CommentCursor): string {
  const lines: string[] = [
    ...formatBecauseHeader(
      `sweep ${d.name.name} on ${formatQualifiedName(d.target)}`,
      d.target.span.end.line,
      d.because,
      cc,
      d.decisions,
      d.decisionsEnd,
    ),
    '{',
    `  seeds [${d.seeds.map(s => escapeString(s.value)).join(', ')}]`,
    `  axes [${d.axes.map(formatQualifiedName).join(', ')}]`,
  ];
  for (const sk of d.skips) {
    appendComments(lines, cc.takeLeading(sk.span.start.offset), '  ');
    lines.push(
      suffixTrailing(
        `  skips [${sk.axes.map(formatQualifiedName).join(', ')}] ${formatBecauseText(sk.because, sk.decisions)}`,
        cc.takeSameLineTrailing(sk.span.end.line),
      ),
    );
  }
  if (d.mustStay.length > 0) {
    lines.push(`  must_stay [${d.mustStay.map(s => escapeString(s.value)).join(', ')}]`);
  }
  appendComments(lines, cc.takeLeading(d.expectExpr.span.start.offset), '  ');
  const [p1, p2, p3] = d.expectParams;
  lines.push(
    suffixTrailing(
      `  expect (${p1.name}, ${p2.name}, ${p3.name}): ${formatExpr(d.expectExpr, '  ', cc)}`,
      cc.takeSameLineTrailing(d.expectExpr.span.end.line),
    ),
  );
  appendComments(lines, cc.takeLeading(d.span.end.offset), '  ');
  lines.push('}');
  return lines.join('\n');
}

function formatGivenStmt(g: GivenStmt, cc: CommentCursor): string {
  if (g.kind === 'given_fn') {
    const qn = g.target.segments.map(s => s.name).join('::');
    const ta = g.typeArgs !== undefined && g.typeArgs.length > 0 ? `<${g.typeArgs.map(t => formatTypeExpr(t, '  ', cc)).join(', ')}>` : '';
    const args = g.args.map(a => formatExpr(a, '  ', cc)).join(', ');
    return `  given fn ${qn}${ta}(${args}) = ${formatExpr(g.value, '  ', cc)}`;
  }
  if (g.kind === 'state') {
    const prefix = g.area !== undefined ? `${g.area.name}::state` : 'state';
    return `  given ${prefix}.${g.field.name} = ${formatExpr(g.value, '  ', cc)}`;
  }
  if (g.kind === 'typed') {
    const f = g.fields !== undefined ? (g.fields.length === 0 ? ' {}' : ` { ${formatFieldInitsInline(g.fields, '  ', cc)} }`) : '';
    return `  given ${g.name.name}: ${formatTypeRef(g.typeRef)}${f}`;
  }
  const v = g.value.kind === 'CreateExpr' ? formatCreateExpr(g.value, '  ', cc) : formatExpr(g.value, '  ', cc);
  return `  given ${g.name.name} = ${v}`;
}

function formatStepBind(b: StepBind): string {
  if (b.kind === 'plain') return b.name.name;
  if (b.kind === 'none') return 'none';
  return `${b.kind}(${formatStepBind(b.inner)})`;
}

function formatExampleRunStmt(s: ExampleRunStmt, cc: CommentCursor): string {
  switch (s.kind) {
    case 'let': {
      if (s.bind !== undefined) {
        return `  let ${formatStepBind(s.bind)} = ${formatExpr(s.value, '  ', cc)}`;
      }
      const t = s.type !== undefined ? `: ${formatTypeExpr(s.type, '  ', cc)}` : '';
      return `  let ${s.name.name}${t} = ${formatExpr(s.value, '  ', cc)}`;
    }
    case 'step': {
      const b = s.bind !== undefined ? `${formatStepBind(s.bind)} = ` : '';
      return `  step ${b}${s.action.name}(${s.args.map(a => formatExpr(a, '  ', cc)).join(', ')})`;
    }
    case 'expect':
      return `  expect ${formatExpr(s.expr, '  ', cc)}`;
  }
}

export function formatExampleDecl(d: ExampleDecl, cc: CommentCursor): string {
  const lines: string[] = [
    ...formatBecauseHeader(`example ${escapeString(d.name.value)}`, d.name.span.end.line, d.because, cc, d.decisions, d.decisionsEnd),
    '{',
  ];
  for (const g of d.givens) {
    appendComments(lines, cc.takeLeading(g.span.start.offset), '  ');
    lines.push(suffixTrailing(formatGivenStmt(g, cc), cc.takeSameLineTrailing(g.span.end.line)));
  }
  for (const s of d.stmts) {
    appendComments(lines, cc.takeLeading(s.span.start.offset), '  ');
    lines.push(suffixTrailing(formatExampleRunStmt(s, cc), cc.takeSameLineTrailing(s.span.end.line)));
  }
  appendComments(lines, cc.takeLeading(d.span.end.offset), '  ');
  lines.push('}');
  return lines.join('\n');
}
