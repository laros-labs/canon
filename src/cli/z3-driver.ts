/**
 * Host Z3 SMT-LIB2 driver (Node 24+ and Bun portable — zero `Bun.*` globals).
 *
 * Supports native `z3 -smt2 -in` subprocess execution (both async and sync with
 * strict wall-clock timeouts) and cached dynamic `z3-solver` WASM fallback via
 * `Z3.eval_smtlib2_string` (full `(check-sat)` + `(get-value ...)` completion).
 */

import { spawn, spawnSync } from 'node:child_process';
import type { SmtRawResult, SmtSolverExecutor } from '../core/smt/types.ts';

export type { SmtRawResult, SmtSolverExecutor };

const TIMEOUT_REASON_RE = /timeout|cancel(?:ed|led)/i;

/** Parses Z3 `-smt2 -in` / `eval_smtlib2_string` stdout/stderr into a typed `SmtRawResult`. */
export function parseZ3Output(
  stdout: string,
  stderr: string,
  exitCode: number | null,
  timedOut: boolean,
  elapsedMs: number,
): SmtRawResult {
  if (timedOut) {
    return { status: 'timeout', reason: 'z3 timed out', elapsedMs };
  }
  const lines = stdout
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l.length > 0);
  const firstIdx = lines.findIndex(l => l === 'sat' || l === 'unsat' || l === 'unknown');
  // Reject any `(error ...)` diagnostic emitted before `sat`/`unsat`/`unknown`
  // (trailing `(error "model is not available")` after `unsat`/`unknown` is expected
  // when `(get-value ...)` unconditionally follows `(check-sat)`).
  const preStatusLines = firstIdx !== -1 ? lines.slice(0, firstIdx) : lines;
  const errorLines = preStatusLines.filter(l => l.startsWith('(error'));
  if (errorLines.length > 0) {
    return { status: 'error', reason: errorLines.join('\n'), elapsedMs };
  }
  if (firstIdx !== -1) {
    const status = lines[firstIdx] as 'sat' | 'unsat' | 'unknown';
    const rest = lines.slice(firstIdx + 1).join('\n').trim();
    if (status === 'sat') {
      return {
        status: 'sat',
        ...(rest.length > 0 ? { modelText: rest } : {}),
        elapsedMs,
      };
    }
    if (status === 'unsat') {
      return { status: 'unsat', elapsedMs };
    }
    const reason = rest.length > 0 ? rest : stderr.trim().length > 0 ? stderr.trim() : undefined;
    if (reason !== undefined && TIMEOUT_REASON_RE.test(reason)) {
      return { status: 'timeout', reason, elapsedMs };
    }
    return {
      status: 'unknown',
      ...(reason !== undefined ? { reason } : {}),
      elapsedMs,
    };
  }
  const errText = stderr.trim() || stdout.trim() || `z3 exited with code ${exitCode ?? 'null'}`;
  if (TIMEOUT_REASON_RE.test(errText)) {
    return { status: 'timeout', reason: errText, elapsedMs };
  }
  return { status: 'error', reason: errText, elapsedMs };
}

function clampTimeoutMs(timeoutMs: number): number {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return 5000;
  return Math.max(1, Math.trunc(timeoutMs));
}

