/**
 * End-to-end verification for coverage-guided trace fuzzing (`--fuzz`) and
 * isolated TypeScript AST mutation testing (`--mutation`), covering nested V8
 * closures on Node & Bun, guided corpus reuse, query probes, trace shrinking,
 * compile-error vs infra-crash classification, AST safety, and CLI edge cases.
 */

import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  applyMutationSiteToSource,
  classifyTsMutantWorkerOutcome,
  DEFAULT_CANON_CONFIG,
  extractExecutedByteIntervals,
  FuzzEdgeCoverageTracker,
  makeDiagnostic,
  makeSpan,
  parseCanonConfig,
  resolveEffectiveMutationTimeoutMs,
  selectMutationSites,
  type MutationOperatorKind,
  type MutationSite,
} from '../src/core/index.ts';
import { countTsSyntaxDiagnostics, extractTsMutationSites } from '../src/targets/ts/mutation-engine.ts';
import { mergeV8CoveragePayloads } from '../src/targets/ts/v8-coverage.ts';

const REPO_ROOT = resolve(import.meta.dir, '..');
const BIN_JS = join(REPO_ROOT, 'dist', 'cli', 'bin.js');
const ZERO_SPAN = makeSpan({ line: 1, col: 1, offset: 0 }, { line: 1, col: 1, offset: 0 });

function runCanon(cwd: string, args: readonly string[], timeout = 60000): { status: number; stdout: string; stderr: string } {
  const proc = spawnSync(process.execPath, [BIN_JS, ...args], { cwd, encoding: 'utf8', timeout, env: { ...process.env } });
  return { status: proc.status ?? -1, stdout: proc.stdout ?? '', stderr: proc.stderr ?? '' };
}

function makeTempWorkspace(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function snapshotFiles(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (d: string, relBase: string): void => {
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      if (ent.name === 'node_modules' || ent.name === '.canon' || ent.name === '.git') continue;
      const full = join(d, ent.name);
      const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(full, rel);
      else if (ent.isFile()) out.set(rel, readFileSync(full, 'utf8'));
    }
  };
  walk(dir, '');
  return out;
}

