/**
 * Zero-dependency `canon.toml` manifest parser & configuration schema.
 *
 * Pure module (zero `node:` / `bun:` imports) so core tools, target plugins,
 * diff, and hooks share a single strongly-typed manifest contract.
 */

import { reservedConfigKeyVerdict } from './canon_core.rules.canon.ts';
import type { ReservedConfigKey, ReservedConfigKeyVerdict } from './canon_core.types.canon.ts';
import { DEFAULT_CODEC_CONFIG, parseManifestCodecConfig, type ManifestCodecConfig } from './config-codec.ts';
import { DEFAULT_CODEGEN_CONFIG, parseManifestCodegenConfig, type CodegenConfig } from './config-codegen.ts';
import { parseDependenciesConfig, type CanonDependencyEntry } from './config-dependencies.ts';
import type { HookSpecLockMode } from './canon_guardrails.types.canon.ts';
import { DEFAULT_BOUNDARIES_CONFIG, parseBoundariesConfig, type BoundariesConfig } from './config-boundaries.ts';
import { DEFAULT_HYGIENE_CONFIG, parseHygieneConfig, type HygieneConfig } from './config-hygiene.ts';
import { parseMemberExtends, parseWorkspaceConfig, type MemberExtendsValue, type WorkspaceConfig } from './config-workspace.ts';
import { asStringArray, asTable, assertKnownKeys, readTomlScalar } from './config-sections.ts';
import { CanonConfigError, parseTomlDocument, TomlFloatValue, type TomlValue } from './toml.ts';

export { CanonConfigError } from './toml.ts';
export * from './config-boundaries.ts';
export * from './config-codec.ts';
export * from './config-dependencies.ts';
export * from './config-hygiene.ts';
export * from './config-workspace.ts';

export interface ProjectConfig {
  readonly spec_version: string;
  readonly specs_dir: string;
  readonly gen_dir: string;
  readonly target: string;
  readonly targets?: readonly string[];
  readonly locales: readonly string[];
}

export interface AdapterVerificationConfig {
  readonly fc_runs?: number;
  readonly fc_seed?: number;
  readonly fc_max_steps?: number;
  readonly concurrency_trials?: number;
}

export interface AreaVerificationConfig {
  readonly fc_runs?: number;
}

export interface VerificationConfig {
  readonly default_bound: number;
  readonly alloy_steps: string;
  readonly alloy_int_bitwidth: number;
  readonly alloy_jar: string;
  readonly alloy_solver: 'sat4j' | 'minisat';
  readonly z3_timeout_ms: number;
  readonly fc_runs: number;
  readonly fc_seed?: number;
  readonly fc_max_steps: number;
  readonly max_parallel_slots: number;
  readonly coverage_guided?: boolean;
  readonly fuzz_corpus_max?: number;
  readonly mutation_min_score?: number;
  readonly mutation_max_mutants?: number;
  readonly mutation_timeout_ms?: number;
  readonly areas: Readonly<Record<string, AreaVerificationConfig>>;
  readonly adapters: Readonly<Record<string, AdapterVerificationConfig>>;
}

export type { HookSpecLockMode };

export interface HookConfig {
  readonly spec_lock_mode: HookSpecLockMode;
  readonly blind_spec_reads: boolean;
}

export interface GovernanceConfig {
  readonly enabled: boolean;
  readonly require_decisions: boolean;
  readonly verify_cmd?: string;
  readonly max_hook_output_lines?: number;
}

export interface RustTargetConfig {
  readonly cargo_manifest?: string;
  readonly cargo_bin?: string;
  readonly edition?: '2024';
  readonly crate_name?: string;
  readonly target_dir?: string;
  readonly test_runner?: 'cargo';
}

export interface CanonConfig {
  readonly project: ProjectConfig;
  readonly targets: Readonly<Record<string, Readonly<Record<string, TomlValue>>>>;
  readonly dependencies: Readonly<Record<string, CanonDependencyEntry>>;
  readonly codec: ManifestCodecConfig;
  readonly codegen: CodegenConfig;
  readonly code_areas: Readonly<Record<string, readonly string[]>>;
  readonly verification: VerificationConfig;
  readonly boundaries: BoundariesConfig;
  readonly hygiene: HygieneConfig;
  readonly governance: GovernanceConfig;
  readonly hook: HookConfig;
  readonly workspace?: WorkspaceConfig;
  readonly extends?: MemberExtendsValue;
  readonly explicitReservedKeys?: readonly string[];
}

