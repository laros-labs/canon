/**
 * Pure `[hygiene]` and `[hygiene.{clones,specs,code,secrets}]` manifest parsing and validation helpers.
 */

import { resolveDefaultCloneFloor, resolveDefaultNearClonePct } from './canon_core.rules.canon.ts';
export { resolveDefaultCloneFloor, resolveDefaultNearClonePct };
import {
  parseHygieneGlueRoles,
  resolveDefaultMaxGlueBranchDepth,
  resolveDefaultMaxGlueLines,
  resolveEffectiveGlueBudgets,
  resolveEffectiveGlueBudgetsForRoles,
  resolveRoleMaxGlueBranchDepth,
  resolveRoleMaxGlueLines,
  strictestGlueBudget,
  type GlueRoleBudgetOverride,
  type GlueRolesHygieneConfig,
} from './glue/role-budgets.ts';
export {
  resolveDefaultMaxGlueBranchDepth,
  resolveDefaultMaxGlueLines,
  resolveEffectiveGlueBudgets,
  resolveEffectiveGlueBudgetsForRoles,
  resolveRoleMaxGlueBranchDepth,
  resolveRoleMaxGlueLines,
  strictestGlueBudget,
  type GlueRoleBudgetOverride,
  type GlueRolesHygieneConfig,
};
import type { CloneScanMode } from './canon_core.types.canon.ts';
import { classifyHygieneDenyMatch, resolveHygienePresetModes } from './canon_guardrails.rules.canon.ts';
import { DEFAULT_CLONE_STEPS } from './clone-groups.ts';
import {
  effectiveCodeHygieneMode,
  effectiveSpecHygieneMode,
  fromSpecStrictnessProfile,
  hasAnyCodeHygieneEnabled,
  isCodeHygieneAllowlisted,
  resolveEffectiveHygienePreset,
  resolvePipelineClonesMode,
  resolvePresetUnusedPubMode,
  shouldUseProgressiveBands,
  toHygienePreset,
  toSpecStrictnessProfile,
} from './config-hygiene-modes.ts';
export {
  effectiveCodeHygieneMode,
  effectiveSpecHygieneMode,
  hasAnyCodeHygieneEnabled,
  isCodeHygieneAllowlisted,
  resolveEffectiveHygienePreset,
  resolvePipelineClonesMode,
  resolvePresetUnusedPubMode,
  shouldUseProgressiveBands,
};
import { asStringArray, asTable, assertKnownKeys, readTomlScalar } from './config-sections.ts';
import { CanonConfigError, type TomlValue } from './toml.ts';

export type HygieneCloneMode = 'off' | 'warn' | 'error';
export type HygieneCloneScanMode = 'progressive' | 'all' | 'off';
export type SpecStrictnessMode = 'standard' | 'warn' | 'strict';

export interface HygieneSecretsConfig {
  readonly enabled?: boolean;
  readonly ignore_paths: readonly string[];
  readonly enabled_rules: readonly string[];
  readonly disabled_rules: readonly string[];
  readonly allowlist_fingerprints: readonly string[];
}

export type HygienePresetMode = 'none' | 'progressive' | 'full' | 'strict';

export interface HygieneConfig {
  readonly preset?: HygienePresetMode;
  readonly max_code_lines?: number;
  readonly max_test_lines?: number;
  readonly max_spec_lines?: number;
  readonly max_adapter_lines?: number;
  readonly max_glue_lines?: number;
  readonly max_glue_branch_depth?: number;
  readonly glue_roles?: GlueRolesHygieneConfig;
  readonly test_patterns: readonly string[];
  readonly scan_secrets: boolean;
  readonly secrets?: HygieneSecretsConfig;
  readonly clone_mode?: HygieneCloneScanMode;
  readonly clone_steps?: readonly number[];
  readonly min_clone_nodes?: number;
  readonly min_canon_clone_nodes?: number;
  readonly near_clone_pct?: number;
  readonly pipeline_clones?: HygieneCloneMode;
  readonly hasExplicitCloneConfig?: boolean;
  readonly clone_allowlist?: readonly string[];
  readonly contract_allowlist?: readonly string[];
  readonly generated_type_clones?: HygieneCloneMode;
  readonly generated_member_clones?: HygieneCloneMode;
  readonly ratchet_file?: string;
  readonly spec_strictness?: SpecStrictnessMode;
  readonly law_recitation?: HygieneCloneMode;
  readonly spec_islands?: HygieneCloneMode;
  readonly domain_opacity?: HygieneCloneMode;
  readonly unfactored_laws?: HygieneCloneMode;
  readonly example_bloat?: HygieneCloneMode;
  readonly witness_redundancy?: HygieneCloneMode;
  readonly spec_modeling?: HygieneCloneMode;
  readonly max_example_lines?: number;
  readonly max_example_steps?: number;
  readonly deny?: readonly string[];
  readonly spec_hygiene_allowlist?: readonly string[];
  readonly code_strictness?: SpecStrictnessMode;
  readonly policy_shadow?: HygieneCloneMode;
  readonly adapter_honesty?: HygieneCloneMode;
  readonly max_adapter_action_complexity?: number;
  readonly max_adapter_action_branch_depth?: number;
  readonly code_islands?: HygieneCloneMode;
  readonly test_hygiene?: HygieneCloneMode;
  readonly code_hygiene_allowlist?: readonly string[];
}

