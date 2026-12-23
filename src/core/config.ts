/**
 * Zero-dependency `canon.toml` manifest parser & configuration schema.
 *
 * Pure module (zero `node:` / `bun:` imports) so core tools, target plugins,
 * diff, and hooks share a single strongly-typed manifest contract.
 */

import { DEFAULT_CODEC_CONFIG, parseManifestCodecConfig, type ManifestCodecConfig } from './config-codec.ts';
import { DEFAULT_CODEGEN_CONFIG, parseManifestCodegenConfig, type CodegenConfig } from './config-codegen.ts';
import type { HookSpecLockMode } from './canon_guardrails.types.canon.ts';
import { DEFAULT_BOUNDARIES_CONFIG, parseBoundariesConfig, type BoundariesConfig } from './config-boundaries.ts';
import { asStringArray, asTable, assertKnownKeys, readTomlScalar } from './config-sections.ts';
import { CanonConfigError, parseTomlDocument, type TomlValue } from './toml.ts';

export { CanonConfigError } from './toml.ts';
export * from './config-boundaries.ts';
export * from './config-codec.ts';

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
  readonly areas: Readonly<Record<string, AreaVerificationConfig>>;
  readonly adapters: Readonly<Record<string, AdapterVerificationConfig>>;
}

export type HygieneCloneMode = 'off' | 'warn' | 'error';

