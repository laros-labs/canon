import { describe, expect, test } from 'bun:test';
import { checkFile, checkProgram } from '../src/core/checker.ts';
import { parseManifestCodecConfig, parseAstCodecOpts, mergeCodecOptions } from '../src/core/config-codec.ts';
import { evalIrRule, type CanonValue } from '../src/core/evaluator.ts';
import { format } from '../src/core/formatter.ts';
import { lowerProgram, stripGhostIr } from '../src/core/ir/index.ts';
import { parse } from '../src/core/parser.ts';
import { checkValueMatchesType } from '../src/core/eval/refinement.ts';
import { generateParamCandidates } from '../src/core/runtime/dead-actions.ts';
import { createRuntimeInitialState } from '../src/core/runtime/state.ts';
import { runRuntimeAction } from '../src/core/runtime/step.ts';
import { canonValueToTraceWire } from '../src/core/task/repro-wire.ts';

function parseAndCheck(source: string, file = 'demo.canon') {
  const parsed = parse(source, file, { checkFileName: false });
  const checked = parsed.ast ? checkFile({ file, ast: parsed.ast }) : null;
  return {
    parsed,
    checked,
    codes: [...parsed.diagnostics.map(d => d.code), ...(checked ? checked.diagnostics.map(d => d.code) : [])],
    diags: [...parsed.diagnostics, ...(checked?.diagnostics ?? [])],
  };
}

function evalRule(source: string, ruleName: string, args: readonly CanonValue[]): CanonValue {
  const res = parseAndCheck(source);
  const errors = res.diags.filter(d => d.severity === 'error');
  expect(errors, errors.map(e => `${e.code}: ${e.message}`).join('\n')).toHaveLength(0);
  const program = res.checked!.program;
  const irProg = lowerProgram(program);
  const irArea = irProg.areaOrder[0]!;
  const area = program.areaOrder[0]!;
  const rule = irArea.rulesByName.get(ruleName);
  expect(rule, `Rule "${ruleName}" not found`).toBeDefined();
  return evalIrRule(rule!, args, irArea, area, program, 0);
}

