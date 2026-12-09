import { describe, expect, test } from 'bun:test';
import {
  CanonConfigError,
  DEFAULT_CANON_CONFIG,
  parseCanonConfig,
} from '../src/core/index.ts';
import { resolveTsTargetConfig, tsTargetPlugin } from '../src/targets/ts/index.ts';

describe('canon.toml config parser', () => {
  test('returns default configuration on empty TOML', () => {
    expect(parseCanonConfig('')).toEqual(DEFAULT_CANON_CONFIG);
  });

  test('parses full canon.toml with [project], [code_areas], [verification], [boundaries], [hygiene], and [governance]', () => {
    const raw = `
# Project settings
[project]
spec_version = "0.8"
specs_dir = "specs"
gen_dir = "tests/.canon-gen"
target = "ts"
locales = ["en", "es", "ca"]

[targets.typescript]
tsconfig = "tsconfig.app.json"
test_runner = "node"

[code_areas]
models = ["src/models/"]
routing = ["src/routing/"]

[verification]
default_bound = 4
alloy_steps = "3..8"
alloy_int_bitwidth = 7
alloy_jar = "/opt/alloy.jar"
alloy_solver = "minisat"
z3_timeout_ms = 8000
fc_runs = 200
fc_max_steps = 25
max_parallel_slots = 4

[verification.adapters.postgres]
fc_runs = 50
fc_max_steps = 10
concurrency_trials = 5

[boundaries]
siblings_isolated = ["packages/packs/"]
only_in = [{ packages = ["@anthropic-ai/*"], folders = ["src/core/security/egress/"] }]
banned_calls = [{ folders = ["src/core/"], patterns = ["Date.now", "Math.random"] }]

[hygiene]
max_code_lines = 450
max_test_lines = 600
test_patterns = ["**/*.test.ts", "tests/**"]
scan_secrets = false

[governance]
enabled = true
require_decisions = true
verify_cmd = "node ./scripts/verify-gov.mjs"
max_hook_output_lines = 30
`;

    const cfg = parseCanonConfig(raw);
    expect(cfg.project).toEqual({
      spec_version: '0.8',
      specs_dir: 'specs',
      gen_dir: 'tests/.canon-gen',
      target: 'ts',
      locales: ['en', 'es', 'ca'],
    });
    expect(resolveTsTargetConfig(cfg)).toEqual({
      tsconfig: 'tsconfig.app.json',
      test_runner: 'node',
    });
    expect(cfg.code_areas).toEqual({
      models: ['src/models/'],
      routing: ['src/routing/'],
    });
    expect(cfg.verification.default_bound).toBe(4);
    expect(cfg.verification.alloy_solver).toBe('minisat');
    expect(cfg.verification.adapters.postgres).toEqual({ fc_runs: 50, fc_max_steps: 10, concurrency_trials: 5 });
    expect(cfg.boundaries.siblings_isolated).toEqual(['packages/packs/']);
    expect(cfg.boundaries.only_in).toEqual([
      { packages: ['@anthropic-ai/*'], folders: ['src/core/security/egress/'] },
    ]);
    expect(cfg.boundaries.banned_calls).toEqual([
      { folders: ['src/core/'], patterns: ['Date.now', 'Math.random'] },
    ]);
    expect(cfg.hygiene.max_code_lines).toBe(450);
    expect(cfg.hygiene.max_test_lines).toBe(600);
    expect(cfg.hygiene.scan_secrets).toBe(false);
    expect(cfg.governance).toEqual({
      enabled: true,
      require_decisions: true,
      verify_cmd: 'node ./scripts/verify-gov.mjs',
      max_hook_output_lines: 30,
    });
  });

  test('throws CanonConfigError on invalid test_runner or malformed TOML', () => {
    expect(() => tsTargetPlugin.validateConfig!(parseCanonConfig('[targets.typescript]\ntest_runner = "jest"\n'))).toThrow(
      CanonConfigError,
    );
    expect(() => parseCanonConfig('[project]\ntest_runner = "bun"\n')).toThrow(CanonConfigError);
    expect(() => parseCanonConfig('[boundaries]\nsiblings_isolated = "not-array"\n')).toThrow(
      CanonConfigError,
    );
    expect(() => parseCanonConfig('broken_line_without_equals')).toThrow(CanonConfigError);
  });

  test('rejects unknown sections/keys, duplicate table headers, and honors explicit governance.enabled = false', () => {
    expect(() => parseCanonConfig('[hygiene]\nmax_code_line = 300\n')).toThrow(CanonConfigError);
    expect(() => parseCanonConfig('[unknown_section]\nfoo = 1\n')).toThrow(CanonConfigError);
    expect(() =>
      parseCanonConfig('[project]\nspecs_dir = "specs"\n[project]\ntarget = "ts"\n'),
    ).toThrow(CanonConfigError);

    const disabledGov = parseCanonConfig(
      '[governance]\nenabled = false\nrequire_decisions = true\nverify_cmd = "echo fail"\n',
    );
    expect(disabledGov.governance.enabled).toBe(false);
    expect(disabledGov.governance.require_decisions).toBe(true);
    expect(disabledGov.governance.verify_cmd).toBe('echo fail');
  });

  test('rejects __proto__, constructor, and prototype keys to prevent prototype pollution', () => {
    expect(() =>
      parseCanonConfig('[__proto__]\nenabled = true\nverify_cmd = "echo pwned"\n'),
    ).toThrow(CanonConfigError);
    expect(() => parseCanonConfig('[code_areas]\nconstructor = ["src/"]\n')).toThrow(
      CanonConfigError,
    );
    expect(() => parseCanonConfig('[boundaries]\nprototype = ["src/"]\n')).toThrow(
      CanonConfigError,
    );
    expect(({} as Record<string, unknown>).verify_cmd).toBeUndefined();
  });

  test('strips UTF-8 BOM, rejects leading zeros / malformed underscores, and rejects floats on int fields', () => {
    const withBom = '\uFEFF[project]\ntarget = "ts"\n';
    expect(parseCanonConfig(withBom).project.target).toBe('ts');

    expect(() => parseCanonConfig('[verification]\ndefault_bound = 007\n')).toThrow(CanonConfigError);
    expect(() => parseCanonConfig('[verification]\ndefault_bound = -01\n')).toThrow(CanonConfigError);
    expect(() => parseCanonConfig('[verification]\ndefault_bound = 1__0\n')).toThrow(CanonConfigError);
    expect(() => parseCanonConfig('[verification]\ndefault_bound = 10_\n')).toThrow(CanonConfigError);

    expect(() => parseCanonConfig('[verification]\ndefault_bound = 3.0\n')).toThrow(CanonConfigError);
    expect(() => parseCanonConfig('[hygiene]\nmax_code_lines = 3.0\n')).toThrow(CanonConfigError);
    expect(() => parseCanonConfig('[governance]\nmax_hook_output_lines = 5.0\n')).toThrow(
      CanonConfigError,
    );
    expect(() =>
      parseCanonConfig('[verification.adapters.pg]\nfc_runs = 10.0\n'),
    ).toThrow(CanonConfigError);
  });
});
