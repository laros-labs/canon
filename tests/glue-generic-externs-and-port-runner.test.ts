import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkProgram, parse } from '../src/core/index.ts';
import { ensureAreaExternPlans } from '../src/core/checker/extern-check.ts';
import { typeContainsBytes } from '../src/core/glue/contracts.ts';
import { buildExternSampleInputs } from '../src/core/glue/extern-probes.ts';
import { collectExternDependentRules } from '../src/core/glue/extern-rule-emit.ts';
import { emitTsExternsModule } from '../src/targets/ts/codegen/glue-externs.ts';
import { emitPythonExternsModule } from '../src/targets/python/codegen/glue-externs.ts';
import { emitRustExternsModule } from '../src/targets/rust/codegen/glue-externs.ts';

const CLI_BIN = resolve(import.meta.dir, '..', 'dist', 'cli', 'bin.js');
const PY_BIN = process.env.CANON_PYTHON?.trim() || 'python3';

function checkSpec(source: string, file = 'test.canon') {
  const parsed = parse(source, file);
  expect(parsed.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  const checked = checkProgram([{ file, ast: parsed.ast! }]);
  const errs = checked.diagnostics.filter(d => d.severity === 'error');
  expect(errs).toEqual([]);
  return checked.program;
}

function runCli(cwd: string, args: readonly string[], env?: Record<string, string>) {
  return spawnSync(process.execPath, [CLI_BIN, ...args], { cwd, encoding: 'utf8', env: { ...process.env, ...env }, timeout: 60_000 });
}

describe('PR #14: generic extern fn<T, ...> end-to-end', () => {
  const GENERIC_SPEC = `
canon 1.0

area generic_ext
  owns glue "src/ext/" implements externs

pub extern fn identity<T>(x: T) -> T
  because "Polymorphic identity host helper." ["GE-01"]

pub extern fn swap_pair<K, V>(k: K, v: V) -> (V, K)
  because "Polymorphic tuple swap host helper." ["GE-02"]

pub extern fn first_of<T>(items: List<T>) -> Option<T>
  requires len(items) > 0
  because "Returns the head element of a non-empty list." ["GE-03"]

pub rule echo_str(s: String) -> String
  because "Calls polymorphic identity." ["GE-04"] = identity(s)

example "offline_generic" because "Verify generic extern offline stub." ["GE-05"] {
  given fn identity<String>("hello") = "hello"
  expect echo_str("hello") == "hello"
}
`;

  test('pure core handles type_param bytes-copy conservatism and sample cycling', () => {
    expect(typeContainsBytes({ kind: 'type_param', name: 'T' })).toBe(true);
    const samples = buildExternSampleInputs([{ kind: 'type_param', name: 'T' }], 6);
    expect(samples.length).toBeGreaterThanOrEqual(3);
    const kinds = new Set(samples.map(s => (s[0] instanceof Uint8Array ? 'bytes' : typeof s[0])));
    expect(kinds.has('string')).toBe(true);
    expect(kinds.has('bigint')).toBe(true);
    expect(kinds.has('bytes')).toBe(true);
  });

  test('TS emitter emits generic <T>/<K, V>, passes tsc --strict --declaration, and deep-copies Bytes', async () => {
    const program = checkSpec(GENERIC_SPEC, 'generic_ext.canon');
    const area = program.areas.get('generic_ext')!;
    const plans = [...ensureAreaExternPlans(area, program).values()];
    const rules = collectExternDependentRules(area, program, plans);
    const tsCode = emitTsExternsModule('generic_ext', plans, rules, { area, program });

    expect(tsCode).toContain('readonly identity: <T>(x: T) => T;');
    expect(tsCode).toContain('identity<T>(x: T) {');
    expect(tsCode).toContain('readonly swapPair: <K, V>(k: K, v: V) => readonly [V, K];');
    expect(tsCode).toContain('readonly firstOf: <T>(items: readonly (T)[]) => (T | null);');

    const tmp = mkdtempSync(join(tmpdir(), 'canon-ge-ts-'));
    try {
      const modPath = join(tmp, 'generic_ext.externs.canon.ts');
      writeFileSync(modPath, tsCode, 'utf8');
      writeFileSync(
        join(tmp, 'consumer.ts'),
        `
import { createGuardedGenericExtExterns, echoStr, type GenericExtExterns } from './generic_ext.externs.canon';
export const impl: GenericExtExterns = {
  identity: <T>(x: T): T => x,
  swapPair: <K, V>(k: K, v: V): readonly [V, K] => [v, k] as const,
  firstOf: <T>(items: readonly T[]): T | null => items[0] ?? null,
};
export const g = createGuardedGenericExtExterns(impl);
export const s: string = g.identity('ok');
export const e: string = echoStr('hi', impl);
export const p: readonly [bigint, string] = g.swapPair('a', 1n);
export const f: bigint | null = g.firstOf([1n, 2n]);
`,
        'utf8',
      );
      const tscBin = resolve(import.meta.dir, '..', 'node_modules', '.bin', 'tsc');
      const tsc = spawnSync(
        tscBin,
        [
          '--strict',
          '--declaration',
          '--emitDeclarationOnly',
          '--target',
          'ES2022',
          '--module',
          'ESNext',
          '--moduleResolution',
          'bundler',
          '--outDir',
          join(tmp, 'dts'),
          join(tmp, 'consumer.ts'),
        ],
        { encoding: 'utf8' },
      );
      expect(tsc.stderr + tsc.stdout).toBe('');
      expect(tsc.status).toBe(0);

      const mod = await import(pathToFileURL(modPath).href);
      const rawBuf = new Uint8Array([1, 2, 3]);
      let savedRef: Uint8Array | null = null;
      const guarded = mod.createGuardedGenericExtExterns({
        identity: <T>(x: T): T => {
          if (x instanceof Uint8Array) savedRef = x;
          return x;
        },
        swapPair: <K, V>(k: K, v: V): readonly [V, K] => [v, k] as const,
        firstOf: <T>(items: readonly T[]): T | null => items[0] ?? null,
      });
      const outBuf = guarded.identity(rawBuf);
      rawBuf[0] = 99;
      expect(outBuf[0]).toBe(1);
      expect(savedRef![0]).toBe(1);
      expect(
        mod.echoStr('hello', {
          identity: <T>(x: T) => x,
          swapPair: (k: unknown, v: unknown) => [v, k],
          firstOf: (xs: unknown[]) => xs[0] ?? null,
        }),
      ).toBe('hello');
      expect(() => guarded.firstOf([])).toThrow(/E506/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('Python 3.12+ emitter emits PEP 695 generics and executes with Bytes defensive copying', () => {
    const program = checkSpec(GENERIC_SPEC, 'generic_ext.canon');
    const area = program.areas.get('generic_ext')!;
    const plans = [...ensureAreaExternPlans(area, program).values()];
    const rules = collectExternDependentRules(area, program, plans);
    const pyCode = emitPythonExternsModule('generic_ext', plans, rules, { area, program });

    expect(pyCode).toContain('def identity[T](self, x: T) -> T: ...');
    expect(pyCode).toContain('def identity[T](self, x: T) -> T:');
    expect(pyCode).toContain('def swap_pair[K, V](self, k: K, v: V) -> tuple[V, K]:');
    expect(pyCode).toContain('def first_of[T](self, items: list[T]) -> T | None:');

    const tmp = mkdtempSync(join(tmpdir(), 'canon-ge-py-'));
    try {
      const modPath = join(tmp, 'generic_ext_externs_canon.py');
      writeFileSync(modPath, pyCode, 'utf8');
      const py = spawnSync(
        PY_BIN,
        [
          '-c',
          `
import sys; sys.path.insert(0, ${JSON.stringify(tmp)})
import generic_ext_externs_canon as m
class Impl:
    def identity(self, x): return x
    def swap_pair(self, k, v): return (v, k)
    def first_of(self, items): return items[0] if items else None
g = m.create_guarded_generic_ext_externs(Impl())
assert g.identity("ok") == "ok"
assert g.swap_pair("a", 1) == (1, "a")
assert m.echo_str("hi", Impl()) == "hi"
ba = bytearray(b"abc")
out = g.identity(ba)
ba[0] = ord("z")
assert out == b"abc"
try:
    g.first_of([])
    raise AssertionError("expected E506")
except m.CanonExternContractError as e:
    assert e.code == "E506"
`,
        ],
        { encoding: 'utf8' },
      );
      expect(py.stderr).toBe('');
      expect(py.status).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('Rust emitter emits non-shadowing generic methods with Clone bounds and compiles with rustc if installed', () => {
    const program = checkSpec(GENERIC_SPEC, 'generic_ext.canon');
    const area = program.areas.get('generic_ext')!;
    const plans = [...ensureAreaExternPlans(area, program).values()];
    const rules = collectExternDependentRules(area, program, plans);
    const rsCode = emitRustExternsModule('generic_ext', plans, rules, { area, program });

    expect(rsCode).toContain('fn identity<T: Clone>(&self, x: T) -> T;');
    expect(rsCode).toContain('pub struct GuardedGenericExtExterns<_Impl: GenericExtExterns>');
    expect(rsCode).toContain('pub fn identity<T: Clone>(&self, x: T) -> Result<T, CanonExternContractError>');
    expect(rsCode).toContain('fn swap_pair<K: Clone, V: Clone>(&self, k: K, v: V) -> (V, K);');

    const rustc = spawnSync('rustc', ['--version'], { encoding: 'utf8' });
    if (rustc.status === 0) {
      const tmp = mkdtempSync(join(tmpdir(), 'canon-ge-rs-'));
      try {
        const rsPath = join(tmp, 'lib.rs');
        writeFileSync(rsPath, rsCode, 'utf8');
        const c = spawnSync('rustc', ['--edition', '2024', '--crate-type', 'lib', rsPath, '-o', join(tmp, 'libge.rlib')], {
          encoding: 'utf8',
        });
        expect(c.stderr).toBe('');
        expect(c.status).toBe(0);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    }
  });

  test('live canon test probes exercise generic extern fn<T> in TS and Python (and catch Bytes aliasing)', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'canon-ge-live-'));
    try {
      mkdirSync(join(tmp, 'specs'), { recursive: true });
      mkdirSync(join(tmp, 'src'), { recursive: true });
      writeFileSync(
        join(tmp, 'canon.toml'),
        `[project]\nspec_version = "1.0"\nspecs_dir = "specs"\ngen_dir = "gen"\ntargets = ["ts", "python"]\n`,
        'utf8',
      );
      writeFileSync(
        join(tmp, 'src', 'ext.ts'),
        `export function identity<T>(x: T): T { return x instanceof Uint8Array ? (new Uint8Array(x) as unknown as T) : x; }\n`,
        'utf8',
      );
      writeFileSync(
        join(tmp, 'src', 'bad.ts'),
        `let last: Uint8Array | null = null;\nexport function identity<T>(x: T): T {\n  if (x instanceof Uint8Array) { if (last) { last[0] ^= 1; return last as unknown as T; } last = x; }\n  return x;\n}\n`,
        'utf8',
      );
      writeFileSync(
        join(tmp, 'src', 'ext_py.py'),
        `def identity(x):\n    return bytes(x) if isinstance(x, (bytes, bytearray, memoryview)) else x\n`,
        'utf8',
      );
      writeFileSync(
        join(tmp, 'specs', 'gen_live.canon'),
        `canon 1.0

area gen_live
  owns glue "src/" implements externs
  binds fn identity for ts = "../src/ext.ts"::identity
  binds fn identity for python = "../src/ext_py.py"::identity

pub extern fn identity<T>(x: T) -> T
  because "Generic live probe target." ["GL-01"]

pub rule use_id(s: String) -> String
  because "Calls generic extern." ["GL-02"] = identity(s)

example "ex_id" because "Verify generic extern live." ["GL-03"] {
  given fn identity<String>("a") = "a"
  expect use_id("a") == "a"
}
`,
        'utf8',
      );
      const okTs = runCli(tmp, ['test', '--target', 'ts', '--json']);
      expect(okTs.stderr).toBe('');
      expect(okTs.status).toBe(0);

      const okPy = runCli(tmp, ['test', '--target', 'python', '--json'], { CANON_PYTHON: PY_BIN });
      expect(okPy.stderr).toBe('');
      expect(okPy.status).toBe(0);

      // Negative control: mutating/aliasing Uint8Array fails E506 in live TS generic probe!
      writeFileSync(
        join(tmp, 'specs', 'gen_live.canon'),
        `canon 1.0

area gen_live
  owns glue "src/" implements externs
  binds fn identity for ts = "../src/bad.ts"::identity

pub extern fn identity<T>(x: T) -> T
  because "Generic live probe target." ["GL-01"]

pub rule use_id(s: String) -> String
  because "Calls generic extern." ["GL-02"] = identity(s)
`,
        'utf8',
      );
      const badTs = runCli(tmp, ['test', '--target', 'ts', '--json']);
      expect(badTs.status).toBe(1);
      expect(badTs.stdout).toContain('E506');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('PR #14: canon test CLI port runner & --port-provider', () => {
  function setupPortWorkspace(dir: string) {
    mkdirSync(join(dir, 'specs'), { recursive: true });
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(
      join(dir, 'src', 'provider.ts'),
      `import type { PaymentPort } from '../gen/payments.ports.canon.ts';\nexport const defaultPayment: PaymentPort = {\n  async charge(_k: string, _a: bigint) { return { ok: true as const, value: "tx-0" }; },\n  async lookup(_id: string) { return { ok: true as const, value: "ok" }; },\n};\n`,
      'utf8',
    );
    writeFileSync(
      join(dir, 'canon.toml'),
      `[project]\nspec_version = "1.0"\nspecs_dir = "specs"\ngen_dir = "gen"\ntargets = ["ts", "python"]\n`,
      'utf8',
    );
    writeFileSync(
      join(dir, 'specs', 'payments.canon'),
      `canon 1.0

area payments
  owns glue "src/" implements port(Payment)

pub enum PaymentErr = declined | timeout

pub port Payment because "External payment gateway capability." ["PT-01"] {
  @idempotent
  op charge(idempotency_key: String(len: 1..64), amount: Int(range: 1..10000)) -> Result<String, PaymentErr>
    because "Charge an amount idempotently." ["PT-02"]
  @read_only
  op lookup(id: String(len: 1..64)) -> Result<String, PaymentErr>
    because "Fetch charge status." ["PT-03"]
}
`,
      'utf8',
    );
  }

  test('runs all 6 fake schedules + active-tx E822 trap in TS and Python with explicit simulated label', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'canon-port-cli-'));
    try {
      setupPortWorkspace(tmp);
      const human = runCli(tmp, ['test', '--target', 'ts']);
      expect(human.stderr).toBe('');
      expect(human.status).toBe(0);
      expect(human.stdout).toContain('port_fake_schedule (simulated)');

      const tsJson = runCli(tmp, ['test', '--target', 'ts', '--json']);
      expect(tsJson.stderr).toBe('');
      expect(tsJson.status).toBe(0);
      const tsData = JSON.parse(tsJson.stdout);
      expect(tsData.diagnostics).toEqual([]);
      expect(tsData.portResults.length).toBe(2);
      for (const r of tsData.portResults) {
        expect(r.evidence).toBe('port_fake_schedule');
        expect(r.simulated).toBe(true);
        expect(r.txTrapPassed).toBe(true);
        expect(r.guardChecksPassed).toBe(true);
        expect(r.schedulesPassed).toEqual([
          'success',
          'domain_error',
          'transient_failure',
          'lost_ack_after_commit',
          'duplicate_delivery',
          'reordered_completion',
        ]);
      }

      const pyJson = runCli(tmp, ['test', '--target', 'python', '--json'], { CANON_PYTHON: PY_BIN });
      expect(pyJson.stderr).toBe('');
      expect(pyJson.status).toBe(0);
      const pyData = JSON.parse(pyJson.stdout);
      expect(pyData.diagnostics).toEqual([]);
      expect(pyData.portResults.length).toBe(2);
      for (const r of pyData.portResults) {
        expect(r.target).toBe('python');
        expect(r.evidence).toBe('port_fake_schedule');
        expect(r.simulated).toBe(true);
        expect(r.txTrapPassed).toBe(true);
        expect(r.guardChecksPassed).toBe(true);
        expect(r.schedulesPassed).toContain('reordered_completion');
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('supports --port-provider live verification and fails E506 on malformed live provider', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'canon-port-live-'));
    try {
      setupPortWorkspace(tmp);
      const goodProv = join(tmp, 'src', 'good_pay.ts');
      writeFileSync(
        goodProv,
        `export const paymentProvider = {\n  async charge(_k: string, _a: bigint) { return { ok: true as const, value: "tx-1" }; },\n  async lookup(_id: string) { return { ok: true as const, value: "settled" }; },\n};\n`,
        'utf8',
      );
      const okRes = runCli(tmp, ['test', '--target', 'ts', '--json', '--port-provider', `Payment=${goodProv}::paymentProvider`]);
      expect(okRes.stderr).toBe('');
      expect(okRes.status).toBe(0);
      const okData = JSON.parse(okRes.stdout);
      expect(
        okData.portResults.every((r: { evidence: string; simulated: boolean }) => r.evidence === 'live_port_provider' && !r.simulated),
      ).toBe(true);

      const badProv = join(tmp, 'src', 'bad_pay.ts');
      writeFileSync(
        badProv,
        `export const paymentProvider = {\n  async charge(_k: string, _a: bigint) { return { ok: "not-a-bool" }; },\n  async lookup(_id: string) { return { ok: true as const, value: "settled" }; },\n};\n`,
        'utf8',
      );
      const badRes = runCli(tmp, ['test', '--target', 'ts', '--json', '--port-provider', `Payment=${badProv}::paymentProvider`]);
      expect(badRes.status).toBe(1);
      expect(badRes.stdout).toContain('E506');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('zero overhead / unchanged JSON array output for areas with zero port declarations', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'canon-no-port-'));
    try {
      mkdirSync(join(tmp, 'specs'), { recursive: true });
      writeFileSync(
        join(tmp, 'canon.toml'),
        `[project]\nspec_version = "1.0"\nspecs_dir = "specs"\ngen_dir = "gen"\ntargets = ["ts"]\n`,
        'utf8',
      );
      writeFileSync(
        join(tmp, 'specs', 'pure_area.canon'),
        `canon 1.0\narea pure_area\npub rule double(x: Int) -> Int\n  because "Doubles an int." ["P-01"] = x * 2\nexample "e1" because "Checks double." ["P-02"] { expect double(3) == 6 }\n`,
        'utf8',
      );
      const res = runCli(tmp, ['test', '--target', 'ts', '--json']);
      expect(res.status).toBe(0);
      expect(JSON.parse(res.stdout)).toEqual({ ok: true, diagnostics: [] });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('audit regressions: !validFound fails E506, constant payload skips conflict honestly, Rust Map<T, String> adds Ord', () => {
    // Finding #4: Rust generic Map<T, String> gets Clone + Ord and compiles cleanly with rustc --edition 2024.
    const mapSpec = `
canon 1.0

area map_ext
  owns glue "src/ext/" implements externs

pub extern fn pick<T>(items: Map<T, String>) -> Map<T, String>
  because "Polymorphic map key helper." ["GM-01"]
`;
    const mapProg = checkSpec(mapSpec, 'map_ext.canon');
    const mapArea = mapProg.areas.get('map_ext')!;
    const mapPlans = [...ensureAreaExternPlans(mapArea, mapProg).values()];
    const mapRs = emitRustExternsModule('map_ext', mapPlans, [], { area: mapArea, program: mapProg });
    expect(mapRs).toContain(
      'fn pick<T: Clone + Ord>(&self, items: std::collections::BTreeMap<T, String>) -> std::collections::BTreeMap<T, String>;',
    );
    expect(mapRs).toContain(
      'pub fn pick<T: Clone + Ord>(&self, items: std::collections::BTreeMap<T, String>) -> Result<std::collections::BTreeMap<T, String>, CanonExternContractError>',
    );
    const rustc = spawnSync('rustc', ['--version'], { encoding: 'utf8' });
    if (rustc.status === 0) {
      const rtmp = mkdtempSync(join(tmpdir(), 'canon-map-rs-'));
      try {
        const rsPath = join(rtmp, 'lib.rs');
        writeFileSync(rsPath, mapRs, 'utf8');
        const c = spawnSync('rustc', ['--edition', '2024', '--crate-type', 'lib', rsPath, '-o', join(rtmp, 'libmap.rlib')], {
          encoding: 'utf8',
        });
        expect(c.stderr).toBe('');
        expect(c.status).toBe(0);
      } finally {
        rmSync(rtmp, { recursive: true, force: true });
      }
    }

    // Finding #1: Unsynthesizable ok payload (!validFound) MUST fail E506 (never report ok: true with empty schedules).
    const unsynthTmp = mkdtempSync(join(tmpdir(), 'canon-port-unsynth-'));
    try {
      mkdirSync(join(unsynthTmp, 'specs'), { recursive: true });
      mkdirSync(join(unsynthTmp, 'src'), { recursive: true });
      writeFileSync(
        join(unsynthTmp, 'src', 'provider.ts'),
        `import type { StrictPort } from '../gen/strict.ports.canon.ts';\nexport const p: StrictPort = { async ping(_k: string, _a: bigint) { return { ok: true as const, value: "exact-token" }; } };\n`,
        'utf8',
      );
      writeFileSync(
        join(unsynthTmp, 'canon.toml'),
        `[project]\nspec_version = "1.0"\nspecs_dir = "specs"\ngen_dir = "gen"\ntargets = ["ts", "python"]\n`,
        'utf8',
      );
      writeFileSync(
        join(unsynthTmp, 'specs', 'strict.canon'),
        `canon 1.0

area strict
  owns glue "src/" implements port(Strict)

pub enum Err = failed

pub port Strict because "Requires exact ok payload." ["ST-01"] {
  @idempotent
  op ping(idempotency_key: String(len: 1..16), amount: Int(range: 1..1)) -> Result<String, Err>
    requires amount > 100
    because "Precondition cannot be satisfied by generic sample inputs." ["ST-02"]
}
`,
        'utf8',
      );
      const tsFail = runCli(unsynthTmp, ['test', '--target', 'ts', '--json']);
      expect(tsFail.status).toBe(1);
      const tsParsed = JSON.parse(tsFail.stdout);
      expect(
        tsParsed.diagnostics.some(
          (d: { code: string; message: string }) => d.code === 'E506' && d.message.includes('Incomplete port verification'),
        ),
      ).toBe(true);
      expect(tsParsed.portResults[0].ok).toBe(false);
      expect(tsParsed.portResults[0].guardChecksPassed).toBe(false);

      const pyFail = runCli(unsynthTmp, ['test', '--target', 'python', '--json'], { CANON_PYTHON: PY_BIN });
      expect(pyFail.status).toBe(1);
      const pyParsed = JSON.parse(pyFail.stdout);
      expect(
        pyParsed.diagnostics.some(
          (d: { code: string; message: string }) => d.code === 'E506' && d.message.includes('Incomplete port verification'),
        ),
      ).toBe(true);
      expect(pyParsed.portResults[0].ok).toBe(false);
      expect(pyParsed.portResults[0].guardChecksPassed).toBe(false);
    } finally {
      rmSync(unsynthTmp, { recursive: true, force: true });
    }

    // Finding #3: Constant non-key payload (amount: Int(range: 1..1)) skips conflict assertion honestly instead of failing replay.
    const constTmp = mkdtempSync(join(tmpdir(), 'canon-port-const-'));
    try {
      mkdirSync(join(constTmp, 'specs'), { recursive: true });
      mkdirSync(join(constTmp, 'src'), { recursive: true });
      writeFileSync(
        join(constTmp, 'src', 'provider.ts'),
        `import type { FixedPort } from '../gen/fixed.ports.canon.ts';\nexport const p: FixedPort = { async unit_charge(_k: string, _a: bigint) { return { ok: true as const, value: "ok" }; } };\n`,
        'utf8',
      );
      writeFileSync(
        join(constTmp, 'canon.toml'),
        `[project]\nspec_version = "1.0"\nspecs_dir = "specs"\ngen_dir = "gen"\ntargets = ["ts", "python"]\n`,
        'utf8',
      );
      writeFileSync(
        join(constTmp, 'specs', 'fixed.canon'),
        `canon 1.0

area fixed
  owns glue "src/" implements port(Fixed)

pub enum Err = failed

pub port Fixed because "Single-value payload range." ["FX-01"] {
  @idempotent
  op unit_charge(idempotency_key: String(len: 1..16), amount: Int(range: 1..1)) -> Result<String, Err>
    because "Payload cannot vary across samples." ["FX-02"]
}
`,
        'utf8',
      );
      const tsConst = runCli(constTmp, ['test', '--target', 'ts', '--json']);
      expect(tsConst.status).toBe(0);
      const tsConstData = JSON.parse(tsConst.stdout);
      expect(tsConstData.portResults[0].notes).toContain('conflict check untested (no distinct payload sample)');

      const pyConst = runCli(constTmp, ['test', '--target', 'python', '--json'], { CANON_PYTHON: PY_BIN });
      expect(pyConst.status).toBe(0);
      const pyConstData = JSON.parse(pyConst.stdout);
      expect(pyConstData.portResults[0].notes).toContain('conflict check untested (no distinct payload sample)');
    } finally {
      rmSync(constTmp, { recursive: true, force: true });
    }
  });
});
