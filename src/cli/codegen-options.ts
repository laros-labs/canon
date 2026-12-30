/**
 * CLI codegen option resolution & open `[codegen.<custom>]` validation helpers.
 *
 * Extracted from `codegen-check.ts` to keep every CLI source file well under 600 lines.
 */

import {
  acceptsManifestCustomEmitter,
  BUILTIN_CODEGEN_KEYS,
  resolveCustomManifestOptions,
  type CanonConfig,
  type EmitterRegistry,
  type EmitterResolveContext,
  type ProgramEnv,
} from '../core/index.ts';
import { tsAppOutRootMode } from '../targets/ts/canon_typescript.rules.canon.ts';
import { collectDiskPackageJsonFiles } from '../targets/ts/workspace-pkg-files.ts';
import { CLI_DOC_ROUTING_POLICY, collectWorkspaceToolchainSnapshot } from './doc-routing-fs.ts';
import { resolveCodegenLockTargetKey } from './generated-lock.ts';

/** Validates that every `[codegen.<custom>]` key in `config` is claimed by a registered emitter. */
export function validateCustomCodegenTables(
  config: CanonConfig | undefined,
  registry: EmitterRegistry,
): { readonly ok: true } | { readonly ok: false; readonly error: string } {
  const custom = config?.codegen.custom;
  if (custom === undefined) return { ok: true };
  const registeredKeys = new Set<string>();
  for (const e of registry.list()) {
    registeredKeys.add(e.id);
    if (e.manifestKey !== undefined) registeredKeys.add(e.manifestKey);
    for (const a of e.aliases ?? []) registeredKeys.add(a);
  }
  for (const key of Object.keys(custom).sort()) {
    const isBuiltin = BUILTIN_CODEGEN_KEYS.has(key);
    const hasEmitter = registeredKeys.has(key);
    if (!isBuiltin && !acceptsManifestCustomEmitter(false, hasEmitter)) {
      return {
        ok: false,
        error: `Unknown "[codegen.${key}]" table in canon.toml: no registered emitter owns "${key}". Pass "--emitter <module>" or remove "[codegen.${key}]".`,
      };
    }
  }
  return { ok: true };
}