/** Creates an `SmtSolverExecutor` backed by a native `z3 -smt2 -in` binary. */
export function createNativeZ3Executor(binPath = 'z3'): SmtSolverExecutor {
  const id = `z3-native:${binPath}`;
  return {
    id,
    solve(smtLib2: string, timeoutMs: number): Promise<SmtRawResult> {
      const budget = clampTimeoutMs(timeoutMs);
      const started = Date.now();
      return new Promise<SmtRawResult>(resolve => {
        let settled = false;
        let timedOut = false;
        let stdout = '';
        let stderr = '';
        const finish = (res: SmtRawResult): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(res);
        };
        let child;
        try {
          child = spawn(binPath, ['-smt2', '-in'], { stdio: ['pipe', 'pipe', 'pipe'] });
        } catch (err) {
          finish({
            status: 'error',
            reason: err instanceof Error ? err.message : String(err),
            elapsedMs: Date.now() - started,
          });
          return;
        }
        const timer = setTimeout(() => {
          timedOut = true;
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore already-exited child
          }
        }, budget);
        child.stdout?.setEncoding('utf8');
        child.stderr?.setEncoding('utf8');
        child.stdout?.on('data', chunk => {
          stdout += String(chunk);
        });
        child.stderr?.on('data', chunk => {
          stderr += String(chunk);
        });
        child.on('error', err => {
          finish({
            status: 'error',
            reason: err.message,
            elapsedMs: Date.now() - started,
          });
        });
        child.on('close', code => {
          finish(parseZ3Output(stdout, stderr, code, timedOut, Date.now() - started));
        });
        try {
          child.stdin?.on('error', () => {
            // Ignore EPIPE when solver exits early on invalid input or timeout.
          });
          child.stdin?.end(smtLib2, 'utf8');
        } catch {
          // ignore write-after-close
        }
      });
    },
    solveSync(smtLib2: string, timeoutMs: number): SmtRawResult {
      const budget = clampTimeoutMs(timeoutMs);
      const started = Date.now();
      const res = spawnSync(binPath, ['-smt2', '-in'], {
        input: smtLib2,
        encoding: 'utf8',
        timeout: budget,
        killSignal: 'SIGKILL',
        maxBuffer: 16 * 1024 * 1024,
      });
      const elapsedMs = Date.now() - started;
      if (res.error) {
        const errCode = (res.error as NodeJS.ErrnoException).code;
        if (errCode === 'ETIMEDOUT') {
          return { status: 'timeout', reason: 'z3 timed out', elapsedMs };
        }
        return { status: 'error', reason: res.error.message, elapsedMs };
      }
      if (res.signal === 'SIGKILL' && res.status === null) {
        return { status: 'timeout', reason: 'z3 timed out', elapsedMs };
      }
      return parseZ3Output(res.stdout ?? '', res.stderr ?? '', res.status, false, elapsedMs);
    },
  };
}

interface Z3WasmContext {
  readonly ptr: number;
}

interface Z3WasmEmscripten {
  _malloc(n: number): number;
  _free(p: number): void;
  readonly HEAPU8: Uint8Array;
  async_call(fn: () => void): Promise<string>;
  _async_Z3_eval_smtlib2_string(ctx: unknown, ptr: number): void;
}

interface Z3WasmApi {
  readonly em?: Z3WasmEmscripten;
  readonly Context: new (name: string) => Z3WasmContext;
  readonly Z3: {
    mk_config?(): unknown;
    del_config?(cfg: unknown): void;
    mk_context?(cfg: unknown): unknown;
    eval_smtlib2_string(ctxPtr: number, script: string): Promise<string> | string;
    del_context?(ctxPtr: unknown): void;
  };
}

interface Z3SolverWasmModule {
  init(): Promise<Z3WasmApi>;
}

let cachedWasmApiPromise: Promise<Z3WasmApi> | null = null;
let wasmSolveQueue: Promise<unknown> = Promise.resolve();

