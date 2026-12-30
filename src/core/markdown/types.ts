/**
 * Pure types, Markdown formatting primitives, and deterministic fragment/doc-comment
 * extraction for Canon's readable Markdown specification compiler.
 *
 * Pure module (zero `node:` / `bun:` / `typescript` / runtime `targets/` imports).
 */

import type { CodecOpts, Decl, SkipClause, StringNode } from '../ast.ts';
import { getDeclName } from '../ast.ts';
import type { CodecOptions } from '../config-codec.ts';
import type { AreaEnv, CheckedFileInput } from '../env.ts';
import { displayWidth } from '../formatter/comments.ts';
import { formatExpr, formatTypeExpr } from '../formatter/expr.ts';
import type { Comment } from '../lexer.ts';
import { compareCodePoints } from '../tokens.ts';

import type {
  MarkdownChapter,
  MarkdownExprStyle,
  MarkdownLawRole,
  MarkdownTypeLayout,
  RuleIdiomKind,
} from '../../targets/canon_targets.types.canon.ts';
import type { DocTargetLangId } from './target-surface.ts';
import type { EnglishAudience, RuleIdiomFlags } from './english-idioms.ts';

export type MdChapterId = MarkdownChapter;
export type MdLawRole = MarkdownLawRole;
export type MdTypeLayout = MarkdownTypeLayout;
export type MdExprStyle = MarkdownExprStyle;

export interface MdPolicy {
  readonly chapters?: readonly MdChapterId[];
  readonly chapterOrder: (ch: MdChapterId) => number;
  readonly chapterTitle: (ch: MdChapterId) => string;
  readonly shouldEmitChapter: (itemCount: number, includeEmpty: boolean) => boolean;
  readonly classifyLawRole: (isPureMode: boolean, hasStepQuantifier: boolean, callsInternalBindsFn: boolean) => MdLawRole;
  readonly classifyTypeLayout: (
    isStructuredComposite: boolean,
    isPub: boolean,
    referencedInDomain: boolean,
    referencedInHarness: boolean,
  ) => MdTypeLayout;
  readonly classifyExprStyle: (isMultiline: boolean, exceedsInlineCap: boolean, isBranchingExpr: boolean) => MdExprStyle;
  readonly includeEmpty?: boolean;
  readonly inlineExprCap?: number;
  readonly audience?: EnglishAudience;
  readonly targetLang?: DocTargetLangId;
  readonly isSurfaceVisible?: (isPubDecl: boolean, isGhostOrDropped: boolean) => boolean;
  readonly selectIdiom?: (flags: RuleIdiomFlags) => RuleIdiomKind;
  readonly codec?: CodecOptions;
  readonly enumStripPrefix?: boolean;
  readonly enumPrefixes?: Readonly<Record<string, string>>;
}

export interface MdDecisionCitation {
  readonly decisionId: string;
  readonly construct: string;
  readonly declaration: string;
  readonly rationale: string;
}

export interface MdChapterPlan {
  readonly id: MdChapterId;
  readonly itemCount: number;
  readonly markdown: string;
}

export interface MdDocumentPlan {
  readonly areaName: string;
  readonly version: string;
  readonly introMarkdown: string;
  readonly chapters: readonly MdChapterPlan[];
}

export interface OrderedFragmentInfo {
  readonly stem: string;
  readonly isPrimary: boolean;
  readonly input: CheckedFileInput;
}

export interface AreaDocExtraction {
  readonly fragments: readonly OrderedFragmentInfo[];
  readonly orderedDecls: readonly Decl[];
  readonly areaDoc?: string;
  readonly declDocs: ReadonlyMap<Decl, string>;
}

/** Escapes a value for safe single-line placement inside a Markdown table cell. */
export function escapeMdTableCell(text: string): string {
  return text.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
}

