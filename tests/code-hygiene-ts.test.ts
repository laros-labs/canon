import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  DEFAULT_CANON_CONFIG,
  DEFAULT_HYGIENE_CONFIG,
  checkProgram,
  parse,
  type CanonConfig,
  type CheckedFileInput,
  type Diagnostic,
} from '../src/core/index.ts';
import { analyzeTsHygiene } from '../src/targets/ts/hygiene.ts';

const ROOT = resolve(import.meta.dirname, '..');
const BIN = join(ROOT, 'src', 'cli', 'bin.ts');

function withTemp(prefix: string, files: Readonly<Record<string, string>>, fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), `canon-ch-ts-${prefix}-`));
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

function runCanon(args: readonly string[], cwd: string) {
  return spawnSync('bun', [BIN, ...args], { cwd, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
}

function runTsHygiene(
  specs: Readonly<Record<string, string>>,
  files: ReadonlyArray<{ readonly path: string; readonly content: string }>,
  hygieneOverrides?: Partial<CanonConfig['hygiene']>,
): readonly Diagnostic[] {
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
  const config: CanonConfig = {
    ...DEFAULT_CANON_CONFIG,
    hygiene: { ...DEFAULT_HYGIENE_CONFIG, code_strictness: 'warn', ...hygieneOverrides },
  };
  return analyzeTsHygiene({ program: checked.program, config, workspaceRoot: '/virtual/ts-code-hygiene', files });
}

describe('TypeScript Semantic Code Hygiene (6 pillars: W515 + W534-W537)', () => {
  test('Pillar 1 (W534): exact e-graph shadow, drifted domain shadow, and exemptions', () => {
    const spec = `canon 1.0
area orders
  owns code "src/orders.ts"
  binds fn bound_export(ctx: OrderCtx, limit: Int) -> Bool = "../src/bound.ts"::boundExport
pub record OrderCtx { total: Int, active: Bool, role: String }
pub rule can_export(ctx: OrderCtx, limit: Int) -> Bool
  because "Allow export for active admins or owners within limit."
  = ctx.active and (ctx.total > 0) and (ctx.total <= limit) and ((ctx.role == "admin") or (ctx.role == "owner"))
rule internal_gate(ctx: OrderCtx, limit: Int) -> Bool
  because "Private helper gating high-value order exports."
  = ctx.active and (ctx.total >= 10) and (ctx.total <= limit) and ((ctx.role == "ops") or (ctx.role == "lead"))
`;
    const diags = runTsHygiene(
      { 'specs/orders.canon': spec },
      [
        {
          path: 'src/orders.ts',
          content: `
export function exactShadow(ctx: OrderCtx, limit: number): boolean {
  if (!ctx.active) return false;
  if (!(ctx.total > 0 && ctx.total <= limit)) return false;
  return ctx.role === 'admin' || ctx.role === 'owner';
}
export function driftedShadow(ctx: OrderCtx, limit: number): boolean {
  return ctx.active && ctx.total > 0 && ctx.total <= limit && ['admin', 'owner', 'super'].includes(ctx.role);
}
export function privateShadow(ctx: OrderCtx, limit: number): boolean {
  return ctx.active && ctx.total >= 10 && ctx.total <= limit && ['ops', 'lead'].includes(ctx.role);
}
export function unrelated(a: number, b: number): number {
  return a + b * 2;
}
`,
        },
        {
          path: 'src/bound.ts',
          content: `export function boundExport(ctx: OrderCtx, limit: number): boolean { return ctx.active && ctx.total > 0 && ctx.total <= limit && ['admin', 'owner'].includes(ctx.role); }\n`,
        },
        {
          path: 'tests/.canon-gen/orders.canon.ts',
          content: `export function genShadow(ctx: OrderCtx, limit: number): boolean { return ctx.active && ctx.total > 0 && ctx.total <= limit && ['admin', 'owner'].includes(ctx.role); }\n`,
        },
      ],
      { policy_shadow: 'warn', adapter_honesty: 'off', code_islands: 'off', test_hygiene: 'off' },
    );
    const w534 = diags.filter(d => d.code === 'W534');
    expect(w534.some(d => d.message.includes('exactShadow') && d.message.includes('semantically duplicates'))).toBe(true);
    expect(w534.some(d => d.message.includes('driftedShadow') && d.message.includes('drifted shadow'))).toBe(true);
    expect(w534.some(d => d.message.includes('privateShadow') && d.message.includes('internal_gate'))).toBe(true);
    expect(w534.some(d => d.message.includes('boundExport'))).toBe(false);
    expect(w534.some(d => d.message.includes('genShadow'))).toBe(false);
    expect(w534.some(d => d.message.includes('unrelated'))).toBe(false);
  });

  test('Pillar 2 (W535): oracle echo, hollow hook, boundary cast bypasses, and clean adapter', () => {
    const spec = `canon 1.0
area billing
  owns code "src/billing.ts"
  binds adapter bad_adapter = "../src/bad-adapter.ts"::badAdapter
  binds adapter good_adapter = "../src/good-adapter.ts"::goodAdapter
pub record Invoice { amount: Int }
pub rule charge_ok(inv: Invoice) -> Bool because "Positive invoice amount." = inv.amount > 0
`;
    const diags = runTsHygiene(
      { 'specs/billing.canon': spec },
      [
        {
          path: 'src/bad-adapter.ts',
          content: `
import { stepBillingAction } from './gen/billing.rules.canon.ts';
export const badAdapter = {
  init(driver: unknown) { return stepBillingAction(driver); },
  step(driver: { run(): void }) { try { driver.run(); } catch {} },
  hydrate(driver: { load(): void }) { return true; },
};
`,
        },
        {
          path: 'src/good-adapter.ts',
          content: `
import type { Invoice } from './gen/billing.types.canon.ts';
export const goodAdapter = {
  init(driver: { init(): Invoice }) { return driver.init(); },
  step(driver: { run(): void }) { driver.run(); },
};
`,
        },
        {
          path: 'src/billing.ts',
          content: `
export function parseRaw(s: string): Invoice { return JSON.parse(s) as Invoice; }
export function doubleCast(x: unknown): Invoice { return x as unknown as Invoice; }
export function anyCast(x: unknown): Invoice { return x as any; }
// @ts-ignore suppress domain error
export function suppressed(x: Invoice): Invoice { return x; }
export function cleanDecode(s: string): Invoice { return fromJsonInvoice(s); }
`,
        },
      ],
      { policy_shadow: 'off', adapter_honesty: 'warn', code_islands: 'off', test_hygiene: 'off' },
    );
    const w535 = diags.filter(d => d.code === 'W535');
    expect(w535.some(d => d.file.includes('bad-adapter.ts') && d.message.includes('oracle/rules'))).toBe(true);
    expect(w535.some(d => d.file.includes('bad-adapter.ts') && d.message.includes('step'))).toBe(true);
    expect(w535.some(d => d.file.includes('bad-adapter.ts') && d.message.includes('hydrate'))).toBe(true);
    expect(w535.some(d => d.file.includes('billing.ts') && d.message.includes('JSON.parse'))).toBe(true);
    expect(w535.some(d => d.file.includes('billing.ts') && d.message.includes('double cast'))).toBe(true);
    expect(w535.some(d => d.file.includes('billing.ts') && d.message.includes('as any'))).toBe(true);
    expect(w535.some(d => d.file.includes('billing.ts') && d.message.includes('suppression comment'))).toBe(true);
    expect(w535.some(d => d.file.includes('good-adapter.ts'))).toBe(false);
    expect(w535.some(d => d.message.includes('cleanDecode'))).toBe(false);
  });

  test('Pillar 3 (W536): dead/test-only exports vs live roots, revision & structural twins vs extends', () => {
    const spec = `canon 1.0
area acct
  owns code "src/acct.ts"
  binds fn bound_fn(x: Int) -> Int = "../src/acct.ts"::boundFn
pub rule acct_ok(x: Int) -> Bool because "Positive id check." = x > 0
`;
    const diags = runTsHygiene(
      { 'specs/acct.canon': spec },
      [
        {
          path: 'src/acct.ts',
          content: `
export function deadFn(x: number): number { return x + 1; }
export function testOnlyFn(x: number): number { return x + 2; }
export function liveFn(x: number): number { return x + 3; }
export function boundFn(x: number): number { return x + 4; }
export function allowedDead(x: number): number { return x + 5; }
export interface BaseRec { id: string; org: string; created: string; updated: string; }
export interface DerivedA extends BaseRec { kindA: string; }
export interface DerivedB extends BaseRec { kindB: string; }
export interface OrderDto { id: string; total: number; currency: string; active: boolean; note: string; }
export interface OrderDtoV2 { id: string; total: number; currency: string; active: boolean; note: string; }
export interface FlatCopyA { alpha: string; beta: number; gamma: boolean; delta: string; }
export interface FlatCopyB { alpha: string; beta: number; gamma: boolean; delta: string; extra: number; }
`,
        },
        { path: 'src/index.ts', content: `export { liveFn } from './acct.ts';\n` },
        { path: 'tests/acct.test.ts', content: `import { testOnlyFn } from '../src/acct.ts'; testOnlyFn(1);\n` },
      ],
      {
        policy_shadow: 'off',
        adapter_honesty: 'off',
        code_islands: 'warn',
        test_hygiene: 'off',
        code_hygiene_allowlist: ['src/acct.ts::allowedDead'],
      },
    );
    const w536 = diags.filter(d => d.code === 'W536');
    expect(w536.some(d => d.message.includes('"deadFn"'))).toBe(true);
    expect(w536.some(d => d.message.includes('"testOnlyFn"'))).toBe(true);
    expect(w536.some(d => d.message.includes('"liveFn"'))).toBe(false);
    expect(w536.some(d => d.message.includes('"boundFn"'))).toBe(false);
    expect(w536.some(d => d.message.includes('"allowedDead"'))).toBe(false);
    expect(w536.some(d => d.message.includes('OrderDtoV2') && d.message.includes('revision_suffix'))).toBe(true);
    expect(w536.some(d => d.message.includes('FlatCopy') && d.message.includes('field_'))).toBe(true);
    expect(w536.some(d => d.message.includes('DerivedA') && d.message.includes('twin'))).toBe(false);
    expect(w536.some(d => d.message.includes('DerivedB') && d.message.includes('twin'))).toBe(false);
  });

  test('Pillar 4 (W515): semantic normalization equates early-return/ternary, ||/includes, filter.length/some', () => {
    const spec = `canon 1.0\narea p4\npub rule check_ok(x: Int) -> Bool because "Simple non-neg check." = x >= 0\n`;
    const diags = runTsHygiene(
      { 'specs/p4.canon': spec },
      [
        {
          path: 'src/p4.ts',
          content: `
export function checkA(role: string, items: number[]): boolean {
  if (!(role === 'admin' || role === 'owner')) return false;
  return items.filter(n => n > 0).length > 0;
}
export function checkB(role: string, items: number[]): boolean {
  return ['admin', 'owner'].includes(role) ? items.some(n => n > 0) : false;
}
`,
        },
      ],
      {
        code_strictness: 'standard',
        min_clone_nodes: 8,
        policy_shadow: 'off',
        adapter_honesty: 'off',
        code_islands: 'off',
        test_hygiene: 'off',
      },
    );
    expect(diags.some(d => d.code === 'W515')).toBe(true);
  });

  test('Pillar 6 (W537): vacuous, self-mock, bound-rule recitation vs dynamic, and unrolled clone group', () => {
    const spec = `canon 1.0
area calc
  binds fn add_one(x: Int) -> Int = "../src/calc.ts"::addOne
  binds fn clamp_sel(x: Int) -> Int = "../src/calc.ts"::clampSel
law add_one_eq [pure] because "Increment equals input plus one." {
  for any x: Int: add_one(x) == x + 1
}
law clamp_sel_pos [pure] because "Selective clamp guard for positives." {
  for any x: Int where x > 0: clamp_sel(x) >= 1
}
`;
    const diags = runTsHygiene(
      { 'specs/calc.canon': spec },
      [
        {
          path: 'src/calc.ts',
          content: `export function addOne(x: number): number { return x + 1; }\nexport function clampSel(x: number): number { return Math.max(1, x); }\n`,
        },
        {
          path: 'tests/calc.test.ts',
          content: `
import { expect, test, vi } from 'bun:test';
import { addOne, clampSel } from '../src/calc.ts';
test('zero_assert', () => { const x = addOne(1); void x; });
test('trivial_only', () => { expect(true).toBe(true); expect(addOne(1)).toBeDefined(); });
test('const_recite', () => { expect(addOne(1)).toBe(2); });
test('dynamic_ok', () => { const n = Date.now(); expect(addOne(n)).toBe(n + 1); });
test('selective_ok', () => { expect(clampSel(5)).toBe(5); });
test('unroll_1', () => { const a = Math.max(1, 10) + 2; const b = a * 3; expect(b).toBe(36); });
test('unroll_2', () => { const a = Math.max(1, 20) + 4; const b = a * 5; expect(b).toBe(120); });
test('unroll_3', () => { const a = Math.max(1, 30) + 6; const b = a * 7; expect(b).toBe(252); });
`,
        },
        {
          path: 'tests/mocked.test.ts',
          content: `
import { expect, test, vi } from 'bun:test';
import { addOne } from '../src/calc.ts';
vi.mock('../src/calc.ts', () => ({ addOne: (x: number) => x + 1 }));
test('mocks_sut', () => { const n = Date.now(); expect(addOne(n)).toBe(n + 1); });
`,
        },
      ],
      { policy_shadow: 'off', adapter_honesty: 'off', code_islands: 'off', test_hygiene: 'warn' },
    );
    const w537 = diags.filter(d => d.code === 'W537');
    expect(w537.some(d => d.message.includes('"zero_assert"'))).toBe(true);
    expect(w537.some(d => d.message.includes('"trivial_only"'))).toBe(true);
    expect(w537.some(d => d.message.includes('"const_recite"'))).toBe(true);
    expect(w537.some(d => d.message.includes('"mocks_sut"'))).toBe(true);
    expect(w537.some(d => d.message.includes('Unrolled test clone group (3 tests)'))).toBe(true);
    expect(w537.some(d => d.message.includes('"selective_ok"'))).toBe(false);
    expect(w537.some(d => d.message.includes('"dynamic_ok"'))).toBe(false);
  });

  test('CLI & ratchet: standard/warn/strict, deny, --ratchet-update, shrinkage 4->3, and new W535 regression', () => {
    const spec = `canon 1.0
area shop
  owns code "src/shop.ts"
pub record Cart { total: Int, active: Bool, role: String }
pub rule can_buy(c: Cart, cap: Int) -> Bool
  because "Allow active buyer within spending cap."
  = c.active and (c.total > 0) and (c.total <= cap) and ((c.role == "buyer") or (c.role == "vip"))
`;
    const baseTests = (count: number) =>
      Array.from(
        { length: count },
        (_, i) => `test('u${i}', () => { const a = ${i + 1} + 10; const b = a * ${i + 2}; expect(b).toBe(${(i + 11) * (i + 2)}); });`,
      ).join('\n');

    withTemp(
      'cli',
      {
        'canon.toml': `[project]\nspecs_dir = "specs"\n[hygiene.code]\nstrictness = "standard"\n`,
        'specs/shop.canon': spec,
        'src/shop.ts': `export function dup(c: Cart, cap: number): boolean { return c.active && c.total > 0 && c.total <= cap && ['buyer', 'vip'].includes(c.role); }\n`,
        'tests/shop.test.ts': `import { expect, test } from 'bun:test';\n${baseTests(4)}\n`,
      },
      dir => {
        expect(runCanon(['check', '--no-cache'], dir).status).toBe(0);

        writeFileSync(join(dir, 'canon.toml'), `[project]\nspecs_dir = "specs"\n[hygiene.code]\nstrictness = "warn"\n`, 'utf8');
        const warnRun = runCanon(['check', '--no-cache', '--json'], dir);
        expect(warnRun.status).toBe(0);
        const warnCodes = new Set((JSON.parse(warnRun.stdout) as Array<{ code: string }>).map(d => d.code));
        expect(warnCodes.has('W534')).toBe(true);
        expect(warnCodes.has('W537')).toBe(true);

        writeFileSync(join(dir, 'canon.toml'), `[project]\nspecs_dir = "specs"\n[hygiene.code]\nstrictness = "strict"\n`, 'utf8');
        expect(runCanon(['check', '--no-cache'], dir).status).toBe(1);

        writeFileSync(
          join(dir, 'canon.toml'),
          `[project]\nspecs_dir = "specs"\n[hygiene]\ndeny = ["W534"]\n\n[hygiene.code]\nstrictness = "warn"\n`,
          'utf8',
        );
        expect(runCanon(['check', '--no-cache'], dir).status).toBe(1);

        writeFileSync(join(dir, 'canon.toml'), `[project]\nspecs_dir = "specs"\n[hygiene.code]\nstrictness = "warn"\n`, 'utf8');
        expect(runCanon(['check', '--no-cache', '--ratchet-update'], dir).status).toBe(0);
        expect(runCanon(['check', '--no-cache', '--ratchet'], dir).status).toBe(0);

        // Monotonic shrinkage of W537 unrolled group (4 -> 3) passes ratchet.
        writeFileSync(join(dir, 'tests/shop.test.ts'), `import { expect, test } from 'bun:test';\n${baseTests(3)}\n`, 'utf8');
        expect(runCanon(['check', '--no-cache', '--ratchet'], dir).status).toBe(0);

        // Introducing a new W535 regression fails ratchet.
        writeFileSync(
          join(dir, 'src/shop.ts'),
          `export function dup(c: Cart, cap: number): boolean { return c.active && c.total > 0 && c.total <= cap && ['buyer', 'vip'].includes(c.role); }\nexport function raw(s: string): Cart { return JSON.parse(s) as Cart; }\n`,
          'utf8',
        );
        expect(runCanon(['check', '--no-cache', '--ratchet'], dir).status).toBe(1);
      },
    );
  });
});
