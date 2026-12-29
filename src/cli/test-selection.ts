import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { clauseMatchesTarget, parse, type CheckedFileInput, type Diagnostic, type ProgramEnv, type SpecFile } from '../core/index.ts';
import { canonicalDiskPath, formatCliUsageError, readFiles, resolveExplicitDiskPath } from './args.ts';
import { shouldTestArea, singleFileLoadsTransitiveDeps } from './canon_cli_workspace.rules.canon.ts';
import { discoverCanonFiles } from './workspace.ts';

export interface ParsedSpecEntry {
  readonly file: string;
  readonly areaName?: string;
  readonly ast: SpecFile | null;
  readonly diagnostics: readonly Diagnostic[];
}

function stripLineComments(src: string): string {
  return src.replace(/"(?:\\.|[^"\\])*"|--[^\r\n]*/g, m => (m.startsWith('"') ? m : ''));
}

function inferAreaNameFromSource(src: string, file: string, ast: SpecFile | null): string {
  if (ast !== null) return ast.area.name.name;
  const m = /^\s*canon\s+\d+\.\d+[\s\S]*?\barea\s+([a-z][a-z0-9_]*)\b/.exec(stripLineComments(src));
  if (m?.[1] !== undefined) return m[1];
  const base = file.replaceAll('\\', '/').split('/').pop() ?? file;
  return base.endsWith('.canon') ? base.slice(0, -6) : base;
}

function inferDirectDepsFromSource(src: string): string[] {
  const clean = stripLineComments(src);
  const deps = new Set<string>();
  for (const m of clean.matchAll(/\buse\s+([a-z][a-z0-9_]*)\s*::/g)) {
    if (m[1] !== undefined) deps.add(m[1]);
  }
  for (const m of clean.matchAll(/\breads\s+([a-z][a-z0-9_]*(?:\s*,\s*[a-z][a-z0-9_]*)*)/g)) {
    if (m[1] === undefined) continue;
    for (const part of m[1].split(',')) {
      const id = part.trim();
      if (id.length > 0) deps.add(id);
    }
  }
  return [...deps];
}

export interface TestSelectionParams {
  readonly explicitFiles: readonly string[];
  readonly selectedAreas: readonly string[];
  readonly selectedAdapters: readonly string[];
  readonly runAll: boolean;
  readonly cwd: string;
  readonly workspaceRoot: string;
  readonly hasConfigFile: boolean;
  readonly specsDir: string;
}

export type LoadedTestSelectionResult =
  | {
      readonly ok: true;
      readonly contents: Map<string, string>;
      readonly parsedSpecs: readonly CheckedFileInput[];
      readonly parseDiags: readonly Diagnostic[];
      readonly activeAreaNames: ReadonlySet<string>;
      readonly allKnownAreaNames: ReadonlySet<string>;
      readonly isNarrowed: boolean;
    }
  | { readonly ok: false; readonly exitCode: number; readonly message: string };

/** Pure predicate matching `canon_cli::should_test_area`. */
export function shouldExecuteAreaTests(params: {
  readonly inRequestedFiles: boolean;
  readonly hasAreaFilter: boolean;
  readonly matchesAreaFilter: boolean;
  readonly hasAdapterFilter: boolean;
  readonly runAllFlag: boolean;
  readonly areaDeclaresAdapter: boolean;
}): boolean {
  return shouldTestArea(
    params.inRequestedFiles,
    params.hasAreaFilter,
    params.matchesAreaFilter,
    params.hasAdapterFilter,
    params.runAllFlag,
    params.areaDeclaresAdapter,
  );
}

function collectDirectDeps(ast: SpecFile): string[] {
  const deps = new Set<string>();
  for (const u of ast.uses) deps.add(u.area.name);
  for (const c of ast.area.clauses) {
    if (c.kind === 'reads') {
      for (const a of c.areas) deps.add(a.name);
    }
  }
  return [...deps];
}

function areaDeclaredAdapters(ast: SpecFile): string[] {
  const out: string[] = [];
  for (const c of ast.area.clauses) {
    if (c.kind === 'binds_adapter') out.push(c.name.name);
  }
  return out;
}

function parseWorkspaceEntries(files: readonly string[], contents: ReadonlyMap<string, string>): ParsedSpecEntry[] {
  return files.map(file => {
    const src = contents.get(file)!;
    const { ast, diagnostics } = parse(src, file);
    return { file, areaName: inferAreaNameFromSource(src, file, ast), ast, diagnostics };
  });
}

/**
 * Expands explicitly passed files with transitive `use`/`reads` workspace dependencies
 * from `specsDir` when `hasConfigFile` is true (`canon check` & `canon test`).
 */
