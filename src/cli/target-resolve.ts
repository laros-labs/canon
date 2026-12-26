/**
 * Option A CLI target and feature resolution backed by `canon_cli` specs.
 *
 * Accepts only canonical `ts`, `python`, and `rust` target families, rejects legacy
 * split target names with migration hints, and validates `--features` against
 * Core's `featureSelectionValid` matrix.
 */

import type { TargetFamily, TargetFeature } from '../core/canon_core.types.canon.ts';
import { featureSelectionValid, resolveTargetName } from './canon_cli.rules.canon.ts';
import type { LegacyTargetName, TargetNameResolution } from './canon_cli.types.canon.ts';

export interface LegacyMigrationHint {
  readonly target: 'ts' | 'python' | 'rust';
  readonly feature: string;
}

const LEGACY_CANONICAL_HINTS: Readonly<Record<LegacyTargetName, LegacyMigrationHint>> = Object.freeze({
  leg_ts_app: { target: 'ts', feature: 'app' },
  leg_ts_zod: { target: 'ts', feature: 'zod' },
  leg_ts_store: { target: 'ts', feature: 'store' },
  leg_python_app: { target: 'python', feature: 'app' },
  leg_py_app: { target: 'python', feature: 'app' },
  leg_py_pydantic: { target: 'python', feature: 'pydantic' },
  leg_py_store: { target: 'python', feature: 'store' },
});

const LEGACY_NAME_TO_HINT: Readonly<Record<string, LegacyMigrationHint>> = Object.freeze({
  'ts-app': LEGACY_CANONICAL_HINTS.leg_ts_app,
  'ts-contract': LEGACY_CANONICAL_HINTS.leg_ts_app,
  'ts-contracts': LEGACY_CANONICAL_HINTS.leg_ts_app,
  'typescript-app': LEGACY_CANONICAL_HINTS.leg_ts_app,
  'ts-zod': LEGACY_CANONICAL_HINTS.leg_ts_zod,
  zod: LEGACY_CANONICAL_HINTS.leg_ts_zod,
  'ts-zod4': LEGACY_CANONICAL_HINTS.leg_ts_zod,
  'ts-store': LEGACY_CANONICAL_HINTS.leg_ts_store,
  store: LEGACY_CANONICAL_HINTS.leg_ts_store,
  'ts-storeport': LEGACY_CANONICAL_HINTS.leg_ts_store,
  'ts-adapter': { target: 'ts', feature: 'adapter' },
  adapter: { target: 'ts', feature: 'adapter' },
  'ts-adapter-factory': { target: 'ts', feature: 'adapter' },
  'ts-oracle': { target: 'ts', feature: 'oracle' },
  'python-app': LEGACY_CANONICAL_HINTS.leg_python_app,
  'py-app': LEGACY_CANONICAL_HINTS.leg_py_app,
  'py-contract': LEGACY_CANONICAL_HINTS.leg_py_app,
  'py-contracts': LEGACY_CANONICAL_HINTS.leg_py_app,
  'py-pydantic': LEGACY_CANONICAL_HINTS.leg_py_pydantic,
  'python-pydantic': LEGACY_CANONICAL_HINTS.leg_py_pydantic,
  pydantic: LEGACY_CANONICAL_HINTS.leg_py_pydantic,
  'py-store': LEGACY_CANONICAL_HINTS.leg_py_store,
  'python-store': LEGACY_CANONICAL_HINTS.leg_py_store,
  'py-storeport': LEGACY_CANONICAL_HINTS.leg_py_store,
  'py-adapter': { target: 'python', feature: 'adapter' },
  'python-adapter': { target: 'python', feature: 'adapter' },
  'py-adapter-factory': { target: 'python', feature: 'adapter' },
  'py-oracle': { target: 'python', feature: 'oracle' },
  'rust-app': { target: 'rust', feature: 'app' },
  'rs-app': { target: 'rust', feature: 'app' },
  'rs-contract': { target: 'rust', feature: 'app' },
  'rs-contracts': { target: 'rust', feature: 'app' },
  'rust-serde': { target: 'rust', feature: 'serde' },
  'rs-serde': { target: 'rust', feature: 'serde' },
  serde: { target: 'rust', feature: 'serde' },
  'rust-store': { target: 'rust', feature: 'store' },
  'rs-store': { target: 'rust', feature: 'store' },
  'rs-storeport': { target: 'rust', feature: 'store' },
  'rust-adapter': { target: 'rust', feature: 'adapter' },
  'rs-adapter': { target: 'rust', feature: 'adapter' },
  'rust-oracle': { target: 'rust', feature: 'oracle' },
  'rs-oracle': { target: 'rust', feature: 'oracle' },
});

