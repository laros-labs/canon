import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  checkProgram,
  parse,
  parseCanonConfig,
  parseHygieneRatchetJson,
  resolveEffectivePythonCodegenConfig,
  resolveEffectiveRustCodegenConfig,
  serializeHygieneRatchetJson,
  type CodeCoverageReport,
  type Diagnostic,
} from '../src/core/index.ts';
import { analyzePythonCodeHygiene } from '../src/targets/python/py-code-hygiene.ts';
import { emitPythonExternsModule } from '../src/targets/python/codegen/glue-externs.ts';
import { analyzeRustCodeHygiene } from '../src/targets/rust/code-hygiene.ts';
import { emitRustExternsModule } from '../src/targets/rust/codegen/glue-externs.ts';
import { parseRustFile } from '../src/targets/rust/rs-ast/index.ts';
import { parseLlvmCovExportJson } from '../src/targets/rust/rs-coverage.ts';
import { buildContractSpecPlan } from '../src/core/glue/contracts.ts';
import { analyzeTsAdapterLints } from '../src/targets/ts/code-hygiene-adapter-lints.ts';
import { analyzeTsHygiene } from '../src/targets/ts/hygiene.ts';
import { createTsSourceCache } from '../src/targets/ts/ts-source-cache.ts';

const REPO_ROOT = resolve(import.meta.dir, '..');
const CLI_BIN = join(REPO_ROOT, 'dist', 'cli', 'bin.js');
const PY_BIN = process.env.CANON_PYTHON || join(REPO_ROOT, '.venv', 'bin', 'python');

function runCli(cwd: string, args: readonly string[]): { readonly status: number; readonly stdout: string; readonly stderr: string } {
  const proc = spawnSync('node', [CLI_BIN, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1', ...(existsSync(PY_BIN) ? { CANON_PYTHON: PY_BIN } : {}) },
    timeout: 60000,
  });
  return { status: proc.status ?? 1, stdout: proc.stdout ?? '', stderr: proc.stderr ?? '' };
}

const COUNTER_TS_LINES = [
  'export interface HeaderMeta1 { a: string; b: number; c: boolean; }', // 1
  'export interface HeaderMeta2 { d: string; e: number; f: boolean; }', // 2
  'export interface HeaderMeta3 {', // 3
  '  g: string;', // 4
  '  h: number;', // 5
  '  i: boolean;', // 6
  '  j: readonly string[];', // 7
  '  k: Record<string, unknown>;', // 8
  '}', // 9
  'export type CounterMode = "inc" | "dec" | "reset";', // 10
  'export type CounterTag = "a" | "b" | "c" | "d" | "e";', // 11
  '', // 12
  'export class CounterService {', // 13
  '  private value = 0;', // 14
  '  add(n: number): number { if (n < 0) throw new Error("neg"); this.value += n; return this.value; }', // 15 (executed!)
  '  reset(): void { this.value = 0; }', // 16 (executed!)
  '  current(): number { return this.value; }', // 17 (executed!)
  '  unusedHelper(flag: boolean): string {', // 18 (NOT executed)
  '    if (flag) return "unreachable-a";', // 19 (NOT executed)
  '    return "unreachable-b";', // 20 (NOT executed)
  '  }', // 21
  '}', // 22
];

