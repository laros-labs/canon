import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, test } from 'bun:test';
import { checkProgram, parse, type ProgramEnv } from '../src/core/index.ts';
import { generatePythonOracleCode } from '../src/targets/python/emitter.ts';
import { generateOracleCode } from '../src/targets/ts/emitter.ts';

const ROOT = resolve(import.meta.dirname, '..');
const BIN = join(ROOT, 'src/cli/bin.ts');
const TSC_JS = join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
const PY_BIN = existsSync('/tmp/canon-py-venv/bin/python3') ? '/tmp/canon-py-venv/bin/python3' : 'python3';
const HAS_PY_DEPS = spawnSync(PY_BIN, ['-c', 'import hypothesis, pydantic'], { encoding: 'utf8' }).status === 0;
const tempDirs: string[] = [];

afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), `canon-v088-dx-${prefix}-`));
  tempDirs.push(d);
  return d;
}

function runCli(cwd: string, args: string[]): SpawnSyncReturns<string> {
  return spawnSync('bun', [BIN, ...args], { cwd, encoding: 'utf8', timeout: 15000 });
}

function checkSpec(spec: string, fileName: string) {
  const p = parse(spec, fileName);
  expect(p.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
  expect(p.ast).not.toBeNull();
  return checkProgram([{ file: fileName, ast: p.ast! }]);
}

function checkStrictTs(program: ProgramEnv, prefix: string): void {
  const dir = makeTempDir(`ts-${prefix}`);
  if (existsSync(join(ROOT, 'node_modules'))) {
    symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'), 'dir');
  }
  for (const area of program.areaOrder) {
    writeFileSync(join(dir, `${area.areaName}.ts`), generateOracleCode(area, program), 'utf8');
  }
  writeFileSync(
    join(dir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'bundler',
        noEmit: true,
        skipLibCheck: true,
      },
    }),
    'utf8',
  );
  const tsc = spawnSync(process.execPath, [TSC_JS, '--project', join(dir, 'tsconfig.json')], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 15000,
  });
  expect({ status: tsc.status, out: tsc.stdout, err: tsc.stderr }).toEqual({ status: 0, out: '', err: '' });
}

function checkPythonSyntax(program: ProgramEnv, prefix: string): void {
  const dir = makeTempDir(`py-${prefix}`);
  const pyFiles: string[] = [];
  for (const area of program.areaOrder) {
    const f = join(dir, `${area.areaName}.py`);
    writeFileSync(f, generatePythonOracleCode(area, program), 'utf8');
    pyFiles.push(f);
  }
  if (!HAS_PY_DEPS) return;
  const compile = spawnSync(PY_BIN, ['-m', 'py_compile', ...pyFiles], { cwd: dir, encoding: 'utf8' });
  expect({ status: compile.status, err: compile.stderr }).toEqual({ status: 0, err: '' });
}

