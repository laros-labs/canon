/**
 * Shared target-flavor binding-clause matcher delegating directly to Core's
 * spec-backed `clauseMatchesTarget` helper in `emitter-sdk.ts`.
 */

import { canonicalTargetId, clauseMatchesTarget } from '../../core/emitter-sdk.ts';

export type TsFamilyTargetFlavor = 'typescript' | 'javascript';

/** Returns `true` when an optional `for <target>` clause matches `activeTarget`. */
export function clauseMatchesTsFamilyTarget(
  clauseTarget: string | undefined,
  activeTarget: TsFamilyTargetFlavor | 'python' | 'rust',
): boolean {
  return clauseMatchesTarget(clauseTarget, canonicalTargetId(activeTarget));
}
