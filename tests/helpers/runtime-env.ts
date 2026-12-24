import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readlinkSync, rmSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface PythonExecSpec {
  readonly cmd: string;
  readonly prefix: readonly string[];
  readonly version: string;
}

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const requireFromHere = createRequire(import.meta.url);

export function resolveZodPackageDir(): string {
  try {
    return dirname(requireFromHere.resolve('zod/package.json'));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`zod package is not resolvable from ${REPO_ROOT} (run: bun install): ${msg}`);
  }
}

export function linkZodIntoDir(dir: string): string {
  const target = resolveZodPackageDir();
  const nm = join(dir, 'node_modules');
  mkdirSync(nm, { recursive: true });
  const linkPath = join(nm, 'zod');
  try {
    const st = lstatSync(linkPath);
    if (st.isSymbolicLink() && readlinkSync(linkPath) === target) {
      return linkPath;
    }
    rmSync(linkPath, { recursive: true, force: true });
  } catch {
    // Does not exist yet.
  }
  symlinkSync(target, linkPath, 'dir');
  return linkPath;
}

export function resolveTscBin(): string {
  const name = process.platform === 'win32' ? 'tsc.cmd' : 'tsc';
  const bin = join(REPO_ROOT, 'node_modules', '.bin', name);
  if (!existsSync(bin)) {
    throw new Error(`TypeScript compiler binary not found at ${bin} (run: bun install)`);
  }
  return bin;
}

function directPythonCandidates(): string[] {
  const out: string[] = [];
  const envPy = process.env.CANON_PYTHON;
  if (typeof envPy === 'string' && envPy.trim().length > 0) {
    out.push(envPy.trim());
  }
  const venvCandidates = [
    join(REPO_ROOT, '.venv', 'bin', 'python3'),
    join(REPO_ROOT, '.venv', 'bin', 'python'),
    join(REPO_ROOT, '.venv', 'Scripts', 'python.exe'),
  ];
  const firstVenv = venvCandidates.find(p => existsSync(p));
  if (firstVenv) {
    out.push(firstVenv);
  }
  out.push('python3');
  return out;
}

function importNameFor(spec: string): string {
  return spec.split(/[><=!~[\s]/)[0]?.trim() || spec.trim();
}

function probePython(cmd: string, prefix: readonly string[], requireModules: readonly string[]): PythonExecSpec | null {
  const imports = requireModules.map(importNameFor).filter(Boolean);
  const check =
    imports.length > 0
      ? `import sys, ${imports.join(', ')}; print(".".join(map(str, sys.version_info[:3])))`
      : 'import sys; print(".".join(map(str, sys.version_info[:3])))';
  const res = spawnSync(cmd, [...prefix, '-c', check], { encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
  if (res.status !== 0) return null;
  const version = res.stdout.trim().split('\n').pop()?.trim() ?? '';
  if (!version) return null;
  return { cmd, prefix, version };
}

function missingPythonError(requireModules: readonly string[], triedUv: boolean): Error {
  const mods = requireModules.map(m => m.trim()).filter(Boolean);
  const modList = mods.length > 0 ? mods.join(', ') : 'none';
  const pipCmd = mods.length > 0 ? `pip install ${mods.join(' ')}` : 'install Python 3.12+';
  const suffix = triedUv ? ' (also tried uv run --with ...)' : '';
  return new Error(
    `No usable Python interpreter found${suffix} with required modules [${modList}]. ` +
      `Set up the repo venv with \`uv sync --python 3.12\` or \`${pipCmd}\`, or set CANON_PYTHON.`,
  );
}

export function resolvePythonBin(opts?: { readonly requireModules?: readonly string[] }): string {
  const mods = opts?.requireModules ?? [];
  for (const cmd of directPythonCandidates()) {
    const probed = probePython(cmd, [], mods);
    if (probed) return probed.cmd;
  }
  throw missingPythonError(mods, false);
}

export function resolvePythonExec(opts?: { readonly requireModules?: readonly string[] }): PythonExecSpec {
  const mods = opts?.requireModules ?? [];
  for (const cmd of directPythonCandidates()) {
    const probed = probePython(cmd, [], mods);
    if (probed) return probed;
  }
  if (mods.length > 0) {
    const uvPrefix = ['run', ...mods.flatMap(m => ['--with', m]), 'python3'];
    const probed = probePython('uv', uvPrefix, mods);
    if (probed) return probed;
  }
  throw missingPythonError(mods, mods.length > 0);
}

export function runPython(
  args: readonly string[],
  opts?: {
    readonly cwd?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly timeout?: number;
    readonly requireModules?: readonly string[];
  },
): SpawnSyncReturns<string> {
  const spec = resolvePythonExec({ requireModules: opts?.requireModules });
  return spawnSync(spec.cmd, [...spec.prefix, ...args], {
    encoding: 'utf8',
    cwd: opts?.cwd,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', ...(opts?.env ?? {}) },
    timeout: opts?.timeout,
  });
}
