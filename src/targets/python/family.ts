/**
 * Unified Option A `python` family compiler and `CanonEmitter`.
 *
 * Emits any valid subset of `['app', 'pydantic', 'store', 'oracle', 'adapter']`
 * with deterministic ordering, Core capability validation, and strict isolation
 * so pure `app` contracts are byte-identical regardless of companion features.
 */

import { resolveEffectivePythonCodegenConfig } from '../../core/codegen-auto.ts';
import type { CodecOptions } from '../../core/config-codec.ts';
import type { CanonEmitter, EmittedFile } from '../../core/emitter.ts';
import { joinDir, scopeProgramAreas } from '../../core/target.ts';
import { isExternalArea, type ProgramEnv } from '../../core/env.ts';
import { buildTargetCapabilities, isTargetFeatureAllowed } from '../../core/ir/operation-inventory.ts';
import { lowerAndValidateExecution } from '../../core/ir/plan-execution.ts';
import type { TargetFeature } from '../../core/ir/plan-types.ts';
import { resolveWirePlan } from '../../core/ir/wire-plan/index.ts';
import { ensureAreaExternPlans } from '../../core/checker/extern-check.ts';
import { ensureAreaPortPlans } from '../../core/checker/port-check.ts';
import { collectExternDependentRules } from '../../core/glue/extern-rule-emit.ts';
import { emitPythonExternsModule } from './codegen/glue-externs.ts';
import { emitPythonPortsModule } from './codegen/glue-ports.ts';
import { generatePythonAdapterProgram } from './adapter-emitter.ts';
import { generatePythonAppCode } from './app-emitter.ts';
import { pyModuleName } from './codegen/context.ts';
import { generatePythonOracleCode } from './emitter.ts';
import { pythonPydanticEmitter } from './pydantic-emitter.ts';
import { generatePythonStoreFiles } from './store-emitter.ts';

export type PyFeature = 'app' | 'pydantic' | 'store' | 'oracle' | 'adapter' | 'port';

export interface PyFamilyCompileOptions {
  readonly features?: readonly PyFeature[];
  readonly area_features?: Readonly<Record<string, readonly PyFeature[]>>;
  readonly out_dir?: string;
  readonly areas?: Readonly<Record<string, string>>;
  readonly auto_areas?: boolean;
  readonly auto_features?: boolean;
  readonly codec?: unknown;
  readonly pub_only?: boolean;
  readonly wire_only?: boolean;
  readonly imports?: Readonly<Record<string, string>>;
  readonly pydantic_file_suffix?: string;
  readonly store_file_suffix?: string;
  readonly adapter_file_suffix?: string;
  readonly adapter_out_dir?: string;
  readonly json_schema_ids?: boolean;
  readonly one_of?: boolean;
  readonly enum_strip_prefix?: boolean;
  readonly enum_prefixes?: Readonly<Record<string, string>>;
  readonly wire_uuid?: 'str' | 'native';
  readonly int?: 'bigint' | 'number';
  readonly defaultOutDir?: string;
}

const CANONICAL_PY_FEATURE_ORDER: readonly PyFeature[] = ['oracle', 'app', 'pydantic', 'store', 'adapter', 'port'];

const PY_FEATURE_TO_CORE: Readonly<Record<string, TargetFeature>> = {
  app: 'feat_app',
  pydantic: 'feat_pydantic',
  store: 'feat_store',
  oracle: 'feat_oracle',
  adapter: 'feat_adapter',
  port: 'feat_app',
};

const FOREIGN_FEATURE_TO_CORE: Readonly<Record<string, TargetFeature>> = { zod: 'feat_zod' };

