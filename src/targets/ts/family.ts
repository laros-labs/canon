/**
 * Unified TypeScript target family emitter (`id: 'ts'`, aliases: `['typescript']`).
 *
 * Implements Canon 1.0 `CanonEmitter<TsFamilyCompileOptions>` consuming
 * `EmitProgramInput` from `../../core/emitter-sdk.ts`. Uses the universal 6-feature
 * vocabulary (`app`, `validator`, `store`, `port`, `oracle`, `adapter`), defaults
 * to `['app']`, checks `wirePlan.diagnostics` on `app`/`validator`, and emits
 * `<area>.workflows<suffix>` automatically under `app` only when an area declares
 * `workflow` blocks.
 */

import {
  buildEmitterProgramBundle,
  buildTargetCapabilities,
  collectCodegenOutputDirs,
  collectExternDependentRules,
  collectTsGeneratedSuffixes,
  isExternalArea,
  lowerAndValidateExecution,
  normalizeFamilyAreaFeatures,
  relativePosixPath,
  resolveEffectiveTsCodegenConfig,
  resolveWirePlan,
  scopeProgramAreas,
  type CanonEmitter,
  type CodecOptions,
  type EmitProgramInput,
  type EmitterProgramBundle,
  type EmitterResolveContext,
  type EmittedFile,
  type ProgramEnv,
  type TargetFeature,
  type TsFamilyCodegenConfig,
  type WirePlan,
} from '../../core/emitter-sdk.ts';
import { generateTsAdapterProgram } from './adapter-emitter.ts';
import { generateTsAppProgram } from './app-emitter.ts';
import { emitTsExternsModule } from './codegen/glue-externs.ts';
import { emitTsPortsModule } from './codegen/glue-ports.ts';
import { emitTsWorkflowModule } from './codegen/workflow-emit.ts';
import { generateOracleCode } from './emitter.ts';
import {
  buildTsGlueEmitOptions,
  computeEnsureCanonResultRoots,
  externPlansForArea,
  joinDirFile,
  normalizeScriptTargetFeatures,
  portPlansForArea,
  resolveScriptEmitterOptions,
  resolveTsAreaDir,
  TS_DEFAULT_APP_SUFFIX,
} from './family-glue.ts';
import { generateTsStoreProgram } from './store-emitter.ts';
import { generateTsZodProgram } from './zod-emitter.ts';

export type TsFeature = 'app' | 'validator' | 'store' | 'port' | 'oracle' | 'adapter';

const CANONICAL_TS_FEATURE_ORDER: readonly TsFeature[] = ['app', 'validator', 'store', 'port', 'oracle', 'adapter'];

const TS_FEATURE_TO_CORE: Readonly<Record<TsFeature, TargetFeature>> = {
  app: 'feat_app',
  validator: 'feat_validator',
  store: 'feat_store',
  port: 'feat_port',
  oracle: 'feat_oracle',
  adapter: 'feat_adapter',
};

const APP_ONLY_KEYS: readonly string[] = [
  'out_dir', 'runtime', 'split', 'function_case', 'file_suffix', 'exports', 'caller_roots',
  'unused_pub', 'unused_pub_ignore_areas', 'runtime_roots', 'areas', 'imports', 'int',
  'bigint_types', 'bigint_areas', 'enum_strip_prefix', 'enum_prefixes', 'decimal_runtime',
];

const VALIDATOR_SHARED_KEYS: readonly string[] = [
  'out_dir', 'areas', 'imports', 'int', 'bigint_types', 'bigint_areas', 'enum_strip_prefix',
  'enum_prefixes', 'decimal_runtime', 'exports', 'wire_only', 'zod_codecs',
  'zod_codec_file_suffix', 'json_schema_ids', 'one_of',
];

const STORE_SHARED_KEYS: readonly string[] = [
  'out_dir', 'areas', 'imports', 'int', 'bigint_types', 'bigint_areas', 'decimal_runtime', 'exports',
];

const ADAPTER_SHARED_KEYS: readonly string[] = STORE_SHARED_KEYS.filter(k => k !== 'exports');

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
  return normalizeScriptTargetFeatures({
    family: 'fam_ts',
    targetName: 'ts',
    displayName: 'TypeScript',
    featureOrder: CANONICAL_TS_FEATURE_ORDER,
    featureToCore: TS_FEATURE_TO_CORE,
    raw,
    label,
  });
}