export interface HygieneConfig {
  readonly max_code_lines?: number;
  readonly max_test_lines?: number;
  readonly max_spec_lines?: number;
  readonly max_adapter_lines?: number;
  readonly test_patterns: readonly string[];
  readonly scan_secrets: boolean;
  readonly min_clone_nodes?: number;
  readonly min_canon_clone_nodes?: number;
  readonly near_clone_pct?: number;
  readonly clone_allowlist?: readonly string[];
  readonly contract_allowlist?: readonly string[];
  readonly generated_type_clones?: HygieneCloneMode;
  readonly generated_member_clones?: HygieneCloneMode;
  readonly ratchet_file?: string;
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

export interface CanonConfig {
  readonly project: ProjectConfig;
  readonly targets: Readonly<Record<string, Readonly<Record<string, TomlValue>>>>;
  readonly codec: ManifestCodecConfig;
  readonly codegen: CodegenConfig;
  readonly code_areas: Readonly<Record<string, readonly string[]>>;
  readonly verification: VerificationConfig;
  readonly boundaries: BoundariesConfig;
  readonly hygiene: HygieneConfig;
  readonly governance: GovernanceConfig;
  readonly hook: HookConfig;
}

export const RESERVED_CANON_CONFIG_KEYS = [
  'project.locales',
  'targets.python.test_runner',
  'hygiene.scan_secrets',
  'verification.alloy_steps',
  'verification.alloy_int_bitwidth',
  'verification.alloy_jar',
  'verification.alloy_solver',
  'verification.z3_timeout_ms',
] as const;

export const DEFAULT_CANON_CONFIG: CanonConfig = {
  project: { spec_version: '0.8', specs_dir: 'specs', gen_dir: 'tests/.canon-gen', target: 'typescript', locales: ['en'] },
  targets: {},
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
  hygiene: {
    test_patterns: ['tests/', '*.test.ts', '*.spec.ts', '.test.', '.spec.', '__tests__/'],
    scan_secrets: false,
    clone_allowlist: [],
    contract_allowlist: [],
    generated_type_clones: 'warn',
    generated_member_clones: 'warn',
  },
  governance: { enabled: false, require_decisions: false },
  hook: { spec_lock_mode: 'deny', blind_spec_reads: false },
};

const ALLOWED_ROOT_KEYS = new Set([
  'project',
  'targets',
  'codec',
  'codegen',
  'code_areas',
  'verification',
  'boundaries',
  'hygiene',
  'governance',
  'hook',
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
  'areas',
  'adapters',
]);
const ALLOWED_AREA_VERIFICATION_KEYS = new Set(['fc_runs']);
const ALLOWED_ADAPTER_KEYS = new Set(['fc_runs', 'fc_seed', 'fc_max_steps', 'concurrency_trials']);
const ALLOWED_HYGIENE_KEYS = new Set([
  'max_code_lines',
  'max_test_lines',
  'max_spec_lines',
  'max_adapter_lines',
  'test_patterns',
  'scan_secrets',
  'min_clone_nodes',
  'min_canon_clone_nodes',
  'near_clone_pct',
  'clone_allowlist',
  'contract_allowlist',
  'generated_type_clones',
  'generated_member_clones',
  'ratchet_file',
]);
const ALLOWED_GOVERNANCE_KEYS = new Set(['enabled', 'require_decisions', 'verify_cmd', 'max_hook_output_lines']);
const ALLOWED_HOOK_KEYS = new Set(['spec_lock_mode', 'blind_spec_reads']);

function readCloneMode(val: TomlValue | undefined, key: string): HygieneCloneMode {
  const raw = readTomlScalar(val, key, 'opt_string');
  if (raw === undefined) return 'warn';
  if (raw === 'off' || raw === 'warn' || raw === 'error') return raw;
  throw new CanonConfigError(`Expected "${key}" to be "off", "warn", or "error".`);
}

/** Parse and validate a `canon.toml` manifest string into a `CanonConfig`. */
export function parseCanonConfig(source: string): CanonConfig {
  const raw = parseTomlDocument(source);
  assertKnownKeys(raw, ALLOWED_ROOT_KEYS, '');

  const projT = asTable(raw.project, 'project');
  assertKnownKeys(projT, ALLOWED_PROJECT_KEYS, 'project');
  const specVersion = readTomlScalar(projT.spec_version, 'project.spec_version', 'string', DEFAULT_CANON_CONFIG.project.spec_version);
  if (specVersion !== '0.8' && specVersion !== '0.9') {
    throw new CanonConfigError(
      `Unsupported "project.spec_version = \"${specVersion}\"": expected "0.9" or "0.8" (legacy 0.5/0.6 headers are rejected by the parser).`,
    );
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
    areas,
    adapters,
  };

  const boundaries = parseBoundariesConfig(raw.boundaries);

  const hygT = asTable(raw.hygiene, 'hygiene');
  assertKnownKeys(hygT, ALLOWED_HYGIENE_KEYS, 'hygiene');
  const maxCodeLines = readTomlScalar(hygT.max_code_lines, 'hygiene.max_code_lines', 'opt_pos_int');
  const maxTestLines = readTomlScalar(hygT.max_test_lines, 'hygiene.max_test_lines', 'opt_pos_int');
  const maxSpecLines = readTomlScalar(hygT.max_spec_lines, 'hygiene.max_spec_lines', 'opt_pos_int');
  const maxAdapterLines = readTomlScalar(hygT.max_adapter_lines, 'hygiene.max_adapter_lines', 'opt_pos_int');
  const minCloneNodes = readTomlScalar(hygT.min_clone_nodes, 'hygiene.min_clone_nodes', 'opt_pos_int');
  const minCanonCloneNodes = readTomlScalar(hygT.min_canon_clone_nodes, 'hygiene.min_canon_clone_nodes', 'opt_pos_int');
  const nearClonePct = readTomlScalar(hygT.near_clone_pct, 'hygiene.near_clone_pct', 'opt_pos_int');
  if (nearClonePct !== undefined && (nearClonePct <= 50 || nearClonePct >= 100)) {
    throw new CanonConfigError('Expected "hygiene.near_clone_pct" to be an integer between 51 and 99.');
  }
  const ratchetFile = readTomlScalar(hygT.ratchet_file, 'hygiene.ratchet_file', 'opt_string');
  if (ratchetFile !== undefined && (ratchetFile.length === 0 || ratchetFile.includes('\0') || ratchetFile.split(/[\\/]/).includes('..'))) {
    throw new CanonConfigError(`Invalid "hygiene.ratchet_file": expected a non-empty relative path without "..".`);
  }
  const scanSecrets = readTomlScalar(hygT.scan_secrets, 'hygiene.scan_secrets', 'boolean', false);
  if (scanSecrets) {
    throw new CanonConfigError(
      'Unsupported "hygiene.scan_secrets = true": secret scanning is reserved and not yet implemented (set scan_secrets = false or omit it).',
    );
  }
  const hygiene: HygieneConfig = {
    ...(maxCodeLines !== undefined ? { max_code_lines: maxCodeLines } : {}),
    ...(maxTestLines !== undefined ? { max_test_lines: maxTestLines } : {}),
    ...(maxSpecLines !== undefined ? { max_spec_lines: maxSpecLines } : {}),
    ...(maxAdapterLines !== undefined ? { max_adapter_lines: maxAdapterLines } : {}),
    test_patterns: asStringArray(hygT.test_patterns, 'hygiene.test_patterns', DEFAULT_CANON_CONFIG.hygiene.test_patterns),
    scan_secrets: scanSecrets,
    ...(minCloneNodes !== undefined ? { min_clone_nodes: minCloneNodes } : {}),
    ...(minCanonCloneNodes !== undefined ? { min_canon_clone_nodes: minCanonCloneNodes } : {}),
    ...(nearClonePct !== undefined ? { near_clone_pct: nearClonePct } : {}),
    clone_allowlist: asStringArray(hygT.clone_allowlist, 'hygiene.clone_allowlist', []),
    contract_allowlist: asStringArray(hygT.contract_allowlist, 'hygiene.contract_allowlist', []),
    generated_type_clones: readCloneMode(hygT.generated_type_clones, 'hygiene.generated_type_clones'),
    generated_member_clones: readCloneMode(hygT.generated_member_clones, 'hygiene.generated_member_clones'),
    ...(ratchetFile !== undefined ? { ratchet_file: ratchetFile } : {}),
  };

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

  return { project, targets, codec, codegen, code_areas: codeAreas, verification, boundaries, hygiene, governance, hook };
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
