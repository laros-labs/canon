/**
 * Rust toolchain discovery, standalone `rustc --edition 2024` compilation/execution,
 * and persistent offline Cargo harness runner sharing `.canon/cache/rust-target`.
 *
 * Uses only Node-compatible APIs (`node:child_process`, `node:crypto`, `node:fs`, `node:path`).
 * Zero `Bun.*` globals.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export interface RustToolchainConfig {
  readonly cargo_bin?: string;
  readonly rustc_bin?: string;
  readonly edition?: string;
}

export interface RustToolchainBins {
  readonly rustc: string;
  readonly cargo: string;
}

export interface RustExecFile {
  /** Path relative to the compilation root (e.g. `main.rs`, `src/lib.rs`, `foo.canon.rs`). */
  readonly path: string;
  readonly content: string;
}

export interface RustRunResult {
  readonly ok: boolean;
  readonly phase: 'toolchain' | 'compile' | 'run';
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly binaryPath?: string;
  readonly cacheHit: boolean;
  readonly json?: unknown;
  readonly error?: string;
}

export interface StandaloneRustParams {
  readonly files: readonly RustExecFile[];
  /** Entry source file relative path (default: `main.rs`). */
  readonly entry?: string;
  readonly cacheDir?: string;
  readonly extraRustcArgs?: readonly string[];
  readonly runArgs?: readonly string[];
  readonly stdin?: string;
  readonly timeoutMs?: number;
  readonly toolchain?: RustToolchainConfig;
  readonly parseJson?: boolean;
  readonly env?: Readonly<Record<string, string>>;
}

export interface CargoHarnessParams {
  readonly crateName: string;
  readonly files: readonly RustExecFile[];
  readonly cargoToml: string;
  readonly harnessDir?: string;
  readonly targetDir?: string;
  readonly subcommand?: 'test' | 'run' | 'check' | 'build';
  readonly cargoArgs?: readonly string[];
  readonly binArgs?: readonly string[];
  readonly stdin?: string;
  readonly timeoutMs?: number;
  readonly toolchain?: RustToolchainConfig;
  readonly parseJson?: boolean;
  readonly env?: Readonly<Record<string, string>>;
  /** When true, strictly passes `--offline` (default: true). */
  readonly offline?: boolean;
}

export const DEFAULT_RUST_CACHE_DIR = '.canon/cache/rust-target';
export const DEFAULT_RUST_TIMEOUT_MS = 30_000;

function resolveSiblingBinary(cargoBin: string, sibling: string): string {
  const normalized = cargoBin.replace(/\\/g, '/');
  const slashIdx = normalized.lastIndexOf('/');
  if (slashIdx < 0) return sibling;
  const candidate = join(cargoBin.slice(0, slashIdx), process.platform === 'win32' ? `${sibling}.exe` : sibling);
  return existsSync(candidate) ? candidate : sibling;
}

/** Resolves `rustc` and `cargo` binaries from `[targets.rust]` config or `PATH`. */
export function resolveRustToolchain(config?: RustToolchainConfig): RustToolchainBins {
  const cargo = config?.cargo_bin?.trim() || 'cargo';
  const rustc = config?.rustc_bin?.trim() || (config?.cargo_bin ? resolveSiblingBinary(cargo, 'rustc') : 'rustc');
  return { rustc, cargo };
}

/** Rejects any edition other than `2024` (Canon Rust target is Edition 2024 ONLY). */
export function assertRustEdition2024(edition?: string): void {
  if (edition === undefined || edition === '2024') return;
  throw new Error(`Unsupported Rust edition '${edition}': Canon Rust target supports Edition 2024 only.`);
}

function hashInputs(tag: string, files: readonly RustExecFile[], extra: readonly string[]): string {
  const h = createHash('sha256');
  h.update(tag);
  h.update('\0');
  for (const arg of extra) {
    h.update(arg);
    h.update('\0');
  }
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const f of sorted) {
    h.update(f.path);
    h.update('\0');
    h.update(f.content);
    h.update('\0');
  }
  return h.digest('hex').slice(0, 20);
}

function writeIfChanged(filePath: string, content: string): boolean {
  if (existsSync(filePath)) {
    const prev = readFileSync(filePath, 'utf8');
    if (prev === content) return false;
  }
  mkdirSync(join(filePath, '..'), { recursive: true });
  writeFileSync(filePath, content, 'utf8');
  return true;
}

