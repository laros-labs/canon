import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { makeDiagnostic, makeSpan, parseCanonicalTraceJson, type Diagnostic, type WitnessFileInput } from '../core/index.ts';
import {
  computeExternProvenance,
  evaluateExternReplay,
  parseExternProvenance,
  type ExternProvenance,
  type ExternReplayMode,
} from '../core/glue/extern-plan.ts';

const ZERO_SPAN = makeSpan({ line: 1, col: 1, offset: 0 }, { line: 1, col: 1, offset: 0 });

export interface WitnessReplayPolicy {
  readonly mode: ExternReplayMode;
  readonly currentProvenance: ExternProvenance;
  readonly hasValidatedFixture?: boolean;
}

/** Validates an optional `externProvenance` envelope on a witness file via `evaluateExternReplay`. */
export function checkWitnessExternProvenance(
  rawJson: string,
  witnessPath: string,
  policy: WitnessReplayPolicy,
): { readonly ok: true; readonly simulated: boolean } | { readonly ok: false; readonly error: string } {
  let obj: Record<string, unknown>;
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: true, simulated: false };
    obj = parsed as Record<string, unknown>;
  } catch {
    return { ok: true, simulated: false };
  }
  if (obj.externProvenance === undefined) return { ok: true, simulated: false };
  let recorded: ExternProvenance;
  try {
    recorded = parseExternProvenance(obj.externProvenance, `${witnessPath}#externProvenance`);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  const hasFix = policy.hasValidatedFixture ?? obj.fixture !== undefined;
  const verdict = evaluateExternReplay({ mode: policy.mode, recorded, current: policy.currentProvenance, hasValidatedFixture: hasFix });
  if (verdict.verdict === 'replay_reject_profile_mismatch' || verdict.verdict === 'replay_reject_missing_fixture') {
    return { ok: false, error: verdict.reason ?? `Witness replay rejected (${verdict.verdict}).` };
  }
  if (policy.mode === 'replay_recorded_response') {
    const fix = obj.fixture;
    if (fix === null || typeof fix !== 'object' || Array.isArray(fix)) {
      return { ok: false, error: 'Recorded-response replay requires a structured fixture object with validated responses.' };
    }
    const entries = Object.entries(fix as Record<string, unknown>);
    if (entries.length === 0) {
      return { ok: false, error: 'Recorded-response fixture object is empty (failing closed).' };
    }
    for (const [k, v] of entries) {
      if (v === undefined || v === null) {
        return { ok: false, error: `Recorded-response fixture entry "${k}" is missing a response payload.` };
      }
      if (typeof v !== 'object' || Array.isArray(v)) {
        return { ok: false, error: `Recorded-response fixture entry "${k}" must be a structured response object.` };
      }
      const rec = v as Record<string, unknown>;
      if (rec.validated === false) {
        return { ok: false, error: `Recorded-response fixture entry "${k}" is marked unvalidated.` };
      }
      if (!('response' in rec) && !('ok' in rec) && !('value' in rec)) {
        return { ok: false, error: `Recorded-response fixture entry "${k}" lacks a response/value/ok payload.` };
      }
    }
  }
  return { ok: true, simulated: verdict.simulated || recorded.simulated === true };
}

export interface WitnessExternEntry {
  readonly path: string;
  readonly rawJson: string;
}

export interface CollectedWitnesses {
  readonly witnesses: WitnessFileInput[];
  readonly externEntries?: readonly WitnessExternEntry[];
}

function hasExternProvenanceField(rawJson: string): boolean {
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    return (
      parsed !== null &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      (parsed as Record<string, unknown>).externProvenance !== undefined
    );
  } catch {
    return false;
  }
}

