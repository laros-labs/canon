/**
 * Narrative Markdown chapters for Canon behavior, boundaries, verification, and traceability:
 * - Decision Grids
 * - Operations (Actions, Queries, Checks, Effects)
 * - Views and Boundaries (Views, Ports, External Functions)
 * - Rules
 * - Invariants and Laws (Assumptions, Invariants, domain Laws, Sweeps)
 * - Decision Traceability
 * - Verification and Examples (Host Binding Conformance, Harness Types, Scenarios)
 *
 * Delegates all declaration formatting to `decl-render.ts` so chapter mode and
 * author-order/embed mode share one unified target-surface + composable English pipeline.
 *
 * Pure module (zero `node:` / `bun:` / `typescript` / runtime `targets/` imports).
 */

import type {
  ActionDecl,
  AssumeDecl,
  CheckDecl,
  EffectDecl,
  ExampleDecl,
  ExternFnDecl,
  GridDecl,
  InvariantDecl,
  LawDecl,
  PortDecl,
  QueryDecl,
  RuleDecl,
  SweepDecl,
  ViewDecl,
  WorkflowDecl,
} from '../ast.ts';
import { buildHarnessTypesTable } from './chapters-model.ts';
import type { AreaClassification } from './classify.ts';
import { isDeclVisibleInAudience, renderDeclBlock, type MdRenderContext } from './decl-render.ts';
import {
  joinBlocks,
  mdInlineCode,
  mdTable,
  type AreaDocExtraction,
  type MdChapterPlan,
} from './types.ts';

function renderChapterFromDecls(
  id: MdChapterPlan['id'],
  decls: readonly (
    | GridDecl
    | ActionDecl
    | QueryDecl
    | CheckDecl
    | EffectDecl
    | ViewDecl
    | PortDecl
    | ExternFnDecl
    | RuleDecl
    | AssumeDecl
    | InvariantDecl
    | LawDecl
    | SweepDecl
    | ExampleDecl
    | WorkflowDecl
  )[],
  docs: AreaDocExtraction,
  renderCtx: MdRenderContext,
): MdChapterPlan {
  const blocks: string[] = [];
  for (const decl of decls) {
    if (!isDeclVisibleInAudience(decl, renderCtx)) continue;
    const rendered = renderDeclBlock(decl, docs.declDocs.get(decl), renderCtx, 3);
    if (rendered !== undefined) blocks.push(rendered);
  }
  return { id, itemCount: blocks.length, markdown: joinBlocks(blocks) };
}

/** Builds the `Decision Grids` chapter plan. */
export function buildDecisionGridsChapter(docs: AreaDocExtraction, renderCtx: MdRenderContext): MdChapterPlan {
  const grids = docs.orderedDecls.filter((d): d is GridDecl => d.kind === 'GridDecl');
  return renderChapterFromDecls('md_ch_decision_grids', grids, docs, renderCtx);
}

/** Builds the `Operations` chapter plan (Actions/Queries first, then Checks/Effects in `dev`). */
export function buildOperationsChapter(docs: AreaDocExtraction, renderCtx: MdRenderContext): MdChapterPlan {
  const ops = docs.orderedDecls.filter(
    (d): d is ActionDecl | QueryDecl | WorkflowDecl =>
      d.kind === 'ActionDecl' || d.kind === 'QueryDecl' || d.kind === 'WorkflowDecl',
  );
  const helpers = docs.orderedDecls.filter((d): d is CheckDecl | EffectDecl => d.kind === 'CheckDecl' || d.kind === 'EffectDecl');
  return renderChapterFromDecls('md_ch_operations', [...ops, ...helpers], docs, renderCtx);
}

/** Builds the `Views and Boundaries` chapter plan (Views, Ports, External Functions). */
export function buildViewsAndBoundariesChapter(docs: AreaDocExtraction, renderCtx: MdRenderContext): MdChapterPlan {
  const views = docs.orderedDecls.filter((d): d is ViewDecl => d.kind === 'ViewDecl');
  const ports = docs.orderedDecls.filter((d): d is PortDecl => d.kind === 'PortDecl');
  const externs = docs.orderedDecls.filter((d): d is ExternFnDecl => d.kind === 'ExternFnDecl');
  return renderChapterFromDecls('md_ch_views_boundaries', [...views, ...ports, ...externs], docs, renderCtx);
}