export function expandExplicitSpecsWithWorkspaceDeps(params: {
  readonly explicitEntries: readonly ParsedSpecEntry[];
  readonly contents: Map<string, string>;
  readonly explicitDiskPaths: ReadonlyMap<string, string>;
  readonly workspaceRoot: string;
  readonly hasConfigFile: boolean;
  readonly specsDir: string;
}): {
  readonly checkedSpecs: readonly CheckedFileInput[];
  readonly extraDiags: readonly Diagnostic[];
  readonly requestedAreas: ReadonlySet<string>;
  readonly loadedAreas: ReadonlySet<string>;
} {
  const checkedSpecs: CheckedFileInput[] = [];
  const extraDiags: Diagnostic[] = [];
  const loadedAreas = new Set<string>();
  const requestedAreas = new Set<string>();
  const seenAddedFiles = new Set<string>();
  const queue: SpecFile[] = [];
  const qAreas: string[] = [];

  for (const e of params.explicitEntries) {
    seenAddedFiles.add(e.file);
    if (e.areaName !== undefined) requestedAreas.add(e.areaName);
    if (e.ast !== null) {
      checkedSpecs.push({ file: e.file, ast: e.ast });
      loadedAreas.add(e.ast.area.name.name);
      requestedAreas.add(e.ast.area.name.name);
      queue.push(e.ast);
    } else {
      for (const dep of inferDirectDepsFromSource(params.contents.get(e.file) ?? '')) {
        if (!loadedAreas.has(dep)) qAreas.push(dep);
      }
    }
  }
  if (
    !singleFileLoadsTransitiveDeps(params.hasConfigFile, true, queue.length > 0 || qAreas.length > 0 || requestedAreas.size > 0) ||
    (queue.length === 0 && qAreas.length === 0 && requestedAreas.size === 0)
  ) {
    return { checkedSpecs, extraDiags, requestedAreas, loadedAreas };
  }

  const seenDisk = new Set<string>([...params.explicitDiskPaths.values()].map(p => canonicalDiskPath(p)));
  const wsByArea = new Map<string, ParsedSpecEntry[]>();
  for (const wsFile of discoverCanonFiles(params.workspaceRoot, params.specsDir)) {
    const wsDisk = resolve(params.workspaceRoot, wsFile);
    if (!existsSync(wsDisk)) continue;
    const canonPath = canonicalDiskPath(wsDisk);
    if (seenDisk.has(canonPath)) continue;
    const text = readFileSync(wsDisk, 'utf8');
    const { ast, diagnostics } = parse(text, wsFile);
    const aName = inferAreaNameFromSource(text, wsFile, ast);
    let list = wsByArea.get(aName);
    if (list === undefined) {
      list = [];
      wsByArea.set(aName, list);
    }
    list.push({ file: wsFile, areaName: aName, ast, diagnostics });
    if (!params.contents.has(wsFile)) params.contents.set(wsFile, text);
  }

  const enqueueAreaEntries = (areaName: string): void => {
    for (const entry of wsByArea.get(areaName) ?? []) {
      if (seenAddedFiles.has(entry.file)) continue;
      seenAddedFiles.add(entry.file);
      extraDiags.push(...entry.diagnostics);
      if (entry.ast === null) {
        for (const sub of inferDirectDepsFromSource(params.contents.get(entry.file) ?? '')) {
          if (!loadedAreas.has(sub)) qAreas.push(sub);
        }
        continue;
      }
      checkedSpecs.push({ file: entry.file, ast: entry.ast });
      queue.push(entry.ast);
    }
  };

  for (const reqArea of requestedAreas) {
    loadedAreas.add(reqArea);
    enqueueAreaEntries(reqArea);
  }

  while (queue.length > 0 || qAreas.length > 0) {
    const deps = queue.length > 0 ? collectDirectDeps(queue.shift()!) : [qAreas.shift()!];
    for (const depName of deps) {
      if (loadedAreas.has(depName)) continue;
      loadedAreas.add(depName);
      enqueueAreaEntries(depName);
    }
  }

  return { checkedSpecs, extraDiags, requestedAreas, loadedAreas };
}