/** Builds per-family emitter options with matching `out_dir`/`areas` routing semantics. */
export function buildCodegenTargetOptions(
  config: CanonConfig,
  usedExplicitOutDir: boolean,
  usedExplicitFiles = false,
  workspaceRoot?: string,
): Readonly<Record<string, Readonly<Record<string, unknown>>>> {
  const stripRouting = <
    T extends {
      readonly out_dir?: string;
      readonly areas: Readonly<Record<string, string>>;
      readonly imports?: Readonly<Record<string, string>>;
      readonly auto_areas?: boolean;
      readonly auto_imports?: boolean;
    },
  >(
    cfg: T,
  ): Omit<T, 'out_dir'> & {
    readonly areas: Readonly<Record<string, string>>;
    readonly imports?: Readonly<Record<string, string>>;
    readonly auto_areas?: boolean;
    readonly auto_imports?: boolean;
  } => {
    const { out_dir: _drop, ...rest } = cfg;
    return {
      ...rest,
      areas: {},
      ...(rest.imports !== undefined ? { imports: {} } : {}),
      ...(rest.auto_areas !== undefined ? { auto_areas: false } : {}),
      ...(rest.auto_imports !== undefined ? { auto_imports: false } : {}),
    };
  };
  const needsFallbackDir = (
    cfg: { readonly out_dir?: string; readonly areas: Readonly<Record<string, string>>; readonly auto_areas?: boolean } | undefined,
  ): boolean =>
    !usedExplicitOutDir && cfg !== undefined && cfg.out_dir === undefined && (Object.keys(cfg.areas).length > 0 || cfg.auto_areas === true);

  const rawTs = config.codegen.ts;
  const tsCodegen = rawTs !== undefined && usedExplicitOutDir ? { ...stripRouting(rawTs), runtime_roots: [] } : rawTs;
  const rawPy = config.codegen.python;
  const pyCodegen = rawPy !== undefined && usedExplicitOutDir ? stripRouting(rawPy) : rawPy;
  const rawRust = config.codegen.rust;
  const rustCodegen = rawRust !== undefined && usedExplicitOutDir ? { ...stripRouting(rawRust), runtime_roots: [] } : rawRust;
  const rawJs = config.codegen.js;
  const jsCodegen = rawJs !== undefined && usedExplicitOutDir ? { ...stripRouting(rawJs), runtime_roots: [] } : rawJs;
  const rawJsonSchema = config.codegen.json_schema;
  const jsonSchemaCodegen =
    rawJsonSchema !== undefined && usedExplicitOutDir
      ? {
          ...(rawJsonSchema.json_schema !== undefined ? { json_schema: rawJsonSchema.json_schema } : {}),
          ...(rawJsonSchema.json_schema_recursion !== undefined ? { json_schema_recursion: rawJsonSchema.json_schema_recursion } : {}),
        }
      : rawJsonSchema;
  const rawMd = config.codegen.markdown;
  const mdCodegen =
    rawMd !== undefined && usedExplicitOutDir
      ? {
          ...rawMd,
          layout: 'repo' as const,
          out_dir: undefined,
          user_out_dir: undefined,
          auto_areas: false,
          areas: {},
          user_areas: {},
        }
      : rawMd;

  return {
    ts: {
      codec: config.codec,
      ...(tsCodegen !== undefined ? { codegen: tsCodegen } : {}),
      ...(needsFallbackDir(rawTs) ? { defaultOutDir: config.project.gen_dir } : {}),
      ...(usedExplicitFiles ? { skipRuntimeShake: true } : {}),
      ...(!usedExplicitOutDir && tsCodegen?.auto_imports === true && workspaceRoot !== undefined
        ? { packageJsonFiles: collectDiskPackageJsonFiles(workspaceRoot) }
        : {}),
    },
    js: {
      codec: config.codec,
      ...(jsCodegen !== undefined ? { codegen: jsCodegen } : {}),
      ...(needsFallbackDir(rawJs) ? { defaultOutDir: config.project.gen_dir } : {}),
      ...(usedExplicitFiles ? { skipRuntimeShake: true } : {}),
      ...(!usedExplicitOutDir && jsCodegen?.auto_imports === true && workspaceRoot !== undefined
        ? { packageJsonFiles: collectDiskPackageJsonFiles(workspaceRoot) }
        : {}),
    },
    python: {
      codec: config.codec,
      ...(pyCodegen !== undefined ? { codegen: pyCodegen } : {}),
      ...(needsFallbackDir(rawPy) ? { defaultOutDir: config.project.gen_dir } : {}),
    },
    rust: {
      codec: config.codec,
      ...(rustCodegen !== undefined ? { codegen: rustCodegen } : {}),
      ...(needsFallbackDir(rawRust) ? { defaultOutDir: config.project.gen_dir } : {}),
    },
    'json-schema': {
      codec: config.codec,
      ...(jsonSchemaCodegen !== undefined ? { codegen: jsonSchemaCodegen } : {}),
      ...(usedExplicitOutDir ? {} : { defaultOutDir: config.project.gen_dir }),
    },
    markdown: {
      codec: config.codec,
      ...(mdCodegen !== undefined ? { codegen: mdCodegen } : {}),
      ...(!usedExplicitOutDir ? { fullCodegen: config.codegen, defaultOutDir: config.project.gen_dir } : {}),
      projectDefaultTarget: config.project.target,
      usedCliOutDir: usedExplicitOutDir,
      ...(!usedExplicitOutDir && workspaceRoot !== undefined
        ? { workspaceToolchainSnapshot: collectWorkspaceToolchainSnapshot(workspaceRoot) }
        : {}),
      docRoutingPolicy: CLI_DOC_ROUTING_POLICY,
    },
  };
}

/** Returns true when a codegen target writes paths rooted at the workspace rather than `gen_dir`/`--out-dir`. */
export function isRoutedCodegenTarget(
  targetId: string,
  targetOptions: Readonly<Record<string, Readonly<Record<string, unknown>>>> | undefined,
  usedExplicitOutDir: boolean,
  routedByTarget?: ReadonlyMap<string, boolean>,
): boolean {
  if (routedByTarget?.has(targetId)) return routedByTarget.get(targetId)!;
  if (targetId === 'markdown') {
    if (usedExplicitOutDir) return false;
    const cfg = targetOptions?.markdown?.codegen as
      | {
          readonly layout?: string;
          readonly out_dir?: string;
          readonly user_out_dir?: string;
          readonly areas?: Readonly<Record<string, string>>;
          readonly user_areas?: Readonly<Record<string, string>>;
          readonly auto_areas?: boolean;
        }
      | undefined;
    if (cfg === undefined) return false;
    return (
      cfg.layout === 'package' ||
      cfg.out_dir !== undefined ||
      cfg.user_out_dir !== undefined ||
      Object.keys(cfg.areas ?? {}).length > 0 ||
      Object.keys(cfg.user_areas ?? {}).length > 0 ||
      cfg.auto_areas === true
    );
  }
  if (targetId === 'json-schema') {
    const cfg = targetOptions?.['json-schema']?.codegen as
      | { readonly out_dir?: string; readonly areas?: Readonly<Record<string, string>> }
      | undefined;
    return !usedExplicitOutDir && cfg !== undefined && (cfg.out_dir !== undefined || Object.keys(cfg.areas ?? {}).length > 0);
  }
  if (targetId !== 'ts' && targetId !== 'js' && targetId !== 'python' && targetId !== 'rust') return false;
  const cfg = targetOptions?.[targetId]?.codegen as
    { readonly out_dir?: string; readonly areas?: Readonly<Record<string, string>>; readonly auto_areas?: boolean } | undefined;
  return (
    tsAppOutRootMode(
      usedExplicitOutDir,
      cfg !== undefined && (cfg.out_dir !== undefined || Object.keys(cfg.areas ?? {}).length > 0 || cfg.auto_areas === true),
    ) === 'workspace_routed'
  );
}

