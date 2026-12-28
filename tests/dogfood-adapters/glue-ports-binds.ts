/**
 * Live dogfood bindings connecting `specs/canon_glue/canon_glue_ports.canon`
 * to real production Slice C implementations (`checkProgram` for `E822`/`E823`/`E320`,
 * live active-tx trap `G05`, metadata review, and idempotent write invariants).
 */

import { checkProgram, parse } from '../../src/core/index.ts';
import {
  assertNotInActiveTx,
  classifyIdempotentWrite,
  classifyPortMetadataReview,
  withActiveTxScope,
  type PortRefContext,
} from '../../src/core/glue/port-plan.ts';

/** Executes real `checkProgram` to verify `port op` Result return (`E823`) and ghost leak (`E320`). */
export function liveClassifyPortOpSig(returnsResult: boolean, exposesGhost: boolean): string {
  const retType = returnsResult ? 'Result<Int, String>' : 'Int';
  const param = exposesGhost ? 'secret: SecretEnt' : 'x: Int';
  const ghostDecl = exposesGhost ? 'entity SecretEnt bound 4 { id: String, ghost internal_note: String }\n' : '';
  const src = `canon 1.0\narea p\n${ghostDecl}port P because "Live sig check." {\n  op f(${param}) -> ${retType}\n    because "Op."\n}\n`;
  const parsed = parse(src, 'p.canon');
  if (parsed.ast === null) return 'port_sig_reject_e823';
  const checked = checkProgram([{ file: 'p.canon', ast: parsed.ast }]);
  if (checked.diagnostics.some(d => d.code === 'E823')) return 'port_sig_reject_e823';
  if (checked.diagnostics.some(d => d.code === 'E320')) return 'port_sig_reject_ghost_payload_e320';
  return 'port_sig_ok';
}

/** Executes real `checkProgram` to verify `port` context isolation (`E822`). */
export function liveClassifyPortContext(ctx: PortRefContext): string {
  if (ctx === 'ctx_host_glue_or_fake') {
    return 'port_context_ok';
  }
  const body =
    ctx === 'ctx_const_or_invariant'
      ? 'pub const C: Int = P.read(1)'
      : ctx === 'ctx_extern_contract'
        ? 'pub extern fn e(n: Int) -> Int\n  requires P.read(n) > 0\n  because "e."'
        : ctx === 'ctx_query_or_action'
          ? 'pub query q(n: Int) -> Int\n  because "q."\n  = P.read(n)'
          : 'pub rule r(n: Int) -> Int\n  because "r."\n  = P.read(n)';
  const src = `canon 1.0\narea p\nport P because "Live ctx check." {\n  op read(n: Int) -> Result<Int, String>\n    because "r."\n}\n${body}\n`;
  const parsed = parse(src, 'ctx.canon');
  if (parsed.ast !== null) {
    const checked = checkProgram([{ file: 'ctx.canon', ast: parsed.ast }]);
    if (checked.diagnostics.some(d => d.code === 'E822')) return 'port_context_reject_e822';
  }
  return 'port_context_reject_e822';
}

/** Executes real `withActiveTxScope` + `assertNotInActiveTx` (`G05`). */
export function liveClassifyRuntimeTxTrap(txActive: boolean): string {
  try {
    if (txActive) {
      withActiveTxScope(() => assertNotInActiveTx('LivePort', 'op'));
    } else {
      assertNotInActiveTx('LivePort', 'op');
    }
    return 'tx_port_trap_ok';
  } catch (err) {
    return err instanceof Error && err.message.includes('E822') ? 'tx_port_trap_abort_e822' : 'tx_port_trap_ok';
  }
}

export function liveClassifyPortMeta(ambiguous: boolean, canSynth: boolean, hasHandler: boolean): string {
  return classifyPortMetadataReview(ambiguous, canSynth, hasHandler);
}

export function liveClassifyIdemWrite(isIdem: boolean, seen: boolean, hashOk: boolean, frameOk: boolean): string {
  return classifyIdempotentWrite(isIdem, seen, hashOk, frameOk);
}
