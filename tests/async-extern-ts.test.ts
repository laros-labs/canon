import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkProgram, format, parse, type CheckedFileInput, type Diagnostic, type SourceFileInput } from '../src/core/index.ts';
import { DEFAULT_CODEC_CONFIG } from '../src/core/config-codec.ts';
import { ensureAreaExternPlans } from '../src/core/checker/extern-check.ts';
import { ensureAreaPortPlans } from '../src/core/checker/port-check.ts';
import { emitTsExternsModule } from '../src/targets/ts/codegen/glue-externs.ts';
import { emitTsPortsModule } from '../src/targets/ts/codegen/glue-ports.ts';
import { runLiveExternProbes, type LiveExternEntry } from '../src/targets/ts/extern-live-runner.ts';

function parseAndCheck(files: readonly SourceFileInput[]) {
  const checked: CheckedFileInput[] = [];
  const diags: Diagnostic[] = [];
  for (const f of files) {
    const p = parse(f.content, f.path);
    diags.push(...p.diagnostics);
    if (p.ast !== null) checked.push({ file: f.path, ast: p.ast });
  }
  const res = checkProgram(checked);
  diags.push(...res.diagnostics);
  return { program: res.program, diagnostics: diags };
}

function runTscStrict(dir: string, files: readonly string[]): { status: number; output: string } {
  const tscBin = join(process.cwd(), 'node_modules', '.bin', 'tsc');
  const res = spawnSync(
    tscBin,
    [
      '--noEmit',
      '--strict',
      '--noUnusedLocals',
      '--target',
      'ES2022',
      '--module',
      'ESNext',
      '--moduleResolution',
      'bundler',
      '--allowImportingTsExtensions',
      ...files,
    ],
    { cwd: dir, encoding: 'utf8' },
  );
  return { status: res.status ?? 1, output: `${res.stdout ?? ''}${res.stderr ?? ''}` };
}

