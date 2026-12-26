/**
 * Shared witness-cache and failure-witness JSON emission helpers for `test-runner.ts`.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AreaEnv, ProgramEnv } from '../../core/env.ts';
import type { IrArea } from '../../core/ir/types.ts';
import type { LawObligation } from '../../core/law-obligations.ts';
import { classifyCachedWitness as classifyCoreCachedWitness } from '../../core/runtime/canon_witnesses.rules.canon.ts';
import {
  checkWitnessCacheFreshness,
  computeLawGuardFingerprint,
  witnessFileNameForObligation,
  type CoverageWitnessFile,
} from '../../core/runtime/coverage-witness.ts';
import { decodeWitness } from '../../core/runtime/witness-decode.ts';
import type { WitnessFileInput } from '../../core/runtime/witness-replay.ts';
import { failureWitnessFileName } from '../../core/runtime/witness-trace.ts';

export function emitWitnessJsonFile(
  outGenDir: string,
  areaName: string,
  w: {
    readonly area: string;
    readonly law: string;
    readonly seed: number;
    readonly runIndex: number;
    readonly message: string;
    readonly input: unknown;
    readonly shrunk: boolean;
  },
): string {
  const witDir = join(outGenDir, 'witnesses');
  mkdirSync(witDir, { recursive: true });
  const filePath = join(witDir, failureWitnessFileName(areaName, w.law));
  writeFileSync(filePath, JSON.stringify(w, null, 2), 'utf8');
  return filePath;
}

function tryReadCachedCoverageWitness(
  cacheDir: string,
  obligationId: string,
  expectedFingerprint: string,
): { readonly hit: boolean; readonly file?: CoverageWitnessFile } {
  const filePath = join(cacheDir, witnessFileNameForObligation(obligationId));
  if (!existsSync(filePath)) return { hit: false };
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as CoverageWitnessFile;
    return { hit: checkWitnessCacheFreshness(parsed, expectedFingerprint) === 'fresh', file: parsed };
  } catch {
    return { hit: false };
  }
}

/** Validates cached/replayed witness files using Core's `decodeWitness` and `classifyCachedWitness` (F18/G6). */
export function evaluateWitnessCacheStats(params: {
  readonly area: AreaEnv;
  readonly irArea: IrArea;
  readonly program: ProgramEnv;
  readonly extractedObligations: readonly LawObligation[];
  readonly witnesses: readonly WitnessFileInput[];
  readonly useWitnessCache: boolean;
  readonly witnessCacheDir: string;
}): { readonly hits: number; readonly misses: number } {
  const { area, irArea, program, extractedObligations, witnesses, useWitnessCache, witnessCacheDir } = params;
  let hits = 0;
  let misses = 0;
  for (const w of witnesses) {
    const matchedOb = extractedObligations[0];
    const matchedLaw = irArea.laws.find(l => l.name === matchedOb?.law);
    const fp = matchedLaw ? computeLawGuardFingerprint(matchedLaw, irArea, program) : '';
    const cached = useWitnessCache && matchedOb ? tryReadCachedCoverageWitness(witnessCacheDir, matchedOb.id, fp) : { hit: false };
    const decoded = decodeWitness({
      raw: cached.file ?? w.trace,
      expectedFingerprint: fp,
      expectedArea: area.areaName,
      expectedLaw: matchedOb?.law ?? '',
    });
    const ok = decoded.disposition === 'witness_replay_ok';
    const disposition = classifyCoreCachedWitness(cached.hit, ok, ok, ok, ok, ok, ok);
    if (disposition === 'witness_replay_ok') hits += 1;
    else misses += 1;
  }
  return { hits, misses };
}
