import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'bun:test';
import * as fc from 'fast-check';
import { checkFile, checkProgram, DEFAULT_CANON_CONFIG, parse, type Diagnostic } from '../src/core/index.ts';
import { generateOracleCode, tsTargetPlugin } from '../src/targets/ts/index.ts';

const ROOT = resolve(import.meta.dirname, '..');
const TSC_JS = join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');

function checkSrc(
  source: string,
  file = 'wave2.canon',
): { diagnostics: readonly Diagnostic[]; program: ReturnType<typeof checkFile>['program'] } {
  const parsed = parse(source, file, { checkFileName: false });
  expect(parsed.diagnostics).toEqual([]);
  return checkFile({ file, ast: parsed.ast! });
}

function runStrictTsc(paths: readonly string[]): void {
  const res = spawnSync(
    process.execPath,
    [
      TSC_JS,
      '--noEmit',
      '--strict',
      '--noUncheckedIndexedAccess',
      '--erasableSyntaxOnly',
      '--verbatimModuleSyntax',
      '--noUnusedLocals',
      '--noPropertyAccessFromIndexSignature',
      '--target',
      'ES2023',
      '--module',
      'preserve',
      '--moduleResolution',
      'bundler',
      ...paths,
    ],
    { cwd: ROOT, encoding: 'utf8' },
  );
  if (res.status !== 0) {
    throw new Error(`strict tsc failed:\n${res.stderr}\n${res.stdout}`);
  }
}

async function compileAndLoadOracle(
  source: string,
  areaName: string,
  prefix: string,
): Promise<{ code: string; mod: Record<string, unknown>; cleanup: () => void }> {
  const res = checkSrc(source, `${areaName}.canon`);
  const errors = res.diagnostics.filter(d => d.severity === 'error');
  expect(errors).toEqual([]);
  const code = generateOracleCode(res.program.areas.get(areaName)!, res.program);
  const tmpDir = mkdtempSync(join(tmpdir(), `canon-w2-${prefix}-`));
  try {
    symlinkSync(join(ROOT, 'node_modules'), join(tmpDir, 'node_modules'), 'dir');
    const outPath = join(tmpDir, `${areaName}.oracle.gen.ts`);
    writeFileSync(outPath, code, 'utf8');
    runStrictTsc([outPath]);
    const mod = (await import(pathToFileURL(outPath).href)) as Record<string, unknown>;
    return { code, mod, cleanup: () => rmSync(tmpDir, { recursive: true, force: true }) };
  } catch (err) {
    rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  }
}