export const DEFAULT_HYGIENE_CONFIG: HygieneConfig = {
  test_patterns: ['tests/', '*.test.ts', '*.spec.ts', '.test.', '.spec.', '__tests__/'],
  scan_secrets: false,
  clone_mode: 'progressive',
  clone_steps: DEFAULT_CLONE_STEPS,
  min_clone_nodes: resolveDefaultCloneFloor(null),
  near_clone_pct: resolveDefaultNearClonePct(null),
  hasExplicitCloneConfig: false,
  clone_allowlist: [],
  contract_allowlist: [],
  generated_type_clones: 'warn',
  generated_member_clones: 'warn',
  spec_strictness: 'standard',
  deny: [],
  spec_hygiene_allowlist: [],
  code_strictness: 'standard',
  code_hygiene_allowlist: [],
};

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const DIAG_CODE_RE = /^[WE]\d{3}$/;

/** Returns `true` iff `entry` is a valid `[hygiene].deny` code or wildcard (`"W*"` / `"*"`). */
export function isValidHygieneDenyEntry(entry: string): boolean {
  return entry === 'W*' || entry === '*' || DIAG_CODE_RE.test(entry);
}

/** Returns `true` iff `code` matches an entry in `[hygiene].deny` (supporting `"W*"` and `"*"`). */
export function isDiagnosticCodeDenied(code: string, deny: readonly string[] | undefined): boolean {
  if (deny === undefined || deny.length === 0) return false;
  const isWarning = code.startsWith('W');
  const entryKind = deny.includes('*')
    ? 'deny_wildcard_all'
    : deny.includes(code)
      ? 'deny_exact_match'
      : isWarning && deny.includes('W*')
        ? 'deny_wildcard_w'
        : 'deny_no_match';
  return classifyHygieneDenyMatch(isWarning, entryKind);
}

const ALLOWED_HYGIENE_KEYS = new Set([
  'preset',
  'max_code_lines',
  'max_test_lines',
  'max_spec_lines',
  'max_adapter_lines',
  'max_glue_lines',
  'max_glue_branch_depth',
  'glue_roles',
  'test_patterns',
  'ratchet_file',
  'deny',
  'clones',
  'specs',
  'code',
  'secrets',
]);

const ALLOWED_HYGIENE_CLONES_KEYS = new Set([
  'mode',
  'steps',
  'min_nodes',
  'min_canon_nodes',
  'near_pct',
  'pipeline',
  'allowlist',
  'contract_allowlist',
  'generated_type_clones',
  'generated_member_clones',
]);

const ALLOWED_HYGIENE_SPECS_KEYS = new Set([
  'strictness',
  'law_recitation',
  'spec_islands',
  'domain_opacity',
  'unfactored_laws',
  'example_bloat',
  'witness_redundancy',
  'spec_modeling',
  'max_example_lines',
  'max_example_steps',
  'allowlist',
]);

const ALLOWED_HYGIENE_CODE_KEYS = new Set([
  'strictness',
  'policy_shadow',
  'adapter_honesty',
  'max_adapter_action_complexity',
  'max_adapter_action_branch_depth',
  'code_islands',
  'test_hygiene',
  'allowlist',
]);

