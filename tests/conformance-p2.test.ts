import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  checkProgram,
  emitProgram,
  EmitterRegistry,
  parse,
  parseCanonConfig,
  RESERVED_CANON_CONFIG_KEYS,
} from '../src/core/index.ts';
import { pythonOracleEmitter, RESERVED_PYTHON_TARGET_KEYS } from '../src/targets/python/index.ts';
import { RESERVED_TS_TARGET_KEYS, tsOracleEmitter } from '../src/targets/ts/index.ts';
import { gitRun, initGitRepo, makeWs, ROOT, runCli } from './helpers/conformance.ts';

describe('Shared Conformance Suite — P2 CLI/Scale, Case Study, and Release Tarball', () => {
  test('#8 canon diff --strict propagates invalid base errors and survives specs_dir moves without phantom additions', () => {
    const dir = makeWs({
      'canon.toml': `[project]\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "typescript"\n`,
      'tsconfig.json': JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true } }),
      'specs/billing.canon': `canon 0.8\narea billing\nrule fee(x: Int) -> Int because "Computes fee." = x +\n`,
    });
    initGitRepo(dir);
    writeFileSync(join(dir, 'specs/billing.canon'), `canon 0.8\narea billing\nrule fee(x: Int) -> Int because "Computes fee." = x + 1\n`);

    // Invalid base spec fails diff --strict exit 1 with [base HEAD]
    const strictFail = runCli(dir, ['diff', 'HEAD', '--strict', '--json']);
    expect(strictFail.status).toBe(1);
    const strictReport = JSON.parse(strictFail.stdout) as { diagnostics: { severity: string; message: string }[] };
    expect(strictReport.diagnostics.some((d) => d.severity === 'error' && d.message.includes('[base HEAD]'))).toBe(true);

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
    expect(moveJson.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
  }, 15000);

  test('#9 --area scopes syntax and type errors identically across dependency closure vs unfiltered runs', () => {
    const probeSpec = `canon 0.8\narea probe\nrule valid_val() -> Int because "Valid." = 1\n`;
    const badTypeSpec = `canon 0.8\narea other_type\nrule bad() -> Int because "Type mismatch." = true\n`;
    const badSyntaxSpec = `canon 0.8\narea other_syntax\nrule broken() -> Int because "Broken syntax." =\n`;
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
    expect(unDiags.some((d) => d.code === 'E205')).toBe(true);
    expect(unDiags.some((d) => d.code.startsWith('E1'))).toBe(true);

    // Syntax error inside probe's transitive dependency MUST fail --area probe
    const depDir = makeWs({
      'canon.toml': `[project]\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "typescript"\n`,
      'specs/dep.canon': `canon 0.8\narea dep\nrule broken() -> Int because "Syntax error." =\n`,
      'specs/probe.canon': `canon 0.8\nuse dep::broken\narea probe\nrule valid_val() -> Int because "Uses dep." = 1\n`,
      'specs/unrelated.canon': badSyntaxSpec,
    });
    const depFail = runCli(depDir, ['test', '--area', 'probe', '--json']);
    expect(depFail.status).toBe(1);
  }, 15000);

  test('#10 canon fmt replaces atomically, checks write permission, reports partial edits cleanly without stack traces', () => {
    const firstOrig = `canon 0.8\narea a\nrule   f() -> Int   because "First." = 1\n`;
    const secondOrig = `canon 0.8\narea b\nrule   g() -> Int   because "Second." = 2\n`;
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
      expect(readdirSync(join(dir, 'specs')).some((f) => f.includes('.tmp'))).toBe(false);
    } finally {
      chmodSync(bDisk, 0o644);
    }

    // Valid rewrite succeeds atomically
    const okRes = runCli(dir, ['fmt', 'specs/a.canon', 'specs/b.canon']);
    expect(okRes.status).toBe(0);
    expect(runCli(dir, ['fmt', '--check', 'specs/a.canon', 'specs/b.canon']).status).toBe(0);
  });

  test('#11 Config rejects unsupported values, marks reserved keys, and emitProgram requires explicit registry cleanly', () => {
    expect(() => parseCanonConfig('[hygiene]\nscan_secrets = true\n')).toThrow(/scan_secrets/);
    expect(() => parseCanonConfig('[project]\nspec_version = "0.6"\n')).toThrow(/spec_version/);
    expect(RESERVED_CANON_CONFIG_KEYS).toContain('hygiene.scan_secrets');
    expect(RESERVED_TS_TARGET_KEYS).toContain('test_runner');
    expect(RESERVED_PYTHON_TARGET_KEYS).toContain('test_runner');

    const src = `canon 0.8\narea sample\nrule f(x: Int) -> Int because "Id." = x\n`;
    const checked = checkProgram([{ file: 'specs/sample.canon', ast: parse(src, 'specs/sample.canon').ast! }]);
    expect(() => emitProgram(checked.program)).toThrow(/requires an explicit EmitterRegistry/);

    const reg = new EmitterRegistry().register(tsOracleEmitter).register(pythonOracleEmitter);
    const outs = emitProgram(checked.program, { registry: reg, targets: ['ts', 'python'] });
    expect(outs.map((o) => o.targetId)).toEqual(['ts', 'python']);
  });

  test('#12 Grouped bounded diagnostics cap 80 overlapping grid rows (<= 8 E303) and 40 identical TS/Python functions (1 W515)', () => {
    const rows80 = Array.from({ length: 80 }, () => '  | true | => 1 |').join('\n');
    const gridSrc = `canon 0.8\narea big_grid\ngrid g(b: Bool) -> Int because "Eighty identical rows." {\n  | b    | => out |\n${rows80}\n}\n`;
    const gridChecked = checkProgram([{ file: 'specs/big_grid.canon', ast: parse(gridSrc, 'specs/big_grid.canon').ast! }]);
    const e303s = gridChecked.diagnostics.filter((d) => d.code === 'E303');
    expect(e303s.length).toBeLessThanOrEqual(8);
    expect(e303s.at(-1)?.message).toContain('omitted');

    // 40 identical TS helpers -> 1 grouped W515
    const tsHelpers = Array.from({ length: 40 }, (_, i) =>
      `export function dup_${i}(x: number): number {\n  const a = x + 1;\n  const b = a * 2;\n  const c = b - 3;\n  if (c > 10) return c + 5;\n  return c;\n}`,
    ).join('\n');
    const tsDir = makeWs({
      'canon.toml': `[project]\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "typescript"\n[hygiene]\nmin_clone_nodes = 15\n`,
      'tsconfig.json': JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true } }),
      'specs/h.canon': `canon 0.8\narea h\n  owns code "src/"\n`,
      'src/dups.ts': tsHelpers,
    });
    const tsChk = runCli(tsDir, ['check', '--json']);
    const tsW515 = (JSON.parse(tsChk.stdout) as { code: string; message: string }[]).filter((d) => d.code === 'W515');
    expect(tsW515.length).toBe(1);
    expect(tsW515[0]!.message).toContain('omitted');

    // 40 identical Python helpers -> 1 grouped W515
    const pyHelpers = Array.from({ length: 40 }, (_, i) =>
      `def dup_${i}(x: int) -> int:\n    a = x + 1\n    b = a * 2\n    c = b - 3\n    if c > 10:\n        return c + 5\n    return c`,
    ).join('\n\n');
    const pyDir = makeWs({
      'canon.toml': `[project]\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "python"\n[hygiene]\nmin_clone_nodes = 15\n`,
      'specs/h.canon': `canon 0.8\narea h\n  owns code "src/"\n`,
      'src/dups.py': pyHelpers,
    });
    const pyChk = runCli(pyDir, ['check', '--json']);
    const pyW515 = (JSON.parse(pyChk.stdout) as { code: string; message: string }[]).filter((d) => d.code === 'W515');
    expect(pyW515.length).toBe(1);
    expect(pyW515[0]!.message).toContain('omitted');
  });

  test('#13 examples/python-limits replays all 4 committed witnesses (sync + async) with E506', () => {
    const res = runCli(ROOT, [
      'test',
      '--config', 'examples/python-limits/canon.toml',
      '--replay-witnesses', 'examples/python-limits/witnesses',
      '--json',
    ]);
    expect(res.status).toBe(1);
    const diags = JSON.parse(res.stdout) as { code: string; area: string; message: string }[];
    expect(diags.some((d) => d.code === 'E506' && d.area === 'fixed_window' && d.message.includes("Adapter 'memory'") && d.message.includes('check_test'))).toBe(true);
    expect(diags.some((d) => d.code === 'E506' && d.area === 'fixed_window' && d.message.includes("Adapter 'async_memory'") && d.message.includes('check_test'))).toBe(true);
    expect(diags.some((d) => d.code === 'E506' && d.area === 'moving_window' && d.message.includes('bug2_') && d.message.includes('stats'))).toBe(true);
    expect(diags.some((d) => d.code === 'E506' && d.area === 'moving_window' && d.message.includes('bug3_') && d.message.includes('hit'))).toBe(true);
    expect(diags.some((d) => d.code === 'E506' && d.area === 'sliding_window' && d.message.includes('bug4_') && d.message.includes('stats_invariant'))).toBe(true);
  }, 20000);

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

    const extProj = makeWs({
      'package.json': JSON.stringify({ name: 'tarball-smoke', type: 'module', version: '1.0.0' }),
    }, 'canon-tar-ext-');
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
    const m = /```canon\r?\n(canon 0\.8[\s\S]*?refund_policy[\s\S]*?)\r?\n```/.exec(readme);
    expect(m?.[1]).toBeDefined();
    writeFileSync(join(extProj, 'refund_policy.canon'), `${m![1]!}\n`);
    const chkOk = spawnSync('node', [cliBin, 'check', 'refund_policy.canon'], { cwd: extProj, encoding: 'utf8' });
    expect(chkOk.status).toBe(0);

    // Intentional missing row -> E302
    const brokenRefund = m![1]!.replace(/\s*\|\s*enterprise\s*\|\s*flagged[^\n]*/m, '');
    writeFileSync(join(extProj, 'refund_broken.canon'), `${brokenRefund}\n`);
    const chkBad = spawnSync('node', [cliBin, 'check', 'refund_broken.canon', '--json'], { cwd: extProj, encoding: 'utf8' });
    expect(chkBad.status).toBe(1);
    expect((JSON.parse(chkBad.stdout) as { code: string }[]).some((d) => d.code === 'E302')).toBe(true);

    // Dual-target codegen via built CLI
    const cgRes = spawnSync('node', [cliBin, 'codegen', '--target', 'ts', '--target', 'python', '--out-dir', 'generated', join(ROOT, 'examples/merge_gate.canon')], { cwd: extProj, encoding: 'utf8' });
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
});
