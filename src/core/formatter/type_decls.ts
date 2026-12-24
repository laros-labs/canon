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
import { formatCodecOpts } from './area.ts';
import { CommentCursor, appendComments, suffixTrailing } from './comments.ts';
import { formatExpr, formatTypeExpr } from './expr.ts';

function formatRecGenericHeader(kw: string, name: string, isRec?: boolean, typeParams?: readonly IdentNode[], maxDepth?: IntNode): string {
  const rec = isRec ? 'rec ' : '';
  const tp = typeParams !== undefined && typeParams.length > 0 ? `<${typeParams.map(t => t.name).join(', ')}>` : '';
  const dep = maxDepth !== undefined ? ` depth ${maxDepth.raw}` : '';
  return `${rec}${kw} ${name}${tp}${dep}`;
}

export function formatLatticeDecl(d: LatticeDecl): string {
  if (d.chains !== undefined) {
    return `lattice ${d.name.name} { ${d.chains.map(ch => ch.map(r => r.name).join(' < ')).join(', ')} }`;
  }
  return `lattice ${d.name.name} = ${d.rungs.map(r => r.name).join(' < ')}`;
}

export function formatEnumDecl(d: EnumDecl, cc: CommentCursor): string {
  const backing = d.backingType !== undefined ? `: ${d.backingType}` : '';
  const variantText = d.variants
    .map((v, i) => {
      const val = d.variantValues?.[i];
      return val !== undefined ? `${v.name} = ${val}` : v.name;
    })
    .join(' | ');
  const codecSuffix = d.codecOpts !== undefined ? ` codec ${formatCodecOpts(d.codecOpts, '', cc)}` : '';
  const lines: string[] = [
    suffixTrailing(
      `enum ${d.name.name}${backing} = ${variantText}${d.subDecls.length === 0 ? codecSuffix : ''}`,
      cc.takeSameLineTrailing(d.variants[d.variants.length - 1]!.span.end.line),
    ),
  ];
  for (const sub of d.subDecls) {
    appendComments(lines, cc.takeLeading(sub.span.start.offset), '  ');
    if (sub.kind === 'subset') {
      lines.push(
        suffixTrailing(
          `  subset ${sub.name.name} = ${sub.members.map(m => m.name).join(' | ')}`,
          cc.takeSameLineTrailing(sub.span.end.line),
        ),
      );
    } else {
      lines.push(`  partition ${sub.name.name} {`);
      for (const arm of sub.arms) {
        appendComments(lines, cc.takeLeading(arm.span.start.offset), '    ');
        lines.push(
          suffixTrailing(`    ${arm.name.name} = ${arm.members.map(m => m.name).join(' | ')},`, cc.takeSameLineTrailing(arm.span.end.line)),
        );
      }
      appendComments(lines, cc.takeLeading(sub.span.end.offset), '    ');
      lines.push(suffixTrailing('  }', cc.takeSameLineTrailing(sub.span.end.line)));
    }
  }
  if (d.subDecls.length > 0 && d.codecOpts !== undefined) {
    lines.push(codecSuffix.trimStart());
  }
  return lines.join('\n');
}

function formatFieldDeclLine(f: FieldDecl, indent: string): string {
  return `${indent}${f.name.name}: ${formatTypeExpr(f.type, indent)}`;
}

export function formatRecordDecl(d: RecordDecl, cc: CommentCursor): string {
  const head = formatRecGenericHeader('record', d.name.name, d.isRec, d.typeParams, d.maxDepth);
  const whereSuffix = d.where !== undefined ? ` where ${formatExpr(d.where, '', cc)}` : '';
  if (d.fields.length === 0 && (d.mixins === undefined || d.mixins.length === 0) && d.restField === undefined) {
    const codecSuffix = d.codecOpts !== undefined ? ` codec ${formatCodecOpts(d.codecOpts, '', cc)}` : '';
    return `${head} {}${whereSuffix}${codecSuffix}`;
  }
  const lines: string[] = [`${head} {`];
  for (const m of d.mixins ?? []) {
    appendComments(lines, cc.takeLeading(m.span.start.offset), '  ');
    lines.push(suffixTrailing(`  ...${formatTypeExpr(m.target, '  ')}`, cc.takeSameLineTrailing(m.span.end.line)));
  }
  for (const f of d.fields) {
    appendComments(lines, cc.takeLeading(f.span.start.offset), '  ');
    lines.push(suffixTrailing(formatFieldDeclLine(f, '  '), cc.takeSameLineTrailing(f.span.end.line)));
  }
  if (d.restField !== undefined) {
    appendComments(lines, cc.takeLeading(d.restField.span.start.offset), '  ');
    lines.push(
      suffixTrailing(
        `  ..${d.restField.name.name}: ${formatTypeExpr(d.restField.type, '  ')}`,
        cc.takeSameLineTrailing(d.restField.span.end.line),
      ),
    );
  }
  appendComments(lines, cc.takeLeading(d.where?.span.start.offset ?? d.codecOpts?.span.start.offset ?? d.span.end.offset), '  ');
  const codecSuffix = d.codecOpts !== undefined ? ` codec ${formatCodecOpts(d.codecOpts, '', cc)}` : '';
  lines.push(`}${whereSuffix}${codecSuffix}`);
  return lines.join('\n');
}

