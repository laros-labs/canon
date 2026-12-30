import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, describe, expect, test } from 'bun:test';
import {
  analyzeLawAntecedent,
  checkProgram,
  formatVacuousLawW406,
  getOrLowerArea,
  parse,
  type LawCoverageObservation,
} from '../src/core/index.ts';
import { PY_RUNNER_ADAPTER_SCRIPT } from '../src/targets/python/py-runner-adapter.ts';
import { generatePythonOracleCode } from '../src/targets/python/emitter.ts';
import { evaluateExternalOrHyperLaw } from '../src/targets/ts/law-runners-hyper.ts';

const ROOT = resolve(import.meta.dirname, '..');
const CLI_DIST = join(ROOT, 'dist/cli/bin.js');
const tempDirs: string[] = [];

afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

function makeWs(prefix: string, files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), `canon-w406-${prefix}-`));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

describe('0.8.9 Workstream D — Actionable W406 & canon check --codegen', () => {
  test('emits short-circuit Hits / Evals W406 table & structured JSON coverage without evaluating guarded conjuncts', () => {
    const ws = makeWs('ts-short-circuit', {
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = ".canon-gen"
target = "typescript"

[verification]
fc_runs = 20
fc_seed = 42
`,
      'specs/demo.canon': `canon 1.0

area demo

law guarded_short_circuit [pure]
  because "Must report always_false on conjunct 2 and short_circuited on conjunct 3."
{
  for any a: Int:
    a >= 0 and a == -1 and a + 1 == 0 implies a >= 0
}
`,
    });

    const jsonRun = spawnSync('node', [CLI_DIST, 'test', '--json', '--runs', '15'], { cwd: ws, encoding: 'utf8' });
    expect(jsonRun.status).toBe(0);
    const jsonDiags = (
      JSON.parse(jsonRun.stdout) as {
        diagnostics: Array<{
          code: string;
          message: string;
          coverage?: {
            law: string;
            area: string;
            mode: string;
            runs: number;
            attempts: number;
            fullHits: number;
            conjuncts: Array<{ text: string; hits: number; evals: number; status: string }>;
          };
        }>;
      }
    ).diagnostics;
    const w406 = jsonDiags.find(d => d.code === 'W406');
    expect(w406).toBeDefined();
    expect(w406!.coverage).toBeDefined();
    const cov = w406!.coverage!;
    expect(cov.law).toBe('guarded_short_circuit');
    expect(cov.fullHits).toBe(0);
    expect(cov.attempts).toBeGreaterThan(0);
    expect(cov.conjuncts).toHaveLength(3);
    expect(cov.conjuncts[0]!.text).toContain('a >= 0');
    expect(cov.conjuncts[0]!.evals).toBe(cov.attempts);
    expect(cov.conjuncts[0]!.hits).toBeGreaterThan(0);
    expect(cov.conjuncts[0]!.hits).toBeLessThan(cov.attempts);
    expect(cov.conjuncts[1]!.text).toContain('a == -1');
    expect(cov.conjuncts[1]!.hits).toBe(0);
    expect(cov.conjuncts[1]!.evals).toBe(cov.conjuncts[0]!.hits);
    expect(cov.conjuncts[1]!.status).toBe('always_false');
    expect(cov.conjuncts[2]!.text).toContain('a + 1 == 0');
    expect(cov.conjuncts[2]!.hits).toBe(0);
    expect(cov.conjuncts[2]!.evals).toBe(0);
    expect(cov.conjuncts[2]!.status).toBe('short_circuited');

    const humanRun = spawnSync('node', [CLI_DIST, 'test', '--runs', '15'], { cwd: ws, encoding: 'utf8' });
    expect(humanRun.status).toBe(0);
    expect(humanRun.stderr).toContain('Hits / Evals');
    expect(humanRun.stderr).toContain('always false');
    expect(humanRun.stderr).toContain('short-circuited');
    expect(humanRun.stderr).toContain('Full antecedent');
  });

  test('distinguishes 0 eligible bindings vs independent true conjuncts that never co-occur', () => {
    const specSrc = `canon 1.0
area demo
law rare_pair [pure]
  because "Conjunction test"
{
  for any x: Int:
    x > 0 and x < 0 implies x == 0
}
`;
    const parsed = parse(specSrc, 'specs/demo.canon');
    expect(parsed.diagnostics).toHaveLength(0);
    const checked = checkProgram([{ file: 'specs/demo.canon', ast: parsed.ast! }]);
    const area = checked.program.areaOrder[0]!;
    const irLaw = getOrLowerArea(area, checked.program).laws[0]!;
    const plan = analyzeLawAntecedent(irLaw, 'demo', specSrc);
    expect(plan).not.toBeNull();

    const noBind = formatVacuousLawW406(plan!, { attempts: 0, fullHits: 0, evals: [0, 0], hits: [0, 0] }, { runs: 10 });
    expect(noBind.message).toContain('had 0 eligible bindings');
    expect(noBind.message).toContain('no eligible bindings');
    expect(noBind.coverage.conjuncts.every(c => c.status === 'no_bindings')).toBe(true);

    const disjoint = formatVacuousLawW406(
      plan!,
      { attempts: 50, fullHits: 0, evals: [50, 25], hits: [25, 0] },
      { runs: 10, adapterName: 'mock_ad' },
    );
    expect(disjoint.message).toContain('on adapter "mock_ad"');
    expect(disjoint.message).toContain('25 / 50');
    expect(disjoint.message).toContain('0 / 25');
    expect(disjoint.message).toContain('0 / 50');
    expect(disjoint.coverage.adapter).toBe('mock_ad');
  });

  test('evaluateExternalOrHyperLaw tracks short-circuit coverage on Core IR interpreter', async () => {
    const specSrc = `canon 1.0
area demo
law hyper_sc [pure]
  because "Hyper interpreter short-circuit"
{
  for any x: Bool:
    x and not x implies x
}
`;
    const parsed = parse(specSrc, 'specs/demo.canon');
    const checked = checkProgram([{ file: 'specs/demo.canon', ast: parsed.ast! }]);
    const area = checked.program.areaOrder[0]!;
    const irLaw = getOrLowerArea(area, checked.program).laws[0]!;
    const hits: Record<string, number> = {};
    const cov: Record<string, LawCoverageObservation> = {};
    let ran = 0;

    await evaluateExternalOrHyperLaw({
      law: irLaw,
      ctx: {
        area,
        program: checked.program,
        workspaceRoot: ROOT,
        outGenDir: ROOT,
        config: {} as never,
        oracle: {
          ACTION_META: {},
          createInitialState: () => ({ atoms: {}, entities: {}, state: {} }),
          checkLaw: () => null,
          stepAction: () => {
            throw new Error('unused');
          },
          canRunAction: () => false,
          checkStepLaws: () => null,
          advanceLawMemory: () => ({}),
          initEmptyState: () => ({}),
          emptyLawMemory: () => ({}),
          generateAtoms: () => ({}),
          isActionEnabled: () => false,
          actions: [],
          invariants: [],
          laws: [],
          conditionalLaws: [],
        } as never,
        boundAdapters: [],
        witnesses: [],
        reproMode: undefined,
      } as never,
      states: [],
      hits,
      cov,
      numRuns: 10,
      seed: 42,
      addTestRun: () => {
        ran++;
      },
    });

    expect(ran).toBeGreaterThan(0);
    expect(hits.hyper_sc ?? 0).toBe(0);
    const obs = cov.hyper_sc!;
    expect(obs).toBeDefined();
    expect(obs.attempts).toBe(2);
    expect(obs.fullHits).toBe(0);
    expect(obs.evals[0]).toBe(2);
    expect(obs.hits[0]).toBe(1);
    expect(obs.evals[1]).toBe(1);
    expect(obs.hits[1]).toBe(0);
  });

  test('Python emitter emits short-circuit _cov helpers and per-adapter ad_hits/ad_cov isolation', () => {
    const specSrc = `canon 1.0
area pydemo
state {
  n: Int = 0
}
action inc(d: Int) -> Bool
  because "Increment"
{
  state.n := state.n + d
  return true
}
law reach_sc [reachable]
  because "Short circuit in python oracle"
{
  for any step -> res:
    state.n >= 0 and state.n < 0 and state.n == 1 implies is_ok(res)
}
`;
    const parsed = parse(specSrc, 'specs/pydemo.canon');
    expect(parsed.diagnostics).toHaveLength(0);
    const checked = checkProgram([{ file: 'specs/pydemo.canon', ast: parsed.ast! }]);
    const pyCode = generatePythonOracleCode(checked.program.areaOrder[0]!, checked.program);
    expect(pyCode).toContain(`_cov.setdefault("reach_sc", {'attempts': 0, 'fullHits': 0, 'evals': [0, 0, 0], 'hits': [0, 0, 0]})`);
    expect(pyCode).toContain("['evals'][1] += 1");
    expect(pyCode).toContain("['evals'][2] += 1");
    expect(pyCode).toContain('CONDITIONAL_LAWS: list[dict[str, Any]] = [');

    // Execute the generated Python module directly without requiring hypothesis/pydantic
    const pyCheck = spawnSync(
      'python3',
      [
        '-c',
        `${pyCode}
s0 = create_initial_state()
mem0 = init_law_memory(s0)
sr = step_action(s0, ActionCall('inc', {'d': 1}))
cov = {}
hits = {}
sf = check_step_laws(s0, ActionCall('inc', {'d': 1}), sr.next_state, sr.outcome, mem0, {'hits': hits, 'cov': cov})
assert sf is None, sf
assert hits.get('reach_sc', 0) == 0, hits
assert cov['reach_sc'] == {'attempts': 1, 'fullHits': 0, 'evals': [1, 1, 0], 'hits': [1, 0, 0]}, cov
`,
      ],
      { encoding: 'utf8' },
    );
    expect(pyCheck.status).toBe(0);

    expect(PY_RUNNER_ADAPTER_SCRIPT).toContain('ad_hits, ad_cov');
    expect(PY_RUNNER_ADAPTER_SCRIPT).toContain('"obs": ad_cov.get(_get(cl, "name"))');
  });

  test('canon check --codegen detects stale/missing files and canon.lock.json even with warm cache', () => {
    const ws = makeWs('check-codegen', {
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = ".canon-gen"
target = "typescript"

[codegen.ts]
features = ["app"]
out_dir = "src"
runtime = "shared"
file_suffix = ".canon.ts"
split = ["types", "rules"]
function_case = "camel"
exports = "pub_only"
caller_roots = ["src"]
unused_pub = "off"
`,
      'specs/calc.canon': `canon 1.0

area calc

pub rule double_it(x: Int) -> Int
  because "Doubles x."
  = x * 2
`,
      'src/app.ts': `import { doubleIt } from './calc.rules.canon.ts';
export const v = doubleIt(21);
`,
    });

    const gen = spawnSync('node', [CLI_DIST, 'codegen', '--target', 'ts', '--features', 'app'], { cwd: ws, encoding: 'utf8' });
    expect(gen.status).toBe(0);
    expect(existsSync(join(ws, 'canon.lock.json'))).toBe(true);

    const fresh1 = spawnSync('node', [CLI_DIST, 'check', '--codegen'], { cwd: ws, encoding: 'utf8' });
    expect(fresh1.status).toBe(0);

    // Warm cache + modify generated file on disk without touching spec
    const genRulesPath = join(ws, 'src/calc.rules.canon.ts');
    const origRules = readFileSync(genRulesPath, 'utf8');
    writeFileSync(genRulesPath, `${origRules}\n// hand-tampered\n`, 'utf8');

    const staleHuman = spawnSync('node', [CLI_DIST, 'check', '--codegen'], { cwd: ws, encoding: 'utf8' });
    expect(staleHuman.status).toBe(1);
    expect(staleHuman.stderr).toContain('E523');
    expect(staleHuman.stderr).toContain('calc.rules.canon.ts');
    expect(staleHuman.stderr).toContain('canon codegen --target ts');
    // Must never rewrite generated files in check mode
    expect(readFileSync(genRulesPath, 'utf8')).toContain('// hand-tampered');

    const staleJson = spawnSync('node', [CLI_DIST, 'check', '--codegen', '--json'], { cwd: ws, encoding: 'utf8' });
    expect(staleJson.status).toBe(1);
    const parsedDiags = JSON.parse(staleJson.stdout) as Array<{ code: string; file: string; hint?: string }>;
    expect(parsedDiags.some(d => d.code === 'E523' && d.file.includes('calc.rules.canon.ts'))).toBe(true);

    // Restore generated file, then tamper canon.lock.json directly
    writeFileSync(genRulesPath, origRules, 'utf8');
    const lockPath = join(ws, 'canon.lock.json');
    const origLock = readFileSync(lockPath, 'utf8');
    writeFileSync(
      lockPath,
      origLock.replace(/"([0-9a-f]{64})"/, '"0000000000000000000000000000000000000000000000000000000000000000"'),
      'utf8',
    );
    const staleLockRes = spawnSync('node', [CLI_DIST, 'check', '--codegen', '--json'], { cwd: ws, encoding: 'utf8' });
    expect(staleLockRes.status).toBe(1);
    const lockDiags = JSON.parse(staleLockRes.stdout) as Array<{ code: string; file: string }>;
    expect(lockDiags.some(d => d.code === 'E523' && d.file === 'canon.lock.json')).toBe(true);
    writeFileSync(lockPath, origLock, 'utf8');

    // Missing file detection without creating the missing file
    rmSync(genRulesPath);
    const missingRes = spawnSync('node', [CLI_DIST, 'check', '--codegen', '--json'], { cwd: ws, encoding: 'utf8' });
    expect(missingRes.status).toBe(1);
    const missDiags = JSON.parse(missingRes.stdout) as Array<{ code: string; message: string }>;
    expect(missDiags.some(d => d.code === 'E523' && d.message.includes('is missing'))).toBe(true);
    expect(existsSync(genRulesPath)).toBe(false);
  });
});
