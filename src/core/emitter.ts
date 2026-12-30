import {
  emittedPathOk,
  emittedPathsUnique,
  emitterAcceptsManifestCustom,
  emitterIsFeatureScopedLock,
  emitterSupportsFeatures,
} from './canon_registry.rules.canon.ts';
import type { EmitterKind } from './canon_registry.types.canon.ts';
import { ensureAreaExternPlans } from './checker/extern-check.ts';
import { ensureAreaPortPlans } from './checker/port-check.ts';
import type { CodecOptions } from './config-codec.ts';
import type { CanonConfig } from './config.ts';
import type { AreaEnv, ProgramEnv } from './env.ts';
import type { ContractSpecPlan } from './glue/contracts.ts';
import type { PortPlan } from './glue/port-plan.ts';
import { lowerProgram } from './ir/lower.ts';
import type { OperationId, WirePlan } from './ir/plan-types.ts';
import { resolveWirePlan } from './ir/plan-wire.ts';
import type { IrProgram } from './ir/types.ts';
import { AliasRegistry, hasValidPluginIdentity } from './plugin-registry.ts';
import type { TomlValue } from './toml.ts';

export type { EmitterKind };

/**
 * Declares the composable feature vocabulary supported by a {@link CanonEmitter}.
 */
export interface EmitterFeatureSpec<TFeature extends string = string> {
  readonly supported: readonly TFeature[];
  readonly defaults: readonly TFeature[];
  readonly autoDerive?: boolean;
}

/**
 * Context passed to {@link CanonEmitter.resolveOptions} when computing effective
 * per-target emission options, routing mode, and `canon.lock.json` key.
 */
export interface EmitterResolveContext {
  readonly config: CanonConfig;
  readonly program: ProgramEnv;
  readonly usedExplicitOutDir?: boolean;
  readonly cliOutDir?: string;
  readonly cliFeatures?: readonly string[];
  readonly cliOverrides?: Readonly<Record<string, unknown>>;
  readonly defaultOutDir?: string;
  readonly packageJsonFiles?: ReadonlyMap<string, string>;
  readonly hostData?: Readonly<Record<string, unknown>>;
}

/**
 * Normalized options and workspace routing metadata returned by {@link CanonEmitter.resolveOptions}.
 */
export interface EmitterOptionResolution<TOptions = Readonly<Record<string, unknown>>> {
  readonly options: TOptions;
  readonly routedToWorkspace: boolean;
  readonly lockKey: string;
  readonly activeFeatures?: readonly string[];
}

/**
 * Pre-lowered Core bundle pushed into {@link CanonEmitter.emitProgram} so target
 * emitters never need deep `src/core/*` imports or redundant lowering passes.
 */
export interface EmitterProgramBundle {
  readonly program: ProgramEnv;
  readonly ir: IrProgram;
  readonly targetId?: string;
  readonly wirePlans: ReadonlyMap<string, WirePlan>;
  readonly externPlans: ReadonlyMap<string, ReadonlyMap<string, ContractSpecPlan>>;
  readonly portPlans: ReadonlyMap<string, ReadonlyMap<string, PortPlan>>;
  readonly codec?: CodecOptions;
}

/**
 * Single input object passed to {@link CanonEmitter.emitProgram}.
 */
export interface EmitProgramInput<TOptions = Readonly<Record<string, unknown>>> {
  readonly bundle: EmitterProgramBundle;
  readonly options?: TOptions;
}

/**
 * Per-area input passed to pluggable {@link CanonEmitter.emitArea} implementations.
 */
export interface EmitContext<TOptions = Readonly<Record<string, unknown>>> {
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
  readonly bundle?: EmitterProgramBundle;
  readonly options?: TOptions;
}

/**
 * Single generated file produced by an emitter relative to the output directory.
 */
export interface EmittedFile {
  readonly path: string;
  readonly content: string;
}

