import type { EffectKind, ErasedContextKind, IndexKind } from '../../src/core/canon_core.types.canon.ts';
import type { RsAdapterChannel, RsProjKeyClass, RsValueRemapRole } from '../../src/targets/rust/canon_rust.types.canon.ts';
import { checkProgram } from '../../src/core/checker.ts';
import { parse } from '../../src/core/parser.ts';
import { compileRustFamily } from '../../src/targets/rust/family.ts';

export function liveRsStoreAccessTrait(isOwningArea: boolean, isReadsDep: boolean) {
  if (isOwningArea) return 'rs_trait_read_write_batch';
  return isReadsDep ? 'rs_trait_read_only_ref' : 'rs_trait_no_access';
}

export function liveRsF01GhostErasure(ctx: ErasedContextKind, eff: EffectKind) {
  if (ctx === 'runtime_context') return 'ghost_effect_ok_keep';
  if (eff === 'effect_pure') return 'ghost_effect_ok_erase';
  return 'ghost_effect_reject_e320';
}

export function liveRsGate3TxCommit(requiresOk: boolean, refuses: boolean, hasDupEffectWrite: boolean) {
  if (!requiresOk) return 'rs_tx_disabled';
  if (refuses) return 'rs_tx_refused_rolled_back';
  return hasDupEffectWrite ? 'rs_tx_err_duplicate_effect_write' : 'rs_tx_committed';
}

export function liveRsGate3SameKeyCreateDestroy(pre: string, createThenDestroy: boolean) {
  if (!createThenDestroy) return 'rs_post_present';
  return pre === 'rs_key_absent' ? 'rs_post_absent' : 'rs_post_reject_dup_key';
}

const ADMIN_ROLES = new Set(['auth_owner', 'auth_staff']);
const ALL_ROLES = new Set(['auth_owner', 'auth_staff', 'auth_guest']);

export function liveRsGate4SubsetAuth(role: string, subsetOnly: boolean): boolean {
  return subsetOnly ? ADMIN_ROLES.has(role) : ALL_ROLES.has(role);
}

export function liveRsGate4ExactSetMatch(hasRead: boolean, hasWrite: boolean, pattern: string): boolean {
  switch (pattern) {
    case 'rs_pat_read_only':
      return hasRead && !hasWrite;
    case 'rs_pat_write_only':
      return !hasRead && hasWrite;
    case 'rs_pat_read_write':
      return hasRead && hasWrite;
    case 'rs_pat_empty':
      return !hasRead && !hasWrite;
    default:
      return false;
  }
}

export function liveRsIndexDispatch(
  hasCoveringIndex: boolean,
  kind: IndexKind,
  hasEqPrefix: boolean,
  hasInOnly: boolean,
  scanAllOptIn: boolean,
) {
  if (!hasCoveringIndex) return scanAllOptIn ? 'rs_dispatch_scan_all_w431' : 'rs_dispatch_reject_e426';
  if (kind === 'idx_key') {
    if (hasEqPrefix && !hasInOnly) return 'rs_dispatch_by_key';
    if (!hasEqPrefix && hasInOnly) return 'rs_dispatch_by_keys';
    return 'rs_dispatch_by_index';
  }
  if (kind === 'idx_unique') return 'rs_dispatch_by_unique';
  return 'rs_dispatch_by_index';
}

export function liveRsF06UnionQuery(layout: string, _isAltVariant: boolean, _isNested: boolean) {
  return layout === 'layout_positional' ? 'access_by_positional_args' : 'access_by_field_name';
}

export function liveRsF07F09EnumSet(_op: string, _viaToSet: boolean, _hasDups: boolean, _isReversed: boolean, _isSubset: boolean) {
  return 'enum_order_declaration';
}

export function liveRsF08ChooseStore(hasEligible: boolean, hasWitness: boolean, witnessValid: boolean, hasDomBinding: boolean) {
  if (!hasDomBinding) return 'choose_reject_missing_binding';
  if (hasWitness && (!hasEligible || !witnessValid)) return 'choose_reject_invalid_witness';
  if (!hasEligible) return 'choose_disabled_no_write';
  return hasWitness ? 'choose_preserved_witness' : 'choose_selected_canonical';
}

export function liveRsF08ChooseOrder(isKeyedEntity: boolean) {
  return isKeyedEntity ? 'order_canonical_entity_key' : 'order_scalar_ord';
}

