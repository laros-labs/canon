import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  DEFAULT_CANON_CONFIG,
  checkFile,
  checkProgram,
  format,
  generateOracleCode,
  parse,
} from '../src/core/index.ts';
import { extractFunctionSkeletons, findSimilarFunctionPairs } from '../src/targets/ts/ast-skeleton.ts';
import { tsTargetPlugin } from '../src/targets/ts/index.ts';
import { writeAndLoadAreaOracle } from '../src/targets/ts/oracle-loader.ts';

const ROOT = resolve(import.meta.dir, '..');
const CLI_TS = join(ROOT, 'src/cli/bin.ts');
const tempDirs: string[] = [];

function makeWorkspace(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'canon-laros-r4-'));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  const nm = join(dir, 'node_modules');
  if (!existsSync(nm)) symlinkSync(join(ROOT, 'node_modules'), nm, 'dir');
  return dir;
}

function runCli(cwd: string, args: readonly string[]) {
  return spawnSync(process.execPath, [CLI_TS, ...args], { cwd, encoding: 'utf8' });
}

function strictCheckGeneratedTs(code: string): string {
  const dir = makeWorkspace({ 'oracle.ts': code });
  const tscBin = join(ROOT, 'node_modules/.bin/tsc');
  const res = spawnSync(
    tscBin,
    [
      '--noEmit', '--strict', '--noUnusedLocals', '--noPropertyAccessFromIndexSignature',
      '--target', 'ES2023', '--module', 'Preserve', '--moduleResolution', 'Bundler', '--skipLibCheck',
      join(dir, 'oracle.ts'),
    ],
    { cwd: dir, encoding: 'utf8' },
  );
  return res.status === 0 ? '' : `${res.stdout}${res.stderr}`;
}

