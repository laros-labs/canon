/**
 * Unified TypeScript target family compiler (`id: 'ts'`, zero legacy aliases).
 *
 * Orchestrates isolated feature emitters (`app`, `zod`, `store`, `oracle`,
 * `adapter`) validated against Core's `isTargetFeatureAllowed('fam_ts', ...)`.
 * Pure `app` output is emitted in complete isolation from `zod`, `store`,
 * `oracle`, and `adapter` configuration so feature combinations always produce
 * byte-identical pure `app` files regardless of order.
 */

import { resolveAreaAppCodec } from '../../core/app-codec.ts';
import type { TargetFeature } from '../../core/canon_core.types.canon.ts';
import type { CodecOptions } from '../../core/config-codec.ts';
import { DEFAULT_TS_APP_FILE_SUFFIX, resolveTsAppRuntimeDir } from '../../core/config-codegen.ts';
import { relativePosixPath } from '../../core/paths.ts';
import { typeContainsResult } from '../../core/glue/contracts.ts';
import { hasImportMappingForArea } from './codegen/dep-external.ts';
import { resolveCrossAreaImport } from './codegen/app-modular-imports.ts';
import type { TsGlueEmitOptions } from './codegen/glue-shared.ts';
import { resolveEffectiveTsCodegenConfig } from '../../core/codegen-auto.ts';
import { normalizeFamilyAreaFeatures } from '../../core/config-codegen-family.ts';
import type { CanonEmitter, EmittedFile } from '../../core/emitter.ts';
import { isExternalArea, type ProgramEnv } from '../../core/env.ts';
import { isTargetFeatureAllowed } from '../../core/ir/operation-inventory.ts';
import { lowerAndValidateExecution } from '../../core/ir/plan-execution.ts';
import type { WirePlan } from '../../core/ir/plan-types.ts';
import { resolveWirePlan } from '../../core/ir/wire-plan/index.ts';
import { buildTargetCapabilities } from '../../core/ir/operation-inventory.ts';
import { scopeProgramAreas } from '../../core/target.ts';
import { ensureAreaExternPlans, getAreaRequiredExterns } from '../../core/checker/extern-check.ts';
import { ensureAreaPortPlans } from '../../core/checker/port-check.ts';
import { collectExternDependentRules } from '../../core/glue/extern-rule-emit.ts';
import { emitTsExternsModule } from './codegen/glue-externs.ts';
import { emitTsPortsModule } from './codegen/glue-ports.ts';
import { tsAdapterEmitter } from './adapter-emitter.ts';
import { tsAppEmitter } from './app-emitter.ts';
import { tsOracleEmitter } from './emitter.ts';
import { tsStoreEmitter } from './store-emitter.ts';
import { tsZodEmitter } from './zod-emitter.ts';

export type TsFeature = 'app' | 'zod' | 'store' | 'oracle' | 'adapter' | 'port';

const CANONICAL_TS_FEATURE_ORDER: readonly TsFeature[] = ['app', 'zod', 'store', 'oracle', 'adapter', 'port'];

const TS_FEATURE_TO_CORE: Readonly<Record<TsFeature, TargetFeature>> = {
  app: 'feat_app',
  zod: 'feat_zod',
  store: 'feat_store',
  oracle: 'feat_oracle',
  adapter: 'feat_adapter',
  port: 'feat_app',
};

const APP_ONLY_KEYS: readonly string[] = [
  'out_dir',
  'runtime',
  'split',
  'function_case',
  'file_suffix',
  'exports',
  'caller_roots',
  'unused_pub',
  'unused_pub_ignore_areas',
  'runtime_roots',
  'areas',
  'imports',
  'int',
  'bigint_types',
  'bigint_areas',
  'enum_strip_prefix',
  'enum_prefixes',
  'decimal_runtime',
  'pub_only',
];

const ZOD_SHARED_KEYS: readonly string[] = [
  'out_dir',
  'areas',
  'imports',
  'int',
  'bigint_types',
  'bigint_areas',
  'enum_strip_prefix',
  'enum_prefixes',
  'decimal_runtime',
  'pub_only',
  'wire_only',
  'zod_codecs',
  'zod_codec_file_suffix',
  'json_schema_ids',
  'one_of',
];

const STORE_SHARED_KEYS: readonly string[] = [
  'out_dir',
  'areas',
  'imports',
  'int',
  'bigint_types',
  'bigint_areas',
  'decimal_runtime',
  'pub_only',
];

