import { describe, expect, test } from 'bun:test';
import { resolveTargetName, featureSelectionValid } from '../../src/cli/canon_cli.rules.canon.ts';
import type { LegacyTargetName } from '../../src/cli/canon_cli.types.canon.ts';
import { targetFeatureAllowed } from '../../src/core/canon_core.rules.canon.ts';
import type { TargetFamily, TargetFeature } from '../../src/core/canon_core.types.canon.ts';
import {
  liveCliRejectsLegacyTarget,
  liveCliTargetResolution,
  livePyIsolationCase,
  liveTsB01ImpossibleCodeNoTs2367,
  liveTsIsolationCase,
  type CliTargetProbe,
  type PyIsolationCase,
  type TsIsolationCase,
} from '../dogfood-adapters/consolidation-t1a-binds.ts';

const CLI_PROBES: readonly CliTargetProbe[] = [
  'probe_ts_full',
  'probe_py_full',
  'probe_ts_app_only',
  'probe_py_app_only',
  'probe_ts_reject_pydantic',
  'probe_py_reject_zod',
];

const LEGACY_TARGETS: readonly LegacyTargetName[] = [
  'leg_ts_app',
  'leg_ts_zod',
  'leg_ts_store',
  'leg_python_app',
  'leg_py_app',
  'leg_py_pydantic',
  'leg_py_store',
];

const TS_ISO_CASES: readonly TsIsolationCase[] = [
  'ts_iso_app_only_zero_dep',
  'ts_iso_zod_only_standalone',
  'ts_iso_app_plus_zod_bytes',
  'ts_iso_app_plus_store_bytes',
  'ts_iso_zod_plus_app_reversed',
  'ts_iso_shared_temporal_provenance',
  'ts_iso_family_import_boundaries',
];

const PY_ISO_CASES: readonly PyIsolationCase[] = [
  'py_iso_app_only_stdlib',
  'py_iso_pydantic_only_standalone',
  'py_iso_app_plus_pydantic_bytes',
  'py_iso_app_plus_store_bytes',
  'py_iso_pydantic_plus_app_reversed',
  'py_iso_shared_temporal_provenance',
  'py_iso_family_import_boundaries',
];

describe('Canon 0.9 Consolidation T1a — Option A target resolution & family isolation', () => {
  test('CLI target resolution rules match Core feature matrix and reject ambiguous flags', () => {
    expect(resolveTargetName(true, false, false, false)).toEqual({ ok: true, value: 'fam_ts' });
    expect(resolveTargetName(false, true, false, false)).toEqual({ ok: true, value: 'fam_python' });
    expect(resolveTargetName(false, false, true, false)).toEqual({ ok: true, value: 'fam_rust' });
    expect(resolveTargetName(false, false, false, true)).toEqual({ ok: false, value: 'res_rejected_legacy' });
    expect(resolveTargetName(false, false, false, false)).toEqual({ ok: false, value: 'res_unknown' });
    expect(resolveTargetName(true, true, false, false)).toEqual({ ok: false, value: 'res_unknown' });
    expect(resolveTargetName(true, false, true, false)).toEqual({ ok: false, value: 'res_unknown' });
    expect(resolveTargetName(false, true, false, true)).toEqual({ ok: false, value: 'res_unknown' });
    expect(resolveTargetName(false, false, true, true)).toEqual({ ok: false, value: 'res_unknown' });

    const families: readonly TargetFamily[] = ['fam_ts', 'fam_python', 'fam_rust'];
    const feats: readonly TargetFeature[] = ['feat_app', 'feat_zod', 'feat_pydantic', 'feat_serde', 'feat_store', 'feat_oracle', 'feat_adapter'];
    for (const fam of families) {
      for (const feat of feats) {
        expect(featureSelectionValid(fam, feat)).toBe(targetFeatureAllowed(fam, feat));
      }
    }
  });

  test('liveCliTargetResolution passes all canonical and cross-family rejection probes', () => {
    for (const p of CLI_PROBES) {
      expect(liveCliTargetResolution(p)).toBe(true);
    }
  });

  test('liveCliRejectsLegacyTarget rejects all 7 legacy aliases with migration guidance', () => {
    for (const l of LEGACY_TARGETS) {
      expect(liveCliRejectsLegacyTarget(l)).toBe(true);
    }
  });

  test('liveTsIsolationCase passes all 7 TS isolation matrix checks', () => {
    for (const c of TS_ISO_CASES) {
      expect(liveTsIsolationCase(c)).toBe(true);
    }
  });

  test('liveTsB01ImpossibleCodeNoTs2367 passes strict tsc with zero TS2367', () => {
    expect(liveTsB01ImpossibleCodeNoTs2367()).toBe(true);
  });

  test('livePyIsolationCase passes all 7 Python isolation matrix checks', () => {
    for (const c of PY_ISO_CASES) {
      expect(livePyIsolationCase(c)).toBe(true);
    }
  });
});