function normalizePyFeatures(raw?: readonly PyFeature[], label = 'target "python"'): readonly PyFeature[] {
  const input = raw === undefined ? (['oracle'] as const) : raw;
  if (!Array.isArray(input) || input.length === 0) {
    throw new Error(`Expected non-empty feature list for ${label}. Valid features: ${CANONICAL_PY_FEATURE_ORDER.join(', ')}.`);
  }
  const seen = new Set<PyFeature>();
  for (const feat of input) {
    const coreFeat = PY_FEATURE_TO_CORE[feat] ?? FOREIGN_FEATURE_TO_CORE[feat];
    if (coreFeat === undefined || !isTargetFeatureAllowed('fam_python', coreFeat)) {
      throw new Error(`Feature "${String(feat)}" is not allowed for ${label}. Valid features: ${CANONICAL_PY_FEATURE_ORDER.join(', ')}.`);
    }
    seen.add(feat as PyFeature);
  }
  return CANONICAL_PY_FEATURE_ORDER.filter(f => seen.has(f));
}

function normalizePyAreaFeatures(raw: unknown): ReadonlyMap<string, readonly PyFeature[]> {
  const out = new Map<string, readonly PyFeature[]>();
  if (raw === undefined) return out;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('Python target "area_features" must be a table mapping area names to feature arrays.');
  }
  for (const [areaName, list] of Object.entries(raw as Record<string, unknown>)) {
    if (list === undefined) continue;
    out.set(areaName, normalizePyFeatures(list as readonly PyFeature[], `target "python" area_features.${areaName}`));
  }
  return out;
}

function readFamilyOptions(options?: PyFamilyCompileOptions | Readonly<Record<string, unknown>>): PyFamilyCompileOptions {
  if (options === undefined) return {};
  const rec = options as Readonly<Record<string, unknown>>;
  const nested = rec.codegen;
  if (nested !== undefined && typeof nested === 'object' && nested !== null) {
    const nestedOpts = nested as PyFamilyCompileOptions;
    return {
      ...nestedOpts,
      ...(rec.features !== undefined ? { features: rec.features as readonly PyFeature[] } : {}),
      ...(rec.area_features !== undefined ? { area_features: rec.area_features as Readonly<Record<string, readonly PyFeature[]>> } : {}),
      ...(rec.codec !== undefined ? { codec: rec.codec } : {}),
      ...(typeof rec.defaultOutDir === 'string' ? { defaultOutDir: rec.defaultOutDir } : {}),
    };
  }
  return options as PyFamilyCompileOptions;
}

