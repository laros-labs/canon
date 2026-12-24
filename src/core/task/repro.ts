/**
 * Barrel re-exporting spec example and law witness repro verifiers.
 *
 * Pure module (zero `node:` / `bun:` / `typescript` imports).
 */

import { makeSpan } from '../diagnostics.ts';

export { buildCanonicalTraceFromExample } from './repro-trace.ts';
export {
  evaluateTransplantedBaseRepro,
  transplantHeadExampleIntoBase,
  verifySpecReproEntries,
  type EvaluatedBaseReproResult,
} from './repro-spec.ts';
export {
  evaluateTransplantedLawWitnessRepro,
  type EvaluatedLawWitnessReproResult,
} from './repro-law.ts';

export function makeZeroReproSpan() {
  return makeSpan({ line: 1, col: 1, offset: 0 }, { line: 1, col: 1, offset: 0 });
}
