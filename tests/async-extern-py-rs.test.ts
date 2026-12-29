import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkProgram, parse, type CheckedFileInput } from '../src/core/index.ts';
import { buildAreaExternPlans } from '../src/core/checker/extern-check.ts';
import { ensureAreaPortPlans } from '../src/core/checker/port-check.ts';
import { emitPythonExternsModule } from '../src/targets/python/codegen/glue-externs.ts';
import { emitPythonPortsModule } from '../src/targets/python/codegen/glue-ports.ts';
import { emitRustExternsModule } from '../src/targets/rust/codegen/glue-externs.ts';
import { emitRustPortsModule } from '../src/targets/rust/codegen/glue-ports.ts';
import { PY_RUNNER_EXTERNS_SCRIPT } from '../src/targets/python/py-runner-externs.ts';

function compileArea(src: string) {
  const file = 'async_io.canon';
  const parsed = parse(src, file);
  expect(parsed.diagnostics).toEqual([]);
  expect(parsed.ast).not.toBeNull();
  const checked: CheckedFileInput[] = [{ file, ast: parsed.ast! }];
  const res = checkProgram(checked);
  const errors = res.diagnostics.filter(d => d.severity === 'error');
  expect(errors).toEqual([]);
  const area = res.program.areas.get('async_io');
  expect(area).toBeDefined();
  return { program: res.program, area: area! };
}

const ASYNC_EXTERN_SPEC = [
  'canon 1.0',
  '',
  'area async_io',
  '',
  'pub extern fn add_one(n: Int) -> Int',
  '  requires n >= 0',
  '  ensures result == n + 1',
  '  because "Sync pure helper contract."',
  '',
  'pub async extern fn fetch_payload(raw: Bytes, min_len: Int) -> Bytes',
  '  requires min_len > 0',
  '  ensures len(result) >= min_len',
  '  because "Async I/O fetch with raw param and bytes copy."',
  '',
  'pub async extern fn echo_item<T>(raw: T) -> T',
  '  because "Generic async extern requires + Send on type param."',
  '',
].join('\n');

const SHADOW_PORT_SPEC = [
  'canon 1.0',
  '',
  'area async_io',
  '',
  'pub port Scheduler because "Ensure parameter names do not shadow generated locals." {',
  '  op tick(raw: Int, prev_frame: Int, cached: Int) -> Result<Int, String>',
  '    because "Check non-shadowing of generated locals."',
  '}',
  '',
].join('\n');

