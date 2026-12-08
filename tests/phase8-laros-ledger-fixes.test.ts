import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import * as fc from 'fast-check';
import {
  DEFAULT_CANON_CONFIG,
  checkProgram,
  format,
  generateOracleCode,
  parse,
  type SourceFileInput,
} from '../src/core/index.ts';
import { analyzeTsBoundaries } from '../src/targets/ts/index.ts';

const ROOT = resolve(import.meta.dir, '..');
const BIN = join(ROOT, 'src/cli/bin.ts');
const TSC_JS = join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');

function runCli(cwd: string, args: string[]) {
  return spawnSync('bun', [BIN, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1' },
  });
}

function makeWorkspace(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'canon-phase8-ledger-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  if (existsSync(join(ROOT, 'node_modules'))) {
    symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'), 'dir');
  }
  return dir;
}

function runStrictTsc(paths: readonly string[]): void {
  const res = spawnSync(
    process.execPath,
    [
      TSC_JS,
      '--noEmit',
      '--strict',
      '--noUncheckedIndexedAccess',
      '--erasableSyntaxOnly',
      '--verbatimModuleSyntax',
      '--noUnusedLocals',
      '--noPropertyAccessFromIndexSignature',
      '--target',
      'ES2023',
      '--module',
      'preserve',
      '--moduleResolution',
      'bundler',
      ...paths,
    ],
    { cwd: ROOT, encoding: 'utf8' },
  );
  if (res.status !== 0) {
    throw new Error(`strict tsc failed:\n${res.stderr}\n${res.stdout}`);
  }
}

