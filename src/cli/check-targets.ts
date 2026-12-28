import {
  CanonConfigError,
  hasConfiguredBoundaries,
  isExternalArea,
  resolveWorkspaceTargets,
  type CanonConfig,
  type CanonTargetPlugin,
  type Diagnostic,
  type ProgramEnv,
} from '../core/index.ts';
import { resolveEffectiveHygienePreset, resolvePresetUnusedPubMode } from '../core/config-hygiene.ts';
import { hasExplicitGlueBudgetOverride } from '../core/glue/role-budgets.ts';
import { areaObligationsForOrigin } from '../core/canon_core.rules.canon.ts';
import { needsSourceDiscovery, shouldRunTargetAnalysis as shouldRunTargetAnalysisRule } from './canon_cli.rules.canon.ts';
import { computeTargetBoundariesCacheKey, computeTargetHygieneCacheKey, runCachedTargetStep, type CheckCacheStore } from './check-cache.ts';
import type { DepDigestInput } from './dependencies.ts';
import { collectWorkspaceTargetFiles, isPythonTargetId, isRustTargetId } from './workspace.ts';

export function hasTargetBindingsOrOwnership(program: ProgramEnv): boolean {
  return program.areaOrder.some(
    a =>
      !isExternalArea(a) &&
      areaObligationsForOrigin(a.origin ?? 'area_local').check_binds &&
      a.header.clauses.some(
        c =>
          c.kind === 'owns_code' ||
          c.kind === 'owns_glue' ||
          c.kind === 'owns_enum' ||
          c.kind === 'binds_schema' ||
          c.kind === 'binds_fn' ||
          c.kind === 'binds_adapter',
      ),
  );
}

export function shouldRunTargetAnalysis(hasConfigFile: boolean, program: ProgramEnv): boolean {
  return shouldRunTargetAnalysisRule(hasConfigFile, hasTargetBindingsOrOwnership(program));
}

export function needsTargetBoundaryCheck(program: ProgramEnv, config: CanonConfig): boolean {
  return hasTargetBindingsOrOwnership(program) || Object.keys(config.code_areas).length > 0 || hasConfiguredBoundaries(config.boundaries);
}

export function needsTargetHygieneCheck(config: CanonConfig, skipHygiene = false): boolean {
  if (skipHygiene) return false;
  if (config.hygiene.preset === 'none') {
    return hasExplicitGlueBudgetOverride(config.hygiene, config.boundaries.glue_roles);
  }
  const {
    max_code_lines,
    max_test_lines,
    max_adapter_lines,
    max_glue_lines,
    max_glue_branch_depth,
    min_clone_nodes,
    clone_mode,
    pipeline_clones,
    hasExplicitCloneConfig,
    code_strictness,
    policy_shadow,
    adapter_honesty,
    code_islands,
    test_hygiene,
  } = config.hygiene;
  const hasAnyCodegen = config.codegen.ts !== undefined || config.codegen.python !== undefined || config.codegen.rust !== undefined;
  const preset = resolveEffectiveHygienePreset(config.hygiene, hasAnyCodegen);
  const unusedPub = resolvePresetUnusedPubMode(config.hygiene, config.codegen.ts !== undefined, config.codegen.ts?.unused_pub);
  const pythonUnusedPub = resolvePresetUnusedPubMode(
    config.hygiene,
    config.codegen.python !== undefined,
    config.codegen.python?.unused_pub,
  );
  const rustUnusedPub = resolvePresetUnusedPubMode(config.hygiene, config.codegen.rust !== undefined, config.codegen.rust?.unused_pub);
  const explicitActiveClones =
    hasExplicitCloneConfig === true &&
    ((clone_mode !== 'off' && min_clone_nodes !== 0) || (pipeline_clones !== undefined && pipeline_clones !== 'off'));
  return (
    max_code_lines !== undefined ||
    max_test_lines !== undefined ||
    max_adapter_lines !== undefined ||
    max_glue_lines !== undefined ||
    max_glue_branch_depth !== undefined ||
    explicitActiveClones ||
    code_strictness === 'warn' ||
    code_strictness === 'strict' ||
    preset.code_strictness === 'strictness_warn' ||
    preset.code_strictness === 'strictness_strict' ||
    policy_shadow === 'warn' ||
    policy_shadow === 'error' ||
    adapter_honesty === 'warn' ||
    adapter_honesty === 'error' ||
    code_islands === 'warn' ||
    code_islands === 'error' ||
    test_hygiene === 'warn' ||
    test_hygiene === 'error' ||
    unusedPub === 'warn' ||
    unusedPub === 'error' ||
    pythonUnusedPub === 'warn' ||
    pythonUnusedPub === 'error' ||
    rustUnusedPub === 'warn' ||
    rustUnusedPub === 'error' ||
    (config.codegen.ts !== undefined &&
      (config.hygiene.generated_type_clones !== 'off' || config.hygiene.generated_member_clones !== 'off'))
  );
}

