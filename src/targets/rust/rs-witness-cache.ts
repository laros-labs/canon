/**
 * Shared `"version": 1` `CanonicalTrace` witness-cache, failure-witness JSON emission,
 * and compiled-Rust `--replay-witnesses` probe builder for `test-runner.ts`.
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
    readonly version?: number;
    readonly area: string;
    readonly law: string;
    readonly seed: number;
    readonly runIndex: number;
    readonly message: string;
    readonly input: unknown;
    readonly steps?: readonly unknown[];
    readonly shrunk: boolean;
  },
): string {
  const witDir = join(outGenDir, 'witnesses');
  mkdirSync(witDir, { recursive: true });
  const filePath = join(witDir, failureWitnessFileName(areaName, w.law));
  const payload = {
    version: w.version ?? 1,
    area: w.area,
    law: w.law,
    seed: w.seed,
    runIndex: w.runIndex,
    message: w.message,
    input: w.input,
    steps: w.steps ?? [],
    shrunk: w.shrunk,
  };
  writeFileSync(filePath, JSON.stringify(payload, null, 2), 'utf8');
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

function wireValueLiteralRs(val: unknown): string {
  if (val === null || val === undefined) return 'WireValue::Null';
  if (typeof val === 'boolean') return `WireValue::Bool(${val})`;
  if (typeof val === 'number' && Number.isFinite(val)) {
    return Number.isInteger(val)
      ? `WireValue::Int(${Math.trunc(val)}i128)`
      : `WireValue::Str(String::from(${JSON.stringify(String(val))}))`;
  }
  if (typeof val === 'string') return `WireValue::Str(String::from(${JSON.stringify(val)}))`;
  if (Array.isArray(val)) {
    return `WireValue::Array(vec![${val.map(wireValueLiteralRs).join(', ')}])`;
  }
  if (typeof val === 'object') {
    const entries = Object.entries(val as Record<string, unknown>).map(
      ([k, v]) => `(String::from(${JSON.stringify(k)}), ${wireValueLiteralRs(v)})`,
    );
    return `WireValue::Object(vec![${entries.join(', ')}])`;
  }
  return 'WireValue::Null';
}

/**
 * Generates a standalone `std`-only Rust `--replay-witnesses` driver that dispatches
 * every supplied witness directly into `${oracleMod}::replay_law_witness` inside the
 * compiled Rust oracle (verifying `version`, decoding witness inputs, and evaluating
 * the real compiled Rust law/property!).
 */
export function buildRustWitnessReplayProbe(
  oracleMod: string,
  areaName: string,
  witnesses: readonly WitnessFileInput[],
): string {
  const checks: string[] = [];
  for (let i = 0; i < witnesses.length; i++) {
    const w = witnesses[i]!;
    const raw = (w.trace ?? {}) as unknown as Record<string, unknown>;
    const law = typeof raw.law === 'string' && raw.law.length > 0 ? raw.law : `witness_${i}`;
    const rawSteps = Array.isArray(raw.steps) ? raw.steps : [];
    const rawVersion = raw.version === undefined ? 1 : raw.version;
    const isValidVersion = rawVersion === 1;
    const stepsRs = wireValueLiteralRs(rawSteps);
    const inputRs = wireValueLiteralRs(raw.input ?? null);
    checks.push(
      '    {',
      `        let input = ${inputRs};`,
      `        let steps = match ${stepsRs} { WireValue::Array(items) => items, _ => Vec::new() };`,
      `        let version_ok = ${isValidVersion};`,
      '        let res = if !version_ok {',
      '            Err(String::from("unsupported witness schema version"))',
      '        } else {',
      `            ${oracleMod}::replay_law_witness(${JSON.stringify(law)}, &input, &steps)`,
      '        };',
      '        let ok = res.is_ok();',
      '        let code = if !version_ok { "E401" } else if ok { "OK" } else { "E506" };',
      '        let msg = res.err().unwrap_or_default();',
      '        replay_results.push(WireValue::Object(vec![',
      `            (String::from("area"), WireValue::Str(String::from(${JSON.stringify(areaName)}))),`,
      `            (String::from("law"), WireValue::Str(String::from(${JSON.stringify(law)}))),`,
      '            (String::from("ok"), WireValue::Bool(ok)),',
      '            (String::from("code"), WireValue::Str(String::from(code))),',
      '            (String::from("message"), WireValue::Str(msg)),',
      '        ]));',
      '    }',
    );
  }
  return [
    'use _runtime::WireValue;',
    '',
    'pub fn run_compiled_witness_replays() -> Vec<WireValue> {',
    '    let mut replay_results: Vec<WireValue> = Vec::new();',
    ...checks,
    '    replay_results',
    '}',
  ].join('\n');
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
