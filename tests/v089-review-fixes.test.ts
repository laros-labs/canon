import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, describe, expect, test } from 'bun:test';
import { checkProgram, parse } from '../src/core/index.ts';
import { generateTsAppProgram } from '../src/targets/ts/app-emitter.ts';
import { createAdapterProgressReporter } from '../src/targets/ts/progress.ts';
import { runPythonJson } from '../src/targets/python/py-exec.ts';
import { PY_RUNNER_EXTRA_SCRIPT } from '../src/targets/python/py-runner-extra.ts';
import { PY_RUNNER_ADAPTER_SCRIPT } from '../src/targets/python/py-runner-adapter.ts';

const ROOT = resolve(import.meta.dirname, '..');
const CLI_DIST = join(ROOT, 'dist/cli/bin.js');
const TSC_BIN = join(ROOT, 'node_modules/.bin/tsc');
const tempDirs: string[] = [];

afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

function makeWs(prefix: string, files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), `canon-v089-rev-${prefix}-`));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

describe('0.8.9 GA final review fixes', () => {
  test('skips false-positive W406 on unexecuted [pure] law after an earlier failing [pure] law', () => {
    const ws = makeWs('pure-fail-no-w406', {
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = ".canon-gen"
target = "typescript"

[verification]
fc_runs = 10
fc_seed = 42
`,
      'specs/purefail.canon': `canon 1.0

area purefail

law a_fails_first [pure]
  because "Fails intentionally."
{
  for any x: Int:
    x != x
}

law b_conditional_never_runs [pure]
  because "Never reached when a_fails_first aborts checkPureLaws."
{
  for any x: Int:
    x == 999999 implies x > 0
}
`,
    });

    const res = spawnSync('node', [CLI_DIST, 'test', '--json'], { cwd: ws, encoding: 'utf8' });
    expect(res.status).toBe(1);
    const diags = (JSON.parse(res.stdout) as { diagnostics: Array<{ code: string; message: string }> }).diagnostics;
    expect(diags.some(d => d.code === 'E506' && d.message.includes('a_fails_first'))).toBe(true);
    expect(diags.some(d => d.code === 'W406')).toBe(false);
  });

  test('isolates per-adapter [any] hits/cov and fc_runs across multiple adapters', () => {
    const ws = makeWs('any-per-adapter', {
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = ".canon-gen"
target = "typescript"

[verification]
fc_runs = 10

[verification.adapters.ad_one]
fc_runs = 3

[verification.adapters.ad_two]
fc_runs = 5
`,
      'specs/perad.canon': `canon 1.0

area perad

binds adapter ad_one = "../src/ad.ts"::adOne
binds adapter ad_two = "../src/ad.ts"::adTwo

state {
  n: Int = 0
}

action bump() -> Int
  because "Increments counter."
{
  state.n := state.n + 1
  return next(state.n)
}

law never_positive_any [any]
  because "Checks per-adapter vacuous [any] W406 attribution."
{
  state.n == -999999 implies state.n < 0
}
`,
      'src/ad.ts': `function makeAd(name: string) {
  return {
    name,
    async init() { return { n: 0 }; },
    async step(d: { n: number }, call: { action: string }) {
      if (call.action === 'bump') { d.n += 1; return { action: 'bump', result: d.n }; }
      throw new Error('bad');
    },
    async project(d: { n: number }) { return { entities: {}, state: { n: d.n } }; },
    async hydrate(s: { state: { n: number } }) { return { n: Number(s.state.n) }; },
  };
}
export const adOne = makeAd('ad_one');
export const adTwo = makeAd('ad_two');
`,
    });

    const res = spawnSync('node', [CLI_DIST, 'test', '--json'], { cwd: ws, encoding: 'utf8' });
    expect(res.status).toBe(0);
    const diags = (JSON.parse(res.stdout) as { diagnostics: Array<{ code: string; message: string; coverage?: { adapter?: string; runs: number } }> }).diagnostics;
    const w406s = diags.filter(d => d.code === 'W406');
    expect(w406s.some(d => d.coverage?.adapter === 'ad_one' && d.coverage?.runs === 3)).toBe(true);
    expect(w406s.some(d => d.coverage?.adapter === 'ad_two' && d.coverage?.runs === 5)).toBe(true);
  });

  test('canon check --codegen skips on parse error, skips TS analyzers on --target python, and handles custom lockfile targets cleanly', () => {
    const wsParse = makeWs('codegen-parse-err', {
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = ".canon-gen"
target = "typescript"

[codegen.ts]
features = ["app"]
out_dir = "src"
split = ["types", "rules"]
file_suffix = ".canon.ts"
`,
      'specs/good.canon': `canon 1.0
area good
pub rule ok_fn(x: Int) -> Int
  because "Id."
  = x
`,
      'src/app.ts': `import { ok_fn } from './good.rules.canon.ts'; export const v = ok_fn(1);`,
    });
    expect(spawnSync('node', [CLI_DIST, 'codegen', '--target', 'ts', '--features', 'app'], { cwd: wsParse, encoding: 'utf8' }).status).toBe(
      0,
    );

    // Introduce parse error: must emit E101 without spurious E523 against truncated ProgramEnv
    writeFileSync(join(wsParse, 'specs/good.canon'), 'canon 1.0\narea good\npub rule broken( = 1\n', 'utf8');
    const parseRes = spawnSync('node', [CLI_DIST, 'check', '--codegen', '--json'], { cwd: wsParse, encoding: 'utf8' });
    expect(parseRes.status).toBe(1);
    const parseDiags = JSON.parse(parseRes.stdout) as Array<{ code: string }>;
    expect(parseDiags.some(d => d.code === 'E101')).toBe(true);
    expect(parseDiags.some(d => d.code === 'E523')).toBe(false);

    // Restore valid spec and test custom target key in canon.lock.json (no uncaught exception, valid --json E523)
    writeFileSync(
      join(wsParse, 'specs/good.canon'),
      'canon 1.0\narea good\npub rule ok_fn(x: Int) -> Int\n  because "Id."\n  = x\n',
      'utf8',
    );
    const lockPath = join(wsParse, 'canon.lock.json');
    const lockObj = JSON.parse(readFileSync(lockPath, 'utf8')) as { version: number; targets: Record<string, Record<string, string>> };
    lockObj.targets['custom-emitter'] = { 'src/custom.ts': '0'.repeat(64) };
    writeFileSync(lockPath, `${JSON.stringify(lockObj, null, 2)}\n`, 'utf8');
    const customRes = spawnSync('node', [CLI_DIST, 'check', '--codegen', '--json'], { cwd: wsParse, encoding: 'utf8' });
    expect(customRes.status).toBe(0);
    const customDiags = JSON.parse(customRes.stdout) as Array<{ code: string; severity?: string; message: string; hint?: string }>;
    const w524 = customDiags.find(d => d.code === 'W524' && d.message.includes('custom-emitter'));
    expect(w524).toBeDefined();
    expect(w524?.severity).toBe('warning');
    expect(w524?.hint).toContain('canon codegen --emitter <module> --target custom-emitter --check');
    expect(customDiags.some(d => d.code === 'E523')).toBe(false);

    // --codegen --target python must not run TS analyzer plugins (e.g., banned_calls in src/)
    const wsPyTarget = makeWs('codegen-py-only', {
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = ".canon-gen"
target = "typescript"

[boundaries]
banned_calls = [{ folders = ["src/"], patterns = ["Date.now"] }]

[codegen.python]
features = ["app"]
`,
      'specs/mini.canon': `canon 1.0
area mini
rule f(x: Int) -> Int
  because "Id."
  = x
`,
      'src/use_date.ts': 'export const t = Date.now();\n',
    });
    expect(
      spawnSync('node', [CLI_DIST, 'codegen', '--target', 'python', '--features', 'app'], { cwd: wsPyTarget, encoding: 'utf8' }).status,
    ).toBe(0);
    const pyCheck = spawnSync('node', [CLI_DIST, 'check', '--codegen', '--target', 'python', '--json'], {
      cwd: wsPyTarget,
      encoding: 'utf8',
    });
    expect(pyCheck.status).toBe(0);
    const pyDiags = JSON.parse(pyCheck.stdout) as Array<{ code: string }>;
    expect(pyDiags.some(d => d.code === 'E513')).toBe(false);
  });

  test('narrowed literal/let/union/boxed-Option matches compile cleanly under tsc --strict', () => {
    const spec = `canon 1.0
area nar

enum St = st_active | st_done
type Shape = circle(Int) | point

pub rule let_lit_match() -> Int
  because "Top-level match over let-bound enum literal must widen cleanly."
  = let y = st_active;
    match y {
      | st_active => 1
      | st_done => 2
    }

pub rule lit_bool_match() -> Int
  because "Top-level match over boolean literal must widen cleanly."
  = match true {
      | true => 1
      | false => 2
    }

pub rule let_union_match() -> Int
  because "Narrowed union constructor match must widen .kind and Extract cast."
  = let p = point;
    match p {
      | circle(let r) => r
      | point => 7
    }

pub rule nested_opt_match(o: Option<Option<Int>>, flag: Bool) -> Int
  because "Narrowed boxed option match after sequential guard must widen .tag."
  = if o == some(some(1)) then 1
    else match o {
      | some(some(let v)) => v
      | some(none) => 0
      | none => if flag then -1 else -2
    }
`;
    const ws = makeWs('narrow-strict', {
      'specs/nar.canon': spec,
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'bundler',
          allowImportingTsExtensions: true,
          strict: true,
          declaration: true,
          noEmit: true,
          skipLibCheck: true,
        },
        include: ['gen/*.ts'],
      }),
    });
    const parsed = parse(spec, 'specs/nar.canon');
    expect(parsed.diagnostics).toHaveLength(0);
    const checked = checkProgram([{ file: 'specs/nar.canon', ast: parsed.ast! }]);
    expect(checked.diagnostics.filter(d => d.severity === 'error')).toHaveLength(0);
    const files = generateTsAppProgram(checked.program, {
      codegen: {
        runtime: 'shared',
        split: ['types', 'rules'],
        runtime_roots: ['gen'],
        out_dir: 'gen',
        areas: {},
        imports: {},
        bigint_types: [],
        bigint_areas: [],
        enum_prefixes: {},
      },
    });
    for (const f of files) {
      const abs = join(ws, f.path);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, f.content, 'utf8');
    }
    const tsc = spawnSync(TSC_BIN, ['-p', join(ws, 'tsconfig.json')], { cwd: ws, encoding: 'utf8' });
    expect(tsc.stdout + tsc.stderr).toBe('');
    expect(tsc.status).toBe(0);
  });

  test('entity default checker rejects generic rules calling context builtins and uses Entity defaults wording', () => {
    const spec = `canon 1.0
area edef

binds fn ext_fn(x: Int) -> Int = "../src/ext.ts"::extFn

state {
  counter: Int = 0
}

rule call_ext<T>(x: T) -> Int
  because "Generic rule calling binds fn."
  = ext_fn(1)

entity Item bound 3 {
  static name: String
  var bad_direct: Int = state.counter
  var bad_gen: Int = call_ext("a")
}
`;
    const parsed = parse(spec, 'specs/edef.canon');
    expect(parsed.diagnostics).toHaveLength(0);
    const checked = checkProgram([{ file: 'specs/edef.canon', ast: parsed.ast! }]);
    const e212s = checked.diagnostics.filter(d => d.code === 'E212');
    expect(e212s.some(d => d.message.startsWith('Entity defaults ') && d.message.includes('state.counter'))).toBe(true);
    expect(e212s.some(d => d.message.includes('Entity defaults must be closed'))).toBe(true);
  });

  test('CANON_PROGRESS_MIN_MS="" keeps 1000ms threshold and Python extra/adapter parity checks hold', () => {
    const orig = process.env.CANON_PROGRESS_MIN_MS;
    process.env.CANON_PROGRESS_MIN_MS = '';
    const chunks: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    (process.stderr as { write: (s: string) => boolean }).write = (s: string) => {
      chunks.push(String(s));
      return true;
    };
    try {
      const rep = createAdapterProgressReporter({ enabled: true, areaName: 'a', adapterName: 'ad', totalRuns: 2 });
      rep.onRunStart();
      rep.onRunOk(1);
      expect(chunks).toHaveLength(0);
    } finally {
      (process.stderr as { write: typeof process.stderr.write }).write = origWrite;
      if (orig === undefined) delete process.env.CANON_PROGRESS_MIN_MS;
      else process.env.CANON_PROGRESS_MIN_MS = orig;
    }

    expect(PY_RUNNER_EXTRA_SCRIPT).toContain('def _ad_runs_seed(');
    expect(PY_RUNNER_EXTRA_SCRIPT).toContain('pure_fail_law');
    expect(PY_RUNNER_EXTRA_SCRIPT).toContain('ad_hits, ad_cov, non_step_fail_law');
    expect(PY_RUNNER_ADAPTER_SCRIPT).toContain('if ad_ran > 0 and len(diags) == db:');
  });

  test('per-law W406 skip keeps W406 on vacuous law before failing law and skips laws after it', () => {
    const ws = makeWs('per-law-w406', {
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = ".canon-gen"
target = "typescript"

[verification]
fc_runs = 10
fc_seed = 42
`,
      'specs/perlaw.canon': `canon 1.0

area perlaw

law a_vacuous_first [pure]
  because "Runs first and is vacuous."
{
  for any x: Int:
    x > 0 and x < 0 implies x == 0
}

law b_fails_second [pure]
  because "Runs second and fails."
{
  for any x: Int:
    x != x
}

law c_vacuous_third [pure]
  because "Declared after b_fails_second so never executes."
{
  for any x: Int:
    x > 1 and x < 1 implies x == 0
}
`,
    });

    const res = spawnSync('node', [CLI_DIST, 'test', '--json'], { cwd: ws, encoding: 'utf8' });
    expect(res.status).toBe(1);
    const diags = (JSON.parse(res.stdout) as { diagnostics: Array<{ code: string; message: string }> }).diagnostics;
    expect(diags.some(d => d.code === 'E506' && d.message.includes('b_fails_second'))).toBe(true);
    expect(diags.some(d => d.code === 'W406' && d.message.includes('a_vacuous_first'))).toBe(true);
    expect(diags.some(d => d.code === 'W406' && d.message.includes('c_vacuous_third'))).toBe(false);
  });

  test('worker crash preserves captured stderr even when progress relay is enabled (no --json contamination)', () => {
    const relayed: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    (process.stderr as { write: (s: string) => boolean }).write = (s: string) => {
      relayed.push(String(s));
      return true;
    };
    let crashRes;
    try {
      crashRes = runPythonJson(ROOT, 'import sys; sys.stderr.write("PY_CRASH_DETAIL\\n"); sys.exit(2)', {}, 5000, undefined, true);
    } finally {
      (process.stderr as { write: typeof process.stderr.write }).write = origWrite;
    }
    expect(crashRes.ok).toBe(false);
    if (!crashRes.ok) {
      expect(crashRes.error).toContain('PY_CRASH_DETAIL');
      expect(crashRes.stderr).toContain('PY_CRASH_DETAIL');
    }
    expect(relayed.join('')).toContain('PY_CRASH_DETAIL');

    const tsExecSrc = readFileSync(join(ROOT, 'src/targets/ts/ts-exec.ts'), 'utf8');
    expect(tsExecSrc).toContain("stdio: ['ignore', 'pipe', 'pipe']");
    expect(tsExecSrc).toContain('process.stderr.write(proc.stderr)');
  });
});
