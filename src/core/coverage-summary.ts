/**
 * Pure Core V8 coverage aggregation, `owns code` area mapping, LCOV formatting,
 * and downward-only coverage floor ratchet evaluation.
 *
 * Pure module: zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { CanonConfig } from './config.ts';
import { resolveEffectivePythonCodegenConfig, resolveEffectiveRustCodegenConfig, resolveEffectiveTsAreas } from './codegen-auto.ts';
import { collectTsGeneratedSuffixes } from './config-codegen.ts';
import {
  collectUncoveredFunctionsFromLineHits,
  collectV8UncoveredFunctions,
  extractExecutableLineNumbers,
  extractNamedFunctionsFromSource,
  isPureBarrelSource,
  type UncoveredFunctionEntry,
} from './coverage-format.ts';
import { isExternalArea, type ProgramEnv } from './env.ts';
import { matchesFolderPrefix, matchesOwnedPathPattern, toPosixPath } from './paths.ts';
import { computeLineHitsFromSourceMap } from './sourcemap.ts';
import { compareCodePoints } from './tokens.ts';

export interface V8CoverageRange {
  readonly startOffset: number;
  readonly endOffset: number;
  readonly count: number;
}

export interface V8FunctionCoverage {
  readonly functionName: string;
  readonly ranges: readonly V8CoverageRange[];
  readonly isBlockCoverage?: boolean;
}

export interface V8ScriptCoverage {
  readonly scriptId?: string;
  readonly url: string;
  readonly functions: readonly V8FunctionCoverage[];
  readonly generatedCode?: string;
  readonly sourceMap?: string;
}

export interface V8CoveragePayload {
  readonly result: readonly V8ScriptCoverage[];
}

/** Language-neutral per-file line coverage input (used by Python `sys.settrace` and Rust `llvm-cov`). */
export interface DirectLineCoverageFile {
  readonly file: string;
  readonly lineHits: Readonly<Record<number, number>>;
  readonly branchesHit?: number;
  readonly branchesFound?: number;
  readonly calledFunctions?: readonly { readonly name: string; readonly line: number }[];
}

export interface FileCodeCoverage {
  readonly file: string;
  readonly area: string;
  readonly linesHit: number;
  readonly linesFound: number;
  readonly linePct: number;
  readonly branchesHit: number;
  readonly branchesFound: number;
  readonly branchPct: number;
  readonly lineHits: Readonly<Record<number, number>>;
}

export interface AreaCodeCoverageSummary {
  readonly area: string;
  readonly files: readonly FileCodeCoverage[];
  readonly linesHit: number;
  readonly linesFound: number;
  readonly linePct: number;
  readonly branchesHit: number;
  readonly branchesFound: number;
  readonly branchPct: number;
  readonly uncoveredFunctions: readonly UncoveredFunctionEntry[];
}

export interface CodeCoverageReport {
  readonly areas: readonly AreaCodeCoverageSummary[];
  readonly totalLinesHit: number;
  readonly totalLinesFound: number;
  readonly totalLinePct: number;
  readonly totalBranchesHit: number;
  readonly totalBranchesFound: number;
  readonly totalBranchPct: number;
}

export interface CoverageFloorRatchetEntry {
  readonly line_pct: number;
  readonly branch_pct: number;
}

function roundPct(hit: number, found: number): number {
  if (found <= 0) return 100;
  return Math.round((hit / found) * 1000) / 10;
}

function decodeFileUrlPath(url: string): string | null {
  if (url.startsWith('file://')) {
    const raw = url.slice('file://'.length);
    try {
      const decoded = decodeURIComponent(raw);
      // Handle Windows file:///C:/... URLs cleanly as C:/...
      return /^\/[A-Za-z]:\//.test(decoded) ? decoded.slice(1) : decoded;
    } catch {
      return raw;
    }
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(url) && !/^[A-Za-z]:[\\/]/.test(url)) {
    return null;
  }
  if (url.startsWith('[') || url.length === 0) return null;
  return url;
}

