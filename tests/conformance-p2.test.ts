import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkProgram, emitProgram, EmitterRegistry, parse, parseCanonConfig, RESERVED_CANON_CONFIG_KEYS } from '../src/core/index.ts';
import { pythonOracleEmitter, RESERVED_PYTHON_TARGET_KEYS } from '../src/targets/python/index.ts';
import { RESERVED_TS_TARGET_KEYS, tsOracleEmitter } from '../src/targets/ts/index.ts';
import { gitRun, initGitRepo, makeWs, PY_BIN, ROOT, runCli } from './helpers/conformance.ts';

describe('Shared Conformance Suite — P2 CLI/Scale, Case Study, and Release Tarball', () => {
  test('#8 canon diff --strict propagates invalid base errors and survives specs_dir moves without phantom additions', () => {
    const dir = makeWs({
      'canon.toml': `[project]\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "typescript"\n`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true },
      }),
      'specs/billing.canon': `canon 1.0\narea billing\nrule fee(x: Int) -> Int because "Computes fee." = x +\n`,
    });
    initGitRepo(dir);
    writeFileSync(join(dir, 'specs/billing.canon'), `canon 1.0\narea billing\nrule fee(x: Int) -> Int because "Computes fee." = x + 1\n`);

    // Invalid base spec fails diff --strict exit 1 with [base HEAD]
    const strictFail = runCli(dir, ['diff', 'HEAD', '--strict', '--json']);
    expect(strictFail.status).toBe(1);
    const strictReport = JSON.parse(strictFail.stdout) as { diagnostics: { severity: string; message: string }[] };
    expect(strictReport.diagnostics.some(d => d.severity === 'error' && d.message.includes('[base HEAD]'))).toBe(true);

    // Commit valid baseline, then move specs_dir -> domain_specs with identical contents
    gitRun(dir, ['add', '.']);
    gitRun(dir, ['commit', '-m', 'valid base']);
    mkdirSync(join(dir, 'domain_specs'), { recursive: true });
    gitRun(dir, ['mv', 'specs/billing.canon', 'domain_specs/billing.canon']);
    writeFileSync(join(dir, 'canon.toml'), `[project]\nspecs_dir = "domain_specs"\ngen_dir = "gen"\ntarget = "typescript"\n`);

    const moveDiff = runCli(dir, ['diff', 'HEAD', '--strict', '--json']);
    expect(moveDiff.status).toBe(0);
    const moveJson = JSON.parse(moveDiff.stdout) as { changed_symbols: unknown[]; diagnostics: { severity: string }[] };
    expect(moveJson.changed_symbols).toEqual([]);
    expect(moveJson.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  }, 15000);

  test('#9 --area scopes syntax and type errors identically across dependency closure vs unfiltered runs', () => {
    const probeSpec = `canon 1.0\narea probe\nrule valid_val() -> Int because "Valid." = 1\n`;
    const badTypeSpec = `canon 1.0\narea other_type\nrule bad() -> Int because "Type mismatch." = true\n`;
    const badSyntaxSpec = `canon 1.0\narea other_syntax\nrule broken() -> Int because "Broken syntax." =\n`;
    const dir = makeWs({
      'canon.toml': `[project]\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "typescript"\n`,
      'specs/probe.canon': probeSpec,
      'specs/other_type.canon': badTypeSpec,
      'specs/other_syntax.canon': badSyntaxSpec,
    });

    const filteredOk = runCli(dir, ['test', '--area', 'probe', '--json']);
    expect(filteredOk.status).toBe(0);
    expect(JSON.parse(filteredOk.stdout)).toEqual([]);

    const unfiltered = runCli(dir, ['test', '--json']);
    expect(unfiltered.status).toBe(1);
    const unDiags = JSON.parse(unfiltered.stdout) as { code: string }[];
    expect(unDiags.some(d => d.code === 'E205')).toBe(true);
    expect(unDiags.some(d => d.code.startsWith('E1'))).toBe(true);

    // Syntax error inside probe's transitive 2-hop dependency (with `-- area` comment trap) MUST fail --area probe
    const depDir = makeWs({
      'canon.toml': `[project]\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "typescript"\n`,
      'specs/dep2.canon': `canon 1.0\n-- area trap\narea dep2\nrule inner_bad() -> Int because "Inner syntax error." =\n`,
      'specs/dep.canon': `canon 1.0\n-- area misleading\narea dep\nuse dep2::inner_bad\nrule broken() -> Int because "Syntax error." =\n`,
      'specs/probe.canon': `canon 1.0\narea probe\nuse dep::broken\nrule valid_val() -> Int because "Uses dep." = 1\n`,
      'specs/unrelated.canon': badSyntaxSpec,
    });
    const depFail = runCli(depDir, ['test', '--area', 'probe', '--json']);
    expect(depFail.status).toBe(1);
    const depDiags = JSON.parse(depFail.stdout) as { code: string; file: string }[];
    expect(depDiags.some(d => d.code.startsWith('E1') && d.file === 'specs/dep.canon')).toBe(true);
    expect(depDiags.some(d => d.code.startsWith('E1') && d.file === 'specs/dep2.canon')).toBe(true);
  }, 15000);

  test('#10 canon fmt replaces atomically, checks write permission, reports partial edits cleanly without stack traces', () => {
    const firstOrig = `canon 1.0\narea a\nrule   f() -> Int   because "First." = 1\n`;
    const secondOrig = `canon 1.0\narea b\nrule   g() -> Int   because "Second." = 2\n`;
    const dir = makeWs({
      'canon.toml': `[project]\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "typescript"\n`,
      'specs/a.canon': firstOrig,
      'specs/b.canon': secondOrig,
    });
    const bDisk = join(dir, 'specs/b.canon');
    chmodSync(bDisk, 0o444);
    try {
      const res = runCli(dir, ['fmt', 'specs/a.canon', 'specs/b.canon']);
      expect(res.status).toBe(2);
      expect(res.stderr).toContain('failed to write "specs/b.canon"');
      expect(res.stderr).toContain('1 file(s) already modified (specs/a.canon)');
      expect(res.stderr).not.toContain('\n    at ');
      expect(readdirSync(join(dir, 'specs')).some(f => f.includes('.tmp'))).toBe(false);
    } finally {
      chmodSync(bDisk, 0o644);
    }

    // Valid rewrite succeeds atomically
    const okRes = runCli(dir, ['fmt', 'specs/a.canon', 'specs/b.canon']);
    expect(okRes.status).toBe(0);
    expect(runCli(dir, ['fmt', '--check', 'specs/a.canon', 'specs/b.canon']).status).toBe(0);
  });

  test('#11 Config parses hygiene.scan_secrets, rejects invalid fingerprints/versions, and emitProgram requires explicit registry cleanly', () => {
    const fp = 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';
    const secCfg = parseCanonConfig(
      `[hygiene]\nscan_secrets = true\n[hygiene.secrets]\ndisabled_rules = ["slack-token"]\nallowlist_fingerprints = ["${fp}"]\n`,
    );
    expect(secCfg.hygiene.scan_secrets).toBe(true);
    expect(secCfg.hygiene.secrets?.disabled_rules).toEqual(['slack-token']);
    expect(secCfg.hygiene.secrets?.allowlist_fingerprints).toEqual([fp]);
    expect(() => parseCanonConfig('[hygiene.secrets]\nallowlist_fingerprints = ["not-a-hash"]\n')).toThrow(/64-hex/);
    expect(() => parseCanonConfig('[project]\nspec_version = "9.9"\n')).toThrow(/spec_version/);
    expect(RESERVED_CANON_CONFIG_KEYS).not.toContain('hygiene.scan_secrets');
    expect(RESERVED_TS_TARGET_KEYS).toEqual([]);
    expect(RESERVED_PYTHON_TARGET_KEYS).toContain('test_runner');

    const src = `canon 1.0\narea sample\nrule f(x: Int) -> Int because "Id." = x\n`;
    const checked = checkProgram([{ file: 'specs/sample.canon', ast: parse(src, 'specs/sample.canon').ast! }]);
    expect(() => emitProgram(checked.program)).toThrow(/requires an explicit EmitterRegistry/);

    const reg = new EmitterRegistry().register(tsOracleEmitter).register(pythonOracleEmitter);
    const outs = emitProgram(checked.program, { registry: reg, targets: ['ts', 'python'] });
    expect(outs.map(o => o.targetId)).toEqual(['ts', 'python']);
  });

  test('#12 Grouped bounded diagnostics cap 80 overlapping grid rows (<= 8 E303) and 40 identical TS/Python functions (1 W515)', () => {
    const rows80 = Array.from({ length: 80 }, () => '  | true | => 1 |').join('\n');
    const gridSrc = `canon 1.0\narea big_grid\ngrid g(b: Bool) -> Int because "Eighty identical rows." {\n  | b    | => out |\n${rows80}\n}\n`;
    const gridChecked = checkProgram([{ file: 'specs/big_grid.canon', ast: parse(gridSrc, 'specs/big_grid.canon').ast! }]);
    const e303s = gridChecked.diagnostics.filter(d => d.code === 'E303');
    expect(e303s.length).toBeLessThanOrEqual(8);
    expect(e303s.at(-1)?.message).toContain('omitted');

    // 40 identical TS helpers -> 1 grouped W515
    const tsHelpers = Array.from(
      { length: 40 },
      (_, i) =>
        `export function dup_${i}(x: number): number {\n  const a = x + 1;\n  const b = a * 2;\n  const c = b - 3;\n  if (c > 10) return c + 5;\n  return c;\n}`,
    ).join('\n');
    const tsDir = makeWs({
      'canon.toml': `[project]\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "typescript"\n[hygiene]\nmin_clone_nodes = 15\n`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true },
      }),
      'specs/h.canon': `canon 1.0\narea h\n  owns code "src/"\n`,
      'src/dups.ts': tsHelpers,
    });
    const tsChk = runCli(tsDir, ['check', '--json']);
    const tsW515 = (JSON.parse(tsChk.stdout) as { code: string; message: string }[]).filter(d => d.code === 'W515');
    expect(tsW515.length).toBe(1);
    expect(tsW515[0]!.message).toMatch(/and \d+ more|omitted/);

    // 40 identical Python helpers -> 1 grouped W515
    const pyHelpers = Array.from(
      { length: 40 },
      (_, i) =>
        `def dup_${i}(x: int) -> int:\n    a = x + 1\n    b = a * 2\n    c = b - 3\n    if c > 10:\n        return c + 5\n    return c`,
    ).join('\n\n');
    const pyDir = makeWs({
      'canon.toml': `[project]\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "python"\n[hygiene]\nmin_clone_nodes = 15\n`,
      'specs/h.canon': `canon 1.0\narea h\n  owns code "src/"\n`,
      'src/dups.py': pyHelpers,
    });
    const pyChk = runCli(pyDir, ['check', '--json']);
    const pyW515 = (JSON.parse(pyChk.stdout) as { code: string; message: string }[]).filter(d => d.code === 'W515');
    expect(pyW515.length).toBe(1);
    expect(pyW515[0]!.message).toMatch(/and \d+ more|omitted/);
  });

  test.skipIf(process.env.CANON_TEST_LIMITS !== '1')(
    '#13 examples/python-limits replays all 4 committed witnesses (sync + async) with E506',
    () => {
      const res = runCli(ROOT, [
        'test',
        '--config',
        'examples/python-limits/canon.toml',
        '--replay-witnesses',
        'examples/python-limits/witnesses',
        '--json',
      ]);
      expect(res.status).toBe(1);
      const diags = JSON.parse(res.stdout) as { code: string; area: string; message: string }[];
      expect(
        diags.some(d => d.code === 'E506' && d.area === 'fixed_window' && d.message.includes('bug1_') && d.message.includes('check_test')),
      ).toBe(true);
      expect(
        diags.some(d => d.code === 'E506' && d.area === 'moving_window' && d.message.includes('bug2_') && d.message.includes('stats')),
      ).toBe(true);
      expect(
        diags.some(d => d.code === 'E506' && d.area === 'moving_window' && d.message.includes('bug3_') && d.message.includes('hit')),
      ).toBe(true);
      expect(
        diags.some(d => d.code === 'E506' && d.area === 'sliding_window' && d.message.includes('bug4_') && d.message.includes('stats')),
      ).toBe(true);

      // Also verify FixedWindowAsyncMemoryAdapter (limits.aio async backend) fails bug1 witness with E506
      const fwSpec = readFileSync(join(ROOT, 'examples/python-limits/specs/fixed_window.canon'), 'utf8').replace(
        'binds adapter memory = "../adapters/limits_adapters.py"::FixedWindowMemoryAdapter',
        'binds adapter async_memory = "../adapters/limits_adapters.py"::FixedWindowAsyncMemoryAdapter',
      );
      const asyncDir = makeWs({
        'canon.toml': `[project]\nspec_version = "1.0"\ntarget = "python"\nspecs_dir = "specs"\ngen_dir = "gen"\n`,
        'specs/fixed_window.canon': fwSpec,
        'adapters/limits_adapters.py': readFileSync(join(ROOT, 'examples/python-limits/adapters/limits_adapters.py'), 'utf8'),
        'witnesses/bug1.witness.json': readFileSync(
          join(ROOT, 'examples/python-limits/witnesses/bug1_fixed_window_quota_burn.witness.json'),
          'utf8',
        ),
      });
      const asyncRes = runCli(asyncDir, ['test', '--replay-witnesses', 'witnesses', '--json']);
      expect(asyncRes.status).toBe(1);
      const asyncDiags = JSON.parse(asyncRes.stdout) as { code: string; area: string; message: string }[];
      expect(
        asyncDiags.some(
          d =>
            d.code === 'E506' &&
            d.area === 'fixed_window' &&
            d.message.includes("Adapter 'async_memory'") &&
            d.message.includes('check_test'),
        ),
      ).toBe(true);
    },
    20000,
  );

  test('#13/#11 Packed npm tarball runs Node 22+ refund_policy quickstart, E302, codegen, and programmatic exports', () => {
    const packDir = makeWs({}, 'canon-pack-');
    const packRes = spawnSync('npm', ['pack', '--ignore-scripts', '--pack-destination', packDir, '--json'], {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...process.env, HOME: packDir, npm_config_cache: join(packDir, '.npm-cache') },
    });
    expect(packRes.status).toBe(0);
    const tarName = (JSON.parse(packRes.stdout) as { filename: string }[])[0]!.filename;
    const tarPath = join(packDir, tarName);
    expect(existsSync(tarPath)).toBe(true);

    const extProj = makeWs(
      { 'package.json': JSON.stringify({ name: 'tarball-smoke', type: 'module', version: '1.0.0' }) },
      'canon-tar-ext-',
    );
    const pkgDest = join(extProj, 'node_modules/@laros/canon');
    mkdirSync(pkgDest, { recursive: true });
    mkdirSync(join(extProj, 'node_modules/.bin'), { recursive: true });
    const untar = spawnSync('tar', ['-xzf', tarPath, '-C', pkgDest, '--strip-components=1'], { encoding: 'utf8' });
    expect(untar.status).toBe(0);
    for (const dep of ['fast-check', 'typescript']) {
      const target = join(ROOT, 'node_modules', dep);
      if (existsSync(target)) symlinkSync(target, join(extProj, 'node_modules', dep), 'dir');
    }
    const cliBin = join(pkgDest, 'dist/cli/bin.js');

    // Extract first fenced refund_policy snippet from README.md and run via Node
    const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
    const m = /```canon\r?\n(canon (?:0\.[89]|1\.0)[\s\S]*?refund_policy[\s\S]*?)\r?\n```/.exec(readme);
    expect(m?.[1]).toBeDefined();
    writeFileSync(join(extProj, 'refund_policy.canon'), `${m![1]!}\n`);
    const chkOk = spawnSync('node', [cliBin, 'check', 'refund_policy.canon'], { cwd: extProj, encoding: 'utf8' });
    expect(chkOk.status).toBe(0);

    // Intentional missing row -> E302
    const brokenRefund = m![1]!.replace(/\s*\|\s*enterprise\s*\|\s*flagged[^\n]*/m, '');
    writeFileSync(join(extProj, 'refund_broken.canon'), `${brokenRefund}\n`);
    const chkBad = spawnSync('node', [cliBin, 'check', 'refund_broken.canon', '--json'], { cwd: extProj, encoding: 'utf8' });
    expect(chkBad.status).toBe(1);
    expect((JSON.parse(chkBad.stdout) as { code: string }[]).some(d => d.code === 'E302')).toBe(true);

    // Dual-target codegen via built CLI
    const cgRes = spawnSync(
      'node',
      [cliBin, 'codegen', '--target', 'ts', '--target', 'python', '--out-dir', 'generated', join(ROOT, 'examples/merge_gate.canon')],
      { cwd: extProj, encoding: 'utf8' },
    );
    expect(cgRes.status).toBe(0);
    expect(existsSync(join(extProj, 'generated/merge_gate.oracle.gen.ts'))).toBe(true);
    expect(existsSync(join(extProj, 'generated/merge_gate_oracle_gen.py'))).toBe(true);

    // Programmatic Node 22+ API smoke test from extracted package
    const apiScript = `
import { checkProgram, emitProgram, EmitterRegistry, parse } from '@laros/canon';
import { tsOracleEmitter } from '@laros/canon/targets/ts';
import { pythonOracleEmitter } from '@laros/canon/targets/python';
const src = ${JSON.stringify(`${m![1]!}\n`)};
const parsed = parse(src, 'refund_policy.canon');
const checked = checkProgram([{ file: 'refund_policy.canon', ast: parsed.ast }]);
let threwMigration = false;
try { emitProgram(checked.program); } catch (e) { threwMigration = String(e.message).includes('EmitterRegistry'); }
if (!threwMigration) process.exit(4);
const reg = new EmitterRegistry().register(tsOracleEmitter).register(pythonOracleEmitter);
const out = emitProgram(checked.program, { registry: reg, targets: ['ts', 'python'] });
console.log(JSON.stringify(out.map((o) => o.targetId)));
`;
    writeFileSync(join(extProj, 'smoke.mjs'), apiScript);
    const nodeApi = spawnSync('node', ['smoke.mjs'], { cwd: extProj, encoding: 'utf8' });
    expect(nodeApi.status).toBe(0);
    expect(JSON.parse(nodeApi.stdout)).toEqual(['ts', 'python']);
  }, 30000);

  test('release review regressions: symlink-preserving fmt, filtered witness areas, Python single-init imports, and release.yml SHA pin', () => {
    // 1. Symlink-preserving atomic canon fmt [P2]
    const rawUnformatted = 'canon 1.0\narea target\nrule f(x: Int) -> Int because "Returns x." = x\n';
    const fmtDir = makeWs({ 'real/target.canon': rawUnformatted });
    mkdirSync(join(fmtDir, 'links'), { recursive: true });
    symlinkSync('../real/target.canon', join(fmtDir, 'links/target.canon'));
    const fmtRes = runCli(fmtDir, ['fmt', 'links/target.canon']);
    expect(fmtRes.status).toBe(0);
    expect(lstatSync(join(fmtDir, 'links/target.canon')).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(fmtDir, 'real/target.canon'), 'utf8')).toContain('rule f(x: Int) -> Int\n');

    // 2. Filtered --area witness replay validates against full workspace inventory [P2]
    const wDir = makeWs({
      'canon.toml': `[project]\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "typescript"\n`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true },
      }),
      'specs/alpha.canon': `canon 1.0\n\narea alpha\n\nstate {\n  n: Int = 0\n}\n\naction ping() -> Int\n  because "Pings alpha."\n{\n  state.n := state.n + 1\n  return next(state.n)\n}\n`,
      'specs/beta.canon': `canon 1.0\n\narea beta\n\nstate {\n  n: Int = 0\n}\n\naction pong() -> Int\n  because "Pongs beta."\n{\n  state.n := state.n + 1\n  return next(state.n)\n}\n`,
      'witnesses/alpha.json': JSON.stringify({ area: 'alpha', steps: [{ action: 'ping', args: {} }] }),
      'witnesses/beta.json': JSON.stringify({ area: 'beta', steps: [{ action: 'pong', args: {} }] }),
    });
    const wFiltered = runCli(wDir, ['test', '--area', 'alpha', '--replay-witnesses', 'witnesses', '--runs', '2']);
    expect(wFiltered.status).toBe(0);

    writeFileSync(join(wDir, 'witnesses/typo.json'), JSON.stringify({ area: 'gamma_typo', steps: [{ action: 'ping', args: {} }] }));
    const wTypo = runCli(wDir, ['test', '--area', 'alpha', '--replay-witnesses', 'witnesses', '--json']);
    expect(wTypo.status).toBe(1);
    expect(wTypo.stdout).toContain('gamma_typo');

    // 3. Python dotted-module import initializes module once (no duplicate importlib.reload) + filtered python-limits witnesses [P2]
    const pyPkgDir = makeWs({
      'canon.toml': `[project]\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "python"\n\n[targets.python]\npython = ${JSON.stringify(PY_BIN)}\n`,
      'mypkg/__init__.py': '',
      'mypkg/single_init.py': [
        'import sys',
        'cnt = getattr(sys, "_canon_single_init_count", 0) + 1',
        'sys._canon_single_init_count = cnt',
        'if cnt > 1:',
        '    raise RuntimeError(f"Duplicate module initialization: {cnt}")',
        'def f1(x: int) -> int:',
        '    return x',
        'def f2(x: int) -> int:',
        '    return x + 1',
        '',
      ].join('\n'),
      'specs/modprobe.canon': [
        'canon 1.0',
        '',
        'area modprobe',
        '  binds fn f1 = "mypkg.single_init"::f1',
        '  binds fn f2 = "mypkg.single_init"::f2',
        '',
        'rule f1(x: Int) -> Int',
        '  because "Identity."',
        '  = x',
        '',
        'rule f2(x: Int) -> Int',
        '  because "Increment."',
        '  = x + 1',
        '',
        'example "single init bindings work"',
        '  because "Calls both bound exports cleanly."',
        '{',
        '  expect f1(1) == 1',
        '  expect f2(1) == 2',
        '}',
        '',
      ].join('\n'),
    });
    const pySingleInit = runCli(pyPkgDir, ['test', '--runs', '5']);
    expect(pySingleInit.status).toBe(0);

    const hasLimits = spawnSync(PY_BIN, ['-c', 'import limits, hypothesis'], { encoding: 'utf8' }).status === 0;
    if (process.env.CANON_TEST_LIMITS === '1' && hasLimits) {
      const limCopy = makeWs({});
      cpSync(join(ROOT, 'examples/python-limits'), limCopy, { recursive: true });
      const limFiltered = runCli(limCopy, ['test', '--area', 'fixed_window', '--replay-witnesses', 'witnesses', '--json']);
      expect(limFiltered.status).toBe(1);
      expect(limFiltered.stdout).not.toContain('targets unknown area');
      expect(limFiltered.stdout).toContain('fixed_window');
    }

    // 4. release.yml pins every job to prepare.outputs.release_sha and tags only after verify [P1]
    const releaseYml = readFileSync(join(ROOT, '.github/workflows/release.yml'), 'utf8');
    expect(releaseYml).toContain('release_sha: ${{ steps.plan.outputs.release_sha }}');
    expect(releaseYml).toContain('ref: ${{ needs.prepare.outputs.release_sha }}');
    expect(releaseYml).toContain('  tag:\n    needs: [prepare, verify]');
    expect(releaseYml).toContain('needs: [prepare, tag]');
    expect(releaseYml).toContain('needs: [prepare, tag, binaries]');
    expect(releaseYml).not.toContain('git tag -f');
  }, 30_000);
});
