import type { CanonConfig } from './config.ts';
import type { Diagnostic } from './diagnostics.ts';
import { isCanonEmitter, type CanonEmitter } from './emitter.ts';
import type { ProgramEnv } from './env.ts';
import { AliasRegistry, hasValidPluginIdentity } from './plugin-registry.ts';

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
  readonly previousPath?: string;
  readonly baseContent?: string;
  readonly headContent?: string;
}

export interface TargetCodeSurfaceContext {
  readonly program: ProgramEnv;
  readonly config: CanonConfig;
  readonly baseRef: string;
  readonly changedFiles: readonly ChangedSourceFile[];
  readonly workspaceFiles?: readonly SourceFileInput[];
}

export interface CodeSurfaceDelta {
  readonly newExports: readonly string[];
  readonly newTypes: readonly string[];
  readonly newTables: readonly string[];
  readonly warnings: readonly string[];
}

export interface TargetReuseSuggestion {
  readonly file: string;
  readonly exportName: string;
  readonly signature: string;
  readonly matchedTypes: readonly string[];
  readonly importHint?: string;
}

export interface TargetReuseContext {
  readonly program: ProgramEnv;
  readonly baseProgram: ProgramEnv;
  readonly config: CanonConfig;
  readonly workspaceRoot: string;
  readonly files: readonly SourceFileInput[];
  readonly changedFiles: readonly ChangedSourceFile[];
  readonly domainTypeNames: readonly string[];
  readonly mustReuseRefs: readonly { readonly area: string; readonly symbol: string }[];
  readonly forbidReimplementation: boolean;
}

export interface TargetReuseResult {
  readonly diagnostics: readonly Diagnostic[];
  readonly satisfiedMustReuseKeys: readonly string[];
  readonly suggestions: readonly TargetReuseSuggestion[];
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
  validateConfig?(config: CanonConfig): void;
  analyzeBoundaries?(ctx: TargetAnalysisContext): readonly Diagnostic[];
  analyzeHygiene?(ctx: TargetAnalysisContext): readonly Diagnostic[];
  analyzeCodeSurface?(ctx: TargetCodeSurfaceContext): CodeSurfaceDelta;
  analyzeReuse?(ctx: TargetReuseContext): TargetReuseResult;
}

export function isCanonTargetPlugin(value: unknown): value is CanonTargetPlugin {
  if (!hasValidPluginIdentity(value)) return false;
  if (value.emitter !== undefined && !isCanonEmitter(value.emitter)) return false;
  return (
    value.emitter !== undefined ||
    typeof value.validateConfig === 'function' ||
    typeof value.analyzeBoundaries === 'function' ||
    typeof value.analyzeHygiene === 'function' ||
    typeof value.analyzeCodeSurface === 'function' ||
    typeof value.analyzeReuse === 'function'
  );
}

/**
 * Registry of {@link CanonTargetPlugin} implementations keyed by id and alias.
 */
export class TargetRegistry {
  private readonly inner = new AliasRegistry<CanonTargetPlugin>({
    kindLabel: 'Target',
    duplicateNoun: 'plugin',
    invalidMessage:
      'Invalid CanonTargetPlugin: expected non-empty string "id" and at least one capability.',
    isValid: isCanonTargetPlugin,
  });

  register(plugin: CanonTargetPlugin, options?: { readonly override?: boolean }): this {
    this.inner.register(plugin, options);
    return this;
  }

  get(idOrAlias: string): CanonTargetPlugin | undefined {
    return this.inner.get(idOrAlias);
  }

  has(idOrAlias: string): boolean {
    return this.inner.has(idOrAlias);
  }

  list(): readonly CanonTargetPlugin[] {
    return this.inner.list();
  }

  clone(): TargetRegistry {
    const copy = new TargetRegistry();
    this.inner.copyInto(copy.inner);
    return copy;
  }
}
