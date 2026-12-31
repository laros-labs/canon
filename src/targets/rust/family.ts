/**
 * Unified Canon 1.0 `rust` target family compiler (`id: 'rust'`, aliases: `['rs']`).
 *
 * Orchestrates isolated feature emitters (`app`, `validator`, `store`, `port`,
 * `oracle`, `adapter`) with Edition 2024 ONLY and strict isolation: pure `app`
 * bytes are byte-identical regardless of companion features or their ordering.
 * Automatically emits `<stem>.workflows.canon.rs` under `app` when an area
 * declares `workflow` blocks.
 */

import {
  buildEmitterProgramBundle,
  buildTargetCapabilities,
  collectExternDependentRules,
  ensureAreaExternPlans,
  ensureAreaPortPlans,
  getOrLowerArea,
  isExternalArea,
  isTargetFeatureAllowed,
  joinDir,
  lowerAndValidateExecution,
  normalizeFamilyAreaFeatures,
  resolveEffectiveRustCodegenConfig,
  resolveEmitterLockKey,
  resolveWirePlan,
  scopeProgramAreas,
  type CanonConfig,
  type CanonEmitter,
  type CodecOptions,
  type EmitProgramInput,
  type EmittedFile,
  type EmitterOptionResolution,
  type EmitterProgramBundle,
  type EmitterResolveContext,
  type ProgramEnv,
  type WirePlan,
} from '../../core/emitter-sdk.ts';
import { generateRustAdapterProgram } from './adapter-emitter.ts';
import { generateRustAppFiles } from './app-emitter.ts';
import { planRsFeatureEmission } from './canon_rust.rules.canon.ts';
import { rsAreaFileStem, type RustFamilyCodegenConfig, type RustFamilyCompileOptions, type RustFeature } from './codegen/context.ts';
import { emitRustExternsModule } from './codegen/glue-externs.ts';
import { emitRustPortsModule } from './codegen/glue-ports.ts';
import { generateRustRuntimeFile } from './codegen/runtime-v09.ts';
import { generateRustWorkflowModule } from './codegen/workflow-emit.ts';
import { generateRustOracleCode } from './emitter.ts';
import { generateRustSerdeCode } from './serde-emitter.ts';
import { generateRustStoreFiles } from './store-emitter.ts';

export type { RustFeature, RustFamilyCodegenConfig, RustFamilyCompileOptions } from './codegen/context.ts';

const CANONICAL_RUST_FEATURE_ORDER: readonly RustFeature[] = ['app', 'validator', 'store', 'port', 'oracle', 'adapter'];

const RUST_FEATURE_TO_CORE: Readonly<Record<RustFeature, 'feat_app' | 'feat_validator' | 'feat_store' | 'feat_port' | 'feat_oracle' | 'feat_adapter'>> = {
  app: 'feat_app',
  validator: 'feat_validator',
  store: 'feat_store',
  port: 'feat_port',
  oracle: 'feat_oracle',
  adapter: 'feat_adapter',
};

