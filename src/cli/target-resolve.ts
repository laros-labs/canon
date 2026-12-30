/**
 * Canon 1.0 CLI target and feature resolution backed by `canon_cli` specs.
 *
 * Accepts canonical `ts`, `js`, `python`, and `rust` target families and validates
 * `--features` against Core's universal 6-feature matrix (`app`, `validator`,
 * `store`, `port`, `oracle`, `adapter`).
 */

import type { TargetFamily, TargetFeature } from '../core/canon_core.types.canon.ts';
import { UNIVERSAL_FEATURE_NAMES, type UniversalFeatureName } from '../core/config-codegen-family.ts';
import { featureSelectionValid, resolveTargetName } from './canon_cli.rules.canon.ts';
import type { TargetNameError } from './canon_cli.types.canon.ts';

const FEATURE_TO_CORE: Readonly<Record<UniversalFeatureName, TargetFeature>> = Object.freeze({
  app: 'feat_app',
  validator: 'feat_validator',
  store: 'feat_store',
  port: 'feat_port',
  oracle: 'feat_oracle',
  adapter: 'feat_adapter',
});

const TARGET_FAMILY_MAP: Readonly<Record<'ts' | 'js' | 'python' | 'rust', TargetFamily>> = Object.freeze({
  ts: 'fam_ts',
  js: 'fam_js',
  python: 'fam_python',
  rust: 'fam_rust',
});

const ALLOWED_FEATURES_TEXT = UNIVERSAL_FEATURE_NAMES.join(', ');

export type ResolvedCliTarget =
  | {
      readonly ok: true;
      readonly id: 'ts' | 'js' | 'python' | 'rust';
      readonly resolution: 'res_ts' | 'res_js' | 'res_python' | 'res_rust';
    }
  | {
      readonly ok: false;
      readonly resolution: TargetNameError;
      readonly error: string;
    };

/** Resolves a raw `--target` flag value against the `canon_cli` 4-target policy. */
export function resolveCliCodegenTarget(rawTarget: string): ResolvedCliTarget {
  const clean = rawTarget.trim();
  const lower = clean.toLowerCase();
  const isTs = lower === 'ts' || lower === 'typescript';
  const isJs = lower === 'js' || lower === 'javascript' || lower === 'jsdoc';
  const isPython = lower === 'python' || lower === 'py';
  const isRust = lower === 'rust' || lower === 'rs';
  const res = resolveTargetName(isTs, isJs, isPython, isRust);

  if (res.ok) {
    if (res.value === 'fam_ts') return { ok: true, id: 'ts', resolution: 'res_ts' };
    if (res.value === 'fam_js') return { ok: true, id: 'js', resolution: 'res_js' };
    if (res.value === 'fam_python') return { ok: true, id: 'python', resolution: 'res_python' };
    return { ok: true, id: 'rust', resolution: 'res_rust' };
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

/** Validates requested CLI features against Core's universal 6-feature matrix for a built-in family target. */
export function validateFeaturesForTarget(
  targetId: 'ts' | 'js' | 'python' | 'rust',
  features: readonly string[],
): { readonly ok: true } | { readonly ok: false; readonly error: string } {
  const family = TARGET_FAMILY_MAP[targetId];
  for (const feat of features) {
    const coreFeat = Object.hasOwn(FEATURE_TO_CORE, feat) ? FEATURE_TO_CORE[feat as UniversalFeatureName] : undefined;
    if (coreFeat === undefined || !featureSelectionValid(family, coreFeat)) {
      return {
        ok: false,
        error: `Feature "${feat}" is not valid for target "${targetId}". Allowed features: ${ALLOWED_FEATURES_TEXT}.`,
      };
    }
  }
  return { ok: true };
}
