import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, posix as pathPosix } from 'node:path';
import {
  attachCloneMembers,
  attachContractRatchetKey,
  attachSpecHygieneRatchetKey,
  canonicalTargetId,
  collectBoundAdapterCandidatePaths,
  extractRawCodecOpts,
  formatDeclWithoutComments,
  GENERATED_LOCK_REL_PATH,
  getCloneMembers,
  getContractRatchetKey,
  getDeclName,
  getSpecHygieneRatchetKey,
  hasAnyCodeHygieneEnabled,
  parseAstCodecOpts,
  resolvePresetUnusedPubMode,
  toPosixPath,
  VERSION,
  type AreaEnv,
  type CanonConfig,
  type CanonTargetPlugin,
  type Diagnostic,
  type ProgramEnv,
  type SourceFileInput,
} from '../core/index.ts';

import { getSpanFile } from '../core/span-files.ts';
import { resolveEnumBranchAllowFolders } from '../core/config-boundaries-ergonomics.ts';
import { collectExtraBoundaryCacheInputs, serializeSpecBoundarySurface } from './check-cache-surface.ts';
import { depMutationInvalidatesConsumer } from './canon_cli.rules.canon.ts';
import type { DepDigestInput } from './dependencies.ts';
import { collectDiskPackageJsonFiles } from '../targets/ts/workspace-pkg-files.ts';

const MAX_AREA_ENTRIES = 256;
const MAX_TARGET_ENTRIES = 16;

interface CachedDiagEntry {
  readonly diag: Diagnostic;
  readonly cloneMembers?: readonly string[];
  readonly contractRatchetKey?: string;
  readonly specHygieneRatchetKey?: string;
}

export interface CheckCacheFile {
  readonly version: 1;
  readonly canonVersion: string;
  readonly areaRuntime: Record<string, readonly CachedDiagEntry[]>;
  readonly targetBoundaries: Record<string, readonly CachedDiagEntry[]>;
  readonly targetHygiene: Record<string, readonly CachedDiagEntry[]>;
}

export interface CheckCacheStore {
  readonly data: CheckCacheFile;
  dirty: boolean;
}

function emptyCache(): CheckCacheFile {
  return { version: 1, canonVersion: VERSION, areaRuntime: {}, targetBoundaries: {}, targetHygiene: {} };
}

function hashStrings(parts: readonly string[]): string {
  const h = createHash('sha256');
  for (const p of parts) {
    h.update(p);
    h.update('\0');
  }
  return h.digest('hex');
}

function checkCachePath(workspaceRoot: string): string {
  return join(workspaceRoot, '.canon', 'cache', 'check-v1.json');
}

/** Loads `.canon/cache/check-v1.json` if present and version-compatible; otherwise starts empty. */
export function loadCheckCache(workspaceRoot: string): CheckCacheStore {
  const path = checkCachePath(workspaceRoot);
  if (!existsSync(path)) return { data: emptyCache(), dirty: false };
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<CheckCacheFile>;
    if (
      raw?.version !== 1 ||
      raw.canonVersion !== VERSION ||
      typeof raw.areaRuntime !== 'object' ||
      raw.areaRuntime === null ||
      typeof raw.targetBoundaries !== 'object' ||
      raw.targetBoundaries === null ||
      typeof raw.targetHygiene !== 'object' ||
      raw.targetHygiene === null
    ) {
      return { data: emptyCache(), dirty: false };
    }
    return {
      data: {
        version: 1,
        canonVersion: VERSION,
        areaRuntime: { ...raw.areaRuntime },
        targetBoundaries: { ...raw.targetBoundaries },
        targetHygiene: { ...raw.targetHygiene },
      },
      dirty: false,
    };
  } catch {
    return { data: emptyCache(), dirty: false };
  }
}

function trimMap<T>(record: Record<string, T>, maxEntries: number): Record<string, T> {
  const keys = Object.keys(record);
  if (keys.length <= maxEntries) return record;
  const trimmed: Record<string, T> = {};
  for (const k of keys.slice(keys.length - maxEntries)) trimmed[k] = record[k]!;
  return trimmed;
}

