import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { CanonConfigError, type CanonConfig } from '../../core/config.ts';
import type { TomlValue } from '../../core/toml.ts';

export const RESERVED_PYTHON_TARGET_KEYS = ['test_runner'] as const;

export interface PythonTargetConfig {
  readonly python?: string;
  /** @remarks Reserved for external test-framework wrappers; `canon test` executes Canon's built-in runner. */
  readonly test_runner: 'pytest' | 'unittest';
}

const ALLOWED_PYTHON_TARGET_KEYS = new Set(['python', 'test_runner']);

/** Validates and resolves `[targets.python]` / `[targets.py]` settings from `config`. */
export function resolvePythonTargetConfig(config: CanonConfig): PythonTargetConfig {
  const merged: Record<string, TomlValue> = {};
  for (const key of ['python', 'py'] as const) {
    const tbl = config.targets[key];
    if (tbl === undefined) continue;
    for (const [k, v] of Object.entries(tbl)) {
      if (!ALLOWED_PYTHON_TARGET_KEYS.has(k)) {
        throw new CanonConfigError(`Unknown canon.toml key "targets.${key}.${k}".`);
      }
      merged[k] = v;
    }
  }

  let pythonBin: string | undefined;
  if (merged.python !== undefined) {
    if (typeof merged.python !== 'string' || merged.python.trim().length === 0) {
      throw new CanonConfigError('Expected "targets.python.python" to be a non-empty string.');
    }
    pythonBin = merged.python;
  }

  const rawRunner = merged.test_runner ?? 'pytest';
  if (rawRunner !== 'pytest' && rawRunner !== 'unittest') {
    throw new CanonConfigError(
      `Invalid "targets.python.test_runner": expected "pytest" or "unittest", got "${String(rawRunner)}".`,
    );
  }

  return {
    ...(pythonBin !== undefined ? { python: pythonBin } : {}),
    test_runner: rawRunner,
  };
}

export type PythonExecResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error: string; readonly stderr: string };

/** Returns `true` when `targetId` names or aliases the built-in Python target. */
export function isPythonTargetId(targetId: string): boolean {
  return targetId === 'python' || targetId === 'py' || targetId === 'py-oracle';
}

let cachedDefaultPython: string | undefined;

function supportsPython312(bin: string): boolean {
  const probe = spawnSync(
    bin,
    ['-c', 'import sys; raise SystemExit(0 if sys.version_info >= (3, 12) else 1)'],
    { encoding: 'utf8', timeout: 5000 },
  );
  return !probe.error && probe.status === 0;
}

/**
 * Resolves the Python executable for a workspace:
 * 1. `CANON_PYTHON` env var if non-empty
 * 2. Optional `configuredPython` from `[targets.python].python`
 * 3. Local `.venv` (`bin/python3`, `bin/python`, or `Scripts/python.exe`)
 * 4. First `python3` / `python3.14` / `python3.13` / `python3.12` on PATH (>= 3.12), falling back to `python3`/`python`.
 */
export function resolvePythonExecutable(workspaceRoot: string, configuredPython?: string): string {
  const envPy = process.env.CANON_PYTHON?.trim();
  if (envPy !== undefined && envPy.length > 0) return envPy;

  const cfgPy = configuredPython?.trim();
  if (cfgPy !== undefined && cfgPy.length > 0) return cfgPy;

  const venvCandidates = [
    join(workspaceRoot, '.venv', 'bin', 'python3'),
    join(workspaceRoot, '.venv', 'bin', 'python'),
    join(workspaceRoot, '.venv', 'Scripts', 'python.exe'),
  ];
  for (const cand of venvCandidates) {
    if (existsSync(cand)) return cand;
  }

  if (cachedDefaultPython !== undefined) return cachedDefaultPython;

  const versionedCandidates = [
    'python3',
    'python3.14',
    'python3.13',
    'python3.12',
    '/opt/homebrew/bin/python3.14',
    '/opt/homebrew/bin/python3.13',
    '/opt/homebrew/bin/python3.12',
    '/usr/local/bin/python3.13',
    '/usr/local/bin/python3.12',
    'python',
  ];
  for (const cand of versionedCandidates) {
    if (cand.startsWith('/') && !existsSync(cand)) continue;
    if (supportsPython312(cand)) {
      cachedDefaultPython = cand;
      return cand;
    }
  }

  const probe = spawnSync('python3', ['--version'], { encoding: 'utf8', timeout: 5000 });
  cachedDefaultPython = !probe.error && probe.status === 0 ? 'python3' : 'python';
  return cachedDefaultPython;
}

/**
 * Executes an inline Python 3 script passing `payload` as JSON on stdin and
 * parsing a JSON object from stdout.
 */
export function runPythonJson<TReq, TRes>(
  workspaceRoot: string,
  pyScript: string,
  payload: TReq,
  timeoutMs = 120_000,
  configuredPython?: string,
): PythonExecResult<TRes> {
  const pyBin = resolvePythonExecutable(workspaceRoot, configuredPython);
  const proc = spawnSync(pyBin, ['-B', '-c', pyScript], {
    cwd: workspaceRoot,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    input: JSON.stringify(payload),
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    timeout: timeoutMs,
  });

  if (proc.error) {
    return {
      ok: false,
      error: `Failed to execute Python (${pyBin}): ${proc.error.message}`,
      stderr: (proc.stderr ?? '').trim(),
    };
  }

  const stderr = (proc.stderr ?? '').trim();
  const stdout = (proc.stdout ?? '').trim();
  if (proc.status !== 0) {
    const detail = stderr.length > 0 ? stderr : stdout;
    return {
      ok: false,
      error: `Python exited with status ${proc.status ?? 'unknown'}${detail.length > 0 ? `: ${detail}` : ''}`,
      stderr,
    };
  }

  try {
    const data = JSON.parse(stdout) as TRes;
    return { ok: true, data };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: `Failed to parse Python JSON output: ${msg}${stdout.length > 0 ? ` (stdout: ${stdout.slice(0, 400)})` : ''}`,
      stderr,
    };
  }
}