/** Wraps inline code in a backtick span strictly longer than any backtick run inside `text`. */
export function mdInlineCode(text: string): string {
  const flat = text.replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
  const fence = '`'.repeat(maxBacktickRun(flat) + 1);
  if (flat.startsWith('`') || flat.endsWith('`') || (flat.startsWith(' ') && flat.endsWith(' '))) {
    return `${fence} ${flat} ${fence}`;
  }
  return `${fence}${flat}${fence}`;
}

/** Wraps multiline code in a fenced Markdown block safe against embedded backticks. */
export function mdCodeBlock(content: string, lang = 'canon'): string {
  const fence = '`'.repeat(Math.max(3, maxBacktickRun(content) + 1));
  return `${fence}${lang}\n${content}\n${fence}`;
}

function maxBacktickRun(text: string): number {
  let max = 0;
  let cur = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '`') {
      cur++;
      if (cur > max) max = cur;
    } else {
      cur = 0;
    }
  }
  return max;
}

/** Generates a deterministic GFM/Astro heading anchor slug. */
export function mdSlug(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/[^a-z0-9_ -]/g, '')
    .trim()
    .replace(/ /g, '-');
}

/** Renders an aligned, space-padded Markdown table using terminal display widths. */
export function mdTable(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const escapedHeaders = headers.map(escapeMdTableCell);
  const escapedRows = rows.map(r => headers.map((_, i) => escapeMdTableCell(r[i] ?? '')));
  const widths = escapedHeaders.map(h => Math.max(3, displayWidth(h)));
  for (const row of escapedRows) {
    for (let i = 0; i < widths.length; i++) {
      const w = displayWidth(row[i] ?? '');
      if (w > widths[i]!) widths[i] = w;
    }
  }
  const pad = (cell: string, target: number): string => {
    const gap = target - displayWidth(cell);
    return gap > 0 ? `${cell}${' '.repeat(gap)}` : cell;
  };
  const head = `| ${escapedHeaders.map((h, i) => pad(h, widths[i]!)).join(' | ')} |`;
  const sep = `| ${widths.map(w => `:${'-'.repeat(Math.max(2, w - 1))}`).join(' | ')} |`;
  const body = escapedRows.map(r => `| ${r.map((c, i) => pad(c, widths[i]!)).join(' | ')} |`);
  return [head, sep, ...body].join('\n');
}

/** Formats declaration doc comment, `because` prose, and decision citations without blockquote spam. */
export function formatProseRationale(
  because: StringNode | undefined,
  decisions: readonly StringNode[] | undefined,
  docComment?: string,
): string | undefined {
  const paras: string[] = [];
  const doc = docComment?.trim() ?? '';
  const bec = because?.value.trim() ?? '';
  const decs = [...new Set(decisions?.map(d => d.value.trim()).filter(d => d.length > 0) ?? [])];

  if (doc.length > 0) paras.push(doc);
  if (bec.length > 0) {
    const decSuffix = decs.length > 0 ? ` *(${decs.map(mdInlineCode).join(', ')})*` : '';
    paras.push(`${bec}${decSuffix}`);
  } else if (decs.length > 0) {
    if (paras.length > 0) {
      paras[paras.length - 1] = `${paras[paras.length - 1]} *(${decs.map(mdInlineCode).join(', ')})*`;
    } else {
      paras.push(`*(${decs.map(mdInlineCode).join(', ')})*`);
    }
  }
  return paras.length > 0 ? paras.join('\n\n') : undefined;
}

/** Renders sorted codec key/value pairs for compact inline display. */
export function formatCodecOptsInline(opts: CodecOpts | undefined): string | undefined {
  if (opts === undefined || opts.fields.length === 0) return undefined;
  const sorted = [...opts.fields].sort((a, b) => compareCodePoints(a.name.name, b.name.name));
  return sorted.map(f => `${f.name.name}: ${formatExpr(f.value)}`).join(', ');
}

