import type { CodecOptions, ManifestCodecConfig } from './config-codec.ts';
import type { Diagnostic } from './diagnostics.ts';
import type { ProgramEnv } from './env.ts';
import { diffAreaGlueHeaders, formatCanonicalGlueRole } from './glue/ownership-index.ts';
import { compareCodePoints } from './tokens.ts';
import { computeGridFlips } from './diff/grid-flips.ts';
import { collectCitedDecisions, indexAreaDecls, normalizeAreaHeader } from './diff/normalize.ts';
import type {
  CanonDiffReport,
  ChangedSymbolDiff,
  CitedDecisionRecord,
  GridCellFlip,
  IndexedDecl,
  WildcardAbsorption,
} from './diff/types.ts';
import { checkAreaWildcardAbsorptions, computeAddedEnumVariants } from './diff/wildcards.ts';

export {
  collectCitedDecisions,
  type CanonDiffReport,
  type ChangedSymbolDiff,
  type CitedDecisionRecord,
  type GridCellFlip,
  type WildcardAbsorption,
};

export interface DiffProgramOptions {
  readonly baseCodec?: CodecOptions | ManifestCodecConfig;
  readonly headCodec?: CodecOptions | ManifestCodecConfig;
}

function stableJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  const rec = v as Readonly<Record<string, unknown>>;
  const keys = Object.keys(rec)
    .filter(k => rec[k] !== undefined)
    .sort(compareCodePoints);
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableJson(rec[k])}`).join(',')}}`;
}

/**
 * Compares `baseProgram` against `headProgram` and produces semantic diff symbols,
 * finite grid cell flips, wildcard absorption warnings (W307), and cited decisions.
 */
export function diffPrograms(
  baseProgram: ProgramEnv,
  headProgram: ProgramEnv,
  baseRef = 'origin/main',
  options?: DiffProgramOptions,
): CanonDiffReport {
  const allAreaNames = [...new Set([...baseProgram.areas.keys(), ...headProgram.areas.keys()])].sort(compareCodePoints);
  const changedSymbols: ChangedSymbolDiff[] = [];
  const wildcardAbsorptions: WildcardAbsorption[] = [];
  const diffDiags: Diagnostic[] = [];

  if (options?.baseCodec !== undefined || options?.headCodec !== undefined) {
    const baseStr = options.baseCodec !== undefined ? stableJson(options.baseCodec) : '';
    const headStr = options.headCodec !== undefined ? stableJson(options.headCodec) : '';
    if (baseStr !== headStr) {
      changedSymbols.push({
        area: 'manifest',
        kind: 'codec',
        name: 'codec',
        change: options.baseCodec === undefined ? 'added' : options.headCodec === undefined ? 'removed' : 'modified',
        old_decisions: [],
        new_decisions: [],
      });
    }
  }

  const addedVariantsByEnumKey = computeAddedEnumVariants(baseProgram, headProgram);

  for (const areaName of allAreaNames) {
    const baseArea = baseProgram.areas.get(areaName);
    const headArea = headProgram.areas.get(areaName);
    if (normalizeAreaHeader(baseArea) !== normalizeAreaHeader(headArea)) {
      changedSymbols.push({
        area: areaName,
        kind: 'area_header',
        name: areaName,
        change: baseArea === undefined ? 'added' : headArea === undefined ? 'removed' : 'modified',
        old_decisions: [],
        new_decisions: [],
      });
    }
    for (const glueDiff of diffAreaGlueHeaders(areaName, baseArea, headArea)) {
      const change =
        glueDiff.kind === 'glue_diff_added'
          ? 'added'
          : glueDiff.kind === 'glue_diff_removed'
            ? 'removed'
            : 'modified';
      const detail =
        glueDiff.kind === 'glue_diff_roles_changed'
          ? `${glueDiff.normalizedPath} (${glueDiff.baseRoles.map(formatCanonicalGlueRole).join(', ')} -> ${glueDiff.headRoles.map(formatCanonicalGlueRole).join(', ')})`
          : glueDiff.normalizedPath;
      changedSymbols.push({
        area: areaName,
        kind: 'owns_glue',
        name: detail,
        change,
        old_decisions: [],
        new_decisions: [],
      });
    }
    const baseMap = baseArea !== undefined ? indexAreaDecls(baseArea) : new Map<string, IndexedDecl>();
    const headMap = headArea !== undefined ? indexAreaDecls(headArea) : new Map<string, IndexedDecl>();
    const keys = [...new Set([...baseMap.keys(), ...headMap.keys()])].sort(compareCodePoints);

    for (const k of keys) {
      const b = baseMap.get(k);
      const h = headMap.get(k);
      if (b === undefined && h !== undefined) {
        changedSymbols.push({ area: areaName, kind: h.kind, name: h.name, change: 'added', old_decisions: [], new_decisions: h.decisions });
      } else if (b !== undefined && h === undefined) {
        changedSymbols.push({
          area: areaName,
          kind: b.kind,
          name: b.name,
          change: 'removed',
          old_decisions: b.decisions,
          new_decisions: [],
        });
      } else if (b !== undefined && h !== undefined) {
        let flips: readonly GridCellFlip[] | undefined;
        if (b.decl.kind === 'GridDecl' && h.decl.kind === 'GridDecl' && baseArea && headArea) {
          const computed = computeGridFlips(b.decl, h.decl, baseArea, headArea, baseProgram, headProgram);
          if (computed.length > 0) flips = computed;
        }
        if (b.normalized !== h.normalized || flips !== undefined) {
          changedSymbols.push({
            area: areaName,
            kind: h.kind,
            name: h.name,
            change: 'modified',
            ...(flips !== undefined ? { grid_flips: flips } : {}),
            old_decisions: b.decisions,
            new_decisions: h.decisions,
          });
        }
      }
    }

    // Check W307: new enum/lattice variant absorbed by existing `_` wildcard (grid row, match arm, or rule otherwise)
    if (headArea !== undefined && addedVariantsByEnumKey.size > 0) {
      checkAreaWildcardAbsorptions(areaName, headArea, headProgram, addedVariantsByEnumKey, wildcardAbsorptions, diffDiags);
    }
  }

  return {
    base_ref: baseRef,
    changed_symbols: changedSymbols,
    wildcard_absorptions: wildcardAbsorptions,
    diagnostics: diffDiags,
    cited_decisions: collectCitedDecisions(headProgram),
  };
}
