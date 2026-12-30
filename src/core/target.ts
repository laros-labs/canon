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
 * Pure runtime and workspace capability metadata declared by every {@link CanonTargetPlugin}.
 */
export interface TargetRuntimeCapabilities {
  readonly bindsQualifier: string;
  readonly sourceExtensions: readonly string[];
  readonly skipDirs?: readonly string[];
  readonly supportsLiveTests: boolean;
  readonly supportsAdapters: boolean;
  readonly supportsWorkflows: boolean;
  readonly supportsConcurrency: boolean;
}

/**
 * Context passed to {@link CanonTargetPlugin.cacheInputFingerprint} for check-cache invalidation.
 */
export interface TargetCacheContext {
  readonly program: ProgramEnv;
  readonly config: CanonConfig;
  readonly workspaceRoot: string;
  readonly files?: readonly SourceFileInput[];
}

/**
 * Language-specific target plugin interface pairing a canonical {@link CanonEmitter}
 * and {@link TargetRuntimeCapabilities} with code boundary, hygiene, and surface analyzers.
 */
export interface CanonTargetPlugin<TOptions = Readonly<Record<string, unknown>>> {
  readonly id: string;
  readonly aliases?: readonly string[];
  readonly description?: string;
  readonly emitter: CanonEmitter<TOptions>;
  readonly runtime: TargetRuntimeCapabilities;
  validateConfig?(config: CanonConfig): void;
  analyzeBoundaries?(ctx: TargetAnalysisContext): readonly Diagnostic[];
  analyzeHygiene?(ctx: TargetAnalysisContext): readonly Diagnostic[];
  analyzeCodeSurface?(ctx: TargetCodeSurfaceContext): CodeSurfaceDelta;
  analyzeReuse?(ctx: TargetReuseContext): TargetReuseResult;
  cacheInputFingerprint?(ctx: TargetCacheContext): readonly string[];
}

function isTargetRuntimeCapabilities(value: unknown): value is TargetRuntimeCapabilities {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  if (typeof obj.bindsQualifier !== 'string' || obj.bindsQualifier.trim().length === 0) return false;
  if (!Array.isArray(obj.sourceExtensions) || obj.sourceExtensions.some(ext => typeof ext !== 'string' || ext.trim().length === 0)) {
    return false;
  }
  if (obj.skipDirs !== undefined && (!Array.isArray(obj.skipDirs) || obj.skipDirs.some(d => typeof d !== 'string'))) {
    return false;
  }
  return (
    typeof obj.supportsLiveTests === 'boolean' &&
    typeof obj.supportsAdapters === 'boolean' &&
    typeof obj.supportsWorkflows === 'boolean' &&
    typeof obj.supportsConcurrency === 'boolean'
  );
}

export function isCanonTargetPlugin(value: unknown): value is CanonTargetPlugin {
  if (!hasValidPluginIdentity(value)) return false;
  if (!isCanonEmitter(value.emitter)) return false;
  if (!isTargetRuntimeCapabilities(value.runtime)) return false;
  return true;
}

const BUILTIN_CLAUSE_QUALIFIERS = Object.freeze({
  typescript: 'for_typescript',
  javascript: 'for_javascript',
  python: 'for_python',
  rust: 'for_rust',
} as const);

type BuiltinActiveTarget = keyof typeof BUILTIN_CLAUSE_QUALIFIERS;

function isBuiltinActiveTarget(value: string): value is BuiltinActiveTarget {
  return Object.hasOwn(BUILTIN_CLAUSE_QUALIFIERS, value);
}

/**
 * Normalizes built-in language target identifiers and aliases into canonical `for <target>` qualifiers.
 */
export function canonicalTargetId(raw: string): string {
  const clean = raw.trim().toLowerCase();
  if (clean === 'ts' || clean === 'typescript') return 'typescript';
  if (clean === 'js' || clean === 'javascript' || clean === 'jsdoc') return 'javascript';
  if (clean === 'py' || clean === 'python') return 'python';
  if (clean === 'rs' || clean === 'rust') return 'rust';
  return clean;
}

/** Returns `true` when `raw` matches any known built-in Canon language target alias. */
export function isKnownTargetAlias(raw: string): boolean {
  return isBuiltinActiveTarget(canonicalTargetId(raw));
}

function matchCanonicalTargets(canonClause: string | undefined, canonActive: string): boolean {
  if (isBuiltinActiveTarget(canonActive) && (canonClause === undefined || isBuiltinActiveTarget(canonClause))) {
    const q = canonClause === undefined ? 'unqualified' : BUILTIN_CLAUSE_QUALIFIERS[canonClause];
    return clauseMatchesTargetPolicy(q, canonActive);
  }
  return canonClause === undefined || canonClause === canonActive;
}

/** Returns `true` when a `binds ...` clause's optional `for <target>` applies to `activeTarget`. */
export function clauseMatchesTarget(clauseTarget: string | undefined, activeTarget: string): boolean {
  const canonActive = canonicalTargetId(activeTarget);
  const canonClause = clauseTarget === undefined ? undefined : canonicalTargetId(clauseTarget);
  return matchCanonicalTargets(canonClause, canonActive);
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

/**
 * Registry of {@link CanonTargetPlugin} implementations keyed by id and alias.
 */
export class TargetRegistry {
  private readonly inner = new AliasRegistry<CanonTargetPlugin>({
    kindLabel: 'Target',
    duplicateNoun: 'plugin',
    invalidMessage: 'Invalid CanonTargetPlugin: expected non-empty string "id", valid "emitter", and "runtime" capabilities.',
    isValid: isCanonTargetPlugin,
  });

  register<TOptions = Readonly<Record<string, unknown>>>(
    plugin: CanonTargetPlugin<TOptions>,
    options?: { readonly override?: boolean },
  ): this {
    this.inner.register(plugin as unknown as CanonTargetPlugin, options);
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

  /** Resolves a registered plugin's canonical qualifier (or falls back to built-in `canonicalTargetId`). */
  canonicalId(raw: string): string {
    const trimmed = raw.trim();
    const found = this.inner.get(trimmed) ?? this.inner.get(trimmed.toLowerCase());
    if (found !== undefined) return found.runtime.bindsQualifier || found.id;
    return canonicalTargetId(trimmed);
  }

  /** Matches a `for <target>` clause against `activeTarget` using registered plugins and generated `clauseMatchesTargetPolicy`. */
  clauseMatchesTarget(clauseTarget: string | undefined, activeTarget: string): boolean {
    const canonActive = this.canonicalId(activeTarget);
    const canonClause = clauseTarget === undefined ? undefined : this.canonicalId(clauseTarget);
    return matchCanonicalTargets(canonClause, canonActive);
  }

  clone(): TargetRegistry {
    const copy = new TargetRegistry();
    this.inner.copyInto(copy.inner);
    return copy;
  }
}