/** Formats `skip when` precondition clauses as concise prose bullet items. */
export function formatSkipsList(skips: readonly SkipClause[]): string | undefined {
  if (skips.length === 0) return undefined;
  const lines = ['**Excluded inputs (`skip when`):**'];
  for (const s of skips) {
    const becauseText = s.because.value.trim();
    const decs = s.decisions?.map(d => d.value.trim()).filter(d => d.length > 0) ?? [];
    const suffix = decs.length > 0 ? ` *(${decs.map(mdInlineCode).join(', ')})*` : '';
    lines.push(`- ${mdInlineCode(formatExpr(s.condition))}${becauseText.length > 0 ? ` — ${becauseText}` : ''}${suffix}`);
  }
  return lines.join('\n');
}

/** Formats optional generic type parameters `<T, U>`. */
export function formatTypeParams(typeParams: readonly { readonly name: string }[] | undefined): string {
  if (typeParams === undefined || typeParams.length === 0) return '';
  return `<${typeParams.map(t => t.name).join(', ')}>`;
}

/** Formats an optional `rec (depth N)` annotation. */
export function formatRecNote(
  isRec: boolean | undefined,
  maxDepth: { readonly raw: string } | undefined,
  maxDepthRef: { readonly name: string } | undefined,
): string | undefined {
  if (!isRec) return undefined;
  if (maxDepth !== undefined) return `recursive (max depth \`${maxDepth.raw}\`)`;
  if (maxDepthRef !== undefined) return `recursive (max depth \`${maxDepthRef.name}\`)`;
  return 'recursive';
}

/** Joins non-empty Markdown blocks with a blank line separator. */
export function joinBlocks(blocks: readonly (string | undefined | null)[]): string {
  return blocks.filter((b): b is string => typeof b === 'string' && b.length > 0).join('\n\n');
}

/** Formats a `TypeExpr` as safe inline code. */
export function formatTypeCode(te: Parameters<typeof formatTypeExpr>[0]): string {
  return mdInlineCode(formatTypeExpr(te));
}

function fileStem(rawPath: string): string {
  const base = rawPath.replace(/\\/g, '/').split('/').pop() ?? rawPath;
  return base.endsWith('.canon') ? base.slice(0, -6) : base;
}