describe('Canon 0.9 Track 2 — Core Language & Verification', () => {
  test('pipe operator |> desugars left-associatively and tightens over comparisons; E109 on bad RHS', () => {
    const src = `
canon 0.9
area demo

rule inc(x: Int) -> Int
  because "increment"
  = x + 1

rule add(x: Int, y: Int) -> Int
  because "add"
  = x + y

rule pipe_ok(n: Int) -> Bool
  because "pipe precedence"
  = n |> inc() |> add(10) == n + 11
`;
    const val = evalRule(src, 'pipe_ok', [{ kind: 'int', value: 5n }]);
    expect(val).toEqual({ kind: 'bool', value: true });

    const bad = parseAndCheck(`
canon 0.9
area demo

rule bad(n: Int) -> Int
  because "bad rhs"
  = n |> 42
`);
    expect(bad.codes).toContain('E109');

    const badNoParens = parseAndCheck(`
canon 0.9
area demo

rule inc(x: Int) -> Int
  because "inc"
  = x + 1

rule bad(n: Int) -> Int
  because "missing parens"
  = n |> inc
`);
    expect(badNoParens.codes).toContain('E109');
  });

  test('decimal literals do not break tuple projections t.0.1 or ranges 1..10', () => {
    const src = `
canon 0.9
area demo

rule proj(p: ((Int, String), Decimal(6, 2))) -> (String, Decimal(7, 2))
  because "nested tuple projection beside decimal literal"
  = (p.0.1, p.1 + 1.50)

type Tiny = Int(range: 1..10)
`;
    const out = evalRule(src, 'proj', [
      {
        kind: 'tuple',
        elements: [
          {
            kind: 'tuple',
            elements: [
              { kind: 'int', value: 1n },
              { kind: 'string', value: 'ok' },
            ],
          },
          { kind: 'decimal', mantissa: 250n, scale: 2 },
        ],
      },
    ]);
    expect(out).toEqual({
      kind: 'tuple',
      elements: [
        { kind: 'string', value: 'ok' },
        { kind: 'decimal', mantissa: 400n, scale: 2 },
      ],
    });
  });

  test('ghost rules, fields, state, blocks, E310, E320 (direct & implicit pc), E208, and stripGhostIr', () => {
    const e310 = parseAndCheck(`
canon 0.9
area demo

pub ghost rule leaked(x: Int) -> Int
  because "pub ghost forbidden"
  = x
`);
    expect(e310.codes).toContain('E310');

    const e320Direct = parseAndCheck(`
canon 0.9
area demo

state {
  ghost var secret: Int = 7
}

rule leak() -> Int
  because "non-ghost rule reading ghost state"
  = state.secret
`);
    expect(e320Direct.codes).toContain('E320');

    const e320Guard = parseAndCheck(`
canon 0.9
area demo

state {
  ghost var secret: Int = 7
  var count: Int = 0
}

action bump() -> Unit
  because "ghost guard cannot mutate runtime"
{
  if state.secret > 0 {
    state.count := 1
  }
}
`);
    expect(e320Guard.codes).toContain('E320');

    const e320GhostBlock = parseAndCheck(`
canon 0.9
area demo

state {
  var count: Int = 0
}

action bad() -> Unit
  because "ghost block cannot mutate runtime"
{
  ghost {
    state.count := 1
  }
}
`);
    expect(e320GhostBlock.codes).toContain('E320');

    const e320ListLambda = parseAndCheck(`
canon 0.9
area demo

entity Item {
  static price: Int
  ghost static secret: Int
}

rule leak(items: List<Item>) -> List<Int>
  because "lambda reading ghost entity field"
  = list_map(items, fn(x) => x.secret)
`);
    expect(e320ListLambda.codes).toContain('E320');

    const e208Ghost = parseAndCheck(`
canon 0.9
area demo

entity Token {
  static name: String
  ghost static audit_tag: String
}

action mint(n: String) -> Unit
  because "must init non-defaulted ghost field"
{
  let t = create Token { name: n }
}
`);
    expect(e208Ghost.codes).toContain('E221');

    const validGhost = parseAndCheck(`
canon 0.9
area demo

state {
  var total: Int = 0
  ghost var shadow_total: Int = 0
}

entity Item {
  static price: Int
  ghost var seen: Bool = false
}

ghost rule check_sum(a: Int, b: Int) -> Int
  because "spec helper"
  = a + b

action add_item(p: Int) -> Int
  because "runtime and ghost stay isolated"
{
  let it = create Item { price: p, seen: true }
  state.total := state.total + p
  ghost {
    state.shadow_total := check_sum(state.shadow_total, p)
    it.seen := true
  }
  return next(state.total)
}

invariant shadow_matches
  because "ghost invariant permitted"
{
  state.shadow_total == state.total
}
`);
    expect(validGhost.diags.filter(d => d.severity === 'error')).toHaveLength(0);
    const fullIr = lowerProgram(validGhost.checked!.program);
    const strippedIr = stripGhostIr(fullIr);

    const fullArea = fullIr.areaOrder[0]!;
    const strippedArea = strippedIr.areaOrder[0]!;

    // Full IR keeps ghost fields, ghost rules, ghost_block, ghost create fields
    expect(fullArea.stateFields.some(f => f.name === 'shadow_total')).toBe(true);
    expect(fullArea.rulesByName.has('check_sum')).toBe(true);
    const fullAct = fullArea.actions.find(a => a.name === 'add_item')!;
    expect(fullAct.effects.some(e => e.kind === 'ghost_block')).toBe(true);
    const fullCreate = fullAct.preEffects.find(pe => pe.kind === 'create')!;
    expect(fullCreate.kind === 'create' && fullCreate.fields.some(f => f.name === 'seen')).toBe(true);

    // Stripped IR erases all ghost artifacts while preserving runtime effects
    expect(strippedArea.stateFields.map(f => f.name)).toEqual(['total']);
    expect(strippedArea.rulesByName.has('check_sum')).toBe(false);
    const strippedAct = strippedArea.actions.find(a => a.name === 'add_item')!;
    expect(strippedAct.effects.every(e => e.kind !== 'ghost_block')).toBe(true);
    expect(strippedAct.effects.some(e => e.kind === 'assign_state' && e.field === 'total')).toBe(true);
    const strippedCreate = strippedAct.preEffects.find(pe => pe.kind === 'create')!;
    expect(strippedCreate.kind === 'create' && strippedCreate.fields.map(f => f.name)).toEqual(['price']);
  });

  test('all 15 list_* combinators, asc/desc tuple keys, astral Unicode code-point sort, E322–E326', () => {
    const src = `
canon 0.9
area demo

record Item {
  label: String
  score: Int
}

rule test_map(xs: List<Int>) -> List<Int>
  because "map"
  = xs |> list_map(fn(x) => x * 2)

rule test_filter(xs: List<Int>) -> List<Int>
  because "filter"
  = xs |> list_filter(fn(x) => x > 1)

rule test_flat_map(xs: List<Int>) -> List<Int>
  because "flat_map"
  = xs |> list_flat_map(fn(x) => [x, x + 10])

rule test_fold(xs: List<Int>) -> Int
  because "fold"
  = list_fold(xs, 0, fn(acc, x) => acc + x)

rule test_any(xs: List<Int>) -> Bool
  because "any"
  = list_any(xs, fn(x) => x == 2)

rule test_all(xs: List<Int>) -> Bool
  because "all"
  = list_all(xs, fn(x) => x > 0)

rule test_count(xs: List<Int>) -> Int
  because "count"
  = list_count(xs, fn(x) => x >= 2)

rule test_find(xs: List<Int>) -> Int?
  because "find"
  = list_find(xs, fn(x) => x > 1)

rule test_partition(xs: List<Int>) -> (List<Int>, List<Int>)
  because "partition"
  = list_partition(xs, fn(x) => x mod 2 == 0)

rule test_dedup(xs: List<Item>) -> List<Item>
  because "dedup_by"
  = list_dedup_by(xs, fn(it) => it.score)

rule test_group(xs: List<Item>) -> Map<Int, List<Item>>
  because "group_by"
  = list_group_by(xs, fn(it) => it.score)

rule test_take(xs: List<Int>, n: Int) -> List<Int>
  because "take clamped"
  = list_take(xs, n)

rule test_sort_tuple(xs: List<Item>) -> List<Item>
  because "stable multi-key sort with desc and asc"
  = list_sort_by(xs, fn(it) => (desc(it.score), asc(it.label)))

rule test_sort_unicode(xs: List<String>) -> List<String>
  because "Unicode code-point order (U+E000 BMP PUA < U+1F600 astral)"
  = list_sort_by(xs, fn(s) => s)

rule test_min_by(xs: List<Item>) -> Item?
  because "min_by first on tie"
  = list_min_by(xs, fn(it) => it.score)

rule test_max_by(xs: List<Item>) -> Item?
  because "max_by first on tie"
  = list_max_by(xs, fn(it) => it.score)
`;
    const nums: CanonValue = { kind: 'list', elements: [1n, 2n, 3n].map(v => ({ kind: 'int', value: v })) };
    expect(evalRule(src, 'test_map', [nums])).toEqual({ kind: 'list', elements: [2n, 4n, 6n].map(v => ({ kind: 'int', value: v })) });
    expect(evalRule(src, 'test_filter', [nums])).toEqual({ kind: 'list', elements: [2n, 3n].map(v => ({ kind: 'int', value: v })) });
    expect(evalRule(src, 'test_flat_map', [nums])).toEqual({
      kind: 'list',
      elements: [1n, 11n, 2n, 12n, 3n, 13n].map(v => ({ kind: 'int', value: v })),
    });
    expect(evalRule(src, 'test_fold', [nums])).toEqual({ kind: 'int', value: 6n });
    expect(evalRule(src, 'test_any', [nums])).toEqual({ kind: 'bool', value: true });
    expect(evalRule(src, 'test_all', [nums])).toEqual({ kind: 'bool', value: true });
    expect(evalRule(src, 'test_count', [nums])).toEqual({ kind: 'int', value: 2n });
    expect(evalRule(src, 'test_find', [nums])).toEqual({ kind: 'option', value: { kind: 'int', value: 2n } });
    expect(evalRule(src, 'test_partition', [nums])).toEqual({
      kind: 'tuple',
      elements: [
        { kind: 'list', elements: [{ kind: 'int', value: 2n }] },
        {
          kind: 'list',
          elements: [
            { kind: 'int', value: 1n },
            { kind: 'int', value: 3n },
          ],
        },
      ],
    });
    expect(evalRule(src, 'test_take', [nums, { kind: 'int', value: -5n }])).toEqual({ kind: 'list', elements: [] });
    expect(evalRule(src, 'test_take', [nums, { kind: 'int', value: 99n }])).toEqual(nums);
    expect(evalRule(src, 'test_take', [nums, { kind: 'int', value: 2n }])).toEqual({
      kind: 'list',
      elements: [
        { kind: 'int', value: 1n },
        { kind: 'int', value: 2n },
      ],
    });

    const mkItem = (label: string, score: bigint): CanonValue => ({
      kind: 'record',
      typeName: 'Item',
      fields: [
        { name: 'label', value: { kind: 'string', value: label } },
        { name: 'score', value: { kind: 'int', value: score } },
      ],
    });
    const items: CanonValue = { kind: 'list', elements: [mkItem('b', 10n), mkItem('a', 10n), mkItem('c', 5n), mkItem('d', 10n)] };
    const dedup = evalRule(src, 'test_dedup', [items]);
    expect(dedup.kind === 'list' && dedup.elements.length).toBe(2);
    const grouped = evalRule(src, 'test_group', [items]);
    expect(grouped.kind === 'map' && grouped.entries.length).toBe(2);
    const sorted = evalRule(src, 'test_sort_tuple', [items]);
    expect(sorted).toEqual({ kind: 'list', elements: [mkItem('a', 10n), mkItem('b', 10n), mkItem('d', 10n), mkItem('c', 5n)] });
    // Astral U+1F600 vs BMP U+E000: UTF-16 puts U+1F600 (0xD83D...) BEFORE U+E000, Unicode code-point puts U+E000 BEFORE U+1F600!
    const uniRes = evalRule(src, 'test_sort_unicode', [
      {
        kind: 'list',
        elements: [
          { kind: 'string', value: '\u{1F600}' },
          { kind: 'string', value: '\uE000' },
        ],
      },
    ]);
    expect(uniRes).toEqual({
      kind: 'list',
      elements: [
        { kind: 'string', value: '\uE000' },
        { kind: 'string', value: '\u{1F600}' },
      ],
    });
    expect(evalRule(src, 'test_min_by', [items])).toEqual({ kind: 'option', value: mkItem('c', 5n) });
    expect(evalRule(src, 'test_max_by', [items])).toEqual({ kind: 'option', value: mkItem('b', 10n) });
    expect(evalRule(src, 'test_max_by', [{ kind: 'list', elements: [] }])).toEqual({ kind: 'option', value: null });

    // Diagnostics E322, E323, E324, E325, E326
    expect(parseAndCheck(`canon 0.9\narea demo\nrule f(x: Int) -> Int because "e322" = let g = fn(y) => y; x`).codes).toContain('E322');
    expect(parseAndCheck(`canon 0.9\narea demo\nrule f() -> List<Int> because "e323" = list_map([], fn(x) => x + 1)`).codes).toContain(
      'E323',
    );
    expect(
      parseAndCheck(
        `canon 0.9\narea demo\nrule f(xs: List<Map<String, Int>>) -> List<Map<String, Int>> because "e324" = list_dedup_by(xs, fn(x) => x)`,
      ).codes,
    ).toContain('E324');
    expect(
      parseAndCheck(
        `canon 0.9\narea demo\nrecord R { a: Int }\nrule f(xs: List<R>) -> List<R> because "e325" = list_sort_by(xs, fn(x) => x)`,
      ).codes,
    ).toContain('E325');
    expect(
      parseAndCheck(
        `canon 0.9\narea demo\nlattice P { a < b < d, a < c < d }\nrule f(xs: List<P>) -> List<P> because "e325 partial" = list_sort_by(xs, fn(x) => x)`,
      ).codes,
    ).toContain('E325');
    expect(parseAndCheck(`canon 0.9\narea demo\nrule f(x: Int) -> Int because "e326" = asc(x)`).codes).toContain('E326');
    expect(parseAndCheck(`canon 0.9\narea demo\nrule f(x: Int) -> Int because "e326d" = desc(x)`).codes).toContain('E326');
  });

  test('to_list(Set<T>) deterministic order and E327 in pub/effect runtime code', () => {
    const src = `
canon 0.9
area demo

pub rule sorted_keys(s: Set<String>) -> List<String>
  because "canonical ascending code-point order"
  = to_list(s)
`;
    const out = evalRule(src, 'sorted_keys', [
      {
        kind: 'set',
        elements: [
          { kind: 'string', value: '\uE000' },
          { kind: 'string', value: '\u{1F600}' },
        ],
      },
    ]);
    expect(out).toEqual({
      kind: 'list',
      elements: [
        { kind: 'string', value: '\uE000' },
        { kind: 'string', value: '\u{1F600}' },
      ],
    });

    const e327 = parseAndCheck(`
canon 0.9
area demo

record Pair { a: Int, b: Int }

pub rule bad(s: Set<Pair>) -> List<Pair>
  because "non-Ord Set in pub rule"
  = to_list(s)
`);
    expect(e327.codes).toContain('E327');
  });

  test('Decimal(P, S) arithmetic, rounding, fit_decimal, sum, list_fold, E328–E330, E205', () => {
    const src = `
canon 0.9
area demo

rule total(prices: List<Decimal(10, 2)>) -> Decimal(12, 2)
  because "list_fold with closed fit_decimal accumulator (F05)"
  = let z: Decimal(12, 2) = 0.00;
    list_fold(prices, z, fn(acc, x) => match fit_decimal(acc + x, 12, 2) {
      | ok(let v) => v
      | err(_) => acc
    })

rule sum_prices(prices: List<Decimal(10, 2)>) -> Decimal(38, 2)
  because "sum overload"
  = sum(prices)

rule compute(a: Decimal(10, 2), b: Decimal(10, 2)) -> Decimal(38, 2)
  because "div/round/fit/from_int/abs"
  = let prod: Decimal(20, 4) = a * b;
    let rounded = round_decimal(prod, 2, half_even);
    let q = div_decimal(a, b, 2, half_up);
    let d = decimal_from_int(3, 2);
    abs_decimal(rounded + q - d)

rule fit_check(a: Decimal(10, 2)) -> Result<Decimal(5, 2), String>
  because "fit_decimal without const generics"
  = fit_decimal(a, 5, 2)

rule cross_scale_cmp(a: Decimal(10, 2), b: Decimal(10, 4)) -> Bool
  because "cross-scale comparison"
  = a == b and a <= b
`;
    const listPrices: CanonValue = {
      kind: 'list',
      elements: [
        { kind: 'decimal', mantissa: 1050n, scale: 2 },
        { kind: 'decimal', mantissa: 245n, scale: 2 },
      ],
    };
    expect(evalRule(src, 'total', [listPrices])).toEqual({ kind: 'decimal', mantissa: 1295n, scale: 2 });
    expect(evalRule(src, 'sum_prices', [listPrices])).toEqual({ kind: 'decimal', mantissa: 1295n, scale: 2 });
    expect(evalRule(src, 'fit_check', [{ kind: 'decimal', mantissa: 12345n, scale: 2 }])).toEqual({
      kind: 'result',
      ok: true,
      value: { kind: 'decimal', mantissa: 12345n, scale: 2 },
    });
    expect(evalRule(src, 'fit_check', [{ kind: 'decimal', mantissa: 123456n, scale: 2 }]).kind).toBe('result');
    expect(
      evalRule(src, 'cross_scale_cmp', [
        { kind: 'decimal', mantissa: 120n, scale: 2 },
        { kind: 'decimal', mantissa: 12000n, scale: 4 },
      ]),
    ).toEqual({ kind: 'bool', value: true });

    expect(
      evalRule(src, 'compute', [
        { kind: 'decimal', mantissa: 1000n, scale: 2 },
        { kind: 'decimal', mantissa: 200n, scale: 2 },
      ]),
    ).toEqual({ kind: 'decimal', mantissa: 2200n, scale: 2 });

    expect(parseAndCheck(`canon 0.9\narea demo\ntype Bad = Decimal(0, 0)`).codes).toContain('E328');
    expect(parseAndCheck(`canon 0.9\narea demo\ntype Bad = Decimal(5, 6)`).codes).toContain('E328');
    expect(
      parseAndCheck(`canon 0.9\narea demo\nrule f(a: Decimal(25, 2), b: Decimal(25, 2)) -> Decimal(38, 4) because "overflow" = a * b`)
        .codes,
    ).toContain('E329');
    expect(
      parseAndCheck(`canon 0.9\narea demo\nrule f(a: Decimal(10, 2), b: Decimal(10, 2)) -> Decimal(10, 2) because "div" = a div b`).codes,
    ).toContain('E330');
    expect(
      parseAndCheck(`canon 0.9\narea demo\nrule f(a: Decimal(10, 2), b: Decimal(10, 2)) -> Decimal(10, 2) because "mod" = a mod b`).codes,
    ).toContain('E330');
    expect(parseAndCheck(`canon 0.9\narea demo\nrule f() -> Decimal(10, 2) because "no int coercion" = 42`).codes).toContain('E205');
  });

  test('Interval<T> Allen helpers and record-level where invariant (E314)', () => {
    const src = `
canon 0.9
area demo

record Span {
  lo: Int
  hi: Int
} where self.lo <= self.hi

rule allen(a: Interval<Int>, b: Interval<Int>) -> (Bool, Bool, Bool, Int)
  because "interval helpers"
  = (
      interval_overlaps(a, b),
      interval_adjacent(a, b),
      interval_contains(a, b),
      interval_span(a)
    )

rule make_span(lo: Int, hi: Int) -> Span
  because "record where validated on construction and update"
  = Span { lo: lo, hi: hi }

rule dec_span(a: Decimal(8, 2), b: Decimal(8, 2)) -> Decimal(9, 2)
  because "interval_span on decimal"
  = interval_span(interval_of(a, b))
`;
    const i1: CanonValue = { kind: 'interval', start: { kind: 'int', value: 1n }, end: { kind: 'int', value: 5n } };
    const i2: CanonValue = { kind: 'interval', start: { kind: 'int', value: 5n }, end: { kind: 'int', value: 8n } };
    expect(evalRule(src, 'allen', [i1, i2])).toEqual({
      kind: 'tuple',
      elements: [
        { kind: 'bool', value: false },
        { kind: 'bool', value: true },
        { kind: 'bool', value: false },
        { kind: 'int', value: 4n },
      ],
    });
    expect(
      evalRule(src, 'dec_span', [
        { kind: 'decimal', mantissa: 125n, scale: 2 },
        { kind: 'decimal', mantissa: 475n, scale: 2 },
      ]),
    ).toEqual({ kind: 'decimal', mantissa: 350n, scale: 2 });

    expect(
      evalRule(src, 'make_span', [
        { kind: 'int', value: 2n },
        { kind: 'int', value: 5n },
      ]).kind,
    ).toBe('record');
    expect(() =>
      evalRule(src, 'make_span', [
        { kind: 'int', value: 9n },
        { kind: 'int', value: 5n },
      ]),
    ).toThrow();

    expect(parseAndCheck(`canon 0.9\narea demo\nrecord Bad { x: Int } where self.x < unbound_var`).codes).toContain('E314');
    expect(parseAndCheck(`canon 0.9\narea demo\nrecord R { x: Int }\ntype Bad = Interval<R>`).codes).toContain('E325');
  });

  test('CodecOptions decimal & temporal parsing and formatter round-trip', () => {
    const cfg = parseManifestCodecConfig({ field_case: 'camel', option: 'null', int: 'number', decimal: 'string', temporal: 'epoch_ms' });
    expect(cfg.decimal).toBe('string');
    expect(cfg.temporal).toBe('epoch_ms');
    expect(() => parseManifestCodecConfig({ decimal: 'float' })).toThrow();
    expect(() => parseManifestCodecConfig({ temporal: 'invalid' })).toThrow();

    const src = `canon 0.9

area demo
  codec with {
    decimal: "number",
    temporal: "temporal_api",
  }

record Range {
  lo: Int
  hi: Int
} where self.lo <= self.hi

state {
  ghost var shadow: Int = 0
}

ghost rule helper(x: Int) -> Int
  because "helper"
  = x

rule rank(xs: List<Decimal(10, 2)>) -> List<Decimal(10, 2)>
  because "format round-trip"
  = list_sort_by(xs, fn(x) => desc(x))
`;
    const p1 = parse(src, 'demo.canon', { checkFileName: false });
    expect(p1.diagnostics).toHaveLength(0);
    const formatted = format(p1.ast!);
    const p2 = parse(formatted, 'demo.canon', { checkFileName: false });
    expect(p2.diagnostics).toHaveLength(0);
    const formatted2 = format(p2.ast!);
    expect(formatted2).toBe(formatted);

    const codecClause = p1.ast!.area.clauses.find(c => c.kind === 'codec');
    const parsedOpts = parseAstCodecOpts(codecClause?.kind === 'codec' ? codecClause.codecOpts : undefined);
    expect(mergeCodecOptions(parsedOpts).decimal).toBe('number');
    expect(mergeCodecOptions(parsedOpts).temporal).toBe('temporal_api');
  });

  test('end-to-end span_ranking spec (pipe + combinators + Decimal + Interval + ghost + where)', () => {
    const src = `
canon 0.9
area span_ranking

record SpanScore {
  name: String
  window: Interval<Int>
  rate: Decimal(8, 2)
} where interval_span(self.window) >= 0

state {
  ghost var last_count: Int = 0
}

rule rank_top(items: List<SpanScore>, min_rate: Decimal(8, 2), k: Int) -> List<SpanScore>
  because "Filter eligible spans, sort by rate desc then name asc, and take top k"
  = items
    |> list_filter(fn(s) => s.rate >= min_rate)
    |> list_sort_by(fn(s) => (desc(s.rate), asc(s.name)))
    |> list_take(k)

rule total_weighted(items: List<SpanScore>) -> Decimal(38, 2)
  because "Sum weighted values across spans"
  = items
    |> list_map(fn(s) => round_decimal(s.rate * decimal_from_int(interval_span(s.window), 0), 2, half_even))
    |> sum()
`;
    const mk = (name: string, lo: bigint, hi: bigint, rate: bigint): CanonValue => ({
      kind: 'record',
      typeName: 'SpanScore',
      fields: [
        { name: 'name', value: { kind: 'string', value: name } },
        { kind: 'interval', start: { kind: 'int', value: lo }, end: { kind: 'int', value: hi } },
        { name: 'rate', value: { kind: 'decimal', mantissa: rate, scale: 2 } },
      ].map((f, idx) => (idx === 1 ? { name: 'window', value: f as CanonValue } : (f as { name: string; value: CanonValue }))),
    });
    const list: CanonValue = {
      kind: 'list',
      elements: [mk('beta', 0n, 3n, 250n), mk('alpha', 1n, 5n, 250n), mk('low', 0n, 10n, 50n), mk('top', 2n, 4n, 400n)],
    };
    const top2 = evalRule(src, 'rank_top', [list, { kind: 'decimal', mantissa: 100n, scale: 2 }, { kind: 'int', value: 2n }]);
    expect(top2).toEqual({ kind: 'list', elements: [mk('top', 2n, 4n, 400n), mk('alpha', 1n, 5n, 250n)] });
    // weighted: 3*2.50 + 4*2.50 + 10*0.50 + 2*4.00 = 7.50 + 10.00 + 5.00 + 8.00 = 30.50
    const weighted = evalRule(src, 'total_weighted', [list]);
    expect(weighted).toEqual({ kind: 'decimal', mantissa: 3050n, scale: 2 });
  });

  test('review fixes: ghost_block runtime execution & bisimilarity, Interval .start/.end, E320 soundness, scale coercion, cross-area stripGhostIr', () => {
    // B1 + I1 + I2: ghost_block executes on unstripped IR; return handles -next(decimal) and combinator; state static -> E211
    const src = `
canon 0.9
area demo

state {
  var total: Decimal(8, 2) = 0.00
  ghost var shadow: Decimal(8, 2) = 0.00
  ghost static fixed_cap: Int = 100
  var items: List<Int> = []
}

action add(p: Decimal(8, 2), tag: Int) -> (Decimal(8, 2), List<Int>)
  because "updates both runtime and ghost state"
{
  state.total := match fit_decimal(state.total + p, 8, 2) { | ok(let v) => v | err(_) => state.total }
  state.items := concat(state.items, [tag])
  ghost {
    state.shadow := match fit_decimal(state.shadow + p, 8, 2) { | ok(let v) => v | err(_) => state.shadow }
  }
  return (-next(state.total), next(state.items) |> list_map(fn(x) => x + 1))
}
`;
    const res = parseAndCheck(src);
    expect(res.diags.filter(d => d.severity === 'error')).toHaveLength(0);
    const area = res.checked!.program.areaOrder[0]!;
    const prog = res.checked!.program;
    const init = createRuntimeInitialState(area, prog);
    expect('error' in init).toBe(false);
    const actEntry = area.callables.get('add')!;
    expect(actEntry.kind).toBe('action');
    if (actEntry.kind === 'action' && !('error' in init)) {
      const stepRes = runRuntimeAction(
        actEntry,
        [
          { kind: 'decimal', mantissa: 1250n, scale: 2 },
          { kind: 'int', value: 4n },
        ],
        init.state,
        area,
        prog,
      );
      expect(stepRes.status).toBe('ok');
      if (stepRes.status === 'ok') {
        // Ghost state updated on unstripped IR!
        expect(stepRes.nextState.state.get('shadow')).toEqual({ kind: 'decimal', mantissa: 1250n, scale: 2 });
        expect(stepRes.nextState.state.get('total')).toEqual({ kind: 'decimal', mantissa: 1250n, scale: 2 });
        expect(stepRes.value).toEqual({
          kind: 'tuple',
          elements: [
            { kind: 'decimal', mantissa: -1250n, scale: 2 },
            { kind: 'list', elements: [{ kind: 'int', value: 5n }] },
          ],
        });
      }
    }

    // I2: mutating static state field -> E211
    expect(
      parseAndCheck(`canon 0.9\narea demo\nstate { ghost static c: Int = 1 }\naction a() -> Unit because "e211" { state.c := 2 }`).codes,
    ).toContain('E211');

    // B2: Interval .start / .end
    const intvSrc = `
canon 0.9
area demo
rule endpoints(i: Interval<Int>) -> (Int, Int)
  because "structural interval fields"
  = (i.start, i.end)
`;
    expect(
      evalRule(intvSrc, 'endpoints', [{ kind: 'interval', start: { kind: 'int', value: 3n }, end: { kind: 'int', value: 9n } }]),
    ).toEqual({
      kind: 'tuple',
      elements: [
        { kind: 'int', value: 3n },
        { kind: 'int', value: 9n },
      ],
    });

    // B3: E320 soundness (EffectDecl, for_each where, let alias, quantifier, ghost-only effect allowed)
    expect(
      parseAndCheck(
        `canon 0.9\narea demo\nstate { ghost var g: Int = 0\n var r: Int = 0 }\neffect bad() because "e" { state.r := state.g }`,
      ).codes,
    ).toContain('E320');
    expect(
      parseAndCheck(
        `canon 0.9\narea demo\nentity It { ghost var g: Bool = false }\nstate { var r: Int = 0 }\naction a() -> Unit because "w" { for each x: It where x.g { state.r := 1 } }`,
      ).codes,
    ).toContain('E320');
    expect(
      parseAndCheck(`canon 0.9\narea demo\nentity It { ghost static g: Int = 0 }\nrule f(x: It) -> Int because "alias" = let y = x; y.g`)
        .codes,
    ).toContain('E320');
    expect(
      parseAndCheck(
        `canon 0.9\narea demo\nentity It { ghost static g: Bool = false }\nrule f() -> Bool because "q" = all(x in instances(It): x.g)`,
      ).codes,
    ).toContain('E320');
    const ghostOnlyEff = parseAndCheck(`
canon 0.9
area demo
entity It { ghost var g: Int = 0 }
action make() -> Unit because "create an entity for testing" {
  let it = create It { g: 0 }
}
effect mark(x: It) because "ghost-only effect" {
  x.g := 1
}
action a(x: It) -> Unit because "invoke ghost-only effect" {
  ghost {
    effect mark(x)
  }
}
`);
    expect(ghostOnlyEff.diags.filter(d => d.severity === 'error')).toHaveLength(0);

    // B4: Interval element compatibility checks
    expect(parseAndCheck(`canon 0.9\narea demo\nrule f() -> Interval<Int> because "bad" = interval_of(1, "hi")`).codes).toContain('E205');
    expect(
      parseAndCheck(`canon 0.9\narea demo\nrule f(a: Interval<Int>, b: Interval<String>) -> Bool because "bad" = interval_overlaps(a, b)`)
        .codes,
    ).toContain('E205');

    // B5 + I3 + I4: Decimal literal scale coercion, precision bound check, list_fold widening, pipe keyword builtins
    const decCoerce = `
canon 0.9
area demo
rule coerce() -> (Decimal(10, 2), Decimal(10, 2))
  because "rescale 1.5 and -1.5 to scale 2"
  = (let a: Decimal(10, 2) = 1.5; a, let b: Decimal(10, 2) = -1.5; b)

rule fold_widen(xs: List<Decimal(8, 2)>) -> Decimal(8, 2)
  because "list_fold with closed fit_decimal accumulator (F05)"
  = let z: Decimal(8, 2) = 0.00;
    list_fold(xs, z, fn(acc, x) => match fit_decimal(acc + x, 8, 2) {
      | ok(let v) => v
      | err(_) => acc
    })

rule pipe_kw(x: Int) -> Bool
  because "pipe accepts keyword builtins"
  = x |> some() |> is_some_check()

rule is_some_check(o: Int?) -> Bool
  because "helper"
  = match o {
    | some(_) => true
    | none => false
  }
`;
    expect(evalRule(decCoerce, 'coerce', [])).toEqual({
      kind: 'tuple',
      elements: [
        { kind: 'decimal', mantissa: 150n, scale: 2 },
        { kind: 'decimal', mantissa: -150n, scale: 2 },
      ],
    });
    expect(
      evalRule(decCoerce, 'fold_widen', [
        {
          kind: 'list',
          elements: [
            { kind: 'decimal', mantissa: 5000n, scale: 2 },
            { kind: 'decimal', mantissa: 7500n, scale: 2 },
          ],
        },
      ]),
    ).toEqual({ kind: 'decimal', mantissa: 12500n, scale: 2 });
    expect(evalRule(decCoerce, 'pipe_kw', [{ kind: 'int', value: 7n }])).toEqual({ kind: 'bool', value: true });

    // B5: precision overflow enforced at let boundary
    expect(() =>
      evalRule(`canon 0.9\narea demo\nrule ov() -> Decimal(4, 2) because "ov" = let x: Decimal(4, 2) = 99.99 + 99.99; x`, 'ov', []),
    ).toThrow();

    // B5: invalid interval rejected by checkValueMatchesType
    const invCheck = checkValueMatchesType(
      { kind: 'interval', start: { kind: 'int', value: 10n }, end: { kind: 'int', value: 2n } },
      { kind: 'interval', elem: { kind: 'int' } },
      area,
      prog,
    );
    expect(invCheck.ok).toBe(false);

    // B6: stripGhostIr cross-area entity name collision
    const pA = parse(
      `canon 0.9\narea area_a\nentity Item { ghost var tag: Int = 0 }\naction mk_a() -> Unit because "create ghost item" { let it = create Item { tag: 0 } }\naction set_a(x: Item) -> Unit because "set ghost tag" { x.tag := 1 }\n`,
      'area_a.canon',
      { checkFileName: false },
    );
    const pB = parse(
      `canon 0.9\narea area_b\nentity Item { var tag: Int = 0 }\naction mk_b() -> Unit because "create runtime item" { let it = create Item { tag: 0 } }\naction set_b(x: Item) -> Unit because "set runtime tag" { x.tag := 2 }\n`,
      'area_b.canon',
      { checkFileName: false },
    );
    const multiChecked = checkProgram([
      { file: 'area_a.canon', ast: pA.ast! },
      { file: 'area_b.canon', ast: pB.ast! },
    ]);
    expect(multiChecked.diagnostics.filter(d => d.severity === 'error')).toHaveLength(0);
    const strippedMulti = stripGhostIr(lowerProgram(multiChecked.program));
    const actA = strippedMulti.areas.get('area_a')!.actions.find(a => a.name === 'set_a')!;
    const actB = strippedMulti.areas.get('area_b')!.actions.find(a => a.name === 'set_b')!;
    expect(actA.effects).toHaveLength(0); // area_a ghost tag stripped
    expect(actB.effects).toHaveLength(1); // area_b runtime tag preserved!

    // I5 + N1: candidate generators & trace wire for Decimal and Interval
    if (!('error' in init)) {
      expect(
        generateParamCandidates({ kind: 'decimal', precision: 6, scale: 2 }, area, prog, init.state, new Set(), new Set()).values.length,
      ).toBeGreaterThan(0);
      expect(
        generateParamCandidates({ kind: 'interval', elem: { kind: 'int' } }, area, prog, init.state, new Set(), new Set()).values.length,
      ).toBeGreaterThan(0);
    }
    expect(canonValueToTraceWire({ kind: 'decimal', mantissa: 1234n, scale: 2 })).toBe('12.34');
    expect(canonValueToTraceWire({ kind: 'interval', start: { kind: 'int', value: 1n }, end: { kind: 'int', value: 5n } })).toEqual({
      start: { $int: '1' },
      end: { $int: '5' },
    });
  });
});
