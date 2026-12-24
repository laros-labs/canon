/**
 * Pure `[hygiene]` and `[hygiene.secrets]` manifest parsing and validation helpers.
 */

import { asStringArray, asTable, assertKnownKeys, readTomlScalar } from './config-sections.ts';
import { CanonConfigError, type TomlValue } from './toml.ts';

export type HygieneCloneMode = 'off' | 'warn' | 'error';

export interface HygieneSecretsConfig {
  readonly ignore_paths: readonly string[];
  readonly enabled_rules: readonly string[];
  readonly disabled_rules: readonly string[];
  readonly allowlist_fingerprints: readonly string[];
}

export interface HygieneConfig {
  readonly max_code_lines?: number;
  readonly max_test_lines?: number;
  readonly max_spec_lines?: number;
  readonly max_adapter_lines?: number;
  readonly test_patterns: readonly string[];
  readonly scan_secrets: boolean;
  readonly secrets?: HygieneSecretsConfig;
  readonly min_clone_nodes?: number;
  readonly min_canon_clone_nodes?: number;
  readonly near_clone_pct?: number;
  readonly clone_allowlist?: readonly string[];
  readonly contract_allowlist?: readonly string[];
  readonly generated_type_clones?: HygieneCloneMode;
  readonly generated_member_clones?: HygieneCloneMode;
  readonly ratchet_file?: string;
}

export const DEFAULT_HYGIENE_CONFIG: HygieneConfig = {
  test_patterns: ['tests/', '*.test.ts', '*.spec.ts', '.test.', '.spec.', '__tests__/'],
  scan_secrets: false,
  clone_allowlist: [],
  contract_allowlist: [],
  generated_type_clones: 'warn',
  generated_member_clones: 'warn',
};

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

const ALLOWED_HYGIENE_KEYS = new Set([
  'max_code_lines',
  'max_test_lines',
  'max_spec_lines',
  'max_adapter_lines',
  'test_patterns',
  'scan_secrets',
  'secrets',
  'min_clone_nodes',
  'min_canon_clone_nodes',
  'near_clone_pct',
  'clone_allowlist',
  'contract_allowlist',
  'generated_type_clones',
  'generated_member_clones',
  'ratchet_file',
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
  return {
    ignore_paths: ignorePaths,
    enabled_rules: enabledRules,
    disabled_rules: disabledRules,
    allowlist_fingerprints: allowlist,
  };
}

/** Parses and validates the `[hygiene]` section of `canon.toml`. */
export function parseHygieneConfig(rawHygiene: TomlValue | undefined): HygieneConfig {
  const hygT = asTable(rawHygiene, 'hygiene');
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
  const secrets = parseHygieneSecretsConfig(hygT.secrets);
  return {
    ...(maxCodeLines !== undefined ? { max_code_lines: maxCodeLines } : {}),
    ...(maxTestLines !== undefined ? { max_test_lines: maxTestLines } : {}),
    ...(maxSpecLines !== undefined ? { max_spec_lines: maxSpecLines } : {}),
    ...(maxAdapterLines !== undefined ? { max_adapter_lines: maxAdapterLines } : {}),
    test_patterns: asStringArray(hygT.test_patterns, 'hygiene.test_patterns', DEFAULT_HYGIENE_CONFIG.test_patterns),
    scan_secrets: scanSecrets,
    ...(secrets !== undefined ? { secrets } : {}),
    ...(minCloneNodes !== undefined ? { min_clone_nodes: minCloneNodes } : {}),
    ...(minCanonCloneNodes !== undefined ? { min_canon_clone_nodes: minCanonCloneNodes } : {}),
    ...(nearClonePct !== undefined ? { near_clone_pct: nearClonePct } : {}),
    clone_allowlist: asStringArray(hygT.clone_allowlist, 'hygiene.clone_allowlist', []),
    contract_allowlist: asStringArray(hygT.contract_allowlist, 'hygiene.contract_allowlist', []),
    generated_type_clones: readCloneMode(hygT.generated_type_clones, 'hygiene.generated_type_clones'),
    generated_member_clones: readCloneMode(hygT.generated_member_clones, 'hygiene.generated_member_clones'),
    ...(ratchetFile !== undefined ? { ratchet_file: ratchetFile } : {}),
  };
}
