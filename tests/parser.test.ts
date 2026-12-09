import { describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main as cliMain, mainAsync } from '../src/cli/index.ts';
import { parse } from '../src/core/index.ts';

const ROOT = join(import.meta.dir, '..');

function wrapArea(body: string, areaName = 'sample'): string {
  return `canon 0.8\n\narea ${areaName}\n\n${body}\n`;
}

describe('parser on flagship examples', () => {
  it('parses examples/payments.canon with zero diagnostics', () => {
    const path = join(ROOT, 'examples/payments.canon');
    const src = readFileSync(path, 'utf8');
    const { ast, diagnostics } = parse(src, path);
    expect(diagnostics).toEqual([]);
    expect(ast).not.toBeNull();
    expect(ast?.area.name.name).toBe('payments');
    expect(ast?.decls.length).toBe(13);
  });

  it('parses examples/routing.canon with zero diagnostics', () => {
    const path = join(ROOT, 'examples/routing.canon');
    const src = readFileSync(path, 'utf8');
    const { ast, diagnostics } = parse(src, path);
    expect(diagnostics).toEqual([]);
    expect(ast).not.toBeNull();
    expect(ast?.area.name.name).toBe('routing');
  });
});

describe('parser disambiguation, patterns, and qualified names', () => {
  it('parses multi-field record patterns, parenthesized disjunctions, and multi-arg variants', () => {
    const src = wrapArea(`
      enum PlanTier = free | pro | enterprise
      record Item { tier: PlanTier, required: Bool }
      type Box = pair(Bool, Bool) | item_box(Item)

      rule check_box(b: Box) -> Int
        because "Tests multi-arg variant patterns and multi-field record patterns."
        = match b {
          | pair(true, false) => 1
          | pair(_, _) => 2
          | item_box(Item { tier: (free, pro), required: false }) => 3
          | item_box(Item { tier: _, required: _ }) => 4
        }
    `);
    const { ast, diagnostics } = parse(src, 'sample.canon');
    expect(diagnostics).toEqual([]);
    const rule = ast?.decls[3];
    expect(rule?.kind).toBe('RuleDecl');
    if (rule?.kind === 'RuleDecl' && rule.body.kind === 'expr' && rule.body.expr.kind === 'match') {
      const arm0 = rule.body.expr.arms[0]!;
      expect(arm0.pattern.kind).toBe('variant');
      if (arm0.pattern.kind === 'variant') {
        expect(arm0.pattern.args.length).toBe(2);
        expect(arm0.pattern.args[0]?.kind).toBe('bool');
        expect(arm0.pattern.args[1]?.kind).toBe('bool');
      }
      const arm2 = rule.body.expr.arms[2]!;
      expect(arm2.pattern.kind).toBe('variant');
      if (arm2.pattern.kind === 'variant') {
        const inner = arm2.pattern.args[0]!;
        expect(inner.kind).toBe('record');
        if (inner.kind === 'record') {
          expect(inner.fields.length).toBe(2);
          expect(inner.fields[0]?.pattern.kind).toBe('paren');
        }
      }
    }
  });

  it('allows qualified enum variant patterns and 3-segment sweep paths', () => {
    const src = `canon 0.8

area sample
  binds fn mask_text(s: String) -> String = "pkg/m"::maskText

enum Route = general | private

rule route_label(r: Route) -> Int
  because "Qualified enum variants work in match and grid patterns."
  = match r {
    | Route::private => 1
    | core::Route::general => 2
  }

sweep mask_sweep on mask_text
  because "3-segment axis path parses cleanly."
{
  seeds ["abc"]
  axes [std::text_axes::languages]
  skips [std::text_axes::unicode_forms] because "Not applicable."
  expect (seed, variant, out): len(out) > 0
}
`;
    const { ast, diagnostics } = parse(src, 'sample.canon');
    expect(diagnostics).toEqual([]);
    expect(ast?.decls.length).toBe(3);
  });

  it('disambiguates HeaderExpr before { in if, for each, and match', () => {
    const src = wrapArea(`
      enum State = ready | settled
        subset SettledState = settled

      record Rec { f: Int }

      entity Job bound 2 {
        var state: State
        var done: Bool
      }

      state {
        count: Int = 0
      }

      action act(j: Job, x: State, res: Result<Int, State>)
        because "Tests HeaderExpr without struct-literal ambiguity."
      {
        if j.state in SettledState {
          state.count := 1
        }
        if x in {ready, settled} {
          j.done := true
        }
        if (Rec { f: 1 }).f == 1 {
          j.state := settled
        }
        for each item: Job where item.done {
          destroy item
        }
      }

      rule unwrap_res(res: Result<Int, State>) -> Int
        because "Tests match HeaderExpr and explicit let binders."
        = match res {
          | ok(let v) => v
          | err(let s in SettledState) => 0
          | err(ready) => 1
        }
    `);

    const { ast, diagnostics } = parse(src, 'sample.canon');
    expect(diagnostics).toEqual([]);
    expect(ast?.decls.length).toBe(6);
  });

  it('parses let ... ; ... without colliding with binary in', () => {
    const src = wrapArea(`
      rule mem(x: Int, s: Set<Int>) -> Bool
        because "let uses semicolon so x in s parses as membership."
        = let b = x in s; b
    `);
    const { ast, diagnostics } = parse(src, 'sample.canon');
    expect(diagnostics).toEqual([]);
    expect(ast?.decls[0]?.kind).toBe('RuleDecl');
  });

  it('allows keywords as contextual field names and attaches spans to because strings', () => {
    const src = wrapArea(`
      record Item {
        state: Int
        step: Bool
        len: Int
      }

      rule read_it(it: Item) -> Int
        because "Field names may reuse keywords."
        = it.state + it.len
    `);
    const { ast, diagnostics } = parse(src, 'sample.canon');
    expect(diagnostics).toEqual([]);
    const rule = ast?.decls[1];
    expect(rule?.kind).toBe('RuleDecl');
    if (rule?.kind === 'RuleDecl') {
      expect(rule.because.value).toBe('Field names may reuse keywords.');
      expect(rule.because.span.start.line).toBe(13);
    }
  });
});