afterAll(() => {
  for (const d of tempDirs) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('Phase 7 Laros Round-4 Dogfooding Fixes', () => {
  test('1. multi-var [pure] laws (5-var oracle & external binds fn) execute in O(numRuns) without O(numRuns^k) blowup', async () => {
    const pure5Src = `canon 0.6

area multivar_pure

rule combine5(a: Int, b: Int, c: String, d: String, e: Bool) -> Int
  because "Pure multi-arg arithmetic."
  = a + b + len(c) + len(d) + (if e then 1 else 0)

law five_var_linear [pure]
  because "Must run O(numRuns) iterations, never O(numRuns^5)."
{
  for any a: Int, b: Int, c: String, d: String, e: Bool:
    combine5(a, b, c, d, e) == combine5(a, b, c, d, e)
}
`;
    const parsed = parse(pure5Src, 'multivar_pure.canon');
    expect(parsed.diagnostics).toEqual([]);
    const checked = checkProgram([{ file: 'multivar_pure.canon', ast: parsed.ast! }]);
    expect(checked.diagnostics).toEqual([]);

    const area = checked.program.areas.get('multivar_pure')!;
    const tsCode = generateOracleCode(area, checked.program);
    expect(strictCheckGeneratedTs(tsCode)).toBe('');

    const tmpOut = makeWorkspace({});
    const { oracle } = await writeAndLoadAreaOracle(area, checked.program, tmpOut, tmpOut, 'tsconfig.json');
    const stats = { runs: 0 };
    const t0 = performance.now();
    const fail = oracle.checkPureLaws({ numRuns: 40, seed: 7, stats });
    const elapsedMs = performance.now() - t0;
    expect(fail).toBeNull();
    // 1 joint tuple sample of size 40 (no E: Bool multiplication inside tuple, e: Bool is finite=2 * 40 = 80 runs, total <= 100!)
    expect(stats.runs).toBeGreaterThanOrEqual(40);
    expect(stats.runs).toBeLessThanOrEqual(80);
    expect(elapsedMs).toBeLessThan(500);

    // Also verify external 4-var binds fn [pure] law in canon test runs O(numRuns) with distinct tuple values
    const dir = makeWorkspace({
      'canon.toml': `[project]\nspecs_dir = "specs"\n[verification]\nfc_runs = 25\n`,
      'tsconfig.json': `{ "compilerOptions": { "strict": true, "target": "ES2023", "module": "Preserve", "moduleResolution": "Bundler" }, "include": ["src"] }`,
      'src/ext.ts': `export function mix4(a: bigint, b: bigint, c: string, d: string): bigint {
  return a + b + BigInt(c.length + d.length);
}\n`,
      'specs/ext_multi.canon': `canon 0.6

area ext_multi
  binds fn mix4(a: Int, b: Int, c: String, d: String) -> Int = "../src/ext.ts"::mix4 with { int: "bigint" }

law mix4_symmetric [pure]
  because "Validates 4-var external law runs cleanly in linear time."
{
  for any a: Int, b: Int, c: String, d: String:
    mix4(a, b, c, d) == mix4(b, a, d, c)
}
`,
    });
    const tExt0 = performance.now();
    const res = runCli(dir, ['test', '--json']);
    const extMs = performance.now() - tExt0;
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual([]);
    expect(extMs).toBeLessThan(5000);
  });

  test('2. E501 failed runtime binds fn load exits 1 cleanly (never crash exit 3)', () => {
    const dir = makeWorkspace({
      'canon.toml': `[project]\nspecs_dir = "specs"\n[verification]\nfc_runs = 10\n`,
      'tsconfig.json': `{ "compilerOptions": { "strict": true, "target": "ES2023", "module": "Preserve", "moduleResolution": "Bundler" }, "include": ["src"] }`,
      'src/booted.ts': `const booted = false;
if (!booted) throw new Error('app.booted required at import time');
export function calc(x: string): string { return x; }
`,
      'specs/fail_bind.canon': `canon 0.6

area fail_bind
  binds fn calc(x: String) -> String = "../src/booted.ts"::calc

law calc_id [pure]
  because "Must not crash canon test when booted.ts fails at runtime import."
{
  for any s: String:
    calc(s) == s
}

example "example using unloaded binds fn"
  because "Must report E501 cleanly rather than throwing exit 3."
{
  expect calc("a") == "a"
}
`,
    });
    const res = runCli(dir, ['test', '--json']);
    expect(res.status).toBe(1);
    const diags = JSON.parse(res.stdout) as { readonly code: string }[];
    expect(diags.some((d) => d.code === 'E501')).toBe(true);
    expect(res.stderr).not.toContain('canon test crash');
  });

  test('3. canon test executes binds fn example blocks (suppressing W411) and fails with E401 when falsified', () => {
    const dir = makeWorkspace({
      'canon.toml': `[project]\nspecs_dir = "specs"\n[verification]\nfc_runs = 10\n`,
      'tsconfig.json': `{ "compilerOptions": { "strict": true, "target": "ES2023", "module": "Preserve", "moduleResolution": "Bundler" }, "include": ["src"] }`,
      'src/math_ext.ts': `export function extDouble(x: bigint): bigint { return x * 2n; }\n`,
      'specs/ext_ex.canon': `canon 0.6

area ext_ex
  binds fn ext_double(x: Int) -> Int = "../src/math_ext.ts"::extDouble with { int: "bigint" }

example "ext_double doubles 21"
  because "Runs live inside canon test."
{
  let out = ext_double(21)
  expect out == 42
}
`,
    });

    const chkRes = runCli(dir, ['check', '--json']);
    expect(chkRes.status).toBe(0);
    const chkDiags = JSON.parse(chkRes.stdout) as { readonly code: string }[];
    expect(chkDiags.some((d) => d.code === 'W411')).toBe(true);

    const passRes = runCli(dir, ['test', '--json']);
    expect(passRes.status).toBe(0);
    expect(JSON.parse(passRes.stdout)).toEqual([]);

    // Falsifying the external example must fail canon test with E401 (exit 1) and zero W411
    writeFileSync(
      join(dir, 'src/math_ext.ts'),
      'export function extDouble(x: bigint): bigint { return x * 3n; }\n',
      'utf8',
    );
    const failRes = runCli(dir, ['test', '--json']);
    expect(failRes.status).toBe(1);
    const failDiags = JSON.parse(failRes.stdout) as { readonly code: string }[];
    expect(failDiags.some((d) => d.code === 'E401')).toBe(true);
    expect(failDiags.some((d) => d.code === 'W411')).toBe(false);
  });

  test('4. dead-actions W412 is seeded by passing example traces while true E405 remains caught', () => {
    const src = `canon 0.6

area deep_seed

entity Node bound 6 {
  static rank: Int
  var ready: Bool
}

state {
  opened: Int = 0
}

action open_step(k: String) -> Node
  because "Requires arbitrary non-empty string + Int setup beyond heuristic guesses."
{
  requires len(k) > 2
  let n = create Node { rank: len(k), ready: false }
  state.opened := state.opened + 1
  return n
}

action deep_activate(n: Node, code_str: String)
  because "Requires given/multi-entity chain proven in passing example."
{
  requires not n.ready and len(code_str) == 5 and n.rank >= 4
  n.ready := true
}

action dead_unreachable()
  because "Not executed in any example; still gets flagged by dead-action checker."
{
  requires state.opened < 0
  state.opened := 0
}

example "deep chain exercises open_step and deep_activate"
  because "Passing example suppresses false W412 on deep_activate."
{
  given g = create Node { rank: 7, ready: false }
  step ok1 = open_step("abcd")
  step deep_activate(g, "hello")
  expect g.ready and state.opened == 1
}
`;
    const parsed = parse(src, 'deep_seed.canon');
    expect(parsed.diagnostics).toEqual([]);
    const checked = checkFile({ file: 'deep_seed.canon', ast: parsed.ast! });
    const w412Msgs = checked.diagnostics.filter((d) => d.code === 'W412').map((d) => d.message);
    expect(w412Msgs.some((m) => m.includes('open_step') || m.includes('deep_activate'))).toBe(false);
    expect(w412Msgs.some((m) => m.includes('dead_unreachable'))).toBe(true);

    const finiteDead = parse(`canon 0.6
area finite_dead
state { x: Bool = false }
action live_act() because "Runs." { state.x := true }
action bad_finite() because "Impossible finite guard." { requires false; state.x := false }
`, 'finite_dead.canon');
    expect(checkFile({ file: 'finite_dead.canon', ast: finiteDead.ast! }).diagnostics.map((d) => d.code)).toEqual(['E405']);
  });

  test('5. W230 warns when action return reads mutated field without next(...) and clears with next(...)', () => {
    const src = `canon 0.6

area stale_ret

entity Counter bound 2 {
  var val: Int
}

state {
  total: Int = 0
}

effect bump_counter(c: Counter) because "Mutates c.val in effect helper." {
  c.val := c.val + 1
}

action bad_state_ret() -> Int because "Reads state.total without next()." {
  state.total := state.total + 1
  return state.total
}

action bad_entity_ret(c: Counter) -> Int because "Reads c.val without next()." {
  c.val := c.val + 1
  return c.val + 10
}

action bad_effect_ret(c: Counter) -> Int because "Reads effect-mutated c.val without next()." {
  effect bump_counter(c)
  return c.val
}

action bad_foreach_ret(c: Counter) -> Int because "Reads for-each mutated entity field without next()." {
  for each item: Counter {
    item.val := 5
  }
  return c.val
}

action good_next_ret(c: Counter) -> Int because "Uses next(...) properly." {
  state.total := state.total + 1
  c.val := c.val + 1
  return next(state.total + c.val)
}
`;
    const parsed = parse(src, 'stale_ret.canon');
    expect(parsed.diagnostics).toEqual([]);
    const checked = checkFile({ file: 'stale_ret.canon', ast: parsed.ast! });
    const w230 = checked.diagnostics.filter((d) => d.code === 'W230');
    expect(w230.length).toBe(4);
    expect(w230.some((d) => d.message.includes('bad_state_ret'))).toBe(true);
    expect(w230.some((d) => d.message.includes('bad_entity_ret'))).toBe(true);
    expect(w230.some((d) => d.message.includes('bad_effect_ret'))).toBe(true);
    expect(w230.some((d) => d.message.includes('bad_foreach_ret'))).toBe(true);
    expect(checked.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
  });

  test('6. contextual keywords (record, rec, diff, check, err, code, reads) work as fields, enum variants, grids, and params', () => {
    const dir = makeWorkspace({
      'canon.toml': `[project]\nspecs_dir = "specs"\n`,
      'tsconfig.json': `{ "compilerOptions": { "strict": true, "target": "ES2023", "module": "Preserve", "moduleResolution": "Bundler" }, "include": ["src"] }`,
      'src/wire.ts': `import { z } from 'zod';
export const WireTagSchema = z.enum(['record', 'rec', 'diff', 'check', 'err', 'code', 'reads']);
export const WirePayloadSchema = z.object({
  record: z.string(),
  rec: z.number(),
  diff: z.boolean(),
  check: z.string(),
  err: z.string(),
  code: z.number(),
  reads: z.boolean(),
});
export function inspectPayload(p: { record: string; rec: number; diff: boolean; check: string; err: string; code: number; reads: boolean }, code: string): boolean {
  return code.length >= 0 && p.code >= 0;
}
`,
      'specs/ctx_kw.canon': `canon 0.6

area ctx_kw
  binds schema WireTag = "../src/wire.ts"::WireTagSchema
  binds schema WirePayload = "../src/wire.ts"::WirePayloadSchema with { int: "number" }
  binds fn inspect_payload(p: WirePayload, code: WireTag) -> Bool = "../src/wire.ts"::inspectPayload with { int: "number" }

enum WireTag = record | rec | diff | check | err | code | reads

record WirePayload {
  record: String
  rec: Int
  diff: Bool
  check: String
  err: String
  code: Int
  reads: Bool
}

grid classify_tag(code: WireTag, reads: Bool) -> WireTag
  because "Contextual keywords work as grid params, variant cells, and return values."
{
  | code   | reads | => err    |
  | record | true  | => record |
  | rec    | _     | => rec    |
  | diff   | _     | => diff   |
  | check  | _     | => check  |
  | err    | _     | => err            |
  | code   | _     | => WireTag::code  |
  | reads  | _     | => WireTag::reads |
  | record | false | => err            |
}

rule set_diff_and_param(diff: Set<WireTag>, rec: Set<WireTag>, record: WirePayload) -> Set<WireTag>
  because "Set diff infix operator and param diff/rec/record coexist."
  = if record.reads then diff diff rec else diff

check positive_code(code: Int) ! WireTag
  because "Check keyword works alongside parameter named code and 0-ary err variant."
{
  refuse when code < 0 => err
}

action update_payload(record: Int) -> WireTag ! WireTag
  because "Contextual variable names in action effect & result err() work cleanly."
{
  check positive_code(record)
  let r = classify_tag(err, true)
  return r
}

example "contextual keywords check passes"
  because "Verifies 0-ary err variant, record fields, grid, set diff, and binds fn."
{
  let p = WirePayload { record: "a", rec: 1, diff: true, check: "ok", err: "none", code: 200, reads: true }
  let tag = classify_tag(code, false)
  let d = set_diff_and_param({err, code}, {code}, p)
  step ok(res) = update_payload(5)
  expect tag == code and d == {err} and res == err and p.record == "a" and inspect_payload(p, err)
}

law ext_ctx_params [pure]
  because "Calls inspect_payload with contextual parameter names in a [pure] law."
{
  for any record: WirePayload, reads: WireTag:
    inspect_payload(record, reads) or not inspect_payload(record, reads)
}
`,
    });

    // Ensure hard-reserved keywords like refuse/ok still emit E104
    const hardBad = parse('canon 0.6\narea sample\nenum Bad = refuse | ok\n', 'sample.canon');
    expect(hardBad.diagnostics.some((d) => d.code === 'E104')).toBe(true);

    // Ensure formatting roundtrips cleanly and CLI check + test pass
    const raw = ((): string => {
      const parsed = parse(
        require('node:fs').readFileSync(join(dir, 'specs/ctx_kw.canon'), 'utf8') as string,
        'specs/ctx_kw.canon',
      );
      expect(parsed.diagnostics).toEqual([]);
      return format(parsed.ast!);
    })();
    writeFileSync(join(dir, 'specs/ctx_kw.canon'), raw, 'utf8');

    const chk = runCli(dir, ['check', '--json']);
    expect(chk.status).toBe(0);
    const chkDiags = JSON.parse(chk.stdout) as { readonly code: string }[];
    expect(chkDiags.filter((d) => d.code !== 'W411')).toEqual([]);

    const tst = runCli(dir, ['test', '--json']);
    expect(tst.status).toBe(0);
    expect(JSON.parse(tst.stdout)).toEqual([]);
  });

  test('7. ast-skeleton scales O(N) on 4,500 functions, supports allowlist + W515 in hygiene, and scoped near-clones in diff', () => {
    const bigSkels = [];
    for (let i = 0; i < 4500; i++) {
      const extraStmts = Array.from({ length: (i % 15) + 1 }, (_, k) => `acc += x * ${k + 1} + ${i};`).join('\n');
      const code = `export function fn_${i}(x: number): number { let acc = 0; if (x > 0) { ${extraStmts} } return acc; }`;
      bigSkels.push(...extractFunctionSkeletons(`src/m${i % 20}.ts`, code, 15));
    }
    // Inject one true exact duplicate of fn_0 in a distinct file
    bigSkels.push(
      ...extractFunctionSkeletons(
        'src/dup.ts',
        'export function dupZero(y: number): number { let total = 0; if (y > 0) { total += y * 1 + 0; } return total; }',
        15,
      ),
    );
    // Use different AST pattern for dupZero so only the identical pair matches cleanly across distinct variants:
    const twinA = extractFunctionSkeletons(
      'src/a.ts',
      'export function cloneOne(xs: number[]): number { let s = 0; for (const x of xs) { if (x > 1) { s += x * 2; } } return s; }',
      15,
    )[0]!;
    const twinB = extractFunctionSkeletons(
      'src/b.ts',
      'export function cloneTwo(ys: number[]): number { let t = 0; for (const y of ys) { if (y > 1) { t += y * 2; } } return t; }',
      15,
    )[0]!;
    bigSkels.push(twinA, twinB);

    const t0 = performance.now();
    const pairs = findSimilarFunctionPairs(bigSkels, { minNodes: 15, minSimilarity: 1.0 });
    const ms = performance.now() - t0;
    expect(ms).toBeLessThan(400);
    expect(pairs.some((p) => (p.a.name === 'cloneOne' && p.b.name === 'cloneTwo') || (p.a.name === 'cloneTwo' && p.b.name === 'cloneOne'))).toBe(true);

    const filtered = findSimilarFunctionPairs([twinA, twinB], {
      minNodes: 15,
      minSimilarity: 1.0,
      allowlist: ['cloneOne|cloneTwo'],
    });
    expect(filtered).toEqual([]);

    const cfgWithCloneCheck = {
      ...DEFAULT_CANON_CONFIG,
      hygiene: { ...DEFAULT_CANON_CONFIG.hygiene, min_clone_nodes: 20, clone_allowlist: [] as string[] },
    };
    const prog = checkProgram([{ file: 'a.canon', ast: parse('canon 0.6\narea a\n', 'a.canon').ast! }]).program;
    const w515 = tsTargetPlugin.analyzeHygiene!({
      program: prog,
      config: cfgWithCloneCheck,
      workspaceRoot: '/virtual',
      files: [
        { path: 'src/a.ts', content: 'export function cloneOne(xs: number[]): number { let s = 0; for (const x of xs) { if (x > 1) { s += x * 2; } } return s; }' },
        { path: 'src/b.ts', content: 'export function cloneTwo(ys: number[]): number { let t = 0; for (const y of ys) { if (y > 1) { t += y * 2; } } return t; }' },
      ],
    });
    expect(w515.some((d) => d.code === 'W515')).toBe(true);

    const delta = tsTargetPlugin.analyzeCodeSurface!({
      program: prog,
      config: cfgWithCloneCheck,
      baseRef: 'origin/main',
      changedFiles: [
        {
          path: 'src/new_feature.ts',
          baseContent: '',
          headContent: 'export function addedHelper(items: number[]): number { let sum = 0; for (const item of items) { if (item > 1) { sum += item * 2; } } return sum; }\n',
        },
      ],
      workspaceFiles: [
        {
          path: 'src/existing.ts',
          content: 'export function existingHelper(vals: number[]): number { let total = 0; for (const val of vals) { if (val > 1) { total += val * 2; } } return total; }\n',
        },
      ],
    });
    expect(delta.warnings.some((w) => w.includes('AST-similar') && w.includes('addedHelper') && w.includes('existingHelper'))).toBe(true);
  });
});
