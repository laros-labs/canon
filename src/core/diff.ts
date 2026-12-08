import type { Diagnostic } from './diagnostics.ts';
import type { ProgramEnv } from './env.ts';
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

/**
 * Compares `baseProgram` against `headProgram` and produces semantic diff symbols,
 * finite grid cell flips, wildcard absorption warnings (W307), and cited decisions.
 */
export function diffPrograms(
  baseProgram: ProgramEnv,
  headProgram: ProgramEnv,
  baseRef = 'origin/main',
): CanonDiffReport {
  const allAreaNames = [...new Set([...baseProgram.areas.keys(), ...headProgram.areas.keys()])].sort(compareCodePoints);
  const changedSymbols: ChangedSymbolDiff[] = [];
  const wildcardAbsorptions: WildcardAbsorption[] = [];
  const diffDiags: Diagnostic[] = [];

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
    const baseMap = baseArea !== undefined ? indexAreaDecls(baseArea) : new Map<string, IndexedDecl>();
    const headMap = headArea !== undefined ? indexAreaDecls(headArea) : new Map<string, IndexedDecl>();
    const keys = [...new Set([...baseMap.keys(), ...headMap.keys()])].sort(compareCodePoints);

    for (const k of keys) {
      const b = baseMap.get(k);
      const h = headMap.get(k);
      if (b === undefined && h !== undefined) {
        changedSymbols.push({
          area: areaName,
          kind: h.kind,
          name: h.name,
          change: 'added',
          old_decisions: [],
          new_decisions: h.decisions,
        });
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
      checkAreaWildcardAbsorptions(
        areaName,
        headArea,
        headProgram,
        addedVariantsByEnumKey,
        wildcardAbsorptions,
        diffDiags,
      );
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