/** Loads spec files, resolves transitive dependencies, and computes active test areas. */
export function loadAndSelectTestSpecs(params: TestSelectionParams): LoadedTestSelectionResult {
  const { explicitFiles, selectedAreas, selectedAdapters, runAll, cwd, workspaceRoot, hasConfigFile, specsDir } = params;
  const usedExplicit = explicitFiles.length > 0;
  const targetFiles = usedExplicit ? explicitFiles : discoverCanonFiles(workspaceRoot, specsDir);
  if (targetFiles.length === 0) {
    return {
      ok: false,
      exitCode: 2,
      message:
        !usedExplicit && !hasConfigFile
          ? formatCliUsageError('test', 'expected at least one file')
          : `canon test: no .canon files found under "${specsDir}"`,
    };
  }

  const baseDir = usedExplicit ? cwd : workspaceRoot;
  const diskPaths = new Map<string, string>();
  for (const f of targetFiles) {
    diskPaths.set(f, usedExplicit ? resolveExplicitDiskPath(f, cwd, workspaceRoot, hasConfigFile) : resolve(workspaceRoot, f));
  }
  const { contents, ok } = readFiles(targetFiles, baseDir, diskPaths);
  if (!ok) return { ok: false, exitCode: 2, message: '' };

  const entries = parseWorkspaceEntries(targetFiles, contents);

  if (usedExplicit) {
    const parseDiags: Diagnostic[] = entries.flatMap(e => e.diagnostics);
    const exp = expandExplicitSpecsWithWorkspaceDeps({
      explicitEntries: entries,
      contents,
      explicitDiskPaths: diskPaths,
      workspaceRoot,
      hasConfigFile,
      specsDir,
    });
    parseDiags.push(...exp.extraDiags);
    const knownAreas = new Set(exp.checkedSpecs.map(s => s.ast.area.name.name));
    const expEntryAreas = new Set([...exp.requestedAreas, ...exp.loadedAreas]);
    for (const reqArea of selectedAreas) {
      if (!knownAreas.has(reqArea) && !expEntryAreas.has(reqArea)) {
        return {
          ok: false,
          exitCode: 2,
          message: `canon test: unknown --area "${reqArea}". Known area(s): ${[...knownAreas].join(', ') || '(none)'}`,
        };
      }
    }
    const active = computeActiveAreas(exp.checkedSpecs, exp.requestedAreas, selectedAreas, selectedAdapters, runAll);
    for (const reqArea of selectedAreas) {
      if (!runAll && expEntryAreas.has(reqArea)) active.add(reqArea);
    }
    const allKnownAreaNames = new Set<string>([...knownAreas, ...expEntryAreas]);
    if (hasConfigFile) {
      for (const wsFile of discoverCanonFiles(workspaceRoot, specsDir)) {
        const wsDisk = resolve(workspaceRoot, wsFile);
        if (!existsSync(wsDisk)) continue;
        const src = contents.get(wsFile) ?? readFileSync(wsDisk, 'utf8');
        allKnownAreaNames.add(inferAreaNameFromSource(src, wsFile, null));
      }
    }
    return { ok: true, contents, parsedSpecs: exp.checkedSpecs, parseDiags, activeAreaNames: active, allKnownAreaNames, isNarrowed: true };
  }

  const allChecked: CheckedFileInput[] = entries
    .filter((e): e is ParsedSpecEntry & { readonly ast: SpecFile } => e.ast !== null)
    .map(e => ({ file: e.file, ast: e.ast }));
  const knownAreas = new Set(allChecked.map(s => s.ast.area.name.name));
  const entryAreaNames = new Set(
    entries.map(e => e.areaName ?? e.ast?.area.name.name ?? inferAreaNameFromSource(contents.get(e.file) ?? '', e.file, e.ast)),
  );
  const allKnownAreaNames = new Set<string>([...knownAreas, ...entryAreaNames]);
  for (const reqArea of selectedAreas) {
    if (!knownAreas.has(reqArea) && !entryAreaNames.has(reqArea)) {
      return {
        ok: false,
        exitCode: 2,
        message: `canon test: unknown --area "${reqArea}". Known area(s): ${[...knownAreas].join(', ') || '(none)'}`,
      };
    }
  }
  const knownAdapters = new Set<string>();
  for (const s of allChecked) {
    for (const a of areaDeclaredAdapters(s.ast)) knownAdapters.add(a);
  }
  for (const reqAd of selectedAdapters) {
    if (!knownAdapters.has(reqAd)) {
      return {
        ok: false,
        exitCode: 2,
        message: `canon test: unknown --adapter "${reqAd}". Known adapter(s): ${[...knownAdapters].join(', ') || '(none)'}`,
      };
    }
  }

  const active = computeActiveAreas(allChecked, knownAreas, selectedAreas, selectedAdapters, runAll);
  for (const reqArea of selectedAreas) {
    if (!runAll && entryAreaNames.has(reqArea)) active.add(reqArea);
  }
  const isNarrowed = !runAll && (selectedAreas.length > 0 || selectedAdapters.length > 0);
  if (!isNarrowed) {
    return {
      ok: true,
      contents,
      parsedSpecs: allChecked,
      parseDiags: entries.flatMap(e => e.diagnostics),
      activeAreaNames: active,
      allKnownAreaNames,
      isNarrowed: false,
    };
  }
  const closureNames = collectClosureAreaNames(allChecked, active, entries, contents);
  const parsedSpecs = allChecked.filter(s => closureNames.has(s.ast.area.name.name));
  const parseDiags = entries
    .filter(e =>
      closureNames.has(e.areaName ?? e.ast?.area.name.name ?? inferAreaNameFromSource(contents.get(e.file) ?? '', e.file, e.ast)),
    )
    .flatMap(e => e.diagnostics);
  return { ok: true, contents, parsedSpecs, parseDiags, activeAreaNames: active, allKnownAreaNames, isNarrowed: true };
}