describe('parser error codes and infinite-loop resistance', () => {
  it('terminates cleanly on malformed tokens in record, inline record, grid, atom, and entity', () => {
    const cases = [
      wrapArea('record Foo { 123 }'),
      wrapArea('type T = { 123 }'),
      wrapArea('grid g(a: Bool) -> Bool because "bad" {\n | 123 | => out |\n | true | => true |\n}'),
      wrapArea('atom A { 123 }'),
      wrapArea('entity E { 123 }'),
    ];
    for (const c of cases) {
      const res = parse(c, 'sample.canon');
      expect(res.diagnostics.some((d) => d.code === 'E101')).toBe(true);
    }
  });

  it('enforces tightened EBNF rules on empty bounds, empty with, empty variant parens, and optional inline subset', () => {
    expect(parse(wrapArea('type S = Int()'), 'sample.canon').diagnostics.some((d) => d.code === 'E101')).toBe(true);
    expect(parse(wrapArea('type U = foo() | bar'), 'sample.canon').diagnostics.some((d) => d.code === 'E101')).toBe(true);
    expect(parse(wrapArea('enum E = a | b\nrule r(x: E in { a }?) -> Bool because "bad" = true'), 'sample.canon').diagnostics.some((d) => d.code === 'E101')).toBe(true);
    expect(parse(wrapArea('record R { f: Int }\nrule r(x: R) -> R because "bad" = x with {}'), 'sample.canon').diagnostics.some((d) => d.code === 'E101')).toBe(true);
  });

  it('emits E101 on otherwise without by priority and given after step', () => {
    const src1 = wrapArea(`
      rule r(x: Bool) -> Int
        because "Missing by priority."
      {
        when x => 1
        otherwise => 0
      }
    `);
    expect(parse(src1, 'sample.canon').diagnostics.some((d) => d.code === 'E101')).toBe(true);

    const src2 = wrapArea(`
      atom A bound 2
      action ping(a: A) because "No-op." {}
      example "bad given order"
        because "given after step must fail."
      {
        given a: A
        step ping(a)
        given b: A
        expect true
      }
    `);
    expect(parse(src2, 'sample.canon').diagnostics.some((d) => d.code === 'E101')).toBe(true);
  });

  it('emits E102 on unterminated string and backfills area on early diagnostics', () => {
    const r = parse('canon 0.4\narea sample\n  owns code "ok"\n', 'sample.canon');
    expect(r.diagnostics[0]?.code).toBe('E103');
    expect(r.diagnostics[0]?.area).toBe('sample');

    const r2 = parse('canon 0.8\narea sample\n  owns code "unterminated\n', 'sample.canon');
    expect(r2.diagnostics.some((d) => d.code === 'E102' && d.area === 'sample')).toBe(true);
  });

  it('emits E104 when using a hard-reserved keyword as an identifier', () => {
    const r = parse(wrapArea('enum Bad = refuse | ok'), 'sample.canon');
    expect(r.diagnostics.some((d) => d.code === 'E104')).toBe(true);
  });

  it('emits E105 when area name mismatches .canon filename stem', () => {
    const r = parse(wrapArea('', 'other'), 'sample.canon');
    expect(r.diagnostics.some((d) => d.code === 'E105')).toBe(true);
  });

  it('emits E106 on malformed grid columns or mismatched header names', () => {
    const badCols = wrapArea(`
      grid g(a: Bool, b: Bool) -> Bool
        because "Wrong column count."
      {
        | a    | => out |
        | true | => true |
      }
    `);
    expect(parse(badCols, 'sample.canon').diagnostics.some((d) => d.code === 'E106')).toBe(true);

    const badNames = wrapArea(`
      grid g(a: Bool, b: Bool) -> Bool
        because "Wrong header order."
      {
        | b | a | => out |
        | _ | _ | => true |
      }
    `);
    expect(parse(badNames, 'sample.canon').diagnostics.some((d) => d.code === 'E106')).toBe(true);
  });

  it('emits E107 when using a let pattern binder inside a grid row', () => {
    const src = wrapArea(`
      grid g(x: Bool?) -> Bool
        because "Binders are forbidden in grids."
      {
        | x          | => out  |
        | none       | => false |
        | some(let v) | => v    |
      }
    `);
    expect(parse(src, 'sample.canon').diagnostics.some((d) => d.code === 'E107')).toBe(true);
  });

  it('emits E108 on invalid PascalCase / snake_case names including lowercase record literals and patterns', () => {
    expect(parse(wrapArea('enum lower_case = a | b'), 'sample.canon').diagnostics.some((d) => d.code === 'E108')).toBe(true);
    expect(parse('canon 0.8\narea Payments\n', 'Payments.canon').diagnostics.some((d) => d.code === 'E108')).toBe(true);
    expect(
      parse(wrapArea('rule r() -> Int because "bad" = item { f: 1 }'), 'sample.canon').diagnostics.some(
        (d) => d.code === 'E108',
      ),
    ).toBe(true);
    expect(
      parse(
        wrapArea('rule r(x: Int) -> Int because "bad" = match x { | item { f: _ } => 1 }'),
        'sample.canon',
      ).diagnostics.some((d) => d.code === 'E108'),
    ).toBe(true);
    expect(
      parse(
        wrapArea('law check_case [any] because "bad" {\n for any S1: state:\n true\n}'),
        'sample.canon',
      ).diagnostics.some((d) => d.code === 'E108'),
    ).toBe(true);
  });
});

