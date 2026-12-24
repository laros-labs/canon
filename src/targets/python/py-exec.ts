import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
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
    throw new CanonConfigError(`Invalid "targets.python.test_runner": expected "pytest" or "unittest", got "${String(rawRunner)}".`);
  }

  return { ...(pythonBin !== undefined ? { python: pythonBin } : {}), test_runner: rawRunner };
}

export type PythonExecResult<T> =
  { readonly ok: true; readonly data: T } | { readonly ok: false; readonly error: string; readonly stderr: string };

/** Returns `true` when `targetId` names or aliases the built-in Python target. */
export function isPythonTargetId(targetId: string): boolean {
  return targetId === 'python' || targetId === 'py' || targetId === 'py-oracle';
}

/**
 * Resolves the Python executable for a workspace:
 * 1. `CANON_PYTHON` env var if non-empty
 * 2. Optional `configuredPython` from `[targets.python].python`
 * 3. Local `.venv` (`bin/python3`, `bin/python`, or `Scripts/python.exe`)
 * 4. `python3` on PATH, falling back to `python`.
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

  const probe = spawnSync('python3', ['--version'], { encoding: 'utf8' });
  if (!probe.error && probe.status === 0) return 'python3';
  return 'python';
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Executes an inline Python 3 script passing `payload` as JSON on stdin and
 * parsing a validated JSON object from stdout.
 */
export function runPythonJson<TReq, TRes>(
  workspaceRoot: string,
  pyScript: string,
  payload: TReq,
  timeoutMs = 120_000,
  configuredPython?: string,
  inheritStderr = false,
  validate?: (value: unknown) => value is TRes,
): PythonExecResult<TRes> {
  const pyBin = resolvePythonExecutable(workspaceRoot, configuredPython);
  const tmpDir = mkdtempSync(join(tmpdir(), 'canon-py-'));
  const scriptPath = join(tmpDir, 'canon_runner.py');
  try {
    writeFileSync(scriptPath, pyScript, 'utf8');
    const proc = spawnSync(pyBin, [scriptPath], {
      cwd: workspaceRoot,
      input: JSON.stringify(payload),
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      maxBuffer: 32 * 1024 * 1024,
      timeout: timeoutMs,
    });
    if (inheritStderr && proc.stderr && proc.stderr.length > 0) {
      process.stderr.write(proc.stderr);
    }

    if (proc.error) {
      return { ok: false, error: `Failed to execute Python (${pyBin}): ${proc.error.message}`, stderr: (proc.stderr ?? '').trim() };
    }

    const stderr = (proc.stderr ?? '').trim();
    const stdout = (proc.stdout ?? '').trim();
    if (proc.status !== 0) {
      const detail = stderr.length > 0 ? stderr : stdout;
      return { ok: false, error: `Python exited with status ${proc.status ?? 'unknown'}${detail.length > 0 ? `: ${detail}` : ''}`, stderr };
    }

    try {
      const parsed: unknown = JSON.parse(stdout);
      if (!isRecordObject(parsed)) {
        return { ok: false, error: `Python JSON output must be an object (stdout: ${stdout.slice(0, 400)})`, stderr };
      }
      if ('ok' in parsed && typeof parsed.ok !== 'boolean') {
        return { ok: false, error: `Python JSON output field "ok" must be a boolean`, stderr };
      }
      if ('error' in parsed && parsed.error !== undefined && parsed.error !== null && typeof parsed.error !== 'string') {
        return { ok: false, error: `Python JSON output field "error" must be a string`, stderr };
      }
      if (validate !== undefined && !validate(parsed)) {
        return { ok: false, error: `Python JSON output failed schema validation (stdout: ${stdout.slice(0, 400)})`, stderr };
      }
      return { ok: true, data: parsed as TRes };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        error: `Failed to parse Python JSON output: ${msg}${stdout.length > 0 ? ` (stdout: ${stdout.slice(0, 400)})` : ''}`,
        stderr,
      };
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}
