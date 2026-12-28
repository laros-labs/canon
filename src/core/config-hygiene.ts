/**
 * Pure `[hygiene]` and `[hygiene.secrets]` manifest parsing and validation helpers.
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
import { resolveHygienePresetModes, resolveSpecHygieneMode } from './canon_guardrails.rules.canon.ts';
import { DEFAULT_CLONE_STEPS } from './clone-groups.ts';
import type {
  CodeHygieneCheckKind,
  HygienePreset,
  ResolvedHygienePresetModes,
  SpecHygieneCheckKind,
  SpecHygieneMode,
  SpecStrictnessProfile,
} from './canon_guardrails.types.canon.ts';
import { asStringArray, asTable, assertKnownKeys, readTomlScalar } from './config-sections.ts';
import type { DiagnosticCode } from './diagnostics.ts';
import { toPosixPath } from './paths.ts';
import { CanonConfigError, type TomlValue } from './toml.ts';

export type HygieneCloneMode = 'off' | 'warn' | 'error';
export type HygieneCloneScanMode = 'progressive' | 'all' | 'off';
export type SpecStrictnessMode = 'standard' | 'warn' | 'strict';

export interface HygieneSecretsConfig {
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
  readonly max_example_lines?: number;
  readonly max_example_steps?: number;
  readonly deny?: readonly string[];
  readonly spec_hygiene_allowlist?: readonly string[];
  readonly code_strictness?: SpecStrictnessMode;
  readonly policy_shadow?: HygieneCloneMode;
  readonly adapter_honesty?: HygieneCloneMode;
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
  return deny.includes('*') || deny.includes(code) || (deny.includes('W*') && code.startsWith('W'));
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
  'scan_secrets',
  'secrets',
  'clone_mode',
  'clone_steps',
  'min_clone_nodes',
  'min_canon_clone_nodes',
  'near_clone_pct',
  'pipeline_clones',
  'clone_allowlist',
  'contract_allowlist',
  'generated_type_clones',
  'generated_member_clones',
  'ratchet_file',
  'spec_strictness',
  'law_recitation',
  'spec_islands',
  'domain_opacity',
  'unfactored_laws',
  'example_bloat',
  'witness_redundancy',
  'max_example_lines',
  'max_example_steps',
  'deny',
  'spec_hygiene_allowlist',
  'code_strictness',
  'policy_shadow',
  'adapter_honesty',
  'code_islands',
  'test_hygiene',
  'code_hygiene_allowlist',
]);

const ALLOWED_HYGIENE_SECRETS_KEYS = new Set(['ignore_paths', 'enabled_rules', 'disabled_rules', 'allowlist_fingerprints']);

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
  const raw = readTomlScalar(val, 'hygiene.clone_mode', 'opt_string');
  if (raw === undefined) return undefined;
  if (raw === 'progressive' || raw === 'all' || raw === 'off') return raw;
  throw new CanonConfigError('Expected "hygiene.clone_mode" to be "progressive", "all", or "off".');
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
    throw new CanonConfigError('Expected "hygiene.clone_steps" to be a non-empty array of integers >= 4.');
  }
  return [...new Set(val as number[])].sort((a, b) => b - a);
}

function readHygienePreset(val: TomlValue | undefined): HygienePresetMode | undefined {
  const raw = readTomlScalar(val, 'hygiene.preset', 'opt_string');
  if (raw === undefined) return undefined;
  if (raw === 'none' || raw === 'progressive' || raw === 'full' || raw === 'strict') return raw;
  throw new CanonConfigError('Expected "hygiene.preset" to be "none", "progressive", "full", or "strict".');
}

function toHygienePreset(mode: HygienePresetMode | undefined): HygienePreset | null {
  if (mode === undefined) return null;
  switch (mode) {
    case 'none':
      return 'preset_none';
    case 'progressive':
      return 'preset_progressive';
    case 'full':
      return 'preset_full';
    case 'strict':
      return 'preset_strict';
  }
}

/** Returns `true` when `[hygiene].preset` uses progressive banding across quantitative checks. */
export function shouldUseProgressiveBands(hygiene: HygieneConfig): boolean {
  return resolveEffectiveHygienePreset(hygiene, false).progressive_bands;
}

