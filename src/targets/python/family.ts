/**
 * Unified Canon 1.0 `python` family compiler and `CanonEmitter`.
 *
 * Emits any valid subset of `['app', 'validator', 'store', 'port', 'oracle', 'adapter']`
 * with deterministic ordering, Core capability validation, and automatic
 * `<baseMod>_workflows_canon.py` emission under `app` when an area declares workflows.
 */

import {
  buildEmitterProgramBundle,
  buildTargetCapabilities,
  collectExternDependentRules,
  ensureAreaExternPlans,
  ensureAreaPortPlans,
  isExternalArea,
  isTargetFeatureAllowed,
  joinDir,
  lowerAndValidateExecution,
  parsePythonFamilyCodegenConfig,
  resolveEffectivePythonCodegenConfig,
  resolveEmitterLockKey,
  resolveWirePlan,
  scopeProgramAreas,
  validateEmitterFeatures,
  type CanonConfig,
  type CanonEmitter,
  type CodecOptions,
  type EmitProgramInput,
  type EmittedFile,
  type EmitterOptionResolution,
  type EmitterProgramBundle,
  type EmitterResolveContext,
  type ProgramEnv,
  type PyFeatureName,
  type TargetFeature,
  type TomlValue,
} from '../../core/emitter-sdk.ts';
import { generatePythonAdapterProgram } from './adapter-emitter.ts';
import { generatePythonAppCode } from './app-emitter.ts';
import { pyModuleName } from './codegen/context.ts';
import { emitPythonExternsModule } from './codegen/glue-externs.ts';
import { emitPythonPortsModule } from './codegen/glue-ports.ts';
import { emitPythonWorkflowModule } from './codegen/workflow-emit.ts';
import { generatePythonOracleCode } from './emitter.ts';
import { emitPythonPydanticFiles } from './pydantic-emitter.ts';
import { generatePythonStoreFiles } from './store-emitter.ts';

export type PyFeature = PyFeatureName;

export interface PyFamilyCompileOptions {
  readonly features?: readonly PyFeature[];
  readonly area_features?: Readonly<Record<string, readonly PyFeature[]>>;
  readonly out_dir?: string;
  readonly areas?: Readonly<Record<string, string>>;
  readonly auto_areas?: boolean;
  readonly auto_features?: boolean;
  readonly codec?: unknown;
  readonly codegen?: Readonly<Record<string, unknown>>;
  readonly exports?: 'auto' | 'pub_only';
  readonly wire_only?: boolean;
  readonly imports?: Readonly<Record<string, string>>;
  readonly file_suffix?: string;
  readonly validator_file_suffix?: string;
  readonly store_file_suffix?: string;
  readonly adapter_file_suffix?: string;
  readonly adapter_out_dir?: string;
  readonly enum_strip_prefix?: boolean;
  readonly enum_prefixes?: Readonly<Record<string, string>>;
  readonly defaultOutDir?: string;
}

const DEFAULT_PY_FEATURES: readonly PyFeature[] = Object.freeze(['app']);
const CANONICAL_PY_FEATURE_ORDER: readonly PyFeature[] = Object.freeze([
  'oracle',
  'app',
  'validator',
  'store',
  'adapter',
  'port',
]);

const DEFAULT_PY_GENERATED_SUFFIXES: readonly string[] = Object.freeze([
  '_adapter_hooks_canon.py',
  '_workflows_canon.py',
  '_pydantic_canon.py',
  '_inmemory_canon.py',
  '_commands_canon.py',
  '_externs_canon.py',
  '_adapter_canon.py',
  '_ports_canon.py',
  '_store_canon.py',
  '_oracle_gen.py',
  '_contract.py',
]);

const PY_FEATURE_TO_CORE: Readonly<Record<string, TargetFeature>> = Object.freeze({
  app: 'feat_app',
  validator: 'feat_validator',
  store: 'feat_store',
  oracle: 'feat_oracle',
  adapter: 'feat_adapter',
  port: 'feat_port',
});

function normalizePyFeatures(raw?: readonly string[], label = 'target "python"'): readonly PyFeature[] {
  const input = raw === undefined ? DEFAULT_PY_FEATURES : raw;
  if (!Array.isArray(input) || input.length === 0) {
    throw new Error(`Expected non-empty feature list for ${label}. Valid features: ${CANONICAL_PY_FEATURE_ORDER.join(', ')}.`);
  }
  const seen = new Set<PyFeature>();
  for (const feat of input) {
    const coreFeat = PY_FEATURE_TO_CORE[feat];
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
    out.set(areaName, normalizePyFeatures(list as readonly string[], `target "python" area_features.${areaName}`));
  }
  return out;
}

