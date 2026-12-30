import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkProgram, parse } from '../src/core/index.ts';
import { getOrLowerArea } from '../src/core/ir/lower.ts';
import { generateRustAppFiles } from '../src/targets/rust/app-emitter.ts';
import { generateRustRuntimeFile } from '../src/targets/rust/codegen/runtime-v09.ts';
import { generateRustWorkflowModule } from '../src/targets/rust/codegen/workflow-emit.ts';
import { stripOuterParens } from '../src/targets/rust/codegen/expr-ownership.ts';
import { generateRustSerdeCode } from '../src/targets/rust/serde-emitter.ts';

function compileSpecs(sources: Readonly<Record<string, string>>) {
  const inputs = Object.entries(sources).map(([file, src]) => {
    const p = parse(src, file, { checkFileName: false });
    expect(p.ast, p.diagnostics.map(d => `${d.code}: ${d.message}`).join('; ')).not.toBeNull();
    expect(p.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    return { file, ast: p.ast! };
  });
  const checked = checkProgram(inputs);
  expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  return checked.program;
}

function runRust(files: Readonly<Record<string, string>>, mainRs: string): void {
  const dir = mkdtempSync(join(tmpdir(), 'canon-rc2-rs-'));
  try {
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(dir, name), content, 'utf8');
    }
    writeFileSync(join(dir, 'main.rs'), mainRs, 'utf8');
    const bin = join(dir, 'rc2_bin');
    execFileSync('rustc', ['--edition', '2024', '-D', 'warnings', join(dir, 'main.rs'), '-o', bin], {
      cwd: dir,
      encoding: 'utf8',
      stdio: 'pipe',
    });
    execFileSync(bin, [], { cwd: dir, encoding: 'utf8', stdio: 'pipe' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('RC2 Rust review #111 fixes (all 18 items)', () => {
  test('stripOuterParens tracks brackets, braces, and string literals (#111-8)', () => {
    expect(stripOuterParens('(xs == vec![1, 2] && vec![1, 2] == xs)')).toBe('xs == vec![1, 2] && vec![1, 2] == xs');
    expect(stripOuterParens('(a, b)')).toBe('(a, b)');
    expect(stripOuterParens('(f("a, b"))')).toBe('f("a, b")');
    expect(stripOuterParens('({ let x = (1, 2); x })')).toBe('{ let x = (1, 2); x }');
  });

  test('app codegen fixes: skip precedence, unused struct/keyword binders, list `in`, bytes Ord, helper collisions, queries, stripOuterParens', () => {
    const spec = `
canon 1.0

area rc2_app

pub enum A = a1 | a2
pub enum B = b1 | b2

pub record Item { id: Int, label: String }
pub record Pt { x: Int, y: Int }
pub type Ev = click { x: Int, y: Int } | ping(Int)

state {
  counter: Int = 0
}

pub grid skip_grid(a: A, b: B) -> Int
  because "skip arm must run before wildcard row"
{
  skip when a == a1 and b == b1 because "blocked pair"
  | a  | b  | => out |
  | a1 | _  | => 10  |
  | a2 | b1 | => 20  |
  | a2 | b2 | => 30  |
}

pub grid skip_inactive(a: A, b: B) -> Int
  because "imperative skip must not trigger unreachable fallback arm"
{
  skip when b == b1 because "inactive col skip"
  | a  | b | => out |
  | a1 | _ | => 1   |
  | a2 | _ | => 2   |
}

pub rule unused_named_and_rec(e: Ev, p: Pt) -> Int
  because "unused shorthand fields emit field: _, never _field"
  = (match e { | click { x: _, y: let y } => y | ping(let type) => type }) + (match p { | Pt { x: let x, y: _ } => x })

pub rule list_in_checks(xs: List<String>, s: String, bs: List<Bytes>, b: Bytes, rows: List<List<Int>>, r: List<Int>) -> Bool
  because "list membership with borrowed str/bytes/slice compiles zero-alloc"
  = ("foo" in xs) and (s in xs) and (b in bs) and (r in rows)

pub rule bytes_ord(a: Bytes) -> Bool
  because "bytes ordering normalizes both sides to &[u8]"
  = a < bytes_hex("ff")

pub rule list_eq_parens(xs: List<Int>) -> Bool
  because "stripOuterParens must strip outer parens even with comma in vec![1, 2]"
  = xs == [1, 2] and [1, 2] == xs

pub rule to_wire_item(it: Item) -> Int
  because "must not collide with generated codec fn to_wire_item"
  = it.id

pub query read_counter(unused_note: String) -> Int
  because "unused query param gets _ prefix"
{
  return state.counter
}
`;
    const program = compileSpecs({ 'rc2_app.canon': spec });
    const area = program.areas.get('rc2_app')!;
    const appRes = generateRustAppFiles({ area, program, runtimeModPath: 'super::_runtime' });
    const appRs = appRes.files[0]!.content;
    const rtRs = generateRustRuntimeFile(appRes.usedRuntimeHelpers, false);

    // #111-1: skip arm emitted before wildcard arm
    const sg = appRs.slice(appRs.indexOf('pub fn skip_grid('), appRs.indexOf('pub fn skip_inactive('));
    expect(sg.indexOf('(A::A1, B::B1) => panic!')).toBeGreaterThan(-1);
    expect(sg.indexOf('(A::A1, B::B1) => panic!')).toBeLessThan(sg.indexOf('(A::A1, _) => 10'));
    // #111-1b: skip_inactive protects the fallback arm with #[allow(unreachable_patterns)] so -D warnings passes
    const si = appRs.slice(appRs.indexOf('pub fn skip_inactive('), appRs.indexOf('pub fn unused_named_and_rec('));
    expect(si).toContain('#[allow(unreachable_patterns)]');

    // #111-6: rule colliding with generated `to_wire_item` is disambiguated
    expect(appRs).toContain('pub fn to_wire_item_1(');
    // #111-13: unused query param prefixed `_`
    expect(appRs).toContain('pub fn read_counter(_state: &Rc2AppState, _unused_note: &str)');

    runRust(
      { '_runtime.rs': rtRs, 'rc2_app.rs': appRs },
      `
mod _runtime;
mod rc2_app;
use rc2_app::*;

fn main() {
    assert_eq!(skip_grid(A::A1, B::B2), 10);
    assert_eq!(skip_grid(A::A2, B::B1), 20);
    let panicked = std::panic::catch_unwind(|| skip_grid(A::A1, B::B1)).is_err();
    assert!(panicked, "skipped cell (a1, b1) must panic before wildcard arm");
    assert_eq!(skip_inactive(A::A1, B::B2), 1);
    assert!(std::panic::catch_unwind(|| skip_inactive(A::A1, B::B1)).is_err());

    assert_eq!(unused_named_and_rec(Ev::Click { x: 9, y: 4 }, Pt { x: 3, y: 7 }), 7);
    assert_eq!(unused_named_and_rec(Ev::Ping(5), Pt { x: 2, y: 7 }), 7);

    let xs = vec!["foo".to_string(), "bar".to_string()];
    let bs = vec![vec![1u8, 2u8]];
    let rows = vec![vec![1i64, 2i64]];
    assert!(list_in_checks(&xs, "bar", &bs, &[1u8, 2u8], &rows, &[1i64, 2i64]));
    assert!(!list_in_checks(&xs, "baz", &bs, &[1u8, 2u8], &rows, &[1i64, 2i64]));

    assert!(bytes_ord(&[0x01u8]));
    assert!(!bytes_ord(&[0xffu8]));
    assert!(list_eq_parens(&[1, 2]));
    assert_eq!(to_wire_item_1(&Item { id: 42, label: "ok".into() }), 42);
    let st = create_initial_rc2_app_state();
    assert_eq!(read_counter(&st, "ignored"), 0);
}
`,
    );
  });

  test('cross-area __ depth-guard & refinement validator hygiene (#111-7) and serde empty-area import omission (#111-15)', () => {
    const baseSpec = `
canon 1.0
area base
pub type Pos = Int(min: 1, max: 100)
pub rec record Tree depth 4 { val: Int, next: Tree? }
`;
    const consumerSpec = `
canon 1.0
area consumer
  imports only base
use base::Pos
use base::Tree
pub record Holder { p: Pos, t: Tree }
`;
    const emptySpec = `
canon 1.0
area empty_area
pub rule pure_add(x: Int) -> Int because "pure only" = x + 1
`;
    const program = compileSpecs({ 'base.canon': baseSpec, 'consumer.canon': consumerSpec, 'empty_area.canon': emptySpec });
    const cArea = program.areas.get('consumer')!;
    const cApp = generateRustAppFiles({ area: cArea, program, runtimeModPath: 'super::_runtime' });
    const rtRs = generateRustRuntimeFile(new Set(['DecodeError', 'DecodeResult', 'WireValue', 'CanonDecimal', 'CanonTimestamp', 'CanonDuration', 'CanonInterval', 'CanonRoundingMode', 'CanonBytes']), true);
    runRust(
      { '_runtime.rs': rtRs, 'consumer.rs': cApp.files[0]!.content },
      `
mod _runtime;
mod consumer;
fn main() {
    let h = consumer::Holder { p: 5, t: consumer::base__Tree { val: 1, next: None } };
    assert_eq!(h.p, 5);
}
`,
    );

    const eSerde = generateRustSerdeCode({ area: program.areas.get('empty_area')!, program });
    expect(eSerde).not.toContain('use super::empty_area::*;');
  });

  test('workflow fixes: wf_match set fallback, recursive Box<Tree>, read-only state mut, inlined unused param, Display/Error, real WireValue (#111-9,10,11,12,14,17)', () => {
    const spec = `
canon 1.0

area rc2_wf

pub enum Tag = t1 | t2
pub rec type Tree depth 8 = leaf(Int) | node(Tree, Tree)
pub record ErrDetail { code: Int }
pub opaque type Token

state {
  count: Int = 0
}

rule read_with_unused(unused_hint: Int) -> Int
  because "inlined state_reader rule with unused param"
  = state.count

pub workflow set_match_wf(tags: Set<Tag>) -> Int
  because "all-returning wf_match with fallback must not emit unreachable code"
{
  match tags {
    | { t1 } => return 1
    | _ => return 2
  }
}

pub workflow tree_left(t: Tree) -> Tree
  because "wf_match unboxes recursive Box<Tree>"
{
  match t {
    | leaf(let v) => return leaf(0)
    | node(let l, let r) => return l
  }
}

pub workflow ro_state_wf() -> Int
  because "read-only state must not emit let mut state"
{
  let c = read_with_unused(7)
  return c
}

pub workflow unit_err_wf(x: Int) -> Int
  because "WorkflowOutcome<i64, ()> must implement Display and Error"
{
  return x + 1
}

pub workflow rec_err_wf(bad: Bool) -> Int
  refuse when bad with ErrDetail { code: 400 } because "rejected"
  because "WorkflowOutcome<i64, ErrDetail> must implement Display and Error"
{
  return 200
}

pub workflow token_wf(tok: Token) -> Token
  because "standalone opaque uses real WireValue enum, not String"
{
  return tok
}
`;
    const program = compileSpecs({ 'rc2_wf.canon': spec });
    const area = program.areas.get('rc2_wf')!;
    const irArea = getOrLowerArea(area, program);
    const { content } = generateRustWorkflowModule('rc2_wf', irArea.workflows ?? [], {
      area,
      program,
      includePrivate: true,
    });

    // #111-11a: read-only state uses `let state = ...`, not `let mut state`
    expect(content).toContain('let state = deps.state();');
    expect(content).not.toContain('let mut state = deps.state();');
    // #111-14: real WireValue enum emitted (not `pub type WireValue = String;`)
    expect(content).toContain('pub enum WireValue');
    expect(content).not.toContain('pub type WireValue = String;');
    // #111-12: Display + Error on WorkflowOutcome<Ok, Err> without Display bound on Err
    expect(content).toContain('impl<Ok: fmt::Debug, Err: fmt::Debug> fmt::Display for WorkflowOutcome<Ok, Err>');
    expect(content).toContain('impl<Ok: fmt::Debug, Err: fmt::Debug> std::error::Error for WorkflowOutcome<Ok, Err>');

    runRust(
      { 'rc2_wf.rs': content },
      `
mod rc2_wf;
use std::collections::BTreeSet;
use rc2_wf::*;

struct D(i64);
impl RoStateWfDeps for D {
    fn state(&self) -> RoStateWfStateSnapshot {
        RoStateWfStateSnapshot { rc2_wf: Rc2WfState { count: self.0 } }
    }
}
impl SetMatchWfDeps for D {}
impl TreeLeftDeps for D {}
impl UnitErrWfDeps for D {}
impl RecErrWfDeps for D {}
impl TokenWfDeps for D {}

fn assert_err<T: std::fmt::Display + std::error::Error>(_: &T) {}

fn main() {
    let mut d = D(9);
    assert_eq!(run_set_match_wf(&mut d, &BTreeSet::from([Tag::T1])), WorkflowOutcome::Ok(1));
    assert_eq!(run_set_match_wf(&mut d, &BTreeSet::from([Tag::T2])), WorkflowOutcome::Ok(2));
    let t = Tree::Node(Box::new(Tree::Leaf(5)), Box::new(Tree::Leaf(6)));
    assert_eq!(run_tree_left(&mut d, &t), WorkflowOutcome::Ok(Tree::Leaf(5)));
    assert_eq!(run_ro_state_wf(&mut d), WorkflowOutcome::Ok(9));
    let uo = run_unit_err_wf(&mut d, 4);
    assert_err(&uo);
    assert_eq!(uo, WorkflowOutcome::Ok(5));
    let ro = run_rec_err_wf(&mut d, true);
    assert_err(&ro);
    assert!(ro.to_string().contains("400"));
    let tok = WireValue::Str("abc".into());
    assert_eq!(run_token_wf(&mut d, &tok), WorkflowOutcome::Ok(WireValue::Str("abc".into())));
}
`,
    );
  });
});