/** Resolves effective mode (`off` | `warn` | `error`) for Type-3 / pipeline clone detection. */
export function resolvePipelineClonesMode(hygiene: HygieneConfig): HygieneCloneMode {
  if (hygiene.preset === 'none' && hygiene.pipeline_clones === undefined) return 'off';
  if (hygiene.pipeline_clones !== undefined) return hygiene.pipeline_clones;
  if (hygiene.clone_mode === 'off' || hygiene.min_clone_nodes === 0) return 'off';
  if (hygiene.preset === 'strict' || isDiagnosticCodeDenied('W515', hygiene.deny)) return 'error';
  return 'warn';
}

function fromSpecStrictnessProfile(p: SpecStrictnessProfile): SpecStrictnessMode {
  switch (p) {
    case 'strictness_standard':
      return 'standard';
    case 'strictness_warn':
      return 'warn';
    case 'strictness_strict':
      return 'strict';
  }
}

/** Resolves effective `[hygiene]` preset modes via `resolve_hygiene_preset_modes`. */
export function resolveEffectiveHygienePreset(
  hygiene: HygieneConfig,
  hasCodegenFamily: boolean,
  explicitUnusedPub?: HygieneCloneMode,
): ResolvedHygienePresetModes {
  const specOv = hygiene.spec_strictness !== undefined ? toSpecStrictnessProfile(hygiene.spec_strictness) : null;
  const codeOv = hygiene.code_strictness !== undefined ? toSpecStrictnessProfile(hygiene.code_strictness) : null;
  const unusedOv = explicitUnusedPub !== undefined ? toSpecHygieneMode(explicitUnusedPub) : null;
  return resolveHygienePresetModes(toHygienePreset(hygiene.preset), specOv, codeOv, unusedOv, hasCodegenFamily);
}

/** Resolves default `unused_pub` mode (`off` | `warn` | `error`) from `[hygiene].preset` when omitted per target. */
export function resolvePresetUnusedPubMode(
  hygiene: HygieneConfig,
  hasCodegenFamily: boolean,
  explicitUnusedPub?: HygieneCloneMode,
): HygieneCloneMode {
  const res = resolveEffectiveHygienePreset(hygiene, hasCodegenFamily, explicitUnusedPub);
  return res.unused_pub === 'hygiene_error' ? 'error' : res.unused_pub === 'hygiene_warn' ? 'warn' : 'off';
}

function toSpecStrictnessProfile(mode: SpecStrictnessMode | undefined): SpecStrictnessProfile {
  switch (mode ?? 'standard') {
    case 'standard':
      return 'strictness_standard';
    case 'warn':
      return 'strictness_warn';
    case 'strict':
      return 'strictness_strict';
  }
}

function toSpecHygieneMode(mode: HygieneCloneMode | undefined): SpecHygieneMode {
  switch (mode) {
    case 'error':
      return 'hygiene_error';
    case 'warn':
      return 'hygiene_warn';
    case 'off':
    case undefined:
      return 'hygiene_off';
  }
}

function overrideForSpecHygieneCheck(hygiene: HygieneConfig, kind: SpecHygieneCheckKind): HygieneCloneMode | undefined {
  switch (kind) {
    case 'chk_law_recitation':
      return hygiene.law_recitation;
    case 'chk_spec_islands':
      return hygiene.spec_islands;
    case 'chk_domain_opacity':
      return hygiene.domain_opacity;
    case 'chk_unfactored_laws':
      return hygiene.unfactored_laws;
    case 'chk_example_bloat':
      return hygiene.example_bloat;
    case 'chk_witness_redundancy':
      return hygiene.witness_redundancy;
  }
}

function resolveEffectiveHygieneMode(
  hygiene: HygieneConfig,
  strictness: HygieneConfig['spec_strictness'],
  override: HygieneCloneMode | undefined,
  code: DiagnosticCode,
): SpecHygieneMode {
  if (hygiene.preset === 'none' && override === undefined) return 'hygiene_off';
  const inDeny = isDiagnosticCodeDenied(code, hygiene.deny);
  return resolveSpecHygieneMode(toSpecStrictnessProfile(strictness), override !== undefined, toSpecHygieneMode(override), inDeny);
}