function planTsFamilyAreas(
  bundle: EmitterProgramBundle,
  defaultFeatures: readonly TsFeature[],
  areaOverrides: ReadonlyMap<string, readonly TsFeature[]>,
  codec: CodecOptions | undefined,
  targetFlavor: 'typescript' | 'javascript',
): { readonly areasByFeature: Map<TsFeature, Set<string>>; readonly wirePlans: Map<string, WirePlan> } {
  const { program } = bundle;
  const areasByFeature = new Map<TsFeature, Set<string>>();
  const wirePlans = new Map<string, WirePlan>();
  const coreFamily = targetFlavor === 'javascript' ? 'fam_js' : 'fam_ts';
  const wireTargetId = targetFlavor === 'javascript' ? 'js' : 'ts';
  for (const area of program.areaOrder) {
    if (isExternalArea(area)) continue;
    const areaFeatures = areaOverrides.get(area.areaName) ?? defaultFeatures;
    const caps = buildTargetCapabilities(coreFamily, areaFeatures.map(f => TS_FEATURE_TO_CORE[f]));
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
    const useBundlePlan =
      bundle.targetId === undefined
        ? targetFlavor === 'typescript'
        : bundle.targetId === wireTargetId || bundle.targetId === targetFlavor;
    const wirePlan = (useBundlePlan ? bundle.wirePlans.get(area.areaName) : undefined) ?? resolveWirePlan(area, program, codec, wireTargetId);
    const needsWire = areaFeatures.includes('app') || areaFeatures.includes('validator');
    if (needsWire && (wirePlan.diagnostics?.length ?? 0) > 0) {
      throw new Error((wirePlan.diagnostics ?? []).map(d => `${d.code}: ${d.message}`).join('; '));
    }
    wirePlans.set(area.areaName, wirePlan);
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

function emitTsFamilyFeatures(
  bundle: EmitterProgramBundle,
  features: readonly TsFeature[],
  areasByFeature: ReadonlyMap<TsFeature, ReadonlySet<string>>,
  wirePlans: ReadonlyMap<string, WirePlan>,
  rawCodegen: Readonly<Record<string, unknown>> | undefined,
  defaultOutDir: string,
  skipRuntimeShake: boolean,
  codec: CodecOptions | undefined,
  targetFlavor: 'typescript' | 'javascript',
): readonly EmittedFile[] {
  const { program, ir } = bundle;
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
  const baseDir = typeof rawCodegen?.out_dir === 'string' ? rawCodegen.out_dir : defaultOutDir;

  for (const feature of features) {
    const featureProgram = scopeProgramAreas(program, areasByFeature.get(feature)!);
    switch (feature) {
      case 'app': {
        const appCodegen = pickDefined(rawCodegen, APP_ONLY_KEYS);
        const appSuffix = typeof appCodegen.file_suffix === 'string' ? appCodegen.file_suffix : TS_DEFAULT_APP_SUFFIX;
        const ensureCanonResultForRoots =
          rawCodegen?.runtime === 'inline'
            ? undefined
            : computeEnsureCanonResultRoots({
                program,
                ir,
                bundleExternPlans: bundle.externPlans,
                bundlePortPlans: bundle.portPlans,
                rawCodegen,
                defaultOutDir,
                hasPort: (areasByFeature.get('port')?.size ?? 0) > 0,
                hasApp: true,
              });
        const appOpts: Record<string, unknown> = {
          defaultOutDir,
          skipRuntimeShake,
          wirePlans,
          targetFlavor,
          ...(codec !== undefined ? { codec } : {}),
          ...(Object.keys(appCodegen).length > 0 ? { codegen: appCodegen } : {}),
          ...(ensureCanonResultForRoots !== undefined && ensureCanonResultForRoots.size > 0 ? { ensureCanonResultForRoots } : {}),
        };
        for (const f of generateTsAppProgram(featureProgram, appOpts)) pushUnique(f);

        const neededExternOwners = new Set<string>();
        for (const area of featureProgram.areaOrder) {
          if (isExternalArea(area)) continue;
          neededExternOwners.add(area.areaName);
          for (const imp of area.importedCallables.values()) {
            if (imp.kind === 'binds_fn' && imp.isExternFn === true) neededExternOwners.add(imp.area);
          }
          for (const plan of externPlansForArea(area, program, bundle.externPlans)) {
            if (plan.area) neededExternOwners.add(plan.area);
          }
        }
        for (const area of program.areaOrder) {
          if (isExternalArea(area) && !neededExternOwners.has(area.areaName)) continue;
          if (!isExternalArea(area) && !featureProgram.areas.has(area.areaName)) continue;
          const plans = externPlansForArea(area, program, bundle.externPlans);
          if (plans.length === 0) continue;
          const dir = resolveTsAreaDir(area.areaName, baseDir, rawCodegen?.areas);
          pushUnique({
            path: joinDirFile(dir, `${area.areaName}.externs${appSuffix}`),
            content: emitTsExternsModule(
              area.areaName,
              plans,
              collectExternDependentRules(area, program, plans),
              buildTsGlueEmitOptions({ area, program, rawCodegen, codegenCfg: appCodegen, defaultOutDir, codec, emittedPaths, emittedContentByPath, targetFlavor }),
            ),
          });
        }
        // Automatic workflow emission under `app`: emit ONLY for local areas declaring workflows.
        const isInline = rawCodegen?.runtime === 'inline';
        const importsCfg =
          typeof rawCodegen?.imports === 'object' && rawCodegen.imports !== null && !Array.isArray(rawCodegen.imports)
            ? (rawCodegen.imports as Readonly<Record<string, string>>)
            : {};
        const fnCase = appCodegen.function_case === 'camel' ? 'camel' : 'snake';
        for (const area of featureProgram.areaOrder) {
          if (isExternalArea(area)) continue;
          const workflows = ir.areas.get(area.areaName)?.workflows;
          if (workflows === undefined || workflows.length === 0) continue;
          const dir = resolveTsAreaDir(area.areaName, baseDir, rawCodegen?.areas);
          const rulesFileFor = (ownerArea: string): string => `${ownerArea}.${isInline ? 'contract' : 'rules'}${appSuffix}`;
          const rulesPathFor = (ownerArea: string): string =>
            joinDirFile(resolveTsAreaDir(ownerArea, baseDir, rawCodegen?.areas), rulesFileFor(ownerArea));
          const localRulesPath = rulesPathFor(area.areaName);
          const glueOpts = buildTsGlueEmitOptions({
            area,
            program,
            rawCodegen,
            codegenCfg: appCodegen,
            defaultOutDir,
            codec,
            emittedPaths,
            emittedContentByPath,
            targetFlavor,
          });
          const intMode =
            appCodegen.int === 'bigint' || (appCodegen.int === undefined && codec?.int === 'bigint') ? 'bigint' : 'number';
          pushUnique({
            path: joinDirFile(dir, `${area.areaName}.workflows${appSuffix}`),
            content: emitTsWorkflowModule(area.areaName, workflows, {
              ...glueOpts,
              intMode,
              functionCase: fnCase,
              ...(emittedPaths.has(localRulesPath) ? { importRulesFrom: `./${rulesFileFor(area.areaName)}` } : {}),
              resolveCrossAreaRulesFrom: (ownerArea: string): string | undefined => {
                const ownerDir = resolveTsAreaDir(ownerArea, baseDir, rawCodegen?.areas);
                const ownerFile = rulesFileFor(ownerArea);
                const ownerPath = joinDirFile(ownerDir, ownerFile);
                if (!emittedPaths.has(ownerPath)) return undefined;
                if (ownerArea === area.areaName) return `./${ownerFile}`;
                if (dir === ownerDir) return `./${ownerFile}`;
                if (Object.hasOwn(importsCfg, ownerArea)) return `${importsCfg[ownerArea]}/${ownerFile}`;
                return relativePosixPath(dir, ownerPath);
              },
              resolveCrossAreaWorkflowsFrom: (ownerArea: string): string => {
                const ownerDir = resolveTsAreaDir(ownerArea, baseDir, rawCodegen?.areas);
                const ownerFile = `${ownerArea}.workflows${appSuffix}`;
                if (ownerArea === area.areaName || dir === ownerDir) return `./${ownerFile}`;
                if (Object.hasOwn(importsCfg, ownerArea)) return `${importsCfg[ownerArea]}/${ownerFile}`;
                return relativePosixPath(dir, joinDirFile(ownerDir, ownerFile));
              },
              isExportedFromRules: (ownerArea: string, ruleFnName: string): boolean => {
                const content = emittedContentByPath.get(rulesPathFor(ownerArea));
                if (content === undefined) return false;
                return new RegExp(`^export function ${ruleFnName}\\b`, 'm').test(content);
              },
              ...(glueOpts.codec !== undefined ? { codec: glueOpts.codec } : {}),
            }),
          });
        }
        break;
      }
      case 'validator': {
        const validatorCodegen = pickDefined(rawCodegen, VALIDATOR_SHARED_KEYS);
        if (typeof rawCodegen?.validator_file_suffix === 'string') validatorCodegen.file_suffix = rawCodegen.validator_file_suffix;
        const valOpts: Record<string, unknown> = {
          defaultOutDir,
          wirePlans,
          ...(codec !== undefined ? { codec } : {}),
          ...(Object.keys(validatorCodegen).length > 0 ? { codegen: validatorCodegen } : {}),
        };
        for (const f of generateTsZodProgram(featureProgram, valOpts, ir, targetFlavor)) pushUnique(f);
        break;
      }
      case 'store': {
        const storeCodegen = pickDefined(rawCodegen, STORE_SHARED_KEYS);
        if (typeof rawCodegen?.store_file_suffix === 'string') storeCodegen.file_suffix = rawCodegen.store_file_suffix;
        const storeOpts: Record<string, unknown> = {
          defaultOutDir,
          ...(Object.keys(storeCodegen).length > 0 ? { codegen: storeCodegen } : {}),
        };
        for (const f of generateTsStoreProgram(featureProgram, storeOpts, ir)) pushUnique(f);
        for (const area of program.areaOrder) {
          if (isExternalArea(area) || !featureProgram.areas.has(area.areaName)) continue;
          const dir = resolveTsAreaDir(area.areaName, baseDir, rawCodegen?.areas);
          const extPath = joinDirFile(dir, `${area.areaName}.externs.canon.ts`);
          if (emittedPaths.has(extPath)) continue;
          const plans = externPlansForArea(area, program, bundle.externPlans);
          if (plans.length === 0) continue;
          pushUnique({
            path: extPath,
            content: emitTsExternsModule(
              area.areaName,
              plans,
              collectExternDependentRules(area, program, plans),
              buildTsGlueEmitOptions({ area, program, rawCodegen, defaultOutDir, codec, emittedPaths, emittedContentByPath, targetFlavor }),
            ),
          });
        }
        break;
      }
      case 'adapter': {
        const adapterCodegen = pickDefined(rawCodegen, ADAPTER_SHARED_KEYS);
        if (typeof rawCodegen?.adapter_file_suffix === 'string') adapterCodegen.file_suffix = rawCodegen.adapter_file_suffix;
        if (typeof rawCodegen?.adapter_out_dir === 'string') {
          adapterCodegen.out_dir = rawCodegen.adapter_out_dir;
          delete adapterCodegen.areas;
        }
        const adapterOpts: Record<string, unknown> = {
          defaultOutDir,
          targetFlavor,
          ...(codec !== undefined ? { codec } : {}),
          ...(Object.keys(adapterCodegen).length > 0 ? { codegen: adapterCodegen } : {}),
        };
        for (const f of generateTsAdapterProgram(featureProgram, adapterOpts, ir)) pushUnique(f);
        break;
      }
      case 'port': {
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
          const portPlans = portPlansForArea(area, program, bundle.portPlans);
          if (portPlans.length === 0) continue;
          const localNeeded = !isExternalArea(area) && featureProgram.areas.has(area.areaName);
          const extNeeded = isExternalArea(area) && portPlans.some(p => referencedPorts.has(p.name));
          if (!localNeeded && !extNeeded) continue;
          const dir = resolveTsAreaDir(area.areaName, baseDir, rawCodegen?.areas);
          pushUnique({
            path: joinDirFile(dir, `${area.areaName}.ports.canon.ts`),
            content: emitTsPortsModule(
              area.areaName,
              portPlans,
              buildTsGlueEmitOptions({ area, program, rawCodegen, defaultOutDir, codec, emittedPaths, emittedContentByPath, targetFlavor }),
            ),
          });
        }
        break;
      }
      case 'oracle': {
        for (const area of featureProgram.areaOrder) {
          if (isExternalArea(area)) continue;
          const dir = resolveTsAreaDir(area.areaName, baseDir, rawCodegen?.areas);
          pushUnique({
            path: joinDirFile(dir, `${area.areaName}.oracle.gen.ts`),
            content: generateOracleCode(area, featureProgram),
          });
        }
        break;
      }
    }
  }
  return files;
}

/** Emits the `ts` family directly from a pre-lowered `EmitterProgramBundle`. */
export function emitTsFamilyFromBundle(
  bundle: EmitterProgramBundle,
  options?: TsFamilyCompileOptions | Readonly<Record<string, unknown>>,
): readonly EmittedFile[] {
  const opts = (options ?? {}) as Readonly<Record<string, unknown>>;
  const rawCodegen = (
    typeof opts.codegen === 'object' && opts.codegen !== null && !Array.isArray(opts.codegen) ? opts.codegen : undefined
  ) as Readonly<Record<string, unknown>> | undefined;
  const defaultFeatures = normalizeTsFeatures(opts.features ?? rawCodegen?.features);
  const pkgFiles = opts.packageJsonFiles instanceof Map ? (opts.packageJsonFiles as ReadonlyMap<string, string>) : undefined;
  const effectiveCodegen =
    rawCodegen !== undefined && (rawCodegen.auto_areas === true || rawCodegen.auto_features === true || rawCodegen.auto_imports === true)
      ? (resolveEffectiveTsCodegenConfig(
          {
            codegen: {
              ts: {
                ...rawCodegen,
                features: defaultFeatures,
                ...(opts.area_features !== undefined ? { area_features: opts.area_features } : {}),
              } as unknown as TsFamilyCodegenConfig,
            },
          },
          bundle.program,
          pkgFiles,
        ) as unknown as Readonly<Record<string, unknown>> | undefined)
      : rawCodegen;
  const areaOverrides = normalizeFamilyAreaFeatures(opts.area_features ?? effectiveCodegen?.area_features, 'TypeScript', normalizeTsFeatures);
  const codec = (opts.codec as CodecOptions | undefined) ?? bundle.codec;
  const targetFlavor: 'typescript' | 'javascript' =
    opts.targetFlavor === 'javascript' || bundle.targetId === 'js' || bundle.targetId === 'javascript' ? 'javascript' : 'typescript';
  const { areasByFeature, wirePlans } = planTsFamilyAreas(bundle, defaultFeatures, areaOverrides, codec, targetFlavor);
  const features = CANONICAL_TS_FEATURE_ORDER.filter(f => (areasByFeature.get(f)?.size ?? 0) > 0);
  const defaultOutDir = typeof opts.defaultOutDir === 'string' ? opts.defaultOutDir : '';
  const skipRuntimeShake = opts.skipRuntimeShake === true;
  return emitTsFamilyFeatures(
    bundle,
    features,
    areasByFeature,
    wirePlans,
    effectiveCodegen,
    defaultOutDir,
    skipRuntimeShake,
    codec,
    targetFlavor,
  );
}

/** Convenience wrapper lowering `program` into a bundle and emitting the `ts` family. */
export function compileTsFamily(
  program: ProgramEnv,
  options?: TsFamilyCompileOptions | Readonly<Record<string, unknown>>,
): readonly EmittedFile[] {
  const codec = (options as Readonly<Record<string, unknown>> | undefined)?.codec as CodecOptions | undefined;
  return emitTsFamilyFromBundle(buildEmitterProgramBundle(program, codec, 'ts'), options);
}

/** Unified built-in TypeScript target family emitter (Canon 1.0). */
export const tsFamilyEmitter: CanonEmitter<TsFamilyCompileOptions> = {
  id: 'ts',
  aliases: ['typescript'],
  kind: 'emitter_language',
  manifestKey: 'ts',
  description: 'Unified TypeScript target family (features: app, validator, store, port, oracle, adapter)',
  features: {
    supported: CANONICAL_TS_FEATURE_ORDER,
    defaults: ['app'],
    autoDerive: true,
  },
  isConfigured(config): boolean {
    return config.codegen.ts !== undefined;
  },
  resolveOptions(ctx: EmitterResolveContext) {
    return resolveScriptEmitterOptions<TsFeature, TsFamilyCompileOptions>({
      emitter: tsFamilyEmitter,
      ctx,
      rawCfg: ctx.config.codegen.ts,
      effCfg: resolveEffectiveTsCodegenConfig(ctx.config, ctx.program, ctx.packageJsonFiles),
      normalize: raw => normalizeTsFeatures(raw),
    });
  },
  getOutputDirs(options, program) {
    const cfg = options.codegen as TsFamilyCodegenConfig | undefined;
    if (cfg === undefined) return options.defaultOutDir ? [options.defaultOutDir] : [];
    return collectCodegenOutputDirs({ project: { gen_dir: '' }, codegen: { ts: cfg } }, program).filter(d => d.length > 0);
  },
  getGeneratedSuffixes(options) {
    return collectTsGeneratedSuffixes(options.codegen as TsFamilyCodegenConfig | undefined);
  },
  emitProgram(input: EmitProgramInput<TsFamilyCompileOptions>): readonly EmittedFile[] {
    return emitTsFamilyFromBundle(input.bundle, input.options);
  },
};