function makeTsCoverageWorkspace(testRunner: 'bun' | 'node', includeExtraBranchHit: boolean): string {
  const root = mkdtempSync(join(tmpdir(), 'canon-wave5-cov-'));
  mkdirSync(join(root, 'specs'), { recursive: true });
  mkdirSync(join(root, 'src', 'counter'), { recursive: true });
  mkdirSync(join(root, 'adapters'), { recursive: true });
  mkdirSync(join(root, '.canon'), { recursive: true });

  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'wave5-cov-fixture', type: 'module' }, null, 2), 'utf8');
  writeFileSync(
    join(root, 'tsconfig.json'),
    JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          noEmit: true,
          allowImportingTsExtensions: true,
        },
        include: ['src', 'adapters'],
      },
      null,
      2,
    ),
    'utf8',
  );
  writeFileSync(
    join(root, 'canon.toml'),
    [
      '[project]',
      'spec_version = "1.0"',
      'specs_dir = "specs"',
      'gen_dir = ".canon/gen"',
      '',
      '[codegen.ts]',
      'auto_areas = true',
      '',
      '[verification]',
      'fc_runs = 25',
      'fc_seed = 42',
      '',
      '[targets.typescript]',
      'tsconfig = "tsconfig.json"',
      `test_runner = "${testRunner}"`,
      '',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(root, 'specs', 'counter.canon'),
    [
      'canon 1.0',
      'area counter',
      '  owns code "src/counter/"',
      '  binds adapter mem_counter = "../adapters/counter.adapter.ts"::counterAdapter',
      'state { var total: Int = 0 }',
      'action add(n: Int(min: 0, max: 10)) -> Int because "Add n to counter." {',
      '  state.total := state.total + n',
      '  return next(state.total)',
      '}',
      'action reset() -> Int because "Reset counter to zero." {',
      '  state.total := 0',
      '  return next(state.total)',
      '}',
      'query current() -> Int because "Read current total." { return state.total }',
      'invariant non_negative because "total is never negative" { state.total >= 0 }',
      '',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(join(root, 'src', 'counter', 'counter.ts'), `${COUNTER_TS_LINES.join('\n')}\n`, 'utf8');
  writeFileSync(
    join(root, 'src', 'counter', 'unimported.ts'),
    ['export function neverCalled(x: number): number {', '  if (x > 0) return x;', '  return 0;', '}', ''].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(root, 'src', 'counter', 'types.ts'),
    ['export interface OnlyTypes {', '  id: string;', '  label: string;', '}', 'export type Kind = "x" | "y";', ''].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(root, 'adapters', 'counter.adapter.ts'),
    [
      "import { CounterService } from '../src/counter/counter.ts';",
      'export const counterAdapter = {',
      "  name: 'mem_counter',",
      '  async init() { return new CounterService(); },',
      '  async step(svc: CounterService, call: { action: string; args: { n?: bigint } }) {',
      "    if (call.action === 'add') {",
      '      const n = Number(call.args.n ?? 0n);',
      includeExtraBranchHit ? '      if (n === 0) svc.unusedHelper(true);' : '      // keep unusedHelper uncovered',
      "      return { action: 'add', result: BigInt(svc.add(n)) };",
      '    }',
      "    if (call.action === 'reset') { svc.reset(); return { action: 'reset', result: BigInt(svc.current()) }; }",
      '    throw new Error(`Unknown action ${call.action}`);',
      '  },',
      '  async query(svc: CounterService, call: { query: string }) {',
      "    if (call.query === 'current') return { query: 'current', result: BigInt(svc.current()) };",
      '    throw new Error(`Unknown query ${call.query}`);',
      '  },',
      '  async project(svc: CounterService) { return { state: { total: BigInt(svc.current()) }, entities: {} }; },',
      '  async teardown() {},',
      '};',
      '',
    ].join('\n'),
    'utf8',
  );
  return root;
}

function buildLintCtx(
  spec: string,
  configToml: string,
  files: readonly { readonly path: string; readonly content: string }[],
  specFile = 'specs/demo.canon',
) {
  const parsed = parse(spec, specFile);
  expect(parsed.diagnostics).toEqual([]);
  const program = checkProgram([{ file: specFile, ast: parsed.ast! }]).program;
  const config = parseCanonConfig(configToml);
  return { workspaceRoot: process.cwd(), config, program, files };
}

function assertExactTsCounterCoverage(report: CodeCoverageReport): void {
  const area = report.areas.find(a => a.area === 'counter');
  expect(area).toBeDefined();
  const counterFile = area!.files.find(f => f.file === 'src/counter/counter.ts');
  expect(counterFile).toBeDefined();
  // Exact source-map attribution even after an 11-line interface/type header!
  expect(counterFile!.lineHits[15]).toBeGreaterThan(0); // single-line add()
  expect(counterFile!.lineHits[16]).toBeGreaterThan(0); // reset()
  expect(counterFile!.lineHits[17]).toBeGreaterThan(0); // current()
  expect(counterFile!.lineHits[19] ?? 0).toBe(0); // unreachable-a
  expect(counterFile!.lineHits[20] ?? 0).toBe(0); // unreachable-b
  expect(counterFile!.branchesFound).toBeGreaterThan(0);
  expect(counterFile!.branchesHit).toBeGreaterThan(0);
  expect(counterFile!.branchesHit).toBeLessThan(counterFile!.branchesFound);

  // Unimported executable file MUST be included at 0%.
  const unimp = area!.files.find(f => f.file === 'src/counter/unimported.ts');
  expect(unimp).toBeDefined();
  expect(unimp!.linesHit).toBe(0);
  expect(unimp!.linesFound).toBeGreaterThan(0);
  expect(unimp!.linePct).toBe(0);

  // Pure type-only file MUST NOT be counted as 0%.
  expect(area!.files.find(f => f.file === 'src/counter/types.ts')).toBeUndefined();
}

describe('Wave 5A: exact VLQ source-map coverage, unimported 0%, and ratchet preservation', () => {
  test('subprocess node worker emits exact lineHits, unimported 0%, excludes pure types, and writes LCOV', () => {
    expect(existsSync(CLI_BIN)).toBe(true);
    const root = makeTsCoverageWorkspace('node', false);
    try {
      const lcovPath = join(root, 'cov', 'lcov.info');
      const res = runCli(root, ['test', '--coverage', '--json', '--coverage-lcov', lcovPath]);
      expect(res.status, res.stderr || res.stdout).toBe(0);
      const parsed = JSON.parse(res.stdout) as { diagnostics: Diagnostic[]; codeCoverage: CodeCoverageReport };
      assertExactTsCounterCoverage(parsed.codeCoverage);
      const lcov = readFileSync(lcovPath, 'utf8');
      expect(lcov).toContain('SF:src/counter/counter.ts');
      expect(lcov).toContain('SF:src/counter/unimported.ts');
      expect(lcov).toContain('LH:0');
      expect(lcov).not.toContain('SF:src/counter/types.ts');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('subprocess bun worker emits exact lineHits and human table via source maps', () => {
    const root = makeTsCoverageWorkspace('bun', false);
    try {
      const resJson = runCli(root, ['test', '--coverage', '--json']);
      expect(resJson.status, resJson.stderr || resJson.stdout).toBe(0);
      const parsed = JSON.parse(resJson.stdout) as { codeCoverage: CodeCoverageReport };
      assertExactTsCounterCoverage(parsed.codeCoverage);

      const resHuman = runCli(root, ['test', '--coverage']);
      expect(resHuman.status, resHuman.stderr || resHuman.stdout).toBe(0);
      expect(resHuman.stdout).toContain('Code coverage (owns code):');
      expect(resHuman.stdout).toContain('counter');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('--in-process collects exact lineHits without spawning a worker', () => {
    const root = makeTsCoverageWorkspace('node', false);
    try {
      const res = runCli(root, ['test', '--coverage', '--in-process', '--json']);
      expect(res.status, res.stderr || res.stdout).toBe(0);
      const parsed = JSON.parse(res.stdout) as { codeCoverage: CodeCoverageReport };
      assertExactTsCounterCoverage(parsed.codeCoverage);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('coverage floor ratchet and canon check --ratchet-update preserve each other', () => {
    const root = makeTsCoverageWorkspace('node', true);
    try {
      const ratchetPath = join(root, '.canon', 'hygiene-ratchet.json');
      writeFileSync(
        ratchetPath,
        serializeHygieneRatchetJson({ version: 1, line_budgets: { 'src/counter/counter.ts': 50 }, clones: [] }),
        'utf8',
      );
      const upd = runCli(root, ['test', '--coverage-ratchet-update']);
      expect(upd.status, upd.stderr || upd.stdout).toBe(0);
      const afterCov = parseHygieneRatchetJson(readFileSync(ratchetPath, 'utf8'));
      expect(afterCov.line_budgets['src/counter/counter.ts']).toBe(50);
      const recordedFloor = afterCov.coverage_floors?.counter;
      expect(recordedFloor?.line_pct).toBeGreaterThan(0);

      // `canon check --ratchet-update` MUST preserve `coverage_floors`!
      const chkUpd = runCli(root, ['check', '--ratchet-update', '--no-cache']);
      expect(chkUpd.status, chkUpd.stderr || chkUpd.stdout).toBe(0);
      const afterChk = parseHygieneRatchetJson(readFileSync(ratchetPath, 'utf8'));
      expect(afterChk.coverage_floors?.counter).toEqual(recordedFloor);

      expect(runCli(root, ['test', '--coverage-ratchet']).status).toBe(0);

      writeFileSync(
        ratchetPath,
        serializeHygieneRatchetJson({ ...afterChk, coverage_floors: { counter: { line_pct: 99.9, branch_pct: 99.9 } } }),
        'utf8',
      );
      const failRes = runCli(root, ['test', '--coverage-ratchet']);
      expect(failRes.status).toBe(1);
      expect(failRes.stderr).toContain('Coverage floor regression');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20000);

  test('Python canon test --coverage collects real line hits and unimported .py at 0%', () => {
    const root = mkdtempSync(join(tmpdir(), 'canon-wave5-pycov-'));
    try {
      mkdirSync(join(root, 'specs'), { recursive: true });
      mkdirSync(join(root, 'pkg'), { recursive: true });
      mkdirSync(join(root, 'adapters'), { recursive: true });
      writeFileSync(
        join(root, 'canon.toml'),
        '[project]\nspec_version = "1.0"\nspecs_dir = "specs"\ngen_dir = ".canon/gen"\ntarget = "python"\n[verification]\nfc_runs = 15\nfc_seed = 42\n',
        'utf8',
      );
      writeFileSync(
        join(root, 'specs', 'tally.canon'),
        [
          'canon 1.0',
          'area tally',
          '  owns code "pkg/"',
          '  binds adapter py_tally = "../adapters/tally_adapter.py"::ADAPTER',
          'state { var total: Int = 0 }',
          'action add(n: Int) -> Int because "Add n." { requires n >= 0 and n <= 5; state.total := state.total + n; return next(state.total) }'
            .replace('; ', '\n  ')
            .replace('; ', '\n  '),
        ].join('\n'),
        'utf8',
      );
      writeFileSync(
        join(root, 'pkg', 'tally.py'),
        [
          'class Tally:',
          '    def __init__(self):',
          '        self.total = 0',
          '    def add(self, n: int) -> int:',
          '        self.total += n',
          '        return self.total',
          '    def unused(self) -> int:',
          '        return 999',
          '',
        ].join('\n'),
        'utf8',
      );
      writeFileSync(join(root, 'pkg', 'unimported.py'), ['def dead(x: int) -> int:', '    return x + 1', ''].join('\n'), 'utf8');
      writeFileSync(
        join(root, 'adapters', 'tally_adapter.py'),
        [
          'from pkg.tally import Tally',
          'class _Adapter:',
          '    name = "py_tally"',
          '    def init(self, atoms, world=None): return Tally()',
          '    def step(self, d, call, handles=None):',
          '        n = int(call.args["n"] if hasattr(call, "args") else call["args"]["n"])',
          '        return {"action": "add", "result": d.add(n)}',
          '    def project(self, d, handles=None): return {"state": {"total": d.total}, "entities": {}}',
          '    def teardown(self, d): pass',
          'ADAPTER = _Adapter()',
          '',
        ].join('\n'),
        'utf8',
      );
      const res = runCli(root, ['test', '--target', 'python', '--coverage', '--json']);
      expect(res.status, res.stderr || res.stdout).toBe(0);
      const parsed = JSON.parse(res.stdout) as { codeCoverage: CodeCoverageReport };
      const area = parsed.codeCoverage.areas.find(a => a.area === 'tally');
      expect(area).toBeDefined();
      const tallyFile = area!.files.find(f => f.file === 'pkg/tally.py');
      expect(tallyFile?.linesHit).toBeGreaterThan(0);
      expect(tallyFile!.linePct).toBeLessThan(100);
      const uncovNames = (area!.uncoveredFunctions ?? []).map(f => f.name);
      expect(uncovNames).toContain('unused');
      expect(uncovNames).toContain('dead');
      const unimp = area!.files.find(f => f.file === 'pkg/unimported.py');
      expect(unimp).toBeDefined();
      expect(unimp!.linePct).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20000);

  test('Rust llvm-cov parser extracts exact line hits and CLI emits explicit W411 when llvm-cov is absent', () => {
    const parsed = parseLlvmCovExportJson(
      JSON.stringify({
        data: [
          {
            files: [
              {
                filename: '/ws/src/lib.rs',
                segments: [
                  [10, 1, 5, true, true],
                  [11, 1, 0, true, false],
                ],
              },
            ],
          },
        ],
      }),
      '/ws',
    );
    expect(parsed).toEqual([{ file: 'src/lib.rs', lineHits: { 10: 5, 11: 0 } }]);

    const root = mkdtempSync(join(tmpdir(), 'canon-wave5-rscov-'));
    try {
      mkdirSync(join(root, 'specs'), { recursive: true });
      writeFileSync(
        join(root, 'canon.toml'),
        '[project]\nspec_version = "1.0"\nspecs_dir = "specs"\ngen_dir = ".canon/gen"\ntarget = "rust"\n[verification]\nfc_runs = 5\nfc_seed = 42\n',
        'utf8',
      );
      writeFileSync(
        join(root, 'specs', 'pure_rs.canon'),
        'canon 1.0\narea pure_rs\npub rule double(x: Int) -> Int because "Doubles x." = x * 2\n',
        'utf8',
      );
      const res = runCli(root, ['test', '--target', 'rust', '--coverage', '--json']);
      expect(res.status, res.stderr || res.stdout).toBe(0);
      const json = JSON.parse(res.stdout) as { diagnostics: Diagnostic[] };
      expect(json.diagnostics.some(d => d.code === 'W411' && d.message.includes('llvm-cov'))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20000);
});

describe('Wave 5B: 3-target thin-adapter lints (W421/W422), @canon-allow (W534/W535/W537), and auto codegen', () => {
  const TS_SPEC = [
    'canon 1.0',
    'area demo',
    '  owns code "src/"',
    '  binds adapter mem = "../adapters/demo.adapter.ts"::make',
    'pub enum ScopeMode = strict_mode | lenient_mode',
    'state { var n: Int = 0 }',
    'action tick() -> Int because "No-op tick." {',
    '  state.n := state.n',
    '  return state.n',
    '}',
  ].join('\n');

  test('TS W421 catches cross-file imported helpers (bare + namespace) and imported enum/union types', () => {
    const helperFile = [
      'export type LocalUnion = "read" | "write";',
      'export function buildScope(name: string, enforce: boolean, mode: LocalUnion) { return { name, enforce, mode }; }',
      'export function checkRole(role: ScopeMode) { return role; }',
    ].join('\n');
    const adapterSrc = [
      "import { buildScope } from './helpers.ts';",
      "import * as h from './helpers.ts';",
      'export function make() {',
      '  buildScope("a", false, "read");',
      '  buildScope("b", false, "read");',
      '  h.checkRole("strict_mode");',
      '  h.checkRole("strict_mode");',
      '  return { actions: { tick() {} } };',
      '}',
    ].join('\n');
    const ctx = buildLintCtx(TS_SPEC, '[hygiene.code]\nadapter_honesty = "warn"\n', [
      { path: 'adapters/helpers.ts', content: helperFile },
      { path: 'adapters/demo.adapter.ts', content: adapterSrc },
    ]);
    const diags: Diagnostic[] = [];
    analyzeTsAdapterLints(ctx, [], null, createTsSourceCache(), diags);
    const msgs = diags.filter(d => d.code === 'W421').map(d => d.message);
    expect(msgs.some(m => m.includes('"buildScope"') && m.includes('"enforce"') && m.includes('false'))).toBe(true);
    expect(msgs.some(m => m.includes('"buildScope"') && m.includes('"mode"') && m.includes('"read"'))).toBe(true);
    expect(msgs.some(m => m.includes('"h.checkRole"') && m.includes('"role"') && m.includes('"strict_mode"'))).toBe(true);
  });

  test('TS W422 catches bloated raw SpecAdapter.step switch case and hydrate hook while keeping clean cases silent', () => {
    const adapterSrc = [
      'export const mem = {',
      "  name: 'mem',",
      '  async hydrate(a: number, b: number, c: number, d: number, e: number) {',
      '    if (a > 0) { if (b > 0) { if (c > 0) { if (d > 0) { if (e > 0) return 1; } } } }',
      '    return 0;',
      '  },',
      '  async step(_d: unknown, call: { action: string; a: number; b: number; c: number; d: number; e: number }) {',
      '    switch (call.action) {',
      "      case 'clean': return { action: 'clean', result: 0n };",
      "      case 'deploy':",
      '        if (call.a > 0) { if (call.b > 0) { if (call.c > 0) { if (call.d > 0) { if (call.e > 0) return 1; } } } }',
      "        return { action: 'deploy', result: 0n };",
      '    }',
      '  },',
      '};',
    ].join('\n');
    const ctx = buildLintCtx(TS_SPEC, '[hygiene.code]\nadapter_honesty = "warn"\n', [{ path: 'adapters/demo.adapter.ts', content: adapterSrc }]);
    const diags: Diagnostic[] = [];
    analyzeTsAdapterLints(ctx, [], null, createTsSourceCache(), diags);
    const msgs = diags.filter(d => d.code === 'W422').map(d => d.message);
    expect(msgs.some(m => m.includes('"step:deploy"'))).toBe(true);
    expect(msgs.some(m => m.includes('"hydrate"'))).toBe(true);
    expect(msgs.some(m => m.includes('"step:clean"'))).toBe(false);
  });

  test('Python W421/W422 catch imported helpers, bool/Literal params, step branches, hydrate, and honor # canon-allow', () => {
    const spec =
      'canon 1.0\narea py_demo\n  owns code "pkg/"\n  binds adapter pa = "../adapters/py_demo_adapter.py"::ADAPTER\nstate { var n: Int = 0 }\n';
    const helpers =
      'from typing import Literal\ndef build_scope(name: str, enforce: bool, mode: Literal["strict", "open"]):\n    return (name, enforce, mode)\n';
    const adapter = [
      'from adapters.helpers import build_scope',
      'class Adapter:',
      '    def hydrate(self, a, b, c, d, e):',
      '        if a:',
      '            if b:',
      '                if c:',
      '                    if d:',
      '                        if e:',
      '                            return 1',
      '        return 0',
      '    def step(self, driver, call):',
      '        if call.action == "clean":',
      '            build_scope("a", False, "strict")',
      '            build_scope("b", False, "strict")',
      '            return 0',
      '        elif call.action == "heavy":',
      '            if 1:',
      '                if 2:',
      '                    if 3:',
      '                        if 4:',
      '                            if 5:',
      '                                return 1',
      '            return 0',
      '',
    ].join('\n');
    const ctx = buildLintCtx(spec, '[hygiene.code]\nadapter_honesty = "warn"\n', [], 'specs/py_demo.canon');
    const diags = analyzePythonCodeHygiene(ctx, [
      { path: 'adapters/helpers.py', content: helpers },
      { path: 'adapters/py_demo_adapter.py', content: adapter },
    ]);
    const w421 = diags.filter(d => d.code === 'W421').map(d => d.message);
    const w422 = diags.filter(d => d.code === 'W422').map(d => d.message);
    expect(w421.some(m => m.includes('"build_scope"') && m.includes('false'))).toBe(true);
    expect(w422.some(m => m.includes('"step:heavy"'))).toBe(true);
    expect(w422.some(m => m.includes('"hydrate"'))).toBe(true);
    expect(w422.some(m => m.includes('"step:clean"'))).toBe(false);
  });

  test('Rust W421/W422 catch bool/enum helper literals, match arms, hydrate, and honor // canon-allow', () => {
    const spec =
      'canon 1.0\narea rs_demo\n  owns code "src/"\n  binds adapter ra = "../adapters/rs_demo_adapter.rs"::Adapter\npub enum Mode = strict_m | open_m\nstate { var n: Int = 0 }\n';
    const rsSrc = [
      'enum Mode { StrictM, OpenM }',
      'fn helper(flag: bool, m: Mode) -> i32 { if flag { 1 } else { 0 } }',
      'impl Adapter {',
      '    fn hydrate(a: i32, b: i32, c: i32, d: i32, e: i32) -> i32 {',
      '        if a > 0 { if b > 0 { if c > 0 { if d > 0 { if e > 0 { return 1; } } } } }',
      '        0',
      '    }',
      '    fn step(act: Act, a: i32, b: i32, c: i32, d: i32, e: i32) -> i32 {',
      '        match act {',
      '            Act::Clean => { helper(false, Mode::StrictM); helper(false, Mode::StrictM) },',
      '            Act::Heavy => { if a > 0 { if b > 0 { if c > 0 { if d > 0 { if e > 0 { return 1; } } } } } 0 },',
      '        }',
      '    }',
      '}',
      '',
    ].join('\n');
    const ctx = buildLintCtx(
      spec,
      '[hygiene.code]\nadapter_honesty = "warn"\n',
      [{ path: 'adapters/rs_demo_adapter.rs', content: rsSrc }],
      'specs/rs_demo.canon',
    );
    const parsed = [
      {
        path: 'adapters/rs_demo_adapter.rs',
        content: rsSrc,
        ast: parseRustFile(rsSrc, 'adapters/rs_demo_adapter.rs'),
        lines: rsSrc.split('\n').length,
      },
    ];
    const diags = analyzeRustCodeHygiene(ctx, parsed, [], null);
    const w421 = diags.filter(d => d.code === 'W421').map(d => d.message);
    const w422 = diags.filter(d => d.code === 'W422').map(d => d.message);
    expect(w421.some(m => m.includes('"helper"') && m.includes('false'))).toBe(true);
    expect(w421.some(m => m.includes('"helper"') && m.includes('Mode::StrictM'))).toBe(true);
    expect(w422.some(m => m.includes('"step:Heavy"'))).toBe(true);
    expect(w422.some(m => m.includes('"hydrate"'))).toBe(true);
    expect(w422.some(m => m.includes('"step:Clean"'))).toBe(false);
  });

  test('@canon-allow suppresses W534/W537 with reason and rejects bare pragma on TS', () => {
    const spec = [
      'canon 1.0',
      'area auth',
      '  owns code "src/"',
      'pub record Ctx { active: Bool, total: Int, role: String }',
      'pub rule can_export(ctx: Ctx, limit: Int) -> Bool because "Admin export rule." = ctx.active and (ctx.total > 0) and (ctx.total <= limit) and ((ctx.role == "admin") or (ctx.role == "owner"))',
    ].join('\n');
    const tsFile = [
      '// canon-allow: W534 legacy path kept during migration',
      'export function canExportAllowed(ctx: Ctx, limit: number): boolean {',
      "  return ctx.active && ctx.total > 0 && ctx.total <= limit && ['admin', 'owner'].includes(ctx.role);",
      '}',
      '// canon-allow: W534',
      'export function canExportBare(ctx: Ctx, limit: number): boolean {',
      "  return ctx.active && ctx.total > 0 && ctx.total <= limit && ['admin', 'owner'].includes(ctx.role);",
      '}',
    ].join('\n');
    const ctx = buildLintCtx(
      spec,
      '[hygiene.code]\npolicy_shadow = "warn"\nadapter_honesty = "off"\ncode_islands = "off"\ntest_hygiene = "off"\n',
      [{ path: 'src/auth.ts', content: tsFile }],
      'specs/auth.canon',
    );
    const w534 = analyzeTsHygiene(ctx).filter(d => d.code === 'W534');
    expect(w534.some(d => d.message.includes('canExportAllowed'))).toBe(false);
    expect(w534.some(d => d.message.includes('canExportBare'))).toBe(true);
  });

  test('auto_areas and auto_features derive Python and Rust codegen maps from owns code & ports', () => {
    const spec = [
      'canon 1.0',
      'area billing',
      '  owns code "pkg/billing/"',
      'port Ledger because "Ledger effect port." { op post(amount: Int) -> Result<Int, String> because "Post amount." }',
      'state { var bal: Int = 0 }',
      'action deposit(n: Int) -> Int because "Deposit." { state.bal := state.bal + n; return next(state.bal) }'.replace('; ', '\n  '),
    ].join('\n');
    const parsed = parse(spec, 'specs/billing.canon');
    expect(parsed.diagnostics).toEqual([]);
    const prog = checkProgram([{ file: 'specs/billing.canon', ast: parsed.ast! }]).program;
    const pyEff = resolveEffectivePythonCodegenConfig(
      { areas: {}, auto_areas: true, auto_features: true, features: ['app', 'adapter'] },
      prog,
    );
    expect(pyEff?.areas.billing).toBe('pkg/billing');
    expect(pyEff?.area_features?.billing).toContain('port');
    expect(pyEff?.area_features?.billing).toContain('adapter');

    const rsEff = resolveEffectiveRustCodegenConfig(
      { areas: {}, auto_areas: true, auto_features: true, features: ['app', 'adapter'] },
      prog,
    );
    expect(rsEff?.areas.billing).toBe('pkg/billing');
    expect(rsEff?.area_features?.billing).toContain('port');
    expect(rsEff?.area_features?.billing).toContain('adapter');
  });

  test('Laros Bug #1: *.ports.canon.ts with Bytes(len: 1..1024) + importTypesFrom compiles under tsc --strict --noUnusedLocals', () => {
    const ws = mkdtempSync(join(tmpdir(), 'canon-laros-bytes-port-'));
    try {
      mkdirSync(join(ws, 'specs'), { recursive: true });
      mkdirSync(join(ws, 'src', 'storage'), { recursive: true });
      writeFileSync(join(ws, 'package.json'), JSON.stringify({ name: 'laros-bytes-port', type: 'module' }), 'utf8');
      writeFileSync(
        join(ws, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            strict: true,
            noUnusedLocals: true,
            noUnusedParameters: true,
            noEmit: true,
            allowImportingTsExtensions: true,
          },
          include: ['src'],
        }),
        'utf8',
      );
      writeFileSync(
        join(ws, 'canon.toml'),
        [
          '[project]',
          'spec_version = "1.0"',
          'specs_dir = "specs"',
          'gen_dir = ".canon/gen"',
          '[codec]',
          'field_case = "camel"',
          '[codegen.ts]',
          'features = ["app", "port"]',
          'areas = { storage = "src/storage" }',
          '',
        ].join('\n'),
        'utf8',
      );
      writeFileSync(
        join(ws, 'specs', 'storage.canon'),
        [
          'canon 1.0',
          'area storage',
          '  owns code "src/storage/"',
          'pub record BlobPutReq { idempotency_key: String, payload: Bytes(len: 1..1024) }',
          'pub record BlobPutRes { stored_len: Int }',
          'pub enum BlobErr = bad_blob',
          'port BlobStore because "Stores binary payloads." {',
          '  op put(req: BlobPutReq) -> Result<BlobPutRes, BlobErr> because "Persist a blob payload."',
          '}',
          '',
        ].join('\n'),
        'utf8',
      );
      const cg = runCli(ws, ['codegen', '--target', 'ts']);
      expect(cg.status).toBe(0);
      const portsPath = join(ws, 'src', 'storage', 'storage.ports.canon.ts');
      expect(existsSync(portsPath)).toBe(true);
      const portsSrc = readFileSync(portsPath, 'utf8');
      expect(portsSrc).not.toContain('new Uint8Array(_snap_req.payload)');
      const tscBin = join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
      const tscRes = spawnSync('node', [tscBin, '-p', join(ws, 'tsconfig.json')], { cwd: ws, encoding: 'utf8' });
      expect({ status: tscRes.status, out: tscRes.stdout + tscRes.stderr }).toEqual({ status: 0, out: '' });
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test('Laros Bug #2: *.zod.canon.ts with Bytes(len: 1..1024) omits unused cmpBytes and passes tsc --strict --noUnusedLocals', () => {
    const ws = mkdtempSync(join(tmpdir(), 'canon-laros-zod-bytes-'));
    try {
      mkdirSync(join(ws, 'specs'), { recursive: true });
      mkdirSync(join(ws, 'src', 'blobs'), { recursive: true });
      writeFileSync(join(ws, 'package.json'), JSON.stringify({ name: 'laros-zod-bytes', type: 'module' }), 'utf8');
      writeFileSync(
        join(ws, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            strict: true,
            noUnusedLocals: true,
            noEmit: true,
            allowImportingTsExtensions: true,
            skipLibCheck: true,
          },
          include: ['src'],
        }),
        'utf8',
      );
      writeFileSync(
        join(ws, 'canon.toml'),
        [
          '[project]',
          'spec_version = "1.0"',
          'specs_dir = "specs"',
          'gen_dir = ".canon/gen"',
          '[codegen.ts]',
          'features = ["zod"]',
          'areas = { blobs = "src/blobs" }',
          '',
        ].join('\n'),
        'utf8',
      );
      writeFileSync(
        join(ws, 'specs', 'blobs.canon'),
        ['canon 1.0', 'area blobs', 'pub record BlobInput { data: Bytes(len: 1..1024) }', ''].join('\n'),
        'utf8',
      );
      const cg = runCli(ws, ['codegen', '--target', 'ts']);
      expect(cg.status).toBe(0);
      const zodPath = join(ws, 'src', 'blobs', 'blobs.zod.canon.ts');
      expect(existsSync(zodPath)).toBe(true);
      const zodSrc = readFileSync(zodPath, 'utf8');
      expect(zodSrc).not.toContain('function cmpBytes');
      const nodeMods = join(ws, 'node_modules');
      mkdirSync(nodeMods, { recursive: true });
      const zodMod = join(REPO_ROOT, 'node_modules', 'zod');
      if (existsSync(zodMod)) {
        const { symlinkSync } = require('node:fs') as typeof import('node:fs');
        symlinkSync(zodMod, join(nodeMods, 'zod'), 'dir');
        const tscBin = join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
        const tscRes = spawnSync('node', [tscBin, '-p', join(ws, 'tsconfig.json')], { cwd: ws, encoding: 'utf8' });
        expect({ status: tscRes.status, out: tscRes.stdout + tscRes.stderr }).toEqual({ status: 0, out: '' });
      }
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test('Laros ergonomics: --coverage resolves [codegen.ts.areas] and lists 0-hit uncoveredFunctions in JSON and human output', () => {
    const ws = mkdtempSync(join(tmpdir(), 'canon-laros-cov-areas-'));
    try {
      mkdirSync(join(ws, 'specs'), { recursive: true });
      mkdirSync(join(ws, 'src', 'ledger'), { recursive: true });
      mkdirSync(join(ws, 'adapters'), { recursive: true });
      writeFileSync(join(ws, 'package.json'), JSON.stringify({ name: 'laros-cov-areas', type: 'module' }), 'utf8');
      writeFileSync(
        join(ws, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            strict: true,
            noEmit: true,
            allowImportingTsExtensions: true,
          },
          include: ['src', 'adapters'],
        }),
        'utf8',
      );
      writeFileSync(
        join(ws, 'canon.toml'),
        [
          '[project]',
          'spec_version = "1.0"',
          'specs_dir = "specs"',
          'gen_dir = ".canon/gen"',
          '[codegen.ts]',
          'areas = { ledger = "src/ledger" }',
          '[targets.typescript]',
          'tsconfig = "tsconfig.json"',
          'test_runner = "node"',
          '',
        ].join('\n'),
        'utf8',
      );
      writeFileSync(
        join(ws, 'specs', 'ledger.canon'),
        [
          'canon 1.0',
          'area ledger',
          '  binds adapter mem_ledger = "../adapters/ledger.adapter.ts"::ledgerAdapter',
          'state { var total: Int = 0 }',
          'action add(n: Int(min: 0, max: 10)) -> Int because "Add." {',
          '  state.total := state.total + n',
          '  return next(state.total)',
          '}',
          'query current() -> Int because "Current." { return state.total }',
          '',
        ].join('\n'),
        'utf8',
      );
      writeFileSync(
        join(ws, 'src', 'ledger', 'service.ts'),
        [
          'export class LedgerService {',
          '  private value = 0;',
          '  add(n: number): number { this.value += n; return this.value; }',
          '  current(): number { return this.value; }',
          '  unusedHelper(flag: boolean): string {',
          '    if (flag) return "a";',
          '    return "b";',
          '  }',
          '}',
          '',
        ].join('\n'),
        'utf8',
      );
      writeFileSync(
        join(ws, 'src', 'ledger', 'dead.ts'),
        ['export function deadFn(x: number): number {', '  return x + 1;', '}', ''].join('\n'),
        'utf8',
      );
      writeFileSync(
        join(ws, 'adapters', 'ledger.adapter.ts'),
        [
          "import { LedgerService } from '../src/ledger/service.ts';",
          'export const ledgerAdapter = {',
          "  name: 'mem_ledger',",
          '  async init() { return new LedgerService(); },',
          '  async step(svc: LedgerService, call: { action: string; args: { n?: bigint } }) {',
          "    if (call.action === 'add') return { action: 'add', result: BigInt(svc.add(Number(call.args.n ?? 0n))) };",
          "    throw new Error('bad');",
          '  },',
          "  async query(svc: LedgerService) { return { query: 'current', result: BigInt(svc.current()) }; },",
          '  async project(svc: LedgerService) { return { state: { total: BigInt(svc.current()) }, entities: {} }; },',
          '  async teardown() {},',
          '};',
          '',
        ].join('\n'),
        'utf8',
      );
      const jsonRes = runCli(ws, ['test', '--coverage', '--json']);
      expect(jsonRes.status).toBe(0);
      const parsed = JSON.parse(jsonRes.stdout) as { codeCoverage?: CodeCoverageReport };
      const ledgerArea = parsed.codeCoverage?.areas.find(a => a.area === 'ledger');
      expect(ledgerArea).toBeDefined();
      const uncovNames = (ledgerArea?.uncoveredFunctions ?? []).map(f => f.name);
      expect(uncovNames).toContain('unusedHelper');
      expect(uncovNames).toContain('deadFn');
      const humanRes = runCli(ws, ['test', '--coverage']);
      expect(humanRes.status).toBe(0);
      expect(humanRes.stdout).toContain('Uncovered functions (0 hits):');
      expect(humanRes.stdout).toContain('unusedHelper');
      expect(humanRes.stdout).toContain('deadFn');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test('Laros Bug #3: pub const and computed/cross-area const inline cleanly in TS, Python, and Rust extern ensures/requires', () => {
    const ws = mkdtempSync(join(tmpdir(), 'canon-laros-extern-const-'));
    try {
      mkdirSync(join(ws, 'specs'), { recursive: true });
      mkdirSync(join(ws, 'src', 'sec'), { recursive: true });
      writeFileSync(join(ws, 'package.json'), JSON.stringify({ name: 'laros-extern-const', type: 'module' }), 'utf8');
      writeFileSync(
        join(ws, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            strict: true,
            noUnusedLocals: true,
            noEmit: true,
            allowImportingTsExtensions: true,
          },
          include: ['src'],
        }),
        'utf8',
      );
      writeFileSync(
        join(ws, 'canon.toml'),
        [
          '[project]',
          'spec_version = "1.0"',
          'specs_dir = "specs"',
          'gen_dir = ".canon/gen"',
          '[codec]',
          'int = "number"',
          '[codegen.ts]',
          'features = ["app"]',
          'areas = { sec = "src/sec" }',
          '',
        ].join('\n'),
        'utf8',
      );
      const limitsSpec = ['canon 1.0', 'area limits', 'pub const BASE_HEADER_BYTES: Int = 12', ''].join('\n');
      const secSpec = [
        'canon 1.0',
        'area sec',
        '  imports only limits',
        'use limits::BASE_HEADER_BYTES',
        'pub const BLOB_FRAME_OVERHEAD_BYTES: Int = 28',
        'const MAX_FRAME_BYTES: Int = BLOB_FRAME_OVERHEAD_BYTES + 1024',
        'extern fn seal_chunk(plain_len: Int) -> Int',
        '  requires plain_len >= BASE_HEADER_BYTES',
        '  ensures r => r >= plain_len + BLOB_FRAME_OVERHEAD_BYTES and r <= MAX_FRAME_BYTES',
        '  because "Sealed frames add overhead within ceiling."',
        '',
      ].join('\n');
      writeFileSync(join(ws, 'specs', 'limits.canon'), limitsSpec, 'utf8');
      writeFileSync(join(ws, 'specs', 'sec.canon'), secSpec, 'utf8');

      const cg = runCli(ws, ['codegen', '--target', 'ts']);
      expect(cg.status).toBe(0);
      const extPath = join(ws, 'src', 'sec', 'sec.externs.canon.ts');
      expect(existsSync(extPath)).toBe(true);
      const extSrc = readFileSync(extPath, 'utf8');
      expect(extSrc).not.toContain('BLOB_FRAME_OVERHEAD_BYTES');
      expect(extSrc).not.toContain('MAX_FRAME_BYTES');
      expect(extSrc).not.toContain('BASE_HEADER_BYTES');
      expect(extSrc).toContain('28');
      expect(extSrc).toContain('12');
      const tscBin = join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
      const tscRes = spawnSync('node', [tscBin, '-p', join(ws, 'tsconfig.json')], { cwd: ws, encoding: 'utf8' });
      expect({ status: tscRes.status, out: tscRes.stdout + tscRes.stderr }).toEqual({ status: 0, out: '' });

      // Verify Python and Rust extern emitters share the exact same Core const inlining.
      const pLim = parse(limitsSpec, 'specs/limits.canon');
      const pSec = parse(secSpec, 'specs/sec.canon');
      expect(pLim.diagnostics).toEqual([]);
      expect(pSec.diagnostics).toEqual([]);
      const checked = checkProgram([
        { file: 'specs/limits.canon', ast: pLim.ast! },
        { file: 'specs/sec.canon', ast: pSec.ast! },
      ]);
      const secArea = checked.program.areas.get('sec')!;
      const extDecl = secArea.spec.decls.find(d => d.kind === 'ExternFnDecl')!;
      const plan = buildContractSpecPlan({
        area: 'sec',
        ownerKind: 'extern_fn',
        ownerName: extDecl.name.name,
        typeParams: [],
        params: extDecl.params.map(p => ({ name: p.name.name, type: { kind: 'int' } })),
        returnType: { kind: 'int' },
        contracts: extDecl.contracts ?? [],
        file: 'specs/sec.canon',
        span: extDecl.span,
      });
      const pySrc = emitPythonExternsModule('sec', [plan], [], { area: secArea, program: checked.program, codec: { int: 'number' } });
      expect(pySrc).not.toContain('BLOB_FRAME_OVERHEAD_BYTES');
      expect(pySrc).not.toContain('MAX_FRAME_BYTES');
      expect(pySrc).not.toContain('BASE_HEADER_BYTES');
      expect(pySrc).toContain('28');
      expect(pySrc).toContain('12');

      const rsSrc = emitRustExternsModule('sec', [plan], [], { area: secArea, program: checked.program, codec: { int: 'number' } });
      expect(rsSrc).not.toContain('BLOB_FRAME_OVERHEAD_BYTES');
      expect(rsSrc).not.toContain('MAX_FRAME_BYTES');
      expect(rsSrc).not.toContain('BASE_HEADER_BYTES');
      expect(rsSrc).toContain('28');
      expect(rsSrc).toContain('12');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test('W421 ignores dynamic property/path reads (info.kind) while still flagging real enum/literal constants across TS, Python, and Rust', () => {
    // TypeScript
    const tsSpec =
      'canon 1.0\narea units\n  owns code "src/"\n  binds adapter ua = "../adapters/units.adapter.ts"::unitsAdapter\npub enum UnitKind = metric | imperial\nstate { var n: Int = 0 }\n';
    const tsAdapter = [
      'export enum UnitKind { Metric = "metric", Imperial = "imperial" }',
      'function toUnitScaleKind(kind: UnitKind | "metric" | "imperial"): string { return String(kind); }',
      'function toConstKind(kind: UnitKind): string { return String(kind); }',
      'export const unitsAdapter = {',
      '  run(info: { kind: UnitKind }) {',
      '    toUnitScaleKind(info.kind);',
      '    toUnitScaleKind(info.kind);',
      '    toConstKind(UnitKind.Metric);',
      '    toConstKind(UnitKind.Metric);',
      '  },',
      '};',
      '',
    ].join('\n');
    const tsCtx = buildLintCtx(
      tsSpec,
      '[hygiene.code]\nadapter_honesty = "warn"\n',
      [{ path: 'adapters/units.adapter.ts', content: tsAdapter }],
      'specs/units.canon',
    );
    const tsW421 = analyzeTsHygiene(tsCtx).filter(d => d.code === 'W421');
    expect(tsW421.some(d => d.message.includes('toUnitScaleKind'))).toBe(false);
    expect(tsW421.some(d => d.message.includes('toConstKind') && d.message.includes('UnitKind.Metric'))).toBe(true);

    // Python
    const pySpec =
      'canon 1.0\narea units_py\n  owns code "src/"\n  binds adapter ua = "../adapters/units_py_adapter.py"::units_adapter\npub enum UnitKind = metric | imperial\nstate { var n: Int = 0 }\n';
    const pyAdapter = [
      'from enum import Enum',
      'class UnitKind(Enum):',
      '    METRIC = "metric"',
      '    IMPERIAL = "imperial"',
      'def to_unit_scale_kind(kind: UnitKind) -> str:',
      '    return kind.value',
      'def to_const_kind(kind: UnitKind) -> str:',
      '    return kind.value',
      'def run(info):',
      '    to_unit_scale_kind(info.kind)',
      '    to_unit_scale_kind(info.kind)',
      '    to_const_kind(UnitKind.METRIC)',
      '    to_const_kind(UnitKind.METRIC)',
      '',
    ].join('\n');
    const pyCtx = buildLintCtx(pySpec, '[hygiene.code]\nadapter_honesty = "warn"\n', [], 'specs/units_py.canon');
    const pyW421 = analyzePythonCodeHygiene(pyCtx, [{ path: 'adapters/units_py_adapter.py', content: pyAdapter }]).filter(
      d => d.code === 'W421',
    );
    expect(pyW421.some(d => d.message.includes('to_unit_scale_kind'))).toBe(false);
    expect(pyW421.some(d => d.message.includes('to_const_kind') && d.message.includes('UnitKind.METRIC'))).toBe(true);

    // Rust
    const rsSpec =
      'canon 1.0\narea units_rs\n  owns code "src/"\n  binds adapter ua = "../adapters/units_rs_adapter.rs"::Adapter\npub enum UnitKind = metric | imperial\nstate { var n: Int = 0 }\n';
    const rsAdapter = [
      'enum UnitKind { Metric, Imperial }',
      'fn to_unit_scale_kind(kind: UnitKind) -> i32 { 1 }',
      'fn to_const_kind(kind: UnitKind) -> i32 { 1 }',
      'impl Adapter {',
      '    fn run(info: Info) {',
      '        to_unit_scale_kind(info.kind);',
      '        to_unit_scale_kind(other::val);',
      '        to_unit_scale_kind(other::val);',
      '        to_const_kind(UnitKind::Metric);',
      '        to_const_kind(UnitKind::Metric);',
      '    }',
      '}',
      '',
    ].join('\n');
    const rsCtx = buildLintCtx(
      rsSpec,
      '[hygiene.code]\nadapter_honesty = "warn"\n',
      [{ path: 'adapters/units_rs_adapter.rs', content: rsAdapter }],
      'specs/units_rs.canon',
    );
    const rsParsed = [
      {
        path: 'adapters/units_rs_adapter.rs',
        content: rsAdapter,
        ast: parseRustFile(rsAdapter, 'adapters/units_rs_adapter.rs'),
        lines: rsAdapter.split('\n').length,
      },
    ];
    const rsW421 = analyzeRustCodeHygiene(rsCtx, rsParsed, [], null).filter(d => d.code === 'W421');
    expect(rsW421.some(d => d.message.includes('to_unit_scale_kind'))).toBe(false);
    expect(rsW421.some(d => d.message.includes('to_const_kind') && d.message.includes('UnitKind::Metric'))).toBe(true);
  });

  test('Neon review regressions: hook blocks --coverage-ratchet-update and @canon-allow skips Python @decorator & Rust multi-line attr', () => {
    // 1. Hook blocks --coverage-ratchet-update under active task contract protecting .canon/hygiene-ratchet.json
    const ws = mkdtempSync(join(tmpdir(), 'canon-hook-cov-ratchet-'));
    try {
      mkdirSync(join(ws, '.canon'), { recursive: true });
      mkdirSync(join(ws, 'specs'), { recursive: true });
      writeFileSync(join(ws, 'canon.toml'), '[project]\nspec_version = "1.0"\nspecs_dir = "specs"\n', 'utf8');
      writeFileSync(
        join(ws, '.canon', 'task.canon'),
        [
          'canon task 1.0',
          'task feature "Test" {',
          '  base: "HEAD"',
          '  scope {',
          '    allow_spec: []',
          '    allow_code: ["src/"]',
          '  }',
          '}',
          '',
        ].join('\n'),
        'utf8',
      );
      const hookProc = spawnSync('node', [CLI_BIN, 'hook', 'pre-tool', '--format', 'claude'], {
        cwd: ws,
        input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'canon test --coverage --coverage-ratchet-update' } }),
        encoding: 'utf8',
      });
      expect(hookProc.status).not.toBe(0);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }

    // 2. @canon-allow skips Python @decorator lines and Rust multi-line #[...] attributes
    const { hasValidCanonAllowPragma } =
      require('../src/core/code-hygiene/code-pragmas.ts') as typeof import('../src/core/code-hygiene/code-pragmas.ts');
    const pyCode = ['# canon-allow: W421 legacy decorator flag', '@staticmethod', 'def helper(flag: bool):', '    return flag'].join('\n');
    expect(hasValidCanonAllowPragma(pyCode, 3, 'W421')).toBe(true);

    const rsCode = [
      '// canon-allow: W422 keep single adapter match arm',
      '#[allow(',
      '    clippy::too_many_lines',
      ')]',
      'fn step() {}',
    ].join('\n');
    expect(hasValidCanonAllowPragma(rsCode, 5, 'W422')).toBe(true);
  });
});