/** Resolves effective mode for a semantic spec hygiene check via the spec-defined `resolve_spec_hygiene_mode` grid. */
export function effectiveSpecHygieneMode(hygiene: HygieneConfig, kind: SpecHygieneCheckKind, code: DiagnosticCode): SpecHygieneMode {
  return resolveEffectiveHygieneMode(hygiene, hygiene.spec_strictness, overrideForSpecHygieneCheck(hygiene, kind), code);
}

function overrideForCodeHygieneCheck(hygiene: HygieneConfig, kind: CodeHygieneCheckKind): HygieneCloneMode | undefined {
  switch (kind) {
    case 'chk_policy_shadow':
      return hygiene.policy_shadow;
    case 'chk_adapter_honesty':
      return hygiene.adapter_honesty;
    case 'chk_code_islands':
      return hygiene.code_islands;
    case 'chk_test_hygiene':
      return hygiene.test_hygiene;
  }
}

/** Resolves effective mode for a semantic code hygiene check (`W534`–`W537`) via `resolve_spec_hygiene_mode`. */
export function effectiveCodeHygieneMode(hygiene: HygieneConfig, kind: CodeHygieneCheckKind, code: DiagnosticCode): SpecHygieneMode {
  return resolveEffectiveHygieneMode(hygiene, hygiene.code_strictness, overrideForCodeHygieneCheck(hygiene, kind), code);
}

/** Returns `true` when any semantic code hygiene pillar (`W534`–`W537`) is active. */
export function hasAnyCodeHygieneEnabled(hygiene: HygieneConfig): boolean {
  if (hygiene.code_strictness === 'warn' || hygiene.code_strictness === 'strict') return true;
  return (
    hygiene.policy_shadow === 'warn' ||
    hygiene.policy_shadow === 'error' ||
    hygiene.adapter_honesty === 'warn' ||
    hygiene.adapter_honesty === 'error' ||
    hygiene.code_islands === 'warn' ||
    hygiene.code_islands === 'error' ||
    hygiene.test_hygiene === 'warn' ||
    hygiene.test_hygiene === 'error'
  );
}

/** Checks whether a semantic code hygiene finding matches `[hygiene].code_hygiene_allowlist`. */
export function isCodeHygieneAllowlisted(allowlist: readonly string[] | undefined, file: string, symbol: string, code: string): boolean {
  if (allowlist === undefined || allowlist.length === 0) return false;
  const normFile = toPosixPath(file);
  for (const raw of allowlist) {
    const entry = raw.trim();
    if (entry === `${code}|${normFile}::${symbol}`) return true;
    if (entry === `${code}|${normFile}`) return true;
    if (entry === `${code}|${symbol}`) return true;
    if (entry === `${normFile}::${symbol}`) return true;
  }
  return false;
}

function parseHygieneSecretsConfig(rawVal: TomlValue | undefined): HygieneSecretsConfig | undefined {
  if (rawVal === undefined) return undefined;
  const secT = asTable(rawVal, 'hygiene.secrets');
  assertKnownKeys(secT, ALLOWED_HYGIENE_SECRETS_KEYS, 'hygiene.secrets');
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
  return { ignore_paths: ignorePaths, enabled_rules: enabledRules, disabled_rules: disabledRules, allowlist_fingerprints: allowlist };
}

