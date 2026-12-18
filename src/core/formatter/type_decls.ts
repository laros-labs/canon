import type {
  AtomDecl,
  EntityDecl,
  EnumDecl,
  FieldDecl,
  IdentNode,
  IntNode,
  LatticeDecl,
  RecordDecl,
  StateDecl,
  TypeDecl,
} from '../ast.ts';
import { CommentCursor, appendComments, suffixTrailing } from './comments.ts';
import { formatExpr, formatTypeExpr } from './expr.ts';

function formatRecGenericHeader(
  kw: string,
  name: string,
  isRec?: boolean,
  typeParams?: readonly IdentNode[],
  maxDepth?: IntNode,
): string {
  const rec = isRec ? 'rec ' : '';
  const tp = typeParams !== undefined && typeParams.length > 0
    ? `<${typeParams.map((t) => t.name).join(', ')}>`
    : '';
  const dep = maxDepth !== undefined ? ` depth ${maxDepth.raw}` : '';
  return `${rec}${kw} ${name}${tp}${dep}`;
}

export function formatLatticeDecl(d: LatticeDecl): string {
  if (d.chains !== undefined) {
    return `lattice ${d.name.name} { ${d.chains.map((ch) => ch.map((r) => r.name).join(' < ')).join(', ')} }`;
  }
  return `lattice ${d.name.name} = ${d.rungs.map((r) => r.name).join(' < ')}`;
}

export function formatEnumDecl(d: EnumDecl, cc: CommentCursor): string {
  const lines: string[] = [
    suffixTrailing(
      `enum ${d.name.name} = ${d.variants.map((v) => v.name).join(' | ')}`,
      cc.takeSameLineTrailing(d.variants[d.variants.length - 1]!.span.end.line),
    ),
  ];
  for (const sub of d.subDecls) {
    appendComments(lines, cc.takeLeading(sub.span.start.offset), '  ');
    if (sub.kind === 'subset') {
      lines.push(
        suffixTrailing(
          `  subset ${sub.name.name} = ${sub.members.map((m) => m.name).join(' | ')}`,
          cc.takeSameLineTrailing(sub.span.end.line),
        ),
      );
    } else {
      lines.push(`  partition ${sub.name.name} {`);
      for (const arm of sub.arms) {
        appendComments(lines, cc.takeLeading(arm.span.start.offset), '    ');
        lines.push(
          suffixTrailing(
            `    ${arm.name.name} = ${arm.members.map((m) => m.name).join(' | ')},`,
            cc.takeSameLineTrailing(arm.span.end.line),
          ),
        );
      }
      appendComments(lines, cc.takeLeading(sub.span.end.offset), '    ');
      lines.push(suffixTrailing('  }', cc.takeSameLineTrailing(sub.span.end.line)));
    }
  }
  return lines.join('\n');
}

function formatFieldDeclLine(f: FieldDecl, indent: string): string {
  return `${indent}${f.name.name}: ${formatTypeExpr(f.type, indent)}`;
}

export function formatRecordDecl(d: RecordDecl, cc: CommentCursor): string {
  const head = formatRecGenericHeader('record', d.name.name, d.isRec, d.typeParams, d.maxDepth);
  if (d.fields.length === 0) return `${head} {}`;
  const lines: string[] = [`${head} {`];
  for (const f of d.fields) {
    appendComments(lines, cc.takeLeading(f.span.start.offset), '  ');
    lines.push(suffixTrailing(formatFieldDeclLine(f, '  '), cc.takeSameLineTrailing(f.span.end.line)));
  }
  appendComments(lines, cc.takeLeading(d.span.end.offset), '  ');
  lines.push('}');
  return lines.join('\n');
}

export function formatTypeDecl(d: TypeDecl): string {
  if (d.def.kind === 'opaque') {
    return `opaque type ${d.name.name}`;
  }
  const head = formatRecGenericHeader('type', d.name.name, d.isRec, d.typeParams, d.maxDepth);
  if (d.def.kind === 'union') {
    const vs = d.def.variants.map((v) =>
      v.payload.length === 0
        ? v.name.name
        : `${v.name.name}(${v.payload.map((p) => formatTypeExpr(p)).join(', ')})`,
    );
    return `${head} = ${vs.join(' | ')}`;
  }
  const w = d.def.where !== undefined ? ` where ${formatExpr(d.def.where)}` : '';
  return `${head} = ${formatTypeExpr(d.def.base)}${w}`;
}

export function formatAtomDecl(d: AtomDecl, cc: CommentCursor): string {
  const b = d.bound !== undefined ? ` bound ${d.bound.raw}` : '';
  if (!d.hasBraces && d.fields.length === 0) {
    return `atom ${d.name.name}${b}`;
  }
  if (d.fields.length === 0) {
    return `atom ${d.name.name}${b} {}`;
  }
  const lines = [`atom ${d.name.name}${b} {`];
  for (const f of d.fields) {
    appendComments(lines, cc.takeLeading(f.span.start.offset), '  ');
    lines.push(suffixTrailing(formatFieldDeclLine(f, '  '), cc.takeSameLineTrailing(f.span.end.line)));
  }
  appendComments(lines, cc.takeLeading(d.span.end.offset), '  ');
  lines.push('}');
  return lines.join('\n');
}

export function formatEntityDecl(d: EntityDecl, cc: CommentCursor): string {
  const b = d.bound !== undefined ? ` bound ${d.bound.raw}` : '';
  const lines = [`entity ${d.name.name}${b} {`];
  for (const f of d.fields) {
    appendComments(lines, cc.takeLeading(f.span.start.offset), '  ');
    const mut = f.explicitMutability ? `${f.mutability} ` : '';
    lines.push(
      suffixTrailing(
        `  ${mut}${f.name.name}: ${formatTypeExpr(f.type, '  ')}${f.defaultValue !== undefined ? ` = ${formatExpr(f.defaultValue, '  ')}` : ''}`,
        cc.takeSameLineTrailing(f.span.end.line),
      ),
    );
  }
  appendComments(lines, cc.takeLeading(d.span.end.offset), '  ');
  lines.push('}');
  return lines.join('\n');
}

export function formatStateDecl(d: StateDecl, cc: CommentCursor): string {
  const lines = ['state {'];
  for (const f of d.fields) {
    appendComments(lines, cc.takeLeading(f.span.start.offset), '  ');
    lines.push(
      suffixTrailing(
        `  ${f.name.name}: ${formatTypeExpr(f.type, '  ')} = ${formatExpr(f.init, '  ')}`,
        cc.takeSameLineTrailing(f.span.end.line),
      ),
    );
  }
  appendComments(lines, cc.takeLeading(d.span.end.offset), '  ');
  lines.push('}');
  return lines.join('\n');
}
