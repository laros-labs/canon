import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import {
  parse,
  parseCanonConfig,
  toPosixPath,
  type CanonConfig,
  type CanonDependencyEntry,
  type CheckedFileInput,
  type CodecOptions,
  type Diagnostic,
  type SpecFile,
  type SpecOriginMeta,
} from '../core/index.ts';
import { mergeDiamondAreaOrigin } from '../core/canon_core.rules.canon.ts';
import type { AreaOrigin } from '../core/canon_core.types.canon.ts';
import { depMutationInvalidatesConsumer, resolveDepPackageDir } from './canon_cli.rules.canon.ts';
import { discoverCanonFiles } from './workspace.ts';

export interface LoadedDepFile {
  readonly file: string;
  readonly absPath: string;
  readonly content: string;
  readonly ast: SpecFile | null;
  readonly diagnostics: readonly Diagnostic[];
  readonly originMeta: SpecOriginMeta;
}

export interface DepDigestInput {
  readonly canonicalPackageId: string;
  readonly depKey: string;
  readonly origin: AreaOrigin;
  readonly codecDigest: string;
  readonly specFileDigests: readonly { readonly file: string; readonly sha256: string }[];
  readonly digest: string;
}

export type LoadedDependenciesResult =
  | {
      readonly ok: true;
      readonly files: readonly LoadedDepFile[];
      readonly checkedSpecs: readonly CheckedFileInput[];
      readonly originByFile: Map<string, SpecOriginMeta>;
      readonly contents: Map<string, string>;
      readonly diagnostics: readonly Diagnostic[];
      readonly depDigestInputs: readonly DepDigestInput[];
      readonly combinedDigest: string;
    }
  | { readonly ok: false; readonly error: string };

interface MutableLoadedPackage {
  readonly canonicalPackageId: string;
  depKey: string;
  origin: AreaOrigin;
  readonly depManifestCodec?: CodecOptions;
  readonly fileIndices: number[];
}

function sha256Lf(content: string): string {
  return createHash('sha256').update(content.replaceAll('\r\n', '\n'), 'utf8').digest('hex');
}

function sha256Parts(parts: readonly string[]): string {
  const h = createHash('sha256');
  for (const p of parts) {
    h.update(p);
    h.update('\0');
  }
  return h.digest('hex');
}

