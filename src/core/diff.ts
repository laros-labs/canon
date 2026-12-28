import type { CodecOptions, ManifestCodecConfig } from './config-codec.ts';
import type { Diagnostic } from './diagnostics.ts';
import type { ProgramEnv } from './env.ts';
import { evaluateExternReplay, type ExternProvenance } from './glue/extern-plan.ts';
import { diffAreaGlueHeaders, formatCanonicalGlueRole } from './glue/ownership-index.ts';
import { compareCodePoints } from './tokens.ts';
import { computeGridFlips } from './diff/grid-flips.ts';
import { collectCitedDecisions, indexAreaDecls, normalizeAreaHeader } from './diff/normalize.ts';
import type {
  AffectedWitnessDiff,
  CanonDiffReport,
  ChangedSymbolDiff,
  CitedDecisionRecord,
  DiffWitnessInput,
  GridCellFlip,
  IndexedDecl,
  ProviderProfileDiff,
  WildcardAbsorption,
} from './diff/types.ts';
import { checkAreaWildcardAbsorptions, computeAddedEnumVariants } from './diff/wildcards.ts';

export {
  collectCitedDecisions,
  type AffectedWitnessDiff,
  type CanonDiffReport,
  type ChangedSymbolDiff,
  type CitedDecisionRecord,
  type DiffWitnessInput,
  type GridCellFlip,
  type ProviderProfileDiff,
  type WildcardAbsorption,
};

export interface DiffProgramOptions {
  readonly baseCodec?: CodecOptions | ManifestCodecConfig;
  readonly headCodec?: CodecOptions | ManifestCodecConfig;
  readonly baseExternProfiles?: Readonly<Record<string, ExternProvenance>>;
  readonly headExternProfiles?: Readonly<Record<string, ExternProvenance>>;
  readonly witnesses?: readonly DiffWitnessInput[];
}

const PROVENANCE_FIELDS: readonly (keyof ExternProvenance)[] = [
  'contractRevision',
  'semanticProfile',
  'target',
  'providerIdentity',
  'providerVersion',
  'datasetRevision',
  'datasetDigest',
  'locale',
  'precision',
  'rounding',
  'simulated',
];

function computeProviderProfileChanges(
  baseProfiles?: Readonly<Record<string, ExternProvenance>>,
  headProfiles?: Readonly<Record<string, ExternProvenance>>,
): readonly ProviderProfileDiff[] {
  if (baseProfiles === undefined && headProfiles === undefined) return [];
  const keys = [...new Set([...Object.keys(baseProfiles ?? {}), ...Object.keys(headProfiles ?? {})])].sort(compareCodePoints);
  const out: ProviderProfileDiff[] = [];
  for (const key of keys) {
    const base = baseProfiles?.[key];
    const head = headProfiles?.[key];
    if (base === undefined && head !== undefined) {
      out.push({
        key,
        change: 'added',
        changed_fields: PROVENANCE_FIELDS.filter(f => head[f] !== undefined),
        head,
        exact_replay_compatible: false,
      });
    } else if (base !== undefined && head === undefined) {
      out.push({
        key,
        change: 'removed',
        changed_fields: PROVENANCE_FIELDS.filter(f => base[f] !== undefined),
        base,
        exact_replay_compatible: false,
      });
    } else if (base !== undefined && head !== undefined) {
      const changed = PROVENANCE_FIELDS.filter(f => base[f] !== head[f]);
      if (changed.length > 0) {
        const replay = evaluateExternReplay({ mode: 'replay_exact_live', recorded: base, current: head, hasValidatedFixture: false });
        out.push({
          key,
          change: 'modified',
          changed_fields: changed,
          base,
          head,
          exact_replay_compatible: replay.verdict === 'replay_run_live',
        });
      }
    }
  }
  return out;
}

