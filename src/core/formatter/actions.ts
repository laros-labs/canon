import type {
  ActionDecl,
  CheckDecl,
  ChooseExpr,
  CreateEachExpr,
  CreateExpr,
  EffectDecl,
  EffectStmt,
  FieldInit,
  IdentNode,
  PreEffectStmt,
  QueryDecl,
  TypeExpr,
} from '../ast.ts';
import { formatBecauseHeader } from './because.ts';
import { CommentCursor, appendComments, escapeString, suffixTrailing } from './comments.ts';
import { formatExpr, formatHeaderExpr, formatParams, formatTypeExpr } from './expr.ts';
import { formatQualifiedName, formatTypeRef } from './patterns.ts';

function formatBlockInits(header: string, fields: readonly FieldInit[], indent: string, endOffset: number, cc?: CommentCursor): string {
  if (fields.length === 0) return `${header} {}`;
  const lines: string[] = [`${header} {`];
  for (const f of fields) {
    appendComments(lines, cc?.takeLeading(f.span.start.offset) ?? [], `${indent}  `);
    lines.push(
      suffixTrailing(
        `${indent}  ${f.name.name}: ${formatExpr(f.value, `${indent}  `, cc)},`,
        cc?.takeSameLineTrailing(f.span.end.line) ?? [],
      ),
    );
  }
  appendComments(lines, cc?.takeLeading(endOffset) ?? [], `${indent}  `);
  lines.push(`${indent}}`);
  return lines.join('\n');
}

export function formatCreateExpr(c: CreateExpr, indent: string, cc?: CommentCursor): string {
  const base = formatBlockInits(
    `create ${formatTypeRef(c.entityRef)}`,
    c.fields,
    indent,
    c.when?.span.start.offset ?? c.span.end.offset,
    cc,
  );
  return c.when !== undefined ? `${base} when ${formatExpr(c.when, indent, cc)}` : base;
}

function formatCreateEachExpr(c: CreateEachExpr, indent: string, cc?: CommentCursor): string {
  return formatBlockInits(
    `create_each ${c.item.name} in ${formatExpr(c.iter, indent, cc)} => ${formatTypeRef(c.entityRef)}`,
    c.fields,
    indent,
    c.span.end.offset,
    cc,
  );
}

function formatChooseExpr(c: ChooseExpr, indent: string, cc?: CommentCursor): string {
  const dom = c.domain.kind === 'type' ? `: ${formatTypeExpr(c.domain.type, indent, cc)}` : ` in ${formatExpr(c.domain.expr, indent, cc)}`;
  const wh = c.where !== undefined ? ` where ${formatExpr(c.where, indent, cc)}` : '';
  return `choose ${c.item.name}${dom}${wh}`;
}

export function formatLetValue(
  v: CreateExpr | CreateEachExpr | ChooseExpr | Parameters<typeof formatExpr>[0],
  indent: string,
  cc?: CommentCursor,
): string {
  if (v.kind === 'CreateExpr') return formatCreateExpr(v, indent, cc);
  if (v.kind === 'CreateEachExpr') return formatCreateEachExpr(v, indent, cc);
  if (v.kind === 'ChooseExpr') return formatChooseExpr(v, indent, cc);
  return formatExpr(v, indent, cc);
}

function formatPreEffectStmt(pe: PreEffectStmt, indent: string, cc: CommentCursor): string[] {
  const lines: string[] = [];
  appendComments(lines, cc.takeLeading(pe.span.start.offset), indent);
  if (pe.kind === 'let') {
    const t = pe.stmt.type !== undefined ? `: ${formatTypeExpr(pe.stmt.type, indent, cc)}` : '';
    lines.push(
      suffixTrailing(
        `${indent}let ${pe.stmt.name.name}${t} = ${formatLetValue(pe.stmt.value, indent, cc)}`,
        cc.takeSameLineTrailing(pe.span.end.line),
      ),
    );
  } else if (pe.kind === 'refuse') {
    lines.push(
      suffixTrailing(
        `${indent}refuse when ${formatExpr(pe.clause.condition, indent, cc)} => ${formatExpr(pe.clause.errorExpr, indent, cc)}`,
        cc.takeSameLineTrailing(pe.span.end.line),
      ),
    );
  } else {
    lines.push(
      suffixTrailing(
        `${indent}check ${formatQualifiedName(pe.target)}(${pe.args.map(a => formatExpr(a, indent, cc)).join(', ')})`,
        cc.takeSameLineTrailing(pe.span.end.line),
      ),
    );
  }
  return lines;
}