function writeVaultFuzzFixture(
  root: string,
  opts: { runner?: 'bun' | 'node'; brokenQuery?: boolean; coverageGuidedToml?: boolean; closures?: boolean } = {},
): void {
  const runner = opts.runner ?? 'bun';
  mkdirSync(join(root, 'specs'), { recursive: true });
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(join(root, 'tests'), { recursive: true });

  writeFileSync(
    join(root, 'canon.toml'),
    `[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = ".canon/gen"
target = "typescript"

[targets.typescript]
tsconfig = "tsconfig.json"
test_runner = "${runner}"

[code_areas]
vault = ["src/"]

[verification]
fc_runs = 60
fc_max_steps = 12${opts.coverageGuidedToml ? '\ncoverage_guided = true' : ''}
`,
    'utf8',
  );
  writeFileSync(
    join(root, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true } }),
    'utf8',
  );
  writeFileSync(
    join(root, 'src', 'vault.ts'),
    opts.closures
      ? `export function makeVault() {
  let stage = 0;
  let tripped = false;
  return {
    getStage: () => stage,
    step: (code: number): boolean => {
      if (stage === 0 && code === 1) {
        stage = 1;
        return true;
      }
      if (stage === 1 && code === 2) {
        stage = 2;
        return true;
      }
      if (stage === 2 && code === 3) {
        stage = 3;
        return true;
      }
      if (code === 0) {
        return false;
      }
      return false;
    },
    reset: (): void => {
      stage = 0;
    },
    trigger: (): boolean => {
      if (stage === 3) {
        tripped = true;
        return true;
      }
      return false;
    },
    isTripped: () => tripped,
  };
}
`
      : `export class VaultState {
  stage = 0;
  tripped = false;
  getStage(): number { return this.stage; }
  step(code: number): boolean {
    if (this.stage === 0 && code === 1) { this.stage = 1; return true; }
    if (this.stage === 1 && code === 2) { this.stage = 2; return true; }
    if (this.stage === 2 && code === 3) { this.stage = 3; return true; }
    return false;
  }
  reset(): void { this.stage = 0; }
  trigger(): boolean {
    if (this.stage === 3) { this.tripped = true; return true; }
    return false;
  }
}
`,
    'utf8',
  );
  writeFileSync(
    join(root, 'specs', 'vault.canon'),
    `canon 1.0

area vault
  owns code "src/"
  binds adapter vault_ts = "../tests/vault.adapter.ts"::vaultAdapter

enum StepResult = moved | stayed
enum VaultErr = wrong_stage

state {
  stage: Int = 0
  tripped: Bool = false
}

action advance(code: Int(min: 0, max: 3)) -> StepResult
  because "Advances vault when code matches the next stage."
{
  let can_move = (state.stage == 0 and code == 1) or (state.stage == 1 and code == 2) or (state.stage == 2 and code == 3)
  state.stage := if can_move then state.stage + 1 else state.stage
  return if can_move then moved else stayed
}

action noop_a() -> StepResult
  because "Distractor action preserving state."
{
  return stayed
}

action noop_b() -> StepResult
  because "Second distractor action preserving state."
{
  return stayed
}

action reset_vault() -> StepResult
  because "Resets vault progress back to stage 0."
{
  state.stage := 0
  return moved
}

action trigger_bug() -> Bool ! VaultErr
  because "Checks vault trigger at stage 3; spec expects safe false."
{
  refuse when state.stage != 3 => wrong_stage
  return false
}

query current_stage() -> Int
  because "Reads current stage for live query probe verification."
{
  return state.stage
}

law vault_never_trips [any]
  because "Production bug trips only after reaching stage 3."
{
  not state.tripped
}
`,
    'utf8',
  );
  writeFileSync(
    join(root, 'tests', 'vault.adapter.ts'),
    `import { ${opts.closures ? 'makeVault' : 'VaultState'} } from '../src/vault.ts';

type Driver = ${opts.closures ? 'ReturnType<typeof makeVault>' : 'VaultState'};

export const vaultAdapter = {
  name: 'vault_ts',
  async init(): Promise<Driver> {
    return ${opts.closures ? 'makeVault()' : 'new VaultState()'};
  },
  async step(driver: Driver, call: { action: string; args: Record<string, unknown> }) {
    if (call.action === 'advance') {
      return { action: 'advance', result: driver.step(Number(call.args.code)) ? 'moved' : 'stayed' };
    }
    if (call.action === 'noop_a' || call.action === 'noop_b') {
      return { action: call.action, result: 'stayed' };
    }
    if (call.action === 'reset_vault') {
      driver.reset();
      return { action: 'reset_vault', result: 'moved' };
    }
    if (call.action === 'trigger_bug') {
      if (driver.getStage() !== 3) return { action: 'trigger_bug', result: { ok: false, value: 'wrong_stage' } };
      return { action: 'trigger_bug', result: { ok: true, value: ${opts.brokenQuery ? 'false' : 'driver.trigger()'} } };
    }
    return { action: call.action, result: 'stayed' };
  },
  async query(driver: Driver, call: { query: string }) {
    if (call.query === 'current_stage') {
      return { query: 'current_stage', result: ${opts.brokenQuery ? 'BigInt(driver.getStage() + 99)' : 'BigInt(driver.getStage())'} };
    }
    return { query: call.query, result: 0n };
  },
};
`,
    'utf8',
  );
}

