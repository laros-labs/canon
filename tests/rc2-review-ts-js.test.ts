import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { CodecOptions } from '../src/core/config-codec.ts';
import { buildEmitterProgramBundle } from '../src/core/emitter.ts';
import type { Diagnostic } from '../src/core/diagnostics.ts';
import { checkProgram, parse, parseCanonConfig, type CheckedFileInput } from '../src/core/index.ts';
import { emitTsFamilyFromBundle } from '../src/targets/ts/family.ts';
import { analyzeUnusedPubCallers } from '../src/targets/ts/pub-callers.ts';
import { generateTsZodProgram } from '../src/targets/ts/zod-emitter.ts';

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

describe('RC2 review fixes — TS/JS (#113)', () => {
  test('#110-1: internal recursive type referenced by pub record under exports=auto and pub_only (inline & split) does not stack overflow', () => {
    const src = `canon 1.0
area rec_auto

rec record Node depth 8 {
  val: Int
  next: Option<Node>
}

pub record Wrapper {
  root: Node
  meta: Map<String, Int>
}
`;
    const checked = checkOk([parseOk(src, 'rec_auto.canon')]);
    for (const exportsMode of ['auto', 'pub_only'] as const) {
      for (const zodCodecs of ['inline', 'split'] as const) {
        const files = generateTsZodProgram(checked.program, {
          codegen: { exports: exportsMode, zod_codecs: zodCodecs },
        });
        const wire = files.find(f => f.path.endsWith('.zod.canon.ts'))!;
        expect(wire).toBeDefined();
        expect(wire.content).toContain('NodeWire');
        if (zodCodecs === 'split') {
          const codec = files.find(f => f.path.endsWith('.zod-codec.canon.ts'))!;
          expect(codec).toBeDefined();
          expect(codec.content).toContain('NodeWire');
          expect(codec.content).toContain('WrapperDomain');
        } else {
          expect(wire.content).toContain('WrapperDomain');
        }
        const dir = mkdtempSync(join(tmpdir(), 'canon-rec-zod-'));
        try {
          const repoNm = join(process.cwd(), 'node_modules');
          if (existsSync(repoNm)) spawnSync('ln', ['-s', repoNm, join(dir, 'node_modules')]);
          for (const f of files) writeFileSync(join(dir, f.path), f.content, 'utf8');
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
            '--skipLibCheck',
            ...files.map(f => join(dir, f.path)),
          ]);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
    }
  });

  test('#110-Low-1: view-only area under exports=auto and zod_codecs=split skips empty split codec file', () => {
    const src = `canon 1.0
area view_only_area

record SecretDoc {
  id: String
  secret: String
}

pub view PublicDoc of SecretDoc for (show_secret: Bool)
  because "Expose id and conditionally redacted secret."
{
  keep id
  redact secret as String when show_secret => self.secret else "[redacted]"
}
`;
    const checked = checkOk([parseOk(src, 'view_only_area.canon')]);
    const files = generateTsZodProgram(checked.program, {
      codegen: { exports: 'auto', zod_codecs: 'split' },
    });
    expect(files.some(f => f.path === 'view_only_area.zod.canon.ts')).toBe(true);
    expect(files.some(f => f.path === 'view_only_area.zod-codec.canon.ts')).toBe(false);
  });

  test('Laros Dogfood #2: redact with non-none elseExpr widens Zod UUID schema while still rejecting invalid non-UUID values', async () => {
    const src = `canon 1.0
area redact_uuid_area

type TraceId = String(format: uuid)

record AuditRow {
  trace_id: TraceId
  label: String
}

pub view SafeAuditRow of AuditRow for (can_view_trace: Bool)
  because "Preserve UUID validation on unredacted trace_id while permitting [redacted]."
{
  redact trace_id as TraceId when can_view_trace => self.trace_id else "[redacted]"
  keep label
}
`;
    const checked = checkOk([parseOk(src, 'redact_uuid_area.canon')]);
    const files = generateTsZodProgram(checked.program, {
      codegen: { exports: 'auto', zod_codecs: 'inline' },
    });
    const wire = files.find(f => f.path === 'redact_uuid_area.zod.canon.ts')!;
    expect(wire).toBeDefined();
    expect(wire.content).toContain('z.literal("[redacted]")');
    expect(wire.content).toContain('z.union([');

    const dir = mkdtempSync(join(tmpdir(), 'canon-redact-zod-'));
    try {
      // Symlink node_modules for zod resolution at runtime.
      const nmPath = join(dir, 'node_modules');
      const repoNm = join(process.cwd(), 'node_modules');
      if (existsSync(repoNm)) spawnSync('ln', ['-s', repoNm, nmPath]);
      for (const f of files) writeFileSync(join(dir, f.path), f.content, 'utf8');
      const mod = await import(pathToFileURL(join(dir, wire.path)).href);
      const schema = mod.SafeAuditRowWireSchema;
      expect(schema.safeParse({ trace_id: '[redacted]', label: 'ok' }).success).toBe(true);
      expect(schema.safeParse({ trace_id: '550e8400-e29b-41d4-a716-446655440000', label: 'ok' }).success).toBe(true);
      expect(schema.safeParse({ trace_id: 'not-a-uuid', label: 'bad' }).success).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Laros Dogfood #1 + #110-4 + #110-Low-5: modular union shapes in wf_match, Duration sleep with optional fallback, and noUnusedLocals', async () => {
    const src = `canon 1.0
area wf_union_dur

pub type Target =
  | main(Int)
  | pair(Int, String)
  | empty

pub type UiEvent =
  | clicked { btn_id: Int }
  | closed

pub workflow inspect_union(t: Target, ev: UiEvent, unused_note: String) -> Int
  because "Matches positional and named-field unions using modular app-codec shapes, with an unused param."
{
  let made = main(4)
  let base = match made {
    | main(let x) => x
    | pair(let x, _) => x
    | empty => 0
  }
  match t {
    | main(let n) => {
        match ev {
          | clicked { btn_id: let id } => return base + n + id
          | closed => return base + n
        }
      }
    | pair(let n, _) => return n
    | empty => return 0
  }
}

pub workflow sleep_with_duration(wait_dur: Duration) -> Int
  because "Accepts Duration in step sleep with optional sleep hook."
{
  step sleep(wait_dur)
  return 99
}
`;
    const checked = checkOk([parseOk(src, 'wf_union_dur.canon')]);
    const codec: CodecOptions = { field_case: 'camel', int: 'number' };
    const bundle = buildEmitterProgramBundle(checked.program, undefined, 'ts');
    const files = emitTsFamilyFromBundle(bundle, {
      features: ['app'],
      codec,
      codegen: { features: ['app'], exports: 'pub_only' },
    });
    const wfFile = files.find(f => f.path.includes('workflows') && f.path.includes('wf_union_dur'))!;
    expect(wfFile).toBeDefined();

    // Modular positional union uses `.kind` + `.args[0]`, named-field union uses `.tag` + `.btnId`.
    expect(wfFile.content).toContain('.kind === "main"');
    expect(wfFile.content).toContain('.args[0]');
    expect(wfFile.content).toContain('.tag === "clicked"');
    expect(wfFile.content).toContain('.btnId');
    // Unused param binding omitted so strict noUnusedLocals passes.
    expect(wfFile.content).not.toContain('const unused_note =');
    // Sleep is optional and Duration converts via _wfDurToMs.
    expect(wfFile.content).toContain('readonly sleep?: (ms: number) => Promise<void> | void;');
    expect(wfFile.content).toContain('_wfDurToMs(');

    const dir = mkdtempSync(join(tmpdir(), 'canon-wf-union-'));
    try {
      for (const f of files) writeFileSync(join(dir, f.path), f.content, 'utf8');
      runTsc([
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
        ...files.filter(f => f.path.endsWith('.ts')).map(f => join(dir, f.path)),
      ]);

      const mod = await import(pathToFileURL(join(dir, wfFile.path)).href);
      const r1 = await mod.runInspectUnion(
        {},
        { t: { kind: 'main', args: [10] }, ev: { tag: 'clicked', btnId: 3 }, unusedNote: 'ignored' },
      );
      expect(r1).toEqual({ status: 'ok', value: 17 });
      const r2 = await mod.runInspectUnion(
        {},
        { t: { kind: 'pair', args: [22, 'x'] }, ev: { tag: 'closed' }, unusedNote: 'ignored' },
      );
      expect(r2).toEqual({ status: 'ok', value: 22 });

      const recorded: number[] = [];
      const s1 = await mod.runSleepWithDuration({ sleep: (ms: number) => { recorded.push(ms); } }, { waitDur: { ticks: 12 } });
      expect(s1).toEqual({ status: 'ok', value: 99 });
      expect(recorded).toEqual([12]);

      const sIso = await mod.runSleepWithDuration({ sleep: (ms: number) => { recorded.push(ms); } }, { waitDur: 'PT0.025S' });
      expect(sIso).toEqual({ status: 'ok', value: 99 });
      expect(recorded).toEqual([12, 25]);

      // Omitted sleep hook falls back to setTimeout.
      const sFallback = await mod.runSleepWithDuration({}, { waitDur: 1 });
      expect(sFallback).toEqual({ status: 'ok', value: 99 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('#110-5: live pub workflow suppresses false E518 on pub rule, pub action, pub query, and port it calls', () => {
    const spec = `canon 1.0
area wf_e518

state {
  count: Int = 0,
}

port NotifyPort because "Send notification." {
  @idempotent
  op send(n: Int) -> Result<Int, String>
    because "Deliver count."
}

pub rule compute_next(x: Int) -> Int
  because "Used by live pub workflow."
  = x + 1

pub query read_count() -> Int
  because "Used by live pub workflow."
{
  return state.count
}

pub action bump_count(delta: Int) -> Int
  because "Used by live pub workflow."
{
  state.count := state.count + delta
  return state.count
}

pub rule orphan_rule(x: Int) -> Int
  because "Truly unused rule."
  = x

pub workflow run_pipeline(delta: Int) -> Int
  because "Calls rule, query, action, and port."
{
  let next_val = compute_next(delta)
  step cur = read_count()
  let amt = next_val + cur
  step updated = bump_count(amt)
  step res = NotifyPort.send(updated)
  match res {
    | ok(let v) => return v
    | err(_) => return 0
  }
}
`;
    const checked = checkOk([parseOk(spec, 'specs/wf_e518.canon')]);
    const dir = mkdtempSync(join(tmpdir(), 'canon-wf-e518-'));
    try {
      mkdirSync(join(dir, 'src'), { recursive: true });
      writeFileSync(
        join(dir, 'src/app.ts'),
        `import { runRunPipeline } from '../gen/wf_e518.workflows.canon.ts';\nexport const go = runRunPipeline;\n`,
        'utf8',
      );
      const cfg = parseCanonConfig(`
[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = "gen"

[codegen.ts]
features = ["app", "port"]
unused_pub = "error"
caller_roots = ["src"]
`);
      const diags: Diagnostic[] = [];
      analyzeUnusedPubCallers(
        {
          workspaceRoot: dir,
          program: checked.program,
          config: cfg,
          files: [
            {
              path: 'src/app.ts',
              content: `import { runRunPipeline } from '../gen/wf_e518.workflows.canon.ts';\nexport const go = runRunPipeline;\n`,
            },
          ],
        },
        ['gen'],
        null,
        diags,
      );
      const e518 = diags.filter(d => d.code === 'E518');
      expect(e518.some(d => d.message.includes('run_pipeline'))).toBe(false);
      expect(e518.some(d => d.message.includes('compute_next'))).toBe(false);
      expect(e518.some(d => d.message.includes('read_count'))).toBe(false);
      expect(e518.some(d => d.message.includes('bump_count'))).toBe(false);
      expect(e518.some(d => d.message.includes('NotifyPort'))).toBe(false);
      expect(e518.some(d => d.message.includes('orphan_rule'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
