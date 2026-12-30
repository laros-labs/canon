/**
 * Pure Core coverage report formatting (human table, LCOV) and downward-only floor ratchet evaluation.
 *
 * Pure module: zero `node:*`, `bun:*`, or `typescript` imports.
 */

import { evaluateCoverageFloorVerdict } from './canon_guardrails.rules.canon.ts';
import type { CodeCoverageReport, CoverageFloorRatchetEntry, FileCodeCoverage, V8ScriptCoverage } from './coverage-summary.ts';
import { makeDiagnostic, type Diagnostic } from './diagnostics.ts';
import { resolveOriginalLineFromGeneratedOffset } from './sourcemap.ts';
import { compareCodePoints } from './tokens.ts';

export interface UncoveredFunctionEntry {
  readonly file: string;
  readonly name: string;
  readonly line: number;
}

const NON_EXEC_LINE_RE =
  /^(?:$|\/\/|\/\*|\*\/|\*(?:\s|$)|[{}[\]();,]+$|import\s+type\b|export\s+type\b|type\s+[A-Za-z_]\w*\s*=|export\s+interface\b|interface\s+[A-Za-z_]\w*\b)/;

function isExecutableSourceLine(trimmed: string, inBlockComment: boolean): { readonly exec: boolean; readonly nextBlockComment: boolean } {
  if (inBlockComment) {
    const endIdx = trimmed.indexOf('*/');
    if (endIdx < 0) return { exec: false, nextBlockComment: true };
    const after = trimmed.slice(endIdx + 2).trim();
    return { exec: after.length > 0 && !NON_EXEC_LINE_RE.test(after), nextBlockComment: false };
  }
  if (trimmed.startsWith('/*')) {
    const endIdx = trimmed.indexOf('*/', 2);
    if (endIdx < 0) return { exec: false, nextBlockComment: true };
    const after = trimmed.slice(endIdx + 2).trim();
    return { exec: after.length > 0 && !NON_EXEC_LINE_RE.test(after), nextBlockComment: false };
  }
  if (NON_EXEC_LINE_RE.test(trimmed)) return { exec: false, nextBlockComment: false };
  return { exec: true, nextBlockComment: false };
}

