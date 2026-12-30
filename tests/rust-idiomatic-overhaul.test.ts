import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkProgram, parse } from '../src/core/index.ts';
import { generateRustAppFiles } from '../src/targets/rust/app-emitter.ts';
import { generateRustRuntimeFile } from '../src/targets/rust/codegen/runtime-v09.ts';
import { generateRustSerdeFiles } from '../src/targets/rust/serde-emitter.ts';

function compileSpec(src: string, file: string) {
  const parsed = parse(src, file, { checkFileName: false });
  expect(parsed.ast).not.toBeNull();
  expect(parsed.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  const checked = checkProgram([{ file, ast: parsed.ast! }]);
  expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  return checked.program;
}

describe('Idiomatic Rust Edition 2024 codegen overhaul (Wave 1)', () => {
  test('P0 BTreeSet subset ops, exhaustive match grids, Copy/Default, iterator fusion, borrowed params, empty-contract omission', () => {
    const spec = `
canon 1.0

area billing

pub enum Tier = free | pro | enterprise
pub enum Region = us | eu

pub record LineItem {
  taxable: Bool
  cents: Int
}

pub record Point {
  x: Int
  y: Int
}

pub type MoneyTag = flat(Int) | pct(Int)

pub grid shipping_fee(tier: Tier, region: Region) -> Int
  because "Deterministic shipping matrix"
{
  | tier       | region | => fee |
  | enterprise | _      | => 0   |
  | pro        | us     | => 500 |
  | pro        | eu     | => 900 |
  | free       | us     | => 1200 |
  | free       | eu     | => 1800 |
}

pub rule set_rels(a: Set<Int>, b: Set<Int>) -> (Bool, Bool, Bool, Bool)
  because "Set ordering uses subset/superset semantics, never lexicographical BTreeSet Ord"
  = (a <= b, a < b, a >= b, a > b)

pub rule taxable_total(items: List<LineItem>) -> Int
  because "Lazy fused pipeline over items"
  = list_fold(
      list_map(
        list_filter(items, fn(x) => x.taxable),
        fn(x) => x.cents
      ),
      0,
      fn(acc, c) => acc + c
    )

pub rule greet_len(prefix: String, name: String) -> Int
  because "Borrowed &str params with zero heap allocation"
  = len(concat_str(prefix, name))

pub rule make_point() -> Point
  because "Copy + Default scalar record"
  = Point { x: 1, y: 2 }

pub rule tag_val(t: MoneyTag) -> Int
  because "Copy union passed by value"
  = match t {
      | flat(let v) => v
      | pct(let p) => p
    }
`;
    const program = compileSpec(spec, 'billing.canon');
    const area = program.areas.get('billing')!;
    const appRes = generateRustAppFiles({ area, program, runtimeModPath: 'super::_runtime' });
    const appRs = appRes.files[0]!.content;
    const rtRs = generateRustRuntimeFile(appRes.usedRuntimeHelpers, false);
    const serdeRs = generateRustSerdeFiles(program)[0]!.content;

    // Preamble stripped to #![allow(dead_code)]
    expect(appRs).toContain('#![allow(dead_code)]');
    expect(appRs).not.toContain('unused_parens');
    expect(appRs).not.toContain('unused_variables');
    expect(appRs).not.toContain('clippy::all');

    // Pure stateless area omits empty ActionInput/QueryInput/StepOutcome enums
    expect(appRs).not.toContain('pub enum ActionInput');
    expect(appRs).not.toContain('pub enum QueryInput');
    expect(appRs).not.toContain('pub enum StepOutcome');

    // Copy + Default derived on scalar record, Copy on all-Copy union
    expect(appRs).toMatch(/#\[derive\(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Default\)\]\s*pub struct Point/);
    expect(appRs).toMatch(/#\[derive\(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash\)\]\s*pub enum MoneyTag/);

    // BTreeSet subset/superset lowering (never raw <= / < / >= / >)
    expect(appRs).toContain('.is_subset(');
    expect(appRs).toContain('.is_superset(');

    // Exhaustive match grid with zero _ => unreachable!()
    const feeStart = appRs.indexOf('pub fn shipping_fee(');
    const feeEnd = appRs.indexOf('\n}\n', feeStart) + 3;
    const feeFn = appRs.slice(feeStart, feeEnd);
    expect(feeFn).toContain('match (tier, region) {');
    expect(feeFn).not.toContain('unreachable!');

    // Lazy iterator fusion (no intermediate .collect::<Vec<_>>())
    const totStart = appRs.indexOf('pub fn taxable_total(');
    const totEnd = appRs.indexOf('\n}\n', totStart) + 3;
    const totFn = appRs.slice(totStart, totEnd);
    expect(totFn).not.toContain('collect::<Vec<_>>()');
    expect(totFn).toContain('.filter(');
    expect(totFn).toContain('.map(');
    expect(totFn).toContain('.fold(');

    // Borrowed params & no fn_ prefix
    expect(appRs).toContain('pub fn taxable_total(items: &[LineItem])');
    expect(appRs).toContain('pub fn greet_len(prefix: &str, name: &str)');
    expect(appRs).not.toContain('pub fn fn_');

    // Serde borrowing wrapper (zero v.clone() in to_serde_json_*)
    expect(serdeRs).toContain('SerdePointRef(v)');
    expect(serdeRs).not.toContain('SerdePoint(v.clone())');

    // Compile & execute with rustc --edition 2024 -D warnings
    const dir = mkdtempSync(join(tmpdir(), 'canon-rs-overhaul-'));
    try {
      writeFileSync(join(dir, '_runtime.rs'), rtRs, 'utf8');
      writeFileSync(join(dir, 'billing.rs'), appRs, 'utf8');
      writeFileSync(
        join(dir, 'main.rs'),
        `
mod _runtime;
mod billing;
use std::collections::BTreeSet;
use billing::*;

fn main() {
    // P0 BTreeSet subset semantics regression (lexicographical would say {1,2} < {2} is true!)
    let s12 = BTreeSet::from([1, 2]);
    let s2 = BTreeSet::from([2]);
    let s123 = BTreeSet::from([1, 2, 3]);
    assert_eq!(set_rels(&s12, &s2), (false, false, true, true));
    assert_eq!(set_rels(&s12, &s123), (true, true, false, false));
    assert_eq!(set_rels(&s12, &s12), (true, false, true, false));
    assert_eq!(set_rels(&s2, &s12), (true, true, false, false));

    // Exhaustive grid
    assert_eq!(shipping_fee(Tier::Enterprise, Region::Eu), 0);
    assert_eq!(shipping_fee(Tier::Pro, Region::Us), 500);
    assert_eq!(shipping_fee(Tier::Free, Region::Eu), 1800);

    // Fused pipeline
    let items = [
        LineItem { taxable: true, cents: 100 },
        LineItem { taxable: false, cents: 500 },
        LineItem { taxable: true, cents: 250 },
    ];
    assert_eq!(taxable_total(&items), 350);

    // Borrowed &str
    assert_eq!(greet_len("hi ", "Ada"), 6);

    // Copy + Default
    let p = Point::default();
    let p2 = p; // Copy move does not consume p
    assert_eq!(p, p2);
    assert_eq!(make_point(), Point { x: 1, y: 2 });

    let t = MoneyTag::Flat(42);
    let t2 = t;
    assert_eq!(tag_val(t) + tag_val(t2), 84);
}
`,
        'utf8',
      );
      const bin = join(dir, 'overhaul_bin');
      execFileSync('rustc', ['--edition', '2024', '-D', 'warnings', join(dir, 'main.rs'), '-o', bin], {
        cwd: dir,
        encoding: 'utf8',
        stdio: 'pipe',
      });
      execFileSync(bin, [], { cwd: dir, encoding: 'utf8', stdio: 'pipe' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('examples/routing.canon emits clean Rust and compiles with -D warnings', () => {
    const src = readFileSync(join(process.cwd(), 'examples/routing.canon'), 'utf8');
    const program = compileSpec(src, 'examples/routing.canon');
    const area = program.areas.get('routing')!;
    const appRes = generateRustAppFiles({ area, program, runtimeModPath: 'super::_runtime' });
    const appRs = appRes.files[0]!.content;
    const rtRs = generateRustRuntimeFile(appRes.usedRuntimeHelpers, false);

    // Verify routing.canon StepOutcome has Display + Error
    expect(appRs).toContain('impl<S: fmt::Debug, O: fmt::Debug> fmt::Display for StepOutcome<S, O>');
    expect(appRs).toContain('impl<S: fmt::Debug, O: fmt::Debug> std::error::Error for StepOutcome<S, O>');
    // Verify eligible_pools is an exhaustive match with zero unreachable!
    const epStart = appRs.indexOf('pub fn eligible_pools(');
    const epEnd = appRs.indexOf('\n}\n', epStart) + 3;
    const epFn = appRs.slice(epStart, epEnd);
    expect(epFn).toContain('match (tier, workload) {');
    expect(epFn).not.toContain('unreachable!');

    const dir = mkdtempSync(join(tmpdir(), 'canon-routing-rs-'));
    try {
      writeFileSync(join(dir, '_runtime.rs'), rtRs, 'utf8');
      writeFileSync(join(dir, 'routing.rs'), appRs, 'utf8');
      writeFileSync(join(dir, 'lib.rs'), 'pub mod _runtime;\npub mod routing;\n', 'utf8');
      execFileSync('rustc', ['--edition', '2024', '--crate-type', 'lib', '-D', 'warnings', join(dir, 'lib.rs'), '-o', join(dir, 'librouting.rlib')], {
        cwd: dir,
        encoding: 'utf8',
        stdio: 'pipe',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
