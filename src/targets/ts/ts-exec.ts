import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  readonly strictImportsOnly?: boolean;
  readonly witnesses: readonly WitnessFileInput[];
}

function isExecutableAvailable(cmd: string): boolean {
  const probe = spawnSync(cmd, ['--version'], { encoding: 'utf8', timeout: 5000 });
  return probe.error === undefined && probe.status === 0;
}

/** Returns true when `canon test` should execute TypeScript tests in an isolated subprocess worker. */
export function shouldUseTsSubprocessWorker(config: CanonConfig): boolean {
  if (process.env.CANON_TS_WORKER_ACTIVE === '1') return false;
  if (isCompiledBunExecutable()) return true;
  if (process.env.CANON_TS_SUBPROCESS === '1') return true;
  return resolveTsTargetConfig(config).hasExplicitTestRunner;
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

function resolveWorkerScriptPath(runtimeKind: 'bun' | 'node'): string | null {
  if (isCompiledBunExecutable()) {
    if (EMBEDDED_TS_WORKER === null) return null;
    const hash = createHash('sha256').update(EMBEDDED_TS_WORKER).digest('hex').slice(0, 12);
    const cacheDir = join(tmpdir(), `canon-ts-worker-${hash}`);
    const workerPath = join(cacheDir, 'ts-worker.mjs');
    if (!existsSync(workerPath)) {
      mkdirSync(cacheDir, { recursive: true });
      writeFileSync(workerPath, EMBEDDED_TS_WORKER, 'utf8');
    }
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
    return {
      diagnostics: [],
      testsRun: 0,
      crashes: [rt.error],
      resolvedW411ByArea: {},
      concurrencyTrials: 0,
      runtime: 'node',
    };
  }

  const scriptPath = resolveWorkerScriptPath(rt.kind);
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

  const tmpDir = mkdtempSync(join(tmpdir(), 'canon-ts-run-'));
  const payloadPath = join(tmpDir, 'payload.json');
  const resultPath = join(tmpDir, 'result.json');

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
    ...(params.strictImportsOnly ? { strictImportsOnly: true } : {}),
    witnesses: params.witnesses,
    resultPath,
  };

  try {
    writeFileSync(payloadPath, JSON.stringify(payload), 'utf8');
    const spawnArgs =
      rt.kind === 'node' && scriptPath.endsWith('.ts')
        ? ['--experimental-strip-types', scriptPath, payloadPath]
        : [scriptPath, payloadPath];

    const proc = spawnSync(rt.cmd, spawnArgs, {
      cwd: params.workspaceRoot,
      encoding: 'utf8',
      env: { ...process.env, CANON_TS_WORKER_ACTIVE: '1' },
      maxBuffer: 32 * 1024 * 1024,
    });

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