function enqueueWasmSolve<T>(fn: () => Promise<T>): Promise<T> {
  const next = wasmSolveQueue.then(fn, fn);
  wasmSolveQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

async function loadWasmZ3Api(): Promise<Z3WasmApi | null> {
  if (cachedWasmApiPromise === null) {
    const pkgName = 'z3-solver';
    cachedWasmApiPromise = (async () => {
      const mod = (await import(pkgName)) as unknown as Z3SolverWasmModule;
      if (typeof mod?.init !== 'function') {
        throw new Error('z3-solver init() unavailable');
      }
      return mod.init();
    })();
  }
  try {
    return await cachedWasmApiPromise;
  } catch {
    cachedWasmApiPromise = null;
    return null;
  }
}

/** Builds an `SmtSolverExecutor` around an initialized `z3-solver` WASM API handle. */
export function createWasmZ3ExecutorFromApi(api: Z3WasmApi): SmtSolverExecutor {
  return {
    id: 'z3-wasm',
    solve(smtLib2: string, timeoutMs: number): Promise<SmtRawResult> {
      return enqueueWasmSolve(async (): Promise<SmtRawResult> => {
        const budget = clampTimeoutMs(timeoutMs);
        const started = Date.now();
        if (typeof api.Z3?.eval_smtlib2_string !== 'function') {
          return { status: 'error', reason: 'z3-solver Z3.eval_smtlib2_string unavailable', elapsedMs: Date.now() - started };
        }
        const scriptWithTimeout = `(set-option :timeout ${budget})\n${smtLib2}`;
        const em = api.em;
        if (
          em !== undefined &&
          typeof em._malloc === 'function' &&
          typeof em._free === 'function' &&
          typeof em.async_call === 'function' &&
          typeof em._async_Z3_eval_smtlib2_string === 'function' &&
          typeof api.Z3.mk_config === 'function' &&
          typeof api.Z3.del_config === 'function' &&
          typeof api.Z3.mk_context === 'function' &&
          typeof api.Z3.del_context === 'function'
        ) {
          // Heap-allocate UTF-8 bytes so z3-solver@5.5.0's async PThread does not read freed ccall stack memory.
          const cfg = api.Z3.mk_config();
          const rawCtx = api.Z3.mk_context(cfg);
          api.Z3.del_config(cfg);
          const bytes = new TextEncoder().encode(scriptWithTimeout);
          const ptr = em._malloc(bytes.length + 1);
          if (ptr === 0) {
            try {
              api.Z3.del_context(rawCtx);
            } catch {
              // ignore teardown errors
            }
            return { status: 'error', reason: 'z3-solver WASM _malloc returned null pointer', elapsedMs: Date.now() - started };
          }
          try {
            em.HEAPU8.set(bytes, ptr);
            em.HEAPU8[ptr + bytes.length] = 0;
            const out = await em.async_call(() => em._async_Z3_eval_smtlib2_string(rawCtx, ptr));
            return parseZ3Output(String(out ?? ''), '', 0, false, Date.now() - started);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (TIMEOUT_REASON_RE.test(msg)) {
              return { status: 'timeout', reason: msg, elapsedMs: Date.now() - started };
            }
            return { status: 'error', reason: msg, elapsedMs: Date.now() - started };
          } finally {
            em._free(ptr);
            try {
              api.Z3.del_context(rawCtx);
            } catch {
              // ignore teardown errors
            }
          }
        }
        try {
          const ctx = new api.Context('canon');
          const out = await api.Z3.eval_smtlib2_string(ctx.ptr, scriptWithTimeout);
          return parseZ3Output(String(out ?? ''), '', 0, false, Date.now() - started);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (TIMEOUT_REASON_RE.test(msg)) {
            return { status: 'timeout', reason: msg, elapsedMs: Date.now() - started };
          }
          return { status: 'error', reason: msg, elapsedMs: Date.now() - started };
        }
      });
    },
  };
}

/**
 * Attempts to load optional `z3-solver` WASM via a cached singleton `mod.init()` promise.
 * Returns `null` cleanly when `z3-solver` is not installed.
 */
export async function createWasmZ3Executor(): Promise<SmtSolverExecutor | null> {
  const api = await loadWasmZ3Api();
  if (api === null) return null;
  return createWasmZ3ExecutorFromApi(api);
}

function isExecutableBinary(binPath: string): boolean {
  try {
    const res = spawnSync(binPath, ['--version'], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'pipe'] });
    return !res.error && res.status === 0;
  } catch {
    return false;
  }
}

/**
 * Detects a usable Z3 executor: checks explicit `options.z3Bin`, `CANON_Z3_BIN`,
 * `z3` on `PATH`, then optional `z3-solver` WASM. Returns `null` if unavailable.
 */
export async function detectZ3Executor(options?: { readonly z3Bin?: string }): Promise<SmtSolverExecutor | null> {
  const candidates: string[] = [];
  if (options?.z3Bin !== undefined && options.z3Bin.trim().length > 0) candidates.push(options.z3Bin.trim());
  const envBin = process.env.CANON_Z3_BIN?.trim();
  if (envBin && envBin.length > 0) candidates.push(envBin);
  candidates.push('z3');
  const seen = new Set<string>();
  for (const bin of candidates) {
    if (seen.has(bin)) continue;
    seen.add(bin);
    if (isExecutableBinary(bin)) return createNativeZ3Executor(bin);
  }
  return createWasmZ3Executor();
}
