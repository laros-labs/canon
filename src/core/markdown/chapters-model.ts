/**
 * Executive intro and narrative Markdown chapters for Canon data/state declarations:
 * - State and Entities
 * - Data Model (Constants, target-language surfaces in `dev`, humanized tables in `user`)
 *
 * Pure module (zero `node:` / `bun:` / `typescript` / runtime `targets/` imports).
 */

import type {
  ConstDecl,
  Decl,
  EntityDecl,
  StateDecl,
} from '../ast.ts';
import type { AreaEnv } from '../env.ts';
import { formatTypeExpr } from '../formatter/expr.ts';
import { compareCodePoints } from '../tokens.ts';
import type { AreaClassification, TypeDeclaration } from './classify.ts';
import { isDeclVisibleInAudience, renderDeclBlock, renderMergedStateBlock, type MdRenderContext } from './decl-render.ts';
import { humanizeIdent } from './english-expr.ts';
import {
  formatCodecOptsInline,
  formatTypeCode,
  formatTypeParams,
  joinBlocks,
  mdInlineCode,
  mdTable,
  type AreaDocExtraction,
  type MdChapterPlan,
} from './types.ts';

function plural(n: number, one: string, many = `${one}s`, names?: readonly string[]): string {
  const base = `${n} ${n === 1 ? one : many}`;
  if (names !== undefined && names.length > 0 && names.length <= 4) {
    return `${base} (${names.map(mdInlineCode).join(', ')})`;
  }
  return base;
}