const ALLOWED_HYGIENE_SECRETS_KEYS = new Set(['enabled', 'ignore_paths', 'enabled_rules', 'disabled_rules', 'allowlist_fingerprints']);

/** Returns `true` iff `raw` is a 64-character hexadecimal SHA-256 digest. */
export function isValidSha256Hex(raw: string): boolean {
  return SHA256_HEX_RE.test(raw);
}

function readCloneMode(val: TomlValue | undefined, key: string): HygieneCloneMode {
  const raw = readTomlScalar(val, key, 'opt_string');
  if (raw === undefined) return 'warn';
  if (raw === 'off' || raw === 'warn' || raw === 'error') return raw;
  throw new CanonConfigError(`Expected "${key}" to be "off", "warn", or "error".`);
}

function readOptionalCloneMode(val: TomlValue | undefined, key: string): HygieneCloneMode | undefined {
  const raw = readTomlScalar(val, key, 'opt_string');
  if (raw === undefined) return undefined;
  if (raw === 'off' || raw === 'warn' || raw === 'error') return raw;
  throw new CanonConfigError(`Expected "${key}" to be "off", "warn", or "error".`);
}

function readOptionalSpecStrictness(val: TomlValue | undefined, key: string): SpecStrictnessMode | undefined {
  const raw = readTomlScalar(val, key, 'opt_string');
  if (raw === undefined) return undefined;
  if (raw === 'standard' || raw === 'warn' || raw === 'strict') return raw;
  throw new CanonConfigError(`Expected "${key}" to be "standard", "warn", or "strict".`);
}

function readOptionalCloneScanMode(val: TomlValue | undefined): HygieneCloneScanMode | undefined {
  const raw = readTomlScalar(val, 'hygiene.clones.mode', 'opt_string');
  if (raw === undefined) return undefined;
  if (raw === 'progressive' || raw === 'all' || raw === 'off') return raw;
  throw new CanonConfigError('Expected "hygiene.clones.mode" to be "progressive", "all", or "off".');
}

function fromSpecCloneScanMode(mode: CloneScanMode): HygieneCloneScanMode {
  switch (mode) {
    case 'clone_progressive':
      return 'progressive';
    case 'clone_all':
      return 'all';
    case 'clone_off':
      return 'off';
  }
}

/** Maps a config `clone_mode` string to the canonical `CloneScanMode` spec enum. */
export function toSpecCloneScanMode(mode: HygieneCloneScanMode | undefined): CloneScanMode {
  switch (mode ?? 'progressive') {
    case 'progressive':
      return 'clone_progressive';
    case 'all':
      return 'clone_all';
    case 'off':
      return 'clone_off';
  }
}

function readCloneSteps(val: TomlValue | undefined): readonly number[] {
  if (val === undefined) return DEFAULT_CLONE_STEPS;
  if (!Array.isArray(val) || val.length === 0 || val.some(x => typeof x !== 'number' || !Number.isInteger(x) || x < 4)) {
    throw new CanonConfigError('Expected "hygiene.clones.steps" to be a non-empty array of integers >= 4.');
  }
  return [...new Set(val as number[])].sort((a, b) => b - a);
}

function readHygienePreset(val: TomlValue | undefined): HygienePresetMode | undefined {
  const raw = readTomlScalar(val, 'hygiene.preset', 'opt_string');
  if (raw === undefined) return undefined;
  if (raw === 'none' || raw === 'progressive' || raw === 'full' || raw === 'strict') return raw;
  throw new CanonConfigError('Expected "hygiene.preset" to be "none", "progressive", "full", or "strict".');
}

