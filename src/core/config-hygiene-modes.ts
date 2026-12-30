/**
 * Pure `[hygiene]` preset, strictness, deny-list, and allowlist mode-resolution helpers.
 * Extracted from `config-hygiene.ts` to keep both files well under the 600-line limit.
 */

import { resolveHygienePresetModes, resolveSpecHygieneMode, resolveSpecModelingMode } from './canon_guardrails.rules.canon.ts';
import type {
  CodeHygieneCheckKind,
  HygienePreset,
  ResolvedHygienePresetModes,
  SpecHygieneCheckKind,
  SpecHygieneMode,
  SpecStrictnessProfile,
} from './canon_guardrails.types.canon.ts';
import {
  isDiagnosticCodeDenied,
  type HygieneCloneMode,
  type HygieneConfig,
  type HygienePresetMode,
  type SpecStrictnessMode,
} from './config-hygiene.ts';
import type { DiagnosticCode } from './diagnostics.ts';
import { toPosixPath } from './paths.ts';

/** Maps a config preset mode string to the canonical spec enum. */
export function toHygienePreset(mode: HygienePresetMode | undefined): HygienePreset | null {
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

/** Maps a spec strictness profile enum back to the config string literal. */
export function fromSpecStrictnessProfile(p: SpecStrictnessProfile): SpecStrictnessMode {
  switch (p) {
    case 'strictness_standard':
      return 'standard';
    case 'strictness_warn':
      return 'warn';
    case 'strictness_strict':
      return 'strict';
  }
}

/** Maps a config strictness literal to the canonical spec enum. */
export function toSpecStrictnessProfile(mode: SpecStrictnessMode | undefined): SpecStrictnessProfile {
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
    case 'chk_spec_modeling':
      return hygiene.spec_modeling;
  }
}

function resolveEffectiveHygieneMode(
  hygiene: HygieneConfig,
  strictness: HygieneConfig['spec_strictness'],
  override: HygieneCloneMode | undefined,
  code: DiagnosticCode,
): SpecHygieneMode {
  const inDeny = isDiagnosticCodeDenied(code, hygiene.deny);
  return resolveSpecHygieneMode(toSpecStrictnessProfile(strictness), override !== undefined, toSpecHygieneMode(override), inDeny);
}

/** Resolves effective mode for a semantic spec hygiene check via spec-defined mode grids (`W538` defaults to warn). */
export function effectiveSpecHygieneMode(hygiene: HygieneConfig, kind: SpecHygieneCheckKind, code: DiagnosticCode): SpecHygieneMode {
  const override = overrideForSpecHygieneCheck(hygiene, kind);
  if (kind === 'chk_spec_modeling') {
    if (
      hygiene.preset === 'none' &&
      override === undefined &&
      (hygiene.spec_strictness === undefined || hygiene.spec_strictness === 'standard')
    ) {
      return 'hygiene_off';
    }
    const inDeny = isDiagnosticCodeDenied(code, hygiene.deny);
    return resolveSpecModelingMode(
      toSpecStrictnessProfile(hygiene.spec_strictness),
      override !== undefined,
      toSpecHygieneMode(override),
      inDeny,
    );
  }
  return resolveEffectiveHygieneMode(hygiene, hygiene.spec_strictness, override, code);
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