/** Normalizes a V8 coverage script URL to a workspace-relative POSIX path, or `null` if external/generated. */
export function normalizeCoverageUrlToWorkspacePath(url: string, workspaceRoot: string): string | null {
  const rawPath = decodeFileUrlPath(url);
  if (rawPath === null) return null;
  const normFile = toPosixPath(rawPath).replace(/\/+$/, '');
  const normRoot = toPosixPath(workspaceRoot).replace(/\/+$/, '');
  if (!normRoot || normFile === normRoot) return null;
  const prefix = `${normRoot}/`;
  if (!normFile.startsWith(prefix)) return null;
  const rel = normFile.slice(prefix.length);
  if (rel.length === 0 || rel.split('/').includes('..')) return null;
  if (rel.startsWith('node_modules/') || rel.includes('/node_modules/')) return null;
  if (rel.startsWith('.canon/gen/') || rel.includes('/.canon/gen/')) return null;
  return rel;
}

export function isGeneratedCoverageFile(relPosixPath: string, config: CanonConfig): boolean {
  const tsSuffixes = collectTsGeneratedSuffixes(config.codegen?.ts);
  if (tsSuffixes.some(s => relPosixPath.endsWith(s))) return true;
  if (relPosixPath.endsWith('.canon.ts') || relPosixPath.endsWith('.canon.js') || relPosixPath.endsWith('.canon.mjs')) return true;
  const pyCfg = config.codegen?.python;
  if (
    relPosixPath.endsWith('_canon.py') ||
    relPosixPath.endsWith('_contract.py') ||
    relPosixPath.endsWith('_pydantic.py') ||
    relPosixPath.endsWith('_store.py') ||
    relPosixPath.endsWith('_adapter.py') ||
    relPosixPath.endsWith('_ports_canon.py') ||
    relPosixPath.endsWith('_externs_canon.py') ||
    relPosixPath.endsWith('_oracle_gen.py') ||
    (pyCfg?.store_file_suffix !== undefined && relPosixPath.endsWith(pyCfg.store_file_suffix)) ||
    (pyCfg?.adapter_file_suffix !== undefined && relPosixPath.endsWith(pyCfg.adapter_file_suffix)) ||
    (pyCfg?.validator_file_suffix !== undefined && relPosixPath.endsWith(pyCfg.validator_file_suffix))
  ) {
    return true;
  }
  const rsCfg = config.codegen?.rust;
  if (
    relPosixPath.endsWith('.canon.rs') ||
    relPosixPath.endsWith('.serde.canon.rs') ||
    relPosixPath.endsWith('.store.canon.rs') ||
    relPosixPath.endsWith('.adapter.canon.rs') ||
    relPosixPath.endsWith('_ports.canon.rs') ||
    relPosixPath.endsWith('_externs.canon.rs') ||
    relPosixPath.endsWith('_oracle.rs') ||
    (rsCfg?.file_suffix !== undefined && relPosixPath.endsWith(rsCfg.file_suffix)) ||
    (rsCfg?.validator_file_suffix !== undefined && relPosixPath.endsWith(rsCfg.validator_file_suffix))
  ) {
    return true;
  }
  if (config.project.gen_dir.length > 0 && matchesFolderPrefix(relPosixPath, config.project.gen_dir)) return true;
  return false;
}