describe('CLI exit codes and atomic fmt', () => {
  it('returns 0 on valid check and fmt --check, 2 on bad usage', async () => {
    const payments = join(ROOT, 'examples/payments.canon');
    const routing = join(ROOT, 'examples/routing.canon');
    const origCwd = process.cwd();
    const dir = mkdtempSync(join(tmpdir(), 'canon-cli-sync-'));
    try {
      const plainSpec = join(dir, 'plain.canon');
      writeFileSync(plainSpec, 'canon 0.8\n\narea plain\n\nrule id(x: Int) -> Int because "Id." = x\n', 'utf8');
      expect(await cliMain(['check', plainSpec])).toBe(0);
      process.chdir(dir);
      expect(await cliMain(['check'])).toBe(2);
    } finally {
      process.chdir(origCwd);
      rmSync(dir, { recursive: true, force: true });
    }
    expect(await mainAsync(['check', payments])).toBe(0);
    expect(await cliMain(['fmt', '--check', payments, routing])).toBe(0);
    expect(await cliMain(['unknown'])).toBe(2);
  });

  it('does not write any files in fmt when another file has syntax errors', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-atomic-fmt-'));
    try {
      const f1 = join(dir, 'good.canon');
      const f2 = join(dir, 'bad.canon');
      const unformattedGood = 'canon 0.8\narea good\nenum C = a|b\n';
      writeFileSync(f1, unformattedGood, 'utf8');
      writeFileSync(f2, 'canon 0.8\narea bad\nenum broken =\n', 'utf8');

      const code = await cliMain(['fmt', f1, f2]);
      expect(code).toBe(2);
      expect(readFileSync(f1, 'utf8')).toBe(unformattedGood);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Because decision provenance refs', () => {
  it('parses optional bracketed decision IDs with trailing comma across all 10 Because sites', () => {
    const src = `canon 0.8
area sample

enum Mode = fast | safe
atom Item bound 2 {
  v: Mode
}
state {
  count: Int = 0
}
assume s_ok because "Positive count." ["ADR-01"] {
  state.count >= 0
}
invariant non_neg [inductive] because "Never negative." ["d_01", "ADR-02",] {
  state.count >= 0
}
rule pick(m: Mode) -> Int because "Maps mode." ["d_03"] {
  skip when m == fast because "Fast skipped." ["d_11"]
  when m == safe => 2
}
grid table(m: Mode) -> Int because "Grid check." ["d_04", "ADR-05"] {
  | m    | => out |
  | fast | => 1   |
  | safe | => 2   |
}
action bump(m: Mode) -> Int ! Mode because "Updates count." ["d_06"] {
  state.count := state.count + 1
  return state.count
}
law stay_safe [pure] because "Safe returns 2." ["d_07"] {
  pick(safe) == 2
}
rule norm(s: String) -> String because "Identity." = s
sweep sweep_norm on norm because "Sweep all." ["d_08"] {
  seeds ["a"]
  axes [letter_case]
  skips [languages] because "Skip lang." ["d_09"]
  must_stay ["b"]
  expect (seed, variant, out): true
}
example "ex1" because "Example check." ["d_10"] {
  given m = fast
  step r = bump(m)
  expect true
}
`;
    const res = parse(src, 'sample.canon');
    expect(res.diagnostics).toHaveLength(0);
    expect(res.ast).not.toBeNull();
    const decls = res.ast!.decls;
    const assume = decls.find((d) => d.kind === 'AssumeDecl');
    const inv = decls.find((d) => d.kind === 'InvariantDecl');
    const rule = decls.find((d) => d.kind === 'RuleDecl' && d.name.name === 'pick');
    const grid = decls.find((d) => d.kind === 'GridDecl');
    const action = decls.find((d) => d.kind === 'ActionDecl');
    const law = decls.find((d) => d.kind === 'LawDecl');
    const sweep = decls.find((d) => d.kind === 'SweepDecl');
    const ex = decls.find((d) => d.kind === 'ExampleDecl');

    expect(assume?.kind === 'AssumeDecl' && assume.decisions?.map((d) => d.value)).toEqual(['ADR-01']);
    expect(inv?.kind === 'InvariantDecl' && inv.decisions?.map((d) => d.value)).toEqual(['d_01', 'ADR-02']);
    expect(rule?.kind === 'RuleDecl' && rule.decisions?.map((d) => d.value)).toEqual(['d_03']);
    expect(
      rule?.kind === 'RuleDecl' &&
        rule.body.kind === 'cases' &&
        rule.body.skips[0]?.decisions?.map((d) => d.value),
    ).toEqual(['d_11']);
    expect(grid?.kind === 'GridDecl' && grid.decisions?.map((d) => d.value)).toEqual(['d_04', 'ADR-05']);
    expect(action?.kind === 'ActionDecl' && action.decisions?.map((d) => d.value)).toEqual(['d_06']);
    expect(law?.kind === 'LawDecl' && law.decisions?.map((d) => d.value)).toEqual(['d_07']);
    expect(sweep?.kind === 'SweepDecl' && sweep.decisions?.map((d) => d.value)).toEqual(['d_08']);
    expect(
      sweep?.kind === 'SweepDecl' && sweep.skips[0]?.decisions?.map((d) => d.value),
    ).toEqual(['d_09']);
    expect(ex?.kind === 'ExampleDecl' && ex.decisions?.map((d) => d.value)).toEqual(['d_10']);
  });

  it('emits E217 on empty bracketed decision provenance list', () => {
    const res = parse(wrapArea('rule r() -> Int because "Reason." [] = 1'), 'sample.canon');
    expect(res.diagnostics.some((d) => d.code === 'E217')).toBe(true);
  });
});

describe('Keyword-named fields without semicolons', () => {
  it('stops infix and subset parsing before field colon in state, record, and entity blocks', () => {
    const src = `canon 0.8
area sample

record Metrics {
  in: Int
  diff: Int
  union: String
}

entity Box bound 2 {
  static base: Int
  var diff: Int
  var mod: Int
}

state {
  base: Int = 0
  diff: Int = 1
  or: Bool = false
  in: Set<Int> = {}
  mod: Int = 2
  union: Int = 3
  with: Int = 4
}
`;
    const res = parse(src, 'sample.canon');
    expect(res.diagnostics).toHaveLength(0);
    expect(res.ast?.decls.find((d) => d.kind === 'StateDecl')).toBeDefined();
  });

  it('allows static and var as entity field names without mutability prefix', () => {
    const src = wrapArea(`
entity Flags bound 2 {
  static: Int
  var: Bool
}
`);
    const res = parse(src, 'sample.canon');
    expect(res.diagnostics).toHaveLength(0);
    const entity = res.ast?.decls.find((d) => d.kind === 'EntityDecl');
    expect(entity?.kind).toBe('EntityDecl');
    if (entity?.kind === 'EntityDecl') {
      expect(entity.fields.map((f) => [f.name.name, f.mutability, f.explicitMutability])).toEqual([
        ['static', 'static', false],
        ['var', 'static', false],
      ]);
    }
  });
});

describe('Parser edge cases and diagnostics', () => {
  it('parses all(...) and exists(...) inside primary/boolean expressions', () => {
    const src = wrapArea(`
rule verify_list(a: Bool, xs: List<Int>) -> Bool
  because "Quantifiers compose with unary/binary operators."
  = not all(x in xs: x > 0) and (a and exists(x in xs: x > 0))
`);
    const res = parse(src, 'sample.canon');
    expect(res.diagnostics).toHaveLength(0);
    const rule = res.ast?.decls[0];
    expect(rule?.kind).toBe('RuleDecl');
    if (rule?.kind === 'RuleDecl' && rule.body.kind === 'expr') {
      expect(rule.body.expr.kind).toBe('binary');
    }
  });

  it('splits >= and handles nested generics when closing TypeExpr', () => {
    const src = wrapArea(`
state {
  a: Option<Int>=none
  b: List<Option<Int>>=[none]
}
rule r(xs: List<Int>) -> Option<Int> because "Default." = let x: Option<Int>=none; x
rule verify_list(xs: List<Int>) -> Bool because "Nested." = len(xs) >= 0
`);
    const res = parse(src, 'sample.canon');
    expect(res.diagnostics).toHaveLength(0);
  });

  it('accepts canon 0.5-0.8 headers while rejecting non-canonical and unsupported versions with E103', () => {
    for (const ver of ['0.5', '0.6', '0.7', '0.8']) {
      const ok = parse(`canon ${ver}\narea sample\n`, 'sample.canon');
      expect(ok.diagnostics).toEqual([]);
      expect(ok.ast?.version.major).toBe(0);
      expect(ok.ast?.version.minor).toBe(Number(ver.slice(2)));
    }

    for (const bad of ['0.08', '00.8', '0.4', '0.9', '1.0']) {
      const res = parse(`canon ${bad}\narea sample\n`, 'sample.canon');
      expect(res.diagnostics.some((d) => d.code === 'E103')).toBe(true);
    }
  });

  it('returns early on missing canon header without cascading integer/dot errors while keeping spec 0.8 recovery', () => {
    const missing = parse('area sample\nenum Color = red | blue\n', 'sample.canon');
    expect(missing.ast).toBeNull();
    expect(missing.diagnostics).toHaveLength(1);
    expect(missing.diagnostics[0]?.code).toBe('E103');

    const legacy = parse('spec 0.8\narea sample\nenum Color = red | blue\n', 'sample.canon');
    expect(legacy.ast).not.toBeNull();
    expect(legacy.diagnostics.some((d) => d.code === 'E103')).toBe(true);
    expect(legacy.diagnostics.some((d) => d.code === 'E101')).toBe(false);
  });

  it('emits E101 for integer literals exceeding safe integer range in expectInt', () => {
    const src = wrapArea('entity Huge bound 99999999999999999999 {\n  x: Int\n}\n');
    const res = parse(src, 'sample.canon');
    expect(res.diagnostics.some((d) => d.code === 'E101' && d.message.includes('safe integer'))).toBe(true);
  });

  it('emits E101 on empty must_stay [] in sweep declaration', () => {
    const src = wrapArea(`
rule norm(s: String) -> String because "Identity." = s
sweep s on norm because "Check." {
  seeds ["a"]
  axes [letter_case]
  must_stay []
  expect (seed, variant, out): true
}
`);
    const res = parse(src, 'sample.canon');
    expect(res.diagnostics.some((d) => d.code === 'E101')).toBe(true);
  });

  it('emits E101 on duplicate inductive or steps modifiers in law declarations', () => {
    const dupInd = wrapArea(`
law l1 [pure, inductive, inductive] because "Dup ind." {
  true
}
`);
    expect(parse(dupInd, 'sample.canon').diagnostics.some((d) => d.code === 'E101')).toBe(true);

    const dupSteps = wrapArea(`
law l2 [pure, steps 1, steps 2] because "Dup steps." {
  true
}
`);
    expect(parse(dupSteps, 'sample.canon').diagnostics.some((d) => d.code === 'E101')).toBe(true);
  });
});
