import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { CodecOptions } from '../src/core/config-codec.ts';
import { buildEmitterProgramBundle } from '../src/core/emitter.ts';
import {
  aggregateV8CodeCoverage,
  checkProgram,
  format,
  formatCodeCoverageLcov,
  isPureBarrelSource,
  parse,
  parseCanonConfig,
  type CheckedFileInput,
} from '../src/core/index.ts';
import { getOrLowerArea } from '../src/core/ir/lower.ts';
import { createRuntimeInitialState } from '../src/core/runtime/state.ts';
import { executeWorkflow } from '../src/core/workflow/eval.ts';
import { emitJsFromProgram } from '../src/targets/js/index.ts';
import { emitTsFamilyFromBundle } from '../src/targets/ts/family.ts';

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

function runTsc(args: string[]): void {
  const tscBin = join(process.cwd(), 'node_modules/.bin/tsc');
  if (!existsSync(tscBin)) return;
  const res = spawnSync(tscBin, args, { encoding: 'utf8' });
  expect(res.status, `tsc failed:\n${res.stdout}\n${res.stderr}`).toBe(0);
}

describe('Wave 3A: workflow ergonomics, opaque passthrough, and barrel coverage', () => {
  test('#1 wf_match: parse, format round-trip idempotency, E302 exhaustiveness, and by priority', () => {
    const src = `canon 1.0
area wf_match_fmt

type JobOutcome =
  | done(Int)
  | retry(Int)
  | failed(String)

pub workflow handle_job(outcome: JobOutcome, flag: Bool) -> Int
  because "Exercise statement-level match with single-stmt, block, and nested match arms."
{
  match outcome {
    | done(let n) => return n
    | retry(let wait_ms) => {
        match flag {
          | true => {
              let boosted = wait_ms + 10
              return boosted
            }
          | false => return wait_ms
        }
      }
    | failed(_) => return 0
  }
}

pub workflow handle_priority(outcome: JobOutcome) -> Int
  because "by priority allows non-exhaustive matches."
{
  match by priority outcome {
    | done(let n) => return n
    | _ => return -1
  }
}
`;
    const parsed = parseOk(src, 'wf_match_fmt.canon');
    checkOk([parsed]);

    const fmt1 = format(parsed.ast);
    const reparsed = parseOk(fmt1, 'wf_match_fmt.canon');
    checkOk([reparsed]);
    const fmt2 = format(reparsed.ast);
    expect(fmt2).toBe(fmt1);

    // Non-exhaustive match without `by priority` must fail with E302.
    const badSrc = `canon 1.0
area wf_match_bad

enum Color = | red | green | blue

pub workflow pick(c: Color) -> Int
  because "Missing blue arm should emit E302."
{
  match c {
    | red => return 1
    | green => return 2
  }
}
`;
    const badParsed = parseOk(badSrc, 'wf_match_bad.canon');
    const badChecked = checkProgram([badParsed]);
    expect(badChecked.diagnostics.some(d => d.code === 'E302')).toBe(true);
  });

  test('#1 + #4 Core executeWorkflow: wf_match scope restoration, wf_step_sleep elapsedMs, pause/resume, negative ms error', () => {
    const src = `canon 1.0
area wf_core_eval

type WaitMs = Int where self >= 0

type Reply =
  | ok_reply(Int)
  | delay_reply(WaitMs)

port TimerPort because "External timer service." {
  @read_only
  op fetch(id: Int) -> Result<Reply, String>
    because "Fetch next reply."
}

pub workflow run_flow(id: Int, dur: Duration) -> Int
  because "Verify wf_match lexical scoping and wf_step_sleep elapsedMs accumulation."
{
  let outer = 5
  step res = TimerPort.fetch(id)
  match res {
    | ok(let r) => {
        match r {
          | ok_reply(let v) => {
              step sleep(15)
              let inner = v + outer
              return inner
            }
          | delay_reply(let wait_ms) => {
              step sleep(wait_ms)
              step sleep(dur)
              return outer
            }
        }
      }
    | err(_) => return 0
  }
}

pub workflow bad_sleep(ms: Int) -> Int
  because "Negative sleep duration fails at runtime."
{
  step sleep(ms)
  return 0
}
`;
    const checked = checkOk([parseOk(src, 'wf_core_eval.canon')]);
    const area = checked.program.areas.get('wf_core_eval')!;
    const irArea = getOrLowerArea(area, checked.program);
    const runFlowWf = irArea.workflows!.find(w => w.name === 'run_flow')!;
    const badSleepWf = irArea.workflows!.find(w => w.name === 'bad_sleep')!;
    const initRes = createRuntimeInitialState(area, checked.program);
    if ('error' in initRes) throw new Error(initRes.error.message);
    const initState = initRes.state;

    const outOk = executeWorkflow(
      runFlowWf,
      [{ kind: 'int', value: 1n }, { kind: 'duration', ticks: 25n }],
      initState,
      area,
      checked.program,
      () => ({
        kind: 'result',
        ok: true,
        value: { kind: 'union', typeName: 'Reply', variant: 'ok_reply', ordinal: 0, args: [{ kind: 'int', value: 7n }] },
      }),
    );
    expect(outOk.status, outOk.status === 'error' ? outOk.message : '').toBe('ok');
    if (outOk.status === 'ok') {
      expect(outOk.value).toEqual({ kind: 'int', value: 12n });
      expect(outOk.elapsedMs).toBe(15n);
      expect(outOk.events.some(e => e.kind === 'sleep' && e.ms === 15n)).toBe(true);
    }

    // Pause after port step (step 0), then resume through two sleeps (WaitMs + Duration).
    const delayHandler = () => ({
      kind: 'result' as const,
      ok: true,
      value: {
        kind: 'union' as const,
        typeName: 'Reply',
        variant: 'delay_reply',
        ordinal: 1,
        args: [{ kind: 'int' as const, value: 40n }],
      },
    });
    const paused = executeWorkflow(
      runFlowWf,
      [{ kind: 'int', value: 2n }, { kind: 'duration', ticks: 25n }],
      initState,
      area,
      checked.program,
      delayHandler,
      { pauseAfterStep: 0 },
    );
    expect(paused.status).toBe('paused');
    if (paused.status === 'paused') {
      expect(paused.elapsedMs).toBe(0n);
      expect(paused.snapshot.elapsedMs).toBe(0n);
      const resumed = executeWorkflow(runFlowWf, [], paused.state, area, checked.program, delayHandler, {
        resumeFrom: paused.snapshot,
      });
      expect(resumed.status).toBe('ok');
      if (resumed.status === 'ok') {
        expect(resumed.value).toEqual({ kind: 'int', value: 5n });
        expect(resumed.elapsedMs).toBe(65n);
        expect(resumed.events.filter(e => e.kind === 'sleep').map(e => e.ms)).toEqual([40n, 25n]);
      }
    }

    // Negative sleep duration must return status: 'error'.
    const negOut = executeWorkflow(
      badSleepWf,
      [{ kind: 'int', value: -5n }],
      initState,
      area,
      checked.program,
      () => ({ kind: 'unit' }),
    );
    expect(negOut.status).toBe('error');

    // Non-Int/Duration argument must fail checking with E205.
    const badSleepTypeSrc = `canon 1.0
area wf_sleep_bad_type
pub workflow wrong_sleep(s: String) -> Int
  because "sleep rejects String."
{
  step sleep(s)
  return 0
}
`;
    const badSleepChk = checkProgram([parseOk(badSleepTypeSrc, 'wf_sleep_bad_type.canon')]);
    expect(badSleepChk.diagnostics.some(d => d.code === 'E205')).toBe(true);
  });

  test('#1 + #4 + #6 + #3: TS & JS codegen under strict tsc, checkJs, live execution, camelCase input, and opaque passthrough', async () => {
    const src = `canon 1.0
area wave3_full

opaque type Payload

enum ReplyStatus =
  | rs_ok
  | rs_retry

type ProviderReply =
  | got_payload(Payload)
  | retry_later(Int)

type WaitMs = Int where self >= 0

port ModelProviderPort because "External model provider boundary." {
  @read_only
  op send(prompt: String, jitter_ms: WaitMs) -> Result<Payload, String>
    because "Send prompt and return opaque payload."
}

pub workflow call_with_backoff(main_terms: String, jitter_ms: WaitMs) -> Result<Payload, String>
  because "Exercises wf_match, step sleep, camelCase workflow input, and nominal opaque Payload passthrough."
{
  step first_res = ModelProviderPort.send(main_terms, jitter_ms)
  match first_res {
    | ok(let payload) => return ok(payload)
    | err(_) => {
        step sleep(jitter_ms)
        step second_res = ModelProviderPort.send(main_terms, jitter_ms)
        return second_res
      }
  }
}

pub workflow no_sleep_wf(main_terms: String, status: ReplyStatus) -> Int
  because "Workflow without step sleep must NOT include sleep in its Deps interface."
{
  match status {
    | rs_ok => return 1
    | rs_retry => return 2
  }
}
`;
    const parsed = parseOk(src, 'wave3_full.canon');
    const fmt1 = format(parsed.ast);
    const fmt2 = format(parseOk(fmt1, 'wave3_full.canon').ast);
    expect(fmt2).toBe(fmt1);

    const checked = checkOk([parsed]);
    const codec: CodecOptions = {
      field_case: 'camel',
      int: 'number',
      option: 'undefined',
    };
    const codegenCfg = {
      features: ['app', 'port'] as const,
      enum_strip_prefix: true,
    };

    const tsBundle = buildEmitterProgramBundle(checked.program, undefined, 'ts');
    const tsFiles = emitTsFamilyFromBundle(tsBundle, { features: ['app', 'port'], codec, codegen: codegenCfg });
    const tsPorts = tsFiles.find(f => f.path.includes('ports') && f.path.includes('wave3_full'))!;
    const tsWf = tsFiles.find(f => f.path.includes('workflows') && f.path.includes('wave3_full'))!;
    expect(tsPorts).toBeDefined();
    expect(tsWf).toBeDefined();

    // #3 Opaque type preserved nominally (NOT degraded to unknown or string).
    expect(tsPorts.content).toContain('Payload');
    expect(tsPorts.content).not.toContain('CanonResult<unknown, string>');
    expect(tsWf.content).toContain('Payload');
    expect(tsWf.content).not.toContain('WorkflowOutcome<CanonResult<unknown, string>');

    // #6 camelCase workflow input keys and reads.
    expect(tsWf.content).toContain('readonly mainTerms: string;');
    expect(tsWf.content).toContain('readonly jitterMs:');
    expect(tsWf.content).toContain('_wf_input.mainTerms');
    expect(tsWf.content).toContain('_wf_input.jitterMs');

    // #4 Deps.sleep emitted ONLY on call_with_backoff, NOT on no_sleep_wf.
    const callDepsSection = tsWf.content.slice(
      tsWf.content.indexOf('export interface CallWithBackoffDeps'),
      tsWf.content.indexOf('export async function runCallWithBackoff'),
    );
    const noSleepDepsSection = tsWf.content.slice(
      tsWf.content.indexOf('export interface NoSleepWfDeps'),
      tsWf.content.indexOf('export async function runNoSleepWf'),
    );
    expect(callDepsSection).toContain('readonly sleep?: (ms: number) => Promise<void> | void;');
    expect(noSleepDepsSection).not.toContain('sleep');

    // JS family output also preserves camelCase input and sleep dep.
    const jsFiles = emitJsFromProgram(checked.program, { features: ['app', 'port'], codec, codegen: codegenCfg });
    const jsWf = jsFiles.find(f => f.path.includes('workflows') && f.path.includes('wave3_full'))!;
    expect(jsWf).toBeDefined();
    expect(jsWf.content).toContain('_wf_input.mainTerms');
    expect(jsWf.content).toContain('_wf_input.jitterMs');
    expect(jsWf.content).toContain('await _wfSleep(_wf_deps.sleep, ');

    const tsDir = mkdtempSync(join(tmpdir(), 'canon-wave3a-ts-'));
    const jsDir = mkdtempSync(join(tmpdir(), 'canon-wave3a-js-'));
    try {
      for (const f of tsFiles) writeFileSync(join(tsDir, f.path), f.content, 'utf8');
      for (const f of jsFiles) writeFileSync(join(jsDir, f.path), f.content, 'utf8');

      // Typecheck emitted TS strictly.
      runTsc([
        '--noEmit',
        '--strict',
        '--target',
        'ES2022',
        '--module',
        'ESNext',
        '--moduleResolution',
        'bundler',
        '--allowImportingTsExtensions',
        ...tsFiles.filter(f => f.path.endsWith('.ts')).map(f => join(tsDir, f.path)),
      ]);

      // Typecheck emitted JS with checkJs.
      runTsc([
        '--noEmit',
        '--strict',
        '--allowJs',
        '--checkJs',
        '--target',
        'ES2022',
        '--module',
        'ESNext',
        '--moduleResolution',
        'bundler',
        ...jsFiles.filter(f => f.path.endsWith('.js') || f.path.endsWith('.d.ts')).map(f => join(jsDir, f.path)),
      ]);

      // Execute emitted TS workflow live via Bun import.
      const mod = await import(pathToFileURL(join(tsDir, tsWf.path)).href);
      const slept: number[] = [];
      let calls = 0;
      const out = await mod.runCallWithBackoff(
        {
          ports: {
            wave3_full: {
              ModelProviderPort: {
                send: async (prompt: string, jitter: number) => {
                  calls += 1;
                  expect(prompt).toBe('canon');
                  expect(jitter).toBe(25);
                  return calls === 1 ? { ok: false, value: 'rate_limit' } : { ok: true, value: { opaqueId: 'p1' } };
                },
              },
            },
          },
          sleep: async (ms: number) => {
            slept.push(ms);
          },
        },
        { mainTerms: 'canon', jitterMs: 25 },
      );
      expect(out).toEqual({ status: 'ok', value: { ok: true, value: { opaqueId: 'p1' } } });
      expect(slept).toEqual([25]);
      expect(calls).toBe(2);

      const noSleepOut = await mod.runNoSleepWf({}, { mainTerms: 'x', status: 'retry' });
      expect(noSleepOut).toEqual({ status: 'ok', value: 2 });
    } finally {
      rmSync(tsDir, { recursive: true, force: true });
      rmSync(jsDir, { recursive: true, force: true });
    }
  });

  test('#8b isPureBarrelSource excludes pure re-export barrels across V8, directFiles, allOwnedFiles, and LCOV', () => {
    const barrelA = `// Public barrel\nexport * from './alpha.ts';\nexport { beta } from './beta.ts';\nexport type { Gamma } from './gamma.ts';\n`;
    const barrelB = `export type { OnlyType } from './types.ts';\nexport interface LocalShape { id: string }\n`;
    const barrelC = `export * as utils from './utils.ts';\n`;
    const realFile = `export function compute(x: number): number {\n  return x + 1;\n}\n`;
    const mixedFile = `export { helper } from './helper.ts';\nexport const ANSWER = 42;\n`;

    expect(isPureBarrelSource(barrelA)).toBe(true);
    expect(isPureBarrelSource(barrelB)).toBe(true);
    expect(isPureBarrelSource(barrelC)).toBe(true);
    expect(isPureBarrelSource(realFile)).toBe(false);
    expect(isPureBarrelSource(mixedFile)).toBe(false);
    expect(isPureBarrelSource('')).toBe(false);

    const spec = `canon 1.0\narea pkg\n  owns code "src/pkg/"\npub rule id(x: Int) -> Int because "Identity." = x\n`;
    const chk = checkOk([parseOk(spec, 'pkg.canon')]);
    const cfg = parseCanonConfig('[project]\n');

    const report = aggregateV8CodeCoverage({
      payloads: [
        {
          result: [
            {
              url: 'file:///ws/src/pkg/index.ts',
              functions: [{ functionName: '', ranges: [{ startOffset: 0, endOffset: barrelA.length, count: 0 }], isBlockCoverage: true }],
            },
            {
              url: 'file:///ws/src/pkg/compute.ts',
              functions: [{ functionName: 'compute', ranges: [{ startOffset: 0, endOffset: realFile.length, count: 1 }], isBlockCoverage: true }],
            },
          ],
        },
      ],
      directFiles: [
        { file: 'src/pkg/direct_barrel.ts', lineHits: { 1: 0, 2: 0 } },
      ],
      fileSources: new Map([
        ['src/pkg/index.ts', barrelA],
        ['src/pkg/direct_barrel.ts', barrelC],
        ['src/pkg/compute.ts', realFile],
      ]),
      allOwnedFiles: new Map([
        ['src/pkg/index.ts', barrelA],
        ['src/pkg/direct_barrel.ts', barrelC],
        ['src/pkg/unimported_barrel.ts', barrelB],
        ['src/pkg/mixed.ts', mixedFile],
        ['src/pkg/compute.ts', realFile],
      ]),
      workspaceRoot: '/ws',
      program: chk.program,
      config: cfg,
    });

    const files = report.areas.flatMap(a => a.files.map(f => f.file));
    expect(files).not.toContain('src/pkg/index.ts');
    expect(files).not.toContain('src/pkg/direct_barrel.ts');
    expect(files).not.toContain('src/pkg/unimported_barrel.ts');
    expect(files).toContain('src/pkg/compute.ts');
    expect(files).toContain('src/pkg/mixed.ts');

    const lcov = formatCodeCoverageLcov(report);
    expect(lcov).not.toContain('SF:src/pkg/index.ts');
    expect(lcov).not.toContain('SF:src/pkg/direct_barrel.ts');
    expect(lcov).not.toContain('SF:src/pkg/unimported_barrel.ts');
    expect(lcov).toContain('SF:src/pkg/compute.ts');
  });
});
