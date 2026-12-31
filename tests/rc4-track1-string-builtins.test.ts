import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  checkProgram,
  createDefaultVerificationBackendRegistry,
  createZ3VerificationBackend,
  encodeProvePureSmt,
  evalIrExpr,
  getOrLowerArea,
  parse,
  runPureLawPortfolio,
  type CanonValue,
  type EmittedFile,
  type ProgramEnv,
  type SmtSolverExecutor,
} from '../src/core/index.ts';
import { generateMarkdownForArea } from '../src/targets/markdown/emitter.ts';
import { detectZ3Executor } from '../src/cli/z3-driver.ts';
import { compilePythonFamily } from '../src/targets/python/family.ts';
import { compileRustFamily } from '../src/targets/rust/family.ts';
import { compileTsFamily } from '../src/targets/ts/family.ts';
import { emitJsFromProgram } from '../src/targets/ts/js-emit-helper.ts';
import { runRustGeneratedModule } from './consolidation/observation-runner.ts';
import { typecheckEmittedJsFiles } from './dogfood-adapters/javascript-binds.ts';

function compileSpec(src: string, fileName = 'str_builtins.canon'): ProgramEnv {
  const parsed = parse(src, fileName, { checkFileName: false });
  const parseErrs = parsed.diagnostics.filter(d => d.severity === 'error');
  expect(parseErrs).toEqual([]);
  const checked = checkProgram([{ file: fileName, ast: parsed.ast! }]);
  const checkErrs = checked.diagnostics.filter(d => d.severity === 'error');
  expect(checkErrs).toEqual([]);
  return checked.program;
}

function writeFiles(root: string, files: readonly EmittedFile[]): void {
  for (const f of files) {
    const abs = join(root, f.path);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, f.content, 'utf8');
  }
}

const PARITY_SPEC = `canon 1.0
area str_builtins

pub const C_INT: String = int_to_str(-42)
pub const C_SLICE: String = slice_str("a😀b", 1, 2)
pub const C_JOIN: String = join_str(["x", "😀", "y"], "-")
pub const C_IDX: Option<Int> = index_of_str("a😀b", "b")

pub rule fmt_int(n: Int) -> String
  because "Format integer as canonical base-10 string."
  = int_to_str(n)

pub rule cut_str(s: String, start: Int, end: Int) -> String
  because "Slice string by Unicode code points with clamping."
  = slice_str(s, start, end)

pub rule join_parts(parts: List<String>, sep: String) -> String
  because "Join list of strings with separator."
  = join_str(parts, sep)

pub rule join_empty_lit(sep: String) -> String
  because "Join empty list literal with separator."
  = join_str([], sep)

pub rule find_str2(s: String, sub: String) -> Option<Int>
  because "Find first code-point index of sub in s from 0."
  = index_of_str(s, sub)

pub rule find_str3(s: String, sub: String, from_cp: Int) -> Option<Int>
  because "Find first code-point index of sub in s from from_cp."
  = index_of_str(s, sub, from_cp)

pub workflow format_summary(s: String, n: Int, parts: List<String>) -> String
  because "Exercise all 4 deterministic code-point string built-ins inside a workflow." {
  let num = int_to_str(n)
  let head = slice_str(s, 1, 2)
  let joined = join_str(parts, "|")
  let pos = match index_of_str(s, "b") {
    | some(let i) => int_to_str(i)
    | none => "none"
  }
  let pos3 = match index_of_str(s, "", 3) {
    | some(let i) => int_to_str(i)
    | none => "none"
  }
  return join_str([num, head, joined, pos, pos3], ":")
}
`;

const HUGE_POS = 9007199254740993n; // 2^53 + 1
const HUGE_NEG = -9007199254740993n; // -(2^53 + 1)

interface SliceCase {
  readonly s: string;
  readonly start: bigint;
  readonly end: bigint;
  readonly expected: string;
}