export const RESERVED_CANON_CONFIG_KEYS = [
  'project.locales',
  'targets.python.test_runner',
  'verification.alloy_steps',
  'verification.alloy_int_bitwidth',
  'verification.alloy_jar',
  'verification.alloy_solver',
  'verification.z3_timeout_ms',
] as const;

export const DEFAULT_CANON_CONFIG: CanonConfig = {
  project: { spec_version: '1.0', specs_dir: 'specs', gen_dir: 'tests/.canon-gen', target: 'typescript', locales: ['en'] },
  targets: {},
  dependencies: {},
  codec: DEFAULT_CODEC_CONFIG,
  codegen: DEFAULT_CODEGEN_CONFIG,
  code_areas: {},
  verification: {
    default_bound: 3,
    alloy_steps: '1..6',
    alloy_int_bitwidth: 6,
    alloy_jar: '/opt/alloy/org.alloytools.alloy.dist.jar',
    alloy_solver: 'sat4j',
    z3_timeout_ms: 5000,
    fc_runs: 200,
    fc_seed: 42,
    fc_max_steps: 30,
    max_parallel_slots: 2,
    areas: {},
    adapters: {},
  },
  boundaries: DEFAULT_BOUNDARIES_CONFIG,
  hygiene: DEFAULT_HYGIENE_CONFIG,
  governance: { enabled: false, require_decisions: false },
  hook: { spec_lock_mode: 'deny', blind_spec_reads: false },
};

const ALLOWED_ROOT_KEYS = new Set([
  'project',
  'targets',
  'dependencies',
  'codec',
  'codegen',
  'code_areas',
  'verification',
  'boundaries',
  'hygiene',
  'governance',
  'hook',
  'workspace',
  'extends',
]);
const ALLOWED_PROJECT_KEYS = new Set(['spec_version', 'specs_dir', 'gen_dir', 'target', 'targets', 'locales']);
const ALLOWED_VERIFICATION_KEYS = new Set([
  'default_bound',
  'alloy_steps',
  'alloy_int_bitwidth',
  'alloy_jar',
  'alloy_solver',
  'z3_timeout_ms',
  'fc_runs',
  'fc_seed',
  'fc_max_steps',
  'max_parallel_slots',
  'coverage_guided',
  'fuzz_corpus_max',
  'mutation_min_score',
  'mutation_max_mutants',
  'mutation_timeout_ms',
  'areas',
  'adapters',
]);
const ALLOWED_AREA_VERIFICATION_KEYS = new Set(['fc_runs']);
const ALLOWED_ADAPTER_KEYS = new Set(['fc_runs', 'fc_seed', 'fc_max_steps', 'concurrency_trials']);
const ALLOWED_GOVERNANCE_KEYS = new Set(['enabled', 'require_decisions', 'verify_cmd', 'max_hook_output_lines']);
const ALLOWED_HOOK_KEYS = new Set(['spec_lock_mode', 'blind_spec_reads']);
const ALLOWED_RUST_TARGET_KEYS = new Set(['cargo_manifest', 'cargo_bin', 'edition', 'crate_name', 'target_dir', 'test_runner']);

