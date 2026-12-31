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

function formatRecGenericHeader(
  kw: string,
  name: string,
  isRec?: boolean,
  typeParams?: readonly IdentNode[],
  maxDepth?: IntNode,
  maxDepthRef?: IdentNode,
): string {
  const rec = isRec ? 'rec ' : '';
  const tp = typeParams !== undefined && typeParams.length > 0 ? `<${typeParams.map(t => t.name).join(', ')}>` : '';
  const dep = maxDepth !== undefined ? ` depth ${maxDepth.raw}` : maxDepthRef !== undefined ? ` depth ${maxDepthRef.name}` : '';
  return `${rec}${kw} ${name}${tp}${dep}`;
}

export function formatLatticeDecl(d: LatticeDecl, cc?: CommentCursor): string {
  const internal = cc?.takeLeading(d.span.end.offset) ?? [];
  if (d.chains !== undefined) {
    if (internal.length === 0) {
      return `lattice ${d.name.name} { ${d.chains.map(ch => ch.map(r => r.name).join(' < ')).join(', ')} }`;
    }
    const lines = [`lattice ${d.name.name} {`];
    let ci = 0;
    for (let i = 0; i < d.chains.length; i++) {
      const ch = d.chains[i]!;
      const startOff = ch[0]!.span.start.offset;
      while (ci < internal.length && internal[ci]!.span.start.offset < startOff) {
        lines.push(`  ${internal[ci]!.text}`);
        ci++;
      }
      const sep = i < d.chains.length - 1 ? ',' : '';
      lines.push(`  ${ch.map(r => r.name).join(' < ')}${sep}`);
    }
    while (ci < internal.length) {
      lines.push(`  ${internal[ci]!.text}`);
      ci++;
    }
    lines.push('}');
    return lines.join('\n');
  }
  if (internal.length === 0) {
    return `lattice ${d.name.name} = ${d.rungs.map(r => r.name).join(' < ')}`;
  }
  const lines = [`lattice ${d.name.name} =`];
  for (const c of internal) lines.push(`  ${c.text}`);
  lines.push(`  ${d.rungs.map(r => r.name).join(' < ')}`);
  return lines.join('\n');
}

