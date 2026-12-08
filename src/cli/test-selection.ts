import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse, type CheckedFileInput, type Diagnostic, type SpecFile } from '../core/index.ts';
import { canonicalDiskPath, formatCliUsageError, readFiles, resolveExplicitDiskPath } from './args.ts';
import { discoverCanonFiles } from './workspace.ts';

export interface ParsedSpecEntry {
  readonly file: string;
  readonly ast: SpecFile | null;
  readonly diagnostics: readonly Diagnostic[];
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
      readonly isNarrowed: boolean;
    }
  | {
      readonly ok: false;
      readonly exitCode: number;
      readonly message: string;
    };

/** Pure predicate matching `canon_cli::should_test_area`. */
export function shouldExecuteAreaTests(params: {
  readonly inRequestedFiles: boolean;
  readonly hasAreaFilter: boolean;
  readonly matchesAreaFilter: boolean;
  readonly hasAdapterFilter: boolean;
  readonly runAllFlag: boolean;
  readonly areaDeclaresAdapter: boolean;
}): boolean {
  if (!params.inRequestedFiles && !params.runAllFlag) return false;
  if (params.hasAreaFilter && !params.matchesAreaFilter) return false;
  if (params.hasAdapterFilter && !params.runAllFlag && !params.areaDeclaresAdapter) return false;
  return true;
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

function parseWorkspaceEntries(
  files: readonly string[],
  contents: ReadonlyMap<string, string>,
): ParsedSpecEntry[] {
  return files.map((file) => {
    const src = contents.get(file)!;
    const { ast, diagnostics } = parse(src, file);
    return { file, ast, diagnostics };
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
} {
  const checkedSpecs: CheckedFileInput[] = [];
  const extraDiags: Diagnostic[] = [];
  const loadedAreas = new Set<string>();
  const requestedAreas = new Set<string>();
  const queue: SpecFile[] = [];

  for (const e of params.explicitEntries) {
    if (e.ast !== null) {
      checkedSpecs.push({ file: e.file, ast: e.ast });
      loadedAreas.add(e.ast.area.name.name);
      requestedAreas.add(e.ast.area.name.name);
      queue.push(e.ast);
    }
  }
  if (!params.hasConfigFile || queue.length === 0) {
    return { checkedSpecs, extraDiags, requestedAreas };
  }

  const seenDisk = new Set<string>([...params.explicitDiskPaths.values()].map((p) => canonicalDiskPath(p)));
  const wsByArea = new Map<string, ParsedSpecEntry>();
  for (const wsFile of discoverCanonFiles(params.workspaceRoot, params.specsDir)) {
    const wsDisk = resolve(params.workspaceRoot, wsFile);
    if (!existsSync(wsDisk)) continue;
    const canonPath = canonicalDiskPath(wsDisk);
    if (seenDisk.has(canonPath)) continue;
    const text = readFileSync(wsDisk, 'utf8');
    const { ast, diagnostics } = parse(text, wsFile);
    if (ast !== null && !wsByArea.has(ast.area.name.name)) {
      wsByArea.set(ast.area.name.name, { file: wsFile, ast, diagnostics });
      if (!params.contents.has(wsFile)) params.contents.set(wsFile, text);
    }
  }

  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const depName of collectDirectDeps(cur)) {
      if (loadedAreas.has(depName)) continue;
      const depEntry = wsByArea.get(depName);
      if (depEntry === undefined || depEntry.ast === null) continue;
      loadedAreas.add(depName);
      checkedSpecs.push({ file: depEntry.file, ast: depEntry.ast });
      extraDiags.push(...depEntry.diagnostics);
      queue.push(depEntry.ast);
    }
  }

  return { checkedSpecs, extraDiags, requestedAreas };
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
      message: !usedExplicit && !hasConfigFile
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
  const parseDiags: Diagnostic[] = entries.flatMap((e) => e.diagnostics);

  if (usedExplicit) {
    const exp = expandExplicitSpecsWithWorkspaceDeps({
      explicitEntries: entries,
      contents,
      explicitDiskPaths: diskPaths,
      workspaceRoot,
      hasConfigFile,
      specsDir,
    });
    parseDiags.push(...exp.extraDiags);
    const knownAreas = new Set(exp.checkedSpecs.map((s) => s.ast.area.name.name));
    for (const reqArea of selectedAreas) {
      if (!knownAreas.has(reqArea)) {
        return { ok: false, exitCode: 2, message: `canon test: unknown --area "${reqArea}". Known area(s): ${[...knownAreas].join(', ') || '(none)'}` };
      }
    }
    const active = computeActiveAreas(exp.checkedSpecs, exp.requestedAreas, selectedAreas, selectedAdapters, runAll);
    return { ok: true, contents, parsedSpecs: exp.checkedSpecs, parseDiags, activeAreaNames: active, isNarrowed: true };
  }

  const allChecked: CheckedFileInput[] = entries
    .filter((e): e is ParsedSpecEntry & { readonly ast: SpecFile } => e.ast !== null)
    .map((e) => ({ file: e.file, ast: e.ast }));
  const knownAreas = new Set(allChecked.map((s) => s.ast.area.name.name));
  for (const reqArea of selectedAreas) {
    if (!knownAreas.has(reqArea)) {
      return { ok: false, exitCode: 2, message: `canon test: unknown --area "${reqArea}". Known area(s): ${[...knownAreas].join(', ') || '(none)'}` };
    }
  }
  const knownAdapters = new Set<string>();
  for (const s of allChecked) {
    for (const a of areaDeclaredAdapters(s.ast)) knownAdapters.add(a);
  }
  for (const reqAd of selectedAdapters) {
    if (!knownAdapters.has(reqAd)) {
      return { ok: false, exitCode: 2, message: `canon test: unknown --adapter "${reqAd}". Known adapter(s): ${[...knownAdapters].join(', ') || '(none)'}` };
    }
  }

  const active = computeActiveAreas(allChecked, knownAreas, selectedAreas, selectedAdapters, runAll);
  const isNarrowed = !runAll && (selectedAreas.length > 0 || selectedAdapters.length > 0);
  const parsedSpecs = isNarrowed ? filterSpecsWithTransitiveDeps(allChecked, active) : allChecked;
  return { ok: true, contents, parsedSpecs, parseDiags, activeAreaNames: active, isNarrowed };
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
    const declaresAdapter = areaDeclaredAdapters(s.ast).some((id) => adapterFilterSet.has(id));
    if (shouldExecuteAreaTests({
      inRequestedFiles: requestedAreas.has(name),
      hasAreaFilter: areaFilterSet.size > 0,
      matchesAreaFilter: areaFilterSet.has(name),
      hasAdapterFilter: adapterFilterSet.size > 0,
      runAllFlag: runAll,
      areaDeclaresAdapter: declaresAdapter,
    })) {
      active.add(name);
    }
  }
  return active;
}

function filterSpecsWithTransitiveDeps(
  allSpecs: readonly CheckedFileInput[],
  roots: ReadonlySet<string>,
): CheckedFileInput[] {
  const byArea = new Map(allSpecs.map((s) => [s.ast.area.name.name, s] as const));
  const needed = new Set<string>(roots);
  const q = [...roots];
  while (q.length > 0) {
    const cur = byArea.get(q.shift()!);
    if (cur === undefined) continue;
    for (const dep of collectDirectDeps(cur.ast)) {
      if (!needed.has(dep) && byArea.has(dep)) {
        needed.add(dep);
        q.push(dep);
      }
    }
  }
  return allSpecs.filter((s) => needed.has(s.ast.area.name.name));
}
