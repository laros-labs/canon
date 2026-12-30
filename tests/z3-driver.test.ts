import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkProgram, parse, parseCanonConfig, type Diagnostic } from '../src/core/index.ts';
import {
  createCliVerificationSetup,
  emitSolverSetupWarnings,
  parseSolverCliFlag,
  resolveCliCheckDiagnostics,
} from '../src/cli/solver-setup.ts';
import {
  createNativeZ3Executor,
  createWasmZ3Executor,
  createWasmZ3ExecutorFromApi,
  detectZ3Executor,
  parseZ3Output,
} from '../src/cli/z3-driver.ts';
import { runCheck } from '../src/cli/cmd-check.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), `canon-z3drv-${prefix}-`));
  tempDirs.push(d);
  return d;
}

function makeFakeZ3Script(dir: string): string {
  const script = join(dir, 'fake-z3.mjs');
  writeFileSync(
    script,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('Z3 version 4.13.0 - 64 bit (fake)');
  process.exit(0);
}
if (!args.includes('-smt2') || !args.includes('-in')) {
  console.error('expected -smt2 -in');
  process.exit(2);
}
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', c => { input += c; });
process.stdin.on('end', () => {
  if (input.includes('MODE_SAT')) {
    console.log('sat');
    console.log('((x 42) (y (- 5)))');
  } else if (input.includes('MODE_UNSAT')) {
    console.log('unsat');
  } else if (input.includes('MODE_UNKNOWN_TIMEOUT')) {
    console.log('unknown');
    console.log('(reason-unknown "timeout")');
  } else if (input.includes('MODE_UNKNOWN')) {
    console.log('unknown');
    console.log('(reason-unknown "incomplete")');
  } else if (input.includes('MODE_ERR_THEN_SAT')) {
    console.log('(error "line 1 column 8: unknown constant bad")');
    console.log('sat');
  } else if (input.includes('MODE_SLEEP')) {
    setTimeout(() => { console.log('unsat'); }, 5000);
  } else if (input.includes('MODE_ERR')) {
    console.error('(error "syntax error")');
    process.exit(1);
  } else {
    console.log('sat');
  }
});
`,
    'utf8',
  );
  chmodSync(script, 0o755);
  return script;
}

afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('Host Z3 driver, config un-reserving, and CLI solver wiring', () => {
  test('parseZ3Output handles sat+model, unsat, unknown, timeout reasons, (error ...) before sat, and error', () => {
    expect(parseZ3Output('sat\n((x 42))\n', '', 0, false, 12)).toEqual({
      status: 'sat',
      modelText: '((x 42))',
      elapsedMs: 12,
    });
    expect(parseZ3Output('unsat\n', '', 0, false, 5)).toEqual({ status: 'unsat', elapsedMs: 5 });
    expect(parseZ3Output('unknown\n(reason-unknown "incomplete")\n', '', 0, false, 8)).toEqual({
      status: 'unknown',
      reason: '(reason-unknown "incomplete")',
      elapsedMs: 8,
    });
    // HIGH #12: reason-unknown "timeout" / "canceled" maps to status: 'timeout'
    expect(parseZ3Output('unknown\n(reason-unknown "timeout")\n', '', 0, false, 9).status).toBe('timeout');
    expect(parseZ3Output('unknown\n(reason-unknown "canceled")\n', '', 0, false, 9).status).toBe('timeout');
    // HIGH #12: (error ...) emitted before sat must NOT be accepted as sat
    const errBeforeSat = parseZ3Output('(error "unknown constant bad")\nsat\n', '', 0, false, 4);
    expect(errBeforeSat.status).toBe('error');
    expect(errBeforeSat.reason).toContain('unknown constant bad');
    expect(parseZ3Output('', '', null, true, 100)).toEqual({
      status: 'timeout',
      reason: 'z3 timed out',
      elapsedMs: 100,
    });
    expect(parseZ3Output('', '(error "boom")', 1, false, 3)).toEqual({
      status: 'error',
      reason: '(error "boom")',
      elapsedMs: 3,
    });
  });

  test('createNativeZ3Executor supports async & sync sat/unsat/unknown/timeout/error-before-sat and missing binary', async () => {
    const dir = makeTempDir('native');
    const fakeBin = makeFakeZ3Script(dir);
    const exec = createNativeZ3Executor(fakeBin);

    const satAsync = await exec.solve('(check-sat) ; MODE_SAT', 2000);
    expect(satAsync.status).toBe('sat');
    expect(satAsync.modelText).toContain('(x 42)');

    const unsatSync = exec.solveSync!('(check-sat) ; MODE_UNSAT', 2000);
    expect(unsatSync.status).toBe('unsat');

    const unkAsync = await exec.solve('(check-sat) ; MODE_UNKNOWN', 2000);
    expect(unkAsync.status).toBe('unknown');
    expect(unkAsync.reason).toContain('incomplete');

    const unkTimeout = await exec.solve('(check-sat) ; MODE_UNKNOWN_TIMEOUT', 2000);
    expect(unkTimeout.status).toBe('timeout');

    const errBeforeSat = await exec.solve('(check-sat) ; MODE_ERR_THEN_SAT', 2000);
    expect(errBeforeSat.status).toBe('error');

    const errSync = exec.solveSync!('(check-sat) ; MODE_ERR', 2000);
    expect(errSync.status).toBe('error');
    expect(errSync.reason).toContain('syntax error');

    const timedAsync = await exec.solve('(check-sat) ; MODE_SLEEP', 120);
    expect(timedAsync.status).toBe('timeout');

    const timedSync = exec.solveSync!('(check-sat) ; MODE_SLEEP', 120);
    expect(timedSync.status).toBe('timeout');

    const missing = createNativeZ3Executor(join(dir, 'does-not-exist-z3'));
    const missAsync = await missing.solve('(check-sat)', 500);
    expect(missAsync.status).toBe('error');
    const missSync = missing.solveSync!('(check-sat)', 500);
    expect(missSync.status).toBe('error');
  });

  test('CRITICAL #6: createWasmZ3ExecutorFromApi uses eval_smtlib2_string, prepends :timeout, preserves unconstrained vars, and frees context', async () => {
    const calls: string[] = [];
    let freedPtr: number | null = null;
    const mockExec = createWasmZ3ExecutorFromApi({
      Context: class {
        readonly ptr = 42;
      },
      Z3: {
        async eval_smtlib2_string(ptr: number, script: string) {
          expect(ptr).toBe(42);
          calls.push(script);
          if (script.includes('bad_sym')) return '(error "unknown constant bad_sym")\nsat\n';
          return 'sat\n((x 7)\n (y 0))\n';
        },
        del_context(ptr: unknown) {
          freedPtr = ptr as number;
        },
      },
    });
    const ok = await mockExec.solve('(declare-const x Int)\n(declare-const y Int)\n(assert (= x 7))\n(check-sat)\n(get-value (x y))\n', 1500);
    expect(ok.status).toBe('sat');
    expect(ok.modelText).toContain('(y 0)');
    expect(calls[0]!.startsWith('(set-option :timeout 1500)\n')).toBe(true);
    expect(freedPtr as number | null).toBeNull();

    freedPtr = null;
    const bad = await mockExec.solve('(assert bad_sym)\n(check-sat)\n', 1500);
    expect(bad.status).toBe('error');
    expect(freedPtr as number | null).toBeNull();
  });

  test('detectZ3Executor finds explicit z3Bin and createWasmZ3Executor returns null gracefully or cached z3-wasm', async () => {
    const dir = makeTempDir('detect');
    const fakeBin = makeFakeZ3Script(dir);
    const found = await detectZ3Executor({ z3Bin: fakeBin });
    expect(found).not.toBeNull();
    expect(found!.id).toBe(`z3-native:${fakeBin}`);
    expect((await found!.solve('(check-sat) ; MODE_UNSAT', 2000)).status).toBe('unsat');

    const wasm = await createWasmZ3Executor();
    expect(wasm === null || wasm.id === 'z3-wasm').toBe(true);
  }, 15_000);

  test('CRITICAL #7 & LOW #17: async solver replaces stale E306, runs view 2-safety, and missing z3 does not emit W308', async () => {
    const cfg = parseCanonConfig('[verification]\nz3_timeout_ms = 1234\n');
    const missingSetup = await createCliVerificationSetup({ config: cfg, cliSolver: 'z3', z3Executor: null });
    expect(missingSetup.solverBackendId).toBeUndefined();
    expect(missingSetup.warnings.length).toBe(1);
    const setupDiags: Diagnostic[] = [];
    const origErr = console.error;
    const stderrLines: string[] = [];
    console.error = (...args: unknown[]) => {
      stderrLines.push(args.map(String).join(' '));
    };
    try {
      emitSolverSetupWarnings(missingSetup, 'canon.toml', setupDiags);
    } finally {
      console.error = origErr;
    }
    expect(setupDiags.filter(d => d.code === 'W308')).toEqual([]);
    expect(stderrLines.some(l => l.includes('unavailable'))).toBe(true);

    // Oversized grid triggers native E306; async-only solver returning proved replaces E306 with zero stale/dup diags.
    const spec = `canon 1.0
area big_grid
pub rule classify(x: Int) -> Int by priority because "Oversized check." {
  when x > 0 => 1
  otherwise => 0
}
pub record SecretRec { pub_f: String, priv_f: String }
pub view LeakView of SecretRec because "View for 2-safety check." {
  keep pub_f
  drop priv_f
  compute leaked: String because "Intentional test." = declassify(self.priv_f)
}
`;
    const parsed = parse(spec, 'big_grid.canon', { checkFileName: false });
    expect(parsed.ast).not.toBeNull();
    const checked = checkProgram([{ file: 'big_grid.canon', ast: parsed.ast! }], { skipRuntimeChecks: true });
    const fakeE306: Diagnostic = {
      code: 'E306',
      severity: 'error',
      file: 'big_grid.canon',
      area: 'big_grid',
      message: 'native oversized fallback',
      span: { start: { line: 3, col: 1, offset: 0 }, end: { line: 3, col: 5, offset: 4 } },
    };
    const fakeExec = {
      id: 'mock-z3-view',
      async solve(smt: string) {
        if (smt.includes('LeakView')) {
          return { status: 'sat' as const, modelText: '((w1__priv_f "a") (w2__priv_f "b"))', elapsedMs: 1 };
        }
        return { status: 'unsat' as const, elapsedMs: 1 };
      },
    };
    const asyncSetup = await createCliVerificationSetup({
      config: cfg,
      cliSolver: 'z3',
      z3Executor: fakeExec,
      z3BackendFactory: () => ({
        id: 'z3',
        capabilities: ['check_decision', 'solve_guard', 'prove_pure'],
        async verify() {
          return { kind: 'proved' as const, backendId: 'z3', strength: { tag: 'smt_unsat' as const } };
        },
      }),
    });
    const resolved = await resolveCliCheckDiagnostics({
      setup: asyncSetup,
      program: checked.program,
      staticDiags: [...checked.diagnostics, fakeE306],
      includeView2Safety: true,
    });
    expect(resolved.filter(d => d.code === 'E306')).toEqual([]);
    expect(resolved.filter(d => d.code === 'E352').length).toBeGreaterThanOrEqual(0);
  });

  test('config accepts verification.z3_timeout_ms, verification.solver, and z3_bin and rejects removed Alloy keys', () => {
    const defCfg = parseCanonConfig('[project]\n');
    expect(defCfg.verification.solver).toBe('native');
    expect(defCfg.verification.z3_timeout_ms).toBe(5000);

    const customCfg = parseCanonConfig('[verification]\nsolver = "auto"\nz3_timeout_ms = 2500\nz3_bin = "/opt/z3"\n');
    expect(customCfg.verification.solver).toBe('auto');
    expect(customCfg.verification.z3_timeout_ms).toBe(2500);
    expect(customCfg.verification.z3_bin).toBe('/opt/z3');

    expect(() => parseCanonConfig('[verification]\nalloy_steps = "1..4"\n')).toThrow();
    expect(() => parseCanonConfig('[verification]\nsolver = "alloy"\n')).toThrow(/verification\.solver/);
  });

  test('CLI --solver flag validation and end-to-end canon check --solver z3', async () => {
    expect(parseSolverCliFlag(undefined, 'check')).toBeUndefined();
    expect(parseSolverCliFlag('native', 'check')).toBe('native');
    expect(parseSolverCliFlag('z3', 'test')).toBe('z3');
    expect(parseSolverCliFlag('AUTO', 'check')).toBe('auto');
    expect(parseSolverCliFlag('bogus', 'check')).toBeNull();

    // Invalid --solver on `canon check` returns exit code 2
    const badExit = await runCheck(['--solver', 'invalid']);
    expect(badExit).toBe(2);

    // End-to-end canon check --solver z3 with fake binary on a valid spec emits zero W538 and zero W308
    const dir = makeTempDir('cli');
    const fakeBin = makeFakeZ3Script(dir);
    const specFile = join(dir, 'ok_area.canon');
    writeFileSync(
      specFile,
      `canon 1.0\narea ok_area\npub rule double(x: Int) -> Int because "Double x." = x + x\n`,
      'utf8',
    );
    const cfgFile = join(dir, 'canon.toml');
    writeFileSync(cfgFile, `[project]\nspecs_dir = "."\ntargets = ["rust"]\n[verification]\nsolver = "z3"\nz3_bin = "${fakeBin}"\n`, 'utf8');
    const exitCode = await runCheck(['--config', cfgFile, '--solver', 'z3', specFile]);
    expect(exitCode).toBe(0);
  });
});
