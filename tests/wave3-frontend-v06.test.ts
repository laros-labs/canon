import { describe, expect, test } from 'bun:test';
import { checkProgram, format, lowerProgram, parse } from '../src/core/index.ts';

function parseAndCheckAll(files: readonly { readonly file: string; readonly source: string }[]) {
  const parsed = files.map((f) => {
    const res = parse(f.source, f.file);
    expect(res.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    expect(res.ast).not.toBeNull();
    return { file: f.file, ast: res.ast! };
  });
  return { parsed, check: checkProgram(parsed) };
}

describe('Wave 3A frontend: Unit 6H reads & cross-area composition', () => {
  test('parses, formats idempotently, and checks reads with entity, state, rule, check, query imports', () => {
    const areaA = `canon 0.8

area tenancy

entity Vault bound 3 {
  static owner_id: String
  var locked: Bool
}

state {
  global_frozen: Bool = false,
}

rule is_vault_usable(v: Vault) -> Bool
  because "A vault is usable unless locked or globally frozen."
  = not v.locked and not state.global_frozen

check require_unlocked(v: Vault) ! String
  because "Rejects locked vaults."
{
  refuse when v.locked => "vault_locked"
}

query read_vault_state(v: Vault) -> Bool ! String
  because "Inspects vault state."
{
  check require_unlocked(v)
  return is_vault_usable(v)
}

action make_vault(id: String) -> Vault
  because "Creates an unlocked vault."
{
  let v = create Vault { owner_id: id, locked: false }
  return v
}
`;
    const areaB = `canon 0.8

area egress
  reads tenancy

use tenancy::{ Vault, is_vault_usable, read_vault_state, require_unlocked }

state {
  attempts: Int = 0
}

action send(v: Vault) -> Bool ! String
  because "Forwards data only when tenancy allows it."
{
  requires not tenancy::state.global_frozen
  check require_unlocked(v)
  let ok_state = is_vault_usable(v)
  state.attempts := state.attempts + 1
  return ok_state and next(state.attempts) > 0
}

law reads_preserves_check [reachable]
  because "Reading foreign query stays consistent."
{
  for any step send(v) -> res:
    v in instances(tenancy::Vault) implies (is_ok(res) or is_err(res))
}
`;
    const pA = parse(areaA, 'tenancy.canon');
    const pB = parse(areaB, 'egress.canon');
    expect(pA.diagnostics).toEqual([]);
    expect(pB.diagnostics).toEqual([]);
    expect(format(pB.ast!)).toBe(areaB);

    const res = checkProgram([
      { file: 'tenancy.canon', ast: pA.ast! },
      { file: 'egress.canon', ast: pB.ast! },
    ]);
    const nonDead = res.diagnostics.filter((d) => d.code !== 'W412' && d.code !== 'E405');
    expect(nonDead).toEqual([]);
  });

  test('detects reads cycles (E229) and self-reads (E229)', () => {
    const a = `canon 0.8
area alpha
  reads beta
`;
    const b = `canon 0.8
area beta
  reads alpha
`;
    const selfSpec = `canon 0.8
area solo
  reads solo
`;
    const res1 = parseAndCheckAll([
      { file: 'alpha.canon', source: a },
      { file: 'beta.canon', source: b },
    ]);
    expect(res1.check.diagnostics.some((d) => d.code === 'E229')).toBe(true);

    const res2 = parseAndCheckAll([{ file: 'solo.canon', source: selfSpec }]);
    expect(res2.check.diagnostics.some((d) => d.code === 'E229')).toBe(true);
  });

  test('enforces E220 without reads and E216 on cross-area mutations even with reads', () => {
    const base = `canon 0.8
area data_area
entity Bucket bound 2 {
  var public_read: Bool
}
state {
  enabled: Bool = true,
}
check bucket_open(b: Bucket) ! String because "Must be open." {
  refuse when not b.public_read => "closed"
}
action make_bucket() -> Bucket because "mk" {
  let b = create Bucket { public_read: true }
  return b
}
`;
    const badNoReads = `canon 0.8
area consumer_no_reads
use data_area::Bucket
action poke(b: Bucket) -> Bool because "bad" {
  return data_area::state.enabled and b.public_read
}
`;
    const resNoReads = parseAndCheckAll([
      { file: 'data_area.canon', source: base },
      { file: 'consumer_no_reads.canon', source: badNoReads },
    ]);
    expect(resNoReads.check.diagnostics.filter((d) => d.code === 'E220').length).toBeGreaterThanOrEqual(2);

    const badMutateWithReads = `canon 0.8
area consumer_reads
  reads data_area
use data_area::Bucket
action mutate_foreign(b: Bucket) because "forbidden" {
  let nb = create data_area::Bucket { public_read: false }
  b.public_read := false
  data_area::state.enabled := false
  destroy b
}
`;
    const resMutate = parseAndCheckAll([
      { file: 'data_area.canon', source: base },
      { file: 'consumer_reads.canon', source: badMutateWithReads },
    ]);
    const e216 = resMutate.check.diagnostics.filter((d) => d.code === 'E216');
    expect(e216.length).toBe(4);
  });
});

describe('Wave 3A frontend: Unit 6I callables, pre-effects, @tag laws & IR lowering', () => {
  test('parses, formats, checks, and lowers check, effect, query, env action, @tag, create_each, create..when, choose', () => {
    const src = `canon 0.8

area billing

enum Err = denied | quota_exceeded | bad_scope

enum Scope = read_scope | write_scope

entity Slot bound 6 {
  static key: Scope
  var active: Bool
}

state {
  audit_count: Int = 0
}

check check_scope(s: Scope) ! Err
  because "Shared scope refusal guard."
{
  let forbidden = write_scope
  refuse when s == forbidden => bad_scope
}

effect bump_audit(delta: Int)
  because "Shared audit counter update."
{
  state.audit_count := state.audit_count + delta
}

@scoped query inspect_scope(s: Scope) -> Bool ! Err
  because "Read-only query checking scope."
{
  check check_scope(s)
  return state.audit_count >= 0
}

@scoped action provision(s: Scope, batch: Set<Scope>, toggle: Bool) -> Int ! Err
  because "Exercises interleaved pre-effects, create_each, create when, choose, effect, and return next."
{
  check check_scope(s)
  let pick = choose w in batch where w == read_scope
  refuse when not toggle => denied
  let created = create_each k in batch => Slot {
    key: k,
    active: true,
  }
  let opt_slot = create Slot {
    key: pick,
    active: false,
  } when toggle
  effect bump_audit(1)
  return next(state.audit_count)
}

env action tick_audit()
  because "Background audit environment transition."
{
  effect bump_audit(2)
}

law scoped_refusal_matrix [reachable on @scoped]
  because "Uniformly constrains all @scoped actions and queries."
{
  for any step(s: Scope) -> res:
    s == write_scope implies res == err(bad_scope)
}

example "query and action smoke check"
  because "Demonstrates parser + IR lowering compatibility."
{
  step q = inspect_scope(write_scope)
  expect q == err(bad_scope)
}
`;
    const p = parse(src, 'billing.canon');
    expect(p.diagnostics).toEqual([]);
    expect(format(p.ast!)).toBe(src);

    const chk = checkProgram([{ file: 'billing.canon', ast: p.ast! }]);
    const errs = chk.diagnostics.filter((d) => d.severity === 'error');
    expect(errs).toEqual([]);

    const ir = lowerProgram(chk.program).areas.get('billing')!;
    expect(ir.queries.length).toBe(1);
    expect(ir.queries[0]!.preEffects.map((x) => x.kind)).toEqual(['let_expr', 'let_expr', 'refuse']);
    const prov = ir.actions.find((a) => a.name === 'provision')!;
    expect(prov.isEnv).toBe(false);
    expect(prov.tags).toEqual(['scoped']);
    expect(prov.hasChoose).toBe(true);
    expect(prov.preEffects.map((x) => x.kind)).toEqual([
      'let_expr',
      'let_expr',
      'refuse',
      'choose',
      'refuse',
      'create_each',
      'create',
    ]);
    expect(prov.effects[0]?.kind).toBe('block');
    const tick = ir.actions.find((a) => a.name === 'tick_audit')!;
    expect(tick.isEnv).toBe(true);
    const law = ir.laws.find((l) => l.name === 'scoped_refusal_matrix')!;
    expect(law.tagTargets).toEqual(['scoped']);
    const stepQ = law.quantifiers[0]!;
    expect(stepQ.kind).toBe('step');
    if (stepQ.kind === 'step') {
      expect(stepQ.targets?.map((t) => `${t.kind}:${t.name}`)).toEqual(['query:inspect_scope', 'action:provision']);
    }
  });

  test('rejects invalid callable phase constructs (E228), duplicate choose (E202), and bad @tag steps (E201/E205)', () => {
    const badSrc = `canon 0.8

area phase_errs

enum Err = a_err
enum Role = admin | user

entity Item bound 2 {
  var v: Int
}

state {
  x: Int = 0,
}

check bad_check() ! Err
  because "Cannot mutate or allocate or return."
{
  requires state.x >= 0
  let i = create Item { v: 1 }
  x := 1
  return 0
}

effect bad_effect(it: Item)
  because "Cannot have requires, pre-effects, or return."
{
  requires it.v >= 0
  let z = 1
  refuse when z > 0 => a_err
  it.v := 2
  return 1
}

@t1
query bad_query(r: Role) -> Int ! Err
  because "Cannot allocate, mutate, or read next."
{
  let it = create Item { v: 1 }
  let c = choose p: Role
  it.v := 2
  return next(state.x)
}

@t1
action dup_choose(r: Role) -> Role
  because "Duplicate choose binder and bad effect write."
{
  let a = choose p: Role
  let b = choose p in {admin, user}
  state.x := 1
  state.x := 2
  return a
}

law bad_unnamed_step [reachable]
  because "Unnamed step(...) requires on @tag."
{
  for any step(r: Role) -> res:
    true
}

law bad_tag_target [reachable on @missing]
  because "Unknown tag."
{
  for any step(r: Role) -> res:
    true
}

law bad_step_prefix [reachable on @t1]
  because "Arity mismatch."
{
  for any step(r: Role, extra: Int) -> res:
    true
}
`;
    const p = parse(badSrc, 'phase_errs.canon');
    expect(p.ast).not.toBeNull();
    const res = checkProgram([{ file: 'phase_errs.canon', ast: p.ast! }]);
    const codes = new Set(res.diagnostics.map((d) => d.code));
    expect(codes.has('E228')).toBe(true);
    expect(codes.has('E202')).toBe(true);
    expect(codes.has('E215')).toBe(true);
    expect(codes.has('E201')).toBe(true);
    expect(codes.has('E205')).toBe(true);
  });
});