function writeCalcMutationFixture(root: string, opts: { weakLaw?: boolean; infiniteLoop?: boolean; baselineFail?: boolean } = {}): void {
  mkdirSync(join(root, 'specs'), { recursive: true });
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(join(root, 'tests'), { recursive: true });

  writeFileSync(
    join(root, 'canon.toml'),
    `[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = ".canon/gen"
target = "typescript"

[targets.typescript]
tsconfig = "tsconfig.json"
test_runner = "bun"

[code_areas]
calc = ["src/"]

[verification]
fc_runs = 25
fc_max_steps = 4
`,
    'utf8',
  );
  writeFileSync(
    join(root, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true } }),
    'utf8',
  );
  writeFileSync(join(root, 'src', 'index.ts'), `export { computeScore } from './calc.ts';\n`, 'utf8');
  writeFileSync(join(root, 'src', 'generated.canon.ts'), `export const GEN_VAL = 42;\n`, 'utf8');
  writeFileSync(
    join(root, 'src', 'calc.ts'),
    opts.infiniteLoop
      ? `export function computeScore(a: number, b: number): number {
  let x = 1;
  while (x > 0) {
    x = x - 1;
  }
  return a + b;
}
`
      : `export function computeScore(a: number, b: number): number {
  if (a < b) {
    return b - a;
  }
  return a + b;
}
`,
    'utf8',
  );
  writeFileSync(
    join(root, 'specs', 'calc.canon'),
    `canon 1.0

area calc
  owns code "src/"
  binds adapter calc_ts = "../tests/calc.adapter.ts"::calcAdapter

state {
  last: Int = 0
}

action compute(a: Int(min: 0, max: 5), b: Int(min: 0, max: 5)) -> Int
  because "Computes score from pair (a, b) and records it."
{
  let res = ${opts.weakLaw ? '0' : 'if a < b then b - a else a + b'}
  state.last := ${opts.weakLaw ? '0' : 'res'}
  return ${opts.weakLaw ? '0' : 'res'}
}

law calc_sound [any]
  because "Checks computeScore against spec."
{
  state.last >= -100
}
`,
    'utf8',
  );
  writeFileSync(
    join(root, 'tests', 'calc.adapter.ts'),
    `import { computeScore } from '../src/calc.ts';

export const calcAdapter = {
  name: 'calc_ts',
  async init() {
    return { last: 0 };
  },
  async step(driver: { last: number }, call: { action: string; args: Record<string, unknown> }) {
    const a = Number(call.args.a);
    const b = Number(call.args.b);
    const res = computeScore(a, b);
    driver.last = ${opts.weakLaw ? '0' : 'res'};
    return { action: 'compute', result: ${opts.baselineFail ? '9999n' : opts.weakLaw ? '0n' : 'BigInt(res)'} };
  },
};
`,
    'utf8',
  );
}

