import { afterAll } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  checkProgram,
  parse,
  parseCanonConfig,
  replayCanonicalTrace,
  type CanonicalTrace,
  type Diagnostic,
  type WitnessFileInput,
} from '../../src/core/index.ts';
import { generatePythonOracleCode, runPythonAreaTests } from '../../src/targets/python/index.ts';
import { pyModuleName } from '../../src/targets/python/codegen/context.ts';
import {
  loadAreaBoundAdapters,
  runAdapterModelTests,
  runAreaLawTests,
  runConcurrencyTests,
  writeAndLoadAreaOracle,
  type AreaRunnerContext,
} from '../../src/targets/ts/index.ts';

export const ROOT = resolve(import.meta.dirname, '..', '..');
export const BIN = join(ROOT, 'src/cli/bin.ts');
export const DIST_BIN = join(ROOT, 'dist/cli/bin.js');
export const PY_BIN = existsSync('/tmp/canon-py-venv/bin/python3') ? '/tmp/canon-py-venv/bin/python3' : 'python3';

const createdDirs: string[] = [];

afterAll(() => {
  for (const dir of createdDirs) rmSync(dir, { recursive: true, force: true });
});

export function makeWs(files: Record<string, string>, prefix = 'canon-conf-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  createdDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

export function gitRun(cwd: string, args: readonly string[]): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

export function initGitRepo(cwd: string): void {
  gitRun(cwd, ['init', '-b', 'main']);
  gitRun(cwd, ['config', 'user.email', 'conformance@laros.systems']);
  gitRun(cwd, ['config', 'user.name', 'Conformance']);
  gitRun(cwd, ['add', '.']);
  gitRun(cwd, ['commit', '-m', 'init']);
}

export function runCli(
  cwd: string,
  args: readonly string[],
  opts?: { readonly bin?: string; readonly cmd?: 'bun' | 'node'; readonly env?: Record<string, string> },
) {
  return spawnSync(opts?.cmd ?? 'bun', [opts?.bin ?? BIN, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1', CANON_PYTHON: PY_BIN, ...opts?.env },
  });
}

export interface NormalizedTargetRun {
  readonly diagnostics: readonly Diagnostic[];
  readonly crashes: readonly string[];
  readonly testsRun: number;
  readonly actionsRun: number;
  readonly queriesRun: number;
  readonly statesEvaluated: number;
  readonly concurrencyTrials: number;
}

export async function runTsFixture(params: {
  readonly files: Record<string, string>;
  readonly toml?: string;
  readonly concurrency?: boolean;
  readonly witnesses?: readonly WitnessFileInput[];
  readonly onlyWitnesses?: boolean;
}): Promise<NormalizedTargetRun> {
  const defaultToml = `[project]\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "typescript"\n[targets.typescript]\ntsconfig = "tsconfig.json"\n[verification]\nfc_runs = 12\nfc_max_steps = 6\nfc_seed = 42\n`;
  const dir = makeWs({
    'canon.toml': params.toml ?? defaultToml,
    'tsconfig.json': JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true } }),
    ...params.files,
  });
  const config = parseCanonConfig(params.toml ?? defaultToml);
  const specEntries = Object.entries(params.files).filter(([p]) => p.startsWith('specs/') && p.endsWith('.canon'));
  const parsed = specEntries.map(([file, content]) => ({ file, ast: parse(content, file).ast! }));
  const checked = checkProgram(parsed);
  const area = checked.program.areaOrder[0]!;
  const outGenDir = join(dir, config.project.gen_dir);
  const { oraclePath, oracle } = await writeAndLoadAreaOracle(area, checked.program, outGenDir, dir, 'tsconfig.json');
  const loaded = await loadAreaBoundAdapters(area, dir, 'tsconfig.json', undefined, undefined, { config, program: checked.program });
  const diags: Diagnostic[] = [...checked.diagnostics, ...loaded.diagnostics];
  const crashes: string[] = [];
  let testsRun = 0,
    actionsRun = 0,
    queriesRun = 0,
    concurrencyTrials = 0;

  const ctx: AreaRunnerContext = {
    area,
    program: checked.program,
    config,
    workspaceRoot: dir,
    oracle,
    oraclePath,
    boundAdapters: loaded.adapters,
  };
  for (const w of params.witnesses ?? []) {
    if (w.trace.area !== area.areaName) continue;
    testsRun++;
    diags.push(...(await replayCanonicalTrace({ trace: w.trace, filePath: w.path, area, oracle })).diagnostics);
    for (const b of loaded.adapters) {
      testsRun++;
      diags.push(...(await replayCanonicalTrace({ trace: w.trace, filePath: w.path, area, oracle, adapter: b.adapter })).diagnostics);
    }
  }
  if (!params.onlyWitnesses) {
    const lRes = await runAreaLawTests(ctx);
    diags.push(...lRes.diagnostics);
    crashes.push(...lRes.crashes);
    testsRun += lRes.testsRun;
    for (const b of loaded.adapters) {
      const mRes = await runAdapterModelTests(ctx, b);
      diags.push(...mRes.diagnostics);
      crashes.push(...mRes.crashes);
      testsRun += mRes.testsRun;
      actionsRun += mRes.actionsRun ?? 0;
      queriesRun += mRes.queriesRun ?? 0;
      if (params.concurrency) {
        const cRes = await runConcurrencyTests(ctx, b);
        diags.push(...cRes.diagnostics);
        crashes.push(...cRes.crashes);
        testsRun += cRes.testsRun;
        concurrencyTrials += cRes.concurrencyTrials ?? cRes.testsRun;
      }
    }
  }
  return { diagnostics: diags, crashes, testsRun, actionsRun, queriesRun, statesEvaluated: 0, concurrencyTrials };
}

