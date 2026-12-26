import {
  rsAdapterRequiresGhostWitness,
  rsAdapterStepVerdict,
  rsCheckProjectionPair,
  rsOracleObligationStatus,
  rsStoreIndexDispatch,
  rsStoreTraitAccessMode,
  rsTaskReproDomainVerdict,
  rsTaskReproRedToGreenPolicy,
  rsValueRemapPolicy,
} from '../../src/targets/rust/canon_rust.rules.canon.ts';
import type {
  RsAdapterChannel,
  RsProjKeyClass,
  RsValueRemapRole,
} from '../../src/targets/rust/canon_rust.types.canon.ts';
import { chooseSemanticsOutcome, ghostEffectPolicy } from '../../src/core/canon_core.rules.canon.ts';
import type { EffectKind, ErasedContextKind, IndexKind } from '../../src/core/canon_core.types.canon.ts';

export function liveRsStoreAccessTrait(isOwningArea: boolean, isReadsDep: boolean) {
  return rsStoreTraitAccessMode(isOwningArea, isReadsDep);
}

export function liveRsF01GhostErasure(ctx: ErasedContextKind, eff: EffectKind) {
  return ghostEffectPolicy(ctx, eff);
}

export function liveRsGate3TxCommit(requiresOk: boolean, refuses: boolean, hasDupEffectWrite: boolean) {
  if (!requiresOk) return 'rs_tx_disabled';
  if (refuses) return 'rs_tx_refused_rolled_back';
  return hasDupEffectWrite ? 'rs_tx_err_duplicate_effect_write' : 'rs_tx_committed';
}

export function liveRsGate3SameKeyCreateDestroy(pre: string, createThenDestroy: boolean) {
  if (!createThenDestroy) {
    if (pre === 'rs_key_absent') return 'rs_post_present';
    return 'rs_post_present';
  }
  return pre === 'rs_key_absent' ? 'rs_post_absent' : 'rs_post_reject_dup_key';
}

const ADMIN_ROLES = new Set(['rs_auth_owner', 'rs_auth_staff']);
const ALL_ROLES = new Set(['rs_auth_owner', 'rs_auth_staff', 'rs_auth_guest']);

export function liveRsGate4SubsetAuth(role: string, subsetOnly: boolean): boolean {
  return subsetOnly ? ADMIN_ROLES.has(role) : ALL_ROLES.has(role);
}

export function liveRsGate4ExactSetMatch(hasRead: boolean, hasWrite: boolean, pattern: string): boolean {
  switch (pattern) {
    case 'rs_pat_read_only': return hasRead && !hasWrite;
    case 'rs_pat_write_only': return !hasRead && hasWrite;
    case 'rs_pat_read_write': return hasRead && hasWrite;
    case 'rs_pat_empty': return !hasRead && !hasWrite;
    default: return false;
  }
}

export function liveRsIndexDispatch(hasCoveringIndex: boolean, kind: IndexKind, hasEqPrefix: boolean, hasInOnly: boolean, scanAllOptIn: boolean) {
  return rsStoreIndexDispatch(hasCoveringIndex, kind, hasEqPrefix, hasInOnly, scanAllOptIn);
}

export function liveRsF06UnionQuery(layout: string, _isAltVariant: boolean, _isNested: boolean) {
  return layout === 'layout_positional' ? 'access_by_positional_args' : 'access_by_field_name';
}

export function liveRsF07F09EnumSet(_op: string, _viaToSet: boolean, _hasDups: boolean, _isReversed: boolean, _isSubset: boolean) {
  return 'enum_order_declaration';
}

export function liveRsF08ChooseStore(hasEligible: boolean, hasWitness: boolean, witnessValid: boolean, hasDomBinding: boolean) {
  return chooseSemanticsOutcome(hasEligible, hasWitness, witnessValid, hasDomBinding);
}

export function liveRsF08ChooseOrder(isKeyedEntity: boolean) {
  return isKeyedEntity ? 'order_canonical_entity_key' : 'order_scalar_ord';
}

export function liveRsAdapterGhostWitness(hasGhostEntity: boolean, hasGhostState: boolean): boolean {
  return rsAdapterRequiresGhostWitness(hasGhostEntity, hasGhostState);
}

export function liveRsAdapterStepVerdict(outcomeMatches: boolean, isRefused: boolean, hasCreates: boolean, queueMatches: boolean, projectionMatches: boolean) {
  return rsAdapterStepVerdict(outcomeMatches, isRefused, hasCreates, queueMatches, projectionMatches);
}

export function liveRsAdapterCapabilities(needsProject: boolean, hasProject: boolean, needsHydrate: boolean, hasHydrate: boolean) {
  if (needsProject && !hasProject) return 'missing_capability_e510';
  if (needsHydrate && !hasHydrate) return 'missing_capability_e510';
  return 'capability_ok';
}

export function liveRsF02ProjectionPair(sameEntityKind: boolean, firstKey: RsProjKeyClass, secondKey: RsProjKeyClass, sameCanonicalHandle: boolean) {
  return rsCheckProjectionPair(sameEntityKind, firstKey, secondKey, sameCanonicalHandle);
}

export function liveRsF10RemapValue(channel: RsAdapterChannel, role: RsValueRemapRole, matchesDbIdText: boolean) {
  return rsValueRemapPolicy(channel, role, matchesDbIdText);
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
  return rsOracleObligationStatus(supported, hasCap, panickedOrFailed, guardHit, consequenceOk, strippedHits);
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

export function liveRsF18WitnessDomain(fingerprintMatches: boolean, argsInDomain: boolean, handlesLive: boolean, targetIsRust: boolean) {
  return rsTaskReproDomainVerdict(fingerprintMatches, argsInDomain, handlesLive, targetIsRust);
}

export function liveRsW406ConcurrencyPool(pool: string) {
  if (pool === 'non_empty_zero_pairs') return 'emit_vacuous_w406';
  if (pool === 'non_empty_one_order') return 'run_single_order_pair';
  return 'run_initial_trials';
}

export function liveRsTaskReproOutcome(basePasses: boolean, headPasses: boolean) {
  return rsTaskReproRedToGreenPolicy(basePasses, headPasses);
}