const ADAPTER_SHARED_KEYS: readonly string[] = STORE_SHARED_KEYS.filter(k => k !== 'pub_only');

export interface TsFamilyCompileOptions {
  readonly features?: readonly TsFeature[];
  readonly area_features?: Readonly<Record<string, readonly TsFeature[]>>;
  readonly codec?: CodecOptions;
  readonly defaultOutDir?: string;
  readonly skipRuntimeShake?: boolean;
  readonly codegen?: Readonly<Record<string, unknown>>;
  readonly packageJsonFiles?: ReadonlyMap<string, string>;
}

function pickDefined(source: Readonly<Record<string, unknown>> | undefined, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (source === undefined) return out;
  for (const key of keys) {
    if (key in source && source[key] !== undefined) out[key] = source[key];
  }
  return out;
}

function normalizeTsFeatures(raw: unknown, label = 'TypeScript target "features"'): readonly TsFeature[] {
  if (raw === undefined) return ['oracle'];
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(`${label} must be a non-empty array of: app, zod, store, oracle, adapter`);
  }
  const seen = new Set<TsFeature>();
  for (const item of raw) {
    if (typeof item !== 'string' || !Object.hasOwn(TS_FEATURE_TO_CORE, item)) {
      throw new Error(`Unsupported feature "${String(item)}" in ${label} for target "ts" (allowed: app, zod, store, oracle, adapter)`);
    }
    const feat = item as TsFeature;
    const coreFeat = TS_FEATURE_TO_CORE[feat];
    if (!isTargetFeatureAllowed('fam_ts', coreFeat)) {
      throw new Error(`Feature "${feat}" is not allowed for target family "ts"`);
    }
    seen.add(feat);
  }
  return CANONICAL_TS_FEATURE_ORDER.filter(f => seen.has(f));
}

function normalizeTsAreaFeatures(raw: unknown): ReadonlyMap<string, readonly TsFeature[]> {
  return normalizeFamilyAreaFeatures(raw, 'TypeScript', normalizeTsFeatures);
}

function resolveAreaDir(areaName: string, defaultOutDir: string, areas: unknown): string {
  if (typeof areas === 'object' && areas !== null && !Array.isArray(areas)) {
    const map = areas as Record<string, unknown>;
    const areaDir = Object.hasOwn(map, areaName) ? map[areaName] : undefined;
    if (typeof areaDir === 'string') return areaDir.replace(/\\/g, '/').replace(/\/+$/g, '');
  }
  return defaultOutDir.replace(/\\/g, '/').replace(/\/+$/g, '');
}

function planTsFamilyAreas(
  program: ProgramEnv,
  defaultFeatures: readonly TsFeature[],
  areaOverrides: ReadonlyMap<string, readonly TsFeature[]>,
  codec: CodecOptions | undefined,
): { readonly areasByFeature: Map<TsFeature, Set<string>>; readonly wirePlans: Map<string, WirePlan> } {
  const areasByFeature = new Map<TsFeature, Set<string>>();
  const wirePlans = new Map<string, WirePlan>();
  for (const area of program.areaOrder) {
    if (isExternalArea(area)) continue;
    const areaFeatures = areaOverrides.get(area.areaName) ?? defaultFeatures;
    const caps = buildTargetCapabilities(
      'fam_ts',
      areaFeatures.map(f => TS_FEATURE_TO_CORE[f]),
    );
    const { validation } = lowerAndValidateExecution(area, program, caps);
    if (
      validation.diagnostics.some(
        d =>
          d.code === 'PLAN_UNSUPPORTED_OP' ||
          d.code === 'PLAN_GHOST_LEAK' ||
          d.code === 'PLAN_MISSING_BINDING' ||
          d.code === 'PLAN_INVALID_DEFAULT',
      )
    ) {
      throw new Error(validation.diagnostics.map(d => `${d.code}: ${d.message}`).join('; '));
    }
    wirePlans.set(area.areaName, resolveWirePlan(area, program, codec, 'ts'));
    for (const f of areaFeatures) {
      let set = areasByFeature.get(f);
      if (set === undefined) {
        set = new Set<string>();
        areasByFeature.set(f, set);
      }
      set.add(area.areaName);
    }
  }
  return { areasByFeature, wirePlans };
}

function joinDirFile(dir: string, fileName: string): string {
  return dir.length > 0 ? `${dir}/${fileName}` : fileName;
}