export interface ResolvedRegistryCodegenOptions {
  readonly targetOptions: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly routedByTarget: ReadonlyMap<string, boolean>;
  readonly lockKeyByTarget: ReadonlyMap<string, string>;
}

/**
 * Resolves effective per-target options, routing mode, and lock keys via `emitter.resolveOptions`
 * (and `emitter.parseManifestOptions` for open `[codegen.<custom>]` tables).
 */
export function resolveCodegenOptionsForRegistry(params: {
  readonly config: CanonConfig;
  readonly program: ProgramEnv;
  readonly registry: EmitterRegistry;
  readonly targetIds: readonly string[];
  readonly usedExplicitOutDir: boolean;
  readonly usedExplicitFiles: boolean;
  readonly defaultOutDir: string;
  readonly cliOutDir?: string;
  readonly cliFeatures?: readonly string[];
  readonly cliOverrides?: Readonly<Record<string, unknown>>;
  readonly workspaceRoot?: string;
  readonly fallbackTargetOptions?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
}): ResolvedRegistryCodegenOptions {
  const {
    config,
    program,
    registry,
    targetIds,
    usedExplicitOutDir,
    usedExplicitFiles,
    defaultOutDir,
    cliOutDir,
    cliFeatures,
    cliOverrides,
    workspaceRoot,
    fallbackTargetOptions,
  } = params;
  const fallback =
    fallbackTargetOptions ?? buildCodegenTargetOptions(config, usedExplicitOutDir, usedExplicitFiles, workspaceRoot);
  const pkgFiles =
    !usedExplicitOutDir &&
    workspaceRoot !== undefined &&
    (config.codegen.ts?.auto_imports === true || config.codegen.js?.auto_imports === true)
      ? collectDiskPackageJsonFiles(workspaceRoot)
      : undefined;
  const hostData: Record<string, unknown> = {
    docRoutingPolicy: CLI_DOC_ROUTING_POLICY,
    ...(usedExplicitFiles ? { skipRuntimeShake: true } : {}),
    ...(!usedExplicitOutDir && workspaceRoot !== undefined
      ? { workspaceToolchainSnapshot: collectWorkspaceToolchainSnapshot(workspaceRoot) }
      : {}),
  };
  const ctx: EmitterResolveContext = {
    config,
    program,
    usedExplicitOutDir,
    defaultOutDir,
    ...(cliOutDir !== undefined ? { cliOutDir } : {}),
    ...(cliFeatures !== undefined ? { cliFeatures } : {}),
    ...(cliOverrides !== undefined ? { cliOverrides } : {}),
    ...(pkgFiles !== undefined ? { packageJsonFiles: pkgFiles } : {}),
    hostData,
  };

  const targetOptions: Record<string, Readonly<Record<string, unknown>>> = {};
  const routedByTarget = new Map<string, boolean>();
  const lockKeyByTarget = new Map<string, string>();

  for (const id of targetIds) {
    const emitter = registry.get(id);
    if (emitter === undefined) continue;
    if (emitter.resolveOptions !== undefined) {
      const res = emitter.resolveOptions(ctx);
      targetOptions[emitter.id] = res.options;
      routedByTarget.set(emitter.id, res.routedToWorkspace);
      lockKeyByTarget.set(emitter.id, res.lockKey);
      continue;
    }
    const isBuiltin = BUILTIN_CODEGEN_KEYS.has(emitter.manifestKey ?? emitter.id);
    const customOpts = resolveCustomManifestOptions(emitter, config.codegen.custom, isBuiltin);
    const baseOpts = customOpts ?? fallback[emitter.id] ?? { codec: config.codec };
    const mergedOpts =
      cliFeatures !== undefined && emitter.features !== undefined
        ? { ...baseOpts, features: cliFeatures }
        : baseOpts;
    targetOptions[emitter.id] = mergedOpts;
    routedByTarget.set(emitter.id, isRoutedCodegenTarget(emitter.id, { [emitter.id]: mergedOpts }, usedExplicitOutDir));
    const rawCg = (mergedOpts as { readonly codegen?: { readonly features?: unknown } }).codegen;
    const manifestFeatures = Array.isArray(rawCg?.features)
      ? rawCg.features.filter((f): f is string => typeof f === 'string')
      : undefined;
    lockKeyByTarget.set(
      emitter.id,
      resolveCodegenLockTargetKey(emitter.id, cliFeatures, manifestFeatures, usedExplicitOutDir, emitter),
    );
  }
  return { targetOptions, routedByTarget, lockKeyByTarget };
}
