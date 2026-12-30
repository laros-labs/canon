/**
 * Author-order Markdown renderer for literate Canon specs containing `SectionDecl`
 * (`#` / `##` / `###`) and `[pub] prose {}` blocks with inline `@[...]` references
 * and `@embed(...)` splicing.
 *
 * Pure module: zero `node:` / `bun:` / `typescript` / runtime `targets/` imports.
 */

import { getDeclName, type Decl, type ExampleDecl, type ProseDecl } from '../ast.ts';
import { makeSpan } from '../diagnostics.ts';
import type { AreaEnv, ProgramEnv } from '../env.ts';
import { parseProseReferences, type ProseReference } from '../prose/refs.ts';
import {
  declDisplayTitle,
  isDeclVisibleInAudience,
  renderDeclBlock,
  type MdRenderContext,
} from './decl-render.ts';
import { compileExampleToEnglish } from './english-decls.ts';
import { formatIdent, humanizeIdent } from './english-expr.ts';
import { joinBlocks, mdInlineCode, mdSlug, type AreaDocExtraction } from './types.ts';

interface DeclLookup {
  readonly localByName: ReadonlyMap<string, Decl>;
  readonly localExamples: ReadonlyMap<string, ExampleDecl>;
  readonly crossByKey: ReadonlyMap<string, Decl>;
  readonly crossExamples: ReadonlyMap<string, ExampleDecl>;
  readonly anchors: ReadonlyMap<string, string>;
}

interface SectionNode {
  readonly depth: 1 | 2 | 3;
  readonly title: string;
  readonly blocks: string[];
  readonly children: SectionNode[];
}

/** Returns true when an area uses literate authoring (`SectionDecl` or `ProseDecl`). */
export function hasAuthorNarrative(decls: readonly Decl[]): boolean {
  return decls.some(d => d.kind === 'SectionDecl' || d.kind === 'ProseDecl');
}

function buildDeclLookup(
  area: AreaEnv,
  program: ProgramEnv,
  orderedDecls: readonly Decl[],
  audience: MdRenderContext['audience'],
): DeclLookup {
  const localByName = new Map<string, Decl>();
  const localExamples = new Map<string, ExampleDecl>();
  const crossByKey = new Map<string, Decl>();
  const crossExamples = new Map<string, ExampleDecl>();
  const anchors = new Map<string, string>();

  for (const d of orderedDecls) {
    if (d.kind === 'SectionDecl' || d.kind === 'ProseDecl') continue;
    if (d.kind === 'ExampleDecl') {
      localExamples.set(d.name.value, d);
      anchors.set(`example:${d.name.value}`, mdSlug(declDisplayTitle(d, audience)));
      continue;
    }
    const name = getDeclName(d);
    if (name !== undefined) {
      localByName.set(name, d);
      anchors.set(name, mdSlug(declDisplayTitle(d, audience)));
    }
  }

  for (const [otherName, otherArea] of program.areas) {
    if (otherName === area.areaName) continue;
    for (const d of otherArea.spec.decls) {
      if (d.kind === 'SectionDecl' || d.kind === 'ProseDecl') continue;
      if (d.kind === 'ExampleDecl') {
        crossExamples.set(`${otherName}::${d.name.value}`, d);
        continue;
      }
      const name = getDeclName(d);
      if (name !== undefined) {
        crossByKey.set(`${otherName}::${name}`, d);
      }
    }
  }

  return { localByName, localExamples, crossByKey, crossExamples, anchors };
}

function findExampleForRef(ref: ProseReference, lookup: DeclLookup): ExampleDecl | undefined {
  if (ref.area !== undefined) {
    return lookup.crossExamples.get(`${ref.area}::${ref.name}`);
  }
  return lookup.localExamples.get(ref.name);
}

function findDeclForRef(ref: ProseReference, lookup: DeclLookup): Decl | undefined {
  const targetName = ref.owner ?? ref.name;
  if (ref.area !== undefined) {
    return lookup.crossByKey.get(`${ref.area}::${targetName}`);
  }
  return lookup.localByName.get(targetName);
}

function zeroSpanFor(markdown: string) {
  return makeSpan({ line: 1, col: 1, offset: 0 }, { line: 1000000, col: 1, offset: markdown.length });
}

function collectEmbeddedTargets(
  orderedDecls: readonly Decl[],
  renderCtx: MdRenderContext,
  lookup: DeclLookup,
): { readonly embeddedDecls: Set<Decl>; readonly embeddedExamples: Set<ExampleDecl> } {
  const embeddedDecls = new Set<Decl>();
  const embeddedExamples = new Set<ExampleDecl>();

  for (const decl of orderedDecls) {
    if (decl.kind !== 'ProseDecl') continue;
    if (renderCtx.audience === 'user' && decl.isPub !== true) continue;
    const refs = parseProseReferences(decl.markdown, zeroSpanFor(decl.markdown));
    for (const ref of refs) {
      if (ref.isExampleTitle) {
        const ex = findExampleForRef(ref, lookup);
        if (ex !== undefined) embeddedExamples.add(ex);
        continue;
      }
      if (ref.syntax === 'embed') {
        const ex = findExampleForRef(ref, lookup);
        if (ex !== undefined) {
          embeddedExamples.add(ex);
          continue;
        }
        const target = findDeclForRef(ref, lookup);
        if (target !== undefined && isDeclVisibleInAudience(target, renderCtx)) {
          embeddedDecls.add(target);
        }
      } else {
        const ex = findExampleForRef(ref, lookup);
        if (ex !== undefined && findDeclForRef(ref, lookup) === undefined) {
          embeddedExamples.add(ex);
        }
      }
    }
  }

  return { embeddedDecls, embeddedExamples };
}