function buildTsGlueEmitOptions(params: {
  readonly area: ProgramEnv['areaOrder'][number];
  readonly program: ProgramEnv;
  readonly rawCodegen: Readonly<Record<string, unknown>> | undefined;
  readonly defaultOutDir: string;
  readonly codec: CodecOptions | undefined;
  readonly emittedPaths: ReadonlySet<string>;
  readonly emittedContentByPath: ReadonlyMap<string, string>;
  readonly codegenCfg?: Readonly<Record<string, unknown>>;
}): TsGlueEmitOptions {
  const { area, program, rawCodegen, defaultOutDir, codec, emittedPaths, emittedContentByPath, codegenCfg } = params;
  const cfg = codegenCfg ?? rawCodegen;
  const baseDir = typeof rawCodegen?.out_dir === 'string' ? rawCodegen.out_dir : defaultOutDir;
  const dir = resolveAreaDir(area.areaName, baseDir, rawCodegen?.areas);
  const appSuffix = typeof cfg?.file_suffix === 'string' ? cfg.file_suffix : DEFAULT_TS_APP_FILE_SUFFIX;
  const isInline = rawCodegen?.runtime === 'inline';
  const typesFile = `${area.areaName}.${isInline ? 'contract' : 'types'}${appSuffix}`;
  const typesPath = joinDirFile(dir, typesFile);
  const rtRoots = Array.isArray(rawCodegen?.runtime_roots) ? (rawCodegen.runtime_roots as readonly string[]) : [];
  const rtDir = resolveTsAppRuntimeDir(dir, rtRoots);
  const rtFile = `_runtime${appSuffix}`;
  const rtPath = isInline ? typesPath : joinDirFile(rtDir, rtFile);
  const rtImport = isInline ? `./${typesFile}` : dir === rtDir ? `./${rtFile}` : relativePosixPath(dir, rtPath);
  const importsCfg =
    typeof rawCodegen?.imports === 'object' && rawCodegen.imports !== null && !Array.isArray(rawCodegen.imports)
      ? (rawCodegen.imports as Readonly<Record<string, string>>)
      : {};
  const resolveCrossAreaTypesFrom = (ownerArea: string): string | undefined => {
    const ownerDir = resolveAreaDir(ownerArea, baseDir, rawCodegen?.areas);
    const ownerRtDir = resolveTsAppRuntimeDir(ownerDir, rtRoots);
    const ownerFile = `${ownerArea}.${isInline ? 'contract' : 'types'}${appSuffix}`;
    const ownerPath = joinDirFile(ownerDir, ownerFile);
    if (emittedPaths.has(ownerPath)) {
      return resolveCrossAreaImport(dir, ownerDir, ownerArea, ownerFile, importsCfg, rtDir === ownerRtDir);
    }
    if (hasImportMappingForArea(importsCfg, ownerArea)) {
      return resolveCrossAreaImport(dir, ownerDir, ownerArea, ownerFile, importsCfg, false);
    }
    return undefined;
  };
  const isExportedFromTypes = (ownerArea: string, typeName: string): boolean => {
    const ownerDir = resolveAreaDir(ownerArea, baseDir, rawCodegen?.areas);
    const ownerFile = `${ownerArea}.${isInline ? 'contract' : 'types'}${appSuffix}`;
    const ownerPath = joinDirFile(ownerDir, ownerFile);
    const content = emittedContentByPath.get(ownerPath);
    if (content === undefined) return true;
    return new RegExp(`^export (?:type|interface) ${typeName}\\b`, 'm').test(content);
  };
  const areaMeta = resolveAreaAppCodec(area, codec, 'typescript', program, {
    runtime_roots: rtRoots,
    areas: {},
    imports: importsCfg,
    ...(cfg?.enum_strip_prefix === true ? { enum_strip_prefix: true } : {}),
    ...(typeof cfg?.enum_prefixes === 'object' && cfg.enum_prefixes !== null
      ? { enum_prefixes: cfg.enum_prefixes as Readonly<Record<string, string>> }
      : {}),
    ...(cfg?.int === 'bigint' || cfg?.int === 'number' ? { int: cfg.int } : {}),
    ...(Array.isArray(cfg?.bigint_types) ? { bigint_types: cfg.bigint_types as readonly string[] } : {}),
    ...(Array.isArray(cfg?.bigint_areas) ? { bigint_areas: cfg.bigint_areas as readonly string[] } : {}),
  });
  return {
    area,
    program,
    areaMeta,
    codec: areaMeta.areaCodec,
    ...(emittedPaths.has(typesPath) ? { importTypesFrom: `./${typesFile}` } : {}),
    ...(emittedPaths.has(rtPath) ? { runtimeImportFrom: rtImport } : {}),
    resolveCrossAreaTypesFrom,
    isExportedFromTypes,
    ...(cfg?.enum_strip_prefix === true ? { enumStripPrefix: true } : {}),
    ...(typeof cfg?.enum_prefixes === 'object' && cfg.enum_prefixes !== null
      ? { enumPrefixes: cfg.enum_prefixes as Readonly<Record<string, string>> }
      : {}),
  };
}

