/**
 * Unified Option A `rust` target family compiler (`id: 'rust'`, aliases: `['rs']`).
 *
 * Orchestrates isolated feature emitters (`app`, `serde`, `store`, `oracle`,
 * `adapter`) with Edition 2024 ONLY and strict Option A isolation: pure `app`
 * bytes are byte-identical regardless of companion features or their ordering.
 */

import { resolveEffectiveRustCodegenConfig } from '../../core/codegen-auto.ts';
import type { CodecOptions } from '../../core/config-codec.ts';
import { normalizeFamilyAreaFeatures } from '../../core/config-codegen-family.ts';
import type { CanonEmitter, EmittedFile } from '../../core/emitter.ts';
import { isExternalArea, type ProgramEnv } from '../../core/env.ts';
import { joinDir, scopeProgramAreas } from '../../core/target.ts';
import { buildTargetCapabilities, isTargetFeatureAllowed } from '../../core/ir/operation-inventory.ts';
import { lowerAndValidateExecution } from '../../core/ir/plan-execution.ts';
import type { WirePlan } from '../../core/ir/plan-types.ts';
import { resolveWirePlan } from '../../core/ir/wire-plan/index.ts';
import { getAreaExternPlans } from '../../core/checker/extern-check.ts';
import { ensureAreaPortPlans } from '../../core/checker/port-check.ts';
import { collectExternDependentRules } from '../../core/glue/extern-rule-emit.ts';
import { emitRustExternsModule } from './codegen/glue-externs.ts';
import { emitRustPortsModule } from './codegen/glue-ports.ts';
import { generateRustAdapterProgram } from './adapter-emitter.ts';
import { generateRustAppFiles } from './app-emitter.ts';
import { planRsFeatureEmission } from './canon_rust.rules.canon.ts';
import { rsAreaFileStem, type RustFamilyCodegenConfig, type RustFamilyCompileOptions, type RustFeature } from './codegen/context.ts';
import { generateRustRuntimeFile } from './codegen/runtime-v09.ts';
import { generateRustOracleCode } from './emitter.ts';
import { generateRustSerdeCode } from './serde-emitter.ts';
import { generateRustStoreFiles } from './store-emitter.ts';

export type { RustFeature, RustFamilyCodegenConfig, RustFamilyCompileOptions } from './codegen/context.ts';

const CANONICAL_RUST_FEATURE_ORDER: readonly RustFeature[] = ['app', 'serde', 'store', 'oracle', 'adapter', 'port'];

const RUST_FEATURE_TO_CORE: Readonly<Record<RustFeature, 'feat_app' | 'feat_serde' | 'feat_store' | 'feat_oracle' | 'feat_adapter'>> = {
  app: 'feat_app',
  serde: 'feat_serde',
  store: 'feat_store',
  oracle: 'feat_oracle',
  adapter: 'feat_adapter',
  port: 'feat_app',
};

const APP_ONLY_KEYS: readonly string[] = [
  'out_dir',
  'runtime',
  'split',
  'file_suffix',
  'exports',
  'pub_only',
  'wire_only',
  'areas',
  'imports',
  'int',
  'bigint_types',
  'bigint_areas',
  'enum_strip_prefix',
  'enum_prefixes',
  'unused_pub',
  'unused_pub_ignore_areas',
  'caller_roots',
  'runtime_roots',
];

function pickAppConfig(source: RustFamilyCodegenConfig | Readonly<Record<string, unknown>> | undefined): RustFamilyCodegenConfig {
  const out: Record<string, unknown> = {};
  if (!source) return out as RustFamilyCodegenConfig;
  const rec = source as Readonly<Record<string, unknown>>;
  for (const key of APP_ONLY_KEYS) {
    if (key in rec && rec[key] !== undefined) out[key] = rec[key];
  }
  return out as RustFamilyCodegenConfig;
}