/**
 * Generic pluggable target-language or artifact emitter contract (Canon 1.0).
 *
 * Implementations must define a unique {@link id} and provide at least one of
 * {@link emitProgram} (preferred whole-program hook) or {@link emitArea} (per-area hook).
 */
export interface CanonEmitter<TOptions = Readonly<Record<string, unknown>>> {
  readonly id: string;
  readonly description?: string;
  readonly aliases?: readonly string[];
  readonly kind?: EmitterKind;
  readonly manifestKey?: string;
  readonly features?: EmitterFeatureSpec;
  readonly supportedOps?: ReadonlySet<OperationId>;
  isConfigured?(config: CanonConfig): boolean;
  parseManifestOptions?(raw: Readonly<Record<string, TomlValue>>): TOptions;
  resolveOptions?(ctx: EmitterResolveContext): EmitterOptionResolution<TOptions>;
  getOutputDirs?(options: TOptions, program?: ProgramEnv): readonly string[];
  getGeneratedSuffixes?(options: TOptions): readonly string[];
  emitProgram?(input: EmitProgramInput<TOptions>): readonly EmittedFile[];
  emitArea?(ctx: EmitContext<TOptions>): readonly EmittedFile[];
}

export interface TargetEmitOutput {
  readonly targetId: string;
  readonly files: readonly EmittedFile[];
}

export interface EmitProgramOptions {
  readonly targets?: readonly (string | CanonEmitter)[];
  readonly registry?: EmitterRegistry;
  readonly codec?: CodecOptions;
  readonly targetOptions?: Readonly<Record<string, unknown>>;
}

/** Returns whether an emitter kind permits composable feature flags (delegates to `canon_registry` spec). */
export function emitterSupportsFeatureFlags(kind: EmitterKind = 'emitter_language'): boolean {
  return emitterSupportsFeatures(kind);
}

/** Returns whether a lock key should be scoped by explicit feature names (delegates to `canon_registry` spec). */
export function isEmitterLockFeatureScoped(kind: EmitterKind, hasExplicitFeatures: boolean): boolean {
  return emitterIsFeatureScopedLock(kind, hasExplicitFeatures);
}

/** Returns whether an open `[codegen.<id>]` manifest table should route to `config.codegen.custom` (delegates to `canon_registry` spec). */
export function acceptsManifestCustomEmitter(isBuiltin: boolean, hasRegisteredEmitter: boolean): boolean {
  return emitterAcceptsManifestCustom(isBuiltin, hasRegisteredEmitter);
}

/** Computes the canonical `canon.lock.json` target key for an emitter and optional explicit features. */
export function resolveEmitterLockKey(
  emitter: Pick<CanonEmitter<unknown>, 'id' | 'kind' | 'manifestKey'>,
  explicitFeatures?: readonly string[],
): string {
  const baseKey = emitter.manifestKey ?? emitter.id;
  const kind: EmitterKind = emitter.kind ?? 'emitter_language';
  const hasExplicit = explicitFeatures !== undefined && explicitFeatures.length > 0;
  if (!isEmitterLockFeatureScoped(kind, hasExplicit)) return baseKey;
  const normalized = [...new Set(explicitFeatures!.map(f => f.trim()).filter(f => f.length > 0))].sort();
  return normalized.length > 0 ? `${baseKey}:${normalized.join(',')}` : baseKey;
}

/** Validates requested feature names against an emitter's declared {@link EmitterFeatureSpec}. */
export function validateEmitterFeatures(
  emitter: Pick<CanonEmitter<unknown>, 'id' | 'kind' | 'features'>,
  requestedFeatures: readonly string[],
  label = `emitter "${emitter.id}" features`,
): void {
  if (requestedFeatures.length === 0) return;
  const kind: EmitterKind = emitter.kind ?? 'emitter_language';
  if (!emitterSupportsFeatureFlags(kind) || emitter.features === undefined) {
    throw new Error(`Emitter "${emitter.id}" (kind "${kind}") does not support composable feature flags.`);
  }
  const supported = new Set(emitter.features.supported);
  for (const feat of requestedFeatures) {
    const trimmed = feat.trim();
    if (!supported.has(trimmed)) {
      const allowed = emitter.features.supported.map(f => `"${f}"`).join(', ');
      throw new Error(`Invalid ${label} entry ${JSON.stringify(feat)}: expected one of ${allowed}.`);
    }
  }
}

