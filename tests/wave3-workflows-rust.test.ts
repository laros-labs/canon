import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkProgram, parse } from '../src/core/index.ts';
import { getOrLowerArea } from '../src/core/ir/lower.ts';
import { compileRustFamily } from '../src/targets/rust/family.ts';
import { generateRustWorkflowModule } from '../src/targets/rust/codegen/workflow-emit.ts';

function compileSpec(src: string, file: string) {
  const parsed = parse(src, file, { checkFileName: false });
  expect(parsed.ast).not.toBeNull();
  expect(parsed.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  const checked = checkProgram([{ file, ast: parsed.ast! }]);
  expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  return checked.program;
}

function runRust(files: Readonly<Record<string, string>>, mainRs: string): void {
  const dir = mkdtempSync(join(tmpdir(), 'canon-w3b-rs-'));
  try {
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(dir, name), content, 'utf8');
    }
    writeFileSync(join(dir, 'main.rs'), mainRs, 'utf8');
    const bin = join(dir, 'w3b_bin');
    execFileSync('rustc', ['--edition', '2024', '-D', 'warnings', join(dir, 'main.rs'), '-o', bin], {
      cwd: dir,
      encoding: 'utf8',
      stdio: 'pipe',
    });
    execFileSync(bin, [], { cwd: dir, encoding: 'utf8', stdio: 'pipe' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('Rust Wave 3B: wf_match, wf_step_sleep, and opaque passthrough', () => {
  test('wf_match, step sleep(ms & Duration), and opaque Payload passthrough compile with -D warnings and execute', () => {
    const spec = `
canon 1.0

area send_ladder

pub opaque type Payload

pub enum SendErr = rate_limit | bad_request

pub type SendOutcome = delivered(Payload) | failed(SendErr)

pub type WaitMs = Int(min: 0, max: 10000)

port ModelPort
  because "Calls an external model provider returning an opaque payload."
{
  op send(prompt: String) -> Result<Payload, SendErr>
    because "Sends a prompt and returns opaque payload or send error."
}

pub workflow execute_send(prompt: String, jitter_ms: WaitMs, pause: Duration) -> SendOutcome
  because "Retries rate_limit with sleep, passes opaque Payload cleanly, and uses nested wf_match."
{
  step r1 = ModelPort.send(prompt)
  match r1 {
    | ok(let payload) => {
        return delivered(payload)
      }
    | err(let e) => {
        match e {
          | rate_limit => {
              step sleep(jitter_ms)
              step sleep(pause)
              step r2 = ModelPort.send(prompt)
              match r2 {
                | ok(let payload2) => return delivered(payload2)
                | err(let e2) => return failed(e2)
              }
            }
          | bad_request => return failed(bad_request)
        }
      }
  }
}

pub workflow no_sleep_echo(prompt: String) -> Result<Payload, SendErr>
  because "Workflow without step sleep omits sleep from its Deps trait."
{
  step r = ModelPort.send(prompt)
  return r
}
`;
    const program = compileSpec(spec, 'send_ladder.canon');
    const emitted = compileRustFamily(program, { features: ['app'] });

    const rtFile = emitted.find(f => f.path.endsWith('_runtime.canon.rs'))!;
    const appFile = emitted.find(f => f.path.endsWith('send_ladder.canon.rs'))!;
    const wfFile = emitted.find(f => f.path.endsWith('send_ladder.workflows.canon.rs'))!;
    expect(rtFile).toBeDefined();
    expect(appFile).toBeDefined();
    expect(wfFile).toBeDefined();

    // Clean crate header
    expect(wfFile.content).toContain('#![allow(dead_code)]');
    expect(wfFile.content).not.toContain('unused_parens');
    expect(wfFile.content).not.toContain('unused_variables');

    // `sleep` appears ONLY on `ExecuteSendDeps`, NOT on `NoSleepEchoDeps`
    const execTrait = wfFile.content.slice(wfFile.content.indexOf('pub trait ExecuteSendDeps'), wfFile.content.indexOf('pub fn run_execute_send'));
    const noSleepTrait = wfFile.content.slice(wfFile.content.indexOf('pub trait NoSleepEchoDeps'), wfFile.content.indexOf('pub fn run_no_sleep_echo'));
    expect(execTrait).toContain('fn sleep(&mut self, ms: i64);');
    expect(noSleepTrait).not.toContain('fn sleep(');

    // `opaque type Payload` preserved in signatures (not flattened to `String` or raw `WireValue`)
    expect(wfFile.content).toContain('Result<Payload, SendErr>');
    expect(wfFile.content).toContain('.total_millis as i64');

    // No unreachable! needed for exhaustive match
    expect(wfFile.content).not.toContain('unreachable!');

    runRust(
      {
        '_runtime.rs': rtFile.content,
        'send_ladder.rs': appFile.content,
        'send_ladder_workflows.rs': wfFile.content,
      },
      `
mod _runtime;
mod send_ladder;
mod send_ladder_workflows;

use _runtime::{CanonDuration, WireValue};
use send_ladder::{Payload, SendErr, SendOutcome};
use send_ladder_workflows::{ExecuteSendDeps, NoSleepEchoDeps, WorkflowOutcome, run_execute_send, run_no_sleep_echo};

struct MockDeps {
    calls: usize,
    sleeps: Vec<i64>,
    fail_first: bool,
}

impl ExecuteSendDeps for MockDeps {
    fn port_send_ladder_model_port_send(&mut self, prompt: String) -> Result<Payload, SendErr> {
        self.calls += 1;
        if self.fail_first && self.calls == 1 {
            Err(SendErr::RateLimit)
        } else {
            Ok(WireValue::Str(format!("reply:{prompt}")))
        }
    }
    fn sleep(&mut self, ms: i64) {
        self.sleeps.push(ms);
    }
}

impl NoSleepEchoDeps for MockDeps {
    fn port_send_ladder_model_port_send(&mut self, prompt: String) -> Result<Payload, SendErr> {
        Ok(WireValue::Str(format!("echo:{prompt}")))
    }
}

fn main() {
    // 1. Rate-limited first attempt -> sleeps jitter_ms + pause.total_millis -> retries -> delivers Payload
    let mut deps = MockDeps { calls: 0, sleeps: vec![], fail_first: true };
    let pause = CanonDuration { total_millis: 500 };
    let out = run_execute_send(&mut deps, "hi", 125, pause);
    assert_eq!(out, WorkflowOutcome::Ok(SendOutcome::Delivered(WireValue::Str("reply:hi".into()))));
    assert_eq!(deps.calls, 2);
    assert_eq!(deps.sleeps, vec![125, 500]);

    // 2. Immediate success -> zero sleeps
    let mut ok_deps = MockDeps { calls: 0, sleeps: vec![], fail_first: false };
    let out2 = run_execute_send(&mut ok_deps, "yo", 125, pause);
    assert_eq!(out2, WorkflowOutcome::Ok(SendOutcome::Delivered(WireValue::Str("reply:yo".into()))));
    assert_eq!(ok_deps.calls, 1);
    assert!(ok_deps.sleeps.is_empty());

    // 3. No-sleep workflow passes opaque Payload through cleanly
    let mut ns_deps = MockDeps { calls: 0, sleeps: vec![], fail_first: false };
    let out3 = run_no_sleep_echo(&mut ns_deps, "ping");
    assert_eq!(out3, WorkflowOutcome::Ok(Ok(WireValue::Str("echo:ping".into()))));
}
`,
    );
  });

  test('wf_match unused binder prefixing and standalone mode compile cleanly with -D warnings', () => {
    const spec = `
canon 1.0

area standalone_wf

pub enum Mode = fast | slow

pub workflow pick(m: Mode, opt: Option<String>) -> Int
  because "Tests unused binder prefixing and standalone wf_match + sleep."
{
  match m {
    | fast => {
        match opt {
          | some(let unused_tag) => {
              step sleep(10)
              return 1
            }
          | none => return 0
        }
      }
    | slow => return 2
  }
}
`;
    const program = compileSpec(spec, 'standalone_wf.canon');
    const area = program.areas.get('standalone_wf')!;
    const irArea = getOrLowerArea(area, program);
    const { content } = generateRustWorkflowModule('standalone_wf', irArea.workflows ?? [], {
      area,
      program,
    });
    expect(content).toContain('Some(_)');
    expect(content).toContain('fn sleep(&mut self, ms: i64);');

    runRust(
      { 'standalone_wf.rs': content },
      `
mod standalone_wf;
use standalone_wf::{Mode, PickDeps, WorkflowOutcome, run_pick};

struct D(Vec<i64>);
impl PickDeps for D {
    fn sleep(&mut self, ms: i64) { self.0.push(ms); }
}

fn main() {
    let mut d = D(vec![]);
    assert_eq!(run_pick(&mut d, Mode::Fast, &Some("x".into())), WorkflowOutcome::Ok(1));
    assert_eq!(d.0, vec![10]);
    assert_eq!(run_pick(&mut d, Mode::Fast, &None), WorkflowOutcome::Ok(0));
    assert_eq!(run_pick(&mut d, Mode::Slow, &None), WorkflowOutcome::Ok(2));
}
`,
    );
  });
});
