import { autoBarrelImportAllowed, layerImportAllowed, workspacePkgImportAllowed } from '../targets/canon_targets.rules.canon.ts';
import { deriveAutoCodegenAreas } from './codegen-auto.ts';
import type { CanonConfig } from './config.ts';
import { asStringArray, asTable, assertKnownKeys, validateBarrelFilename } from './config-sections.ts';
import type { ProgramEnv } from './env.ts';
import {
  matchesFolderPrefix,
  matchesGlobPattern,
  matchesOwnedPathPattern,
  normalizeOwnedPattern,
  ownedPathSpecificity,
  toPosixPath,
} from './paths.ts';
import { CanonConfigError, isTomlTable, type TomlValue } from './toml.ts';

export interface LayerBoundaryRule {
  readonly folders: readonly string[];
  readonly except: readonly string[];
}

export interface WorkspacePackagesBoundaryConfig {
  readonly roots: readonly string[];
  readonly except: readonly string[];
}

export interface WorkspacePackageInfo {
  readonly pkgName: string;
  readonly dir: string;
  readonly deps: readonly string[];
  readonly devDeps: readonly string[];
}

export interface AutoBarrelBoundaryConfig {
  readonly file: string;
  readonly roots: readonly string[];
  readonly except: readonly string[];
}

export interface BoundaryGraphRule {
  readonly root: string;
  readonly edges: ReadonlyMap<string, readonly string[]>;
}

export interface GraphViolation {
  readonly root: string;
  readonly fromNode: string;
  readonly toNode: string;
  readonly allowed: readonly string[];
}

const ALLOWED_LAYER_KEYS = new Set(['folders', 'except']);
const ALLOWED_WORKSPACE_PKG_KEYS = new Set(['roots', 'except']);
const ALLOWED_AUTO_BARREL_KEYS = new Set(['file', 'roots', 'except']);

function asNonEmptyList(raw: TomlValue | undefined, path: string, def: string[]): readonly string[] {
  const arr = asStringArray(raw, path, def);
  for (let i = 0; i < arr.length; i++) {
    if (arr[i]!.trim() === '') {
      throw new CanonConfigError(`${path}[${i}] must not be empty`);
    }
  }
  return arr;
}

/**
 * Parses `[boundaries].layers`:
 * - flat string array: `["a/", "b/", "c/"]`
 * - array of string stacks: `[["a/", "b/"], ["x/", "y/"]]`
 * - array of inline tables: `[{ folders = ["a/", "b/"], except = ["legacy/"] }]`
 */
export function parseLayersConfig(raw: TomlValue | undefined): readonly LayerBoundaryRule[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new CanonConfigError(
      'Expected "boundaries.layers" to be an array of folder strings, string stacks, or { folders, except? } tables.',
    );
  }
  if (raw.length === 0) return [];
  if (raw.every(item => typeof item === 'string')) {
    const folders = asNonEmptyList(raw, 'boundaries.layers', []);
    return [{ folders, except: [] }];
  }
  return raw.map((item, i) => {
    const itemPath = `boundaries.layers[${i}]`;
    if (Array.isArray(item)) {
      const folders = asNonEmptyList(item, itemPath, []);
      if (folders.length === 0) {
        throw new CanonConfigError(`${itemPath} must not be empty`);
      }
      return { folders, except: [] };
    }
    if (isTomlTable(item)) {
      const t = asTable(item, itemPath);
      assertKnownKeys(t, ALLOWED_LAYER_KEYS, itemPath);
      const folders = asNonEmptyList(t.folders, `${itemPath}.folders`, []);
      if (folders.length === 0) {
        throw new CanonConfigError(`${itemPath}.folders must not be empty`);
      }
      return { folders, except: asNonEmptyList(t.except, `${itemPath}.except`, []) };
    }
    throw new CanonConfigError(`Expected "${itemPath}" to be a folder string array or table with { folders, except? }.`);
  });
}