function renderInlineExampleScenario(ex: ExampleDecl, renderCtx: MdRenderContext): string {
  const body = compileExampleToEnglish(ex, renderCtx.englishCtx);
  const heading = `**Scenario: ${ex.name.value}**`;
  return `\n\n${joinBlocks([heading, body])}\n\n`;
}

function renderInlineRefReplacement(ref: ProseReference, renderCtx: MdRenderContext, lookup: DeclLookup): string {
  const { audience, englishCtx } = renderCtx;

  if (ref.isExampleTitle) {
    const ex = findExampleForRef(ref, lookup);
    if (ex !== undefined) return renderInlineExampleScenario(ex, renderCtx);
    return audience === 'user' ? ref.name : mdInlineCode(ref.raw);
  }

  if (ref.owner !== undefined) {
    const ownerLabel = ref.area !== undefined ? `${ref.area}::${ref.owner}` : ref.owner;
    const fullLabel = `${ownerLabel}.${ref.name}`;
    if (audience === 'user') {
      return `**${humanizeIdent(ref.owner)} ${humanizeIdent(ref.name).toLowerCase()}**`;
    }
    const anchor = ref.area === undefined ? lookup.anchors.get(ref.owner) : undefined;
    return anchor !== undefined ? `[${mdInlineCode(fullLabel)}](#${anchor})` : mdInlineCode(fullLabel);
  }

  const qualKey = ref.area !== undefined ? `${ref.area}::${ref.name}` : ref.name;
  const constVal = englishCtx.constValues.get(qualKey) ?? englishCtx.constValues.get(ref.name);
  if (constVal !== undefined) {
    if (audience === 'user') {
      return formatIdent(qualKey, englishCtx);
    }
    const anchor = ref.area === undefined ? lookup.anchors.get(ref.name) : undefined;
    const namePart = anchor !== undefined ? `[${mdInlineCode(qualKey)}](#${anchor})` : mdInlineCode(qualKey);
    return `${namePart} (${mdInlineCode(constVal)})`;
  }

  const ex = findExampleForRef(ref, lookup);
  if (ex !== undefined && findDeclForRef(ref, lookup) === undefined) {
    return renderInlineExampleScenario(ex, renderCtx);
  }

  if (audience === 'user') {
    return `**${humanizeIdent(ref.name)}**`;
  }
  const anchor = ref.area === undefined ? lookup.anchors.get(ref.name) : undefined;
  return anchor !== undefined ? `[${mdInlineCode(qualKey)}](#${anchor})` : mdInlineCode(qualKey);
}

function renderEmbedReplacement(
  ref: ProseReference,
  renderCtx: MdRenderContext,
  docs: AreaDocExtraction,
  lookup: DeclLookup,
  embedLevel: number,
): string {
  const ex = findExampleForRef(ref, lookup);
  if (ex !== undefined) {
    const rendered = renderDeclBlock(ex, docs.declDocs.get(ex), renderCtx, embedLevel);
    return rendered !== undefined ? `\n\n${rendered}\n\n` : '';
  }

  const target = findDeclForRef(ref, lookup);
  if (target === undefined) return renderCtx.audience === 'user' ? '' : mdInlineCode(ref.raw);
  if (!isDeclVisibleInAudience(target, renderCtx)) return '';
  const rendered = renderDeclBlock(target, docs.declDocs.get(target), renderCtx, embedLevel);
  return rendered !== undefined ? `\n\n${rendered}\n\n` : '';
}