/** Maps a workspace-relative POSIX file path to matching non-external area names via `owns code` and `[code_areas]`. */
export function mapFileToOwnsCodeAreas(relPosixPath: string, program: ProgramEnv, config: CanonConfig): readonly string[] {
  const norm = toPosixPath(relPosixPath).replace(/^\.\//, '');
  if (isGeneratedCoverageFile(norm, config)) return [];
  const matched = new Set<string>();
  for (const area of program.areaOrder) {
    if (isExternalArea(area)) continue;
    for (const clause of area.header.clauses) {
      if (clause.kind !== 'owns_code') continue;
      for (const p of clause.paths) {
        if (matchesOwnedPathPattern(norm, p.value)) {
          matched.add(area.areaName);
          break;
        }
      }
    }
  }
  const codeAreas = config.code_areas ?? {};
  for (const [areaName, patterns] of Object.entries(codeAreas)) {
    if (patterns.some(pat => matchesOwnedPathPattern(norm, pat))) {
      matched.add(areaName);
    }
  }
  const addMappedAreas = (areaMap: Readonly<Record<string, string>> | undefined): void => {
    if (areaMap === undefined) return;
    for (const [areaName, rawDir] of Object.entries(areaMap)) {
      const dir = rawDir.trim();
      if (dir.length === 0) continue;
      const areaEnv = program.areas.get(areaName);
      if (areaEnv !== undefined && isExternalArea(areaEnv)) continue;
      const pat = dir.endsWith('/') ? dir : `${dir}/`;
      if (matchesOwnedPathPattern(norm, pat)) matched.add(areaName);
    }
  };
  addMappedAreas(resolveEffectiveTsAreas(config, program));
  addMappedAreas(resolveEffectivePythonCodegenConfig(config.codegen.python, program)?.areas);
  addMappedAreas(resolveEffectiveRustCodegenConfig(config.codegen.rust, program)?.areas);
  return [...matched].sort(compareCodePoints);
}

interface MergedScriptCoverage {
  readonly ranges: V8CoverageRange[];
  readonly branchHit: number;
  readonly branchFound: number;
}

function mergeScriptFunctions(scripts: readonly V8ScriptCoverage[]): MergedScriptCoverage {
  const fnMap = new Map<string, Map<string, V8CoverageRange>>();
  for (const s of scripts) {
    for (let fi = 0; fi < s.functions.length; fi++) {
      const fn = s.functions[fi]!;
      // Key by name + first range when anonymous so distinct anonymous functions never collide.
      const first = fn.ranges[0];
      const fnKey =
        fn.functionName.length > 0
          ? `n:${fn.functionName}:${first?.startOffset ?? 0}:${first?.endOffset ?? 0}`
          : `a:${first?.startOffset ?? 0}:${first?.endOffset ?? 0}`;
      let rangeMap = fnMap.get(fnKey);
      if (rangeMap === undefined) {
        rangeMap = new Map<string, V8CoverageRange>();
        fnMap.set(fnKey, rangeMap);
      }
      for (const r of fn.ranges) {
        if (r.endOffset <= r.startOffset) continue;
        const rk = `${r.startOffset}:${r.endOffset}`;
        const prev = rangeMap.get(rk);
        if (prev === undefined || r.count > prev.count) {
          rangeMap.set(rk, { startOffset: r.startOffset, endOffset: r.endOffset, count: r.count });
        }
      }
    }
  }

  const allRanges: V8CoverageRange[] = [];
  let branchFound = 0;
  let branchHit = 0;
  for (const [fnKey, rangeMap] of fnMap.entries()) {
    const fnRanges = [...rangeMap.values()];
    if (fnRanges.length === 0) continue;
    allRanges.push(...fnRanges);
    // Skip synthetic single-range top-level script wrapper (`""` starting at offset 0).
    const isTopLevelWrapper = fnKey.startsWith('a:0:') && fnRanges.length === 1;
    if (isTopLevelWrapper) continue;
    for (const r of fnRanges) {
      branchFound += 1;
      if (r.count > 0) branchHit += 1;
    }
  }
  return { ranges: allRanges, branchHit, branchFound };
}

function computeLineHitsUnscaled(
  source: string,
  ranges: readonly V8CoverageRange[],
): { readonly lineHits: Readonly<Record<number, number>>; readonly linesHit: number; readonly linesFound: number } {
  if (ranges.length === 0 || source.length === 0) {
    return { lineHits: {}, linesHit: 0, linesFound: 0 };
  }
  const execSet = new Set(extractExecutableLineNumbers(source));
  const lineHits: Record<number, number> = {};
  let linesFound = 0;
  let linesHit = 0;
  let offset = 0;
  const lines = source.split('\n');

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!;
    const lineNum = i + 1;
    const lineStart = offset;
    const lineEnd = offset + rawLine.length;
    offset = lineEnd + 1;
    if (!execSet.has(lineNum)) continue;

    let bestCount = -1;
    let bestSpan = Number.POSITIVE_INFINITY;
    const firstNonWs = rawLine.search(/\S/);
    const probeOffset = lineStart + (firstNonWs >= 0 ? firstNonWs : 0);
    for (const r of ranges) {
      if (probeOffset >= r.startOffset && probeOffset < r.endOffset) {
        const span = r.endOffset - r.startOffset;
        if (span < bestSpan || (span === bestSpan && r.count > bestCount)) {
          bestSpan = span;
          bestCount = r.count;
        }
      } else if (r.startOffset >= lineStart && r.startOffset < lineEnd && r.count > bestCount) {
        bestCount = r.count;
        bestSpan = 0;
      }
    }
    if (bestCount < 0) continue;
    lineHits[lineNum] = bestCount;
    linesFound += 1;
    if (bestCount > 0) linesHit += 1;
  }

  return { lineHits, linesHit, linesFound };
}

