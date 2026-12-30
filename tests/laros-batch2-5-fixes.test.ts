import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { aggregateV8CodeCoverage, checkProgram, extractExecutableLineNumbers, format, parse, parseCanonConfig } from '../src/core/index.ts';
import { ensureAreaExternPlans } from '../src/core/checker/extern-check.ts';
import { ensureAreaPortPlans } from '../src/core/checker/port-check.ts';
import { emitPythonExternsModule } from '../src/targets/python/codegen/glue-externs.ts';
import { emitRustExternsModule } from '../src/targets/rust/codegen/glue-externs.ts';
import { emitTsExternsModule } from '../src/targets/ts/codegen/glue-externs.ts';
import { emitTsPortsModule } from '../src/targets/ts/codegen/glue-ports.ts';
import { compileTsFamily } from '../src/targets/ts/family.ts';

function checkSpec(src: string, file = 'demo.canon') {
  const parsed = parse(src, file);
  expect(parsed.diagnostics).toEqual([]);
  const checked = checkProgram([{ file, ast: parsed.ast! }]);
  return checked;
}

describe('Laros Batch 2 — 5 targeted fixes', () => {
  test('Item 1: recursive Option/Result destructuring in example step & let (parse, format, check E205, runtime)', () => {
    const spec = [
      'canon 1.0',
      'area opt_ex',
      'enum Err = failed',
      'state { var cur: Int? = none }',
      'action set_val(v: Int?) -> Int? because "Store and return optional value." {',
      '  state.cur := v',
      '  return next(state.cur)',
      '}',
      'action try_get(ok_flag: Bool, v: Int?) -> Int? ! Err because "Fallible optional action." {',
      '  refuse when not ok_flag => failed',
      '  return v',
      '}',
      'example "option_and_result_step_let" because "Verify recursive some/none/ok/err binders." {',
      '  step some(a) = set_val(some(7))',
      '  step none = set_val(none)',
      '  step ok(some(b)) = try_get(true, some(9))',
      '  step ok(none) = try_get(true, none)',
      '  step err(e) = try_get(false, some(1))',
      '  let some(c) = some(11)',
      '  let opt_none: Int? = none',
      '  let none = opt_none',
      '  expect a == 7 and b == 9 and c == 11 and e == failed',
      '}',
      '',
    ].join('\n');

    const parsed = parse(spec, 'opt_ex.canon');
    expect(parsed.diagnostics).toEqual([]);
    const formatted = format(parsed.ast!);
    expect(formatted).toContain('step some(a) = set_val(some(7))');
    expect(formatted).toContain('step none = set_val(none)');
    expect(formatted).toContain('step ok(some(b)) = try_get(true, some(9))');
    expect(formatted).toContain('step ok(none) = try_get(true, none)');
    expect(formatted).toContain('let some(c) = some(11)');
    expect(formatted).toContain('let none = opt_none');
    expect(checkSpec(formatted, 'opt_ex.canon').diagnostics.filter(d => d.severity === 'error')).toEqual([]);

    // Non-Option destructuring fails E205.
    const badType = checkSpec(
      [
        'canon 1.0',
        'area bad_opt',
        'action get_int() -> Int because "Returns Int." { return 1 }',
        'example "bad" because "Should fail E205." {',
        '  step some(x) = get_int()',
        '  expect x == 1',
        '}',
        '',
      ].join('\n'),
      'bad_opt.canon',
    );
    expect(badType.diagnostics.some(d => d.code === 'E205' && d.message.includes('non-Option'))).toBe(true);

    // Mismatched runtime `some(x)` receiving `none` fails cleanly (E401).
    const mismatch = checkSpec(
      [
        'canon 1.0',
        'area mm_opt',
        'action get_opt() -> Int? because "Returns none." { return none }',
        'example "mismatch" because "Should fail runtime mismatch." {',
        '  step some(x) = get_opt()',
        '  expect x == 1',
        '}',
        '',
      ].join('\n'),
      'mm_opt.canon',
    );
    expect(mismatch.diagnostics.some(d => d.code === 'E401' && d.message.includes('got none'))).toBe(true);

    // Mismatched runtime `none` receiving `some(5)` fails cleanly (E401).
    const mismatchNone = checkSpec(
      [
        'canon 1.0',
        'area mm_none',
        'action get_opt() -> Int? because "Returns some." { return some(5) }',
        'example "mismatch_none" because "Should fail runtime mismatch." {',
        '  step none = get_opt()',
        '  expect true',
        '}',
        '',
      ].join('\n'),
      'mm_none.canon',
    );
    expect(mismatchNone.diagnostics.some(d => d.code === 'E401' && d.message.includes('got some(5)'))).toBe(true);
  });

  test('Item 2: pairwise tuple sampling + guard-driven novelty frontier reaches multi-step chain without W412 while keeping E405 sound', () => {
    const chainSpec = [
      'canon 1.0',
      'area flow_chain',
      'enum Confirm = confirm_none | confirm_required | confirm_done',
      'enum Status = wf_open | wf_running | wf_held | wf_approved | wf_step2 | wf_closed',
      'enum Tier = t_a | t_b | t_c | t_d',
      'entity Workflow bound 4 {',
      '  var status: Status',
      '  var has_owner: Bool',
      '  var confirm: Confirm',
      '  var flag_a: Bool',
      '  var flag_b: Bool',
      '  var tier: Tier',
      '}',
      'action define_wf(owner: Bool, c: Confirm, fa: Bool, fb: Bool, tr: Tier, status_init: Status) -> Bool',
      '  because "Creates workflow with 6 parameters (high Cartesian product)." {',
      '  requires status_init == wf_open',
      '  let w = create Workflow { status: wf_open, has_owner: owner, confirm: c, flag_a: fa, flag_b: fb, tier: tr }',
      '  return w.has_owner',
      '}',
      'action start_wf(w: Workflow) -> Bool because "Moves workflow to running." {',
      '  requires w.status == wf_open and w.has_owner == true and w.confirm == confirm_required and w.flag_a == true and w.flag_b == true',
      '  w.status := wf_running',
      '  return true',
      '}',
      'action open_hold(w: Workflow) -> Bool because "Opens confirm hold." {',
      '  requires w.status == wf_running',
      '  w.status := wf_held',
      '  return true',
      '}',
      'action approve_hold(w: Workflow) -> Bool because "Approves confirm hold." {',
      '  requires w.status == wf_held',
      '  w.status := wf_approved',
      '  w.confirm := confirm_done',
      '  return true',
      '}',
      'action run_step2(w: Workflow) -> Bool because "Runs step 2 after approval." {',
      '  requires w.status == wf_approved and w.confirm == confirm_done',
      '  w.status := wf_step2',
      '  return true',
      '}',
      'action close_wf(w: Workflow) -> Bool because "Closes workflow." {',
      '  requires w.status == wf_step2',
      '  w.status := wf_closed',
      '  return true',
      '}',
      '',
    ].join('\n');
    const chain = checkSpec(chainSpec, 'flow_chain.canon');
    const deadDiags = chain.diagnostics.filter(d => d.code === 'W412' || d.code === 'E405');
    expect(deadDiags).toEqual([]);

    // E405 soundness preserved for genuinely unreachable finite action.
    const deadSpec = [
      'canon 1.0',
      'area dead_sound',
      'state { var x: Int(min: 0, max: 1) = 0 }',
      'action bump() -> Int because "Only sets x to 0." { state.x := 0 return next(state.x) }',
      'action impossible() -> Int because "Unreachable guard." { requires state.x == 1 return 1 }',
      '',
    ].join('\n');
    const deadChk = checkSpec(deadSpec, 'dead_sound.canon');
    expect(deadChk.diagnostics.some(d => d.code === 'E405' && d.message.includes('impossible'))).toBe(true);
  });

  test('Item 3: extern fn & port op ensures lower implies, starts_with, ends_with, contains, in/not in, ok/err/some/none, is_some/is_none, unwrap_or across TS/Py/Rs and pinpoint E824', () => {
    const extSpec = [
      'canon 1.0',
      'area ext_ens',
      'pub enum ExtErr = bad_input | denied',
      'pub extern fn trace_id(ok_flag: Bool, tags: List<String>, maybe_tag: String?) -> Result<String, ExtErr>',
      '  ensures (ok_flag implies (is_ok(result) and is_some(maybe_tag) and unwrap_or(maybe_tag, "") != "")) and (not ok_flag implies result == err(denied))',
      '  because "Exercise Result/Option constructors and predicates."',
      'pub extern fn fmt_trace(s: String, allow: List<String>) -> String',
      '  ensures starts_with(result, "00-") and ends_with(result, "-ff") and contains(result, "aa") and (s in allow or not ("x" not in allow))',
      '  because "Exercise starts_with, ends_with, contains, in/not in."',
      'pub port TracePort because "Port op with extended ensures." {',
      '  op emit(id: String) -> Result<String, ExtErr>',
      '    ensures is_ok(result) or result == err(bad_input)',
      '    because "Emit trace event."',
      '}',
      '',
    ].join('\n');
    const chk = checkSpec(extSpec, 'ext_ens.canon');
    expect(chk.diagnostics.filter(d => d.severity === 'error')).toEqual([]);

    const area = chk.program.areas.get('ext_ens')!;
    const extPlans = [...ensureAreaExternPlans(area, chk.program).values()];
    const portPlans = [...ensureAreaPortPlans(area, chk.program).values()];
    const tsExt = emitTsExternsModule('ext_ens', extPlans, [], { area, program: chk.program });
    const pyExt = emitPythonExternsModule('ext_ens', extPlans, [], { area, program: chk.program });
    const rsExt = emitRustExternsModule('ext_ens', extPlans, [], { area, program: chk.program });
    const tsPort = emitTsPortsModule('ext_ens', portPlans, { area, program: chk.program });

    expect(tsExt).toContain('.startsWith("00-")');
    expect(tsExt).toContain('.endsWith("-ff")');
    expect(tsExt).toContain('.includes("aa")');
    expect(tsExt).toContain('ok: false, value: "denied"');
    expect(pyExt).toContain('.startswith("00-")');
    expect(pyExt).toContain('.endswith("-ff")');
    expect(pyExt).toContain('"denied"');
    expect(rsExt).toContain('.starts_with("00-")');
    expect(rsExt).toContain('.ends_with("-ff")');
    expect(rsExt).toContain('Err(ExtErr::Denied)');
    expect(tsPort).toContain('ok: false, value: "bad_input"');

    // Typecheck generated TS externs + ports with strict + noUnusedLocals and compile Rust with rustc (if installed).
    const dir = mkdtempSync(join(tmpdir(), 'canon-ext-ens-'));
    try {
      const ep = join(dir, 'ext_ens.externs.canon.ts');
      const pp = join(dir, 'ext_ens.ports.canon.ts');
      writeFileSync(ep, tsExt, 'utf8');
      writeFileSync(pp, tsPort, 'utf8');
      const tscBin = resolve(import.meta.dir, '..', 'node_modules', '.bin', 'tsc');
      const tsc = spawnSync(
        tscBin,
        [
          '--noEmit',
          '--strict',
          '--noUnusedLocals',
          '--skipLibCheck',
          '--target',
          'ES2022',
          '--module',
          'ESNext',
          '--moduleResolution',
          'bundler',
          ep,
          pp,
        ],
        { encoding: 'utf8' },
      );
      expect(tsc.stderr + tsc.stdout).toBe('');
      expect(tsc.status).toBe(0);

      // Python runtime check (lambda _o avoids walrus scope leak & double eval)
      const pyBin = process.env.CANON_PYTHON;
      if (pyBin) {
        const pyPath = join(dir, 'ext_ens_externs.py');
        writeFileSync(pyPath, pyExt, 'utf8');
        const pyRes = spawnSync(
          pyBin,
          [
            '-c',
            `import sys; sys.path.insert(0, ${JSON.stringify(dir)})
import ext_ens_externs as m
class Impl:
    def trace_id(self, ok_flag, tags, maybe_tag):
        return {"ok": True, "value": "ok"} if ok_flag else {"ok": False, "error": "denied"}
    def fmt_trace(self, s, allow):
        return "00-aa-ff"
g = m.create_guarded_ext_ens_externs(Impl())
assert g.trace_id(True, ["x"], "tag")["ok"] is True
assert g.trace_id(False, ["x"], None)["ok"] is False
assert g.fmt_trace("x", ["x"]) == "00-aa-ff"`,
          ],
          { encoding: 'utf8' },
        );
        expect(pyRes.stderr + pyRes.stdout).toBe('');
        expect(pyRes.status).toBe(0);
      }

      // Rust Edition 2024 compile check if rustc is installed
      const rsCheck = spawnSync('rustc', ['--version'], { encoding: 'utf8' });
      if (rsCheck.status === 0) {
        const rsPath = join(dir, 'ext_ens_externs.rs');
        writeFileSync(rsPath, rsExt, 'utf8');
        const rc = spawnSync('rustc', ['--edition', '2024', '--crate-type', 'lib', rsPath, '-o', join(dir, 'libext.rlib')], {
          encoding: 'utf8',
        });
        expect(rc.stderr + rc.stdout).toBe('');
        expect(rc.status).toBe(0);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // Specific sub-expression reported for genuinely unlowerable ensures node.
    const badEns = checkSpec(
      [
        'canon 1.0',
        'area bad_ens',
        'pub extern fn f(xs: List<Int>) -> Bool',
        '  ensures len(xs) > 0 implies list_any(xs, fn(x) => x > 0)',
        '  because "Closure builtin cannot be lowered."',
        '',
      ].join('\n'),
      'bad_ens.canon',
    );
    const e824 = badEns.diagnostics.find(d => d.code === 'E824');
    expect(e824).toBeDefined();
    expect(e824!.message).toContain('list_any');
  });

  test('Neon review regressions: state field shadows builtin in extern-check, preset="none" respects explicit spec_strictness, and per-type hex/raw Bytes length', () => {
    // #5: state field named `sum` must NOT match builtin `sum` and bypass E824
    const shadow = checkSpec(
      [
        'canon 1.0',
        'area st_shadow',
        'state { var sum: Int = 0 }',
        'pub extern fn run_it(x: Int) -> Int',
        '  requires sum > 0',
        '  because "Must reject state field reference."',
        '',
      ].join('\n'),
      'st_shadow.canon',
    );
    expect(shadow.diagnostics.some(d => d.code === 'E824')).toBe(true);

    // #9: preset="none" + explicit spec_strictness="warn" honors warn
    const cfg = parseCanonConfig('[project]\n[hygiene]\npreset = "none"\n\n[hygiene.specs]\nstrictness = "warn"\n');
    const { effectiveSpecHygieneMode } =
      require('../src/core/config-hygiene-modes.ts') as typeof import('../src/core/config-hygiene-modes.ts');
    expect(effectiveSpecHygieneMode(cfg.hygiene, 'chk_spec_modeling', 'W538')).toBe('hygiene_warn');
    expect(effectiveSpecHygieneMode(cfg.hygiene, 'chk_law_recitation', 'W528')).toBe('hygiene_warn');

    // #3: per-type HexHash (hex) and NonEmptyRaw (raw) inside default-base64 area
    const bytesChk = checkSpec(
      [
        'canon 1.0',
        'area bt_mix',
        'pub type HexHash = Bytes(len: 4) codec with { bytes_encoding: "hex" }',
        'pub type RawBlob = Bytes codec with { bytes_encoding: "raw" }',
        'pub type NonEmptyRaw = RawBlob where byte_len(self) > 0',
        'pub extern fn mix(h: HexHash, r: NonEmptyRaw) -> HexHash',
        '  ensures byte_len(result) == 4 and byte_len(r) > 0',
        '  because "Per-type hex + raw bytes encodings."',
        '',
      ].join('\n'),
      'bt_mix.canon',
    );
    expect(bytesChk.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const bArea = bytesChk.program.areas.get('bt_mix')!;
    const bPlans = [...ensureAreaExternPlans(bArea, bytesChk.program).values()];
    const bTs = emitTsExternsModule('bt_mix', bPlans, [], { area: bArea, program: bytesChk.program });
    expect(bTs).toContain('Math.floor(h.length / 2)');
    expect(bTs).toContain('r.byteLength');
    expect(bTs).toContain('new Uint8Array(r)');
  });

  test('Item 4: pure ESM barrels and multi-line type-only files report 0 executable lines and are omitted from coverage totals', () => {
    const barrelSrc = [
      "import type { Foo } from './foo.ts';",
      'import {',
      '  helperA,',
      '  helperB,',
      "} from './helpers.ts';",
      "export * from './sub.ts';",
      "export * as subNs from './sub2.ts';",
      "export { one, two } from './vals.ts';",
      'export {',
      '  three,',
      '  four,',
      "} from './vals2.ts';",
      'export type {',
      '  Alpha,',
      '  Beta,',
      "} from './types.ts';",
      'export type Mode =',
      "  | 'fast'",
      "  | 'safe';",
      'export type Obj = {',
      '  readonly a: string;',
      '  readonly b: number;',
      '};',
      '',
    ].join('\n');
    expect(extractExecutableLineNumbers(barrelSrc, 'src/flow/index.ts')).toEqual([]);

    const mixedSrc = [
      'export interface WithCommentBrace {',
      '  /** { sample brace inside comment */',
      '  id: string;',
      '}',
      'export type Multi =',
      "  | 'a'",
      "  | 'b';",
      '/* comment */',
      'export async function afterType(): Promise<number> {',
      '  const m = await import("./dyn.ts");',
      '  return import.meta.url.length + Object.keys(m).length;',
      '}',
      '',
    ].join('\n');
    const mixedExec = extractExecutableLineNumbers(mixedSrc, 'src/flow/mixed.ts');
    expect(mixedExec).toContain(9);
    expect(mixedExec).toContain(10);
    expect(mixedExec).toContain(11);

    const realSrc = ['export function run(x: number): number {', '  return x + 1;', '}', ''].join('\n');
    expect(extractExecutableLineNumbers(realSrc, 'src/flow/run.ts').length).toBeGreaterThanOrEqual(2);

    const spec = ['canon 1.0', 'area flow', '  owns code "src/flow/"', 'pub rule id(x: Int) -> Int because "Id." = x', ''].join('\n');
    const chk = checkSpec(spec, 'flow.canon');
    const cfg = parseCanonConfig('[project]\n');
    const rep = aggregateV8CodeCoverage({
      payloads: [
        {
          result: [
            {
              url: 'file:///ws/src/flow/index.ts',
              functions: [{ functionName: '', ranges: [{ startOffset: 0, endOffset: barrelSrc.length, count: 0 }], isBlockCoverage: true }],
            },
            {
              url: 'file:///ws/src/flow/run.ts',
              functions: [
                { functionName: 'run', ranges: [{ startOffset: 0, endOffset: realSrc.length, count: 1 }], isBlockCoverage: true },
              ],
            },
          ],
        },
      ],
      fileSources: new Map([
        ['src/flow/index.ts', barrelSrc],
        ['src/flow/run.ts', realSrc],
      ]),
      allOwnedFiles: new Map([
        ['src/flow/index.ts', barrelSrc],
        ['src/flow/run.ts', realSrc],
      ]),
      workspaceRoot: '/ws',
      program: chk.program,
      config: cfg,
    });
    expect(rep.areas).toHaveLength(1);
    expect(rep.areas[0]!.files.map(f => f.file)).toEqual(['src/flow/run.ts']);
  });

  test('Item 5: modular split types codegen emits export interface _O_<View> exactly once under tsc --strict --declaration --noUnusedLocals', () => {
    const viewSpec = [
      'canon 1.0',
      'area flow_view',
      'pub record WorkflowAudit {',
      '  id: String',
      '  secret_note: String',
      '}',
      'pub view WorkflowSafeAuditView of WorkflowAudit for (can_read: Bool) because "Safe audit view." {',
      '  keep id',
      '  redact secret_note when can_read',
      '}',
      '',
    ].join('\n');
    const chk = checkSpec(viewSpec, 'flow_view.canon');
    expect(chk.diagnostics.filter(d => d.severity === 'error')).toEqual([]);

    const singleFiles = compileTsFamily(chk.program, { features: ['app'] });
    const singleFile = singleFiles.find(
      f => f.path.endsWith('flow_view.contract.gen.ts') || f.path.endsWith('flow_view.app.gen.ts') || f.path.includes('flow_view.'),
    );
    expect(singleFile).toBeDefined();
    expect(singleFile!.content.match(/interface _O_WorkflowSafeAuditView\b/g) ?? []).toHaveLength(1);

    const files = compileTsFamily(chk.program, { features: ['app'], codegen: { split: ['types', 'rules'] } });
    const typesFile = files.find(f => f.path.endsWith('flow_view.types.gen.ts') || f.path.endsWith('flow_view.types.canon.ts'));
    expect(typesFile).toBeDefined();
    const matches = typesFile!.content.match(/interface _O_WorkflowSafeAuditView\b/g) ?? [];
    expect(matches).toHaveLength(1);

    const dir = mkdtempSync(join(tmpdir(), 'canon-view-dup-'));
    try {
      for (const f of files) writeFileSync(join(dir, f.path), f.content, 'utf8');
      const tscBin = resolve(import.meta.dir, '..', 'node_modules', '.bin', 'tsc');
      const tsc = spawnSync(
        tscBin,
        [
          '--noEmit',
          '--strict',
          '--declaration',
          '--noUnusedLocals',
          '--target',
          'ES2022',
          '--module',
          'NodeNext',
          '--moduleResolution',
          'NodeNext',
          '--allowImportingTsExtensions',
          ...files.map(f => join(dir, f.path)),
        ],
        { encoding: 'utf8' },
      );
      expect(tsc.stderr + tsc.stdout).toBe('');
      expect(tsc.status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