function computeEnsureCanonResultRoots(
  program: ProgramEnv,
  rawCodegen: Readonly<Record<string, unknown>> | undefined,
  defaultOutDir: string,
  areasByFeature: ReadonlyMap<TsFeature, ReadonlySet<string>>,
): ReadonlySet<string> {
  const roots = new Set<string>();
  const baseDir = typeof rawCodegen?.out_dir === 'string' ? rawCodegen.out_dir : defaultOutDir;
  const rtRoots = Array.isArray(rawCodegen?.runtime_roots) ? (rawCodegen.runtime_roots as readonly string[]) : [];
  const hasPort = (areasByFeature.get('port')?.size ?? 0) > 0;
  for (const area of program.areaOrder) {
    const extPlans = [...ensureAreaExternPlans(area, program).values()];
    const extRules = extPlans.length > 0 ? collectExternDependentRules(area, program, extPlans) : [];
    const extUsesResult =
      extPlans.some(p => p.params.some(pr => typeContainsResult(pr.type)) || typeContainsResult(p.returnType)) ||
      extRules.some(r => r.params.some(pr => typeContainsResult(pr.type)) || typeContainsResult(r.returnType));
    const portPlans = hasPort ? [...ensureAreaPortPlans(area, program).values()] : [];
    const portUsesResult = portPlans.some(p =>
      p.ops.some(op => op.contract.params.some(pr => typeContainsResult(pr.type)) || typeContainsResult(op.contract.returnType)),
    );
    if (extUsesResult || portUsesResult) {
      const dir = resolveAreaDir(area.areaName, baseDir, rawCodegen?.areas);
      roots.add(resolveTsAppRuntimeDir(dir, rtRoots));
    }
  }
  return roots;
}