async function runBunModule(dir: string, scriptPath: string): Promise<{ status: number; stdout: string; stderr: string }> {
  const res = spawnSync(process.execPath, [scriptPath], { cwd: dir, encoding: 'utf8' });
  return { status: res.status ?? 1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

describe('async extern fn parser & formatter', () => {
  test('round-trips [pub] async extern fn with contracts', () => {
    const src = [
      'canon 1.0',
      '',
      'area async_fmt',
      '',
      'pub async extern fn fetch_score(id: Int) -> Int',
      '  requires id > 0',
      '  ensures r => r >= 0',
      '  because "Async scoring service."',
      '',
      'async extern fn hash_blob(raw: Bytes) -> Bytes',
      '  because "Async hashing."',
      '',
    ].join('\n');
    const p1 = parse(src, 'async_fmt.canon');
    expect(p1.diagnostics).toEqual([]);
    expect(p1.ast).not.toBeNull();
    const formatted = format(p1.ast!);
    expect(formatted).toContain('pub async extern fn fetch_score(id: Int) -> Int');
    expect(formatted).toContain('async extern fn hash_blob(raw: Bytes) -> Bytes');
    const p2 = parse(formatted, 'async_fmt.canon');
    expect(p2.diagnostics).toEqual([]);
    expect(format(p2.ast!)).toBe(formatted);
  });
});

describe('async extern fn checker effect coloring', () => {
  test('allowed in action, query, check, effect, and example (given fn)', () => {
    const src = `canon 1.0

area async_ok

entity Counter {
  var val: Int
}

pub async extern fn remote_double(x: Int) -> Int
  because "Async math service."

pub query doubled(x: Int) -> Int
  because "Reads remote doubled value."
{
  return remote_double(x)
}

check positive_double(x: Int) ! String
  because "Checks remote double is non-negative."
{
  refuse when remote_double(x) < 0 => "negative"
}

effect notify_double(c: Counter)
  because "Stores remote double on entity."
{
  c.val := remote_double(c.val)
}

pub action store_double(x: Int) -> Int ! String
  because "Calls remote double in action."
{
  check positive_double(x)
  let y = remote_double(x)
  return y
}

example "ex_async_given" because "Stubs async extern fn in example." {
  given fn remote_double(3) = 6
  expect doubled(3) == 6
}
`;
    const { diagnostics } = parseAndCheck([{ path: 'async_ok.canon', content: src }]);
    const errors = diagnostics.filter(d => d.severity === 'error');
    expect(errors).toEqual([]);
  });

  test('rejected with E231 in const and E824 in rule, grid, view, invariant, and extern contracts (direct and transitive)', () => {
    const src = `canon 1.0

area async_bad

entity Item {
  val: Int
}

pub async extern fn async_inc(x: Int) -> Int
  because "Async helper."

rule helper_calling_async(x: Int) -> Int
  because "Transitive async caller."
  = async_inc(x)

pub const BAD_CONST: Int = async_inc(1)

rule bad_rule_direct(x: Int) -> Int
  because "Direct async in rule."
  = async_inc(x)

rule bad_rule_transitive(x: Int) -> Int
  because "Transitive async in rule."
  = helper_calling_async(x)

grid bad_grid(flag: Bool) -> Int
  because "Async in grid."
{
  | flag  | => out          |
  | true  | => async_inc(1) |
  | false | => 0            |
}

view BadView of Item
  because "Async in view."
{
  keep val
  compute inc_val: Int = async_inc(val)
}

invariant bad_inv
  because "Async in invariant."
{
  all(i in instances(Item): async_inc(i.val) >= 0)
}

pub extern fn sync_bad_req(x: Int) -> Int
  requires async_inc(x) > 0
  because "Direct async in requires."

pub extern fn sync_bad_ens(x: Int) -> Int
  ensures r => helper_calling_async(r) > 0
  because "Transitive async in ensures."
`;
    const { diagnostics } = parseAndCheck([{ path: 'async_bad.canon', content: src }]);
    expect(diagnostics.filter(d => d.code === 'E101' || d.code === 'E104' || d.code === 'E106' || d.code === 'E108')).toEqual([]);

    // const -> E231
    expect(diagnostics.some(d => d.code === 'E231' && d.message.includes('async_inc'))).toBe(true);

    // rule (direct + transitive), grid, view, invariant, extern requires/ensures -> E824
    const e824Lines = new Set(diagnostics.filter(d => d.code === 'E824').map(d => d.span.start.line));
    // helper_calling_async (13), bad_rule_direct (19), bad_rule_transitive (23), bad_grid (27), BadView (35), bad_inv (42), sync_bad_req (46), sync_bad_ens (50)
    expect(e824Lines.size).toBeGreaterThanOrEqual(7);
    expect(diagnostics.filter(d => d.code === 'E824').every(d => d.message.includes('async_inc'))).toBe(true);
    expect(diagnostics.some(d => d.code === 'E824' && d.message.toLowerCase().includes('rule'))).toBe(true);
    expect(diagnostics.some(d => d.code === 'E824' && d.message.toLowerCase().includes('view'))).toBe(true);
    expect(diagnostics.some(d => d.code === 'E824' && d.message.toLowerCase().includes('invariant'))).toBe(true);
    expect(diagnostics.some(d => d.code === 'E824' && d.message.toLowerCase().includes('contract'))).toBe(true);
  });
});

describe('TS codegen: raw/closure shadowing & async extern fn wrapper', () => {
  test('parameter named raw on extern fn and port op compiles under tsc --strict --noUnusedLocals and executes without shadowing', async () => {
    const src = `canon 1.0

area shadow_check

pub extern fn echo_raw(raw: Int) -> Int
  requires raw >= 0
  ensures r => r == raw
  because "Test raw param shadowing in extern wrapper."

pub async extern fn async_echo_raw(raw: Bytes) -> Bytes
  because "Test raw param shadowing in async extern wrapper."

pub port RawPort because "Test port shadowing." {
  op send(raw: Int, options: String, log: String, queue: Int, handler: Bool) -> Result<Int, String>
    requires raw >= 0
    because "Test shadowing in guard and fake port wrappers."
}
`;
    const { program, diagnostics } = parseAndCheck([{ path: 'shadow_check.canon', content: src }]);
    expect(diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const area = program.areas.get('shadow_check')!;
    const plans = [...ensureAreaExternPlans(area, program).values()];
    const portPlans = [...ensureAreaPortPlans(area, program).values()];
    const codec = { ...DEFAULT_CODEC_CONFIG, int: 'bigint' as const, bytes_encoding: 'raw' as const };

    const extTs = emitTsExternsModule('shadow_check', plans, [], { area, program, codec });
    const portTs = emitTsPortsModule('shadow_check', portPlans, { area, program, codec });

    // Verify _canonRaw / _canonOptions / _canonRunStep prefixes are emitted
    expect(extTs).toContain('createGuardedShadowCheckExterns(_canonRaw: ShadowCheckExterns)');
    expect(extTs).toContain('const _canonWrapped: ShadowCheckExterns = {');
    expect(portTs).toContain('guardRawPort(_canonRaw: RawPort');
    expect(portTs).toContain('createFakeRawPort(_canonOptions:');
    expect(portTs).toContain('_canonRunStep(');

    const dir = mkdtempSync(join(tmpdir(), 'canon-async-shadow-'));
    try {
      const extPath = join(dir, 'shadow_check.externs.canon.ts');
      const portPath = join(dir, 'shadow_check.ports.canon.ts');
      const runPath = join(dir, 'run.ts');
      writeFileSync(extPath, extTs, 'utf8');
      writeFileSync(portPath, portTs, 'utf8');
      writeFileSync(
        runPath,
        `import { createGuardedShadowCheckExterns } from './shadow_check.externs.canon.ts';
import { guardRawPort, createFakeRawPort } from './shadow_check.ports.canon.ts';

const gExt = createGuardedShadowCheckExterns({
  echoRaw: (raw) => raw,
  asyncEchoRaw: async (raw) => raw,
});
if (gExt.echoRaw(42n) !== 42n) throw new Error('sync echoRaw failed');
const out = await gExt.asyncEchoRaw(new Uint8Array([1, 2, 3]));
if (out.join(',') !== '1,2,3') throw new Error('async echoRaw failed');

const gPort = guardRawPort({
  send: async (raw) => ({ ok: true, value: raw + 1n }),
});
const pRes = await gPort.send(10n, 'opt', 'lg', 1n, true);
if (!pRes.ok || pRes.value !== 11n) throw new Error('guardRawPort failed');

const fake = createFakeRawPort({
  handler: { send: async (raw) => ({ ok: true, value: raw + 2n }) },
});
const fRes = await fake.port.send(20n, 'opt', 'lg', 2n, false);
if (!fRes.ok || fRes.value !== 22n) throw new Error('createFakeRawPort failed');
console.log('SHADOW_OK');
`,
        'utf8',
      );

      const tc = runTscStrict(dir, [extPath, portPath, runPath]);
      expect(tc.output).toBe('');
      expect(tc.status).toBe(0);

      const exec = await runBunModule(dir, runPath);
      expect(exec.stderr).toBe('');
      expect(exec.status).toBe(0);
      expect(exec.stdout.trim()).toBe('SHADOW_OK');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('async extern fn guarded wrapper enforces requires, await, ensures, Bytes defensive copy, and Result shape', async () => {
    const src = `canon 1.0

area async_guard

pub async extern fn double_pos(n: Int) -> Int
  requires n > 0
  ensures r => r == n * 2
  because "Async doubling."

pub async extern fn copy_bytes(data: Bytes) -> Bytes
  because "Async Bytes roundtrip."

pub async extern fn checked_op(n: Int) -> Result<Int, String>
  because "Async Result op."
`;
    const { program, diagnostics } = parseAndCheck([{ path: 'async_guard.canon', content: src }]);
    expect(diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const area = program.areas.get('async_guard')!;
    const plans = [...ensureAreaExternPlans(area, program).values()];
    const codec = { ...DEFAULT_CODEC_CONFIG, int: 'bigint' as const, bytes_encoding: 'raw' as const };
    const extTs = emitTsExternsModule('async_guard', plans, [], { area, program, codec });

    expect(extTs).toContain('readonly doublePos: (n: bigint) => Promise<bigint>;');
    expect(extTs).toContain('async doublePos(n: bigint) {');
    expect(extTs).toContain('const _res = await _canonRaw.doublePos(');

    const dir = mkdtempSync(join(tmpdir(), 'canon-async-guard-'));
    try {
      const extPath = join(dir, 'async_guard.externs.canon.ts');
      const runPath = join(dir, 'run.ts');
      writeFileSync(extPath, extTs, 'utf8');
      writeFileSync(
        runPath,
        `import { createGuardedAsyncGuardExterns, CanonExternContractError } from './async_guard.externs.canon.ts';

async function expectContractError(label: string, fn: () => Promise<unknown>) {
  let caught = false;
  try { await fn(); } catch (e) { caught = e instanceof CanonExternContractError; }
  if (!caught) throw new Error('Expected CanonExternContractError for ' + label);
}

let savedInputRef: Uint8Array | undefined;
const leakedOutputBuf = new Uint8Array([9, 8, 7]);
const g = createGuardedAsyncGuardExterns({
  doublePos: async (n) => {
    await Promise.resolve();
    return n === 5n ? 99n : n * 2n;
  },
  copyBytes: async (data) => {
    savedInputRef = data;
    await Promise.resolve();
    return leakedOutputBuf;
  },
  checkedOp: async (n) => {
    await Promise.resolve();
    if (n === 0n) return { bogus: true } as unknown as { ok: true; value: bigint };
    return { ok: true, value: n };
  },
});

// 1. Happy await path
if ((await g.doublePos(3n)) !== 6n) throw new Error('doublePos happy failed');

// 2. requires rejection
await expectContractError('requires', () => g.doublePos(0n));

// 3. ensures rejection after await
await expectContractError('ensures', () => g.doublePos(5n));

// 4. Bytes defensive copy across await (both input and output)
const callerBuf = new Uint8Array([1, 2, 3]);
const outBuf = await g.copyBytes(callerBuf);
callerBuf[0] = 255;
if (savedInputRef?.[0] !== 1) throw new Error('input Bytes was not defensively copied before await');
outBuf[0] = 111;
if (leakedOutputBuf[0] !== 9) throw new Error('output Bytes was not defensively copied after await');

// 5. Result shape check after await
const okRes = await g.checkedOp(7n);
if (!okRes.ok || okRes.value !== 7n) throw new Error('checkedOp ok failed');
await expectContractError('result shape', () => g.checkedOp(0n));

console.log('GUARD_OK');
`,
        'utf8',
      );

      const tc = runTscStrict(dir, [extPath, runPath]);
      expect(tc.output).toBe('');
      expect(tc.status).toBe(0);

      const exec = await runBunModule(dir, runPath);
      expect(exec.stderr).toBe('');
      expect(exec.status).toBe(0);
      expect(exec.stdout.trim()).toBe('GUARD_OK');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('runLiveExternProbes async support', () => {
  test('passes on valid async extern, fails E506 on non-deterministic async extern, fails E506 on sync extern returning Promise', async () => {
    const src = `canon 1.0

area probe_area

pub async extern fn async_det(x: Int) -> Int
  because "Deterministic async."

pub async extern fn async_nondet(x: Int) -> Int
  because "Non-deterministic async."

pub extern fn sync_returns_promise(x: Int) -> Int
  because "Sync extern violating contract at runtime."
`;
    const { program, diagnostics: checkDiags } = parseAndCheck([{ path: 'probe_area.canon', content: src }]);
    expect(checkDiags.filter(d => d.severity === 'error')).toEqual([]);
    const area = program.areas.get('probe_area')!;
    const plans = ensureAreaExternPlans(area, program);

    const makeEntry = (fnName: string, fn: (...args: unknown[]) => unknown): LiveExternEntry => {
      const plan = plans.get(fnName)!;
      return {
        key: `probe_area::${fnName}`,
        fnName,
        fn,
        ownerArea: area,
        codecOpts: { ...DEFAULT_CODEC_CONFIG, int: 'bigint' },
        paramTypes: plan.params.map(p => p.type),
        returnType: plan.returnType,
        plan,
        normalizeReturn: v => v,
      };
    };

    // 1. Valid deterministic async extern
    {
      const diags: Diagnostic[] = [];
      let runs = 0;
      const loadedMap = new Map<string, LiveExternEntry>([
        ['probe_area::async_det', makeEntry('async_det', async x => (x as bigint) + 1n)],
      ]);
      await runLiveExternProbes({ area, program, loadedMap, diagnostics: diags, addTestRun: () => runs++ });
      expect(diags).toEqual([]);
      expect(runs).toBeGreaterThan(0);
    }

    // 2. Non-deterministic async extern -> E506
    {
      const diags: Diagnostic[] = [];
      let counter = 0n;
      const loadedMap = new Map<string, LiveExternEntry>([
        [
          'probe_area::async_nondet',
          makeEntry('async_nondet', async x => {
            await Promise.resolve();
            counter += 1n;
            return (x as bigint) + counter;
          }),
        ],
      ]);
      await runLiveExternProbes({ area, program, loadedMap, diagnostics: diags, addTestRun: () => {} });
      expect(diags.length).toBeGreaterThan(0);
      expect(diags[0]!.code).toBe('E506');
    }

    // 3. Sync extern returning a Promise -> E506
    {
      const diags: Diagnostic[] = [];
      const loadedMap = new Map<string, LiveExternEntry>([
        ['probe_area::sync_returns_promise', makeEntry('sync_returns_promise', async x => (x as bigint) + 1n)],
      ]);
      await runLiveExternProbes({ area, program, loadedMap, diagnostics: diags, addTestRun: () => {} });
      expect(diags.length).toBeGreaterThan(0);
      expect(diags[0]!.code).toBe('E506');
      expect(diags[0]!.message).toContain('Promise/thenable');
    }
  });
});
