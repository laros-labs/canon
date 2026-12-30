/**
 * Pure Core auto-derivation helpers for `[codegen.ts]` area directories (`auto_areas`),
 * feature flags (`auto_features`), and workspace `package.json` `"exports"` import aliases (`auto_imports`).
 *
 * Pure module: zero `node:*`, `bun:*`, or `typescript` imports.
 */

import { autoAreaDirEligible, autoFeatureIncludeAdapter, autoFeatureIncludePort } from './canon_core.rules.canon.ts';
import {
  PY_FEATURE_NAMES,
  RUST_FEATURE_NAMES,
  TS_FEATURE_NAMES,
  type PythonFamilyCodegenConfig,
  type RustFamilyCodegenConfig,
  type TsFamilyCodegenConfig,
  type TsFeatureName,
} from './config-codegen-family.ts';
import type { JsFamilyCodegenConfig } from './config-codegen-js.ts';
import { isExternalArea, type ProgramEnv } from './env.ts';
import { toPosixPath } from './paths.ts';
import { clauseMatchesTarget } from './target.ts';

const SOURCE_FILE_EXT_RE = /\.(?:ts|tsx|mts|cts|js|mjs|cjs|py|rs)$/i;
const GLOB_CHAR_RE = /[*?[]/;

function normalizeAutoDir(raw: string): string | null {
  const clean = toPosixPath(raw).trim();
  if (clean.length === 0 || clean.startsWith('/') || /^[A-Za-z]:/.test(clean) || GLOB_CHAR_RE.test(clean)) return null;
  const trimmed = clean.replace(/^\.\//, '').replace(/\/+$/, '');
  if (trimmed.length === 0 || trimmed.split('/').includes('..') || SOURCE_FILE_EXT_RE.test(trimmed)) return null;
  return trimmed;
}

/**
 * Derives `[codegen.ts.areas]` entries for local areas declaring a single unambiguous
 * `owns code` directory. Explicit `explicitAreas` entries always take precedence.
 */
export function deriveAutoCodegenAreas(
  program: ProgramEnv,
  explicitAreas?: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  const out: Record<string, string> = { ...(explicitAreas ?? {}) };
  for (const area of program.areaOrder) {
    const isExt = isExternalArea(area);
    const hasOverride = Object.hasOwn(out, area.areaName);
    const dirs = new Set<string>();
    if (!isExt && !hasOverride) {
      for (const c of area.header.clauses) {
        if (c.kind !== 'owns_code') continue;
        for (const p of c.paths) {
          const norm = normalizeAutoDir(p.value);
          if (norm !== null) dirs.add(norm);
        }
      }
    }
    if (autoAreaDirEligible(isExt, hasOverride, dirs.size === 1)) {
      out[area.areaName] = [...dirs][0]!;
    }
  }
  return out;
}

/**
 * Derives per-area feature sets when `auto_features = true`:
 * - Enables `"port"` iff the area declares at least one `port`.
 * - Enables `"adapter"` iff the area declares `binds adapter` (or `defaultFeatures` includes `"adapter"` and the area has actions).
 * Explicit `explicitAreaFeatures` entries always take precedence.
 */
export function deriveAutoCodegenAreaFeatures<F extends string>(
  program: ProgramEnv,
  defaultFeatures: readonly F[],
  explicitAreaFeatures: ReadonlyMap<string, readonly F[]>,
  canonicalOrder: readonly F[],
  targetId = 'typescript',
): Map<string, readonly F[]> {
  const out = new Map<string, readonly F[]>(explicitAreaFeatures);
  const defaultIncludesAdapter = defaultFeatures.includes('adapter' as F);
  for (const area of program.areaOrder) {
    if (isExternalArea(area) || out.has(area.areaName)) continue;
    const hasPortDecl = area.spec.decls.some(d => d.kind === 'PortDecl');
    const hasPortGlue = area.header.clauses.some(c => c.kind === 'owns_glue' && c.roles.some(r => r.kind === 'port'));
    const hasBoundAdapter = area.header.clauses.some(c => c.kind === 'binds_adapter' && clauseMatchesTarget(c.forTarget?.name, targetId));
    const hasStatefulActions = area.spec.decls.some(d => d.kind === 'ActionDecl');
    const set = new Set<F>(defaultFeatures);
    if (autoFeatureIncludePort(hasPortDecl, hasPortGlue)) set.add('port' as F);
    else set.delete('port' as F);
    if (autoFeatureIncludeAdapter(hasBoundAdapter, defaultIncludesAdapter, hasStatefulActions)) set.add('adapter' as F);
    else set.delete('adapter' as F);
    const ordered = canonicalOrder.filter(f => set.has(f));
    out.set(area.areaName, ordered.length > 0 ? ordered : defaultFeatures);
  }
  return out;
}

interface ParsedPkgWildcardExport {
  readonly pkgName: string;
  readonly pkgDir: string;
  readonly exportPrefix: string;
  readonly targetPrefix: string;
}

function extractWildcardTarget(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    for (const cond of ['types', 'import', 'default']) {
      const hit = extractWildcardTarget(obj[cond]);
      if (hit !== null) return hit;
    }
  }
  return null;
}

function parsePackageWildcardExports(packageJsonFiles: ReadonlyMap<string, string>): {
  readonly rules: readonly ParsedPkgWildcardExport[];
  readonly allPkgDirs: readonly string[];
} {
  const rules: ParsedPkgWildcardExport[] = [];
  const pkgDirSet = new Set<string>();
  for (const [relPkgPath, rawJson] of packageJsonFiles.entries()) {
    let parsed: { name?: unknown; exports?: unknown };
    try {
      parsed = JSON.parse(rawJson) as { name?: unknown; exports?: unknown };
    } catch {
      continue;
    }
    const normPkgPath = toPosixPath(relPkgPath).replace(/^\.\//, '');
    const pkgDir = normPkgPath === 'package.json' ? '' : normPkgPath.replace(/\/package\.json$/, '');
    pkgDirSet.add(pkgDir);
    if (typeof parsed.name !== 'string' || parsed.name.trim().length === 0) continue;
    if (typeof parsed.exports !== 'object' || parsed.exports === null || Array.isArray(parsed.exports)) continue;
    for (const [subpath, targetVal] of Object.entries(parsed.exports as Record<string, unknown>)) {
      if (!subpath.endsWith('/*')) continue;
      const targetStr = extractWildcardTarget(targetVal);
      if (targetStr === null || !targetStr.endsWith('/*')) continue;
      const exportPrefix = subpath.slice(0, -1).replace(/^\.\//, '').replace(/^\/+/, '');
      const targetPrefix = targetStr.slice(0, -1).replace(/^\.\//, '').replace(/^\/+$/, '').replace(/\/+$/, '');
      rules.push({ pkgName: parsed.name.trim(), pkgDir, exportPrefix, targetPrefix });
    }
  }
  return { rules, allPkgDirs: [...pkgDirSet].sort((a, b) => b.length - a.length) };
}

/**
 * Derives `[codegen.ts.imports]` aliases from workspace `package.json` wildcard `"exports"`
 * entries (e.g. `"./canon/*": "./src/core/*"`). Explicit `explicitImports` entries always win.
 */
export function deriveAutoCodegenImportsFromPackages(
  areas: Readonly<Record<string, string>>,
  explicitImports: Readonly<Record<string, string>> | undefined,
  packageJsonFiles: ReadonlyMap<string, string>,
): Readonly<Record<string, string>> {
  const derived: Record<string, string> = {};
  const { rules, allPkgDirs } = parsePackageWildcardExports(packageJsonFiles);
  if (rules.length === 0) return { ...(explicitImports ?? {}) };

  for (const [areaName, rawAreaDir] of Object.entries(areas)) {
    if (explicitImports !== undefined && Object.hasOwn(explicitImports, areaName)) continue;
    const areaDir = toPosixPath(rawAreaDir).replace(/^\.\//, '').replace(/\/+$/, '');
    const matchedPkgDir = allPkgDirs.find(pd => pd.length === 0 || areaDir === pd || areaDir.startsWith(`${pd}/`));
    if (matchedPkgDir === undefined) continue;
    const relInPkg = matchedPkgDir.length === 0 ? areaDir : areaDir.slice(matchedPkgDir.length + 1);
    let best: ParsedPkgWildcardExport | undefined;
    for (const r of rules) {
      if (r.pkgDir !== matchedPkgDir) continue;
      const matchesTarget = r.targetPrefix.length === 0 || relInPkg === r.targetPrefix || relInPkg.startsWith(`${r.targetPrefix}/`);
      if (!matchesTarget) continue;
      if (best === undefined || r.targetPrefix.length > best.targetPrefix.length) best = r;
    }
    if (best === undefined) continue;
    const tail = best.targetPrefix.length === 0 ? relInPkg : relInPkg.slice(best.targetPrefix.length).replace(/^\/+/, '');
    const combined = `${best.exportPrefix}${tail}`.replace(/^\/+/, '').replace(/\/+$/, '');
    derived[areaName] = combined.length > 0 ? `${best.pkgName}/${combined}` : best.pkgName;
  }
  return { ...derived, ...(explicitImports ?? {}) };
}

/** Returns effective `[codegen.ts.areas]`, deriving from single-folder `owns code` when `auto_areas = true`. */
export function resolveEffectiveTsAreas(
  config: { readonly codegen: { readonly ts?: TsFamilyCodegenConfig } },
  program: ProgramEnv,
): Readonly<Record<string, string>> | undefined {
  const tsCfg = config.codegen.ts;
  if (tsCfg === undefined) return undefined;
  return tsCfg.auto_areas === true ? deriveAutoCodegenAreas(program, tsCfg.areas) : tsCfg.areas;
}

/**
 * Resolves effective `[codegen.ts]` config once in Core with `auto_areas`, `auto_features`,
 * and `auto_imports` materialized into `areas`, `area_features`, and `imports`.
 */
export function resolveEffectiveTsCodegenConfig(
  config: { readonly codegen: { readonly ts?: TsFamilyCodegenConfig } },
  program: ProgramEnv,
  packageJsonFiles?: ReadonlyMap<string, string>,
): TsFamilyCodegenConfig | undefined {
  const tsCfg = config.codegen.ts;
  if (tsCfg === undefined) return undefined;
  const needAreas = tsCfg.auto_areas === true;
  const needFeatures = tsCfg.auto_features === true;
  const needImports = tsCfg.auto_imports === true && packageJsonFiles !== undefined;
  if (!needAreas && !needFeatures && !needImports) return tsCfg;

  const areas = needAreas ? deriveAutoCodegenAreas(program, tsCfg.areas) : tsCfg.areas;
  const imports = needImports ? deriveAutoCodegenImportsFromPackages(areas, tsCfg.imports, packageJsonFiles) : tsCfg.imports;
  let areaFeatures = tsCfg.area_features;
  if (needFeatures) {
    const defaultFeatures = (tsCfg.features ?? ['app']) as readonly TsFeatureName[];
    const explicitMap = new Map<string, readonly TsFeatureName[]>(Object.entries(tsCfg.area_features ?? {}));
    const derivedMap = deriveAutoCodegenAreaFeatures(program, defaultFeatures, explicitMap, TS_FEATURE_NAMES, 'typescript');
    areaFeatures = Object.fromEntries(derivedMap.entries());
  }
  return {
    ...tsCfg,
    areas,
    ...(imports !== undefined ? { imports } : {}),
    ...(areaFeatures !== undefined ? { area_features: areaFeatures } : {}),
  };
}

function resolveEffectiveFamilyCodegenConfig<
  F extends string,
  C extends {
    readonly features?: readonly F[];
    readonly area_features?: Readonly<Record<string, readonly F[]>>;
    readonly areas: Readonly<Record<string, string>>;
    readonly auto_areas?: boolean;
    readonly auto_features?: boolean;
  },
>(cfg: C | undefined, program: ProgramEnv, canonicalOrder: readonly F[], targetId: string, defaultFeature: F): C | undefined {
  if (cfg === undefined || (cfg.auto_areas !== true && cfg.auto_features !== true)) return cfg;
  const areas = cfg.auto_areas === true ? deriveAutoCodegenAreas(program, cfg.areas) : cfg.areas;
  let areaFeatures = cfg.area_features;
  if (cfg.auto_features === true) {
    const defaultFeatures = (cfg.features ?? [defaultFeature]) as readonly F[];
    const explicitMap = new Map<string, readonly F[]>(Object.entries(cfg.area_features ?? {}));
    areaFeatures = Object.fromEntries(deriveAutoCodegenAreaFeatures(program, defaultFeatures, explicitMap, canonicalOrder, targetId));
  }
  return { ...cfg, areas, ...(areaFeatures !== undefined ? { area_features: areaFeatures } : {}) };
}

/** Resolves effective `[codegen.python]` config with `auto_areas` and `auto_features`. */
export function resolveEffectivePythonCodegenConfig(
  pyCfg: PythonFamilyCodegenConfig | undefined,
  program: ProgramEnv,
): PythonFamilyCodegenConfig | undefined {
  return resolveEffectiveFamilyCodegenConfig(pyCfg, program, PY_FEATURE_NAMES, 'python', 'app');
}

/** Resolves effective `[codegen.rust]` config with `auto_areas` and `auto_features`. */
export function resolveEffectiveRustCodegenConfig(
  rsCfg: RustFamilyCodegenConfig | undefined,
  program: ProgramEnv,
): RustFamilyCodegenConfig | undefined {
  return resolveEffectiveFamilyCodegenConfig(rsCfg, program, RUST_FEATURE_NAMES, 'rust', 'app');
}

/** Returns effective `[codegen.js.areas]`, deriving from single-folder `owns code` when `auto_areas = true`. */
export function resolveEffectiveJsAreas(
  config: { readonly codegen: { readonly js?: JsFamilyCodegenConfig } },
  program: ProgramEnv,
): Readonly<Record<string, string>> | undefined {
  const jsCfg = config.codegen.js;
  if (jsCfg === undefined) return undefined;
  return jsCfg.auto_areas === true ? deriveAutoCodegenAreas(program, jsCfg.areas) : jsCfg.areas;
}

/** Resolves effective `[codegen.js]` config with `auto_areas`, `auto_features`, and `auto_imports`. */
export function resolveEffectiveJsCodegenConfig(
  config: { readonly codegen: { readonly js?: JsFamilyCodegenConfig } },
  program: ProgramEnv,
  packageJsonFiles?: ReadonlyMap<string, string>,
): JsFamilyCodegenConfig | undefined {
  const jsCfg = config.codegen.js;
  if (jsCfg === undefined) return undefined;
  const base = resolveEffectiveFamilyCodegenConfig(jsCfg, program, TS_FEATURE_NAMES, 'javascript', 'app')!;
  if (jsCfg.auto_imports !== true || packageJsonFiles === undefined) return base;
  const imports = deriveAutoCodegenImportsFromPackages(base.areas, jsCfg.imports, packageJsonFiles);
  return { ...base, imports };
}
