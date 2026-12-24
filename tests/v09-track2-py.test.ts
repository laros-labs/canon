import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkProgram, DEFAULT_CANON_CONFIG, parse } from '../src/core/index.ts';
import {
  generatePythonAppCode,
  generatePythonOracleCode,
  generatePythonPydanticCode,
} from '../src/targets/python/index.ts';

function checkSpec(source: string, file = 'py_v09_t2.canon') {
  const parsed = parse(source, file);
  const parseErrs = parsed.diagnostics.filter(d => d.severity === 'error');
  expect(parseErrs).toEqual([]);
  expect(parsed.ast).not.toBeNull();
  const checked = checkProgram([{ file, ast: parsed.ast! }]);
  const errs = checked.diagnostics.filter(d => d.severity === 'error');
  expect(errs).toEqual([]);
  return checked.program;
}

function withTempDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'canon-py-v09-t2-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function compileAndRunPy(dir: string, filename: string, code: string, script: string): void {
  const modPath = join(dir, filename);
  writeFileSync(modPath, code, 'utf8');
  const comp = spawnSync('python3', ['-m', 'py_compile', modPath], { encoding: 'utf8' });
  expect(comp.stderr).toBe('');
  expect(comp.status).toBe(0);
  const res = spawnSync('python3', ['-c', script, dir], { encoding: 'utf8' });
  expect(res.stderr).toBe('');
  expect(res.status).toBe(0);
}

function probePydantic(): { readonly cmd: string; readonly prefix: readonly string[]; readonly ok: boolean } {
  const direct = spawnSync('python3', ['-c', 'import pydantic; print(pydantic.__version__)'], { encoding: 'utf8' });
  if (direct.status === 0) return { cmd: 'python3', prefix: [], ok: true };
  const uv = spawnSync(
    '/home/marti/.local/bin/uv',
    ['run', '--offline', '--with', 'pydantic>=2.7', 'python3', '-c', 'import pydantic; print(pydantic.__version__)'],
    { encoding: 'utf8', timeout: 15_000 },
  );
  if (uv.status === 0) {
    return { cmd: '/home/marti/.local/bin/uv', prefix: ['run', '--offline', '--with', 'pydantic>=2.7', 'python3'], ok: true };
  }
  return { cmd: 'python3', prefix: [], ok: false };
}

const PYDANTIC_ENV = probePydantic();