/** Builds the `Rules` chapter plan. */
export function buildRulesChapter(docs: AreaDocExtraction, renderCtx: MdRenderContext): MdChapterPlan {
  const rules = docs.orderedDecls.filter((d): d is RuleDecl => d.kind === 'RuleDecl');
  return renderChapterFromDecls('md_ch_rules', rules, docs, renderCtx);
}

/** Builds the `Invariants and Laws` chapter plan (`dev` only; omitted in `user` mode). */
export function buildInvariantsAndLawsChapter(
  docs: AreaDocExtraction,
  cls: AreaClassification,
  renderCtx: MdRenderContext,
): MdChapterPlan {
  if (renderCtx.audience === 'user') return { id: 'md_ch_invariants_laws', itemCount: 0, markdown: '' };
  const assumes = docs.orderedDecls.filter((d): d is AssumeDecl => d.kind === 'AssumeDecl');
  const invariants = docs.orderedDecls.filter((d): d is InvariantDecl => d.kind === 'InvariantDecl');
  const domainLaws = docs.orderedDecls.filter((d): d is LawDecl => d.kind === 'LawDecl' && cls.lawRoles.get(d) === 'md_law_domain');
  const sweeps = docs.orderedDecls.filter((d): d is SweepDecl => d.kind === 'SweepDecl');
  return renderChapterFromDecls('md_ch_invariants_laws', [...assumes, ...invariants, ...domainLaws, ...sweeps], docs, renderCtx);
}

/** Builds the `Decision Traceability` chapter plan (`dev` only; omitted in `user` mode). */
export function buildDecisionTraceabilityChapter(cls: AreaClassification, renderCtx: MdRenderContext): MdChapterPlan {
  if (renderCtx.audience === 'user' || cls.citations.length === 0) {
    return { id: 'md_ch_decision_traceability', itemCount: 0, markdown: '' };
  }
  return {
    id: 'md_ch_decision_traceability',
    itemCount: cls.citations.length,
    markdown: mdTable(
      ['Decision', 'Construct', 'Declaration', 'Rationale'],
      cls.citations.map(c => [mdInlineCode(c.decisionId), mdInlineCode(c.construct), mdInlineCode(c.declaration), c.rationale || '—']),
    ),
  };
}

/** Builds the `Verification and Examples` appendix chapter plan (`dev` only; omitted in `user` mode). */
export function buildVerificationAndExamplesChapter(
  docs: AreaDocExtraction,
  cls: AreaClassification,
  renderCtx: MdRenderContext,
): MdChapterPlan {
  if (renderCtx.audience === 'user') {
    return { id: 'md_ch_verification_examples', itemCount: 0, markdown: '' };
  }
  const hostLaws = docs.orderedDecls.filter((d): d is LawDecl => d.kind === 'LawDecl' && cls.lawRoles.get(d) === 'md_law_host_conformance');
  const examples = docs.orderedDecls.filter((d): d is ExampleDecl => d.kind === 'ExampleDecl');
  const blocks: string[] = [];

  if (hostLaws.length > 0) {
    blocks.push(
      joinBlocks([
        '### Host Binding Conformance',
        mdTable(
          ['Law', 'Bound Functions', 'Verified Property'],
          hostLaws.map(l => [
            mdInlineCode(l.name.name),
            (cls.lawBoundCalls.get(l) ?? []).map(mdInlineCode).join(', ') || '—',
            l.because.value.trim() || '—',
          ]),
        ),
      ]),
    );
  }

  const harnessTable = buildHarnessTypesTable(docs.orderedDecls, cls);
  if (harnessTable !== undefined) blocks.push(harnessTable);

  for (const ex of examples) {
    const rendered = renderDeclBlock(ex, docs.declDocs.get(ex), renderCtx, 3);
    if (rendered !== undefined) blocks.push(rendered);
  }

  const harnessTypeCount = [...cls.typeLayouts.values()].filter(l => l === 'md_type_harness_appendix').length;
  return {
    id: 'md_ch_verification_examples',
    itemCount: hostLaws.length + harnessTypeCount + examples.length,
    markdown: joinBlocks(blocks),
  };
}
