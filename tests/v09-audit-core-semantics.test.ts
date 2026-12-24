import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkFile, checkProgram } from '../src/core/checker.ts';
import { resolveVariantCodecOptions, type CodecOptions } from '../src/core/config-codec.ts';
import {
  addDecimal,
  CanonDecimalError,
  mulDecimal,
  parseDecimalFixed,
  subDecimal,
  sumDecimals,
} from '../src/core/eval/decimal.ts';
import { evalIrRule, type CanonValue } from '../src/core/evaluator.ts';
import { lowerProgram, stripGhostIr } from '../src/core/ir/index.ts';
import { parse } from '../src/core/parser.ts';
import { generatePythonAppCode } from '../src/targets/python/index.ts';
import { generateTsAppCode } from '../src/targets/ts/index.ts';

const TMP_DIRS: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  TMP_DIRS.push(dir);
  return dir;
}

afterAll(() => {
  for (const d of TMP_DIRS) {
    rmSync(d, { recursive: true, force: true });
  }
});

function parseAndCheck(source: string, file = 'demo.canon') {
  const parsed = parse(source, file, { checkFileName: false });
  const checked = parsed.ast ? checkFile({ file, ast: parsed.ast }) : null;
  const diags = [...parsed.diagnostics, ...(checked?.diagnostics ?? [])];
  return {
    parsed,
    checked,
    diags,
    errors: diags.filter(d => d.severity === 'error'),
    codes: diags.map(d => d.code),
  };
}

