import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  DEFAULT_CANON_CONFIG,
  analyzeCanonSpecHygiene,
  checkProgram,
  parse,
  parseCanonConfig,
  type CanonConfig,
  type CheckedFileInput,
  type Diagnostic,
} from '../src/core/index.ts';
import { canonicalizeIrExpr, ruleBodyToExpr } from '../src/core/ir/egraph-canon.ts';
import { getOrLowerArea } from '../src/core/ir/lower.ts';

const ROOT = resolve(import.meta.dirname, '..');
const BIN = join(ROOT, 'src', 'cli', 'bin.ts');

function runHygiene(files: Readonly<Record<string, string>>, toml = ''): readonly Diagnostic[] {
  const cfg: CanonConfig =
    toml.trim().length > 0
      ? parseCanonConfig(toml)
      : { ...DEFAULT_CANON_CONFIG, hygiene: { ...DEFAULT_CANON_CONFIG.hygiene, spec_strictness: 'warn' } };
  const inputs: CheckedFileInput[] = Object.entries(files).map(([file, src]) => {
    const res = parse(src, file, { checkFileName: false });
    if (res.ast === null || res.diagnostics.some(d => d.severity === 'error')) {
      throw new Error(`Parse error in ${file}: ${res.diagnostics.map(d => `${d.code}: ${d.message}`).join('; ')}`);
    }
    return { file, ast: res.ast };
  });
  const checked = checkProgram(inputs);
  const errs = checked.diagnostics.filter(d => d.severity === 'error');
  if (errs.length > 0 || checked.program === null) {
    throw new Error(`Check errors: ${errs.map(d => `${d.code}: ${d.message}`).join('; ')}`);
  }
  return analyzeCanonSpecHygiene(checked.program, cfg, new Map(Object.entries(files)));
}

