import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

export const SCHEMA_VERSION = 1 as const;
export const DEFAULT_ARTIFACT_DIR = '/tmp/canon-consolidation-artifacts';

export type FindingSeverity = 'P0' | 'P1';
export type FindingStatus = 'open_baseline' | 'fixed';
export type TrackOwner = 'T1a' | 'T2' | 'T3' | 'T4' | 'T5';
export type GateId = 'G1' | 'G2' | 'G3' | 'G4' | 'G5' | 'G6' | 'G7';

export type OutcomePayload =
  | { readonly kind: 'ok'; readonly value: unknown }
  | { readonly kind: 'refusal'; readonly code: string; readonly message: string }
  | { readonly kind: 'diagnostic'; readonly codes: readonly string[]; readonly message: string }
  | { readonly kind: 'compile_error'; readonly tool: string; readonly stderr: string }
  | { readonly kind: 'runtime_error'; readonly errorClass: string; readonly message: string };

export interface ObservationRecord {
  readonly schemaVersion: 1;
  readonly fixture: string;
  readonly seed: number;
  readonly target: string;
  readonly phase: string;
  readonly step: number;
  readonly outcome: OutcomePayload;
  readonly stateDelta: readonly unknown[];
  readonly created: readonly unknown[];
  readonly deleted: readonly unknown[];
  readonly effects: readonly unknown[];
  readonly guardHits: readonly number[];
}

export interface MutationCheckResult {
  readonly id: string;
  readonly caught: boolean;
  readonly diffs: readonly string[];
}

export interface FindingExecutionResult {
  readonly id: string;
  readonly severity: FindingSeverity;
  readonly owner: TrackOwner;
  readonly gates: readonly GateId[];
  readonly title: string;
  readonly status: FindingStatus;
  readonly controlPassed: boolean;
  readonly baselineBugObserved: boolean;
  readonly acceptancePassed: boolean;
  readonly summary: string;
  readonly observations: readonly ObservationRecord[];
  readonly controlNotes?: string;
  readonly error?: string;
  readonly reproHint?: string;
}

export interface FindingSpec {
  readonly id: string;
  readonly severity: FindingSeverity;
  readonly owner: TrackOwner;
  readonly gates: readonly GateId[];
  readonly title: string;
  readonly status: FindingStatus;
  readonly run: () => FindingExecutionResult | Promise<FindingExecutionResult>;
}

export interface BaselineArtifactBundle {
  readonly schemaVersion: 1;
  readonly baseSha: string;
  readonly generatedAt: string;
  readonly env: { readonly node: string; readonly bun?: string; readonly python: string; readonly zod?: string };
  readonly mutations: readonly MutationCheckResult[];
  readonly findings: readonly FindingExecutionResult[];
}

export interface TaggedBigInt {
  readonly $bigint: string;
}
export interface TaggedDecimal {
  readonly $decimal: { readonly mantissa: string; readonly precision?: number; readonly scale: number };
}
export type TaggedOption = { readonly $option: 'none' } | { readonly $option: 'some'; readonly value: unknown };
export interface TaggedSet {
  readonly $set: readonly unknown[];
}
export interface TaggedMap {
  readonly $map: readonly (readonly [unknown, unknown])[];
}
export interface TaggedUndefined {
  readonly $undefined: true;
}

export const tagBigInt = (value: bigint): TaggedBigInt => ({ $bigint: value.toString(10) });
export const tagDecimal = (mantissa: string | bigint, precision: number | undefined, scale: number): TaggedDecimal => ({
  $decimal: precision !== undefined ? { mantissa: String(mantissa), precision, scale } : { mantissa: String(mantissa), scale },
});
export const tagOptionNone = (): TaggedOption => ({ $option: 'none' });
export const tagOptionSome = (value: unknown): TaggedOption => ({ $option: 'some', value: canonicalSerialize(value) });
export const tagSet = (values: Iterable<unknown>): TaggedSet => ({ $set: Array.from(values, canonicalSerialize) });
export const tagMap = (entries: Iterable<readonly [unknown, unknown]>): TaggedMap => ({
  $map: Array.from(entries, ([k, v]) => [canonicalSerialize(k), canonicalSerialize(v)] as const),
});
export const tagUndefined = (): TaggedUndefined => ({ $undefined: true });

