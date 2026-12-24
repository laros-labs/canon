import { SAFETY_FINDINGS } from './fixtures/safety-f01-f05.ts';
import { STORE_PROTOCOL_FINDINGS } from './fixtures/store-protocol-f06-f10.ts';
import { VERIFICATION_TYPING_FINDINGS } from './fixtures/verification-typing-f18-f19.ts';
import { WIRE_FINDINGS } from './fixtures/wire-f11-f17.ts';
import type { FindingSpec } from './observation-types.ts';

/** Canonical T0 baseline registry covering F01–F19 plus B01 (wf_ImpossibleCode TS2367). */
export const FINDINGS_REGISTRY: readonly FindingSpec[] = [
  ...SAFETY_FINDINGS,
  ...STORE_PROTOCOL_FINDINGS,
  ...WIRE_FINDINGS,
  ...VERIFICATION_TYPING_FINDINGS,
];