describe('Unit 6D — rec ADTs, generics, opaque, tuples & Zod checks', () => {
  test('generics, monomorphized cross-area rules, rec depth ADT, opaque branding, and tuples', async () => {
    const libSrc = `canon 0.8
area shared
opaque type AccountId
record Box<T> {
  item: T
}
rule swap<A, B>(p: (A, B)) -> (B, A) because "Swaps pair elements." = (p.1, p.0)
`;
    const mainSrc = `canon 0.8
area app
use shared::{Box, swap}
state { count: Int = 0 }

opaque type Token
type Nat = Int where self >= 1
type Either<L, R> = left(L) | right(R)
rec type Expr depth 2 =
  lit(Int)
  | neg(Expr)
  | add(Expr, Expr)

rec record FolderNode depth 2 {
  label: String(len: 1..4)
  child: FolderNode?
}

rule either_int(x: Either<Int, Bool>) -> Int because "Pattern matches monomorphized union." = match x {
  | left(let n) => n
  | right(let b) => if b then 1 else 0
}

rule mk_expr(n: Int) -> Expr because "Constructs recursive ADT." = add(lit(n), neg(lit(2)))

rule tuple_roundtrip(t: (Nat, Bool)) -> (Bool, Nat) because "Uses imported generic swap." =
  swap(t)

rule box_sum(b: Box<(Int, Int)>) -> Int because "Projects tuple inside generic box." =
  b.item.0 + b.item.1

example "check_6d" because "Verifies rec AST, tuples, and cross-area monomorphization." {
  let e = mk_expr(5)
  expect e == add(lit(5), neg(lit(2)))
  expect either_int(left(7)) == 7
  expect either_int(right(true)) == 1
  let swapped = tuple_roundtrip((4, true))
  expect swapped.0 == true and swapped.1 == 4
  expect box_sum(Box { item: (10, 20) }) == 30
}
`;
    const pLib = parse(libSrc, 'shared.canon', { checkFileName: false });
    const pMain = parse(mainSrc, 'app.canon', { checkFileName: false });
    expect(pLib.diagnostics).toEqual([]);
    expect(pMain.diagnostics).toEqual([]);
    const res = checkProgram([
      { file: 'shared.canon', ast: pLib.ast! },
      { file: 'app.canon', ast: pMain.ast! },
    ]);
    expect(res.diagnostics.filter(d => d.severity === 'error')).toEqual([]);

    const code = generateOracleCode(res.program.areas.get('app')!, res.program);
    expect(code).toContain('export type Token = string & { readonly __brand: "Token" };');

    const tmpDir = mkdtempSync(join(tmpdir(), 'canon-w2-6d-'));
    try {
      symlinkSync(join(ROOT, 'node_modules'), join(tmpDir, 'node_modules'), 'dir');
      const outPath = join(tmpDir, 'app.oracle.gen.ts');
      writeFileSync(outPath, code, 'utf8');
      runStrictTsc([outPath]);
      const mod = (await import(pathToFileURL(outPath).href)) as {
        mk_expr: (n: bigint) => unknown;
        either_int: (e: { kind: 'left'; args: readonly [bigint] } | { kind: 'right'; args: readonly [boolean] }) => bigint;
        tuple_roundtrip: (t: readonly [bigint, boolean]) => readonly [boolean, bigint];
        box_sum: (b: { readonly item: readonly [bigint, bigint] }) => bigint;
        arbitraries: {
          Expr: () => fc.Arbitrary<unknown>;
          FolderNode: () => fc.Arbitrary<{ readonly label: string; readonly child: unknown }>;
          Token: () => fc.Arbitrary<string>;
        };
      };

      expect(mod.mk_expr(5n)).toEqual({
        kind: 'add',
        args: [
          { kind: 'lit', args: [5n] },
          { kind: 'neg', args: [{ kind: 'lit', args: [2n] }] },
        ],
      });
      expect(mod.either_int({ kind: 'left', args: [7n] })).toBe(7n);
      expect(mod.either_int({ kind: 'right', args: [true] })).toBe(1n);
      expect(mod.tuple_roundtrip([4n, true])).toEqual([true, 4n]);
      expect(mod.box_sum({ item: [10n, 20n] })).toBe(30n);

      const samples = fc.sample(mod.arbitraries.Expr(), { numRuns: 30, seed: 7 });
      const measureDepth = (v: { kind: string; args?: readonly unknown[] }): number => {
        if (v.kind === 'lit') return 0;
        if (v.kind === 'neg') return 1 + measureDepth(v.args![0] as { kind: string; args?: readonly unknown[] });
        return (
          1 +
          Math.max(
            measureDepth(v.args![0] as { kind: string; args?: readonly unknown[] }),
            measureDepth(v.args![1] as { kind: string; args?: readonly unknown[] }),
          )
        );
      };
      for (const s of samples) {
        expect(measureDepth(s as { kind: string; args?: readonly unknown[] })).toBeLessThanOrEqual(2);
      }
      const tokens = fc.sample(mod.arbitraries.Token(), { numRuns: 5, seed: 3 });
      expect(tokens.every(t => typeof t === 'string' && t.startsWith('Token#'))).toBe(true);
      const folders = fc.sample(mod.arbitraries.FolderNode(), { numRuns: 15, seed: 11 });
      const folderDepth = (n: { child: unknown } | null): number =>
        n === null ? 0 : 1 + folderDepth(n.child as { child: unknown } | null);
      for (const f of folders) {
        expect(folderDepth(f)).toBeLessThanOrEqual(3);
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 30_000);

  test('TS binds check validates tuple, opaque, timestamp, and duration Zod schemas', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'canon-w2-zod-'));
    try {
      symlinkSync(join(ROOT, 'node_modules'), join(tmpDir, 'node_modules'), 'dir');
      writeFileSync(
        join(tmpDir, 'zod.ts'),
        `export const z = {
          string: () => ({}), number: () => ({}), bigint: () => ({}), date: () => ({}),
          tuple: (arr: unknown[]) => arr, object: (shape: Record<string, unknown>) => shape,
        };`,
        'utf8',
      );
      const okBinds = join(tmpDir, 'binds_ok.ts');
      writeFileSync(
        okBinds,
        `import { z } from './zod';
export const EventSchema = z.object({
  id: z.string(),
  at: z.date(),
  ttl: z.bigint(),
  pair: z.tuple([z.string(), z.number()]),
});`,
        'utf8',
      );
      const badOpaque = join(tmpDir, 'binds_bad_opaque.ts');
      writeFileSync(
        badOpaque,
        `import { z } from './zod';
export const EventSchema = z.object({ id: z.number(), at: z.date(), ttl: z.bigint(), pair: z.tuple([z.string(), z.number()]) });`,
        'utf8',
      );
      const badDur = join(tmpDir, 'binds_bad_dur.ts');
      writeFileSync(
        badDur,
        `import { z } from './zod';
export const EventSchema = z.object({ id: z.string(), at: z.date(), ttl: z.string(), pair: z.tuple([z.string(), z.number()]) });`,
        'utf8',
      );
      const badTuple = join(tmpDir, 'binds_bad_tuple.ts');
      writeFileSync(
        badTuple,
        `import { z } from './zod';
export const EventSchema = z.object({ id: z.string(), at: z.date(), ttl: z.bigint(), pair: z.tuple([z.string()]) });`,
        'utf8',
      );

      const makeSpec = (bindsFile: string) => `canon 0.8
area api
  binds schema Event = ${JSON.stringify(bindsFile)}::EventSchema
opaque type UserId
record Event {
  id: UserId
  at: Timestamp
  ttl: Duration
  pair: (String, Int)
}
`;
      const checkBinds = (file: string, name: string) => {
        const p = parse(makeSpec(file), join(tmpDir, name), { checkFileName: false });
        expect(p.diagnostics).toEqual([]);
        const r = checkFile({ file: join(tmpDir, name), ast: p.ast! });
        expect(r.diagnostics).toEqual([]);
        return tsTargetPlugin.analyzeBoundaries!({ program: r.program, config: DEFAULT_CANON_CONFIG, workspaceRoot: tmpDir, files: [] })
          .map(d => d.message)
          .join('\n');
      };

      expect(checkBinds(okBinds, 'api_ok.canon')).toBe('');
      expect(checkBinds(badOpaque, 'api_bad1.canon')).toContain('opaque');
      expect(checkBinds(badDur, 'api_bad2.canon')).toContain('duration');
      expect(checkBinds(badTuple, 'api_bad3.canon')).toContain('tuple arity mismatch');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Unit 6E — Partial-Order Lattice, Timestamp & Duration', () => {
  test('partial-order lattice order, bottom/top, join/meet, join_of/meet_of in evaluator & TS oracle', async () => {
    const src = `canon 0.8
area acl
state { ready: Bool = true }

lattice Role {
  bot < read < admin,
  bot < write < admin
}

rule cmp_le(a: Role, b: Role) -> Bool because "Checks <=." = a <= b
rule cmp_lt(a: Role, b: Role) -> Bool because "Checks <." = a < b
rule do_join(a: Role, b: Role) -> Role because "Binary join." = join(a, b)
rule do_meet(a: Role, b: Role) -> Role because "Binary meet." = meet(a, b)
rule fold_join(s: Set<Role>, d: Role) -> Role because "Fold join_of." = join_of(s, d)
rule fold_meet(s: Set<Role>, d: Role) -> Role because "Fold meet_of." = meet_of(s, d)
rule extremes() -> (Role, Role) because "Returns bottom and top." = (bottom(Role), top(Role))

example "lattice_ops" because "Checks partial-order lattice evaluation." {
  expect cmp_le(read, admin) == true
  expect cmp_le(read, write) == false
  expect cmp_le(write, read) == false
  expect cmp_lt(read, read) == false
  expect cmp_lt(bot, write) == true
  expect do_join(read, write) == admin
  expect do_meet(read, write) == bot
  expect fold_join({read}, admin) == read
  expect fold_join({}, bot) == bot
  expect fold_meet({read}, admin) == read
  expect fold_meet({write}, bot) == write
  expect fold_meet({}, admin) == admin
  expect extremes() == (bot, admin)
}
`;
    const { mod, cleanup } = await compileAndLoadOracle(src, 'acl', '6e-lat');
    try {
      const m = mod as {
        cmp_le: (a: string, b: string) => boolean;
        cmp_lt: (a: string, b: string) => boolean;
        do_join: (a: string, b: string) => string;
        do_meet: (a: string, b: string) => string;
        fold_join: (s: readonly string[], d: string) => string;
        fold_meet: (s: readonly string[], d: string) => string;
        extremes: () => readonly [string, string];
      };
      expect(m.cmp_le('read', 'admin')).toBe(true);
      expect(m.cmp_le('read', 'write')).toBe(false);
      expect(m.cmp_le('write', 'read')).toBe(false);
      expect(m.cmp_lt('read', 'read')).toBe(false);
      expect(m.cmp_lt('bot', 'write')).toBe(true);
      expect(m.do_join('read', 'write')).toBe('admin');
      expect(m.do_meet('read', 'write')).toBe('bot');
      expect(m.fold_join(['read'], 'admin')).toBe('read');
      expect(m.fold_join([], 'bot')).toBe('bot');
      expect(m.fold_meet(['read'], 'admin')).toBe('read');
      expect(m.fold_meet(['write'], 'bot')).toBe('write');
      expect(m.fold_meet([], 'admin')).toBe('admin');
      expect(m.extremes()).toEqual(['bot', 'admin']);
    } finally {
      cleanup();
    }
  }, 30_000);

  test('Timestamp and Duration arithmetic, comparisons, refined bounds, and div-by-zero', async () => {
    const src = `canon 0.8
area timing
state { now: Timestamp = timestamp_of(100) }

type Window = Duration where ticks_of(self) >= 1 and ticks_of(self) <= 60

rule advance(t: Timestamp, d: Duration) -> Timestamp because "Adds duration." = t + d
rule advance_win(t: Timestamp, d: Window) -> Timestamp because "Adds bounded window." = t + d
rule shift_left(d: Duration, t: Timestamp) -> Timestamp because "Commutes addition." = d + t
rule back(t: Timestamp, d: Duration) -> Timestamp because "Subtracts duration." = t - d
rule elapsed(t1: Timestamp, t2: Timestamp) -> Duration because "Timestamp diff." = t2 - t1
rule scale_div(d: Duration, n: Int) -> Duration because "Scales duration." = (-(d * 2)) div n
rule order_check(t1: Timestamp, t2: Timestamp) -> Bool because "Compares timestamps." =
  t1 < t2 and min(t1, t2) == t1 and max(t1, t2) == t2 and ticks_of(t2 - t1) > 0

example "time_math" because "Checks Timestamp/Duration math and comparisons." {
  let t0 = timestamp_of(100)
  let d = duration_of(30)
  expect advance(t0, d) == timestamp_of(130)
  expect shift_left(d, t0) == timestamp_of(130)
  expect back(t0, d) == timestamp_of(70)
  expect elapsed(t0, timestamp_of(250)) == duration_of(150)
  expect scale_div(duration_of(15), 3) == duration_of(-10)
  expect order_check(timestamp_of(10), timestamp_of(25)) == true
}
`;
    const { mod, cleanup } = await compileAndLoadOracle(src, 'timing', '6e-time');
    try {
      const m = mod as {
        advance: (t: bigint, d: bigint) => bigint;
        shift_left: (d: bigint, t: bigint) => bigint;
        back: (t: bigint, d: bigint) => bigint;
        elapsed: (t1: bigint, t2: bigint) => bigint;
        scale_div: (d: bigint, n: bigint) => bigint;
        order_check: (t1: bigint, t2: bigint) => boolean;
        arbitraries: { Window: () => fc.Arbitrary<bigint> };
      };
      expect(m.advance(100n, 30n)).toBe(130n);
      expect(m.shift_left(30n, 100n)).toBe(130n);
      expect(m.back(100n, 30n)).toBe(70n);
      expect(m.elapsed(100n, 250n)).toBe(150n);
      expect(m.scale_div(15n, 3n)).toBe(-10n);
      expect(() => m.scale_div(15n, 0n)).toThrow();
      expect(m.order_check(10n, 25n)).toBe(true);
      const wins = fc.sample(m.arbitraries.Window(), { numRuns: 25, seed: 5 });
      expect(wins.every(w => w >= 1n && w <= 60n)).toBe(true);
    } finally {
      cleanup();
    }
  }, 30_000);
});

describe('Unit 6F & Patch #5 — Comprehensions, Bag sum, Closure & New Built-ins', () => {
  test('set_comp, Patch #5 bag sum without dedup, cyclic closure, and all collection/string/map built-ins', async () => {
    const src = `canon 0.8
area builtins_v06
state { ready: Bool = true }

enum Node = node_a | node_b | node_c | node_d

rule step_cycle(n: Node) -> Set<Node> because "Cyclic graph a -> b -> a, c -> d." =
  match n {
    | node_a => {node_b}
    | node_b => {node_a}
    | node_c => {node_d}
    | node_d => {}
  }

rule step_opt(n: Node) -> Option<Node> because "Chain a -> b -> c." =
  match n {
    | node_a => some(node_b)
    | node_b => some(node_c)
    | node_c, node_d => none
  }

rule cycle_strict() -> Set<Node> because "node_a is reachable in 2 steps via a->b->a." =
  closure(x in node_a : step_cycle(x))

rule chain_strict() -> Set<Node> because "Excludes starting root c in strict closure." =
  closure(x in node_c : step_cycle(x))

rule chain_inc() -> Set<Node> because "Includes roots in closure_inclusive." =
  closure_inclusive(x in {node_a} : step_opt(x))

rule set_comp_test(xs: List<Int>) -> Set<Int> because "Set comprehension." =
  { x * 2 for x in xs where x > 0 }

rule bag_sum_test(s: Set<Int>) -> Int because "Patch #5: list_comp bag sum preserves duplicates." =
  sum([x mod 2 for x in s])

rule dur_sum_test(s: Set<Int>) -> Duration because "Sums durations." =
  sum([duration_of(x) for x in s])

rule col_builtins(xs: List<Int>, xss: List<List<Int>>, s1: Set<Int>, s2: Set<Int>, m: Map<String, Int>) -> (
  Int, Bool, Bool, List<Int>, Option<Int>, Option<Int>, Option<Int>, List<Int>, List<Int>, Set<Int>, List<(String, Int)>
) because "Tests collection and map built-ins." = (
  count(s1),
  disjoint(s1, s2),
  subset_of(s1, s2),
  to_list(union_all({s1, s2})),
  first(xs),
  last(xs),
  nth(xs, 1),
  slice(xs, 1, 3),
  flatten(xss),
  values(m),
  entries(m)
)

rule str_builtins(s: String) -> (Bool, Bool, String, String, String, String) because "Tests string built-ins." = (
  starts_with(s, "hi"),
  ends_with(s, "!"),
  concat_str(s, "?"),
  trim("  ok  "),
  lower_ascii("AbC"),
  upper_ascii("AbC")
)

example "verify_6f" because "Checks comprehensions, bag sum, closure, and v0.6 built-ins." {
  expect cycle_strict() == {node_a, node_b}
  expect chain_strict() == {node_d}
  expect chain_inc() == {node_a, node_b, node_c}
  expect set_comp_test([-1, 2, 2, 3]) == {4, 6}
  expect bag_sum_test({1, 2, 3, 4}) == 2
  expect dur_sum_test({1, 2, 3}) == duration_of(6)
  expect sum([]) == 0
  expect to_set([3, 1, 3]) == {1, 3}
  let m0: Map<String, Int> = map_empty()
  let m1 = put(put(m0, "b", 2), "a", 1)
  let res = col_builtins([10, 20, 30, 40], [[1], [2, 3]], {1}, {1, 2}, m1)
  expect res.0 == 1
  expect res.1 == false
  expect res.2 == true
  expect res.3 == [1, 2]
  expect res.4 == some(10)
  expect res.5 == some(40)
  expect res.6 == some(20)
  expect res.7 == [20, 30]
  expect res.8 == [1, 2, 3]
  expect res.9 == {1, 2}
  expect res.10 == [("a", 1), ("b", 2)]
  expect str_builtins("hi!") == (true, true, "hi!?", "ok", "abc", "ABC")
}
`;
    const { mod, cleanup } = await compileAndLoadOracle(src, 'builtins_v06', '6f');
    try {
      const m = mod as {
        cycle_strict: () => readonly string[];
        chain_strict: () => readonly string[];
        chain_inc: () => readonly string[];
        set_comp_test: (xs: readonly bigint[]) => readonly bigint[];
        bag_sum_test: (s: readonly bigint[]) => bigint;
        dur_sum_test: (s: readonly bigint[]) => bigint;
        col_builtins: (
          xs: readonly bigint[],
          xss: readonly (readonly bigint[])[],
          s1: readonly bigint[],
          s2: readonly bigint[],
          m: readonly (readonly [string, bigint])[],
        ) => readonly unknown[];
        str_builtins: (s: string) => readonly unknown[];
      };
      expect(m.cycle_strict()).toEqual(['node_a', 'node_b']);
      expect(m.chain_strict()).toEqual(['node_d']);
      expect(m.chain_inc()).toEqual(['node_a', 'node_b', 'node_c']);
      expect(m.set_comp_test([-1n, 2n, 2n, 3n])).toEqual([4n, 6n]);
      expect(m.bag_sum_test([1n, 2n, 3n, 4n])).toBe(2n);
      expect(m.dur_sum_test([1n, 2n, 3n])).toBe(6n);
      const col = m.col_builtins(
        [10n, 20n, 30n, 40n],
        [[1n], [2n, 3n]],
        [1n],
        [1n, 2n],
        [
          ['a', 1n],
          ['b', 2n],
        ],
      );
      expect(col).toEqual([
        1n,
        false,
        true,
        [1n, 2n],
        10n,
        40n,
        20n,
        [20n, 30n],
        [1n, 2n, 3n],
        [1n, 2n],
        [
          ['a', 1n],
          ['b', 2n],
        ],
      ]);
      expect(m.str_builtins('hi!')).toEqual([true, true, 'hi!?', 'ok', 'abc', 'ABC']);
    } finally {
      cleanup();
    }
  }, 30_000);
});