export async function runPythonFixture(params: {
  readonly files: Record<string, string>;
  readonly toml?: string;
  readonly concurrency?: boolean;
  readonly witnesses?: readonly WitnessFileInput[];
  readonly onlyWitnesses?: boolean;
}): Promise<NormalizedTargetRun> {
  const defaultToml = `[project]\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "python"\n[verification]\nfc_runs = 12\nfc_max_steps = 6\nfc_seed = 42\n`;
  const dir = makeWs({ 'canon.toml': params.toml ?? defaultToml, ...params.files });
  const config = parseCanonConfig(params.toml ?? defaultToml);
  const specEntries = Object.entries(params.files).filter(([p]) => p.startsWith('specs/') && p.endsWith('.canon'));
  const parsed = specEntries.map(([file, content]) => ({ file, ast: parse(content, file).ast! }));
  const checked = checkProgram(parsed);
  const area = checked.program.areaOrder[0]!;
  const outGenDir = join(dir, config.project.gen_dir);
  mkdirSync(outGenDir, { recursive: true });
  const oracleFileName = `${pyModuleName(area.areaName)}.py`;
  const oracleCode = generatePythonOracleCode(area, checked.program);
  writeFileSync(join(outGenDir, oracleFileName), oracleCode, 'utf8');
  const res = await runPythonAreaTests({
    area,
    program: checked.program,
    config,
    workspaceRoot: dir,
    outGenDir,
    oracleCode,
    oracleFileName,
    ...(params.concurrency ? { concurrency: true } : {}),
    ...(params.witnesses ? { witnesses: params.witnesses } : {}),
    ...(params.onlyWitnesses ? { reproMode: 'witness-only' as const } : {}),
  });
  return {
    diagnostics: [...checked.diagnostics, ...res.diagnostics],
    crashes: res.crashes,
    testsRun: res.testsRun,
    actionsRun: res.actionsRun ?? 0,
    queriesRun: res.queriesRun ?? 0,
    statesEvaluated: res.statesEvaluated ?? 0,
    concurrencyTrials: res.concurrencyTrials ?? 0,
  };
}

export async function replayCoreWitness(specSource: string, file: string, trace: CanonicalTrace) {
  const parsed = parse(specSource, file);
  const checked = checkProgram([{ file, ast: parsed.ast! }]);
  const area = checked.program.areaOrder[0]!;
  const dir = makeWs({ [file]: specSource });
  const { oracle } = await writeAndLoadAreaOracle(area, checked.program, join(dir, 'gen'), dir, 'tsconfig.json');
  return replayCanonicalTrace({ trace, filePath: 'core.witness.json', area, oracle });
}
