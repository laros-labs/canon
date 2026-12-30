/**
 * Shared pure Core declaration renderer unifying composable English verbalization
 * and multi-language API surfaces across both 9-chapter mode and author-order/embed mode.
 *
 * Pure module: zero `node:` / `bun:` / `typescript` / runtime `targets/` imports.
 */

import type { ContractClause, Decl, ExternFnDecl, PortDecl, SweepDecl, ViewDecl } from '../ast.ts';
import { formatQualifiedName, formatTypeRef } from '../formatter/patterns.ts';
import {
  buildProgramConstValues,
  buildViewSourceDecls,
  checkVisibility,
  createMdRenderContext,
  declDisplayTitle,
  formatDeclRationale,
  friendlyUserType,
  isDeclVisibleInAudience,
  mdHeading,
  renderConstBlock,
  renderEntityOrMixinBlock,
  renderMergedStateBlock,
  renderStateBlock,
  renderTypeCardBlock,
  type MdRenderContext,
  type ViewSourceDecl,
} from './decl-render-data.ts';
import {
  compileExampleToEnglish,
  compileGridToHumanTable,
  compileLawToEnglish,
  compileOperationToEnglish,
  compilePredicateToEnglish,
  compileRuleToEnglish,
} from './english-decls.ts';
import { formatIdent, humanizeIdent, verbalizeExpr, type EnglishContext } from './english-expr.ts';
import {
  renderCallableSignatureSurface,
  renderPortSurface,
  renderViewSurface,
  resolveMixinFields,
} from './target-surface.ts';
import { formatCodecOptsInline, joinBlocks, mdInlineCode, mdTable } from './types.ts';

export {
  buildProgramConstValues,
  buildViewSourceDecls,
  checkVisibility,
  createMdRenderContext,
  declDisplayTitle,
  friendlyUserType,
  isDeclVisibleInAudience,
  renderMergedStateBlock,
  type MdRenderContext,
  type ViewSourceDecl,
};

function formatContractsEnglish(contracts: readonly ContractClause[], englishCtx: EnglishContext): string[] {
  const out: string[] = [];
  for (const cl of contracts) {
    if (cl.kind === 'requires') {
      out.push(`- Requires ${verbalizeExpr(cl.expr, englishCtx)}.`);
    } else {
      const binder = cl.binder !== undefined ? `${formatIdent(cl.binder.name, englishCtx)} satisfies ` : '';
      out.push(`- Ensures ${binder}${verbalizeExpr(cl.expr, englishCtx)}.`);
    }
  }
  return out;
}

function resolveViewSource(decl: ViewDecl, ctx: MdRenderContext): ViewSourceDecl | undefined {
  const ref = formatTypeRef(decl.source);
  return ctx.sourceDecls.get(ref) ?? ctx.sourceDecls.get(decl.source.name.name);
}

function renderViewBlock(decl: ViewDecl, doc: string | undefined, ctx: MdRenderContext, level: number): string {
  const srcDecl = resolveViewSource(decl, ctx);
  const ghostNames = new Set<string>();
  if (srcDecl !== undefined) {
    if ('mixins' in srcDecl) {
      for (const inh of resolveMixinFields(srcDecl.mixins, ctx.sourceDecls)) {
        if (inh.isGhost === true) ghostNames.add(inh.name);
      }
    }
    for (const f of srcDecl.fields) {
      if ('isGhost' in f && f.isGhost === true) ghostNames.add(f.name.name);
    }
  }

  const outRows: string[][] = [];
  const dropped: string[] = [];
  for (const cl of decl.clauses) {
    if (cl.kind === 'drop') {
      dropped.push(cl.field.name);
    } else if (cl.kind === 'keep') {
      if (ghostNames.has(cl.field.name)) continue;
      const outName = cl.wireAlias?.name ?? cl.field.name;
      if (ctx.audience === 'user') {
        outRows.push([humanizeIdent(outName), 'Included']);
      } else {
        outRows.push([
          mdInlineCode(outName),
          '`keep`',
          cl.wireAlias !== undefined ? `from ${mdInlineCode(cl.field.name)}` : mdInlineCode(cl.field.name),
        ]);
      }
    } else if (cl.kind === 'redact') {
      if (ghostNames.has(cl.field.name)) continue;
      if (ctx.audience === 'user') {
        outRows.push([humanizeIdent(cl.field.name), 'Redacted when required']);
      } else {
        const rule = cl.shorthand
          ? `when ${verbalizeExpr(cl.whenExpr, ctx.englishCtx)}`
          : `when ${verbalizeExpr(cl.whenExpr, ctx.englishCtx)}, shows ${verbalizeExpr(cl.thenExpr!, ctx.englishCtx)}; otherwise ${verbalizeExpr(cl.elseExpr!, ctx.englishCtx)}`;
        outRows.push([mdInlineCode(cl.field.name), '`redact`', rule]);
      }
    } else if (cl.kind === 'compute') {
      if (ctx.audience === 'user') {
        outRows.push([humanizeIdent(cl.name.name), cl.because?.value.trim() || 'Computed']);
      } else {
        const bec = cl.because !== undefined ? ` — ${cl.because.value.trim()}` : '';
        outRows.push([mdInlineCode(cl.name.name), '`compute`', `${verbalizeExpr(cl.expr, ctx.englishCtx)}${bec}`]);
      }
    }
  }

  if (ctx.audience === 'user') {
    return joinBlocks([
      mdHeading(level, declDisplayTitle(decl, 'user')),
      formatDeclRationale(decl.because, undefined, doc, 'user'),
      outRows.length > 0 ? mdTable(['Field', 'Visibility'], outRows) : undefined,
    ]);
  }

  const codec = formatCodecOptsInline(decl.codecOpts);
  const meta = [
    `${decl.isPub ? 'Public view projecting' : 'Projects'} ${mdInlineCode(formatTypeRef(decl.source))}`,
    codec !== undefined ? `codec ${mdInlineCode(codec)}` : undefined,
  ]
    .filter((s): s is string => s !== undefined)
    .join(' · ');

  return joinBlocks([
    mdHeading(level, declDisplayTitle(decl, 'dev')),
    formatDeclRationale(decl.because, decl.decisions, doc, 'dev'),
    `${meta}.`,
    renderViewSurface(decl, ctx.targetLang, srcDecl, ctx.sourceDecls),
    outRows.length > 0 ? mdTable(['Output Field', 'Policy', 'Source and Rule'], outRows) : undefined,
    dropped.length > 0 ? `Dropped fields (never serialized): ${dropped.map(mdInlineCode).join(', ')}.` : undefined,
  ]);
}

