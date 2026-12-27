import { clauseMatchesTargetPolicy } from './canon_core.rules.canon.ts';
import type { CanonConfig } from './config.ts';
import type { Diagnostic } from './diagnostics.ts';
import { isCanonEmitter, type CanonEmitter } from './emitter.ts';
import { isExternalArea, type ProgramEnv } from './env.ts';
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
  readonly skipImportBoundaries?: boolean;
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
  readonly workspaceRoot?: string;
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
export function canonicalTargetId(raw: string): string {
  const clean = raw.trim().toLowerCase();
  if (clean === 'ts' || clean === 'typescript') {
    return 'typescript';
  }
  if (clean === 'py' || clean === 'python') {
    return 'python';
  }
  if (clean === 'rs' || clean === 'rust') {
    return 'rust';
  }
  return clean;
}

/** Returns `true` when `raw` matches any known built-in Canon target/emitter alias. */
export function isKnownTargetAlias(raw: string): boolean {
  const canon = canonicalTargetId(raw);
  return canon === 'typescript' || canon === 'python' || canon === 'rust';
}

/** Returns `true` when a `binds ...` clause's optional `for <target>` applies to `activeTarget`. */
export function clauseMatchesTarget(clauseTarget: string | undefined, activeTarget: string): boolean {
  const canonActive = canonicalTargetId(activeTarget);
  const canonClause = clauseTarget === undefined ? undefined : canonicalTargetId(clauseTarget);
  if (
    (canonActive === 'typescript' || canonActive === 'python' || canonActive === 'rust') &&
    (canonClause === undefined || canonClause === 'typescript' || canonClause === 'python' || canonClause === 'rust')
  ) {
    const q =
      canonClause === undefined
        ? 'unqualified'
        : canonClause === 'typescript'
          ? 'for_typescript'
          : canonClause === 'python'
            ? 'for_python'
            : 'for_rust';
    return clauseMatchesTargetPolicy(q, canonActive);
  }
  return canonClause === undefined || canonClause === canonActive;
}

/** Resolves ordered deduplicated workspace targets from `--target` overrides or `canon.toml`. */
export function resolveWorkspaceTargets(config: CanonConfig, overrideTargets?: readonly string[]): readonly string[] {
  const raw =
    overrideTargets !== undefined && overrideTargets.length > 0
      ? overrideTargets
      : config.project.targets !== undefined && config.project.targets.length > 0
        ? config.project.targets
        : [config.project.target];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const t of raw) {
    const canon = canonicalTargetId(t);
    if (seen.has(canon)) continue;
    seen.add(canon);
    out.push(t);
  }
  return out.length > 0 ? out : [config.project.target];
}

/** Scopes `program.areaOrder` to `allowedAreas` plus any external dependency areas, preserving object identity when unchanged. */
export function scopeProgramAreas(program: ProgramEnv, allowedAreas: ReadonlySet<string>): ProgramEnv {
  const nextOrder = program.areaOrder.filter(a => allowedAreas.has(a.areaName) || isExternalArea(a));
  if (nextOrder.length === program.areaOrder.length) return program;
  return { ...program, areaOrder: nextOrder };
}

/** Joins a POSIX directory prefix and filename without producing duplicate or leading slashes. */
export function joinDir(dir: string, file: string): string {
  const clean = dir.replace(/\/+$/, '');
  return clean.length > 0 ? `${clean}/${file}` : file;
}

export class TargetRegistry {
  private readonly inner = new AliasRegistry<CanonTargetPlugin>({
    kindLabel: 'Target',
    duplicateNoun: 'plugin',
    invalidMessage: 'Invalid CanonTargetPlugin: expected non-empty string "id" and at least one capability.',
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