function sameFeatures(a: readonly string[], b: readonly string[]): boolean {
  const sa = [...new Set(a)].sort();
  const sb = [...new Set(b)].sort();
  return sa.length === sb.length && sa.every((v, i) => v === sb[i]);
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

function collectPyFeatureAreas(
  bundle: EmitterProgramBundle,
  opts: PyFamilyCompileOptions,
): ReadonlyMap<PyFeature, Set<string>> {
  const { program } = bundle;
  const defaultFeatures = normalizePyFeatures(opts.features);
  const areaOverrides = normalizePyAreaFeatures(opts.area_features);
  const effectiveCodec = (opts.codec ?? bundle.codec) as CodecOptions | undefined;
  const canReuseBundleWire = opts.codec === undefined || opts.codec === bundle.codec;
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
    if (areaFeatures.includes('app') || areaFeatures.includes('validator')) {
      const wirePlan =
        (canReuseBundleWire ? bundle.wirePlans.get(area.areaName) : undefined) ??
        resolveWirePlan(area, program, effectiveCodec, 'python');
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

function emitPythonFamilyFeatures(
  bundle: EmitterProgramBundle,
  opts: PyFamilyCompileOptions,
  features: readonly PyFeature[],
  areasByFeature: ReadonlyMap<PyFeature, Set<string>>,
  defaultDir: string,
): readonly EmittedFile[] {
  const { program } = bundle;
  const effectiveCodec = opts.codec ?? bundle.codec;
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
        const appSuffix = opts.file_suffix ?? '_contract.py';
        const appModStem = appSuffix.replace(/\.py$/, '');
        const appCodegen: Record<string, unknown> = {
          ...(opts.imports !== undefined ? { imports: opts.imports } : {}),
          ...(opts.exports !== undefined ? { exports: opts.exports } : {}),
          ...(opts.file_suffix !== undefined ? { file_suffix: opts.file_suffix } : {}),
          ...(opts.enum_strip_prefix !== undefined ? { enum_strip_prefix: opts.enum_strip_prefix } : {}),
          ...(opts.enum_prefixes !== undefined ? { enum_prefixes: opts.enum_prefixes } : {}),
        };
        const appOpts: Record<string, unknown> = {};
        if (effectiveCodec !== undefined) appOpts.codec = effectiveCodec;
        if (Object.keys(appCodegen).length > 0) appOpts.codegen = appCodegen;
        const passedAppOpts = Object.keys(appOpts).length > 0 ? appOpts : undefined;

        for (const area of featureProgram.areaOrder) {
          if (isExternalArea(area)) continue;
          const dir = opts.areas?.[area.areaName] ?? defaultDir;
          const baseMod = pyModuleName(area.areaName).replace(/_oracle_gen$/, '');
          files.push({
            path: joinDir(dir, `${baseMod}${appSuffix}`),
            content: generatePythonAppCode({
              area,
              program: featureProgram,
              bundle,
              ...(passedAppOpts !== undefined ? { options: passedAppOpts } : {}),
            }),
          });
          const workflows = bundle.ir.areas.get(area.areaName)?.workflows;
          if (workflows !== undefined && workflows.length > 0) {
            files.push({
              path: joinDir(dir, `${baseMod}_workflows_canon.py`),
              content: emitPythonWorkflowModule(area.areaName, workflows, {
                area,
                program: featureProgram,
                ...(effectiveCodec !== undefined ? { codec: effectiveCodec as CodecOptions } : {}),
                ...(opts.enum_strip_prefix !== undefined ? { enum_strip_prefix: opts.enum_strip_prefix } : {}),
                ...(opts.enum_prefixes !== undefined ? { enum_prefixes: opts.enum_prefixes } : {}),
                importTypesFrom: `${baseMod}${appModStem}`,
                resolveCrossAreaWorkflowsFrom: (ownerArea: string): string =>
                  `${pyModuleName(ownerArea).replace(/_oracle_gen$/, '')}_workflows_canon`,
              }),
            });
          }
        }
        break;
      }
      case 'validator': {
        const pydanticCfg: Record<string, unknown> = {
          ...(opts.out_dir !== undefined ? { out_dir: opts.out_dir } : {}),
          ...(opts.areas !== undefined ? { areas: opts.areas } : {}),
          ...(opts.exports !== undefined ? { exports: opts.exports } : {}),
          ...(opts.wire_only !== undefined ? { wire_only: opts.wire_only } : {}),
          ...(opts.imports !== undefined ? { imports: opts.imports } : {}),
          ...(opts.validator_file_suffix !== undefined ? { file_suffix: opts.validator_file_suffix } : {}),
          ...(opts.enum_strip_prefix !== undefined ? { enum_strip_prefix: opts.enum_strip_prefix } : {}),
          ...(opts.enum_prefixes !== undefined ? { enum_prefixes: opts.enum_prefixes } : {}),
        };
        const pydanticOpts: Record<string, unknown> = {
          codegen: pydanticCfg,
          ...(effectiveCodec !== undefined ? { codec: effectiveCodec } : {}),
          ...(opts.defaultOutDir !== undefined ? { defaultOutDir: opts.defaultOutDir } : {}),
        };
        files.push(...emitPythonPydanticFiles(featureProgram, pydanticOpts));
        break;
      }
      case 'store': {
        const storeCfg: Record<string, unknown> = {
          ...(opts.out_dir !== undefined ? { out_dir: opts.out_dir } : {}),
          ...(opts.areas !== undefined ? { areas: opts.areas } : {}),
          ...(opts.exports !== undefined ? { exports: opts.exports } : {}),
          ...(opts.store_file_suffix !== undefined ? { file_suffix: opts.store_file_suffix } : {}),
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
          ...(opts.adapter_out_dir === undefined && opts.areas !== undefined ? { areas: opts.areas } : {}),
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
          const portMap = bundle.portPlans.get(area.areaName) ?? ensureAreaPortPlans(area, program);
          const portPlans = [...portMap.values()];
          return portPlans.length === 0 ? null : emitPythonPortsModule(area.areaName, portPlans, { area, program });
        });
        break;
      }
    }
  }

  const appAreas = areasByFeature.get('app');
  const storeAreas = areasByFeature.get('store');
  if ((appAreas !== undefined && appAreas.size > 0) || (storeAreas !== undefined && storeAreas.size > 0)) {
    const extAreas = program.areaOrder.filter(
      a => (appAreas?.has(a.areaName) ?? false) || (storeAreas?.has(a.areaName) ?? false),
    );
    emitPyCompanion(extAreas, opts, defaultDir, files, '_externs_canon.py', area => {
      const externMap = bundle.externPlans.get(area.areaName) ?? ensureAreaExternPlans(area, program);
      const plans = [...externMap.values()];
      return plans.length === 0
        ? null
        : emitPythonExternsModule(area.areaName, plans, collectExternDependentRules(area, program, plans), {
            area,
            program,
            ...(effectiveCodec !== undefined ? { codec: effectiveCodec as CodecOptions } : {}),
          });
    });
  }
  return files;
}