function computeActiveAreas(
  specs: readonly CheckedFileInput[],
  requestedAreas: ReadonlySet<string>,
  selectedAreas: readonly string[],
  selectedAdapters: readonly string[],
  runAll: boolean,
): Set<string> {
  const areaFilterSet = new Set(selectedAreas);
  const adapterFilterSet = new Set(selectedAdapters);
  const active = new Set<string>();
  for (const s of specs) {
    const name = s.ast.area.name.name;
    const declaresAdapter = areaDeclaredAdapters(s.ast).some(id => adapterFilterSet.has(id));
    if (
      shouldExecuteAreaTests({
        inRequestedFiles: requestedAreas.has(name),
        hasAreaFilter: areaFilterSet.size > 0,
        matchesAreaFilter: areaFilterSet.has(name),
        hasAdapterFilter: adapterFilterSet.size > 0,
        runAllFlag: runAll,
        areaDeclaresAdapter: declaresAdapter,
      })
    ) {
      active.add(name);
    }
  }
  return active;
}

function collectClosureAreaNames(
  allSpecs: readonly CheckedFileInput[],
  roots: ReadonlySet<string>,
  allEntries: readonly ParsedSpecEntry[],
  contents: ReadonlyMap<string, string>,
): Set<string> {
  const byArea = new Map<string, CheckedFileInput[]>();
  for (const s of allSpecs) {
    const nm = s.ast.area.name.name;
    let list = byArea.get(nm);
    if (list === undefined) {
      list = [];
      byArea.set(nm, list);
    }
    list.push(s);
  }
  const rawEntryByArea = new Map<string, ParsedSpecEntry[]>();
  for (const e of allEntries) {
    const nm = e.areaName ?? e.ast?.area.name.name ?? inferAreaNameFromSource(contents.get(e.file) ?? '', e.file, e.ast);
    let list = rawEntryByArea.get(nm);
    if (list === undefined) {
      list = [];
      rawEntryByArea.set(nm, list);
    }
    list.push(e);
  }
  const needed = new Set<string>(roots);
  const q = [...roots];
  while (q.length > 0) {
    const name = q.shift()!;
    const specsForArea = byArea.get(name);
    const deps =
      specsForArea !== undefined && specsForArea.length > 0
        ? specsForArea.flatMap(cur => collectDirectDeps(cur.ast))
        : (rawEntryByArea.get(name) ?? []).flatMap(re => inferDirectDepsFromSource(contents.get(re.file) ?? ''));
    for (const dep of deps) {
      if (!needed.has(dep)) {
        needed.add(dep);
        if (byArea.has(dep) || rawEntryByArea.has(dep)) q.push(dep);
      }
    }
  }
  return needed;
}

/** Parses repeatable/comma-separated CLI string flags (e.g. `--area`, `--adapter`). */
export function parseCsvCliFlag(raw: unknown, subcmd: string, flag: string): string[] | null {
  const out: string[] = [];
  for (const val of Array.isArray(raw) ? raw : []) {
    if (typeof val !== 'string') continue;
    const parts = val.split(',').map(s => s.trim());
    if (parts.some(p => p.length === 0)) {
      console.error(formatCliUsageError(subcmd, `"${flag}" requires a non-empty value`));
      return null;
    }
    out.push(...parts);
  }
  return out;
}

/** Verifies every requested `--adapter` id exists for at least one active target; returns error message or `null`. */
export function validateSelectedAdapters(
  program: ProgramEnv,
  activeTargets: readonly string[],
  selectedAdapters: readonly string[],
): string | null {
  if (selectedAdapters.length === 0) return null;
  const knownAdapterIds = new Set<string>();
  for (const area of program.areaOrder) {
    for (const c of area.header.clauses) {
      if (c.kind === 'binds_adapter' && activeTargets.some(t => clauseMatchesTarget(c.forTarget?.name, t))) {
        knownAdapterIds.add(c.name.name);
      }
    }
  }
  for (const reqId of selectedAdapters) {
    if (!knownAdapterIds.has(reqId)) {
      const available = [...knownAdapterIds].join(', ');
      return `canon test: unknown --adapter "${reqId}". Known adapter(s): ${available || '(none)'}`;
    }
  }
  return null;
}
