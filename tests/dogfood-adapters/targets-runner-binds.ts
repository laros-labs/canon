import { createMemoProbe } from './probe-helpers.ts';
import { evalTsRunnerPart1 } from './targets-runner-p1-binds.ts';
import { evalTsRunnerPart2 } from './targets-runner-p2-binds.ts';
import { evalTsRunnerPart3 } from './targets-runner-p3-binds.ts';
import { evalTsRunnerPart4 } from './targets-runner-p4-binds.ts';

function evalTsRunnerCase(c: string): boolean {
  for (const part of [evalTsRunnerPart1, evalTsRunnerPart2, evalTsRunnerPart3, evalTsRunnerPart4]) {
    const res = part(c);
    if (res !== undefined) return res;
  }
  throw new Error(`Unknown TsRunnerCase "${c}"`);
}

export { liveTsCodecCase } from './targets-codec-binds.ts';

/** Memoized TS runner/CLI probe bound by `canon_targets::live_ts_runner_case`. */
export const liveTsRunnerCase = createMemoProbe(evalTsRunnerCase);