describe('Canon 0.8.8 DX fixes from 106-file refactor', () => {
  test('Fix 1: create ... when x != none narrows Option<T> -> T for field checking, IR, TS & Python oracles', () => {
    const spec = `canon 0.8

area vault_link

entity Vault bound 3 {
  label: String
}

entity VaultMember bound 3 {
  vault: Vault
  tag: String
}

action maybe_link(gv: Vault?, tag: String) -> VaultMember? because "Link member only when vault is present."
{
  let vm = create VaultMember { vault: gv, tag: tag } when gv != none
  return vm
}

action mk_vault(label: String) -> Vault because "Create a vault for testing."
{
  let v = create Vault { label: label }
  return v
}

example "narrowed create skips on none and creates on some" because "x != none narrows gv inside create fields."
{
  step missing = maybe_link(none, "a")
  expect missing == none
  step v = mk_vault("primary")
  step created = maybe_link(some(v), "b")
  expect created != none
}
`;
    const res = checkSpec(spec, 'vault_link.canon');
    expect(res.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    checkStrictTs(res.program, 'narrow-create');
    checkPythonSyntax(res.program, 'narrow-create');
  });

  test('Fix 2 & Fix 5a: canon fmt rejects invalid let inside effect with E101 (no silent drop) and accepts --write alias', () => {
    const dir = makeTempDir('fmt-effect');
    const effectFile = join(dir, 'eff.canon');
    const badSrc = `canon 0.8

area eff

state {
  n: Int = 0
}

effect bump() because "Effect blocks do not permit let bindings."
{
  let x = state.n + 1
  state.n := x
}
`;
    writeFileSync(effectFile, badSrc, 'utf8');
    const fmtBad = runCli(dir, ['fmt', effectFile]);
    expect(fmtBad.status).toBe(2);
    expect(fmtBad.stderr).toContain('E101');
    expect(fmtBad.stderr).toContain('cannot contain "let"');
    expect(readFileSync(effectFile, 'utf8')).toBe(badSrc);

    const goodFile = join(dir, 'good.canon');
    writeFileSync(goodFile, 'canon 0.8\narea good\nrule id(x: Int) -> Int because "Identity." = x\n', 'utf8');
    const fmtWrite = runCli(dir, ['fmt', '--write', goodFile]);
    expect(fmtWrite.status).toBe(0);
    expect(runCli(dir, ['fmt', '--check', goodFile]).status).toBe(0);
  });

  test('Fix 3: refined Int range widening allows narrow -> wide (JitterMs <: WaitMs) while keeping wide -> narrow & non-bound predicates nominal', () => {
    const okSpec = `canon 0.8

area timers

type JitterMs = Int where self >= 0 and self <= 500
type WaitMs = Int where self >= 0 and self <= 10000
type EvenSmall = Int where self >= 0 and self <= 500 and self mod 2 == 0

rule schedule(w: WaitMs) -> WaitMs because "Schedule bounded wait."
  = w

rule forward_jitter(j: JitterMs) -> WaitMs because "Narrow interval widens into broader WaitMs."
  = schedule(j)

rule forward_even(e: EvenSmall) -> WaitMs because "Extra predicate subtype still widens cleanly into exact bound WaitMs."
  = schedule(e)

example "widening checks pass" because "Refined intervals pass into broader refined aliases."
{
  expect forward_jitter(250) == 250
  expect forward_even(100) == 100
}
`;
    const okRes = checkSpec(okSpec, 'timers.canon');
    expect(okRes.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    checkStrictTs(okRes.program, 'refined-widen');
    checkPythonSyntax(okRes.program, 'refined-widen');

    const badSpec = `canon 0.8

area bad_timers

type JitterMs = Int where self >= 0 and self <= 500
type WaitMs = Int where self >= 0 and self <= 10000
type EvenSmall = Int where self >= 0 and self <= 500 and self mod 2 == 0

rule expect_jitter(j: JitterMs) -> JitterMs because "Needs narrow jitter." = j
rule expect_even(e: EvenSmall) -> EvenSmall because "Needs even." = e
rule bad_narrow(w: WaitMs) -> JitterMs because "Should fail: wide cannot narrow." = expect_jitter(w)
rule bad_plain(i: Int) -> WaitMs because "Should fail: plain Int cannot enter bounded alias." = i
rule bad_even(j: JitterMs) -> EvenSmall because "Should fail: sup has non-bound modulo predicate." = expect_even(j)
`;
    const badRes = checkProgram([{ file: 'bad_timers.canon', ast: parse(badSpec, 'bad_timers.canon').ast! }]);
    const e205 = badRes.diagnostics.filter((d) => d.code === 'E205');
    expect(e205.length).toBeGreaterThanOrEqual(3);
  });

  test('Fix 4: put(map_empty(), k, v) infers Map<K, V> without E208 in Core, IR, TS & Python oracles', () => {
    const spec = `canon 0.8

area map_infer

rule make_scores(k: String, v: Int) -> Map<String, Int> because "Construct map cleanly from map_empty."
  = let m = put(map_empty(), k, v); m

example "put infers map_empty type" because "Inferring key and value removes dummy helper boilerplate."
{
  expect get(make_scores("alice", 42), "alice") == some(42)
}
`;
    const res = checkSpec(spec, 'map_infer.canon');
    expect(res.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    checkStrictTs(res.program, 'map-infer');
    checkPythonSyntax(res.program, 'map-infer');
  });

  test('Fix 5b: dead-action check probes valid custom-setup example states to avoid false W412 across deep multi-reads areas', () => {
    const ws = makeTempDir('w412-seed');
    mkdirSync(join(ws, 'specs'), { recursive: true });
    writeFileSync(join(ws, 'canon.toml'), '[project]\nspec_version = "0.8"\nspecs_dir = "specs"\n', 'utf8');
    writeFileSync(
      join(ws, 'specs/tenancy.canon'),
      `canon 0.8
area tenancy
entity Tenant bound 3 {
  slug: String
}
action register(slug: String) -> Tenant because "Register a new tenant."
{
  let t = create Tenant { slug: slug }
  return t
}
`,
      'utf8',
    );
    writeFileSync(
      join(ws, 'specs/door.canon'),
      `canon 0.8
area door
  reads tenancy
use tenancy::Tenant

state {
  opened: Int = 0
}

action bump_unbounded(code: Int) -> Int because "Unbounded Int param forces heuristic mode in door BFS."
{
  requires code == 1
  state.opened := state.opened + 1
  return next(state.opened)
}

action open_for(t: Tenant, code: Int) -> Int because "Open door only for org-1 tenant when given state hydrates Tenant."
{
  requires t.slug == "org-1" and code > 0 and state.opened >= 0
  state.opened := state.opened + 1
  return next(state.opened)
}

example "custom given unlocks open_for without forcing false W412" because "Uses given Tenant so allValidStates supplies org-1 Tenant for open_for."
{
  given t = create Tenant { slug: "org-1" }
  expect t.slug == "org-1"
}
`,
      'utf8',
    );
    const out = runCli(ws, ['check', '--json']);
    expect(out.status).toBe(0);
    expect(JSON.parse(out.stdout)).toEqual([]);
  });
});
