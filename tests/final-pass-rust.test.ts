import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildEmitterProgramBundle } from '../src/core/emitter-sdk.ts';
import { checkProgram, parse, parseCanonConfig } from '../src/core/index.ts';
import { rustFamilyEmitter } from '../src/targets/rust/family.ts';
import { runLiveRustAdapterChecks } from '../src/targets/rust/rs-runner-adapters.ts';

function compileSpec(source: string) {
  const m = /^\s*area\s+([A-Za-z0-9_]+)/m.exec(source);
  const fileName = m ? `${m[1]}.canon` : 'test.canon';
  const parsed = parse(source, fileName);
  expect(parsed.diagnostics).toEqual([]);
  const checked = checkProgram([parsed.ast!]);
  const errors = checked.diagnostics.filter(d => d.severity === 'error');
  expect(errors).toEqual([]);
  return checked.program;
}

function runRustCheck(files: Record<string, string>, mainRs: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'canon-f1-rs-'));
  try {
    for (const [p, content] of Object.entries(files)) {
      writeFileSync(join(dir, p), content, 'utf8');
    }
    writeFileSync(join(dir, 'main.rs'), mainRs, 'utf8');
    const bin = join(dir, 'out_bin');
    execFileSync('rustc', ['--edition', '2024', '-D', 'warnings', join(dir, 'main.rs'), '-o', bin], {
      env: { ...process.env, TMPDIR: '/tmp' },
      stdio: 'pipe',
    });
    return execFileSync(bin, [], { encoding: 'utf8', env: { ...process.env, TMPDIR: '/tmp' } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('Final pass Slice F1: Rust target fixes', () => {
  test('Point 5a: unconstrained empty collections, parens, and comparisons compile with -D warnings', () => {
    const prog = compileSpec(`canon 1.0
area empty_ops

pub rule empty_checks() -> Bool because "Verify unconstrained empty ops compile and evaluate cleanly."
  = (len(concat([], [])) == 0)
    and (len(slice([], 0, 1)) == 0)
    and (len(list_take([], 1)) == 0)
    and (len(flatten([])) == 0)
    and (size(union_all([])) == 0)
    and ([] == [])
    and ({} == {})
    and (none == none)
    and (not (1 in map_empty()))
    and (1 not in map_empty())
    and (not (1 in []))
    and (size({1} union {2}) == 2)
    and (size({1, 2} inter {2, 3}) == 1)
    and (size({1, 2} diff {2}) == 1)
`);
    const bundle = buildEmitterProgramBundle(prog, undefined, 'rust');
    const emitted = rustFamilyEmitter.emitProgram!({ bundle, options: { features: ['app'], out_dir: '' } });
    const files: Record<string, string> = {};
    for (const f of emitted) files[f.path.replace('.canon.rs', '.rs')] = f.content;

    const out = runRustCheck(
      files,
      `
#[path = "_runtime.rs"]
mod _runtime;
#[path = "empty_ops.rs"]
mod empty_ops;
fn main() {
    assert!(empty_ops::fn_empty_checks());
    println!("EMPTY_OPS_OK");
}
`,
    );
    expect(out.trim()).toBe('EMPTY_OPS_OK');
  });

  test('Point 2: Rust workflows support default result binder, unit fallthrough, deps/input params, multi-type refuse, named union variants, and importTypesFrom', () => {
    const prog = compileSpec(`canon 1.0
area wf_edge

pub enum ErrCode = bad_input | quota_hit
pub type Event = | created { id: String, count: Int } | done

state {
  hits: Int = 0
}

action bump(deps: Int) -> Unit because "Increment hits by deps argument." {
  requires deps >= 0
  state.hits := state.hits + deps
}

query get_hits() -> Int because "Return current hit count." {
  return state.hits
}

pub workflow unit_wf(deps: Int, input: Int) -> Unit
  refuse when deps < 0 with "neg_deps" because "Reject negative deps count."
  refuse when input < 0 with 42 because "Reject negative input with integer code."
  ensures result == unit
  because "Unit workflow testing deps/input shadowing, default binder, multi-type refuse, and fallthrough return."
{
  step bump(deps)
  step h = get_hits()
}

pub workflow named_union_wf(id: String) -> Event
  because "Construct named-field union variant cleanly in Rust workflow."
{
  let ev = created { id: id, count: 3 }
  return ev
}
`);
    const bundle = buildEmitterProgramBundle(prog, undefined, 'rust');
    const emitted = rustFamilyEmitter.emitProgram!({ bundle, options: { features: ['app'], out_dir: '' } });
    const wfFile = emitted.find(f => f.path === 'wf_edge.workflows.canon.rs');
    expect(wfFile).toBeDefined();
    expect(wfFile!.content).toContain('use super::wf_edge::*;');
    expect(wfFile!.content).toContain('_wf_deps');
    expect(wfFile!.content).toContain('_wf_input');

    const files: Record<string, string> = {};
    for (const f of emitted) files[f.path.replace('.canon.rs', '.rs')] = f.content;
    const out = runRustCheck(
      files,
      `
#[path = "_runtime.rs"]
mod _runtime;
#[path = "wf_edge.rs"]
mod wf_edge;
#[path = "wf_edge.workflows.rs"]
mod wf_edge_workflows;

struct Mock { hits: i64 }
impl wf_edge_workflows::UnitWfDeps for Mock {
    fn action_wf_edge_bump(&mut self, arg0: i64) { self.hits += arg0; }
    fn query_wf_edge_get_hits(&mut self) -> i64 { self.hits }
}
impl wf_edge_workflows::NamedUnionWfDeps for Mock {}

fn main() {
    let mut m = Mock { hits: 0 };
    assert_eq!(
        wf_edge_workflows::run_unit_wf(&mut m, wf_edge_workflows::UnitWfInput { deps: 2, input: 1 }),
        wf_edge_workflows::WorkflowOutcome::Ok(())
    );
    assert_eq!(m.hits, 2);
    assert_eq!(
        wf_edge_workflows::run_unit_wf(&mut m, wf_edge_workflows::UnitWfInput { deps: -1, input: 1 }),
        wf_edge_workflows::WorkflowOutcome::Refused("neg_deps".to_string())
    );
    assert_eq!(
        wf_edge_workflows::run_unit_wf(&mut m, wf_edge_workflows::UnitWfInput { deps: 1, input: -1 }),
        wf_edge_workflows::WorkflowOutcome::Refused("42".to_string())
    );
    assert_eq!(
        wf_edge_workflows::run_named_union_wf(&mut m, wf_edge_workflows::NamedUnionWfInput { id: "ev1".to_string() }),
        wf_edge_workflows::WorkflowOutcome::Ok(wf_edge::Event::Created { id: "ev1".to_string(), count: 3 })
    );
    println!("WF_EDGE_OK");
}
`,
    );
    expect(out.trim()).toBe('WF_EDGE_OK');
  });

  test('Point 6: rustFamilyEmitter maps port -> feat_port, accurate routedToWorkspace, and scopes lockKey on explicit out_dir', () => {
    const prog = compileSpec('canon 1.0\narea meta_rs\npub rule id(x: Int) -> Int because "Return input unchanged." = x\n');

    const emptyCfg = parseCanonConfig('[project]\nspec_version = "1.0"\ntarget = "rust"\n[codegen.rust]\n');
    const emptyRes = rustFamilyEmitter.resolveOptions!({ config: emptyCfg, program: prog });
    expect(emptyRes.routedToWorkspace).toBe(false);
    expect(emptyRes.lockKey).toBe('rust');

    const routedCfg = parseCanonConfig('[project]\nspec_version = "1.0"\ntarget = "rust"\n[codegen.rust]\nout_dir = "src/gen"\nfeatures = ["app", "port"]\n');
    const routedRes = rustFamilyEmitter.resolveOptions!({ config: routedCfg, program: prog });
    expect(routedRes.routedToWorkspace).toBe(true);
    expect(routedRes.lockKey).toBe('rust');

    const explicitRes = rustFamilyEmitter.resolveOptions!({
      config: routedCfg,
      program: prog,
      usedExplicitOutDir: true,
      cliOutDir: 'tmp/out',
    });
    expect(explicitRes.routedToWorkspace).toBe(false);
    expect(explicitRes.lockKey).toBe('rust:app,port');
  });

  test('Point 5b: Rust query replay fails closed on decode Err and handles requires-guarded queries cleanly', () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-f1-qreplay-'));
    try {
      const adPath = join(dir, 'adapter.rs');
      writeFileSync(
        adPath,
        `use super::qreplay_rs::*;
#[derive(Default)]
pub struct LiveAd { pub count: i64 }
impl LiveAd {
    pub fn new() -> Self { Self { count: 0 } }
    pub fn step_action(&mut self, op: &ActionInput) -> (ActionOutcome, Vec<(String, String)>) {
        match op {
            ActionInput::Add { delta } => {
                self.count += *delta;
                (ActionOutcome::Add(()), vec![])
            }
        }
    }
    pub fn run_query(&self, q: &QueryInput) -> QueryOutcome {
        match q {
            QueryInput::ReadPositive {} => QueryOutcome::ReadPositive(self.count),
        }
    }
    pub fn project_state(&self) -> QreplayRsState { QreplayRsState { count: self.count } }
}
`,
        'utf8',
      );
      const spec = `canon 1.0
area qreplay_rs
  binds adapter live_ad for rust = "./adapter.rs"::LiveAd

state {
  count: Int = 0
}

action add(delta: Int) -> Unit because "Add delta to count." {
  state.count := state.count + delta
}

query read_positive() -> Int because "Read positive count when available." {
  requires state.count >= 0
  return state.count
}

example "add then query" because "Verify query replay with requires guard." {
  step add(5)
  step r = read_positive()
  expect r == 5
}
`;
      const specPath = join(dir, 'qreplay_rs.canon');
      writeFileSync(specPath, spec, 'utf8');
      const parsed = parse(spec, specPath);
      expect(parsed.diagnostics).toEqual([]);
      const checked = checkProgram([parsed.ast!]);
      expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
      const prog = checked.program;
      const area = prog.areas.get('qreplay_rs')!;
      const bundle = buildEmitterProgramBundle(prog, undefined, 'rust');
      const emitted = rustFamilyEmitter.emitProgram!({ bundle, options: { features: ['app', 'oracle'], out_dir: '' } });
      const runtimeRs = emitted.find(f => f.path === '_runtime.canon.rs')?.content ?? '';
      const oracleCode = emitted.find(f => f.path === 'qreplay_rs.oracle.canon.rs')?.content ?? '';
      const outcome = runLiveRustAdapterChecks({
        area,
        program: prog,
        workspaceRoot: dir,
        runtimeRs,
        oracleCode,
        seed: 42,
      });
      expect(outcome.diagnostics).toEqual([]);
      expect(outcome.queriesRun).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