/** Extracts validated recorded-response fixture entries into a lookup map for `--replay-mode recorded_response`. */
export function extractValidatedRecordedFixtures(
  entries: readonly WitnessExternEntry[],
): ReadonlyMap<string, { readonly response: unknown; readonly validated: boolean }> {
  const map = new Map<string, { readonly response: unknown; readonly validated: boolean }>();
  for (const entry of entries) {
    let obj: Record<string, unknown>;
    try {
      const parsed = JSON.parse(entry.rawJson) as unknown;
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      obj = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    const fix = obj.fixture;
    if (fix === null || typeof fix !== 'object' || Array.isArray(fix)) continue;
    for (const [k, v] of Object.entries(fix as Record<string, unknown>)) {
      if (v === null || typeof v !== 'object' || Array.isArray(v)) continue;
      const rec = v as Record<string, unknown>;
      if (rec.validated === false) continue;
      if ('response' in rec) {
        map.set(k, { response: rec.response, validated: true });
      } else if ('value' in rec) {
        map.set(k, { response: rec.value, validated: true });
      } else if ('ok' in rec) {
        map.set(k, {
          response: rec.ok ? { ok: true, value: rec.value ?? null } : { ok: false, error: rec.error ?? 'err' },
          validated: true,
        });
      }
    }
  }
  return map;
}

import { buildRecordedResponseDispatcher, type RecordedExternFixtureMap } from '../core/glue/offline-stub-eval.ts';
import { exampleUsesExternalBindsFn, verifySingleExample } from '../core/runtime/examples.ts';
import { lowerArea } from '../core/ir/lower.ts';
import type { ProgramEnv } from '../core/env.ts';

/** Executes reachable examples using validated recorded-response fixtures (`E506` on missing keys). */
export function runRecordedResponseReplayExamples(
  program: ProgramEnv,
  activeAreas: ReadonlySet<string>,
  fixtureMap: RecordedExternFixtureMap,
  replayWitnessDir: string,
  diags: Diagnostic[],
): void {
  for (const area of program.areaOrder) {
    if (!activeAreas.has(area.areaName)) continue;
    const irArea = lowerArea(area, program);
    if (irArea.examples.length === 0) continue;
    for (const ex of irArea.examples) {
      if (!exampleUsesExternalBindsFn(ex, irArea, program)) continue;
      const disp = buildRecordedResponseDispatcher(fixtureMap, replayWitnessDir, ex.span, area.areaName, diags);
      verifySingleExample(ex, irArea, area, program, diags, undefined, { callExternalFn: disp });
    }
  }
}

/** Validates recorded `externProvenance` entries against `policy`, returning `E506` diagnostics and whether execution is simulated. */
export function validateWitnessExternProvenanceEntries(
  entries: readonly WitnessExternEntry[],
  policy: WitnessReplayPolicy,
): { readonly diags: Diagnostic[]; readonly simulated: boolean } {
  const diags: Diagnostic[] = [];
  let simulated = false;
  for (const entry of entries) {
    const check = checkWitnessExternProvenance(entry.rawJson, entry.path, policy);
    if (!check.ok) {
      diags.push(makeDiagnostic('E506', entry.path, ZERO_SPAN, check.error));
    } else if (check.simulated) {
      simulated = true;
    }
  }
  return { diags, simulated };
}

/** Collects and parses a single `.json` witness file or all `.json` witness traces recursively under a directory. */
export function collectWitnessFiles(targetPath: string): CollectedWitnesses | { readonly error: string } {
  if (!existsSync(targetPath)) {
    return { error: `Witness path not found: "${targetPath}"` };
  }
  let st;
  try {
    st = statSync(targetPath);
  } catch (err) {
    return { error: `Cannot inspect witness path "${targetPath}": ${err instanceof Error ? err.message : String(err)}` };
  }
  if (st.isFile()) {
    try {
      const text = readFileSync(targetPath, 'utf8');
      const externEntries = hasExternProvenanceField(text) ? [{ path: targetPath, rawJson: text }] : [];
      return {
        witnesses: [{ path: targetPath, trace: parseCanonicalTraceJson(text, targetPath) }],
        ...(externEntries.length > 0 ? { externEntries } : {}),
      };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }
  if (!st.isDirectory()) {
    return { error: `Witness path "${targetPath}" is neither a file nor a directory` };
  }
  const files: string[] = [];
  const walk = (absDir: string): void => {
    for (const entry of readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(absDir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.json')) files.push(full);
    }
  };
  walk(targetPath);
  const witnesses: WitnessFileInput[] = [];
  const externEntries: WitnessExternEntry[] = [];
  for (const filePath of files) {
    try {
      const text = readFileSync(filePath, 'utf8');
      witnesses.push({ path: filePath, trace: parseCanonicalTraceJson(text, filePath) });
      if (hasExternProvenanceField(text)) externEntries.push({ path: filePath, rawJson: text });
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }
  return { witnesses, ...(externEntries.length > 0 ? { externEntries } : {}) };
}

/** Validates that `--replay-witnesses` loaded at least one witness targeting known workspace / active spec areas. */
export function validateLoadedWitnesses(
  witnesses: readonly WitnessFileInput[],
  knownWorkspaceAreas: ReadonlySet<string>,
  activeAreaNames: ReadonlySet<string>,
  witnessDir: string,
): Diagnostic[] {
  const diags: Diagnostic[] = [];
  if (witnesses.length === 0) {
    diags.push(makeDiagnostic('E506', witnessDir, ZERO_SPAN, `No witness ".json" files found in "${witnessDir}".`));
    return diags;
  }

  const knownAreas = [...knownWorkspaceAreas];
  let hasUnknownArea = false;
  for (const w of witnesses) {
    if (!knownWorkspaceAreas.has(w.trace.area)) {
      hasUnknownArea = true;
      diags.push(
        makeDiagnostic(
          'E506',
          w.path,
          ZERO_SPAN,
          `Witness "${w.path}" targets unknown area "${w.trace.area}". Known area(s): ${knownAreas.join(', ') || '(none)'}.`,
          { area: w.trace.area },
        ),
      );
    }
  }

  if (!hasUnknownArea && !witnesses.some(w => activeAreaNames.has(w.trace.area))) {
    diags.push(
      makeDiagnostic(
        'E506',
        witnessDir,
        ZERO_SPAN,
        `No witness files in "${witnessDir}" matched active area(s): ${[...activeAreaNames].join(', ') || '(none)'}.`,
      ),
    );
  }

  return diags;
}

/** Validates loaded witnesses, extern provenance, and recorded-response fixtures for `canon test --replay-witnesses`. */
export function validateReplayWitnessDir(params: {
  readonly replayWitnessDir: string;
  readonly witnesses: readonly WitnessFileInput[];
  readonly witnessExternEntries: readonly WitnessExternEntry[];
  readonly replayMode: ExternReplayMode;
  readonly knownAreas: ReadonlySet<string>;
  readonly activeAreaNames: ReadonlySet<string>;
  readonly localActiveAreaNames: ReadonlySet<string>;
  readonly reachableByOwnerArea: ReadonlyMap<string, ReadonlySet<string>>;
  readonly program: ProgramEnv;
  readonly targetId: string;
  readonly specVersion: string;
  readonly codecTag?: string;
  readonly explicitProviderId?: string;
}): { readonly diagnostics: readonly Diagnostic[]; readonly simulated: boolean } {
  const {
    replayWitnessDir,
    witnesses,
    witnessExternEntries,
    replayMode,
    knownAreas,
    activeAreaNames,
    localActiveAreaNames,
    reachableByOwnerArea,
    program,
    targetId,
    specVersion,
    codecTag,
    explicitProviderId,
  } = params;
  const diags = validateLoadedWitnesses(witnesses, knownAreas, activeAreaNames, replayWitnessDir);
  let simulated = false;
  if (replayMode === 'replay_recorded_response' && reachableByOwnerArea.size > 0 && witnessExternEntries.length < witnesses.length) {
    diags.push(
      makeDiagnostic(
        'E506',
        replayWitnessDir,
        ZERO_SPAN,
        'Recorded-response replay requires externProvenance and validated fixture entries on every witness when extern fn(s) are reachable.',
      ),
    );
  }
  if (witnessExternEntries.length > 0) {
    const currentProvenance = computeExternProvenance({
      program,
      activeAreas: localActiveAreaNames,
      targetId,
      specVersion,
      ...(codecTag !== undefined ? { codecTag } : {}),
      ...(explicitProviderId !== undefined ? { explicitProviderId } : {}),
    });
    const provRes = validateWitnessExternProvenanceEntries(witnessExternEntries, { mode: replayMode, currentProvenance });
    diags.push(...provRes.diags);
    if (provRes.simulated) simulated = true;
    if (replayMode === 'replay_recorded_response' && reachableByOwnerArea.size > 0 && provRes.diags.length === 0) {
      const fixtureMap = extractValidatedRecordedFixtures(witnessExternEntries);
      if (fixtureMap.size === 0) {
        diags.push(
          makeDiagnostic(
            'E506',
            replayWitnessDir,
            ZERO_SPAN,
            'Recorded-response replay extracted zero validated fixture entries (failing closed).',
          ),
        );
      } else {
        for (const [ownerArea, fnNames] of reachableByOwnerArea) {
          for (const fnName of fnNames) {
            const qual = `${ownerArea}::${fnName}`;
            const matched = [...fixtureMap.keys()].some(
              k => k === qual || k === fnName || k.startsWith(`${qual}(`) || k.startsWith(`${fnName}(`),
            );
            if (!matched) {
              diags.push(
                makeDiagnostic(
                  'E506',
                  replayWitnessDir,
                  ZERO_SPAN,
                  `Recorded-response replay missing validated fixture entry for reachable extern fn "${qual}" (failing closed).`,
                  { area: ownerArea },
                ),
              );
            }
          }
        }
        if (diags.length === 0) {
          runRecordedResponseReplayExamples(program, localActiveAreaNames, fixtureMap, replayWitnessDir, diags);
        }
      }
    }
  }
  return { diagnostics: diags, simulated };
}