function parseHygieneSecretsSection(rawVal: TomlValue | undefined): { readonly scanSecrets: boolean; readonly secrets?: HygieneSecretsConfig } {
  if (rawVal === undefined) return { scanSecrets: false };
  const secT = asTable(rawVal, 'hygiene.secrets');
  assertKnownKeys(secT, ALLOWED_HYGIENE_SECRETS_KEYS, 'hygiene.secrets');
  const enabled = readTomlScalar(secT.enabled, 'hygiene.secrets.enabled', 'boolean', true);
  const ignorePaths = asStringArray(secT.ignore_paths, 'hygiene.secrets.ignore_paths', []);
  const enabledRules = asStringArray(secT.enabled_rules, 'hygiene.secrets.enabled_rules', []);
  const disabledRules = asStringArray(secT.disabled_rules, 'hygiene.secrets.disabled_rules', []);
  const allowlist = asStringArray(secT.allowlist_fingerprints, 'hygiene.secrets.allowlist_fingerprints', []);
  for (let i = 0; i < allowlist.length; i++) {
    const entry = allowlist[i]!;
    if (!isValidSha256Hex(entry)) {
      throw new CanonConfigError(
        `Invalid "hygiene.secrets.allowlist_fingerprints[${i}]": expected a 64-hex SHA-256 fingerprint (never store raw secrets in canon.toml).`,
      );
    }
  }
  return {
    scanSecrets: enabled,
    secrets: {
      enabled,
      ignore_paths: ignorePaths,
      enabled_rules: enabledRules,
      disabled_rules: disabledRules,
      allowlist_fingerprints: allowlist,
    },
  };
}

