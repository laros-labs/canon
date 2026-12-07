import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { format, parse } from '../src/core/index.ts';

const ROOT = join(import.meta.dir, '..');

function assertIdempotent(source: string, file = 'test.canon'): string {
  const p1 = parse(source, file, { checkFileName: false });
  expect(p1.diagnostics).toEqual([]);
  expect(p1.ast).not.toBeNull();
  const f1 = format(p1.ast!);

  const p2 = parse(f1, file, { checkFileName: false });
  expect(p2.diagnostics).toEqual([]);
  expect(p2.ast).not.toBeNull();
  const f2 = format(p2.ast!);

  expect(f2).toBe(f1);
  return f1;
}

describe('formatter', () => {
  it('formats examples/payments.canon and examples/routing.canon idempotently', () => {
    for (const rel of ['examples/payments.canon', 'examples/routing.canon']) {
      const src = readFileSync(join(ROOT, rel), 'utf8');
      const formatted = assertIdempotent(src, rel);
      expect(formatted).toBe(src);
    }
  });

  it('aligns grid columns and sorts imports and use lists alphabetically', () => {
    const messy = `canon 0.5
area demo
imports code zebra, alpha, middle
imports only zed, core
use zeta::{ Beta, Alpha }
use alpha::Helper
enum Color = red | blue
grid pick(a: Bool, c: Color) -> Int
because "Test alignment."
{
|a|c|=>val|
|true|red|=>1|
|false|blue|=>?("undecided")|
}
`;
    const out = assertIdempotent(messy);
    expect(out).toContain('  imports code alpha, middle, zebra\n');
    expect(out).toContain('  imports only core, zed\n');
    expect(out).toContain('use alpha::Helper\nuse zeta::{ Alpha, Beta }\n');
    expect(out).toContain(
      [
        '  | a     | c    | => val            |',
        '  | true  | red  | => 1              |',
        '  | false | blue | => ?("undecided") |',
      ].join('\n'),
    );
  });

  it('never collapses unary minus of unary minus (- -x) into a -- comment', () => {
    const src = `canon 0.5

area unary_test

rule double_neg(x: Int) -> Int
  because "Must preserve space between double unary minus."
  = - -x
`;
    const out = assertIdempotent(src);
    expect(out).toContain('  = - -x\n');
    expect(out).not.toContain('--x');
  });

  it('preserves leading, trailing, block, and EOF comments idempotently', () => {
    const src = `-- File header comment
canon 0.5 -- version comment

-- Area comment
area commented
  /* clause comment */
  imports only core -- trailing imports

-- Sortable use comment
use zeta::Zed -- trailing zed
-- Alpha comment
use alpha::Alpha

enum Color = red | blue -- enum comment

record Pair {
  -- field comment
  left: Int -- trailing field
  right: Int
}

rule pick(c: Color, b: Bool) -> Int
  because "Preserves nested match indentation and comments."
{
  -- before when
  when b => match c {
    | red => 1
    | blue => 2
  }
  when not b => 0
}
-- EOF trailing comment
`;
    const out = assertIdempotent(src);
    expect(out).toContain('-- File header comment\n');
    expect(out).toContain('canon 0.5 -- version comment');
    expect(out).toContain('/* clause comment */');
    expect(out).toContain('-- Alpha comment\nuse alpha::Alpha\n-- Sortable use comment\nuse zeta::Zed -- trailing zed');
    expect(out).toContain('enum Color = red | blue -- enum comment');
    expect(out).toContain('  -- field comment\n  left: Int -- trailing field');
    expect(out).toContain('  when b => match c {\n    | red => 1\n    | blue => 2\n  }');
    expect(out).toContain('-- EOF trailing comment\n');
  });

  it('keeps comments in match arms, if/else branches, and before because without teleporting', () => {
    const src = `canon 0.5

area stay_put

enum Color = red | blue

state {
  count: Int = 0
}

rule pick(c: Color) -> Int -- header comment
  -- pre-because comment
  because "Comments stay in place."
  = match c {
    -- arm red
    | red => 1 -- red value
    -- arm blue
    | blue => 2
    -- end match
  }

action flip(b: Bool)
  because "Keeps then-end comment inside then branch."
{
  if b {
    state.count := 1
    -- end of then branch
  } else {
    state.count := 2
  }
}
`;
    const out = assertIdempotent(src);
    expect(out).toContain('rule pick(c: Color) -> Int -- header comment\n  -- pre-because comment\n  because "Comments stay in place."');
    expect(out).toContain('    -- arm red\n    | red => 1 -- red value\n    -- arm blue\n    | blue => 2\n    -- end match\n  }');
    expect(out).toContain('    state.count := 1\n    -- end of then branch\n  } else {\n    state.count := 2\n  }');
  });

  it('round-trips every declaration and expression form idempotently', () => {
    const full = `canon 0.5

area full_suite
  owns code "src/full/"
  owns enum Kind
  binds schema Kind = "pkg/full"::KindSchema

use core::Helper

lattice Tier = low < med < high

enum Kind = one | two
  subset Small = one

record Pair {
  left: Int
  right: Int
}

type Nat = Int where self >= 0

atom Config bound 2 {
  enabled: Bool
}

entity Node bound 3 {
  static id: Int
  var next_node: Node?
}

state {
  total: Int = 0
}

assume config_ok
  because "All configs enabled."
{
  all(c in instances(Config): c.enabled)
}

invariant non_neg [inductive]
  because "Total never drops below zero."
{
  state.total >= 0
}

rule math_prec(a: Int, b: Int, c: Int, p: Pair) -> Int
  because "Preserves precedence and record updates."
  = let q = p with { left: (a + b) * c }; q.left - (a div 2) + (b mod 3)

action step_all(n: Node, xs: List<Int>) -> Int ! Kind
  because "Exercises if/else, for each, destroy, and map_of."
{
  let m = map_of([1 -> true, 2 -> false])
  if n.next_node != none {
    n.next_node := none
  } else {
    state.total := state.total + 1
  }
  for each item: Node where item.id > 0 {
    destroy item
  }
  return len(xs)
}

law past_check [reachable]
  because "Covers once, historically, permutation, and labels."
{
  for any p: permutation([1, 2]):
    @h: historically(state.total >= 0) and @o: once(state.total >= 0)
}
`;
    assertIdempotent(full);
  });

  it('normalizes Because provenance decision tags and round-trips idempotently', () => {
    const raw = `canon 0.5
area sample

enum Mode = a | b

rule pick(m: Mode) -> Int
  because   "Provenance tag."  [ "d_01",  "ADR-12", ]
  = match m {
    | a => 1
    | b => 2
  }
`;
    const ast = parse(raw, 'sample.canon').ast!;
    const out = format(ast);
    expect(out).toContain('because "Provenance tag." ["d_01", "ADR-12"]');
    assertIdempotent(out);
  });

  it('preserves grid header/row comments without stealing into multi-line match outcomes or bloating columns', () => {
    const src = `canon 0.5

area grid_cmts

enum Mode = a | b

grid pick(m: Mode, flag: Bool) -> Int
  because "Keeps grid alignment and comments intact."
{
  -- header comment
  | m | flag  | => out |
  -- row 1 comment
  | a | _     | => match flag {
    | true => 1
    | false => 2
  } |
  -- row 2 comment
  | b | true  | => 3   |
  | b | false | => 4   |
}
`;
    const out = assertIdempotent(src);
    expect(out).toContain('  -- header comment\n  | m | flag  | => out |');
    expect(out).toContain('  -- row 1 comment\n  | a | _     | => match flag {');
    expect(out).toContain('  -- row 2 comment\n  | b | true  | => 3   |');
  });

  it('preserves multi-line because decision comments and round-trips idempotently', () => {
    const src = `canon 0.5

area because_cmts

rule pick(flag: Bool) -> Int -- sig comment
  -- pre-because comment
  because "Reasons." [ -- after bracket
    -- first decision
    "d_01", -- inline d1
    -- second decision
    "ADR-12", -- trailing d2
  ]
  = if flag then 1 else 2
`;
    const out = assertIdempotent(src);
    expect(out).toContain('-- sig comment');
    expect(out).toContain('-- pre-because comment');
    expect(out).toContain('-- after bracket');
    expect(out).toContain('-- first decision');
    expect(out).toContain('-- inline d1');
    expect(out).toContain('-- second decision');
    expect(out).toContain('because "Reasons." ["d_01", "ADR-12"] -- trailing d2');
  });
});
