import { describe, expect, test } from 'bun:test';
import { getSpecHygieneRatchetKey } from '../src/core/hygiene-ratchet.ts';
import { checkExamplesWitnessHygiene } from '../src/core/hygiene/examples-witness.ts';
import { checkProgram, parse, parseCanonConfig, type CheckedFileInput } from '../src/core/index.ts';

function checkSpec(src: string, file: string, configToml = '') {
  const parsed = parse(src, file, { checkFileName: false });
  const pErrs = parsed.diagnostics.filter(d => d.severity === 'error');
  expect(pErrs, pErrs.map(d => `${d.code}: ${d.message}`).join('\n')).toEqual([]);
  const checked = checkProgram([{ file, ast: parsed.ast! } as CheckedFileInput]);
  const cErrs = checked.diagnostics.filter(d => d.severity === 'error');
  expect(cErrs, cErrs.map(d => `${d.code}: ${d.message}`).join('\n')).toEqual([]);
  const cfg = parseCanonConfig(`[project]\nspec_version = "1.0"\n\n[hygiene.specs]\nexample_bloat = "warn"\nwitness_redundancy = "warn"\n${configToml}`);
  return { checked, diags: checkExamplesWitnessHygiene(checked.program, cfg) };
}

describe('RC3 Example Hygiene (#121): W533 grid_recitation & W532 extensions', () => {
  test('Check 4 (W533 grid_recitation): flags single-example ground grid dump; exempts prose @["..."] and extern/binds fn grids', () => {
    const base = `canon 1.0
area grid_recite

enum Tier = | free | pro | ent
enum Region = | us | eu

grid price_tier(t: Tier, r: Region) -> Int
  because "Exhaustive tier pricing table."
{
  | t    | r  | => price |
  | free | us | => 0     |
  | free | eu | => 0     |
  | pro  | us | => 10    |
  | pro  | eu | => 12    |
  | ent  | us | => 50    |
  | ent  | eu | => 55    |
}

example "Recite all price rows" because "Grid dump." {
  expect price_tier(free, us) == 0
  expect price_tier(free, eu) == 0
  expect price_tier(pro, us) == 10
  expect price_tier(pro, eu) == 12
  expect price_tier(ent, us) == 50
  expect price_tier(ent, eu) == 55
}
`;
    const r1 = checkSpec(base, 'grid_recite.canon');
    expect(r1.diags.some(d => d.code === 'W533' && getSpecHygieneRatchetKey(d)?.includes('grid_recitation'))).toBe(true);

    // Prose-embedded via @["..."] must be exempt.
    const withProse = `${base}\nprose {\n  See @["Recite all price rows"] for pricing.\n}\n`;
    const r2 = checkSpec(withProse, 'grid_recite.canon');
    expect(r2.diags.some(d => d.code === 'W533')).toBe(false);

    // Grid calling an extern fn must be exempt.
    const withExtern = `canon 1.0
area grid_ext

extern fn ext_rate(k: Int) -> Int
  because "External tariff lookup."

enum Tier = | free | pro | ent
enum Region = | us | eu

grid price_tier(t: Tier, r: Region) -> Int
  because "Delegates to external tariff lookup."
{
  | t    | r  | => price       |
  | free | us | => ext_rate(0) |
  | free | eu | => ext_rate(1) |
  | pro  | us | => ext_rate(2) |
  | pro  | eu | => ext_rate(3) |
  | ent  | us | => ext_rate(4) |
  | ent  | eu | => ext_rate(5) |
}

example "Recite external price rows" because "External grid." {
  given fn ext_rate(0) = 0
  given fn ext_rate(1) = 1
  given fn ext_rate(2) = 2
  given fn ext_rate(3) = 3
  given fn ext_rate(4) = 4
  given fn ext_rate(5) = 5
  expect price_tier(free, us) == 0
  expect price_tier(free, eu) == 1
  expect price_tier(pro, us) == 2
  expect price_tier(pro, eu) == 3
  expect price_tier(ent, us) == 4
  expect price_tier(ent, eu) == 5
}
`;
    const r3 = checkSpec(withExtern, 'grid_ext.canon');
    expect(r3.diags.some(d => d.code === 'W533')).toBe(false);
  });

  test('Check 5A (W532 mixed_stateful_pure_dump): flags >= 6 disconnected pure expects in stateful example; exempts tainted expects', () => {
    const mixed = `canon 1.0
area mixed_ex

state {
  counter: Int = 0,
}

action bump(n: Int) -> Int
  because "Increment counter."
{
  let next_c = state.counter + n
  state.counter := next_c
  return next_c
}

rule dbl(x: Int) -> Int
  because "Pure helper."
  = x * 2

law dbl_zero [pure]
  because "Double equals self plus self."
{
  for any x: Int:
  dbl(x) == x + x
}

example "Mixed stateful and pure dump" because "Mixed." {
  step res = bump(1)
  expect res == 1
  expect dbl(1) == 2
  expect dbl(2) == 4
  expect dbl(3) == 6
  expect dbl(4) == 8
  expect dbl(5) == 10
  expect dbl(6) == 12
}
`;
    const r1 = checkSpec(mixed, 'mixed_ex.canon');
    expect(r1.diags.some(d => d.code === 'W532' && getSpecHygieneRatchetKey(d)?.includes('mixed_stateful_pure_dump'))).toBe(true);

    // Tainted expects (depending on step binder via let) must NOT trigger mixed_stateful_pure_dump.
    const connected = `canon 1.0
area conn_ex

state {
  counter: Int = 0,
}

action bump(n: Int) -> Int
  because "Increment counter."
{
  let next_c = state.counter + n
  state.counter := next_c
  return next_c
}

rule dbl(x: Int) -> Int
  because "Pure helper."
  = x * 2

example "Connected stateful scenario" because "Connected." {
  step res = bump(1)
  let d = dbl(res)
  expect res == 1
  expect d == 2
  expect d > 0
  expect d != 3
  expect d < 10
  expect d + res == 3
  expect dbl(d) == 4
}
`;
    const r2 = checkSpec(connected, 'conn_ex.canon');
    expect(r2.diags.some(d => d.code === 'W532' && getSpecHygieneRatchetKey(d)?.includes('mixed_stateful_pure_dump'))).toBe(false);
  });

  test('Check 5B (W532 unbacked_pure_sweep_or_grab_bag): flags composite sweep, order-literal sweep, grab bag; exempts law-backed, prose, extern', () => {
    // (a) Composite literal sweep on unbacked non-finite rule.
    const compSweep = `canon 1.0
area sweep_comp

record Pt { x: Int, y: Int }

rule score(p: Pt, factor: Int) -> Int
  because "Score point."
  = (p.x + p.y) * factor

example "Score composite sweep" because "Sweep." {
  expect score(Pt { x: 1, y: 2 }, 3) == 9
  expect score(Pt { x: 2, y: 3 }, 4) == 20
  expect score(Pt { x: 4, y: 5 }, 2) == 18
}
`;
    expect(checkSpec(compSweep, 'sweep_comp.canon').diags.some(d => d.code === 'W532' && getSpecHygieneRatchetKey(d)?.includes('unbacked_pure_sweep_or_grab_bag'))).toBe(true);

    // Law-backed exemption.
    const lawBacked = `${compSweep}\nlaw score_comm [pure]\n  because "Commutative in x and y."\n{\n  for any a: Int, b: Int, f: Int:\n  score(Pt { x: a, y: b }, f) == score(Pt { x: b, y: a }, f)\n}\n`;
    expect(checkSpec(lawBacked, 'sweep_comp.canon').diags.some(d => d.code === 'W532')).toBe(false);

    // Prose-embedded exemption.
    const proseBacked = `${compSweep}\nprose {\n  See @["Score composite sweep"] for sample scoring.\n}\n`;
    expect(checkSpec(proseBacked, 'sweep_comp.canon').diags.some(d => d.code === 'W532')).toBe(false);

    // (a) Ordering literal sweep (>= 4 distinct non-trivial numeric literals).
    const ordSweep = `canon 1.0
area sweep_ord

rule calc(a: Int, b: Int) -> Int
  because "Sum."
  = a + b

example "Order sweep" because "Order." {
  expect calc(2, 3) > 4
  expect calc(5, 6) >= 11
  expect calc(7, 8) < 20
}
`;
    expect(checkSpec(ordSweep, 'sweep_ord.canon').diags.some(d => d.code === 'W532' && getSpecHygieneRatchetKey(d)?.includes('unbacked_pure_sweep_or_grab_bag'))).toBe(true);

    // Extern fn exemption.
    const extSweep = `canon 1.0
area sweep_ext

extern fn ext_calc(a: Int, b: Int) -> Int
  because "External calc."

rule calc(a: Int, b: Int) -> Int
  because "Calls extern."
  = ext_calc(a, b)

example "Extern order sweep" because "External." {
  given fn ext_calc(2, 3) = 5
  given fn ext_calc(5, 6) = 11
  given fn ext_calc(7, 8) = 15
  expect calc(2, 3) > 4
  expect calc(5, 6) >= 11
  expect calc(7, 8) < 20
}
`;
    expect(checkSpec(extSweep, 'sweep_ext.canon').diags.some(d => d.code === 'W532')).toBe(false);

    // (b) Grab bag: 0 steps, 0 lets, 8 expects across 4 distinct local pure callables with >= 2 unbacked.
    const grabBag = `canon 1.0
area grab_bag

rule f1(x: Int) -> Int because "Add one to input." = x + 1
rule f2(x: Int) -> Int because "Add two to input." = x + 2
rule f3(x: Int) -> Int because "Add three to input." = x + 3
rule f4(x: Int) -> Int because "Add four to input." = x + 4

example "Pure grab bag" because "Grab bag." {
  expect f1(0) == 1
  expect f1(1) == 2
  expect f2(0) == 2
  expect f2(1) == 3
  expect f3(0) == 3
  expect f3(1) == 4
  expect f4(0) == 4
  expect f4(1) == 5
}
`;
    expect(checkSpec(grabBag, 'grab_bag.canon').diags.some(d => d.code === 'W532' && getSpecHygieneRatchetKey(d)?.includes('unbacked_pure_sweep_or_grab_bag'))).toBe(true);
  });

  test('Check 6A (W532 redundant_given_defaults): flags assigned create repeating >= 3 defaults; exempts typed given', () => {
    const spec = `canon 1.0
area vault_defs

entity Vault {
  key id: Int
  locked: Bool = false
  note: Option<String> = none
  tags: List<String> = []
  retries: Int = 0
}

action touch(v: Vault) -> Int
  because "Touch vault."
{
  return v.retries
}

example "Redundant assigned create" because "Redundant defaults." {
  given v = create Vault {
    id: 1,
    locked: false,
    note: none,
    tags: [],
    retries: 0,
  }
  step r = touch(v)
  expect r == 0
}

example "Typed given exempt" because "Typed given." {
  given v: Vault {
    id: 2,
    locked: false,
    note: none,
    tags: [],
    retries: 0,
  }
  step r = touch(v)
  expect r == 0
}
`;
    const { diags } = checkSpec(spec, 'vault_defs.canon');
    const hits = diags.filter(d => d.code === 'W532' && getSpecHygieneRatchetKey(d)?.includes('redundant_given_defaults'));
    expect(hits.length).toBe(1);
    expect(hits[0]!.message).toContain('Redundant assigned create');
  });
});
