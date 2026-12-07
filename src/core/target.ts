import type { CanonConfig } from './config.ts';
import type { Diagnostic } from './diagnostics.ts';
import { isCanonEmitter, type CanonEmitter } from './emitter.ts';
import type { ProgramEnv } from './env.ts';

/**
 * In-memory source file passed to language target analyzers without requiring filesystem I/O inside `src/core/`.
 */
export interface SourceFileInput {
  readonly path: string;
  readonly content: string;
}

export interface TargetAnalysisContext {
  readonly program: ProgramEnv;
  readonly config: CanonConfig;
  readonly workspaceRoot: string;
  readonly files: readonly SourceFileInput[];
}

export interface ChangedSourceFile {
  readonly path: string;
  readonly baseContent?: string;
  readonly headContent?: string;
}

export interface TargetCodeSurfaceContext {
  readonly program: ProgramEnv;
  readonly config: CanonConfig;
  readonly baseRef: string;
  readonly changedFiles: readonly ChangedSourceFile[];
}

export interface CodeSurfaceDelta {
  readonly newExports: readonly string[];
  readonly newTypes: readonly string[];
  readonly newTables: readonly string[];
  readonly warnings: readonly string[];
}

/**
 * Language-specific target plugin interface mirroring {@link CanonEmitter} for
 * code boundary checks, schema inspection, hygiene, and structural code surface diffs.
 */
export interface CanonTargetPlugin {
  readonly id: string;
  readonly aliases?: readonly string[];
  readonly description?: string;
  readonly emitter?: CanonEmitter;
  analyzeBoundaries?(ctx: TargetAnalysisContext): readonly Diagnostic[];
  analyzeHygiene?(ctx: TargetAnalysisContext): readonly Diagnostic[];
  analyzeCodeSurface?(ctx: TargetCodeSurfaceContext): CodeSurfaceDelta;
}

export function isCanonTargetPlugin(value: unknown): value is CanonTargetPlugin {
  if (value === null || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  if (typeof obj.id !== 'string' || obj.id.trim().length === 0) return false;
  if (obj.description !== undefined && typeof obj.description !== 'string') return false;
  if (obj.aliases !== undefined) {
    if (!Array.isArray(obj.aliases)) return false;
    for (const a of obj.aliases) {
      if (typeof a !== 'string' || a.trim().length === 0) return false;
    }
  }
  if (obj.emitter !== undefined && !isCanonEmitter(obj.emitter)) return false;
  return (
    obj.emitter !== undefined ||
    typeof obj.analyzeBoundaries === 'function' ||
    typeof obj.analyzeHygiene === 'function' ||
    typeof obj.analyzeCodeSurface === 'function'
  );
}

/**
 * Registry of {@link CanonTargetPlugin} implementations keyed by id and alias.
 */
export class TargetRegistry {
  private readonly targetsById = new Map<string, CanonTargetPlugin>();
  private readonly aliasToId = new Map<string, string>();

  register(plugin: CanonTargetPlugin, options?: { readonly override?: boolean }): this {
    if (!isCanonTargetPlugin(plugin)) {
      throw new Error(
        'Invalid CanonTargetPlugin: expected non-empty string "id" and at least one capability.',
      );
    }
    const override = options?.override === true;
    const id = plugin.id;
    const aliases = [...new Set(plugin.aliases ?? [])].filter((a) => a !== id);

    const aliasOwner = this.aliasToId.get(id);
    if (aliasOwner !== undefined) {
      throw new Error(
        `Target id "${id}" conflicts with existing alias for target "${aliasOwner}".`,
      );
    }
    if (!override && this.targetsById.has(id)) {
      throw new Error(`Target plugin "${id}" is already registered.`);
    }

    for (const alias of aliases) {
      const existingOwner = this.targetsById.has(alias) ? alias : this.aliasToId.get(alias);
      if (existingOwner !== undefined && (!override || existingOwner !== id)) {
        throw new Error(
          `Target alias "${alias}" for "${id}" conflicts with existing target "${existingOwner}".`,
        );
      }
    }

    if (override && this.targetsById.has(id)) {
      for (const [alias, owner] of [...this.aliasToId.entries()]) {
        if (owner === id) this.aliasToId.delete(alias);
      }
    }

    this.targetsById.set(id, plugin);
    for (const alias of aliases) {
      this.aliasToId.set(alias, id);
    }
    return this;
  }

  get(idOrAlias: string): CanonTargetPlugin | undefined {
    const direct = this.targetsById.get(idOrAlias);
    if (direct !== undefined) return direct;
    const mapped = this.aliasToId.get(idOrAlias);
    return mapped !== undefined ? this.targetsById.get(mapped) : undefined;
  }

  has(idOrAlias: string): boolean {
    return this.get(idOrAlias) !== undefined;
  }

  list(): readonly CanonTargetPlugin[] {
    return [...this.targetsById.values()];
  }

  clone(): TargetRegistry {
    const copy = new TargetRegistry();
    for (const p of this.targetsById.values()) copy.register(p);
    return copy;
  }
}
