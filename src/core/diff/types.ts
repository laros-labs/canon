import type { Decl } from '../ast.ts';
import type { Diagnostic, Span } from '../diagnostics.ts';
import type { ExternProvenance } from '../glue/extern-plan.ts';
import type { CodeSurfaceDelta } from '../target.ts';

export interface GridCellFlip {
  readonly inputs: readonly string[];
  readonly old_outcome: string;
  readonly new_outcome: string;
}

export interface ChangedSymbolDiff {
  readonly area: string;
  readonly kind: string;
  readonly name: string;
  readonly change: 'added' | 'modified' | 'removed';
  readonly grid_flips?: readonly GridCellFlip[];
  readonly old_decisions: readonly string[];
  readonly new_decisions: readonly string[];
}

export interface WildcardAbsorption {
  readonly area: string;
  readonly grid: string;
  readonly enum_name: string;
  readonly new_variants: readonly string[];
}

export interface CitedDecisionRecord {
  readonly area: string;
  readonly kind: string;
  readonly name: string;
  readonly decisions: readonly string[];
  readonly file?: string;
  readonly span?: Span;
}

export interface ProviderProfileDiff {
  readonly key: string;
  readonly change: 'added' | 'modified' | 'removed';
  readonly changed_fields: readonly string[];
  readonly base?: ExternProvenance;
  readonly head?: ExternProvenance;
  readonly exact_replay_compatible: boolean;
}

export interface AffectedWitnessDiff {
  readonly area: string;
  readonly path?: string;
  readonly law?: string;
  readonly obligationId?: string;
  readonly reason: string;
}

export interface DiffWitnessInput {
  readonly area: string;
  readonly path?: string;
  readonly law?: string;
  readonly obligationId?: string;
  readonly externProvenance?: ExternProvenance;
}

export interface CanonDiffReport {
  readonly base_ref: string;
  readonly changed_symbols: readonly ChangedSymbolDiff[];
  readonly wildcard_absorptions: readonly WildcardAbsorption[];
  readonly diagnostics: readonly Diagnostic[];
  readonly cited_decisions: readonly CitedDecisionRecord[];
  readonly code_surface?: CodeSurfaceDelta;
  readonly provider_profile_changes?: readonly ProviderProfileDiff[];
  readonly affected_witnesses?: readonly AffectedWitnessDiff[];
}

export interface IndexedDecl {
  readonly key: string;
  readonly kind: string;
  readonly name: string;
  readonly decl: Decl;
  readonly normalized: string;
  readonly decisions: readonly string[];
}