/** Atomically saves `.canon/cache/check-v1.json`, silently skipping read-only environments. */
export function saveCheckCache(workspaceRoot: string, store: CheckCacheStore): void {
  if (!store.dirty) return;
  const path = checkCachePath(workspaceRoot);
  const tmpPath = `${path}.${process.pid}.tmp`;
  try {
    mkdirSync(join(workspaceRoot, '.canon', 'cache'), { recursive: true });
    const payload: CheckCacheFile = {
      version: 1,
      canonVersion: VERSION,
      areaRuntime: trimMap(store.data.areaRuntime, MAX_AREA_ENTRIES),
      targetBoundaries: trimMap(store.data.targetBoundaries, MAX_TARGET_ENTRIES),
      targetHygiene: trimMap(store.data.targetHygiene, MAX_TARGET_ENTRIES),
    };
    writeFileSync(tmpPath, JSON.stringify(payload), 'utf8');
    renameSync(tmpPath, path);
    store.dirty = false;
  } catch {
    // Cache writes are best-effort; ignore unwritable workspaces.
  }
}

export function serializeCachedDiags(diags: readonly Diagnostic[]): readonly CachedDiagEntry[] {
  return diags.map(diag => {
    const members = getCloneMembers(diag);
    const contractKey = getContractRatchetKey(diag);
    const specHygieneKey = getSpecHygieneRatchetKey(diag);
    return {
      diag,
      ...(members !== undefined ? { cloneMembers: members } : {}),
      ...(contractKey !== undefined ? { contractRatchetKey: contractKey } : {}),
      ...(specHygieneKey !== undefined ? { specHygieneRatchetKey: specHygieneKey } : {}),
    };
  });
}

export function deserializeCachedDiags(entries: readonly CachedDiagEntry[]): readonly Diagnostic[] {
  return entries.map(e => {
    const diag: Diagnostic = { ...e.diag };
    if (e.cloneMembers !== undefined) attachCloneMembers(diag, e.cloneMembers);
    if (e.contractRatchetKey !== undefined) attachContractRatchetKey(diag, e.contractRatchetKey);
    if (e.specHygieneRatchetKey !== undefined) attachSpecHygieneRatchetKey(diag, e.specHygieneRatchetKey);
    return diag;
  });
}

/** Runs a target analysis step (`boundaries` or `hygiene`) with `.canon/cache` lookup/update. */
export function runCachedTargetStep(
  store: CheckCacheStore | undefined,
  kind: 'targetBoundaries' | 'targetHygiene',
  key: string,
  compute: () => readonly Diagnostic[],
  hitsCounter?: { hits: number; total: number },
): readonly Diagnostic[] {
  if (hitsCounter !== undefined) hitsCounter.total++;
  if (store !== undefined) {
    const cached = store.data[kind][key];
    if (cached !== undefined) {
      if (hitsCounter !== undefined) hitsCounter.hits++;
      return deserializeCachedDiags(cached);
    }
  }
  const diags = compute();
  if (store !== undefined) {
    store.data[kind][key] = serializeCachedDiags(diags);
    store.dirty = true;
  }
  return diags;
}

function collectTransitiveAreaDeps(start: AreaEnv, program: ProgramEnv): ReadonlySet<string> {
  const visited = new Set<string>([start.areaName]);
  const queue: AreaEnv[] = [start];
  const push = (name: string): void => {
    if (visited.has(name)) return;
    const dep = program.areas.get(name);
    if (dep !== undefined) {
      visited.add(name);
      queue.push(dep);
    }
  };
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const r of cur.transitiveReadsAreas) push(r);
    if (cur.importsOnly !== null) for (const r of cur.importsOnly) push(r);
    for (const c of cur.header.clauses) {
      if (c.kind === 'imports_code' || c.kind === 'imports_only' || c.kind === 'reads') {
        for (const a of c.areas) push(a.name);
      }
    }
    for (const u of cur.spec.uses) push(u.area.name);
    for (const frag of cur.fragments) {
      for (const u of frag.ast.uses) push(u.area.name);
    }
  }
  return visited;
}

function hashDepDigestInputs(depDigestInputs: readonly DepDigestInput[] | undefined): string {
  if (depDigestInputs === undefined || depDigestInputs.length === 0) return '';
  const parts: string[] = [];
  for (const dep of [...depDigestInputs].sort((a, b) =>
    a.canonicalPackageId < b.canonicalPackageId ? -1 : a.canonicalPackageId > b.canonicalPackageId ? 1 : 0,
  )) {
    parts.push(dep.canonicalPackageId, dep.depKey, dep.origin, dep.codecDigest, dep.digest);
    for (const s of dep.specFileDigests) parts.push(s.file, s.sha256);
  }
  return hashStrings(parts);
}

/** Returns true when a dependency spec or manifest `[codec]` change invalidates cached consumer results. */
export function doesDepChangeInvalidateCache(specChanged: boolean, codecChanged: boolean, unrelatedChanged: boolean): boolean {
  return depMutationInvalidatesConsumer(specChanged, codecChanged, unrelatedChanged);
}

