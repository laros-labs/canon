import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CanonConfig, Diagnostic, WitnessFileInput } from '../../core/index.ts';
import { isCompiledBunExecutable } from './bundled-globals.ts';
import { EMBEDDED_TS_WORKER } from './embedded-ts-worker.ts';
import { isRunningUnderBun, resolveTsTargetConfig } from './config.ts';
import type { TsWorkerPayload, TsWorkerResult } from './ts-worker.ts';

export interface TsSubprocessRunParams {
  readonly specFiles: readonly { readonly file: string; readonly content: string }[];
  readonly config: CanonConfig;
  readonly workspaceRoot: string;
  readonly outGenDir: string;
  readonly activeAreaNames: readonly string[];
  readonly selectedAdapters: readonly string[];
  readonly cliRuns?: number;
  readonly cliSeed?: number;
  readonly draft?: boolean;
  readonly concurrency?: boolean;
  readonly progress?: boolean;
  readonly strictImportsOnly?: boolean;
  readonly witnessCacheDir?: string;
  readonly disableWitnessCache?: boolean;
  readonly collectCoverage?: boolean;
  readonly collectV8Coverage?: boolean;
  readonly v8CoverageOutPath?: string;
  readonly nodeV8CoverageDir?: string;
  readonly coverageGuided?: boolean;
  readonly fuzzCorpusMax?: number;
  readonly failFast?: boolean;
  readonly timeoutMs?: number;
  readonly witnesses: readonly WitnessFileInput[];
}

function isExecutableAvailable(cmd: string): boolean {
  const probe = spawnSync(cmd, ['--version'], { encoding: 'utf8', timeout: 5000 });
  return probe.error === undefined && probe.status === 0;
}

/** Returns true when `canon test` should execute TypeScript tests in an isolated subprocess worker. */
export function shouldUseTsSubprocessWorker(config: CanonConfig): boolean {
  if (process.env.CANON_TS_WORKER_ACTIVE === '1') return false;
  const tsCfg = resolveTsTargetConfig(config);
  if (tsCfg.hasExplicitTestRunner) return true;
  if (isCompiledBunExecutable() && EMBEDDED_TS_WORKER === null) return false;
  if (process.env.CANON_TS_SUBPROCESS === '1') return true;
  if (isCompiledBunExecutable()) {
    return isExecutableAvailable('bun') || isExecutableAvailable('node');
  }
  return false;
}

/** Resolves a runnable `bun` or `node` executable (never an AOT compiled `canon` binary). */
export function resolveTsScriptRuntime(
  config?: CanonConfig,
): { readonly ok: true; readonly cmd: string; readonly kind: 'bun' | 'node' } | { readonly ok: false; readonly error: string } {
  if (config !== undefined) return resolveWorkerRuntime(config);
  if (isRunningUnderBun() && !isCompiledBunExecutable()) {
    return { ok: true, cmd: process.execPath, kind: 'bun' };
  }
  if (isExecutableAvailable('bun')) return { ok: true, cmd: 'bun', kind: 'bun' };
  if (isExecutableAvailable('node')) return { ok: true, cmd: 'node', kind: 'node' };
  return { ok: false, error: 'Neither "bun" nor "node" was found on PATH to execute TypeScript helper script.' };
}

function resolveWorkerRuntime(
  config: CanonConfig,
): { readonly ok: true; readonly cmd: string; readonly kind: 'bun' | 'node' } | { readonly ok: false; readonly error: string } {
  const tsCfg = resolveTsTargetConfig(config);
  const explicit = tsCfg.hasExplicitTestRunner;

  if (tsCfg.test_runner === 'vitest') {
    return {
      ok: false,
      error: 'targets.typescript.test_runner = "vitest" is not supported for subprocess execution; use "bun" or "node".',
    };
  }

  if (tsCfg.test_runner === 'node') {
    if (!isRunningUnderBun() && !isCompiledBunExecutable()) {
      return { ok: true, cmd: process.execPath, kind: 'node' };
    }
    if (isExecutableAvailable('node')) return { ok: true, cmd: 'node', kind: 'node' };
    return { ok: false, error: 'targets.typescript.test_runner = "node" requested, but "node" was not found on PATH.' };
  }

  // test_runner === 'bun'
  if (isRunningUnderBun() && !isCompiledBunExecutable()) {
    return { ok: true, cmd: process.execPath, kind: 'bun' };
  }
  if (isExecutableAvailable('bun')) return { ok: true, cmd: 'bun', kind: 'bun' };
  if (!explicit && isExecutableAvailable('node')) {
    return { ok: true, cmd: 'node', kind: 'node' };
  }
  return {
    ok: false,
    error: 'targets.typescript.test_runner = "bun" requested, but "bun" was not found on PATH (install Bun or set test_runner = "node").',
  };
}

function resolveWorkerScriptPath(runtimeKind: 'bun' | 'node', privateRunDir: string): string | null {
  if (isCompiledBunExecutable()) {
    if (EMBEDDED_TS_WORKER === null) return null;
    const workerPath = join(privateRunDir, 'ts-worker.mjs');
    writeFileSync(workerPath, EMBEDDED_TS_WORKER, { encoding: 'utf8', mode: 0o600 });
    return workerPath;
  }

  const here = dirname(fileURLToPath(import.meta.url));
  const jsSibling = resolve(here, 'ts-worker.js');
  if (existsSync(jsSibling)) return jsSibling;
  const mjsSibling = resolve(here, 'ts-worker.mjs');
  if (existsSync(mjsSibling)) return mjsSibling;

  if (runtimeKind === 'bun') {
    const tsSibling = resolve(here, 'ts-worker.ts');
    if (existsSync(tsSibling)) return tsSibling;
  }

  // Dev mode running under Bun but spawning Node: check dist/targets/ts/ts-worker.js
  const distWorker = resolve(here, '../../../dist/targets/ts/ts-worker.js');
  if (existsSync(distWorker)) return distWorker;
  const tsSibling = resolve(here, 'ts-worker.ts');
  if (existsSync(tsSibling)) return tsSibling;
  return null;
}

