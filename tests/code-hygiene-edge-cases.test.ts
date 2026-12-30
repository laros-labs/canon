import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { mkdirSync } from 'node:fs';
import { checkProgram, parse, parseCanonConfig, type CheckedFileInput } from '../src/core/index.ts';
import { computeTargetHygieneCacheKey } from '../src/cli/check-cache.ts';
import { analyzePythonHygiene } from '../src/targets/python/analyzer.ts';
import { analyzeRustHygiene } from '../src/targets/rust/hygiene.ts';
import { analyzeTsHygiene } from '../src/targets/ts/hygiene.ts';

const ROOT = resolve(import.meta.dirname, '..');
const BIN = join(ROOT, 'src', 'cli', 'bin.ts');

function withTemp(prefix: string, files: Readonly<Record<string, string>>, fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), `canon-w3e-${prefix}-`));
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

describe('Semantic Code Hygiene Wave 3D/3E edge cases', () => {
  test('W534: primitive min/max exempt, enum lattice caught, swapped/extra params, if(!c), class arrow, str +, x+x, extensionless bind', () => {
    const spec = `canon 1.0
area pol
  owns code "src/pol.ts"
  binds fn ext_bound(ctx: OrderCtx, limit: Int) -> Bool = "../src/bound"::ext_bound
pub lattice PrivacyTier = p_low < p_mid < p_high
pub record OrderCtx { total: Int, active: Bool, role: String }
pub rule strictest(a: PrivacyTier, b: PrivacyTier) -> PrivacyTier
  because "Return stricter of two privacy tiers."
  = if a >= b then a else b
pub rule can_export(ctx: OrderCtx, limit: Int) -> Bool
  because "Allow active admins or owners with positive totals within limit."
  = ctx.active and (ctx.total > 0) and (ctx.total <= limit) and ((ctx.role == "admin") or (ctx.role == "owner"))
pub rule double_sum(x: Int) -> Int because "Add integer to itself." = x + x
`;
    const cfg = parseCanonConfig(
      `[project]\nspecs_dir = "specs"\n[hygiene.code]\nstrictness = "warn"\npolicy_shadow = "warn"\nadapter_honesty = "off"\ncode_islands = "off"\ntest_hygiene = "off"\n`,
    );
    const diags = analyzeTsHygiene({
      program: checkSpecs({ 'specs/pol.canon': spec }),
      config: cfg,
      workspaceRoot: '/virtual/w3e-pol',
      files: [
        {
          path: 'src/pol.ts',
          content: `
export function min(a: bigint, b: bigint): bigint { return a < b ? a : b; }
export function max(a: bigint, b: bigint): bigint { return a > b ? a : b; }
export function pickStrictest(a: PrivacyTier, b: PrivacyTier): PrivacyTier { return a >= b ? a : b; }
export function swappedParams(limit: number, ctx: OrderCtx): boolean {
  if (!ctx.active) return false;
  return ctx.total > 0 && ctx.total <= limit && (ctx.role === 'admin' || ctx.role === 'owner');
}
export function extraParam(_u: string, ctx: OrderCtx, limit: number): boolean {
  return ctx.active && ctx.total > 0 && ctx.total <= limit && ['admin', 'owner'].includes(ctx.role);
}
export class Checker {
  allow = (ctx: OrderCtx, limit: number): boolean => ctx.active && ctx.total > 0 && ctx.total <= limit && ['admin', 'owner'].includes(ctx.role);
}
export function greet(x: string): string { return 'hi:' + x; }
export function idNum(x: number): number { return x; }
`,
        },
        {
          path: 'src/bound.ts',
          content: `export function ext_bound(ctx: OrderCtx, limit: number): boolean { return ctx.active && ctx.total > 0 && ctx.total <= limit && ['admin', 'owner'].includes(ctx.role); }\n`,
        },
      ],
    });
    const w534 = diags.filter(d => d.code === 'W534').map(d => d.message);
    expect(w534.some(m => m.includes('"min"'))).toBe(false);
    expect(w534.some(m => m.includes('"max"'))).toBe(false);
    expect(w534.some(m => m.includes('"pickStrictest"'))).toBe(true);
    expect(w534.some(m => m.includes('"swappedParams"'))).toBe(true);
    expect(w534.some(m => m.includes('"extraParam"'))).toBe(true);
    expect(w534.some(m => m.includes('"allow"'))).toBe(true);
    expect(w534.some(m => m.includes('"greet"'))).toBe(false);
    expect(w534.some(m => m.includes('"idNum"'))).toBe(false);
    expect(w534.some(m => m.includes('"ext_bound"'))).toBe(false);
  });

  test('W535: non-owned binds_fn forbids rules, owns-code passthrough vs real logic, bidirectional erasure, JSON.parse, catch ok:false', () => {
    const spec = `canon 1.0
area hon
  owns code "src/hon.ts"
  binds fn dog_fn(x: Int) -> Int = "../tests/dogfood/dog.ts"::dogFn
  binds fn pass_fn(x: Int) -> Int = "../src/hon.ts"::passFn
  binds fn real_fn(s: String) -> Int = "../src/hon.ts"::realFn
  binds adapter adp = "../src/adp.ts"::adp
pub record Invoice { amount: Int }
pub record FieldView { id: String }
pub rule helper_inc(x: Int) -> Int because "Increment helper rule." = x + 1
`;
    const cfg = parseCanonConfig(
      `[project]\nspecs_dir = "specs"\n[hygiene.code]\nstrictness = "warn"\npolicy_shadow = "off"\nadapter_honesty = "warn"\ncode_islands = "off"\ntest_hygiene = "off"\n`,
    );
    const diags = analyzeTsHygiene({
      program: checkSpecs({ 'specs/hon.canon': spec }),
      config: cfg,
      workspaceRoot: '/virtual/w3e-hon',
      files: [
        {
          path: 'tests/dogfood/dog.ts',
          content: `import { helperInc } from '../../src/gen/hon.rules.canon.ts';\nexport function dogFn(x: number) { return helperInc(x); }\n`,
        },
        {
          path: 'src/adp.ts',
          content: `export const adp = { step(driver: { run(): void }) { try { driver.run(); } catch { return { ok: false }; } } };\n`,
        },
        {
          path: 'src/hon.ts',
          content: `
import { helperInc } from './gen/hon.rules.canon.ts';
export function passFn(x: number): number { return helperInc(x); }
export function realFn(s: string): number { const n = Number.parseInt(s, 10); if (Number.isNaN(n)) return 0; return helperInc(n); }
export function eraseDom(f: FieldView): Record<string, unknown> { return f as unknown as Record<string, unknown>; }
export function directJson(s: string): Invoice { return JSON.parse(s); }
export function directJsonVar(s: string): number { const inv: Invoice = JSON.parse(s); return inv.amount; }
`,
        },
      ],
    });
    const w535 = diags.filter(d => d.code === 'W535');
    expect(w535.some(d => d.file.includes('dog.ts'))).toBe(true);
    expect(w535.some(d => d.file.includes('adp.ts'))).toBe(false);
    expect(w535.some(d => d.message.includes('passFn'))).toBe(true);
    expect(w535.some(d => d.message.includes('realFn'))).toBe(false);
    expect(w535.some(d => d.message.includes('FieldView'))).toBe(true);
    expect(w535.filter(d => d.message.includes('JSON.parse')).length).toBeGreaterThanOrEqual(2);
  });

  test('W536: transitive entrypoint vs dead/test barrels, word-boundary twin names, and Rust glob owns code', () => {
    const spec = `canon 1.0\narea isl\n  owns code "src/**/*.ts"\npub rule ok_isl(x: Int) -> Bool because "Positive check." = x > 0\n`;
    const cfg = parseCanonConfig(
      `[project]\nspecs_dir = "specs"\n[hygiene.code]\nstrictness = "warn"\npolicy_shadow = "off"\nadapter_honesty = "off"\ncode_islands = "warn"\ntest_hygiene = "off"\n`,
    );
    const diags = analyzeTsHygiene({
      program: checkSpecs({ 'specs/isl.canon': spec }),
      config: cfg,
      workspaceRoot: '/virtual/w3e-isl',
      files: [
        { path: 'src/index.ts', content: `export { liveChain } from './mid.ts';\n` },
        { path: 'src/mid.ts', content: `export { liveChain } from './leaf.ts';\n` },
        {
          path: 'src/leaf.ts',
          content: `export function liveChain() { return 1; }\nexport function viaDeadBarrel() { return 2; }\nexport function viaTestReexp() { return 3; }\nexport interface Renew { a: string; b: string; c: string; d: string; }\nexport interface Threshold { e: number; f: number; g: number; h: number; }\nexport interface Ipv4 { x1: number; x2: number; x3: number; x4: number; }\nexport interface Ipv6 { y1: number; y2: number; y3: number; y4: number; }\n`,
        },
        { path: 'src/dead-barrel.ts', content: `export { viaDeadBarrel } from './leaf.ts';\n` },
        { path: 'tests/reexp.test.ts', content: `export { viaTestReexp } from '../src/leaf.ts';\n` },
      ],
    });
    const w536 = diags.filter(d => d.code === 'W536').map(d => d.message);
    expect(w536.some(m => m.includes('"liveChain"'))).toBe(false);
    expect(w536.some(m => m.includes('"viaDeadBarrel"'))).toBe(true);
    expect(w536.some(m => m.includes('"viaTestReexp"'))).toBe(true);
    expect(
      w536.some(m => m.includes('twin') && (m.includes('Ipv4') || m.includes('Ipv6') || m.includes('Renew') || m.includes('Threshold'))),
    ).toBe(false);

    const rsSpec = `canon 1.0\narea rs_isl\n  owns code "src/**/*.rs"\npub rule ok_rs(x: Int) -> Bool because "Positive check." = x > 0\n`;
    const rsDiags = analyzeRustHygiene({
      program: checkSpecs({ 'specs/rs_isl.canon': rsSpec }),
      config: cfg,
      workspaceRoot: '/virtual/w3e-rs-isl',
      files: [{ path: 'src/sub/deep.rs', content: `pub fn island_dead() -> i64 { 1 }\n` }],
    });
    expect(rsDiags.some(d => d.code === 'W536' && d.message.includes('island_dead'))).toBe(true);
  });

  test('W537 TS/Py/Rs: .not/.rejects, stapled recitation, distinct callees, Py interest_rate/mocker.spy, Rs should_panic/per-group', () => {
    const tsSpec = `canon 1.0\narea t7\n  binds fn inc_fn(x: Int) -> Int = "../src/t7.ts"::incFn\nlaw inc_eq [pure] because "Increment equality law." {\n  for any x: Int: inc_fn(x) == x + 1\n}\n`;
    const cfg = parseCanonConfig(
      `[project]\nspecs_dir = "specs"\n[hygiene.code]\nstrictness = "warn"\npolicy_shadow = "off"\nadapter_honesty = "off"\ncode_islands = "off"\ntest_hygiene = "warn"\n`,
    );
    const tsDiags = analyzeTsHygiene({
      program: checkSpecs({ 'specs/t7.canon': tsSpec }),
      config: cfg,
      workspaceRoot: '/virtual/w3e-t7',
      files: [
        {
          path: 'src/t7.ts',
          content: `export function incFn(x: number) { return x + 1; }\nexport function sq(x: number) { return x * x; }\nexport function neg(x: number) { return -x; }\nexport function half(x: number) { return x / 2; }\n`,
        },
        {
          path: 'tests/t7.test.ts',
          content: `
import { expect, test } from 'bun:test';
import { incFn, sq, neg, half } from '../src/t7.ts';
test('not_and_rejects', async () => { expect(1).not.toBe(0); await expect(Promise.reject(new Error('x'))).rejects.toThrow(); });
test('stapled_recite', () => { const a = 1; const b = a + 2; const c = b + 3; const d = c + 4; expect(d).toBe(10); expect(incFn(1)).toBe(2); });
test('d1', () => { const a = sq(3) + 1; expect(a).toBe(10); });
test('d2', () => { const a = neg(3) + 1; expect(a).toBe(-2); });
test('d3', () => { const a = half(4) + 1; expect(a).toBe(3); });
`,
        },
      ],
    });
    const tsW537 = tsDiags.filter(d => d.code === 'W537').map(d => d.message);
    expect(tsW537.some(m => m.includes('not_and_rejects'))).toBe(false);
    expect(tsW537.some(m => m.includes('stapled_recite'))).toBe(true);
    expect(tsW537.some(m => m.includes('Unrolled test clone group'))).toBe(false);

    // Python: model_validate(json.loads), intra-mod/logger/TypeVar/MAX/from . import utils, interest_rate & mocker.spy
    const pySpec = `canon 1.0\narea p7\n  owns code "src/p7.py"\n  binds fn interest_rate(x: Int) -> Int for python = "../src/p7.py"::interest_rate\npub record Order { amount: Int }\nlaw ir_eq [pure] because "Interest rate identity law." {\n  for any x: Int: interest_rate(x) == x + 1\n}\n`;
    const pyCfg = parseCanonConfig(`[project]\nspecs_dir = "specs"\n[hygiene]\ntest_patterns = ["tests/**"]\n\n[hygiene.code]\nstrictness = "warn"\n`);
    withTemp('py', {}, dir => {
      const pyDiags = analyzePythonHygiene({
        program: checkSpecs({ 'specs/p7.canon': pySpec }),
        config: pyCfg,
        workspaceRoot: dir,
        files: [
          { path: 'src/utils.py', content: `def helper():\n    return 1\n` },
          {
            path: 'src/p7.py',
            content: `import json\nimport logging\nfrom typing import TypeVar\nfrom . import utils\nlogger = logging.getLogger(__name__)\nT = TypeVar("T")\nMAX_RETRY = 3\ndef _intra():\n    return utils.helper() + MAX_RETRY\ndef interest_rate(x: int) -> int:\n    return x + _intra()\ndef ok_parse(raw: str) -> Order:\n    return Order.model_validate(json.loads(raw))\n`,
          },
          {
            path: 'tests/test_p7.py',
            content: `from src.p7 import interest_rate\ndef test_ir():\n    assert interest_rate(1) == 2\ndef test_spy(mocker):\n    spy = mocker.spy(object, "x")\n    assert spy.call_count == 0\n`,
          },
        ],
      });
      expect(pyDiags.some(d => d.code === 'W535' && d.message.includes('ok_parse'))).toBe(false);
      expect(
        pyDiags.some(
          d => d.code === 'W536' && (d.message.includes('logger') || d.message.includes('MAX_RETRY') || d.message.includes('_intra')),
        ),
      ).toBe(false);
      expect(pyDiags.some(d => d.code === 'W537' && d.message.includes('test_ir'))).toBe(true);
      expect(pyDiags.some(d => d.code === 'W537' && d.message.includes('test_spy'))).toBe(false);
    });

    // Rust: let o: Order = serde_json::from_str, #[should_panic], assert_matches!, per-group unrolled clones
    const rsSpec = `canon 1.0\narea r7\n  owns code "src/r7.rs"\npub record Order { amount: Int }\n`;
    const rsCfg = parseCanonConfig(
      `[project]\nspecs_dir = "specs"\n[hygiene.code]\nstrictness = "warn"\npolicy_shadow = "off"\nadapter_honesty = "warn"\ncode_islands = "off"\ntest_hygiene = "warn"\n`,
    );
    const rsDiags = analyzeRustHygiene({
      program: checkSpecs({ 'specs/r7.canon': rsSpec }),
      config: rsCfg,
      workspaceRoot: '/virtual/w3e-r7',
      files: [
        { path: 'src/r7.rs', content: `pub fn bad_let(s: &str) -> Order { let o: Order = serde_json::from_str(s).unwrap(); o }\n` },
        {
          path: 'tests/r7_test.rs',
          content: `
#[test] #[should_panic] fn ok_panic() { panic!("boom"); }
#[test] fn ok_matches() { assert_matches!(Some(1), Some(_)); }
#[test] fn g1_a() { let a = 1 + 10; let b = a * 2; assert_eq!(b, 22); }
#[test] fn g1_b() { let a = 2 + 20; let b = a * 3; assert_eq!(b, 66); }
#[test] fn g1_c() { let a = 3 + 30; let b = a * 4; assert_eq!(b, 132); }
#[test] fn g2_a() { let a = 1 - 10; let b = a + 2; assert_ne!(b, 0); }
#[test] fn g2_b() { let a = 2 - 20; let b = a + 3; assert_ne!(b, 0); }
#[test] fn g2_c() { let a = 3 - 30; let b = a + 4; assert_ne!(b, 0); }
`,
        },
      ],
    });
    expect(rsDiags.some(d => d.code === 'W535' && d.message.includes('serde_json'))).toBe(true);
    expect(rsDiags.some(d => d.code === 'W537' && (d.message.includes('ok_panic') || d.message.includes('ok_matches')))).toBe(false);
    expect(rsDiags.filter(d => d.code === 'W537' && d.message.includes('unrolled skeleton')).length).toBe(2);
  });

  test('ratchet multiplicity & cache-key invalidation on binds_fn retarget', () => {
    const spec = `canon 1.0\narea rm\n  owns code "src/rm.ts"\npub record Invoice { amount: Int }\n`;
    withTemp(
      'rm',
      {
        'canon.toml': `[project]\nspecs_dir = "specs"\n[hygiene.code]\nstrictness = "warn"\n`,
        'specs/rm.canon': spec,
        'src/rm.ts': `export function c1(x: unknown): Invoice { return x as unknown as Invoice; }\n`,
      },
      dir => {
        expect(spawnSync('bun', [BIN, 'check', '--no-cache', '--ratchet-update'], { cwd: dir }).status).toBe(0);
        writeFileSync(
          join(dir, 'src/rm.ts'),
          `export function c1(x: unknown): Invoice { return x as unknown as Invoice; }\nexport function c2(x: unknown): Invoice { return x as unknown as Invoice; }\n`,
          'utf8',
        );
        expect(spawnSync('bun', [BIN, 'check', '--no-cache', '--ratchet'], { cwd: dir }).status).toBe(1);
      },
    );

    const cfg = parseCanonConfig(`[project]\nspecs_dir = "specs"\n[hygiene.code]\nstrictness = "warn"\n`);
    const p1 = checkSpecs({ 'specs/c.canon': `canon 1.0\narea c\n  binds fn op(x: Int) -> Int = "../src/c.ts"::f\n` });
    const p2 = checkSpecs({ 'specs/c.canon': `canon 1.0\narea c\n  binds fn op(x: Int) -> Int = "../src/c.ts"::g\n` });
    const k1 = computeTargetHygieneCacheKey('ts', cfg, [{ path: 'src/c.ts', content: 'export const f=1,g=2;\n' }], p1, '/virtual');
    const k2 = computeTargetHygieneCacheKey('ts', cfg, [{ path: 'src/c.ts', content: 'export const f=1,g=2;\n' }], p2, '/virtual');
    expect(k1).not.toBe(k2);
  });
});