function normalizeRustFeatures(raw: unknown, label = 'Rust target "features"'): readonly RustFeature[] {
  const input = raw === undefined ? (['app'] as const) : raw;
  if (!Array.isArray(input) || input.length === 0) {
    throw new Error(`${label} must be a non-empty array of: ${CANONICAL_RUST_FEATURE_ORDER.join(', ')}`);
  }
  const seen = new Set<RustFeature>();
  for (const item of input) {
    if (
      typeof item !== 'string' ||
      !Object.hasOwn(RUST_FEATURE_TO_CORE, item) ||
      !isTargetFeatureAllowed('fam_rust', RUST_FEATURE_TO_CORE[item as RustFeature])
    ) {
      throw new Error(`Feature "${String(item)}" is not allowed for target "rust" (allowed: ${CANONICAL_RUST_FEATURE_ORDER.join(', ')})`);
    }
    seen.add(item as RustFeature);
  }
  return CANONICAL_RUST_FEATURE_ORDER.filter(f => seen.has(f));
}

const normalizeRustAreaFeatures = (raw: unknown): ReadonlyMap<string, readonly RustFeature[]> =>
  normalizeFamilyAreaFeatures(raw, 'Rust', normalizeRustFeatures);

function resolveOptions(options?: RustFamilyCompileOptions | Readonly<Record<string, unknown>>): {
  readonly codegen: RustFamilyCodegenConfig;
  readonly codec?: CodecOptions;
  readonly features: readonly RustFeature[];
  readonly areaFeatures: ReadonlyMap<string, readonly RustFeature[]>;
  readonly outDir: string;
  readonly skipRuntimeShake: boolean;
} {
  const rec = (options ?? {}) as Readonly<Record<string, unknown>>;
  const nested =
    typeof rec.config === 'object' && rec.config !== null
      ? (rec.config as RustFamilyCodegenConfig)
      : typeof rec.codegen === 'object' && rec.codegen !== null
        ? (rec.codegen as RustFamilyCodegenConfig)
        : undefined;
  const codegen: RustFamilyCodegenConfig = { ...(nested ?? {}), ...(rec.out_dir !== undefined ? { out_dir: String(rec.out_dir) } : {}) };
  const features = normalizeRustFeatures(rec.features ?? codegen.features);
  const areaFeatures = normalizeRustAreaFeatures(rec.area_features ?? codegen.area_features);
  const outDir = codegen.out_dir ?? (typeof rec.defaultOutDir === 'string' ? rec.defaultOutDir : '');
  return {
    codegen,
    codec: rec.codec as CodecOptions | undefined,
    features,
    areaFeatures,
    outDir,
    skipRuntimeShake: rec.skipRuntimeShake === true,
  };
}