function withTemp(prefix: string, files: Readonly<Record<string, string>>, fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), `canon-sh-${prefix}-`));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const abs = join(dir, rel);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content, 'utf8');
    }
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runCanon(args: readonly string[], cwd: string) {
  return spawnSync('bun', [BIN, ...args], { cwd, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
}

const codes = (diags: readonly Diagnostic[]) => diags.map(d => d.code);

describe('Semantic Spec Hygiene Engine (W528–W533 + E-Graph W515)', () => {
  test('W528: law recitation, fake parity, err unchanged, refuse recitation, and CKV vacuity (+ helper inlining evasion)', () => {
    const spec = `canon 1.0
area billing
enum Tier = free | pro | ent
enum BumpErr = already_locked
grid score(t: Tier) -> Int because "Score by tier." {
  | t    | => s  |
  | free | => 1  |
  | pro  | => 5  |
  | ent  | => 10 |
}
rule double_it(x: Int) -> Int because "Double integer." = x + x
rule is_ticket_case(a: Bool, b: Bool, c: Bool, d: Bool, e: Bool, f: Bool, g: Bool) -> Bool
  because "Gratuitous ticket predicate."
  = a and b and c and d and e and f and g and (not a)

state { total: Int = 0, locked: Bool = false }
action bump(delta: Int) -> Int ! BumpErr
  because "Add positive delta when unlocked."
{
  requires delta > 0
  refuse when state.locked => already_locked
  state.total := state.total + delta
  return state.total
}
query get_total() -> Int because "Read current total." {
  return state.total
}

law pure_echo [pure] because "Echoes double_it." {
  for any x: Int:
    double_it(x) == x + x
}
law const_echo [pure] because "Echoes constant score." {
  score(pro) == 5
}
law matches_billing_score [pure] because "Claims parity without external bind." {
  for any t: Tier:
    score(t) >= 1
}
law bump_err_unchanged [reachable] because "Err implies unchanged." {
  for any step bump(delta) -> r:
    is_err(r) implies unchanged_all
}
law query_unchanged [reachable] because "Query leaves state unchanged." {
  for any step get_total() -> r:
    unchanged_all
}
law bump_refuses_locked [any] because "Recites single refuse branch." {
  for any s: state, step bump(delta) -> r:
    at(s, state.locked) implies is_err(r)
}
law ckv_hidden_ticket [any] because "Hides 7 gratuitous conjuncts inside helper." {
  for any s: state, step bump(delta) -> r, a: Bool, b: Bool, c: Bool, d: Bool, e: Bool, f: Bool, g: Bool:
    (is_ticket_case(a, b, c, d, e, f, g) and is_ok(r)) implies delta > 0
}
`;
    const diags = runHygiene({ 'billing.canon': spec });
    const w528 = diags.filter(d => d.code === 'W528');
    const msgs = w528.map(d => d.message).join('\n');
    expect(w528.length, msgs).toBeGreaterThanOrEqual(5);
    expect(msgs).toContain('pure_echo');
    expect(msgs).toContain('const_echo');
    expect(msgs).toContain('matches_billing_score');
    expect(msgs).toContain('bump_err_unchanged');
    expect(msgs).toContain('query_unchanged');
    expect(msgs).toContain('bump_refuses_locked');
    expect(msgs).toContain('ckv_hidden_ticket');
  });

  test('W529: spec islands and structural shadow twins (+ HeldReasonUpdated rename evasion)', () => {
    const spec = `canon 1.0
area holds
enum HeldReason = h_fraud | h_review | h_limit
enum HeldReasonV2 = h2_fraud | h2_review | h2_limit
enum HeldReasonUpdated = hu_fraud | hu_review | hu_limit
enum DeadEnum = d_one | d_two
rule dead_helper(x: DeadEnum) -> Int because "Only referenced by a pure law." = match x {
  | d_one => 1
  | d_two => 2
}
state { reason: HeldReason = h_fraud }
action clear_hold() because "Live root keeping HeldReason alive." {
  state.reason := h_fraud
}
law dead_law [pure] because "Does not keep dead_helper alive." {
  for any d: DeadEnum:
    dead_helper(d) >= 1
}
`;
    const diags = runHygiene({ 'holds.canon': spec });
    const w529 = diags.filter(d => d.code === 'W529');
    const msgs = w529.map(d => d.message).join('\n');
    expect(msgs).toContain('HeldReasonV2');
    expect(msgs).toContain('HeldReasonUpdated');
    expect(msgs).toContain('DeadEnum');
    expect(msgs).toContain('dead_helper');
  });

  test('W530: foreign constructor branching and foreign-footprint gravity (+ enum_branch_allow exemption)', () => {
    const door = `canon 1.0
area door
pub enum Privacy = public | private | secret
pub record Token { id: Int, privacy: Privacy }
`;
    const undo = `canon 1.0
area undo
use door::{ Privacy, Token }
rule token_owns_target(t: Token) -> Bool because "Pure rule touching only foreign domain types." =
  match t.privacy {
    | public => true
    | private => false
    | secret => false
  }
state { count: Int = 0 }
action revert(t: Token) because "Branches on foreign Privacy constructor." {
  requires match t.privacy {
    | public => true
    | private => false
    | secret => false
  }
  state.count := state.count + 1
}
`;
    const diags = runHygiene({ 'door.canon': door, 'undo.canon': undo });
    const w530 = diags.filter(d => d.code === 'W530');
    const msgs = w530.map(d => d.message).join('\n');
    expect(w530.length, msgs).toBeGreaterThanOrEqual(2);
    expect(msgs).toContain('token_owns_target');
    expect(msgs).toContain('Privacy');

    const exempted = runHygiene(
      { 'door.canon': door, 'undo.canon': undo },
      `[hygiene.specs]\nstrictness = "warn"\n[boundaries]\nenum_branch_allow = [{ enum = "Privacy", area = "door", areas = ["undo"] }]\n`,
    );
    expect(exempted.filter(d => d.code === 'W530' && d.message.includes('revert'))).toEqual([]);
  });

  test('W531: unrolled enum full/partial, sibling subsets, repeated action laws (on @tag), and duplicated refuse guards', () => {
    const spec = `canon 1.0
area perms
enum Err = blocked
enum Privacy = public | private | secret
  partition Visibility {
    PubVis = public,
    PrivVis = private,
    SecVis = secret,
  }
enum Role = viewer | editor | admin
  subset ViewOnly = viewer
  subset EditOnly = editor
  subset AdminOnly = admin
  subset StaffOnly = editor | admin
state { level: Int = 0, frozen: Bool = false, revoked: Bool = false, archived: Bool = false }
rule allow_priv(p: Privacy) -> Bool because "Check privacy." = p == public
rule allow_role(r: Role) -> Bool because "Check role." = r != viewer
@mut
action a1(x: Int) -> Int ! Err because "Action 1." {
  refuse when state.frozen or state.revoked or state.archived or state.level < 0 => blocked
  state.level := x + 1
  return state.level
}
@mut
action a2(x: Int) -> Int ! Err because "Action 2." {
  refuse when state.frozen or state.revoked or state.archived or state.level < 0 => blocked
  state.level := x + 2
  return state.level
}
@mut
action a3(x: Int) -> Int ! Err because "Action 3." {
  refuse when state.frozen or state.revoked or state.archived or state.level < 0 => blocked
  state.level := x + 3
  return state.level
}
law vis_public [pure] because "Public check." { (allow_priv(public) or allow_priv(public)) implies (allow_priv(public) == true) }
law vis_private [pure] because "Private check." { (allow_priv(private) or allow_priv(private)) implies (allow_priv(private) == true) }
law sub_e [pure] because "Editor subset." { for any r: EditOnly: (allow_role(r) and true) == (r != viewer) }
law sub_a [pure] because "Admin subset." { for any r: AdminOnly: (allow_role(r) and true) == (r != viewer) }
law sub_s [pure] because "Staff subset." { for any r: StaffOnly: (allow_role(r) and true) == (r != viewer) }
law mut_a1 [any] because "Check a1 frozen." { for any s: state, step a1(x) -> r: at(s, state.frozen) implies is_err(r) }
law mut_a2 [any] because "Check a2 frozen." { for any s: state, step a2(x) -> r: at(s, state.frozen) implies is_err(r) }
law mut_a3 [any] because "Check a3 frozen." { for any s: state, step a3(x) -> r: at(s, state.frozen) implies is_err(r) }
`;
    const diags = runHygiene({ 'perms.canon': spec }, `[hygiene]\npreset = "full"\n\n[hygiene.specs]\nstrictness = "warn"\n`);
    const w531 = diags.filter(d => d.code === 'W531');
    const msgs = w531.map(d => d.message).join('\n');
    expect(w531.length, msgs).toBeGreaterThanOrEqual(3);
    expect(msgs).toMatch(/quantif|unrolled|vis_/i);
    expect(msgs).toMatch(/subset|sub_/i);
    expect(msgs).toMatch(/tag|mut_a/i);
    expect(msgs).toMatch(/refuse|guard/i);
  });

  test('W515 e-graph canonicalization catches desugared OR vs set-in and match-encoded OR evasion', () => {
    const spec = `canon 1.0
area lifecycle
enum Status = active | replaced | lost | ended
rule via_in(s: Option<Status>) -> Bool because "Set membership." =
  match s {
    | some(let x) => x in { replaced, lost, ended }
    | none => false
  }
rule via_or(s: Option<Status>) -> Bool because "Desugared disjunction." =
  s == some(replaced) or s == some(lost) or s == some(ended)
rule via_match(s: Option<Status>) -> Bool because "Match-encoded disjunction." =
  match by priority s {
    | some(replaced) => true
    | some(lost) => true
    | some(ended) => true
    | _ => false
  }
`;
    const diags = runHygiene({ 'lifecycle.canon': spec }, `[hygiene.clones]\nmin_canon_nodes = 8\n[hygiene.specs]\nstrictness = "warn"\n`);
    const w515 = diags.filter(d => d.code === 'W515');
    expect(w515.length, w515.map(d => d.message).join('\n')).toBeGreaterThanOrEqual(1);
  });

  test('W532 example bloat and W533 zero-marginal witness redundancy (+ split example evasion)', () => {
    const spec = `canon 1.0
area counter
state { n: Int = 0 }
action inc(d: Int) because "Increment when positive." {
  requires d > 0
  state.n := state.n + d
}
rule double(x: Int) -> Int because "Double x." = x * 2
example "pure dump in stateful area" because "Too many pure expects." {
  expect double(1) == 2 expect double(2) == 4 expect double(3) == 6 expect double(4) == 8
  expect double(5) == 10 expect double(6) == 12 expect double(7) == 14 expect double(8) == 16
  expect double(9) == 18 expect double(10) == 20 expect double(11) == 22 expect double(12) == 24
  expect double(13) == 26 expect double(14) == 28 expect double(15) == 30 expect double(16) == 32
}
example "long line example" because "Exceeds compact line cap." {
  step inc(1)
  step inc(1)
  step inc(1)
  step inc(1)
  step inc(1)
  step inc(1)
  step inc(1)
  step inc(1)
  step inc(1)
  step inc(1)
  expect state.n == 10
}
example "dup path 1" because "Covers inc(2)." { step inc(2) expect state.n == 2 }
example "dup path 2" because "Same transition path." { step inc(3) expect state.n == 3 }
example "dup path 3" because "Same transition path again." { step inc(4) expect state.n == 4 }
example "dup path 4" because "Same transition path fourth time." { step inc(5) expect state.n == 5 }
`;
    const diags = runHygiene(
      { 'counter.canon': spec },
      `[hygiene.specs]\nstrictness = "warn"\nmax_example_lines = 8\nmax_example_steps = 5\n`,
    );
    const allCodes = codes(diags);
    expect(allCodes, diags.map(d => `${d.code}: ${d.message}`).join('\n')).toContain('W532');
    expect(allCodes, diags.map(d => `${d.code}: ${d.message}`).join('\n')).toContain('W533');
  });

  test('zero false positives on genuine algebraic laws, on @tag laws, and minimal orthogonal examples', () => {
    const spec = `canon 1.0
area algebra
pub enum Tier = free | pro | ent
pub grid tier_score(t: Tier) -> Int because "Rank tiers." {
  | t    | => s  |
  | free | => 0  |
  | pro  | => 5  |
  | ent  | => 10 |
}
pub rule combine(a: Int, b: Int) -> Int because "Commutative combination." = a + b
state { balance: Int = 0 }
@debit
action debit_a(amount: Int) because "Debit A." {
  requires amount > 0
  state.balance := state.balance - amount
}
@debit
action debit_b(amount: Int) because "Debit B." {
  requires amount > 0
  state.balance := state.balance - amount
}
law combine_commutative [pure] because "Commutativity." {
  for any a: Int, b: Int:
    combine(a, b) == combine(b, a)
}
law tier_score_nonneg [pure] because "Output bound over multi-row grid." {
  for any t: Tier:
    tier_score(t) >= 0
}
law debit_non_increasing [reachable on @debit] because "All tagged debits never increase balance." {
  for any step:
    next(state.balance) <= state.balance
}
example "minimal debit" because "Covers debit path." {
  step debit_a(5)
  expect state.balance == -5
}
`;
    const diags = runHygiene({ 'algebra.canon': spec });
    expect(diags.filter(d => d.code === 'W528' || d.code === 'W529' || d.code === 'W530' || d.code === 'W531')).toEqual([]);
  });

  test('CLI strict profile, deny list promotion, and downward-only ratchet workflow', () => {
    const offender = `canon 1.0
area off
rule dup(x: Int) -> Int because "Echo target." = x + x
law dup_echo [pure] because "Pure recitation." {
  for any x: Int:
    dup(x) == x + x
}
`;
    const clean = `canon 1.0
area off
rule dup(x: Int) -> Int because "Echo target." = x + x
law dup_comm [pure] because "Genuine algebraic property." {
  for any x: Int, y: Int:
    dup(x + y) == dup(y + x)
}
`;
    withTemp(
      'cli',
      { 'canon.toml': `[project]\nspecs_dir = "specs"\n[hygiene.specs]\nstrictness = "strict"\n`, 'specs/off.canon': offender },
      dir => {
        const strictRes = runCanon(['check', '--no-cache', '--json'], dir);
        expect(strictRes.status, strictRes.stdout + strictRes.stderr).toBe(1);
        const parsed = JSON.parse(strictRes.stdout) as Diagnostic[];
        expect(parsed.some(d => d.code === 'W528' && d.severity === 'error')).toBe(true);

        writeFileSync(
          join(dir, 'canon.toml'),
          `[project]\nspecs_dir = "specs"\n[hygiene]\ndeny = ["W528"]\n\n[hygiene.specs]\nstrictness = "warn"\n`,
          'utf8',
        );
        const denyRes = runCanon(['check', '--no-cache', '--json'], dir);
        expect(denyRes.status).toBe(1);
        expect((JSON.parse(denyRes.stdout) as Diagnostic[]).some(d => d.code === 'W528' && d.severity === 'error')).toBe(true);

        writeFileSync(join(dir, 'canon.toml'), `[project]\nspecs_dir = "specs"\n[hygiene.specs]\nstrictness = "warn"\n`, 'utf8');
        const snap = runCanon(['check', '--no-cache', '--ratchet-update'], dir);
        expect(snap.status, snap.stdout + snap.stderr).toBe(0);
        const ratchet = JSON.parse(readFileSync(join(dir, '.canon/hygiene-ratchet.json'), 'utf8')) as { spec_hygiene?: string[] };
        expect((ratchet.spec_hygiene ?? []).length).toBeGreaterThan(0);

        const steady = runCanon(['check', '--no-cache', '--ratchet'], dir);
        expect(steady.status, steady.stdout + steady.stderr).toBe(0);

        writeFileSync(
          join(dir, 'specs/off.canon'),
          `${offender}\nlaw dup_echo_2 [pure] because "New regression." { for any x: Int: dup(x) == x + x }\n`,
          'utf8',
        );
        const regressed = runCanon(['check', '--no-cache', '--ratchet'], dir);
        expect(regressed.status, regressed.stdout + regressed.stderr).toBe(1);

        writeFileSync(join(dir, 'specs/off.canon'), clean, 'utf8');
        const improved = runCanon(['check', '--no-cache', '--ratchet'], dir);
        expect(improved.status, improved.stdout + improved.stderr).toBe(0);
      },
    );
  });

  test('audit regressions (#1–#4 + egraph capture guard)', () => {
    // #1: bounds/boundary/implies law names must NOT trigger fake-parity W528
    const namesSpec = `canon 1.0
area names_ok
pub rule check_lim(x: Int) -> Bool because "Check." = x >= 0 and x <= 10
law acyclic_bounds_reject_zero_and_overflow [pure] because "Bounds check." { for any x: Int: check_lim(x) == (x >= 0 and x <= 10) }
law budget_exhausted_never_implies_impossibility [pure] because "Implies word." { for any x: Int: (x > 10) implies not check_lim(x) }
`;
    const nameDiags = runHygiene({ 'names_ok.canon': namesSpec }).filter(d => d.code === 'W528' && d.message.includes('parity/live'));
    expect(nameDiags).toEqual([]);

    // #2: valid domain precondition re-checked inside consequent rule must NOT trigger CKV W528
    const ckvOkSpec = `canon 1.0
area sub_ok
pub rule sub(s1: Int, p1: Int, s2: Int, p2: Int) -> Bool because "Sub." = s1 <= p1 and s2 <= p2 and p1 <= p2
law sub_transitive [pure] because "Transitive." { for any s: Int, p1: Int, p2: Int, p3: Int: (s <= p1 and s <= p2 and s <= p3 and p1 <= p2 and p2 <= p3) implies sub(s, p1, s, p3) }
`;
    expect(runHygiene({ 'sub_ok.canon': ckvOkSpec }).filter(d => d.code === 'W528' && d.message.includes('vacuous'))).toEqual([]);

    // #3: renaming action param delta -> x must still trigger W528 refuse recitation
    const renameRefuseSpec = `canon 1.0
area ref_ren
enum E = bad
state { n: Int = 0 }
action bump(delta: Int) -> Int ! E because "Bump." { refuse when delta <= 0 => bad state.n := state.n + delta return state.n }
law bump_neg_err [any] because "Renamed param." { for any s: state, step bump(x) -> r: x <= 0 implies is_err(r) }
`;
    expect(runHygiene({ 'ref_ren.canon': renameRefuseSpec }).some(d => d.code === 'W528' && d.message.includes('refuse guard'))).toBe(true);

    // #4: fragment W529 reports fragment file AND cross-area shadow twin works with plain `use`
    const a1 = `canon 1.0\narea a1\npub enum Status = open | closed | pending\n`;
    const a2 = `canon 1.0\narea a2\nuse a1::{ Status }\nenum LocalStatus = ls_open | ls_closed | ls_pending\nstate { s: Status = open, ls: LocalStatus = ls_open }\naction go() because "Live." { state.s := open state.ls := ls_open }\n`;
    const fragBase = `canon 1.0\narea d\nstate { n: Int = 0 }\naction inc() because "Inc." { state.n := state.n + 1 }\n`;
    const fragExtra = `canon 1.0\nfragment area d\nenum DeadIsland = di_a | di_b\n`;
    const d4 = runHygiene({ '/a1.canon': a1, '/a2.canon': a2, '/d.canon': fragBase, '/d_frag.canon': fragExtra });
    const fragDiag = d4.find(d => d.code === 'W529' && d.message.includes('DeadIsland'));
    expect(fragDiag?.file).toBe('/d_frag.canon');
    expect(d4.some(d => d.code === 'W529' && d.message.includes('LocalStatus'))).toBe(true);

    // Defensive egraph-canon: let substitution must not capture shadowed free var y
    const capSpec = `canon 1.0\narea cap\npub rule f(y: Int) -> Int because "Shadow." = let x = y + 1 in let y = 2 in x + y\n`;
    const capChk = checkProgram([{ file: 'cap.canon', ast: parse(capSpec, 'cap.canon', { checkFileName: false }).ast! }]);
    const capIr = getOrLowerArea(capChk.program!.areas.get('cap')!, capChk.program!);
    expect(canonicalizeIrExpr(ruleBodyToExpr(capIr.rules[0]!)!).key).not.toBe('int:5');
  });
});
