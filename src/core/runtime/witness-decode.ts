/**
 * Strict, non-coercing decoder for Canon witness envelopes.
 */

import type { WitnessDecodeContract } from '../ir/plan-types.ts';

/** Canonical reason codes returned by witness envelope decoding. */
export type WitnessDecodeReason =
  | 'ok'
  | 'invalid_version'
  | 'arity_mismatch'
  | 'domain_violation'
  | 'malformed_payload'
  | 'unknown_handle';

/** Discriminated decode result carrying exact failure reason and field path. */
export type WitnessDecodeResult<T> =
  | { readonly ok: true; readonly reason: 'ok'; readonly value: T }
  | {
      readonly ok: false;
      readonly reason: Exclude<WitnessDecodeReason, 'ok'>;
      readonly message: string;
      readonly path?: string;
    };

/** Strictly validated v1 witness envelope. */
export interface DecodedWitnessEnvelope {
  readonly version: 1;
  readonly kind: 'coverage' | 'failure' | 'repro';
  readonly obligationId: string;
  readonly area: string;
  readonly law: string;
  readonly mode: 'pure' | 'any' | 'reachable';
  readonly stateOrigin: string;
  readonly guardFingerprint: string;
  readonly seed?: number;
  readonly adapter?: string;
  readonly pureArgs?: readonly unknown[];
}

/** Active contract governing witness envelope decoding. */
export const WITNESS_DECODE_CONTRACT: WitnessDecodeContract = Object.freeze({
  schemaVersion: 1,
  supportedKinds: Object.freeze(['coverage', 'failure', 'repro'] as const),
});

const SUPPORTED_MODES: ReadonlySet<string> = new Set(['pure', 'any', 'reachable']);
const SUPPORTED_KINDS: ReadonlySet<string> = new Set(WITNESS_DECODE_CONTRACT.supportedKinds);

function fail(
  reason: Exclude<WitnessDecodeReason, 'ok'>,
  message: string,
  path?: string,
): WitnessDecodeResult<DecodedWitnessEnvelope> {
  return path !== undefined
    ? { ok: false, reason, message, path }
    : { ok: false, reason, message };
}

function readNonEmptyString(
  obj: Record<string, unknown>,
  field: string,
): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly err: WitnessDecodeResult<DecodedWitnessEnvelope> } {
  const val = obj[field];
  if (typeof val !== 'string' || val.length === 0) {
    return { ok: false, err: fail('malformed_payload', `Field "${field}" must be a non-empty string.`, field) };
  }
  return { ok: true, value: val };
}

/** Strictly validates an unknown payload as a v1 `DecodedWitnessEnvelope` with zero coercion. */
export function decodeWitnessEnvelope(raw: unknown): WitnessDecodeResult<DecodedWitnessEnvelope> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return fail('malformed_payload', 'Witness envelope must be a non-null JSON object.');
  }
  const obj = raw as Record<string, unknown>;

  if (typeof obj['version'] !== 'number' || obj['version'] !== WITNESS_DECODE_CONTRACT.schemaVersion) {
    return fail(
      'invalid_version',
      `Witness envelope version must strictly equal ${WITNESS_DECODE_CONTRACT.schemaVersion}.`,
      'version',
    );
  }

  const rawKind = obj['kind'];
  if (typeof rawKind !== 'string' || !SUPPORTED_KINDS.has(rawKind)) {
    return fail('domain_violation', `Field "kind" must be one of ${WITNESS_DECODE_CONTRACT.supportedKinds.join(', ')}.`, 'kind');
  }

  const obligationId = readNonEmptyString(obj, 'obligationId');
  if (!obligationId.ok) return obligationId.err;
  const area = readNonEmptyString(obj, 'area');
  if (!area.ok) return area.err;
  const law = readNonEmptyString(obj, 'law');
  if (!law.ok) return law.err;
  const stateOrigin = readNonEmptyString(obj, 'stateOrigin');
  if (!stateOrigin.ok) return stateOrigin.err;
  const guardFingerprint = readNonEmptyString(obj, 'guardFingerprint');
  if (!guardFingerprint.ok) return guardFingerprint.err;

  const rawMode = obj['mode'];
  if (typeof rawMode !== 'string' || !SUPPORTED_MODES.has(rawMode)) {
    return fail('domain_violation', 'Field "mode" must be one of pure, any, reachable.', 'mode');
  }

  const rawSeed = obj['seed'];
  let seed: number | undefined;
  if (rawSeed !== undefined) {
    if (typeof rawSeed !== 'number' || !Number.isSafeInteger(rawSeed)) {
      return fail('domain_violation', 'Field "seed" must be a safe integer when present.', 'seed');
    }
    seed = rawSeed;
  }

  const rawAdapter = obj['adapter'];
  let adapter: string | undefined;
  if (rawAdapter !== undefined) {
    if (typeof rawAdapter !== 'string' || rawAdapter.length === 0) {
      return fail('malformed_payload', 'Field "adapter" must be a non-empty string when present.', 'adapter');
    }
    adapter = rawAdapter;
  }

  const rawPureArgs = obj['pureArgs'];
  let pureArgs: readonly unknown[] | undefined;
  if (rawPureArgs !== undefined) {
    if (!Array.isArray(rawPureArgs)) {
      return fail('malformed_payload', 'Field "pureArgs" must be an array when present.', 'pureArgs');
    }
    pureArgs = rawPureArgs;
  }

  const value: DecodedWitnessEnvelope = {
    version: 1,
    kind: rawKind as DecodedWitnessEnvelope['kind'],
    obligationId: obligationId.value,
    area: area.value,
    law: law.value,
    mode: rawMode as DecodedWitnessEnvelope['mode'],
    stateOrigin: stateOrigin.value,
    guardFingerprint: guardFingerprint.value,
    ...(seed !== undefined ? { seed } : {}),
    ...(adapter !== undefined ? { adapter } : {}),
    ...(pureArgs !== undefined ? { pureArgs } : {}),
  };

  return { ok: true, reason: 'ok', value };
}