/** Compiles the requested feature subset of the unified `rust` target family. */
export function compileRustFamily(
  program: ProgramEnv,
  options?: RustFamilyCompileOptions | Readonly<Record<string, unknown>>,
): readonly EmittedFile[] {
  const rawResolved = resolveOptions(options);
  const effCfg = resolveEffectiveRustCodegenConfig(
    {
      areas: rawResolved.codegen.areas ?? {},
      ...(rawResolved.codegen.features !== undefined ? { features: rawResolved.codegen.features } : {}),
      ...(rawResolved.codegen.area_features !== undefined ? { area_features: rawResolved.codegen.area_features } : {}),
      ...(rawResolved.codegen.auto_areas !== undefined ? { auto_areas: rawResolved.codegen.auto_areas } : {}),
      ...(rawResolved.codegen.auto_features !== undefined ? { auto_features: rawResolved.codegen.auto_features } : {}),
    },
    program,
  );
  const resolved =
    effCfg !== undefined && (rawResolved.codegen.auto_areas === true || rawResolved.codegen.auto_features === true)
      ? {
          ...rawResolved,
          codegen: {
            ...rawResolved.codegen,
            areas: effCfg.areas,
            ...(effCfg.area_features !== undefined ? { area_features: effCfg.area_features } : {}),
          },
          areaFeatures: effCfg.area_features !== undefined ? normalizeRustAreaFeatures(effCfg.area_features) : rawResolved.areaFeatures,
        }
      : rawResolved;
  const files: EmittedFile[] = [];
  const emittedPaths = new Set<string>();
  const pushUnique = (file: EmittedFile): void => {
    if (emittedPaths.has(file.path)) {
      throw new Error(`Duplicate emitted file path "${file.path}" in target "rust"`);
    }
    emittedPaths.add(file.path);
    files.push(file);
  };

  const areasByFeature = new Map<RustFeature, (typeof program.areaOrder)[number][]>();
  const wirePlans = new Map<string, WirePlan>();
  const localAreas = program.areaOrder.filter(a => !isExternalArea(a));
  for (const area of localAreas) {
    const afs = resolved.areaFeatures.get(area.areaName) ?? resolved.features;
    const caps = buildTargetCapabilities(
      'fam_rust',
      afs.map(f => RUST_FEATURE_TO_CORE[f]),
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
    if (afs.includes('app') || afs.includes('serde')) {
      const wirePlan = resolveWirePlan(area, program, resolved.codec, 'rust');
      const wireErrors = wirePlan.diagnostics ?? [];
      if (wireErrors.length > 0) {
        throw new Error(wireErrors.map(d => `${d.code}: ${d.message}`).join('; '));
      }
      wirePlans.set(area.areaName, wirePlan);
    }
    for (const f of afs) {
      let list = areasByFeature.get(f);
      if (!list) {
        list = [];
        areasByFeature.set(f, list);
      }
      list.push(area);
    }
  }

  const plan = planRsFeatureEmission(
    (areasByFeature.get('app')?.length ?? 0) > 0,
    (areasByFeature.get('serde')?.length ?? 0) > 0,
    (areasByFeature.get('store')?.length ?? 0) > 0,
    (areasByFeature.get('oracle')?.length ?? 0) > 0,
    (areasByFeature.get('adapter')?.length ?? 0) > 0,
  );

  const allRuntimeHelpers = new Set<string>();
  const isInlineRuntime = resolved.codegen.runtime === 'inline';

  if (plan.emit_app) {
    // Strict Option A isolation: pure `app` sees ONLY app config + codec.
    const appCfg = pickAppConfig(resolved.codegen);
    for (const area of areasByFeature.get('app')!) {
      const out = generateRustAppFiles({
        area,
        program,
        codec: resolved.codec,
        config: appCfg,
        outDir: resolved.outDir,
        skipRuntimeShake: resolved.skipRuntimeShake,
        wirePlan: wirePlans.get(area.areaName),
      });
      for (const h of out.usedRuntimeHelpers) allRuntimeHelpers.add(h);
      for (const f of out.files) pushUnique(f);
    }
  }

  if (plan.emit_serde) {
    const suffix = resolved.codegen.serde_file_suffix ?? '.serde.canon.rs';
    for (const area of areasByFeature.get('serde')!) {
      const dir = resolved.codegen.areas?.[area.areaName] ?? resolved.outDir;
      const stem = rsAreaFileStem(area.areaName);
      pushUnique({
        path: joinDir(dir, `${stem}${suffix}`),
        content: generateRustSerdeCode({
          area,
          program,
          codec: resolved.codec,
          config: resolved.codegen,
          outDir: dir,
          wirePlan: wirePlans.get(area.areaName),
        }),
      });
    }
  }

  if (plan.emit_store) {
    const storeAreas = new Set(areasByFeature.get('store')!.map(a => a.areaName));
    const storeProgram = scopeProgramAreas(program, storeAreas);
    const storeCfg: Record<string, unknown> = {
      ...(resolved.outDir ? { out_dir: resolved.outDir } : {}),
      ...(resolved.codegen.areas !== undefined ? { areas: resolved.codegen.areas } : {}),
      ...(resolved.codegen.pub_only !== undefined ? { pub_only: resolved.codegen.pub_only } : {}),
      ...(resolved.codegen.store_file_suffix !== undefined ? { file_suffix: resolved.codegen.store_file_suffix } : {}),
      ...(resolved.codegen.int !== undefined ? { int: resolved.codegen.int } : {}),
    };
    for (const f of generateRustStoreFiles(storeProgram, { codegen: storeCfg, defaultOutDir: resolved.outDir })) {
      pushUnique(f);
    }
  }

  if (plan.emit_oracle) {
    const oracleSuffix = resolved.codegen.oracle_file_suffix ?? '.oracle.canon.rs';
    for (const area of areasByFeature.get('oracle')!) {
      const dir = resolved.codegen.areas?.[area.areaName] ?? resolved.outDir;
      const stem = rsAreaFileStem(area.areaName);
      pushUnique({
        path: joinDir(dir, `${stem}${oracleSuffix}`),
        content: generateRustOracleCode(area, program, { out_dir: dir, file_suffix: oracleSuffix, areas: resolved.codegen.areas }),
      });
    }
  }

  if (plan.emit_adapter) {
    const adapterAreas = new Set(areasByFeature.get('adapter')!.map(a => a.areaName));
    const adapterProgram =
      adapterAreas.size === program.areaOrder.length
        ? program
        : { ...program, areaOrder: program.areaOrder.filter(a => adapterAreas.has(a.areaName)) };
    const adapterOutDir = resolved.codegen.adapter_out_dir ?? resolved.outDir;
    const adapterCfg: Record<string, unknown> = {
      ...(adapterOutDir ? { out_dir: adapterOutDir } : {}),
      ...(resolved.codegen.areas !== undefined ? { areas: resolved.codegen.areas } : {}),
      ...(resolved.codegen.pub_only !== undefined ? { pub_only: resolved.codegen.pub_only } : {}),
      ...(resolved.codegen.adapter_file_suffix !== undefined ? { file_suffix: resolved.codegen.adapter_file_suffix } : {}),
    };
    for (const f of generateRustAdapterProgram(adapterProgram, { codegen: adapterCfg, defaultOutDir: adapterOutDir })) {
      pushUnique(f);
    }
  }

  if (!isInlineRuntime && plan.emit_runtime) {
    const skipShake = resolved.skipRuntimeShake || plan.emit_store || plan.emit_serde || plan.emit_oracle || plan.emit_adapter;
    pushUnique({ path: joinDir(resolved.outDir, '_runtime.canon.rs'), content: generateRustRuntimeFile(allRuntimeHelpers, skipShake) });
  }

  for (const area of areasByFeature.get('app') ?? []) {
    if (isExternalArea(area)) continue;
    const plans = [...getAreaExternPlans(area).values()];
    if (plans.length === 0) continue;
    const dir = resolved.codegen.areas?.[area.areaName] ?? resolved.outDir;
    const stem = rsAreaFileStem(area.areaName);
    pushUnique({
      path: joinDir(dir, `${stem}.externs.canon.rs`),
      content: emitRustExternsModule(area.areaName, plans, collectExternDependentRules(area, program, plans), { area, program }),
    });
  }

  const portAreas = areasByFeature.get('port');
  if (portAreas !== undefined && portAreas.length > 0) {
    for (const area of program.areaOrder) {
      if (isExternalArea(area) || !portAreas.some(a => a.areaName === area.areaName)) continue;
      const portPlans = [...ensureAreaPortPlans(area, program).values()];
      if (portPlans.length === 0) continue;
      const dir = resolved.codegen.areas?.[area.areaName] ?? resolved.outDir;
      const stem = rsAreaFileStem(area.areaName);
      pushUnique({
        path: joinDir(dir, `${stem}.ports.canon.rs`),
        content: emitRustPortsModule(area.areaName, portPlans, { area, program }),
      });
    }
  }

  return files;
}

/** Unified `rust` family `CanonEmitter` (`id: 'rust'`, aliases: `['rs']`). */
export const rustFamilyEmitter: CanonEmitter = {
  id: 'rust',
  aliases: ['rs'],
  description: 'Unified Rust Edition 2024 target family (app, serde, store, oracle, adapter)',
  emitProgram(program: ProgramEnv, options?: Readonly<Record<string, unknown>>): readonly EmittedFile[] {
    return compileRustFamily(program, options);
  },
};
