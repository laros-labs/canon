/**
 * Live implementation bindings for `specs/canon_glue/canon_glue_externs.canon`.
 * Calls real production functions in `src/core/glue/` (never delegates back to the oracle).
 */

import { evaluateAsyncExternCallSite, evaluateExternCallSite, evaluateExternGuardVerdict } from '../../src/core/glue/contracts.ts';
import {
  evaluateExternReplay,
  evaluateOfflineExternStub,
  type ExternProvenance,
  type ExternReplayMode,
} from '../../src/core/glue/extern-plan.ts';
import { makeSpan } from '../../src/core/diagnostics.ts';
import type { ExternCallSite } from '../../src/core/glue/canon_glue_externs.types.canon.ts';

const ZERO_SPAN = makeSpan({ line: 1, col: 1, offset: 0 }, { line: 1, col: 1, offset: 0 });

export function liveClassifyExternCallSite(
  site: ExternCallSite,
  hasContractCycle: boolean,
): 'extern_site_ok' | 'extern_site_reject_e231' | 'extern_site_reject_e824' {
  const diag = evaluateExternCallSite(site, hasContractCycle, 'sample.canon', ZERO_SPAN, 'ext_fn');
  if (diag === null) return 'extern_site_ok';
  if (diag.code === 'E231') return 'extern_site_reject_e231';
  if (diag.code === 'E824') return 'extern_site_reject_e824';
  throw new Error(`Unexpected diagnostic code "${diag.code}" from evaluateExternCallSite(${site}, ${hasContractCycle})`);
}

export function liveClassifyAsyncExternCallSite(
  site: ExternCallSite,
  isAsync: boolean,
  hasContractCycle: boolean,
): 'async_extern_site_ok' | 'async_extern_site_reject_e231' | 'async_extern_site_reject_e824' {
  const diag = evaluateAsyncExternCallSite(site, isAsync, hasContractCycle, 'sample.canon', ZERO_SPAN, 'ext_fn');
  if (diag === null) return 'async_extern_site_ok';
  if (diag.code === 'E231') return 'async_extern_site_reject_e231';
  if (diag.code === 'E824') return 'async_extern_site_reject_e824';
  throw new Error(`Unexpected diagnostic code "${diag.code}" from evaluateAsyncExternCallSite(${site}, ${isAsync}, ${hasContractCycle})`);
}

export function liveClassifyExternReplay(
  mode: ExternReplayMode,
  exactTargetMatches: boolean,
  semanticCompat: boolean,
  hasFixture: boolean,
) {
  const recorded: ExternProvenance = {
    contractRevision: 'v1',
    semanticProfile: 'sem1',
    target: 'ts',
    providerIdentity: 'prov',
    datasetDigest: 'd1',
  };
  const current: ExternProvenance = {
    contractRevision: semanticCompat ? 'v1' : 'v2',
    semanticProfile: semanticCompat ? 'sem1' : 'sem2',
    target: exactTargetMatches ? 'ts' : 'python',
    providerIdentity: 'prov',
    datasetDigest: exactTargetMatches ? 'd1' : 'd2',
  };
  return evaluateExternReplay({ mode, recorded, current, hasValidatedFixture: hasFixture }).verdict;
}

export function liveClassifyOfflineExternStub(
  hasContradictoryDuplicate: boolean,
  hasMatchingStub: boolean,
  stubSatisfiesContract: boolean,
) {
  const stubs = !hasMatchingStub
    ? []
    : hasContradictoryDuplicate
      ? [
          { qualifiedName: 'pkg.echo', typeArgs: [], args: [1], answer: 'a', answerSatisfiesContract: stubSatisfiesContract },
          { qualifiedName: 'pkg.echo', typeArgs: [], args: [1], answer: 'b', answerSatisfiesContract: stubSatisfiesContract },
        ]
      : [{ qualifiedName: 'pkg.echo', typeArgs: [], args: [1], answer: 'a', answerSatisfiesContract: stubSatisfiesContract }];
  return evaluateOfflineExternStub({ qualifiedName: 'pkg.echo', typeArgs: [], args: [1], stubs, file: 'sample.canon', span: ZERO_SPAN })
    .verdict;
}

export { evaluateExternGuardVerdict };
