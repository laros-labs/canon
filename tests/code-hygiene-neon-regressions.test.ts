import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { checkProgram, parse, parseCanonConfig, type CheckedFileInput } from '../src/core/index.ts';
import { computeTargetHygieneCacheKey } from '../src/cli/check-cache.ts';
import { analyzePythonHygiene } from '../src/targets/python/analyzer.ts';
import { analyzeRustHygiene } from '../src/targets/rust/hygiene.ts';
import { analyzeTsHygiene } from '../src/targets/ts/hygiene.ts';

const ROOT = resolve(import.meta.dirname, '..');
const BIN = join(ROOT, 'src', 'cli', 'bin.ts');

function withTemp(prefix: string, files: Readonly<Record<string, string>>, fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), `canon-neon-${prefix}-`));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const abs = join(dir, rel);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content, 'utf8');
    }
    fn(dir);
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

describe('Neon cold-eyes audit regressions (#312 / #313)', () => {
  test('CLI P0 #1 & P1 #5: cached --ratchet passes after --ratchet-update; sub-pkg package.json & binds_schema invalidate cache', () => {
    const spec = `canon 1.0\narea pol\n  owns code "src/pol.ts"\npub record Invoice { amount: Int }\npub rule ok_inv(x: Int) -> Bool because "Positive invoice amount." = x > 0\n`;
    withTemp(
      'cache-ratchet',
      {
        'canon.toml': `[project]\nspecs_dir = "specs"\n[hygiene.code]\nstrictness = "warn"\n`,
        'specs/pol.canon': spec,
        'src/pol.ts': `export function bad(x: unknown): Invoice { return x as unknown as Invoice; }\n`,
      },
      dir => {
        expect(spawnSync('bun', [BIN, 'check', '--ratchet-update'], { cwd: dir }).status).toBe(0);
        // Warm cache hit (no --no-cache) MUST pass!
        expect(spawnSync('bun', [BIN, 'check', '--ratchet'], { cwd: dir }).status).toBe(0);
      },
    );

    const cfg = parseCanonConfig(`[project]\nspecs_dir = "specs"\n[hygiene.code]\nstrictness = "warn"\n`);
    withTemp(
      'cache-subpkg',
      {
        'package.json': `{"name":"root","workspaces":["packages/*"]}\n`,
        'packages/a/package.json': `{"name":"@x/a","exports":{"./foo":"./src/foo.ts"}}\n`,
        'packages/a/src/foo.ts': `export const x = 1;\n`,
      },
      dir => {
        const p = checkSpecs({ 'specs/a.canon': `canon 1.0\narea a\n  owns code "packages/a/src/foo.ts"\n` });
        const files = [{ path: 'packages/a/src/foo.ts', content: 'export const x = 1;\n' }];
        const k1 = computeTargetHygieneCacheKey('ts', cfg, files, p, dir);
        writeFileSync(join(dir, 'packages/a/package.json'), `{"name":"@x/a","exports":{"./bar":"./src/foo.ts"}}\n`, 'utf8');
        const k2 = computeTargetHygieneCacheKey('ts', cfg, files, p, dir);
        expect(k1).not.toBe(k2);
      },
    );

    const pS1 = checkSpecs({
      'specs/s.canon': `canon 1.0\narea s\n  binds schema Foo = "../src/s.ts"::FooSchema\npub record Foo { id: String }\n`,
    });
    const pS2 = checkSpecs({
      'specs/s.canon': `canon 1.0\narea s\n  binds schema Foo = "../src/s.ts"::BarSchema\npub record Foo { id: String }\n`,
    });
    const sf = [{ path: 'src/s.ts', content: 'export const FooSchema = 1, BarSchema = 2;\n' }];
    expect(computeTargetHygieneCacheKey('ts', cfg, sf, pS1, '/virtual')).not.toBe(
      computeTargetHygieneCacheKey('ts', cfg, sf, pS2, '/virtual'),
    );
  });

  test('Core & TS W515/W534: !!(a&&b)!=a||b, !(r===a||r===b)==!includes, swapped if/params, byExactKey+byWireKey', () => {
    const spec = `canon 1.0
area core_t
  owns code "src/core_t.ts"
pub record OrderCtx { active: Bool, total: Int }
pub record Account { id: String, balance: Int }
pub rule gate_amt(ctx: OrderCtx) -> Int because "Return amount tier." = if ctx.active and ctx.total > 100 then 5 else 10
pub rule can_transfer(src: Account, dst: Account) -> Bool because "Allow transfer between distinct accounts." = src.id != dst.id and src.balance > 0 and dst.balance >= 0
pub rule tied_fields(src: Account, dst: Account) -> Bool because "Allow verified source and premium destination." = src.id != dst.id and src.balance > 0 and dst.balance > 0 and src.balance != 5 and dst.balance != 9
`;
    const cfg = parseCanonConfig(
      `[project]\nspecs_dir = "specs"\n[hygiene.clones]\nmin_nodes = 6\n[hygiene.code]\nstrictness = "warn"\npolicy_shadow = "warn"\nadapter_honesty = "off"\ncode_islands = "off"\ntest_hygiene = "off"\n`,
    );
    const diags = analyzeTsHygiene({
      program: checkSpecs({ 'specs/core_t.canon': spec }),
      config: cfg,
      workspaceRoot: '/virtual/neon-core-t',
      files: [
        {
          path: 'src/core_t.ts',
          content: `
export function dblNeg(a: boolean, b: boolean): boolean { return !!(a && b); }
export function plainOr(a: boolean, b: boolean): boolean { return a || b; }
export function negEqOr(r: string): boolean { return !(r === 'a' || r === 'b'); }
export function negInc(r: string): boolean { return !['a', 'b'].includes(r); }
export function swappedIf(ctx: OrderCtx): number { if (!ctx.active || ctx.total <= 100) return 10; return 5; }
export function swappedTransfer(dst: Account, src: Account): boolean { return src.id !== dst.id && src.balance > 0 && dst.balance >= 0; }
export function swappedTied(dst: Account, src: Account): boolean { return src.id !== dst.id && src.balance > 0 && dst.balance > 0 && src.balance !== 5 && dst.balance !== 9; }
`,
        },
      ],
    });
    const w515 = diags.filter(d => d.code === 'W515').map(d => d.message);
    expect(w515.some(m => m.includes('dblNeg') && m.includes('plainOr'))).toBe(false);
    expect(w515.some(m => m.includes('negEqOr') && m.includes('negInc'))).toBe(true);
    const w534 = diags.filter(d => d.code === 'W534').map(d => d.message);
    expect(w534.some(m => m.includes('"swappedIf"'))).toBe(true);
    expect(w534.some(m => m.includes('"swappedTransfer"'))).toBe(true);
    expect(w534.some(m => m.includes('"swappedTied"'))).toBe(true);
  });

  test('TS W535/W536/W537: reexp/ns passthrough, single JSON.parse, paren as any, string @ts-ignore, default/ns/local export, root area, spyOn/not.toBe/test.only', () => {
    const spec = `canon 1.0
area ts_n
  owns code "src/hon.ts"
  owns code "src/leaf.ts"
  owns code "src/root_b.ts"
  binds fn reexp_fn(x: Int) -> Int = "src/hon.ts"::reexpFn
  binds fn ns_fn(x: Int) -> Int = "src/hon.ts"::nsFn
  binds fn root_bound(x: Int) -> Int = "src/root_b.ts"::rootBound
pub record Invoice { amount: Int }
pub rule helper_inc(x: Int) -> Int because "Increment helper rule." = x + 1
`;
    const cfg = parseCanonConfig(`[project]\nspecs_dir = "specs"\n[hygiene.code]\nstrictness = "warn"\n`);
    const diags = analyzeTsHygiene({
      program: checkSpecs({ 'ts_n.canon': spec }),
      config: cfg,
      workspaceRoot: '/virtual/neon-ts-n',
      files: [
        {
          path: 'src/hon.ts',
          content: `
import * as rules from './gen/ts_n.rules.canon.ts';
export { helperInc as reexpFn } from './gen/ts_n.rules.canon.ts';
export function nsFn(x: number): number { return rules.helperInc(x); }
export function oneJson(s: string): Invoice { const inv: Invoice = JSON.parse(s) as Invoice; return inv; }
export function oneJsonAny(s: string): Invoice { const inv: Invoice = JSON.parse(s) as any; return inv; }
export function parenAny(x: unknown): Invoice { return (x as any); }
export function strIgnore(x: Invoice): string { const note = '// @ts-ignore not a comment'; return note + String(x.amount); }
`,
        },
        { path: 'src/root_b.ts', content: `export function rootBound(x: number): number { return x + 1; }\n` },
        { path: 'src/def.ts', content: `export default function myDef() { return 1; }\n` },
        { path: 'src/b.ts', content: `export function nsMember() { return 2; }\n` },
        { path: 'src/mid.ts', content: `export * as bNs from './b.ts';\n` },
        {
          path: 'src/index.ts',
          content: `import myDef from './def.ts';\nimport { bNs } from './mid.ts';\nexport const out = [myDef(), bNs.nsMember()];\n`,
        },
        { path: 'src/leaf.ts', content: `function localDead() { return 3; }\nexport { localDead };\n` },
        {
          path: 'tests/ts_n.test.ts',
          content: `
import { expect, test, vi } from 'bun:test';
import { rootBound } from '../src/root_b.ts';
test('spyer', () => { const s = vi.spyOn(globalThis, 'fetch'); expect(s).toBeDefined(); });
test('innocent', () => { const n = Date.now(); expect(rootBound(n)).toBe(n + 1); });
test('triv_not', () => { expect(true).not.toBe(false); });
test.only('only_vac', () => { const x = 1; void x; });
`,
        },
      ],
    });
    const w535 = diags.filter(d => d.code === 'W535');
    expect(w535.some(d => d.message.includes('re-exports generated Canon rule'))).toBe(true);
    expect(w535.some(d => d.message.includes('nsFn'))).toBe(true);
    expect(w535.filter(d => d.file.includes('hon.ts') && d.message.includes('JSON.parse')).length).toBe(1);
    expect(w535.filter(d => d.file.includes('hon.ts') && d.message.includes('as any')).length).toBe(2);
    expect(w535.some(d => d.message.includes('as any'))).toBe(true);
    expect(w535.some(d => d.message.includes('suppression comment'))).toBe(false);

    const w536 = diags.filter(d => d.code === 'W536').map(d => d.message);
    expect(w536.some(m => m.includes('"rootBound"'))).toBe(false);
    expect(w536.some(m => m.includes('"myDef"') || m.includes('"default"'))).toBe(false);
    expect(w536.some(m => m.includes('"nsMember"'))).toBe(false);
    expect(w536.some(m => m.includes('Exported function "localDead"') && m.includes('has no non-test callers'))).toBe(true);

    const w537 = diags.filter(d => d.code === 'W537').map(d => d.message);
    expect(w537.some(m => m.includes('"spyer"'))).toBe(true);
    expect(w537.some(m => m.includes('"innocent"'))).toBe(false);
    expect(w537.some(m => m.includes('"triv_not"'))).toBe(true);
    expect(w537.some(m => m.includes('"only_vac"'))).toBe(true);
  });

  test('Python #313/#315: binds_schema clean, from src.gen import orders_canon, dead __init__, with raises, Decimal/if-law, fwd ref, bool(genexpr), alpha sort', () => {
    const spec = `canon 1.0
area orders
  owns code "src/orders.py"
  owns code "src/dead_pkg/dead_leaf.py"
  owns code "src/live_pkg/live_leaf.py"
  binds schema OrderModel for python = "../src/ext_models.py"::OrderModel
  binds fn calc(x: Int) -> Int for python = "../src/calc.py"::calc
  binds fn p1(x: Int) -> Bool for python = "../src/orders.py"::p1
  binds fn p2(x: Int) -> Bool for python = "../src/orders.py"::p2
pub enum Status = pending | active | closed
pub record OrderModel { id: String }
pub rule can_export(x: Int) -> Bool because "Positive check rule." = x > 0
pub rule unused_pub_r(x: Int) -> Int because "Unused pub rule." = x + 9
law calc_if [pure] because "Direct conditional calc law." {
  for any x: Int: if x >= 0 then calc(x) == x + 1 else calc(x) == x
}
`;
    const cfg = parseCanonConfig(
      `[project]\nspecs_dir = "specs"\n[codegen.python]\nfeatures = ["app", "validator"]\nout_dir = "src/gen"\ncaller_roots = ["src"]\nunused_pub = "warn"\n[hygiene]\ntest_patterns = ["tests/**"]\n\n[hygiene.clones]\nmin_nodes = 6\n[hygiene.code]\nstrictness = "warn"\n`,
    );
    withTemp('py-neon', {}, dir => {
      const diags = analyzePythonHygiene({
        program: checkSpecs({ 'specs/orders.canon': spec }),
        config: cfg,
        workspaceRoot: dir,
        files: [
          { path: 'src/gen/orders_canon.py', content: `def can_export(x): return x > 0\ndef unused_pub_r(x): return x + 9\n` },
          { path: 'src/ext_models.py', content: `from src.gen.orders_canon import Status\nclass OrderModel:\n    pass\n` },
          { path: 'src/calc.py', content: `from src.gen import orders_canon\ndef calc(x):\n    return orders_canon.can_export(x)\n` },
          { path: 'src/dead_pkg/__init__.py', content: `from . import dead_leaf\n` },
          { path: 'src/dead_pkg/dead_leaf.py', content: `def dead_fn():\n    return 1\n` },
          { path: 'src/live_pkg/__init__.py', content: `from .live_leaf import live_fn\n` },
          { path: 'src/live_pkg/live_leaf.py', content: `def live_fn():\n    return 2\n` },
          { path: 'src/app.py', content: `import src.live_pkg\ndef run():\n    return src.live_pkg.live_fn()\n` },
          {
            path: 'src/orders.py',
            content: `import json\nfrom src.gen import orders_canon\ndef p1(x):\n    return orders_canon.can_export(x)\ndef p2(x):\n    return orders_canon.can_export(x)\ndef load_fwd(raw: str) -> "OrderModel":\n    data = json.loads(raw)\n    return data\ndef g1(items):\n    return bool(x for x in items if x > 0)\ndef g2(items):\n    return any(x > 0 for x in items)\ndef alpha_a(alpha, zebra):\n    return alpha == 1 and zebra == 2\ndef alpha_b(zebra, alpha):\n    return zebra == 2 and alpha == 1\n`,
          },
          {
            path: 'tests/test_py_n.py',
            content: `from decimal import Decimal\nfrom pytest import raises\nfrom src.calc import calc\ndef test_raises_direct():\n    with raises(ValueError):\n        int("nope")\ndef test_dec_recite():\n    res = calc(Decimal("1"))\n    assert res == Decimal("2")\ndef test_big_kw_recite():\n    v1 = 1\n    v2 = 2\n    v3 = 3\n    v4 = 4\n    v5 = 5\n    v6 = 6\n    v7 = 7\n    v8 = 8\n    v9 = 9\n    v10 = 10\n    v11 = 11\n    v12 = 12\n    v13 = 13\n    v14 = 14\n    v15 = 15\n    assert v1 + v2 + v3 + v4 + v5 + v6 + v7 + v8 + v9 + v10 + v11 + v12 + v13 + v14 + v15 == 120\n    assert calc(x=1) == 2\n`,
          },
        ],
      });
      expect(diags.some(d => d.code === 'W535' && d.file.includes('ext_models.py'))).toBe(false);
      expect(diags.filter(d => d.code === 'W535' && d.file.includes('calc.py')).length).toBeGreaterThanOrEqual(1);
      expect(
        diags.filter(d => d.code === 'W535' && d.file.includes('orders.py') && d.message.includes('passthrough')).length,
      ).toBeGreaterThanOrEqual(2);
      expect(diags.some(d => d.code === 'W535' && d.message.includes('load_fwd'))).toBe(true);
      expect(diags.some(d => d.code === 'W518' && d.message.includes('unused_pub_r'))).toBe(true);
      expect(diags.some(d => d.code === 'W536' && d.message.includes('dead_fn'))).toBe(true);
      expect(diags.some(d => d.code === 'W536' && d.message.includes('live_fn'))).toBe(false);
      expect(diags.some(d => d.code === 'W537' && d.message.includes('test_raises_direct'))).toBe(false);
      expect(diags.some(d => d.code === 'W537' && d.message.includes('test_dec_recite'))).toBe(true);
      expect(diags.some(d => d.code === 'W537' && d.message.includes('test_big_kw_recite'))).toBe(true);
      const w515 = diags.filter(d => d.code === 'W515').map(d => d.message);
      expect(w515.some(m => m.includes('g1') && m.includes('g2'))).toBe(false);
      expect(w515.some(m => m.includes('alpha_a') && m.includes('alpha_b'))).toBe(true);
    });
  });

  test('Rust #313/#315: weak ineq, mixed const+dyn, FromStr, crate::calc, cfg(test)/let status, contract_allowlist/error/match, count>5, let/&&x/match block, assert_eq!(true,true)', () => {
    const spec = `canon 1.0
area orders
  owns code "src/orders.rs"
  binds fn calc(x: Int) -> Int for rust = "crate::calc"::calc
pub enum Status = pending | active | closed
pub record OrderModel { id: String }
pub record OrderCtx { active: Bool, total: Int }
pub rule can_export(ctx: OrderCtx) -> Bool because "Active positive order export." = ctx.active and ctx.total > 0
law weak_ineq [pure] because "Weak inequality law must not trigger recitation." {
  for any x: Int: calc(x) > x
}
`;
    const cfg = parseCanonConfig(
      `[project]\nspecs_dir = "specs"\n[codegen.rust]\nfeatures = ["app", "validator"]\nout_dir = "src/gen"\ncaller_roots = ["src"]\nunused_pub = "warn"\n[hygiene]\ntest_patterns = ["tests/**"]\n\n[hygiene.clones]\nmin_nodes = 4\ngenerated_type_clones = "error"\ngenerated_member_clones = "error"\ncontract_allowlist = ["src/orders.rs::AllowedDupStatus|orders::Status"]\n[hygiene.code]\nstrictness = "warn"\n`,
    );
    const diags = analyzeRustHygiene({
      program: checkSpecs({ 'specs/orders.canon': spec }),
      config: cfg,
      workspaceRoot: '/virtual/neon-rs-n',
      files: [
        {
          path: 'src/gen/orders.canon.rs',
          content: `pub enum Status { Pending, Active, Closed }\npub const STATUS_MEMBERS: &[&str] = &["pending", "active", "closed"];\n`,
        },
        {
          path: 'src/calc.rs',
          content: `use crate::gen::orders::can_export;\npub fn calc(x: i64) -> i64 { if can_export(&x) { 1 } else { 0 } }\n`,
        },
        { path: 'src/evil.rs', content: `pub fn calc(ctx: &OrderCtx) -> bool { ctx.active && ctx.total > 0 }\n` },
        {
          path: 'src/other.rs',
          content: `use crate::orders::tricky_let;\npub fn tricky() { let status = 200; let _ = status; let _ = tricky_let; }\n`,
        },
        { path: 'src/dead_barrel.rs', content: `pub use crate::orders::dead_barrel_target;\n` },
        {
          path: 'src/orders.rs',
          content: `
pub fn dead_barrel_target() -> i64 { 7 }
pub enum AllowedDupStatus { Pending, Active, Closed }
pub fn status_label(s: &str) -> &'static str { match s { "pending" => "Wait", "active" => "Go", "closed" => "Done", _ => "?" } }
pub fn ok_from_str(s: &str) -> OrderCtx { let o: OrderCtx = OrderCtx::from_str(s).unwrap(); o }
pub fn unused_check() { let status = 200; let _ = status; }
pub fn let_shadow(ctx: &OrderCtx) -> bool { let ok = ctx.active; ok && ctx.total > 0 }
pub fn cnt_gt5(xs: &[i64]) -> bool { xs.iter().filter(|&&x| x > 0).count() > 5 }
pub fn any_pos(xs: &[i64]) -> bool { xs.iter().any(|&x| x > 0) }
pub fn flag_false(ctx: &OrderCtx) -> bool { ctx.active == false }
pub fn not_flag(ctx: &OrderCtx) -> bool { !ctx.active }
#[cfg(test)]
mod tests {
  use crate::gen::orders::Status;
  #[test] fn keeps_nothing_alive() { let _ = Status::Pending; }
}
`,
        },
        {
          path: 'tests/rs_n_test.rs',
          content: `
use crate::calc::calc;
#[test] fn weak_ineq_ok() { assert_eq!(calc(1), 2); }
#[test] fn mixed_dyn_ok() { let dyn_v = 9; let base = calc(1); let res = calc(dyn_v) + base; assert!(res > 0); }
#[test] fn setup_pipeline_ok() { let base = calc(1); let out = run_real_pipeline(base); assert_eq!(out, 99); }
#[test] fn triv_eq_true() { assert_eq!(true, true); }
`,
        },
      ],
    });
    expect(diags.some(d => d.code === 'W518' && d.message.includes('Status'))).toBe(true);
    expect(diags.some(d => d.code === 'W525' && d.message.includes('AllowedDupStatus'))).toBe(false);
    expect(diags.some(d => d.code === 'W526' && d.severity === 'error' && d.message.includes('status_label'))).toBe(true);
    expect(diags.some(d => d.code === 'W534' && d.file.includes('evil.rs'))).toBe(true);
    expect(diags.some(d => d.code === 'W534' && d.message.includes('let_shadow'))).toBe(true);
    expect(diags.some(d => d.code === 'W535' && d.message.includes('ok_from_str'))).toBe(false);
    expect(diags.some(d => d.code === 'W537' && d.message.includes('weak_ineq_ok'))).toBe(false);
    expect(diags.some(d => d.code === 'W537' && d.message.includes('mixed_dyn_ok'))).toBe(false);
    expect(diags.some(d => d.code === 'W537' && d.message.includes('setup_pipeline_ok'))).toBe(false);
    expect(diags.some(d => d.code === 'W536' && d.message.includes('dead_barrel_target'))).toBe(true);
    expect(diags.some(d => d.code === 'W537' && d.message.includes('triv_eq_true'))).toBe(true);
    const w515 = diags.filter(d => d.code === 'W515').map(d => d.message);
    expect(w515.some(m => m.includes('cnt_gt5') && m.includes('any_pos'))).toBe(false);
    expect(w515.some(m => m.includes('flag_false') && m.includes('not_flag'))).toBe(true);
  });
});