describe('Wave B: Python & Rust Edition 2024 async extern fn and shadowing', () => {
  test('Python async externs: Protocol, guarded await, requires/ensures, Bytes copy, raw param', () => {
    const { program, area } = compileArea(ASYNC_EXTERN_SPEC);
    const plans = [...buildAreaExternPlans(area, program, []).values()];
    const pyCode = emitPythonExternsModule('async_io', plans, [], { area, program });

    expect(pyCode).toContain('def add_one(self, n: int) -> int: ...');
    expect(pyCode).toContain('async def fetch_payload(self, raw: bytes, min_len: int) -> bytes: ...');
    expect(pyCode).toContain('async def echo_item[T](self, raw: T) -> T: ...');
    expect(pyCode).toContain('_res = self._raw.add_one(');
    expect(pyCode).toContain('_res = await self._raw.fetch_payload(');
    expect(pyCode).toContain('_res = await self._raw.echo_item(');

    const dir = mkdtempSync(join(tmpdir(), 'canon-async-py-'));
    try {
      writeFileSync(join(dir, 'async_io_externs_canon.py'), pyCode, 'utf8');
      const driver = [
        'import asyncio',
        'from async_io_externs_canon import CanonExternContractError, create_guarded_async_io_externs',
        '',
        'class Impl:',
        '    def __init__(self):',
        '        self.last_buf = None',
        '    def add_one(self, n: int) -> int:',
        '        return n + 1',
        '    async def fetch_payload(self, raw: bytes, min_len: int) -> bytes:',
        '        await asyncio.sleep(0)',
        '        self.last_buf = raw',
        '        if min_len == 99:',
        '            return b"x"',
        '        return raw',
        '    async def echo_item(self, raw):',
        '        await asyncio.sleep(0)',
        '        return raw',
        '',
        'async def main():',
        '    impl = Impl()',
        '    g = create_guarded_async_io_externs(impl)',
        '    assert g.add_one(4) == 5',
        '    try:',
        '        g.add_one(-1)',
        '        raise AssertionError("expected requires failure on add_one")',
        '    except CanonExternContractError as e:',
        '        assert e.code == "E506"',
        '    src = bytearray(b"hello")',
        '    out = await g.fetch_payload(src, 3)',
        '    assert out == b"hello" and isinstance(out, bytes)',
        '    src[0] = ord("X")',
        '    assert out == b"hello" and impl.last_buf == b"hello"',
        '    try:',
        '        await g.fetch_payload(b"hello", 0)',
        '        raise AssertionError("expected requires failure")',
        '    except CanonExternContractError as e:',
        '        assert e.code == "E506"',
        '    try:',
        '        await g.fetch_payload(b"hello", 99)',
        '        raise AssertionError("expected ensures failure")',
        '    except CanonExternContractError as e:',
        '        assert e.code == "E506"',
        '    assert await g.echo_item("ok") == "ok"',
        '    print("PY_ASYNC_OK")',
        '',
        'asyncio.run(main())',
      ].join('\n');
      writeFileSync(join(dir, 'driver.py'), driver, 'utf8');
      const stdout = execFileSync('python3', [join(dir, 'driver.py')], { encoding: 'utf8' }).trim();
      expect(stdout).toBe('PY_ASYNC_OK');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Rust Edition 2024 async externs: RPITIT + Send, canon_block_on, requires/ensures, Bytes copy, raw param', () => {
    const { program, area } = compileArea(ASYNC_EXTERN_SPEC);
    const plans = [...buildAreaExternPlans(area, program, []).values()];
    const rsCode = emitRustExternsModule('async_io', plans, [], { area, program });

    expect(rsCode).toContain('pub fn canon_block_on<F: core::future::Future>(fut: F) -> F::Output');
    expect(rsCode).toContain('fn add_one(&self, n: i64) -> i64;');
    expect(rsCode).toContain('fn fetch_payload(&self, raw: Vec<u8>, min_len: i64) -> impl core::future::Future<Output = Vec<u8>> + Send;');
    expect(rsCode).toContain('fn echo_item<T: Clone + Send>(&self, raw: T) -> impl core::future::Future<Output = T> + Send;');
    expect(rsCode).toContain('pub async fn fetch_payload(');
    expect(rsCode).toContain('pub async fn echo_item<T: Clone + Send>(');

    const dir = mkdtempSync(join(tmpdir(), 'canon-async-rs-'));
    try {
      const mainRs = [
        rsCode,
        '',
        'struct Impl;',
        'impl AsyncIoExterns for Impl {',
        '    fn add_one(&self, n: i64) -> i64 { n + 1 }',
        '    async fn fetch_payload(&self, raw: Vec<u8>, min_len: i64) -> Vec<u8> {',
        '        if min_len == 99 { return vec![1u8]; }',
        '        raw',
        '    }',
        '    async fn echo_item<T: Clone + Send>(&self, raw: T) -> T { raw }',
        '}',
        '',
        'fn main() {',
        '    let g = GuardedAsyncIoExterns::new(Impl);',
        '    assert_eq!(g.add_one(4).unwrap(), 5);',
        '    assert_eq!(g.add_one(-1).unwrap_err().code, "E506");',
        '    let input = b"hello".to_vec();',
        '    let out = canon_block_on(g.fetch_payload(input.clone(), 3)).unwrap();',
        '    assert_eq!(out, b"hello".to_vec());',
        '    assert_eq!(canon_block_on(g.fetch_payload(input.clone(), 0)).unwrap_err().code, "E506");',
        '    assert_eq!(canon_block_on(g.fetch_payload(input, 99)).unwrap_err().code, "E506");',
        '    assert_eq!(canon_block_on(g.echo_item("ok".to_string())).unwrap(), "ok".to_string());',
        '    println!("RS_ASYNC_OK");',
        '}',
      ].join('\n');
      const rsPath = join(dir, 'main.rs');
      const binPath = join(dir, 'main_bin');
      writeFileSync(rsPath, mainRs, 'utf8');
      execFileSync('rustc', ['--edition', '2024', '-o', binPath, rsPath], { encoding: 'utf8' });
      const stdout = execFileSync(binPath, [], { encoding: 'utf8' }).trim();
      expect(stdout).toBe('RS_ASYNC_OK');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Port codegen parameter shadowing audit (step, raw, prev_frame, cached) in Python & Rust', () => {
    const { program, area } = compileArea(SHADOW_PORT_SPEC);
    const portPlans = [...ensureAreaPortPlans(area, program).values()];
    const pyPorts = emitPythonPortsModule('async_io', portPlans, { area, program });
    const rsPorts = emitRustPortsModule('async_io', portPlans, { area, program });

    expect(pyPorts).toContain('async def tick(self, raw: int, prev_frame: int, cached: int)');
    expect(rsPorts).toContain('let _canon_step = self.queue.pop_front()');
    expect(rsPorts).not.toContain('let step = self.queue.pop_front()');

    const dir = mkdtempSync(join(tmpdir(), 'canon-port-shadow-'));
    try {
      const rsPath = join(dir, 'port_main.rs');
      const binPath = join(dir, 'port_bin');
      writeFileSync(
        rsPath,
        [
          rsPorts,
          'struct H;',
          'impl SchedulerPort for H {',
          '    fn tick(&mut self, raw: i64, prev_frame: i64, cached: i64) -> Result<i64, String> {',
          '        Ok(raw + prev_frame + cached)',
          '    }',
          '}',
          'fn main() {',
          '    let mut fake = FakeSchedulerPort::new(H, vec![]);',
          '    assert_eq!(fake.tick(2, 3, 4).unwrap().unwrap(), 9);',
          '    let mut guarded = GuardedSchedulerPort::new(H);',
          '    assert_eq!(guarded.tick(2, 3, 4).unwrap().unwrap(), 9);',
          '    println!("RS_PORT_SHADOW_OK");',
          '}',
        ].join('\n'),
        'utf8',
      );
      execFileSync('rustc', ['--edition', '2024', '-D', 'warnings', '-o', binPath, rsPath], { encoding: 'utf8' });
      expect(execFileSync(binPath, [], { encoding: 'utf8' }).trim()).toBe('RS_PORT_SHADOW_OK');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Python live extern runner: async pass, sync-returning-coroutine E506, already-running loop', () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-py-runner-ext-'));
    try {
      const driver = [
        'import asyncio',
        'import warnings',
        'warnings.simplefilter("error", RuntimeWarning)',
        'def _diag(code, f, span, msg, area): return {"code": code, "msg": msg}',
        'def _eval_ir(a, b, c, d, e): return None',
        'class _OM:',
        '    def create_initial_state(self): return {}',
        PY_RUNNER_EXTERNS_SCRIPT,
        'async def ok_async(n):',
        '    await asyncio.sleep(0)',
        '    return n + 1',
        'def bad_sync(n):',
        '    return ok_async(n)',
        'payload_ok = {"externFns": [{"name": "ok_async", "isAsync": True, "paramNames": ["n"], "paramTypes": [{"kind": "int"}], "returnType": {"kind": "int"}}]}',
        'diags_ok = []',
        'ran = _run_live_extern_probes(payload_ok, _OM(), {"ok_async": ok_async}, "s.canon", "a", diags_ok)',
        'assert ran > 0 and diags_ok == [], diags_ok',
        'payload_bad = {"externFns": [{"name": "bad_sync", "isAsync": False, "paramNames": ["n"], "paramTypes": [{"kind": "int"}], "returnType": {"kind": "int"}}]}',
        'diags_bad = []',
        '_run_live_extern_probes(payload_bad, _OM(), {"bad_sync": bad_sync}, "s.canon", "a", diags_bad)',
        'assert len(diags_bad) == 1 and diags_bad[0]["code"] == "E506", diags_bad',
        'assert "E506: E506:" not in diags_bad[0]["msg"], diags_bad[0]["msg"]',
        'async def in_running_loop():',
        '    d = []',
        '    r = _run_live_extern_probes(payload_ok, _OM(), {"ok_async": ok_async}, "s.canon", "a", d)',
        '    assert r > 0 and d == [], d',
        'asyncio.run(in_running_loop())',
        'print("PY_RUNNER_ASYNC_OK")',
      ].join('\n');
      const p = join(dir, 'runner_test.py');
      writeFileSync(p, driver, 'utf8');
      expect(execFileSync('python3', [p], { encoding: 'utf8' }).trim()).toBe('PY_RUNNER_ASYNC_OK');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
