/**
 * Pure Core Source Map v3 (Base64-VLQ) decoder and exact V8 coverage line-hit mapper.
 *
 * Pure module: zero `node:*`, `bun:*`, or `typescript` imports.
 */

export interface SourceMapSegment {
  readonly genLine: number;
  readonly genCol: number;
  readonly origLine: number;
  readonly origCol: number;
}

export interface CoverageRangeLike {
  readonly startOffset: number;
  readonly endOffset: number;
  readonly count: number;
}

const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_LUT = new Int8Array(128).fill(-1);
for (let i = 0; i < B64_CHARS.length; i++) {
  B64_LUT[B64_CHARS.charCodeAt(i)] = i;
}

function decodeVlqValue(str: string, posRef: { pos: number }): number | null {
  let result = 0;
  let shift = 0;
  while (posRef.pos < str.length) {
    const code = str.charCodeAt(posRef.pos++);
    if (code >= 128) return null;
    const digit = B64_LUT[code]!;
    if (digit < 0) return null;
    result |= (digit & 0x1f) << shift;
    shift += 5;
    if ((digit & 0x20) === 0) {
      const isNeg = (result & 1) === 1;
      const value = result >>> 1;
      return isNeg ? -value : value;
    }
    if (shift > 30) return null;
  }
  return null;
}

/** Decodes a Source Map v3 JSON string into `(genLine, genCol) -> (origLine, origCol)` segments (`origLine` 1-based). */
export function decodeSourceMapSegments(rawMapJson: string): readonly SourceMapSegment[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawMapJson);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const map = parsed as { readonly version?: unknown; readonly mappings?: unknown };
  if (map.version !== 3 || typeof map.mappings !== 'string') return null;

  const segments: SourceMapSegment[] = [];
  const lines = map.mappings.split(';');
  let origSource = 0;
  let origLine0 = 0;
  let origCol = 0;

  for (let genLine = 0; genLine < lines.length; genLine++) {
    const lineStr = lines[genLine]!;
    if (lineStr.length === 0) continue;
    let genCol = 0;
    const groups = lineStr.split(',');
    for (const group of groups) {
      if (group.length === 0) continue;
      const posRef = { pos: 0 };
      const dGenCol = decodeVlqValue(group, posRef);
      if (dGenCol === null) return null;
      genCol += dGenCol;
      if (posRef.pos >= group.length) continue;

      const dSrc = decodeVlqValue(group, posRef);
      const dOrigLine = decodeVlqValue(group, posRef);
      const dOrigCol = decodeVlqValue(group, posRef);
      if (dSrc === null || dOrigLine === null || dOrigCol === null) return null;
      origSource += dSrc;
      origLine0 += dOrigLine;
      origCol += dOrigCol;
      // Map only primary source (index 0) with valid 1-based original line.
      if (origSource === 0 && origLine0 >= 0) {
        segments.push({ genLine, genCol, origLine: origLine0 + 1, origCol });
      }
    }
  }
  return segments;
}

function buildLineStarts(text: string): readonly number[] {
  const starts: number[] = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function innermostRangeCount(offset: number, ranges: readonly CoverageRangeLike[]): number {
  let bestSpan = Number.POSITIVE_INFINITY;
  let bestCount = -1;
  for (const r of ranges) {
    if (offset >= r.startOffset && offset < r.endOffset) {
      const span = r.endOffset - r.startOffset;
      if (span < bestSpan || (span === bestSpan && r.count > bestCount)) {
        bestSpan = span;
        bestCount = r.count;
      }
    }
  }
  return bestCount;
}

/**
 * Computes exact original-source line hit counts by projecting V8 generated-JS ranges
 * through a Source Map v3 JSON string.
 */
export function computeLineHitsFromSourceMap(
  generatedCode: string,
  sourceMapJson: string,
  ranges: readonly CoverageRangeLike[],
): { readonly lineHits: Readonly<Record<number, number>>; readonly linesHit: number; readonly linesFound: number } | null {
  const segments = decodeSourceMapSegments(sourceMapJson);
  if (segments === null || segments.length === 0 || ranges.length === 0) return null;

  const genLineStarts = buildLineStarts(generatedCode);
  const lineHits: Record<number, number> = {};
  for (const seg of segments) {
    if (seg.genLine >= genLineStarts.length) continue;
    const genOffset = genLineStarts[seg.genLine]! + seg.genCol;
    if (genOffset < 0 || genOffset >= generatedCode.length) continue;
    const ch = generatedCode.charCodeAt(genOffset);
    // Ignore trailing newline/closing-brace/whitespace-only mapping tokens.
    if (ch === 10 || ch === 13 || ch === 125 || ch === 59 || ch === 32 || ch === 9) continue;
    const count = innermostRangeCount(genOffset, ranges);
    if (count < 0) continue;
    const prev = lineHits[seg.origLine];
    if (prev === undefined || count > prev) {
      lineHits[seg.origLine] = count;
    }
  }

  let linesFound = 0;
  let linesHit = 0;
  for (const count of Object.values(lineHits)) {
    linesFound += 1;
    if (count > 0) linesHit += 1;
  }
  return linesFound > 0 ? { lineHits, linesHit, linesFound } : null;
}

/** Resolves a 0-based generated JS character offset to its 1-based original source line via Source Map v3. */
export function resolveOriginalLineFromGeneratedOffset(generatedCode: string, sourceMapJson: string, genOffset: number): number | null {
  const segments = decodeSourceMapSegments(sourceMapJson);
  if (segments === null || segments.length === 0) return null;
  const genLineStarts = buildLineStarts(generatedCode);
  let bestOffset = -1;
  let bestLine: number | null = null;
  for (const seg of segments) {
    if (seg.genLine >= genLineStarts.length) continue;
    const segOff = genLineStarts[seg.genLine]! + seg.genCol;
    if (segOff <= genOffset && segOff >= bestOffset) {
      bestOffset = segOff;
      bestLine = seg.origLine;
    }
  }
  return bestLine;
}
