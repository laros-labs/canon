/**
 * Emits 100% `std`-only Edition 2024 pre/post/temporal (`next`, `at`, `unchanged`)
 * world snapshot evaluators and Maranget obligation tagging for `<area>.oracle.canon.rs`.
 *
 * Also re-exports the `canon_rust.rules.canon.ts` spec rules used by `test-runner.ts`
 * so Gate G2 (coverage honesty) and F18 (cached witness replay) match the spec exactly.
 */

import { rsCachedWitnessAction, rsOracleObligationStatus } from '../canon_rust.rules.canon.ts';
import type {
  ObligationStatus as canon_core__ObligationStatus,
  WitnessCacheStatus as canon_core__WitnessCacheStatus,
} from '../../../core/canon_core.types.canon.ts';
import type { RsCachedWitnessAction } from '../canon_rust.types.canon.ts';

export { rsCachedWitnessAction, rsOracleObligationStatus };

/** Evaluates obligation status via the generated `canon_rust` spec rule (Gate G2). */
export function classifyOracleObligation(params: {
  readonly supported: boolean;
  readonly hasAdapterCap: boolean;
  readonly panickedOrFailed: boolean;
  readonly guardHit: boolean;
  readonly consequenceOk: boolean;
  readonly strippedStillHits: boolean;
}): canon_core__ObligationStatus {
  return rsOracleObligationStatus(
    params.supported,
    params.hasAdapterCap,
    params.panickedOrFailed,
    params.guardHit,
    params.consequenceOk,
    params.strippedStillHits,
  );
}

/** Evaluates cached witness replay disposition via the generated `canon_rust` spec rule (F18). */
export function classifyCachedWitness(params: {
  readonly cacheStatus: canon_core__WitnessCacheStatus;
  readonly domainValid: boolean;
  readonly handlesLive: boolean;
  readonly traceLegal: boolean;
  readonly guardHit: boolean;
  readonly lawHolds: boolean;
}): RsCachedWitnessAction {
  return rsCachedWitnessAction(
    params.cacheStatus,
    params.domainValid,
    params.handlesLive,
    params.traceLegal,
    params.guardHit,
    params.lawHolds,
  );
}

export function emitRustOracleWorlds(): string[] {
  return [
    '// --- Pre/Post/Temporal World Snapshot & Trace Evaluator ---',
    '#[derive(Debug, Clone, PartialEq)]',
    'pub struct OracleWorld {',
    '    pub step_index: usize,',
    '    pub pre_state: BTreeMap<String, WireValue>,',
    '    pub post_state: BTreeMap<String, WireValue>,',
    '    pub history: Vec<BTreeMap<String, WireValue>>,',
    '}',
    '',
    'impl OracleWorld {',
    '    #[must_use]',
    '    pub fn new(initial: BTreeMap<String, WireValue>) -> Self {',
    '        Self {',
    '            step_index: 0,',
    '            pre_state: initial.clone(),',
    '            post_state: initial.clone(),',
    '            history: vec![initial],',
    '        }',
    '    }',
    '',
    '    pub fn commit_step(&mut self, next_state: BTreeMap<String, WireValue>) {',
    '        self.pre_state = self.post_state.clone();',
    '        self.post_state = next_state.clone();',
    '        self.history.push(next_state);',
    '        self.step_index += 1;',
    '    }',
    '',
    '    #[must_use]',
    '    pub fn pre(&self, field: &str) -> Option<&WireValue> {',
    '        self.pre_state.get(field)',
    '    }',
    '',
    '    #[must_use]',
    '    pub fn next(&self, field: &str) -> Option<&WireValue> {',
    '        self.post_state.get(field)',
    '    }',
    '',
    '    #[must_use]',
    '    pub fn at(&self, step: usize, field: &str) -> Option<&WireValue> {',
    '        self.history.get(step).and_then(|s| s.get(field))',
    '    }',
    '',
    '    #[must_use]',
    '    pub fn unchanged(&self, field: &str) -> bool {',
    '        self.pre_state.get(field) == self.post_state.get(field)',
    '    }',
    '}',
    '',
    '// --- Maranget Obligation Tagger & Gate G2 Honesty Status ---',
    '#[derive(Debug, Clone, Copy, PartialEq, Eq)]',
    'pub enum ObligationStatus {',
    '    Covered,',
    '    Failed,',
    '    Vacuous,',
    '    Unsupported,',
    '    MissingCapability,',
    '}',
    '',
    '#[derive(Debug, Clone, PartialEq, Eq)]',
    'pub struct ObligationRecord {',
    '    pub id: String,',
    '    pub law: String,',
    '    pub status: ObligationStatus,',
    '    pub guard_hits: u64,',
    '    pub stripped_guard_hits: u64,',
    '}',
    '',
    '/// Gate G2 coverage honesty: `Covered` requires positive guard-hit evidence and passing consequence.',
    '/// Any panic or failure forces `Failed`.',
    '#[must_use]',
    'pub const fn evaluate_obligation(',
    '    supported: bool,',
    '    has_adapter_cap: bool,',
    '    panicked_or_failed: bool,',
    '    guard_hit: bool,',
    '    consequence_ok: bool,',
    ') -> ObligationStatus {',
    '    if !supported {',
    '        return ObligationStatus::Unsupported;',
    '    }',
    '    if !has_adapter_cap {',
    '        return ObligationStatus::MissingCapability;',
    '    }',
    '    if panicked_or_failed {',
    '        return ObligationStatus::Failed;',
    '    }',
    '    if !guard_hit {',
    '        return ObligationStatus::Vacuous;',
    '    }',
    '    if !consequence_ok {',
    '        return ObligationStatus::Failed;',
    '    }',
    '    ObligationStatus::Covered',
    '}',
    '',
  ];
}
