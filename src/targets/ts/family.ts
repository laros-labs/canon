/**
 * Unified TypeScript target family compiler (`id: 'ts'`, zero legacy aliases).
 *
 * Orchestrates isolated feature emitters (`app`, `zod`, `store`, `oracle`,
 * `adapter`) validated against Core's `isTargetFeatureAllowed('fam_ts', ...)`.
 * Pure `app` output is emitted in complete isolation from `zod`, `store`,
 * `oracle`, and `adapter` configuration so feature combinations always produce
 * byte-identical pure `app` files regardless of order.
 */

import type { TargetFeature } from '../../core/canon_core.types.canon.ts';
import type { CodecOptions } from '../../core/config-codec.ts';
import type { CanonEmitter, EmittedFile } from '../../core/emitter.ts';
import type { ProgramEnv } from '../../core/env.ts';
import { isTargetFeatureAllowed } from '../../core/ir/operation-inventory.ts';
import { lowerAndValidateExecution } from '../../core/ir/plan-execution.ts';
import { buildTargetCapabilities } from '../../core/ir/operation-inventory.ts';
import { tsAdapterEmitter } from './adapter-emitter.ts';
import { tsAppEmitter } from './app-emitter.ts';
import { tsOracleEmitter } from './emitter.ts';
import { tsStoreEmitter } from './store-emitter.ts';
import { tsZodEmitter } from './zod-emitter.ts';

export type TsFeature = 'app' | 'zod' | 'store' | 'oracle' | 'adapter';

const CANONICAL_TS_FEATURE_ORDER: readonly TsFeature[] = ['app', 'zod', 'store', 'oracle', 'adapter'];