function joinList(items: string[]): string {
  if (items.length === 0) return '';
  if (items.length === 1) return items[0]!;
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(', ')}, and ${items[items.length - 1]}`;
}

/** Builds the executive lead prose + 1-sentence specification summary + compact metadata lines. */
export function buildExecutiveIntro(
  area: AreaEnv,
  version: string,
  docs: AreaDocExtraction,
  cls: AreaClassification,
  renderCtx?: MdRenderContext,
): string {
  if (renderCtx?.audience === 'user') {
    const visible = docs.orderedDecls.filter(d => isDeclVisibleInAudience(d, renderCtx));
    const counts: string[] = [];
    const entities = visible.filter(d => d.kind === 'EntityDecl').length;
    const dataTypes = visible.filter(
      d =>
        d.kind === 'RecordDecl' ||
        d.kind === 'EnumDecl' ||
        d.kind === 'TypeDecl' ||
        d.kind === 'LatticeDecl' ||
        d.kind === 'AtomDecl',
    ).length;
    const grids = visible.filter(d => d.kind === 'GridDecl').length;
    const ops = visible.filter(d => d.kind === 'ActionDecl' || d.kind === 'QueryDecl' || d.kind === 'WorkflowDecl').length;
    const views = visible.filter(d => d.kind === 'ViewDecl').length;
    const rules = visible.filter(d => d.kind === 'RuleDecl').length;
    if (entities > 0) counts.push(`${entities} ${entities === 1 ? 'entity' : 'entities'}`);
    if (dataTypes > 0) counts.push(`${dataTypes} ${dataTypes === 1 ? 'data type' : 'data types'}`);
    if (grids > 0) counts.push(`${grids} ${grids === 1 ? 'decision table' : 'decision tables'}`);
    if (ops > 0) counts.push(`${ops} ${ops === 1 ? 'operation' : 'operations'}`);
    if (views > 0) counts.push(`${views} ${views === 1 ? 'public view' : 'public views'}`);
    if (rules > 0) counts.push(`${rules} ${rules === 1 ? 'rule' : 'rules'}`);
    const list = joinList(counts);
    const summary = list.length > 0 ? `User reference describing ${list}.` : `User reference for ${humanizeIdent(area.areaName)}.`;
    return joinBlocks([docs.areaDoc, summary]);
  }

  const decls = docs.orderedDecls;
  const entities = decls.filter((d): d is EntityDecl => d.kind === 'EntityDecl');
  const stateCount = decls.reduce((sum, d) => sum + (d.kind === 'StateDecl' ? d.fields.length : 0), 0);
  const domainTypeCount = [...cls.typeLayouts.values()].filter(l => l !== 'md_type_harness_appendix').length;
  const grids = decls.filter(d => d.kind === 'GridDecl');
  const ops = decls.filter(d => d.kind === 'ActionDecl' || d.kind === 'QueryDecl' || d.kind === 'WorkflowDecl');
  const views = decls.filter(d => d.kind === 'ViewDecl');
  const ports = decls.filter(d => d.kind === 'PortDecl');
  const rules = decls.filter(d => d.kind === 'RuleDecl');
  const invariants = decls.filter(d => d.kind === 'InvariantDecl' || d.kind === 'AssumeDecl');
  const domainLaws = [...cls.lawRoles.values()].filter(r => r === 'md_law_domain').length;
  const harnessLaws = [...cls.lawRoles.values()].filter(r => r === 'md_law_host_conformance').length;

  const isStateful = entities.length > 0 || stateCount > 0 || ops.some(o => o.kind === 'ActionDecl');
  const defParts: string[] = [];
  if (entities.length > 0) defParts.push(plural(entities.length, 'entity', 'entities', entities.map(e => e.name.name)));
  if (stateCount > 0) defParts.push(plural(stateCount, 'state variable'));
  if (domainTypeCount > 0) defParts.push(plural(domainTypeCount, 'domain type'));
  if (grids.length > 0) defParts.push(plural(grids.length, 'decision grid'));
  if (ops.length > 0) {
    defParts.push(
      plural(
        ops.length,
        'operation',
        'operations',
        ops.map(o => (o.kind === 'ActionDecl' || o.kind === 'QueryDecl' || o.kind === 'WorkflowDecl' ? o.name.name : '')),
      ),
    );
  }
  if (views.length > 0) defParts.push(plural(views.length, 'view', 'views', views.map(v => (v.kind === 'ViewDecl' ? v.name.name : ''))));
  if (ports.length > 0) defParts.push(plural(ports.length, 'port', 'ports', ports.map(p => (p.kind === 'PortDecl' ? p.name.name : ''))));
  if (rules.length > 0) defParts.push(plural(rules.length, 'rule'));

  const verParts: string[] = [];
  if (invariants.length > 0) verParts.push(plural(invariants.length, 'invariant'));
  if (domainLaws > 0) verParts.push(plural(domainLaws, 'law'));
  if (harnessLaws > 0) verParts.push(plural(harnessLaws, 'host conformance check'));

  const summary =
    defParts.length > 0
      ? `Canon ${version} ${isStateful ? 'stateful' : 'pure'} specification defining ${joinList(defParts)}${verParts.length > 0 ? `, verified by ${joinList(verParts)}` : ''}.`
      : `Canon ${version} specification area ${mdInlineCode(area.areaName)}.`;

  const linkArea = (name: string): string =>
    renderCtx?.program.areas.has(name) ? `[${name}](./${name}.md)` : mdInlineCode(name);

  const meta: string[] = [];
  const deps: string[] = [];
  const reads = [...area.readsAreas].sort(compareCodePoints);
  if (reads.length > 0) deps.push(`reads ${reads.map(linkArea).join(', ')}`);
  const uses = [
    ...new Set(
      area.spec.uses.map(u => {
        const syms = u.symbols.map(s => s.name).sort(compareCodePoints);
        if (syms.length === 0) return linkArea(u.area.name);
        return renderCtx?.program.areas.has(u.area.name)
          ? `[${u.area.name}](./${u.area.name}.md)::${mdInlineCode(`{${syms.join(', ')}}`)}`
          : mdInlineCode(`${u.area.name}::{${syms.join(', ')}}`);
      }),
    ),
  ].sort(compareCodePoints);
  if (uses.length > 0) deps.push(`uses ${uses.join(', ')}`);
  if (area.importsOnly !== null) {
    const imp = [...area.importsOnly].sort(compareCodePoints);
    deps.push(`imports only ${imp.length > 0 ? imp.map(linkArea).join(', ') : '_none_'}`);
  }
  if (deps.length > 0) meta.push(`- **Dependencies:** ${deps.join(' · ')}`);

  const scopeParts: string[] = [];
  const ownedCode = area.header.clauses
    .filter(c => c.kind === 'owns_code')
    .flatMap(c => c.paths.map(p => p.value))
    .sort(compareCodePoints);
  if (ownedCode.length > 0) scopeParts.push(`owns code ${ownedCode.map(mdInlineCode).join(', ')}`);
  const ownedEnums = [...area.ownsEnums].sort(compareCodePoints);
  if (ownedEnums.length > 0) scopeParts.push(`owns enums ${ownedEnums.map(mdInlineCode).join(', ')}`);
  const codecs = area.header.clauses
    .filter(c => c.kind === 'codec')
    .map(c => formatCodecOptsInline(c.codecOpts))
    .filter((s): s is string => s !== undefined);
  if (codecs.length > 0) scopeParts.push(`codec ${mdInlineCode(codecs.join(', '))}`);
  if (scopeParts.length > 0) meta.push(`- **Scope and wire defaults:** ${scopeParts.join(' · ')}`);

  if (docs.fragments.length > 1) {
    meta.push(`- **Fragments:** ${docs.fragments.map(f => mdInlineCode(f.stem)).join(', ')}`);
  }

  return joinBlocks([docs.areaDoc, summary, meta.length > 0 ? meta.join('\n') : undefined]);
}

/** Builds the `State and Entities` chapter plan, merging multi-fragment `state {}` blocks. */
export function buildStateAndEntitiesChapter(docs: AreaDocExtraction, renderCtx: MdRenderContext): MdChapterPlan {
  const blocks: string[] = [];
  let itemCount = 0;
  const stateDecls = docs.orderedDecls.filter((d): d is StateDecl => d.kind === 'StateDecl');
  let stateEmitted = false;
  for (const d of docs.orderedDecls) {
    if (d.kind === 'StateDecl') {
      if (stateEmitted || renderCtx.audience !== 'dev') continue;
      stateEmitted = true;
      const merged = renderMergedStateBlock(stateDecls, renderCtx, 3);
      if (merged !== undefined) {
        blocks.push(merged);
        itemCount += 1;
      }
      continue;
    }
    if (d.kind !== 'EntityDecl' && d.kind !== 'MixinDecl') continue;
    if (!isDeclVisibleInAudience(d, renderCtx)) continue;
    const rendered = renderDeclBlock(d, docs.declDocs.get(d), renderCtx, 3);
    if (rendered !== undefined) {
      blocks.push(rendered);
      itemCount += 1;
    }
  }
  return { id: 'md_ch_state_entities', itemCount, markdown: joinBlocks(blocks) };
}

/** Builds the `Data Model` chapter plan using target-language surfaces (`dev`) or human tables (`user`). */
export function buildDataModelChapter(
  docs: AreaDocExtraction,
  cls: AreaClassification,
  renderCtx: MdRenderContext,
): MdChapterPlan {
  const consts: ConstDecl[] = [];
  const types: TypeDeclaration[] = [];

  for (const decl of docs.orderedDecls) {
    if (!isDeclVisibleInAudience(decl, renderCtx)) continue;
    if (decl.kind === 'ConstDecl') {
      consts.push(decl);
      continue;
    }
    const layout = cls.typeLayouts.get(decl as TypeDeclaration);
    if (layout === undefined || layout === 'md_type_harness_appendix') continue;
    types.push(decl as TypeDeclaration);
  }

  const blocks: string[] = [];
  if (consts.length > 0) {
    const constBlocks = consts
      .map(c => renderDeclBlock(c, docs.declDocs.get(c), renderCtx, 4))
      .filter((b): b is string => b !== undefined);
    blocks.push(joinBlocks(['### Constants', ...constBlocks]));
  }
  for (const t of types) {
    const rendered = renderDeclBlock(t, docs.declDocs.get(t), renderCtx, 3);
    if (rendered !== undefined) blocks.push(rendered);
  }

  return { id: 'md_ch_data_model', itemCount: consts.length + types.length, markdown: joinBlocks(blocks) };
}

/** Compact table formatting for verification-harness-only types placed in the appendix (`dev` only). */
export function buildHarnessTypesTable(decls: readonly Decl[], cls: AreaClassification): string | undefined {
  const rows: string[][] = [];
  for (const decl of decls) {
    if (cls.typeLayouts.get(decl as TypeDeclaration) !== 'md_type_harness_appendix') continue;
    if (decl.kind === 'EnumDecl') {
      const vals = decl.variants
        .map((v, i) => (decl.backingType === 'Int' && decl.variantValues?.[i] !== undefined ? mdInlineCode(`${v.name} = ${decl.variantValues[i]}`) : mdInlineCode(v.name)))
        .join(', ');
      rows.push([mdInlineCode(decl.name.name), decl.backingType === 'Int' ? '`enum: Int`' : '`enum`', vals]);
    } else if (decl.kind === 'LatticeDecl') {
      rows.push([mdInlineCode(decl.name.name), '`lattice`', decl.rungs.map(r => mdInlineCode(r.name)).join(' < ')]);
    } else if (decl.kind === 'RecordDecl') {
      const fs = decl.fields.map(f => `${f.name.name}: ${formatTypeExpr(f.type)}`).join(', ');
      rows.push([mdInlineCode(decl.name.name), '`record`', mdInlineCode(`{ ${fs} }`)]);
    } else if (decl.kind === 'TypeDecl') {
      if (decl.def.kind === 'alias') rows.push([mdInlineCode(decl.name.name), '`alias`', formatTypeCode(decl.def.base)]);
      else if (decl.def.kind === 'opaque') rows.push([mdInlineCode(`${decl.name.name}${formatTypeParams(decl.typeParams)}`), '`opaque`', '—']);
      else rows.push([mdInlineCode(decl.name.name), '`union`', decl.def.variants.map(v => mdInlineCode(v.name.name)).join(', ')]);
    } else if (decl.kind === 'AtomDecl') {
      rows.push([mdInlineCode(decl.name.name), '`atom`', decl.bound !== undefined ? mdInlineCode(decl.bound.raw) : 'unbounded']);
    }
  }
  if (rows.length === 0) return undefined;
  return joinBlocks(['### Verification Harness Types', mdTable(['Type', 'Kind', 'Definition / Values'], rows)]);
}

export type { StateDecl };
