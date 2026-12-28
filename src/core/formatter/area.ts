import type { AreaClause, AreaHeader, CodecOpts, UseDecl } from '../ast.ts';
import { compareCodePoints } from '../tokens.ts';
import { CommentCursor, appendComments, escapeString, suffixTrailing } from './comments.ts';
import { formatExpr, formatParams, formatTypeExpr } from './expr.ts';
import { formatTypeRef } from './patterns.ts';

export function formatCodecOpts(opts: CodecOpts, indent: string, cc?: CommentCursor): string {
  const lines: string[] = ['with {'];
  for (const f of opts.fields) {
    appendComments(lines, cc?.takeLeading(f.span.start.offset) ?? [], `${indent}  `);
    lines.push(
      suffixTrailing(
        `${indent}  ${f.name.name}: ${formatExpr(f.value, `${indent}  `, cc)},`,
        cc?.takeSameLineTrailing(f.span.end.line) ?? [],
      ),
    );
  }
  appendComments(lines, cc?.takeLeading(opts.span.end.offset) ?? [], `${indent}  `);
  lines.push(`${indent}}`);
  return lines.join('\n');
}

function formatAreaClause(clause: AreaClause, cc: CommentCursor): string {
  switch (clause.kind) {
    case 'owns_code':
      return `  owns code ${clause.paths.map(p => escapeString(p.value)).join(', ')}`;
    case 'owns_glue': {
      const paths = clause.paths.map(p => escapeString(p.value)).join(', ');
      const roles = clause.roles
        .map(r => (r.target !== undefined ? `${r.kind}(${r.target})` : r.kind))
        .join(', ');
      return `  owns glue ${paths} implements ${roles}`;
    }
    case 'owns_enum':
      return `  owns enum ${clause.enums.map(e => e.name).join(', ')}`;
    case 'guarded':
      return `  guarded ${clause.paths.map(p => escapeString(p.value)).join(', ')}`;
    case 'imports_only': {
      const sorted = [...clause.areas].map(a => a.name).sort(compareCodePoints);
      return `  imports only ${sorted.join(', ')}`;
    }
    case 'imports_code': {
      const sorted = [...clause.areas].map(a => a.name).sort(compareCodePoints);
      return `  imports code ${sorted.join(', ')}`;
    }
    case 'reads': {
      const sorted = [...clause.areas].map(a => a.name).sort(compareCodePoints);
      return `  reads ${sorted.join(', ')}`;
    }
    case 'binds_schema': {
      const tgt = clause.forTarget !== undefined ? ` for ${clause.forTarget.name}` : '';
      const opts = clause.codecOpts !== undefined ? ` ${formatCodecOpts(clause.codecOpts, '  ', cc)}` : '';
      return `  binds schema ${formatTypeRef(clause.target)}${tgt} = ${escapeString(clause.endpoint.module.value)}::${clause.endpoint.exportName.name}${opts}`;
    }
    case 'binds_fn': {
      const sig = clause.sig !== undefined ? `(${formatParams(clause.sig.params)}) -> ${formatTypeExpr(clause.sig.returnType)}` : '';
      const tgt = clause.forTarget !== undefined ? ` for ${clause.forTarget.name}` : '';
      const opts = clause.codecOpts !== undefined ? ` ${formatCodecOpts(clause.codecOpts, '  ', cc)}` : '';
      return `  binds fn ${clause.name.name}${sig}${tgt} = ${escapeString(clause.endpoint.module.value)}::${clause.endpoint.exportName.name}${opts}`;
    }
    case 'binds_adapter': {
      const tgt = clause.forTarget !== undefined ? ` for ${clause.forTarget.name}` : '';
      const opts = clause.codecOpts !== undefined ? ` ${formatCodecOpts(clause.codecOpts, '  ', cc)}` : '';
      return `  binds adapter ${clause.name.name}${tgt} = ${escapeString(clause.endpoint.module.value)}::${clause.endpoint.exportName.name}${opts}`;
    }
    case 'codec':
      return `  codec ${formatCodecOpts(clause.codecOpts, '  ', cc)}`;
  }
}

export function formatAreaHeader(area: AreaHeader, cc: CommentCursor): string {
  const lines: string[] = [];
  const headLine = suffixTrailing(
    `${area.isFragment ? 'fragment area' : 'area'} ${area.name.name}`,
    cc.takeSameLineTrailing(area.name.span.end.line),
  );
  lines.push(headLine);
  for (const c of area.clauses) {
    appendComments(lines, cc.takeLeading(c.span.start.offset), '  ');
    const cText = formatAreaClause(c, cc);
    const cLines = cText.split('\n');
    cLines[cLines.length - 1] = suffixTrailing(cLines[cLines.length - 1]!, cc.takeSameLineTrailing(c.span.end.line));
    lines.push(...cLines);
  }
  return lines.join('\n');
}

export function formatUseDecl(u: UseDecl): string {
  if (u.braced || u.symbols.length !== 1) {
    const sorted = [...u.symbols].map(s => s.name).sort(compareCodePoints);
    return `use ${u.area.name}::{ ${sorted.join(', ')} }`;
  }
  return `use ${u.area.name}::${u.symbols[0]!.name}`;
}