describe('Canon 0.9 Track 2: python-app Decimal, Interval, Combinators & Ghost Erasure', () => {
  test('end-to-end span_ranking matches Core evaluator exact outputs with ghost erasure', () => {
    const src = `canon 0.9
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
    const program = checkSpec(src, 'span_ranking.canon');
    const area = program.areas.get('span_ranking')!;
    const pyCode = generatePythonAppCode({ area, program, options: { codec: DEFAULT_CANON_CONFIG.codec } });
    expect(pyCode).not.toContain('last_count');

    withTempDir(dir => {
      compileAndRunPy(
        dir,
        'span_ranking_contract.py',
        pyCode,
        `
import sys
sys.path.insert(0, sys.argv[1])
import span_ranking_contract as m

def mk(name, lo, hi, rate):
    return {"name": name, "window": {"start": lo, "end": hi}, "rate": rate}

items = [
    mk("beta", 0, 3, "2.50"),
    mk("alpha", 1, 5, "2.50"),
    mk("low", 0, 10, "0.50"),
    mk("top", 2, 4, "4.00"),
]
top2 = m.rank_top(items, "1.00", 2)
assert [x.name for x in top2] == ["top", "alpha"], top2
assert [x.rate for x in top2] == ["4.00", "2.50"], top2
weighted = m.total_weighted(items)
assert weighted == "30.50", weighted

# Record-level where enforced on dataclass construction, dataclasses.replace, and decode
import dataclasses
bad = m.decode_spanscore({"name": "bad", "window": {"start": 5, "end": 2}, "rate": "1.00"})
assert not bad.ok, bad
try:
    m._O_SpanScore(name="bad", window=m.CanonInterval(5, 2), rate=m._Decimal("1.00"))
    raise AssertionError("Expected interval failure")
except ValueError:
    pass
good_rec = m._O_SpanScore(name="ok", window=m.CanonInterval(1, 3), rate=m._Decimal("1.00"))
updated = dataclasses.replace(good_rec, rate=m._Decimal("2.00"))
assert updated.rate == m._Decimal("2.00")
print("SPAN_RANKING_OK")
`,
      );
    });
  });

  test('ghost erasure removes ghost fields, state, rules, blocks, assignments, and create initializers from python-app while oracle retains them', () => {
    const src = `canon 0.9
area ghost_demo

entity Item bound 4 {
  var value: Int
  ghost var shadow_tag: Int
}

state {
  var total: Int = 0
  ghost var ghost_total: Int = 0
}

ghost rule ghost_calc(x: Int) -> Int
  because "Ghost helper rule must be erased in production targets"
  = x + 999

rule visible_calc(x: Int) -> Int
  because "Visible rule stays in production targets"
  = x + 1

action add_item(v: Int) -> Int
  because "Updates runtime and ghost state"
{
  let it = create Item { value: v, shadow_tag: v * 2 }
  state.total := state.total + v
  ghost {
    state.ghost_total := state.ghost_total + v
    it.shadow_tag := v * 3
  }
  return next(state.total)
}
`;
    const program = checkSpec(src, 'ghost_demo.canon');
    const area = program.areas.get('ghost_demo')!;
    const appCode = generatePythonAppCode({ area, program, options: { codec: DEFAULT_CANON_CONFIG.codec } });
    const pydanticCode = generatePythonPydanticCode({ area, program, options: { codec: DEFAULT_CANON_CONFIG.codec } });
    const oracleCode = generatePythonOracleCode(area, program);

    for (const prod of [appCode, pydanticCode]) {
      expect(prod).not.toContain('ghost_total');
      expect(prod).not.toContain('shadow_tag');
      expect(prod).not.toContain('ghost_calc');
    }
    expect(appCode).toContain('def visible_calc(');
    expect(oracleCode).toContain('ghost_total');
    expect(oracleCode).toContain('shadow_tag');
    expect(oracleCode).toContain('ghost_calc');

    withTempDir(dir => {
      compileAndRunPy(
        dir,
        'ghost_demo_contract.py',
        appCode,
        `
import sys
sys.path.insert(0, sys.argv[1])
import ghost_demo_contract as m
assert m.visible_calc(4) == 5
s0 = m.create_initial_ghost_demo_state()
assert "total" in s0.state and "ghost_total" not in s0.state
sr = m.step_ghost_demo_action(s0, m.ActionInput("add_item", {"v": 7}))
assert sr.ok and sr.outcome.result == 7
assert sr.next_state.state["total"] == 7
assert "ghost_total" not in sr.next_state.state
ent_row = next(iter(sr.next_state.entities["Item"].values()))
assert ent_row.value == 7 and not hasattr(ent_row, "shadow_tag")
print("GHOST_OK")
`,
      );
    });
  });

  test('all 15 list_* combinators, asc/desc tuple stability, astral Unicode sort, enum declaration rank, and canonical to_list(Set)', () => {
    const src = `canon 0.9
area comb_demo

enum Priority = prio_high | prio_low | prio_mid

record Row {
  label: String
  score: Int
  prio: Priority
}

rule c_map(xs: List<Int>) -> List<Int> because "Map items by doubling" = list_map(xs, fn(x) => x * 2)
rule c_filter(xs: List<Int>) -> List<Int> because "Filter positive items" = list_filter(xs, fn(x) => x > 0)
rule c_flat_map(xs: List<Int>) -> List<Int> because "Flat map items into pairs" = list_flat_map(xs, fn(x) => [x, -x])
rule c_fold(xs: List<Decimal(8, 2)>) -> Decimal(38, 2) because "Fold decimals by addition" = list_fold(xs, 0.00, fn(acc, x) => acc + x)
rule c_any(xs: List<Int>) -> Bool because "Check if any item is negative" = list_any(xs, fn(x) => x < 0)
rule c_all(xs: List<Int>) -> Bool because "Check if all items are positive" = list_all(xs, fn(x) => x > 0)
rule c_count(xs: List<Int>) -> Int because "Count even items" = list_count(xs, fn(x) => x mod 2 == 0)
rule c_find(xs: List<Int>) -> Option<Int> because "Find first item above ten" = list_find(xs, fn(x) => x > 10)
rule c_partition(xs: List<Int>) -> (List<Int>, List<Int>) because "Partition non-negative items" = list_partition(xs, fn(x) => x >= 0)
rule c_dedup(xs: List<Row>) -> List<Row> because "Dedup rows by score" = list_dedup_by(xs, fn(r) => r.score)
rule c_group(xs: List<Row>) -> Map<Priority, List<Row>> because "Group rows by priority" = list_group_by(xs, fn(r) => r.prio)
rule c_take(xs: List<Int>, n: Int) -> List<Int> because "Take first n items" = list_take(xs, n)
rule c_sort(xs: List<Row>) -> List<Row> because "Sort by prio asc then score desc then label asc" = list_sort_by(xs, fn(r) => (asc(r.prio), desc(r.score), asc(r.label)))
rule c_sort_str(xs: List<String>) -> List<String> because "Sort strings by Unicode code point" = list_sort_by(xs, fn(s) => asc(s))
rule c_min_by(xs: List<Row>) -> Option<Row> because "Find minimum row by score" = list_min_by(xs, fn(r) => r.score)
rule c_max_by(xs: List<Row>) -> Option<Row> because "Find maximum row by score" = list_max_by(xs, fn(r) => r.score)
rule c_set_to_list(s: Set<String>) -> List<String> because "Convert set to canonical sorted list" = to_list(s)
`;
    const program = checkSpec(src, 'comb_demo.canon');
    const area = program.areas.get('comb_demo')!;
    const pyCode = generatePythonAppCode({ area, program, options: { codec: DEFAULT_CANON_CONFIG.codec } });

    withTempDir(dir => {
      compileAndRunPy(
        dir,
        'comb_demo_contract.py',
        pyCode,
        `
import sys
sys.path.insert(0, sys.argv[1])
import comb_demo_contract as m

assert m.c_map([1, 2, 3]) == [2, 4, 6]
assert m.c_filter([-1, 0, 2, 3]) == [2, 3]
assert m.c_flat_map([1, 2]) == [1, -1, 2, -2]
assert m.c_fold(["1.25", "2.75", "0.50"]) == "4.50"
assert m.c_any([1, -2, 3]) is True and m.c_any([1, 2]) is False
assert m.c_all([1, 2]) is True and m.c_all([1, 0]) is False
assert m.c_count([1, 2, 3, 4]) == 2
assert m.c_find([1, 12, 20]) == 12 and m.c_find([1, 2]) is None
assert m.c_partition([-1, 0, 2, -3]) == ([0, 2], [-1, -3])
assert m.c_take([1, 2, 3, 4], 2) == [1, 2] and m.c_take([1, 2], -1) == []

rows = [
    {"label": "b", "score": 10, "prio": "prio_low"},
    {"label": "a", "score": 20, "prio": "prio_high"},
    {"label": "c", "score": 10, "prio": "prio_mid"},
    {"label": "d", "score": 10, "prio": "prio_low"},
]
# Declaration order: prio_high (0) < prio_low (1) < prio_mid (2) (NOT alphabetical!)
s_rows = m.c_sort(rows)
assert [(r.prio, r.score, r.label) for r in s_rows] == [
    ("prio_high", 20, "a"),
    ("prio_low", 10, "b"),
    ("prio_low", 10, "d"),
    ("prio_mid", 10, "c"),
], s_rows

# Dedup keeps first occurrence
dd = m.c_dedup(rows)
assert [r.label for r in dd] == ["b", "a"], dd

# Group by keys sorted by declaration order
grp = m.c_group(rows)
assert [k for k, _ in grp] == ["prio_high", "prio_low", "prio_mid"], grp

assert m.c_min_by(rows).label == "b"
assert m.c_max_by(rows).label == "a"
assert m.c_min_by([]) is None and m.c_max_by([]) is None

# Astral Unicode code-point order: U+FF00 < U+1F600 (😀)
assert m.c_sort_str(["😀", "\uff00", "z"]) == ["z", "\uff00", "😀"]
assert m.c_set_to_list(["😀", "a", "\uff00"]) == ["a", "\uff00", "😀"]
print("COMBINATORS_OK")
`,
      );
    });
  });

  test('Decimal(P, S) 6 rounding modes, div_decimal, fit_decimal, prec=76 product, -0.00 normalization, and strict parsing', () => {
    const src = `canon 0.9
area dec_demo

rule r_mode(x: Decimal(10, 2), mode: RoundingMode) -> Decimal(10, 1)
  because "Round x to scale 1 with given mode"
  = round_decimal(x, 1, mode)

rule d_mode(a: Decimal(10, 2), b: Decimal(10, 2), mode: RoundingMode) -> Decimal(10, 2)
  because "Divide a by b to scale 2 with given mode"
  = div_decimal(a, b, 2, mode)

rule fit_it(x: Decimal(10, 3)) -> Result<Decimal(6, 2), String>
  because "Fit decimal to (6, 2)"
  = fit_decimal(x, 6, 2)

rule abs_neg(x: Decimal(8, 2)) -> (Decimal(8, 2), Decimal(8, 2))
  because "Abs and unary negation"
  = (abs_decimal(x), -x)

rule wide_prod(a: Decimal(19, 0), b: Decimal(19, 0)) -> Decimal(19, 0)
  because "Exact 19x19 product then divide back without premature rounding"
  = div_decimal(a * b, a, 0, trunc)
`;
    const program = checkSpec(src, 'dec_demo.canon');
    const area = program.areas.get('dec_demo')!;
    const pyCode = generatePythonAppCode({ area, program, options: { codec: DEFAULT_CANON_CONFIG.codec } });

    withTempDir(dir => {
      compileAndRunPy(
        dir,
        'dec_demo_contract.py',
        pyCode,
        `
import sys
sys.path.insert(0, sys.argv[1])
import dec_demo_contract as m

# All 6 rounding modes on +0.25, +0.35, -0.25, -0.35 (scale 2 -> scale 1)
assert m.r_mode("0.25", "half_even") == "0.2"
assert m.r_mode("0.35", "half_even") == "0.4"
assert m.r_mode("-0.25", "half_even") == "-0.2"
assert m.r_mode("-0.35", "half_even") == "-0.4"
assert m.r_mode("0.25", "half_up") == "0.3"
assert m.r_mode("-0.25", "half_up") == "-0.3"
assert m.r_mode("0.25", "half_down") == "0.2"
assert m.r_mode("-0.25", "half_down") == "-0.2"
assert m.r_mode("0.21", "floor") == "0.2"
assert m.r_mode("-0.21", "floor") == "-0.3"
assert m.r_mode("0.21", "ceil") == "0.3"
assert m.r_mode("-0.21", "ceil") == "-0.2"
assert m.r_mode("0.29", "trunc") == "0.2"
assert m.r_mode("-0.29", "trunc") == "-0.2"

# -0.00 normalization
assert m.r_mode("-0.01", "trunc") == "0.0"
assert m._canon_format_decimal(m._Decimal("-0.00")) == "0.00"
assert m.abs_neg("0.00") == ("0.00", "0.00")
assert m.abs_neg("-3.50") == ("3.50", "3.50")

# div_decimal
assert m.d_mode("1.00", "3.00", "half_even") == "0.33"
assert m.d_mode("1.00", "8.00", "half_even") == "0.12"
assert m.d_mode("1.00", "8.00", "half_up") == "0.13"

# fit_decimal returns CanonResult(ok, value)
fr1 = m.fit_it("12.340")
assert fr1.ok is True and fr1.value == "12.34", fr1
fr2 = m.fit_it("12.345")
assert fr2.ok is False, fr2
fr3 = m.fit_it("99999.000")
assert fr3.ok is False, fr3

# 19x19 rule passes while 38-digit * 2 enforces 38-digit overflow (#16/#21)
assert m.wide_prod("9" * 19, "2") == "2"
big = m._Decimal("9" * 38)
try:
    m._canon_mul_decimal(big, m._Decimal("2"))
    raise AssertionError("Expected 38-digit overflow on big * 2")
except ValueError:
    pass
# Direct division on 38-digit values remains exact
assert m._canon_div_decimal(big, big, 0, "trunc") == m._Decimal("1")

# Strict fixed-scale parser rejects bad literals
for bad in ["1e2", "NaN", "Infinity", "-Infinity", "+1.00", "1.2", "1.234", "1000.00", 1.23, True]:
    try:
        m._canon_parse_decimal_fixed(bad, 5, 2)
        raise AssertionError(f"Expected rejection for {bad!r}")
    except ValueError:
        pass
print("DECIMAL_OK")
`,
      );
    });
  });

  test('Interval<T> Allen helpers and temporal codec modes (iso_string, epoch_ms, temporal_api)', () => {
    const src = `canon 0.9
area iv_demo
  codec with {
    temporal: "temporal_api",
  }

rule allen(a: Interval<Int>, b: Interval<Int>) -> (Bool, Bool, Bool, Bool, Bool, Option<Interval<Int>>, Int)
  because "Evaluate all Allen interval helpers"
  = (
      interval_is_empty(a),
      interval_overlaps(a, b),
      interval_contains_elem(a, b.start),
      interval_contains(a, b),
      interval_adjacent(a, b),
      interval_intersect(a, b),
      interval_span(a)
    )

rule echo_ts(ts: Timestamp, dur: Duration) -> (Timestamp, Duration)
  because "Echo UTC datetime and timedelta"
  = (ts + dur, dur)
`;
    const program = checkSpec(src, 'iv_demo.canon');
    const area = program.areas.get('iv_demo')!;
    const pyCode = generatePythonAppCode({ area, program, options: { codec: DEFAULT_CANON_CONFIG.codec } });

    withTempDir(dir => {
      compileAndRunPy(
        dir,
        'iv_demo_contract.py',
        pyCode,
        `
import sys
from datetime import datetime, timedelta, timezone
sys.path.insert(0, sys.argv[1])
import iv_demo_contract as m

res = m.allen({"start": 1, "end": 5}, {"start": 5, "end": 8})
assert res == (False, False, False, False, True, None, 4), res

res2 = m.allen({"start": 1, "end": 10}, {"start": 3, "end": 6})
assert res2 == (False, True, True, True, False, {"start": 3, "end": 6}, 9), res2

# Empty interval never overlaps
res3 = m.allen({"start": 3, "end": 3}, {"start": 1, "end": 5})
assert res3 == (True, False, False, False, False, None, 0), res3

dt = datetime(2025, 1, 2, 3, 4, 5, tzinfo=timezone.utc)
dur = timedelta(seconds=10)
out_dt, out_dur = m.echo_ts(dt, dur)
assert isinstance(out_dt, datetime) and out_dt.tzinfo == timezone.utc
assert out_dt == datetime(2025, 1, 2, 3, 4, 15, tzinfo=timezone.utc)
assert out_dur == dur
print("IV_TEMPORAL_OK")
`,
      );
    });
  });

  test('Hypothesis strategies emit st.decimals with bounds and ordered Interval<T>', () => {
    const src = `canon 0.9
area strat_demo

pub type Price = Decimal(8, 2) where self >= 0.00 and self <= 500.00
pub type Span = Interval<Int>

rule ok_price(p: Price, s: Span) -> Bool
  because "Simple predicate referencing Price and Span"
  = p >= 0.00 and interval_span(s) >= 0
`;
    const program = checkSpec(src, 'strat_demo.canon');
    const area = program.areas.get('strat_demo')!;
    const oracleCode = generatePythonOracleCode(area, program);
    expect(oracleCode).toContain('st.decimals(min_value=_canon_dec_from_mantissa(int(d[3]), d[2])');
    expect(oracleCode).toContain('allow_nan=False, allow_infinity=False');
    expect(oracleCode).toContain("'0', '50000'");
    expect(oracleCode).toContain("if k == 'interval':");
    withTempDir(dir => {
      compileAndRunPy(
        dir,
        'strat_demo_oracle_gen.py',
        oracleCode,
        `
import sys
sys.path.insert(0, sys.argv[1])
import strat_demo_oracle_gen as m
rng = m._LcgRng(7)
for _ in range(25):
    p = m.sample_value('Price', rng)
    assert m._Decimal('0.00') <= p <= m._Decimal('500.00'), p
    iv = m.sample_value('Span', rng)
    assert isinstance(iv, m.CanonInterval) and iv.start <= iv.end, iv
print("STRAT_OK")
`,
      );
    });
  });
});

describe('Canon 0.9 Track 2: py-pydantic Decimal, Interval & Record where', () => {
  test('live Pydantic v2 validation for string/number Decimal, linear where bounds, Interval, and record where', () => {
    const src = `canon 0.9
area pyd_v09
  codec with {
    decimal: "string",
  }

pub type BoundedDec = Decimal(8, 2) where self >= 0.00 and self <= 999.99
pub type StrictPosDec = BoundedDec where self > 0.00

pub type NumDec = Decimal(6, 2) codec with {
  decimal: "number",
}

pub record Quote {
  price: BoundedDec,
  pos_price: StrictPosDec,
  ratio: NumDec,
  window: Interval<Int>,
  ghost_note: String,
}

pub record ValidRange {
  lo: Int,
  hi: Int,
} where self.lo <= self.hi

entity E bound 2 {
  var pub_x: Int
  ghost var secret_g: Int
}
`;
    const program = checkSpec(src, 'pyd_v09.canon');
    const area = program.areas.get('pyd_v09')!;
    const pyCode = generatePythonPydanticCode({
      area,
      program,
      options: { codec: DEFAULT_CANON_CONFIG.codec, codegen: { pub_only: true, areas: {} } },
    });

    expect(pyCode).not.toContain('secret_g');
    expect(pyCode).toContain('max_digits=8, decimal_places=2, ge=Decimal("0.00"), le=Decimal("999.99")');
    expect(pyCode).toContain('gt=Decimal("0.00")');
    expect(pyCode).toContain('class _CanonInterval(BaseModel, Generic[_CanonIvT]):');
    expect(pyCode).toContain('def _check_record_where(self) -> ValidRange:');

    withTempDir(dir => {
      const modPath = join(dir, 'pyd_v09_schema.py');
      writeFileSync(modPath, pyCode, 'utf8');
      const comp = spawnSync('python3', ['-m', 'py_compile', modPath], { encoding: 'utf8' });
      expect(comp.stderr).toBe('');
      expect(comp.status).toBe(0);

      if (!PYDANTIC_ENV.ok) {
        console.warn('Skipping live Pydantic v2 runtime assertions (pydantic unavailable)');
        return;
      }

      const rt = spawnSync(
        PYDANTIC_ENV.cmd,
        [
          ...PYDANTIC_ENV.prefix,
          '-c',
          `
import sys
from decimal import Decimal
sys.path.insert(0, sys.argv[1])
from pydantic import ValidationError
import pyd_v09_schema as m

q = m.Quote.model_validate({
    "price": "-0.00",
    "pos_price": "12.50",
    "ratio": 1.5,
    "window": {"start": 2, "end": 5},
    "ghost_note": "ok",
})
assert q.price == Decimal("0.00")
assert q.pos_price == Decimal("12.50")
assert q.ratio == Decimal("1.50")
dumped = q.model_dump(mode="json")
assert dumped["price"] == "0.00", dumped
assert dumped["pos_price"] == "12.50", dumped
assert dumped["ratio"] == 1.5 and isinstance(dumped["ratio"], float), dumped
assert dumped["window"] == {"start": 2, "end": 5}, dumped

# Reject bad decimal strings
for bad in ["1e2", "NaN", "Infinity", "+1.00", "1.2", "1.234", "1000.00", "-0.01", 12.5]:
    try:
        m.Quote.model_validate({"price": bad, "pos_price": "1.00", "ratio": 1.0, "window": {"start": 1, "end": 2}, "ghost_note": "x"})
        raise AssertionError(f"Expected decimal string failure for {bad!r}")
    except ValidationError:
        pass

# Reject chained StrictPosDec == 0.00
try:
    m.Quote.model_validate({"price": "0.00", "pos_price": "0.00", "ratio": 1.0, "window": {"start": 1, "end": 2}, "ghost_note": "x"})
    raise AssertionError("Expected StrictPosDec failure for 0.00")
except ValidationError:
    pass

# Reject bad decimal numbers (bool, str, NaN, scale overflow, precision overflow)
for bad_num in [True, "1.50", float("nan"), float("inf"), 1.234, 10000.0]:
    try:
        m.Quote.model_validate({"price": "1.00", "pos_price": "1.00", "ratio": bad_num, "window": {"start": 1, "end": 2}, "ghost_note": "x"})
        raise AssertionError(f"Expected decimal number failure for {bad_num!r}")
    except ValidationError:
        pass

# Reject Interval start > end
try:
    m.Quote.model_validate({"price": "1.00", "pos_price": "1.00", "ratio": 1.0, "window": {"start": 9, "end": 2}, "ghost_note": "x"})
    raise AssertionError("Expected interval failure")
except ValidationError:
    pass

# Record-level where acceptance & rejection
vr = m.ValidRange.model_validate({"lo": 1, "hi": 5})
assert vr.lo == 1 and vr.hi == 5
try:
    m.ValidRange.model_validate({"lo": 9, "hi": 5})
    raise AssertionError("Expected ValidRange failure")
except ValidationError:
    pass

print("PYDANTIC_V09_OK")
`,
          dir,
        ],
        { encoding: 'utf8', timeout: 20_000 },
      );
      expect(rt.stderr).toBe('');
      expect(rt.stdout.trim()).toBe('PYDANTIC_V09_OK');
    });
  });

  test('reviewer #52 regressions: Interval<Decimal>, non-alphabetical Interval<Enum>, Decimal(6,0) float 100.0, fit_decimal InvalidOp, default scale padding, finer-scale where bounds, record where', () => {
    const src = `canon 0.9
area rev52_py
  codec with {
    decimal: "string",
    temporal: "iso_string",
  }

pub enum Tier = z_first | a_second

pub type IntDec = Decimal(6, 0) codec with {
  decimal: "number",
}

pub type TightDec = Decimal(8, 2) where self > -0.005 and self < 0.005

pub record TierWindow {
  span: Interval<Tier>,
  price_span: Interval<Decimal(8, 2)>,
  whole: IntDec,
  when: Timestamp,
}

pub record ValidRange {
  lo: Int,
  hi: Int,
} where self.lo <= self.hi

pub type DefaultUnion =
  | d_one { price: Decimal(8, 2) = 1.5 }
  codec with { tag_field: "kind" }

rule check_tier_iv(iv: Interval<Tier>) -> Bool
  because "Accept non-alphabetical enum interval in declaration order"
  = interval_span(interval_of(0, 1)) == 1 and not interval_is_empty(iv)

rule check_dec_iv(iv: Interval<Decimal(8, 2)>) -> Decimal(9, 2)
  because "Compute span on Decimal interval crossing digit boundary 9.00..10.00"
  = interval_span(iv)

rule fit_wide(x: Decimal(38, 0)) -> Result<Decimal(38, 38), String>
  because "Fitting large integer into scale 38 returns Err rather than crashing"
  = fit_decimal(x, 38, 38)
`;
    const program = checkSpec(src, 'rev52_py.canon');
    const area = program.areas.get('rev52_py')!;
    const appCode = generatePythonAppCode({ area, program, options: { codec: DEFAULT_CANON_CONFIG.codec } });
    const pydanticCode = generatePythonPydanticCode({ area, program, options: { codec: DEFAULT_CANON_CONFIG.codec, codegen: { pub_only: true, areas: {} } } });
    const oracleCode = generatePythonOracleCode(area, program);

    // Finer-scale bounds: self > -0.005 and self < 0.005 on Decimal(8, 2) must include 0.00 ('0', '0')!
    expect(oracleCode).toContain("('decimal', 8, 2, '0', '0')");
    // Default decimal literal 1.5 coerced to Decimal(8, 2) must emit "1.50"
    expect(appCode).toContain('"1.50"');

    withTempDir(dir => {
      compileAndRunPy(
        dir,
        'rev52_py_contract.py',
        appCode,
        `
import dataclasses, sys
sys.path.insert(0, sys.argv[1])
import rev52_py_contract as m

# 1. Interval<Decimal> "9.00" <= "10.00" (NOT lexicographic "9.00" > "10.00"!)
assert m.check_dec_iv({"start": "9.00", "end": "10.00"}) == "1.00"
tw = m.decode_tierwindow({
    "span": {"start": "z_first", "end": "a_second"},
    "price_span": {"start": "9.00", "end": "10.00"},
    "whole": 100.0,
    "when": "2025-01-01T00:00:00Z",
})
assert tw.ok, tw
assert m.check_tier_iv({"start": "z_first", "end": "a_second"}) is True
# Inverted non-alphabetical enum interval rejected
assert not m.decode_tierwindow({
    "span": {"start": "a_second", "end": "z_first"},
    "price_span": {"start": "9.00", "end": "10.00"},
    "whole": 100.0,
    "when": "2025-01-01T00:00:00Z",
}).ok

# 2. Decimal(6, 0) accepts exact float 100.0, rejects 100.5
assert m._canon_parse_decimal_number(100.0, 6, 0) == m._Decimal("100")
try:
    m._canon_parse_decimal_number(100.5, 6, 0)
    raise AssertionError("Expected 100.5 rejection")
except ValueError:
    pass

# 3. fit_decimal returns Err (not InvalidOperation) on extreme exponent
fr = m.fit_wide("9" * 38)
assert fr.ok is False, fr

# 4. Record-level where rejected on decode_*, _O_* construction, and dataclasses.replace
assert not m.decode_validrange({"lo": 9, "hi": 5}).ok
assert m.decode_validrange({"lo": 2, "hi": 5}).ok
try:
    m._O_ValidRange(lo=9, hi=5)
    raise AssertionError("Expected ValidRange construction failure")
except m.SpecRefinementError:
    pass
good_vr = m._O_ValidRange(lo=2, hi=5)
try:
    dataclasses.replace(good_vr, lo=9)
    raise AssertionError("Expected ValidRange replace failure")
except m.SpecRefinementError:
    pass

# 5. Coerced decimal default 1.5 -> "1.50"
du = m.decode_defaultunion({"kind": "d_one"})
assert du.ok and du.value["price"] == "1.50", du
print("REV52_APP_OK")
`,
      );

      if (!PYDANTIC_ENV.ok) return;
      const modPath = join(dir, 'rev52_pyd.py');
      writeFileSync(modPath, pydanticCode, 'utf8');
      const rt = spawnSync(
        PYDANTIC_ENV.cmd,
        [
          ...PYDANTIC_ENV.prefix,
          '-c',
          `
import sys
from decimal import Decimal
sys.path.insert(0, sys.argv[1])
from pydantic import ValidationError
import rev52_pyd as m

tw = m.TierWindow.model_validate({
    "span": {"start": "z_first", "end": "a_second"},
    "price_span": {"start": "9.00", "end": "10.00"},
    "whole": 100.0,
    "when": "2025-01-01T00:00:00Z",
})
assert tw.whole == Decimal("100")
assert tw.span.start == "z_first" and tw.span.end == "a_second"

# Inverted non-alphabetical enum rejected
try:
    m.TierWindow.model_validate({
        "span": {"start": "a_second", "end": "z_first"},
        "price_span": {"start": "9.00", "end": "10.00"},
        "whole": 100.0,
        "when": "2025-01-01T00:00:00Z",
    })
    raise AssertionError("Expected inverted Tier interval failure")
except ValidationError:
    pass

# 100.5 rejected for Decimal(6, 0)
try:
    m.TierWindow.model_validate({
        "span": {"start": "z_first", "end": "a_second"},
        "price_span": {"start": "9.00", "end": "10.00"},
        "whole": 100.5,
        "when": "2025-01-01T00:00:00Z",
    })
    raise AssertionError("Expected 100.5 failure")
except ValidationError:
    pass

# Invalid ISO datetime rejected
try:
    m.TierWindow.model_validate({
        "span": {"start": "z_first", "end": "a_second"},
        "price_span": {"start": "9.00", "end": "10.00"},
        "whole": 100.0,
        "when": "not-a-timestamp",
    })
    raise AssertionError("Expected invalid iso_string timestamp failure")
except ValidationError:
    pass
print("REV52_PYD_OK")
`,
          dir,
        ],
        { encoding: 'utf8', timeout: 20_000 },
      );
      expect(rt.stderr).toBe('');
      expect(rt.stdout.trim()).toBe('REV52_PYD_OK');
    });
  });
});
