import { describe, expect, test } from 'bun:test';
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
import { generateOracleCode } from '../src/targets/ts/emitter.ts';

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

describe('Part-B Laros spec hygiene & codegen calibrations', () => {
  test('1. TS oracle hoists shared top-level _chk_rf_<Type> helper instead of re-inlining across pub rules', () => {
    const spec = `canon 1.0
area shared_rf
pub type Tag = String(len: 1..16)
pub rec record Inner depth 3 {
  label: Tag,
  count: Int(min: 0, max: 100),
  child: Option<Inner>,
}
pub rule id_a(v: Inner) -> Inner because "Pass through A." = v
pub rule id_b(v: Inner) -> Inner because "Pass through B." = v
pub rule id_c(v: Inner) -> Inner because "Pass through C." = v
`;
    const ast = parse(spec, 'shared_rf.canon', { checkFileName: false }).ast!;
    const checked = checkProgram([{ file: 'shared_rf.canon', ast }]);
    expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const area = checked.program!.areas.get('shared_rf')!;
    const tsCode = generateOracleCode(area, checked.program!);
    const defs = tsCode.match(/^function _chk_rf_Inner\b/gm) ?? [];
    const calls = tsCode.match(/\b_chk_rf_Inner\(/g) ?? [];
    expect(defs.length).toBe(1);
    expect(calls.length).toBeGreaterThanOrEqual(3);
  });

  test('2. W528 detects record_lit projection + fixed literal-list exists unrolling', () => {
    const spec = `canon 1.0
area seals
pub record Holder { active: Bool }
pub record Row { holders: List<Holder> }
pub rule is_active(h: Holder) -> Bool because "Active check." = h.active
pub rule seals_on_write(r: Row) -> Bool
  because "Row seals when any holder is active."
  = exists(h in r.holders: is_active(h))
law seals_two [pure] because "Recites seals_on_write on literal list." {
  for any h1: Holder, h2: Holder:
    seals_on_write(Row { holders: [h1, h2] }) == (is_active(h1) or is_active(h2))
}
`;
    const w528 = runHygiene({ 'seals.canon': spec }).filter(d => d.code === 'W528');
    expect(
      w528.some(d => d.message.includes('seals_two')),
      w528.map(d => d.message).join('\n'),
    ).toBe(true);
  });

  test('3. W528 detects reflexive 0-call tautologies (x == x, p implies p, p or not p)', () => {
    const spec = `canon 1.0
area taut
law eq_self [pure] because "Reflexive equality." {
  for any x: Int: x == x
}
law imp_self [pure] because "Reflexive implication." {
  for any p: Bool: p implies p
}
law excluded_mid [pure] because "Law of excluded middle." {
  for any p: Bool: p or not p
}
`;
    const msgs = runHygiene({ 'taut.canon': spec })
      .filter(d => d.code === 'W528')
      .map(d => d.message)
      .join('\n');
    expect(msgs).toContain('eq_self');
    expect(msgs).toContain('imp_self');
    expect(msgs).toContain('excluded_mid');
  });

  test('4. W515 flags cross-area >=6-node domain clones and ignores unrelated generic Int/Bool predicates', () => {
    const aDomain = `canon 1.0
area standing_a
pub enum Standing = active | replaced | lost | ended
pub rule is_retired_standing(s: Option<Standing>) -> Bool
  because "Retired standing on Option."
  = s == some(replaced) or s == some(lost) or s == some(ended)
`;
    const bDomain = `canon 1.0
area standing_b
use standing_a::{ Standing }
pub rule standing_is_retired(st: Standing) -> Bool
  because "Retired standing via match."
  = match st {
      | replaced => true
      | lost => true
      | ended => true
      | active => false
    }
`;
    const domDiags = runHygiene(
      { 'standing_a.canon': aDomain, 'standing_b.canon': bDomain },
      `[hygiene.clones]\nmode = "all"\nmin_canon_nodes = 20\n[hygiene.specs]\nstrictness = "warn"\n`,
    );
    expect(
      domDiags.some(d => d.code === 'W515'),
      domDiags.map(d => `${d.code}: ${d.message}`).join('\n'),
    ).toBe(true);

    const aGen = `canon 1.0\narea gen_a\npub rule p_a(x: Int, y: Bool) -> Bool because "Generic A." = (x >= 0 and x <= 10 and y) or (x > 20 and not y)\n`;
    const bGen = `canon 1.0\narea gen_b\npub rule p_b(a: Int, b: Bool) -> Bool because "Generic B." = (a >= 0 and a <= 10 and b) or (a > 20 and not b)\n`;
    const genDiags = runHygiene(
      { 'gen_a.canon': aGen, 'gen_b.canon': bGen },
      `[hygiene.clones]\nmode = "all"\nmin_canon_nodes = 20\n[hygiene.specs]\nstrictness = "warn"\n`,
    );
    expect(genDiags.filter(d => d.code === 'W515')).toEqual([]);
  });

  test('5. W531 skips sibling-subset expansion when parent enum product exceeds 256 (9^3 = 729)', () => {
    const spec = `canon 1.0
area big_enum
pub enum Role = r0 | r1 | r2 | r3 | r4 | r5 | r6 | r7 | r8
  subset Low = r0 | r1 | r2
  subset Mid = r3 | r4 | r5
  subset High = r6 | r7 | r8
pub rule leq_role(a: Role, b: Role) -> Bool because "Order check." = a == b or (a == r0 and b != r0)
law low_trans [pure] because "Transitivity over Low subset." {
  for any a: Low, b: Low, c: Low: (leq_role(a, b) and leq_role(b, c)) implies leq_role(a, c)
}
law mid_trans [pure] because "Transitivity over Mid subset." {
  for any a: Mid, b: Mid, c: Mid: (leq_role(a, b) and leq_role(b, c)) implies leq_role(a, c)
}
`;
    expect(runHygiene({ 'big_enum.canon': spec }).filter(d => d.code === 'W531')).toEqual([]);
  });

  test('6. W533 uses dynamic onTraceHit branch coverage so distinct branches are not redundant', () => {
    const spec = `canon 1.0
area branches
state { score: Int = 0 }
action apply(x: Int) because "Branch on threshold." {
  if x >= 10 {
    state.score := state.score + 100
  } else {
    state.score := state.score + x
  }
}
example "small branch" because "Takes else branch." {
  step apply(2)
  expect state.score == 2
}
example "large branch" because "Takes then branch." {
  step apply(15)
  expect state.score == 100
}
`;
    expect(runHygiene({ 'branches.canon': spec }).filter(d => d.code === 'W533')).toEqual([]);
  });

  test('7. W529 subtracts shared mixins, detects cross-area record twins, and flags prod binds_fn shadow islands', () => {
    const mixinSpec = `canon 1.0
area slot_mix
record SlotMeta {
  f01: Int, f02: Int, f03: Int, f04: Int, f05: Int,
  f06: Int, f07: Int, f08: Int, f09: Int, f10: Int,
  f11: Int, f12: Int, f13: Int, f14: Int,
}
pub record SlotA { ...SlotMeta, alpha: String, beta: Bool }
pub record SlotB { ...SlotMeta, gamma: Int, delta: String }
`;
    const mixTwins = runHygiene({ 'slot_mix.canon': mixinSpec }).filter(d => d.code === 'W529' && d.message.includes('shadow twin'));
    expect(mixTwins).toEqual([]);

    const up = `canon 1.0\narea up\npub record BaseRec { a: Int, b: String, c: Bool, d: Int, e: String }\n`;
    const down = `canon 1.0\narea down\nuse up::{ BaseRec }\npub record CopyRec { a: Int, b: String, c: Bool, d: Int, e: String }\npub rule use_base(x: BaseRec) -> Int because "Keep import live." = x.a\n`;
    const crossDiags = runHygiene({ 'up.canon': up, 'down.canon': down }).filter(d => d.code === 'W529');
    expect(
      crossDiags.some(d => d.message.includes('CopyRec') && d.message.includes('shadow twin')),
      crossDiags.map(d => d.message).join('\n'),
    ).toBe(true);

    const prodBind = `canon 1.0
area prod_island
  binds fn helper_impl(x: Int) -> Int = "src/prod.ts"::helperImpl
enum IslandEnum = ie_a | ie_b
rule island_rule(e: IslandEnum) -> Int because "Only used with prod binds fn." = match e { | ie_a => 1 | ie_b => 2 }
law island_bridge [pure] because "Does not keep prod_island alive." {
  for any e: IslandEnum:
    helper_impl(island_rule(e)) >= 1
}
`;
    const prodDiags = runHygiene({ 'prod_island.canon': prodBind }).filter(d => d.code === 'W529');
    expect(
      prodDiags.some(d => d.message.includes('IslandEnum')),
      prodDiags.map(d => d.message).join('\n'),
    ).toBe(true);
    expect(
      prodDiags.some(d => d.message.includes('island_rule')),
      prodDiags.map(d => d.message).join('\n'),
    ).toBe(true);
  });

  test('8. W529 superset containment (>=0.85) catches un-factored cross-area record copies and passes with mixin', () => {
    const up = `canon 1.0\narea hdr_up\npub record StreamHeaderBody { stream_id: String, author: String, seq: Int, created_at: Int, prev_hash: String }\n`;
    const copy = `canon 1.0\narea hdr_down\nuse hdr_up::{ StreamHeaderBody }\npub record L3StreamHeaderBody { stream_id: String, author: String, seq: Int, created_at: Int, prev_hash: String, f6: Int, f7: Int, f8: Int, f9: Int, f10: Int, f11: Int, f12: Int }\npub rule use_hdr(h: StreamHeaderBody) -> Int because "Keep import live." = h.seq\n`;
    const dCopy = runHygiene({ 'hdr_up.canon': up, 'hdr_down.canon': copy }).filter(d => d.code === 'W529');
    expect(
      dCopy.some(d => d.message.includes('L3StreamHeaderBody') && d.message.includes('copy 100%')),
      dCopy.map(d => d.message).join('\n'),
    ).toBe(true);

    const mixed = `canon 1.0\narea hdr_down\nuse hdr_up::{ StreamHeaderBody }\npub record L3StreamHeaderBody { ...StreamHeaderBody, f6: Int, f7: Int, f8: Int, f9: Int, f10: Int, f11: Int, f12: Int }\n`;
    const dMix = runHygiene({ 'hdr_up.canon': up, 'hdr_down.canon': mixed }).filter(d => d.code === 'W529');
    expect(dMix).toEqual([]);
  });

  test('9. W528 exempts isolated non-interference slice laws while flagging multi-slice branch recitations', () => {
    const spec = `canon 1.0
area slices
pub enum Privacy = public | private | secret
pub enum AnswerVis = door_visible | door_not_available
pub enum Badge = contested | unsupported | supported
pub rule door_answer_visibility(p: Privacy, allow_priv: Bool, types_ok: Bool) -> AnswerVis
  because "Control answer visibility."
  = if p == secret then door_not_available else if p == private and not allow_priv then door_not_available else if not types_ok then door_not_available else door_visible
pub rule raw_source_superseded(vis: Bool, has_sup: Bool, flag_a: Bool, flag_b: Bool) -> Bool
  because "Determine whether visible source is superseded."
  = if not vis then false else if not has_sup then false else if flag_a and flag_b then true else if flag_a or flag_b then has_sup else false
pub rule resolve_epistemic_badge(has_c: Bool, has_u: Bool, flag_a: Bool, flag_b: Bool) -> Badge
  because "Priority badge resolver."
  = if has_c then contested else if has_u then unsupported else if flag_a and flag_b then supported else supported
law door_secret_never_crosses_answer [pure] because "Isolated secret non-interference." {
  for any allow_priv: Bool, types_ok: Bool:
    door_answer_visibility(secret, allow_priv, types_ok) == door_not_available
}
law hidden_superseder_never_creates_search_oracle [pure] because "Isolated hidden superseder guard." {
  for any has_sup: Bool, flag_a: Bool, flag_b: Bool:
    not raw_source_superseded(false, has_sup, flag_a, flag_b)
}
law badge_contested_dominates [pure] because "Slice 1 on badge resolver." {
  for any has_u: Bool, flag_a: Bool, flag_b: Bool:
    resolve_epistemic_badge(true, has_u, flag_a, flag_b) == contested
}
law badge_unsupported_dominates_below [pure] because "Slice 2 on badge resolver." {
  for any flag_a: Bool, flag_b: Bool:
    resolve_epistemic_badge(false, true, flag_a, flag_b) == unsupported
}
`;
    const w528 = runHygiene({ 'slices.canon': spec })
      .filter(d => d.code === 'W528')
      .map(d => d.message)
      .join('\n');
    expect(w528).not.toContain('door_secret_never_crosses_answer');
    expect(w528).not.toContain('hidden_superseder_never_creates_search_oracle');
    expect(w528).toContain('badge_contested_dominates');
    expect(w528).toContain('badge_unsupported_dominates_below');
  });

  test('10. W528 tightens mid-name _live_/_bound_ regex and unrolls literal-list exists / list_any', () => {
    const spec = `canon 1.0
area unroll
pub record Holder { active: Bool }
pub record Row { holders: List<Holder> }
pub rule is_active(h: Holder) -> Bool because "Active holder check." = h.active
pub rule check_lease(tok: Int, vault: Int) -> Bool because "Lease rule." = tok > 0 and vault >= tok
pub rule seals_via_exists(r: Row) -> Bool because "Exists check." = exists(h in r.holders: is_active(h))
pub rule seals_via_list_any(r: Row) -> Bool because "List any check." = list_any(r.holders, fn(h) => is_active(h))
law lease_requires_live_space_token_and_vault_bound [pure] because "Legitimate mid-name live and bound." {
  for any tok: Int, vault: Int:
    check_lease(tok, vault) implies vault > 0
}
law live_lease_check [pure] because "Leading live fake parity." {
  for any tok: Int, vault: Int:
    check_lease(tok, vault) implies vault >= 0
}
law lease_matches_spec [pure] because "Fake matches parity." {
  for any tok: Int, vault: Int:
    check_lease(tok, vault) implies vault >= 0
}
law seals_two_exists_neutral [pure] because "Neutral name unrolling exists." {
  for any a1: Bool, a2: Bool:
    seals_via_exists(Row { holders: [Holder { active: a1 }, Holder { active: a2 }] }) == (a1 or a2)
}
law seals_two_list_any_neutral [pure] because "Neutral name unrolling list_any." {
  for any a1: Bool, a2: Bool:
    seals_via_list_any(Row { holders: [Holder { active: a1 }, Holder { active: a2 }] }) == (a1 or a2)
}
`;
    const w528 = runHygiene({ 'unroll.canon': spec })
      .filter(d => d.code === 'W528')
      .map(d => d.message)
      .join('\n');
    expect(w528).not.toContain('lease_requires_live_space_token_and_vault_bound');
    expect(w528).toContain('live_lease_check');
    expect(w528).toContain('lease_matches_spec');
    expect(w528).toContain('seals_two_exists_neutral');
    expect(w528).toContain('seals_two_list_any_neutral');
  });
});