/** Parses `[boundaries].workspace_packages` (`boolean` or `{ roots?, except? }`). */
export function parseWorkspacePackagesConfig(raw: TomlValue | undefined): WorkspacePackagesBoundaryConfig | undefined {
  if (raw === undefined || raw === false) return undefined;
  if (raw === true) return { roots: [], except: [] };
  if (isTomlTable(raw)) {
    assertKnownKeys(raw, ALLOWED_WORKSPACE_PKG_KEYS, 'boundaries.workspace_packages');
    return {
      roots: asNonEmptyList(raw.roots, 'boundaries.workspace_packages.roots', []),
      except: asNonEmptyList(raw.except, 'boundaries.workspace_packages.except', []),
    };
  }
  throw new CanonConfigError('Expected "boundaries.workspace_packages" to be a boolean or table with { roots?, except? }.');
}

/** Parses `[boundaries].auto_barrel` (filename string or `{ file, roots?, except? }`). */
export function parseAutoBarrelConfig(raw: TomlValue | undefined): AutoBarrelBoundaryConfig | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === 'string') {
    const file = validateBarrelFilename(raw, 'boundaries.auto_barrel')!;
    return { file, roots: [], except: [] };
  }
  if (isTomlTable(raw)) {
    assertKnownKeys(raw, ALLOWED_AUTO_BARREL_KEYS, 'boundaries.auto_barrel');
    const file = validateBarrelFilename(raw.file, 'boundaries.auto_barrel.file');
    if (file === undefined) {
      throw new CanonConfigError('Expected "boundaries.auto_barrel.file" to be a barrel filename.');
    }
    return {
      file,
      roots: asNonEmptyList(raw.roots, 'boundaries.auto_barrel.roots', []),
      except: asNonEmptyList(raw.except, 'boundaries.auto_barrel.except', []),
    };
  }
  throw new CanonConfigError('Expected "boundaries.auto_barrel" to be a filename string or table with { file, roots?, except? }.');
}

function matchBestLayerIndex(filePath: string, folders: readonly string[]): number {
  let bestIdx = -1;
  let bestScore = -1;
  for (let i = 0; i < folders.length; i++) {
    const pat = folders[i]!;
    if (!matchesOwnedPathPattern(filePath, pat)) continue;
    const score = ownedPathSpecificity(pat);
    if (score > bestScore || (score === bestScore && i > bestIdx)) {
      bestScore = score;
      bestIdx = i;
    }
  }
  return bestIdx;
}

export interface LayerViolation {
  readonly rule: LayerBoundaryRule;
  readonly srcIdx: number;
  readonly dstIdx: number;
}

/**
 * Evaluates ordered `[boundaries].layers` rules using the spec-emitted `layerImportAllowed`.
 * Returns the first disallowed downward import (`dstIdx > srcIdx`) or `null` if permitted.
 */
export function evaluateLayerViolation(
  importerPath: string,
  targetPath: string,
  layers: readonly LayerBoundaryRule[],
): LayerViolation | null {
  for (const rule of layers) {
    const srcIdx = matchBestLayerIndex(importerPath, rule.folders);
    if (srcIdx < 0) continue;
    const dstIdx = matchBestLayerIndex(targetPath, rule.folders);
    if (dstIdx < 0) continue;
    const exempted = rule.except.some(pat => matchesOwnedPathPattern(importerPath, pat) || matchesGlobPattern(importerPath, pat));
    if (!layerImportAllowed(srcIdx, dstIdx, exempted)) {
      return { rule, srcIdx, dstIdx };
    }
  }
  return null;
}

