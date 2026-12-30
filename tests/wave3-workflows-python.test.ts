import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildEmitterProgramBundle, checkProgram, DEFAULT_CANON_CONFIG, parse, type CheckedFileInput } from '../src/core/index.ts';
import { pythonFamilyEmitter } from '../src/targets/python/family.ts';
import { resolvePythonExecutable } from '../src/targets/python/py-exec.ts';

const PYTHON = resolvePythonExecutable(process.cwd());

function parseOk(src: string, file: string): CheckedFileInput {
  const res = parse(src, file, { checkFileName: false });
  const errs = res.diagnostics.filter(d => d.severity === 'error');
  expect(errs, errs.map(e => `${e.code}: ${e.message}`).join('\n')).toEqual([]);
  return { file, ast: res.ast! };
}

function checkOk(inputs: readonly CheckedFileInput[]) {
  const res = checkProgram([...inputs]);
  const errs = res.diagnostics.filter(d => d.severity === 'error');
  expect(errs, errs.map(e => `${e.code}: ${e.message}`).join('\n')).toEqual([]);
  return res;
}

function runPyModules(
  modules: Readonly<Record<string, string>>,
  script: string,
): { status: number; stdout: string; stderr: string; parsed?: unknown } {
  const dir = mkdtempSync(join(tmpdir(), 'canon-w3-py-'));
  try {
    for (const [name, content] of Object.entries(modules)) {
      const abs = join(dir, name);
      writeFileSync(abs, content, 'utf8');
      const cmp = spawnSync(PYTHON, ['-m', 'py_compile', abs], { encoding: 'utf8' });
      if (cmp.status !== 0) {
        throw new Error(`py_compile failed for ${name}:\n${cmp.stderr}\n--- source ---\n${content}`);
      }
    }
    const driver = join(dir, '_driver.py');
    writeFileSync(driver, script, 'utf8');
    const res = spawnSync(PYTHON, [driver], { cwd: dir, encoding: 'utf8', env: { ...process.env, PYTHONPATH: dir } });
    let parsed: unknown;
    if (res.status === 0 && res.stdout.trim().length > 0) {
      try {
        parsed = JSON.parse(res.stdout.trim());
      } catch {
        parsed = undefined;
      }
    }
    return { status: res.status ?? 1, stdout: res.stdout, stderr: res.stderr, parsed };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('Wave 3B: Python wf_match, wf_step_sleep, and opaque passthrough', () => {
  test('wf_match executes statement-level arms with let, step, if, nested match, and guaranteed return', () => {
    const spec = parseOk(`canon 1.0
area match_w3

port Gateway because "Payment gateway." {
  @idempotent
  op charge(idempotency_key: Int, amount: Int) -> Result<Int, String>
    because "Charge amount."
}

state { log_count: Int = 0 }

action record_ok(val: Int) because "Log charge." {
  state.log_count := state.log_count + val
}

pub workflow settle(amount: Int, flag: Bool) -> Int
  because "Branch via statement-level match and nested match."
{
  step r = Gateway.charge(amount, amount)
  match r {
    | ok(let v) => {
        if flag {
          let doubled = v * 2
          step record_ok(doubled)
          return doubled
        } else {
          let sub: Int? = some(v)
          match sub {
            | some(let inner) => {
                step record_ok(inner)
                return inner
              }
            | none => {
                return 0
              }
          }
        }
      }
    | err(_) => {
        return -1
      }
  }
}

pub workflow no_sleep(x: Int) -> Int
  because "Workflow without sleep must not require sleep on Deps."
{
  return x + 1
}
`, 'match_w3.canon');
    const checked = checkOk([spec]);
    const files = pythonFamilyEmitter.emitProgram!({
      bundle: buildEmitterProgramBundle(checked.program, DEFAULT_CANON_CONFIG.codec, 'python'),
      options: { features: ['app', 'port'] },
    });
    const modules: Record<string, string> = {};
    for (const f of files) modules[f.path] = f.content;
    const wfPy = modules['match_w3_workflows_canon.py']!;
    expect(wfPy).toBeDefined();
    expect(wfPy).not.toContain('NotImplementedError');
    expect(wfPy).not.toContain('def sleep(');
    expect(wfPy).not.toContain('completed without returning a value');

    const run = runPyModules(
      modules,
      `import asyncio, json
import match_w3_workflows_canon as wf

class _NS:
    def __init__(self, **kw):
        for k, v in kw.items(): setattr(self, k, v)

async def main():
    recorded = []
    class _Actions:
        def record_ok(self, val): recorded.append(val)
    class _Gw:
        def charge(self, k, amt):
            return {"ok": True, "value": amt} if amt > 0 else {"ok": False, "value": "declined"}
    deps = _NS(actions=_NS(match_w3=_Actions()), ports=_NS(match_w3=_NS(Gateway=_Gw())))
    r_flag = await wf.run_settle(deps, 10, True)
    r_nested = await wf.run_settle(deps, 7, False)
    r_err = await wf.run_settle(deps, -5, True)
    r_ns = await wf.run_no_sleep(_NS(), 41)
    print(json.dumps({
        "flag": [r_flag.status, r_flag.value],
        "nested": [r_nested.status, r_nested.value],
        "err": [r_err.status, r_err.value],
        "recorded": recorded,
        "no_sleep": [r_ns.status, r_ns.value],
    }))

asyncio.run(main())`,
    );
    expect(run.status, run.stderr).toBe(0);
    expect(run.parsed).toEqual({
      flag: ['ok', 20],
      nested: ['ok', 7],
      err: ['ok', -1],
      recorded: [20, 7],
      no_sleep: ['ok', 42],
    });
  });

  test('wf_step_sleep adds sleep to Deps only when used and handles Int and Duration.ticks', () => {
    const spec = parseOk(`canon 1.0
area sleep_w3

pub workflow wait_int(ms: Int) -> Int
  because "Sleeps integer ms."
{
  step sleep(ms)
  return ms
}

pub workflow wait_dur(d: Duration) -> Int
  because "Sleeps Duration ticks."
{
  step sleep(d)
  return 1
}
`, 'sleep_w3.canon');
    const checked = checkOk([spec]);
    const files = pythonFamilyEmitter.emitProgram!({
      bundle: buildEmitterProgramBundle(checked.program, DEFAULT_CANON_CONFIG.codec, 'python'),
    });
    const modules: Record<string, string> = {};
    for (const f of files) modules[f.path] = f.content;
    const wfPy = modules['sleep_w3_workflows_canon.py']!;
    expect(wfPy).toContain('def sleep(self, ms: int) -> Awaitable[None] | None: ...');

    const run = runPyModules(
      modules,
      `import asyncio, json
from types import SimpleNamespace
import sleep_w3_workflows_canon as wf

async def main():
    calls = []
    class _Deps:
        async def sleep(self, ms):
            calls.append(ms)
    deps = _Deps()
    r1 = await wf.run_wait_int(deps, 250)
    r2 = await wf.run_wait_dur(deps, SimpleNamespace(ticks=500))
    r3 = await wf.run_wait_dur(deps, 750)
    print(json.dumps({"r1": [r1.status, r1.value], "r2": [r2.status, r2.value], "r3": [r3.status, r3.value], "calls": calls}))

asyncio.run(main())`,
    );
    expect(run.status, run.stderr).toBe(0);
    expect(run.parsed).toEqual({
      r1: ['ok', 250],
      r2: ['ok', 1],
      r3: ['ok', 1],
      calls: [250, 500, 750],
    });
  });

  test('opaque type passes through Python port and workflow without str coercion', () => {
    const spec = parseOk(`canon 1.0
area opaque_w3

opaque type Payload

port Store because "Opaque payload port." {
  @read_only
  op echo(p: Payload) -> Result<Payload, String>
    because "Returns payload untouched."
}

pub workflow relay(p: Payload) -> Payload
  because "Passes opaque payload through port and returns verbatim."
{
  step out = Store.echo(p)
  match out {
    | ok(let val) => {
        return val
      }
    | err(_) => {
        return p
      }
  }
}
`, 'opaque_w3.canon');
    const checked = checkOk([spec]);
    const files = pythonFamilyEmitter.emitProgram!({
      bundle: buildEmitterProgramBundle(checked.program, DEFAULT_CANON_CONFIG.codec, 'python'),
      options: { features: ['app', 'port'] },
    });
    const modules: Record<string, string> = {};
    for (const f of files) modules[f.path] = f.content;
    const wfPy = modules['opaque_w3_workflows_canon.py']!;
    const portPy = modules['opaque_w3_ports_canon.py']!;
    expect(wfPy).toContain('p: Any');
    expect(wfPy).toContain('-> WorkflowOutcome[Any, Any]');
    expect(portPy).toContain('p: Any');

    const run = runPyModules(
      modules,
      `import asyncio, json
import opaque_w3_workflows_canon as wf

class _NS:
    def __init__(self, **kw):
        for k, v in kw.items(): setattr(self, k, v)

async def main():
    payload = {"nested": [1, 2, {"k": True}], "tag": "raw"}
    sentinel = object()
    class _Store:
        def echo(self, p): return {"ok": True, "value": p}
    deps = _NS(ports=_NS(opaque_w3=_NS(Store=_Store())))
    r_dict = await wf.run_relay(deps, payload)
    r_obj = await wf.run_relay(deps, sentinel)
    print(json.dumps({
        "dict_same": r_dict.value is payload,
        "obj_same": r_obj.value is sentinel,
    }))

asyncio.run(main())`,
    );
    expect(run.status, run.stderr).toBe(0);
    expect(run.parsed).toEqual({ dict_same: true, obj_same: true });
  });

  test('enum_strip_prefix = true resolves stripped wire enum literals in Python wf_match and ctor_ref', () => {
    const spec = parseOk(`canon 1.0
area enum_strip_w3

pub enum DoorStatus = door_open | door_closed

pub workflow describe_door(s: DoorStatus) -> String
  because "Matches stripped wire enum literals."
{
  match s {
    | door_open => {
        return "is_open"
      }
    | door_closed => {
        return "is_closed"
      }
  }
}

pub workflow default_door() -> DoorStatus
  because "Emits stripped wire enum constructor."
{
  return door_open
}
`, 'enum_strip_w3.canon');
    const checked = checkOk([spec]);
    const files = pythonFamilyEmitter.emitProgram!({
      bundle: buildEmitterProgramBundle(checked.program, DEFAULT_CANON_CONFIG.codec, 'python'),
      options: { features: ['app'], enum_strip_prefix: true },
    });
    const modules: Record<string, string> = {};
    for (const f of files) modules[f.path] = f.content;
    const wfPy = modules['enum_strip_w3_workflows_canon.py']!;
    expect(wfPy).toContain('== "open"');
    expect(wfPy).toContain('== "closed"');
    expect(wfPy).not.toContain('== "door_open"');

    const run = runPyModules(
      modules,
      `import asyncio, json
import enum_strip_w3_workflows_canon as wf

async def main():
    r_open = await wf.run_describe_door({}, "open")
    r_closed = await wf.run_describe_door({}, "closed")
    r_def = await wf.run_default_door({})
    print(json.dumps({
        "open": [r_open.status, r_open.value],
        "closed": [r_closed.status, r_closed.value],
        "default": [r_def.status, r_def.value],
    }))

asyncio.run(main())`,
    );
    expect(run.status, run.stderr).toBe(0);
    expect(run.parsed).toEqual({
      open: ['ok', 'is_open'],
      closed: ['ok', 'is_closed'],
      default: ['ok', 'open'],
    });
  });
});