/** Aggregates V8 payloads and/or direct Python/Rust line coverage into per-area `owns code` summaries. */
export function aggregateV8CodeCoverage(params: {
  readonly payloads: readonly V8CoveragePayload[];
  readonly directFiles?: readonly DirectLineCoverageFile[];
  readonly fileSources: ReadonlyMap<string, string>;
  readonly allOwnedFiles?: ReadonlyMap<string, string>;
  readonly workspaceRoot: string;
  readonly program: ProgramEnv;
  readonly config: CanonConfig;
  readonly activeAreas?: ReadonlySet<string>;
}): CodeCoverageReport {
  const scriptsByRelPath = new Map<string, V8ScriptCoverage[]>();
  for (const payload of params.payloads) {
    for (const script of payload.result) {
      const rel = normalizeCoverageUrlToWorkspacePath(script.url, params.workspaceRoot);
      if (rel === null) continue;
      let list = scriptsByRelPath.get(rel);
      if (list === undefined) {
        list = [];
        scriptsByRelPath.set(rel, list);
      }
      list.push(script);
    }
  }

  const filesByArea = new Map<string, FileCodeCoverage[]>();
  const uncovByArea = new Map<string, UncoveredFunctionEntry[]>();
  const pushUncov = (area: string, entries: readonly UncoveredFunctionEntry[]): void => {
    if (entries.length === 0) return;
    let list = uncovByArea.get(area);
    if (list === undefined) {
      list = [];
      uncovByArea.set(area, list);
    }
    list.push(...entries);
  };
  const relPaths = [...scriptsByRelPath.keys()].sort(compareCodePoints);
  for (const rel of relPaths) {
    const areas = mapFileToOwnsCodeAreas(rel, params.program, params.config).filter(
      a => params.activeAreas === undefined || params.activeAreas.has(a),
    );
    if (areas.length === 0) continue;
    const scripts = scriptsByRelPath.get(rel)!;
    const merged = mergeScriptFunctions(scripts);
    const withMap = scripts.find(s => s.generatedCode !== undefined && s.sourceMap !== undefined);
    const mappedStats =
      withMap !== undefined ? computeLineHitsFromSourceMap(withMap.generatedCode!, withMap.sourceMap!, merged.ranges) : null;
    const source = params.fileSources.get(rel);
    if (source !== undefined && isPureBarrelSource(source)) continue;
    const execLines = source !== undefined ? extractExecutableLineNumbers(source, rel) : undefined;
    if (execLines !== undefined && execLines.length === 0) continue;
    const rawLineStats =
      mappedStats ?? (source !== undefined ? computeLineHitsUnscaled(source, merged.ranges) : { lineHits: {}, linesHit: 0, linesFound: 0 });
    let lineStats = rawLineStats;
    if (mappedStats !== null && execLines !== undefined) {
      const execSet = new Set(execLines);
      const filtered: Record<number, number> = {};
      let linesHit = 0;
      let linesFound = 0;
      for (const [k, v] of Object.entries(mappedStats.lineHits)) {
        const ln = Number(k);
        if (!execSet.has(ln)) continue;
        filtered[ln] = v;
        linesFound += 1;
        if (v > 0) linesHit += 1;
      }
      lineStats = { lineHits: filtered, linesHit, linesFound };
    }
    if (lineStats.linesFound === 0 && source !== undefined) continue;
    const v8Uncov = collectV8UncoveredFunctions(rel, scripts, source);
    const hasNamedV8 = scripts.some(s => s.functions.some(f => f.functionName.length > 0 && !f.functionName.startsWith('<')));
    const uncovFns =
      !hasNamedV8 && source !== undefined
        ? [...v8Uncov, ...collectUncoveredFunctionsFromLineHits(rel, source, lineStats.lineHits)]
        : v8Uncov;
    for (const area of areas) {
      const entry: FileCodeCoverage = {
        file: rel,
        area,
        linesHit: lineStats.linesHit,
        linesFound: lineStats.linesFound,
        linePct: roundPct(lineStats.linesHit, lineStats.linesFound),
        branchesHit: merged.branchHit,
        branchesFound: merged.branchFound,
        branchPct: roundPct(merged.branchHit, merged.branchFound),
        lineHits: lineStats.lineHits,
      };
      let list = filesByArea.get(area);
      if (list === undefined) {
        list = [];
        filesByArea.set(area, list);
      }
      list.push(entry);
      pushUncov(area, uncovFns);
    }
  }

  // Merge direct Python/Rust line coverage files into the same per-area report.
  const seenDirect = new Map<
    string,
    { lineHits: Record<number, number>; branchesHit: number; branchesFound: number; calledFns: Set<string>; hasCalledFns: boolean }
  >();
  for (const df of params.directFiles ?? []) {
    const norm = toPosixPath(df.file).replace(/^\.\//, '');
    let acc = seenDirect.get(norm);
    if (acc === undefined) {
      acc = { lineHits: {}, branchesHit: 0, branchesFound: 0, calledFns: new Set(), hasCalledFns: false };
      seenDirect.set(norm, acc);
    }
    for (const [k, v] of Object.entries(df.lineHits)) {
      const ln = Number(k);
      acc.lineHits[ln] = Math.max(acc.lineHits[ln] ?? 0, v);
    }
    if (df.calledFunctions !== undefined) {
      acc.hasCalledFns = true;
      for (const cf of df.calledFunctions) acc.calledFns.add(`${cf.name}:${cf.line}`);
    }
    acc.branchesHit = Math.max(acc.branchesHit, df.branchesHit ?? 0);
    acc.branchesFound = Math.max(acc.branchesFound, df.branchesFound ?? 0);
  }
  for (const rel of [...seenDirect.keys()].sort(compareCodePoints)) {
    const areas = mapFileToOwnsCodeAreas(rel, params.program, params.config).filter(
      a => params.activeAreas === undefined || params.activeAreas.has(a),
    );
    if (areas.length === 0) continue;
    const acc = seenDirect.get(rel)!;
    const directSrc = params.allOwnedFiles?.get(rel) ?? params.fileSources.get(rel);
    if (directSrc !== undefined) {
      if (isPureBarrelSource(directSrc)) continue;
      const execLines = extractExecutableLineNumbers(directSrc, rel);
      if (execLines.length === 0) continue;
      if (rel.endsWith('.py')) {
        const execSet = new Set(execLines);
        for (const k of Object.keys(acc.lineHits)) {
          const ln = Number(k);
          if (!execSet.has(ln)) delete acc.lineHits[ln];
        }
        for (const ln of execLines) {
          if (acc.lineHits[ln] === undefined) acc.lineHits[ln] = 0;
        }
      }
    }
    const lineVals = Object.values(acc.lineHits);
    const linesFound = lineVals.length;
    const linesHit = lineVals.filter(v => v > 0).length;
    const directUncov: readonly UncoveredFunctionEntry[] =
      directSrc !== undefined
        ? acc.hasCalledFns
          ? extractNamedFunctionsFromSource(directSrc, rel)
              .filter(fn => !acc.calledFns.has(`${fn.name}:${fn.line}`))
              .map(fn => ({ file: rel, name: fn.name, line: fn.line }))
          : collectUncoveredFunctionsFromLineHits(rel, directSrc, acc.lineHits)
        : [];
    for (const area of areas) {
      let list = filesByArea.get(area);
      if (list === undefined) {
        list = [];
        filesByArea.set(area, list);
      }
      list.push({
        file: rel,
        area,
        linesHit,
        linesFound,
        linePct: roundPct(linesHit, linesFound),
        branchesHit: acc.branchesHit,
        branchesFound: acc.branchesFound,
        branchPct: roundPct(acc.branchesHit, acc.branchesFound),
        lineHits: acc.lineHits,
      });
      pushUncov(area, directUncov);
    }
  }

  // Count unimported `owns code` files (with >=1 executable line) at 0% coverage.
  if (params.allOwnedFiles !== undefined) {
    for (const rel of [...params.allOwnedFiles.keys()].sort(compareCodePoints)) {
      if (scriptsByRelPath.has(rel) || seenDirect.has(rel)) continue;
      const areas = mapFileToOwnsCodeAreas(rel, params.program, params.config).filter(
        a => params.activeAreas === undefined || params.activeAreas.has(a),
      );
      if (areas.length === 0) continue;
      const src = params.allOwnedFiles.get(rel)!;
      if (isPureBarrelSource(src)) continue;
      const execLines = extractExecutableLineNumbers(src, rel);
      if (execLines.length === 0) continue;
      const zeroHits: Record<number, number> = {};
      for (const ln of execLines) zeroHits[ln] = 0;
      const unimpUncov = extractNamedFunctionsFromSource(src, rel).map(fn => ({ file: rel, name: fn.name, line: fn.line }));
      for (const area of areas) {
        let list = filesByArea.get(area);
        if (list === undefined) {
          list = [];
          filesByArea.set(area, list);
        }
        list.push({
          file: rel,
          area,
          linesHit: 0,
          linesFound: execLines.length,
          linePct: 0,
          branchesHit: 0,
          branchesFound: 0,
          branchPct: 100,
          lineHits: zeroHits,
        });
        pushUncov(area, unimpUncov);
      }
    }
  }

  const areas: AreaCodeCoverageSummary[] = [];
  let totalLinesHit = 0;
  let totalLinesFound = 0;
  let totalBranchesHit = 0;
  let totalBranchesFound = 0;
  for (const areaName of [...filesByArea.keys()].sort(compareCodePoints)) {
    const files = [...filesByArea.get(areaName)!].sort((a, b) => compareCodePoints(a.file, b.file));
    let linesHit = 0;
    let linesFound = 0;
    let branchesHit = 0;
    let branchesFound = 0;
    for (const f of files) {
      linesHit += f.linesHit;
      linesFound += f.linesFound;
      branchesHit += f.branchesHit;
      branchesFound += f.branchesFound;
    }
    areas.push({
      area: areaName,
      files,
      linesHit,
      linesFound,
      linePct: roundPct(linesHit, linesFound),
      branchesHit,
      branchesFound,
      branchPct: roundPct(branchesHit, branchesFound),
      uncoveredFunctions: [...new Map((uncovByArea.get(areaName) ?? []).map(e => [`${e.file}:${e.line}:${e.name}`, e])).values()].sort(
        (a, b) => compareCodePoints(a.file, b.file) || a.line - b.line || compareCodePoints(a.name, b.name),
      ),
    });
    totalLinesHit += linesHit;
    totalLinesFound += linesFound;
    totalBranchesHit += branchesHit;
    totalBranchesFound += branchesFound;
  }

  return {
    areas,
    totalLinesHit,
    totalLinesFound,
    totalLinePct: roundPct(totalLinesHit, totalLinesFound),
    totalBranchesHit,
    totalBranchesFound,
    totalBranchPct: roundPct(totalBranchesHit, totalBranchesFound),
  };
}

export {
  buildCoverageFloorBaseline,
  evaluateCoverageFloorRatchet,
  extractExecutableLineNumbers,
  formatCodeCoverageHuman,
  formatCodeCoverageLcov,
  isPureBarrelSource,
  type UncoveredFunctionEntry,
} from './coverage-format.ts';