function isExistingDir(p: string): boolean {
  try {
    return existsSync(p) && statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isExistingFile(p: string): boolean {
  try {
    return existsSync(p) && statSync(p).isFile();
  } catch {
    return false;
  }
}

function safeRealpath(p: string): string {
  const abs = resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

/** Returns true when a `SpecOriginMeta.origin` belongs to the local consumer package. */
export function isLocalSpecOrigin(origin: AreaOrigin | undefined): boolean {
  return (origin ?? 'area_local') === 'area_local';
}

/** Wraps `depMutationInvalidatesConsumer` for cache and lockfile invalidation decisions. */
export function didDependenciesInvalidate(specChanged: boolean, codecChanged: boolean, unrelatedChanged: boolean): boolean {
  return depMutationInvalidatesConsumer(specChanged, codecChanged, unrelatedChanged);
}

/** Returns a shallow clone of `deps` stamping `declaredInDir` onto entries that do not yet carry one. */
export function stampDependenciesDeclaredInDir(
  deps: Readonly<Record<string, CanonDependencyEntry>>,
  declaredInDir: string,
): Record<string, CanonDependencyEntry> {
  const out: Record<string, CanonDependencyEntry> = Object.create(null) as Record<string, CanonDependencyEntry>;
  const absDir = resolve(declaredInDir);
  for (const [k, entry] of Object.entries(deps)) {
    out[k] = entry.declaredInDir !== undefined ? entry : { ...entry, declaredInDir: absDir };
  }
  return out;
}

/**
 * Walks `node_modules/<pkg>` upward from `startDir` to the filesystem root.
 * Supports scoped packages (`@scope/pkg`).
 */
export function resolvePackageDepDir(startDir: string, packageName: string): string | null {
  const segments = packageName.split('/').filter(Boolean);
  if (segments.length === 0) return null;
  let cur = resolve(startDir);
  for (;;) {
    const candidate = join(cur, 'node_modules', ...segments);
    if (isExistingDir(candidate)) return candidate;
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

function isWithinPackageRoot(packageRoot: string, targetDir: string): boolean {
  const realRoot = safeRealpath(packageRoot);
  const realTarget = safeRealpath(targetDir);
  const rel = toPosixPath(relative(realRoot, realTarget));
  return rel !== '..' && !rel.startsWith('../') && !/^[A-Za-z]:/.test(rel);
}

function computeDepDigests(
  loadedPackages: ReadonlyMap<string, MutableLoadedPackage>,
  loadedFiles: readonly LoadedDepFile[],
): { readonly depDigestInputs: readonly DepDigestInput[]; readonly combinedDigest: string } {
  const sortedPkgs = [...loadedPackages.values()].sort((a, b) => a.canonicalPackageId.localeCompare(b.canonicalPackageId));
  const inputs: DepDigestInput[] = [];
  const overallParts: string[] = [];

  for (const pkg of sortedPkgs) {
    const specFileDigests = pkg.fileIndices
      .map(idx => loadedFiles[idx]!)
      .map(f => ({ file: f.file, sha256: sha256Lf(f.content) }))
      .sort((a, b) => a.file.localeCompare(b.file));
    const codecDigest = sha256Lf(JSON.stringify(pkg.depManifestCodec ?? null));
    const pkgParts = [pkg.canonicalPackageId, pkg.depKey, pkg.origin, codecDigest];
    for (const s of specFileDigests) pkgParts.push(s.file, s.sha256);
    const digest = sha256Parts(pkgParts);
    inputs.push({ canonicalPackageId: pkg.canonicalPackageId, depKey: pkg.depKey, origin: pkg.origin, codecDigest, specFileDigests, digest });
    overallParts.push(pkg.canonicalPackageId, digest);
  }

  return { depDigestInputs: inputs, combinedDigest: inputs.length === 0 ? '' : sha256Parts(overallParts) };
}

/** Recursively loads one-way read-only `[dependencies]` with cycle detection, diamond dedup, and SHA-256 digests. */
export function loadWorkspaceDependencies(config: CanonConfig, workspaceRoot: string): LoadedDependenciesResult {
  const rootDeps = config.dependencies ?? {};
  const depKeys = Object.keys(rootDeps).sort();
  if (depKeys.length === 0) {
    return { ok: true, files: [], checkedSpecs: [], originByFile: new Map(), contents: new Map(), diagnostics: [], depDigestInputs: [], combinedDigest: '' };
  }

  const rootCanonId = safeRealpath(workspaceRoot);
  const loadedPackages = new Map<string, MutableLoadedPackage>();
  const loadedFiles: LoadedDepFile[] = [];
  const checkedSpecs: CheckedFileInput[] = [];
  const originByFile = new Map<string, SpecOriginMeta>();
  const contents = new Map<string, string>();
  const diagnostics: Diagnostic[] = [];

  const activeCanonStack: string[] = [rootCanonId];
  const activeNameStack: string[] = [basename(workspaceRoot) || 'root'];

  const upgradePackageOrigin = (pkg: MutableLoadedPackage, incomingOrigin: AreaOrigin, incomingKey: string): void => {
    const merged = mergeDiamondAreaOrigin(pkg.origin, incomingOrigin);
    if (merged !== pkg.origin) {
      pkg.origin = merged;
      if (merged === 'area_direct_dep') pkg.depKey = incomingKey;
      for (const idx of pkg.fileIndices) {
        const cur = loadedFiles[idx]!;
        const nextMeta: SpecOriginMeta = {
          ...cur.originMeta,
          origin: merged,
          depKey: pkg.depKey,
        };
        loadedFiles[idx] = { ...cur, originMeta: nextMeta };
        originByFile.set(cur.file, nextMeta);
      }
    }
  };

  const visitEntry = (entry: CanonDependencyEntry, defaultBaseDir: string, origin: AreaOrigin): string | null => {
    const baseDir = entry.declaredInDir ?? defaultBaseDir;
    const rawDepDir =
      entry.kind === 'path' ? resolve(baseDir, entry.source) : resolvePackageDepDir(baseDir, entry.source);

    const dirExists = rawDepDir !== null && isExistingDir(rawDepDir);
    if (!dirExists || rawDepDir === null) {
      const verdict = resolveDepPackageDir(false, false, entry.specsDir !== undefined, false, false, false, false);
      if (verdict === 'dep_res_reject_not_found') {
        return `Dependency "${entry.key}" (${entry.kind} "${entry.source}") could not be resolved from "${baseDir}".`;
      }
    }

    const canonId = safeRealpath(rawDepDir!);
    const cycleIdx = activeCanonStack.indexOf(canonId);
    if (cycleIdx !== -1) {
      const verdict = resolveDepPackageDir(true, true, false, false, false, false, false);
      if (verdict === 'dep_res_reject_cycle') {
        const chain = [...activeNameStack.slice(cycleIdx), entry.key].join(' -> ');
        return `Cyclic [dependencies] detected: ${chain}`;
      }
    }

    const existing = loadedPackages.get(canonId);
    if (existing !== undefined) {
      upgradePackageOrigin(existing, origin, entry.key);
      return null;
    }

    const depManifestPath = join(canonId, 'canon.toml');
    const hasDepManifest = isExistingFile(depManifestPath);
    let depConfig: CanonConfig | undefined;
    if (hasDepManifest) {
      try {
        depConfig = parseCanonConfig(readFileSync(depManifestPath, 'utf8'));
      } catch (err) {
        return `Failed to parse dependency manifest "${depManifestPath}": ${err instanceof Error ? err.message : String(err)}`;
      }
    }

    const hasOverrideSpecsDir = entry.specsDir !== undefined;
    const overrideDir = hasOverrideSpecsDir ? resolve(canonId, entry.specsDir!) : undefined;
    const overrideDirExists =
      overrideDir !== undefined && isWithinPackageRoot(canonId, overrideDir) && isExistingDir(overrideDir);

    const manifestSpecsRel = depConfig?.project.specs_dir;
    const manifestSpecsDir = manifestSpecsRel !== undefined ? resolve(canonId, manifestSpecsRel) : undefined;
    const manifestSpecsDirExists =
      manifestSpecsDir !== undefined && isWithinPackageRoot(canonId, manifestSpecsDir) && isExistingDir(manifestSpecsDir);

    const defaultSpecsDir = resolve(canonId, 'specs');
    const defaultSpecsDirExists = isExistingDir(defaultSpecsDir);

    const resolution = resolveDepPackageDir(
      false,
      true,
      hasOverrideSpecsDir,
      overrideDirExists,
      hasDepManifest,
      manifestSpecsDirExists,
      defaultSpecsDirExists,
    );

    let resolvedSpecsRel: string;
    if (resolution === 'dep_res_override_specs_dir') {
      resolvedSpecsRel = entry.specsDir!;
    } else if (resolution === 'dep_res_manifest_specs_dir') {
      resolvedSpecsRel = manifestSpecsRel!;
    } else if (resolution === 'dep_res_default_specs_dir') {
      resolvedSpecsRel = 'specs';
    } else if (resolution === 'dep_res_reject_missing_specs_dir') {
      const target = hasOverrideSpecsDir ? entry.specsDir! : (manifestSpecsRel ?? 'specs');
      return `Dependency "${entry.key}" (${canonId}) is missing specs directory "${target}".`;
    } else {
      return `Dependency "${entry.key}" (${canonId}) failed specs directory resolution (${resolution}).`;
    }

    const depManifestCodec = depConfig?.codec;
    const pkgRec: MutableLoadedPackage = {
      canonicalPackageId: canonId,
      depKey: entry.key,
      origin,
      ...(depManifestCodec !== undefined ? { depManifestCodec } : {}),
      fileIndices: [],
    };
    loadedPackages.set(canonId, pkgRec);

    const specFiles = discoverCanonFiles(canonId, resolvedSpecsRel);
    for (const relSpec of specFiles) {
      const absPath = resolve(canonId, relSpec);
      const fileKey = toPosixPath(absPath);
      if (contents.has(fileKey)) continue;
      let content: string;
      try {
        content = readFileSync(absPath, 'utf8');
      } catch (err) {
        return `Failed to read dependency spec "${absPath}": ${err instanceof Error ? err.message : String(err)}`;
      }
      const { ast, diagnostics: parseDiags } = parse(content, fileKey);
      const originMeta: SpecOriginMeta = {
        origin: pkgRec.origin,
        depKey: pkgRec.depKey,
        canonicalPackageId: canonId,
        ...(depManifestCodec !== undefined ? { depManifestCodec } : {}),
      };
      const idx = loadedFiles.length;
      loadedFiles.push({ file: fileKey, absPath, content, ast, diagnostics: parseDiags, originMeta });
      pkgRec.fileIndices.push(idx);
      contents.set(fileKey, content);
      originByFile.set(fileKey, originMeta);
      diagnostics.push(...parseDiags);
      if (ast !== null) checkedSpecs.push({ file: fileKey, ast });
    }

    if (depConfig !== undefined) {
      const childKeys = Object.keys(depConfig.dependencies ?? {}).sort();
      if (childKeys.length > 0) {
        activeCanonStack.push(canonId);
        activeNameStack.push(entry.key);
        try {
          for (const childKey of childKeys) {
            const childEntry = depConfig.dependencies[childKey]!;
            const err = visitEntry(childEntry, canonId, 'area_transitive_dep');
            if (err !== null) return err;
          }
        } finally {
          activeCanonStack.pop();
          activeNameStack.pop();
        }
      }
    }

    return null;
  };

  for (const key of depKeys) {
    const err = visitEntry(rootDeps[key]!, workspaceRoot, 'area_direct_dep');
    if (err !== null) return { ok: false, error: err };
  }

  const { depDigestInputs, combinedDigest } = computeDepDigests(loadedPackages, loadedFiles);
  return { ok: true, files: loadedFiles, checkedSpecs, originByFile, contents, diagnostics, depDigestInputs, combinedDigest };
}

/** Merges loaded workspace dependency specs, file contents, and diagnostics into local CLI arrays. */
export function mergeLoadedWorkspaceDependencies(
  depRes: LoadedDependenciesResult | undefined,
  parsedSpecs: CheckedFileInput[],
  contents: Map<string, string>,
  allDiags: Diagnostic[],
  extraContents?: Map<string, string>,
): void {
  if (depRes === undefined || !depRes.ok || depRes.checkedSpecs.length === 0) return;
  const seenFiles = new Set(parsedSpecs.map(s => s.file));
  for (const s of depRes.checkedSpecs) {
    if (!seenFiles.has(s.file)) {
      seenFiles.add(s.file);
      parsedSpecs.push(s);
    }
  }
  for (const [k, v] of depRes.contents) {
    if (!contents.has(k)) contents.set(k, v);
    if (extraContents !== undefined && !extraContents.has(k)) extraContents.set(k, v);
  }
  allDiags.push(...depRes.diagnostics);
}