/** Parse and validate a `canon.toml` manifest string into a `CanonConfig`. */
export function parseCanonConfig(source: string): CanonConfig {
  const raw = parseTomlDocument(source);
  assertKnownKeys(raw, ALLOWED_ROOT_KEYS, '');

  const projT = asTable(raw.project, 'project');
  assertKnownKeys(projT, ALLOWED_PROJECT_KEYS, 'project');
  const specVersion = readTomlScalar(projT.spec_version, 'project.spec_version', 'string', DEFAULT_CANON_CONFIG.project.spec_version);
  if (specVersion !== '1.0') {
    throw new CanonConfigError(`Unsupported "project.spec_version = \"${specVersion}\"": expected "1.0".`);
  }
  const projTargets = projT.targets !== undefined ? asStringArray(projT.targets, 'project.targets', []) : undefined;
  if (projTargets !== undefined && projTargets.length === 0) {
    throw new CanonConfigError('Expected "project.targets" to contain at least one target id.');
  }
  const project: ProjectConfig = {
    spec_version: specVersion,
    specs_dir: readTomlScalar(projT.specs_dir, 'project.specs_dir', 'string', DEFAULT_CANON_CONFIG.project.specs_dir),
    gen_dir: readTomlScalar(projT.gen_dir, 'project.gen_dir', 'string', DEFAULT_CANON_CONFIG.project.gen_dir),
    target: readTomlScalar(projT.target, 'project.target', 'string', projTargets?.[0] ?? DEFAULT_CANON_CONFIG.project.target),
    ...(projTargets !== undefined ? { targets: projTargets } : {}),
    locales: asStringArray(projT.locales, 'project.locales', DEFAULT_CANON_CONFIG.project.locales),
  };

  const targetsT = asTable(raw.targets, 'targets');
  const targets: Record<string, Readonly<Record<string, TomlValue>>> = Object.create(null) as Record<
    string,
    Readonly<Record<string, TomlValue>>
  >;
  for (const [tId, tVal] of Object.entries(targetsT)) {
    const subT = asTable(tVal, `targets.${tId}`);
    if (tId === 'rust') {
      assertKnownKeys(subT, ALLOWED_RUST_TARGET_KEYS, 'targets.rust');
      const edition = readTomlScalar(subT.edition, 'targets.rust.edition', 'opt_string');
      if (edition !== undefined && edition !== '2024') {
        throw new CanonConfigError(`Invalid "targets.rust.edition = ${JSON.stringify(edition)}": only Rust edition "2024" is supported.`);
      }
      const testRunner = readTomlScalar(subT.test_runner, 'targets.rust.test_runner', 'opt_string');
      if (testRunner !== undefined && testRunner !== 'cargo') {
        throw new CanonConfigError(`Invalid "targets.rust.test_runner = ${JSON.stringify(testRunner)}": expected "cargo".`);
      }
      readTomlScalar(subT.cargo_manifest, 'targets.rust.cargo_manifest', 'opt_string');
      readTomlScalar(subT.cargo_bin, 'targets.rust.cargo_bin', 'opt_string');
      readTomlScalar(subT.crate_name, 'targets.rust.crate_name', 'opt_string');
      readTomlScalar(subT.target_dir, 'targets.rust.target_dir', 'opt_string');
    }
    const cleanSub: Record<string, TomlValue> = Object.create(null) as Record<string, TomlValue>;
    for (const [k, v] of Object.entries(subT)) cleanSub[k] = v;
    targets[tId] = cleanSub;
  }

  const codeAreasT = asTable(raw.code_areas, 'code_areas');
  const codeAreas: Record<string, readonly string[]> = {};
  for (const [k, v] of Object.entries(codeAreasT)) {
    codeAreas[k] = asStringArray(v, `code_areas.${k}`, []);
  }

  const verT = asTable(raw.verification, 'verification');
  assertKnownKeys(verT, ALLOWED_VERIFICATION_KEYS, 'verification');
  const solverRaw = readTomlScalar(
    verT.alloy_solver,
    'verification.alloy_solver',
    'string',
    DEFAULT_CANON_CONFIG.verification.alloy_solver,
  );
  if (solverRaw !== 'sat4j' && solverRaw !== 'minisat') {
    throw new CanonConfigError('Invalid "verification.alloy_solver": expected "sat4j" or "minisat".');
  }
  const areasRaw = asTable(verT.areas, 'verification.areas');
  const areas: Record<string, AreaVerificationConfig> = {};
  for (const [arName, arVal] of Object.entries(areasRaw)) {
    const arT = asTable(arVal, `verification.areas.${arName}`);
    assertKnownKeys(arT, ALLOWED_AREA_VERIFICATION_KEYS, `verification.areas.${arName}`);
    const fcRuns = readTomlScalar(arT.fc_runs, `verification.areas.${arName}.fc_runs`, 'opt_pos_int');
    areas[arName] = { ...(fcRuns !== undefined ? { fc_runs: fcRuns } : {}) };
  }
  const adaptersRaw = asTable(verT.adapters, 'verification.adapters');
  const adapters: Record<string, AdapterVerificationConfig> = {};
  for (const [adName, adVal] of Object.entries(adaptersRaw)) {
    const adT = asTable(adVal, `verification.adapters.${adName}`);
    assertKnownKeys(adT, ALLOWED_ADAPTER_KEYS, `verification.adapters.${adName}`);
    const fcRuns = readTomlScalar(adT.fc_runs, `verification.adapters.${adName}.fc_runs`, 'opt_pos_int');
    const fcSeed = readTomlScalar(adT.fc_seed, `verification.adapters.${adName}.fc_seed`, 'seed_int');
    const fcMaxSteps = readTomlScalar(adT.fc_max_steps, `verification.adapters.${adName}.fc_max_steps`, 'opt_pos_int');
    const concurrencyTrials = readTomlScalar(adT.concurrency_trials, `verification.adapters.${adName}.concurrency_trials`, 'opt_pos_int');
    adapters[adName] = {
      ...(fcRuns !== undefined ? { fc_runs: fcRuns } : {}),
      ...(fcSeed !== undefined ? { fc_seed: fcSeed } : {}),
      ...(fcMaxSteps !== undefined ? { fc_max_steps: fcMaxSteps } : {}),
      ...(concurrencyTrials !== undefined ? { concurrency_trials: concurrencyTrials } : {}),
    };
  }
  const coverageGuided = readTomlScalar(verT.coverage_guided, 'verification.coverage_guided', 'boolean', false);
  const fuzzCorpusMax = readTomlScalar(verT.fuzz_corpus_max, 'verification.fuzz_corpus_max', 'opt_pos_int');
  const rawMutationMin = verT.mutation_min_score instanceof TomlFloatValue ? verT.mutation_min_score.value : verT.mutation_min_score;
  let mutationMinScore: number | undefined;
  if (rawMutationMin !== undefined) {
    if (typeof rawMutationMin !== 'number' || !Number.isFinite(rawMutationMin) || rawMutationMin < 0 || rawMutationMin > 100) {
      throw new CanonConfigError('Expected "verification.mutation_min_score" to be a number between 0 and 100.');
    }
    mutationMinScore = rawMutationMin;
  }
  const mutationMaxMutants = readTomlScalar(verT.mutation_max_mutants, 'verification.mutation_max_mutants', 'opt_pos_int');
  const mutationTimeoutMs = readTomlScalar(verT.mutation_timeout_ms, 'verification.mutation_timeout_ms', 'opt_pos_int');
  const verification: VerificationConfig = {
    default_bound: readTomlScalar(
      verT.default_bound,
      'verification.default_bound',
      'pos_int',
      DEFAULT_CANON_CONFIG.verification.default_bound,
    ),
    alloy_steps: readTomlScalar(verT.alloy_steps, 'verification.alloy_steps', 'string', DEFAULT_CANON_CONFIG.verification.alloy_steps),
    alloy_int_bitwidth: readTomlScalar(
      verT.alloy_int_bitwidth,
      'verification.alloy_int_bitwidth',
      'pos_int',
      DEFAULT_CANON_CONFIG.verification.alloy_int_bitwidth,
    ),
    alloy_jar: readTomlScalar(verT.alloy_jar, 'verification.alloy_jar', 'string', DEFAULT_CANON_CONFIG.verification.alloy_jar),
    alloy_solver: solverRaw,
    z3_timeout_ms: readTomlScalar(
      verT.z3_timeout_ms,
      'verification.z3_timeout_ms',
      'pos_int',
      DEFAULT_CANON_CONFIG.verification.z3_timeout_ms,
    ),
    fc_runs: readTomlScalar(verT.fc_runs, 'verification.fc_runs', 'pos_int', DEFAULT_CANON_CONFIG.verification.fc_runs),
    fc_seed: readTomlScalar(verT.fc_seed, 'verification.fc_seed', 'seed_int') ?? DEFAULT_CANON_CONFIG.verification.fc_seed ?? 42,
    fc_max_steps: readTomlScalar(verT.fc_max_steps, 'verification.fc_max_steps', 'pos_int', DEFAULT_CANON_CONFIG.verification.fc_max_steps),
    max_parallel_slots: readTomlScalar(
      verT.max_parallel_slots,
      'verification.max_parallel_slots',
      'pos_int',
      DEFAULT_CANON_CONFIG.verification.max_parallel_slots,
    ),
    ...(coverageGuided ? { coverage_guided: true } : {}),
    ...(fuzzCorpusMax !== undefined ? { fuzz_corpus_max: fuzzCorpusMax } : {}),
    ...(mutationMinScore !== undefined ? { mutation_min_score: mutationMinScore } : {}),
    ...(mutationMaxMutants !== undefined ? { mutation_max_mutants: mutationMaxMutants } : {}),
    ...(mutationTimeoutMs !== undefined ? { mutation_timeout_ms: mutationTimeoutMs } : {}),
    areas,
    adapters,
  };

  const boundaries = parseBoundariesConfig(raw.boundaries);

  const hygiene = parseHygieneConfig(raw.hygiene);

  const hasGov = raw.governance !== undefined;
  const govT = asTable(raw.governance, 'governance');
  assertKnownKeys(govT, ALLOWED_GOVERNANCE_KEYS, 'governance');
  const verifyCmd = readTomlScalar(govT.verify_cmd, 'governance.verify_cmd', 'opt_string');
  const maxHookOutput = readTomlScalar(govT.max_hook_output_lines, 'governance.max_hook_output_lines', 'opt_pos_int');
  const governance: GovernanceConfig = {
    enabled: readTomlScalar(govT.enabled, 'governance.enabled', 'boolean', hasGov),
    require_decisions: readTomlScalar(govT.require_decisions, 'governance.require_decisions', 'boolean', false),
    ...(verifyCmd !== undefined ? { verify_cmd: verifyCmd } : {}),
    ...(maxHookOutput !== undefined ? { max_hook_output_lines: maxHookOutput } : {}),
  };

  const dependencies = parseDependenciesConfig(raw.dependencies);
  const codec = parseManifestCodecConfig(raw.codec);
  const codegen = parseManifestCodegenConfig(raw.codegen);

  const hookT = asTable(raw.hook, 'hook');
  assertKnownKeys(hookT, ALLOWED_HOOK_KEYS, 'hook');
  const rawLockMode = readTomlScalar(hookT.spec_lock_mode, 'hook.spec_lock_mode', 'opt_string');
  if (rawLockMode !== undefined && rawLockMode !== 'deny' && rawLockMode !== 'ask') {
    throw new CanonConfigError(`Expected "hook.spec_lock_mode" to be "deny" or "ask", got "${rawLockMode}".`);
  }
  const blindSpecReads = readTomlScalar(hookT.blind_spec_reads, 'hook.blind_spec_reads', 'boolean', false);
  const hook: HookConfig = { spec_lock_mode: rawLockMode ?? 'deny', blind_spec_reads: blindSpecReads };

  const workspace = parseWorkspaceConfig(raw.workspace);
  const extendsVal = parseMemberExtends(raw.extends);
  const pyT = typeof targets.python === 'object' && targets.python !== null ? targets.python : undefined;
  const candidateKeys: ReadonlyArray<readonly [string, ReservedConfigKey, boolean]> = [
    ['project.locales', 'key_project_locales', projT.locales !== undefined],
    ['targets.python.test_runner', 'key_python_test_runner', pyT !== undefined && pyT.test_runner !== undefined],
    ['verification.alloy_steps', 'key_verification_alloy', verT.alloy_steps !== undefined],
    ['verification.alloy_int_bitwidth', 'key_verification_alloy', verT.alloy_int_bitwidth !== undefined],
    ['verification.alloy_jar', 'key_verification_alloy', verT.alloy_jar !== undefined],
    ['verification.alloy_solver', 'key_verification_alloy', verT.alloy_solver !== undefined],
    ['verification.z3_timeout_ms', 'key_verification_z3_timeout_ms', verT.z3_timeout_ms !== undefined],
  ];
  const explicitReservedKeys = candidateKeys
    .filter(([, rk, authored]) => reservedConfigKeyVerdict(rk, authored) === ('config_key_warn_w538' satisfies ReservedConfigKeyVerdict))
    .map(([name]) => name);

  return {
    project,
    targets,
    dependencies,
    codec,
    codegen,
    code_areas: codeAreas,
    verification,
    boundaries,
    hygiene,
    governance,
    hook,
    ...(workspace !== undefined ? { workspace } : {}),
    ...(extendsVal !== undefined ? { extends: extendsVal } : {}),
    ...(explicitReservedKeys.length > 0 ? { explicitReservedKeys } : {}),
  };
}

/**
 * Resolves effective verification trial count using strict precedence:
 * CLI `--runs` > `[verification.adapters.<id>].fc_runs` > `[verification.areas.<area>].fc_runs` >
 * `[verification].fc_runs` (optionally capped by `capDefault`) > built-in default (200).
 */
export function resolveEffectiveFcRuns(params: {
  readonly cliRuns?: number;
  readonly verification: VerificationConfig;
  readonly areaName: string;
  readonly adapterNames?: readonly (string | undefined)[];
  readonly capDefault?: number;
}): number {
  const { cliRuns, verification, areaName, adapterNames, capDefault } = params;
  if (cliRuns !== undefined) return cliRuns;
  if (adapterNames !== undefined) {
    for (const name of adapterNames) {
      if (name === undefined) continue;
      const adRuns = verification.adapters[name]?.fc_runs;
      if (adRuns !== undefined) return adRuns;
    }
  }
  const areaRuns = verification.areas[areaName]?.fc_runs;
  if (areaRuns !== undefined) return areaRuns;
  const globalRuns = verification.fc_runs;
  return capDefault !== undefined ? Math.min(globalRuns, capDefault) : globalRuns;
}
