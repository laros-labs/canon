/**
 * Pure document planner and Markdown renderer producing readable, deterministic
 * specification documents from checked Canon areas.
 *
 * Uses author narrative order when an area contains `SectionDecl` (`#`/`##`/`###`)
 * or `[pub] prose {}` blocks; otherwise falls back to the canonical 9-chapter layout.
 *
 * Pure module (zero `node:` / `bun:` / `typescript` / runtime `targets/` imports).
 */

import type { AreaEnv, ProgramEnv } from '../env.ts';
import {
  buildDecisionGridsChapter,
  buildDecisionTraceabilityChapter,
  buildInvariantsAndLawsChapter,
  buildOperationsChapter,
  buildRulesChapter,
  buildVerificationAndExamplesChapter,
  buildViewsAndBoundariesChapter,
} from './chapters-behavior.ts';
import { buildDataModelChapter, buildExecutiveIntro, buildStateAndEntitiesChapter } from './chapters-model.ts';
import { classifyAreaDecls } from './classify.ts';
import { createMdRenderContext } from './decl-render.ts';
import { humanizeIdent } from './english-expr.ts';
import { buildAuthorOrderMarkdown, hasAuthorNarrative } from './prose-render.ts';
import {
  joinBlocks,
  mdSlug,
  orderFragmentsAndExtractDocs,
  type MdChapterPlan,
  type MdDocumentPlan,
  type MdPolicy,
} from './types.ts';

/** Builds a deterministic {@link MdDocumentPlan} from a checked Canon {@link AreaEnv}. */
export function buildAreaMarkdownPlan(area: AreaEnv, program: ProgramEnv, policy: MdPolicy): MdDocumentPlan {
  const version = `${area.spec.version.major}.${area.spec.version.minor}`;
  const docs = orderFragmentsAndExtractDocs(area);
  const cls = classifyAreaDecls(area, docs.orderedDecls, policy);
  const renderCtx = createMdRenderContext(area, program, policy, docs);

  const chapters: MdChapterPlan[] = [
    buildStateAndEntitiesChapter(docs, renderCtx),
    buildDataModelChapter(docs, cls, renderCtx),
    buildDecisionGridsChapter(docs, renderCtx),
    buildOperationsChapter(docs, renderCtx),
    buildViewsAndBoundariesChapter(docs, renderCtx),
    buildRulesChapter(docs, renderCtx),
    buildInvariantsAndLawsChapter(docs, cls, renderCtx),
    buildDecisionTraceabilityChapter(cls, renderCtx),
    buildVerificationAndExamplesChapter(docs, cls, renderCtx),
  ];
  chapters.sort((a, b) => policy.chapterOrder(a.id) - policy.chapterOrder(b.id));

  return {
    areaName: area.areaName,
    version,
    introMarkdown: buildExecutiveIntro(area, version, docs, cls, renderCtx),
    chapters,
  };
}

/** Renders a prepared {@link MdDocumentPlan} to deterministic UTF-8 Markdown with a trailing newline. */
export function renderMarkdownDocument(plan: MdDocumentPlan, policy: MdPolicy): string {
  const includeEmpty = policy.audience === 'user' ? false : policy.includeEmpty === true;
  const byId = new Map(plan.chapters.map(c => [c.id, c]));
  const orderedIds = [...(policy.chapters ?? byId.keys())].sort((a, b) => policy.chapterOrder(a) - policy.chapterOrder(b));

  const emitted: { readonly title: string; readonly chapter: MdChapterPlan | undefined }[] = [];
  for (const id of orderedIds) {
    const ch = byId.get(id);
    if (policy.shouldEmitChapter(ch?.itemCount ?? 0, includeEmpty)) {
      emitted.push({ title: policy.chapterTitle(id), chapter: ch });
    }
  }

  const tocBar =
    emitted.length > 0
      ? `**Contents:** ${emitted.map(e => `[${e.title}](#${mdSlug(e.title)})`).join(' · ')}`
      : undefined;
  const title = policy.audience === 'user' ? humanizeIdent(plan.areaName) : plan.areaName;

  const sections: string[] = [
    joinBlocks([`# ${title}`, plan.introMarkdown, tocBar]),
    ...emitted.map(e => joinBlocks([`## ${e.title}`, e.chapter?.markdown || '_None._'])),
  ];
  return `${sections.join('\n\n')}\n`;
}

/** Compiles a checked Canon area directly to readable, deterministic Markdown. */
export function compileAreaToMarkdown(area: AreaEnv, program: ProgramEnv, policy: MdPolicy): string {
  const docs = orderFragmentsAndExtractDocs(area);
  if (hasAuthorNarrative(docs.orderedDecls)) {
    const renderCtx = createMdRenderContext(area, program, policy, docs);
    return buildAuthorOrderMarkdown(area, program, docs, renderCtx);
  }
  return renderMarkdownDocument(buildAreaMarkdownPlan(area, program, policy), policy);
}
