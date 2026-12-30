import { describe, expect, test } from 'bun:test';
import {
  checkProgram,
  checkSpecModelingHygiene,
  format,
  parse,
  parseCanonConfig,
} from '../src/core/index.ts';
import { getSpecHygieneRatchetKey } from '../src/core/hygiene-ratchet.ts';

function checkAndRunW538(source: string, file = 'specs/rc3_demo.canon') {
  const parsed = parse(source, file, { checkFileName: false });
  expect(parsed.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  const checked = checkProgram([{ file, ast: parsed.ast! }]);
  expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  const config = parseCanonConfig('[hygiene]\npreset = "full"\n');
  const diags = checkSpecModelingHygiene(checked.program, config).filter(d => d.code === 'W538');
  return { diags, keys: diags.map(d => getSpecHygieneRatchetKey(d)) };
}

function assertFmtIdempotent(source: string): string {
  const p1 = parse(source, 'specs/fmt_let.canon', { checkFileName: false });
  expect(p1.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  const f1 = format(p1.ast!);
  const p2 = parse(f1, 'specs/fmt_let.canon', { checkFileName: false });
  expect(p2.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  const f2 = format(p2.ast!);
  expect(f2).toBe(f1);
  return f1;
}

describe('Canon 1.0.0-rc3 Tier 1 (W538 extensions) & Tier 2 (multi-line let formatting)', () => {
  test('Check 2 (parallel_let_pipeline): detects Laros Example B plan_route_for_items and Action pre-effects, exempts linear chains', () => {
    const spec = `canon 1.0
area routing_b

pub enum Lane = lane_gen | lane_priv

pub record RouteItem {
  lane: Lane,
  ready: Bool,
  enabled: Bool,
  cost: Int
}

pub rule plan_route_for_items(items: List<RouteItem>) -> Int
  because "Computes parallel general and private route lanes."
  = let gen_ready = list_filter(items, fn(x) => x.lane == lane_gen and x.ready and x.enabled);
    let gen_sorted = list_sort_by(gen_ready, fn(x) => x.cost);
    let gen_total = list_fold(gen_sorted, 0, fn(acc, x) => acc + x.cost);
    let priv_ready = list_filter(items, fn(y) => y.lane == lane_priv and y.ready and y.enabled);
    let priv_sorted = list_sort_by(priv_ready, fn(y) => y.cost);
    let priv_total = list_fold(priv_sorted, 0, fn(acc, y) => acc + y.cost);
    gen_total + priv_total

pub rule sequential_pipeline(items: List<RouteItem>) -> Int
  because "Clean single-lane sequential pipeline."
  = let s1 = list_filter(items, fn(x) => x.ready);
    let s2 = list_filter(s1, fn(x) => x.enabled);
    let s3 = list_sort_by(s2, fn(x) => x.cost);
    let s4 = list_fold(s3, 0, fn(acc, x) => acc + x.cost);
    s4

state {
  var last_total: Int = 0
}

pub action record_totals(items: List<RouteItem>) -> Int
  because "Action with parallel let pre-effects."
{
  let g1 = list_filter(items, fn(x) => x.lane == lane_gen and x.ready and x.enabled)
  let g2 = list_fold(g1, 0, fn(acc, x) => acc + x.cost)
  let p1 = list_filter(items, fn(y) => y.lane == lane_priv and y.ready and y.enabled)
  let p2 = list_fold(p1, 0, fn(acc, y) => acc + y.cost)
  state.last_total := g2 + p2
  return next(state.last_total)
}
`;
    const { keys } = checkAndRunW538(spec, 'specs/routing_b.canon');
    expect(keys).toContain('W538|routing_b::plan_route_for_items|parallel_let_pipeline');
    expect(keys).toContain('W538|routing_b::record_totals|parallel_let_pipeline');
    expect(keys.some(k => k?.includes('sequential_pipeline'))).toBe(false);
  });

  test('Check 3 (gated_boolean_soup on GridDecl): detects 7-Bool route_plan_decision and 2-gate structural soup, exempts linear waterfalls', () => {
    const spec = `canon 1.0
area routing_grid

pub enum Decision = use_gen | use_priv | reject

-- (a) Laros Example B: 7-Bool parallel axis clusters (*_gen / *_priv)
pub grid route_plan_decision(
  has_gen: Bool,
  ok_gen: Bool,
  fast_gen: Bool,
  has_priv: Bool,
  ok_priv: Bool,
  fast_priv: Bool,
  prefer_priv: Bool
) -> Decision
  because "Routes between general and private lanes via 7 boolean flags."
{
  | has_gen | ok_gen | fast_gen | has_priv | ok_priv | fast_priv | prefer_priv | => decision |
  | false   | _      | _        | false    | _       | _         | _           | => reject   |
  | true    | true   | _        | false    | _       | _         | _           | => use_gen  |
  | true    | false  | _        | false    | _       | _         | _           | => reject   |
  | false   | _      | _        | true     | true    | _         | _           | => use_priv |
  | false   | _      | _        | true     | false   | _         | _           | => reject   |
  | true    | true   | true     | true     | true    | _         | false       | => use_gen  |
  | true    | true   | false    | true     | true    | true      | false       | => use_priv |
  | true    | true   | false    | true     | true    | false     | false       | => use_gen  |
  | true    | true   | _        | true     | true    | _         | true        | => use_priv |
  | true    | true   | _        | true     | false   | _         | _           | => use_gen  |
  | true    | false  | _        | true     | true    | _         | _           | => use_priv |
  | true    | false  | _        | true     | false   | _         | _           | => reject   |
}

-- (b) Structural 2-gate co-activation without naming clusters
pub grid opaque_two_gates(alpha: Bool, m1: Bool, m2: Bool, beta: Bool, n1: Bool, n2: Bool) -> Decision
  because "Two independent gates each gating 2 disjoint columns that co-activate."
{
  | alpha | m1    | m2    | beta  | n1    | n2    | => decision |
  | false | _     | _     | false | _     | _     | => reject   |
  | true  | true  | _     | false | _     | _     | => use_gen  |
  | true  | false | true  | false | _     | _     | => use_gen  |
  | true  | false | false | false | _     | _     | => reject   |
  | false | _     | _     | true  | true  | _     | => use_priv |
  | false | _     | _     | true  | false | true  | => use_priv |
  | false | _     | _     | true  | false | false | => reject   |
  | true  | true  | true  | true  | true  | true  | => use_priv |
  | true  | true  | true  | true  | true  | false | => use_gen  |
  | true  | true  | true  | true  | false | _     | => use_gen  |
  | true  | true  | false | true  | _     | _     | => use_priv |
  | true  | false | _     | true  | _     | _     | => reject   |
}

-- Linear 7-Bool waterfall MUST remain 100% exempt
pub grid linear_waterfall(c1: Bool, c2: Bool, c3: Bool, c4: Bool, c5: Bool, c6: Bool, c7: Bool) -> Int
  because "Clean 7-Bool linear priority waterfall."
{
  | c1    | c2    | c3    | c4    | c5    | c6    | c7    | => rank |
  | true  | _     | _     | _     | _     | _     | _     | => 1    |
  | false | true  | _     | _     | _     | _     | _     | => 2    |
  | false | false | true  | _     | _     | _     | _     | => 3    |
  | false | false | false | true  | _     | _     | _     | => 4    |
  | false | false | false | false | true  | _     | _     | => 5    |
  | false | false | false | false | false | true  | _     | => 6    |
  | false | false | false | false | false | false | true  | => 7    |
  | false | false | false | false | false | false | false | => 0    |
}
`;
    const { keys } = checkAndRunW538(spec, 'specs/routing_grid.canon');
    expect(keys).toContain('W538|routing_grid::route_plan_decision|gated_boolean_soup');
    expect(keys).toContain('W538|routing_grid::opaque_two_gates|gated_boolean_soup');
    expect(keys.some(k => k?.includes('linear_waterfall'))).toBe(false);
  });

  test('Check 6B (constant_zero_entity_fields): flags Laros Example C un-defaulted Vault and exempts defaulted / non-zero entities', () => {
    const spec = `canon 1.0
area vault_ex

pub entity Vault {
  key id: String
  label: String
  var note: Option<String>
  var tags: Set<String>
  var history: List<String>
  var meta: Map<String, String>
  var locked: Bool
}

pub entity CleanVault {
  key id: String
  label: String
  var note: Option<String> = none
  var tags: Set<String> = {}
  var history: List<String> = []
  var meta: Map<String, String> = map_of([])
  var locked: Bool = false
}

pub entity ActiveVault {
  key id: String
  label: String
  var note: Option<String>
  var tags: Set<String>
  var history: List<String>
  var meta: Map<String, String>
  var locked: Bool
}

pub action open_active(id: String, lbl: String) -> Bool
  because "Creates ActiveVault with locked=true so only 4 fields are constant zero."
{
  let v = create ActiveVault { id: id, label: lbl, note: none, tags: {}, history: [], meta: map_of([]), locked: true }
  return v.locked
}

example "vault setup"
  because "Seeds Vault and ActiveVault with zero literals."
{
  given v = create Vault { id: "v1", label: "main", note: none, tags: {}, history: [], meta: map_of([]), locked: false }
  given c = create CleanVault { id: "c1", label: "clean" }
  given a = create ActiveVault { id: "a1", label: "act", note: none, tags: {}, history: [], meta: map_of([]), locked: false }
  expect v.locked == false
  expect c.locked == false
  expect a.locked == false
}
`;
    const { keys } = checkAndRunW538(spec, 'specs/vault_ex.canon');
    expect(keys).toContain('W538|vault_ex::Vault|constant_zero_entity_fields');
    expect(keys.some(k => k?.includes('CleanVault'))).toBe(false);
    expect(keys.some(k => k?.includes('ActiveVault'))).toBe(false);
  });

  test('Check 1 (canon fmt): formats multi-line let spines cleanly and idempotently while keeping short single lets inline', () => {
    const messy = `canon 1.0

area fmt_let

pub rule multi_let(x: Int) -> Int
  because "Formats k >= 2 let spine onto indented lines."
  = let a = x + 1; let b = a * 2; let c = b + 3; c * 4

pub rule short_single_let(x: Int) -> Int
  because "Keeps short single let inline."
  = let a = x + 1; a * 2

pub rule long_single_let(alpha_value: Int, beta_value: Int, gamma_value: Int, delta_value: Int) -> Int
  because "Breaks single let exceeding 100 columns."
  = let combined_result = alpha_value + beta_value + gamma_value + delta_value + 1000; combined_result + alpha_value + beta_value

pub rule multiline_rhs_let(flag: Bool) -> Int
  because "Breaks let when RHS spans multiple lines."
  = let picked = match flag {
    | true => 1
    | false => 2
  }; picked + 10
`;
    const formatted = assertFmtIdempotent(messy);

    expect(formatted).toContain(
      [
        '  = let a = x + 1;',
        '  let b = a * 2;',
        '  let c = b + 3;',
        '  c * 4',
      ].join('\n'),
    );
    expect(formatted).toContain('  = let a = x + 1; a * 2\n');
    expect(formatted).toContain(
      [
        '  = let combined_result = alpha_value + beta_value + gamma_value + delta_value + 1000;',
        '  combined_result + alpha_value + beta_value',
      ].join('\n'),
    );
    expect(formatted).toContain(
      [
        '  = let picked = match flag {',
        '    | true => 1',
        '    | false => 2',
        '  };',
        '  picked + 10',
      ].join('\n'),
    );
  });
});
