import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { checkProgram, parse, type CheckedFileInput } from '../../src/core/index.ts';

const DIR_CANDIDATE = resolve(import.meta.dirname, '..', '..');
export const ROOT = existsSync(join(DIR_CANDIDATE, 'canon.toml')) ? DIR_CANDIDATE : process.cwd();

function isCompiledBinaryHost(): boolean {
  return (
    import.meta.url.startsWith('file:///$bunfs/') ||
    import.meta.url.includes('/$bunfs/') ||
    (typeof process.argv[1] === 'string' && process.argv[1].startsWith('/$bunfs/'))
  );
}

export function resolveCliBin(): { readonly cmd: string; readonly entry: string | null } {
  if (isCompiledBinaryHost()) return { cmd: process.execPath, entry: null };
  const distBin = join(ROOT, 'dist', 'cli', 'bin.js');
  if (existsSync(distBin)) return { cmd: process.execPath, entry: distBin };
  return { cmd: 'bun', entry: join(ROOT, 'src', 'cli', 'bin.ts') };
}

export function resolvePythonExec(): string {
  const envPy = process.env.CANON_PYTHON;
  if (envPy !== undefined && envPy.length > 0 && existsSync(envPy)) return envPy;
  const venvPy = '/tmp/canon-py-venv/bin/python3';
  if (existsSync(venvPy)) return venvPy;
  return 'python3';
}

export function withTempWorkspace<T>(
  prefix: string,
  files: Readonly<Record<string, string>>,
  fn: (dir: string) => T,
  linkNodeModules = false,
): T {
  const dir = mkdtempSync(join(tmpdir(), `canon-df-${prefix}-`));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const abs = join(dir, rel);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content, 'utf8');
    }
    if (linkNodeModules && existsSync(join(ROOT, 'node_modules'))) {
      symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'), 'dir');
    }
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function runGitSync(cwd: string, args: readonly string[]): SpawnSyncReturns<string> {
  return spawnSync('git', args, { cwd, encoding: 'utf8' });
}

export function initGitRepo(cwd: string): void {
  for (const args of [
    ['init', '-b', 'main'],
    ['config', 'user.email', 'test@laros.systems'],
    ['config', 'user.name', 'Test'],
    ['add', '.'],
    ['commit', '-m', 'init'],
  ]) {
    const r = runGitSync(cwd, args);
    if (r.status !== 0) {
      throw new Error(`git ${args.join(' ')} failed (${r.status}): ${r.stderr}`);
    }
  }
}

export function runCanonCli(
  args: readonly string[],
  opts?: { readonly cwd?: string; readonly stdin?: string; readonly env?: Readonly<Record<string, string | undefined>> },
): SpawnSyncReturns<string> {
  const { cmd, entry } = resolveCliBin();
  const argv = entry === null ? [...args] : [entry, ...args];
  return spawnSync(cmd, argv, {
    cwd: opts?.cwd ?? ROOT,
    input: opts?.stdin,
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1', ...(opts?.env ?? {}) },
  });
}

export function checkSpecSources(
  files: readonly { readonly path: string; readonly content: string }[],
  options?: { readonly draft?: boolean; readonly strictImportsOnly?: boolean },
) {
  const inputs: CheckedFileInput[] = files.map((f) => {
    const p = parse(f.content, f.path, { checkFileName: false });
    if (p.ast === null) {
      throw new Error(`Parse failed for ${f.path}: ${p.diagnostics.map((d) => d.message).join('; ')}`);
    }
    return { file: f.path, ast: p.ast };
  });
  return checkProgram(inputs, options);
}

export function createMemoProbe<K extends string, R>(compute: (key: K) => R): (key: K) => R {
  const cache = new Map<K, R>();
  return (key: K): R => {
    if (cache.has(key)) return cache.get(key)!;
    const val = compute(key);
    cache.set(key, val);
    return val;
  };
}

export function runStrictTscCheck(filePaths: readonly string[], cwd = ROOT): string {
  const tscBin = join(ROOT, 'node_modules', '.bin', 'tsc');
  const res = spawnSync(
    tscBin,
    [
      '--noEmit',
      '--strict',
      '--noUnusedLocals',
      '--noPropertyAccessFromIndexSignature',
      '--target',
      'ES2023',
      '--module',
      'Preserve',
      '--moduleResolution',
      'Bundler',
      '--skipLibCheck',
      ...filePaths,
    ],
    { cwd, encoding: 'utf8', timeout: 30_000 },
  );
  return res.status === 0 ? '' : `${res.stdout}${res.stderr}`;
}

export function runAsyncProbe<T>(dir: string, scriptBody: string): T {
  const scriptPath = join(dir, '__probe.mts');
  writeFileSync(scriptPath, scriptBody, 'utf8');
  const runtimeCmd = isCompiledBinaryHost() ? 'bun' : process.execPath;
  const res = spawnSync(runtimeCmd, [scriptPath], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 45_000,
  });
  if (res.status !== 0) {
    throw new Error(`Probe failed (${res.status}):\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
  }
  return JSON.parse(res.stdout.trim()) as T;
}