const FEATURE_TO_CORE: Readonly<Record<string, TargetFeature>> = Object.freeze({
  app: 'feat_app',
  zod: 'feat_zod',
  pydantic: 'feat_pydantic',
  serde: 'feat_serde',
  store: 'feat_store',
  oracle: 'feat_oracle',
  adapter: 'feat_adapter',
});

const TARGET_FAMILY_MAP: Readonly<Record<'ts' | 'python' | 'rust', TargetFamily>> = Object.freeze({
  ts: 'fam_ts',
  python: 'fam_python',
  rust: 'fam_rust',
});

const ALLOWED_FEATURES_TEXT: Readonly<Record<'ts' | 'python' | 'rust', string>> = Object.freeze({
  ts: 'app, zod, store, oracle, adapter',
  python: 'app, pydantic, store, oracle, adapter',
  rust: 'app, serde, store, oracle, adapter',
});

export type ResolvedCliTarget =
  | {
      readonly ok: true;
      readonly id: 'ts' | 'python' | 'rust';
      readonly resolution: Extract<TargetNameResolution, 'res_ts' | 'res_python' | 'res_rust'>;
    }
  | {
      readonly ok: false;
      readonly resolution: Extract<TargetNameResolution, 'res_rejected_legacy' | 'res_unknown'>;
      readonly error: string;
    };

/** Resolves a raw `--target` flag value against the Option A `canon_cli` policy. */
export function resolveCliCodegenTarget(rawTarget: string): ResolvedCliTarget {
  const clean = rawTarget.trim();
  const lower = clean.toLowerCase();
  const isTs = lower === 'ts' || lower === 'typescript';
  const isPython = lower === 'python' || lower === 'py';
  const isRust = lower === 'rust' || lower === 'rs';
  const legacyHint = Object.hasOwn(LEGACY_NAME_TO_HINT, lower) ? LEGACY_NAME_TO_HINT[lower] : undefined;
  const resolution = resolveTargetName(isTs, isPython, isRust, legacyHint !== undefined);

  if (resolution === 'res_ts') return { ok: true, id: 'ts', resolution };
  if (resolution === 'res_python') return { ok: true, id: 'python', resolution };
  if (resolution === 'res_rust') return { ok: true, id: 'rust', resolution };
  if (resolution === 'res_rejected_legacy' && legacyHint !== undefined) {
    return {
      ok: false,
      resolution,
      error: `Legacy target "${clean}" is no longer supported. Use --target ${legacyHint.target} --features ${legacyHint.feature} instead.`,
    };
  }
  return { ok: false, resolution: 'res_unknown', error: `unknown target "${clean}".` };
}

/** Parses repeatable/comma-separated `--features` flags; returns `undefined` when omitted. */
export function parseCliFeaturesFlag(
  rawValues: readonly string[],
): { readonly ok: true; readonly features?: readonly string[] } | { readonly ok: false; readonly error: string } {
  if (rawValues.length === 0) return { ok: true };
  const out: string[] = [];
  const seen = new Set<string>();
  for (const val of rawValues) {
    const parts = val.split(',').map(s => s.trim().toLowerCase());
    if (parts.some(p => p.length === 0)) {
      return { ok: false, error: '"--features" requires a non-empty feature name' };
    }
    for (const part of parts) {
      if (!seen.has(part)) {
        seen.add(part);
        out.push(part);
      }
    }
  }
  return { ok: true, features: out };
}

/** Validates requested CLI features against Core's matrix for a built-in family target. */
export function validateFeaturesForTarget(
  targetId: 'ts' | 'python' | 'rust',
  features: readonly string[],
): { readonly ok: true } | { readonly ok: false; readonly error: string } {
  const family = TARGET_FAMILY_MAP[targetId];
  for (const feat of features) {
    const coreFeat = Object.hasOwn(FEATURE_TO_CORE, feat) ? FEATURE_TO_CORE[feat] : undefined;
    if (coreFeat === undefined || !featureSelectionValid(family, coreFeat)) {
      return {
        ok: false,
        error: `Feature "${feat}" is not valid for target "${targetId}". Allowed features: ${ALLOWED_FEATURES_TEXT[targetId]}.`,
      };
    }
  }
  return { ok: true };
}