function tryParseJson(stdout: string): { ok: boolean; value?: unknown } {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    const lines = trimmed.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]!.trim();
      if (line.startsWith('{') || line.startsWith('[')) {
        try {
          return { ok: true, value: JSON.parse(line) };
        } catch {
          // continue searching backwards
        }
      }
    }
    return { ok: false };
  }
}

function ensureSafeRelativePath(rel: string): string {
  const clean = rel.replace(/\\/g, '/').replace(/^\/+/, '');
  if (clean.split('/').includes('..') || clean.length === 0) {
    throw new Error(`Invalid relative Rust source path: '${rel}'`);
  }
  return clean;
}

/**
 * Compiles standalone Edition 2024 Rust sources with `rustc --edition 2024 -D warnings`
 * into a content-hashed binary under `.canon/cache/rust-target/standalone/` and executes it.
 */
export function compileAndRunRustStandalone(params: StandaloneRustParams): RustRunResult {
  try {
    assertRustEdition2024(params.toolchain?.edition);
  } catch (err) {
    return {
      ok: false,
      phase: 'toolchain',
      exitCode: null,
      timedOut: false,
      stdout: '',
      stderr: '',
      cacheHit: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const bins = resolveRustToolchain(params.toolchain);
  const entry = ensureSafeRelativePath(params.entry ?? 'main.rs');
  const cacheRoot = resolve(params.cacheDir ?? DEFAULT_RUST_CACHE_DIR);
  const standaloneRoot = join(cacheRoot, 'standalone');
  const extraArgs = params.extraRustcArgs ?? [];
  const timeoutMs = params.timeoutMs ?? DEFAULT_RUST_TIMEOUT_MS;
  const key = hashInputs('rustc-2024-standalone', params.files, [entry, ...extraArgs]);
  const workDir = join(standaloneRoot, key);
  const binName = process.platform === 'win32' ? 'app.exe' : 'app';
  const binaryPath = join(workDir, binName);
  const srcDir = join(workDir, 'src');

  mkdirSync(srcDir, { recursive: true });
  let dirty = false;
  for (const f of params.files) {
    const safeRel = ensureSafeRelativePath(f.path);
    if (writeIfChanged(join(srcDir, safeRel), f.content)) dirty = true;
  }

  let cacheHit = existsSync(binaryPath) && !dirty;
  if (!cacheHit) {
    const rustcArgs = ['--edition', '2024', '-D', 'warnings', ...extraArgs, join(srcDir, entry), '-o', binaryPath];
    const compile = spawnSync(bins.rustc, rustcArgs, {
      encoding: 'utf8',
      timeout: timeoutMs,
      env: { ...process.env, ...params.env },
    });
    const timedOut = (compile.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT';
    if (compile.error && !timedOut) {
      return {
        ok: false,
        phase: 'toolchain',
        exitCode: null,
        timedOut: false,
        stdout: compile.stdout ?? '',
        stderr: compile.stderr ?? '',
        cacheHit: false,
        error: `Failed to spawn rustc ('${bins.rustc}'): ${compile.error.message}`,
      };
    }
    if (timedOut || compile.status !== 0) {
      return {
        ok: false,
        phase: 'compile',
        exitCode: compile.status,
        timedOut,
        stdout: compile.stdout ?? '',
        stderr: compile.stderr ?? '',
        cacheHit: false,
        error: timedOut
          ? `rustc timed out after ${timeoutMs}ms`
          : `rustc exited with code ${compile.status ?? 'null'}`,
      };
    }
    cacheHit = false;
  }

  const run = spawnSync(binaryPath, params.runArgs ?? [], {
    encoding: 'utf8',
    input: params.stdin,
    timeout: timeoutMs,
    env: { ...process.env, ...params.env },
  });
  const timedOut = (run.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT';
  if (run.error && !timedOut) {
    return {
      ok: false,
      phase: 'run',
      exitCode: null,
      timedOut: false,
      stdout: run.stdout ?? '',
      stderr: run.stderr ?? '',
      binaryPath,
      cacheHit,
      error: `Failed to execute '${binaryPath}': ${run.error.message}`,
    };
  }
  const stdout = run.stdout ?? '';
  const stderr = run.stderr ?? '';
  const parsed = params.parseJson ? tryParseJson(stdout) : { ok: false };
  const ok = !timedOut && run.status === 0;
  return {
    ok,
    phase: 'run',
    exitCode: run.status,
    timedOut,
    stdout,
    stderr,
    binaryPath,
    cacheHit,
    ...(parsed.ok ? { json: parsed.value } : {}),
    ...(!ok
      ? {
          error: timedOut
            ? `Rust binary timed out after ${timeoutMs}ms`
            : `Rust binary exited with code ${run.status ?? 'null'}`,
        }
      : {}),
  };
}

/**
 * Maintains a persistent Cargo harness directory sharing `CARGO_TARGET_DIR=.canon/cache/rust-target`
 * and runs Cargo with `--offline` first so crate-bound `serde` / `canon test` runs stay fast and offline.
 */
export function compileAndRunCargoHarness(params: CargoHarnessParams): RustRunResult {
  try {
    assertRustEdition2024(params.toolchain?.edition);
  } catch (err) {
    return {
      ok: false,
      phase: 'toolchain',
      exitCode: null,
      timedOut: false,
      stdout: '',
      stderr: '',
      cacheHit: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const bins = resolveRustToolchain(params.toolchain);
  const targetDir = resolve(params.targetDir ?? DEFAULT_RUST_CACHE_DIR);
  const harnessDir = resolve(params.harnessDir ?? join(targetDir, 'harness', params.crateName));
  const subcommand = params.subcommand ?? 'run';
  const offline = params.offline ?? true;
  const timeoutMs = params.timeoutMs ?? DEFAULT_RUST_TIMEOUT_MS;

  mkdirSync(harnessDir, { recursive: true });
  mkdirSync(targetDir, { recursive: true });

  const prevStampPath = join(harnessDir, '.canon-files.json');
  const wantedPaths = new Set<string>(['Cargo.toml', ...params.files.map(f => ensureSafeRelativePath(f.path))]);
  if (existsSync(prevStampPath)) {
    try {
      const prevPaths = JSON.parse(readFileSync(prevStampPath, 'utf8')) as string[];
      for (const old of prevPaths) {
        if (!wantedPaths.has(old) && existsSync(join(harnessDir, old))) {
          rmSync(join(harnessDir, old), { force: true });
        }
      }
    } catch {
      // ignore corrupted stamp
    }
  }

  let dirty = writeIfChanged(join(harnessDir, 'Cargo.toml'), params.cargoToml);
  for (const f of params.files) {
    const safeRel = ensureSafeRelativePath(f.path);
    if (writeIfChanged(join(harnessDir, safeRel), f.content)) dirty = true;
  }
  writeIfChanged(prevStampPath, JSON.stringify([...wantedPaths].sort()));

  const cargoArgs: string[] = [subcommand];
  if (offline) cargoArgs.push('--offline');
  if (params.cargoArgs) cargoArgs.push(...params.cargoArgs);
  if (params.binArgs && params.binArgs.length > 0) {
    cargoArgs.push('--', ...params.binArgs);
  }

  const res = spawnSync(bins.cargo, cargoArgs, {
    cwd: harnessDir,
    encoding: 'utf8',
    input: params.stdin,
    timeout: timeoutMs,
    env: {
      ...process.env,
      ...params.env,
      CARGO_TARGET_DIR: targetDir,
    },
  });
  const timedOut = (res.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT';
  if (res.error && !timedOut) {
    return {
      ok: false,
      phase: 'toolchain',
      exitCode: null,
      timedOut: false,
      stdout: res.stdout ?? '',
      stderr: res.stderr ?? '',
      cacheHit: !dirty,
      error: `Failed to spawn cargo ('${bins.cargo}'): ${res.error.message}`,
    };
  }
  const stdout = res.stdout ?? '';
  const stderr = res.stderr ?? '';
  const parsed = params.parseJson ? tryParseJson(stdout) : { ok: false };
  const ok = !timedOut && res.status === 0;
  const offlineMiss =
    !ok && offline && (stderr.includes('no matching package named') || stderr.includes('failed to download') || stderr.includes('--offline'));
  return {
    ok,
    phase: subcommand === 'check' || subcommand === 'build' ? 'compile' : 'run',
    exitCode: res.status,
    timedOut,
    stdout,
    stderr,
    cacheHit: !dirty,
    ...(parsed.ok ? { json: parsed.value } : {}),
    ...(!ok
      ? {
          error: timedOut
            ? `cargo ${subcommand} timed out after ${timeoutMs}ms`
            : offlineMiss
              ? `cargo ${subcommand} --offline failed due to missing cached crates: ${stderr.trim().slice(0, 240)}`
              : `cargo ${subcommand} exited with code ${res.status ?? 'null'}`,
        }
      : {}),
  };
}