const SLICE_CASES: readonly SliceCase[] = [
  { s: 'abcdef', start: 1n, end: 4n, expected: 'bcd' },
  { s: 'a😀b', start: 0n, end: 1n, expected: 'a' },
  { s: 'a😀b', start: 1n, end: 2n, expected: '😀' },
  { s: 'a😀b', start: 1n, end: 3n, expected: '😀b' },
  { s: '漢字テスト', start: 1n, end: 4n, expected: '字テス' },
  { s: 'e\u0301x', start: 0n, end: 1n, expected: 'e' },
  { s: 'e\u0301x', start: 1n, end: 2n, expected: '\u0301' },
  { s: 'e\u0301x', start: 0n, end: 2n, expected: 'e\u0301' },
  { s: 'a😀b', start: -5n, end: 2n, expected: 'a😀' },
  { s: 'a😀b', start: 2n, end: 1n, expected: '' },
  { s: 'a😀b', start: 10n, end: 20n, expected: '' },
  { s: 'a😀b', start: -10n, end: -2n, expected: '' },
  { s: 'a😀b', start: HUGE_NEG, end: HUGE_POS, expected: 'a😀b' },
  { s: 'a😀b', start: HUGE_POS, end: HUGE_NEG, expected: '' },
  { s: '', start: 0n, end: 5n, expected: '' },
];

const INT_CASES: readonly { readonly n: bigint; readonly expected: string }[] = [
  { n: 0n, expected: '0' },
  { n: 42n, expected: '42' },
  { n: -42n, expected: '-42' },
  { n: HUGE_POS, expected: '9007199254740993' },
  { n: HUGE_NEG, expected: '-9007199254740993' },
];

const JOIN_CASES: readonly { readonly parts: readonly string[]; readonly sep: string; readonly expected: string }[] = [
  { parts: [], sep: ',', expected: '' },
  { parts: ['a'], sep: ',', expected: 'a' },
  { parts: ['a', '😀', 'b'], sep: '-', expected: 'a-😀-b' },
  { parts: ['漢字', 'e\u0301'], sep: '😀', expected: '漢字😀e\u0301' },
  { parts: ['', ''], sep: ':', expected: ':' },
];

const INDEX2_CASES: readonly { readonly s: string; readonly sub: string; readonly expected: bigint | null }[] = [
  { s: 'hello', sub: 'll', expected: 2n },
  { s: 'a😀b', sub: 'b', expected: 2n },
  { s: 'a😀b', sub: '😀', expected: 1n },
  { s: 'a😀b', sub: 'z', expected: null },
  { s: '漢字テスト', sub: 'テス', expected: 2n },
  { s: 'e\u0301x', sub: '\u0301', expected: 1n },
  { s: 'e\u0301x', sub: 'x', expected: 2n },
  { s: 'a😀b', sub: '', expected: 0n },
  { s: '', sub: '', expected: 0n },
  { s: '', sub: 'a', expected: null },
];

const INDEX3_CASES: readonly { readonly s: string; readonly sub: string; readonly from: bigint; readonly expected: bigint | null }[] = [
  { s: 'a😀b😀c', sub: '😀', from: 0n, expected: 1n },
  { s: 'a😀b😀c', sub: '😀', from: 2n, expected: 3n },
  { s: 'a😀b😀c', sub: '😀', from: -5n, expected: 1n },
  { s: 'a😀b', sub: '', from: 0n, expected: 0n },
  { s: 'a😀b', sub: '', from: -10n, expected: 0n },
  { s: 'a😀b', sub: '', from: 3n, expected: 3n },
  { s: 'a😀b', sub: '', from: 4n, expected: null },
  { s: 'a😀b', sub: '', from: HUGE_POS, expected: null },
  { s: 'a😀b', sub: 'b', from: HUGE_NEG, expected: 2n },
  { s: 'a😀b', sub: 'b', from: HUGE_POS, expected: null },
  { s: 'e\u0301e\u0301', sub: '\u0301', from: 2n, expected: 3n },
];

function evalCoreRule(program: ProgramEnv, ruleName: string, argValues: readonly CanonValue[]): CanonValue {
  const area = program.areas.get('str_builtins')!;
  const irArea = getOrLowerArea(area, program);
  const irRule = irArea.rulesByName.get(ruleName)!;
  const env = new Map<string, CanonValue>();
  for (let i = 0; i < irRule.params.length; i++) {
    env.set(irRule.params[i]!.name, argValues[i]!);
  }
  if (irRule.body.kind !== 'expr') throw new Error(`Expected expr body for ${ruleName}`);
  return evalIrExpr(irRule.body.expr, env, irArea, area, program);
}

