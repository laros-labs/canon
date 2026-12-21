import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const BIN = join(ROOT, 'src/cli/bin.ts');
const DIST_BIN = join(ROOT, 'dist/cli/bin.js');
const PY_BIN = existsSync('/tmp/canon-py-venv/bin/python3') ? '/tmp/canon-py-venv/bin/python3' : 'python3';
const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function makeWs(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'canon-py-adv-'));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

function runCli(cwd: string, args: readonly string[], bin = BIN, cmd: 'bun' | 'node' = 'bun') {
  return spawnSync(cmd, [bin, ...args], { cwd, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1', CANON_PYTHON: PY_BIN } });
}

function initGit(dir: string): void {
  spawnSync('git', ['init', '-b', 'main'], { cwd: dir });
  spawnSync('git', ['config', 'user.email', 'test@laros.systems'], { cwd: dir });
  spawnSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  spawnSync('git', ['add', '.'], { cwd: dir });
  spawnSync('git', ['commit', '-m', 'init'], { cwd: dir });
}

describe('Python & Node adversarial verification regression suite', () => {
  test('[P1-1] unbound [reachable] and [any] false counter laws fail E506', () => {
    const reachDir = makeWs({
      'canon.toml': `[project]\nspec_version = "0.8"\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "python"\n[verification]\nfc_runs = 6\nfc_max_steps = 4\nfc_seed = 42\n`,
      'specs/counter.canon': `canon 0.8
area counter
state { total: Int = 0 }
action inc() -> Int because "Increments counter." {
  state.total := state.total + 1
  return next(state.total)
}
law stuck_zero [reachable] because "False reachable claim." {
  for any step: next(state.total) == 0
}
`,
    });
    const rRes = runCli(reachDir, ['test', '--json']);
    expect(rRes.status).toBe(1);
    const rDiags = JSON.parse(rRes.stdout) as { code: string; message: string }[];
    expect(rDiags.some(d => d.code === 'E506' && d.message.includes('stuck_zero'))).toBe(true);

    const anyDir = makeWs({
      'canon.toml': `[project]\nspec_version = "0.8"\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "python"\n[verification]\nfc_runs = 8\nfc_max_steps = 4\nfc_seed = 42\n`,
      'specs/counter.canon': `canon 0.8
area counter
state { total: Int = 0 }
action inc() -> Int because "Increments counter." {
  state.total := state.total + 1
  return next(state.total)
}
law always_zero [any] because "False any-state claim." {
  for any s: state: at(s, state.total) == 0
}
`,
    });
    const aRes = runCli(anyDir, ['test', '--json']);
    expect(aRes.status).toBe(1);
    const aDiags = JSON.parse(aRes.stdout) as { code: string; message: string }[];
    expect(aDiags.some(d => d.code === 'E506' && d.message.includes('always_zero'))).toBe(true);
  });

  test('[P1-2] Python rejects coerced non-int adapter outcomes (10.9, "10", True) and bad project() types', () => {
    const baseSpec = `canon 0.8
area box
  owns code "src/"
  binds adapter memory = "../src/impl.py"::BoxAdapter
state { v: Int = 0 }
action set_ten() -> Int because "Sets 10." {
  state.v := 10
  return 10
}
`;
    for (const [retExpr, projVal] of [
      ['10.9', '10'],
      ['"10"', '10'],
      ['True', '10'],
      ['10', '10.9'],
    ] as const) {
      const dir = makeWs({
        'canon.toml': `[project]\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "python"\n[verification]\nfc_runs = 3\nfc_max_steps = 2\n`,
        'specs/box.canon': baseSpec,
        'src/impl.py': `class BoxAdapter:
    def init(self, _a, _h): return {}
    def step(self, _d, _c, _h): return {"action": "set_ten", "result": ${retExpr}}
    def project(self, _d, _h): return {"state": {"v": ${projVal}}}
`,
      });
      const res = runCli(dir, ['test', '--json']);
      expect(res.status).toBe(1);
      const diags = JSON.parse(res.stdout) as { code: string }[];
      expect(diags.some(d => d.code === 'E506')).toBe(true);
    }
  });

  test('[P1-3] Python task verify enforces red-to-green on adapter/binds repros and fails closed on unknown target', () => {
    const spec = `canon 0.8
area calc
  owns code "src/"
  binds schema Item = "../src/calc.py"::ItemModel
  binds fn add_one(x: Int) -> Int = "../src/calc.py"::add_one
  binds adapter memory = "../src/calc.py"::CalcAdapter

type PosInt = Int where self >= 1 and self <= 100
record Item {
  n: PosInt
}
state { total: Int = 0 }
action push(x: Int) -> Int because "Adds x." {
  state.total := state.total + x
  return next(state.total)
}
example "repro push" because "Needs x addition." {
  step r = push(2)
  expect r == 2
}
example "repro add_one" because "Needs x + 1." {
  expect add_one(4) == 5
}
example "repro schema" because "Validates positive Item." {
  given item = Item { n: 2 }
  expect item.n == 2
}
`;
    const pyCode = `from pydantic import BaseModel, Field

class ItemModel(BaseModel):
    n: int = Field(gt=0)

def add_one(x: int) -> int:
    return x + 1

class CalcAdapter:
    def init(self, _a, _h): return {"total": 0}
    def step(self, d, c, _h):
        d["total"] += c["args"]["x"]
        return {"action": "push", "result": d["total"]}
    def project(self, d, _h): return {"state": {"total": d["total"]}}
`;
    const dir = makeWs({
      'canon.toml': `[project]\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "python"\n[verification]\nfc_runs = 4\nfc_max_steps = 4\n`,
      'specs/calc.canon': spec,
      'src/calc.py': pyCode,
    });
    initGit(dir);

    // Passing on base -> E707 on adapter & on binds
    mkdirSync(join(dir, '.canon'), { recursive: true });
    writeFileSync(
      join(dir, '.canon/task.canon'),
      `canon task 0.8
task bugfix "already passes" {
  base: "main"
  scope {
    allow_spec: [calc::"repro push", calc::"repro add_one"]
    allow_code: ["src/"]
  }
  repro {
    example calc::"repro push" on adapter("memory")
    example calc::"repro add_one" on binds
  }
  verify { areas: [calc] }
}
`,
    );
    const e707Res = runCli(dir, ['task', 'verify', '--json']);
    expect(e707Res.status).toBe(1);
    const e707Codes = (JSON.parse(e707Res.stdout) as { code: string }[]).filter(d => d.code === 'E707');
    expect(e707Codes.length).toBe(2);

    // Broken on HEAD -> E708 before fix lands
    writeFileSync(
      join(dir, 'src/calc.py'),
      pyCode.replace('return x + 1', 'return x').replace('d["total"] += c["args"]["x"]', 'd["total"] += 1').replace('gt=0', 'gt=10'),
    );
    spawnSync('git', ['commit', '-am', 'buggy base'], { cwd: dir });
    writeFileSync(
      join(dir, '.canon/task.canon'),
      `canon task 0.8
task bugfix "genuine fix" {
  base: "HEAD"
  scope {
    allow_spec: [calc::"repro push", calc::"repro add_one", calc::"repro schema"]
    allow_code: ["src/"]
  }
  repro {
    example calc::"repro push" on adapter("memory")
    example calc::"repro add_one" on binds
    example calc::"repro schema" on binds
  }
  verify { areas: [calc] }
}
`,
    );
    const e708Res = runCli(dir, ['task', 'verify', '--json']);
    expect(e708Res.status).toBe(1);
    const e708Codes = (JSON.parse(e708Res.stdout) as { code: string }[]).filter(d => d.code === 'E708');
    expect(e708Codes.length).toBe(3);

    // Fix HEAD while base remains broken -> genuine red-to-green passes exit 0
    writeFileSync(join(dir, 'src/calc.py'), pyCode);
    const okRes = runCli(dir, ['task', 'verify', '--json']);
    expect(JSON.parse(okRes.stdout)).toEqual([]);
    expect(okRes.status).toBe(0);

    // Unknown target must fail closed
    writeFileSync(join(dir, 'canon.toml'), `[project]\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "unknown_lang"\n`);
    const unkRes = runCli(dir, ['task', 'verify', '--json']);
    expect(unkRes.status).not.toBe(0);
    const unkDiags = JSON.parse(unkRes.stdout) as { code: string }[];
    expect(unkDiags.some(d => d.code === 'E703')).toBe(true);
  }, 15000);

  test('[P1-4] same-second same-size Python edit bypasses precompiled .pyc cache', () => {
    const dir = makeWs({
      'canon.toml': `[project]\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "python"\n[verification]\nfc_runs = 2\nfc_max_steps = 2\n`,
      'specs/num.canon': `canon 0.8
area num
  owns code "src/"
  binds adapter memory = "../src/mod.py"::NumAdapter
state { x: Int = 7 }
action read_num() -> Int because "Returns 7." { return 7 }
`,
      'src/helper.py': `def val():\n    return 7\n`,
      'src/mod.py': `from src.helper import val

class NumAdapter:
    def init(self, _a, _h): return {}
    def step(self, _d, _c, _h): return {"action": "read_num", "result": val()}
`,
    });
    const helperPath = join(dir, 'src/helper.py');
    // Compile helper.pyc using target Python so __pycache__ matches size & second
    spawnSync(PY_BIN, ['-c', `import py_compile; py_compile.compile(${JSON.stringify(helperPath)}, doraise=True)`], { cwd: dir });
    const stBefore = statSync(helperPath);
    const mtimeSec = Math.floor(stBefore.mtimeMs / 1000);
    utimesSync(helperPath, mtimeSec, mtimeSec);
    expect(runCli(dir, ['test']).status).toBe(0);

    // Rewrite same byte length ('7' -> '8') and pin exact same integer second
    writeFileSync(helperPath, `def val():\n    return 8\n`, 'utf8');
    utimesSync(helperPath, mtimeSec, mtimeSec);
    const res = runCli(dir, ['test', '--json']);
    expect(res.status).toBe(1);
    const diags = JSON.parse(res.stdout) as { code: string }[];
    expect(diags.some(d => d.code === 'E506')).toBe(true);
  });

  test('[P2-1] Python witness replay hydrates initialState and fails on misspelled witness area', () => {
    const dir = makeWs({
      'canon.toml': `[project]\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "python"\n[verification]\nfc_runs = 2\nfc_max_steps = 2\n`,
      'specs/counter.canon': `canon 0.8
area counter
  owns code "src/"
  binds adapter memory = "../src/impl.py"::CounterAdapter
state { total: Int = 0 }
action inc(d: Int) -> Int because "Adds d." {
  state.total := state.total + d
  return next(state.total)
}
`,
      'src/impl.py': `class CounterAdapter:
    def init(self, _a, _h): return {"total": 0}
    def hydrate(self, s0, _h): return {"total": int(s0.state["total"])}
    def step(self, drv, call, _h):
        drv["total"] += call["args"]["d"]
        return {"action": "inc", "result": drv["total"]}
    def project(self, drv, _h): return {"state": {"total": drv["total"]}}
`,
      'witnesses/w_bad_outcome.json': JSON.stringify({
        area: 'counter',
        initialState: { state: { total: { $int: '7' } } },
        steps: [{ action: 'inc', args: { d: { $int: '1' } }, expectedOutcome: { action: 'inc', result: { $int: '1' } } }],
      }),
    });
    const wrongOutcome = runCli(dir, ['test', '--json', '--replay-witnesses', 'witnesses']);
    expect(wrongOutcome.status).toBe(1);
    expect((JSON.parse(wrongOutcome.stdout) as { code: string }[]).some(d => d.code === 'E506')).toBe(true);

    writeFileSync(
      join(dir, 'witnesses/w_bad_outcome.json'),
      JSON.stringify({
        area: 'counter',
        initialState: { state: { total: { $int: '7' } } },
        steps: [{ action: 'inc', args: { d: { $int: '1' } }, expectedOutcome: { action: 'inc', result: { $int: '8' } } }],
      }),
    );
    expect(runCli(dir, ['test', '--replay-witnesses', 'witnesses']).status).toBe(0);

    // Misspelled witness area must fail loudly (E506), never silently replay 0 traces
    writeFileSync(join(dir, 'witnesses/w_bad_outcome.json'), JSON.stringify({ area: 'countr_typo', steps: [] }));
    const typoRes = runCli(dir, ['test', '--json', '--replay-witnesses', 'witnesses']);
    expect(typoRes.status).toBe(1);
    expect((JSON.parse(typoRes.stdout) as { code: string }[]).some(d => d.code === 'E506')).toBe(true);

    // Custom codec wire remapping + record/enum action expectedOutcome compares canonical witness cleanly
    const codecDir = makeWs({
      'canon.toml': `[project]\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "python"\n[verification]\nfc_runs = 2\nfc_max_steps = 2\n`,
      'specs/remapped.canon': `canon 0.8
area remapped
  binds adapter mem = "../src/impl.py"::RemapAdapter
  codec with { field_case: "camel" }
enum Status = ok_now | not_now
record Out { status_code: Status, next_val: Int }
state { n: Int = 0 }
action step_it(d: Int) -> Out because "Returns record." {
  state.n := state.n + d
  return { status_code: ok_now, next_val: next(state.n) }
}
`,
      'src/impl.py': `class RemapAdapter:
    def init(self, _a, _h): return {"n": 0}
    def step(self, drv, call, _h):
        drv["n"] += call["args"]["d"]
        return {"action": "step_it", "result": {"statusCode": "ok_now", "nextVal": drv["n"]}}
    def project(self, drv, _h): return {"state": {"n": drv["n"]}}
`,
      'witnesses/w.json': JSON.stringify({
        area: 'remapped',
        steps: [
          {
            action: 'step_it',
            args: { d: { $int: '3' } },
            expectedOutcome: { action: 'step_it', result: { status_code: 'ok_now', next_val: { $int: '3' } } },
          },
        ],
      }),
    });
    expect(runCli(codecDir, ['test', '--replay-witnesses', 'witnesses']).status).toBe(0);
  });

  test('[P2-2] Python runs live query checks in model loop and catches --concurrency races & missing capabilities', () => {
    const dir = makeWs({
      'canon.toml': `[project]\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "python"\n[verification]\nfc_runs = 6\nfc_max_steps = 4\nfc_seed = 11\n`,
      'specs/bank.canon': `canon 0.8
area bank
  owns code "src/"
  binds adapter memory = "../src/impl.py"::BankAdapter
state { bal: Int = 10 }
query peek() -> Int because "Reads bal." {
  return state.bal
}
action withdraw(amt: Int) -> Int because "Withdraws amt." {
  requires amt >= 1 and amt <= 5
  state.bal := state.bal - amt
  return next(state.bal)
}
`,
      'src/impl.py': `import asyncio
class BankAdapter:
    def init(self, _a, _h): return {"bal": 10}
    def hydrate(self, s0, _h): return {"bal": int(s0.state["bal"])}
    async def step(self, drv, c, _h):
        cur = drv["bal"]
        await asyncio.sleep(0)
        drv["bal"] = cur - c["args"]["amt"]
        return {"action": "withdraw", "result": drv["bal"]}
    def query(self, drv, q, _h): return {"query": q["query"], "result": 999}
    def project(self, drv, _h): return {"state": {"bal": drv["bal"]}}
`,
    });
    // Broken query must fail normal canon test (without witnesses)
    const qRes = runCli(dir, ['test', '--json']);
    expect(qRes.status).toBe(1);
    expect(
      (JSON.parse(qRes.stdout) as { code: string; message: string }[]).some(d => d.code === 'E506' && d.message.includes('query')),
    ).toBe(true);

    // Fix query, keep async race across await asyncio.sleep(0) -> passes sequential, fails --concurrency
    writeFileSync(join(dir, 'src/impl.py'), readFileSync(join(dir, 'src/impl.py'), 'utf8').replace('999', 'drv["bal"]'));
    expect(runCli(dir, ['test']).status).toBe(0);
    const concRes = runCli(dir, ['test', '--concurrency', '--json']);
    expect(concRes.status).toBe(1);
    expect(
      (JSON.parse(concRes.stdout) as { code: string; message: string }[]).some(
        d => d.code === 'E506' && d.message.includes('linearizable'),
      ),
    ).toBe(true);

    // Missing hydrate/project on --concurrency -> E510
    writeFileSync(
      join(dir, 'src/impl.py'),
      `class BankAdapter:\n    def init(self, _a, _h): return {"bal": 10}\n    def step(self, drv, c, _h):\n        drv["bal"] -= c["args"]["amt"]\n        return {"action": "withdraw", "result": drv["bal"]}\n`,
    );
    const capRes = runCli(dir, ['test', '--concurrency', '--json']);
    expect(capRes.status).toBe(1);
    expect((JSON.parse(capRes.stdout) as { code: string }[]).some(d => d.code === 'E510')).toBe(true);
  });

  test('[P2-3 & P2-4a] Python joint quantifier budget O(runs) and persistent asyncio loop across adapter lifecycle', () => {
    const dir = makeWs({
      'canon.toml': `[project]\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "python"\n[verification]\nfc_runs = 20\nfc_max_steps = 4\n`,
      'specs/joint.canon': `canon 0.8
area joint
  owns code "src/"
  binds fn tick(a: Int, b: Int, c: Int) -> Bool = "../src/impl.py"::tick
  binds adapter async_mem = "../src/impl.py"::AsyncLoopAdapter

state { count: Int = 0 }
query q() -> Int because "Reads count." {
  return state.count
}
action bump() -> Int because "Bumps." {
  state.count := state.count + 1
  return next(state.count)
}
law joint_three [pure] because "Evaluates 3-var pure law jointly in O(runs)." {
  for any a: Int, b: Int, c: Int:
    tick(a, b, c)
}
`,
      'src/impl.py': `import asyncio
from pathlib import Path
COUNT_FILE = Path(__file__).parent / "calls.txt"
SHARED_LOOP = None

async def tick(_a: int, _b: int, _c: int) -> bool:
    global SHARED_LOOP
    cur_loop = asyncio.get_running_loop()
    if SHARED_LOOP is None: SHARED_LOOP = cur_loop
    else: assert cur_loop is SHARED_LOOP
    prev = int(COUNT_FILE.read_text()) if COUNT_FILE.exists() else 0
    COUNT_FILE.write_text(str(prev + 1))
    return True

class AsyncLoopAdapter:
    async def init(self, _a, _h):
        global SHARED_LOOP
        cur_loop = asyncio.get_running_loop()
        if SHARED_LOOP is None: SHARED_LOOP = cur_loop
        else: assert cur_loop is SHARED_LOOP
        return {"loop": cur_loop, "n": 0}
    async def step(self, drv, _c, _h):
        assert asyncio.get_running_loop() is drv["loop"]
        drv["n"] += 1
        return {"action": "bump", "result": drv["n"]}
    async def query(self, drv, q, _h):
        assert asyncio.get_running_loop() is drv["loop"]
        return {"query": q["query"], "result": drv["n"]}
    async def project(self, drv, _h):
        assert asyncio.get_running_loop() is drv["loop"]
        return {"state": {"count": drv["n"]}}
    async def teardown(self, drv):
        assert asyncio.get_running_loop() is drv["loop"]
`,
    });
    const res = runCli(dir, ['test', '--runs', '20']);
    expect(res.status).toBe(0);
    const count = Number(readFileSync(join(dir, 'src/calls.txt'), 'utf8'));
    expect(count).toBeGreaterThanOrEqual(15);
    expect(count).toBeLessThanOrEqual(40);
  });

  test('[P2-4b] Node built CLI loads TypeScript adapter with dynamic lazy import during step()', () => {
    expect(existsSync(DIST_BIN)).toBe(true);
    const dir = makeWs({
      'canon.toml': `[project]\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "typescript"\n[targets.typescript]\ntsconfig = "tsconfig.json"\ntest_runner = "node"\n[verification]\nfc_runs = 4\nfc_max_steps = 3\n`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', strict: true },
      }),
      'specs/lazy.canon': `canon 0.8
area lazy
  owns code "src/"
  binds adapter memory = "../src/adapter.ts"::lazyAdapter
type SmallInt = Int where self >= 0 and self <= 10
state { total: Int = 0 }
action add(x: SmallInt) -> Int because "Adds x." {
  state.total := state.total + x
  return next(state.total)
}
`,
      'src/helper.ts': `export function plus(a: number, b: number): number { return a + b; }\n`,
      'src/adapter.ts': `import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const COUNT_PATH = join(dirname(fileURLToPath(import.meta.url)), 'steps.txt');
export const lazyAdapter = {
  name: 'memory',
  init() { return { total: 0 }; },
  async step(drv: { total: number }, call: { action: string; args: { x: number } }) {
    const mod = await import('./helper.ts');
    const prev = existsSync(COUNT_PATH) ? Number(readFileSync(COUNT_PATH, 'utf8')) : 0;
    writeFileSync(COUNT_PATH, String(prev + 1), 'utf8');
    drv.total = mod.plus(drv.total, call.args.x);
    return { action: 'add', result: drv.total };
  },
  project(drv: { total: number }) { return { entities: {}, state: { total: drv.total } }; },
};
`,
    });
    const nodeRes = runCli(dir, ['test', '--runs', '4'], DIST_BIN, 'node');
    expect(nodeRes.status).toBe(0);
    expect(Number(readFileSync(join(dir, 'src/steps.txt'), 'utf8'))).toBeGreaterThan(0);
  });

  test.skipIf(process.env.CANON_TEST_LIMITS !== '1')(
    '[Case Study] examples/python-limits checks clean and reproduces all 3 shrunk E506 failures',
    () => {
      const limitsDir = mkdtempSync(join(tmpdir(), 'canon-limits-study-'));
      tempDirs.push(limitsDir);
      cpSync(join(ROOT, 'examples/python-limits'), limitsDir, {
        recursive: true,
        filter: src => !src.endsWith('/gen') && !src.includes('/gen/') && !src.endsWith('__pycache__') && !src.includes('__pycache__/'),
      });
      expect(
        runCli(limitsDir, ['fmt', '--check', 'specs/fixed_window.canon', 'specs/moving_window.canon', 'specs/sliding_window.canon']).status,
      ).toBe(0);
      const chk = runCli(limitsDir, ['check', '--json']);
      expect(chk.status).toBe(0);
      expect(JSON.parse(chk.stdout)).toEqual([]);

      for (const area of ['fixed_window', 'moving_window', 'sliding_window'] as const) {
        const res = runCli(limitsDir, ['test', '--area', area, '--json']);
        expect(res.status).toBe(1);
        const diags = JSON.parse(res.stdout) as { code: string; message: string }[];
        expect(diags.some(d => d.code === 'E506' && d.message.includes('witness='))).toBe(true);
      }
    },
  );
});