function formatEffectStmt(eff: EffectStmt, indent: string, cc: CommentCursor): string[] {
  const lines: string[] = [];
  appendComments(lines, cc.takeLeading(eff.span.start.offset), indent);
  switch (eff.kind) {
    case 'assign': {
      const root =
        eff.target.root === 'state' ? (eff.target.area !== undefined ? `${eff.target.area.name}::state` : 'state') : eff.target.root.name;
      lines.push(
        suffixTrailing(
          `${indent}${root}.${eff.target.field.name} := ${formatExpr(eff.value, indent, cc)}`,
          cc.takeSameLineTrailing(eff.span.end.line),
        ),
      );
      return lines;
    }
    case 'destroy':
      lines.push(suffixTrailing(`${indent}destroy ${eff.target.name}`, cc.takeSameLineTrailing(eff.span.end.line)));
      return lines;
    case 'effect_call':
      lines.push(
        suffixTrailing(
          `${indent}effect ${formatQualifiedName(eff.target)}(${eff.args.map(a => formatExpr(a, indent, cc)).join(', ')})`,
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
      for (const s of eff.thenEffects) lines.push(...formatEffectStmt(s, `${indent}  `, cc));
      if (eff.thenEndOffset !== undefined) appendComments(lines, cc.takeLeading(eff.thenEndOffset), `${indent}  `);
      if (eff.elseEffects !== undefined) {
        lines.push(`${indent}} else {`);
        for (const s of eff.elseEffects) lines.push(...formatEffectStmt(s, `${indent}  `, cc));
      }
      appendComments(lines, cc.takeLeading(eff.span.end.offset), `${indent}  `);
      lines.push(suffixTrailing(`${indent}}`, cc.takeSameLineTrailing(eff.span.end.line)));
      return lines;
    }
    case 'for_each': {
      const w = eff.where !== undefined ? ` where ${formatHeaderExpr(eff.where, indent, cc)}` : '';
      const headLine = eff.where !== undefined ? eff.where.span.end.line : eff.entityRef.span.end.line;
      lines.push(
        suffixTrailing(`${indent}for each ${eff.item.name}: ${formatTypeRef(eff.entityRef)}${w} {`, cc.takeSameLineTrailing(headLine)),
      );
      for (const s of eff.effects) lines.push(...formatEffectStmt(s, `${indent}  `, cc));
      appendComments(lines, cc.takeLeading(eff.span.end.offset), `${indent}  `);
      lines.push(suffixTrailing(`${indent}}`, cc.takeSameLineTrailing(eff.span.end.line)));
      return lines;
    }
    case 'for_each_in': {
      lines.push(
        suffixTrailing(
          `${indent}for each ${eff.item.name} in ${formatHeaderExpr(eff.iter, indent, cc)} {`,
          cc.takeSameLineTrailing(eff.iter.span.end.line),
        ),
      );
      for (const s of eff.effects) lines.push(...formatEffectStmt(s, `${indent}  `, cc));
      appendComments(lines, cc.takeLeading(eff.span.end.offset), `${indent}  `);
      lines.push(suffixTrailing(`${indent}}`, cc.takeSameLineTrailing(eff.span.end.line)));
      return lines;
    }
    case 'ghost_block': {
      lines.push(`${indent}ghost {`);
      for (const s of eff.effects) lines.push(...formatEffectStmt(s, `${indent}  `, cc));
      appendComments(lines, cc.takeLeading(eff.span.end.offset), `${indent}  `);
      lines.push(suffixTrailing(`${indent}}`, cc.takeSameLineTrailing(eff.span.end.line)));
      return lines;
    }
    case 'hole': {
      const q = eff.question !== undefined ? `?(${escapeString(eff.question.value)})` : '?';
      lines.push(suffixTrailing(`${indent}${q}`, cc.takeSameLineTrailing(eff.span.end.line)));
      return lines;
    }
  }
}

function callablePrefix(
  isEnv: boolean,
  tags: readonly IdentNode[],
  kindKw: string,
  name: IdentNode,
  params: string,
  retT?: TypeExpr,
  errT?: TypeExpr,
): string {
  const parts: string[] = [];
  if (isEnv) parts.push('env');
  for (const t of tags) parts.push(`@${t.name}`);
  const ret = retT !== undefined ? ` -> ${formatTypeExpr(retT)}` : '';
  const err = errT !== undefined ? ` ! ${formatTypeExpr(errT)}` : '';
  parts.push(`${kindKw} ${name.name}(${params})${ret}${err}`);
  return parts.join(' ');
}

function formatCallableDeclShell(
  prefix: string,
  headLine: number,
  decl: Pick<ActionDecl | QueryDecl | CheckDecl | EffectDecl, 'because' | 'decisions' | 'decisionsEnd' | 'span'>,
  bodyLines: readonly string[],
  cc: CommentCursor,
): string {
  const lines: string[] = [
    ...formatBecauseHeader(prefix, headLine, decl.because, cc, decl.decisions, decl.decisionsEnd),
    '{',
    ...bodyLines,
  ];
  appendComments(lines, cc.takeLeading(decl.span.end.offset), '  ');
  lines.push('}');
  return lines.join('\n');
}

function formatExecutableBody(
  requires: ActionDecl['requires'],
  preEffects: ActionDecl['preEffects'],
  effects: ActionDecl['effects'],
  returnExpr: ActionDecl['returnExpr'],
  cc: CommentCursor,
): string[] {
  const bodyLines: string[] = [];
  for (const req of requires) {
    appendComments(bodyLines, cc.takeLeading(req.span.start.offset), '  ');
    bodyLines.push(suffixTrailing(`  requires ${formatExpr(req, '  ', cc)}`, cc.takeSameLineTrailing(req.span.end.line)));
  }
  for (const pe of preEffects) bodyLines.push(...formatPreEffectStmt(pe, '  ', cc));
  for (const eff of effects) bodyLines.push(...formatEffectStmt(eff, '  ', cc));
  if (returnExpr !== undefined) {
    appendComments(bodyLines, cc.takeLeading(returnExpr.span.start.offset), '  ');
    bodyLines.push(suffixTrailing(`  return ${formatExpr(returnExpr, '  ', cc)}`, cc.takeSameLineTrailing(returnExpr.span.end.line)));
  }
  return bodyLines;
}

export function formatActionDecl(d: ActionDecl, cc: CommentCursor): string {
  const headLine = (d.errorType ?? d.returnType ?? d.name).span.end.line;
  return formatCallableDeclShell(
    callablePrefix(d.isEnv, d.tags, 'action', d.name, formatParams(d.params), d.returnType, d.errorType),
    headLine,
    d,
    formatExecutableBody(d.requires, d.preEffects, d.effects, d.returnExpr, cc),
    cc,
  );
}

export function formatQueryDecl(d: QueryDecl, cc: CommentCursor): string {
  const headLine = (d.errorType ?? d.returnType ?? d.name).span.end.line;
  return formatCallableDeclShell(
    callablePrefix(false, d.tags, 'query', d.name, formatParams(d.params), d.returnType, d.errorType),
    headLine,
    d,
    formatExecutableBody(d.requires, d.preEffects, [], d.returnExpr, cc),
    cc,
  );
}

export function formatCheckDecl(d: CheckDecl, cc: CommentCursor): string {
  return formatCallableDeclShell(
    `check ${d.name.name}(${formatParams(d.params)}) ! ${formatTypeExpr(d.errorType)}`,
    d.errorType.span.end.line,
    d,
    formatExecutableBody([], d.preEffects, [], undefined, cc),
    cc,
  );
}

export function formatEffectDecl(d: EffectDecl, cc: CommentCursor): string {
  return formatCallableDeclShell(
    `effect ${d.name.name}(${formatParams(d.params)})`,
    d.name.span.end.line,
    d,
    formatExecutableBody([], [], d.effects, undefined, cc),
    cc,
  );
}