describe('Phase 8 — Verified Laros Ledger Compiler Upgrades (#1–#5)', () => {
  test('1. Fuzzes [reachable] laws on oracle without SpecAdapter (E506) and emits W406 when conditional is vacuous', () => {
    const dir = makeWorkspace({
      'canon.toml': '[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n[verification]\nfc_runs = 25\nfc_max_steps = 10\n',
      'specs/lockbox.canon': `canon 0.6

area lockbox

state {
  stage: Int = 0
  bug_hit: Bool = false
  ghost: Bool = false
}

action step_stage(advance: Bool)
  because "Advances lockbox through 3 stages and hits bug on step 3 when advance is true."
{
  requires advance
  state.stage := state.stage + 1
  if state.stage >= 2 {
    state.bug_hit := true
  }
}

law no_bug_hit [reachable]
  because "Bug flag must remain false across all reachable steps."
{
  for any step: not state.bug_hit
}

law unreachable_branch [reachable]
  because "Vacuous antecedent without triggering state."
{
  for any step: state.ghost implies false
}

example "single step stays safe"
  because "Only covers step 1."
{
  step step_stage(true)
  expect not state.bug_hit
}
`,
    });

    try {
      const failRes = runCli(dir, ['test', '--json']);
      expect(failRes.status).toBe(1);
      const failDiags = JSON.parse(failRes.stdout) as { code: string; message: string }[];
      const e506 = failDiags.find((d) => d.code === 'E506');
      expect(e506).toBeDefined();
      expect(e506!.message).toContain('no_bug_hit');
      expect(e506!.message).toContain('Trace:');

      // Fix the bug while keeping unreachable_branch vacuous -> exits 0 with W406 on unreachable_branch
      const fixedSpec = readFileSync(join(dir, 'specs/lockbox.canon'), 'utf8').replace(
        'state.bug_hit := true',
        'state.bug_hit := false',
      );
      writeFileSync(join(dir, 'specs/lockbox.canon'), fixedSpec, 'utf8');
      const okRes = runCli(dir, ['test', '--json']);
      expect(okRes.status).toBe(0);
      const okDiags = JSON.parse(okRes.stdout) as { code: string; message: string }[];
      expect(okDiags.some((d) => d.code === 'W406' && d.message.includes('unreachable_branch'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('2. Seeds $arbDep_* from dependency example traces and runs deep chains (strict tsc clean + >0 hits)', async () => {
    const dir = makeWorkspace({
      'canon.toml': '[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n[verification]\nfc_runs = 20\nfc_max_steps = 8\n',
      'specs/tenancy.canon': `canon 0.6

area tenancy

entity Account bound 2 {
  var active: Bool
}

entity Tenant bound 2 {
  var account: Account
}

entity Vault bound 2 {
  var tenant: Tenant
  var is_secret: Bool
}

entity AgentToken bound 2 {
  var account: Account
  var enabled: Bool
}

action register_account() -> Account
  because "Creates account."
{
  let a = create Account { active: true }
  return a
}

action create_tenant(a: Account) -> Tenant
  because "Creates tenant."
{
  let t = create Tenant { account: a }
  return t
}

action create_vault(t: Tenant) -> Vault
  because "Creates non-secret vault."
{
  let v = create Vault { tenant: t, is_secret: false }
  return v
}

action make_vault_secret(v: Vault)
  because "Marks vault secret (step 4)."
{
  v.is_secret := true
}

action issue_agent_token(a: Account) -> AgentToken
  because "Issues agent token."
{
  let tok = create AgentToken { account: a, enabled: true }
  return tok
}

action noop_a(a: Account) because "Distractor 1." { a.active := a.active }
action noop_b(a: Account) because "Distractor 2." { a.active := a.active }
action noop_c(a: Account) because "Distractor 3." { a.active := a.active }
action noop_d(a: Account) because "Distractor 4." { a.active := a.active }

example "secret vault and agent token setup"
  because "Reaches 4-step secret vault + token state."
{
  step a = register_account()
  step t = create_tenant(a)
  step v = create_vault(t)
  step make_vault_secret(v)
  step tok = issue_agent_token(a)
  expect v.is_secret and tok.enabled
}
`,
      'specs/egress.canon': `canon 0.6

area egress
  reads tenancy

use tenancy::{ Vault, AgentToken }

state {
  routed: Int = 0
}

action record_check(x: Int)
  because "Checks imported world."
{
  state.routed := x
}

law imported_secret_vault_never_routes [reachable]
  because "Reaches imported secret Vault and active AgentToken in fuzz runs."
{
  for any step:
    (exists(v in instances(tenancy::Vault): v.is_secret) and exists(tok in instances(tenancy::AgentToken): tok.enabled))
      implies state.routed >= -1000000
}

example "basic egress check"
  because "Satisfies dead-action check."
{
  step record_check(1)
  expect state.routed == 1
}
`,
    });

    try {
      const tenancyAst = parse(readFileSync(join(dir, 'specs/tenancy.canon'), 'utf8'), 'specs/tenancy.canon').ast!;
      const egressAst = parse(readFileSync(join(dir, 'specs/egress.canon'), 'utf8'), 'specs/egress.canon').ast!;
      const checked = checkProgram([
        { file: 'specs/tenancy.canon', ast: tenancyAst },
        { file: 'specs/egress.canon', ast: egressAst },
      ]);
      expect(checked.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);

      const egressArea = checked.program.areas.get('egress')!;
      const tsCode = generateOracleCode(egressArea, checked.program);
      expect(tsCode).toContain('$seedDep_tenancy');
      expect(tsCode).not.toContain('as unknown as');

      const genPath = join(dir, 'egress.oracle.gen.ts');
      writeFileSync(genPath, tsCode, 'utf8');
      runStrictTsc([genPath]);

      const mod = await import(`${genPath}?v=${Date.now()}`);
      const worlds = fc.sample(mod.arbValidWorld() as fc.Arbitrary<{ imported: { tenancy: { entities: Record<string, ReadonlyMap<unknown, Record<string, unknown>>> } } }>, {
        numRuns: 40,
        seed: 7,
      });
      const secretHits = worlds.filter((w) =>
        [...w.imported.tenancy.entities.Vault!.values()].some((v) => v.is_secret === true),
      ).length;
      const tokenHits = worlds.filter((w) =>
        [...w.imported.tenancy.entities.AgentToken!.values()].some((t) => t.enabled === true),
      ).length;
      expect(secretHits).toBeGreaterThan(0);
      expect(tokenHits).toBeGreaterThan(0);

      const testRes = runCli(dir, ['test', '--json']);
      expect(testRes.status).toBe(0);
      const testDiags = JSON.parse(testRes.stdout) as { code: string; message: string }[];
      expect(testDiags.some((d) => d.code === 'W406' && d.message.includes('imported_secret_vault_never_routes'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('3. Action/effect ?("...") statement holes parse, format, and emit W414 under --draft (not E401)', () => {
    const spec = `canon 0.6

area billing

state {
  active: Bool = true
}

action process_charge(rare_edge: Bool)
  because "Normal path is concrete; rare_edge holds an open design question."
{
  if rare_edge {
    ?("Should rare_edge revoke sessions or ignore?")
  } else {
    state.active := false
  }
}

example "normal charge path works"
  because "Happy-path example skips the hole branch and passes completely."
{
  step process_charge(false)
  expect not state.active
}

example "rare edge path hits open hole"
  because "Hitting the hole under --draft yields W414 instead of E401."
{
  step process_charge(true)
  expect not state.active
}
`;
    const parsed = parse(spec, 'specs/billing.canon');
    expect(parsed.diagnostics).toEqual([]);
    const formatted = format(parsed.ast!);
    expect(formatted).toContain('?("Should rare_edge revoke sessions or ignore?")');
    expect(format(parse(formatted, 'specs/billing.canon').ast!)).toBe(formatted);

    const dir = makeWorkspace({
      'canon.toml': '[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n[verification]\nfc_runs = 5\nfc_max_steps = 4\n',
      'specs/billing.canon': formatted,
    });
    try {
      const strictChk = runCli(dir, ['check', '--json']);
      expect(strictChk.status).toBe(1);
      const strictDiags = JSON.parse(strictChk.stdout) as { code: string }[];
      expect(strictDiags.some((d) => d.code === 'E305')).toBe(true);

      const draftChk = runCli(dir, ['check', '--draft', '--json']);
      expect(draftChk.status).toBe(0);
      const draftDiags = JSON.parse(draftChk.stdout) as { code: string; message: string }[];
      expect(draftDiags.some((d) => d.code === 'E401')).toBe(false);
      expect(draftDiags.some((d) => d.code === 'W414' && d.message.includes('rare edge path hits open hole'))).toBe(true);
      expect(draftDiags.some((d) => d.message.includes('normal charge path works'))).toBe(false);

      const draftTest = runCli(dir, ['test', '--draft', '--json']);
      expect(draftTest.status).toBe(0);
      const testDiags = JSON.parse(draftTest.stdout) as { code: string }[];
      expect(testDiags.some((d) => d.code === 'W414')).toBe(true);
      expect(testDiags.some((d) => d.code === 'E401' || d.code === 'E506')).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('4. Horizontal src/core/ files & globs work in owns code (E504) and owns enum (E505)', () => {
    const sharedAst = parse(`canon 0.6
area shared
  owns code "src/shared/"
  owns enum FilingMode
enum FilingMode = quick | full
`, 'specs/shared.canon').ast!;
    const coreAst = parse(`canon 0.6
area core
  owns code "src/core/"
  imports only shared
`, 'specs/core.canon').ast!;
    const filingAst = parse(`canon 0.6
area filing
  owns code "src/filing/", "src/core/commands/file_*.ts", "src/core/**/filing*.ts"
  imports only shared
use shared::FilingMode
`, 'specs/filing.canon').ast!;

    const checked = checkProgram([
      { file: 'specs/shared.canon', ast: sharedAst },
      { file: 'specs/core.canon', ast: coreAst },
      { file: 'specs/filing.canon', ast: filingAst },
    ]);
    const files: SourceFileInput[] = [
      { path: 'src/shared/types.ts', content: "export type FilingMode = 'quick' | 'full';\n" },
      { path: 'src/core/commands/file_answer.ts', content: "import type { FilingMode } from '../../shared/types.ts';\nexport function ans(m: FilingMode) { return m === 'quick' ? 1 : 2; }\n" },
      { path: 'src/core/reads/filing_idx.ts', content: 'export const FILING_OK = true;\n' },
      { path: 'src/core/commands/other_core.ts', content: 'export const CORE_ONLY = 42;\n' },
      {
        path: 'src/filing/service.ts',
        content: [
          "import { ans } from '../core/commands/file_answer.ts';",
          "import { FILING_OK } from '../core/reads/filing_idx.ts';",
          "import { CORE_ONLY } from '../core/commands/other_core.ts';",
          'export const out = { ans, FILING_OK, CORE_ONLY };',
        ].join('\n'),
      },
    ];
    const diags = analyzeTsBoundaries({
      program: checked.program,
      config: DEFAULT_CANON_CONFIG,
      workspaceRoot: ROOT,
      files,
    });
    const e504s = diags.filter((d) => d.code === 'E504');
    const e505s = diags.filter((d) => d.code === 'E505');
    expect(e504s.length).toBe(1);
    expect(e504s[0]!.message).toContain('other_core');
    expect(e504s[0]!.message).toContain('filing');
    expect(e505s.length).toBe(1);
    expect(e505s[0]!.file).toBe('src/core/commands/file_answer.ts');
  });

  test('5. Set-backed map_of([k -> v for x in set where ...]) performs bulk Map update with 0 E215 and 0 E404/W413', () => {
    const spec = `canon 0.6

area access

state {
  roles: Map<(String, String), String> = map_of([])
}

invariant valid_roles
  because "Map comprehensions over Set<K> are Alloy-encodable."
  { count(map_of([k -> "viewer" for k in keys(state.roles) where k.0 != ""])) >= 0 }

action seed_pair(acc: String, vault: String, role: String)
  because "Inserts one key-value pair."
{
  state.roles := map_of([(acc, vault) -> role])
}

action upgrade_vault_roles(vault: String)
  because "Updates multiple matching Map entries atomically in one assignment without E215."
{
  state.roles := map_of([k -> if k.1 == vault then "admin" else unwrap_or(get(state.roles, k), "viewer") for k in keys(state.roles) where k.0 != ""])
}

example "bulk upgrade rewrites matching vault entries"
  because "Verifies runtime & oracle map comprehension evaluation."
{
  step seed_pair("a1", "v1", "viewer")
  step upgrade_vault_roles("v1")
  expect get(state.roles, ("a1", "v1")) == some("admin")
}
`;
    const parsed = parse(spec, 'specs/access.canon');
    expect(parsed.diagnostics).toEqual([]);
    const formatted = format(parsed.ast!);
    expect(formatted).toContain('map_of([k -> if k.1 == vault');
    expect(format(parse(formatted, 'specs/access.canon').ast!)).toBe(formatted);

    const dir = makeWorkspace({
      'canon.toml': '[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n[verification]\nfc_runs = 10\nfc_max_steps = 4\n',
      'specs/access.canon': formatted,
    });
    try {
      const chk = runCli(dir, ['check', '--json']);
      expect(chk.status).toBe(0);
      expect(JSON.parse(chk.stdout)).toEqual([]);

      const genRes = runCli(dir, ['codegen', '--out-dir', '.canon-gen']);
      expect(genRes.status).toBe(0);
      const genPath = join(dir, '.canon-gen/access.oracle.gen.ts');
      expect(readFileSync(genPath, 'utf8')).not.toContain('as unknown as');
      runStrictTsc([genPath]);

      const testRes = runCli(dir, ['test', '--json']);
      expect(testRes.status).toBe(0);
      expect(JSON.parse(testRes.stdout)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('6. fast-check adapter and law runs are deterministically seeded by default (42), fc_seed, and --seed', () => {
    const spec = `canon 0.6

area counter
  binds adapter counter_live = "../src/counter.ts"::counterAdapter

type SmallDelta = Int where self >= 1 and self <= 50

state {
  count: Int = 0
}

invariant nonneg
  because "Count never drops below zero."
  { state.count >= 0 }

action add(delta: SmallDelta) -> Int
  because "Adds delta."
{
  let nxt = state.count + delta
  state.count := nxt
  return nxt
}

action sub(delta: SmallDelta) -> Int
  because "Subtracts delta when available."
{
  let nxt = if state.count >= delta then state.count - delta else state.count
  state.count := nxt
  return nxt
}

example "add then sub stays balanced"
  because "Deterministic example trace."
{
  step a = add(10)
  step b = sub(4)
  expect a == 10 and b == 6 and state.count == 6
}
`;
    const makeCfg = (extra = '') =>
      `[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n[verification]\nfc_runs = 12\nfc_max_steps = 5\n${extra}`;

    const dir = makeWorkspace({
      'canon.toml': makeCfg(),
      'specs/counter.canon': spec,
      'src/counter.ts': '// placeholder\n',
    });
    const traceFile = join(dir, 'trace.log');
    const adapterCode = `import { appendFileSync } from 'node:fs';
const TRACE_FILE = ${JSON.stringify(traceFile)};
export const counterAdapter = {
  name: 'counter_live',
  async init() {
    appendFileSync(TRACE_FILE, 'init\\n', 'utf8');
    return { count: 0n };
  },
  async step(drv: { count: bigint }, call: { action: string; args: { delta: bigint } }) {
    appendFileSync(TRACE_FILE, call.action + ':' + String(call.args.delta) + '\\n', 'utf8');
    if (call.action === 'add') drv.count += call.args.delta;
    else if (call.action === 'sub' && drv.count >= call.args.delta) drv.count -= call.args.delta;
    return { action: call.action, result: drv.count };
  },
  async project(drv: { count: bigint }) {
    return { entities: {}, state: { count: drv.count } };
  },
  async teardown() {},
};
`;
    writeFileSync(join(dir, 'src/counter.ts'), adapterCode, 'utf8');

    const runAndReadTrace = (args: string[]): string => {
      if (existsSync(traceFile)) unlinkSync(traceFile);
      const res = runCli(dir, args);
      expect(JSON.parse(res.stdout)).toEqual([]);
      expect(res.status).toBe(0);
      return readFileSync(traceFile, 'utf8');
    };

    try {
      const badSeed = runCli(dir, ['test', '--seed', 'not_an_int']);
      expect(badSeed.status).toBe(2);

      const defaultRun1 = runAndReadTrace(['test', '--json']);
      const defaultRun2 = runAndReadTrace(['test', '--json']);
      expect(defaultRun1.length).toBeGreaterThan(20);
      expect(defaultRun2).toBe(defaultRun1);

      const seed999Run1 = runAndReadTrace(['test', '--seed', '999', '--json']);
      const seed999Run2 = runAndReadTrace(['test', '--seed', '999', '--json']);
      expect(seed999Run2).toBe(seed999Run1);
      expect(seed999Run1).not.toBe(defaultRun1);

      writeFileSync(join(dir, 'canon.toml'), makeCfg('fc_seed = 999\n'), 'utf8');
      const configSeed999Run = runAndReadTrace(['test', '--json']);
      expect(configSeed999Run).toBe(seed999Run1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