/** Parses and validates the `[hygiene]` section of `canon.toml`. */
export function parseHygieneConfig(rawHygiene: TomlValue | undefined): HygieneConfig {
  const hygT = asTable(rawHygiene, 'hygiene');
  assertKnownKeys(hygT, ALLOWED_HYGIENE_KEYS, 'hygiene');
  const maxCodeLines = readTomlScalar(hygT.max_code_lines, 'hygiene.max_code_lines', 'opt_pos_int');
  const maxTestLines = readTomlScalar(hygT.max_test_lines, 'hygiene.max_test_lines', 'opt_pos_int');
  const maxSpecLines = readTomlScalar(hygT.max_spec_lines, 'hygiene.max_spec_lines', 'opt_pos_int');
  const maxAdapterLines = readTomlScalar(hygT.max_adapter_lines, 'hygiene.max_adapter_lines', 'opt_pos_int');
  const maxGlueLines = readTomlScalar(hygT.max_glue_lines, 'hygiene.max_glue_lines', 'opt_pos_int');
  const maxGlueBranchDepth = readTomlScalar(hygT.max_glue_branch_depth, 'hygiene.max_glue_branch_depth', 'opt_pos_int');
  const glueRoles = parseHygieneGlueRoles(hygT.glue_roles);
  const rawCloneMode = readOptionalCloneScanMode(hygT.clone_mode);
  const cloneSteps = readCloneSteps(hygT.clone_steps);
  const rawMinCloneNodes = readTomlScalar(hygT.min_clone_nodes, 'hygiene.min_clone_nodes', 'seed_int');
  if (rawMinCloneNodes !== undefined && rawMinCloneNodes < 0) {
    throw new CanonConfigError('Expected "hygiene.min_clone_nodes" to be a non-negative integer (0 disables clone scanning).');
  }
  const minCloneNodes = resolveDefaultCloneFloor(rawMinCloneNodes ?? null);
  const rawMinCanonCloneNodes = readTomlScalar(hygT.min_canon_clone_nodes, 'hygiene.min_canon_clone_nodes', 'seed_int');
  if (rawMinCanonCloneNodes !== undefined && rawMinCanonCloneNodes < 0) {
    throw new CanonConfigError('Expected "hygiene.min_canon_clone_nodes" to be a non-negative integer (0 disables .canon clone scanning).');
  }
  const minCanonCloneNodes = rawMinCanonCloneNodes;
  const rawNearClonePct = readTomlScalar(hygT.near_clone_pct, 'hygiene.near_clone_pct', 'opt_pos_int');
  if (rawNearClonePct !== undefined && (rawNearClonePct <= 50 || rawNearClonePct > 100)) {
    throw new CanonConfigError('Expected "hygiene.near_clone_pct" to be an integer between 51 and 100 (100 = exact-only).');
  }
  const nearClonePct = resolveDefaultNearClonePct(rawNearClonePct ?? null);
  const pipelineClones = readOptionalCloneMode(hygT.pipeline_clones, 'hygiene.pipeline_clones');
  const ratchetFile = readTomlScalar(hygT.ratchet_file, 'hygiene.ratchet_file', 'opt_string');
  if (ratchetFile !== undefined && (ratchetFile.length === 0 || ratchetFile.includes('\0') || ratchetFile.split(/[\\/]/).includes('..'))) {
    throw new CanonConfigError(`Invalid "hygiene.ratchet_file": expected a non-empty relative path without "..".`);
  }
  const scanSecrets = readTomlScalar(hygT.scan_secrets, 'hygiene.scan_secrets', 'boolean', false);
  const secrets = parseHygieneSecretsConfig(hygT.secrets);
  const preset = readHygienePreset(hygT.preset);
  const rawSpecStrictness = readOptionalSpecStrictness(hygT.spec_strictness, 'hygiene.spec_strictness');
  const rawCodeStrictness = readOptionalSpecStrictness(hygT.code_strictness, 'hygiene.code_strictness');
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
    hygT.clone_mode !== undefined ||
    hygT.clone_steps !== undefined ||
    hygT.min_clone_nodes !== undefined ||
    hygT.near_clone_pct !== undefined;
  const hasExplicitCloneConfig =
    (hasExplicitBaseCloneKey && cloneMode !== 'off' && minCloneNodes !== 0) || (pipelineClones !== undefined && pipelineClones !== 'off');
  const lawRecitation = readOptionalCloneMode(hygT.law_recitation, 'hygiene.law_recitation');
  const specIslands = readOptionalCloneMode(hygT.spec_islands, 'hygiene.spec_islands');
  const domainOpacity = readOptionalCloneMode(hygT.domain_opacity, 'hygiene.domain_opacity');
  const unfactoredLaws = readOptionalCloneMode(hygT.unfactored_laws, 'hygiene.unfactored_laws');
  const exampleBloat = readOptionalCloneMode(hygT.example_bloat, 'hygiene.example_bloat');
  const witnessRedundancy = readOptionalCloneMode(hygT.witness_redundancy, 'hygiene.witness_redundancy');
  const maxExampleLines = readTomlScalar(hygT.max_example_lines, 'hygiene.max_example_lines', 'opt_pos_int');
  const maxExampleSteps = readTomlScalar(hygT.max_example_steps, 'hygiene.max_example_steps', 'opt_pos_int');
  const deny = asStringArray(hygT.deny, 'hygiene.deny', []);
  for (let i = 0; i < deny.length; i++) {
    const entry = deny[i]!;
    if (!isValidHygieneDenyEntry(entry)) {
      throw new CanonConfigError(
        `Invalid "hygiene.deny[${i}] = ${JSON.stringify(entry)}": expected diagnostic code matching /^[WE]\\d{3}$/, "W*", or "*".`,
      );
    }
  }
  const specHygieneAllowlist = asStringArray(hygT.spec_hygiene_allowlist, 'hygiene.spec_hygiene_allowlist', []);
  const policyShadow = readOptionalCloneMode(hygT.policy_shadow, 'hygiene.policy_shadow');
  const adapterHonesty = readOptionalCloneMode(hygT.adapter_honesty, 'hygiene.adapter_honesty');
  const codeIslands = readOptionalCloneMode(hygT.code_islands, 'hygiene.code_islands');
  const testHygiene = readOptionalCloneMode(hygT.test_hygiene, 'hygiene.test_hygiene');
  const codeHygieneAllowlist = asStringArray(hygT.code_hygiene_allowlist, 'hygiene.code_hygiene_allowlist', []);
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
    ...(minCanonCloneNodes !== undefined ? { min_canon_clone_nodes: minCanonCloneNodes } : {}),
    near_clone_pct: nearClonePct,
    ...(pipelineClones !== undefined ? { pipeline_clones: pipelineClones } : {}),
    hasExplicitCloneConfig,
    clone_allowlist: asStringArray(hygT.clone_allowlist, 'hygiene.clone_allowlist', []),
    contract_allowlist: asStringArray(hygT.contract_allowlist, 'hygiene.contract_allowlist', []),
    generated_type_clones: readCloneMode(hygT.generated_type_clones, 'hygiene.generated_type_clones'),
    generated_member_clones: readCloneMode(hygT.generated_member_clones, 'hygiene.generated_member_clones'),
    ...(ratchetFile !== undefined ? { ratchet_file: ratchetFile } : {}),
    spec_strictness: specStrictness,
    ...(lawRecitation !== undefined ? { law_recitation: lawRecitation } : {}),
    ...(specIslands !== undefined ? { spec_islands: specIslands } : {}),
    ...(domainOpacity !== undefined ? { domain_opacity: domainOpacity } : {}),
    ...(unfactoredLaws !== undefined ? { unfactored_laws: unfactoredLaws } : {}),
    ...(exampleBloat !== undefined ? { example_bloat: exampleBloat } : {}),
    ...(witnessRedundancy !== undefined ? { witness_redundancy: witnessRedundancy } : {}),
    ...(maxExampleLines !== undefined ? { max_example_lines: maxExampleLines } : {}),
    ...(maxExampleSteps !== undefined ? { max_example_steps: maxExampleSteps } : {}),
    deny,
    spec_hygiene_allowlist: specHygieneAllowlist,
    code_strictness: codeStrictness,
    ...(policyShadow !== undefined ? { policy_shadow: policyShadow } : {}),
    ...(adapterHonesty !== undefined ? { adapter_honesty: adapterHonesty } : {}),
    ...(codeIslands !== undefined ? { code_islands: codeIslands } : {}),
    ...(testHygiene !== undefined ? { test_hygiene: testHygiene } : {}),
    code_hygiene_allowlist: codeHygieneAllowlist,
  };
}