/** Resolves and parses custom `[codegen.<id>]` options for a registered non-builtin emitter. */
export function resolveCustomManifestOptions<TOptions>(
  emitter: CanonEmitter<TOptions>,
  customCodegen: Readonly<Record<string, Readonly<Record<string, TomlValue>>>> | undefined,
  isBuiltin = false,
): TOptions | undefined {
  if (customCodegen === undefined) return undefined;
  const key = emitter.manifestKey ?? emitter.id;
  const raw = Object.hasOwn(customCodegen, key) ? customCodegen[key] : undefined;
  if (raw === undefined) return undefined;
  if (!acceptsManifestCustomEmitter(isBuiltin, true)) return undefined;
  return emitter.parseManifestOptions !== undefined ? emitter.parseManifestOptions(raw) : (raw as unknown as TOptions);
}

/** Builds a pre-lowered {@link EmitterProgramBundle} once per checked program emission. */
export function buildEmitterProgramBundle(
  program: ProgramEnv,
  codec?: CodecOptions,
  targetId = 'typescript',
): EmitterProgramBundle {
  const ir = lowerProgram(program);
  const wirePlans = new Map<string, WirePlan>();
  const externPlans = new Map<string, ReadonlyMap<string, ContractSpecPlan>>();
  const portPlans = new Map<string, ReadonlyMap<string, PortPlan>>();
  for (const area of program.areaOrder) {
    wirePlans.set(area.areaName, resolveWirePlan(area, program, codec, targetId));
    externPlans.set(area.areaName, ensureAreaExternPlans(area, program));
    portPlans.set(area.areaName, ensureAreaPortPlans(area, program));
  }
  return {
    program,
    ir,
    targetId,
    wirePlans,
    externPlans,
    portPlans,
    ...(codec !== undefined ? { codec } : {}),
  };
}

/**
 * Validates that an emitted file path is a safe relative POSIX path under `--out-dir`.
 */
export function validateEmittedPath(relPath: string): void {
  const segments = relPath.split('/');
  const hasDrive = /^[A-Za-z]:/.test(relPath);
  if (!relPath.endsWith('/') && !relPath.startsWith('/') && emittedPathOk(relPath, segments, hasDrive)) return;
  if (relPath.length === 0) {
    throw new Error('Emitted file path cannot be empty.');
  }
  if (relPath.includes('\0')) {
    throw new Error(`Emitted file path "${relPath}" cannot contain NUL bytes.`);
  }
  if (relPath.includes('\\')) {
    throw new Error(`Emitted file path "${relPath}" must use forward slashes ("/"), not backslashes.`);
  }
  if (relPath.startsWith('/')) {
    throw new Error(`Emitted file path "${relPath}" must be relative (cannot start with "/").`);
  }
  if (/^[A-Za-z]:/.test(relPath)) {
    throw new Error(`Emitted file path "${relPath}" must be relative (cannot contain a drive prefix).`);
  }
  if (relPath.endsWith('/')) {
    throw new Error(`Emitted file path "${relPath}" must name a file (cannot end with "/").`);
  }
  for (const seg of segments) {
    if (seg.length === 0 || seg === '.' || seg === '..') {
      throw new Error(`Emitted file path "${relPath}" contains invalid path segment "${seg}".`);
    }
  }
}

/**
 * Runtime type guard verifying that an unknown value satisfies {@link CanonEmitter}.
 */
