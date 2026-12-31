import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  checkProgram,
  getOrLowerArea,
  parse,
  type CanonValue,
  type EmittedFile,
  type ProgramEnv,
} from '../src/core/index.ts';
import { format as formatSpec } from '../src/core/formatter.ts';
import { createRuntimeInitialState } from '../src/core/runtime/state.ts';
import type { AreaEnv } from '../src/core/env.ts';
import type { RuntimeState } from '../src/core/runtime/types.ts';

function mustInitState(area: AreaEnv, program: ProgramEnv): RuntimeState {
  const res = createRuntimeInitialState(area, program);
  if (!('state' in res)) throw new Error(`Failed to init state: ${res.error.message}`);
  return res.state;
}
import { executeWorkflow } from '../src/core/workflow/eval.ts';
import { verifyWorkflowCrashStop, verifyWorkflowStaleWorker } from '../src/core/workflow/interleave.ts';
import { generateMarkdownForArea } from '../src/targets/markdown/emitter.ts';
import { compilePythonFamily } from '../src/targets/python/family.ts';
import { compileRustFamily } from '../src/targets/rust/family.ts';
import { compileTsFamily } from '../src/targets/ts/family.ts';
import { emitJsFromProgram } from '../src/targets/ts/js-emit-helper.ts';
import { runRustGeneratedModule } from './consolidation/observation-runner.ts';
import { typecheckEmittedJsFiles } from './dogfood-adapters/javascript-binds.ts';

function compileSpecs(sources: Readonly<Record<string, string>>): ProgramEnv {
  const inputs = Object.entries(sources).map(([file, src]) => {
    const p = parse(src, file, { checkFileName: false });
    const pErrs = p.diagnostics.filter(d => d.severity === 'error');
    if (pErrs.length > 0) throw new Error(`Parse errors in ${file}: ${pErrs.map(d => `${d.code}: ${d.message}`).join('; ')}`);
    return { file, ast: p.ast! };
  });
  const checked = checkProgram(inputs);
  const cErrs = checked.diagnostics.filter(d => d.severity === 'error');
  if (cErrs.length > 0) throw new Error(`Check errors: ${cErrs.map(d => `${d.code}: ${d.message}`).join('; ')}`);
  return checked.program;
}

function checkDiags(sources: Readonly<Record<string, string>>) {
  const inputs = Object.entries(sources).map(([file, src]) => {
    const p = parse(src, file, { checkFileName: false });
    return { file, ast: p.ast! };
  });
  return checkProgram(inputs).diagnostics.filter(d => d.severity === 'error');
}

function writeFiles(root: string, files: readonly EmittedFile[]): void {
  for (const f of files) {
    const abs = join(root, f.path);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, f.content, 'utf8');
  }
}

const LOOP_SPEC = `canon 1.0
area wf_loops

pub const MAX_BATCH: Int = 3

port Sink because "Collects processed items." {
  @idempotent op push(item: String) -> Result<Int, String> because "Record item and return running count."
}

pub workflow process_list(items: List<String>, stop_at: String) -> Int
  because "Iterate items up to MAX_BATCH with early return on stop_at." {
  for item in items limit MAX_BATCH {
    if item == stop_at {
      return 99
    }
    step cnt = Sink.push(item)
  }
  return 0
}

pub workflow process_set(items: Set<String>) -> Int
  because "Iterate Set elements in canonical order up to limit 3." {
  for item in items limit 3 {
    step cnt = Sink.push(item)
  }
  return 1
}
`;

const SUB_DEP_SPEC = `canon 1.0
area wf_sub_dep

port Notify because "External notification port." {
  @idempotent op send(msg: String) -> Result<String, String> because "Send notification."
}

pub workflow notify_with_pause(msg: String) -> String
  requires len(msg) > 0
  ensures res => len(res) > 0
  because "Sleep briefly then emit notification." {
  step sleep(10)
  step ack = Notify.send(msg)
  match ack {
    | ok(let s) => return s
    | err(let e) => return e
  }
}
`;

const SUB_MAIN_SPEC = `canon 1.0
area wf_sub_main
reads wf_sub_dep

workflow local_format(tag: String) -> String
  because "Private local helper workflow formatting a tag." {
  step ack = wf_sub_dep::notify_with_pause(tag)
  return concat_str("ok:", ack)
}

pub workflow orchestrate(tag: String) -> String
  because "Call private local helper which steps cross-area workflow." {
  step out = local_format(tag)
  return out
}
`;

const OPAQUE_SPEC = `canon 1.0
area wf_opaque

pub opaque type Handle<T>
pub opaque type PlainOpaque

pub port Vault because "Manages typed opaque handles." {
  @idempotent op open_str(name: String) -> Result<Handle<String>, String> because "Open string-tagged handle."
  @idempotent op touch_str(h: Handle<String>) -> Result<String, String> because "Inspect handle externally."
}

pub workflow roundtrip_handle(name: String) -> Result<Handle<String>, String>
  because "Pass parameterized opaque Handle<String> across port and workflow." {
  step opened = Vault.open_str(name)
  match opened {
    | ok(let h) => {
      step label = Vault.touch_str(h)
      return ok(h)
    }
    | err(let e) => return err(e)
  }
}
`;