export async function runTargetAnalysisChecks(params: {
  readonly hasConfigFile: boolean;
  readonly program: ProgramEnv;
  readonly config: CanonConfig;
  readonly workspaceRoot: string;
  readonly contents?: Map<string, string>;
  readonly targets?: readonly string[];
  readonly cache?: CheckCacheStore;
  readonly skipHygiene?: boolean;
  readonly skipImportBoundaries?: boolean;
  readonly depDigestInputs?: readonly DepDigestInput[];
}): Promise<
  | { readonly ok: true; readonly diagnostics: readonly Diagnostic[]; readonly cacheHits?: number; readonly cacheTotal?: number }
  | { readonly ok: false; readonly error: string }
> {
  const { hasConfigFile, program, config, workspaceRoot, contents, targets, cache, skipHygiene, skipImportBoundaries, depDigestInputs } =
    params;
  if (!shouldRunTargetAnalysis(hasConfigFile, program)) {
    return { ok: true, diagnostics: [] };
  }
  const activeTargets = resolveWorkspaceTargets(config, targets);
  const hasHost = hasTargetBindingsOrOwnership(program);
  const runBoundaries = needsTargetBoundaryCheck(program, config);
  const runHygiene = needsTargetHygieneCheck(config, skipHygiene === true);
  const autoHostClones =
    hasHost && config.hygiene.preset !== 'none' && config.hygiene.clone_mode !== 'off' && config.hygiene.min_clone_nodes !== 0;
  const effectiveRunHygiene = skipHygiene !== true && (runHygiene || autoHostClones);
  const diagnostics: Diagnostic[] = [];
  const targetStats = { hits: 0, total: 0 };

  for (const targetId of activeTargets) {
    const loaded = await loadTargetPlugin(targetId, config);
    if (!loaded.ok) return { ok: false, error: loaded.error };
    if (!needsSourceDiscovery(hasHost, runBoundaries, effectiveRunHygiene)) continue;

    const plugin = loaded.plugin;
    const targetFilesFound = collectWorkspaceTargetFiles(workspaceRoot, config.project.gen_dir, targetId);
    if (contents !== undefined) {
      for (const f of targetFilesFound) {
        if (!contents.has(f.path)) contents.set(f.path, f.content);
      }
    }
    const ctx = {
      program,
      config,
      workspaceRoot,
      files: targetFilesFound,
      tsParsedCache: new Map<string, unknown>(),
      ...(skipImportBoundaries === true ? { skipImportBoundaries: true } : {}),
    };
    try {
      if (runBoundaries && plugin.analyzeBoundaries !== undefined) {
        const bKey = computeTargetBoundariesCacheKey(targetId, config, workspaceRoot, targetFilesFound, program, depDigestInputs);
        diagnostics.push(...runCachedTargetStep(cache, 'targetBoundaries', bKey, () => plugin.analyzeBoundaries!(ctx), targetStats));
      }
      if (effectiveRunHygiene && plugin.analyzeHygiene !== undefined) {
        const hKey = computeTargetHygieneCacheKey(targetId, config, targetFilesFound, program, workspaceRoot, depDigestInputs);
        diagnostics.push(...runCachedTargetStep(cache, 'targetHygiene', hKey, () => plugin.analyzeHygiene!(ctx), targetStats));
      }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
  return { ok: true, diagnostics, cacheHits: targetStats.hits, cacheTotal: targetStats.total };
}

export async function loadTargetPlugin(
  targetId: string,
  config?: CanonConfig,
): Promise<{ readonly ok: true; readonly plugin: CanonTargetPlugin } | { readonly ok: false; readonly error: string }> {
  const normId = targetId.trim().toLowerCase();
  let plugin: CanonTargetPlugin;
  try {
    if (isPythonTargetId(normId)) {
      const mod = await import('../targets/python/plugin.ts');
      plugin = mod.pythonTargetPlugin;
    } else if (isRustTargetId(normId)) {
      const mod = await import('../targets/rust/plugin.ts');
      plugin = mod.rustTargetPlugin;
    } else if (normId === 'typescript' || normId === 'ts' || normId === 'ts-oracle') {
      const mod = await import('../targets/ts/plugin.ts');
      plugin = mod.createDefaultTargetRegistry().get(normId) ?? mod.tsTargetPlugin;
    } else {
      return { ok: false, error: `Unknown target plugin "${targetId}". Available target(s): typescript, python, rust` };
    }
    if (config !== undefined && plugin.validateConfig !== undefined) plugin.validateConfig(config);
  } catch (err) {
    if (err instanceof CanonConfigError) return { ok: false, error: err.message };
    const msg = err instanceof Error ? err.message : String(err);
    const code = (err as { code?: unknown })?.code;
    if (msg.includes('typescript')) {
      return {
        ok: false,
        error: 'Target analysis requires "typescript" to be installed (bun add -d typescript or npm install -D typescript).',
      };
    }
    if (code === 'ERR_MODULE_NOT_FOUND') {
      const missingMatch = /Cannot find package ['"]([^'"]+)['"]/.exec(msg);
      const pkg = missingMatch?.[1];
      return {
        ok: false,
        error:
          pkg !== undefined ? `Failed to load target plugin: missing package "${pkg}" (${msg}).` : `Failed to load target plugin: ${msg}`,
      };
    }
    return { ok: false, error: `Failed to load target plugin: ${msg}` };
  }
  return { ok: true, plugin };
}