const TS_FEATURE_TO_CORE: Readonly<Record<TsFeature, TargetFeature>> = {
  app: 'feat_app',
  zod: 'feat_zod',
  store: 'feat_store',
  oracle: 'feat_oracle',
  adapter: 'feat_adapter',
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
  'int',
  'bigint_types',
  'bigint_areas',
  'enum_strip_prefix',
  'enum_prefixes',
  'decimal_runtime',
  'pub_only',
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

export interface TsFamilyCompileOptions {
  readonly features?: readonly TsFeature[];
  readonly codec?: CodecOptions;
  readonly defaultOutDir?: string;
  readonly skipRuntimeShake?: boolean;
  readonly codegen?: Readonly<Record<string, unknown>>;
}

function pickDefined(
  source: Readonly<Record<string, unknown>> | undefined,
  keys: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (source === undefined) return out;
  for (const key of keys) {
    if (key in source && source[key] !== undefined) out[key] = source[key];
  }
  return out;
}

function normalizeTsFeatures(raw: unknown): readonly TsFeature[] {
  if (raw === undefined) return ['oracle'];
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error('TypeScript target "features" must be a non-empty array of: app, zod, store, oracle, adapter');
  }
  const seen = new Set<TsFeature>();
  for (const item of raw) {
    if (typeof item !== 'string' || !Object.hasOwn(TS_FEATURE_TO_CORE, item)) {
      throw new Error(`Unsupported feature "${String(item)}" for target "ts" (allowed: app, zod, store, oracle, adapter)`);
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

function resolveAreaDir(areaName: string, defaultOutDir: string, areas: unknown): string {
  if (typeof areas === 'object' && areas !== null && !Array.isArray(areas)) {
    const map = areas as Record<string, unknown>;
    const areaDir = Object.hasOwn(map, areaName) ? map[areaName] : undefined;
    if (typeof areaDir === 'string') return areaDir.replace(/\\/g, '/').replace(/\/+$/g, '');
  }
  return defaultOutDir.replace(/\\/g, '/').replace(/\/+$/g, '');
}

/** Compiles the requested feature subset of the unified `ts` target family. */
export function compileTsFamily(
  program: ProgramEnv,
  options?: TsFamilyCompileOptions | Readonly<Record<string, unknown>>,
): readonly EmittedFile[] {
  const opts = (options ?? {}) as Readonly<Record<string, unknown>>;
  const rawCodegen = (
    typeof opts.codegen === 'object' && opts.codegen !== null && !Array.isArray(opts.codegen)
      ? opts.codegen
      : undefined
  ) as Readonly<Record<string, unknown>> | undefined;

  const features = normalizeTsFeatures(opts.features ?? rawCodegen?.features);
  const caps = buildTargetCapabilities('fam_ts', features.map(f => TS_FEATURE_TO_CORE[f]));
  for (const area of program.areaOrder) {
    const { validation } = lowerAndValidateExecution(area, program, caps);
    if (validation.diagnostics.some(d => d.code === 'PLAN_UNSUPPORTED_OP' || d.code === 'PLAN_GHOST_LEAK' || d.code === 'PLAN_MISSING_BINDING')) {
      throw new Error(validation.diagnostics.map(d => `${d.code}: ${d.message}`).join('; '));
    }
  }
  const codec = opts.codec;
  const defaultOutDir = typeof opts.defaultOutDir === 'string' ? opts.defaultOutDir : '';
  const skipRuntimeShake = opts.skipRuntimeShake === true;

  const files: EmittedFile[] = [];
  const emittedPaths = new Set<string>();
  const pushUnique = (file: EmittedFile): void => {
    if (emittedPaths.has(file.path)) {
      throw new Error(`Duplicate emitted file path "${file.path}" in target "ts"`);
    }
    emittedPaths.add(file.path);
    files.push(file);
  };

  for (const feature of features) {
    switch (feature) {
      case 'app': {
        const appCodegen = pickDefined(rawCodegen, APP_ONLY_KEYS);
        const appOpts: Record<string, unknown> = {
          defaultOutDir,
          skipRuntimeShake,
          ...(codec !== undefined ? { codec } : {}),
          ...(Object.keys(appCodegen).length > 0 ? { codegen: appCodegen } : {}),
        };
        for (const f of tsAppEmitter.emitProgram!(program, appOpts)) pushUnique(f);
        break;
      }
      case 'zod': {
        const zodCodegen = pickDefined(rawCodegen, ZOD_SHARED_KEYS);
        if (typeof rawCodegen?.zod_file_suffix === 'string') {
          zodCodegen.file_suffix = rawCodegen.zod_file_suffix;
        }
        const zodOpts: Record<string, unknown> = {
          defaultOutDir,
          ...(codec !== undefined ? { codec } : {}),
          ...(Object.keys(zodCodegen).length > 0 ? { codegen: zodCodegen } : {}),
        };
        for (const f of tsZodEmitter.emitProgram!(program, zodOpts)) pushUnique(f);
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
        for (const f of tsStoreEmitter.emitProgram!(program, storeOpts)) pushUnique(f);
        break;
      }
      case 'adapter': {
        const adapterCodegen = pickDefined(rawCodegen, STORE_SHARED_KEYS);
        if (typeof rawCodegen?.adapter_file_suffix === 'string') {
          adapterCodegen.file_suffix = rawCodegen.adapter_file_suffix;
        }
        const adapterOpts: Record<string, unknown> = {
          defaultOutDir,
          ...(codec !== undefined ? { codec } : {}),
          ...(Object.keys(adapterCodegen).length > 0 ? { codegen: adapterCodegen } : {}),
        };
        for (const f of tsAdapterEmitter.emitProgram!(program, adapterOpts)) pushUnique(f);
        break;
      }
      case 'oracle': {
        const oracleOutDir = typeof rawCodegen?.out_dir === 'string' ? rawCodegen.out_dir : defaultOutDir;
        for (const area of program.areaOrder) {
          const dir = resolveAreaDir(area.areaName, oracleOutDir, rawCodegen?.areas);
          for (const f of tsOracleEmitter.emitArea!({ area, program })) {
            pushUnique({ path: dir.length > 0 ? `${dir}/${f.path}` : f.path, content: f.content });
          }
        }
        break;
      }
    }
  }

  return files;
}

/** Unified built-in TypeScript target family emitter (`id: 'ts'`, zero legacy aliases). */
export const tsFamilyEmitter: CanonEmitter = {
  id: 'ts',
  aliases: [],
  description: 'Unified TypeScript target family (features: app, zod, store, oracle, adapter)',
  emitProgram: compileTsFamily,
};
