import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, test } from 'bun:test';
import {
  checkProgram,
  DEFAULT_CANON_CONFIG,
  parse,
  type CanonConfig,
} from '../src/core/index.ts';
import {
  canonValueToWire,
  wireToCanonValue,
} from '../src/targets/ts/codec-marshal.ts';
import { runConcurrencyTests } from '../src/targets/ts/concurrency-runner.ts';
import { runAreaLawTests } from '../src/targets/ts/law-runners.ts';
import { loadAreaBoundAdapters, writeAndLoadAreaOracle } from '../src/targets/ts/oracle-loader.ts';
import { resolveTsTargetConfig } from '../src/targets/ts/plugin.ts';
import type { AreaRunnerContext } from '../src/targets/ts/runner-types.ts';
import { runTwinAdapterTests } from '../src/targets/ts/twin-runner.ts';

const WORK_DIRS: string[] = [];

function makeTempWorkspace(files: Readonly<Record<string, string>>): string {
  const dir = mkdtempSync(join(tmpdir(), 'canon-p7-runner-'));
  WORK_DIRS.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    const parent = abs.slice(0, abs.lastIndexOf('/'));
    if (parent !== dir) {
      mkdirSync(parent, { recursive: true });
    }
    writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

async function setupAreaCtx(
  dir: string,
  canonFile: string,
  source: string,
  configOverride?: Partial<CanonConfig>,
  cliRuns?: number,
): Promise<AreaRunnerContext> {
  const parsed = parse(source, canonFile, { checkFileName: false });
  expect(parsed.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
  const checked = checkProgram([{ file: canonFile, ast: parsed.ast! }]);
  const area = checked.program.areaOrder[0]!;
  const config: CanonConfig = { ...DEFAULT_CANON_CONFIG, ...configOverride };
  const loaded = await loadAreaBoundAdapters(area, dir, resolveTsTargetConfig(config).tsconfig);
  expect(loaded.diagnostics).toEqual([]);
  const { oracle, oraclePath } = await writeAndLoadAreaOracle(area, checked.program, join(dir, 'gen'));
  return {
    area,
    program: checked.program,
    config,
    workspaceRoot: dir,
    oracle,
    oraclePath,
    ...(cliRuns !== undefined ? { cliRuns } : {}),
    boundAdapters: loaded.adapters,
  };
}

describe('Unit 7C — Twin-Adapter Differential Runner', () => {
  const vaultSpec = `canon 0.6
area twin_vault
  binds adapter mem_a = "./adapters.ts"::memAdapter
  binds adapter db_a = "./adapters.ts"::dbAdapter
  binds adapter bad_db = "./adapters.ts"::badDbAdapter
  binds adapter env_a = "./adapters.ts"::envAdapter

entity Vault bound 3 {
  var bal: Int
}

state {
  total: Int = 0,
}

action open_vault() -> Vault
  because "Opens a zero-balance vault."
{
  let v = create Vault { bal: 0 }
  return v
}

action deposit(v: Vault, amt: Int) -> Int ! String
  because "Deposits positive funds into vault."
{
  refuse when amt <= 0 => "non_positive"
  v.bal := v.bal + amt
  state.total := state.total + amt
  return next(v.bal)
}

env action force_wipe() -> Unit
  because "Admin env action only supported by envAdapter."
{
  state.total := 0
}

query peek_bal(v: Vault) -> Int
  because "Reads current vault balance."
{
  return v.bal
}
`;

  const adaptersTs = `
function mkAdapter(name, opts = {}) {
  return {
    name,
    supportsEnvActions: Boolean(opts.supportsEnv),
    teardowns: 0,
    async init() { return { seq: 0, map: new Map(), total: 0n, wiped: false }; },
    async step(drv, call, handles) {
      if (call.action === 'open_vault') {
        const rid = 'id-' + (++drv.seq);
        drv.map.set(rid, 0n);
        return { action: 'open_vault', result: handles.created('Vault', rid) };
      }
      if (call.action === 'deposit') {
        const rid = handles.toReal(call.args.v);
        const amt = call.args.amt;
        if (amt <= 0n) return { action: 'deposit', result: { ok: false, value: 'non_positive' } };
        const cur = drv.map.get(rid) ?? 0n;
        const nextBal = cur + amt;
        drv.map.set(rid, nextBal);
        drv.total += amt;
        if (opts.divergeOnSecondDeposit && drv.total > 0n) {
          drv.total += 1n;
        }
        return { action: 'deposit', result: { ok: true, value: nextBal } };
      }
      if (call.action === 'force_wipe') {
        if (!opts.supportsEnv) throw new Error('Should not call env action when right lacks support');
        drv.total = 0n;
        return { action: 'force_wipe', result: undefined };
      }
      throw new Error('Unknown action ' + call.action);
    },
    async query(drv, call, handles) {
      if (call.query === 'peek_bal') {
        const rid = handles.toReal(call.args.v);
        return { query: 'peek_bal', result: drv.map.get(rid) ?? 0n };
      }
      throw new Error('Unknown query ' + call.query);
    },
    async project(drv, handles) {
      const Vault = new Map();
      for (const [rid, bal] of drv.map.entries()) {
        Vault.set(handles.toSpec('Vault', rid), { bal });
      }
      return { entities: { Vault }, state: { total: drv.total } };
    },
    async teardown() { this.teardowns++; },
  };
}
export const memAdapter = mkAdapter('mem_a', { supportsEnv: true });
export const dbAdapter = mkAdapter('db_a', { supportsEnv: false });
export const badDbAdapter = mkAdapter('bad_db', { divergeOnSecondDeposit: true });
export const envAdapter = mkAdapter('env_a', { supportsEnv: true });
`;

  test('matching twin adapters pass (including query probes & asymmetric supportsEnvActions filter) and divergent twin fails with shrunk E506', async () => {
    const dir = makeTempWorkspace({
      'twin_vault.canon': vaultSpec,
      'adapters.ts': adaptersTs,
    });
    const ctx = await setupAreaCtx(dir, 'twin_vault.canon', vaultSpec, {
      verification: {
        ...DEFAULT_CANON_CONFIG.verification,
        fc_runs: 8,
        fc_max_steps: 5,
      },
    });
    const mem = ctx.boundAdapters.find((b) => b.specName === 'mem_a')!;
    const db = ctx.boundAdapters.find((b) => b.specName === 'db_a')!;
    const bad = ctx.boundAdapters.find((b) => b.specName === 'bad_db')!;

    const okSummary = await runTwinAdapterTests(ctx, mem, db);
    expect(okSummary.crashes).toEqual([]);
    expect(okSummary.diagnostics).toEqual([]);
    expect(okSummary.testsRun).toBeGreaterThan(0);

    const failSummary = await runTwinAdapterTests({ ...ctx, cliRuns: 24 }, mem, bad);
    expect(failSummary.crashes).toEqual([]);
    expect(failSummary.diagnostics.length).toBeGreaterThanOrEqual(1);
    expect(failSummary.diagnostics[0]!.code).toBe('E506');
    expect(failSummary.diagnostics[0]!.message).toContain('bad_db');
    expect((mem.adapter as unknown as { readonly teardowns: number }).teardowns).toBeGreaterThan(0);
    expect((bad.adapter as unknown as { readonly teardowns: number }).teardowns).toBeGreaterThan(0);
  });
});

describe('Unit 7D — CodecOptions Marshaling, Runtime Schema Validation, [pure] & [any] Hyperproperties', () => {
  test('canonValueToWire and wireToCanonValue handle field_case camel, fields override, option undefined, int number, wire bytes, and variants', () => {
    const src = `canon 0.6
area codec_unit
enum Mode = fast | slow
record Payload {
  user_id: Int,
  opt_note: String?,
  stamp: Timestamp,
}
type Msg = ping(Int) | pong
`;
    const parsed = parse(src, 'codec_unit.canon', { checkFileName: false });
    const chk = checkProgram([{ file: 'codec_unit.canon', ast: parsed.ast! }]);
    const area = chk.program.areas.get('codec_unit')!;
    const payloadType = area.types.get('Payload')!.semType;
    const msgType = area.types.get('Msg')!.semType;

    const opts = {
      field_case: 'camel' as const,
      fields: { opt_note: 'noteText' },
      option: 'undefined' as const,
      int: 'number' as const,
      wire: 'bytes' as const,
      variants: {
        ping: { tag_field: 'type', tag: 'PING', fields: ['seq'] },
        pong: { tag_field: 'type', tag: 'PONG' },
      },
    };
    const canonRec = {
      kind: 'record' as const,
      typeName: 'Payload',
      fields: [
        { name: 'user_id', value: { kind: 'int' as const, value: 42n } },
        { name: 'opt_note', value: { kind: 'option' as const, value: null } },
        { name: 'stamp', value: { kind: 'timestamp' as const, ticks: 9001n } },
      ],
    };
    const wireRec = canonValueToWire(canonRec, payloadType, opts, area, chk.program) as Record<string, unknown>;
    expect(wireRec.userId).toBe(42);
    expect(Object.prototype.hasOwnProperty.call(wireRec, 'noteText')).toBe(true);
    expect(wireRec.noteText).toBeUndefined();
    expect(wireRec.stamp).toBeInstanceOf(Uint8Array);
    expect(wireToCanonValue(wireRec, payloadType, opts, area, chk.program)).toEqual(canonRec);

    const canonPing = {
      kind: 'union' as const,
      typeName: 'Msg',
      variant: 'ping',
      ordinal: 0,
      args: [{ kind: 'int' as const, value: 7n }],
    };
    const wirePing = canonValueToWire(canonPing, msgType, opts, area, chk.program) as Record<string, unknown>;
    expect(wirePing).toEqual({ type: 'PING', seq: 7 });
    expect(wireToCanonValue(wirePing, msgType, opts, area, chk.program)).toEqual(canonPing);
  });

  test('runAreaLawTests validates safeParse & Standard schemas (E501/E502), evaluates [pure] binds fn + W406, and checks [any] adapter hyperproperties (E506/E510)', async () => {
    const spec = `canon 0.6
area pure_any_area
  codec with { field_case: "camel", option: "undefined", int: "number" }
  binds schema Entry = "./bindings.ts"::entryZodSchema
  binds schema StdItem = "./bindings.ts"::itemStdSchema
  binds fn scale_score(x: Int) -> Int = "./bindings.ts"::scaleScore
  binds adapter good_ad = "./bindings.ts"::goodAdapter
  binds adapter stub_ad = "./bindings.ts"::stubAdapter

record Entry {
  user_score: Int,
  note: String?,
}

record StdItem {
  code_val: Int,
}

state {
  count: Int = 0,
}

action bump(delta: Int) -> Int
  because "Increments counter by non-negative delta."
{
  requires delta >= 0
  state.count := state.count + delta
  return state.count
}

law ext_pure_ok [pure]
  because "Bound scaleScore doubles positive inputs."
{
  for any x: Int:
    x > 0 implies scale_score(x) == x * 2
}

law vacuous_cond [pure]
  because "Should emit W406 when antecedent never hits."
{
  for any x: Bool:
    (x and not x) implies scale_score(1) == 2
}

law any_state_ok [any]
  because "Counter never decreases below zero."
{
  state.count >= 0
}

law mono_step_good [any on good_ad]
  because "Good adapter preserves monotonic counter on every step."
{
  for any step(d: Int) -> r:
    next(state.count) >= state.count
}

law stub_requires_hydrate [any on stub_ad]
  because "Explicit law targeting stub without hydrate should emit E510."
{
  state.count >= 0
}
`;

    const bindingsTs = `
export const entryZodSchema = {
  safeParse(value) {
    if (
      value &&
      typeof value === 'object' &&
      typeof value.userScore === 'number' &&
      Number.isInteger(value.userScore) &&
      (value.note === undefined || typeof value.note === 'string')
    ) {
      return { success: true, data: value };
    }
    return { success: false, error: { message: 'Expected { userScore: int, note?: string }' } };
  },
};

export const itemStdSchema = {
  '~standard': {
    version: 1,
    vendor: 'test',
    validate(value) {
      if (value && typeof value === 'object' && typeof value.codeVal === 'number') {
        return { value };
      }
      return { issues: [{ message: 'Expected { codeVal: number }' }] };
    },
  },
};

export function scaleScore(n) {
  return n * 2;
}

export const goodAdapter = {
  name: 'good_ad',
  async init() { return { count: 0n }; },
  async hydrate(s) { return { count: s.state.count }; },
  async project(d) { return { entities: {}, state: { count: d.count } }; },
  async step(d, call) {
    if (call.action === 'bump') {
      const pre = d.count;
      d.count += call.args.delta;
      return { action: 'bump', result: pre };
    }
    throw new Error('bad');
  },
};

export const stubAdapter = {
  name: 'stub_ad',
  async init() { return {}; },
  async step() { return 0n; },
};
`;

    const dir = makeTempWorkspace({
      'pure_any_area.canon': spec,
      'bindings.ts': bindingsTs,
    });
    const ctx = await setupAreaCtx(dir, 'pure_any_area.canon', spec, {}, 8);
    const summary = await runAreaLawTests(ctx);
    expect(summary.crashes).toEqual([]);
    expect(summary.diagnostics.some((d) => d.code === 'W406' && d.message.includes('vacuous_cond'))).toBe(true);
    expect(summary.diagnostics.some((d) => d.code === 'E510' && d.message.includes('stub_requires_hydrate'))).toBe(true);
    expect(summary.diagnostics.filter((d) => d.code === 'E501' || d.code === 'E502' || d.code === 'E506')).toEqual([]);

    // Now test E502 (bad Zod-like safeParse schema), E506 (failing binds_fn pure law + faulty [any] adapter), and E501 (missing module)
    const badBindings = bindingsTs
      .replace('typeof value.userScore === \'number\'', 'typeof value.wrongField === \'string\'')
      .replace('return n * 2;', 'return n + 1;')
      .replace('d.count += call.args.delta;', 'd.count -= call.args.delta;');
    const badDir = makeTempWorkspace({
      'pure_any_area.canon': spec,
      'bindings.ts': badBindings,
    });
    const ctxBad = await setupAreaCtx(badDir, 'pure_any_area.canon', spec, {}, 8);
    const badSummary = await runAreaLawTests(ctxBad);
    expect(badSummary.diagnostics.some((d) => d.code === 'E502')).toBe(true);
    expect(badSummary.diagnostics.some((d) => d.code === 'E506' && d.message.includes('ext_pure_ok'))).toBe(true);
    expect(badSummary.diagnostics.some((d) => d.code === 'E506' && d.message.includes('good_ad'))).toBe(true);

    const missingSpec = `canon 0.6
area missing_schema_area
  binds schema Item = "./missing.ts"::itemSchema
record Item { id: Int }
`;
    const missingDir = makeTempWorkspace({ 'missing_schema_area.canon': missingSpec });
    const ctxMiss = await setupAreaCtx(missingDir, 'missing_schema_area.canon', missingSpec, {}, 4);
    const missSummary = await runAreaLawTests(ctxMiss);
    expect(missSummary.diagnostics.some((d) => d.code === 'E501')).toBe(true);
  });
});

describe('Unit 7E — --concurrency 2-Way Linearizability Runner', () => {
  const bankSpec = `canon 0.6
area conc_bank
  binds adapter no_hyd = "./bank-adapters.ts"::noHydrateAdapter
  binds adapter safe_bank = "./bank-adapters.ts"::safeBankAdapter
  binds adapter racy_bank = "./bank-adapters.ts"::racyBankAdapter

entity Bucket bound 3 {
  var units: Int
}

type SmallInt = Int where self >= 1 and self <= 5

state {
  reserved: Int = 0,
}

action open_bucket() -> Bucket
  because "Creates a funded bucket."
{
  let b = create Bucket { units: 5 }
  return b
}

action reserve(b: Bucket, n: SmallInt) -> Bool
  because "Atomically reserves up to available bucket units."
{
  let can_take = b.units >= n
  if can_take {
    b.units := b.units - n
    state.reserved := state.reserved + n
  }
  return can_take
}
`;

  const bankAdaptersTs = `
export const noHydrateAdapter = {
  name: 'no_hyd',
  async init() { return {}; },
  async step() { return true; },
};

function makeBankAdapter(name, racy) {
  return {
    name,
    async init() { return { seq: 0, buckets: new Map(), reserved: 0n, lock: Promise.resolve() }; },
    async hydrate(s, handles) {
      const buckets = new Map();
      let maxSeq = 0;
      for (const [h, row] of s.entities.Bucket.entries()) {
        const rid = 'b-' + h;
        handles.bind(h, rid);
        buckets.set(rid, row.units);
        maxSeq++;
      }
      return { seq: maxSeq, buckets, reserved: s.state.reserved, lock: Promise.resolve() };
    },
    async project(drv, handles) {
      const Bucket = new Map();
      for (const [rid, units] of drv.buckets.entries()) {
        Bucket.set(handles.toSpec('Bucket', rid), { units });
      }
      return { entities: { Bucket }, state: { reserved: drv.reserved } };
    },
    async step(drv, call, handles) {
      const exec = async () => {
        if (call.action === 'open_bucket') {
          const rid = 'b-' + (++drv.seq) + '-' + Math.random().toString(36).slice(2, 6);
          drv.buckets.set(rid, 5n);
          return { action: 'open_bucket', result: handles.created('Bucket', rid) };
        }
        if (call.action === 'reserve') {
          const rid = handles.toReal(call.args.b);
          const n = call.args.n;
          const avail = drv.buckets.get(rid) ?? 0n;
          if (racy) await Promise.resolve();
          if (avail >= n) {
            drv.buckets.set(rid, avail - n);
            drv.reserved += n;
            return { action: 'reserve', result: true };
          }
          return { action: 'reserve', result: false };
        }
        throw new Error('Unknown ' + call.action);
      };
      if (racy) return exec();
      const next = drv.lock.then(exec, exec);
      drv.lock = next.then(() => undefined, () => undefined);
      return next;
    },
  };
}

export const safeBankAdapter = makeBankAdapter('safe_bank', false);
export const racyBankAdapter = makeBankAdapter('racy_bank', true);
`;

  test('enforces E510 when hydrate/project missing, passes mutexed adapter, and catches racy check-then-act with E506', async () => {
    const dir = makeTempWorkspace({
      'conc_bank.canon': bankSpec,
      'bank-adapters.ts': bankAdaptersTs,
    });
    const ctx = await setupAreaCtx(dir, 'conc_bank.canon', bankSpec, {
      verification: {
        ...DEFAULT_CANON_CONFIG.verification,
        fc_runs: 6,
        fc_max_steps: 3,
        adapters: {
          racy_bank: { fc_runs: 6, concurrency_trials: 4 },
          safe_bank: { fc_runs: 6, concurrency_trials: 3 },
        },
      },
    });
    const noHyd = ctx.boundAdapters.find((b) => b.specName === 'no_hyd')!;
    const safe = ctx.boundAdapters.find((b) => b.specName === 'safe_bank')!;
    const racy = ctx.boundAdapters.find((b) => b.specName === 'racy_bank')!;

    const missingRes = await runConcurrencyTests(ctx, noHyd);
    expect(missingRes.testsRun).toBe(0);
    expect(missingRes.diagnostics.some((d) => d.code === 'E510')).toBe(true);

    const safeRes = await runConcurrencyTests(ctx, safe);
    expect(safeRes.crashes).toEqual([]);
    expect(safeRes.diagnostics).toEqual([]);
    expect(safeRes.testsRun).toBeGreaterThan(0);

    const racyRes = await runConcurrencyTests(ctx, racy);
    expect(racyRes.crashes).toEqual([]);
    expect(racyRes.diagnostics.some((d) => d.code === 'E506')).toBe(true);

    const cliRoot = resolve(import.meta.dir, '..');
    const cliDir = makeTempWorkspace({
      'canon.toml': '[project]\nspecs_dir = "specs"\ngen_dir = "gen"\n\n[verification]\nfc_runs = 4\nfc_max_steps = 3\n',
      'specs/conc_bank.canon': bankSpec.replaceAll('./bank-adapters.ts', '../bank-adapters.ts'),
      'bank-adapters.ts': bankAdaptersTs,
    });
    const okCli = spawnSync(process.execPath, [join(cliRoot, 'src/cli/bin.ts'), 'test', '--adapter', 'safe_bank', '--concurrency', '--runs', '4', '--json'], { cwd: cliDir, encoding: 'utf8' });
    expect(okCli.status).toBe(0);
    const badCli = spawnSync(process.execPath, [join(cliRoot, 'src/cli/bin.ts'), 'test', '--adapter', 'racy_bank', '--concurrency', '--runs', '4', '--json'], { cwd: cliDir, encoding: 'utf8' });
    expect(badCli.status).toBe(1);
    expect(JSON.parse(badCli.stdout).some((d: { code: string }) => d.code === 'E506')).toBe(true);
  });
});

// Clean up temporary workspaces after tests complete
process.on('exit', () => {
  for (const d of WORK_DIRS) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});
