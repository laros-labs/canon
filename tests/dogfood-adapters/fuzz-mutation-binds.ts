/**
 * Live dogfood parity bindings for coverage-guided fuzzing and mutation testing
 * contracts declared in `specs/canon_core/canon_fuzz_mutation.canon` (`canon_guardrails`).
 */

import type {
  FuzzFeedbackVerdict,
  FuzzScheduleStrategy,
  FuzzSlotBucket,
  MutantRunAction,
  MutationScoreVerdict,
} from '../../src/core/canon_guardrails.types.canon.ts';
import {
  classifyTsMutantWorkerOutcome,
  FuzzCorpus,
  makeDiagnostic,
  makeSpan,
  summarizeMutationResults,
  type MutantExecutionResult,
  type MutationSite,
  type SeededRng,
} from '../../src/core/index.ts';

const ZERO_SPAN = makeSpan({ line: 1, col: 1, offset: 0 }, { line: 1, col: 1, offset: 0 });

function makeFixedRng(u: number): SeededRng {
  return { nextFloat: () => u, nextInt: bound => (bound <= 1 ? 0 : Math.floor(u * bound) % bound), nextSeed: () => 42 };
}

/** Live parity probe invoking `FuzzCorpus.recordTrace`. */
export function liveFuzzFeedbackVerdict(hasNewEdges: boolean, hasTraceSteps: boolean, corpusAtCapacity: boolean): FuzzFeedbackVerdict {
  const corpus = new FuzzCorpus<string, string>(1);
  if (corpusAtCapacity) corpus.recordTrace('w0', ['seed'], 1);
  return corpus.recordTrace('w1', hasTraceSteps ? ['step'] : [], hasNewEdges ? 1 : 0);
}

/** Live parity probe invoking `FuzzCorpus.nextStrategy`. */
export function liveFuzzScheduleStrategy(hasCorpus: boolean, bucket: FuzzSlotBucket): FuzzScheduleStrategy {
  const corpus = new FuzzCorpus<string, string>(4);
  if (hasCorpus) corpus.recordTrace('w0', ['seed'], 1);
  const u = bucket === 'fuzz_slot_fresh' ? 0.05 : bucket === 'fuzz_slot_extend' ? 0.4 : 0.9;
  return corpus.nextStrategy(makeFixedRng(u));
}

function makeProbeSite(idx: number): MutationSite {
  return {
    id: `probe:${idx}`,
    area: 'probe',
    file: 'src/a.ts',
    line: idx + 1,
    col: 1,
    startOffset: idx,
    endOffset: idx + 1,
    operator: 'mut_flip_comparison',
    originalText: '<',
    mutatedText: '<=',
    lineSnippet: 'x < y',
  };
}

/** Live parity probe invoking `summarizeMutationResults` across all four `MutantOutcome` variants. */
export function liveMutationScoreVerdict(
  killed: number,
  timeouts: number,
  survived: number,
  compileErrs: number,
  hasMin: boolean,
  minTenths: number,
): MutationScoreVerdict {
  const results: MutantExecutionResult[] = [];
  let idx = 0;
  for (let i = 0; i < killed; i++) results.push({ site: makeProbeSite(idx++), outcome: 'mutant_killed', durationMs: 1 });
  for (let i = 0; i < timeouts; i++) results.push({ site: makeProbeSite(idx++), outcome: 'mutant_timeout', durationMs: 1 });
  for (let i = 0; i < survived; i++) results.push({ site: makeProbeSite(idx++), outcome: 'mutant_survived', durationMs: 1 });
  for (let i = 0; i < compileErrs; i++) results.push({ site: makeProbeSite(idx++), outcome: 'mutant_compile_error', durationMs: 1 });
  const summary = summarizeMutationResults({
    area: 'probe',
    totalCandidates: results.length,
    results,
    ...(hasMin ? { minScorePct: minTenths / 10 } : {}),
  });
  return summary.verdict;
}

/** Live parity probe invoking `classifyTsMutantWorkerOutcome` across timeout, infra crash, compile error, failure, and pass signals. */
export function liveClassifyMutantWorkerResult(
  timedOut: boolean,
  hasInfraCrash: boolean,
  hasCompileError: boolean,
  hasTestFailure: boolean,
): MutantRunAction {
  const diagnostics = hasInfraCrash
    ? []
    : hasCompileError
      ? [makeDiagnostic('E501', 'specs/a.canon', ZERO_SPAN, 'Failed to load bound module: SyntaxError: Unexpected token')]
      : hasTestFailure
        ? [makeDiagnostic('E506', 'specs/a.canon', ZERO_SPAN, 'Law violated')]
        : [];
  const crashes = hasInfraCrash ? ['TS worker (bun) failed: missing runtime binary'] : [];
  return classifyTsMutantWorkerOutcome({ timedOut, testsRun: hasInfraCrash ? 0 : 1, diagnostics, crashes }).action;
}
