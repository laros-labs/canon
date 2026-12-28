/**
 * Pure Core parser for declaration-leading `@canon-allow` / `canon-allow:` pragmas
 * (e.g. `// canon-allow: W536 <reason>`, `/** @canon-allow W536 <reason> *\/`, or `# canon-allow: W536 <reason>`).
 *
 * Bare reason-less pragmas, non-comment code prefixes/suffixes, and prose mentions are rejected.
 * Pure module: zero `node:*`, `bun:*`, or `typescript` imports.
 */

import { toPosixPath } from '../paths.ts';

export interface CanonAllowPragmaMatch {
  readonly allowed: boolean;
  readonly reason?: string;
  readonly missingReason?: boolean;
}

const PRAGMA_RE = /^@?canon-allow\s*:?\s*([WE]\d{3}(?:\s*,\s*[WE]\d{3})*)(?=$|[\s:\-\u2014])(.*)$/i;

function stripCommentLinePrefix(rawLine: string): string {
  let s = rawLine.trim();
  if (s.startsWith('/**')) s = s.slice(3);
  else if (s.startsWith('/*')) s = s.slice(2);
  else if (s.startsWith('///')) s = s.slice(3);
  else if (s.startsWith('//')) s = s.slice(2);
  else if (s.startsWith('#')) s = s.slice(1);
  else if (s.startsWith('*') && !s.startsWith('*/')) s = s.slice(1);
  const closeIdx = s.indexOf('*/');
  if (closeIdx >= 0) s = s.slice(0, closeIdx);
  return s.trim();
}

function isCommentOnlyBlockLine(trimmed: string): boolean {
  if (!trimmed.startsWith('/*') || !trimmed.endsWith('*/')) return false;
  return trimmed.replace(/\/\*[\s\S]*?\*\//g, '').trim() === '';
}

function extractLeadingInlineBlockComments(line: string, declStartCol0Based?: number): string {
  const prefix = declStartCol0Based !== undefined ? line.slice(0, Math.max(0, declStartCol0Based)) : line;
  let pos = 0;
  const blocks: string[] = [];
  while (pos < prefix.length) {
    while (pos < prefix.length && (prefix[pos] === ' ' || prefix[pos] === '\t')) pos += 1;
    if (pos >= prefix.length) break;
    if (prefix[pos] === '/' && prefix[pos + 1] === '*') {
      const end = prefix.indexOf('*/', pos + 2);
      if (end < 0) return '';
      blocks.push(prefix.slice(pos, end + 2));
      pos = end + 2;
      continue;
    }
    // Non-comment code appeared before the declaration on the same line.
    if (declStartCol0Based !== undefined) return '';
    break;
  }
  return blocks.join('\n');
}

/**
 * Parses leading comment text for a scoped `@canon-allow <code> <reason>` pragma matching `targetCode`.
 * Supports comma-separated codes (`W536, W537`) and requires at least 3 alphanumeric characters in `reason`.
 */
export function parseCanonAllowCommentText(commentText: string, targetCode: string): CanonAllowPragmaMatch {
  const want = targetCode.toUpperCase();
  let sawMissingReason = false;
  for (const rawLine of commentText.split(/\r?\n/)) {
    const cleaned = stripCommentLinePrefix(rawLine);
    const m = PRAGMA_RE.exec(cleaned);
    if (m === null) continue;
    const codes = m[1]!.split(',').map(c => c.trim().toUpperCase());
    if (!codes.includes(want)) continue;
    const reason = m[2]!.replace(/^[\s:\-\u2014]+/, '').trim();
    const alnumCount = reason.match(/[A-Za-z0-9]/g)?.length ?? 0;
    if (alnumCount >= 3) {
      return { allowed: true, reason };
    }
    sawMissingReason = true;
  }
  return sawMissingReason ? { allowed: false, missingReason: true } : { allowed: false };
}

function collectLeadingCommentLines(sourceText: string, declStartLine1Based: number, declStartCol0Based?: number): string {
  const lines = sourceText.split(/\r?\n/);
  const collected: string[] = [];

  const curIdx = declStartLine1Based - 1;
  const inlineBlock = curIdx >= 0 && curIdx < lines.length ? extractLeadingInlineBlockComments(lines[curIdx]!, declStartCol0Based) : '';

  let i = declStartLine1Based - 2; // 0-indexed line immediately before declaration
  // Allow at most 1 blank line separating a doc/pragma comment from the declaration.
  if (i >= 0 && lines[i]!.trim() === '') i -= 1;

  let inBlockComment = false;
  let blockBuf: string[] = [];
  while (i >= 0) {
    const trimmed = lines[i]!.trim();
    if (inBlockComment) {
      blockBuf.push(lines[i]!);
      if (trimmed.startsWith('/*')) {
        collected.push(...blockBuf);
        blockBuf = [];
        inBlockComment = false;
      } else if (trimmed.includes('/*') && !trimmed.startsWith('*')) {
        // Code preceded `/*` on the opening line (e.g. `const x = 1; /* ...`).
        break;
      }
      i -= 1;
      continue;
    }
    if (trimmed.startsWith('//') || trimmed.startsWith('#')) {
      collected.push(lines[i]!);
      i -= 1;
      continue;
    }
    if (isCommentOnlyBlockLine(trimmed)) {
      collected.push(lines[i]!);
      i -= 1;
      continue;
    }
    if (trimmed.endsWith('*/') && !trimmed.includes('/*')) {
      inBlockComment = true;
      blockBuf = [lines[i]!];
      i -= 1;
      continue;
    }
    break;
  }

  const ordered = collected.reverse();
  if (inlineBlock.length > 0) ordered.push(inlineBlock);
  return ordered.join('\n');
}

/**
 * Inspects the comment block immediately preceding `declStartLine1Based` (and any same-line
 * leading `/* ... *\/` before `declStartCol0Based`) for a valid `@canon-allow` pragma matching `targetCode`.
 */
export function inspectCanonAllowPragma(
  sourceText: string,
  declStartLine1Based: number,
  targetCode: string,
  declStartCol0Based?: number,
): CanonAllowPragmaMatch {
  const block = collectLeadingCommentLines(sourceText, declStartLine1Based, declStartCol0Based);
  if (block.length === 0) return { allowed: false };
  return parseCanonAllowCommentText(block, targetCode);
}

/** Returns `true` iff a valid reason-bearing `@canon-allow` pragma precedes `declStartLine1Based`. */
export function hasValidCanonAllowPragma(
  sourceText: string,
  declStartLine1Based: number,
  targetCode: string,
  declStartCol0Based?: number,
): boolean {
  return inspectCanonAllowPragma(sourceText, declStartLine1Based, targetCode, declStartCol0Based).allowed;
}

/** Collects `normalizedFile::name` keys for declarations carrying a valid `@canon-allow W536 <reason>` pragma. */
export function collectAllowedW536Keys(
  fileContents: ReadonlyMap<string, string>,
  decls: readonly { readonly file: string; readonly name: string; readonly line: number; readonly col?: number }[],
): Set<string> {
  const allowed = new Set<string>();
  for (const d of decls) {
    const norm = toPosixPath(d.file);
    const content = fileContents.get(norm) ?? fileContents.get(d.file);
    if (content !== undefined && hasValidCanonAllowPragma(content, d.line, 'W536', d.col)) {
      allowed.add(`${norm}::${d.name}`);
    }
  }
  return allowed;
}
