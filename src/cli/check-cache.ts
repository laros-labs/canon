import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  attachCloneMembers,
  attachContractRatchetKey,
  collectBoundAdapterCandidatePaths,
  extractRawCodecOpts,
  findMultiCreateAction,
  formatDeclWithoutComments,
  formatSemType,
  GENERATED_LOCK_REL_PATH,
  getCloneMembers,
  getContractRatchetKey,
  getDeclName,
  mergeCodecOptions,
  parseAstCodecOpts,
  toPosixPath,
  VERSION,
  type AreaEnv,
  type CanonConfig,
  type Diagnostic,
  type ProgramEnv,
  type SourceFileInput,
} from '../core/index.ts';

import { getSpanFile } from '../core/span-files.ts';

const MAX_AREA_ENTRIES = 256;
const MAX_TARGET_ENTRIES = 16;

interface CachedDiagEntry {
  readonly diag: Diagnostic;
  readonly cloneMembers?: readonly string[];
  readonly contractRatchetKey?: string;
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
    return {
      diag,
      ...(members !== undefined ? { cloneMembers: members } : {}),
      ...(contractKey !== undefined ? { contractRatchetKey: contractKey } : {}),
    };
  });
}

export function deserializeCachedDiags(entries: readonly CachedDiagEntry[]): readonly Diagnostic[] {
  return entries.map(e => {
    const diag: Diagnostic = { ...e.diag };
    if (e.cloneMembers !== undefined) attachCloneMembers(diag, e.cloneMembers);
    if (e.contractRatchetKey !== undefined) attachContractRatchetKey(diag, e.contractRatchetKey);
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

/** Content-addressed key for an area's runtime checks (`examples` + `dead-actions`). */
export function computeAreaRuntimeCacheKey(
  area: AreaEnv,
  program: ProgramEnv,
  contents: ReadonlyMap<string, string>,
  draft: boolean,
  strictImportsOnly: boolean,
): string {
  const depAreas = collectTransitiveAreaDeps(area, program);
  const files = new Set<string>();
  for (const depName of depAreas) {
    const dep = program.areas.get(depName);
    if (dep !== undefined) for (const f of dep.fileSet) files.add(f);
  }
  const sortedFiles = [...files].sort();
  const parts = [VERSION, draft ? '1' : '0', strictImportsOnly ? '1' : '0', area.areaName];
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
): string {
  const normId = targetId.trim().toLowerCase();
  const isPython = normId === 'python' || normId === 'py' || normId === 'python-oracle';
  const adapters = [...collectBoundAdapterCandidatePaths(program, isPython)].sort();
  const sortedFiles = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const lockPath = workspaceRoot !== undefined ? join(workspaceRoot, GENERATED_LOCK_REL_PATH) : undefined;
  const lockText = lockPath !== undefined && existsSync(lockPath) ? `1:${readOptionalText(lockPath)}` : '0';
  const parts = [
    VERSION,
    normId,
    JSON.stringify(config.hygiene),
    JSON.stringify(config.boundaries),
    JSON.stringify(config.code_areas),
    config.project.gen_dir,
    JSON.stringify(config.codegen),
    lockText,
    ...adapters,
  ];
  if (!isPython && config.codegen.ts_app !== undefined) {
    parts.push(JSON.stringify(config.codec));
    for (const a of program.areaOrder) {
      const areaCodec = parseAstCodecOpts(extractRawCodecOpts(a.header.clauses.find(c => c.kind === 'codec')));
      parts.push(`ts_app_codec:${a.areaName}:${JSON.stringify(areaCodec)}`);
      for (const c of a.header.clauses) {
        if (c.kind === 'binds_schema') {
          parts.push(
            `ts_app_schema:${a.areaName}:${c.target.name.name}:${c.forTarget?.name ?? '*'}:${JSON.stringify(parseAstCodecOpts(extractRawCodecOpts(c)))}`,
          );
        } else if (c.kind === 'owns_code') {
          parts.push(`ts_app_owns:${a.areaName}:${c.paths.map(p => p.value).join(',')}`);
        } else if (c.kind === 'imports_code' || c.kind === 'imports_only') {
          parts.push(`ts_app_${c.kind}:${a.areaName}:${c.areas.map(x => x.name).join(',')}`);
        }
      }
      for (const d of a.spec.decls) {
        const isPub = 'isPub' in d && d.isPub === true ? 'pub' : 'priv';
        parts.push(`ts_app_decl:${a.areaName}:${isPub}:${formatDeclWithoutComments(d)}`);
      }
    }
  }
  if (config.codegen.ts_app?.unused_pub === 'warn' || config.codegen.ts_app?.unused_pub === 'error') {
    for (const a of program.areaOrder) {
      let areaHasPub = false;
      for (const d of a.spec.decls) {
        if ('isPub' in d && d.isPub === true) {
          areaHasPub = true;
          const dFile = getSpanFile(d.span) ?? a.file;
          parts.push(`${a.areaName}:${d.kind}:${getDeclName(d) ?? ''}:${dFile}:${d.span.start.offset}:${d.span.end.offset}`);
        }
      }
      if (areaHasPub && (isPython || config.codegen.ts_app === undefined)) {
        for (const d of a.spec.decls) parts.push(formatDeclWithoutComments(d));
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

function serializeSpecBoundarySurface(program: ProgramEnv, config: CanonConfig): string {
  const parts: string[] = [];
  for (const area of program.areaOrder) {
    const areaCodec = parseAstCodecOpts(extractRawCodecOpts(area.header.clauses.find(c => c.kind === 'codec')));
    parts.push(`area:${area.areaName}:${toPosixPath(area.file)}:codec=${JSON.stringify(areaCodec)}`);
    const multiCreate = findMultiCreateAction(area, program);
    if (multiCreate !== null) {
      parts.push(`multi_create:${multiCreate.actionName}:${multiCreate.entityName}:${multiCreate.count}`);
    }
    for (const c of area.header.clauses) {
      if (c.kind === 'owns_code' || c.kind === 'guarded') {
        parts.push(`${c.kind}:${c.paths.map(p => p.value).join(',')}`);
      } else if (c.kind === 'owns_enum') {
        parts.push(`owns_enum:${c.enums.map(e => e.name).join(',')}`);
      } else if (c.kind === 'imports_only' || c.kind === 'imports_code' || c.kind === 'reads') {
        parts.push(`${c.kind}:${c.areas.map(a => a.name).join(',')}`);
      } else if (c.kind === 'binds_schema') {
        const t = area.types.get(c.target.name.name);
        const merged = mergeCodecOptions(config.codec, areaCodec, parseAstCodecOpts(extractRawCodecOpts(c)));
        parts.push(
          `binds_schema:${c.span.start.line}:${c.span.start.col}:${c.target.name.name}:${c.forTarget?.name ?? '*'}:${c.endpoint.module.value}::${c.endpoint.exportName.name}:${t ? formatSemType(t.semType) : ''}:${JSON.stringify(merged)}`,
        );
      } else if (c.kind === 'binds_fn') {
        const fn = area.callables.get(c.name.name);
        const merged = mergeCodecOptions(config.codec, areaCodec, parseAstCodecOpts(extractRawCodecOpts(c)));
        const sig =
          fn && 'params' in fn && 'returnType' in fn
            ? `${fn.params.map(p => `${p.name}:${formatSemType(p.type)}`).join(',')}=>${formatSemType(fn.returnType)}`
            : '';
        parts.push(
          `binds_fn:${c.span.start.line}:${c.span.start.col}:${c.name.name}:${c.forTarget?.name ?? '*'}:${c.endpoint.module.value}::${c.endpoint.exportName.name}:${sig}:${JSON.stringify(merged)}`,
        );
      } else if (c.kind === 'binds_adapter') {
        const merged = mergeCodecOptions(config.codec, areaCodec, parseAstCodecOpts(extractRawCodecOpts(c)));
        parts.push(
          `binds_adapter:${c.span.start.line}:${c.span.start.col}:${c.name.name}:${c.forTarget?.name ?? '*'}:${c.endpoint.module.value}::${c.endpoint.exportName.name}:${JSON.stringify(merged)}`,
        );
      }
    }
    for (const decl of area.spec.decls) {
      if (decl.kind === 'LawDecl' && decl.mode === 'any') {
        const bodyKey = JSON.stringify({ q: decl.quantifiers, w: decl.where, b: decl.body }, (k, v) => (k === 'span' ? undefined : v));
        parts.push(`any_law:${decl.name.name}:${decl.adapters.map(a => a.name).join(',')}:${bodyKey}`);
      }
    }
    for (const enumName of [...area.ownsEnums].sort()) {
      const t = area.types.get(enumName);
      parts.push(`enum:${enumName}:${t ? formatSemType(t.semType) : ''}`);
    }
    for (const [tName, tEntry] of [...area.types.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
      parts.push(`type:${tName}:${formatSemType(tEntry.semType)}`);
    }
  }
  return parts.join('\n');
}

/** Content-addressed key for target `[boundaries]` checks (ignores pure rule/example/invariant edits). */
export function computeTargetBoundariesCacheKey(
  targetId: string,
  config: CanonConfig,
  workspaceRoot: string,
  files: readonly SourceFileInput[],
  program: ProgramEnv,
): string {
  const tsCfgPaths: string[] = [];
  for (const key of ['typescript', 'ts'] as const) {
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
  const parts = [
    VERSION,
    targetId.trim().toLowerCase(),
    JSON.stringify({
      boundaries: config.boundaries,
      codegen: config.codegen,
      code_areas: config.code_areas,
      targets: config.targets,
      codec: config.codec,
      gen_dir: config.project.gen_dir,
      test_patterns: config.hygiene.test_patterns,
    }),
    lockText,
    readOptionalText(join(workspaceRoot, 'package.json')),
    ...[...new Set(tsCfgPaths)].sort().map(p => `${p}:${readOptionalText(resolve(workspaceRoot, p))}`),
    serializeSpecBoundarySurface(program, config),
  ];
  for (const f of sortedFiles) {
    parts.push(f.path, f.content);
  }
  return hashStrings(parts);
}