function checkClean(source: string, file = 'demo.canon') {
  const parsed = parse(source, file, { checkFileName: false });
  expect(parsed.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  const checked = checkProgram([{ file, ast: parsed.ast! }]);
  const errs = checked.diagnostics.filter(d => d.severity === 'error');
  expect(errs, errs.map(e => `${e.code}: ${e.message}`).join('\n')).toEqual([]);
  return checked.program;
}

async function importTsSource(dir: string, filename: string, code: string): Promise<Record<string, unknown>> {
  const fullPath = join(dir, filename);
  writeFileSync(fullPath, code, 'utf8');
  return (await import(pathToFileURL(fullPath).href)) as Record<string, unknown>;
}

function hasPython3(): boolean {
  try {
    execFileSync('python3', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

describe('Canon 0.9 Audit — Core Semantics, Ghost Erasure, Decimals, Collections, Disjointness', () => {
  test('#3: next_seq inside ghost targets, ghost creates, and ghost-tainted lets emits E320', () => {
    const ghostStateAssign = parseAndCheck(`canon 0.9
area demo
state {
  var total: Int = 0
  ghost var secret: Int = 0
}
action bump() -> Int ! String because "Assign next_seq to ghost state field." {
  state.secret := next_seq(state.total)
  return state.total
}
`);
    expect(ghostStateAssign.codes).toContain('E320');

    const ghostEntityAssign = parseAndCheck(`canon 0.9
area demo
entity Item {
  ghost var seq_no: Int = 0
}
state {
  var total: Int = 0
}
action mark(item: Item) -> Int ! String because "Assign next_seq to ghost entity field." {
  item.seq_no := next_seq(state.total)
  return state.total
}
`);
    expect(ghostEntityAssign.codes).toContain('E320');

    const ghostCreateField = parseAndCheck(`canon 0.9
area demo
entity Item {
  ghost var seq_no: Int = 0
}
state {
  var total: Int = 0
}
action spawn() -> Item ! String because "Initialize ghost entity field with next_seq." {
  let it = create Item { seq_no: next_seq(state.total) }
  return it
}
`);
    expect(ghostCreateField.codes).toContain('E320');

    const ghostLetPre = parseAndCheck(`canon 0.9
area demo
state {
  var total: Int = 0
  ghost var secret: Int = 0
}
action run() -> Int ! String because "Ghost-tainted let containing next_seq." {
  let g = state.secret + next_seq(state.total)
  ghost {
    state.secret := g
  }
  return state.total
}
`);
    expect(ghostLetPre.codes).toContain('E320');

    const ghostBlockAssign = parseAndCheck(`canon 0.9
area demo
state {
  var total: Int = 0
  ghost var secret: Int = 0
}
action run() -> Int ! String because "next_seq inside ghost block." {
  ghost {
    state.secret := next_seq(state.total)
  }
  return state.total
}
`);
    expect(ghostBlockAssign.codes).toContain('E320');
  });

  test('#14: ghost-only and cascading let pre-effects are erased by stripGhostIr and run cleanly in Python', () => {
    const src = `canon 0.9
area demo
state {
  var count: Int = 0
  ghost var shadow: Int = 0
}
pub action inc(delta: Int) -> Int ! String because "Increment with cascading ghost-only lets." {
  let a = state.shadow
  let b = a + 1
  let c = delta + 1
  ghost {
    state.shadow := b
  }
  state.count := state.count + c
  return state.count
}
pub query get_count() -> Int ! String because "Read count with dead ghost let." {
  let g = state.shadow
  let g2 = g * 2
  return state.count
}
`;
    const program = checkClean(src);
    const area = program.areaOrder[0]!;
    const ir = stripGhostIr(lowerProgram(program));
    const irArea = ir.areaOrder[0]!;
    expect(irArea.stateFields.map(f => f.name)).toEqual(['count']);
    const incAct = irArea.actions.find(a => a.name === 'inc')!;
    expect(incAct.preEffects.filter(pe => pe.kind === 'let_expr').map(pe => pe.name)).toEqual(['c']);
    const q = irArea.queries.find(qu => qu.name === 'get_count')!;
    expect(q.preEffects.filter(pe => pe.kind === 'let_expr')).toEqual([]);

    if (hasPython3()) {
      const dir = makeTempDir('canon-audit-14-');
      const pyCode = generatePythonAppCode({ area, program });
      const pyFile = join(dir, 'demo_app.py');
      writeFileSync(pyFile, pyCode, 'utf8');
      const driver = `
import demo_app
st = demo_app.create_initial_demo_state()
assert "count" in st.state and "shadow" not in st.state
res = demo_app.step_demo_action(st, demo_app.ActionInput("inc", {"delta": 4}))
assert res.ok and res.outcome.result.ok and res.outcome.result.value == 0, res
assert res.next_state.state["count"] == 5 and "shadow" not in res.next_state.state
qres = demo_app.run_demo_query(res.next_state, demo_app.QueryInput("get_count", {}))
assert qres.result.ok and qres.result.value == 5, qres
print("OK")
`;
      const out = execFileSync('python3', ['-c', driver], {
        env: { ...process.env, PYTHONPATH: dir },
        encoding: 'utf8',
      }).trim();
      expect(out).toBe('OK');
    }
  });

  test('#15: TS list_find, list_min_by, list_max_by distinguish [] from [none] for Option<Option<Int>>', async () => {
    const src = `canon 0.9
area demo
pub rule pick_find(xs: List<Option<Int>>) -> Option<Option<Int>> because "Select first." = list_find(xs, fn(x) => true)
pub rule pick_min(xs: List<Option<Int>>) -> Option<Option<Int>> because "Select min." = list_min_by(xs, fn(x) => 0)
pub rule pick_max(xs: List<Option<Int>>) -> Option<Option<Int>> because "Select max." = list_max_by(xs, fn(x) => 0)
`;
    const program = checkClean(src);
    const area = program.areaOrder[0]!;
    const dir = makeTempDir('canon-audit-15-');
    const tsCode = generateTsAppCode(area, program, undefined, 'camel');
    const mod = await importTsSource(dir, 'demo.ts', tsCode);
    const pickFind = mod.pickFind as (xs: readonly (number | null)[]) => { tag: string; value?: number | null };
    const pickMin = mod.pickMin as (xs: readonly (number | null)[]) => { tag: string; value?: number | null };
    const pickMax = mod.pickMax as (xs: readonly (number | null)[]) => { tag: string; value?: number | null };

    for (const fn of [pickFind, pickMin, pickMax]) {
      expect(fn([]).tag).toBe('none');
      const hit = fn([null]);
      expect(hit.tag).toBe('some');
      expect(hit.value).toBeNull();
      const hitVal = fn([42]);
      expect(hitVal.tag).toBe('some');
      expect(hitVal.value).toBe(42);
    }
  });

  test('#16: 38-digit Decimal(38, 2) overflow throws cleanly in Core and TS while list_fold works', async () => {
    const max38 = parseDecimalFixed('999999999999999999999999999999999999.99', 38, 2);
    const negMax38 = parseDecimalFixed('-999999999999999999999999999999999999.99', 38, 2);
    const ten = parseDecimalFixed('10.00', 38, 2);

    expect(() => addDecimal(max38, max38)).toThrow(CanonDecimalError);
    expect(() => subDecimal(max38, negMax38)).toThrow(CanonDecimalError);
    expect(() => mulDecimal(max38, ten)).toThrow(CanonDecimalError);
    expect(() => sumDecimals([max38, max38], 2)).toThrow(CanonDecimalError);

    try {
      addDecimal(max38, max38);
      throw new Error('expected overflow');
    } catch (err) {
      expect(err).toBeInstanceOf(CanonDecimalError);
      expect((err as CanonDecimalError).code).toBe('overflow');
    }

    const overflowCheck = parse(`canon 0.9\narea demo\npub rule dbl(x: Decimal(38, 2)) -> Decimal(38, 2) because "Double decimal." = x + x`, 'demo.canon');
    expect(overflowCheck.ast).not.toBeNull();
    expect(checkProgram([{ file: 'demo.canon', ast: overflowCheck.ast! }]).diagnostics.some(d => d.code === 'E329')).toBe(true);

    const src = `canon 0.9
area demo
pub rule dbl(x: Decimal(38, 2)) -> Decimal(38, 2) because "Double decimal." = sum([x, x])
pub rule sub_dec(a: Decimal(38, 2), b: Decimal(38, 2)) -> Decimal(38, 2) because "Sub decimal." = sum([a, -b])
pub rule total(xs: List<Decimal(10, 2)>) -> Decimal(38, 2) because "Fold sum." = list_fold(xs, 0.00, fn(acc, x) => acc + x)
`;
    const program = checkClean(src);
    const irProg = lowerProgram(program);
    const irArea = irProg.areaOrder[0]!;
    const area = program.areaOrder[0]!;
    const dblRule = irArea.rulesByName.get('dbl')!;

    expect(() =>
      evalIrRule(dblRule, [{ kind: 'decimal', mantissa: max38.mantissa, scale: 2 }], irArea, area, program, 0),
    ).toThrow(/overflow/i);

    const dir = makeTempDir('canon-audit-16-');
    const tsCode = generateTsAppCode(area, program, undefined, 'camel');
    const mod = await importTsSource(dir, 'demo.ts', tsCode);
    const dbl = mod.dbl as (x: string) => string;
    const total = mod.total as (xs: readonly string[]) => string;

    expect(() => dbl('999999999999999999999999999999999999.99')).toThrow(/overflow/i);
    expect(dbl('12.34')).toBe('24.68');
    expect(total(['1.00', '2.50'])).toBe('3.50');
  });

  test('#17: untagged disjointness respects temporal encoding for Timestamp and Duration', () => {
    // Explicit temporal: "iso_string" / "temporal_api" encode both Timestamp and Duration as strings
    const tsIsoVsStr = parseAndCheck(`canon 0.9
area demo
type U = | t(Timestamp) | s(String)
  codec with { union_style: "untagged_exclusive", temporal: "iso_string" }
`);
    expect(tsIsoVsStr.codes).toContain('E312');

    const durIsoVsStr = parseAndCheck(`canon 0.9
area demo
type U = | d(Duration) | s(String)
  codec with { union_style: "untagged_exclusive", temporal: "iso_string" }
`);
    expect(durIsoVsStr.codes).toContain('E312');

    const temporalApiVsStr = parseAndCheck(`canon 0.9
area demo
type U = | t(Timestamp) | s(String)
  codec with { union_style: "untagged_exclusive", temporal: "temporal_api" }
`);
    expect(temporalApiVsStr.codes).toContain('E312');

    // Omitted temporal defaults to number (epoch ms), matching emitters: collides with Int, disjoint from String
    const tsDefaultVsInt = parseAndCheck(`canon 0.9
area demo
type U = | t(Timestamp) | n(Int)
  codec with { union_style: "untagged_exclusive" }
`);
    expect(tsDefaultVsInt.codes).toContain('E312');

    const durDefaultVsInt = parseAndCheck(`canon 0.9
area demo
type U = | d(Duration) | n(Int)
  codec with { union_style: "untagged_exclusive" }
`);
    expect(durDefaultVsInt.codes).toContain('E312');

    const tsDefaultVsStr = parseAndCheck(`canon 0.9
area demo
type U = | t(Timestamp) | s(String)
  codec with { union_style: "untagged_exclusive" }
`);
    expect(tsDefaultVsStr.errors).toEqual([]);

    const durDefaultVsStr = parseAndCheck(`canon 0.9
area demo
type U = | d(Duration) | s(String)
  codec with { union_style: "untagged_exclusive" }
`);
    expect(durDefaultVsStr.errors).toEqual([]);

    // Legacy Timestamp wire: "string" without temporal still collides with String
    const tsWireStrVsStr = parseAndCheck(`canon 0.9
area demo
type U = | t(Timestamp) | s(String)
  codec with { union_style: "untagged_exclusive", wire: "string" }
`);
    expect(tsWireStrVsStr.codes).toContain('E312');

    const tsEpochVsStr = parseAndCheck(`canon 0.9
area demo
type U = | t(Timestamp) | s(String)
  codec with { union_style: "untagged_exclusive", temporal: "epoch_ms" }
`);
    expect(tsEpochVsStr.errors).toEqual([]);

    const durEpochVsInt = parseAndCheck(`canon 0.9
area demo
type U = | d(Duration) | n(Int)
  codec with { union_style: "untagged_exclusive", temporal: "epoch_ms" }
`);
    expect(durEpochVsInt.codes).toContain('E312');
  });

  test('#19 (core): resolveVariantCodecOptions and untagged disjointness honor variants.<name>.fields', () => {
    const base: CodecOptions = {
      union_style: 'untagged_exclusive',
      field_case: 'camel',
      option: 'null',
      extra_keys: 'reject',
      variants: {
        alpha: {
          tag_field: 'type',
          tag: 'a',
          fields: ['alpha_key'],
          field_options: { alpha_key: 'omit' },
          extra_keys: 'strip',
        },
      },
    };
    const merged = resolveVariantCodecOptions(base, 'alpha', ['user_id']);
    expect(merged.fields).toEqual({ user_id: 'alpha_key' });
    expect(merged.field_options).toEqual({ alpha_key: 'omit' });
    expect(merged.extra_keys).toBe('strip');
    expect(resolveVariantCodecOptions(base, 'missing', ['user_id'])).toBe(base);

    const disjointByOverride = parseAndCheck(`canon 0.9
area demo
type U = | a { x: Int } | b { x: Int }
  codec with {
    union_style: "untagged_exclusive",
    variants: {
      a: { fields: ["ax"] },
      b: { fields: ["bx"] },
    },
  }
`);
    expect(disjointByOverride.errors).toEqual([]);

    const collidingByOverride = parseAndCheck(`canon 0.9
area demo
type U = | a { x: Int } | b { y: Int }
  codec with {
    union_style: "untagged_exclusive",
    variants: {
      a: { fields: ["same"] },
      b: { fields: ["same"] },
    },
  }
`);
    expect(collidingByOverride.codes).toContain('E312');
  });

  test('#22: TS list_sort_by uses Schwartzian transform (singleton div-by-zero throws, key evaluated once per item)', async () => {
    const src = `canon 0.9
area demo
pub rule sort_div(xs: List<Int>, d: Int) -> List<Int> because "Sort by division." =
  list_sort_by(xs, fn(x) => asc(x div d))
pub rule count_key(x: Int) -> Int because "Key fn." = x * 2
pub rule sort_by_key(xs: List<Int>) -> List<Int> because "Sort via key rule." =
  list_sort_by(xs, fn(x) => desc(count_key(x)))
`;
    const program = checkClean(src);
    const area = program.areaOrder[0]!;
    const dir = makeTempDir('canon-audit-22-');
    const tsCode = generateTsAppCode(area, program, undefined, 'snake');
    const mod = await importTsSource(dir, 'demo_app.ts', tsCode);
    const sortDiv = mod.sort_div as (xs: readonly number[], d: number) => readonly number[];

    // Singleton list MUST still evaluate sort key and throw on div-by-zero
    expect(() => sortDiv([10], 0)).toThrow();
    expect(sortDiv([30, 10, 20], 10)).toEqual([10, 20, 30]);

    // Verify generated code computes keys strictly once per element via Schwartzian map
    expect(tsCode).toContain('.map((item, idx) => ({ item, idx, keys: keyFn(item) }))');
    // Instrument internal helper function fn_count_key to verify key call count === N
    const instrumented = tsCode.replace(
      /function fn_count_key\([^)]*\)[^{]*\{/,
      match => `export let __keyCalls = 0;\n${match} __keyCalls += 1;`,
    );
    const mod2 = await importTsSource(dir, 'demo_inst.ts', instrumented);
    const sortByKey = mod2.sort_by_key as (xs: readonly number[]) => readonly number[];
    expect(sortByKey([1, 3, 2, 5, 4])).toEqual([5, 4, 3, 2, 1]);
    expect(mod2.__keyCalls).toBe(5);
  });
});