function renderPortBlock(decl: PortDecl, doc: string | undefined, ctx: MdRenderContext, level: number): string {
  const opBullets = decl.ops.map(op => {
    const rat = formatDeclRationale(op.because, op.decisions, undefined, ctx.audience);
    if (ctx.audience === 'user') {
      return `- **${humanizeIdent(op.name.name)}**${rat !== undefined ? ` — ${rat}` : ''}`;
    }
    const tags = op.tags.length > 0 ? ` (${op.tags.map(t => mdInlineCode(`@${t}`)).join(', ')})` : '';
    const line = `- **${mdInlineCode(op.name.name)}**${tags}${rat !== undefined ? ` — ${rat}` : ''}`;
    const contracts = formatContractsEnglish(op.contracts, ctx.englishCtx).map(c => `  ${c}`);
    return [line, ...contracts].join('\n');
  });

  return joinBlocks([
    mdHeading(level, declDisplayTitle(decl, ctx.audience)),
    formatDeclRationale(decl.because, decl.decisions, doc, ctx.audience),
    ctx.audience === 'dev' ? renderPortSurface(decl, ctx.targetLang) : undefined,
    opBullets.length > 0 ? opBullets.join('\n') : '_No operations._',
  ]);
}

function renderExternBlock(decl: ExternFnDecl, doc: string | undefined, ctx: MdRenderContext, level: number): string {
  const contracts = ctx.audience === 'dev' ? formatContractsEnglish(decl.contracts, ctx.englishCtx) : [];
  return joinBlocks([
    mdHeading(level, declDisplayTitle(decl, ctx.audience)),
    formatDeclRationale(decl.because, decl.decisions, doc, ctx.audience),
    ctx.audience === 'dev' ? renderCallableSignatureSurface(decl, ctx.targetLang) : undefined,
    contracts.length > 0 ? contracts.join('\n') : undefined,
  ]);
}

function renderSweepBlock(decl: SweepDecl, doc: string | undefined, ctx: MdRenderContext, level: number): string {
  const summary: string[] = [`Target: ${formatIdent(formatQualifiedName(decl.target), ctx.englishCtx)}`];
  if (decl.seeds.length > 0) summary.push(`seeds: ${decl.seeds.map(s => mdInlineCode(JSON.stringify(s.value))).join(', ')}`);
  if (decl.axes.length > 0) summary.push(`axes: ${decl.axes.map(a => formatIdent(formatQualifiedName(a), ctx.englishCtx)).join(', ')}`);
  if (decl.mustStay.length > 0) summary.push(`must stay: ${decl.mustStay.map(m => mdInlineCode(JSON.stringify(m.value))).join(', ')}`);
  const skips = decl.skips.map(s => {
    const decs = s.decisions?.map(d => d.value.trim()).filter(d => d.length > 0) ?? [];
    return `- Skip axes ${s.axes.map(a => formatIdent(formatQualifiedName(a), ctx.englishCtx)).join(', ')} — ${s.because.value.trim()}${
      decs.length > 0 ? ` *(${decs.map(mdInlineCode).join(', ')})*` : ''
    }`;
  });
  return joinBlocks([
    mdHeading(level, declDisplayTitle(decl, ctx.audience)),
    formatDeclRationale(decl.because, decl.decisions, doc, ctx.audience),
    summary.join(' · '),
    skips.length > 0 ? skips.join('\n') : undefined,
    `Expects: ${verbalizeExpr(decl.expectExpr, ctx.englishCtx)}.`,
  ]);
}