/** Content-addressed key for an area's runtime checks (`examples` + `dead-actions`). */
export function computeAreaRuntimeCacheKey(
  area: AreaEnv,
  program: ProgramEnv,
  contents: ReadonlyMap<string, string>,
  draft: boolean,
  strictImportsOnly: boolean,
  depDigestInputs?: readonly DepDigestInput[],
): string {
  const depAreas = collectTransitiveAreaDeps(area, program);
  const files = new Set<string>();
  for (const depName of depAreas) {
    const dep = program.areas.get(depName);
    if (dep !== undefined) for (const f of dep.fileSet) files.add(f);
  }
  const sortedFiles = [...files].sort();
  const parts = [VERSION, draft ? '1' : '0', strictImportsOnly ? '1' : '0', area.areaName, hashDepDigestInputs(depDigestInputs)];
  for (const f of sortedFiles) {
    parts.push(f, contents.get(f) ?? '');
  }
  return hashStrings(parts);
}

/** Content-addressed key for target `[hygiene]` checks (independent of `.canon` rule/example bodies). */
export function computeTargetHygieneCacheKey(
  targetId: string,
  config: CanonConfig,
  files: readonly SourceFileInput[],
  program: ProgramEnv,
  workspaceRoot?: string,
  depDigestInputs?: readonly DepDigestInput[],
  plugin?: Pick<CanonTargetPlugin, 'cacheInputFingerprint' | 'runtime'>,
): string {
  const canonTarget = plugin?.runtime?.bindsQualifier ?? canonicalTargetId(targetId);
  const isPython = canonTarget === 'python';
  const isRust = canonTarget === 'rust';
  const isJs = canonTarget === 'javascript';
  const adapters = [...collectBoundAdapterCandidatePaths(program, canonTarget)].sort();
  const sortedFiles = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const lockPath = workspaceRoot !== undefined ? join(workspaceRoot, GENERATED_LOCK_REL_PATH) : undefined;
  const lockText = lockPath !== undefined && existsSync(lockPath) ? `1:${readOptionalText(lockPath)}` : '0';
  const pluginFingerprint =
    workspaceRoot !== undefined && plugin?.cacheInputFingerprint !== undefined
      ? plugin.cacheInputFingerprint({ program, config, workspaceRoot, files: sortedFiles })
      : [];
  const parts = [
    VERSION,
    canonTarget,
    JSON.stringify(config.hygiene),
    JSON.stringify(config.hygiene.preset ?? null),
    config.hygiene.clone_mode ?? 'progressive',
    JSON.stringify(config.hygiene.clone_steps ?? null),
    JSON.stringify(config.hygiene.pipeline_clones ?? null),
    JSON.stringify(config.boundaries),
    JSON.stringify(config.boundaries.glue_roles ?? {}),
    String(config.hygiene.max_glue_lines ?? ''),
    String(config.hygiene.max_glue_branch_depth ?? ''),
    JSON.stringify(config.code_areas),
    config.project.gen_dir,
    JSON.stringify(config.codegen),
    hashDepDigestInputs(depDigestInputs),
    lockText,
    ...pluginFingerprint,
    ...adapters,
  ];
  const pushHeaderClauseKeys = (prefix: string, a: ProgramEnv['areaOrder'][number], includeSchemaOpts: boolean): void => {
    for (const c of a.header.clauses) {
      if (c.kind === 'binds_schema') {
        const optSuffix = includeSchemaOpts ? `:${JSON.stringify(parseAstCodecOpts(extractRawCodecOpts(c)))}` : '';
        parts.push(
          `${prefix}_schema:${a.areaName}:${c.target.name.name}:${c.forTarget?.name ?? '*'}:${c.endpoint.module.value}::${c.endpoint.exportName.name}${optSuffix}`,
        );
      } else if (c.kind === 'binds_fn' || c.kind === 'binds_adapter') {
        parts.push(
          `${prefix}_${c.kind}:${a.areaName}:${c.name.name}:${c.forTarget?.name ?? '*'}:${c.endpoint.module.value}::${c.endpoint.exportName.name}`,
        );
      } else if (c.kind === 'owns_code') {
        parts.push(`${prefix}_owns:${a.areaName}:${c.paths.map(p => p.value).join(',')}`);
      } else if (c.kind === 'owns_glue') {
        const roles = c.roles.map(r => (r.target !== undefined ? `${r.kind}(${r.target})` : r.kind)).join(',');
        parts.push(`${prefix}_owns_glue:${a.areaName}:${c.paths.map(p => p.value).join(',')}:implements:${roles}`);
      } else if (includeSchemaOpts && (c.kind === 'imports_code' || c.kind === 'imports_only')) {
        parts.push(`${prefix}_${c.kind}:${a.areaName}:${c.areas.map(x => x.name).join(',')}`);
      }
    }
  };
  for (const a of program.areaOrder) {
    for (const c of a.header.clauses) {
      if (c.kind !== 'owns_glue') continue;
      const roles = c.roles.map(r => (r.target !== undefined ? `${r.kind}(${r.target})` : r.kind)).join(',');
      parts.push(`glue_budget_owns:${a.areaName}:${c.paths.map(p => p.value).join(',')}:implements:${roles}`);
    }
  }
  if ((!isPython && !isRust && !isJs && config.codegen.ts !== undefined) || (isJs && config.codegen.js !== undefined)) {
    parts.push(JSON.stringify(config.codec));
    for (const a of program.areaOrder) {
      const areaCodec = parseAstCodecOpts(extractRawCodecOpts(a.header.clauses.find(c => c.kind === 'codec')));
      parts.push(`ts_codec:${a.areaName}:${JSON.stringify(areaCodec)}`);
      pushHeaderClauseKeys('ts', a, true);
      for (const d of a.spec.decls) {
        parts.push(`ts_decl:${a.areaName}:${'isPub' in d && d.isPub === true ? 'pub' : 'priv'}:${formatDeclWithoutComments(d)}`);
      }
    }
  }
  const codeHygieneOn = hasAnyCodeHygieneEnabled(config.hygiene);
  const presetUnusedPub = resolvePresetUnusedPubMode(
    config.hygiene,
    config.codegen.ts !== undefined ||
      config.codegen.js !== undefined ||
      config.codegen.python !== undefined ||
      config.codegen.rust !== undefined,
    isRust
      ? config.codegen.rust?.unused_pub
      : isPython
        ? config.codegen.python?.unused_pub
        : isJs
          ? config.codegen.js?.unused_pub
          : config.codegen.ts?.unused_pub,
  );
  if (
    codeHygieneOn ||
    presetUnusedPub === 'warn' ||
    presetUnusedPub === 'error' ||
    config.codegen.ts?.unused_pub === 'warn' ||
    config.codegen.ts?.unused_pub === 'error' ||
    config.codegen.js?.unused_pub === 'warn' ||
    config.codegen.js?.unused_pub === 'error' ||
    config.codegen.python?.unused_pub === 'warn' ||
    config.codegen.python?.unused_pub === 'error' ||
    config.codegen.rust?.unused_pub === 'warn' ||
    config.codegen.rust?.unused_pub === 'error'
  ) {
    for (const a of program.areaOrder) {
      let areaHasPub = false;
      if (codeHygieneOn) {
        pushHeaderClauseKeys('hyg', a, false);
      }
      for (const d of a.spec.decls) {
        if ('isPub' in d && d.isPub === true) {
          areaHasPub = true;
          parts.push(
            `${a.areaName}:${d.kind}:${getDeclName(d) ?? ''}:${getSpanFile(d.span) ?? a.file}:${d.span.start.offset}:${d.span.end.offset}`,
          );
        }
      }
      if (codeHygieneOn || (areaHasPub && (isPython || isRust || config.codegen.ts === undefined))) {
        for (const d of a.spec.decls) parts.push(formatDeclWithoutComments(d));
      }
    }
  }
  const codeIslandsOn =
    config.hygiene.code_islands === 'warn' ||
    config.hygiene.code_islands === 'error' ||
    ((config.hygiene.code_strictness === 'warn' || config.hygiene.code_strictness === 'strict') && config.hygiene.code_islands !== 'off');
  if (codeIslandsOn && workspaceRoot !== undefined) {
    const pkgFiles = collectDiskPackageJsonFiles(workspaceRoot);
    const seenFilePaths = new Set(sortedFiles.map(f => f.path.replace(/^(?:\.\/)+/, '')));
    for (const [pkgRel, pkgRaw] of [...pkgFiles.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      parts.push(`pkg_json:${pkgRel}:${pkgRaw}`);
      try {
        const pkg = JSON.parse(pkgRaw) as Record<string, unknown>;
        const pkgDirRel = dirname(pkgRel) === '.' ? '' : toPosixPath(dirname(pkgRel));
        const entryPaths: string[] = [];
        const collectStrs = (v: unknown): void => {
          if (typeof v === 'string') entryPaths.push(v);
          else if (v !== null && typeof v === 'object') {
            for (const child of Object.values(v as Record<string, unknown>)) collectStrs(child);
          }
        };
        for (const field of ['main', 'module', 'types', 'typings', 'bin', 'exports']) collectStrs(pkg[field]);
        for (const ep of [...new Set(entryPaths)].sort()) {
          const clean = ep.replace(/^(?:\.\/)+/, '');
          if (clean.length === 0 || clean.includes('..')) continue;
          const wsRel = pkgDirRel === '' ? clean : pathPosix.join(pkgDirRel, clean);
          if (seenFilePaths.has(wsRel)) continue;
          const abs = join(workspaceRoot, wsRel);
          if (existsSync(abs)) parts.push(`pkg_entry:${wsRel}:${readOptionalText(abs)}`);
        }
      } catch {
        // Ignore malformed package.json; raw text is already hashed.
      }
    }
  }
  for (const f of sortedFiles) {
    parts.push(f.path, f.content);
  }
  return hashStrings(parts);
}

function readOptionalText(absPath: string): string {
  try {
    return existsSync(absPath) ? readFileSync(absPath, 'utf8') : '';
  } catch {
    return '';
  }
}

/** Content-addressed key for target `[boundaries]` checks (ignores pure rule/example/invariant edits). */
export function computeTargetBoundariesCacheKey(
  targetId: string,
  config: CanonConfig,
  workspaceRoot: string,
  files: readonly SourceFileInput[],
  program: ProgramEnv,
  depDigestInputs?: readonly DepDigestInput[],
  plugin?: Pick<CanonTargetPlugin, 'cacheInputFingerprint' | 'runtime'>,
): string {
  const tsCfgPaths: string[] = [];
  for (const key of ['typescript', 'ts', 'javascript', 'js'] as const) {
    const tsTable = config.targets[key];
    if (tsTable === undefined) continue;
    if (typeof tsTable.tsconfig === 'string') tsCfgPaths.push(tsTable.tsconfig);
    else if (Array.isArray(tsTable.tsconfig)) {
      for (const p of tsTable.tsconfig) if (typeof p === 'string') tsCfgPaths.push(p);
    }
    if (Array.isArray(tsTable.tsconfigs)) {
      for (const p of tsTable.tsconfigs) if (typeof p === 'string') tsCfgPaths.push(p);
    }
  }
  if (tsCfgPaths.length === 0) tsCfgPaths.push('tsconfig.json');
  const sortedFiles = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const lockPath = join(workspaceRoot, GENERATED_LOCK_REL_PATH);
  const lockText = existsSync(lockPath) ? `1:${readOptionalText(lockPath)}` : '0';
  const pluginFingerprint =
    plugin?.cacheInputFingerprint !== undefined ? plugin.cacheInputFingerprint({ program, config, workspaceRoot, files: sortedFiles }) : [];
  const extraInputs = [...pluginFingerprint, ...collectExtraBoundaryCacheInputs(workspaceRoot, config, program, targetId, tsCfgPaths)];
  const wsPkgInputs: string[] = [];
  if (config.boundaries.workspace_packages !== undefined) {
    const pkgFiles = collectDiskPackageJsonFiles(workspaceRoot, config.boundaries.workspace_packages.roots);
    for (const [rel, raw] of [...pkgFiles.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
      wsPkgInputs.push(`ws_pkg:${rel}:${raw}`);
    }
  } else if (config.codegen.ts?.auto_imports === true || config.codegen.js?.auto_imports === true) {
    const pkgFiles = collectDiskPackageJsonFiles(workspaceRoot);
    for (const [rel, raw] of [...pkgFiles.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
      wsPkgInputs.push(`auto_imp_pkg:${rel}:${raw}`);
    }
  }
  const derivedEnumBranchFolders = (config.boundaries.enum_branch_allow ?? []).map(rule => ({
    enum: rule.enum,
    area: rule.area ?? null,
    resolved: resolveEnumBranchAllowFolders(rule, program, config),
    except: rule.except,
  }));
  const parts = [
    VERSION,
    targetId.trim().toLowerCase(),
    JSON.stringify({
      boundaries: config.boundaries,
      derivedEnumBranchFolders,
      codegen: config.codegen,
      code_areas: config.code_areas,
      targets: config.targets,
      codec: config.codec,
      gen_dir: config.project.gen_dir,
      test_patterns: config.hygiene.test_patterns,
    }),
    hashDepDigestInputs(depDigestInputs),
    lockText,
    readOptionalText(join(workspaceRoot, 'package.json')),
    ...wsPkgInputs,
    ...extraInputs,
    serializeSpecBoundarySurface(program, config),
  ];
  for (const f of sortedFiles) {
    parts.push(f.path, f.content);
  }
  return hashStrings(parts);
}