function stripCommentPrefix(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('--')) return null;
  const body = trimmed.slice(2).trim();
  if (body.length === 0) return '';
  if (/^[-=*_#]{3,}$/.test(body)) return null;
  if (body.startsWith('@canon-allow')) return null;
  return body;
}

function joinCommentProse(comments: readonly Comment[]): string | undefined {
  const lines: string[] = [];
  for (const c of comments) {
    const cleaned = stripCommentPrefix(c.text);
    if (cleaned === null) continue;
    lines.push(cleaned);
  }
  const paragraphs: string[] = [];
  let cur: string[] = [];
  for (const line of lines) {
    if (line.length === 0) {
      if (cur.length > 0) {
        paragraphs.push(cur.join(' '));
        cur = [];
      }
    } else {
      cur.push(line);
    }
  }
  if (cur.length > 0) paragraphs.push(cur.join(' '));
  return paragraphs.length > 0 ? paragraphs.join('\n\n') : undefined;
}

function findAttachedBlockStartLine(comments: readonly Comment[], targetLine: number, minLine: number): number {
  let expectedLine = targetLine - 1;
  let startLine = targetLine;
  for (let i = comments.length - 1; i >= 0; i--) {
    const c = comments[i]!;
    if (c.span.start.line > expectedLine) continue;
    if (c.span.start.line < minLine) break;
    if (c.span.end.line === expectedLine) {
      if (stripCommentPrefix(c.text) === null) break;
      startLine = c.span.start.line;
      expectedLine = startLine - 1;
    } else if (c.span.start.line < expectedLine) {
      break;
    }
  }
  return startLine;
}

/** Extracts contiguous `--` doc comments immediately above `targetLine` (touching `targetLine - 1`). */
function extractAttachedDoc(comments: readonly Comment[], targetLine: number, minLine: number): string | undefined {
  const collected: Comment[] = [];
  let expectedLine = targetLine - 1;
  for (let i = comments.length - 1; i >= 0; i--) {
    const c = comments[i]!;
    if (c.span.start.line > expectedLine) continue;
    if (c.span.start.line < minLine) break;
    if (c.span.end.line === expectedLine) {
      if (stripCommentPrefix(c.text) === null) break;
      collected.push(c);
      expectedLine = c.span.start.line - 1;
    } else if (c.span.start.line < expectedLine) {
      break;
    }
  }
  if (collected.length === 0) return undefined;
  collected.reverse();
  return joinCommentProse(collected);
}

function firstDeclSortKey(input: CheckedFileInput): string {
  for (const d of input.ast.decls) {
    const name = getDeclName(d);
    if (name !== undefined) return name;
  }
  return '';
}

/**
 * Orders area fragments deterministically (primary file first, then fragments by normalized
 * basename stem and first decl name) and extracts leading area prose + attached declaration docs.
 */
export function orderFragmentsAndExtractDocs(area: AreaEnv): AreaDocExtraction {
  const fragDeclSet = new Set<Decl>();
  for (const f of area.fragments) {
    for (const d of f.ast.decls) fragDeclSet.add(d);
  }
  const primaryDecls = area.spec.decls.filter(d => !fragDeclSet.has(d));
  const primaryInfo: OrderedFragmentInfo = {
    stem: fileStem(area.file),
    isPrimary: true,
    input: { file: area.file, ast: { ...area.spec, decls: primaryDecls } },
  };
  const extraFrags: OrderedFragmentInfo[] = area.fragments
    .filter(f => f.file !== area.file)
    .map(input => ({
      stem: fileStem(input.file),
      isPrimary: false,
      input,
    }))
    .sort((a, b) => compareCodePoints(a.stem, b.stem) || compareCodePoints(firstDeclSortKey(a.input), firstDeclSortKey(b.input)));

  const fragments: OrderedFragmentInfo[] = [primaryInfo, ...extraFrags];

  const orderedDecls: Decl[] = [];
  const declDocs = new Map<Decl, string>();
  const areaDocParts: string[] = [];

  for (const frag of fragments) {
    const ast = frag.input.ast;
    const comments = ast.comments ?? [];
    if (frag.isPrimary && comments.length > 0) {
      const headerLine = ast.area.span.start.line;
      const firstDeclLine = ast.decls[0]?.span.start.line ?? Number.MAX_SAFE_INTEGER;
      const firstUseLine = ast.uses[0]?.span.start.line ?? Number.MAX_SAFE_INTEGER;
      const afterHeaderEnd = ast.area.span.end.line;
      const bodyStartLine = Math.min(firstDeclLine, firstUseLine);

      const aboveHeader = comments.filter(c => c.span.end.line < headerLine);
      const firstAttachedLine = findAttachedBlockStartLine(comments, bodyStartLine, afterHeaderEnd + 1);
      const detachedAfterHeader = comments.filter(
        c => c.span.start.line > afterHeaderEnd && c.span.end.line < firstAttachedLine - 1,
      );
      const lead = joinCommentProse([...aboveHeader, ...detachedAfterHeader]);
      if (lead !== undefined) areaDocParts.push(lead);
    }

    let prevDeclEndLine = ast.area.span.end.line;
    for (const u of ast.uses) {
      if (u.span.end.line > prevDeclEndLine) prevDeclEndLine = u.span.end.line;
    }
    for (const decl of ast.decls) {
      orderedDecls.push(decl);
      const doc = extractAttachedDoc(comments, decl.span.start.line, prevDeclEndLine + 1);
      if (doc !== undefined) declDocs.set(decl, doc);
      prevDeclEndLine = decl.span.end.line;
    }
  }

  return {
    fragments,
    orderedDecls,
    areaDoc: areaDocParts.length > 0 ? areaDocParts.join('\n\n') : undefined,
    declDocs,
  };
}
