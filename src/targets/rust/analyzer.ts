import type { CanonConfig } from '../../core/config.ts';
import { CanonConfigError } from '../../core/toml.ts';
import { rsEditionAndSafetyPolicy } from './canon_rust.rules.canon.ts';
import type { RsCargoEditionInput } from './canon_rust.types.canon.ts';

export interface RustTargetConfig {
  readonly edition: '2024';
  readonly cargo_manifest?: string;
  readonly cargo_bin?: string;
  readonly crate_name?: string;
  readonly target_dir?: string;
  readonly test_runner?: string;
}

const ALLOWED_RUST_TARGET_KEYS = new Set([
  'edition',
  'cargo_manifest',
  'cargo_bin',
  'crate_name',
  'target_dir',
  'test_runner',
]);

/**
 * Validates `[targets.rust]` strictly enforcing Rust Edition 2024 only (zero legacy compat).
 */
export function resolveRustTargetConfig(config: CanonConfig): RustTargetConfig {
  const raw = config.targets.rust ?? config.targets.rs;
  if (raw === undefined) {
    return { edition: '2024' };
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_RUST_TARGET_KEYS.has(key)) {
      throw new CanonConfigError(`Unknown key "targets.rust.${key}" in canon.toml.`);
    }
  }
  const editionVal = raw.edition;
  const editionInput: RsCargoEditionInput =
    editionVal === undefined
      ? 'edition_2024'
      : editionVal === '2024'
        ? 'edition_2024'
        : editionVal === '2021'
          ? 'edition_2021'
          : editionVal === '2018'
            ? 'edition_2018'
            : editionVal === '2015'
              ? 'edition_2015'
              : 'edition_unknown';
  const verdict = rsEditionAndSafetyPolicy(editionInput, true);
  if (verdict !== 'rs_edition_ok') {
    throw new CanonConfigError(
      `Unsupported Rust edition "${String(editionVal)}" in [targets.rust]. Canon supports Edition 2024 only.`,
    );
  }
  const optStr = (k: string): string | undefined => {
    const v = raw[k];
    if (v === undefined) return undefined;
    if (typeof v !== 'string') throw new CanonConfigError(`Expected "targets.rust.${k}" to be a string.`);
    return v;
  };
  return {
    edition: '2024',
    ...(optStr('cargo_manifest') !== undefined ? { cargo_manifest: optStr('cargo_manifest') } : {}),
    ...(optStr('cargo_bin') !== undefined ? { cargo_bin: optStr('cargo_bin') } : {}),
    ...(optStr('crate_name') !== undefined ? { crate_name: optStr('crate_name') } : {}),
    ...(optStr('target_dir') !== undefined ? { target_dir: optStr('target_dir') } : {}),
    ...(optStr('test_runner') !== undefined ? { test_runner: optStr('test_runner') } : {}),
  };
}

export { analyzeRustBoundaries } from './boundaries.ts';
export { analyzeRustHygiene } from './hygiene.ts';
export { analyzeRustReuse } from './reuse.ts';
export { analyzeRustCodeSurface, extractRustPublicDocs, type RustPublicDocEntry } from './surface.ts';
