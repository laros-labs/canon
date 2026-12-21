import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from '../../src/core/index.ts';
import { format } from '../../src/core/formatter.ts';
import { runCanonCli, withTempWorkspace } from './probe-helpers.ts';
import { runnerJsonDiags } from './targets-runner-p1-binds.ts';

export function evalTsRunnerPart2(c: string): boolean | undefined {
  switch (c) {
    case 'contextual_keywords_roundtrip_and_cli': {
      const spec = `canon 0.8
area ctx_kw
  binds schema WireTag = "../src/wire.ts"::WireTagSchema
  binds schema WirePayload = "../src/wire.ts"::WirePayloadSchema with { int: "number" }
  binds fn inspect_payload(p: WirePayload, code: WireTag) -> Bool = "../src/wire.ts"::inspectPayload with { int: "number" }
enum WireTag = record | rec | diff | check | err | code | reads
record WirePayload { record: String rec: Int diff: Bool check: String err: String code: Int reads: Bool }
grid classify_tag(code: WireTag, reads: Bool) -> WireTag because "Grid." {
  | code   | reads | => err    |
  | record | true  | => record |
  | rec    | _     | => rec    |
  | diff   | _     | => diff   |
  | check  | _     | => check  |
  | err    | _     | => err            |
  | code   | _     | => WireTag::code  |
  | reads  | _     | => WireTag::reads |
  | record | false | => err            |
}
rule set_diff_and_param(diff: Set<WireTag>, rec: Set<WireTag>, record: WirePayload) -> Set<WireTag> because "Set diff." = if record.reads then diff diff rec else diff
check positive_code(code: Int) ! WireTag because "Check." { refuse when code < 0 => err }
action update_payload(record: Int) -> WireTag ! WireTag because "Action." {
  check positive_code(record)
  let r = classify_tag(err, true)
  return r
}
example "ctx" because "Verifies all." {
  let p = WirePayload { record: "a", rec: 1, diff: true, check: "ok", err: "none", code: 200, reads: true }
  let tag = classify_tag(code, false)
  let d = set_diff_and_param({err, code}, {code}, p)
  step ok(res) = update_payload(5)
  expect tag == code and d == {err} and res == err and p.record == "a" and inspect_payload(p, err)
}
law ext_ctx_params [pure] because "Pure law." {
  for any record: WirePayload, reads: WireTag: inspect_payload(record, reads) or not inspect_payload(record, reads)
}
`;
      const wireTs = `import { z } from 'zod';
export const WireTagSchema = z.enum(['record', 'rec', 'diff', 'check', 'err', 'code', 'reads']);
export const WirePayloadSchema = z.object({ record: z.string(), rec: z.number(), diff: z.boolean(), check: z.string(), err: z.string(), code: z.number(), reads: z.boolean() });
export function inspectPayload(p: { code: number }, code: string): boolean { return code.length >= 0 && p.code >= 0; }
`;
      const formatted = format(parse(spec, 'specs/ctx_kw.canon').ast!);
      const hardBad = parse('canon 0.8\narea sample\nenum Bad = refuse | ok\n', 'sample.canon');
      return (
        hardBad.diagnostics.some(d => d.code === 'E104') &&
        withTempWorkspace(
          'r4-ctx',
          {
            'canon.toml': `[project]\nspecs_dir = "specs"\n`,
            'tsconfig.json': `{ "compilerOptions": { "strict": true, "target": "ES2023", "module": "Preserve", "moduleResolution": "Bundler", "baseUrl": ".", "paths": { "zod": ["./src/zod-shim.ts"] } }, "include": ["src"] }`,
            'src/zod-shim.ts': `export const z = {
  enum: (vals: readonly string[]) => ({ safeParse: (v: unknown) => (typeof v === 'string' && vals.includes(v) ? { success: true, data: v } : { success: false, error: { message: 'bad enum' } }) }),
  string: () => ({ kind: 'string' }),
  number: () => ({ kind: 'number' }),
  boolean: () => ({ kind: 'boolean' }),
  object: (_shape: Record<string, unknown>) => ({ safeParse: (v: unknown) => (v !== null && typeof v === 'object' ? { success: true, data: v } : { success: false, error: { message: 'bad object' } }) }),
};
`,
            'src/wire.ts': wireTs,
            'specs/ctx_kw.canon': formatted,
          },
          dir => {
            const chk = runCanonCli(['check', '--json'], { cwd: dir });
            const tst = runCanonCli(['test', '--json'], { cwd: dir });
            return (
              chk.status === 0 &&
              runnerJsonDiags(chk.stdout).filter(d => d.code !== 'W411').length === 0 &&
              tst.status === 0 &&
              runnerJsonDiags(tst.stdout).length === 0
            );
          },
          true,
        )
      );
    }

    case 'twelve_action_deep_chain_and_e506': {
      const body = `
type SmallCost = Int where self >= 1 and self <= 20
entity Tenant bound 2 { var tag: Int }
entity Vault bound 2 { static tenant: Tenant var budget: Int var spent: Int var killed: Bool }
entity Batch bound 2 { static vault: Vault var seq: Int var closed: Bool }
entity LogRow bound 4 { static batch: Batch static amount: Int }
state { killed_attempts: Int = 0 budget_refusals: Int = 0 log_count: Int = 0 }
action noop_ping() because "D1." { state.killed_attempts := state.killed_attempts }
action open_tenant() -> Tenant because "S1." { let t = create Tenant { tag: 0 } return t }
action tag_tenant(t: Tenant, n: SmallCost) because "D2." { t.tag := n }
action add_vault(t: Tenant) -> Vault because "S2." { let v = create Vault { tenant: t, budget: 10, spent: 0, killed: false } return v }
action set_budget(v: Vault, cap: SmallCost) because "Adjust." { v.budget := cap }
action activate_kill(v: Vault) because "Kill." { v.killed := true }
action clear_kill(v: Vault) because "Clear." { v.killed := false }
action touch_vault(v: Vault, n: SmallCost) because "D3." { v.budget := n + 1 }
action start_batch(v: Vault) -> Batch because "S3." { let b = create Batch { vault: v, seq: 1, closed: false } return b }
action bump_batch(b: Batch) because "D4." { b.seq := b.seq + 1 }
action record_log(b: Batch, cost: SmallCost) -> LogRow because "S5b." {
  requires not b.closed and not b.vault.killed and b.vault.spent + cost <= b.vault.budget
  let v = b.vault
  let row = create LogRow { batch: b, amount: cost }
  v.spent := v.spent + cost
  state.log_count := state.log_count + 1
  return row
}
action judge_and_reserve(b: Batch, cost: SmallCost) -> Bool because "S4-5." {
  requires not b.closed
  let v = b.vault
  let allowed = not v.killed and v.spent + cost <= v.budget
  if v.killed { state.killed_attempts := state.killed_attempts + 1 }
  else {
    if v.spent + cost > v.budget { state.budget_refusals := state.budget_refusals + 1 }
    else {
      v.spent := v.spent + cost
      state.log_count := state.log_count + 1
    }
  }
  return allowed
}
law killed_send_writes_no_log_rows [reachable] because "Killed." {
  for any step: next(state.killed_attempts) > state.killed_attempts implies next(state.log_count) == state.log_count and next(size(instances(LogRow))) == size(instances(LogRow))
}
law budget_refusal_writes_no_log_rows [reachable] because "Budget." {
  for any step: next(state.budget_refusals) > state.budget_refusals implies next(state.log_count) == state.log_count and next(size(instances(LogRow))) == size(instances(LogRow))
}
`;
      const makeAd = (buggy: boolean) => `export const liveEgress = {
  name: 'live_egress',
  async init() { return { seq: 0, vaults: new Map(), batches: new Map() }; },
  async step(d: any, call: { action: string; args: any }, h: any) {
    const a = call.args;
    switch (call.action) {
      case 'noop_ping': case 'tag_tenant': case 'touch_vault': case 'bump_batch': return { action: call.action, result: undefined };
      case 'record_log': d.vaults.get(d.batches.get(a.b).v).spent += a.cost; return { action: 'record_log', result: h.created('LogRow', 'l-' + (++d.seq)) };
      case 'open_tenant': return { action: 'open_tenant', result: h.created('Tenant', 't-' + (++d.seq)) };
      case 'add_vault': { const kh = h.created('Vault', 'v-' + (++d.seq)); d.vaults.set(kh, { budget: 10n, spent: 0n, killed: false }); return { action: 'add_vault', result: kh }; }
      case 'set_budget': d.vaults.get(a.v).budget = a.cap; return { action: 'set_budget', result: undefined };
      case 'activate_kill': d.vaults.get(a.v).killed = true; return { action: 'activate_kill', result: undefined };
      case 'clear_kill': d.vaults.get(a.v).killed = false; return { action: 'clear_kill', result: undefined };
      case 'start_batch': { const bh = h.created('Batch', 'b-' + (++d.seq)); d.batches.set(bh, { v: a.v }); return { action: 'start_batch', result: bh }; }
      case 'judge_and_reserve': {
        const v = d.vaults.get(d.batches.get(a.b).v);
        if (v.killed) return { action: 'judge_and_reserve', result: ${buggy ? 'true' : 'false'} };
        const ok = v.spent + a.cost <= v.budget;
        if (ok) v.spent += a.cost;
        return { action: 'judge_and_reserve', result: ok };
      }
    }
    throw new Error('Unhandled ' + call.action);
  },
  async teardown() {},
};`;
      return withTempWorkspace(
        '4bugs-1',
        {
          'canon.toml':
            '[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n[verification]\nfc_runs = 25\nfc_max_steps = 12\n',
          'specs/egress.canon': `canon 0.8\narea egress\n${body}`,
          'src/adapter.ts': makeAd(false),
        },
        dir => {
          const unbound = runCanonCli(['test', '--runs', '40', '--json'], { cwd: dir });
          if (unbound.status !== 0 || runnerJsonDiags(unbound.stdout).length !== 0) return false;
          writeFileSync(
            join(dir, 'specs/egress.canon'),
            `canon 0.8\narea egress\n  binds adapter live_egress = "../src/adapter.ts"::liveEgress\n${body}`,
            'utf8',
          );
          writeFileSync(join(dir, 'src/adapter.ts'), makeAd(true), 'utf8');
          const buggy = runCanonCli(['test', '--adapter', 'live_egress', '--runs', '40', '--json'], { cwd: dir });
          writeFileSync(join(dir, 'src/adapter.ts'), makeAd(false), 'utf8');
          const fixed = runCanonCli(['test', '--adapter', 'live_egress', '--runs', '40', '--json'], { cwd: dir });
          return (
            buggy.status === 1 &&
            runnerJsonDiags(buggy.stdout).some(d => d.code === 'E506' && d.message.includes('judge_and_reserve')) &&
            fixed.status === 0 &&
            runnerJsonDiags(fixed.stdout).length === 0
          );
        },
        true,
      );
    }

    case 'example_trace_prefix_seeding': {
      return withTempWorkspace(
        '4bugs-prefix',
        {
          'canon.toml':
            '[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n[verification]\nfc_runs = 12\nfc_max_steps = 3\n',
          'specs/deep_seed.canon': `canon 0.8
area deep_seed
  binds adapter ad = "../src/ad.ts"::ad
state { stage: Int = 0 secret_hit: Bool = false }
type StageNum = Int where self >= 1 and self <= 6
action step_to(target: StageNum) because "Advances." {
  requires target == state.stage + 1
  state.stage := target
  if target == 5 { state.secret_hit := true }
}
law reaches_stage_5 [reachable] because "Hits stage 5." {
  for any step: next(state.secret_hit) and not state.secret_hit implies next(state.stage) == 5
}
example "reach stage 4" because "Primes stage 4." {
  step step_to(1)
  step step_to(2)
  step step_to(3)
  step step_to(4)
  expect state.stage == 4
}
`,
          'src/ad.ts': `export const ad = { name: 'ad', async init() { return { stage: 0n }; }, async step(d: { stage: bigint }, c: { args: { target: bigint } }) { d.stage = c.args.target; return { action: 'step_to', result: undefined }; }, async teardown() {} };`,
        },
        dir => {
          const res = runCanonCli(['test', '--adapter', 'ad', '--runs', '12', '--json'], { cwd: dir });
          return res.status === 0 && runnerJsonDiags(res.stdout).length === 0;
        },
        true,
      );
    }

    case 'unbound_oracle_reachable_e506_and_w406': {
      return withTempWorkspace(
        'ledger-1',
        {
          'canon.toml':
            '[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n[verification]\nfc_runs = 25\nfc_max_steps = 10\n',
          'specs/lockbox.canon': `canon 0.8
area lockbox
state { stage: Int = 0 bug_hit: Bool = false ghost: Bool = false }
action step_stage(advance: Bool) because "Advances." {
  requires advance
  state.stage := state.stage + 1
  if state.stage >= 2 { state.bug_hit := true }
}
law no_bug_hit [reachable] because "Must stay false." { for any step: not state.bug_hit }
law unreachable_branch [reachable] because "Vacuous." { for any step: state.ghost implies false }
example "single step" because "Step 1." {
  step step_stage(true)
  expect not state.bug_hit
}
`,
        },
        dir => {
          const failRes = runCanonCli(['test', '--json'], { cwd: dir });
          const failDiags = runnerJsonDiags(failRes.stdout);
          const e506 = failDiags.find(d => d.code === 'E506');
          const fixedSpec = readFileSync(join(dir, 'specs/lockbox.canon'), 'utf8').replace(
            'state.bug_hit := true',
            'state.bug_hit := false',
          );
          writeFileSync(join(dir, 'specs/lockbox.canon'), fixedSpec, 'utf8');
          const okRes = runCanonCli(['test', '--json'], { cwd: dir });
          return (
            failRes.status === 1 &&
            e506 !== undefined &&
            e506.message.includes('no_bug_hit') &&
            e506.message.includes('Trace:') &&
            okRes.status === 0 &&
            runnerJsonDiags(okRes.stdout).some(d => d.code === 'W406' && d.message.includes('unreachable_branch'))
          );
        },
        true,
      );
    }

    default:
      return undefined;
  }
}