describe('RC4 Track 2: Bounded Workflow Loops (2A), Acyclic Sub-Workflows (2B), Parameterized Opaque Types (2C)', () => {
  test('2A: Core semantics, diagnostics (E832/E320), formatter round-trip, crash-stop, and stale-worker mid-iteration #2', () => {
    // Formatter round-trip
    const parsed = parse(LOOP_SPEC, 'wf_loops.canon', { checkFileName: false });
    const formatted = formatSpec(parsed.ast!);
    expect(formatted).toContain('for item in items limit MAX_BATCH {');
    expect(formatted).toContain('for item in items limit 3 {');

    const program = compileSpecs({ 'wf_loops.canon': LOOP_SPEC });
    const area = program.areas.get('wf_loops')!;
    const irArea = getOrLowerArea(area, program);
    const procList = irArea.workflows!.find(w => w.name === 'process_list')!;
    const procSet = irArea.workflows!.find(w => w.name === 'process_set')!;
    const initState = mustInitState(area, program);

    const runList = (items: string[], stopAt: string) => {
      const seen: string[] = [];
      const out = executeWorkflow(
        procList,
        [
          { kind: 'list', elements: items.map(s => ({ kind: 'string' as const, value: s })) },
          { kind: 'string', value: stopAt },
        ],
        initState,
        area,
        program,
        ctx => {
          const arg = ctx.args[0]!;
          if (arg.kind === 'string') seen.push(arg.value);
          return { kind: 'result', ok: true, value: { kind: 'int', value: BigInt(seen.length) } };
        },
      );
      return { out, seen };
    };

    // Empty, single, multi, early return, fail-closed limit exceeded
    expect(runList([], 'z')).toMatchObject({ out: { status: 'ok', value: { kind: 'int', value: 0n } }, seen: [] });
    expect(runList(['only'], 'z')).toMatchObject({ out: { status: 'ok', value: { kind: 'int', value: 0n } }, seen: ['only'] });
    expect(runList(['a', 'b', 'c'], 'z')).toMatchObject({ out: { status: 'ok', value: { kind: 'int', value: 0n } }, seen: ['a', 'b', 'c'] });
    expect(runList(['a', 'stop', 'c'], 'stop')).toMatchObject({ out: { status: 'ok', value: { kind: 'int', value: 99n } }, seen: ['a'] });
    const over = runList(['a', 'b', 'c', 'd'], 'z');
    expect(over.out.status).toBe('error');
    if (over.out.status === 'error') expect(over.out.message).toContain('E506');
    expect(over.seen).toEqual([]);

    // Set canonical order
    const setSeen: string[] = [];
    const setOut = executeWorkflow(
      procSet,
      [{ kind: 'set', elements: [{ kind: 'string', value: 'a' }, { kind: 'string', value: 'b' }, { kind: 'string', value: 'c' }] }],
      initState,
      area,
      program,
      ctx => {
        if (ctx.args[0]?.kind === 'string') setSeen.push(ctx.args[0].value);
        return { kind: 'result', ok: true, value: { kind: 'int', value: BigInt(setSeen.length) } };
      },
    );
    expect(setOut.status).toBe('ok');
    expect(setSeen).toEqual(['a', 'b', 'c']);

    // Checker diagnostics: bound 0, bound 10001, missing return after loop, ghost leak in pub workflow loop
    const badLoopErrs = checkDiags({
      'bad_loop.canon': `canon 1.0
area bad_loop
state { ghost secret: List<String> = [] }
pub workflow zero_bound(xs: List<String>) -> Int because "bad" {
  for x in xs limit 0 { let y = x }
  return 0
}
pub workflow huge_bound(xs: List<String>) -> Int because "bad" {
  for x in xs limit 10001 { let y = x }
  return 0
}
pub workflow no_trailing_ret(xs: List<String>) -> Int because "bad" {
  for x in xs limit 2 { return 1 }
}
pub workflow ghost_loop() -> Int because "bad" {
  for x in state.secret limit 2 { let y = x }
  return 0
}
`,
    });
    expect(badLoopErrs.filter(d => d.code === 'E832').length).toBeGreaterThanOrEqual(3);
    expect(badLoopErrs.some(d => d.code === 'E320')).toBe(true);

    // Crash-stop + Stale-worker mid-iteration #2
    const interleaveSpec = `canon 1.0
area wf_loop_race

state {
  processed: Int = 0,
}

invariant non_neg_cap because "Cap processed items at 3." { state.processed <= 3 }

port Work because "Non-idempotent work port." {
  op do_item(item: String) -> Result<Int, String> because "Execute work item."
}

action bump() -> Int because "Increment processed count." {
  state.processed := state.processed + 1
  return next(state.processed)
}

pub workflow batch_run(items: List<String>) -> Int because "Run items with port + action inside loop." {
  for item in items limit 3 {
    step work_res = Work.do_item(item)
    step next_cnt = bump()
  }
  return 0
}
`;
    const raceProg = compileSpecs({ 'wf_loop_race.canon': interleaveSpec });
    const raceArea = raceProg.areas.get('wf_loop_race')!;
    const raceIr = getOrLowerArea(raceArea, raceProg);
    const batchWf = raceIr.workflows!.find(w => w.name === 'batch_run')!;
    const raceInit = mustInitState(raceArea, raceProg);
    const args: CanonValue[] = [
      { kind: 'list', elements: [{ kind: 'string', value: 'i1' }, { kind: 'string', value: 'i2' }, { kind: 'string', value: 'i3' }] },
    ];
    const portHandler = () => ({ kind: 'result' as const, ok: true, value: { kind: 'int' as const, value: 1n } });

    const crashRep = verifyWorkflowCrashStop({
      workflow: batchWf,
      args,
      initialState: raceInit,
      area: raceArea,
      program: raceProg,
      portHandler,
    });
    // 3 iterations => 3 port steps => 3 crash points checked, including mid-iteration #2
    expect(crashRep.checkedCrashPoints).toBe(3);
    expect(crashRep.ok).toBe(false);
    expect(crashRep.findings.some(f => f.kind === 'non_idempotent_retry' && f.crashAfterStepIndex >= 2)).toBe(true);

    const staleRep = verifyWorkflowStaleWorker({
      workflow: batchWf,
      workerAArgs: args,
      initialState: raceInit,
      area: raceArea,
      program: raceProg,
      portHandler,
    });
    // 3 iterations * 2 steps = 6 pause points; A paused mid-iteration #2 + B commits 3 => A resumes and violates processed <= 3
    expect(staleRep.checkedPausePoints).toBe(6);
    expect(staleRep.ok).toBe(false);
    expect(staleRep.findings.some(f => f.kind === 'stale_invariant_violation' && f.pauseAfterStepIndex >= 2)).toBe(true);
  });

  test('2A: TS, JS (strict checkJs), Python, and Rust (-D warnings) match Core on loops, Set order, early return, and fail-closed limit', async () => {
    const program = compileSpecs({ 'wf_loops.canon': LOOP_SPEC });

    // TS & JS
    const tsFiles = compileTsFamily(program, { features: ['app'], defaultOutDir: 'gen', codegen: { runtime_roots: ['wf_loops'], exports: 'auto' } });
    const jsFiles = emitJsFromProgram(program, { features: ['app'], defaultOutDir: 'gen', codegen: { runtime_roots: ['wf_loops'], exports: 'auto' } });
    const jsErrs = typecheckEmittedJsFiles(jsFiles);
    if (jsErrs.length > 0) throw new Error(`2A JS checkJs failed:\n${jsErrs.join('\n')}`);
    expect(jsErrs).toEqual([]);

    const dir = mkdtempSync(join(tmpdir(), 'canon-rc4-t2a-'));
    try {
      const tsRoot = join(dir, 'ts');
      const jsRoot = join(dir, 'js');
      writeFiles(tsRoot, tsFiles);
      writeFiles(jsRoot, jsFiles);
      const tsWf = (await import(pathToFileURL(join(tsRoot, tsFiles.find(f => f.path.includes('workflow'))!.path)).href)) as Record<string, (...a: unknown[]) => Promise<unknown>>;
      const jsWf = (await import(pathToFileURL(join(jsRoot, jsFiles.find(f => f.path.includes('workflow'))!.path)).href)) as Record<string, (...a: unknown[]) => Promise<unknown>>;

      for (const mod of [tsWf, jsWf]) {
        const makeDeps = (log: string[]) => ({
          ports: { wf_loops: { Sink: { push: (item: string) => { log.push(item); return { ok: true, value: log.length }; } } } },
        });
        const l0: string[] = [];
        expect(await mod.runProcessList!(makeDeps(l0), { items: [], stop_at: 'z' })).toEqual({ status: 'ok', value: 0 });
        expect(l0).toEqual([]);
        const l1: string[] = [];
        expect(await mod.runProcessList!(makeDeps(l1), { items: ['a', 'b', 'c'], stop_at: 'z' })).toEqual({ status: 'ok', value: 0 });
        expect(l1).toEqual(['a', 'b', 'c']);
        const l2: string[] = [];
        expect(await mod.runProcessList!(makeDeps(l2), { items: ['a', 'stop', 'c'], stop_at: 'stop' })).toEqual({ status: 'ok', value: 99 });
        expect(l2).toEqual(['a']);
        const l3: string[] = [];
        await expect(mod.runProcessList!(makeDeps(l3), { items: ['1', '2', '3', '4'], stop_at: 'z' })).rejects.toThrow(/E506/);
        expect(l3).toEqual([]);
        const lSet: string[] = [];
        expect(await mod.runProcessSet!(makeDeps(lSet), { items: ['c', 'a', 'b'] })).toEqual({ status: 'ok', value: 1 });
        expect(lSet).toEqual(['a', 'b', 'c']);
      }

      // Python
      const pyFiles = compilePythonFamily(program, { features: ['app'], defaultOutDir: 'gen' });
      const pyRoot = join(dir, 'py');
      writeFiles(pyRoot, pyFiles);
      const pyWfFile = pyFiles.find(f => f.path.includes('workflow'))!;
      const pyDriver = `
import asyncio, sys
sys.path.insert(0, ${JSON.stringify(join(pyRoot, dirname(pyWfFile.path)))})
import ${pyWfFile.path.split('/').pop()!.replace(/\.py$/, '')} as wf

class Sink:
    def __init__(self, log): self.log = log
    def push(self, item): self.log.append(item); return {"ok": True, "value": len(self.log)}
class PortsArea:
    def __init__(self, log): self.Sink = Sink(log)
class Ports:
    def __init__(self, log): self.wf_loops = PortsArea(log)
class Deps:
    def __init__(self, log): self.ports = Ports(log)

async def main():
    l0 = []
    assert (await wf.run_process_list(Deps(l0), [], "z")).value == 0 and l0 == []
    l1 = []
    assert (await wf.run_process_list(Deps(l1), ["a", "b", "c"], "z")).value == 0 and l1 == ["a", "b", "c"]
    l2 = []
    assert (await wf.run_process_list(Deps(l2), ["a", "stop", "c"], "stop")).value == 99 and l2 == ["a"]
    l3 = []
    try:
        await wf.run_process_list(Deps(l3), ["1", "2", "3", "4"], "z")
        raise AssertionError("expected E506")
    except RuntimeError as e:
        assert "E506" in str(e) and l3 == []
    lset = []
    assert (await wf.run_process_set(Deps(lset), frozenset(["c", "a", "b"]))).value == 1 and lset == ["a", "b", "c"]
    print("PY_2A_OK")

asyncio.run(main())
`;
      const pyRes = spawnSync('python3', ['-c', pyDriver], { encoding: 'utf8' });
      if (pyRes.status !== 0) throw new Error(`Python 2A failed:\n${pyRes.stderr}\n${pyRes.stdout}`);
      expect(pyRes.stdout.trim()).toBe('PY_2A_OK');

      // Rust
      const rsEmitted = compileRustFamily(program, { features: ['app'], defaultOutDir: 'gen' });
      const rsFiles: { path: string; content: string }[] = [];
      const mods: string[] = [];
      for (const f of rsEmitted) {
        const base = f.path.split('/').pop()!;
        const modName = base === '_runtime.canon.rs' ? '_runtime' : base.replace(/\.workflows\.canon\.rs$/, '_workflows').replace(/\.canon\.rs$/, '');
        rsFiles.push({ path: `${modName}.rs`, content: f.content });
        mods.push(`mod ${modName};`);
      }
      const mainRs = `${mods.join('\n')}
use std::collections::BTreeSet;
struct LogDeps { log: Vec<String> }
impl wf_loops_workflows::ProcessListDeps for LogDeps {
    fn port_wf_loops_sink_push(&mut self, item: String) -> Result<i64, String> { self.log.push(item); Ok(self.log.len() as i64) }
}
impl wf_loops_workflows::ProcessSetDeps for LogDeps {
    fn port_wf_loops_sink_push(&mut self, item: String) -> Result<i64, String> { self.log.push(item); Ok(self.log.len() as i64) }
}
fn main() {
    let mut d0 = LogDeps { log: vec![] };
    assert_eq!(wf_loops_workflows::run_process_list(&mut d0, &[], "z"), wf_loops_workflows::WorkflowOutcome::Ok(0));
    assert!(d0.log.is_empty());

    let mut d1 = LogDeps { log: vec![] };
    assert_eq!(wf_loops_workflows::run_process_list(&mut d1, &["a".into(), "b".into(), "c".into()], "z"), wf_loops_workflows::WorkflowOutcome::Ok(0));
    assert_eq!(d1.log, vec!["a", "b", "c"]);

    let mut d2 = LogDeps { log: vec![] };
    assert_eq!(wf_loops_workflows::run_process_list(&mut d2, &["a".into(), "stop".into(), "c".into()], "stop"), wf_loops_workflows::WorkflowOutcome::Ok(99));
    assert_eq!(d2.log, vec!["a"]);

    let mut d3 = LogDeps { log: vec![] };
    match wf_loops_workflows::run_process_list(&mut d3, &["1".into(), "2".into(), "3".into(), "4".into()], "z") {
        wf_loops_workflows::WorkflowOutcome::EnsuresViolation(m) => assert!(m.contains("E506")),
        other => panic!("expected E506 EnsuresViolation, got {other:?}"),
    }
    assert!(d3.log.is_empty());

    let mut ds = LogDeps { log: vec![] };
    let set: BTreeSet<String> = ["c".into(), "a".into(), "b".into()].into_iter().collect();
    assert_eq!(wf_loops_workflows::run_process_set(&mut ds, &set), wf_loops_workflows::WorkflowOutcome::Ok(1));
    assert_eq!(ds.log, vec!["a", "b", "c"]);
    println!("RS_2A_OK");
}
`;
      const rsRes = await runRustGeneratedModule({ files: rsFiles, mainRs });
      if (!rsRes.compileOk || rsRes.runStatus !== 0) throw new Error(`Rust 2A failed:\n${rsRes.compileOutput}\n${rsRes.stderr}`);
      expect(rsRes.stdout.trim()).toBe('RS_2A_OK');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test('2B: Acyclic local & cross-area sub-workflows, diagnostics (cycle/private/refuse/ghost/unbound), crash-stop & stale-worker inside callee, and TS/JS/Python/Rust execution', async () => {
    // 1. Diagnostics
    const cycleErrs = checkDiags({
      'cycle.canon': `canon 1.0
area wf_cycle
pub workflow a() -> Int because "a" { step x = b() return x }
pub workflow b() -> Int because "b" { step x = a() return x }
pub workflow self_rec() -> Int because "s" { step x = self_rec() return x }
`,
    });
    expect(cycleErrs.filter(d => d.code === 'E832').length).toBeGreaterThanOrEqual(2);

    const privErrs = checkDiags({
      'priv_dep.canon': `canon 1.0
area priv_dep
workflow hidden() -> Int because "private" { return 1 }
`,
      'priv_main.canon': `canon 1.0
area priv_main
reads priv_dep
pub workflow caller() -> Int because "tries private cross-area" {
  step x = priv_dep::hidden()
  return x
}
`,
    });
    expect(privErrs.some(d => d.code === 'E220')).toBe(true);

    const unimportedErrs = checkDiags({
      'unimp_dep.canon': `canon 1.0
area unimp_dep
pub workflow remote() -> Int because "pub" { return 1 }
`,
      'unimp_main.canon': `canon 1.0
area unimp_main
pub workflow caller() -> Int because "no reads" {
  step x = unimp_dep::remote()
  return x
}
`,
    });
    expect(unimportedErrs.some(d => d.code === 'E201')).toBe(true);

    const refuseAndGhostErrs = checkDiags({
      'ref_ghost.canon': `canon 1.0
area ref_ghost
state { ghost hidden_val: Int = 0 }
workflow refusing_sub(x: Int) -> Int
  refuse when x < 0 with "neg" because "refuse"
  because "has refuse" {
  return x
}
workflow ghost_sub() -> Int because "reads ghost" {
  let g = state.hidden_val
  return g
}
pub workflow caller(x: Int) -> Int because "calls bad subs" {
  step refusing_sub(x)
  step y = ghost_sub()
  return y
}
`,
    });
    // refusing_sub unbound + has refuses -> E832; ghost_sub -> E320
    expect(refuseAndGhostErrs.filter(d => d.code === 'E832').length).toBeGreaterThanOrEqual(2);
    expect(refuseAndGhostErrs.some(d => d.code === 'E320')).toBe(true);

    // 2. Core execution (ok + disabled propagation + crash-stop/stale-worker inside callee)
    const program = compileSpecs({ 'wf_sub_dep.canon': SUB_DEP_SPEC, 'wf_sub_main.canon': SUB_MAIN_SPEC });
    const mainArea = program.areas.get('wf_sub_main')!;
    const depArea = program.areas.get('wf_sub_dep')!;
    const mainIr = getOrLowerArea(mainArea, program);
    const orchWf = mainIr.workflows!.find(w => w.name === 'orchestrate')!;
    const initState = {
      ...mustInitState(mainArea, program),
      imported: new Map([['wf_sub_dep', mustInitState(depArea, program)]]),
    };
    const outOk = executeWorkflow(orchWf, [{ kind: 'string', value: 'hi' }], initState, mainArea, program, ctx => ({
      kind: 'result',
      ok: true,
      value: { kind: 'string', value: `sent:${ctx.args[0]?.kind === 'string' ? ctx.args[0].value : ''}` },
    }));
    expect(outOk.status).toBe('ok');
    if (outOk.status === 'ok') {
      expect(outOk.value).toEqual({ kind: 'string', value: 'ok:sent:hi' });
      expect(outOk.elapsedMs).toBe(10n);
      expect(outOk.events.map(e => e.target)).toEqual(['sleep', 'Notify.send']);
    }

    // Callee requires failure propagates disabled out of caller
    const outDis = executeWorkflow(orchWf, [{ kind: 'string', value: '' }], initState, mainArea, program, () => ({ kind: 'result', ok: true, value: { kind: 'string', value: 'x' } }));
    expect(outDis.status).toBe('disabled');

    // Crash-stop and stale-worker inside callee body
    const subRaceSpec = `canon 1.0
area wf_sub_race
state { count: Int = 0 }
invariant max_one because "Cap count at 1." { state.count <= 1 }
port Ext because "Non-idempotent." { op ping() -> Result<Int, String> because "ping" }
action inc() -> Int because "inc" {
  state.count := state.count + 1
  return next(state.count)
}
workflow inner_step() -> Int because "inner" {
  step ping_res = Ext.ping()
  step n = inc()
  return n
}
pub workflow outer_run() -> Int because "outer" {
  step r = inner_step()
  return r
}
`;
    const srProg = compileSpecs({ 'wf_sub_race.canon': subRaceSpec });
    const srArea = srProg.areas.get('wf_sub_race')!;
    const srWf = getOrLowerArea(srArea, srProg).workflows!.find(w => w.name === 'outer_run')!;
    const srInit = mustInitState(srArea, srProg);
    const srCrash = verifyWorkflowCrashStop({ workflow: srWf, args: [], initialState: srInit, area: srArea, program: srProg, portHandler: () => ({ kind: 'result', ok: true, value: { kind: 'int', value: 1n } }) });
    expect(srCrash.checkedCrashPoints).toBe(1);
    expect(srCrash.ok).toBe(false);
    expect(srCrash.findings.some(f => f.kind === 'non_idempotent_retry')).toBe(true);

    const srStale = verifyWorkflowStaleWorker({ workflow: srWf, workerAArgs: [], initialState: srInit, area: srArea, program: srProg, portHandler: () => ({ kind: 'result', ok: true, value: { kind: 'int', value: 1n } }) });
    expect(srStale.checkedPausePoints).toBe(2);
    expect(srStale.ok).toBe(false);
    expect(srStale.findings.some(f => f.kind === 'stale_invariant_violation')).toBe(true);

    // 3. Multi-target codegen (TS, JS checkJs, Python, Rust -D warnings) with transitive port + sleep deps
    const tsFiles = compileTsFamily(program, { features: ['app'], defaultOutDir: 'gen', codegen: { runtime_roots: ['wf_sub_dep', 'wf_sub_main'], exports: 'auto' } });
    const jsFiles = emitJsFromProgram(program, { features: ['app'], defaultOutDir: 'gen', codegen: { runtime_roots: ['wf_sub_dep', 'wf_sub_main'], exports: 'auto' } });
    const jsErrs = typecheckEmittedJsFiles(jsFiles);
    if (jsErrs.length > 0) throw new Error(`2B JS checkJs failed:\n${jsErrs.join('\n')}`);
    expect(jsErrs).toEqual([]);

    const dir = mkdtempSync(join(tmpdir(), 'canon-rc4-t2b-'));
    try {
      const tsRoot = join(dir, 'ts');
      const jsRoot = join(dir, 'js');
      writeFiles(tsRoot, tsFiles);
      writeFiles(jsRoot, jsFiles);
      const tsMain = (await import(pathToFileURL(join(tsRoot, tsFiles.find(f => f.path.includes('wf_sub_main.workflows'))!.path)).href)) as Record<string, (...a: unknown[]) => Promise<unknown>>;
      const jsMain = (await import(pathToFileURL(join(jsRoot, jsFiles.find(f => f.path.includes('wf_sub_main.workflows'))!.path)).href)) as Record<string, (...a: unknown[]) => Promise<unknown>>;

      for (const mod of [tsMain, jsMain]) {
        const slept: number[] = [];
        const deps = {
          ports: { wf_sub_dep: { Notify: { send: (msg: string) => ({ ok: true, value: `sent:${msg}` }) } } },
          sleep: (ms: number) => { slept.push(ms); },
        };
        expect(await mod.runOrchestrate!(deps, { tag: 'hello' })).toEqual({ status: 'ok', value: 'ok:sent:hello' });
        expect(slept).toEqual([10]);
        expect(await mod.runOrchestrate!(deps, { tag: '' })).toEqual({ status: 'disabled' });
      }

      // Python
      const pyFiles = compilePythonFamily(program, { features: ['app'], defaultOutDir: 'gen' });
      const pyRoot = join(dir, 'py');
      writeFiles(pyRoot, pyFiles);
      const pyMainFile = pyFiles.find(f => f.path.includes('wf_sub_main_workflows'))!;
      const pyDriver = `
import asyncio, sys
sys.path.insert(0, ${JSON.stringify(join(pyRoot, dirname(pyMainFile.path)))})
import ${pyMainFile.path.split('/').pop()!.replace(/\.py$/, '')} as wf

class Notify:
    def send(self, msg): return {"ok": True, "value": f"sent:{msg}"}
class DepArea:
    Notify = Notify()
class Ports:
    wf_sub_dep = DepArea()
class Deps:
    def __init__(self): self.ports = Ports(); self.slept = []
    def sleep(self, ms): self.slept.append(ms)

async def main():
    d = Deps()
    r = await wf.run_orchestrate(d, "hello")
    assert r.status == "ok" and r.value == "ok:sent:hello" and d.slept == [10], f"got {r!r}, slept={d.slept}"
    r2 = await wf.run_orchestrate(d, "")
    assert r2.status == "disabled", f"expected disabled, got {r2!r}"
    print("PY_2B_OK")

asyncio.run(main())
`;
      const pyRes = spawnSync('python3', ['-c', pyDriver], { encoding: 'utf8' });
      if (pyRes.status !== 0) throw new Error(`Python 2B failed:\n${pyRes.stderr}\n${pyRes.stdout}`);
      expect(pyRes.stdout.trim()).toBe('PY_2B_OK');

      // Rust
      const rsEmitted = compileRustFamily(program, { features: ['app'], defaultOutDir: 'gen' });
      const rsFiles: { path: string; content: string }[] = [];
      const mods: string[] = [];
      for (const f of rsEmitted) {
        const base = f.path.split('/').pop()!;
        const modName = base === '_runtime.canon.rs' ? '_runtime' : base.replace(/\.workflows\.canon\.rs$/, '_workflows').replace(/\.canon\.rs$/, '');
        rsFiles.push({ path: `${modName}.rs`, content: f.content });
        mods.push(`mod ${modName};`);
      }
      const mainRs = `${mods.join('\n')}
struct OrchDeps { slept: Vec<i64> }
impl wf_sub_main_workflows::OrchestrateDeps for OrchDeps {
    fn port_wf_sub_dep_notify_send(&mut self, msg: String) -> Result<String, String> { Ok(format!("sent:{msg}")) }
    fn sleep(&mut self, ms: i64) { self.slept.push(ms); }
}
fn main() {
    let mut d = OrchDeps { slept: vec![] };
    assert_eq!(wf_sub_main_workflows::run_orchestrate(&mut d, "hello"), wf_sub_main_workflows::WorkflowOutcome::Ok("ok:sent:hello".to_string()));
    assert_eq!(d.slept, vec![10]);
    assert_eq!(wf_sub_main_workflows::run_orchestrate(&mut d, ""), wf_sub_main_workflows::WorkflowOutcome::Disabled);
    println!("RS_2B_OK");
}
`;
      const rsRes = await runRustGeneratedModule({ files: rsFiles, mainRs });
      if (!rsRes.compileOk || rsRes.runStatus !== 0) throw new Error(`Rust 2B failed:\n${rsRes.compileOutput}\n${rsRes.stderr}`);
      expect(rsRes.stdout.trim()).toBe('RS_2B_OK');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test('2C: Parameterized opaque type Handle<T> arity errors (E204), distinct instantiations, and TS/JS/Python/Rust compilation & execution', async () => {
    // Formatter round-trip
    const parsed = parse(OPAQUE_SPEC, 'wf_opaque.canon', { checkFileName: false });
    expect(formatSpec(parsed.ast!)).toContain('pub opaque type Handle<T>');

    // Arity mismatch -> E204; mismatched instantiation Handle<String> vs Handle<Int> -> E205
    const arityErrs = checkDiags({
      'bad_opaque.canon': `canon 1.0
area bad_opaque
pub opaque type Handle<T>
pub opaque type PlainOpaque
port P because "bad arity" {
  op a(x: Handle) -> Result<Int, String> because "missing arg"
  op b(x: Handle<String, Int>) -> Result<Int, String> because "too many args"
  op c(x: PlainOpaque<String>) -> Result<Int, String> because "unexpected arg"
}
pub workflow mismatch(h: Handle<Int>) -> Handle<String> because "wrong arg type" {
  return h
}
`,
    });
    expect(arityErrs.filter(d => d.code === 'E204').length).toBe(3);
    expect(arityErrs.some(d => d.code === 'E205')).toBe(true);

    const program = compileSpecs({ 'wf_opaque.canon': OPAQUE_SPEC });

    // TS & JS (strict checkJs)
    const tsFiles = compileTsFamily(program, { features: ['app', 'port'], defaultOutDir: 'gen', codegen: { runtime_roots: ['wf_opaque'], exports: 'auto' } });
    const jsFiles = emitJsFromProgram(program, { features: ['app', 'port'], defaultOutDir: 'gen', codegen: { runtime_roots: ['wf_opaque'], exports: 'auto' } });
    const jsErrs = typecheckEmittedJsFiles(jsFiles);
    if (jsErrs.length > 0) throw new Error(`2C JS checkJs failed:\n${jsErrs.join('\n')}`);
    expect(jsErrs).toEqual([]);

    const dir = mkdtempSync(join(tmpdir(), 'canon-rc4-t2c-'));
    try {
      const tsRoot = join(dir, 'ts');
      const jsRoot = join(dir, 'js');
      writeFiles(tsRoot, tsFiles);
      writeFiles(jsRoot, jsFiles);
      const tsWf = (await import(pathToFileURL(join(tsRoot, tsFiles.find(f => f.path.includes('workflow'))!.path)).href)) as Record<string, (...a: unknown[]) => Promise<unknown>>;
      const jsWf = (await import(pathToFileURL(join(jsRoot, jsFiles.find(f => f.path.includes('workflow'))!.path)).href)) as Record<string, (...a: unknown[]) => Promise<unknown>>;

      const token = { opaqueBrand: 'secret-handle' };
      const deps = {
        ports: {
          wf_opaque: {
            Vault: {
              openStr: () => ({ ok: true, value: token }),
              touchStr: (h: unknown) => ({ ok: true, value: h === token ? 'matched' : 'wrong' }),
            },
          },
        },
      };
      expect(await tsWf.runRoundtripHandle!(deps, { name: 'k1' })).toEqual({ status: 'ok', value: { ok: true, value: token } });
      expect(await jsWf.runRoundtripHandle!(deps, { name: 'k1' })).toEqual({ status: 'ok', value: { ok: true, value: token } });

      // Python
      const pyFiles = compilePythonFamily(program, { features: ['app', 'port'], defaultOutDir: 'gen' });
      const pyRoot = join(dir, 'py');
      writeFiles(pyRoot, pyFiles);
      const pyWfFile = pyFiles.find(f => f.path.includes('workflow'))!;
      const pyPortFile = pyFiles.find(f => f.path.includes('ports'))!;
      const pyDriver = `
import asyncio, sys
sys.path.insert(0, ${JSON.stringify(join(pyRoot, dirname(pyWfFile.path)))})
import ${pyPortFile.path.split('/').pop()!.replace(/\.py$/, '')} as ports_mod
import ${pyWfFile.path.split('/').pop()!.replace(/\.py$/, '')} as wf

sentinel = object()
class Vault:
    def open_str(self, name): return {"ok": True, "value": sentinel}
    def touch_str(self, h): assert h is sentinel; return {"ok": True, "value": "ok"}
class Area:
    Vault = Vault()
class Ports:
    wf_opaque = Area()
class Deps:
    ports = Ports()

async def main():
    r = await wf.run_roundtrip_handle(Deps(), "k1")
    assert r.status == "ok" and r.value["ok"] is True and r.value["value"] is sentinel
    print("PY_2C_OK")

asyncio.run(main())
`;
      const pyRes = spawnSync('python3', ['-c', pyDriver], { encoding: 'utf8' });
      if (pyRes.status !== 0) throw new Error(`Python 2C failed:\n${pyRes.stderr}\n${pyRes.stdout}`);
      expect(pyRes.stdout.trim()).toBe('PY_2C_OK');

      // Rust (-D warnings across app + port + workflow!)
      const rsEmitted = compileRustFamily(program, { features: ['app', 'port'], defaultOutDir: 'gen' });
      const rsFiles: { path: string; content: string }[] = [];
      const mods: string[] = [];
      for (const f of rsEmitted) {
        const base = f.path.split('/').pop()!;
        const modName =
          base === '_runtime.canon.rs'
            ? '_runtime'
            : base
                .replace(/\.workflows\.canon\.rs$/, '_workflows')
                .replace(/\.ports\.canon\.rs$/, '_ports')
                .replace(/\.canon\.rs$/, '');
        rsFiles.push({ path: `${modName}.rs`, content: f.content });
        mods.push(`mod ${modName};`);
      }
      const mainRs = `${mods.map(m => (m.includes('_ports') ? `#[allow(dead_code)] ${m}` : m)).join('\n')}
struct RawVault;
impl wf_opaque_ports::VaultPort for RawVault {
    fn open_str(&mut self, name: String) -> Result<wf_opaque_ports::Handle__String, String> { Ok(format!("p:{name}")) }
    fn touch_str(&mut self, h: wf_opaque_ports::Handle__String) -> Result<String, String> { Ok(h) }
}
struct VaultDeps;
impl wf_opaque_workflows::RoundtripHandleDeps for VaultDeps {
    fn port_wf_opaque_vault_open_str(&mut self, name: String) -> Result<wf_opaque::Handle__String, String> { Ok(_runtime::WireValue::Str(format!("h:{name}"))) }
    fn port_wf_opaque_vault_touch_str(&mut self, h: wf_opaque::Handle__String) -> Result<String, String> { Ok(format!("{h:?}")) }
}
fn main() {
    let mut g = wf_opaque_ports::GuardedVaultPort::new(RawVault);
    let ph = g.open_str("k1".to_string()).unwrap().unwrap();
    assert_eq!(g.touch_str(ph).unwrap().unwrap(), "p:k1");
    let mut d = VaultDeps;
    let out = wf_opaque_workflows::run_roundtrip_handle(&mut d, "k1");
    assert_eq!(out, wf_opaque_workflows::WorkflowOutcome::Ok(Ok(_runtime::WireValue::Str("h:k1".to_string()))));
    println!("RS_2C_OK");
}
`;
      const rsRes = await runRustGeneratedModule({ files: rsFiles, mainRs });
      if (!rsRes.compileOk || rsRes.runStatus !== 0) throw new Error(`Rust 2C failed:\n${rsRes.compileOutput}\n${rsRes.stderr}`);
      expect(rsRes.stdout.trim()).toBe('RS_2C_OK');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test('Review #140 regressions: unbound refusing sub-workflow (E832), Set ordering (TS/JS/Py), custom workflow suffix/imports, cross-area port state, and Markdown Handle<T>', async () => {
    // 1. #139-2: Sub-workflow containing an unbound refusing action (! Err) must be rejected with E832
    const unboundRefuseSpec = `canon 1.0
area wf_unbound_ref

enum Err = | boom

action may_fail() -> Unit ! Err
  because "Refusing action." {
  refuse when true => boom
}

workflow sub_fail() -> Int
  because "Steps refusing action without binding." {
  step may_fail()
  return 1
}

pub workflow caller() -> Int
  because "Steps sub_fail." {
  step x = sub_fail()
  return x
}
`;
    const refDiags = checkDiags({ 'wf_unbound_ref.canon': unboundRefuseSpec });
    expect(refDiags.some(d => d.code === 'E832' && d.message.includes('unbound refusing'))).toBe(true);

    // 2. #139-4: Set canonical ordering (Unicode code points in TS/JS, Option/Record Sets in Python)
    const setOrderSpec = `canon 1.0
area wf_set_order

pub record TagPair { k: String, v: Int }

state { seen: Int = 0 }

action tick() -> Unit
  because "Record one loop iteration." {
  state.seen := state.seen + 1
}

pub workflow collect_opt_set(xs: Set<Int?>) -> Int
  because "Iterate Set<Option<Int>> cleanly in Python." {
  for x in xs limit 8 {
    step tick()
  }
  return state.seen
}

pub workflow collect_rec_set(xs: Set<TagPair>) -> Int
  because "Iterate Set<Record> cleanly in Python." {
  for x in xs limit 8 {
    step tick()
  }
  return state.seen
}
`;
    const setProg = compileSpecs({ 'wf_set_order.canon': setOrderSpec });
    const pySetFiles = compilePythonFamily(setProg, { features: ['app'], defaultOutDir: 'gen' });

    const dir = mkdtempSync(join(tmpdir(), 'canon-rc4-140-t2-'));
    try {
      const pyRoot = join(dir, 'py');
      writeFiles(pyRoot, pySetFiles);

      // Direct verification of _wfCmp code-point ordering on supplementary plane via Set union inside workflow
      const unionOrderSpec = `canon 1.0
area wf_cp_ord
state { log: List<String> = [] }
action push_str(s: String) -> Unit
  because "Append observed string to log." {
  state.log := concat(state.log, [s])
}
pub workflow sort_two() -> List<String>
  because "Sort U+FF01 vs U+1F600 via Set union." {
  let s: Set<String> = {"😀"} union {"\uFF01"}
  for x in s limit 4 {
    step push_str(x)
  }
  return state.log
}
`;
      const uoProg = compileSpecs({ 'wf_cp_ord.canon': unionOrderSpec });
      const uoTs = compileTsFamily(uoProg, { features: ['app'], defaultOutDir: 'gen', codegen: { runtime_roots: ['wf_cp_ord'], exports: 'auto' } });
      const uoJs = emitJsFromProgram(uoProg, { features: ['app'], defaultOutDir: 'gen', codegen: { runtime_roots: ['wf_cp_ord'], exports: 'auto' } });
      expect(typecheckEmittedJsFiles(uoJs)).toEqual([]);
      writeFiles(join(dir, 'uo_ts'), uoTs);
      writeFiles(join(dir, 'uo_js'), uoJs);
      const uoTsFile = uoTs.find(f => f.path.includes('workflows'))!;
      expect(uoTsFile.content).toContain('codePointAt');
      const uoTsMod = await import(pathToFileURL(join(dir, 'uo_ts', uoTsFile.path)).href);
      const uoJsMod = await import(pathToFileURL(join(dir, 'uo_js', uoJs.find(f => f.path.includes('workflows'))!.path)).href);
      for (const mod of [uoTsMod, uoJsMod]) {
        const st = { wf_cp_ord: { log: [] as string[] } };
        const deps = {
          state: st,
          actions: { wf_cp_ord: { pushStr: (s: string) => { st.wf_cp_ord.log.push(s); } } },
        };
        expect(await mod.runSortTwo(deps)).toEqual({ status: 'ok', value: ['\uFF01', '😀'] });
      }

      // Python Set<Option<Int>> and Set<Record> must not raise TypeError in wf_for
      const pyWfFile = pySetFiles.find(f => f.path.includes('wf_set_order_workflows'))!;
      const pyDriver = `
import asyncio, sys
sys.path.insert(0, ${JSON.stringify(join(pyRoot, dirname(pyWfFile.path)))})
import ${pyWfFile.path.split('/').pop()!.replace(/\.py$/, '')} as wf

class AreaState:
    def __init__(self): self.seen = 0
class RootState:
    def __init__(self): self.wf_set_order = AreaState()
class AreaActions:
    def __init__(self, st): self._st = st
    def tick(self): self._st.wf_set_order.seen += 1
class Actions:
    def __init__(self, st): self.wf_set_order = AreaActions(st)
class Deps:
    def __init__(self):
        self.state = RootState()
        self.actions = Actions(self.state)

async def main():
    r1 = await wf.run_collect_opt_set(Deps(), [2, None, 1])
    assert r1.status == "ok" and r1.value == 3, f"opt set failed: {r1!r}"
    r2 = await wf.run_collect_rec_set(Deps(), [{"k": "b", "v": 2}, {"k": "a", "v": 1}])
    assert r2.status == "ok" and r2.value == 2, f"rec set failed: {r2!r}"
    print("PY_SET_OK")

asyncio.run(main())
`;
      const pyRun = spawnSync('python3', ['-c', pyDriver], { encoding: 'utf8' });
      expect(pyRun.status, `Python set sort failed:\n${pyRun.stderr}`).toBe(0);
      expect(pyRun.stdout.trim()).toBe('PY_SET_OK');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // 3. #139-6: Custom file_suffix + importsCfg honored in resolveCrossAreaWorkflowsFrom
    const crossSuffixProg = compileSpecs({
      'dep_s.canon': `canon 1.0
area dep_s
pub workflow ping() -> Int because "dep" { return 1 }
`,
      'main_s.canon': `canon 1.0
area main_s reads dep_s
pub workflow go() -> Int because "main" {
  step r = dep_s::ping()
  return r
}
`,
    });
    const customTs = compileTsFamily(crossSuffixProg, {
      features: ['app'],
      defaultOutDir: 'gen',
      codegen: {
        file_suffix: '.gen.ts',
        areas: { dep_s: 'pkg_dep', main_s: 'pkg_main' },
        imports: { dep_s: '@acme/dep-s' },
        runtime_roots: ['dep_s', 'main_s'],
        exports: 'auto',
      },
    });
    const mainWfCustom = customTs.find(f => f.path.includes('main_s.workflows.gen.ts'))!;
    expect(mainWfCustom).toBeDefined();
    expect(mainWfCustom.content).toContain('@acme/dep-s/dep_s.workflows.gen.ts');

    // 4. #139-7: Cross-area wf_step_port resolves owner area state cleanly (not root state)
    const crossPortProg = compileSpecs({
      'owner_p.canon': `canon 1.0
area owner_p
state { gate: Int = 7 }
pub port GatePort because "Owner gate port." {
  op verify(v: Int) -> Result<Int, String>
    requires v > 0
    because "Positive input required."
}
pub workflow owner_verify(v: Int) -> Result<Int, String>
  because "Calls owner_p GatePort." {
  step r = GatePort.verify(v)
  return r
}
`,
      'caller_p.canon': `canon 1.0
area caller_p reads owner_p
state { gate: Int = 999 }
pub workflow run_verify(v: Int) -> Result<Int, String>
  because "Steps cross-area sub-workflow that invokes owner_p GatePort." {
  step r = owner_p::owner_verify(v)
  return r
}
`,
    });
    const cpArea = crossPortProg.areas.get('caller_p')!;
    const cpWf = getOrLowerArea(cpArea, crossPortProg).workflows!.find(w => w.name === 'run_verify')!;
    const cpInit = mustInitState(cpArea, crossPortProg);
    const cpOk = executeWorkflow(cpWf, [{ kind: 'int', value: 7n }], cpInit, cpArea, crossPortProg, () => ({
      kind: 'result',
      ok: true,
      value: { kind: 'int', value: 7n },
    }));
    expect(cpOk.status).toBe('ok');
    const cpFail = executeWorkflow(cpWf, [{ kind: 'int', value: 0n }], cpInit, cpArea, crossPortProg, () => ({
      kind: 'result',
      ok: true,
      value: { kind: 'int', value: 0n },
    }));
    expect(cpFail.status).toBe('error');

    // 5. #138-7: Markdown renders <T> on generic opaque type Handle<T> across all target surfaces
    const mdOpaqueProg = compileSpecs({
      'md_op.canon': `canon 1.0
area md_op
pub opaque type Handle<T>
`,
    });
    const mdArea = mdOpaqueProg.areas.get('md_op')!;
    const mdTs = generateMarkdownForArea(mdArea, mdOpaqueProg, { audience: 'dev', lang: 'ts' });
    const mdJs = generateMarkdownForArea(mdArea, mdOpaqueProg, { audience: 'dev', lang: 'js' });
    const mdPy = generateMarkdownForArea(mdArea, mdOpaqueProg, { audience: 'dev', lang: 'python' });
    const mdRs = generateMarkdownForArea(mdArea, mdOpaqueProg, { audience: 'dev', lang: 'rust' });
    expect(mdTs).toContain('### Handle<T>');
    expect(mdTs).toContain('export type Handle<T> = string');
    expect(mdJs).toContain('@template T');
    expect(mdPy).toContain('type Handle[T] = Any');
    expect(mdRs).toContain('pub struct Handle<T>(pub String, std::marker::PhantomData<T>);');
  }, 60_000);
});
