import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  DEFAULT_CANON_CONFIG,
  parseCanonConfig,
  canonicalTargetId,
  isKnownTargetAlias,
  clauseMatchesTarget,
  buildTargetCapabilities,
  isTargetFeatureAllowed,
} from '../src/core/index.ts';
import { resolveCliCodegenTarget, validateFeaturesForTarget } from '../src/cli/target-resolve.ts';
import { isFeatureScopedLockKey, resolveCodegenLockTargetKey } from '../src/cli/generated-lock.ts';
import { collectWorkspaceTargetFiles, isRustTargetId } from '../src/cli/workspace.ts';
import { rsTaskReproDomainVerdict, rsTaskReproRedToGreenPolicy } from '../src/targets/rust/canon_rust.rules.canon.ts';

function runCanon(args: readonly string[], cwd: string) {
  return spawnSync('bun', [join(process.cwd(), 'src/cli/bin.ts'), ...args], {
    cwd,
    encoding: 'utf8',
  });
}

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'canon-rust-cli-'));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('Rust CLI, manifest, lockfile, exports & task repro', () => {
  test('core target resolution & feature matrix support rust/rs and serde isolation', () => {
    expect(canonicalTargetId('rust')).toBe('rust');
    expect(canonicalTargetId('rs')).toBe('rust');
    expect(canonicalTargetId('RUST')).toBe('rust');
    expect(isKnownTargetAlias('rust')).toBe(true);
    expect(isKnownTargetAlias('rs')).toBe(true);
    expect(isRustTargetId('rust')).toBe(true);
    expect(isRustTargetId('rs')).toBe(true);
    expect(clauseMatchesTarget('rust', 'rust')).toBe(true);
    expect(clauseMatchesTarget('rs', 'rust')).toBe(true);
    expect(clauseMatchesTarget('rust', 'python')).toBe(false);
    expect(clauseMatchesTarget(undefined, 'rust')).toBe(true);

    expect(isTargetFeatureAllowed('fam_rust', 'feat_serde')).toBe(true);
    expect(isTargetFeatureAllowed('fam_rust', 'feat_zod')).toBe(false);
    expect(isTargetFeatureAllowed('fam_rust', 'feat_pydantic')).toBe(false);
    expect(isTargetFeatureAllowed('fam_ts', 'feat_serde')).toBe(false);
    expect(isTargetFeatureAllowed('fam_python', 'feat_serde')).toBe(false);
    const caps = buildTargetCapabilities('fam_rust', ['feat_app', 'feat_serde', 'feat_store', 'feat_oracle', 'feat_adapter']);
    expect(caps.supportedOps.size).toBeGreaterThan(0);

    expect(resolveCliCodegenTarget('rust')).toEqual({ ok: true, id: 'rust', resolution: 'res_rust' });
    expect(resolveCliCodegenTarget('rs')).toEqual({ ok: true, id: 'rust', resolution: 'res_rust' });
    const leg = resolveCliCodegenTarget('rust-serde');
    expect(leg.ok).toBe(false);
    if (!leg.ok) {
      expect(leg.resolution).toBe('res_rejected_legacy');
      expect(leg.error).toContain('--target rust --features serde');
    }
    expect(validateFeaturesForTarget('rust', ['app', 'serde', 'store']).ok).toBe(true);
    expect(validateFeaturesForTarget('rust', ['zod']).ok).toBe(false);
    expect(validateFeaturesForTarget('ts', ['serde']).ok).toBe(false);
  });

  test('canon.toml enforces Rust Edition 2024 only and validates [codegen.rust]', () => {
    const okCfg = parseCanonConfig(`
[project]
spec_version = "0.9"
target = "rust"

[targets.rust]
edition = "2024"
cargo_manifest = "Cargo.toml"
test_runner = "cargo"

[codegen.rust]
features = ["app", "serde"]
unused_pub = "error"
[codegen.rust.areas]
billing = "src/billing"
`);
    expect(okCfg.project.target).toBe('rust');
    expect(okCfg.codegen.rust?.features).toEqual(['app', 'serde']);
    expect(okCfg.codegen.rust?.unused_pub).toBe('error');

    expect(() =>
      parseCanonConfig(`
[project]
spec_version = "0.9"
target = "rust"
[targets.rust]
edition = "2021"
`),
    ).toThrow(/2024/);

    expect(() =>
      parseCanonConfig(`
[project]
spec_version = "0.9"
target = "rust"
[codegen.rust]
features = ["zod"]
`),
    ).toThrow(/serde|Invalid/);
  });

  test('generated lockfile supports invocation-scoped rust keys', () => {
    expect(isFeatureScopedLockKey('rust:serde')).toBe(true);
    expect(isFeatureScopedLockKey('rust:app+store')).toBe(true);
    expect(isFeatureScopedLockKey('rust')).toBe(false);
    expect(resolveCodegenLockTargetKey('rust', undefined, ['app'], false)).toBe('rust');
    expect(resolveCodegenLockTargetKey('rust', ['serde'], ['app'], false)).toBe('rust:serde');
    expect(resolveCodegenLockTargetKey('rust', ['store', 'app'], ['app'], false)).toBe('rust:app+store');
    expect(resolveCodegenLockTargetKey('rust', undefined, ['app', 'serde'], true)).toBe('rust:app+serde');
  });

  test('workspace discovery skips target/ dir and canon exports reads Rust pub docs', () => {
    withTempDir(dir => {
      mkdirSync(join(dir, 'src'), { recursive: true });
      mkdirSync(join(dir, 'target', 'debug'), { recursive: true });
      writeFileSync(join(dir, 'canon.toml'), '[project]\nspec_version = "0.9"\ntarget = "rust"\n');
      writeFileSync(join(dir, 'target', 'debug', 'generated.rs'), 'pub fn ignored() {}\n');
      writeFileSync(
        join(dir, 'src', 'lib.rs'),
        '/// Computes the billed total.\npub fn compute_total(amount: i64) -> i64 { amount }\nfn helper() {}\n',
      );
      const found = collectWorkspaceTargetFiles(dir, DEFAULT_CANON_CONFIG.project.gen_dir, 'rust');
      expect(found.map(f => f.path)).toEqual(['src/lib.rs']);

      const exp = runCanon(['exports', '--file', 'src/lib.rs', '--json'], dir);
      expect(exp.status).toBe(0);
      const parsed = JSON.parse(exp.stdout) as { entries: { name: string; signature: string; doc: string }[] };
      expect(parsed.entries.some(e => e.name === 'compute_total' && e.doc.includes('Computes the billed total'))).toBe(true);
      expect(parsed.entries.some(e => e.name === 'helper')).toBe(false);
    });
  });

  test('canon_rust task repro rules enforce domain validity and red-to-green verdicts', () => {
    expect(rsTaskReproDomainVerdict(true, true, true, true)).toBe('task_repro_domain_ok');
    expect(rsTaskReproDomainVerdict(true, false, true, true)).not.toBe('task_repro_domain_ok');
    expect(rsTaskReproRedToGreenPolicy(false, true)).toBe('rs_repro_verified');
    expect(rsTaskReproRedToGreenPolicy(true, true)).toBe('rs_repro_base_passes_e707');
    expect(rsTaskReproRedToGreenPolicy(false, false)).toBe('rs_repro_head_fails_e708');
  });

  test('canon check --target rust runs cleanly on a Rust workspace', () => {
    withTempDir(dir => {
      mkdirSync(join(dir, 'specs'), { recursive: true });
      mkdirSync(join(dir, 'src'), { recursive: true });
      writeFileSync(join(dir, 'canon.toml'), '[project]\nspec_version = "0.9"\ntarget = "rust"\n');
      writeFileSync(join(dir, 'Cargo.toml'), '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2024"\n');
      writeFileSync(join(dir, 'src', 'lib.rs'), 'pub fn add(a: i64, b: i64) -> i64 { a + b }\n');
      writeFileSync(join(dir, 'specs', 'demo.canon'), 'canon 0.9\narea demo\n\nrule id(x: Int) -> Int because "identity" = x\n');
      const chk = runCanon(['check', '--target', 'rust'], dir);
      if (chk.status !== 0) console.error(chk.stdout, chk.stderr);
      expect(chk.status).toBe(0);
    });
  });
});
