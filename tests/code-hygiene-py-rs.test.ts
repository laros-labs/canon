import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkProgram, parse, parseCanonConfig, type CanonConfig, type CheckedFileInput } from '../src/core/index.ts';
import { analyzePythonHygiene } from '../src/targets/python/analyzer.ts';
import { analyzeRustHygiene } from '../src/targets/rust/hygiene.ts';

function withTempDir<T>(prefix: string, fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), `canon-ch-${prefix}-`));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function checkSpecs(specs: Readonly<Record<string, string>>) {
  const inputs: CheckedFileInput[] = Object.entries(specs).map(([file, src]) => {
    const p = parse(src, file, { checkFileName: false });
    if (p.ast === null || p.diagnostics.some(d => d.severity === 'error')) {
      throw new Error(`Parse failed for ${file}: ${p.diagnostics.map(d => `${d.code}: ${d.message}`).join('; ')}`);
    }
    return { file, ast: p.ast };
  });
  const checked = checkProgram(inputs);
  if (checked.program === null || checked.diagnostics.some(d => d.severity === 'error')) {
    throw new Error(
      `Check failed: ${checked.diagnostics
        .filter(d => d.severity === 'error')
        .map(d => `${d.code}: ${d.message}`)
        .join('; ')}`,
    );
  }
  return checked.program;
}