function collectPyFeatureAreas(program: ProgramEnv, opts: PyFamilyCompileOptions): ReadonlyMap<PyFeature, Set<string>> {
  const defaultFeatures = normalizePyFeatures(opts.features);
  const areaOverrides = normalizePyAreaFeatures(opts.area_features);
  const areasByFeature = new Map<PyFeature, Set<string>>();
  for (const area of program.areaOrder) {
    if (isExternalArea(area)) continue;
    const areaFeatures = areaOverrides.get(area.areaName) ?? defaultFeatures;
    const caps = buildTargetCapabilities(
      'fam_python',
      areaFeatures.map(f => PY_FEATURE_TO_CORE[f]!),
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
    if (areaFeatures.includes('app') || areaFeatures.includes('pydantic')) {
      const wirePlan = resolveWirePlan(area, program, opts.codec as CodecOptions | undefined, 'python');
      const wireErrors = wirePlan.diagnostics ?? [];
      if (wireErrors.length > 0) {
        throw new Error(wireErrors.map(d => `${d.code}: ${d.message}`).join('; '));
      }
    }
    for (const f of areaFeatures) {
      let set = areasByFeature.get(f);
      if (set === undefined) {
        set = new Set<string>();
        areasByFeature.set(f, set);
      }
      set.add(area.areaName);
    }
  }
  return areasByFeature;
}

function emitPythonFamilyFeatures(
  program: ProgramEnv,
  opts: PyFamilyCompileOptions,
  features: readonly PyFeature[],
  areasByFeature: ReadonlyMap<PyFeature, Set<string>>,
  defaultDir: string,
): readonly EmittedFile[] {
  const files: EmittedFile[] = [];
  for (const feature of features) {
    const featureProgram = scopeProgramAreas(program, areasByFeature.get(feature)!);
    switch (feature) {
      case 'oracle': {
        for (const area of featureProgram.areaOrder) {
          if (isExternalArea(area)) continue;
          const dir = opts.areas?.[area.areaName] ?? defaultDir;
          files.push({ path: joinDir(dir, `${pyModuleName(area.areaName)}.py`), content: generatePythonOracleCode(area, featureProgram) });
        }
        break;
      }
      case 'app': {
        // Pure stdlib app contracts depend only on codec + external dep import config; never leak companion feature flags.
        const appOpts: Record<string, unknown> = {};
        if (opts.codec !== undefined) appOpts.codec = opts.codec;
        if (opts.imports !== undefined) appOpts.codegen = { imports: opts.imports };
        const passedAppOpts = Object.keys(appOpts).length > 0 ? appOpts : undefined;
        for (const area of featureProgram.areaOrder) {
          if (isExternalArea(area)) continue;
          const dir = opts.areas?.[area.areaName] ?? defaultDir;
          files.push({
            path: joinDir(dir, pyModuleName(area.areaName).replace(/_oracle_gen$/, '_contract.py')),
            content: generatePythonAppCode({
              area,
              program: featureProgram,
              ...(passedAppOpts !== undefined ? { options: passedAppOpts } : {}),
            }),
          });
        }
        break;
      }
      case 'pydantic': {
        const pydanticCfg: Record<string, unknown> = {
          ...(opts.out_dir !== undefined ? { out_dir: opts.out_dir } : {}),
          ...(opts.areas !== undefined ? { areas: opts.areas } : {}),
          ...(opts.pub_only !== undefined ? { pub_only: opts.pub_only } : {}),
          ...(opts.wire_only !== undefined ? { wire_only: opts.wire_only } : {}),
          ...(opts.imports !== undefined ? { imports: opts.imports } : {}),
          ...(opts.pydantic_file_suffix !== undefined ? { file_suffix: opts.pydantic_file_suffix } : {}),
          ...(opts.json_schema_ids !== undefined ? { json_schema_ids: opts.json_schema_ids } : {}),
          ...(opts.one_of !== undefined ? { one_of: opts.one_of } : {}),
          ...(opts.enum_strip_prefix !== undefined ? { enum_strip_prefix: opts.enum_strip_prefix } : {}),
          ...(opts.enum_prefixes !== undefined ? { enum_prefixes: opts.enum_prefixes } : {}),
          ...(opts.wire_uuid !== undefined ? { wire_uuid: opts.wire_uuid } : {}),
        };
        const pydanticOpts: Record<string, unknown> = {
          codegen: pydanticCfg,
          ...(opts.codec !== undefined ? { codec: opts.codec } : {}),
          ...(opts.defaultOutDir !== undefined ? { defaultOutDir: opts.defaultOutDir } : {}),
        };
        files.push(...(pythonPydanticEmitter.emitProgram?.(featureProgram, pydanticOpts) ?? []));
        break;
      }
      case 'store': {
        const storeCfg: Record<string, unknown> = {
          ...(opts.out_dir !== undefined ? { out_dir: opts.out_dir } : {}),
          ...(opts.areas !== undefined ? { areas: opts.areas } : {}),
          ...(opts.pub_only !== undefined ? { pub_only: opts.pub_only } : {}),
          ...(opts.store_file_suffix !== undefined ? { file_suffix: opts.store_file_suffix } : {}),
          ...(opts.int !== undefined ? { int: opts.int } : {}),
        };
        const storeOpts: Record<string, unknown> = {
          codegen: storeCfg,
          ...(opts.defaultOutDir !== undefined ? { defaultOutDir: opts.defaultOutDir } : {}),
        };
        files.push(...generatePythonStoreFiles(featureProgram, storeOpts));
        break;
      }
      case 'adapter': {
        const adapterOutDir = opts.adapter_out_dir ?? opts.out_dir;
        const adapterCfg: Record<string, unknown> = {
          ...(adapterOutDir !== undefined ? { out_dir: adapterOutDir } : {}),
          ...(opts.areas !== undefined ? { areas: opts.areas } : {}),
          ...(opts.pub_only !== undefined ? { pub_only: opts.pub_only } : {}),
          ...(opts.adapter_file_suffix !== undefined ? { file_suffix: opts.adapter_file_suffix } : {}),
        };
        const adapterOpts: Record<string, unknown> = {
          codegen: adapterCfg,
          ...(opts.defaultOutDir !== undefined ? { defaultOutDir: opts.defaultOutDir } : {}),
        };
        files.push(...generatePythonAdapterProgram(featureProgram, adapterOpts));
        break;
      }
      case 'port': {
        emitPyCompanion(featureProgram.areaOrder, opts, defaultDir, files, '_ports_canon.py', area => {
          const portPlans = [...ensureAreaPortPlans(area, program).values()];
          return portPlans.length === 0 ? null : emitPythonPortsModule(area.areaName, portPlans, { area, program });
        });
        break;
      }
    }
  }
  const appAreas = areasByFeature.get('app');
  const storeAreas = areasByFeature.get('store');
  if ((appAreas !== undefined && appAreas.size > 0) || (storeAreas !== undefined && storeAreas.size > 0)) {
    const extAreas =
      storeAreas !== undefined && storeAreas.size > 0
        ? program.areaOrder
        : program.areaOrder.filter(a => appAreas?.has(a.areaName) ?? false);
    emitPyCompanion(extAreas, opts, defaultDir, files, '_externs_canon.py', area => {
      const plans = [...ensureAreaExternPlans(area, program).values()];
      return plans.length === 0
        ? null
        : emitPythonExternsModule(area.areaName, plans, collectExternDependentRules(area, program, plans), {
            area,
            program,
            ...(opts.codec !== undefined ? { codec: opts.codec as CodecOptions } : {}),
          });
    });
  }
  return files;
}

function emitPyCompanion(
  areas: readonly ProgramEnv['areaOrder'][number][],
  opts: PyFamilyCompileOptions,
  defaultDir: string,
  files: EmittedFile[],
  suffix: string,
  build: (area: ProgramEnv['areaOrder'][number]) => string | null,
): void {
  for (const area of areas) {
    if (isExternalArea(area)) continue;
    const content = build(area);
    if (content === null) continue;
    const dir = opts.areas?.[area.areaName] ?? opts.out_dir ?? defaultDir;
    const baseMod = pyModuleName(area.areaName).replace(/_oracle_gen$/, '');
    files.push({ path: joinDir(dir, `${baseMod}${suffix}`), content });
  }
}

/** Compiles the requested Python family features for `program` deterministically. */
export function compilePythonFamily(
  program: ProgramEnv,
  options?: PyFamilyCompileOptions | Readonly<Record<string, unknown>>,
): readonly EmittedFile[] {
  const rawOpts = readFamilyOptions(options);
  const resolved = resolveEffectivePythonCodegenConfig(
    {
      areas: rawOpts.areas ?? {},
      ...(rawOpts.features !== undefined ? { features: rawOpts.features } : {}),
      ...(rawOpts.area_features !== undefined ? { area_features: rawOpts.area_features } : {}),
      ...(rawOpts.auto_areas !== undefined ? { auto_areas: rawOpts.auto_areas } : {}),
      ...(rawOpts.auto_features !== undefined ? { auto_features: rawOpts.auto_features } : {}),
    },
    program,
  );
  const opts: PyFamilyCompileOptions =
    resolved !== undefined
      ? { ...rawOpts, areas: resolved.areas, ...(resolved.area_features !== undefined ? { area_features: resolved.area_features } : {}) }
      : rawOpts;
  const areasByFeature = collectPyFeatureAreas(program, opts);
  const features = CANONICAL_PY_FEATURE_ORDER.filter(f => (areasByFeature.get(f)?.size ?? 0) > 0);
  return emitPythonFamilyFeatures(program, opts, features, areasByFeature, opts.out_dir ?? opts.defaultOutDir ?? '');
}

/** Unified Option A Canon emitter for the `python` target family (zero legacy aliases). */
export const pythonFamilyEmitter: CanonEmitter = {
  id: 'python',
  aliases: [],
  description: 'Python 3.12+ family compiler (oracle, app, pydantic, store, adapter)',
  emitProgram: compilePythonFamily,
};
