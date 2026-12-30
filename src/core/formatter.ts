import type { AreaHeader, Decl, SpecFile } from './ast.ts';
import { formatActionDecl, formatCheckDecl, formatEffectDecl, formatQueryDecl } from './formatter/actions.ts';
import { formatAreaHeader, formatCodecOpts, formatUseDecl } from './formatter/area.ts';
import { CommentCursor, appendComments, attachLeadingBlock, suffixTrailing } from './formatter/comments.ts';
import { formatExampleDecl, formatLawDecl, formatSweepDecl } from './formatter/laws.ts';
import { formatAssumeDecl, formatGridDecl, formatInvariantDecl, formatRuleDecl } from './formatter/rules.ts';
import {
  formatAtomDecl,
  formatEntityDecl,
  formatEnumDecl,
  formatLatticeDecl,
  formatRecordDecl,
  formatStateDecl,
  formatTypeDecl,
} from './formatter/type_decls.ts';
import { formatWorkflowDecl } from './formatter/workflow.ts';
import { compareCodePoints } from './tokens.ts';

import { formatExpr, formatParams, formatTypeExpr } from './formatter/expr.ts';
export { formatExpr };

function formatDeclBody(decl: Decl, cc: CommentCursor): string {
  switch (decl.kind) {
    case 'LatticeDecl':
      return formatLatticeDecl(decl);
    case 'EnumDecl':
      return formatEnumDecl(decl, cc);
    case 'RecordDecl':
      return formatRecordDecl(decl, cc);
    case 'TypeDecl':
      return formatTypeDecl(decl, cc);
    case 'AtomDecl':
      return formatAtomDecl(decl, cc);
    case 'EntityDecl':
      return formatEntityDecl(decl, cc);
    case 'ConstDecl':
      return `const ${decl.name.name}: ${formatTypeExpr(decl.type)}${decl.because !== undefined ? ` because ${JSON.stringify(decl.because.value)}` : ''} = ${formatExpr(decl.value)}`;
    case 'ExternFnDecl': {
      const tp = decl.typeParams !== undefined && decl.typeParams.length > 0 ? `<${decl.typeParams.map(t => t.name).join(', ')}>` : '';
      const head = `${decl.isAsync ? 'async ' : ''}extern fn ${decl.name.name}${tp}(${formatParams(decl.params)}) -> ${formatTypeExpr(decl.returnType)}`;
      const contractLines = formatContractClauses(decl.contracts, '  ', cc);
      const decSuffix =
        decl.decisions !== undefined && decl.decisions.length > 0
          ? ` [${decl.decisions.map(d => JSON.stringify(d.value)).join(', ')}]`
          : '';
      return [head, ...contractLines, `  because ${JSON.stringify(decl.because.value)}${decSuffix}`].join('\n');
    }
    case 'PortDecl': {
      const decSuffix =
        decl.decisions !== undefined && decl.decisions.length > 0
          ? ` [${decl.decisions.map(d => JSON.stringify(d.value)).join(', ')}]`
          : '';
      const opBlocks = decl.ops.map(op => {
        const tagLines = op.tags.map(t => `  @${t}`);
        const head = `  op ${op.name.name}(${formatParams(op.params)}) -> ${formatTypeExpr(op.returnType)}`;
        const contractLines = formatContractClauses(op.contracts, '    ', cc);
        const opDec =
          op.decisions !== undefined && op.decisions.length > 0 ? ` [${op.decisions.map(d => JSON.stringify(d.value)).join(', ')}]` : '';
        return [...tagLines, head, ...contractLines, `    because ${JSON.stringify(op.because.value)}${opDec}`].join('\n');
      });
      return `port ${decl.name.name} because ${JSON.stringify(decl.because.value)}${decSuffix} {\n${opBlocks.join('\n')}\n}`;
    }
    case 'MixinDecl': {
      const mixLines = (decl.mixins ?? []).map(m => `  ...${formatTypeExpr(m.target)}`);
      const fLines = decl.fields.map(
        f =>
          `  ${f.isGhost ? 'ghost ' : ''}${f.isKey ? 'key ' : f.explicitMutability ? `${f.mutability} ` : ''}${f.name.name}: ${formatTypeExpr(f.type)}${f.defaultValue !== undefined ? ` = ${formatExpr(f.defaultValue)}` : ''}`,
      );
      return `mixin ${decl.name.name} {\n${[...mixLines, ...fLines].join('\n')}\n}`;
    }
    case 'ViewDecl': {
      const src = decl.source.area !== undefined ? `${decl.source.area.name}::${decl.source.name.name}` : decl.source.name.name;
      const params = decl.params.length > 0 ? ` for (${decl.params.map(p => `${p.name.name}: ${formatTypeExpr(p.type)}`).join(', ')})` : '';
      const codecPart = decl.codecOpts !== undefined ? ` codec ${formatCodecOpts(decl.codecOpts, '', cc)}` : '';
      const clLines = decl.clauses.map(cl => {
        if (cl.kind === 'keep') return `  keep ${cl.field.name}${cl.wireAlias !== undefined ? ` as ${cl.wireAlias.name}` : ''}`;
        if (cl.kind === 'drop') return `  drop ${cl.field.name}`;
        if (cl.kind === 'redact') {
          return cl.shorthand
            ? `  redact ${cl.field.name} when ${formatExpr(cl.whenExpr)}`
            : `  redact ${cl.field.name}${cl.outType !== undefined ? ` as ${formatTypeExpr(cl.outType)}` : ''} when ${formatExpr(cl.whenExpr)} => ${formatExpr(cl.thenExpr!)} else ${formatExpr(cl.elseExpr!)}`;
        }
        return `  compute ${cl.name.name}: ${formatTypeExpr(cl.type)}${cl.because !== undefined ? ` because ${JSON.stringify(cl.because.value)}` : ''} = ${formatExpr(cl.expr)}`;
      });
      return `view ${decl.name.name} of ${src}${params}${codecPart} because ${JSON.stringify(decl.because.value)} {\n${clLines.join('\n')}\n}`;
    }
    case 'WorkflowDecl':
      return formatWorkflowDecl(decl, cc);
    case 'StateDecl':
      return formatStateDecl(decl, cc);
    case 'AssumeDecl':
      return formatAssumeDecl(decl, cc);
    case 'InvariantDecl':
      return formatInvariantDecl(decl, cc);
    case 'RuleDecl':
      return formatRuleDecl(decl, cc);
    case 'GridDecl':
      return formatGridDecl(decl, cc);
    case 'CheckDecl':
      return formatCheckDecl(decl, cc);
    case 'EffectDecl':
      return formatEffectDecl(decl, cc);
    case 'QueryDecl':
      return formatQueryDecl(decl, cc);
    case 'ActionDecl':
      return formatActionDecl(decl, cc);
    case 'LawDecl':
      return formatLawDecl(decl, cc);
    case 'SweepDecl':
      return formatSweepDecl(decl, cc);
    case 'ExampleDecl':
      return formatExampleDecl(decl, cc);
    case 'SectionDecl':
      return `${'#'.repeat(decl.depth)} ${decl.title}`;
    case 'ProseDecl': {
      if (decl.markdown.length === 0) return 'prose {}';
      const indented = decl.markdown
        .split('\n')
        .map(line => (line.length === 0 ? '' : `  ${line}`))
        .join('\n');
      return `prose {\n${indented}\n}`;
    }
  }
}