/** Extracts the bare npm package name from a specifier (`@scope/pkg/x` -> `@scope/pkg`, `pkg/x` -> `pkg`). */
export function parseBarePackageName(specifier: string): string | null {
  const clean = specifier.split(/[?#]/, 1)[0] ?? specifier;
  if (
    clean.length === 0 ||
    clean === '.' ||
    clean === '..' ||
    clean.startsWith('./') ||
    clean.startsWith('../') ||
    clean.startsWith('/') ||
    clean.startsWith('#') ||
    /^[a-zA-Z]+:/.test(clean)
  ) {
    return null;
  }
  const segs = clean.split('/');
  if (clean.startsWith('@')) {
    return segs.length >= 2 && segs[1]!.length > 0 ? `${segs[0]}/${segs[1]}` : null;
  }
  return segs[0]!.length > 0 ? segs[0]! : null;
}

/** Extracts workspace package metadata from a map of relative `package.json` paths to raw JSON text. */
export function parseWorkspacePackagesFromFiles(
  pkgFiles: ReadonlyMap<string, string>,
  configuredRoots: readonly string[] = [],
): readonly WorkspacePackageInfo[] {
  const rootRaw = pkgFiles.get('package.json');
  let workspaceGlobs: string[] = [];
  if (rootRaw !== undefined) {
    try {
      const rootPkg = JSON.parse(rootRaw) as { workspaces?: unknown };
      if (Array.isArray(rootPkg.workspaces)) {
        workspaceGlobs = rootPkg.workspaces.filter((v): v is string => typeof v === 'string');
      } else if (rootPkg.workspaces !== null && typeof rootPkg.workspaces === 'object') {
        const pkgs = (rootPkg.workspaces as { packages?: unknown }).packages;
        if (Array.isArray(pkgs)) {
          workspaceGlobs = pkgs.filter((v): v is string => typeof v === 'string');
        }
      }
    } catch {
      // Ignore malformed root package.json
    }
  }

  const out: WorkspacePackageInfo[] = [];
  const entries = [...pkgFiles.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  for (const [relPath, raw] of entries) {
    const norm = toPosixPath(relPath);
    const isRoot = norm === 'package.json';
    const dir = isRoot ? '' : norm.endsWith('/package.json') ? norm.slice(0, -'/package.json'.length) : norm;
    if (!isRoot) {
      if (configuredRoots.length > 0) {
        if (!configuredRoots.some(r => matchesOwnedPathPattern(dir, r) || matchesOwnedPathPattern(`${dir}/`, r))) continue;
      } else if (workspaceGlobs.length > 0) {
        const matched = workspaceGlobs.some(g => {
          const pat = toPosixPath(g).replace(/\/+$/, '');
          if (pat.startsWith('!')) return false;
          return matchesOwnedPathPattern(dir, pat);
        });
        const excluded = workspaceGlobs.some(g => {
          const rawG = toPosixPath(g);
          return rawG.startsWith('!') && matchesOwnedPathPattern(dir, rawG.slice(1).replace(/\/+$/, ''));
        });
        if (!matched || excluded) continue;
      }
    }
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const rawName = typeof parsed.name === 'string' ? parsed.name.trim() : '';
      if (!isRoot && rawName === '') continue;
      const collectKeys = (obj: unknown): string[] =>
        obj !== null && typeof obj === 'object' && !Array.isArray(obj) ? Object.keys(obj as Record<string, unknown>) : [];
      out.push({
        pkgName: rawName !== '' ? rawName : '<root>',
        dir,
        deps: [...collectKeys(parsed.dependencies), ...collectKeys(parsed.peerDependencies), ...collectKeys(parsed.optionalDependencies)],
        devDeps: collectKeys(parsed.devDependencies),
      });
    } catch {
      // Ignore malformed package.json
    }
  }
  return out;
}

/** Finds the workspace package whose `dir` most specifically contains `filePath`. */
export function findOwningWorkspacePackage(filePath: string, packages: readonly WorkspacePackageInfo[]): WorkspacePackageInfo | undefined {
  let best: WorkspacePackageInfo | undefined;
  let bestLen = -1;
  for (const pkg of packages) {
    if (!matchesFolderPrefix(filePath, pkg.dir)) continue;
    if (pkg.dir.length > bestLen) {
      bestLen = pkg.dir.length;
      best = pkg;
    }
  }
  return best;
}

export interface WorkspacePackageViolation {
  readonly fromPkg: WorkspacePackageInfo;
  readonly toPkg: WorkspacePackageInfo;
  readonly reason: 'undeclared' | 'dev_dep_in_prod';
}

/**
 * Evaluates `[boundaries].workspace_packages` using the spec-emitted `workspacePkgImportAllowed`.
 * Checks both bare workspace package specifiers and relative/alias paths crossing package boundaries.
 */
export function evaluateWorkspacePackageViolation(
  importerPath: string,
  specifier: string,
  targetPath: string | null,
  isTestFile: boolean,
  config: WorkspacePackagesBoundaryConfig,
  packages: readonly WorkspacePackageInfo[],
): WorkspacePackageViolation | null {
  if (packages.length === 0 || isTestFile || specifier.startsWith('#')) return null;
  const fromPkg = findOwningWorkspacePackage(importerPath, packages);
  if (fromPkg === undefined) return null;

  let toPkg: WorkspacePackageInfo | undefined;
  if (targetPath !== null) {
    toPkg = findOwningWorkspacePackage(targetPath, packages);
  }
  if (toPkg === undefined) {
    const bareName = parseBarePackageName(specifier);
    if (bareName !== null) {
      toPkg = packages.find(p => p.pkgName === bareName);
    }
  }
  if (toPkg === undefined) return null;

  const samePkg = fromPkg.pkgName === toPkg.pkgName && fromPkg.dir === toPkg.dir;
  const inDeps = fromPkg.deps.includes(toPkg.pkgName);
  const inDevDeps = fromPkg.devDeps.includes(toPkg.pkgName);
  const exempted = config.except.some(pat => matchesOwnedPathPattern(importerPath, pat) || matchesGlobPattern(importerPath, pat));
  if (workspacePkgImportAllowed(samePkg, inDeps, isTestFile, inDevDeps, exempted)) {
    return null;
  }
  return { fromPkg, toPkg, reason: inDevDeps ? 'dev_dep_in_prod' : 'undeclared' };
}

/**
 * Evaluates `[boundaries].auto_barrel` using the spec-emitted `autoBarrelImportAllowed`.
 * Returns `true` when `importerPath` violates barrel encapsulation by deep-importing `targetFile`.
 */
export function evaluateAutoBarrelViolation(
  importerPath: string,
  targetFile: string,
  barrelDir: string,
  barrelFile: string,
  config: AutoBarrelBoundaryConfig,
  isTestImporter: boolean,
): boolean {
  const cleanDir = toPosixPath(barrelDir).replace(/\/+$/, '');
  if (cleanDir === '' || cleanDir === '.') return false;
  const callerInsideFolder = matchesFolderPrefix(importerPath, cleanDir);
  const importsBarrelFile = toPosixPath(targetFile) === `${cleanDir}/${barrelFile}`;
  const exempted =
    isTestImporter || config.except.some(pat => matchesOwnedPathPattern(importerPath, pat) || matchesGlobPattern(importerPath, pat));
  return !autoBarrelImportAllowed(callerInsideFolder, importsBarrelFile, exempted);
}

/** Returns true if a directory containing an auto-barrel file falls inside configured `roots`. */
export function matchesAutoBarrelRoots(dir: string, roots: readonly string[]): boolean {
  if (roots.length === 0) return true;
  const clean = toPosixPath(dir).replace(/\/+$/, '');
  return roots.some(r => matchesOwnedPathPattern(clean, r) || matchesOwnedPathPattern(`${clean}/`, r) || matchesGlobPattern(clean, r));
}

/**
 * Matches a concrete directory path (without trailing `/`) against a `[boundaries].barrel`
 * folder pattern. Glob patterns such as `packages/ui/src/<star>/` strictly match concrete child
 * subdirectories and never match the parent directory `"packages/ui/src"`.
 */
export function matchesBarrelDirPattern(dir: string, pattern: string): boolean {
  const cleanDir = toPosixPath(dir).replace(/\/+$/, '');
  if (cleanDir === '' || cleanDir === '.') return false;
  const cleanPat = toPosixPath(pattern).replace(/\/+$/, '');
  if (cleanPat === '' || cleanPat === '.') return true;
  return cleanPat.includes('*') || cleanPat.includes('?')
    ? matchesGlobPattern(cleanDir, cleanPat)
    : matchesFolderPrefix(cleanDir, cleanPat);
}

/** Collects concrete directories containing `rule.file` that match `rule.folders` (or all non-root dirs when empty). */
export function collectBarrelRuleDirs(
  filePaths: Iterable<string>,
  rule: { readonly file: string; readonly folders: readonly string[] },
): Set<string> {
  const dirs = new Set<string>();
  for (const rawPath of filePaths) {
    const normPath = toPosixPath(rawPath);
    const slashIdx = normPath.lastIndexOf('/');
    if (slashIdx <= 0) continue;
    if (normPath.slice(slashIdx + 1) !== rule.file) continue;
    const dir = normPath.slice(0, slashIdx);
    if (dir === '' || dir === '.') continue;
    if (rule.folders.length === 0 || rule.folders.some(pat => matchesBarrelDirPattern(dir, pat))) {
      dirs.add(dir);
    }
  }
  return dirs;
}

/**
 * Resolves area names to normalized folder/file patterns by checking `owns code`,
 * `[code_areas]`, and `[codegen.<target>.areas]`.
 */
export function resolveAreaFolders(
  areaNames: readonly string[] | undefined,
  program: ProgramEnv,
  config: CanonConfig,
  targetAreas?: Readonly<Record<string, string>>,
): readonly string[] {
  const out: string[] = [];
  const add = (raw: string): void => {
    const norm = normalizeOwnedPattern(raw);
    if (!out.includes(norm)) out.push(norm);
  };
  for (const areaName of areaNames ?? []) {
    const area = program.areas.get(areaName);
    if (area !== undefined && area.header.clauses.length > 0) {
      for (const clause of area.header.clauses) {
        if (clause.kind === 'owns_code') {
          for (const p of clause.paths) add(p.value);
        }
      }
    }
    const extraCode = config.code_areas[areaName];
    if (extraCode !== undefined) {
      for (const p of extraCode) add(p);
    }
    const mapped =
      targetAreas?.[areaName] ??
      (config.codegen.ts?.auto_areas === true
        ? deriveAutoCodegenAreas(program, config.codegen.ts.areas)[areaName]
        : config.codegen.ts?.areas?.[areaName]);
    if (mapped !== undefined && mapped.trim() !== '') {
      add(mapped.endsWith('/') ? mapped : `${mapped}/`);
    }
  }
  return out;
}

/**
 * Parses `[boundaries.graphs."<root>/"]`: each key under `boundaries.graphs` is a root folder
 * and its value is a table mapping `<subfolder>` -> `string[]` of allowed sibling subfolder names.
 */
export function parseGraphsConfig(raw: TomlValue | undefined): readonly BoundaryGraphRule[] {
  if (raw === undefined) return [];
  const tbl = asTable(raw, 'boundaries.graphs');
  const rules: BoundaryGraphRule[] = [];
  for (const [rawRoot, rawNodes] of Object.entries(tbl)) {
    const rootPath = `boundaries.graphs.${JSON.stringify(rawRoot)}`;
    const root = normalizeOwnedPattern(rawRoot);
    if (root.trim() === '') throw new CanonConfigError(`${rootPath}: root folder must not be empty`);
    const nodeTbl = asTable(rawNodes, rootPath);
    const edges = new Map<string, readonly string[]>();
    for (const [nodeName, rawAllowed] of Object.entries(nodeTbl)) {
      const cleanNode = toPosixPath(nodeName).replace(/^\/+|\/+$/g, '');
      if (cleanNode === '') throw new CanonConfigError(`${rootPath}.${nodeName}: subfolder name must not be empty`);
      const allowed = asStringArray(rawAllowed, `${rootPath}.${nodeName}`, []).map(a => toPosixPath(a).replace(/^\/+|\/+$/g, ''));
      for (const a of allowed) {
        if (a === '') throw new CanonConfigError(`${rootPath}.${nodeName}: allowed target must not be empty`);
      }
      edges.set(cleanNode, allowed);
    }
    rules.push({ root, edges });
  }
  return rules;
}

function findLongestGraphNode(filePath: string, rule: BoundaryGraphRule): string | undefined {
  let bestNode: string | undefined;
  let bestLen = -1;
  const rootPrefix = rule.root.endsWith('/') ? rule.root : `${rule.root}/`;
  for (const node of rule.edges.keys()) {
    const fullPrefix = `${rootPrefix}${node}/`;
    if (matchesFolderPrefix(filePath, fullPrefix) && fullPrefix.length > bestLen) {
      bestLen = fullPrefix.length;
      bestNode = node;
    }
  }
  return bestNode;
}

/**
 * Evaluates positive DAG `[boundaries.graphs]` rules for an import edge.
 * Returns a `GraphViolation` when both files live in declared subfolders under the same root
 * and `fromNode -> toNode` is neither self-import nor explicitly listed in `edges`.
 */
export function evaluateGraphViolation(
  importerPath: string,
  targetPath: string,
  graphs: readonly BoundaryGraphRule[],
): GraphViolation | null {
  for (const rule of graphs) {
    const fromNode = findLongestGraphNode(importerPath, rule);
    if (fromNode === undefined) continue;
    const toNode = findLongestGraphNode(targetPath, rule);
    if (toNode === undefined || fromNode === toNode) continue;
    const allowed = rule.edges.get(fromNode) ?? [];
    if (!allowed.includes(toNode)) {
      return { root: rule.root, fromNode, toNode, allowed };
    }
  }
  return null;
}

/**
 * Derives effective allowed folders for an `enum_branch_allow` rule by combining explicit `folders`
 * with folders resolved from `areas` via `owns code`, `[code_areas]`, and `[codegen.<target>.areas]`.
 */
export function resolveEnumBranchAllowFolders(
  rule: { readonly folders: readonly string[]; readonly areas?: readonly string[] },
  program: ProgramEnv,
  config: CanonConfig,
  targetAreas?: Readonly<Record<string, string>>,
): readonly string[] {
  const out: string[] = [];
  const add = (raw: string): void => {
    const norm = normalizeOwnedPattern(raw);
    if (!out.includes(norm)) out.push(norm);
  };
  for (const f of rule.folders) add(f);
  for (const f of resolveAreaFolders(rule.areas, program, config, targetAreas)) add(f);
  return out;
}

/** Resolves `from_areas` / `to_areas` on `forbid_imports` rules into normalized folder lists. */
export function resolveForbidImportRules<
  T extends {
    readonly folders: readonly string[];
    readonly targets: readonly string[];
    readonly from_areas?: readonly string[];
    readonly to_areas?: readonly string[];
  },
>(rules: readonly T[] | undefined, program: ProgramEnv, config: CanonConfig, targetAreas?: Readonly<Record<string, string>>): readonly T[] {
  if (rules === undefined || rules.length === 0) return [];
  return rules.map(r => {
    if ((r.from_areas?.length ?? 0) === 0 && (r.to_areas?.length ?? 0) === 0) return r;
    const folders = [...new Set([...r.folders, ...resolveAreaFolders(r.from_areas, program, config, targetAreas)])];
    const targets = [...new Set([...r.targets, ...resolveAreaFolders(r.to_areas, program, config, targetAreas)])];
    return { ...r, folders, targets };
  });
}

/** Resolves `from_areas` on `allow_imports` rules into normalized folder lists. */
export function resolveAllowImportRules<T extends { readonly folders: readonly string[]; readonly from_areas?: readonly string[] }>(
  rules: readonly T[] | undefined,
  program: ProgramEnv,
  config: CanonConfig,
  targetAreas?: Readonly<Record<string, string>>,
): readonly T[] {
  if (rules === undefined || rules.length === 0) return [];
  return rules.map(r => {
    if ((r.from_areas?.length ?? 0) === 0) return r;
    const folders = [...new Set([...r.folders, ...resolveAreaFolders(r.from_areas, program, config, targetAreas)])];
    return { ...r, folders };
  });
}
