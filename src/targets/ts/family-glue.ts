/**
 * Cohesive glue, codec, and runtime-root planning helpers for `src/targets/ts/family.ts`.
 *
 * Imports Core symbols exclusively from `../../core/emitter-sdk.ts`.
 */

import {
  collectExternDependentRules,
  collectWorkflowTypes,
  ensureAreaExternPlans,
  ensureAreaPortPlans,
  isTargetFeatureAllowed,
  relativePosixPath,
  resolveAreaAppCodec,
  resolveEmitterLockKey,
  resolveTsAppRuntimeDir,
  type AreaEnv,
  type CanonEmitter,
  type CodecOptions,
  type ContractSpecPlan,
  type EmitterOptionResolution,
  type EmitterResolveContext,
  type IrProgram,
  type PortPlan,
  type ProgramEnv,
  type TargetCacheContext,
  type TargetFamily,
  type TargetFeature,
} from '../../core/emitter-sdk.ts';
import { resolveCrossAreaImport } from './codegen/app-modular-imports.ts';
import { hasImportMappingForArea } from './codegen/dep-external.ts';
import type { TsGlueEmitOptions } from './codegen/glue-shared.ts';
import { typeContainsResult } from '../../core/emitter-sdk.ts';

export const TS_DEFAULT_APP_SUFFIX = '.canon.ts';

export function resolveTsAreaDir(areaName: string, defaultOutDir: string, areas: unknown): string {
  if (typeof areas === 'object' && areas !== null && !Array.isArray(areas)) {
    const map = areas as Record<string, unknown>;
    const areaDir = Object.hasOwn(map, areaName) ? map[areaName] : undefined;
    if (typeof areaDir === 'string') return areaDir.replace(/\\/g, '/').replace(/\/+$/g, '');
  }
  return defaultOutDir.replace(/\\/g, '/').replace(/\/+$/g, '');
}

export function joinDirFile(dir: string, fileName: string): string {
  return dir.length > 0 ? `${dir}/${fileName}` : fileName;
}

export function normalizeScriptTargetFeatures<T extends string>(params: {
  readonly family: TargetFamily;
  readonly targetName: string;
  readonly displayName: string;
  readonly featureOrder: readonly T[];
  readonly featureToCore: Readonly<Record<T, TargetFeature>>;
  readonly raw: unknown;
  readonly label?: string;
}): readonly T[] {
  const { family, targetName, displayName, featureOrder, featureToCore, raw } = params;
  const label = params.label ?? `${displayName} target "features"`;
  const allowedList = featureOrder.join(', ');
  if (raw === undefined) return ['app' as T];
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(`${label} must be a non-empty array of: ${allowedList}`);
  }
  const seen = new Set<T>();
  for (const item of raw) {
    if (typeof item !== 'string' || !Object.hasOwn(featureToCore, item)) {
      throw new Error(`Unsupported feature "${String(item)}" in ${label} for target "${targetName}" (allowed: ${allowedList})`);
    }
    const feat = item as T;
    if (!isTargetFeatureAllowed(family, featureToCore[feat])) {
      throw new Error(`Feature "${feat}" is not allowed for target family "${targetName}"`);
    }
    seen.add(feat);
  }
  return featureOrder.filter(f => seen.has(f));
}

export function buildScriptCacheFingerprint(
  ctx: TargetCacheContext,
  targetKey: 'typescript' | 'javascript',
  codegenKey: 'ts' | 'js',
): readonly string[] {
  return [
    JSON.stringify({
      target: ctx.config.targets?.[targetKey] ?? null,
      codegen: ctx.config.codegen[codegenKey] ?? null,
      codec: ctx.config.codec ?? null,
      boundaries: ctx.config.boundaries ?? null,
    }),
  ];
}

