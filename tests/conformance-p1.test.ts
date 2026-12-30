import { describe, expect, test } from 'bun:test';
import { renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gitRun, initGitRepo, makeWs, replayCoreWitness, runCli, runPythonFixture, runTsFixture } from './helpers/conformance.ts';

describe('Shared Cross-Target Conformance Suite — P1 Verification & Scope', () => {
  test('#1 Initial-state reachability: read-only zero counter passes across seeds; adding inc() fails E506 with replayable trace (Core + TS + Python)', async () => {
    const readOnlySpec = `canon 1.0
area counter
state { total: Int = 0 }
action peek() -> Int because "Reads total without mutation." {
  return state.total
}
law stays_zero [reachable] because "Read-only counter starts and remains zero." {
  for any step: next(state.total) == 0
}
`;
    for (const seed of [1, 42, 99]) {
      const tsToml = `[project]\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "typescript"\n[verification]\nfc_runs = 10\nfc_max_steps = 4\nfc_seed = ${seed}\n`;
      const pyToml = `[project]\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "python"\n[verification]\nfc_runs = 10\nfc_max_steps = 4\nfc_seed = ${seed}\n`;
      const tsRes = await runTsFixture({ files: { 'specs/counter.canon': readOnlySpec }, toml: tsToml });
      const pyRes = await runPythonFixture({ files: { 'specs/counter.canon': readOnlySpec }, toml: pyToml });
      expect(tsRes.crashes).toEqual([]);
      expect(tsRes.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
      expect(tsRes.testsRun).toBeGreaterThanOrEqual(1);
      expect(pyRes.crashes).toEqual([]);
      expect(pyRes.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
      expect(pyRes.testsRun).toBeGreaterThanOrEqual(10);
    }

    const withIncSpec = `${readOnlySpec}\naction inc() -> Int because "Increments total." {\n  state.total := state.total + 1\n  return next(state.total)\n}\n`;
    const tsFail = await runTsFixture({ files: { 'specs/counter.canon': withIncSpec } });
    const pyFail = await runPythonFixture({ files: { 'specs/counter.canon': withIncSpec } });
    expect(tsFail.diagnostics.some(d => d.code === 'E506' && d.message.includes('stays_zero'))).toBe(true);
    expect(pyFail.diagnostics.some(d => d.code === 'E506' && d.message.includes('stays_zero'))).toBe(true);

    // Replay concrete counterexample trace via Core interpreter -> must fail E506
    const coreReplay = await replayCoreWitness(withIncSpec, 'specs/counter.canon', {
      area: 'counter',
      steps: [{ action: 'inc', args: {} }],
    });
    expect(coreReplay.diagnostics.some(d => d.code === 'E506' && d.message.includes('stays_zero'))).toBe(true);
  }, 15000);

  test('#2 Independent joint tuple sampling: (0..1) x (0..1) falsifies a != b across TS & Python while 3-var large domain stays O(runs)', async () => {
    const bitSpec = `canon 1.0
area pairs
type Bit = Int where self >= 0 and self <= 1
law always_distinct [pure] because "False claim that two independent bits cannot match." {
  for any a: Bit, b: Bit: a != b
}
`;
    for (const target of ['typescript', 'python'] as const) {
      const dir = makeWs({
        'canon.toml': `[project]\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "${target}"\n[verification]\nfc_runs = 20\nfc_seed = 42\n`,
        'specs/pairs.canon': bitSpec,
      });
      const res = runCli(dir, ['test', '--json']);
      expect(res.status).toBe(1);
      const diags = (JSON.parse(res.stdout) as { ok: boolean; diagnostics: { code: string; message: string }[] }).diagnostics;
      expect(diags.some(d => d.code === 'E506' && d.message.includes('always_distinct'))).toBe(true);
    }

    // Passing control over all 4 combinations in (0..1) x (0..1) + 3-var budget scaling
    const coverSpec = `canon 1.0
area pairs
type Bit = Int where self >= 0 and self <= 1
law valid_bits [pure] because "Every bit tuple stays within 0..1." {
  for any a: Bit, b: Bit: a + b >= 0 and a + b <= 2
}
`;
    const pyOk = await runPythonFixture({ files: { 'specs/pairs.canon': coverSpec } });
    expect(pyOk.crashes).toEqual([]);
    expect(pyOk.diagnostics).toEqual([]);

    const budgetSpec = `canon 1.0
area budget
law linear_triple [pure] because "Large 3-var domain remains O(fc_runs)." {
  for any a: Int, b: Int, c: Int: a == a and b == b and c == c
}
`;
    const pyBudgetDir = makeWs({
      'canon.toml': `[project]\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "python"\n[verification]\nfc_runs = 25\nfc_seed = 7\n`,
      'specs/budget.canon': budgetSpec,
    });
    const t0 = performance.now();
    const budgetRes = runCli(pyBudgetDir, ['test', '--json']);
    expect(budgetRes.status).toBe(0);
    expect(performance.now() - t0).toBeLessThan(8000);
  }, 15000);

  test('#3 Hydrated [any] step laws: passing control, post-hydrate defect (E506), missing capability (E510), and 2-state isolated drivers (TS + Python)', async () => {
    const stepLawSpec = `canon 1.0
area stepcheck
  owns code "src/"
  binds adapter mem = "../src/impl.EXT"::StepAdapter
type Delta = Int where self >= 0 and self <= 5
state { total: Int = 0 }
action add(x: Delta) -> Int because "Adds x." {
  state.total := state.total + x
  return next(state.total)
}
law post_eq_sum [any on mem] because "Post-step total equals pre-step total plus delta." {
  for any s: state, step add(x) -> r: at(s, next(state.total)) == at(s, state.total) + x and r == at(s, next(state.total))
}
`;
    const makeTsAdapter = (hydrateWrong: boolean) => `
export const StepAdapter = {
  name: 'mem',
  init() { return { total: 0, hydrated: false }; },
  hydrate(s: { state: { total: bigint } }) { return { total: Number(s.state.total), hydrated: true }; },
  step(d: { total: number; hydrated: boolean }, c: { action: string; args: { x: bigint } }) {
    const next = d.total + Number(c.args.x);
    d.total = next;
    return { action: 'add', result: BigInt(${hydrateWrong} && d.hydrated ? next + 999 : next) };
  },
  project(d: { total: number }) { return { entities: {}, state: { total: BigInt(d.total) } }; },
};
`;
    const makePyAdapter = (hydrateWrong: boolean) => `
class StepAdapter:
    def init(self, _a, _h): return {"total": 0, "hydrated": False}
    def hydrate(self, s, _h): return {"total": int(s.state["total"]), "hydrated": True}
    def step(self, d, c, _h):
        d["total"] += int(c["args"]["x"])
        res = d["total"] + (999 if (${hydrateWrong ? 'True' : 'False'} and d["hydrated"]) else 0)
        return {"action": "add", "result": res}
    def project(self, d, _h): return {"state": {"total": d["total"]}}
`;

    // 1. Passing controls (TS + Python)
    const tsOk = await runTsFixture({
      files: { 'specs/stepcheck.canon': stepLawSpec.replace('EXT', 'ts'), 'src/impl.ts': makeTsAdapter(false) },
    });
    const pyOk = await runPythonFixture({
      files: { 'specs/stepcheck.canon': stepLawSpec.replace('EXT', 'py'), 'src/impl.py': makePyAdapter(false) },
    });
    expect(tsOk.crashes).toEqual([]);
    expect(tsOk.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    expect(tsOk.actionsRun).toBeGreaterThanOrEqual(1);
    expect(pyOk.crashes).toEqual([]);
    expect(pyOk.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    expect(pyOk.actionsRun).toBeGreaterThanOrEqual(1);
    expect(pyOk.statesEvaluated).toBeGreaterThanOrEqual(1);

    // 2. Post-hydrate-only defect -> E506 naming post_eq_sum (TS + Python)
    const tsBad = await runTsFixture({
      files: { 'specs/stepcheck.canon': stepLawSpec.replace('EXT', 'ts'), 'src/impl.ts': makeTsAdapter(true) },
    });
    const pyBad = await runPythonFixture({
      files: { 'specs/stepcheck.canon': stepLawSpec.replace('EXT', 'py'), 'src/impl.py': makePyAdapter(true) },
    });
    expect(tsBad.diagnostics.some(d => d.code === 'E506' && `${d.message} ${d.hint ?? ''}`.includes('post_eq_sum'))).toBe(true);
    expect(pyBad.diagnostics.some(d => d.code === 'E506' && `${d.message} ${d.hint ?? ''}`.includes('post_eq_sum'))).toBe(true);

    // 3. Missing hydrate -> E510 (TS + Python)
    const tsNoHyd = `export const StepAdapter = { name: 'mem', init() { return { total: 0 }; }, step(d: { total: number }, c: { args: { x: bigint } }) { d.total += Number(c.args.x); return { action: 'add', result: BigInt(d.total) }; }, project(d: { total: number }) { return { entities: {}, state: { total: BigInt(d.total) } }; } };`;
    const pyNoHyd = `class StepAdapter:\n    def init(self, _a, _h): return {"total": 0}\n    def step(self, d, c, _h): d["total"] += int(c["args"]["x"]); return {"action": "add", "result": d["total"]}\n    def project(self, d, _h): return {"state": {"total": d["total"]}}\n`;
    const tsMiss = await runTsFixture({ files: { 'specs/stepcheck.canon': stepLawSpec.replace('EXT', 'ts'), 'src/impl.ts': tsNoHyd } });
    const pyMiss = await runPythonFixture({ files: { 'specs/stepcheck.canon': stepLawSpec.replace('EXT', 'py'), 'src/impl.py': pyNoHyd } });
    expect(tsMiss.diagnostics.some(d => d.code === 'E510')).toBe(true);
    expect(pyMiss.diagnostics.some(d => d.code === 'E510')).toBe(true);

    // 4. Two-state [any] step law verifies isolated drivers (each driver counts steps per-driver, shared global leaks and fails)
    const twoStateSpec = `canon 1.0
area twostate
  owns code "src/"
  binds adapter mem = "../src/impl.EXT"::TwoAdapter
state { total: Int = 0 }
action bump() -> Int because "Returns total + 1." {
  state.total := state.total + 1
  return next(state.total)
}
law two_isolated [any on mem] because "Each state step runs on an isolated driver." {
  for any s1: state, step bump() -> r1, s2: state, step bump() -> r2:
    r1 == at(s1, state.total) + 1 and r2 == at(s2, state.total) + 1
}
`;
    const pyTwoOk = await runPythonFixture({
      files: {
        'specs/twostate.canon': twoStateSpec.replace('EXT', 'py'),
        'src/impl.py': `class TwoAdapter:\n    def init(self, _a, _h): return {"n": 0}\n    def hydrate(self, s, _h): return {"n": int(s.state["total"])}\n    def step(self, d, _c, _h): d["n"] += 1; return {"action": "bump", "result": d["n"]}\n    def project(self, d, _h): return {"state": {"total": d["n"]}}\n`,
      },
    });
    expect(pyTwoOk.crashes).toEqual([]);
    expect(pyTwoOk.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const tsTwoOk = await runTsFixture({
      files: {
        'specs/twostate.canon': twoStateSpec.replace('EXT', 'ts'),
        'src/impl.ts': `export const TwoAdapter = { name: 'mem', init() { return { n: 0 }; }, hydrate(s: { state: { total: bigint } }) { return { n: Number(s.state.total) }; }, step(d: { n: number }) { d.n += 1; return { action: 'bump', result: BigInt(d.n) }; }, project(d: { n: number }) { return { entities: {}, state: { total: BigInt(d.n) } }; } };`,
      },
    });
    expect(tsTwoOk.crashes).toEqual([]);
    expect(tsTwoOk.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  }, 20000);

  test('#5 Read-only query specs and explicit witness queries enforce adapter.query() or fail E510 (Core + TS + Python)', async () => {
    const querySpec = `canon 1.0
area readonly
  owns code "src/"
  binds adapter mem = "../src/q.EXT"::QAdapter
query read_magic() -> Int because "Returns 7." {
  return 7
}
`;
    const tsOk = await runTsFixture({
      files: {
        'specs/readonly.canon': querySpec.replace('EXT', 'ts'),
        'src/q.ts': `export const QAdapter = { name: 'mem', init() { return {}; }, step() { throw new Error('no'); }, query() { return { query: 'read_magic', result: 7n }; } };`,
      },
    });
    const pyOk = await runPythonFixture({
      files: {
        'specs/readonly.canon': querySpec.replace('EXT', 'py'),
        'src/q.py': `class QAdapter:\n    def init(self, _a, _h): return {}\n    def step(self, _d, _c, _h): raise RuntimeError('no')\n    def query(self, _d, _q, _h): return {"query": "read_magic", "result": 7}\n`,
      },
    });
    expect(tsOk.diagnostics).toEqual([]);
    expect(tsOk.queriesRun).toBeGreaterThanOrEqual(1);
    expect(pyOk.diagnostics).toEqual([]);
    expect(pyOk.queriesRun).toBeGreaterThanOrEqual(1);

    // Wrong read-only adapter (8 vs 7) fails ordinary canon test with E506
    const tsBad = await runTsFixture({
      files: {
        'specs/readonly.canon': querySpec.replace('EXT', 'ts'),
        'src/q.ts': `export const QAdapter = { name: 'mem', init() { return {}; }, step() { throw new Error('no'); }, query() { return { query: 'read_magic', result: 8n }; } };`,
      },
    });
    const pyBad = await runPythonFixture({
      files: {
        'specs/readonly.canon': querySpec.replace('EXT', 'py'),
        'src/q.py': `class QAdapter:\n    def init(self, _a, _h): return {}\n    def step(self, _d, _c, _h): raise RuntimeError('no')\n    def query(self, _d, _q, _h): return {"query": "read_magic", "result": 8}\n`,
      },
    });
    expect(tsBad.diagnostics.some(d => d.code === 'E506' && d.message.includes('read_magic'))).toBe(true);
    expect(pyBad.diagnostics.some(d => d.code === 'E506' && d.message.includes('read_magic'))).toBe(true);

    // Explicit witness replay containing a query against an adapter WITHOUT query() -> E510
    const witness = {
      path: 'q.witness.json',
      trace: { area: 'readonly', steps: [{ kind: 'query' as const, query: 'read_magic', args: {} }] },
    };
    const tsNoQ = await runTsFixture({
      files: {
        'specs/readonly.canon': querySpec.replace('EXT', 'ts'),
        'src/q.ts': `export const QAdapter = { name: 'mem', init() { return {}; }, step() { throw new Error('no'); } };`,
      },
      witnesses: [witness],
      onlyWitnesses: true,
    });
    const pyNoQ = await runPythonFixture({
      files: {
        'specs/readonly.canon': querySpec.replace('EXT', 'py'),
        'src/q.py': `class QAdapter:\n    def init(self, _a, _h): return {}\n    def step(self, _d, _c, _h): raise RuntimeError('no')\n`,
      },
      witnesses: [witness],
      onlyWitnesses: true,
    });
    expect(tsNoQ.diagnostics.some(d => d.code === 'E510')).toBe(true);
    expect(pyNoQ.diagnostics.some(d => d.code === 'E510')).toBe(true);

    // Explicit witness query with expectedOutcome passes when matching and fails E506 on mismatch (TS + Python + Core)
    const expOkWitness = {
      path: 'q_exp_ok.witness.json',
      trace: {
        area: 'readonly',
        steps: [{ kind: 'query' as const, query: 'read_magic', args: {}, expectedOutcome: { query: 'read_magic', result: { $int: '7' } } }],
      },
    };
    const expBadWitness = {
      path: 'q_exp_bad.witness.json',
      trace: {
        area: 'readonly',
        steps: [{ kind: 'query' as const, query: 'read_magic', args: {}, expectedOutcome: { query: 'read_magic', result: { $int: '8' } } }],
      },
    };
    const pyExpOk = await runPythonFixture({
      files: {
        'specs/readonly.canon': querySpec.replace('EXT', 'py'),
        'src/q.py': `class QAdapter:\n    def init(self, _a, _h): return {}\n    def step(self, _d, _c, _h): raise RuntimeError('no')\n    def query(self, _d, _q, _h): return {"query": "read_magic", "result": 7}\n`,
      },
      witnesses: [expOkWitness],
      onlyWitnesses: true,
    });
    const pyExpBad = await runPythonFixture({
      files: {
        'specs/readonly.canon': querySpec.replace('EXT', 'py'),
        'src/q.py': `class QAdapter:\n    def init(self, _a, _h): return {}\n    def step(self, _d, _c, _h): raise RuntimeError('no')\n    def query(self, _d, _q, _h): return {"query": "read_magic", "result": 7}\n`,
      },
      witnesses: [expBadWitness],
      onlyWitnesses: true,
    });
    expect(pyExpOk.diagnostics).toEqual([]);
    expect(pyExpBad.diagnostics.some(d => d.code === 'E506')).toBe(true);

    // Oracle-only witness replay passes on Core
    const coreQ = await replayCoreWitness(querySpec.replace('EXT', 'ts'), 'specs/readonly.canon', expOkWitness.trace);
    expect(coreQ.diagnostics).toEqual([]);
    expect(coreQ.stepsReplayed).toBe(1);
  }, 20000);

  test('#6 One-order concurrency linearizability and visible 0-trial reporting (TS + Python)', async () => {
    const oneOrderSpec = `canon 1.0
area gate
  owns code "src/"
  binds adapter mem = "../src/gate.EXT"::GateAdapter
state { step_a: Bool = false, step_b: Bool = false }
action op_a() -> Bool because "Can run at any time; sets step_a." {
  state.step_a := true
  return true
}
action op_b() -> Bool because "Can run when step_b is false; requires step_a after op_a? Only op_b then op_a OR op_a disables further op_b." {
  requires not state.step_a
  state.step_b := true
  return not state.step_a
}
`;
    // From idle: op_a and op_b are BOTH enabled! op_a -> op_b is illegal (requires not state.step_a), whereas op_b -> op_a IS legal!
    const tsConcOk = `export const GateAdapter = {
  name: 'mem',
  init() { return { a: false, b: false }; },
  hydrate(s: { state: { step_a: boolean; step_b: boolean } }) { return { a: s.state.step_a, b: s.state.step_b }; },
  step(d: { a: boolean; b: boolean }, c: { action: string }) {
    if (c.action === 'op_b') { d.b = true; return { action: 'op_b', result: true }; }
    d.a = true; return { action: 'op_a', result: true };
  },
  project(d: { a: boolean; b: boolean }) { return { entities: {}, state: { step_a: d.a, step_b: d.b } }; },
};`;
    const tsConcBad = tsConcOk.replace("return { action: 'op_b', result: true };", "return { action: 'op_b', result: false };");
    const pyConcOk = `class GateAdapter:
    def init(self, _a, _h): return {"a": False, "b": False}
    def hydrate(self, s, _h): return {"a": bool(s.state["step_a"]), "b": bool(s.state["step_b"])}
    def step(self, d, c, _h):
        if c["action"] == "op_b": d["b"] = True; return {"action": "op_b", "result": True}
        d["a"] = True; return {"action": "op_a", "result": True}
    def project(self, d, _h): return {"state": {"step_a": d["a"], "step_b": d["b"]}}
`;
    const pyConcBad = pyConcOk.replace('result": True', 'result": False');

    for (const [label, tsRes, pyRes] of [
      [
        'bad',
        await runTsFixture({
          files: { 'specs/gate.canon': oneOrderSpec.replace('EXT', 'ts'), 'src/gate.ts': tsConcBad },
          concurrency: true,
        }),
        await runPythonFixture({
          files: { 'specs/gate.canon': oneOrderSpec.replace('EXT', 'py'), 'src/gate.py': pyConcBad },
          concurrency: true,
        }),
      ],
    ] as const) {
      expect(label).toBe('bad');
      expect(tsRes.diagnostics.some(d => d.code === 'E506')).toBe(true);
      expect(pyRes.diagnostics.some(d => d.code === 'E506')).toBe(true);
    }

    const tsGoodDir = makeWs({
      'canon.toml': `[project]\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "typescript"\n[verification]\nfc_runs = 6\nfc_max_steps = 3\n`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true },
      }),
      'specs/gate.canon': oneOrderSpec.replace('EXT', 'ts'),
      'src/gate.ts': tsConcOk,
    });
    const pyGoodDir = makeWs({
      'canon.toml': `[project]\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "python"\n[verification]\nfc_runs = 6\nfc_max_steps = 3\n`,
      'specs/gate.canon': oneOrderSpec.replace('EXT', 'py'),
      'src/gate.py': pyConcOk,
    });
    const tsGoodCli = runCli(tsGoodDir, ['test', '--concurrency']);
    const pyGoodCli = runCli(pyGoodDir, ['test', '--concurrency']);
    expect(tsGoodCli.status).toBe(0);
    expect(tsGoodCli.stdout).toContain('concurrency trial(s) ok');
    expect(tsGoodCli.stdout).not.toContain('0 concurrency trial(s)');
    expect(pyGoodCli.status).toBe(0);
    expect(pyGoodCli.stdout).toContain('concurrency trial(s) ok');
    expect(pyGoodCli.stdout).not.toContain('0 concurrency trial(s)');

    // Zero eligible pairs visibly prints 0 concurrency trial(s) (no eligible concurrent pairs)
    const zeroPairSpec = `canon 1.0\narea solo\n  owns code "src/"\n  binds adapter mem = "../src/s.py"::SoloAdapter\nquery ping() -> Int because "Returns 1." {\n  return 1\n}\n`;
    const zeroDir = makeWs({
      'canon.toml': `[project]\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "python"\n[verification]\nfc_runs = 4\nfc_max_steps = 2\n`,
      'specs/solo.canon': zeroPairSpec,
      'src/s.py': `class SoloAdapter:\n    def init(self, _a, _h): return {}\n    def hydrate(self, _s, _h): return {}\n    def step(self, _d, _c, _h): raise RuntimeError('no')\n    def project(self, _d, _h): return {"state": {}}\n`,
    });
    const zeroCli = runCli(zeroDir, ['test', '--concurrency']);
    expect(zeroCli.status).toBe(0);
    expect(zeroCli.stdout).toContain('0 concurrency trial(s) (no eligible concurrent pairs)');
  }, 20000);

  test('#4 Isolated named on binds repros: unrelated base failure cannot hide E707 and broken base emits E703 (TS + Python)', async () => {
    for (const target of ['typescript', 'python'] as const) {
      const ext = target === 'typescript' ? 'ts' : 'py';
      const baseSpec = `canon 1.0
area arith
  owns code "src/"
  binds fn add_one(x: Int) -> Int = "../src/arith.${ext}"::add_one
example "always_green" because "Passes cleanly on base and HEAD." {
  expect add_one(4) == 5
}
example "unrelated_broken" because "Unrelated failing example on base." {
  expect false
}
`;
      const implOk =
        target === 'typescript'
          ? `export function add_one(x: number): number { return x + 1; }\n`
          : `def add_one(x: int) -> int:\n    return x + 1\n`;
      const taskText = `canon task 1.0
task bugfix "named repro test" {
  base: "HEAD"
  scope {
    allow_spec: [arith::"always_green"]
    allow_code: ["src/"]
  }
  repro {
    example arith::"always_green" on binds
  }
  verify { areas: [arith] }
}
`;
      const dir = makeWs({
        'canon.toml': `[project]\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "${target}"\n`,
        'tsconfig.json': JSON.stringify({
          compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true },
        }),
        'specs/arith.canon': baseSpec,
        [`src/arith.${ext}`]: implOk,
        '.canon/task.canon': taskText,
      });
      initGitRepo(dir);
      // 1. Always-green named repro returns E707 even when unrelated_broken fails on base!
      const e707Res = runCli(dir, ['task', 'verify', '--json']);
      expect(e707Res.status).toBe(1);
      const e707Diags = JSON.parse(e707Res.stdout) as { code: string }[];
      expect(e707Diags.some(d => d.code === 'E707')).toBe(true);

      // 2. Broken/unparseable base spec produces explicit E703!
      writeFileSync(join(dir, 'specs/arith.canon'), 'canon 1.0\narea arith {{\n');
      gitRun(dir, ['commit', '-am', 'corrupt base']);
      writeFileSync(join(dir, 'specs/arith.canon'), baseSpec.replace('expect false', 'expect true'));
      const badBaseRes = runCli(dir, ['task', 'verify', '--json']);
      expect(badBaseRes.status).toBe(1);
      const badBaseDiags = JSON.parse(badBaseRes.stdout) as { code: string }[];
      expect(badBaseDiags.some(d => d.code === 'E703')).toBe(true);
    }
  }, 20000);

  test('#7 Staged git mv rename scope and zero phantom newExports in code_surface (TS + Python)', () => {
    for (const target of ['typescript', 'python'] as const) {
      const ext = target === 'typescript' ? 'ts' : 'py';
      const code =
        target === 'typescript'
          ? `export function helper(n: number): number { return n + 1; }\n`
          : `def helper(n: int) -> int:\n    return n + 1\n`;
      const spec = `canon 1.0\narea billing\n  owns code "src/in_scope/"\nrule id(x: Int) -> Int because "Identity." = x\n`;
      const dir = makeWs({
        'canon.toml': `[project]\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "${target}"\n`,
        'tsconfig.json': JSON.stringify({
          compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true },
        }),
        'specs/billing.canon': spec,
        [`src/outside/h.${ext}`]: code,
        [`src/in_scope/a.${ext}`]: code,
        '.canon/task.canon': `canon task 1.0\ntask refactor "rename scope" {\n  base: "HEAD"\n  scope {\n    allow_code: ["src/in_scope/"]\n  }\n}\n`,
      });
      initGitRepo(dir);

      // 1. Staged git mv from outside -> in_scope fails E704 on source endpoint
      gitRun(dir, ['mv', `src/outside/h.${ext}`, `src/in_scope/h.${ext}`]);
      const outRes = runCli(dir, ['task', 'verify', '--json']);
      expect(outRes.status).toBe(1);
      const outDiags = JSON.parse(outRes.stdout) as { code: string; message: string }[];
      expect(outDiags.some(d => d.code === 'E704' && d.message.includes(`src/outside/h.${ext}`))).toBe(true);

      // Reset, then staged git mv inside allow_code succeeds and yields zero newExports in code_surface!
      gitRun(dir, ['reset', '--hard', 'HEAD']);
      renameSync(join(dir, `src/in_scope/a.${ext}`), join(dir, `src/in_scope/b.${ext}`));
      gitRun(dir, ['add', '-A']);
      const diffRes = runCli(dir, ['diff', 'HEAD', '--json']);
      expect(diffRes.status).toBe(0);
      const diffJson = JSON.parse(diffRes.stdout) as { code_surface?: { newExports: string[] } };
      expect(diffJson.code_surface?.newExports).toEqual([]);
      const okRes = runCli(dir, ['task', 'verify', '--json']);
      expect(okRes.status).toBe(0);
    }
  }, 20000);
});
