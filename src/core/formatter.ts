import type { AreaHeader, Decl, SpecFile } from './ast.ts';
import {
  formatActionDecl,
  formatCheckDecl,
  formatEffectDecl,
  formatQueryDecl,
} from './formatter/actions.ts';
import { formatAreaHeader, formatUseDecl } from './formatter/area.ts';
import {
  CommentCursor,
  appendComments,
  attachLeadingBlock,
  suffixTrailing,
} from './formatter/comments.ts';
import { formatExampleDecl, formatLawDecl, formatSweepDecl } from './formatter/laws.ts';
import {
  formatAssumeDecl,
  formatGridDecl,
  formatInvariantDecl,
  formatRuleDecl,
} from './formatter/rules.ts';
import {
  formatAtomDecl,
  formatEntityDecl,
  formatEnumDecl,
  formatLatticeDecl,
  formatRecordDecl,
  formatStateDecl,
  formatTypeDecl,
} from './formatter/type_decls.ts';
import { compareCodePoints } from './tokens.ts';

export { formatExpr } from './formatter/expr.ts';

function formatDeclBody(decl: Decl, cc: CommentCursor): string {
  switch (decl.kind) {
    case 'LatticeDecl':
      return formatLatticeDecl(decl);
    case 'EnumDecl':
      return formatEnumDecl(decl, cc);
    case 'RecordDecl':
      return formatRecordDecl(decl, cc);
    case 'TypeDecl':
      return formatTypeDecl(decl);
    case 'AtomDecl':
      return formatAtomDecl(decl, cc);
    case 'EntityDecl':
      return formatEntityDecl(decl, cc);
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
  }
}

function formatDecl(decl: Decl, cc: CommentCursor): string {
  const body = formatDeclBody(decl, cc);
  return 'isPub' in decl && decl.isPub === true ? `pub ${body}` : body;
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
    const useItems = ast.uses.map((u) => ({
      use: u,
      leading: cc.takeLeading(u.span.start.offset),
      text: formatUseDecl(u),
      trailing: cc.takeSameLineTrailing(u.span.end.line),
    }));
    useItems.sort(
      (a, b) =>
        compareCodePoints(a.use.area.name, b.use.area.name) || compareCodePoints(a.text, b.text),
    );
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