function emitPythonFamilyProgram(input: EmitProgramInput<PyFamilyCompileOptions>): readonly EmittedFile[] {
  const { bundle } = input;
  const { program } = bundle;
  const rawOpts = readFamilyOptions(input.options);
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
  const areasByFeature = collectPyFeatureAreas(bundle, opts);
  const features = CANONICAL_PY_FEATURE_ORDER.filter(f => (areasByFeature.get(f)?.size ?? 0) > 0);
  return emitPythonFamilyFeatures(bundle, opts, features, areasByFeature, opts.out_dir ?? opts.defaultOutDir ?? '');
}

/** Compiles the requested Python family features for `program` deterministically. */
export function compilePythonFamily(
  program: ProgramEnv,
  options?: PyFamilyCompileOptions | Readonly<Record<string, unknown>>,
): readonly EmittedFile[] {
  const rawOpts = readFamilyOptions(options);
  const bundle = buildEmitterProgramBundle(program, rawOpts.codec as CodecOptions | undefined, 'python');
  return emitPythonFamilyProgram({ bundle, ...(options !== undefined ? { options: rawOpts } : {}) });
}

function resolvePythonOptions(ctx: EmitterResolveContext): EmitterOptionResolution<PyFamilyCompileOptions> {
  const rawPy = ctx.config.codegen.python;
  const usedExplicitOutDir = ctx.usedExplicitOutDir === true;
  if (ctx.cliFeatures !== undefined && ctx.cliFeatures.length > 0) {
    validateEmitterFeatures(pythonFamilyEmitter, ctx.cliFeatures, 'target "python" features');
  }
  const pyCodegen =
    rawPy !== undefined && usedExplicitOutDir
      ? (() => {
          const { out_dir: _dropOut, adapter_out_dir: _dropAdapter, area_features: _dropAf, ...rest } = rawPy;
          return {
            ...rest,
            areas: {},
            ...(rest.imports !== undefined ? { imports: {} } : {}),
            ...(rest.auto_areas !== undefined ? { auto_areas: false } : {}),
            ...(ctx.cliFeatures !== undefined ? { features: ctx.cliFeatures as readonly PyFeature[] } : {}),
          };
        })()
      : rawPy !== undefined && ctx.cliFeatures !== undefined
        ? (() => {
            const { area_features: _dropAf, ...rest } = rawPy;
            return { ...rest, features: ctx.cliFeatures as readonly PyFeature[] };
          })()
        : rawPy;
  const needsFallbackDir =
    !usedExplicitOutDir &&
    rawPy !== undefined &&
    rawPy.out_dir === undefined &&
    (Object.keys(rawPy.areas).length > 0 || rawPy.auto_areas === true);
  const fallbackDir = ctx.defaultOutDir ?? ctx.config.project.gen_dir;
  const routedToWorkspace =
    !usedExplicitOutDir &&
    rawPy !== undefined &&
    (rawPy.out_dir !== undefined || rawPy.adapter_out_dir !== undefined || Object.keys(rawPy.areas).length > 0 || rawPy.auto_areas === true);
  const manifestFeatures = rawPy?.features;
  const needScopedLock =
    usedExplicitOutDir ||
    (ctx.cliFeatures !== undefined && (manifestFeatures === undefined || !sameFeatures(ctx.cliFeatures, manifestFeatures)));
  const lockKey = needScopedLock
    ? resolveEmitterLockKey(pythonFamilyEmitter, ctx.cliFeatures ?? manifestFeatures ?? DEFAULT_PY_FEATURES)
    : 'python';
  const activeFeatures = ctx.cliFeatures !== undefined ? normalizePyFeatures(ctx.cliFeatures) : undefined;
  const options: PyFamilyCompileOptions = {
    codec: ctx.config.codec,
    ...(pyCodegen !== undefined ? { codegen: pyCodegen as unknown as Readonly<Record<string, unknown>> } : {}),
    ...(needsFallbackDir ? { defaultOutDir: fallbackDir } : {}),
    ...(ctx.cliFeatures !== undefined ? { features: ctx.cliFeatures as readonly PyFeature[] } : {}),
  };
  return {
    options,
    routedToWorkspace,
    lockKey,
    ...(activeFeatures !== undefined ? { activeFeatures } : {}),
  };
}

