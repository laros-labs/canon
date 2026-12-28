import { authorizationMatches, rollbackPreserved } from '../../examples/polyglot-matrix/conformance.mjs';

const tiers = ['guest', 'staff', 'admin'] as const;

export function liveMatrixAuthorization(viewer: bigint, required: bigint, ping: boolean, amount: bigint, observed: boolean): boolean {
  return authorizationMatches({
    viewer: tiers[Number(viewer)]!,
    required: tiers[Number(required)]!,
    event: ping ? { kind: 'ping' } : { kind: 'charged', amount: String(amount) },
  }, observed);
}

export function liveMatrixRollback(before: bigint, after: bigint): boolean {
  return rollbackPreserved(String(before), String(after));
}
