import { CanonConfigError, DEFAULT_CANON_CONFIG, parseCanonConfig, parse, parseAstCodecOpts } from '../../src/core/index.ts';
import { resolveTsTargetConfig, tsTargetPlugin } from '../../src/targets/ts/index.ts';
import { createMemoProbe } from './probe-helpers.ts';

function expectThrowsConfigError(raw: string): boolean {
  try {
    parseCanonConfig(raw);
    return false;
  } catch (err) {
    return err instanceof CanonConfigError;
  }
}

const FULL_TOML = `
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

function evalConfigCase(c: string): string {
  switch (c) {
    case 'empty_defaults':
      return JSON.stringify(parseCanonConfig('')) === JSON.stringify(DEFAULT_CANON_CONFIG) ? 'config_ok' : 'config_error';
    case 'full_toml': {
      const cfg = parseCanonConfig(FULL_TOML);
      const tsCfg = resolveTsTargetConfig(cfg);
      const ok =
        cfg.project.target === 'ts' &&
        tsCfg.tsconfig === 'tsconfig.app.json' &&
        tsCfg.test_runner === 'node' &&
        cfg.verification.default_bound === 4 &&
        cfg.verification.alloy_solver === 'minisat' &&
        cfg.verification.adapters.postgres?.concurrency_trials === 5 &&
        cfg.boundaries.siblings_isolated.length === 1 &&
        cfg.hygiene.max_code_lines === 450 &&
        cfg.governance.enabled === true &&
        cfg.governance.max_hook_output_lines === 30;
      return ok ? 'config_ok' : 'config_error';
    }
    case 'bad_test_runner': {
      try {
        tsTargetPlugin.validateConfig!(parseCanonConfig('[targets.typescript]\ntest_runner = "jest"\n'));
        return 'config_ok';
      } catch (err) {
        return err instanceof CanonConfigError ? 'config_error' : 'config_ok';
      }
    }
    case 'bad_project_runner':
      return expectThrowsConfigError('[project]\ntest_runner = "bun"\n') ? 'config_error' : 'config_ok';
    case 'bad_boundaries_type':
      return expectThrowsConfigError('[boundaries]\nsiblings_isolated = "not-array"\n') ? 'config_error' : 'config_ok';
    case 'malformed_line':
      return expectThrowsConfigError('broken_line_without_equals') ? 'config_error' : 'config_ok';
    case 'unknown_hygiene_key':
      return expectThrowsConfigError('[hygiene]\nmax_code_line = 300\n') ? 'config_error' : 'config_ok';
    case 'unknown_section':
      return expectThrowsConfigError('[unknown_section]\nfoo = 1\n') ? 'config_error' : 'config_ok';
    case 'dup_section':
      return expectThrowsConfigError('[project]\nspecs_dir = "specs"\n[project]\ntarget = "ts"\n') ? 'config_error' : 'config_ok';
    case 'disabled_gov_preserved': {
      const g = parseCanonConfig('[governance]\nenabled = false\nrequire_decisions = true\nverify_cmd = "echo fail"\n').governance;
      return g.enabled === false && g.require_decisions === true && g.verify_cmd === 'echo fail' ? 'config_ok' : 'config_error';
    }
    case 'proto_pollution': {
      const r1 = expectThrowsConfigError('[__proto__]\nenabled = true\nverify_cmd = "echo pwned"\n');
      const r2 = expectThrowsConfigError('[code_areas]\nconstructor = ["src/"]\n');
      const r3 = expectThrowsConfigError('[boundaries]\nprototype = ["src/"]\n');
      const clean = ({} as Record<string, unknown>).verify_cmd === undefined;
      return r1 && r2 && r3 && clean ? 'config_error' : 'config_ok';
    }
    case 'bom_and_bad_ints_floats': {
      const bomOk = parseCanonConfig('\uFEFF[project]\ntarget = "ts"\n').project.target === 'ts';
      const badNums = [
        '[verification]\ndefault_bound = 007\n',
        '[verification]\ndefault_bound = -01\n',
        '[verification]\ndefault_bound = 1__0\n',
        '[verification]\ndefault_bound = 10_\n',
        '[verification]\ndefault_bound = 3.0\n',
        '[hygiene]\nmax_code_lines = 3.0\n',
        '[governance]\nmax_hook_output_lines = 5.0\n',
        '[verification.adapters.pg]\nfc_runs = 10.0\n',
      ].every(expectThrowsConfigError);
      return bomOk && badNums ? 'config_error' : 'config_ok';
    }
    case 'codec_toml_and_ast': {
      const cfg = parseCanonConfig('[codec]\nfield_case = "camel"\noption = "undefined"\nint = "number"\n');
      const bad1 = expectThrowsConfigError('[codec]\nfield_case = "snake"\n');
      const bad2 = expectThrowsConfigError('[codec]\nextra_key = true\n');
      const ast = parse(
        `canon 0.8
area codec_ast
  binds schema Item = "./item.ts"::ItemSchema with {
    field_case: "camel",
    fields: { item_id: "id" },
    option: "undefined",
    int: "number",
    wire: "string",
    variants: {
      ok_tag: { tag_field: "kind", tag: "ok", fields: ["val"] },
    },
  }
record Item { item_id: String }
`,
        'codec_ast.canon',
      ).ast!;
      const clause = ast.area.clauses[0]!;
      const astOpts = clause.kind === 'binds_schema' ? parseAstCodecOpts(clause.codecOpts) : undefined;
      const ok =
        cfg.codec.field_case === 'camel' &&
        cfg.codec.int === 'number' &&
        bad1 &&
        bad2 &&
        astOpts?.wire === 'string' &&
        astOpts?.variants?.ok_tag?.tag === 'ok';
      return ok ? 'config_ok' : 'config_error';
    }
    case 'unsupported_version':
      return expectThrowsConfigError('[project]\nspec_version = "0.6"\n') ? 'config_error' : 'config_ok';
    case 'secrets_enabled_ok': {
      const fp = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
      const cfg = parseCanonConfig(
        `[hygiene]\nscan_secrets = true\n[hygiene.secrets]\nignore_paths = ["fixtures/**"]\nallowlist_fingerprints = ["${fp}"]\n`,
      );
      return cfg.hygiene.scan_secrets === true && cfg.hygiene.secrets?.allowlist_fingerprints[0] === fp ? 'config_ok' : 'config_error';
    }
    case 'secrets_bad_fingerprint':
      return expectThrowsConfigError('[hygiene]\nscan_secrets = true\n[hygiene.secrets]\nallowlist_fingerprints = ["raw-secret"]\n')
        ? 'config_error'
        : 'config_ok';
    case 'secrets_unknown_key':
      return expectThrowsConfigError('[hygiene.secrets]\nunknown_key = true\n') ? 'config_error' : 'config_ok';
    default:
      throw new Error(`Unknown ConfigCase "${c}"`);
  }
}

/** Memoized TOML & `[codec]` config parser probe bound by `canon_core::live_config_case`. */
export const liveConfigCase = createMemoProbe(evalConfigCase);
