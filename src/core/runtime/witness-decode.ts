/**
 * Strict, non-coercing decoder for Canon witness envelopes and typed witness payloads.
 *
 * Delegates cached witness disposition directly to the generated spec rule
 * `classifyCachedWitness` from `canon_witnesses.rules.canon.ts`.
 * Pure module (zero `node:` / `bun:` / `typescript` imports).
 */

import type { AreaEnv, ProgramEnv } from '../env.ts';
import type { CanonValue, StateReaderHooks } from '../eval/values.ts';
import type { WitnessDecodeContract } from '../ir/plan-types.ts';
import type { SemType } from '../types.ts';
import { classifyCachedWitness } from './canon_witnesses.rules.canon.ts';
import type { CachedWitnessDisposition } from './canon_witnesses.types.canon.ts';
import type { RuntimeState } from './types.ts';
import {
  reviveWitnessValueForType,
  validateWitnessValue,
  type ValidateWitnessValueOptions,
  type WitnessValueFailureReason,
  type WitnessValueResult,
} from './witness-value.ts';

export {
  reviveWitnessValueForType,
  validateWitnessValue,
  type ValidateWitnessValueOptions,
  type WitnessValueFailureReason,
  type WitnessValueResult,
};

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

/** Input passed to `decodeWitness` for full cached witness verification. */
export interface DecodeWitnessInput {
  readonly raw: unknown;
  readonly expectedFingerprint: string;
  readonly expectedArea: string;
  readonly expectedLaw: string;
  readonly expectedVarTypes?: readonly SemType[];
  readonly areaEnv?: AreaEnv;
  readonly program?: ProgramEnv;
  readonly stateReader?: StateReaderHooks;
  readonly state?: RuntimeState;
  readonly handlesLive?: boolean;
  readonly traceLegal?: boolean;
}

/** Structured verdict produced by `decodeWitness`, classified by `classifyCachedWitness`. */
export interface DecodedWitnessReport {
  readonly disposition: CachedWitnessDisposition;
  readonly reason: WitnessDecodeReason;
  readonly message?: string;
  readonly path?: string;
  readonly envelope?: DecodedWitnessEnvelope;
  readonly values?: readonly CanonValue[];
  readonly flags: {
    readonly fingerprintMatches: boolean;
    readonly versionMatches: boolean;
    readonly identityMatches: boolean;
    readonly arityMatches: boolean;
    readonly argsInDomain: boolean;
    readonly handlesLive: boolean;
    readonly traceLegal: boolean;
  };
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

/**
 * Fully decodes and domain-validates a cached witness against expected metadata and `SemType`
 * argument domains, delegating final disposition to `classifyCachedWitness`.
 */
export function decodeWitness(input: DecodeWitnessInput): DecodedWitnessReport {
  const envRes = decodeWitnessEnvelope(input.raw);
  const traceLegal = input.traceLegal ?? true;
  let handlesLive = input.handlesLive ?? true;

  if (!envRes.ok) {
    const rawObj = input.raw !== null && typeof input.raw === 'object' && !Array.isArray(input.raw)
      ? (input.raw as Record<string, unknown>)
      : undefined;
    const versionMatches = envRes.reason !== 'invalid_version' && rawObj?.['version'] === WITNESS_DECODE_CONTRACT.schemaVersion;
    const fingerprintMatches = rawObj?.['guardFingerprint'] === input.expectedFingerprint;
    const identityMatches = rawObj?.['area'] === input.expectedArea && rawObj?.['law'] === input.expectedLaw;
    const flags = {
      fingerprintMatches,
      versionMatches,
      identityMatches,
      arityMatches: false,
      argsInDomain: false,
      handlesLive,
      traceLegal,
    };
    return {
      disposition: classifyCachedWitness(
        flags.fingerprintMatches,
        flags.versionMatches,
        flags.identityMatches,
        flags.arityMatches,
        flags.argsInDomain,
        flags.handlesLive,
        flags.traceLegal,
      ),
      reason: envRes.reason,
      message: envRes.message,
      ...(envRes.path !== undefined ? { path: envRes.path } : {}),
      flags,
    };
  }

  const envelope = envRes.value;
  const fingerprintMatches = envelope.guardFingerprint === input.expectedFingerprint;
  const versionMatches = envelope.version === WITNESS_DECODE_CONTRACT.schemaVersion;
  const identityMatches = envelope.area === input.expectedArea && envelope.law === input.expectedLaw;

  let arityMatches = true;
  let argsInDomain = true;
  let reason: WitnessDecodeReason = 'ok';
  let message: string | undefined;
  let path: string | undefined;
  let values: CanonValue[] | undefined;

  if (input.expectedVarTypes !== undefined) {
    const expectedCount = input.expectedVarTypes.length;
    const actualArgs = envelope.pureArgs;
    if (expectedCount > 0 && actualArgs === undefined) {
      arityMatches = false;
      reason = 'arity_mismatch';
      message = `Expected ${expectedCount} pureArgs, got none.`;
      path = 'pureArgs';
    } else if (actualArgs !== undefined && actualArgs.length !== expectedCount) {
      arityMatches = false;
      reason = 'arity_mismatch';
      message = `Expected ${expectedCount} pureArgs, got ${actualArgs.length}.`;
      path = 'pureArgs';
    } else if (actualArgs !== undefined && expectedCount > 0 && (input.areaEnv === undefined || input.program === undefined)) {
      argsInDomain = false;
      reason = 'domain_violation';
      message = 'Cannot validate witness pureArgs without areaEnv and program.';
      path = 'pureArgs';
    } else if (actualArgs !== undefined && input.areaEnv !== undefined && input.program !== undefined) {
      values = [];
      for (let i = 0; i < expectedCount; i++) {
        const res = validateWitnessValue(actualArgs[i], input.expectedVarTypes[i]!, input.areaEnv, input.program, {
          label: `pureArgs[${i}]`,
          path: `pureArgs[${i}]`,
          stateReader: input.stateReader,
          state: input.state,
        });
        if (!res.ok) {
          if (res.reason === 'unknown_handle') handlesLive = false;
          else argsInDomain = false;
          reason = res.reason;
          message = res.message;
          path = res.path;
          break;
        }
        values.push(res.value);
      }
    }
  }

  const flags = {
    fingerprintMatches,
    versionMatches,
    identityMatches,
    arityMatches,
    argsInDomain,
    handlesLive,
    traceLegal,
  };
  const disposition = classifyCachedWitness(
    flags.fingerprintMatches,
    flags.versionMatches,
    flags.identityMatches,
    flags.arityMatches,
    flags.argsInDomain,
    flags.handlesLive,
    flags.traceLegal,
  );
  return {
    disposition,
    reason: disposition === 'witness_replay_ok' ? 'ok' : reason === 'ok' ? 'domain_violation' : reason,
    ...(message !== undefined ? { message } : {}),
    ...(path !== undefined ? { path } : {}),
    envelope,
    ...(values !== undefined ? { values } : {}),
    flags,
  };
}
