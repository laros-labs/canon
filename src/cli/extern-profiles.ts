/**
 * Writes/merges `<gen_dir>/extern-profiles.json` after a clean live `canon test` run so
 * `canon diff` observes real provider provenance without manual profile files.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ProgramEnv } from '../core/env.ts';
import { getAreaRequiredExterns } from '../core/checker/extern-check.ts';
import { computeExternProvenance, parseExternProvenance, type ExternProvenance } from '../core/glue/extern-plan.ts';

function readExistingProfiles(filePath: string): Record<string, ExternProvenance> {
  if (!existsSync(filePath)) return {};
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out: Record<string, ExternProvenance> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      try {
        out[k] = parseExternProvenance(v, `${filePath}#${k}`);
      } catch {
        // Drop malformed stale entries when regenerating from a live test pass.
      }
    }
    return out;
  } catch {
    return {};
  }
}

function areaHasReachableExterns(program: ProgramEnv, areaName: string): boolean {
  const areaEnv = program.areas.get(areaName);
  if (areaEnv === undefined) return false;
  if (areaEnv.spec.decls.some(d => d.kind === 'ExternFnDecl')) return true;
  for (const keys of getAreaRequiredExterns(areaEnv).values()) {
    if (keys.length > 0) return true;
  }
  return false;
}

/**
 * Merges `computeExternProvenance` entries for active areas with reachable `extern fn`s
 * into `<outGenDir>/extern-profiles.json`. Returns the file path when written, or `null`.
 */
export function writeLiveExternProfiles(params: {
  readonly outGenDir: string;
  readonly program: ProgramEnv;
  readonly activeAreas: ReadonlySet<string>;
  readonly targetId: string;
  readonly specVersion: string;
  readonly codecTag?: string;
  readonly explicitProviderId?: string;
}): string | null {
  const { outGenDir, program, activeAreas, targetId, specVersion, codecTag, explicitProviderId } = params;
  const eligible = [...activeAreas].filter(nm => areaHasReachableExterns(program, nm)).sort();
  if (eligible.length === 0) return null;

  const filePath = join(outGenDir, 'extern-profiles.json');
  const merged = readExistingProfiles(filePath);
  for (const areaName of eligible) {
    merged[areaName] = computeExternProvenance({
      program,
      activeAreas: new Set([areaName]),
      targetId,
      specVersion,
      ...(codecTag !== undefined ? { codecTag } : {}),
      ...(explicitProviderId !== undefined ? { explicitProviderId } : {}),
    });
  }

  const ordered: Record<string, ExternProvenance> = {};
  for (const key of Object.keys(merged).sort()) ordered[key] = merged[key]!;
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(ordered, null, 2)}\n`, 'utf8');
  return filePath;
}