export function isCanonEmitter(value: unknown): value is CanonEmitter {
  if (!hasValidPluginIdentity(value)) return false;
  const hasArea = typeof value.emitArea === 'function';
  const hasProgram = typeof value.emitProgram === 'function';
  return hasArea || hasProgram;
}

/**
 * Registry of named {@link CanonEmitter} targets and their aliases.
 */
export class EmitterRegistry {
  private readonly inner = new AliasRegistry<CanonEmitter>({
    kindLabel: 'Emitter',
    duplicateNoun: 'target',
    invalidMessage: 'Invalid CanonEmitter: expected non-empty string "id" and at least one of emitArea or emitProgram.',
    isValid: isCanonEmitter,
  });

  register<TOptions = Readonly<Record<string, unknown>>>(
    emitter: CanonEmitter<TOptions>,
    options?: { readonly override?: boolean },
  ): this {
    this.inner.register(emitter as unknown as CanonEmitter, options);
    return this;
  }

  get(idOrAlias: string): CanonEmitter | undefined {
    return this.inner.get(idOrAlias);
  }

  has(idOrAlias: string): boolean {
    return this.inner.has(idOrAlias);
  }

  resolveAlias(idOrAlias: string): string | undefined {
    return this.inner.get(idOrAlias)?.id;
  }

  list(): readonly CanonEmitter[] {
    return this.inner.list();
  }

  listByKind(kind: EmitterKind): readonly CanonEmitter[] {
    return this.inner.list().filter(e => (e.kind ?? 'emitter_language') === kind);
  }

  clone(): EmitterRegistry {
    const copy = new EmitterRegistry();
    this.inner.copyInto(copy.inner);
    return copy;
  }
}

function validateOptionFeatureBag(emitter: CanonEmitter<unknown>, bag: unknown, prefix: string): void {
  if (bag === null || typeof bag !== 'object' || Array.isArray(bag)) return;
  const obj = bag as Record<string, unknown>;
  if (Array.isArray(obj.features)) {
    validateEmitterFeatures(
      emitter,
      obj.features.filter((f): f is string => typeof f === 'string'),
      `${prefix}.features`,
    );
  }
  if (obj.area_features !== null && typeof obj.area_features === 'object' && !Array.isArray(obj.area_features)) {
    for (const [areaName, list] of Object.entries(obj.area_features as Record<string, unknown>)) {
      if (Array.isArray(list)) {
        validateEmitterFeatures(
          emitter,
          list.filter((f): f is string => typeof f === 'string'),
          `${prefix}.area_features.${areaName}`,
        );
      }
    }
  }
}

function extractOptionCodec(targetOpts: unknown): CodecOptions | undefined {
  if (targetOpts === null || typeof targetOpts !== 'object' || Array.isArray(targetOpts)) return undefined;
  const candidate = (targetOpts as Record<string, unknown>).codec;
  return candidate !== null && typeof candidate === 'object' && !Array.isArray(candidate) ? (candidate as CodecOptions) : undefined;
}

/**
 * Emits all requested targets for a checked {@link ProgramEnv} using the supplied registry.
 *
 * Builds an {@link EmitterProgramBundle} once per emission, validates requested features
 * against `emitter.features.supported`, and invokes `emitProgram` (preferred) or `emitArea`
 * (never both).
 */