function formatDecl(decl: Decl, cc: CommentCursor): string {
  const body = formatDeclBody(decl, cc);
  return 'isPub' in decl && decl.isPub === true ? `pub ${body}` : body;
}

export function formatContractClauses(
  clauses: readonly Extract<Decl, { kind: 'ExternFnDecl' }>['contracts'][number][],
  indent: string,
  cc?: CommentCursor,
): readonly string[] {
  return clauses.map(cl => {
    if (cl.kind === 'requires') {
      return `${indent}requires ${formatExpr(cl.expr, indent, cc)}`;
    }
    const binderPrefix = cl.binder !== undefined ? `${cl.binder.name} => ` : '';
    return `${indent}ensures ${binderPrefix}${formatExpr(cl.expr, indent, cc)}`;
  });
}

export function formatDeclWithoutComments(decl: Decl): string {
  return formatDecl(decl, new CommentCursor([]));
}

export function formatAreaHeaderWithoutComments(header: AreaHeader): string {
  return formatAreaHeader(header, new CommentCursor([]));
}

export function format(ast: SpecFile): string {
  const cc = new CommentCursor(ast.comments);
  const sections: string[] = [];

  const verLead = cc.takeLeading(ast.version.span.start.offset);
  const verText = `canon ${ast.version.major}.${ast.version.minor}`;
  const verTrail = cc.takeSameLineTrailing(ast.version.span.end.line);
  sections.push(attachLeadingBlock(verLead, verText, verTrail));

  const areaLead = cc.takeLeading(ast.area.span.start.offset);
  const areaText = formatAreaHeader(ast.area, cc);
  const areaTrail = cc.takeSameLineTrailing(ast.area.span.end.line);
  sections.push(attachLeadingBlock(areaLead, areaText, areaTrail));

  if (ast.uses.length > 0) {
    const useItems = ast.uses.map(u => ({
      use: u,
      leading: cc.takeLeading(u.span.start.offset),
      text: formatUseDecl(u),
      trailing: cc.takeSameLineTrailing(u.span.end.line),
    }));
    useItems.sort((a, b) => compareCodePoints(a.use.area.name, b.use.area.name) || compareCodePoints(a.text, b.text));
    const useLines: string[] = [];
    for (const item of useItems) {
      appendComments(useLines, item.leading, '');
      useLines.push(suffixTrailing(item.text, item.trailing));
    }
    sections.push(useLines.join('\n'));
  }

  for (const decl of ast.decls) {
    const lead = cc.takeLeading(decl.span.start.offset);
    const body = formatDecl(decl, cc);
    const trail = cc.takeSameLineTrailing(decl.span.end.line);
    sections.push(attachLeadingBlock(lead, body, trail));
  }

  const remaining = cc.takeRemaining();
  if (remaining.length > 0) {
    const tailLines: string[] = [];
    appendComments(tailLines, remaining, '');
    sections.push(tailLines.join('\n'));
  }

  return `${sections.join('\n\n')}\n`;
}