export function isTaggedDecimal(value: unknown): value is TaggedDecimal {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== '$decimal') return false;
  const inner = (value as Record<string, unknown>)['$decimal'];
  return (
    typeof inner === 'object' &&
    inner !== null &&
    'mantissa' in inner &&
    typeof (inner as Record<string, unknown>)['mantissa'] !== 'undefined' &&
    'scale' in inner &&
    typeof (inner as Record<string, unknown>)['scale'] === 'number'
  );
}

export function canonicalSerialize(value: unknown): unknown {
  if (value === undefined) return { $undefined: true };
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number')
    return Object.is(value, -0) ? { $number: '-0' } : Number.isFinite(value) ? value : { $number: String(value) };
  if (typeof value === 'bigint') return tagBigInt(value);
  if (value instanceof Set) return tagSet(value);
  if (value instanceof Map) return tagMap(value.entries());
  if (Array.isArray(value)) return value.map(canonicalSerialize);
  if (typeof value !== 'object') return { $opaque: String(value) };
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec);
  if (keys.length === 1 && keys[0] === '$decimal' && isTaggedDecimal(rec))
    return tagDecimal(rec.$decimal.mantissa, rec.$decimal.precision, rec.$decimal.scale);
  if (keys.length === 1 && keys[0] === '$option' && rec['$option'] === 'none') return { $option: 'none' };
  if (keys.length === 2 && '$option' in rec && rec['$option'] === 'some' && 'value' in rec)
    return { $option: 'some', value: canonicalSerialize(rec['value']) };
  if (keys.length === 1 && keys[0] === '$set' && Array.isArray(rec['$set']))
    return { $set: (rec['$set'] as unknown[]).map(canonicalSerialize) };
  if (keys.length === 1 && keys[0] === '$map' && Array.isArray(rec['$map'])) {
    return {
      $map: (rec['$map'] as unknown[]).map(e =>
        Array.isArray(e) && e.length === 2 ? [canonicalSerialize(e[0]), canonicalSerialize(e[1])] : canonicalSerialize(e),
      ),
    };
  }
  if (keys.length === 1 && keys[0] === '$bigint' && typeof rec['$bigint'] === 'string') return { $bigint: rec['$bigint'] };
  if (keys.length === 1 && keys[0] === '$undefined' && rec['$undefined'] === true) return { $undefined: true };
  const sorted: Record<string, unknown> = {};
  for (const k of [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) sorted[k] = canonicalSerialize(rec[k]);
  return sorted;
}

export function canonicalJsonStringify(value: unknown, indent?: number): string {
  return JSON.stringify(canonicalSerialize(value), null, indent);
}

export function writeFailureArtifact(outDir: string, bundle: BaselineArtifactBundle | FindingExecutionResult): string {
  const resolvedOut = resolve(outDir.trim() === '' ? DEFAULT_ARTIFACT_DIR : outDir);
  const cwd = resolve(process.cwd());
  if (resolvedOut === cwd || resolvedOut.startsWith(cwd + sep)) {
    throw new Error(`Refusing to write consolidation artifact inside repository cwd (${cwd}): ${resolvedOut}`);
  }
  mkdirSync(resolvedOut, { recursive: true });
  const fileName = 'findings' in bundle ? 'baseline-bundle.json' : `finding-${bundle.id.replace(/[^a-zA-Z0-9._-]+/g, '_')}.json`;
  const targetPath = join(resolvedOut, fileName);
  writeFileSync(targetPath, `${canonicalJsonStringify(bundle, 2)}\n`, 'utf8');
  return targetPath;
}