describe('RC4 Track 1: Deterministic Unicode Code-Point String Built-ins', () => {
  test('Core evaluator and const-eval match exact code-point semantics and reject invalid types/arities', () => {
    const program = compileSpec(PARITY_SPEC);
    const area = program.areas.get('str_builtins')!;
    expect(area.consts?.get('C_INT')?.resolvedValue).toBe('-42');
    expect(area.consts?.get('C_SLICE')?.resolvedValue).toBe('😀');
    expect(area.consts?.get('C_JOIN')?.resolvedValue).toBe('x-😀-y');
    expect(area.consts?.get('C_IDX')?.resolvedValue).toBe(2n);

    for (const c of INT_CASES) {
      expect(evalCoreRule(program, 'fmt_int', [{ kind: 'int', value: c.n }])).toEqual({ kind: 'string', value: c.expected });
    }
    for (const c of SLICE_CASES) {
      expect(
        evalCoreRule(program, 'cut_str', [
          { kind: 'string', value: c.s },
          { kind: 'int', value: c.start },
          { kind: 'int', value: c.end },
        ]),
      ).toEqual({ kind: 'string', value: c.expected });
    }
    for (const c of JOIN_CASES) {
      expect(
        evalCoreRule(program, 'join_parts', [
          { kind: 'list', elements: c.parts.map(p => ({ kind: 'string' as const, value: p })) },
          { kind: 'string', value: c.sep },
        ]),
      ).toEqual({ kind: 'string', value: c.expected });
    }
    expect(evalCoreRule(program, 'join_empty_lit', [{ kind: 'string', value: ',' }])).toEqual({ kind: 'string', value: '' });
    for (const c of INDEX2_CASES) {
      const res = evalCoreRule(program, 'find_str2', [
        { kind: 'string', value: c.s },
        { kind: 'string', value: c.sub },
      ]);
      expect(res).toEqual({ kind: 'option', value: c.expected === null ? null : { kind: 'int', value: c.expected } });
    }
    for (const c of INDEX3_CASES) {
      const res = evalCoreRule(program, 'find_str3', [
        { kind: 'string', value: c.s },
        { kind: 'string', value: c.sub },
        { kind: 'int', value: c.from },
      ]);
      expect(res).toEqual({ kind: 'option', value: c.expected === null ? null : { kind: 'int', value: c.expected } });
    }

    // Type/arity error checks
    const badSpec = `canon 1.0
area bad_str

pub rule r1(s: String) -> String because "bad" = int_to_str(s)
pub rule r2(s: String) -> String because "bad" = slice_str(s, 0)
pub rule r3(xs: List<Int>) -> String because "bad" = join_str(xs, ",")
pub rule r4(s: String) -> Option<Int> because "bad" = index_of_str(s)
pub rule r5(s: String) -> Option<Int> because "bad" = index_of_str(s, "a", 0, 1)
`;
    const parsed = parse(badSpec, 'bad_str.canon', { checkFileName: false });
    const checked = checkProgram([{ file: 'bad_str.canon', ast: parsed.ast! }]);
    const errs = checked.diagnostics.filter(d => d.severity === 'error');
    expect(errs.length).toBeGreaterThanOrEqual(5);
  });

  test('TS and JS (ESM + JSDoc, strict tsc --allowJs --checkJs) match Core on all cases and workflows', async () => {
    const program = compileSpec(PARITY_SPEC);
    const tsFiles = compileTsFamily(program, {
      features: ['app', 'port'],
      defaultOutDir: 'gen',
      codec: { int: 'bigint' },
      codegen: { runtime_roots: ['str_builtins'], runtime: 'shared', exports: 'auto', function_case: 'camel' },
    });
    const jsFiles = emitJsFromProgram(program, {
      features: ['app', 'port'],
      defaultOutDir: 'gen',
      codec: { int: 'bigint' },
      codegen: { runtime_roots: ['str_builtins'], runtime: 'shared', exports: 'auto', function_case: 'camel' },
    });

    // Strict checkJs typecheck on all emitted JS files
    const checkJsErrs = typecheckEmittedJsFiles(jsFiles);
    if (checkJsErrs.length > 0) {
      throw new Error(`JS strict --checkJs failed:\n${checkJsErrs.join('\n')}`);
    }
    expect(checkJsErrs).toEqual([]);

    const dir = mkdtempSync(join(tmpdir(), 'canon-rc4-t1-tsjs-'));
    try {
      const tsRoot = join(dir, 'ts');
      const jsRoot = join(dir, 'js');
      writeFiles(tsRoot, tsFiles);
      writeFiles(jsRoot, jsFiles);

      const tsAppPath = tsFiles.find(f => f.path.endsWith('.rules.canon.ts') || f.path.endsWith('str_builtins.canon.ts'))!.path;
      const tsWfPath = tsFiles.find(f => f.path.includes('workflow'))!.path;
      const jsAppPath = jsFiles.find(f => f.path.endsWith('.rules.canon.js') || f.path.endsWith('str_builtins.canon.js'))!.path;
      const jsWfPath = jsFiles.find(f => f.path.includes('workflow'))!.path;

      const tsApp = (await import(pathToFileURL(join(tsRoot, tsAppPath)).href)) as Record<string, (...a: unknown[]) => unknown>;
      const tsWf = (await import(pathToFileURL(join(tsRoot, tsWfPath)).href)) as Record<string, (...a: unknown[]) => Promise<unknown>>;
      const jsApp = (await import(pathToFileURL(join(jsRoot, jsAppPath)).href)) as Record<string, (...a: unknown[]) => unknown>;
      const jsWf = (await import(pathToFileURL(join(jsRoot, jsWfPath)).href)) as Record<string, (...a: unknown[]) => Promise<unknown>>;

      for (const mod of [tsApp, jsApp]) {
        for (const c of INT_CASES) expect(mod.fmtInt!(c.n)).toBe(c.expected);
        for (const c of SLICE_CASES) expect(mod.cutStr!(c.s, c.start, c.end)).toBe(c.expected);
        for (const c of JOIN_CASES) expect(mod.joinParts!(c.parts, c.sep)).toBe(c.expected);
        expect(mod.joinEmptyLit!(',')).toBe('');
        for (const c of INDEX2_CASES) expect(mod.findStr2!(c.s, c.sub)).toBe(c.expected);
        for (const c of INDEX3_CASES) expect(mod.findStr3!(c.s, c.sub, c.from)).toBe(c.expected);
      }

      const expectedWf = { status: 'ok', value: '-42:😀:x|y:2:3' };
      expect(await tsWf.runFormatSummary!({}, { s: 'a😀b', n: -42n, parts: ['x', 'y'] })).toEqual(expectedWf);
      expect(await jsWf.runFormatSummary!({}, { s: 'a😀b', n: -42n, parts: ['x', 'y'] })).toEqual(expectedWf);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Python target matches Core on all cases and workflows', () => {
    const program = compileSpec(PARITY_SPEC);
    const pyFiles = compilePythonFamily(program, {
      features: ['app', 'port'],
      defaultOutDir: 'gen',
      codegen: { runtime_roots: ['str_builtins'], exports: 'auto' },
    });
    const pyAppFile = pyFiles.find(f => f.path.endsWith('_contract.py'))!;
    const pyWfFile = pyFiles.find(f => f.path.includes('workflow') && f.path.endsWith('.py'))!;
    const pyAppMod = pyAppFile.path.split('/').pop()!.replace(/\.py$/, '');
    const pyWfMod = pyWfFile.path.split('/').pop()!.replace(/\.py$/, '');
    const dir = mkdtempSync(join(tmpdir(), 'canon-rc4-t1-py-'));
    try {
      writeFiles(dir, pyFiles);
      const genDir = join(dir, dirname(pyAppFile.path));
      const driver = `
import asyncio, json, sys
sys.path.insert(0, ${JSON.stringify(genDir)})
import ${pyAppMod} as app
import ${pyWfMod} as wf

int_cases = ${JSON.stringify(INT_CASES.map(c => [c.n.toString(), c.expected]))}
for n_s, exp in int_cases:
    got = app.fmt_int(int(n_s))
    assert got == exp, f"fmt_int({n_s}): {got!r} != {exp!r}"

slice_cases = ${JSON.stringify(SLICE_CASES.map(c => [c.s, c.start.toString(), c.end.toString(), c.expected]))}
for s, st_s, en_s, exp in slice_cases:
    got = app.cut_str(s, int(st_s), int(en_s))
    assert got == exp, f"cut_str({s!r}, {st_s}, {en_s}): {got!r} != {exp!r}"

join_cases = ${JSON.stringify(JOIN_CASES.map(c => [c.parts, c.sep, c.expected]))}
for parts, sep, exp in join_cases:
    got = app.join_parts(parts, sep)
    assert got == exp, f"join_parts({parts!r}, {sep!r}): {got!r} != {exp!r}"
assert app.join_empty_lit(",") == ""

idx2_cases = json.loads(${JSON.stringify(JSON.stringify(INDEX2_CASES.map(c => [c.s, c.sub, c.expected === null ? null : c.expected.toString()])))})
for s, sub, exp_s in idx2_cases:
    exp = None if exp_s is None else int(exp_s)
    got = app.find_str2(s, sub)
    assert got == exp, f"find_str2({s!r}, {sub!r}): {got!r} != {exp!r}"

idx3_cases = json.loads(${JSON.stringify(JSON.stringify(INDEX3_CASES.map(c => [c.s, c.sub, c.from.toString(), c.expected === null ? null : c.expected.toString()])))})
for s, sub, f_s, exp_s in idx3_cases:
    exp = None if exp_s is None else int(exp_s)
    got = app.find_str3(s, sub, int(f_s))
    assert got == exp, f"find_str3({s!r}, {sub!r}, {f_s}): {got!r} != {exp!r}"

out = asyncio.run(wf.run_format_summary(object(), "a😀b", -42, ["x", "y"]))
assert out.status == "ok" and out.value == "-42:😀:x|y:2:3", f"wf mismatch: {out!r}"
print("PY_OK")
`;
      const run = spawnSync('python3', ['-c', driver], { encoding: 'utf8' });
      if (run.status !== 0) {
        throw new Error(`Python verification failed:\nSTDOUT: ${run.stdout}\nSTDERR: ${run.stderr}`);
      }
      expect(run.stdout.trim()).toBe('PY_OK');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Rust Edition 2024 (-D warnings) matches Core on all cases and workflows', async () => {
    const program = compileSpec(PARITY_SPEC);
    const emitted = compileRustFamily(program, { features: ['app', 'port'], defaultOutDir: 'gen' });
    const files: { path: string; content: string }[] = [];
    const mods: string[] = [];
    for (const f of emitted) {
      const base = f.path.split('/').pop()!;
      const modName =
        base === '_runtime.canon.rs'
          ? '_runtime'
          : base.replace(/\.workflows\.canon\.rs$/, '_workflows').replace(/\.canon\.rs$/, '');
      files.push({ path: `${modName}.rs`, content: f.content });
      mods.push(`mod ${modName};`);
    }

    const rsStr = (s: string): string => JSON.stringify(s).replace(/\\u([0-9a-fA-F]{4})/g, '\\u{$1}');
    const rsOpt = (v: bigint | null): string => (v === null ? 'None' : `Some(${v.toString()}_i64)`);

    const assertions: string[] = [];
    for (const c of INT_CASES) {
      assertions.push(`    assert_eq!(str_builtins::fmt_int(${c.n.toString()}_i64), ${rsStr(c.expected)});`);
    }
    for (const c of SLICE_CASES) {
      assertions.push(
        `    assert_eq!(str_builtins::cut_str(${rsStr(c.s)}, ${c.start.toString()}_i64, ${c.end.toString()}_i64), ${rsStr(c.expected)});`,
      );
    }
    for (const c of JOIN_CASES) {
      const vec = `vec![${c.parts.map(p => `${rsStr(p)}.to_string()`).join(', ')}]`;
      assertions.push(`    assert_eq!(str_builtins::join_parts(&${vec}, ${rsStr(c.sep)}), ${rsStr(c.expected)});`);
    }
    assertions.push(`    assert_eq!(str_builtins::join_empty_lit(","), "");`);
    for (const c of INDEX2_CASES) {
      assertions.push(`    assert_eq!(str_builtins::find_str2(${rsStr(c.s)}, ${rsStr(c.sub)}), ${rsOpt(c.expected)});`);
    }
    for (const c of INDEX3_CASES) {
      assertions.push(
        `    assert_eq!(str_builtins::find_str3(${rsStr(c.s)}, ${rsStr(c.sub)}, ${c.from.toString()}_i64), ${rsOpt(c.expected)});`,
      );
    }
    assertions.push(
      `    struct DummyDeps;`,
      `    impl str_builtins_workflows::FormatSummaryDeps for DummyDeps {}`,
      `    let mut deps = DummyDeps;`,
      `    let wf_out = str_builtins_workflows::run_format_summary(&mut deps, "a😀b", -42_i64, &["x".to_string(), "y".to_string()]);`,
      `    assert_eq!(wf_out, str_builtins_workflows::WorkflowOutcome::Ok("-42:😀:x|y:2:3".to_string()));`,
      `    println!("RUST_OK");`,
    );

    const mainRs = `${mods.join('\n')}\n\nfn main() {\n${assertions.join('\n')}\n}\n`;
    const res = await runRustGeneratedModule({ files, mainRs });
    if (!res.compileOk || res.runStatus !== 0) {
      throw new Error(`Rust verification failed:\nCOMPILE:\n${res.compileOutput}\nSTDERR:\n${res.stderr}\nSTDOUT:\n${res.stdout}`);
    }
    expect(res.stdout.trim()).toBe('RUST_OK');
  }, 60_000);

  test('Z3 SMT encodes int_to_str/slice_str/index_of_str/join_str soundly, handles negative int_to_str, and keeps open-list join_str non-proved', async () => {
    const smtSpec = `canon 1.0
area z3_str

law neg_five_exact [pure]
  because "Negative integer formats with leading minus sign." {
  int_to_str(-5) == "-5"
}

law bad_neg_five_empty [pure]
  because "Negative control: SMT-LIB str.from_int(-5) would falsely return empty string if unwrapped." {
  int_to_str(-5) == ""
}

law bad_neg_five_pos [pure]
  because "Negative control: negative integer must not drop its minus sign." {
  int_to_str(-5) == "5"
}

law neg_int_has_minus [pure]
  because "Every negative integer formats starting with '-'." {
  for any n: Int: n < 0 implies starts_with(int_to_str(n), "-")
}

law slice_codepoint_emoji [pure]
  because "Code-point slice extracts astral emoji cleanly." {
  slice_str("a😀b", 1, 2) == "😀"
}

law slice_inverted_empty [pure]
  because "Inverted slice bounds always yield empty string." {
  for any s: String, a: Int, b: Int: a >= b implies slice_str(s, a, b) == ""
}

law index_of_emoji_and_empty [pure]
  because "index_of_str uses code-point indices and exact empty-needle bounds." {
  index_of_str("a😀b", "b") == some(2)
  and index_of_str("a😀b", "", 3) == some(3)
  and index_of_str("a😀b", "", 4) == none
  and index_of_str("a😀b", "a", -10) == some(0)
}

law join_literal_unroll [pure]
  because "Literal list join_str lowers to nested str.++." {
  for any a: String, b: String:
    join_str([a, b], "-") == concat_str(concat_str(a, "-"), b)
    and join_str([], "-") == ""
}

law join_open_symbolic [pure]
  because "Open symbolic list join_str must not claim an unbounded SMT proof." {
  for any xs: List<String>, sep: String: len(join_str(xs, sep)) >= 0
}
`;
    const program = compileSpec(smtSpec, 'z3_str.canon');
    const area = program.areas.get('z3_str')!;
    const irArea = getOrLowerArea(area, program);
    const byName = new Map(irArea.laws.map(l => [l.name, l]));

    // 1. Deterministic SMT-LIB2 encoding checks (always run, even without native Z3 binary)
    const encNeg = encodeProvePureSmt({ capability: 'prove_pure', area, irArea, program, law: byName.get('neg_five_exact')! });
    expect(encNeg.supported).toBe(true);
    if (encNeg.supported) {
      expect(encNeg.value.smtLib2).toContain('SLIA');
      // Must explicitly handle negative integers via (ite (< x 0) (str.++ "-" (str.from_int (- x))) (str.from_int x))
      expect(encNeg.value.smtLib2).toContain('(str.++ "-" (str.from_int (- _ci_');
      expect(encNeg.value.smtLib2).toContain('(ite (< _ci_');
    }

    const encSlice = encodeProvePureSmt({ capability: 'prove_pure', area, irArea, program, law: byName.get('slice_inverted_empty')! });
    expect(encSlice.supported).toBe(true);
    if (encSlice.supported) {
      expect(encSlice.value.smtLib2).toContain('(str.substr ');
      expect(encSlice.value.smtLib2).toContain('(str.len ');
    }

    const encIdx = encodeProvePureSmt({ capability: 'prove_pure', area, irArea, program, law: byName.get('index_of_emoji_and_empty')! });
    expect(encIdx.supported).toBe(true);
    if (encIdx.supported) {
      expect(encIdx.value.smtLib2).toContain('(str.indexof ');
      expect(encIdx.value.smtLib2).toContain('(ite (> _ist_');
    }

    const encJoinLit = encodeProvePureSmt({ capability: 'prove_pure', area, irArea, program, law: byName.get('join_literal_unroll')! });
    expect(encJoinLit.supported).toBe(true);
    if (encJoinLit.supported) {
      expect(encJoinLit.value.smtLib2).toContain('(str.++ ');
    }

    // Open symbolic List<String> MUST be rejected as unsupported_fragment — never proved!
    const encJoinOpen = encodeProvePureSmt({ capability: 'prove_pure', area, irArea, program, law: byName.get('join_open_symbolic')! });
    expect(encJoinOpen.supported).toBe(false);

    // Even with a mock solver that would always say "unsat", open-list join_str MUST stay unknown/unsupported_fragment
    let solverCalls = 0;
    const alwaysUnsatMock: SmtSolverExecutor = {
      id: 'mock_unsat',
      async solve() {
        solverCalls += 1;
        return { status: 'unsat', elapsedMs: 1 };
      },
    };
    const mockBackend = createZ3VerificationBackend(alwaysUnsatMock);
    const openLaw = byName.get('join_open_symbolic')!;
    const vMockOpen = await mockBackend.verify!({
      capability: 'prove_pure',
      area,
      irArea,
      program,
      law: openLaw,
    });
    expect(vMockOpen.kind).toBe('unknown');
    if (vMockOpen.kind === 'unknown') {
      expect(vMockOpen.reason).toBe('unsupported_fragment');
    }
    expect(solverCalls).toBe(0);

    const mockReg = createDefaultVerificationBackendRegistry().register(mockBackend);
    const portfolio = await runPureLawPortfolio({ area, program, law: openLaw, registry: mockReg, preferredSolverId: mockBackend.id });
    expect(portfolio.verdict.kind).not.toBe('proved');

    // 2. Live Z3 verification when z3 binary or z3-solver WASM is installed
    const z3 = await detectZ3Executor();
    if (z3 !== null) {
      const backend = createZ3VerificationBackend(z3);
      const prove = async (name: string) =>
        backend.verify!({
          capability: 'prove_pure',
          area,
          irArea,
          program,
          law: byName.get(name)!,
          budget: { timeoutMs: 10_000 },
        });
      expect((await prove('neg_five_exact')).kind).toBe('proved');
      expect((await prove('bad_neg_five_empty')).kind).toBe('witness');
      expect((await prove('bad_neg_five_pos')).kind).toBe('witness');
      expect((await prove('neg_int_has_minus')).kind).toBe('proved');
      expect((await prove('slice_codepoint_emoji')).kind).toBe('proved');
      expect((await prove('slice_inverted_empty')).kind).toBe('proved');
      expect((await prove('index_of_emoji_and_empty')).kind).toBe('proved');
      expect((await prove('join_literal_unroll')).kind).toBe('proved');
      const vLiveOpen = await prove('join_open_symbolic');
      expect(vLiveOpen.kind).toBe('unknown');
    }
  }, 30_000);

  test('Markdown English verbalizer renders all 4 string built-ins cleanly', () => {
    const program = compileSpec(PARITY_SPEC);
    const area = program.areas.get('str_builtins')!;
    const md = generateMarkdownForArea(area, program, { audience: 'dev' });
    expect(md).toContain('decimal string of');
    expect(md).toContain('code points');
    expect(md).toContain('joined with');
    expect(md).toContain('first code-point index of');
  });
});