function collectAffectedWitnesses(
  baseProgram: ProgramEnv,
  headProgram: ProgramEnv,
  changedSymbols: readonly ChangedSymbolDiff[],
  headProfiles: Readonly<Record<string, ExternProvenance>> | undefined,
  witnesses: readonly DiffWitnessInput[] | undefined,
): readonly AffectedWitnessDiff[] {
  if (witnesses === undefined || witnesses.length === 0) return [];
  const changedGlueOrHostAreas = new Set<string>();
  for (const sym of changedSymbols) {
    if (sym.change === 'added') continue;
    if (sym.kind === 'extern_fn' || sym.kind === 'port' || sym.kind === 'owns_glue') {
      changedGlueOrHostAreas.add(sym.area);
    }
  }
  const areaDependsOnChanged = (areaName: string): string | undefined => {
    if (changedGlueOrHostAreas.has(areaName)) return areaName;
    const seen = new Set<string>([areaName]);
    const queue = [areaName];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const prog of [headProgram, baseProgram]) {
        const a = prog.areas.get(cur);
        if (a === undefined) continue;
        for (const u of a.spec.uses) {
          if (changedGlueOrHostAreas.has(u.area.name)) return u.area.name;
          if (!seen.has(u.area.name)) {
            seen.add(u.area.name);
            queue.push(u.area.name);
          }
        }
      }
    }
    return undefined;
  };
  const out: AffectedWitnessDiff[] = [];
  for (const w of witnesses) {
    const reasons: string[] = [];
    const hitArea = areaDependsOnChanged(w.area);
    if (hitArea !== undefined) {
      reasons.push(`host contract or glue ownership changed in area "${hitArea}"`);
    }
    if (w.externProvenance !== undefined && headProfiles !== undefined) {
      const direct = headProfiles[w.area];
      const byProvider = Object.values(headProfiles).find(p => p.providerIdentity === w.externProvenance?.providerIdentity);
      const current = direct ?? byProvider;
      if (current === undefined) {
        reasons.push(`provider profile "${w.externProvenance.providerIdentity}" was removed or replaced (exact_live_replay incompatible)`);
      } else {
        const replay = evaluateExternReplay({
          mode: 'replay_exact_live',
          recorded: w.externProvenance,
          current,
          hasValidatedFixture: false,
        });
        if (replay.verdict !== 'replay_run_live') {
          reasons.push(replay.reason ?? `exact_live_replay incompatible (${replay.verdict})`);
        }
      }
    }
    if (reasons.length > 0) {
      out.push({
        area: w.area,
        ...(w.path !== undefined ? { path: w.path } : {}),
        ...(w.law !== undefined ? { law: w.law } : {}),
        ...(w.obligationId !== undefined ? { obligationId: w.obligationId } : {}),
        reason: reasons.join('; '),
      });
    }
  }
  return out;
}

export function stableJson(v: unknown): string {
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
      const change = glueDiff.kind === 'glue_diff_added' ? 'added' : glueDiff.kind === 'glue_diff_removed' ? 'removed' : 'modified';
      const detail =
        glueDiff.kind === 'glue_diff_roles_changed'
          ? `${glueDiff.normalizedPath} (${glueDiff.baseRoles.map(formatCanonicalGlueRole).join(', ')} -> ${glueDiff.headRoles.map(formatCanonicalGlueRole).join(', ')})`
          : glueDiff.normalizedPath;
      changedSymbols.push({ area: areaName, kind: 'owns_glue', name: detail, change, old_decisions: [], new_decisions: [] });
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

  const providerProfileChanges = computeProviderProfileChanges(options?.baseExternProfiles, options?.headExternProfiles);
  const affectedWitnesses = collectAffectedWitnesses(
    baseProgram,
    headProgram,
    changedSymbols,
    options?.headExternProfiles,
    options?.witnesses,
  );

  return {
    base_ref: baseRef,
    changed_symbols: changedSymbols,
    wildcard_absorptions: wildcardAbsorptions,
    diagnostics: diffDiags,
    cited_decisions: collectCitedDecisions(headProgram),
    ...(providerProfileChanges.length > 0 ? { provider_profile_changes: providerProfileChanges } : {}),
    ...(affectedWitnesses.length > 0 ? { affected_witnesses: affectedWitnesses } : {}),
  };
}