describe('Python & Rust Semantic Code Hygiene (Pillars 1-6 + Pillar 5 parity)', () => {
  test('Python: W518/E518 unused_pub, W525/W526, Pillar 4 W515, and W534-W537', () => {
    const spec = `canon 1.0
area orders
  owns code "src/orders.py"
  binds adapter orders_adapter for python = "../src/orders_adapter.py"::OrdersAdapter
  binds fn add_one(x: Int) -> Int for python = "../src/calc.py"::add_one
pub enum Status = pending | active | closed
pub record OrderCtx { total: Int, active: Bool, role: String }
pub rule can_export(ctx: OrderCtx, limit: Int) -> Bool
  because "Allow export for active admins or owners under limit."
  = ctx.active and (ctx.total > 0) and (ctx.total <= limit) and ((ctx.role == "admin") or (ctx.role == "owner"))
pub rule unused_helper(x: Int) -> Int because "Unused exported helper rule." = x + 2
law add_one_eq [pure] because "Increment equals input plus one." {
  for any x: Int: add_one(x) == x + 1
}
`;
    const program = checkSpecs({ 'specs/orders.canon': spec });
    const config: CanonConfig = parseCanonConfig(`
[project]
specs_dir = "specs"
[codegen.python]
features = ["app", "validator"]
out_dir = "src/gen"
caller_roots = ["src"]
unused_pub = "error"
[hygiene]
test_patterns = ["tests/**"]
[hygiene.clones]
min_nodes = 8
generated_type_clones = "warn"
generated_member_clones = "warn"
[hygiene.code]
strictness = "warn"
`);
    const diags = withTempDir('py', workspaceRoot =>
      analyzePythonHygiene({
        program,
        config,
        workspaceRoot,
        files: [
          {
            path: 'src/gen/orders_canon.py',
            content: `from enum import Enum\nclass Status(Enum):\n    PENDING = "pending"\n    ACTIVE = "active"\n    CLOSED = "closed"\nSTATUS_MEMBERS = ("pending", "active", "closed")\ndef can_export(ctx, limit): return True\ndef unused_helper(x): return x + 2\n`,
          },
          {
            path: 'src/orders.py',
            content: `
import json
from enum import Enum
from dataclasses import dataclass

class DupStatus(Enum):
    PENDING = "pending"
    ACTIVE = "active"
    CLOSED = "closed"

DUP_MEMBERS = ("pending", "active", "closed")

def shadow_export(ctx, limit: int) -> bool:
    if not ctx.active:
        return False
    return ctx.total > 0 and ctx.total <= limit and (ctx.role == "admin" or ctx.role == "owner")

def load_ctx(raw: str) -> OrderCtx:
    return json.loads(raw)

def clone_a(role: str, items: list[int]) -> bool:
    if role == "admin" or role == "owner":
        return len([x for x in items if x > 0]) > 0
    return False

def clone_b(role: str, items: list[int]) -> bool:
    return any(x > 0 for x in items) if role in ("admin", "owner") else False

@dataclass
class OrderDto:
    id: str
    total: int
    currency: str
    active: bool

@dataclass
class OrderDtoV2:
    id: str
    total: int
    currency: str
    active: bool

def dead_helper(x: int) -> int:
    return x + 1
`,
          },
          {
            path: 'src/orders_adapter.py',
            content: `
from src.gen.orders_canon import can_export

class OrdersAdapter:
    def step(self, driver):
        try:
            return can_export(None, 0)
        except Exception:
            pass
`,
          },
          { path: 'src/calc.py', content: `def add_one(x: int) -> int:\n    return x + 1\n` },
          {
            path: 'tests/test_orders.py',
            content: `
from src.calc import add_one

def test_vacuous():
    assert True

def test_recite():
    assert add_one(1) == 2

def test_unrolled_1():
    a = 1 + 10
    b = a * 2
    assert b == 22

def test_unrolled_2():
    a = 2 + 20
    b = a * 3
    assert b == 66

def test_unrolled_3():
    a = 3 + 30
    b = a * 4
    assert b == 132
`,
          },
        ],
      }),
    );
    const byCode = new Map<string, number>();
    for (const d of diags) byCode.set(d.code, (byCode.get(d.code) ?? 0) + 1);
    expect(byCode.get('E518') ?? 0).toBeGreaterThanOrEqual(1);
    expect(byCode.get('W525') ?? 0).toBeGreaterThanOrEqual(1);
    expect(byCode.get('W526') ?? 0).toBeGreaterThanOrEqual(1);
    expect(byCode.get('W515') ?? 0).toBeGreaterThanOrEqual(1);
    expect(byCode.get('W534') ?? 0).toBeGreaterThanOrEqual(1);
    expect(byCode.get('W535') ?? 0).toBeGreaterThanOrEqual(1);
    expect(byCode.get('W536') ?? 0).toBeGreaterThanOrEqual(1);
    expect(byCode.get('W537') ?? 0).toBeGreaterThanOrEqual(1);
    const pyW537 = diags.filter(d => d.code === 'W537').map(d => d.message);
    expect(pyW537.some(m => m.includes('test_vacuous'))).toBe(true);
    expect(pyW537.some(m => m.includes('test_recite'))).toBe(true);
    expect(pyW537.some(m => m.includes('test_unrolled_1'))).toBe(true);
  });

  test('Rust: W518/E518 unused_pub, W525/W526, Pillar 4 W515, and W534-W537', () => {
    const spec = `canon 1.0
area orders
  owns code "src/orders.rs"
  binds adapter orders_adapter for rust = "../src/orders_adapter.rs"::OrdersAdapter
  binds fn add_one(x: Int) -> Int for rust = "../src/calc.rs"::add_one
pub enum Status = pending | active | closed
pub record OrderCtx { total: Int, active: Bool, role: String }
pub rule can_export(ctx: OrderCtx, limit: Int) -> Bool
  because "Allow export for active admins or owners under limit."
  = ctx.active and (ctx.total > 0) and (ctx.total <= limit) and ((ctx.role == "admin") or (ctx.role == "owner"))
pub rule unused_helper(x: Int) -> Int because "Unused exported helper rule." = x + 2
law add_one_eq [pure] because "Increment equals input plus one." {
  for any x: Int: add_one(x) == x + 1
}
`;
    const program = checkSpecs({ 'specs/orders.canon': spec });
    const config: CanonConfig = parseCanonConfig(`
[project]
specs_dir = "specs"
[codegen.rust]
features = ["app", "validator"]
out_dir = "src/gen"
caller_roots = ["src"]
unused_pub = "warn"
[hygiene]
test_patterns = ["tests/**"]
[hygiene.clones]
min_nodes = 8
generated_type_clones = "warn"
generated_member_clones = "warn"
[hygiene.code]
strictness = "warn"
`);
    const diags = analyzeRustHygiene({
      program,
      config,
      workspaceRoot: '/virtual/rs-code-hygiene',
      files: [
        {
          path: 'src/gen/orders.canon.rs',
          content: `pub enum Status { Pending, Active, Closed }\npub const STATUS_MEMBERS: &[&str] = &["pending", "active", "closed"];\npub fn fn_can_export(ctx: &OrderCtx, limit: i64) -> bool { true }\npub fn fn_unused_helper(x: i64) -> i64 { x + 2 }\n`,
        },
        {
          path: 'src/orders.rs',
          content: `
pub enum DupStatus { Pending, Active, Closed }
pub const DUP_MEMBERS: &[&str] = &["pending", "active", "closed"];

pub fn shadow_export(ctx: &OrderCtx, limit: i64) -> bool {
    if !ctx.active { return false; }
    ctx.total > 0 && ctx.total <= limit && (ctx.role == "admin" || ctx.role == "owner")
}

pub fn bypass_parse(raw: &str) -> OrderCtx {
    serde_json::from_str::<OrderCtx>(raw).unwrap()
}

pub fn clone_a(role: &str, items: &[i64]) -> bool {
    if role == "admin" || role == "owner" { return items.iter().filter(|x| *x > 0).count() > 0; }
    false
}

pub fn clone_b(role: &str, items: &[i64]) -> bool {
    if matches!(role, "admin" | "owner") { items.iter().any(|x| *x > 0) } else { false }
}

pub struct OrderDto { pub id: String, pub total: i64, pub currency: String, pub active: bool }
pub struct OrderDtoV2 { pub id: String, pub total: i64, pub currency: String, pub active: bool }

pub fn dead_helper(x: i64) -> i64 { x + 1 }
`,
        },
        {
          path: 'src/orders_adapter.rs',
          content: `
use crate::r#gen::orders_oracle::check;
pub struct OrdersAdapter;
impl OrdersAdapter {
    pub fn step(&self, driver: i32) {
        let _ = driver;
        let _ = check();
    }
}
`,
        },
        { path: 'src/calc.rs', content: `pub fn add_one(x: i64) -> i64 { x + 1 }\n` },
        {
          path: 'tests/orders_test.rs',
          content: `
use crate::calc::add_one;

#[test]
fn vacuous() {
    assert!(true);
}

#[test]
fn recite() {
    assert_eq!(add_one(1), 2);
}

#[test]
fn unrolled_1() {
    let a = 1 + 10;
    let b = a * 2;
    assert_eq!(b, 22);
}

#[test]
fn unrolled_2() {
    let a = 2 + 20;
    let b = a * 3;
    assert_eq!(b, 66);
}

#[test]
fn unrolled_3() {
    let a = 3 + 30;
    let b = a * 4;
    assert_eq!(b, 132);
}
`,
        },
      ],
    });
    const byCode = new Map<string, number>();
    for (const d of diags) byCode.set(d.code, (byCode.get(d.code) ?? 0) + 1);
    expect(byCode.get('W518') ?? 0).toBeGreaterThanOrEqual(1);
    expect(byCode.get('W525') ?? 0).toBeGreaterThanOrEqual(1);
    expect(byCode.get('W526') ?? 0).toBeGreaterThanOrEqual(1);
    expect(byCode.get('W515') ?? 0).toBeGreaterThanOrEqual(1);
    expect(byCode.get('W534') ?? 0).toBeGreaterThanOrEqual(1);
    expect(byCode.get('W535') ?? 0).toBeGreaterThanOrEqual(1);
    expect(diags.some(d => d.code === 'W535' && d.file.includes('orders_adapter.rs'))).toBe(true);
    expect(byCode.get('W536') ?? 0).toBeGreaterThanOrEqual(1);
    expect(byCode.get('W537') ?? 0).toBeGreaterThanOrEqual(1);
    const rsW537 = diags.filter(d => d.code === 'W537').map(d => d.message);
    expect(rsW537.some(m => m.includes('vacuous'))).toBe(true);
    expect(rsW537.some(m => m.includes('recite'))).toBe(true);
    expect(rsW537.some(m => m.includes('unrolled_1'))).toBe(true);
  });
});