/** Parses and validates the `[hygiene]` section and its `{clones,specs,code,secrets}` subsections. */
export function parseHygieneConfig(rawHygiene: TomlValue | undefined): HygieneConfig {
  const hygT = asTable(rawHygiene, 'hygiene');
  assertKnownKeys(hygT, ALLOWED_HYGIENE_KEYS, 'hygiene');

  const clonesT = hygT.clones !== undefined ? asTable(hygT.clones, 'hygiene.clones') : {};
  assertKnownKeys(clonesT, ALLOWED_HYGIENE_CLONES_KEYS, 'hygiene.clones');
  const specsT = hygT.specs !== undefined ? asTable(hygT.specs, 'hygiene.specs') : {};
  assertKnownKeys(specsT, ALLOWED_HYGIENE_SPECS_KEYS, 'hygiene.specs');
  const codeT = hygT.code !== undefined ? asTable(hygT.code, 'hygiene.code') : {};
  assertKnownKeys(codeT, ALLOWED_HYGIENE_CODE_KEYS, 'hygiene.code');

  const maxCodeLines = readTomlScalar(hygT.max_code_lines, 'hygiene.max_code_lines', 'opt_pos_int');
  const maxTestLines = readTomlScalar(hygT.max_test_lines, 'hygiene.max_test_lines', 'opt_pos_int');
  const maxSpecLines = readTomlScalar(hygT.max_spec_lines, 'hygiene.max_spec_lines', 'opt_pos_int');
  const maxAdapterLines = readTomlScalar(hygT.max_adapter_lines, 'hygiene.max_adapter_lines', 'opt_pos_int');
  const maxGlueLines = readTomlScalar(hygT.max_glue_lines, 'hygiene.max_glue_lines', 'opt_pos_int');
  const maxGlueBranchDepth = readTomlScalar(hygT.max_glue_branch_depth, 'hygiene.max_glue_branch_depth', 'opt_pos_int');
  const glueRoles = parseHygieneGlueRoles(hygT.glue_roles);

  const rawCloneMode = readOptionalCloneScanMode(clonesT.mode);
  const cloneSteps = readCloneSteps(clonesT.steps);
  const rawMinCloneNodes = readTomlScalar(clonesT.min_nodes, 'hygiene.clones.min_nodes', 'seed_int');
  if (rawMinCloneNodes !== undefined && rawMinCloneNodes < 0) {
    throw new CanonConfigError('Expected "hygiene.clones.min_nodes" to be a non-negative integer (0 disables clone scanning).');
  }
  const minCloneNodes = resolveDefaultCloneFloor(rawMinCloneNodes ?? null);
  const rawMinCanonCloneNodes = readTomlScalar(clonesT.min_canon_nodes, 'hygiene.clones.min_canon_nodes', 'seed_int');
  if (rawMinCanonCloneNodes !== undefined && rawMinCanonCloneNodes < 0) {
    throw new CanonConfigError('Expected "hygiene.clones.min_canon_nodes" to be a non-negative integer (0 disables .canon clone scanning).');
  }
  const rawNearClonePct = readTomlScalar(clonesT.near_pct, 'hygiene.clones.near_pct', 'opt_pos_int');
  if (rawNearClonePct !== undefined && (rawNearClonePct <= 50 || rawNearClonePct > 100)) {
    throw new CanonConfigError('Expected "hygiene.clones.near_pct" to be an integer between 51 and 100 (100 = exact-only).');
  }
  const nearClonePct = resolveDefaultNearClonePct(rawNearClonePct ?? null);
  const pipelineClones = readOptionalCloneMode(clonesT.pipeline, 'hygiene.clones.pipeline');

  const ratchetFile = readTomlScalar(hygT.ratchet_file, 'hygiene.ratchet_file', 'opt_string');
  if (ratchetFile !== undefined && (ratchetFile.length === 0 || ratchetFile.includes('\0') || ratchetFile.split(/[\\/]/).includes('..'))) {
    throw new CanonConfigError(`Invalid "hygiene.ratchet_file": expected a non-empty relative path without "..".`);
  }
  const { scanSecrets, secrets } = parseHygieneSecretsSection(hygT.secrets);
  const preset = readHygienePreset(hygT.preset);
  const rawSpecStrictness = readOptionalSpecStrictness(specsT.strictness, 'hygiene.specs.strictness');
  const rawCodeStrictness = readOptionalSpecStrictness(codeT.strictness, 'hygiene.code.strictness');
  const resolvedPreset = resolveHygienePresetModes(
    toHygienePreset(preset),
    rawSpecStrictness !== undefined ? toSpecStrictnessProfile(rawSpecStrictness) : null,
    rawCodeStrictness !== undefined ? toSpecStrictnessProfile(rawCodeStrictness) : null,
    null,
    false,
  );
  const specStrictness = fromSpecStrictnessProfile(resolvedPreset.spec_strictness);
  const codeStrictness = fromSpecStrictnessProfile(resolvedPreset.code_strictness);
  const cloneMode = rawCloneMode ?? fromSpecCloneScanMode(resolvedPreset.clone_mode);
  const hasExplicitBaseCloneKey =
    clonesT.mode !== undefined ||
    clonesT.steps !== undefined ||
    clonesT.min_nodes !== undefined ||
    clonesT.near_pct !== undefined;
  const hasExplicitCloneConfig =
    (hasExplicitBaseCloneKey && cloneMode !== 'off' && minCloneNodes !== 0) || (pipelineClones !== undefined && pipelineClones !== 'off');

  const lawRecitation = readOptionalCloneMode(specsT.law_recitation, 'hygiene.specs.law_recitation');
  const specIslands = readOptionalCloneMode(specsT.spec_islands, 'hygiene.specs.spec_islands');
  const domainOpacity = readOptionalCloneMode(specsT.domain_opacity, 'hygiene.specs.domain_opacity');
  const unfactoredLaws = readOptionalCloneMode(specsT.unfactored_laws, 'hygiene.specs.unfactored_laws');
  const exampleBloat = readOptionalCloneMode(specsT.example_bloat, 'hygiene.specs.example_bloat');
  const witnessRedundancy = readOptionalCloneMode(specsT.witness_redundancy, 'hygiene.specs.witness_redundancy');
  const specModeling = readOptionalCloneMode(specsT.spec_modeling, 'hygiene.specs.spec_modeling');
  const maxExampleLines = readTomlScalar(specsT.max_example_lines, 'hygiene.specs.max_example_lines', 'opt_pos_int');
  const maxExampleSteps = readTomlScalar(specsT.max_example_steps, 'hygiene.specs.max_example_steps', 'opt_pos_int');
  const specHygieneAllowlist = asStringArray(specsT.allowlist, 'hygiene.specs.allowlist', []);

  const deny = asStringArray(hygT.deny, 'hygiene.deny', []);
  for (let i = 0; i < deny.length; i++) {
    const entry = deny[i]!;
    if (!isValidHygieneDenyEntry(entry)) {
      throw new CanonConfigError(
        `Invalid "hygiene.deny[${i}] = ${JSON.stringify(entry)}": expected diagnostic code matching /^[WE]\\d{3}$/, "W*", or "*".`,
      );
    }
  }

  const policyShadow = readOptionalCloneMode(codeT.policy_shadow, 'hygiene.code.policy_shadow');
  const adapterHonesty = readOptionalCloneMode(codeT.adapter_honesty, 'hygiene.code.adapter_honesty');
  const maxAdapterActionComplexity = readTomlScalar(
    codeT.max_adapter_action_complexity,
    'hygiene.code.max_adapter_action_complexity',
    'opt_pos_int',
  );
  const maxAdapterActionBranchDepth = readTomlScalar(
    codeT.max_adapter_action_branch_depth,
    'hygiene.code.max_adapter_action_branch_depth',
    'opt_pos_int',
  );
  const codeIslands = readOptionalCloneMode(codeT.code_islands, 'hygiene.code.code_islands');
  const testHygiene = readOptionalCloneMode(codeT.test_hygiene, 'hygiene.code.test_hygiene');
  const codeHygieneAllowlist = asStringArray(codeT.allowlist, 'hygiene.code.allowlist', []);

  return {
    ...(preset !== undefined ? { preset } : {}),
    ...(maxCodeLines !== undefined ? { max_code_lines: maxCodeLines } : {}),
    ...(maxTestLines !== undefined ? { max_test_lines: maxTestLines } : {}),
    ...(maxSpecLines !== undefined ? { max_spec_lines: maxSpecLines } : {}),
    ...(maxAdapterLines !== undefined ? { max_adapter_lines: maxAdapterLines } : {}),
    ...(maxGlueLines !== undefined ? { max_glue_lines: maxGlueLines } : {}),
    ...(maxGlueBranchDepth !== undefined ? { max_glue_branch_depth: maxGlueBranchDepth } : {}),
    ...(glueRoles !== undefined ? { glue_roles: glueRoles } : {}),
    test_patterns: asStringArray(hygT.test_patterns, 'hygiene.test_patterns', DEFAULT_HYGIENE_CONFIG.test_patterns),
    scan_secrets: scanSecrets,
    ...(secrets !== undefined ? { secrets } : {}),
    clone_mode: cloneMode,
    clone_steps: cloneSteps,
    min_clone_nodes: minCloneNodes,
    ...(rawMinCanonCloneNodes !== undefined ? { min_canon_clone_nodes: rawMinCanonCloneNodes } : {}),
    near_clone_pct: nearClonePct,
    ...(pipelineClones !== undefined ? { pipeline_clones: pipelineClones } : {}),
    hasExplicitCloneConfig,
    clone_allowlist: asStringArray(clonesT.allowlist, 'hygiene.clones.allowlist', []),
    contract_allowlist: asStringArray(clonesT.contract_allowlist, 'hygiene.clones.contract_allowlist', []),
    generated_type_clones: readCloneMode(clonesT.generated_type_clones, 'hygiene.clones.generated_type_clones'),
    generated_member_clones: readCloneMode(clonesT.generated_member_clones, 'hygiene.clones.generated_member_clones'),
    ...(ratchetFile !== undefined ? { ratchet_file: ratchetFile } : {}),
    spec_strictness: specStrictness,
    ...(lawRecitation !== undefined ? { law_recitation: lawRecitation } : {}),
    ...(specIslands !== undefined ? { spec_islands: specIslands } : {}),
    ...(domainOpacity !== undefined ? { domain_opacity: domainOpacity } : {}),
    ...(unfactoredLaws !== undefined ? { unfactored_laws: unfactoredLaws } : {}),
    ...(exampleBloat !== undefined ? { example_bloat: exampleBloat } : {}),
    ...(witnessRedundancy !== undefined ? { witness_redundancy: witnessRedundancy } : {}),
    ...(specModeling !== undefined ? { spec_modeling: specModeling } : {}),
    ...(maxExampleLines !== undefined ? { max_example_lines: maxExampleLines } : {}),
    ...(maxExampleSteps !== undefined ? { max_example_steps: maxExampleSteps } : {}),
    deny,
    spec_hygiene_allowlist: specHygieneAllowlist,
    code_strictness: codeStrictness,
    ...(policyShadow !== undefined ? { policy_shadow: policyShadow } : {}),
    ...(adapterHonesty !== undefined ? { adapter_honesty: adapterHonesty } : {}),
    ...(maxAdapterActionComplexity !== undefined ? { max_adapter_action_complexity: maxAdapterActionComplexity } : {}),
    ...(maxAdapterActionBranchDepth !== undefined ? { max_adapter_action_branch_depth: maxAdapterActionBranchDepth } : {}),
    ...(codeIslands !== undefined ? { code_islands: codeIslands } : {}),
    ...(testHygiene !== undefined ? { test_hygiene: testHygiene } : {}),
    code_hygiene_allowlist: codeHygieneAllowlist,
  };
}