function emitTsFamilyFeatures(
  program: ProgramEnv,
  features: readonly TsFeature[],
  areasByFeature: ReadonlyMap<TsFeature, ReadonlySet<string>>,
  wirePlans: ReadonlyMap<string, WirePlan>,
  rawCodegen: Readonly<Record<string, unknown>> | undefined,
  defaultOutDir: string,
  skipRuntimeShake: boolean,
  codec: CodecOptions | undefined,
): readonly EmittedFile[] {
  const files: EmittedFile[] = [];
  const emittedPaths = new Set<string>();
  const emittedContentByPath = new Map<string, string>();
  const pushUnique = (file: EmittedFile): void => {
    if (emittedPaths.has(file.path)) {
      throw new Error(`Duplicate emitted file path "${file.path}" in target "ts"`);
    }
    emittedPaths.add(file.path);
    emittedContentByPath.set(file.path, file.content);
    files.push(file);
  };

  for (const feature of features) {
    const featureProgram = scopeProgramAreas(program, areasByFeature.get(feature)!);
    switch (feature) {
      case 'app': {
        const appCodegen = pickDefined(rawCodegen, APP_ONLY_KEYS);
        const ensureCanonResultForRoots =
          rawCodegen?.runtime === 'inline' ? undefined : computeEnsureCanonResultRoots(program, rawCodegen, defaultOutDir, areasByFeature);
        const appOpts: Record<string, unknown> = {
          defaultOutDir,
          skipRuntimeShake,
          wirePlans,
          ...(codec !== undefined ? { codec } : {}),
          ...(Object.keys(appCodegen).length > 0 ? { codegen: appCodegen } : {}),
          ...(ensureCanonResultForRoots !== undefined && ensureCanonResultForRoots.size > 0 ? { ensureCanonResultForRoots } : {}),
        };
        for (const f of tsAppEmitter.emitProgram!(featureProgram, appOpts)) pushUnique(f);
        const neededExternOwners = new Set<string>();
        for (const area of featureProgram.areaOrder) {
          if (isExternalArea(area)) continue;
          neededExternOwners.add(area.areaName);
          for (const deps of getAreaRequiredExterns(area).values()) {
            for (const qual of deps) {
              const owner = qual.split('::')[0];
              if (owner) neededExternOwners.add(owner);
            }
          }
          for (const imp of area.importedCallables.values()) {
            if (imp.kind === 'binds_fn' && imp.isExternFn === true) neededExternOwners.add(imp.area);
          }
        }
        const emitCompanion = (suffix: string, build: (area: ProgramEnv['areaOrder'][number]) => string | null): void => {
          const baseDir = typeof rawCodegen?.out_dir === 'string' ? rawCodegen.out_dir : defaultOutDir;
          for (const area of program.areaOrder) {
            if (isExternalArea(area) && !neededExternOwners.has(area.areaName)) continue;
            if (!isExternalArea(area) && !featureProgram.areas.has(area.areaName)) continue;
            const content = build(area);
            if (content === null) continue;
            const dir = resolveAreaDir(area.areaName, baseDir, rawCodegen?.areas);
            pushUnique({ path: dir.length > 0 ? `${dir}/${area.areaName}${suffix}` : `${area.areaName}${suffix}`, content });
          }
        };
        emitCompanion('.externs.canon.ts', area => {
          const plans = [...ensureAreaExternPlans(area, program).values()];
          if (plans.length === 0) return null;
          return emitTsExternsModule(
            area.areaName,
            plans,
            collectExternDependentRules(area, program, plans),
            buildTsGlueEmitOptions({
              area,
              program,
              rawCodegen,
              codegenCfg: appCodegen,
              defaultOutDir,
              codec,
              emittedPaths,
              emittedContentByPath,
            }),
          );
        });
        break;
      }
      case 'zod': {
        const zodCodegen = pickDefined(rawCodegen, ZOD_SHARED_KEYS);
        if (typeof rawCodegen?.zod_file_suffix === 'string') {
          zodCodegen.file_suffix = rawCodegen.zod_file_suffix;
        }
        const zodOpts: Record<string, unknown> = {
          defaultOutDir,
          wirePlans,
          ...(codec !== undefined ? { codec } : {}),
          ...(Object.keys(zodCodegen).length > 0 ? { codegen: zodCodegen } : {}),
        };
        for (const f of tsZodEmitter.emitProgram!(featureProgram, zodOpts)) pushUnique(f);
        break;
      }
      case 'store': {
        const storeCodegen = pickDefined(rawCodegen, STORE_SHARED_KEYS);
        if (typeof rawCodegen?.store_file_suffix === 'string') {
          storeCodegen.file_suffix = rawCodegen.store_file_suffix;
        }
        const storeOpts: Record<string, unknown> = {
          defaultOutDir,
          ...(Object.keys(storeCodegen).length > 0 ? { codegen: storeCodegen } : {}),
        };
        for (const f of tsStoreEmitter.emitProgram!(featureProgram, storeOpts)) pushUnique(f);
        const baseDir = typeof rawCodegen?.out_dir === 'string' ? rawCodegen.out_dir : defaultOutDir;
        for (const area of program.areaOrder) {
          if (isExternalArea(area)) continue;
          const dir = resolveAreaDir(area.areaName, baseDir, rawCodegen?.areas);
          const extPath = joinDirFile(dir, `${area.areaName}.externs.canon.ts`);
          if (emittedPaths.has(extPath)) continue;
          const plans = [...ensureAreaExternPlans(area, program).values()];
          if (plans.length === 0) continue;
          pushUnique({
            path: extPath,
            content: emitTsExternsModule(
              area.areaName,
              plans,
              collectExternDependentRules(area, program, plans),
              buildTsGlueEmitOptions({ area, program, rawCodegen, defaultOutDir, codec, emittedPaths, emittedContentByPath }),
            ),
          });
        }
        break;
      }
      case 'adapter': {
        const adapterCodegen = pickDefined(rawCodegen, ADAPTER_SHARED_KEYS);
        if (typeof rawCodegen?.adapter_file_suffix === 'string') {
          adapterCodegen.file_suffix = rawCodegen.adapter_file_suffix;
        }
        if (typeof rawCodegen?.adapter_out_dir === 'string') {
          adapterCodegen.out_dir = rawCodegen.adapter_out_dir;
          delete adapterCodegen.areas;
        }
        const adapterOpts: Record<string, unknown> = {
          defaultOutDir,
          ...(codec !== undefined ? { codec } : {}),
          ...(Object.keys(adapterCodegen).length > 0 ? { codegen: adapterCodegen } : {}),
        };
        for (const f of tsAdapterEmitter.emitProgram!(featureProgram, adapterOpts)) pushUnique(f);
        break;
      }
      case 'port': {
        const baseDir = typeof rawCodegen?.out_dir === 'string' ? rawCodegen.out_dir : defaultOutDir;
        const referencedPorts = new Set<string>();
        for (const area of featureProgram.areaOrder) {
          if (isExternalArea(area)) continue;
          for (const c of area.header.clauses) {
            if (c.kind !== 'owns_glue') continue;
            for (const r of c.roles) {
              if (r.kind === 'port' && r.target !== undefined) referencedPorts.add(r.target);
            }
          }
        }
        for (const area of program.areaOrder) {
          const portPlans = [...ensureAreaPortPlans(area, program).values()];
          if (portPlans.length === 0) continue;
          const localNeeded = !isExternalArea(area) && featureProgram.areas.has(area.areaName);
          const extNeeded = isExternalArea(area) && portPlans.some(p => referencedPorts.has(p.name));
          if (!localNeeded && !extNeeded) continue;
          const dir = resolveAreaDir(area.areaName, baseDir, rawCodegen?.areas);
          pushUnique({
            path: joinDirFile(dir, `${area.areaName}.ports.canon.ts`),
            content: emitTsPortsModule(
              area.areaName,
              portPlans,
              buildTsGlueEmitOptions({ area, program, rawCodegen, defaultOutDir, codec, emittedPaths, emittedContentByPath }),
            ),
          });
        }
        break;
      }
      case 'oracle': {
        const oracleOutDir = typeof rawCodegen?.out_dir === 'string' ? rawCodegen.out_dir : defaultOutDir;
        for (const area of featureProgram.areaOrder) {
          if (isExternalArea(area)) continue;
          const dir = resolveAreaDir(area.areaName, oracleOutDir, rawCodegen?.areas);
          for (const f of tsOracleEmitter.emitArea!({ area, program: featureProgram })) {
            pushUnique({ path: dir.length > 0 ? `${dir}/${f.path}` : f.path, content: f.content });
          }
        }
        break;
      }
    }
  }
  return files;
}