export function formatEnumDecl(d: EnumDecl, cc: CommentCursor): string {
  const backing = d.backingType !== undefined ? `: ${d.backingType}` : '';
  const variantText = d.variants
    .map((v, i) => {
      const val = d.variantValues?.[i];
      return val !== undefined ? `${v.name} = ${val}` : v.name;
    })
    .join(' | ');
  if (d.subDecls.length === 0) {
    const beforeCodec = d.codecOpts !== undefined ? cc.takeLeading(d.codecOpts.span.start.offset) : [];
    const codecSuffix = d.codecOpts !== undefined ? ` codec ${formatCodecOpts(d.codecOpts, '', cc)}` : '';
    const lastLine = d.codecOpts?.span.end.line ?? d.variants[d.variants.length - 1]!.span.end.line;
    if (beforeCodec.length === 0) {
      return suffixTrailing(`enum ${d.name.name}${backing} = ${variantText}${codecSuffix}`, cc.takeSameLineTrailing(lastLine));
    }
    const lines = [`enum ${d.name.name}${backing} = ${variantText}`];
    appendComments(lines, beforeCodec, '  ');
    lines.push(suffixTrailing(`  ${codecSuffix.trimStart()}`, cc.takeSameLineTrailing(lastLine)));
    return lines.join('\n');
  }
  const lines: string[] = [
    suffixTrailing(
      `enum ${d.name.name}${backing} = ${variantText}`,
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
  if (d.codecOpts !== undefined) {
    appendComments(lines, cc.takeLeading(d.codecOpts.span.start.offset), '');
    lines.push(`codec ${formatCodecOpts(d.codecOpts, '', cc)}`);
  }
  return lines.join('\n');
}

function formatFieldDeclLine(f: FieldDecl, indent: string): string {
  return `${indent}${f.name.name}: ${formatTypeExpr(f.type, indent)}`;
}

export function formatRecordDecl(d: RecordDecl, cc: CommentCursor): string {
  const head = formatRecGenericHeader('record', d.name.name, d.isRec, d.typeParams, d.maxDepth, d.maxDepthRef);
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
    const tp = d.typeParams !== undefined && d.typeParams.length > 0 ? `<${d.typeParams.map(t => t.name).join(', ')}>` : '';
    return `opaque type ${d.name.name}${tp}`;
  }
  const head = formatRecGenericHeader('type', d.name.name, d.isRec, d.typeParams, d.maxDepth, d.maxDepthRef);
  if (d.def.kind === 'union') {
    const formatVariant = (v: (typeof d.def.variants)[number]): string => {
      if (v.namedFields !== undefined) {
        const ms = (v.mixins ?? []).map(m => `...${formatTypeExpr(m.target)}`);
        const nfs = v.namedFields.map(
          nf => `${nf.name.name}: ${formatTypeExpr(nf.type)}${nf.defaultValue !== undefined ? ` = ${formatExpr(nf.defaultValue)}` : ''}`,
        );
        return `${v.name.name} { ${[...ms, ...nfs].join(', ')} }`;
      }
      return v.payload.length === 0 ? v.name.name : `${v.name.name}(${v.payload.map(p => formatTypeExpr(p)).join(', ')})`;
    };
    const internal = cc?.takeLeading(d.codecOpts?.span.start.offset ?? d.span.end.offset) ?? [];
    if (internal.length === 0) {
      const vs = d.def.variants.map(formatVariant);
      const unionPrefix = d.def.variants.length === 1 ? '| ' : '';
      const codecSuffix = d.codecOpts !== undefined ? ` codec ${formatCodecOpts(d.codecOpts, '', cc)}` : '';
      return `${head} = ${unionPrefix}${vs.join(' | ')}${codecSuffix}`;
    }
    const lines = [`${head} =`];
    let ci = 0;
    for (const v of d.def.variants) {
      while (ci < internal.length && internal[ci]!.span.start.offset < v.span.start.offset) {
        lines.push(`  ${internal[ci]!.text}`);
        ci++;
      }
      const trailing: string[] = [];
      while (ci < internal.length && internal[ci]!.span.start.line === v.span.end.line) {
        trailing.push(internal[ci]!.text);
        ci++;
      }
      const line = `  | ${formatVariant(v)}`;
      lines.push(trailing.length > 0 ? `${line} ${trailing.join(' ')}` : line);
    }
    while (ci < internal.length) {
      lines.push(`  ${internal[ci]!.text}`);
      ci++;
    }
    if (d.codecOpts !== undefined) {
      lines.push(`  codec ${formatCodecOpts(d.codecOpts, '  ', cc)}`);
    }
    return lines.join('\n');
  }
  const beforeWhere = d.def.where !== undefined ? (cc?.takeLeading(d.def.where.span.start.offset) ?? []) : [];
  const whereText = d.def.where !== undefined ? formatExpr(d.def.where, '', cc) : undefined;
  const beforeCodec = cc?.takeLeading(d.codecOpts?.span.start.offset ?? d.span.end.offset) ?? [];
  if (beforeWhere.length === 0 && beforeCodec.length === 0) {
    const w = whereText !== undefined ? ` where ${whereText}` : '';
    const codecSuffix = d.codecOpts !== undefined ? ` codec ${formatCodecOpts(d.codecOpts, '', cc)}` : '';
    return `${head} = ${formatTypeExpr(d.def.base)}${w}${codecSuffix}`;
  }
  const lines = [`${head} = ${formatTypeExpr(d.def.base)}`];
  appendComments(lines, beforeWhere, '  ');
  if (whereText !== undefined) lines.push(`  where ${whereText}`);
  appendComments(lines, beforeCodec, '  ');
  if (d.codecOpts !== undefined) lines.push(`  codec ${formatCodecOpts(d.codecOpts, '  ', cc)}`);
  return lines.join('\n');
}

export function formatAtomDecl(d: AtomDecl, cc: CommentCursor): string {
  const b = d.bound !== undefined ? ` bound ${d.bound.raw}` : d.boundRef !== undefined ? ` bound ${d.boundRef.name}` : '';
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
  const b = d.bound !== undefined ? ` bound ${d.bound.raw}` : d.boundRef !== undefined ? ` bound ${d.boundRef.name}` : '';
  const lines = [`entity ${d.name.name}${b} {`];
  for (const m of d.mixins ?? []) {
    appendComments(lines, cc.takeLeading(m.span.start.offset), '  ');
    lines.push(suffixTrailing(`  ...${formatTypeExpr(m.target, '  ')}`, cc.takeSameLineTrailing(m.span.end.line)));
  }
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
    const hops =
      ac.maxHops !== undefined
        ? ` (max_hops: ${ac.isNegative ? '-' : ''}${ac.maxHops.raw})`
        : ac.maxHopsRef !== undefined
          ? ` (max_hops: ${ac.maxHopsRef.name})`
          : '';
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
