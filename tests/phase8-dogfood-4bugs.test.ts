import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '..');
const BIN = join(ROOT, 'src/cli/bin.ts');

function runCli(cwd: string, args: string[]) {
  return spawnSync('bun', [BIN, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1' },
  });
}

function makeWs(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'canon-p8-4bugs-'));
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

describe('Phase 8 — Dogfood 4 Laros SpecAdapter & CLI fixes', () => {
  test('1a-b. 12-action 5-step chain reaches conditional [reachable] laws (0 W406) on unbound oracle & catches E506 on SpecAdapter', () => {
    const body = `
type SmallCost = Int where self >= 1 and self <= 20
entity Tenant bound 2 { var tag: Int }
entity Vault bound 2 { static tenant: Tenant var budget: Int var spent: Int var killed: Bool }
entity Batch bound 2 { static vault: Vault var seq: Int var closed: Bool }
entity LogRow bound 4 { static batch: Batch static amount: Int }
state {
  killed_attempts: Int = 0
  budget_refusals: Int = 0
  log_count: Int = 0
}
action noop_ping() because "Distractor 1." { state.killed_attempts := state.killed_attempts }
action open_tenant() -> Tenant because "Step 1." { let t = create Tenant { tag: 0 } return t }
action tag_tenant(t: Tenant, n: SmallCost) because "Distractor 2." { t.tag := n }
action add_vault(t: Tenant) -> Vault because "Step 2." { let v = create Vault { tenant: t, budget: 10, spent: 0, killed: false } return v }
action set_budget(v: Vault, cap: SmallCost) because "Adjusts budget." { v.budget := cap }
action activate_kill(v: Vault) because "Turns kill switch on." { v.killed := true }
action clear_kill(v: Vault) because "Turns kill switch off." { v.killed := false }
action touch_vault(v: Vault, n: SmallCost) because "Distractor 3." { v.budget := n + 1 }
action start_batch(v: Vault) -> Batch because "Step 3." { let b = create Batch { vault: v, seq: 1, closed: false } return b }
action bump_batch(b: Batch) because "Distractor 4." { b.seq := b.seq + 1 }
action record_log(b: Batch, cost: SmallCost) -> LogRow
  because "Step 5b: writes a LogRow when active and within budget."
{
  requires not b.closed and not b.vault.killed and b.vault.spent + cost <= b.vault.budget
  let v = b.vault
  let row = create LogRow { batch: b, amount: cost }
  v.spent := v.spent + cost
  state.log_count := state.log_count + 1
  return row
}
action judge_and_reserve(b: Batch, cost: SmallCost) -> Bool
  because "Step 4-5: blocks on kill switch or budget refusal without creating LogRow."
{
  requires not b.closed
  let v = b.vault
  let allowed = not v.killed and v.spent + cost <= v.budget
  if v.killed {
    state.killed_attempts := state.killed_attempts + 1
  } else {
    if v.spent + cost > v.budget {
      state.budget_refusals := state.budget_refusals + 1
    } else {
      v.spent := v.spent + cost
      state.log_count := state.log_count + 1
    }
  }
  return allowed
}
law killed_send_writes_no_log_rows [reachable]
  because "Killed sends never write LogRow entities."
{
  for any step:
    next(state.killed_attempts) > state.killed_attempts implies next(state.log_count) == state.log_count and next(size(instances(LogRow))) == size(instances(LogRow))
}
law budget_refusal_writes_no_log_rows [reachable]
  because "Budget-refused sends never write LogRow entities."
{
  for any step:
    next(state.budget_refusals) > state.budget_refusals implies next(state.log_count) == state.log_count and next(size(instances(LogRow))) == size(instances(LogRow))
}
`;
    const makeAdapterSrc = (buggyKill: boolean) => `
export const liveEgress = {
  name: 'live_egress',
  async init() {
    return { seq: 0, tenants: new Set(), vaults: new Map(), batches: new Map(), rows: 0 };
  },
  async step(d: any, call: { action: string; args: any }, h: any) {
    const a = call.args;
    switch (call.action) {
      case 'noop_ping':
      case 'tag_tenant':
      case 'touch_vault':
      case 'bump_batch':
        return { action: call.action, result: undefined };
      case 'record_log': {
        const v = d.vaults.get(d.batches.get(a.b).v);
        v.spent += a.cost;
        return { action: 'record_log', result: h.created('LogRow', 'l-' + (++d.seq)) };
      }
      case 'open_tenant': {
        const id = 't-' + (++d.seq); d.tenants.add(id);
        return { action: 'open_tenant', result: h.created('Tenant', id) };
      }
      case 'add_vault': {
        const handle = h.created('Vault', 'v-' + (++d.seq));
        d.vaults.set(handle, { budget: 10n, spent: 0n, killed: false });
        return { action: 'add_vault', result: handle };
      }
      case 'set_budget': d.vaults.get(a.v).budget = a.cap; return { action: 'set_budget', result: undefined };
      case 'activate_kill': d.vaults.get(a.v).killed = true; return { action: 'activate_kill', result: undefined };
      case 'clear_kill': d.vaults.get(a.v).killed = false; return { action: 'clear_kill', result: undefined };
      case 'start_batch': {
        const handle = h.created('Batch', 'b-' + (++d.seq));
        d.batches.set(handle, { v: a.v, closed: false });
        return { action: 'start_batch', result: handle };
      }
      case 'judge_and_reserve': {
        const v = d.vaults.get(d.batches.get(a.b).v);
        if (v.killed) return { action: 'judge_and_reserve', result: ${buggyKill ? 'true' : 'false'} };
        const canReserve = v.spent + a.cost <= v.budget;
        if (canReserve) v.spent += a.cost;
        return { action: 'judge_and_reserve', result: canReserve };
      }
    }
    throw new Error('Unhandled ' + call.action);
  },
  async teardown() {},
};
`;
    const cfg = '[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n[verification]\nfc_runs = 25\nfc_max_steps = 12\n';

    const dir = makeWs({
      'canon.toml': cfg,
      'specs/egress.canon': `canon 0.8\narea egress\n${body}`,
      'src/adapter.ts': makeAdapterSrc(false),
    });
    try {
      // 1a. Unbound oracle (0 adapters, 0 examples) reaches both 5-step conditional laws with 0 W406
      const unbound = runCli(dir, ['test', '--runs', '40', '--json']);
      expect(JSON.parse(unbound.stdout)).toEqual([]);
      expect(unbound.status).toBe(0);

      // 1b. Bound SpecAdapter catches injected deep-chain E506 bug, and passes with 0 W406 once fixed
      writeFileSync(
        join(dir, 'specs/egress.canon'),
        `canon 0.8\narea egress\n  binds adapter live_egress = "../src/adapter.ts"::liveEgress\n${body}`,
        'utf8',
      );
      writeFileSync(join(dir, 'src/adapter.ts'), makeAdapterSrc(true), 'utf8');
      const buggy = runCli(dir, ['test', '--adapter', 'live_egress', '--runs', '40', '--json']);
      expect(buggy.status).toBe(1);
      const buggyDiags = JSON.parse(buggy.stdout) as { code: string; message: string }[];
      expect(buggyDiags.some((d) => d.code === 'E506' && d.message.includes('judge_and_reserve'))).toBe(true);
      expect(buggyDiags.some((d) => d.code === 'E506' && d.message.includes('judge_and_reserve'))).toBe(true);
      expect(buggy.status).toBe(1);

      writeFileSync(join(dir, 'src/adapter.ts'), makeAdapterSrc(false), 'utf8');
      const fixed = runCli(dir, ['test', '--adapter', 'live_egress', '--runs', '40', '--json']);
      expect(JSON.parse(fixed.stdout)).toEqual([]);
      expect(fixed.status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('1c. Example trace prefix seeding seeds adapter runs across deep narrow-guard states', () => {
    const dir = makeWs({
      'canon.toml': '[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n[verification]\nfc_runs = 12\nfc_max_steps = 3\n',
      'specs/deep_seed.canon': `canon 0.8

area deep_seed
  binds adapter ad = "../src/ad.ts"::ad

state {
  stage: Int = 0
  secret_hit: Bool = false
}

type StageNum = Int where self >= 1 and self <= 6

action step_to(target: StageNum)
  because "Advances stage if target == stage + 1."
{
  requires target == state.stage + 1
  state.stage := target
  if target == 5 { state.secret_hit := true }
}

law reaches_stage_5 [reachable]
  because "Seeded from example prefix so stage 5 hits even with max_steps = 3."
{
  for any step:
    next(state.secret_hit) and not state.secret_hit implies next(state.stage) == 5
}

example "reach stage 4 via exact chain"
  because "Primes stage=4 for fuzz runs."
{
  step step_to(1)
  step step_to(2)
  step step_to(3)
  step step_to(4)
  expect state.stage == 4
}
`,
      'src/ad.ts': `export const ad = {
  name: 'ad',
  async init() { return { stage: 0n }; },
  async step(d: { stage: bigint }, c: { action: string; args: { target: bigint } }) {
    d.stage = c.args.target;
    return { action: 'step_to', result: undefined };
  },
  async teardown() {},
};`,
    });
    try {
      const res = runCli(dir, ['test', '--adapter', 'ad', '--runs', '12', '--json']);
      expect(JSON.parse(res.stdout)).toEqual([]);
      expect(res.status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('2-4. Single-file transitive deps, --area, --adapter scoping (--all), and auto-bound reads handles (E509 only on local)', () => {
    const dir = makeWs({
      'canon.toml': '[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n[verification]\nfc_runs = 8\nfc_max_steps = 4\n',
      'specs/models.canon': `canon 0.8
area models
enum Tier = free | pro
`,
      'specs/tenancy.canon': `canon 0.8
area tenancy
use models::Tier
entity Account bound 2 { static label: String }
entity Tenant bound 2 { static account: Account static tier: Tier }
entity Vault bound 2 { static tenant: Tenant var active: Bool }
action mk_all(tier: Tier) -> Vault because "Creates Account, Tenant, and Vault." {
  let a = create Account { label: "acc" }
  let t = create Tenant { account: a, tier: tier }
  let v = create Vault { tenant: t, active: true }
  return v
}
example "seed imported Account, Tenant, and Vault" because "Seeds reads tenancy." {
  step ok_v = mk_all(pro)
  expect ok_v.active
}
`,
      'specs/egress.canon': `canon 0.8
area egress
  reads tenancy
  binds adapter live_egress = "../src/egress.ts"::liveEgress
use models::Tier
use tenancy::{ Account, Tenant, Vault }
entity Delivery bound 2 { static vault: Vault var tier: Tier }
state { count: Int = 0 }
action send_one(v: Vault, t: Tier) -> Delivery because "Uses Vault and Tier while leaving Account and Tenant untouched." {
  let d = create Delivery { vault: v, tier: t }
  state.count := state.count + 1
  return d
}
law delivery_count_matches [any] because "Forces hydrate/project check across live states." {
  size(instances(Delivery)) >= 0
}
example "send with pro tier" because "Covers action." {
  given a = create Account { label: "x" }
  given tn = create Tenant { account: a, tier: pro }
  given v = create Vault { tenant: tn, active: true }
  step d = send_one(v, pro)
  expect d.tier == pro
}
`,
      'specs/security_privacy.canon': `canon 0.8
area security_privacy
state { ok: Bool = true }
law intentional_fail_to_verify_scope [reachable] because "Fails if security_privacy executes." {
  false
}
`,
      'src/egress.ts': `export const liveEgress = {
  name: 'live_egress',
  // Notice: init and hydrate ONLY bind local Delivery and NEVER bind imported Account/Tenant/Vault!
  async init() { return { seq: 0, count: 0n, rows: new Map<string, { vault: string; tier: string }>() }; },
  async hydrate(s: any, handles: any) {
    const rows = new Map<string, { vault: string; tier: string }>();
    for (const [h, row] of s.entities.Delivery.entries()) {
      const rid = 'real-' + h;
      handles.bind(h, rid);
      rows.set(rid, { vault: row.vault, tier: row.tier });
    }
    return { seq: rows.size, count: s.state.count, rows };
  },
  async step(d: any, c: { action: string; args: { v: string; t: string } }, h: any) {
    const rid = 'del-' + (++d.seq);
    d.rows.set(rid, { vault: c.args.v, tier: c.args.t });
    d.count += 1n;
    const handle = h.created('Delivery', rid);
    return { action: 'send_one', result: handle };
  },
  async project(d: any, h: any) {
    const Delivery = new Map<string, { vault: string; tier: string }>();
    for (const [rid, row] of d.rows.entries()) {
      const sh = h.toSpec('Delivery', rid);
      if (sh) Delivery.set(sh, row);
    }
    return { entities: { Delivery }, state: { count: d.count } };
  },
  async teardown() {},
};`,
    });
    try {
      // Bug 2: single-file canon test & check resolve transitive tenancy -> models without E201
      const singleTest = runCli(dir, ['test', 'specs/egress.canon', '--draft', '--adapter', 'live_egress', '--concurrency', '--json']);
      expect(JSON.parse(singleTest.stdout)).toEqual([]);
      expect(singleTest.status).toBe(0);

      const singleCheck = runCli(dir, ['check', 'specs/egress.canon', '--draft', '--json']);
      expect(singleCheck.status).toBe(0);
      expect(JSON.parse(singleCheck.stdout)).toEqual([]);

      // --area egress succeeds & skips failing security_privacy; --area nope exits 2
      const byArea = runCli(dir, ['test', '--area', 'egress', '--draft', '--concurrency', '--json']);
      expect(byArea.status).toBe(0);
      expect(JSON.parse(byArea.stdout)).toEqual([]);
      expect(runCli(dir, ['test', '--area', 'does_not_exist']).status).toBe(2);

      // Bug 3: --adapter live_egress skips failing security_privacy; --adapter live_egress --all runs it and exits 1
      const adOnly = runCli(dir, ['test', '--draft', '--adapter', 'live_egress', '--json']);
      expect(adOnly.status).toBe(0);
      expect(JSON.parse(adOnly.stdout)).toEqual([]);

      const adAll = runCli(dir, ['test', '--draft', '--adapter', 'live_egress', '--all', '--json']);
      expect(adAll.status).toBe(1);
      expect((JSON.parse(adAll.stdout) as { code: string; area?: string }[]).some((d) => d.code === 'E506' && d.area === 'security_privacy')).toBe(true);

      // Bug 4 negative check: omitting handles.bind for a LOCAL hydrated entity still raises E509
      writeFileSync(
        join(dir, 'src/egress.ts'),
        `export const liveEgress = {
  name: 'live_egress',
  async init() { return { seq: 0, count: 0n, rows: new Map<string, { vault: string; tier: string }>() }; },
  async hydrate(s: any) { return { seq: 0, count: s.state.count, rows: new Map<string, { vault: string; tier: string }>() }; },
  async step(d: any, c: { action: string; args: { v: string; t: string } }, h: any) {
    const rid = 'del-' + (++d.seq);
    d.rows.set(rid, { vault: c.args.v, tier: c.args.t });
    d.count += 1n;
    return { action: 'send_one', result: h.created('Delivery', rid) };
  },
  async project(d: any, h: any) {
    const Delivery = new Map<string, { vault: string; tier: string }>();
    for (const [rid, row] of d.rows.entries()) {
      const sh = h.toSpec('Delivery', rid);
      if (sh) Delivery.set(sh, row);
    }
    return { entities: { Delivery }, state: { count: d.count } };
  },
  async teardown() {},
};`,
        'utf8',
      );
      const localMissing = runCli(dir, ['test', 'specs/egress.canon', '--adapter', 'live_egress', '--concurrency', '--runs', '10', '--json']);
      expect(localMissing.status).toBe(1);
      expect((JSON.parse(localMissing.stdout) as { code: string }[]).some((d) => d.code === 'E509')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
