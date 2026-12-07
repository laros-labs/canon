import type { ActionDecl, CreateExpr, EffectStmt } from '../ast.ts';
import { formatBecauseHeader } from './because.ts';
import { CommentCursor, appendComments, suffixTrailing } from './comments.ts';
import { formatExpr, formatHeaderExpr, formatParams, formatTypeExpr } from './expr.ts';
import { formatTypeRef } from './patterns.ts';

export function formatCreateExpr(c: CreateExpr, indent: string, cc?: CommentCursor): string {
  if (c.fields.length === 0) {
    return `create ${c.entityName.name} {}`;
  }
  const lines: string[] = [`create ${c.entityName.name} {`];
  for (const f of c.fields) {
    appendComments(lines, cc?.takeLeading(f.span.start.offset) ?? [], `${indent}  `);
    lines.push(
      suffixTrailing(
        `${indent}  ${f.name.name}: ${formatExpr(f.value, `${indent}  `, cc)},`,
        cc?.takeSameLineTrailing(f.span.end.line) ?? [],
      ),
    );
  }
  appendComments(lines, cc?.takeLeading(c.span.end.offset) ?? [], `${indent}  `);
  lines.push(`${indent}}`);
  return lines.join('\n');
}

function formatEffectStmt(eff: EffectStmt, indent: string, cc: CommentCursor): string[] {
  const lines: string[] = [];
  appendComments(lines, cc.takeLeading(eff.span.start.offset), indent);
  switch (eff.kind) {
    case 'assign': {
      const root = eff.target.root === 'state' ? 'state' : eff.target.root.name;
      lines.push(
        suffixTrailing(
          `${indent}${root}.${eff.target.field.name} := ${formatExpr(eff.value, indent, cc)}`,
          cc.takeSameLineTrailing(eff.span.end.line),
        ),
      );
      return lines;
    }
    case 'destroy':
      lines.push(
        suffixTrailing(
          `${indent}destroy ${eff.target.name}`,
          cc.takeSameLineTrailing(eff.span.end.line),
        ),
      );
      return lines;
    case 'if': {
      lines.push(
        suffixTrailing(
          `${indent}if ${formatHeaderExpr(eff.condition, indent, cc)} {`,
          cc.takeSameLineTrailing(eff.condition.span.end.line),
        ),
      );
      for (const s of eff.thenEffects) {
        lines.push(...formatEffectStmt(s, `${indent}  `, cc));
      }
      if (eff.thenEndOffset !== undefined) {
        appendComments(lines, cc.takeLeading(eff.thenEndOffset), `${indent}  `);
      }
      if (eff.elseEffects !== undefined) {
        lines.push(`${indent}} else {`);
        for (const s of eff.elseEffects) {
          lines.push(...formatEffectStmt(s, `${indent}  `, cc));
        }
      }
      appendComments(lines, cc.takeLeading(eff.span.end.offset), `${indent}  `);
      lines.push(suffixTrailing(`${indent}}`, cc.takeSameLineTrailing(eff.span.end.line)));
      return lines;
    }
    case 'for_each': {
      const w = eff.where !== undefined ? ` where ${formatHeaderExpr(eff.where, indent, cc)}` : '';
      const headLine = eff.where !== undefined ? eff.where.span.end.line : eff.entityRef.span.end.line;
      lines.push(
        suffixTrailing(
          `${indent}for each ${eff.item.name}: ${formatTypeRef(eff.entityRef)}${w} {`,
          cc.takeSameLineTrailing(headLine),
        ),
      );
      for (const s of eff.effects) {
        lines.push(...formatEffectStmt(s, `${indent}  `, cc));
      }
      appendComments(lines, cc.takeLeading(eff.span.end.offset), `${indent}  `);
      lines.push(suffixTrailing(`${indent}}`, cc.takeSameLineTrailing(eff.span.end.line)));
      return lines;
    }
  }
}

export function formatActionDecl(d: ActionDecl, cc: CommentCursor): string {
  const ret = d.returnType !== undefined ? ` -> ${formatTypeExpr(d.returnType)}` : '';
  const err = d.errorType !== undefined ? ` ! ${formatTypeExpr(d.errorType)}` : '';
  const headLine = (d.errorType ?? d.returnType ?? d.name).span.end.line;
  const lines: string[] = [
    ...formatBecauseHeader(
      `action ${d.name.name}(${formatParams(d.params)})${ret}${err}`,
      headLine,
      d.because,
      cc,
      d.decisions,
      d.decisionsEnd,
    ),
    '{',
  ];
  for (const req of d.requires) {
    appendComments(lines, cc.takeLeading(req.span.start.offset), '  ');
    lines.push(
      suffixTrailing(
        `  requires ${formatExpr(req, '  ', cc)}`,
        cc.takeSameLineTrailing(req.span.end.line),
      ),
    );
  }
  for (const l of d.lets) {
    appendComments(lines, cc.takeLeading(l.span.start.offset), '  ');
    const t = l.type !== undefined ? `: ${formatTypeExpr(l.type, '  ', cc)}` : '';
    const v =
      l.value.kind === 'CreateExpr'
        ? formatCreateExpr(l.value, '  ', cc)
        : formatExpr(l.value, '  ', cc);
    lines.push(suffixTrailing(`  let ${l.name.name}${t} = ${v}`, cc.takeSameLineTrailing(l.span.end.line)));
  }
  for (const ref of d.refuses) {
    appendComments(lines, cc.takeLeading(ref.span.start.offset), '  ');
    lines.push(
      suffixTrailing(
        `  refuse when ${formatExpr(ref.condition, '  ', cc)} => ${formatExpr(ref.errorExpr, '  ', cc)}`,
        cc.takeSameLineTrailing(ref.span.end.line),
      ),
    );
  }
  for (const eff of d.effects) {
    lines.push(...formatEffectStmt(eff, '  ', cc));
  }
  if (d.returnExpr !== undefined) {
    appendComments(lines, cc.takeLeading(d.returnExpr.span.start.offset), '  ');
    lines.push(
      suffixTrailing(
        `  return ${formatExpr(d.returnExpr, '  ', cc)}`,
        cc.takeSameLineTrailing(d.returnExpr.span.end.line),
      ),
    );
  }
  appendComments(lines, cc.takeLeading(d.span.end.offset), '  ');
  lines.push('}');
  return lines.join('\n');
}