export function resolveScriptEmitterOptions<TFeat extends string, TOpts>(params: {
  readonly emitter: Pick<CanonEmitter<unknown>, 'id' | 'kind' | 'manifestKey'>;
  readonly ctx: EmitterResolveContext;
  readonly rawCfg: Readonly<{ readonly features?: readonly TFeat[] }> | undefined;
  readonly effCfg: Readonly<{ readonly features?: readonly TFeat[] }> | undefined;
  readonly normalize: (raw: unknown) => readonly TFeat[];
}): EmitterOptionResolution<TOpts> {
  const { emitter, ctx, rawCfg, effCfg, normalize } = params;
  const activeFeatures = normalize(ctx.cliFeatures ?? effCfg?.features ?? rawCfg?.features);
  const usedExplicitOutDir = ctx.usedExplicitOutDir === true;
  const rawRec = rawCfg as Readonly<Record<string, unknown>> | undefined;
  const effRec = effCfg as Readonly<Record<string, unknown>> | undefined;
  const hasWorkspaceRouting =
    rawRec !== undefined &&
    (typeof rawRec.out_dir === 'string' ||
      typeof rawRec.adapter_out_dir === 'string' ||
      (typeof rawRec.areas === 'object' && rawRec.areas !== null && !Array.isArray(rawRec.areas) && Object.keys(rawRec.areas).length > 0) ||
      (typeof effRec?.areas === 'object' && effRec.areas !== null && !Array.isArray(effRec.areas) && Object.keys(effRec.areas).length > 0) ||
      rawRec.auto_areas === true);
  const routedToWorkspace = !usedExplicitOutDir && hasWorkspaceRouting;
  const baseCodegen: Record<string, unknown> =
    effCfg !== undefined ? { ...(effCfg as unknown as Record<string, unknown>) } : {};
  if (usedExplicitOutDir) {
    delete baseCodegen.out_dir;
    delete baseCodegen.areas;
    delete baseCodegen.imports;
    delete baseCodegen.auto_areas;
    delete baseCodegen.auto_features;
    delete baseCodegen.auto_imports;
    delete baseCodegen.runtime_roots;
  }
  const codegen: Record<string, unknown> = {
    ...baseCodegen,
    features: activeFeatures,
  };
  const options = {
    features: activeFeatures,
    ...(ctx.config.codec !== undefined ? { codec: ctx.config.codec } : {}),
    ...(routedToWorkspace && ctx.defaultOutDir !== undefined ? { defaultOutDir: ctx.defaultOutDir } : {}),
    ...(!usedExplicitOutDir && ctx.packageJsonFiles !== undefined ? { packageJsonFiles: ctx.packageJsonFiles } : {}),
    ...(ctx.hostData?.skipRuntimeShake === true ? { skipRuntimeShake: true } : {}),
    codegen,
  } as TOpts;
  const manifestFeatures = rawCfg?.features;
  const sameFeat =
    manifestFeatures !== undefined &&
    ctx.cliFeatures !== undefined &&
    manifestFeatures.length === ctx.cliFeatures.length &&
    manifestFeatures.every(f => ctx.cliFeatures!.includes(f));
  const needScopedLock = usedExplicitOutDir || (ctx.cliFeatures !== undefined && !sameFeat);
  const lockKey = needScopedLock
    ? resolveEmitterLockKey(emitter, ctx.cliFeatures ?? manifestFeatures ?? activeFeatures)
    : (emitter.manifestKey ?? emitter.id);
  return {
    options,
    routedToWorkspace,
    lockKey,
    activeFeatures,
  };
}

export function externPlansForArea(
  area: AreaEnv,
  program: ProgramEnv,
  bundleExternPlans: ReadonlyMap<string, ReadonlyMap<string, ContractSpecPlan>> | undefined,
): readonly ContractSpecPlan[] {
  const fromBundle = bundleExternPlans?.get(area.areaName);
  if (fromBundle !== undefined) return [...fromBundle.values()];
  return [...ensureAreaExternPlans(area, program).values()];
}

export function portPlansForArea(
  area: AreaEnv,
  program: ProgramEnv,
  bundlePortPlans: ReadonlyMap<string, ReadonlyMap<string, PortPlan>> | undefined,
): readonly PortPlan[] {
  const fromBundle = bundlePortPlans?.get(area.areaName);
  if (fromBundle !== undefined) return [...fromBundle.values()];
  return [...ensureAreaPortPlans(area, program).values()];
}

