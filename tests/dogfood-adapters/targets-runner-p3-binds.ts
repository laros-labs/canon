import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from '../../src/core/index.ts';
import { format } from '../../src/core/formatter.ts';
import { generateOracleCode } from '../../src/targets/ts/index.ts';
import { checkSpecSources, runAsyncProbe, runCanonCli, runStrictTscCheck, withTempWorkspace } from './probe-helpers.ts';
import { RUNNER_IMPORTS, runnerJsonDiags } from './targets-runner-p1-binds.ts';

export function evalTsRunnerPart3(c: string): boolean | undefined {
  const { coreImport, loaderImport, twinImport, pluginImport } = RUNNER_IMPORTS;
  switch (c) {
    case 'dep_arb_seed_from_example_traces': {
      return withTempWorkspace(
        'ledger-2',
        {
          'canon.toml': '[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n[verification]\nfc_runs = 20\nfc_max_steps = 8\n',
          'specs/tenancy.canon': `canon 0.8
area tenancy
entity Account bound 2 { var active: Bool }
entity Tenant bound 2 { var account: Account }
entity Vault bound 2 { var tenant: Tenant var is_secret: Bool }
entity AgentToken bound 2 { var account: Account var enabled: Bool }
action register_account() -> Account because "Account." {
  let a = create Account { active: true }
  return a
}
action create_tenant(a: Account) -> Tenant because "Tenant." {
  let t = create Tenant { account: a }
  return t
}
action create_vault(t: Tenant) -> Vault because "Vault." {
  let v = create Vault { tenant: t, is_secret: false }
  return v
}
action make_vault_secret(v: Vault) because "Secret." { v.is_secret := true }
action issue_agent_token(a: Account) -> AgentToken because "Token." {
  let tok = create AgentToken { account: a, enabled: true }
  return tok
}
action noop_a(a: Account) because "D1." { a.active := a.active }
action noop_b(a: Account) because "D2." { a.active := a.active }
example "setup" because "4-step." {
  step a = register_account()
  step t = create_tenant(a)
  step v = create_vault(t)
  step make_vault_secret(v)
  step tok = issue_agent_token(a)
  expect v.is_secret and tok.enabled
}
`,
          'specs/egress.canon': `canon 0.8
area egress
  reads tenancy
use tenancy::{ Vault, AgentToken }
state { routed: Int = 0 }
action record_check(x: Int) because "Check." { state.routed := x }
law imported_secret_vault_never_routes [reachable] because "Hits secret vault + token." {
  for any step: (exists(v in instances(tenancy::Vault): v.is_secret) and exists(tok in instances(tenancy::AgentToken): tok.enabled)) implies state.routed >= -1000000
}
example "basic" because "Covers." {
  step record_check(1)
  expect state.routed == 1
}
`,
        },
        (dir) => {
          const tenAst = parse(readFileSync(join(dir, 'specs/tenancy.canon'), 'utf8'), 'specs/tenancy.canon').ast!;
          const egAst = parse(readFileSync(join(dir, 'specs/egress.canon'), 'utf8'), 'specs/egress.canon').ast!;
          const chk = checkSpecSources([
            { path: 'specs/tenancy.canon', content: readFileSync(join(dir, 'specs/tenancy.canon'), 'utf8') },
            { path: 'specs/egress.canon', content: readFileSync(join(dir, 'specs/egress.canon'), 'utf8') },
          ]);
          void tenAst;
          void egAst;
          const egressArea = chk.program.areas.get('egress')!;
          const tsCode = generateOracleCode(egressArea, chk.program);
          if (!tsCode.includes('$seedDep_tenancy') || tsCode.includes('as unknown as')) return false;
          const genPath = join(dir, 'egress.oracle.gen.ts');
          writeFileSync(genPath, tsCode, 'utf8');
          if (runStrictTscCheck([genPath], dir) !== '') return false;
          const probe = runAsyncProbe<{ ok: boolean }>(
            dir,
            `import * as fc from 'fast-check';
import * as mod from ${JSON.stringify(genPath)};
const worlds = fc.sample(mod.arbValidWorld(), { numRuns: 40, seed: 7 });
const secretHits = worlds.filter((w: any) => [...w.imported.tenancy.entities.Vault.values()].some((v: any) => v.is_secret === true)).length;
const tokenHits = worlds.filter((w: any) => [...w.imported.tenancy.entities.AgentToken.values()].some((t: any) => t.enabled === true)).length;
console.log(JSON.stringify({ ok: secretHits > 0 && tokenHits > 0 }));`,
          );
          if (!probe.ok) return false;
          const res = runCanonCli(['test', '--json'], { cwd: dir });
          return res.status === 0 && !runnerJsonDiags(res.stdout).some((d) => d.code === 'W406' && d.message.includes('imported_secret_vault_never_routes'));
        },
        true,
      );
    }

    case 'statement_hole_draft_vs_strict_cli': {
      const spec = `canon 0.8
area billing
state { active: Bool = true }
action process_charge(rare_edge: Bool) because "Open hole." {
  if rare_edge { ?("Should rare_edge revoke sessions or ignore?") } else { state.active := false }
}
example "normal" because "Happy." {
  step process_charge(false)
  expect not state.active
}
example "rare" because "Hole." {
  step process_charge(true)
  expect not state.active
}
`;
      const formatted = format(parse(spec, 'specs/billing.canon').ast!);
      return withTempWorkspace(
        'ledger-3',
        {
          'canon.toml': '[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n[verification]\nfc_runs = 5\nfc_max_steps = 4\n',
          'specs/billing.canon': formatted,
        },
        (dir) => {
          const strictChk = runCanonCli(['check', '--json'], { cwd: dir });
          const draftChk = runCanonCli(['check', '--draft', '--json'], { cwd: dir });
          const draftTest = runCanonCli(['test', '--draft', '--json'], { cwd: dir });
          const draftChkD = runnerJsonDiags(draftChk.stdout);
          const draftTestD = runnerJsonDiags(draftTest.stdout);
          return (
            formatted.includes('?("Should rare_edge revoke sessions or ignore?")') &&
            strictChk.status === 1 &&
            runnerJsonDiags(strictChk.stdout).some((d) => d.code === 'E305') &&
            draftChk.status === 0 &&
            !draftChkD.some((d) => d.code === 'E401') &&
            draftChkD.some((d) => d.code === 'W414' && d.message.includes('rare')) &&
            draftTest.status === 0 &&
            draftTestD.some((d) => d.code === 'W414') &&
            !draftTestD.some((d) => d.code === 'E401' || d.code === 'E506')
          );
        },
        true,
      );
    }

    case 'map_comprehension_bulk_update': {
      const spec = `canon 0.8
area access
state { roles: Map<(String, String), String> = map_of([]) }
invariant valid_roles because "OK." { count(map_of([k -> "viewer" for k in keys(state.roles) where k.0 != ""])) >= 0 }
action seed_pair(acc: String, vault: String, role: String) because "Seed." { state.roles := map_of([(acc, vault) -> role]) }
action upgrade_vault_roles(vault: String) because "Bulk update." {
  state.roles := map_of([k -> if k.1 == vault then "admin" else unwrap_or(get(state.roles, k), "viewer") for k in keys(state.roles) where k.0 != ""])
}
example "bulk" because "Verifies." {
  step seed_pair("a1", "v1", "viewer")
  step upgrade_vault_roles("v1")
  expect get(state.roles, ("a1", "v1")) == some("admin")
}
`;
      const formatted = format(parse(spec, 'specs/access.canon').ast!);
      return withTempWorkspace(
        'ledger-5',
        {
          'canon.toml': '[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n[verification]\nfc_runs = 10\nfc_max_steps = 4\n',
          'specs/access.canon': formatted,
        },
        (dir) => {
          const chk = runCanonCli(['check', '--json'], { cwd: dir });
          const gen = runCanonCli(['codegen', '--out-dir', '.canon-gen'], { cwd: dir });
          const genPath = join(dir, '.canon-gen/access.oracle.gen.ts');
          const tst = runCanonCli(['test', '--json'], { cwd: dir });
          return (
            formatted.includes('map_of([k -> if k.1 == vault') &&
            chk.status === 0 &&
            runnerJsonDiags(chk.stdout).length === 0 &&
            gen.status === 0 &&
            !readFileSync(genPath, 'utf8').includes('as unknown as') &&
            runStrictTscCheck([genPath], dir) === '' &&
            tst.status === 0 &&
            runnerJsonDiags(tst.stdout).length === 0
          );
        },
        true,
      );
    }

    case 'deterministic_seed_default_and_override': {
      const makeCfg = (extra = '') =>
        `[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n[verification]\nfc_runs = 12\nfc_max_steps = 5\n${extra}`;
      const spec = `canon 0.8
area counter
  binds adapter counter_live = "../src/counter.ts"::counterAdapter
type SmallDelta = Int where self >= 1 and self <= 50
state { count: Int = 0 }
invariant nonneg because "Nonneg." { state.count >= 0 }
action add(delta: SmallDelta) -> Int because "Adds." {
  let nxt = state.count + delta
  state.count := nxt
  return nxt
}
action sub(delta: SmallDelta) -> Int because "Subs." {
  let nxt = if state.count >= delta then state.count - delta else state.count
  state.count := nxt
  return nxt
}
example "ex" because "Seeded." {
  step a = add(10)
  step b = sub(4)
  expect a == 10 and b == 6 and state.count == 6
}
`;
      return withTempWorkspace(
        'ledger-6',
        { 'canon.toml': makeCfg(), 'specs/counter.canon': spec, 'src/counter.ts': '// placeholder\n' },
        (dir) => {
          const traceFile = join(dir, 'trace.log');
          writeFileSync(
            join(dir, 'src/counter.ts'),
            `import { appendFileSync } from 'node:fs';
const TRACE_FILE = ${JSON.stringify(traceFile)};
export const counterAdapter = {
  name: 'counter_live',
  async init() { appendFileSync(TRACE_FILE, 'init\\n', 'utf8'); return { count: 0n }; },
  async step(drv: { count: bigint }, call: { action: string; args: { delta: bigint } }) {
    appendFileSync(TRACE_FILE, call.action + ':' + String(call.args.delta) + '\\n', 'utf8');
    if (call.action === 'add') drv.count += call.args.delta;
    else if (call.action === 'sub' && drv.count >= call.args.delta) drv.count -= call.args.delta;
    return { action: call.action, result: drv.count };
  },
  async project(drv: { count: bigint }) { return { entities: {}, state: { count: drv.count } }; },
  async teardown() {},
};
`,
            'utf8',
          );
          const readTrace = (args: string[]) => {
            if (existsSync(traceFile)) unlinkSync(traceFile);
            const r = runCanonCli(args, { cwd: dir });
            if (r.status !== 0 || runnerJsonDiags(r.stdout).length !== 0) return null;
            return readFileSync(traceFile, 'utf8');
          };
          const badSeed = runCanonCli(['test', '--seed', 'not_an_int'], { cwd: dir });
          const d1 = readTrace(['test', '--json']);
          const d2 = readTrace(['test', '--json']);
          const s1 = readTrace(['test', '--seed', '999', '--json']);
          const s2 = readTrace(['test', '--seed', '999', '--json']);
          writeFileSync(join(dir, 'canon.toml'), makeCfg('fc_seed = 999\n'), 'utf8');
          const c999 = readTrace(['test', '--json']);
          return (
            badSeed.status === 2 &&
            d1 !== null &&
            d1.length > 20 &&
            d1 === d2 &&
            s1 !== null &&
            s1 === s2 &&
            s1 !== d1 &&
            c999 === s1
          );
        },
        true,
      );
    }

    case 'twin_adapter_match_and_divergent_e506': {
      const vaultSpec = `canon 0.8
area twin_vault
  binds adapter mem_a = "./adapters.ts"::memAdapter
  binds adapter db_a = "./adapters.ts"::dbAdapter
  binds adapter bad_db = "./adapters.ts"::badDbAdapter
entity Vault bound 3 { var bal: Int }
state { total: Int = 0 }
action open_vault() -> Vault because "Opens." {
  let v = create Vault { bal: 0 }
  return v
}
action deposit(v: Vault, amt: Int) -> Int ! String because "Deposits." {
  refuse when amt <= 0 => "non_positive"
  v.bal := v.bal + amt
  state.total := state.total + amt
  return next(v.bal)
}
env action force_wipe() -> Unit because "Env." { state.total := 0 }
query peek_bal(v: Vault) -> Int because "Reads." { return v.bal }
`;
      const adaptersTs = `function mkAdapter(name: string, opts: { supportsEnv?: boolean; divergeOnSecondDeposit?: boolean } = {}) {
  return {
    name,
    supportsEnvActions: Boolean(opts.supportsEnv),
    teardowns: 0,
    async init() { return { seq: 0, map: new Map(), total: 0n }; },
    async step(drv: any, call: any, handles: any) {
      if (call.action === 'open_vault') { const rid = 'id-' + (++drv.seq); drv.map.set(rid, 0n); return { action: 'open_vault', result: handles.created('Vault', rid) }; }
      if (call.action === 'deposit') {
        const rid = handles.toReal(call.args.v); const amt = call.args.amt;
        if (amt <= 0n) return { action: 'deposit', result: { ok: false, value: 'non_positive' } };
        const nextBal = (drv.map.get(rid) ?? 0n) + amt; drv.map.set(rid, nextBal); drv.total += amt;
        if (opts.divergeOnSecondDeposit && drv.total > 0n) drv.total += 1n;
        return { action: 'deposit', result: { ok: true, value: nextBal } };
      }
      if (call.action === 'force_wipe') { if (!opts.supportsEnv) throw new Error('unexpected env'); drv.total = 0n; return { action: 'force_wipe', result: undefined }; }
      throw new Error('Unknown ' + call.action);
    },
    async query(drv: any, call: any, handles: any) { return { query: 'peek_bal', result: drv.map.get(handles.toReal(call.args.v)) ?? 0n }; },
    async project(drv: any, handles: any) {
      const Vault = new Map(); for (const [rid, bal] of drv.map.entries()) Vault.set(handles.toSpec('Vault', rid), { bal });
      return { entities: { Vault }, state: { total: drv.total } };
    },
    async teardown() { this.teardowns++; },
  };
}
export const memAdapter = mkAdapter('mem_a', { supportsEnv: true });
export const dbAdapter = mkAdapter('db_a', { supportsEnv: false });
export const badDbAdapter = mkAdapter('bad_db', { divergeOnSecondDeposit: true });
`;
      return withTempWorkspace(
        'twin-7c',
        { 'twin_vault.canon': vaultSpec, 'adapters.ts': adaptersTs },
        (dir) =>
          runAsyncProbe<{ ok: boolean }>(
            dir,
            `import { parse, checkProgram, DEFAULT_CANON_CONFIG } from ${coreImport};
import { loadAreaBoundAdapters, writeAndLoadAreaOracle } from ${loaderImport};
import { resolveTsTargetConfig } from ${pluginImport};
import { runTwinAdapterTests } from ${twinImport};
const spec = ${JSON.stringify(vaultSpec)};
const chk = checkProgram([{ file: 'twin_vault.canon', ast: parse(spec, 'twin_vault.canon', { checkFileName: false }).ast! }]);
const area = chk.program.areaOrder[0]!;
const cfg = { ...DEFAULT_CANON_CONFIG, verification: { ...DEFAULT_CANON_CONFIG.verification, fc_runs: 8, fc_max_steps: 5 } };
const loaded = await loadAreaBoundAdapters(area, ${JSON.stringify(dir)}, resolveTsTargetConfig(cfg).tsconfig);
const { oracle, oraclePath } = await writeAndLoadAreaOracle(area, chk.program, ${JSON.stringify(join(dir, 'gen'))});
const ctx = { area, program: chk.program, config: cfg, workspaceRoot: ${JSON.stringify(dir)}, oracle, oraclePath, boundAdapters: loaded.adapters };
const mem = loaded.adapters.find((b) => b.specName === 'mem_a')!;
const db = loaded.adapters.find((b) => b.specName === 'db_a')!;
const bad = loaded.adapters.find((b) => b.specName === 'bad_db')!;
const okRes = await runTwinAdapterTests(ctx, mem, db);
const failRes = await runTwinAdapterTests({ ...ctx, cliRuns: 24 }, mem, bad);
const ok =
  okRes.crashes.length === 0 && okRes.diagnostics.length === 0 && okRes.testsRun > 0 &&
  failRes.crashes.length === 0 && failRes.diagnostics.length >= 1 && failRes.diagnostics[0]!.code === 'E506' &&
  failRes.diagnostics[0]!.message.includes('bad_db') &&
  (mem.adapter as any).teardowns > 0 && (bad.adapter as any).teardowns > 0;
console.log(JSON.stringify({ ok }));`,
          ).ok,
        true,
      );
    }

    default:
      return undefined;
  }
}