const APP_ONLY_KEYS: readonly string[] = [
  'out_dir',
  'runtime',
  'split',
  'file_suffix',
  'exports',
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

function resolveRustCompileOptions(options?: RustFamilyCompileOptions | Readonly<Record<string, unknown>>): {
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

function collectRustOutputDirs(options: RustFamilyCompileOptions, program?: ProgramEnv): readonly string[] {
  const cfg = options.config ?? (options.codegen as RustFamilyCodegenConfig | undefined);
  const dirs = new Set<string>();
  const baseOut = options.out_dir ?? cfg?.out_dir ?? options.defaultOutDir;
  if (baseOut !== undefined && baseOut.length > 0) dirs.add(baseOut);
  if (cfg?.adapter_out_dir !== undefined && cfg.adapter_out_dir.length > 0) dirs.add(cfg.adapter_out_dir);
  for (const d of Object.values(cfg?.areas ?? {})) {
    if (d.length > 0) dirs.add(d);
  }
  if (program !== undefined && cfg?.auto_areas === true) {
    const eff = resolveEffectiveRustCodegenConfig(
      {
        areas: cfg.areas ?? {},
        ...(cfg.features !== undefined ? { features: cfg.features } : {}),
        ...(cfg.area_features !== undefined ? { area_features: cfg.area_features } : {}),
        auto_areas: true,
        ...(cfg.auto_features !== undefined ? { auto_features: cfg.auto_features } : {}),
      },
      program,
    );
    for (const d of Object.values(eff?.areas ?? {})) {
      if (d.length > 0) dirs.add(d);
    }
  }
  return [...dirs];
}

function collectRustSuffixes(options: RustFamilyCompileOptions): readonly string[] {
  const cfg = options.config ?? (options.codegen as RustFamilyCodegenConfig | undefined);
  return [
    cfg?.file_suffix ?? '.canon.rs',
    cfg?.validator_file_suffix ?? '.serde.canon.rs',
    cfg?.store_file_suffix ?? '.store.canon.rs',
    cfg?.oracle_file_suffix ?? '.oracle.canon.rs',
    cfg?.adapter_file_suffix ?? '.adapter.canon.rs',
    '.externs.canon.rs',
    '.ports.canon.rs',
    '.workflows.canon.rs',
  ];
}

function compileRustFromBundle(
  bundle: EmitterProgramBundle,
  options?: RustFamilyCompileOptions | Readonly<Record<string, unknown>>,
): readonly EmittedFile[] {
  const program = bundle.program;
  const rawResolved = resolveRustCompileOptions(options);
  const effCodec = rawResolved.codec ?? bundle.codec;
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
    if (afs.includes('app') || afs.includes('validator')) {
      const wirePlan = bundle.wirePlans.get(area.areaName) ?? resolveWirePlan(area, program, effCodec, 'rust');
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
    (areasByFeature.get('validator')?.length ?? 0) > 0,
    (areasByFeature.get('store')?.length ?? 0) > 0,
    (areasByFeature.get('oracle')?.length ?? 0) > 0,
    (areasByFeature.get('adapter')?.length ?? 0) > 0,
  );

  const allRuntimeHelpers = new Set<string>();
  const isInlineRuntime = resolved.codegen.runtime === 'inline';

  if (plan.emit_app) {
    const appCfg = pickAppConfig(resolved.codegen);
    const appAreas = areasByFeature.get('app')!;
    const emittedAppByArea = new Map<string, { readonly stem: string; readonly content: string }>();
    for (const area of appAreas) {
      const out = generateRustAppFiles({
        area,
        program,
        codec: effCodec,
        config: appCfg,
        outDir: resolved.outDir,
        skipRuntimeShake: resolved.skipRuntimeShake,
        wirePlan: wirePlans.get(area.areaName),
      });
      for (const h of out.usedRuntimeHelpers) allRuntimeHelpers.add(h);
      for (const f of out.files) pushUnique(f);
      const stem = rsAreaFileStem(area.areaName);
      const mainFile = out.files.find(f => f.path.endsWith(`/${stem}.canon.rs`) || f.path === `${stem}.canon.rs`);
      emittedAppByArea.set(area.areaName, {
        stem,
        content: out.files.map(f => f.content).join('\n') || mainFile?.content || '',
      });
    }
    for (const area of appAreas) {
      const irArea = bundle.ir.areas.get(area.areaName) ?? getOrLowerArea(area, program);
      if (irArea.workflows === undefined || irArea.workflows.length === 0) continue;
      const dir = resolved.codegen.areas?.[area.areaName] ?? resolved.outDir;
      const stem = rsAreaFileStem(area.areaName);
      const wfOut = generateRustWorkflowModule(area.areaName, irArea.workflows, {
        area,
        program,
        importTypesFrom: `super::${stem}`,
        resolveCrossAreaModPath: ownerArea => {
          const info = emittedAppByArea.get(ownerArea);
          return info !== undefined ? `super::${info.stem}` : undefined;
        },
        resolveCrossAreaWorkflowsFrom: ownerArea => {
          const info = emittedAppByArea.get(ownerArea);
          return `super::${info !== undefined ? info.stem : ownerArea}_workflows`;
        },
        isExportedFromArea: (ownerArea, ruleFnName) => {
          const info = emittedAppByArea.get(ownerArea);
          if (info === undefined) return false;
          const bare = ruleFnName.startsWith('r#') ? ruleFnName.slice(2) : ruleFnName;
          return new RegExp(`^pub fn (?:r#)?${bare.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'm').test(info.content);
        },
      });
      for (const h of wfOut.usedRuntimeHelpers) allRuntimeHelpers.add(h);
      pushUnique({
        path: joinDir(dir, `${stem}.workflows.canon.rs`),
        content: wfOut.content,
      });
    }
  }

  if (plan.emit_serde) {
    const suffix = resolved.codegen.validator_file_suffix ?? '.serde.canon.rs';
    for (const area of areasByFeature.get('validator')!) {
      const dir = resolved.codegen.areas?.[area.areaName] ?? resolved.outDir;
      const stem = rsAreaFileStem(area.areaName);
      pushUnique({
        path: joinDir(dir, `${stem}${suffix}`),
        content: generateRustSerdeCode({
          area,
          program,
          codec: effCodec,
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
      ...(resolved.codegen.exports !== undefined ? { exports: resolved.codegen.exports } : {}),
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
    const adapterProgram = scopeProgramAreas(program, adapterAreas);
    const hasExplicitAdapterOut = resolved.codegen.adapter_out_dir !== undefined;
    const adapterOutDir = resolved.codegen.adapter_out_dir ?? resolved.outDir;
    const adapterCfg: Record<string, unknown> = {
      ...(adapterOutDir ? { out_dir: adapterOutDir } : {}),
      ...(hasExplicitAdapterOut ? { areas: {} } : resolved.codegen.areas !== undefined ? { areas: resolved.codegen.areas } : {}),
      ...(resolved.codegen.exports !== undefined ? { exports: resolved.codegen.exports } : {}),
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

  const externAreasSeen = new Set<string>();
  for (const area of [...(areasByFeature.get('app') ?? []), ...(areasByFeature.get('store') ?? [])]) {
    if (isExternalArea(area) || externAreasSeen.has(area.areaName)) continue;
    externAreasSeen.add(area.areaName);
    const areaPlans = bundle.externPlans.get(area.areaName) ?? ensureAreaExternPlans(area, program);
    const plans = [...areaPlans.values()];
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
    for (const area of portAreas) {
      if (isExternalArea(area)) continue;
      const areaPortPlans = bundle.portPlans.get(area.areaName) ?? ensureAreaPortPlans(area, program);
      const portPlans = [...areaPortPlans.values()];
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

/** Compiles the requested feature subset of the unified `rust` target family. */
export function compileRustFamily(
  program: ProgramEnv,
  options?: RustFamilyCompileOptions | Readonly<Record<string, unknown>>,
): readonly EmittedFile[] {
  const rawCodec = (options as Readonly<Record<string, unknown>> | undefined)?.codec as CodecOptions | undefined;
  const bundle = buildEmitterProgramBundle(program, rawCodec, 'rust');
  return compileRustFromBundle(bundle, options);
}

/** Unified Canon 1.0 `rust` family `CanonEmitter` (`id: 'rust'`, aliases: `['rs']`). */
export const rustFamilyEmitter: CanonEmitter<RustFamilyCompileOptions> = {
  id: 'rust',
  aliases: ['rs'],
  kind: 'emitter_language',
  manifestKey: 'rust',
  description: 'Unified Rust Edition 2024 target family (app, validator, store, port, oracle, adapter)',
  features: {
    supported: CANONICAL_RUST_FEATURE_ORDER,
    defaults: ['app'],
    autoDerive: true,
  },
  isConfigured(config: CanonConfig): boolean {
    return config.codegen.rust !== undefined;
  },
  resolveOptions(ctx: EmitterResolveContext): EmitterOptionResolution<RustFamilyCompileOptions> {
    const rsCfg = ctx.config.codegen.rust as unknown as RustFamilyCodegenConfig | undefined;
    const effCfg = resolveEffectiveRustCodegenConfig(ctx.config.codegen.rust, ctx.program);
    const mergedCfg: RustFamilyCodegenConfig = {
      ...(rsCfg ?? {}),
      ...(effCfg !== undefined
        ? {
            areas: effCfg.areas,
            ...(effCfg.features !== undefined ? { features: effCfg.features as readonly RustFeature[] } : {}),
            ...(effCfg.area_features !== undefined ? { area_features: effCfg.area_features as Readonly<Record<string, readonly RustFeature[]>> } : {}),
          }
        : {}),
      ...(ctx.cliOutDir !== undefined ? { out_dir: ctx.cliOutDir } : {}),
    };
    const explicitFeatures =
      ctx.cliFeatures !== undefined && ctx.cliFeatures.length > 0
        ? normalizeRustFeatures(ctx.cliFeatures)
        : undefined;
    const activeFeatures =
      explicitFeatures ??
      normalizeRustFeatures(mergedCfg.features);
    const hasRoutingConfig =
      rsCfg !== undefined &&
      (rsCfg.out_dir !== undefined ||
        rsCfg.adapter_out_dir !== undefined ||
        Object.keys(mergedCfg.areas ?? {}).length > 0 ||
        rsCfg.auto_areas === true);
    const routedToWorkspace = !ctx.usedExplicitOutDir && hasRoutingConfig;
    const lockFeatures = ctx.usedExplicitOutDir ? activeFeatures : explicitFeatures;
    const lockKey = resolveEmitterLockKey(rustFamilyEmitter, lockFeatures);
    const defaultOutDir = routedToWorkspace ? (mergedCfg.out_dir ?? ctx.defaultOutDir ?? '') : '';
    const cleanedCfg = ctx.usedExplicitOutDir ? { ...mergedCfg, out_dir: undefined, areas: {} } : mergedCfg;
    return {
      options: {
        config: cleanedCfg,
        codec: ctx.config.codec,
        features: activeFeatures,
        ...(defaultOutDir ? { defaultOutDir } : {}),
      },
      routedToWorkspace,
      lockKey,
      activeFeatures,
    };
  },
  getOutputDirs(options: RustFamilyCompileOptions, program?: ProgramEnv): readonly string[] {
    return collectRustOutputDirs(options, program);
  },
  getGeneratedSuffixes(options: RustFamilyCompileOptions): readonly string[] {
    return collectRustSuffixes(options);
  },
  emitProgram(input: EmitProgramInput<RustFamilyCompileOptions>): readonly EmittedFile[] {
    return compileRustFromBundle(input.bundle, input.options);
  },
};
