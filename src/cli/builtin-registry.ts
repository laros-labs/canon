/**
 * Single lazy registry loader for all built-in Canon 1.0 emitters and target plugins.
 *
 * Eliminates duplicated dynamic target import ladders across `cmd-codegen.ts`,
 * `codegen-check.ts`, and `check-targets.ts`.
 */

import {
  ACTIVE_TARGET_MEMBERS,
  type ActiveTarget,
} from '../core/canon_core.types.canon.ts';
import {
  canonicalTargetId,
  createDefaultEmitterRegistry,
  TargetRegistry,
  type CanonConfig,
  type CanonEmitter,
  type CanonTargetPlugin,
  type EmitterRegistry,
} from '../core/index.ts';

export type BuiltinEmitterId = 'ts' | 'js' | 'python' | 'rust' | 'json-schema' | 'markdown';
export type BuiltinTargetId = ActiveTarget;

export const BUILTIN_EMITTER_IDS: readonly BuiltinEmitterId[] = Object.freeze([
  'ts',
  'js',
  'python',
  'rust',
  'json-schema',
  'markdown',
]);

export const BUILTIN_TARGET_IDS: readonly ActiveTarget[] = ACTIVE_TARGET_MEMBERS;

/** Maps any built-in emitter id or alias to its canonical {@link BuiltinEmitterId}. */
export function resolveBuiltinEmitterKey(raw: string): BuiltinEmitterId | undefined {
  const clean = raw.trim().toLowerCase();
  if (clean === 'ts' || clean === 'typescript') return 'ts';
  if (clean === 'js' || clean === 'javascript' || clean === 'jsdoc') return 'js';
  if (clean === 'python' || clean === 'py') return 'python';
  if (clean === 'rust' || clean === 'rs') return 'rust';
  if (clean === 'json-schema' || clean === 'jsonschema') return 'json-schema';
  if (clean === 'markdown' || clean === 'md') return 'markdown';
  return undefined;
}

/** Maps any built-in language target id or alias to its canonical {@link BuiltinTargetId}. */
export function resolveBuiltinTargetKey(raw: string): BuiltinTargetId | undefined {
  const canon = canonicalTargetId(raw);
  if (canon === 'typescript' || canon === 'javascript' || canon === 'python' || canon === 'rust') {
    return canon;
  }
  return undefined;
}

/** Lazily imports one built-in {@link CanonEmitter} by canonical id. */
export async function loadBuiltinEmitter(id: BuiltinEmitterId): Promise<CanonEmitter> {
  switch (id) {
    case 'ts':
      return (await import('../targets/ts/family.ts')).tsFamilyEmitter as unknown as CanonEmitter;
    case 'js':
      return (await import('../targets/js/family.ts')).jsFamilyEmitter as unknown as CanonEmitter;
    case 'python':
      return (await import('../targets/python/family.ts')).pythonFamilyEmitter as unknown as CanonEmitter;
    case 'rust':
      return (await import('../targets/rust/family.ts')).rustFamilyEmitter as unknown as CanonEmitter;
    case 'json-schema':
      return (await import('../targets/json-schema/emitter.ts')).jsonSchemaEmitter;
    case 'markdown':
      return (await import('../targets/markdown/emitter.ts')).markdownEmitter;
  }
}

/**
 * Creates (or populates `existing`) an {@link EmitterRegistry} with built-in emitters.
 *
 * When `requestedIds` is omitted, all 6 built-in emitters are registered; otherwise
 * only built-in emitters matching `requestedIds` are lazily loaded.
 */
export async function createBuiltInEmitterRegistry(
  requestedIds?: readonly string[],
  existing?: EmitterRegistry,
): Promise<EmitterRegistry> {
  const registry = existing ?? createDefaultEmitterRegistry();
  const toLoad = new Set<BuiltinEmitterId>();
  if (requestedIds === undefined) {
    for (const id of BUILTIN_EMITTER_IDS) toLoad.add(id);
  } else {
    for (const raw of requestedIds) {
      const key = resolveBuiltinEmitterKey(raw);
      if (key !== undefined) toLoad.add(key);
    }
  }
  for (const id of toLoad) {
    if (!registry.has(id)) {
      registry.register(await loadBuiltinEmitter(id));
    }
  }
  return registry;
}

/** Lazily imports one built-in {@link CanonTargetPlugin} by id or alias. */
export async function loadBuiltinTargetPlugin(idOrAlias: string): Promise<CanonTargetPlugin | undefined> {
  const key = resolveBuiltinTargetKey(idOrAlias);
  if (key === undefined) return undefined;
  switch (key) {
    case 'typescript':
      return (await import('../targets/ts/plugin.ts')).tsTargetPlugin as unknown as CanonTargetPlugin;
    case 'javascript':
      return (await import('../targets/js/plugin.ts')).jsTargetPlugin as unknown as CanonTargetPlugin;
    case 'python':
      return (await import('../targets/python/plugin.ts')).pythonTargetPlugin as unknown as CanonTargetPlugin;
    case 'rust':
      return (await import('../targets/rust/plugin.ts')).rustTargetPlugin as unknown as CanonTargetPlugin;
  }
}

/** Creates a {@link TargetRegistry} populated with the requested (or all 4) built-in target plugins. */
export async function createBuiltInTargetRegistry(requestedIds?: readonly string[]): Promise<TargetRegistry> {
  const registry = new TargetRegistry();
  const toLoad = new Set<BuiltinTargetId>();
  if (requestedIds === undefined) {
    for (const id of BUILTIN_TARGET_IDS) toLoad.add(id);
  } else {
    for (const raw of requestedIds) {
      const key = resolveBuiltinTargetKey(raw);
      if (key !== undefined) toLoad.add(key);
    }
  }
  for (const id of toLoad) {
    const plugin = await loadBuiltinTargetPlugin(id);
    if (plugin !== undefined) registry.register(plugin);
  }
  return registry;
}

/**
 * Returns canonical ids of all registered emitters configured in `config` via `emitter.isConfigured(config)`
 * (falling back to built-in `config.codegen.<key>` presence when `isConfigured` is absent).
 */
export function resolveConfiguredCodegenTargetIds(config: CanonConfig, registry: EmitterRegistry): readonly string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const emitter of registry.list()) {
    const configured =
      emitter.isConfigured !== undefined
        ? emitter.isConfigured(config)
        : emitter.id === 'ts'
          ? config.codegen.ts !== undefined
          : emitter.id === 'js'
            ? config.codegen.js !== undefined
            : emitter.id === 'python'
              ? config.codegen.python !== undefined
              : emitter.id === 'rust'
                ? config.codegen.rust !== undefined
                : emitter.id === 'json-schema'
                  ? config.codegen.json_schema !== undefined
                  : emitter.id === 'markdown'
                    ? config.codegen.markdown !== undefined
                    : config.codegen.custom !== undefined && Object.hasOwn(config.codegen.custom, emitter.manifestKey ?? emitter.id);
    if (configured && !seen.has(emitter.id)) {
      seen.add(emitter.id);
      out.push(emitter.id);
    }
  }
  return out;
}
