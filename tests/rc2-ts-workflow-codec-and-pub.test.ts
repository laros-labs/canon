import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { CodecOptions } from '../src/core/config-codec.ts';
import { buildEmitterProgramBundle, EmitterRegistry, emitWithRegistry } from '../src/core/emitter.ts';
import { checkProgram, parse, type CheckedFileInput } from '../src/core/index.ts';
import { emitJsFromProgram } from '../src/targets/js/index.ts';
import { emitTsFamilyFromBundle, tsFamilyEmitter } from '../src/targets/ts/family.ts';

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

describe('Slice RC2-A: TS/JS workflow codec parity (P0-1, P0-2, P0-3, P0-4)', () => {
  test('honors enum_strip_prefix, enum_variants, field_case=camel, Subset in/not in, and option=undefined under strict tsc & checkJs', async () => {
    const spec = parseOk(`canon 1.0
area delivery_rc2

enum SendState =
  | st_pending
  | st_retrying
  | st_done
  subset ActiveSend = st_pending | st_retrying

record AttemptInfo {
  attempts_made: Int
  last_failure: Option<String>
  retry_after_ms: Option<Int>
  state: SendState
}

pub workflow inspect_attempt(info: AttemptInfo, items: List<Int>) -> AttemptInfo
  because "Exercise enum stripping, camelCase fields, subset membership, and option=undefined."
{
  let is_active = info.state in ActiveSend
  let is_finished = info.state not in ActiveSend
  let status_score = match info.state {
    | st_pending => 1
    | st_retrying => 2
    | st_done => 3
  }
  let has_fail = is_some(info.last_failure)
  let next_fail = if is_active and has_fail then info.last_failure else none
  let next_retry = if is_active and status_score > 0 and (not is_finished) then first(items) else none
  let updated = info with {
    attempts_made: info.attempts_made + 1,
    last_failure: next_fail,
    retry_after_ms: next_retry,
  }
  return updated
}

pub workflow classify_state(s: SendState) -> Bool
  because "Direct subset membership check on enum parameter."
{
  return s in ActiveSend
}
`, 'delivery_rc2.canon');

    const checked = checkOk([spec]);
    const codec: CodecOptions = {
      field_case: 'camel',
      option: 'undefined',
      int: 'number',
    };
    const codegenCfg = {
      features: ['app'] as const,
      enum_strip_prefix: true,
    };

    const tsOut = emitWithRegistry(checked.program, new EmitterRegistry().register(tsFamilyEmitter), {
      targets: ['ts'],
      codec,
      targetOptions: { ts: { features: ['app'], codec, codegen: codegenCfg } },
    });
    const tsFiles = tsOut[0]!.files;
    const tsWf = tsFiles.find(f => f.path === 'delivery_rc2.workflows.canon.ts')!;
    expect(tsWf).toBeDefined();

    // P0-1: stripped enum literals (zero raw st_* literals)
    expect(tsWf.content).toContain('"pending"');
    expect(tsWf.content).toContain('"retrying"');
    expect(tsWf.content).toContain('"done"');
    expect(tsWf.content).not.toContain('"st_pending"');
    expect(tsWf.content).not.toContain('"st_retrying"');
    expect(tsWf.content).not.toContain('"st_done"');

    // P0-2: camelCase record fields
    expect(tsWf.content).toContain('attemptsMade');
    expect(tsWf.content).toContain('lastFailure');
    expect(tsWf.content).toContain('retryAfterMs');
    expect(tsWf.content).not.toContain('attempts_made');
    expect(tsWf.content).not.toContain('last_failure');
    expect(tsWf.content).not.toContain('retry_after_ms');

    // P0-3: subset membership lowered to member array literal, never type-only alias
    expect(tsWf.content).toContain('["pending", "retrying"].includes(');
    expect(tsWf.content).not.toContain('(ActiveSend).includes(');
    expect(tsWf.content).not.toContain('ActiveSend.includes(');

    // P0-4: option = "undefined" emits `undefined` for `none` and `!== undefined` checks
    expect(tsWf.content).not.toContain('? null');
    expect(tsWf.content).not.toContain(': null');
    expect(tsWf.content).toContain('undefined');

    // Also emit JS via emitJsFromProgram
    const jsFiles = emitJsFromProgram(checked.program, { codec, codegen: codegenCfg });
    const jsWf = jsFiles.find(f => f.path === 'delivery_rc2.workflows.canon.js')!;
    expect(jsWf).toBeDefined();
    expect(jsWf.content).not.toContain('"st_pending"');
    expect(jsWf.content).toContain('["pending", "retrying"].includes(');

    const dirTs = mkdtempSync(join(tmpdir(), 'canon-rc2-ts-'));
    const dirJs = mkdtempSync(join(tmpdir(), 'canon-rc2-js-'));
    try {
      for (const f of tsFiles) writeFileSync(join(dirTs, f.path), f.content, 'utf8');
      runTsc([
        '--strict', '--noEmit', '--allowImportingTsExtensions', '--target', 'ES2022', '--module', 'ESNext', '--moduleResolution', 'bundler',
        join(dirTs, 'delivery_rc2.workflows.canon.ts'),
      ]);

      for (const f of jsFiles) writeFileSync(join(dirJs, f.path), f.content, 'utf8');
      runTsc([
        '--allowJs', '--checkJs', '--strict', '--noEmit', '--target', 'ES2022', '--module', 'ESNext', '--moduleResolution', 'bundler',
        join(dirJs, 'delivery_rc2.workflows.canon.js'),
      ]);

      // Live runtime verification on emitted JS module
      const mod = await import(`${pathToFileURL(join(dirJs, 'delivery_rc2.workflows.canon.js')).href}?t=${Date.now()}`);
      expect(await mod.runClassifyState({}, { s: 'pending' })).toEqual({ status: 'ok', value: true });
      expect(await mod.runClassifyState({}, { s: 'retrying' })).toEqual({ status: 'ok', value: true });
      expect(await mod.runClassifyState({}, { s: 'done' })).toEqual({ status: 'ok', value: false });

      const activeRes = await mod.runInspectAttempt(
        {},
        {
          info: { attemptsMade: 1, lastFailure: 'timeout', retryAfterMs: undefined, state: 'retrying' },
          items: [250, 500],
        },
      );
      expect(activeRes).toEqual({
        status: 'ok',
        value: { attemptsMade: 2, lastFailure: 'timeout', retryAfterMs: 250, state: 'retrying' },
      });

      const doneRes = await mod.runInspectAttempt(
        {},
        {
          info: { attemptsMade: 3, lastFailure: 'boom', retryAfterMs: 100, state: 'done' },
          items: [250],
        },
      );
      expect(doneRes).toEqual({
        status: 'ok',
        value: { attemptsMade: 4, lastFailure: undefined, retryAfterMs: undefined, state: 'done' },
      });
    } finally {
      rmSync(dirTs, { recursive: true, force: true });
      rmSync(dirJs, { recursive: true, force: true });
    }
  });
});