/** Returns 1-based executable line numbers in `source` (TS/JS, Python, or Rust). */
export function extractExecutableLineNumbers(source: string, filePath?: string): readonly number[] {
  if (filePath !== undefined && filePath.endsWith('.py')) {
    const pyLines: number[] = [];
    const lines = source.split('\n');
    let inDocDelim: '"""' | "'''" | null = null;
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i]!.trim();
      if (inDocDelim !== null) {
        if (trimmed.includes(inDocDelim)) inDocDelim = null;
        continue;
      }
      if (trimmed.length === 0 || trimmed.startsWith('#') || trimmed.startsWith('@')) continue;
      if (trimmed.startsWith('"""') || trimmed.startsWith("'''")) {
        const delim = trimmed.slice(0, 3) as '"""' | "'''";
        const rest = trimmed.slice(3);
        if (!rest.includes(delim)) inDocDelim = delim;
        continue;
      }
      if (/^(?:import|from)\s+/.test(trimmed) || /^(?:TYPE_CHECKING\b|class\s+\w+\(Protocol\)|def\s+.*\.\.\.)/.test(trimmed)) continue;
      pyLines.push(i + 1);
    }
    return pyLines;
  }
  if (filePath !== undefined && filePath.endsWith('.rs')) {
    const rsLines: number[] = [];
    const lines = source.split('\n');
    let inBlock = false;
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i]!.trim();
      if (inBlock) {
        if (trimmed.includes('*/')) inBlock = false;
        continue;
      }
      if (trimmed.startsWith('/*')) {
        if (!trimmed.includes('*/')) inBlock = true;
        continue;
      }
      if (
        trimmed.length === 0 ||
        trimmed.startsWith('//') ||
        trimmed.startsWith('#[') ||
        trimmed.startsWith('#![') ||
        /^[{}()[\];,]+$/.test(trimmed) ||
        /^(?:pub(?:\([^)]*\))?\s+)?use\s+/.test(trimmed) ||
        /^(?:pub(?:\([^)]*\))?\s+)?mod\s+[A-Za-z_]\w*;$/.test(trimmed)
      ) {
        continue;
      }
      rsLines.push(i + 1);
    }
    return rsLines;
  }
  const execLines: number[] = [];
  let inBlockComment = false;
  let inTypeBlock = false;
  let typeBraceDepth = 0;
  let inEsmClause = false;
  let esmBraceDepth = 0;
  let inTypeAlias = false;
  let aliasBraceDepth = 0;
  const lines = source.split('\n');

  const stripLineStringsAndComments = (text: string): string => {
    let out = '';
    let i = 0;
    let quote: string | null = null;
    while (i < text.length) {
      const ch = text[i]!;
      const nxt = text[i + 1];
      if (quote !== null) {
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === quote) quote = null;
        i += 1;
        continue;
      }
      if (ch === '/' && nxt === '/') break;
      if (ch === '/' && nxt === '*') {
        const end = text.indexOf('*/', i + 2);
        if (end < 0) break;
        i = end + 2;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        quote = ch;
        i += 1;
        continue;
      }
      out += ch;
      i += 1;
    }
    return out;
  };
  const countBraces = (text: string): number => {
    let delta = 0;
    for (const ch of stripLineStringsAndComments(text)) {
      if (ch === '{') delta += 1;
      else if (ch === '}') delta -= 1;
    }
    return delta;
  };
  const isAliasContinuation = (nextLine: string | undefined): boolean => {
    if (nextLine === undefined) return false;
    const nt = nextLine.trim();
    return nt.startsWith('|') || nt.startsWith('&');
  };

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    const lineNum = i + 1;

    if (inBlockComment) {
      const endIdx = trimmed.indexOf('*/');
      if (endIdx < 0) continue;
      inBlockComment = false;
      const after = trimmed.slice(endIdx + 2).trim();
      if (after.length === 0 || NON_EXEC_LINE_RE.test(after)) continue;
    }

    if (inTypeBlock) {
      typeBraceDepth += countBraces(trimmed);
      if (typeBraceDepth <= 0) {
        inTypeBlock = false;
        typeBraceDepth = 0;
      }
      continue;
    }

    if (inEsmClause) {
      esmBraceDepth += countBraces(trimmed);
      if (esmBraceDepth <= 0 && (trimmed.includes('from ') || trimmed.endsWith(';') || trimmed.endsWith('}'))) {
        inEsmClause = false;
        esmBraceDepth = 0;
      }
      continue;
    }

    if (inTypeAlias) {
      if (trimmed.length === 0) {
        if (aliasBraceDepth <= 0 && !isAliasContinuation(lines[i + 1])) {
          inTypeAlias = false;
          aliasBraceDepth = 0;
        }
        continue;
      }
      if (trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) continue;
      if (aliasBraceDepth <= 0 && !trimmed.startsWith('|') && !trimmed.startsWith('&') && !trimmed.startsWith('}')) {
        inTypeAlias = false;
        aliasBraceDepth = 0;
        // Fall through to classify this new statement normally.
      } else {
        aliasBraceDepth += countBraces(trimmed);
        if (aliasBraceDepth <= 0 && (trimmed.endsWith(';') || !isAliasContinuation(lines[i + 1]))) {
          inTypeAlias = false;
          aliasBraceDepth = 0;
        }
        continue;
      }
    }

    if (/^(?:export\s+)?interface\b/.test(trimmed) && trimmed.includes('{')) {
      typeBraceDepth = countBraces(trimmed);
      if (typeBraceDepth > 0) inTypeBlock = true;
      continue;
    }

    if (/^(?:export\s+)?type\s+[A-Za-z_]\w*(?:\s*<[^>]*>)?\s*=/.test(trimmed)) {
      const depth = countBraces(trimmed);
      if (depth > 0 || (!trimmed.endsWith(';') && (trimmed.endsWith('=') || isAliasContinuation(lines[i + 1])))) {
        inTypeAlias = true;
        aliasBraceDepth = Math.max(0, depth);
      }
      continue;
    }

    // Skip single-line and multi-line runtime-erased static ESM import/export-from/export-brace clauses
    // (explicitly excludes dynamic `import(...)` and `import.meta.*`).
    if (/^(?:import\s+(?:type\s+)?(?:['"*{]|[A-Za-z_$])|export\s+(?:type\s+)?(?:\*|\{))/.test(trimmed)) {
      const depth = countBraces(trimmed);
      const isComplete =
        depth <= 0 &&
        (trimmed.includes('from ') ||
          /^import\s+['"]/.test(trimmed) ||
          /^export\s+(?:type\s+)?\{[^}]*\}\s*;?$/.test(trimmed) ||
          trimmed.endsWith(';'));
      if (!isComplete) {
        inEsmClause = true;
        esmBraceDepth = Math.max(0, depth);
      }
      continue;
    }

    const { exec, nextBlockComment } = isExecutableSourceLine(trimmed, inBlockComment);
    inBlockComment = nextBlockComment;
    if (!exec) continue;
    execLines.push(lineNum);
  }
  return execLines;
}

const IGNORED_METHOD_NAMES = new Set(['if', 'for', 'while', 'switch', 'catch', 'constructor', 'return', 'new', 'typeof', 'await']);

const ZERO_SPAN = { start: { line: 1, col: 1, offset: 0 }, end: { line: 1, col: 1, offset: 0 } };

function offsetToLine1(source: string, offset: number): number {
  let line = 1;
  const limit = Math.min(Math.max(0, offset), source.length);
  for (let i = 0; i < limit; i++) {
    if (source.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

/** Extracts named top-level/exported functions and class methods with 1-based line numbers. */
export function extractNamedFunctionsFromSource(
  source: string,
  filePath: string,
): readonly { readonly name: string; readonly line: number }[] {
  const out: { name: string; line: number }[] = [];
  const lines = source.split('\n');
  const isPy = filePath.endsWith('.py');
  const isRs = filePath.endsWith('.rs');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    if (isPy) {
      if (trimmed.startsWith('#')) continue;
      const m = /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(trimmed);
      if (m !== null && !IGNORED_METHOD_NAMES.has(m[1]!)) out.push({ name: m[1]!, line: i + 1 });
      continue;
    }
    if (isRs) {
      if (trimmed.startsWith('//')) continue;
      const m = /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:const\s+)?fn\s+([A-Za-z_]\w*)\s*(?:<|\()/.exec(trimmed);
      if (m !== null) out.push({ name: m[1]!, line: i + 1 });
      continue;
    }
    if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;
    const fnMatch =
      /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)\s*(?:<|\()/.exec(trimmed) ??
      /^(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>/.exec(
        trimmed,
      ) ??
      /^(?:(?:public|private|protected|static|async|override|readonly|get|set)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\([^;]*\)\s*(?::\s*[^;{=]+)?\{/.exec(
        trimmed,
      );
    if (fnMatch !== null) {
      const name = fnMatch[1]!;
      if (!IGNORED_METHOD_NAMES.has(name)) out.push({ name, line: i + 1 });
    }
  }
  return out;
}

/** Infers 0-hit functions from lineHits (used for Bun V8 where functionName is empty, and fallback direct coverage). */
export function collectUncoveredFunctionsFromLineHits(
  file: string,
  source: string,
  lineHits: Readonly<Record<number, number>>,
): readonly UncoveredFunctionEntry[] {
  const fns = extractNamedFunctionsFromSource(source, file);
  if (fns.length === 0) return [];
  const totalLines = source.split('\n').length;
  const out: UncoveredFunctionEntry[] = [];
  for (let i = 0; i < fns.length; i++) {
    const fn = fns[i]!;
    const endLine = i + 1 < fns.length ? fns[i + 1]!.line - 1 : totalLines;
    // Skip header line for Python `def` (executes at import time) when body lines exist.
    const bodyStart = file.endsWith('.py') ? fn.line + 1 : fn.line;
    let sawLine = false;
    let anyHit = false;
    for (let ln = bodyStart; ln <= endLine; ln++) {
      const hit = lineHits[ln];
      if (hit === undefined) continue;
      sawLine = true;
      if (hit > 0) {
        anyHit = true;
        break;
      }
    }
    if (!anyHit && sawLine) out.push({ file, name: fn.name, line: fn.line });
  }
  return out;
}

/** Collects named V8 functions whose maximum range count is 0, mapped back to original 1-based lines. */
export function collectV8UncoveredFunctions(
  file: string,
  scripts: readonly V8ScriptCoverage[],
  source: string | undefined,
): readonly UncoveredFunctionEntry[] {
  const maxByFn = new Map<string, { name: string; startOffset: number; maxCount: number; generatedCode?: string; sourceMap?: string }>();
  for (const s of scripts) {
    for (const fn of s.functions) {
      const name = fn.functionName;
      if (name.length === 0 || name === 'constructor' || name.startsWith('<')) continue;
      const first = fn.ranges[0];
      if (first === undefined) continue;
      let maxCount = 0;
      for (const r of fn.ranges) {
        if (r.count > maxCount) maxCount = r.count;
      }
      const key = `${name}:${first.startOffset}:${first.endOffset}`;
      const prev = maxByFn.get(key);
      if (prev === undefined) {
        maxByFn.set(key, {
          name,
          startOffset: first.startOffset,
          maxCount,
          ...(s.generatedCode !== undefined ? { generatedCode: s.generatedCode } : {}),
          ...(s.sourceMap !== undefined ? { sourceMap: s.sourceMap } : {}),
        });
      } else {
        if (maxCount > prev.maxCount) prev.maxCount = maxCount;
        if (prev.sourceMap === undefined && s.sourceMap !== undefined && s.generatedCode !== undefined) {
          prev.generatedCode = s.generatedCode;
          prev.sourceMap = s.sourceMap;
        }
      }
    }
  }
  const out: UncoveredFunctionEntry[] = [];
  for (const entry of maxByFn.values()) {
    if (entry.maxCount > 0) continue;
    const mappedLine =
      entry.generatedCode !== undefined && entry.sourceMap !== undefined
        ? resolveOriginalLineFromGeneratedOffset(entry.generatedCode, entry.sourceMap, entry.startOffset)
        : null;
    const line = mappedLine ?? (source !== undefined ? offsetToLine1(source, entry.startOffset) : 1);
    out.push({ file, name: entry.name, line });
  }
  return out;
}

/** Formats a concise human-readable per-area code coverage summary table. */
export function formatCodeCoverageHuman(report: CodeCoverageReport): string {
  const lines: string[] = ['Code coverage (owns code):'];
  if (report.areas.length === 0) {
    lines.push('  (no exercised owns code files recorded)');
    return lines.join('\n');
  }
  const areaWidth = Math.max(4, ...report.areas.map(a => a.area.length));
  for (const a of report.areas) {
    const pad = ' '.repeat(Math.max(0, areaWidth - a.area.length));
    lines.push(
      `  ${a.area}${pad}  lines ${a.linePct.toFixed(1)}% (${a.linesHit}/${a.linesFound})  branches ${a.branchPct.toFixed(1)}% (${a.branchesHit}/${a.branchesFound})`,
    );
  }
  const totalPad = ' '.repeat(Math.max(0, areaWidth - 5));
  lines.push(
    `  total${totalPad}  lines ${report.totalLinePct.toFixed(1)}% (${report.totalLinesHit}/${report.totalLinesFound})  branches ${report.totalBranchPct.toFixed(1)}% (${report.totalBranchesHit}/${report.totalBranchesFound})`,
  );
  const areasWithUncov = report.areas.filter(a => a.uncoveredFunctions.length > 0);
  if (areasWithUncov.length > 0) {
    lines.push('Uncovered functions (0 hits):');
    for (const a of areasWithUncov) {
      const shown = a.uncoveredFunctions.slice(0, 20);
      for (const fn of shown) {
        lines.push(`  ${a.area}: ${fn.file}:${fn.line} ${fn.name}`);
      }
      if (a.uncoveredFunctions.length > shown.length) {
        lines.push(`  ${a.area}: ... (+${a.uncoveredFunctions.length - shown.length} more)`);
      }
    }
  }
  return lines.join('\n');
}

/** Formats a {@link CodeCoverageReport} as standard LCOV text. */
export function formatCodeCoverageLcov(report: CodeCoverageReport): string {
  const seenFiles = new Map<string, FileCodeCoverage>();
  for (const area of report.areas) {
    for (const f of area.files) {
      if (!seenFiles.has(f.file)) seenFiles.set(f.file, f);
    }
  }
  const chunks: string[] = [];
  for (const filePath of [...seenFiles.keys()].sort(compareCodePoints)) {
    const f = seenFiles.get(filePath)!;
    const out: string[] = ['TN:', `SF:${f.file}`];
    const lineNums = Object.keys(f.lineHits)
      .map(Number)
      .sort((a, b) => a - b);
    for (const ln of lineNums) {
      out.push(`DA:${ln},${f.lineHits[ln]!}`);
    }
    out.push(`LF:${f.linesFound}`, `LH:${f.linesHit}`, `BRF:${f.branchesFound}`, `BRH:${f.branchesHit}`, 'end_of_record');
    chunks.push(out.join('\n'));
  }
  return chunks.length > 0 ? `${chunks.join('\n')}\n` : '';
}

/** Extracts deterministic per-area floor entries from a {@link CodeCoverageReport}. */
export function buildCoverageFloorBaseline(report: CodeCoverageReport): Record<string, CoverageFloorRatchetEntry> {
  const floors: Record<string, CoverageFloorRatchetEntry> = {};
  for (const a of report.areas) {
    floors[a.area] = { line_pct: a.linePct, branch_pct: a.branchPct };
  }
  return floors;
}

/** Evaluates a {@link CodeCoverageReport} against recorded per-area floor percentages. */
export function evaluateCoverageFloorRatchet(
  report: CodeCoverageReport,
  floors: Readonly<Record<string, CoverageFloorRatchetEntry>>,
  ratchetFileLabel = 'hygiene-ratchet.json',
): readonly Diagnostic[] {
  const byArea = new Map(report.areas.map(a => [a.area, a]));
  const diags: Diagnostic[] = [];
  for (const areaName of Object.keys(floors).sort(compareCodePoints)) {
    const floor = floors[areaName]!;
    const actual = byArea.get(areaName);
    const verdict = evaluateCoverageFloorVerdict(
      actual !== undefined,
      Math.round((actual?.linePct ?? 0) * 10),
      Math.round(floor.line_pct * 10),
      Math.round((actual?.branchPct ?? 0) * 10),
      Math.round(floor.branch_pct * 10),
    );
    if (verdict === 'cov_floor_ok') continue;
    if (verdict === 'cov_floor_missing_area') {
      diags.push(
        makeDiagnostic(
          'E506',
          ratchetFileLabel,
          ZERO_SPAN,
          `Coverage floor regression for area "${areaName}": no exercised owns code coverage recorded (floor: lines ${floor.line_pct.toFixed(1)}%, branches ${floor.branch_pct.toFixed(1)}%).`,
          { area: areaName, hint: 'Ensure bound adapter tests exercise this area or update floors via --coverage-ratchet-update.' },
        ),
      );
      continue;
    }
    if (verdict === 'cov_floor_line_regression' || verdict === 'cov_floor_both_regression') {
      diags.push(
        makeDiagnostic(
          'E506',
          ratchetFileLabel,
          ZERO_SPAN,
          `Coverage floor regression for area "${areaName}": line coverage ${actual!.linePct.toFixed(1)}% is below floor ${floor.line_pct.toFixed(1)}%.`,
          { area: areaName, hint: 'Add spec/adapter coverage for uncovered lines or update floors via --coverage-ratchet-update.' },
        ),
      );
    }
    if (verdict === 'cov_floor_branch_regression' || verdict === 'cov_floor_both_regression') {
      diags.push(
        makeDiagnostic(
          'E506',
          ratchetFileLabel,
          ZERO_SPAN,
          `Coverage floor regression for area "${areaName}": branch coverage ${actual!.branchPct.toFixed(1)}% is below floor ${floor.branch_pct.toFixed(1)}%.`,
          { area: areaName, hint: 'Add spec/adapter coverage for uncovered branches or update floors via --coverage-ratchet-update.' },
        ),
      );
    }
  }
  return diags;
}

function splitTopLevelBarrelStmts(stripped: string): readonly string[] {
  const rawStmts: string[] = [];
  let start = 0;
  let depth = 0;
  let quote: '"' | "'" | '`' | null = null;
  const pushSlice = (end: number): void => {
    const s = stripped.slice(start, end).trim();
    if (s.length > 0) rawStmts.push(s);
    start = end;
  };
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i]!;
    if (quote !== null) {
      if (ch === '\\') {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{' || ch === '(' || ch === '[') {
      depth++;
      continue;
    }
    if (ch === '}' || ch === ')' || ch === ']') {
      depth = Math.max(0, depth - 1);
      if (depth === 0 && ch === '}') {
        const rest = stripped.slice(i + 1).trimStart();
        if (rest.length > 0 && !rest.startsWith(';') && !rest.startsWith('from') && !/^[|&?.,]/.test(rest)) {
          const curHead = stripped.slice(start, i + 1).trimStart();
          if (/^export\s+interface\b/.test(curHead)) {
            pushSlice(i + 1);
          }
        }
      }
      continue;
    }
    if (depth === 0 && ch === ';') {
      pushSlice(i);
      start = i + 1;
      continue;
    }
    if (depth === 0 && ch === '\n') {
      const prev = stripped.slice(start, i).trim();
      const next = stripped.slice(i + 1).trimStart();
      if (
        prev.length > 0 &&
        next.length > 0 &&
        !/[=|&,<?:\-+({[]$/.test(prev) &&
        !/\b(?:extends|from|as|type|interface|export|import)$/.test(prev) &&
        !/^[|&?:,})\].>]/.test(next) &&
        !/^(?:extends|from)\b/.test(next)
      ) {
        pushSlice(i);
        start = i + 1;
      }
    }
  }
  pushSlice(stripped.length);
  return rawStmts;
}

/** Returns `true` when `source` consists solely of comments, directives, and re-export/type-export statements (no runtime logic). */
export function isPureBarrelSource(source: string): boolean {
  const stripped = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\r\n]*/g, '$1')
    .replace(/^\s*['"]use strict['"]\s*;?\s*/gm, '')
    .trim();
  if (stripped.length === 0) return false;
  const stmts = splitTopLevelBarrelStmts(stripped);
  if (stmts.length === 0) return false;
  let sawReExport = false;
  for (const stmt of stmts) {
    if (/^export\s+(?:type\s+)?(?:\*(?:\s+as\s+[A-Za-z_$][\w$]*)?|\{[\s\S]*?\})\s+from\s+['"][^'"]+['"]$/.test(stmt)) {
      sawReExport = true;
      continue;
    }
    if (/^export\s+type\s+[A-Za-z_$][\w$]*(?:<[\s\S]*>)?\s*=\s*[\s\S]+$/.test(stmt)) continue;
    if (/^export\s+interface\s+[A-Za-z_$][\w$]*(?:<[\s\S]*>)?(?:\s+extends\s+[\s\S]+?)?\s*\{[\s\S]*\}$/.test(stmt)) continue;
    if (/^import\s+type\s+[\s\S]+?\s+from\s+['"][^'"]+['"]$/.test(stmt)) continue;
    return false;
  }
  return sawReExport;
}