/** Spawns a `bun` or `node` worker subprocess in `workspaceRoot` to run TS tests in ABI isolation. */
export function executeTsAreasInSubprocess(params: TsSubprocessRunParams): TsWorkerResult {
  const rt = resolveWorkerRuntime(params.config);
  if (!rt.ok) {
    return { diagnostics: [], testsRun: 0, crashes: [rt.error], resolvedW411ByArea: {}, concurrencyTrials: 0, runtime: 'node' };
  }

  const tmpDir = mkdtempSync(join(tmpdir(), 'canon-ts-run-'));
  const payloadPath = join(tmpDir, 'payload.json');
  const resultPath = join(tmpDir, 'result.json');

  try {
    const scriptPath = resolveWorkerScriptPath(rt.kind, tmpDir);
    if (scriptPath === null) {
      return {
        diagnostics: [],
        testsRun: 0,
        crashes: ['Failed to locate Canon TypeScript worker script (run `npm run build` or `bun run build:aot`).'],
        resolvedW411ByArea: {},
        concurrencyTrials: 0,
        runtime: rt.kind,
      };
    }

    const payload: TsWorkerPayload = {
      specFiles: params.specFiles,
      config: params.config,
      tsconfig: resolveTsTargetConfig(params.config).tsconfig,
      workspaceRoot: params.workspaceRoot,
      outGenDir: params.outGenDir,
      activeAreaNames: params.activeAreaNames,
      selectedAdapters: params.selectedAdapters,
      ...(params.cliRuns !== undefined ? { cliRuns: params.cliRuns } : {}),
      ...(params.cliSeed !== undefined ? { cliSeed: params.cliSeed } : {}),
      ...(params.draft ? { draft: true } : {}),
      ...(params.concurrency ? { concurrency: true } : {}),
      ...(params.progress ? { progress: true } : {}),
      ...(params.strictImportsOnly ? { strictImportsOnly: true } : {}),
      ...(params.witnessCacheDir !== undefined ? { witnessCacheDir: params.witnessCacheDir } : {}),
      ...(params.disableWitnessCache ? { disableWitnessCache: true } : {}),
      ...(params.collectCoverage ? { collectCoverage: true } : {}),
      ...(params.collectV8Coverage ? { collectV8Coverage: true } : {}),
      ...(params.v8CoverageOutPath !== undefined ? { v8CoverageOutPath: params.v8CoverageOutPath } : {}),
      ...(params.coverageGuided ? { coverageGuided: true } : {}),
      ...(params.fuzzCorpusMax !== undefined ? { fuzzCorpusMax: params.fuzzCorpusMax } : {}),
      ...(params.failFast ? { failFast: true } : {}),
      witnesses: params.witnesses,
      resultPath,
    };

    writeFileSync(payloadPath, JSON.stringify(payload), 'utf8');
    const spawnArgs =
      rt.kind === 'node' && scriptPath.endsWith('.ts')
        ? ['--experimental-strip-types', scriptPath, payloadPath]
        : [scriptPath, payloadPath];

    const childEnv: NodeJS.ProcessEnv = { ...process.env, CANON_TS_WORKER_ACTIVE: '1' };
    if (params.nodeV8CoverageDir !== undefined) {
      childEnv.NODE_V8_COVERAGE = params.nodeV8CoverageDir;
    }
    if (params.collectV8Coverage) {
      childEnv.CANON_COLLECT_V8_SOURCEMAPS = '1';
    }

    const proc = spawnSync(rt.cmd, spawnArgs, {
      cwd: params.workspaceRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: childEnv,
      maxBuffer: 32 * 1024 * 1024,
      ...(params.timeoutMs !== undefined ? { timeout: params.timeoutMs } : {}),
    });
    if (params.progress === true && proc.stderr && proc.stderr.length > 0) {
      process.stderr.write(proc.stderr);
    }

    const procErrCode = (proc.error as NodeJS.ErrnoException | undefined)?.code;
    if (procErrCode === 'ETIMEDOUT' || (params.timeoutMs !== undefined && proc.signal === 'SIGTERM' && !existsSync(resultPath))) {
      return {
        diagnostics: [] as Diagnostic[],
        testsRun: 0,
        crashes: [`TS worker (${rt.kind}) timed out after ${params.timeoutMs}ms`],
        resolvedW411ByArea: {},
        concurrencyTrials: 0,
        runtime: rt.kind,
        timedOut: true,
      };
    }

    if (existsSync(resultPath)) {
      return JSON.parse(readFileSync(resultPath, 'utf8')) as TsWorkerResult;
    }

    const errText = (proc.stderr || proc.stdout || proc.error?.message || `Worker exited with status ${proc.status}`).trim();
    return {
      diagnostics: [] as Diagnostic[],
      testsRun: 0,
      crashes: [`TS worker (${rt.kind}) failed: ${errText}`],
      resolvedW411ByArea: {},
      concurrencyTrials: 0,
      runtime: rt.kind,
    };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}