export function formatTypeDecl(d: TypeDecl, cc?: CommentCursor): string {
  if (d.def.kind === 'opaque') {
    return `opaque type ${d.name.name}`;
  }
  const head = formatRecGenericHeader('type', d.name.name, d.isRec, d.typeParams, d.maxDepth);
  if (d.def.kind === 'union') {
    const vs = d.def.variants.map(v => {
      if (v.namedFields !== undefined) {
        const ms = (v.mixins ?? []).map(m => `...${formatTypeExpr(m.target)}`);
        const nfs = v.namedFields.map(
          nf => `${nf.name.name}: ${formatTypeExpr(nf.type)}${nf.defaultValue !== undefined ? ` = ${formatExpr(nf.defaultValue)}` : ''}`,
        );
        return `${v.name.name} { ${[...ms, ...nfs].join(', ')} }`;
      }
      return v.payload.length === 0 ? v.name.name : `${v.name.name}(${v.payload.map(p => formatTypeExpr(p)).join(', ')})`;
    });
    const unionPrefix = d.def.variants.length === 1 ? '| ' : '';
    const codecSuffix = d.codecOpts !== undefined ? ` codec ${formatCodecOpts(d.codecOpts, '', cc)}` : '';
    return `${head} = ${unionPrefix}${vs.join(' | ')}${codecSuffix}`;
  }
  const w = d.def.where !== undefined ? ` where ${formatExpr(d.def.where)}` : '';
  const codecSuffix = d.codecOpts !== undefined ? ` codec ${formatCodecOpts(d.codecOpts, '', cc)}` : '';
  return `${head} = ${formatTypeExpr(d.def.base)}${w}${codecSuffix}`;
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
    const ghostPrefix = f.isGhost ? 'ghost ' : '';
    const keyPrefix = f.isKey ? 'key ' : '';
    const mut = !f.isKey && f.explicitMutability ? `${f.mutability} ` : '';
    lines.push(
      suffixTrailing(
        `  ${ghostPrefix}${keyPrefix}${mut}${f.name.name}: ${formatTypeExpr(f.type, '  ')}${f.defaultValue !== undefined ? ` = ${formatExpr(f.defaultValue, '  ')}` : ''}`,
        cc.takeSameLineTrailing(f.span.end.line),
      ),
    );
  }
  for (const idx of d.indexes ?? []) {
    appendComments(lines, cc.takeLeading(idx.span.start.offset), '  ');
    lines.push(
      suffixTrailing(
        `  ${idx.kind} ${idx.name.name}(${idx.fields.map(f => f.name).join(', ')})`,
        cc.takeSameLineTrailing(idx.span.end.line),
      ),
    );
  }
  for (const ac of d.acyclics ?? []) {
    appendComments(lines, cc.takeLeading(ac.span.start.offset), '  ');
    const hops = ac.maxHops !== undefined ? ` (max_hops: ${ac.isNegative ? '-' : ''}${ac.maxHops.raw})` : '';
    lines.push(suffixTrailing(`  acyclic ${ac.field.name}${hops}`, cc.takeSameLineTrailing(ac.span.end.line)));
  }
  appendComments(lines, cc.takeLeading(d.span.end.offset), '  ');
  lines.push('}');
  return lines.join('\n');
}

export function formatStateDecl(d: StateDecl, cc: CommentCursor): string {
  const lines = ['state {'];
  for (const f of d.fields) {
    appendComments(lines, cc.takeLeading(f.span.start.offset), '  ');
    const ghostPrefix = f.isGhost ? 'ghost ' : '';
    const mut = f.explicitMutability ? `${f.mutability} ` : '';
    lines.push(
      suffixTrailing(
        `  ${ghostPrefix}${mut}${f.name.name}: ${formatTypeExpr(f.type, '  ')} = ${formatExpr(f.init, '  ')}`,
        cc.takeSameLineTrailing(f.span.end.line),
      ),
    );
  }
  appendComments(lines, cc.takeLeading(d.span.end.offset), '  ');
  lines.push('}');
  return lines.join('\n');
}