function spliceProseBlock(
  prose: ProseDecl,
  renderCtx: MdRenderContext,
  docs: AreaDocExtraction,
  lookup: DeclLookup,
  embedLevel: number,
): string {
  const md = prose.markdown;
  const refs = parseProseReferences(md, zeroSpanFor(md));
  if (refs.length === 0) return md.trim();

  let out = '';
  let cursor = 0;
  for (const ref of refs) {
    const start = ref.span.start.offset;
    const end = ref.span.end.offset;
    if (start < cursor || end > md.length) continue;
    out += md.slice(cursor, start);
    out +=
      ref.syntax === 'embed'
        ? renderEmbedReplacement(ref, renderCtx, docs, lookup, embedLevel)
        : renderInlineRefReplacement(ref, renderCtx, lookup);
    cursor = end;
  }
  out += md.slice(cursor);

  return out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function pruneEmptySections(nodes: readonly SectionNode[]): SectionNode[] {
  const out: SectionNode[] = [];
  for (const node of nodes) {
    const children = pruneEmptySections(node.children);
    if (node.blocks.length === 0 && children.length === 0) continue;
    out.push({ ...node, children });
  }
  return out;
}

function collectH2Sections(nodes: readonly SectionNode[], out: SectionNode[] = []): SectionNode[] {
  for (const node of nodes) {
    if (node.depth === 2) out.push(node);
    collectH2Sections(node.children, out);
  }
  return out;
}

function renderSectionTree(nodes: readonly SectionNode[], out: string[], h1TocBar?: string): boolean {
  let placedToc = false;
  for (const node of nodes) {
    out.push(`${'#'.repeat(node.depth)} ${node.title}`);
    for (const block of node.blocks) out.push(block);
    if (!placedToc && h1TocBar !== undefined && node.depth === 1) {
      out.push(h1TocBar);
      placedToc = true;
    }
    if (renderSectionTree(node.children, out, placedToc ? undefined : h1TocBar)) placedToc = true;
  }
  return placedToc;
}

/**
 * Renders an area containing `SectionDecl` or `ProseDecl` nodes in exact author narrative order.
 * In `user` mode, non-`pub` prose blocks, non-`pub` declarations, unreferenced examples, and empty
 * sections are pruned cleanly. Embedded declarations and scenarios are never duplicated.
 */
export function buildAuthorOrderMarkdown(
  area: AreaEnv,
  program: ProgramEnv,
  docs: AreaDocExtraction,
  renderCtx: MdRenderContext,
): string {
  const lookup = buildDeclLookup(area, program, docs.orderedDecls, renderCtx.audience);
  const { embeddedDecls, embeddedExamples } = collectEmbeddedTargets(docs.orderedDecls, renderCtx, lookup);

  const preamble: string[] = [];
  const roots: SectionNode[] = [];
  const stack: SectionNode[] = [];

  for (const decl of docs.orderedDecls) {
    if (decl.kind === 'SectionDecl') {
      while (stack.length > 0 && stack[stack.length - 1]!.depth >= decl.depth) {
        stack.pop();
      }
      const node: SectionNode = { depth: decl.depth, title: decl.title, blocks: [], children: [] };
      if (stack.length === 0) {
        roots.push(node);
      } else {
        stack[stack.length - 1]!.children.push(node);
      }
      stack.push(node);
      continue;
    }

    if (decl.kind === 'ProseDecl') {
      if (renderCtx.audience === 'user' && decl.isPub !== true) continue;
      const curDepth = stack.length > 0 ? stack[stack.length - 1]!.depth : 1;
      const embedLevel = Math.min(6, Math.max(3, curDepth + 1));
      const spliced = spliceProseBlock(decl, renderCtx, docs, lookup, embedLevel);
      if (spliced.length > 0) {
        const target = stack.length > 0 ? stack[stack.length - 1]!.blocks : preamble;
        const hasEmbed = parseProseReferences(decl.markdown, zeroSpanFor(decl.markdown)).some(r => r.syntax === 'embed');
        target.push(hasEmbed ? `${spliced}\n\n---` : spliced);
      }
      continue;
    }

    if (decl.kind === 'ExampleDecl' && embeddedExamples.has(decl)) continue;
    if (embeddedDecls.has(decl)) continue;
    if (!isDeclVisibleInAudience(decl, renderCtx)) continue;

    const curDepth = stack.length > 0 ? stack[stack.length - 1]!.depth : 1;
    const rendered = renderDeclBlock(decl, docs.declDocs.get(decl), renderCtx, Math.min(6, curDepth + 1));
    if (rendered !== undefined && rendered.length > 0) {
      (stack.length > 0 ? stack[stack.length - 1]!.blocks : preamble).push(rendered);
    }
  }

  const visibleRoots = renderCtx.audience === 'user' ? pruneEmptySections(roots) : roots;
  const h2Sections = collectH2Sections(visibleRoots);
  const tocBar =
    h2Sections.length >= 2
      ? `**Contents:** ${h2Sections.map(s => `[${s.title}](#${mdSlug(s.title)})`).join(' · ')}`
      : undefined;
  const parts: string[] = [];

  const needsTopTitle =
    preamble.length > 0 || visibleRoots.length === 0 || visibleRoots[0]!.depth > 1;
  if (needsTopTitle) {
    const title = renderCtx.audience === 'user' ? humanizeIdent(area.areaName) : area.areaName;
    parts.push(`# ${title}`);
    if (renderCtx.audience === 'dev' && docs.areaDoc !== undefined) {
      parts.push(docs.areaDoc);
    }
    parts.push(...preamble);
    if (tocBar !== undefined) parts.push(tocBar);
    renderSectionTree(visibleRoots, parts);
  } else {
    renderSectionTree(visibleRoots, parts, tocBar);
  }

  return `${parts.join('\n\n')}\n`;
}
