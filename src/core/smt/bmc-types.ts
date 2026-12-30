/**
 * Pure Core types for Z3-BMC (`reach_trace`) bounded model checking.
 *
 * Zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { CanonValue } from '../eval/values.ts';
import type { SemType } from '../types.ts';
import type { SExpr } from './sexpr.ts';
export type { SmtRawResult, SmtSolverExecutor } from './types.ts';

/** Options controlling bounded model checking horizon, timeout, and finite slot bounds. */
export interface Z3BmcOptions {
  readonly maxSteps?: number;
  readonly timeoutMs?: number;
  readonly defaultAtoms?: number;
  readonly backendId?: string;
}

/** Primitive SMT-LIB2 sort supported by the pure BMC encoder. */
export type BmcScalarSort = 'Bool' | 'Int' | 'String';

/**
 * Flattened representation of a Canon `SemType` as one or more SMT-LIB2 scalar variables.
 * Every leaf carries a deterministic suffix appended to the variable stem.
 */
export type BmcTypeLayout =
  | { readonly kind: 'unit' }
  | { readonly kind: 'bool'; readonly semType: SemType }
  | { readonly kind: 'int'; readonly semType: SemType; readonly min?: bigint; readonly max?: bigint }
  | { readonly kind: 'decimal'; readonly precision: number; readonly scale: number; readonly semType: SemType }
  | { readonly kind: 'timestamp'; readonly semType: SemType }
  | { readonly kind: 'duration'; readonly semType: SemType }
  | { readonly kind: 'string'; readonly semType: SemType; readonly minLen?: number; readonly maxLen?: number }
  | {
      readonly kind: 'enum';
      readonly area: string;
      readonly name: string;
      readonly members: readonly string[];
      readonly intValues?: ReadonlyMap<string, number>;
      readonly allowedOrdinals: readonly number[];
      readonly semType: SemType;
    }
  | {
      readonly kind: 'lattice';
      readonly area: string;
      readonly name: string;
      readonly members: readonly string[];
      readonly leqMatrix?: readonly (readonly boolean[])[];
      readonly semType: SemType;
    }
  | { readonly kind: 'entity'; readonly area: string; readonly name: string; readonly bound: number; readonly semType: SemType }
  | { readonly kind: 'atom'; readonly area: string; readonly name: string; readonly bound: number; readonly semType: SemType }
  | { readonly kind: 'option'; readonly elem: BmcTypeLayout; readonly semType: SemType }
  | { readonly kind: 'interval'; readonly elem: BmcTypeLayout; readonly semType: SemType }
  | { readonly kind: 'tuple'; readonly elems: readonly BmcTypeLayout[]; readonly semType: SemType }
  | {
      readonly kind: 'record';
      readonly typeName?: string;
      readonly fields: readonly { readonly name: string; readonly layout: BmcTypeLayout }[];
      readonly semType: SemType;
    }
  | {
      readonly kind: 'set_enum';
      readonly area: string;
      readonly name: string;
      readonly members: readonly string[];
      readonly intValues?: ReadonlyMap<string, number>;
      readonly allowedOrdinals?: readonly number[];
      readonly semType: SemType;
    };

/** Flattened symbolic expression matching a {@link BmcTypeLayout}. */
export type BmcSymVal =
  | { readonly kind: 'unit' }
  | { readonly kind: 'scalar'; readonly sort: BmcScalarSort; readonly expr: string; readonly layout: BmcTypeLayout }
  | { readonly kind: 'option'; readonly isSome: string; readonly elem: BmcSymVal; readonly layout: BmcTypeLayout }
  | { readonly kind: 'interval'; readonly lo: BmcSymVal; readonly hi: BmcSymVal; readonly layout: BmcTypeLayout }
  | { readonly kind: 'tuple'; readonly elems: readonly BmcSymVal[]; readonly layout: BmcTypeLayout }
  | {
      readonly kind: 'record';
      readonly fields: readonly { readonly name: string; readonly val: BmcSymVal }[];
      readonly layout: BmcTypeLayout;
    }
  | { readonly kind: 'set_enum'; readonly bits: readonly string[]; readonly layout: BmcTypeLayout };

/** Encoded action metadata used to decode SAT models into `VerificationTraceStep`s. */
export interface BmcActionPlan {
  readonly id: number;
  readonly area: string;
  readonly name: string;
  readonly params: readonly { readonly name: string; readonly stem: string; readonly layout: BmcTypeLayout }[];
  readonly witnesses: readonly { readonly peIdx?: number; readonly name: string; readonly stem: string; readonly layout: BmcTypeLayout }[];
}

/** Encoded law quantifier metadata used to decode SAT models into `bindings`. */
export interface BmcQuantifierPlan {
  readonly name: string;
  readonly stem: string;
  readonly layout: BmcTypeLayout;
}

/** Complete BMC encoding plan for a fixed horizon `k`. */
export interface BmcPlan {
  readonly horizon: number;
  readonly defaultAtoms: number;
  readonly bounds: Readonly<Record<string, number>>;
  readonly actions: readonly BmcActionPlan[];
  readonly quantifiers: readonly BmcQuantifierPlan[];
  readonly querySymbols: readonly string[];
}

export type BmcEncodeResult =
  | { readonly ok: true; readonly plan: BmcPlan; readonly smtLib2: string }
  | { readonly ok: false; readonly reason: string };

/** Parsed SMT-LIB2 S-expression node (unified with `./sexpr.ts`). */
export type BmcSExpr = SExpr;

/** Result of decoding a SAT model against a {@link BmcPlan}. */
export type BmcDecodeResult =
  | {
      readonly ok: true;
      readonly steps: readonly {
        readonly action: string;
        readonly args: Readonly<Record<string, CanonValue>>;
        readonly witnesses?: Readonly<Record<string, CanonValue>>;
      }[];
      readonly bindings: Readonly<Record<string, CanonValue>>;
    }
  | { readonly ok: false; readonly reason: string };