/** Renders any Canon declaration block using target-language surfaces (`dev`) and composable English (`dev` & `user`). */
export function renderDeclBlock(
  decl: Decl,
  doc: string | undefined,
  ctx: MdRenderContext,
  level = 3,
): string | undefined {
  if (decl.kind === 'SectionDecl' || decl.kind === 'ProseDecl') return undefined;

  switch (decl.kind) {
    case 'ConstDecl':
      return renderConstBlock(decl, doc, ctx, level);
    case 'StateDecl':
      return ctx.audience === 'dev' ? renderStateBlock(decl, ctx, level) : undefined;
    case 'EntityDecl':
    case 'MixinDecl':
      return renderEntityOrMixinBlock(decl, doc, ctx, level);
    case 'RecordDecl':
    case 'TypeDecl':
    case 'EnumDecl':
    case 'LatticeDecl':
    case 'AtomDecl':
      return renderTypeCardBlock(decl, doc, ctx, level);
    case 'ViewDecl':
      return renderViewBlock(decl, doc, ctx, level);
    case 'PortDecl':
      return renderPortBlock(decl, doc, ctx, level);
    case 'ExternFnDecl':
      return renderExternBlock(decl, doc, ctx, level);
    case 'GridDecl':
      return joinBlocks([
        mdHeading(level, declDisplayTitle(decl, ctx.audience)),
        doc,
        ctx.audience === 'dev' ? renderCallableSignatureSurface(decl, ctx.targetLang) : undefined,
        compileGridToHumanTable(decl, ctx.englishCtx),
      ]);
    case 'RuleDecl':
      return joinBlocks([
        mdHeading(level, declDisplayTitle(decl, ctx.audience)),
        doc,
        ctx.audience === 'dev' ? renderCallableSignatureSurface(decl, ctx.targetLang) : undefined,
        compileRuleToEnglish(decl, ctx.englishCtx),
      ]);
    case 'ActionDecl':
    case 'QueryDecl':
    case 'CheckDecl':
    case 'EffectDecl': {
      const tags =
        ctx.audience === 'dev' && 'tags' in decl && decl.tags.length > 0
          ? `Tags: ${decl.tags.map(t => mdInlineCode(`@${t.name}`)).join(', ')}`
          : undefined;
      return joinBlocks([
        mdHeading(level, declDisplayTitle(decl, ctx.audience)),
        doc,
        tags,
        ctx.audience === 'dev' ? renderCallableSignatureSurface(decl, ctx.targetLang) : undefined,
        compileOperationToEnglish(decl, ctx.englishCtx),
      ]);
    }
    case 'WorkflowDecl': {
      const contracts: string[] = [];
      for (const req of decl.requires) contracts.push(`- Requires ${verbalizeExpr(req, ctx.englishCtx)}.`);
      for (const ref of decl.refuses) contracts.push(`- Refuses when ${verbalizeExpr(ref.condition, ctx.englishCtx)}.`);
      for (const ens of decl.ensures) {
        const binder = ens.binder !== undefined ? `${formatIdent(ens.binder.name, ctx.englishCtx)} satisfies ` : '';
        contracts.push(`- Ensures ${binder}${verbalizeExpr(ens.expr, ctx.englishCtx)}.`);
      }
      return joinBlocks([
        mdHeading(level, declDisplayTitle(decl, ctx.audience)),
        formatDeclRationale(decl.because, decl.decisions, doc, ctx.audience),
        ctx.audience === 'dev' ? renderCallableSignatureSurface(decl, ctx.targetLang) : undefined,
        contracts.length > 0 ? contracts.join('\n') : undefined,
      ]);
    }
    case 'AssumeDecl':
    case 'InvariantDecl': {
      const kind = decl.kind === 'AssumeDecl' ? 'Assumption' : decl.inductive ? 'Inductive invariant' : 'Invariant';
      return joinBlocks([
        mdHeading(level, decl.name.name),
        doc,
        `${kind}.`,
        compilePredicateToEnglish(decl, ctx.englishCtx),
      ]);
    }
    case 'LawDecl': {
      const quals: string[] = [`Mode: ${mdInlineCode(decl.mode)}`];
      if (decl.inductive) quals.push('inductive');
      if (decl.steps !== undefined) {
        quals.push(`steps ${mdInlineCode(decl.steps.max !== undefined ? `${decl.steps.min.raw}..${decl.steps.max.raw}` : decl.steps.min.raw)}`);
      }
      if (decl.adapters.length > 0) quals.push(`adapters: ${decl.adapters.map(a => mdInlineCode(a.name)).join(', ')}`);
      if (decl.tagTargets.length > 0) quals.push(`tags: ${decl.tagTargets.map(t => mdInlineCode(`@${t.name}`)).join(', ')}`);
      return joinBlocks([
        mdHeading(level, decl.name.name),
        doc,
        quals.join(' · '),
        compileLawToEnglish(decl, ctx.englishCtx),
      ]);
    }
    case 'SweepDecl':
      return renderSweepBlock(decl, doc, ctx, level);
    case 'ExampleDecl':
      return joinBlocks([
        mdHeading(level, declDisplayTitle(decl, ctx.audience)),
        doc,
        compileExampleToEnglish(decl, ctx.englishCtx),
      ]);
  }
}
