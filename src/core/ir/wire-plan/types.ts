/**
 * Pure Core `WirePlan` data structures for resolved codecs, shapes, defaults,
 * interval ordering strategies, and wire diagnostics (Canon 0.9 Consolidation T4).
 */

import type { DefaultResolution, IntervalCompareStrategy, PositionalPayloadMode, WireScalarKind } from '../../canon_core.types.canon.ts';
import type { CodecOptions } from '../../config-codec.ts';
import type { DiagnosticCode, Span } from '../../diagnostics.ts';
import type { SemType } from '../../types.ts';
import type { ClosedDefaultEntry, PlanSourceRef } from '../plan-types.ts';

export interface IntInterval {
  readonly min: number;
  readonly max: number;
}

export type WireShape =
  | { readonly kind: 'null'; readonly nullable?: true }
  | {
      readonly kind: 'bool';
      readonly scalarKind?: WireScalarKind;
      readonly closedValues?: ReadonlySet<boolean>;
      readonly nullable?: boolean;
    }
  | {
      readonly kind: 'number';
      readonly scalarKind?: WireScalarKind;
      readonly intRange?: IntInterval;
      readonly closedValues?: ReadonlySet<number>;
      readonly nullable?: boolean;
    }
  | {
      readonly kind: 'string';
      readonly scalarKind?: WireScalarKind;
      readonly closedLiterals?: ReadonlySet<string>;
      readonly nullable?: boolean;
    }
  | { readonly kind: 'bytes'; readonly scalarKind?: WireScalarKind; readonly nullable?: boolean }
  | { readonly kind: 'array'; readonly fixedLen?: number; readonly nullable?: boolean }
  | {
      readonly kind: 'object';
      readonly reqKeys: ReadonlySet<string>;
      readonly allKeys: ReadonlySet<string>;
      readonly fields: ReadonlyMap<string, WireShape>;
      readonly extraStrict: boolean;
      readonly restKeyPattern?: string;
      readonly keyCollisions: readonly string[];
      readonly nullable?: boolean;
    }
  | { readonly kind: 'union'; readonly alternatives: readonly WireShape[]; readonly nullable?: boolean }
  | { readonly kind: 'unknown'; readonly nullable?: boolean };

export interface ResolvedWireField {
  readonly canonName: string;
  readonly wireKey: string;
  readonly type: SemType;
  readonly hasDefault: boolean;
  readonly defaultEntry?: ClosedDefaultEntry;
  readonly defaultResolutionAbsent: DefaultResolution;
  readonly required: boolean;
  readonly shape: WireShape;
}

export interface ResolvedWireVariant {
  readonly name: string;
  readonly isNamed: boolean;
  readonly payloadMode: PositionalPayloadMode;
  readonly tagField: string;
  readonly wireTag: string | boolean;
  readonly configuredFields: readonly string[];
  readonly fields: readonly ResolvedWireField[];
  readonly shape: WireShape;
}

export interface ResolvedWireEdge {
  readonly symbol: string;
  readonly area: string;
  readonly kind: SemType['kind'];
  readonly effectiveCodec: CodecOptions;
  readonly unionStyle: 'tagged' | 'untagged_exclusive' | 'untagged' | 'none';
  readonly variants: readonly ResolvedWireVariant[];
  readonly source: PlanSourceRef;
}

export interface WirePlanDiagnostic {
  readonly code: DiagnosticCode;
  readonly file: string;
  readonly span: Span;
  readonly area: string;
  readonly message: string;
  readonly hint: string;
}

export interface WireDefaultResolutionContext {
  readonly ownerKind: ClosedDefaultEntry['ownerKind'];
  readonly ownerName: string;
  readonly fieldName: string;
}

export interface WireIntervalDescriptor {
  readonly key: string;
  readonly strategy: IntervalCompareStrategy;
  readonly elemType: SemType;
}