/** Unified Canon 1.0 emitter for the `python` target family. */
export const pythonFamilyEmitter: CanonEmitter<PyFamilyCompileOptions> = {
  id: 'python',
  aliases: ['py'],
  kind: 'emitter_language',
  manifestKey: 'python',
  description: 'Python 3.12+ family compiler (app, validator, store, port, oracle, adapter)',
  features: {
    supported: CANONICAL_PY_FEATURE_ORDER,
    defaults: DEFAULT_PY_FEATURES,
    autoDerive: true,
  },
  isConfigured(config: CanonConfig): boolean {
    return config.codegen.python !== undefined;
  },
  parseManifestOptions(raw: Readonly<Record<string, TomlValue>>): PyFamilyCompileOptions {
    return parsePythonFamilyCodegenConfig(raw);
  },
  resolveOptions: resolvePythonOptions,
  getOutputDirs(options: PyFamilyCompileOptions, program?: ProgramEnv): readonly string[] {
    const raw = readFamilyOptions(options);
    const effective =
      program !== undefined
        ? resolveEffectivePythonCodegenConfig(
            {
              areas: raw.areas ?? {},
              ...(raw.features !== undefined ? { features: raw.features } : {}),
              ...(raw.area_features !== undefined ? { area_features: raw.area_features } : {}),
              ...(raw.auto_areas !== undefined ? { auto_areas: raw.auto_areas } : {}),
              ...(raw.auto_features !== undefined ? { auto_features: raw.auto_features } : {}),
            },
            program,
          )
        : undefined;
    const dirs = new Set<string>();
    const add = (d: string | undefined): void => {
      if (d !== undefined && d.trim().length > 0 && d.trim() !== '.') dirs.add(d.trim().replace(/\/+$/, ''));
    };
    add(raw.out_dir);
    add(raw.adapter_out_dir);
    for (const d of Object.values(effective?.areas ?? raw.areas ?? {})) add(d);
    return [...dirs].sort();
  },
  getGeneratedSuffixes(options: PyFamilyCompileOptions): readonly string[] {
    const raw = readFamilyOptions(options);
    const out = new Set<string>(DEFAULT_PY_GENERATED_SUFFIXES);
    for (const s of [raw.file_suffix, raw.validator_file_suffix, raw.store_file_suffix, raw.adapter_file_suffix]) {
      if (s !== undefined && s.trim().length > 0) out.add(s.trim().toLowerCase());
    }
    return [...out].sort((a, b) => b.length - a.length);
  },
  emitProgram: emitPythonFamilyProgram,
};
