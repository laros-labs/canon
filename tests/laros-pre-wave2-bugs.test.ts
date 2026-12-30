import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Diagnostic } from '../src/core/diagnostics.ts';
import { resolveTsScriptRuntime } from '../src/targets/ts/ts-exec.ts';

const CLI_BIN = resolve(import.meta.dir, '..', 'dist', 'cli', 'bin.js');
const TSC_BIN = resolve(import.meta.dir, '..', 'node_modules', '.bin', 'tsc');

function runCli(cwd: string, args: readonly string[]) {
  return spawnSync(process.execPath, [CLI_BIN, ...args], { cwd, encoding: 'utf8', timeout: 60_000 });
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(resolve(full, '..'), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
}

describe('Laros pre-Wave-2 blocking bugs', () => {
  test('1. legacy binds fn skips offline examples with W411 (never E820) even when another area declares extern fn', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'canon-bug-e820-'));
    try {
      writeFiles(tmp, {
        'canon.toml': `[project]\nspec_version = "1.0"\nspecs_dir = "specs"\ntarget = "typescript"\n`,
        'src/legacy.ts': `export function compareRecordedOrder(a: bigint, b: bigint): bigint { return a < b ? -1n : a > b ? 1n : 0n; }\n`,
        'src/ext.ts': `export function normTag(s: string): string { return s.trim(); }\n`,
        'specs/claim_types.canon': `
canon 1.0
area claim_types
  binds fn compare_recorded_order(a: Int, b: Int) -> Int = "../src/legacy.ts"::compareRecordedOrder

pub rule rank_cmp(a: Int, b: Int) -> Int
  because "Wraps legacy binds fn ordering comparator."
= compare_recorded_order(a, b)
`,
        'specs/claim_ranking.canon': `
canon 1.0
area claim_ranking
  use claim_types::rank_cmp

example "legacy_binds_fn_offline"
  because "Legacy binds fn should skip offline with W411, not E820."
{
  let r = claim_types::rank_cmp(1, 2)
  expect r == -1
}
`,
        'specs/ext_area.canon': `
canon 1.0
area ext_area
  owns glue "src/ext/" implements externs
  binds fn norm_tag = "../src/ext.ts"::normTag
  use claim_types::rank_cmp

pub extern fn norm_tag(s: String) -> String
  because "Normalized host tag." ["EX-01"]

example "unstubbed_extern_still_e820"
  because "Unstubbed extern fn must still fail offline with E820."
{
  let r = norm_tag("hi")
  expect r == "hi"
}

example "mixed_stubbed_extern_and_legacy_binds_fn"
  because "Mixed example with stubbed extern fn and legacy binds fn must skip with W411."
{
  given fn norm_tag("hi") = "hi"
  let t = norm_tag("hi")
  let c = claim_types::rank_cmp(1, 2)
  expect t == "hi" and c == -1
}
`,
      });
      const res = runCli(tmp, ['check', '--no-cache', '--json']);
      const diags = JSON.parse(res.stdout) as Diagnostic[];
      const e820 = diags.filter(d => d.code === 'E820');
      const w411 = diags.filter(d => d.code === 'W411');

      expect(e820.some(d => d.message.includes('compare_recorded_order'))).toBe(false);
      expect(e820.some(d => d.message.includes('norm_tag'))).toBe(true);
      expect(w411.some(d => d.message.includes('legacy_binds_fn_offline'))).toBe(true);
      expect(w411.some(d => d.message.includes('mixed_stubbed_extern_and_legacy_binds_fn'))).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('2. split TS codegen eliminates E516 circular import between <area>.types.canon.ts and <area>.rules.canon.ts', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'canon-bug-e516-'));
    try {
      writeFiles(tmp, {
        'canon.toml': `
[project]
spec_version = "1.0"
specs_dir = "specs"
target = "typescript"

[boundaries]
no_cycles = true

[codegen.ts]
features = ["app"]
out_dir = "src/gen"
runtime = "shared"
file_suffix = ".canon.ts"
split = ["types", "rules"]
function_case = "camel"
exports = "pub_only"
caller_roots = ["src"]
`,
        'specs/metior_like.canon': `
canon 1.0
area metior_like

rule is_valid_ratio(n: Int) -> Bool
  because "Ratios must be in 0..100."
= n >= 0 and n <= 100

pub type Ratio = Int where self >= 0 and self <= 100

pub const DEFAULT_RATIO: Ratio = 50

pub record Metric {
  value: Ratio
}

pub view MetricSummary of Metric because "Summarizes metric validity." {
  keep value
  compute ok: Bool = is_valid_ratio(self.value)
}

pub rule double_ratio(r: Ratio) -> Int
  because "Doubles a validated ratio."
= r * 2
`,
        'src/app.ts': `
import { doubleRatio } from './gen/metior_like.rules.canon.ts';
import { DEFAULT_RATIO, projectMetricSummary, type Ratio } from './gen/metior_like.types.canon.ts';
export function run(r: Ratio = DEFAULT_RATIO) {
  return { doubled: doubleRatio(r), summary: projectMetricSummary({ value: r }) };
}
`,
        'tsconfig.json': JSON.stringify({
          compilerOptions: {
            strict: true,
            noEmit: true,
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'bundler',
            allowImportingTsExtensions: true,
          },
          include: ['src/**/*.ts'],
        }),
      });
      const cg = runCli(tmp, ['codegen', '--target', 'ts']);
      expect(cg.status, cg.stdout + cg.stderr).toBe(0);

      const typesPath = join(tmp, 'src/gen/metior_like.types.canon.ts');
      const rulesPath = join(tmp, 'src/gen/metior_like.rules.canon.ts');
      expect(existsSync(typesPath)).toBe(true);
      expect(existsSync(rulesPath)).toBe(true);

      const typesSrc = readFileSync(typesPath, 'utf8');
      expect(typesSrc).not.toContain('metior_like.rules.canon.ts');

      const chk = runCli(tmp, ['check', '--no-cache', '--json']);
      const diags = JSON.parse(chk.stdout) as Diagnostic[];
      expect(diags.filter(d => d.code === 'E516')).toEqual([]);
      expect(chk.status, chk.stdout + chk.stderr).toBe(0);

      const tsc = spawnSync(TSC_BIN, ['-p', join(tmp, 'tsconfig.json')], { encoding: 'utf8' });
      expect(tsc.stderr + tsc.stdout).toBe('');
      expect(tsc.status).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('3. E518 tracks *.ports.canon.ts callers & payload types, emits W831 (not E518) on unused pub port', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'canon-bug-e518-'));
    try {
      writeFiles(tmp, {
        'canon.toml': `
[project]
spec_version = "1.0"
specs_dir = "specs"
target = "typescript"

[codegen.ts]
features = ["app", "port"]
out_dir = "src/gen"
runtime = "shared"
file_suffix = ".canon.ts"
split = ["types", "rules"]
function_case = "camel"
exports = "pub_only"
caller_roots = ["src"]
unused_pub = "error"
`,
        'specs/flow_ports.canon': `
canon 1.0
area flow_ports
  owns glue "src/glue/" implements port(WorkflowEffect), port(ModelProviderPort), port(UnusedPort)

pub enum EffectKind = kind_email | kind_webhook

pub record EffectPayload {
  kind: EffectKind,
  target: String
}

pub record ModelRequest {
  prompt: String
}

pub record UnusedPayload {
  note: String
}

pub port WorkflowEffect
  because "Executes workflow side effects." ["FP-01"]
{
  op send(req: EffectPayload) -> Result<Bool, String>
    because "Sends an effect." ["FP-02"]
}

pub port ModelProviderPort
  because "Invokes an LLM provider." ["FP-03"]
{
  op complete(req: ModelRequest) -> Result<String, String>
    because "Completes a prompt." ["FP-04"]
}

pub port UnusedPort
  because "Intentionally unused port for W831 check." ["FP-05"]
{
  op ping() -> Result<Bool, String>
    because "Pings nothing." ["FP-06"]
}
`,
        'src/glue/consumer.ts': `
import { guardWorkflowEffectPort, type WorkflowEffectPort, type ModelProviderPort } from '../gen/flow_ports.ports.canon.ts';
export function wrap(w: WorkflowEffectPort, m: ModelProviderPort) {
  return { w: guardWorkflowEffectPort(w), m };
}
`,
      });
      const cg = runCli(tmp, ['codegen', '--target', 'ts']);
      expect(cg.status, cg.stdout + cg.stderr).toBe(0);

      const chk = runCli(tmp, ['check', '--no-cache', '--json']);
      const diags = JSON.parse(chk.stdout) as Diagnostic[];
      const e518 = diags.filter(d => d.code === 'E518');
      const w831 = diags.filter(d => d.code === 'W831');

      expect(e518.some(d => d.message.includes('WorkflowEffect'))).toBe(false);
      expect(e518.some(d => d.message.includes('ModelProviderPort'))).toBe(false);
      expect(e518.some(d => d.message.includes('EffectPayload'))).toBe(false);
      expect(e518.some(d => d.message.includes('EffectKind'))).toBe(false);
      expect(e518.some(d => d.message.includes('ModelRequest'))).toBe(false);
      expect(e518.some(d => d.message.includes('UnusedPort'))).toBe(false);
      expect(e518.some(d => d.message.includes('UnusedPayload'))).toBe(true);
      expect(w831.some(d => d.message.includes('UnusedPort'))).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('4. extern-live-runner honors [codec] int = "number" and [codegen.ts] int = "number" for Result<Int, E>', () => {
    const configs: ReadonlyArray<{ readonly label: string; readonly toml: string }> = [
      {
        label: 'codec-int-number',
        toml: `
[project]
spec_version = "1.0"
specs_dir = "specs"
target = "typescript"

[codec]
int = "number"

[codegen.ts]
features = ["app"]
enum_strip_prefix = true
`,
      },
      {
        label: 'codegen-ts-int-number',
        toml: `
[project]
spec_version = "1.0"
specs_dir = "specs"
target = "typescript"

[codec]
int = "bigint"

[codegen.ts]
features = ["app"]
int = "number"
enum_strip_prefix = true
`,
      },
    ];

    for (const cfg of configs) {
      const tmp = mkdtempSync(join(tmpdir(), `canon-bug-int-${cfg.label}-`));
      try {
        writeFiles(tmp, {
          'canon.toml': cfg.toml,
          'src/parse.ts': `
export function parseScore(s: string): { ok: true; value: number } | { ok: false; value: string } {
  if (s === '42') return { ok: true, value: 42 };
  if (s === '0') return { ok: true, value: 0 };
  return { ok: false, value: 'bad' };
}
`,
          'specs/scoring.canon': `
canon 1.0
area scoring
  owns glue "src/" implements externs
  binds fn parse_score = "../src/parse.ts"::parseScore

pub enum ParseErr = err_bad | err_empty

pub extern fn parse_score(s: String) -> Result<Int, ParseErr>
  because "Parses a score returning JS number under int = number." ["SC-01"]

example "score_vectors"
  because "Verifies live Result<Int, ParseErr> known answers match codec int = number."
{
  given fn parse_score("42") = ok(42)
  given fn parse_score("bad") = err(err_bad)
  expect parse_score("42") == ok(42)
  expect parse_score("bad") == err(err_bad)
}
`,
        });
        const res = runCli(tmp, ['test', '--json']);
        expect(res.status, `[${cfg.label}] ${res.stdout}\n${res.stderr}`).toBe(0);
        const diags = (JSON.parse(res.stdout) as { diagnostics: Diagnostic[] }).diagnostics;
        expect(diags.filter(d => d.severity === 'error')).toEqual([]);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    }
  });

  test('5. *.ports.canon.ts emits camelCase field accesses under field_case = "camel" and avoids *PortPort stutter', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'canon-bug-port-camel-'));
    try {
      writeFiles(tmp, {
        'canon.toml': `
[project]
spec_version = "1.0"
specs_dir = "specs"
target = "typescript"

[codec]
field_case = "camel"
int = "number"

[codegen.ts]
features = ["app", "port"]
out_dir = "src/gen"
runtime = "shared"
file_suffix = ".canon.ts"
split = ["types", "rules"]
function_case = "camel"
exports = "pub_only"
caller_roots = ["src"]
`,
        'specs/flow_camel.canon': `
canon 1.0
area flow_camel
  owns glue "src/glue/" implements port(WorkflowEffectPort)

pub record WorkflowEffectDispatchReq {
  tenant_id: String(len: 1..64)
  idempotency_key: String(len: 1..64)
  max_output_tokens: Int(range: 1..4096)
}

pub port WorkflowEffectPort
  because "Dispatches workflow effects using camelCase wire fields." ["FC-01"]
{
  @idempotent
  op dispatch(req: WorkflowEffectDispatchReq) -> Result<Bool, String>
    requires len(req.tenant_id) > 0 and req.max_output_tokens >= 1
    because "Dispatches a single effect." ["FC-02"]
}
`,
        'src/glue/consumer.ts': `
import { createFakeWorkflowEffectPort, guardWorkflowEffectPort, type WorkflowEffectPort } from '../gen/flow_camel.ports.canon.ts';
export const make = (raw: WorkflowEffectPort) => ({
  guarded: guardWorkflowEffectPort(raw),
  fake: createFakeWorkflowEffectPort({ handler: raw }),
});
`,
        'tsconfig.json': JSON.stringify({
          compilerOptions: {
            strict: true,
            noEmit: true,
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'bundler',
            allowImportingTsExtensions: true,
          },
          include: ['src/**/*.ts'],
        }),
      });
      const cg = runCli(tmp, ['codegen', '--target', 'ts']);
      expect(cg.status, cg.stdout + cg.stderr).toBe(0);

      const portsSrc = readFileSync(join(tmp, 'src/gen/flow_camel.ports.canon.ts'), 'utf8');
      expect(portsSrc).toContain('export interface WorkflowEffectPort');
      expect(portsSrc).not.toContain('WorkflowEffectPortPort');
      const codeWithoutStrings = portsSrc.replace(/"(?:\\.|[^"\\])*"/g, '""');
      expect(codeWithoutStrings).toContain('req.tenantId');
      expect(codeWithoutStrings).toContain('req.idempotencyKey');
      expect(codeWithoutStrings).toContain('req.maxOutputTokens');
      expect(codeWithoutStrings).not.toContain('req.tenant_id');
      expect(codeWithoutStrings).not.toContain('req.idempotency_key');
      expect(codeWithoutStrings).not.toContain('req.max_output_tokens');

      const tsc = spawnSync(TSC_BIN, ['-p', join(tmp, 'tsconfig.json')], { encoding: 'utf8' });
      expect(tsc.stderr + tsc.stdout).toBe('');
      expect(tsc.status).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('6. *.ports.canon.ts uses relative imports instead of self-package [codegen.ts.imports] aliases (0 E522)', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'canon-bug-port-rel-'));
    try {
      writeFiles(tmp, {
        'canon.toml': `
[project]
spec_version = "1.0"
specs_dir = "specs"
target = "typescript"

[boundaries]
forbid_imports = [{ folders = ["src/"], packages = ["laros"] }]

[codegen.ts]
features = ["app", "port"]
out_dir = "src/core"
runtime = "shared"
runtime_roots = ["src/core"]
file_suffix = ".canon.ts"
split = ["types", "rules"]
function_case = "camel"
exports = "pub_only"

[codegen.ts.areas]
policy = "src/core/policy"
flow = "src/core/flow"

[codegen.ts.imports]
policy = "laros/canon/policy"
flow = "laros/canon/flow"
`,
        'specs/policy.canon': `
canon 1.0
area policy
pub enum PrivacyTier = tier_public | tier_secret
`,
        'specs/flow.canon': `
canon 1.0
area flow
  owns glue "src/core/flow/port/" implements port(EgressPort)
  use policy::PrivacyTier

pub record EgressReq {
  tier: PrivacyTier
}

pub port EgressPort
  because "Egress port referencing sibling local area type." ["EF-01"]
{
  op send(req: EgressReq) -> Result<Bool, String>
    because "Sends egress payload." ["EF-02"]
}
`,
        'src/core/flow/port/index.ts': `
import { guardEgressPort, type EgressPort } from '../flow.ports.canon.ts';
export const createEgress = (raw: EgressPort) => guardEgressPort(raw);
`,
      });
      const cg = runCli(tmp, ['codegen', '--target', 'ts']);
      expect(cg.status, cg.stdout + cg.stderr).toBe(0);

      const portsSrc = readFileSync(join(tmp, 'src/core/flow/flow.ports.canon.ts'), 'utf8');
      expect(portsSrc).not.toContain('"laros/canon/');
      expect(portsSrc).toContain('../policy/policy.types.canon.ts');

      const chk = runCli(tmp, ['check', '--no-cache', '--json']);
      const diags = JSON.parse(chk.stdout) as Diagnostic[];
      expect(diags.filter(d => d.code === 'E522')).toEqual([]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('7. E826 evaluates multi-path owns glue clauses as one unit while flagging isolated helper-only clauses', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'canon-bug-e826-multi-'));
    try {
      writeFiles(tmp, {
        'canon.toml': `
[project]
spec_version = "1.0"
specs_dir = "specs"
target = "typescript"

[boundaries.glue_roles]
port = { allow_packages = ["fake-sdk"] }

[codegen.ts]
features = ["app", "port"]
out_dir = "src/gen"
runtime = "shared"
file_suffix = ".canon.ts"
split = ["types", "rules"]
`,
        'specs/models.canon': `
canon 1.0
area models
  owns glue "src/providers/ai-sdk.ts", "src/providers/failures.ts", "src/providers/port/" implements port(ModelProviderPort)
  owns glue "src/other/helper.ts" implements port(ModelProviderPort)

pub port ModelProviderPort
  because "Provider port backed by multi-file glue folder." ["MP-01"]
{
  op complete(prompt: String) -> Result<String, String>
    because "Completes a prompt." ["MP-02"]
}
`,
        'src/providers/ai-sdk.ts': `import { callSdk } from 'fake-sdk';\nexport const runSdk = (p: string) => callSdk(p);\n`,
        'src/providers/failures.ts': `export const mapErr = (e: unknown) => String(e);\n`,
        'src/providers/port/index.ts': `
import { guardModelProviderPort, type ModelProviderPort } from '../../gen/models.ports.canon.ts';
import { runSdk } from '../ai-sdk.ts';
import { mapErr } from '../failures.ts';
export function createModelProvider(): ModelProviderPort {
  return guardModelProviderPort({
    async complete(prompt) {
      try { return { ok: true, value: runSdk(prompt) }; }
      catch (err) { return { ok: false, value: mapErr(err) }; }
    },
  });
}
`,
        'src/other/helper.ts': `export const unrelated = () => 1;\n`,
      });
      const cg = runCli(tmp, ['codegen', '--target', 'ts']);
      expect(cg.status, cg.stdout + cg.stderr).toBe(0);

      const chk = runCli(tmp, ['check', '--no-cache', '--json']);
      const diags = JSON.parse(chk.stdout) as Diagnostic[];
      const e826 = diags.filter(d => d.code === 'E826');
      const e827 = diags.filter(d => d.code === 'E827');

      expect(e827).toEqual([]);
      expect(e826.some(d => d.message.includes('src/providers/ai-sdk.ts'))).toBe(false);
      expect(e826.some(d => d.message.includes('src/providers/failures.ts'))).toBe(false);
      expect(e826.some(d => d.message.includes('src/other/helper.ts'))).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('8. generated *.ports.canon.ts & *.externs.canon.ts pass tsc --strict --noUnusedLocals and emit non-pub enums standalone', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'canon-bug8-unused-nonpub-'));
    try {
      writeFiles(tmp, {
        'canon.toml': `
[project]
spec_version = "1.0"
specs_dir = "specs"
target = "typescript"

[codegen.ts]
features = ["app", "port"]
out_dir = "src/gen"
runtime = "shared"
file_suffix = ".canon.ts"
split = ["types", "rules"]
exports = "pub_only"
`,
        'specs/metior_like.canon': `
canon 1.0
area metior_like
  owns glue "src/metior.ts" implements externs
  binds fn check_amt = "../src/metior.ts"::checkAmt

enum AmountError = err_neg | err_zero

pub extern fn check_amt(n: Int) -> Result<Int, AmountError>
  because "Validates amount returning non-pub AmountError." ["ML-01"]

pub port SimplePort
  because "Simple port without Bytes or equality checks." ["ML-02"]
{
  op ping(msg: String) -> Result<Bool, String>
    because "Pings endpoint." ["ML-03"]
}
`,
        'src/metior.ts': `export function checkAmt(n: bigint) { return n > 0n ? { ok: true, value: n } : { ok: false, value: 'err_neg' }; }\n`,
        'tsconfig.json': JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            strict: true,
            noUnusedLocals: true,
            noUnusedParameters: true,
            noEmit: true,
            skipLibCheck: true,
            rewriteRelativeImportExtensions: true,
          },
          include: ['src/gen/**/*.ts'],
        }),
      });
      const cg = runCli(tmp, ['codegen', '--target', 'ts']);
      expect(cg.status, cg.stdout + cg.stderr).toBe(0);

      const extCode = readFileSync(join(tmp, 'src/gen/metior_like.externs.canon.ts'), 'utf8');
      expect(extCode).toContain('export type AmountError =');
      expect(extCode).not.toContain('import type { AmountError }');
      expect(extCode).not.toContain('function _deepCopyBytes');
      expect(extCode).not.toContain('function _canonEq(');

      const portCode = readFileSync(join(tmp, 'src/gen/metior_like.ports.canon.ts'), 'utf8');
      expect(portCode).not.toContain('function _canonEq(');

      const tsc = spawnSync(TSC_BIN, ['-p', join(tmp, 'tsconfig.json')], { encoding: 'utf8', timeout: 60_000 });
      expect(tsc.status, tsc.stdout + tsc.stderr).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('9. binds fn Option<Enum> applies enum_strip_prefix recursively (passes "editor" not "vault_editor")', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'canon-bug9-option-enum-'));
    try {
      writeFiles(tmp, {
        'canon.toml': `
[project]
spec_version = "1.0"
specs_dir = "specs"
target = "typescript"

[codegen.ts]
features = ["app"]
enum_strip_prefix = true
`,
        'specs/roles.canon': `
canon 1.0
area roles
  owns glue "src/roles.ts" implements externs
  binds fn describe_role = "../src/roles.ts"::describeRole

pub enum VaultRole = vault_editor | vault_viewer

pub extern fn describe_role(role: VaultRole?) -> String
  because "Describes optional stripped vault role." ["VR-01"]

example "opt_enum_wire_parity"
  because "Verifies Option<VaultRole> passes stripped wire name to binds fn."
{
  given fn describe_role(some(vault_editor)) = "editor"
  given fn describe_role(none) = "none"
  expect describe_role(some(vault_editor)) == "editor"
  expect describe_role(none) == "none"
}
`,
        'src/roles.ts': `
export function describeRole(role: string | null | undefined): string {
  if (role === null || role === undefined) return 'none';
  if (role !== 'editor' && role !== 'viewer') throw new Error('expected stripped role, got ' + role);
  return role;
}
`,
      });
      const res = runCli(tmp, ['test', '--json']);
      expect(res.status, res.stdout + res.stderr).toBe(0);
      const diags = (JSON.parse(res.stdout) as { diagnostics: Diagnostic[] }).diagnostics;
      expect(diags.filter(d => d.severity === 'error')).toEqual([]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('10. resolveTsScriptRuntime resolves bun or node for TS helper scripts', () => {
    const rt = resolveTsScriptRuntime();
    expect(rt.ok).toBe(true);
    if (rt.ok) {
      expect(['bun', 'node']).toContain(rt.kind);
      expect(rt.cmd.length).toBeGreaterThan(0);
    }
  });

  test('11. port-test-runner triggers IDEM_CONFLICT when idempotency_key is field 0 under field_case = "camel"', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'canon-bug11-idem-field0-'));
    try {
      writeFiles(tmp, {
        'canon.toml': `
[project]
spec_version = "1.0"
specs_dir = "specs"
target = "typescript"

[codec]
field_case = "camel"

[codegen.ts]
features = ["app", "port"]
out_dir = "src/gen"
runtime = "shared"
file_suffix = ".canon.ts"
split = ["types", "rules"]
`,
        'specs/models.canon': `
canon 1.0
area models

pub record ModelProviderCallReq {
  idempotency_key: String,
  endpoint_id: String,
  prompt_body: String
}

pub port ModelProviderPort
  because "Calls an LLM provider idempotently." ["MP-01"]
{
  @idempotent
  op send(req: ModelProviderCallReq) -> Result<String, String>
    because "Dispatches an idempotent model call with idempotency_key at field 0." ["MP-02"]
}
`,
      });
      const res = runCli(tmp, ['test', '--area', 'models', '--json']);
      expect(res.status, res.stdout + res.stderr).toBe(0);
      const parsed = JSON.parse(res.stdout) as {
        readonly diagnostics: readonly Diagnostic[];
        readonly portResults: readonly {
          readonly port: string;
          readonly op: string;
          readonly ok: boolean;
          readonly schedulesPassed: readonly string[];
        }[];
      };
      expect(parsed.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
      expect(parsed.portResults.length).toBe(1);
      expect(parsed.portResults[0]!.ok).toBe(true);
      expect(parsed.portResults[0]!.schedulesPassed).toContain('duplicate_delivery');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
