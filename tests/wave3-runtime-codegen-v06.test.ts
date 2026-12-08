import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'bun:test';
import * as fc from 'fast-check';
import {
  checkProgram,
  DEFAULT_CANON_CONFIG,
  generateOracleCode,
  parse,
  type Diagnostic,
} from '../src/core/index.ts';
import { tsTargetPlugin } from '../src/targets/ts/index.ts';

const ROOT = resolve(import.meta.dirname, '..');
const TSC_JS = join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');

function checkSources(files: readonly { readonly file: string; readonly source: string }[]): {
  readonly diagnostics: readonly Diagnostic[];
  readonly program: ReturnType<typeof checkProgram>['program'];
} {
  const inputs = files.map((f) => {
    const parsed = parse(f.source, f.file, { checkFileName: false });
    expect(parsed.diagnostics).toEqual([]);
    return { file: f.file, ast: parsed.ast! };
  });
  return checkProgram(inputs);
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

describe('Wave 3B — Unit 6H cross-area reads & runtime/oracle parity', () => {
  const vaultSource = `canon 0.6

area vault_area

entity Account bound 3 {
  var balance: Int
}

state {
  tax_rate: Int = 10,
}

invariant positive_tax
  because "Tax rate cannot be negative."
{
  state.tax_rate >= 0
}

invariant non_neg_balance
  because "Account balances cannot be negative."
{
  all(a in instances(Account): a.balance >= 0)
}

action open_account(init_bal: Int) -> Account
  because "Opens a funded account."
{
  requires init_bal >= 0
  let a = create Account { balance: init_bal }
  return a
}

example "open account"
  because "Opens a funded vault account."
{
  step r = open_account(50)
  expect r.balance == 50
}
`;

  const appSource = `canon 0.6

area app_area
  reads vault_area

use vault_area::{ Account }

state {
  last_net: Int = 0,
}

invariant vault_tax_ok
  because "Cross-area tax rate remains valid."
{
  vault_area::state.tax_rate >= 0
}

action quote_net(acc: Account) -> Int
  because "Computes net balance using foreign state and entity."
{
  let net = acc.balance - vault_area::state.tax_rate
  state.last_net := net
  return net
}

example "reads cross-area entity and state cleanly"
  because "Seeds foreign entity and checks imported reads."
{
  given a = create vault_area::Account { balance: 100 }
  step net = quote_net(a)
  expect net == 90
  expect state.last_net == 90
}
`;

  const badGivenSource = `canon 0.6

area app_bad_given
  reads vault_area

use vault_area::{ Account }

action read_bal(acc: Account) -> Int
  because "Reads balance."
{
  return acc.balance
}

example "violates imported area invariant in given"
  because "Should reject bad imported entity state with E401."
{
  given a = create vault_area::Account { balance: -5 }
  step b = read_bal(a)
  expect b == -5
}
`;

  test('reads allows cross-area state/entity reads, avoids false E405 via BFS seeding, rejects bad given, and compiles strict TS oracle', async () => {
    const okRes = checkSources([
      { file: 'vault_area.canon', source: vaultSource },
      { file: 'app_area.canon', source: appSource },
    ]);
    expect(okRes.diagnostics).toEqual([]);

    const badRes = checkSources([
      { file: 'vault_area.canon', source: vaultSource },
      { file: 'app_bad_given.canon', source: badGivenSource },
    ]);
    expect(badRes.diagnostics.some((d) => d.code === 'E401' && d.area === 'app_bad_given')).toBe(true);

    const appArea = okRes.program.areas.get('app_area')!;
    const oracleTs = generateOracleCode(appArea, okRes.program);
    expect(oracleTs).toContain('ImportedStates');
    expect(oracleTs).toContain('$readImportedEntityField');
    expect(oracleTs).toContain('arbValidWorld');

    const tmpDir = mkdtempSync(join(tmpdir(), 'canon-3b-reads-'));
    try {
      symlinkSync(join(ROOT, 'node_modules'), join(tmpDir, 'node_modules'), 'dir');
      const appPath = join(tmpDir, 'app_area.oracle.gen.ts');
      writeFileSync(appPath, oracleTs, 'utf8');
      runStrictTsc([appPath]);

      const mod = await import(pathToFileURL(appPath).href);
      const worlds = fc.sample(mod.arbValidWorld(), { numRuns: 3, seed: 42 }) as {
        readonly state: { readonly last_net: bigint };
        readonly imported: {
          readonly vault_area: {
            readonly entities: { readonly Account: ReadonlyMap<string, { readonly balance: bigint }> };
          };
        };
      }[];
      expect(worlds).toHaveLength(3);
      const seededWorld = worlds.find((w) => w.imported.vault_area.entities.Account.size > 0);
      expect(seededWorld).toBeDefined();
      const firstAcc = [...seededWorld!.imported.vault_area.entities.Account.keys()][0]!;
      const firstBal = seededWorld!.imported.vault_area.entities.Account.get(firstAcc)!.balance;
      expect(firstBal >= 0n).toBe(true);

      const stepRes = mod.stepAction(seededWorld, { action: 'quote_net', args: { acc: firstAcc } });
      expect(stepRes.outcome.result).toBe(firstBal - 10n);
      expect(stepRes.nextState.state.last_net).toBe(firstBal - 10n);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Wave 3B — Unit 6I pre-effects, choose/witnesses, create_each, create when, effect block', () => {
  const preEffectsSource = `canon 0.6

area settlement

enum Tag = alpha | beta

entity Ticket bound 4 {
  var score: Int
}

entity Item bound 8 {
  var label: Tag
}

entity Row bound 8 {
  var count: Int
}

state {
  pool: Set<Int> = {30, 10, 20},
  log_count: Int = 0,
}

effect bump_log(delta: Int)
  because "Increments audit counter."
{
  state.log_count := state.log_count + delta
}

action settle(make_ticket: Bool, fail_now: Bool, tags: Set<Tag>) -> Ticket? ! String
  because "Exercises choose, refuse, create when, create_each (Set + List), and effect block."
{
  refuse when fail_now => "forced_abort"
  let pick = choose w in state.pool where w > 15
  let opt_ticket = create Ticket { score: pick } when make_ticket
  let created_map = create_each t in tags => Item { label: t }
  let created_list = create_each n in [1, 2] => Row { count: n }
  effect bump_log(1 + len(created_list) - len(created_list) + size(created_map) - size(created_map))
  return opt_ticket
}

action drain_pool() -> Unit
  because "Empties pool."
{
  state.pool := {}
}

example "choose uses <_canon min, create when, create_each, effect block, and refuse preserves state"
  because "Covers runtime behavior for all Unit 6I constructs."
{
  step r_bad = settle(true, true, {beta, alpha})
  expect is_err(r_bad)
  expect state.log_count == 0
  step r_ok = settle(true, false, {beta, alpha})
  expect is_ok(r_ok)
  expect state.log_count == 1
  step r_none = settle(false, false, {})
  expect is_ok(r_none)
  expect state.log_count == 2
  step drain_pool()
}
`;

  const emptyChooseExampleSource = `canon 0.6

area empty_choose

state {
  items: Set<Int> = {},
}

action pick_one() -> Int
  because "Picks one item."
{
  let x = choose y in state.items
  return x
}

example "empty choose is disabled (E402)"
  because "Disabled action triggers E402."
{
  step x = pick_one()
  expect x > 0
}
`;

  test('runtime examples and strict TS oracle enforce choose, witnesses, SpecChooseWitnessError, create_each, create when, refuse, and effect block', async () => {
    const res = checkSources([{ file: 'settlement.canon', source: preEffectsSource }]);
    expect(res.diagnostics).toEqual([]);

    const emptyRes = checkSources([{ file: 'empty_choose.canon', source: emptyChooseExampleSource }]);
    expect(emptyRes.diagnostics.some((d) => d.code === 'E402')).toBe(true);

    const settlementArea = res.program.areas.get('settlement')!;
    const oracleCode = generateOracleCode(settlementArea, res.program);
    const emptyArea = emptyRes.program.areas.get('empty_choose')!;
    const emptyOracleCode = generateOracleCode(emptyArea, emptyRes.program);

    const tmpDir = mkdtempSync(join(tmpdir(), 'canon-3b-6i-'));
    try {
      symlinkSync(join(ROOT, 'node_modules'), join(tmpDir, 'node_modules'), 'dir');
      const settlePath = join(tmpDir, 'settlement.oracle.gen.ts');
      const emptyPath = join(tmpDir, 'empty_choose.oracle.gen.ts');
      writeFileSync(settlePath, oracleCode, 'utf8');
      writeFileSync(emptyPath, emptyOracleCode, 'utf8');
      runStrictTsc([settlePath, emptyPath]);

      const mod = await import(pathToFileURL(settlePath).href);
      const s0 = mod.createInitialState();

      // Refuse does not mutate state or create entities
      const refused = mod.stepAction(s0, { action: 'settle', args: { make_ticket: true, fail_now: true, tags: ['alpha'] } });
      expect(refused.outcome.result.ok).toBe(false);
      expect(refused.nextState.state.log_count).toBe(0n);
      expect(refused.nextState.entities.Ticket.size).toBe(0);

      // Default choose picks canonical minimum > 15 -> 20n, creates Ticket, Items (2), Rows (2), bumps log_count
      const okStep = mod.stepAction(s0, { action: 'settle', args: { make_ticket: true, fail_now: false, tags: ['alpha', 'beta'] } });
      expect(okStep.outcome.result.ok).toBe(true);
      expect(okStep.nextState.state.log_count).toBe(1n);
      expect(okStep.nextState.entities.Ticket.size).toBe(1);
      expect(okStep.nextState.entities.Item.size).toBe(2);
      expect(okStep.nextState.entities.Row.size).toBe(2);
      const createdTicket = [...okStep.nextState.entities.Ticket.values()][0] as { readonly score: bigint };
      expect(createdTicket.score).toBe(20n);

      // Explicit valid witness overrides canonical choice (30n instead of 20n)
      const witnessStep = mod.stepAction(
        s0,
        { action: 'settle', args: { make_ticket: true, fail_now: false, tags: [] } },
        { w: 30n },
      );
      const wTicket = [...witnessStep.nextState.entities.Ticket.values()][0] as { readonly score: bigint };
      expect(wTicket.score).toBe(30n);

      // Missing witness key or invalid witness value (10n fails where w > 15) throws SpecChooseWitnessError
      expect(() =>
        mod.stepAction(s0, { action: 'settle', args: { make_ticket: false, fail_now: false, tags: [] } }, {}),
      ).toThrow(mod.SpecChooseWitnessError);
      expect(() =>
        mod.stepAction(s0, { action: 'settle', args: { make_ticket: false, fail_now: false, tags: [] } }, { w: 10n }),
      ).toThrow(mod.SpecChooseWitnessError);

      // Empty choose domain -> canRunAction false, stepAction throws SpecExecutionAbortError
      const emptyMod = await import(pathToFileURL(emptyPath).href);
      const e0 = emptyMod.createInitialState();
      expect(emptyMod.canRunAction(e0, { action: 'pick_one', args: {} })).toBe(false);
      expect(() => emptyMod.stepAction(e0, { action: 'pick_one', args: {} })).toThrow(emptyMod.SpecExecutionAbortError);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Wave 3B — @tag laws, env action, ACTION_META, AnyResult, query & return next(...)', () => {
  const taggedPassSource = `canon 0.6

area ledger

state {
  bal: Int = 100,
  counter: Int = 0,
}

@safe
action debit(amt: Int) -> Int ! String
  because "Debits balance and returns updated balance."
{
  requires amt > 0
  refuse when amt > state.bal => "overdraft"
  state.bal := state.bal - amt
  state.counter := state.counter + 1
  return next(state.bal)
}

env action force_reset() -> Int
  because "Environment resets balance."
{
  state.bal := 100
  return next(state.bal)
}

@safe
@read
query peek_scaled(k: Int) -> Int ! String
  because "Reads scaled balance when non-negative."
{
  requires k >= 0
  refuse when state.bal < 0 => "neg"
  return state.bal * k
}

query check_nonneg(k: Int) -> Int ! String
  because "Refuses negative input."
{
  refuse when k < 0 => "neg"
  return k
}

@safe
@read
action nudge() -> Int
  because "Bumps counter."
{
  state.counter := state.counter + 1
  return next(state.counter)
}

law safe_never_errors [reachable on @safe]
  because "Mixed fallible and infallible @safe targets satisfy AnyResult."
{
  for any step() -> r:
    is_ok(r)
}

law counter_monotone [any on @read]
  because "All @read operations preserve monotonic counter."
{
  for any step() -> r:
    next(state.counter) >= state.counter
}

example "mixed @safe actions and query + return next(...)"
  because "Verifies runtime query calls, return next, and @tag laws."
{
  step r1 = debit(25)
  expect r1 == ok(75)
  expect state.bal == 75
  step q1 = peek_scaled(2)
  expect q1 == ok(150)
  step q2 = check_nonneg(-1)
  expect q2 == err("neg")
  step r2 = force_reset()
  expect r2 == 100
  step r3 = nudge()
  expect r3 == 2
}
`;

  const taggedFailSource = `canon 0.6

area ledger_fail

state {
  bal: Int = 10,
}

@safe
action debit(amt: Int) -> Int ! String
  because "Debits balance."
{
  refuse when amt > state.bal => "overdraft"
  state.bal := state.bal - amt
  return next(state.bal)
}

@safe
action keep_ok() -> Int
  because "Reads balance."
{
  return state.bal
}

law safe_never_errors [reachable on @safe]
  because "Must detect @safe error outcome."
{
  for any step() -> r:
    is_ok(r)
}

example "triggers @safe law failure when debit refuses"
  because "Should trigger E401 on safe_never_errors."
{
  step r1 = keep_ok()
  expect r1 == 10
  step r2 = debit(50)
  expect is_err(r2)
}
`;

  test('supports @tag mixed action+query laws, return next(...), env action ACTION_META, AnyResult $isOk/$isErr, and tsTargetPlugin', async () => {
    const passRes = checkSources([{ file: 'ledger.canon', source: taggedPassSource }]);
    expect(passRes.diagnostics).toEqual([]);

    const failRes = checkSources([{ file: 'ledger_fail.canon', source: taggedFailSource }]);
    expect(failRes.diagnostics.some((d) => d.code === 'E401' && d.message.includes('safe_never_errors'))).toBe(true);

    // Verify tsTargetPlugin works cleanly on v0.6 declarations (query, effect, env action, reads)
    const targetDiags = tsTargetPlugin.analyzeBoundaries!({
      config: DEFAULT_CANON_CONFIG,
      program: passRes.program,
      files: [{ path: 'src/ledger.ts', content: 'export const ok = true;\n' }],
      workspaceRoot: '/virtual',
    });
    expect(targetDiags.filter((d) => d.severity === 'error')).toEqual([]);

    const ledgerArea = passRes.program.areas.get('ledger')!;
    const oracleCode = generateOracleCode(ledgerArea, passRes.program);
    const tmpDir = mkdtempSync(join(tmpdir(), 'canon-3b-tags-'));
    try {
      symlinkSync(join(ROOT, 'node_modules'), join(tmpDir, 'node_modules'), 'dir');
      const ledgerPath = join(tmpDir, 'ledger.oracle.gen.ts');
      writeFileSync(ledgerPath, oracleCode, 'utf8');
      runStrictTsc([ledgerPath]);

      const mod = await import(pathToFileURL(ledgerPath).href);
      expect(mod.ACTION_META.debit).toEqual({ isEnv: false });
      expect(mod.ACTION_META.force_reset).toEqual({ isEnv: true });
      expect(mod.ACTION_META.nudge).toEqual({ isEnv: false });
      expect(oracleCode).toContain('function $isOk(');

      const s0 = mod.createInitialState();
      const mem0 = mod.initLawMemory(s0);
      expect(mod.checkInitialLaws(s0, mem0)).toBeNull();

      expect(mod.query_peek_scaled(s0, 3n)).toEqual(mod.ok(300n));
      expect(() => mod.query_peek_scaled(s0, -1n)).toThrow(mod.SpecExecutionAbortError);
      expect(mod.query_check_nonneg(s0, -1n)).toEqual(mod.err('neg'));

      // return next(state.bal) returns post-state balance!
      const debCall = { action: 'debit' as const, args: { amt: 30n } };
      const debStep = mod.stepAction(s0, debCall);
      expect(debStep.outcome.result).toEqual(mod.ok(70n));
      expect(debStep.nextState.state.bal).toBe(70n);

      // Step law passes when ok, fails when debit refuses (amt > bal)
      const mem1 = mod.advanceLawMemory(debStep.nextState, mem0);
      expect(mod.checkStepLaws(s0, debCall, debStep.nextState, debStep.outcome, mem1)).toBeNull();

      const badCall = { action: 'debit' as const, args: { amt: 200n } };
      const badStep = mod.stepAction(debStep.nextState, badCall);
      expect(badStep.outcome.result.ok).toBe(false);
      const stepFail = mod.checkStepLaws(debStep.nextState, badCall, badStep.nextState, badStep.outcome, mem1);
      expect(stepFail).not.toBeNull();
      expect(stepFail!.law).toBe('safe_never_errors');

      // [any on @read] law checks both nudge action and peek_scaled query
      expect(mod.checkAnyLaws([s0, debStep.nextState], { seed: 7, numRuns: 5 })).toBeNull();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
