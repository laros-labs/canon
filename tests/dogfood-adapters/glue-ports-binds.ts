/**
 * Live dogfood bindings connecting `specs/canon_glue/canon_glue_ports.canon`
 * to real production Slice C implementations in `src/core/glue/port-plan.ts`.
 */

import {
  classifyIdempotentWrite,
  classifyPortContextIsolation,
  classifyPortMetadataReview,
  classifyPortOpSignature,
  classifyRuntimeTxPortCall,
  type PortRefContext,
} from '../../src/core/glue/port-plan.ts';

export function liveClassifyPortOpSig(returnsResult: boolean, exposesGhost: boolean): string {
  return classifyPortOpSignature(returnsResult, exposesGhost);
}

export function liveClassifyPortContext(ctx: PortRefContext): string {
  return classifyPortContextIsolation(ctx);
}

export function liveClassifyRuntimeTxTrap(txActive: boolean): string {
  return classifyRuntimeTxPortCall(txActive);
}

export function liveClassifyPortMeta(ambiguous: boolean, canSynth: boolean, hasHandler: boolean): string {
  return classifyPortMetadataReview(ambiguous, canSynth, hasHandler);
}

export function liveClassifyIdemWrite(isIdem: boolean, seen: boolean, hashOk: boolean, frameOk: boolean): string {
  return classifyIdempotentWrite(isIdem, seen, hashOk, frameOk);
}