describe('Slice RC2-A: P1-6 transitive public type closure for pub workflow & --area filter', () => {
  test('--area models emits the exact same transitive pub types as full codegen when pub workflow in another area references them', () => {
    const models = parseOk(`canon 1.0
area models_rc2

enum RouteKind =
  | rk_direct
  | rk_relay

record RouteEntry {
  kind: RouteKind
  hops: Int
}

pub type RouteId = String
`, 'models_rc2.canon');

    const workflows = parseOk(`canon 1.0
area workflows_rc2
  reads models_rc2

pub rule pick_kind(entry: models_rc2::RouteEntry) -> models_rc2::RouteKind
  because "Expose route kind."
  = entry.kind

pub workflow summarize_route(entry: models_rc2::RouteEntry) -> models_rc2::RouteKind
  because "Transitively references models_rc2::RouteEntry and models_rc2::RouteKind."
{
  return pick_kind(entry)
}
`, 'workflows_rc2.canon');

    const checked = checkOk([models, workflows]);
    const filteredProgram = {
      ...checked.program,
      areaOrder: checked.program.areaOrder.filter(a => a.areaName === 'models_rc2'),
    };
    const codegenCfg = {
      features: ['app'] as const,
      exports: 'pub_only' as const,
      enum_strip_prefix: true,
    };

    const fullBundle = buildEmitterProgramBundle(checked.program, undefined, 'ts');
    const partialBundle = buildEmitterProgramBundle(filteredProgram, undefined, 'ts');

    const fullFiles = emitTsFamilyFromBundle(fullBundle, { features: ['app'], codegen: codegenCfg });
    const partialFiles = emitTsFamilyFromBundle(partialBundle, { features: ['app'], codegen: codegenCfg });

    const fullModelsTypes = fullFiles.find(f => f.path === 'models_rc2.types.canon.ts')!;
    const partialModelsTypes = partialFiles.find(f => f.path === 'models_rc2.types.canon.ts')!;
    expect(fullModelsTypes).toBeDefined();
    expect(partialModelsTypes).toBeDefined();

    // Both full and `--area models_rc2` must include RouteKind & RouteEntry & RouteId identically
    expect(fullModelsTypes.content).toContain('export type RouteKind');
    expect(fullModelsTypes.content).toContain('export interface RouteEntry');
    expect(fullModelsTypes.content).toContain('export type RouteId');
    expect(partialModelsTypes.content).toContain('export type RouteKind');
    expect(partialModelsTypes.content).toContain('export interface RouteEntry');
    expect(partialModelsTypes.content).toContain('export type RouteId');
    expect(partialModelsTypes.content).toBe(fullModelsTypes.content);
  });

  test('pub workflow alone (without pub rule) keeps referenced types alive under exports=pub_only', () => {
    const spec = parseOk(`canon 1.0
area solo_wf_rc2

enum OnlyFromWf =
  | ow_alpha
  | ow_beta

record WfPayload {
  kind: OnlyFromWf
}

rule helper_kind(p: WfPayload) -> OnlyFromWf
  because "Private helper called only from pub workflow."
  = p.kind

pub workflow read_kind(p: WfPayload) -> OnlyFromWf
  because "Pub workflow keeps OnlyFromWf and WfPayload alive."
{
  return helper_kind(p)
}
`, 'solo_wf_rc2.canon');

    const checked = checkOk([spec]);
    const out = emitTsFamilyFromBundle(buildEmitterProgramBundle(checked.program, undefined, 'ts'), {
      features: ['app'],
      codegen: { features: ['app'], exports: 'pub_only' },
    });
    const typesFile = out.find(f => f.path === 'solo_wf_rc2.types.canon.ts')!;
    expect(typesFile).toBeDefined();
    expect(typesFile.content).toContain('export type OnlyFromWf');
    expect(typesFile.content).toContain('export interface WfPayload');
  });
});