/** Compiles the requested feature subset of the unified `ts` target family. */
export function compileTsFamily(
  program: ProgramEnv,
  options?: TsFamilyCompileOptions | Readonly<Record<string, unknown>>,
): readonly EmittedFile[] {
  const opts = (options ?? {}) as Readonly<Record<string, unknown>>;
  const rawCodegen = (
    typeof opts.codegen === 'object' && opts.codegen !== null && !Array.isArray(opts.codegen) ? opts.codegen : undefined
  ) as Readonly<Record<string, unknown>> | undefined;

  const defaultFeatures = normalizeTsFeatures(opts.features ?? rawCodegen?.features);
  const pkgFiles = opts.packageJsonFiles instanceof Map ? opts.packageJsonFiles : undefined;
  const effectiveCodegen =
    rawCodegen !== undefined && (rawCodegen.auto_areas === true || rawCodegen.auto_features === true || rawCodegen.auto_imports === true)
      ? (resolveEffectiveTsCodegenConfig(
          {
            codegen: {
              ts: {
                ...rawCodegen,
                features: defaultFeatures,
                ...(opts.area_features !== undefined ? { area_features: opts.area_features } : {}),
              } as unknown as import('../../core/config-codegen-family.ts').TsFamilyCodegenConfig,
            },
          },
          program,
          pkgFiles,
        ) as unknown as Readonly<Record<string, unknown>> | undefined)
      : rawCodegen;
  const areaOverrides = normalizeTsAreaFeatures(opts.area_features ?? effectiveCodegen?.area_features);
  const codec = opts.codec as CodecOptions | undefined;
  const { areasByFeature, wirePlans } = planTsFamilyAreas(program, defaultFeatures, areaOverrides, codec);
  const features = CANONICAL_TS_FEATURE_ORDER.filter(f => (areasByFeature.get(f)?.size ?? 0) > 0);
  const defaultOutDir = typeof opts.defaultOutDir === 'string' ? opts.defaultOutDir : '';
  const skipRuntimeShake = opts.skipRuntimeShake === true;
  return emitTsFamilyFeatures(program, features, areasByFeature, wirePlans, effectiveCodegen, defaultOutDir, skipRuntimeShake, codec);
}

/** Unified built-in TypeScript target family emitter (`id: 'ts'`, zero legacy aliases). */
export const tsFamilyEmitter: CanonEmitter = {
  id: 'ts',
  aliases: [],
  description: 'Unified TypeScript target family (features: app, zod, store, oracle, adapter)',
  emitProgram: compileTsFamily,
};