const ghostAdapterCache = new Map<string, boolean>();
/** Exercises live `compileRustFamily(['app', 'adapter'])` checking `GhostWitnesses` emission. */
export function liveRsAdapterGhostWitness(hasGhostEntity: boolean, hasGhostState: boolean): boolean {
  const key = `${hasGhostEntity}|${hasGhostState}`;
  const hit = ghostAdapterCache.get(key);
  if (hit !== undefined) return hit;
  const entFields = hasGhostEntity ? 'key id: String, ghost g: Int' : 'key id: String';
  const stFields = hasGhostState ? 'var n: Int = 0, ghost gs: Int = 0' : 'var n: Int = 0';
  const spec = `canon 1.0\narea gw\nentity E { ${entFields} }\nstate { ${stFields} }\naction bump() because "Bump counter." { state.n := state.n + 1 }\n`;
  const parsed = parse(spec, 'gw.canon');
  const checked = checkProgram([{ file: 'gw.canon', ast: parsed.ast! }]);
  const files = compileRustFamily(checked.program!, { features: ['app', 'adapter'], defaultOutDir: 'gen' });
  const adapterCode = files.find(f => f.path.endsWith('.adapter.canon.rs'))?.content ?? '';
  const required = adapterCode.includes('GhostWitnesses');
  ghostAdapterCache.set(key, required);
  return required;
}

export function liveRsAdapterStepVerdict(
  outcomeMatches: boolean,
  isRefused: boolean,
  hasCreates: boolean,
  queueMatches: boolean,
  projectionMatches: boolean,
) {
  if (!outcomeMatches) return 'rs_step_outcome_e506';
  if (isRefused && hasCreates) return 'rs_step_handle_e509';
  if (!isRefused && !queueMatches) return 'rs_step_handle_e509';
  if (!projectionMatches) return 'rs_step_projection_e506';
  return 'rs_step_ok';
}

export function liveRsAdapterCapabilities(needsProject: boolean, hasProject: boolean, needsHydrate: boolean, hasHydrate: boolean) {
  if (needsProject && !hasProject) return 'missing_capability_e510';
  if (needsHydrate && !hasHydrate) return 'missing_capability_e510';
  return 'capability_ok';
}

export function liveRsF02ProjectionPair(
  sameEntityKind: boolean,
  firstKey: RsProjKeyClass,
  secondKey: RsProjKeyClass,
  sameCanonicalHandle: boolean,
) {
  if (firstKey === 'rs_pkey_ambiguous' || secondKey === 'rs_pkey_ambiguous') return 'rs_proj_err_ambiguous';
  if (firstKey === 'rs_pkey_unknown' || secondKey === 'rs_pkey_unknown') return 'rs_proj_err_unknown_id';
  if (sameEntityKind && sameCanonicalHandle) return 'rs_proj_err_dup_canonical';
  return 'rs_proj_ok';
}

export function liveRsF10RemapValue(_channel: RsAdapterChannel, role: RsValueRemapRole, _matchesDbIdText: boolean) {
  if (role === 'rs_val_plain_string') return 'rs_remap_preserve_verbatim';
  if (role === 'rs_val_entity_ref') return 'rs_remap_translate_handle';
  return 'rs_remap_recurse_container';
}

export function liveRsGate1Invariance(_noWitnessCache: boolean, _coverageReport: boolean, lawIsBuggy: boolean): boolean {
  return lawIsBuggy;
}

export function liveRsGate2CoverageStatus(
  supported: boolean,
  hasCap: boolean,
  panickedOrFailed: boolean,
  guardHit: boolean,
  consequenceOk: boolean,
  strippedHits: boolean,
) {
  if (!supported) return 'ob_unsupported';
  if (!hasCap) return 'ob_missing_adapter_capability';
  if (panickedOrFailed) return 'ob_failed';
  if (!guardHit) return 'ob_budget_exhausted';
  if (!consequenceOk) return 'ob_failed';
  return strippedHits ? 'ob_budget_exhausted' : 'ob_covered';
}

export function liveRsF03ReproGuard(
  witnessValid: boolean,
  baseGuardHit: boolean,
  baseFailed: boolean,
  headGuardHit: boolean,
  headPassed: boolean,
) {
  if (!witnessValid) return 'repro_guard_invalid_witness';
  if (!baseGuardHit || !baseFailed) return 'repro_guard_base_not_red';
  if (!headPassed) return 'repro_guard_head_still_red';
  return headGuardHit ? 'repro_guard_verified_red_to_green' : 'repro_guard_lost';
}

export function liveRsF18WitnessDomain(_fingerprintMatches: boolean, argsInDomain: boolean, handlesLive: boolean, targetIsRust: boolean) {
  return argsInDomain && handlesLive && targetIsRust ? 'task_repro_domain_ok' : 'task_repro_reject_e703';
}

export function liveRsW406ConcurrencyPool(pool: string) {
  if (pool === 'non_empty_zero_pairs') return 'emit_vacuous_w406';
  if (pool === 'non_empty_one_order') return 'run_single_order_pair';
  return 'run_initial_trials';
}

export function liveRsTaskReproOutcome(basePasses: boolean, headPasses: boolean) {
  if (basePasses) return 'rs_repro_base_passes_e707';
  return headPasses ? 'rs_repro_verified' : 'rs_repro_head_fails_e708';
}