describe('fuzz corpus & per-function V8 interval tracker', () => {
  test('tracks nested V8 closure coverage per function without flattening holes', () => {
    const tracker = new FuzzEdgeCoverageTracker({
      workspaceRoot: '/ws',
      config: DEFAULT_CANON_CONFIG,
      targetFiles: new Set(['src/vault.ts']),
    });
    const outer = { functionName: '', isBlockCoverage: true, ranges: [{ startOffset: 0, endOffset: 113, count: 1 }] };
    const innerT1 = {
      functionName: 'step',
      isBlockCoverage: true,
      ranges: [
        { startOffset: 26, endOffset: 97, count: 1 },
        { startOffset: 62, endOffset: 96, count: 0 },
      ],
    };
    const innerT2 = { functionName: 'step', isBlockCoverage: true, ranges: [{ startOffset: 26, endOffset: 97, count: 1 }] };
    expect(extractExecutedByteIntervals(innerT1)).toEqual([
      [26, 62],
      [96, 97],
    ]);
    const d1 = tracker.recordPayload({ result: [{ url: 'file:///ws/src/vault.ts', functions: [outer, innerT1] }] });
    expect(d1.newSegments).toBe(3); // outer [0,113] + inner [26,62] + [96,97]

    const d2 = tracker.recordPayload({ result: [{ url: 'file:///ws/src/vault.ts', functions: [outer, innerT2] }] });
    // Inner hole [62, 96] must NOT be swallowed by outer [0, 113]!
    expect(d2.newSegments).toBe(1);
    expect(d2.newBytes).toBe(34);
  });

  test('parses new [verification] fuzz and mutation keys (including TOML float)', () => {
    const cfg = parseCanonConfig(`[verification]
coverage_guided = true
fuzz_corpus_max = 32
mutation_min_score = 75.5
mutation_max_mutants = 12
mutation_timeout_ms = 5000
`);
    expect(cfg.verification.coverage_guided).toBe(true);
    expect(cfg.verification.fuzz_corpus_max).toBe(32);
    expect(cfg.verification.mutation_min_score).toBe(75.5);
    expect(cfg.verification.mutation_max_mutants).toBe(12);
    expect(cfg.verification.mutation_timeout_ms).toBe(5000);
  });

  test('classifies E501 compile errors as mutant_compile_error and infra crashes as mut_act_abort_infra', () => {
    const compileRes = classifyTsMutantWorkerOutcome({
      testsRun: 2,
      diagnostics: [makeDiagnostic('E501', 'specs/a.canon', ZERO_SPAN, 'Failed to load bound module: SyntaxError: Unexpected token')],
      crashes: [],
    });
    expect(compileRes.action).toBe('mut_act_compile_error');
    expect(compileRes.outcome).toBe('mutant_compile_error');

    const infraRes = classifyTsMutantWorkerOutcome({
      testsRun: 0,
      diagnostics: [],
      crashes: ['targets.typescript.test_runner = "vitest" is not supported'],
    });
    expect(infraRes.action).toBe('mut_act_abort_infra');
    expect(infraRes.outcome).toBeUndefined();

    const runtimeCrashRes = classifyTsMutantWorkerOutcome({
      testsRun: 1,
      diagnostics: [],
      crashes: ['Adapter "calc_ts" crashed: RangeError: Maximum call stack size exceeded'],
    });
    expect(runtimeCrashRes.action).toBe('mut_act_killed');
    expect(runtimeCrashRes.outcome).toBe('mutant_killed');
  });
});