export function buildTsGlueEmitOptions(params: {
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
  readonly rawCodegen: Readonly<Record<string, unknown>> | undefined;
  readonly defaultOutDir: string;
  readonly codec: CodecOptions | undefined;
  readonly emittedPaths: ReadonlySet<string>;
  readonly emittedContentByPath: ReadonlyMap<string, string>;
  readonly codegenCfg?: Readonly<Record<string, unknown>>;
  readonly targetFlavor?: 'typescript' | 'javascript';
}): TsGlueEmitOptions {
  const { area, program, rawCodegen, defaultOutDir, codec, emittedPaths, emittedContentByPath, codegenCfg, targetFlavor } = params;
  const cfg = codegenCfg ?? rawCodegen;
  const baseDir = typeof rawCodegen?.out_dir === 'string' ? rawCodegen.out_dir : defaultOutDir;
  const dir = resolveTsAreaDir(area.areaName, baseDir, rawCodegen?.areas);
  const appSuffix = typeof cfg?.file_suffix === 'string' ? cfg.file_suffix : TS_DEFAULT_APP_SUFFIX;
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
    const ownerDir = resolveTsAreaDir(ownerArea, baseDir, rawCodegen?.areas);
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
    const ownerDir = resolveTsAreaDir(ownerArea, baseDir, rawCodegen?.areas);
    const ownerFile = `${ownerArea}.${isInline ? 'contract' : 'types'}${appSuffix}`;
    const ownerPath = joinDirFile(ownerDir, ownerFile);
    const content = emittedContentByPath.get(ownerPath);
    if (content === undefined) return true;
    return new RegExp(`^export (?:type|interface) ${typeName}\\b`, 'm').test(content);
  };
  const areaMeta = resolveAreaAppCodec(area, codec, targetFlavor ?? 'typescript', program, {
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

export function computeEnsureCanonResultRoots(params: {
  readonly program: ProgramEnv;
  readonly ir: IrProgram;
  readonly bundleExternPlans: ReadonlyMap<string, ReadonlyMap<string, ContractSpecPlan>> | undefined;
  readonly bundlePortPlans: ReadonlyMap<string, ReadonlyMap<string, PortPlan>> | undefined;
  readonly rawCodegen: Readonly<Record<string, unknown>> | undefined;
  readonly defaultOutDir: string;
  readonly hasPort: boolean;
  readonly hasApp: boolean;
}): ReadonlySet<string> {
  const { program, ir, bundleExternPlans, bundlePortPlans, rawCodegen, defaultOutDir, hasPort, hasApp } = params;
  const roots = new Set<string>();
  const baseDir = typeof rawCodegen?.out_dir === 'string' ? rawCodegen.out_dir : defaultOutDir;
  const rtRoots = Array.isArray(rawCodegen?.runtime_roots) ? (rawCodegen.runtime_roots as readonly string[]) : [];
  for (const area of program.areaOrder) {
    const extPlans = externPlansForArea(area, program, bundleExternPlans);
    const extRules = extPlans.length > 0 ? collectExternDependentRules(area, program, extPlans) : [];
    const extUsesResult =
      extPlans.some(p => p.params.some(pr => typeContainsResult(pr.type)) || typeContainsResult(p.returnType)) ||
      extRules.some(r => r.params.some(pr => typeContainsResult(pr.type)) || typeContainsResult(r.returnType));
    const portPlans = hasPort ? portPlansForArea(area, program, bundlePortPlans) : [];
    const portUsesResult = portPlans.some(p =>
      p.ops.some(op => op.contract.params.some(pr => typeContainsResult(pr.type)) || typeContainsResult(op.contract.returnType)),
    );
    const workflows = hasApp ? (ir.areas.get(area.areaName)?.workflows ?? []) : [];
    const wfUsesResult = workflows.length > 0 && collectWorkflowTypes(workflows).some(t => typeContainsResult(t));
    if (extUsesResult || portUsesResult || wfUsesResult) {
      const dir = resolveTsAreaDir(area.areaName, baseDir, rawCodegen?.areas);
      roots.add(resolveTsAppRuntimeDir(dir, rtRoots));
    }
  }
  return roots;
}
