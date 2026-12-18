import { classifyConjunctOutcome } from '../../src/core/law-coverage.ts';

export function liveClassifyConjunctOutcome(
  attempts: bigint,
  evals: bigint,
  hits: bigint,
): string {
  return classifyConjunctOutcome(Number(attempts), Number(evals), Number(hits));
}