describe('coverage-guided fuzzing CLI (Bun, Node, query probes & JSON compat)', () => {
  test('reuses corpus (guidedRuns > 0), discovers nested edges on Node, hits deep bug, and writes witness', () => {
    const root = makeTempWorkspace('canon-fuzz-node-');
    try {
      writeVaultFuzzFixture(root, { runner: 'node', closures: true });
      const res = runCanon(root, ['test', '--fuzz', '--coverage', '--seed', '42', '--runs', '80', '--json']);
      expect(res.status).toBe(1);
      const parsed = JSON.parse(res.stdout) as {
        diagnostics: { code: string; message: string }[];
        fuzzResults?: { corpusSize: number; edgesDiscovered: number; guidedRuns: number; v8FeedbackActive: boolean; runs: number }[];
        codeCoverage?: { totalLinesFound: number };
      };
      expect(parsed.diagnostics.some(d => d.code === 'E506' && d.message.includes('trigger_bug'))).toBe(true);
      expect(parsed.fuzzResults?.length).toBe(1);
      expect(parsed.fuzzResults![0]!.v8FeedbackActive).toBe(true);
      expect(parsed.fuzzResults![0]!.edgesDiscovered).toBeGreaterThan(0);
      expect(parsed.fuzzResults![0]!.corpusSize).toBeGreaterThan(0);
      expect(parsed.fuzzResults![0]!.guidedRuns).toBeGreaterThan(0);
      expect(parsed.codeCoverage).toBeDefined();

      const witnessPath = join(root, '.canon', 'gen', 'witnesses', 'vault.vault_ts.failure.witness.json');
      expect(existsSync(witnessPath)).toBe(true);
      const witness = JSON.parse(readFileSync(witnessPath, 'utf8')) as { steps: { action?: string }[] };
      expect(witness.steps.length).toBeGreaterThanOrEqual(4);
      expect(witness.steps.length).toBeLessThanOrEqual(12);
      expect(witness.steps[witness.steps.length - 1]?.action).toBe('trigger_bug');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60000);

  test('interleaves live adapter.query probes under --fuzz and catches broken queries', () => {
    const root = makeTempWorkspace('canon-fuzz-query-');
    try {
      writeVaultFuzzFixture(root, { runner: 'bun', brokenQuery: true });
      const res = runCanon(root, ['test', '--fuzz', '--seed', '42', '--runs', '20', '--json']);
      expect(res.status).toBe(1);
      const parsed = JSON.parse(res.stdout) as {
        diagnostics: { code: string; message: string }[];
        fuzzResults?: { v8FeedbackActive: boolean }[];
      };
      expect(parsed.diagnostics.some(d => d.code === 'E506' && d.message.includes('current_stage') && d.message.includes('mismatch'))).toBe(
        true,
      );
      expect(parsed.fuzzResults![0]!.v8FeedbackActive).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60000);

  test('TOML coverage_guided = true emits frozen { ok, diagnostics } JSON envelope without fuzzResults when --fuzz is omitted', () => {
    const root = makeTempWorkspace('canon-fuzz-toml-');
    try {
      writeVaultFuzzFixture(root, { runner: 'bun', coverageGuidedToml: true });
      const res = runCanon(root, ['test', '--seed', '42', '--runs', '60', '--json']);
      expect(res.status).toBe(1);
      const parsed = JSON.parse(res.stdout) as { ok: boolean; diagnostics: { code: string }[]; fuzzResults?: unknown };
      expect(parsed.ok).toBe(false);
      expect(parsed.fuzzResults).toBeUndefined();
      expect(parsed.diagnostics.some(d => d.code === 'E506')).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60000);
});

describe('TypeScript AST mutation engine & CLI', () => {
  test('emits syntactically valid mutations across operators, protects control flow, and parses pragmas honestly', () => {
    expect(extractTsMutationSites({ file: 'src/index.ts', area: 'a', source: `export { foo } from './foo.ts';\n` })).toEqual([]);
    const src = `export function f(a: number, b: number, ok: boolean): number {
  if (a < b && ok) {
    throw new Error('bad');
  }
  if (ok) return 0;
  if (!ok) return 0;
  const arr = [1 as const];
  const s = 1..toString();
  switch (a) {
    case -1:
      return 0;
  }
  const msg = "canon-allow: W535 not a comment";
  const x = a + 2; // canon-allow: W535 test numeric
  const y = a+-1;
  // canon-allow: W535 skip next line
  const z = b - 3;
  return x + y + z + arr[0] + s.length + msg.length;
}
`;
    const sites = extractTsMutationSites({ file: 'src/f.ts', area: 'a', source: src });
    const ops = new Set(sites.map(s => s.operator));
    expect(ops.has('mut_negate_condition')).toBe(true);
    expect(ops.has('mut_flip_comparison')).toBe(true);
    expect(ops.has('mut_swap_boolean')).toBe(true);
    expect(ops.has('mut_drop_early_return')).toBe(true);
    expect(ops.has('mut_swap_arithmetic')).toBe(true);
    expect(ops.has('mut_zero_numeric')).toBe(true);

    // Every single generated mutation must parse with zero TypeScript syntax diagnostics.
    for (const site of sites) {
      const patched = applyMutationSiteToSource(src, site);
      expect(countTsSyntaxDiagnostics(patched, 'check.ts')).toBe(0);
    }

    // Bare return; inside single-statement if must become void 0;, not a comment.
    const guardSrc = `export function g(c: boolean) { if (c) return; doWork(); }\nfunction doWork() {}\n`;
    const guardSites = extractTsMutationSites({ file: 'src/g.ts', area: 'a', source: guardSrc });
    const dropRet = guardSites.find(s => s.operator === 'mut_drop_early_return');
    expect(dropRet?.mutatedText).toBe('void 0;');

    // Pragma checks: inline comment skips line 14, leading comment skips line 17, string literal on line 13 does NOT skip line 13.
    expect(sites.some(s => s.line === 14)).toBe(false);
    expect(sites.some(s => s.line === 17)).toBe(false);
    // `case -1:` and `1 as const` and `1..toString()` are skipped.
    expect(sites.some(s => s.line === 7 && s.operator === 'mut_zero_numeric')).toBe(false);
    expect(sites.some(s => s.line === 8 && s.operator === 'mut_zero_numeric')).toBe(false);
    expect(sites.some(s => s.line === 10 && s.operator === 'mut_zero_numeric')).toBe(false);
    // Leading string literal does NOT suppress `a+-1` on line 15, and arithmetic padding keeps `a - -1` valid.
    expect(sites.some(s => s.line === 15 && s.operator === 'mut_swap_arithmetic' && s.mutatedText === ' - ')).toBe(true);
  });

  test('strong suite kills mutants cleanly without modifying workspace files on disk (--mutation-min implies --mutation)', () => {
    const root = makeTempWorkspace('canon-mut-strong-');
    try {
      writeCalcMutationFixture(root, { weakLaw: false });
      const before = snapshotFiles(root);
      const res = runCanon(root, ['test', '--mutation-min', '60', '--mutation-max', '8', '--seed', '42', '--json'], 90000);
      const after = snapshotFiles(root);
      expect([...after.entries()]).toEqual([...before.entries()]);
      expect(res.status).toBe(0);
      const parsed = JSON.parse(res.stdout) as {
        mutationReport: {
          totalExecuted: number;
          totalKilled: number;
          totalScorePct: number;
          areas: { area: string; survivors: { site: { file: string } }[] }[];
        };
      };
      expect(parsed.mutationReport.totalExecuted).toBeLessThanOrEqual(8);
      expect(parsed.mutationReport.totalKilled).toBeGreaterThan(0);
      expect(parsed.mutationReport.totalScorePct).toBeGreaterThanOrEqual(60);
      const files = parsed.mutationReport.areas.flatMap(a => a.survivors.map(s => s.site.file));
      expect(files).not.toContain('src/index.ts');
      expect(files).not.toContain('src/generated.canon.ts');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 90000);

  test('weak suite leaves survivors and fails with E506 below --mutation-min', () => {
    const root = makeTempWorkspace('canon-mut-weak-');
    try {
      writeCalcMutationFixture(root, { weakLaw: true });
      const res = runCanon(root, ['test', '--mutation', '--mutation-min', '80', '--mutation-max', '4', '--seed', '42', '--json'], 90000);
      expect(res.status).toBe(1);
      const parsed = JSON.parse(res.stdout) as {
        diagnostics: { code: string; message: string }[];
        mutationReport: {
          totalSurvived: number;
          totalScorePct: number;
          areas: { survivors: { site: { file: string; line: number; operator: string } }[] }[];
        };
      };
      expect(parsed.mutationReport.totalSurvived).toBeGreaterThan(0);
      expect(parsed.mutationReport.totalScorePct).toBe(0);
      expect(parsed.diagnostics.some(d => d.code === 'E506' && d.message.includes('below minimum'))).toBe(true);
      expect(parsed.mutationReport.areas[0]!.survivors[0]!.site.file).toBe('src/calc.ts');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 90000);

  test('skips mutation when baseline fails and rejects --target python --mutation cleanly', () => {
    const root = makeTempWorkspace('canon-mut-edges-');
    try {
      writeCalcMutationFixture(root, { baselineFail: true });
      const failRes = runCanon(root, ['test', '--mutation', '--mutation-max', '4', '--json'], 90000);
      expect(failRes.status).toBe(1);
      expect(failRes.stdout).not.toContain('mutationReport');

      const pyRoot = makeTempWorkspace('canon-mut-py-');
      try {
        mkdirSync(join(pyRoot, 'specs'), { recursive: true });
        writeFileSync(join(pyRoot, 'canon.toml'), `[project]\nspec_version = "1.0"\nspecs_dir = "specs"\ntarget = "python"\n`, 'utf8');
        writeFileSync(
          join(pyRoot, 'specs', 'sample.canon'),
          `canon 1.0\n\narea sample\n\npub rule id(x: Int) -> Int\n  because "Identity rule for target rejection check."\n  = x\n`,
          'utf8',
        );
        const pyRes = runCanon(pyRoot, ['test', '--target', 'python', '--mutation', '--json'], 30000);
        expect(pyRes.status).toBe(1);
        expect(pyRes.stdout).toContain('TypeScript target only');
      } finally {
        rmSync(pyRoot, { recursive: true, force: true });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 90000);

  test('timeout catches infinite-loop mutant as mutant_timeout', () => {
    const root = makeTempWorkspace('canon-mut-timeout-');
    try {
      writeCalcMutationFixture(root, { weakLaw: true, infiniteLoop: true });
      const res = runCanon(
        root,
        ['test', '--mutation', '--mutation-max', '10', '--mutation-timeout', '1500', '--seed', '42', '--json'],
        90000,
      );
      expect(res.status).toBe(0);
      const parsed = JSON.parse(res.stdout) as { mutationReport: { totalExecuted: number; totalTimeouts: number } };
      expect(parsed.mutationReport.totalExecuted).toBeGreaterThan(0);
      expect(parsed.mutationReport.totalTimeouts).toBeGreaterThan(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 90000);

  test('resolveEffectiveMutationTimeoutMs auto-scales 4x baseline clamped to [15s, 300s] and honors explicit value', () => {
    expect(resolveEffectiveMutationTimeoutMs(undefined, 1_000)).toBe(15_000);
    expect(resolveEffectiveMutationTimeoutMs(undefined, 18_000)).toBe(72_000);
    expect(resolveEffectiveMutationTimeoutMs(undefined, 100_000)).toBe(300_000);
    expect(resolveEffectiveMutationTimeoutMs(45_000, 18_000)).toBe(45_000);
  });

  test('selectMutationSites stratifies across distinct files first before repeating files', () => {
    const ops: MutationOperatorKind[] = [
      'mut_flip_comparison',
      'mut_negate_condition',
      'mut_swap_arithmetic',
      'mut_swap_boolean',
      'mut_zero_numeric',
    ];
    const candidates: MutationSite[] = [];
    for (let f = 0; f < 12; f++) {
      for (let o = 0; o < ops.length; o++) {
        candidates.push({
          id: `f${f}:o${o}`,
          area: 'flow',
          file: `src/file-${String(f).padStart(2, '0')}.ts`,
          line: o + 1,
          col: 1,
          startOffset: o * 10,
          endOffset: o * 10 + 1,
          operator: ops[o]!,
          originalText: '<',
          mutatedText: '<=',
          lineSnippet: 'a < b',
        });
      }
    }
    const picked = selectMutationSites(candidates, 8, 42);
    expect(picked.length).toBe(8);
    expect(new Set(picked.map(p => p.file)).size).toBe(8);
    expect(new Set(picked.map(p => p.operator)).size).toBeGreaterThan(1);
  });

  test('mergeV8CoveragePayloads preserves outer function entry count when inner loop is hotter', () => {
    const merged = mergeV8CoveragePayloads([
      {
        result: [
          {
            url: 'file:///ws/src/loop.ts',
            functions: [
              {
                functionName: 'loopFn',
                isBlockCoverage: true,
                ranges: [
                  { startOffset: 0, endOffset: 100, count: 1 },
                  { startOffset: 20, endOffset: 60, count: 3 },
                ],
              },
            ],
          },
        ],
      },
      {
        result: [
          {
            url: 'file:///ws/src/loop.ts',
            functions: [
              {
                functionName: 'loopFn',
                isBlockCoverage: true,
                ranges: [
                  { startOffset: 0, endOffset: 100, count: 1 },
                  { startOffset: 20, endOffset: 60, count: 2 },
                ],
              },
            ],
          },
        ],
      },
    ]);
    const ranges = merged.result[0]!.functions[0]!.ranges;
    expect(ranges[0]).toEqual({ startOffset: 0, endOffset: 100, count: 2 });
    expect(ranges.some(r => r.startOffset === 20 && r.endOffset === 60 && r.count === 5)).toBe(true);
  });

  test('mergeV8CoveragePayloads sums counts over elementary intervals without leaving phantom 0-hit holes', () => {
    const merged = mergeV8CoveragePayloads([
      {
        result: [
          {
            url: 'file:///ws/src/mod.ts',
            functions: [
              {
                functionName: 'f',
                isBlockCoverage: true,
                ranges: [
                  { startOffset: 0, endOffset: 121, count: 1 },
                  { startOffset: 43, endOffset: 102, count: 0 },
                ],
              },
            ],
          },
        ],
      },
      {
        result: [
          {
            url: 'file:///ws/src/mod.ts',
            functions: [
              {
                functionName: 'f',
                isBlockCoverage: true,
                ranges: [
                  { startOffset: 0, endOffset: 121, count: 1 },
                  { startOffset: 67, endOffset: 80, count: 0 },
                  { startOffset: 102, endOffset: 119, count: 0 },
                ],
              },
            ],
          },
        ],
      },
    ]);
    const fn = merged.result[0]!.functions[0]!;
    expect(extractExecutedByteIntervals(fn)).toEqual([
      [0, 67],
      [80, 121],
    ]);
  });

  test('W514 applies max_adapter_lines to adapter-imported helpers while keeping src/ under max_code_lines', () => {
    const root = makeTempWorkspace('canon-w514-helper-');
    try {
      mkdirSync(join(root, 'specs'), { recursive: true });
      mkdirSync(join(root, 'src'), { recursive: true });
      mkdirSync(join(root, 'tests', 'canon-adapters'), { recursive: true });
      writeFileSync(
        join(root, 'canon.toml'),
        `[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = ".canon/gen"
target = "typescript"

[targets.typescript]
tsconfig = "tsconfig.json"

[hygiene]
max_adapter_lines = 10
max_code_lines = 50
`,
        'utf8',
      );
      writeFileSync(
        join(root, 'tsconfig.json'),
        JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true } }),
        'utf8',
      );
      writeFileSync(
        join(root, 'specs', 'sample.canon'),
        `canon 1.0

area sample
  binds adapter live_sample = "../tests/canon-adapters/sample.adapter.ts"::adapter

pub rule id(x: Int) -> Int
  because "Simple rule for W514 adapter helper test."
  = x
`,
        'utf8',
      );
      writeFileSync(
        join(root, 'tests', 'canon-adapters', 'sample.adapter.ts'),
        `import { helper } from './sample_project.ts';\nimport { prod } from '../../src/prod.ts';\nexport const adapter = { name: 'live_sample', init: async () => ({ helper, prod }), step: async () => ({}) };\n`,
        'utf8',
      );
      const helperBody = Array.from({ length: 15 }, (_, i) => `export const h${i} = ${i};`).join('\n') + '\nexport const helper = h0;\n';
      const prodBody = Array.from({ length: 15 }, (_, i) => `export const p${i} = ${i};`).join('\n') + '\nexport const prod = p0;\n';
      writeFileSync(join(root, 'tests', 'canon-adapters', 'sample_project.ts'), helperBody, 'utf8');
      writeFileSync(join(root, 'src', 'prod.ts'), prodBody, 'utf8');
      const res = runCanon(root, ['check', '--json']);
      const diags = JSON.parse(res.stdout) as { code: string; file: string; message: string }[];
      expect(diags.some(d => d.code === 'W514' && d.file.endsWith('sample_project.ts') && d.message.includes('limit 10'))).toBe(true);
      expect(diags.some(d => d.code === 'W514' && d.file.endsWith('src/prod.ts'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