export function emitWithRegistry(
  program: ProgramEnv,
  registry: EmitterRegistry,
  options?: Omit<EmitProgramOptions, 'registry'>,
): readonly TargetEmitOutput[] {
  const requestedTargets = options?.targets ?? ['ts'];
  const resolvedEmitters: CanonEmitter<unknown>[] = [];
  const seenTargetIds = new Set<string>();

  for (const target of requestedTargets) {
    let resolved: CanonEmitter<unknown>;
    if (typeof target === 'string') {
      const found = registry.get(target);
      if (found === undefined) {
        const available = registry
          .list()
          .map(e => e.id)
          .join(', ');
        throw new Error(`Unknown emitter target "${target}". Available target(s): ${available || '(none)'}.`);
      }
      resolved = found;
    } else {
      if (!isCanonEmitter(target)) {
        throw new Error('Invalid inline CanonEmitter: expected non-empty string "id" and at least one of emitArea or emitProgram.');
      }
      resolved = target;
    }
    if (!seenTargetIds.has(resolved.id)) {
      seenTargetIds.add(resolved.id);
      resolvedEmitters.push(resolved);
    }
  }

  let sharedBase:
    | {
        readonly ir: IrProgram;
        readonly externPlans: ReadonlyMap<string, ReadonlyMap<string, ContractSpecPlan>>;
        readonly portPlans: ReadonlyMap<string, ReadonlyMap<string, PortPlan>>;
      }
    | undefined;
  const seenPaths = new Map<string, string>();
  const outputs: TargetEmitOutput[] = [];

  for (const emitter of resolvedEmitters) {
    const targetOpts = options?.targetOptions?.[emitter.id];
    if (targetOpts !== undefined) {
      validateOptionFeatureBag(emitter, targetOpts, `targetOptions.${emitter.id}`);
      if (targetOpts !== null && typeof targetOpts === 'object' && 'codegen' in (targetOpts as Record<string, unknown>)) {
        validateOptionFeatureBag(emitter, (targetOpts as Record<string, unknown>).codegen, `targetOptions.${emitter.id}.codegen`);
      }
    }

    if (sharedBase === undefined) {
      const ir = lowerProgram(program);
      const externPlans = new Map<string, ReadonlyMap<string, ContractSpecPlan>>();
      const portPlans = new Map<string, ReadonlyMap<string, PortPlan>>();
      for (const area of program.areaOrder) {
        externPlans.set(area.areaName, ensureAreaExternPlans(area, program));
        portPlans.set(area.areaName, ensureAreaPortPlans(area, program));
      }
      sharedBase = { ir, externPlans, portPlans };
    }
    const optCodec = extractOptionCodec(targetOpts);
    const effectiveCodec = optCodec ?? options?.codec;
    const wirePlans = new Map<string, WirePlan>();
    for (const area of program.areaOrder) {
      wirePlans.set(area.areaName, resolveWirePlan(area, program, effectiveCodec, emitter.id));
    }
    const bundle: EmitterProgramBundle = {
      program,
      ir: sharedBase.ir,
      targetId: emitter.id,
      wirePlans,
      externPlans: sharedBase.externPlans,
      portPlans: sharedBase.portPlans,
      ...(effectiveCodec !== undefined ? { codec: effectiveCodec } : {}),
    };

    const targetFiles: EmittedFile[] = [];
    const recordFile = (file: EmittedFile): void => {
      validateEmittedPath(file.path);
      const prevTarget = seenPaths.get(file.path);
      if (prevTarget !== undefined) {
        throw new Error(
          `Duplicate emitted file path "${file.path}" produced by target "${emitter.id}" (already emitted by "${prevTarget}").`,
        );
      }
      seenPaths.set(file.path, emitter.id);
      targetFiles.push(file);
    };

    if (emitter.emitProgram !== undefined) {
      const opts = targetOpts as Readonly<Record<string, unknown>> | undefined;
      for (const f of emitter.emitProgram({ bundle, ...(opts !== undefined ? { options: opts } : {}) })) {
        recordFile(f);
      }
    } else if (emitter.emitArea !== undefined) {
      const opts = targetOpts as Readonly<Record<string, unknown>> | undefined;
      for (const area of program.areaOrder) {
        for (const f of emitter.emitArea({ area, program, bundle, ...(opts !== undefined ? { options: opts } : {}) })) {
          recordFile(f);
        }
      }
    }

    outputs.push({ targetId: emitter.id, files: targetFiles });
  }

  if (!emittedPathsUnique(outputs.flatMap(o => o.files.map(f => f.path)))) {
    throw new Error('Duplicate emitted file path.');
  }
  return outputs;
}
