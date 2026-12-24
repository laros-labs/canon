/**
 * Thin checker adapter delegating untagged exclusive union disjointness (E312 / E313)
 * and tagged discriminator collision checks (E315) directly to Core `WirePlan`.
 */

import type { CodecOptions } from '../config-codec.ts';
import type { Diagnostic } from '../diagnostics.ts';
import { addDiag, type AreaEnv, type ProgramEnv } from '../env.ts';
import { resolveWirePlan } from '../ir/plan-wire.ts';

/** Checks untagged union disjointness and tagged discriminator collisions via Core `WirePlan`. */
export function checkAreaUntaggedUnions(
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  manifestCodec?: CodecOptions,
  targetId = 'typescript',
): void {
  const plan = resolveWirePlan(area, program, manifestCodec, targetId);
  for (const d of plan.diagnostics ?? []) {
    addDiag(diags, d.code, d.file, d.span, d.message, { area: d.area, hint: d.hint });
  }
}
