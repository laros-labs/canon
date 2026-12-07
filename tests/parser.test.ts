import { describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main as cliMain } from '../src/cli/index.ts';
import { parse } from '../src/core/index.ts';

const ROOT = join(import.meta.dir, '..');

function wrapArea(body: string, areaName = 'sample'): string {
  return `canon 0.5\n\narea ${areaName}\n\n${body}\n`;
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
    const src = `canon 0.5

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

    const r2 = parse('canon 0.5\narea sample\n  owns code "unterminated\n', 'sample.canon');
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
    expect(parse('canon 0.5\narea Payments\n', 'Payments.canon').diagnostics.some((d) => d.code === 'E108')).toBe(true);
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
  it('returns 0 on valid check and fmt --check, 2 on bad usage', () => {
    const payments = join(ROOT, 'examples/payments.canon');
    const routing = join(ROOT, 'examples/routing.canon');
    expect(cliMain(['check', payments, routing])).toBe(0);
    expect(cliMain(['fmt', '--check', payments, routing])).toBe(0);
    expect(cliMain(['unknown'])).toBe(2);
    expect(cliMain(['check'])).toBe(2);
  });

  it('does not write any files in fmt when another file has syntax errors', () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-atomic-fmt-'));
    try {
      const f1 = join(dir, 'good.canon');
      const f2 = join(dir, 'bad.canon');
      const unformattedGood = 'canon 0.5\narea good\nenum C = a|b\n';
      writeFileSync(f1, unformattedGood, 'utf8');
      writeFileSync(f2, 'canon 0.5\narea bad\nenum broken =\n', 'utf8');

      const code = cliMain(['fmt', f1, f2]);
      expect(code).toBe(2);
      expect(readFileSync(f1, 'utf8')).toBe(unformattedGood);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
