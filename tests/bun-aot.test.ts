import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { VERSION } from '../src/core/index.ts';

const ROOT = resolve(import.meta.dirname, '..');
const BIN_EXT = process.platform === 'win32' ? '.exe' : '';
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function detectPythonWithHypothesis(): string | null {
  const candidates = [process.env.CANON_PYTHON, 'python3'].filter(
    (c): c is string => typeof c === 'string' && c.length > 0,
  );
  for (const py of candidates) {
    const res = spawnSync(py, ['-c', 'import sys, hypothesis; assert sys.version_info >= (3, 12)'], {
      encoding: 'utf8',
    });
    if (res.status === 0) return py;
  }
  return null;
}

describe('Standalone Bun Compiled / AOT Executable', () => {
  test(
    'compiled binary passes --version, hook, and zero-node_modules TS & Python check/test',
    () => {
      const helpRes = spawnSync(process.execPath, ['build', '--help'], { encoding: 'utf8' });
      const supportsAot = (helpRes.stdout ?? '').includes('--aot');

      const outDir = makeTempDir('canon-aot-bin-');
      const binPath = join(outDir, `canon${BIN_EXT}`);
      const buildArgs = supportsAot
        ? [join(ROOT, 'scripts/build-aot.mjs'), '--outfile', binPath]
        : [
            'build',
            '--compile',
            '--splitting',
            '--minify',
            '--no-compile-autoload-dotenv',
            '--no-compile-autoload-bunfig',
            join(ROOT, 'src/cli/bin.ts'),
            '--outfile',
            binPath,
          ];
      const buildRes = spawnSync(process.execPath, buildArgs, { cwd: ROOT, encoding: 'utf8' });
      if (buildRes.status !== 0) {
        throw new Error(`Compiled build failed:\n${buildRes.stdout}\n${buildRes.stderr}`);
      }

      const verRes = spawnSync(binPath, ['--version'], { cwd: outDir, encoding: 'utf8' });
      expect(verRes.status).toBe(0);
      expect(verRes.stdout.trim()).toBe(VERSION);

      const expectedLlms = readFileSync(join(ROOT, 'LLMS.md'), 'utf8').trimEnd();
      const expectedSkill = readFileSync(join(ROOT, 'skills/canon/SKILL.md'), 'utf8').trimEnd();
      const docsRes = spawnSync(binPath, ['docs'], { cwd: outDir, encoding: 'utf8' });
      expect(docsRes.status).toBe(0);
      expect(docsRes.stdout.trimEnd()).toBe(expectedLlms);

      const hookRes = spawnSync(binPath, ['hook', 'pre-tool', '--format', 'antigravity'], {
        cwd: outDir,
        input: JSON.stringify({
          hookEventName: 'PreToolUse',
          toolCall: { name: 'read_file', args: { Path: 'README.md' } },
        }),
        encoding: 'utf8',
      });
      expect(hookRes.status).toBe(0);
      expect(JSON.parse(hookRes.stdout.trim())).toEqual({ decision: 'allow' });

      if (process.platform === 'darwin' || process.platform === 'linux') {
        const installOs = process.platform === 'darwin' ? 'darwin' : 'linux';
        const installArch = process.arch === 'arm64' ? 'arm64' : 'x64';
        const archiveName = `canon-${installOs}-${installArch}.tar.gz`;
        const mockReleaseDir = makeTempDir('canon-mock-release-');
        const archivePath = join(mockReleaseDir, archiveName);
        const tarRes = spawnSync('tar', ['-C', outDir, '-czf', archivePath, `canon${BIN_EXT}`], {
          encoding: 'utf8',
        });
        expect(tarRes.status).toBe(0);
        const sha = createHash('sha256').update(readFileSync(archivePath)).digest('hex');
        writeFileSync(join(mockReleaseDir, 'SHA256SUMS.txt'), `${sha}  ${archiveName}\n`, 'utf8');

        const mockInstallRoot = makeTempDir('canon-install-target-');
        const installOk = spawnSync('sh', [join(ROOT, 'scripts/install.sh')], {
          cwd: ROOT,
          env: {
            ...process.env,
            CANON_RELEASE_BASE_URL: `file://${mockReleaseDir}`,
            CANON_INSTALL: mockInstallRoot,
            CANON_NO_MODIFY_PATH: '1',
          },
          encoding: 'utf8',
        });
        expect(installOk.status).toBe(0);
        const installedBin = join(mockInstallRoot, 'bin', 'canon');
        const installedVer = spawnSync(installedBin, ['--version'], { cwd: mockInstallRoot, encoding: 'utf8' });
        expect(installedVer.status).toBe(0);
        expect(installedVer.stdout.trim()).toBe(VERSION);

        writeFileSync(
          join(mockReleaseDir, 'SHA256SUMS.txt'),
          `${'0'.repeat(64)}  ${archiveName}\n`,
          'utf8',
        );
        const installBad = spawnSync('sh', [join(ROOT, 'scripts/install.sh')], {
          cwd: ROOT,
          env: {
            ...process.env,
            CANON_RELEASE_BASE_URL: `file://${mockReleaseDir}`,
            CANON_INSTALL: makeTempDir('canon-install-bad-'),
            CANON_NO_MODIFY_PATH: '1',
          },
          encoding: 'utf8',
        });
        expect(installBad.status).not.toBe(0);
        expect(installBad.stderr).toContain('SHA-256 mismatch');
      }

      // Zero-node_modules TypeScript workspace exercising binds fn (including 'typescript' import) + stateful adapter
      const wsTs = makeTempDir('canon-aot-ws-ts-');
      mkdirSync(join(wsTs, 'sp'), { recursive: true });
      mkdirSync(join(wsTs, 'src'), { recursive: true });
      writeFileSync(
        join(wsTs, 'canon.toml'),
        '[project]\ntarget = "typescript"\nspecs_dir = "sp"\ngen_dir = ".canon-gen"\n\n[codec]\nint = "number"\n',
        'utf8',
      );
      writeFileSync(
        join(wsTs, 'tsconfig.json'),
        '{"compilerOptions":{"target":"ES2022","module":"NodeNext","moduleResolution":"NodeNext","strict":true}}\n',
        'utf8',
      );
      writeFileSync(
        join(wsTs, 'src/counter.ts'),
        [
          'export function clamp(x: number): number {',
          '  return x < 0 ? 0 : x;',
          '}',
          'export const counterAdapter = {',
          '  name: "mem",',
          '  async init() { return { n: 0 }; },',
          '  async hydrate(state: { state: { count: number } }) { return { n: state.state.count }; },',
          '  async step(d: { n: number }, call: { action: "inc"; args: { delta: number } }) {',
          '    d.n += call.args.delta;',
          '    return { action: "inc", result: d.n };',
          '  },',
          '  async project(d: { n: number }) {',
          '    return { entities: {}, state: { count: d.n } };',
          '  },',
          '};',
          '',
        ].join('\n'),
        'utf8',
      );
      writeFileSync(
        join(wsTs, 'sp/counter.canon'),
        [
          'canon 0.8',
          '',
          'area counter',
          '  owns code "../src/**"',
          '  binds fn clamp = "../src/counter.ts"::clamp',
          '  binds adapter mem = "../src/counter.ts"::counterAdapter',
          '',
          'type Step = Int where self >= 1 and self <= 5',
          '',
          'state {',
          '  count: Int = 0',
          '}',
          '',
          'rule clamp(x: Int) -> Int by priority',
          '  because "Clamps negative numbers to zero."',
          '{',
          '  when x < 0 => 0',
          '  otherwise => x',
          '}',
          '',
          'action inc(delta: Step) -> Int',
          '  because "Advances counter by delta."',
          '{',
          '  state.count := state.count + delta',
          '  return next(state.count)',
          '}',
          '',
        ].join('\n'),
        'utf8',
      );

      const tsCheck = spawnSync(binPath, ['check'], { cwd: wsTs, encoding: 'utf8' });
      expect(tsCheck.status).toBe(0);
      expect(tsCheck.stdout).toContain('canon check: 1 file(s) ok');

      const skillInstall = spawnSync(binPath, ['skill', 'install'], { cwd: wsTs, encoding: 'utf8' });
      expect(skillInstall.status).toBe(0);
      expect(readFileSync(join(wsTs, '.agents/skills/canon/SKILL.md'), 'utf8').trimEnd()).toBe(expectedSkill);
      expect(readFileSync(join(wsTs, '.claude/skills/canon/SKILL.md'), 'utf8').trimEnd()).toBe(expectedSkill);

      const tsTest = spawnSync(binPath, ['test', '--runs', '20', '--concurrency'], {
        cwd: wsTs,
        encoding: 'utf8',
      });
      if (tsTest.status !== 0) {
        throw new Error(`tsTest failed (${tsTest.status}):\nstdout: ${tsTest.stdout}\nstderr: ${tsTest.stderr}`);
      }
      expect(tsTest.status).toBe(0);
      expect(tsTest.stdout).toContain('canon test: 1 area(s)');

      // P2: Standalone zero-PATH execution falls back in-process without requiring Bun or Node on PATH
      const zeroPathTest = spawnSync(binPath, ['test', '--runs', '5'], {
        cwd: wsTs,
        env: { PATH: '' },
        encoding: 'utf8',
      });
      if (zeroPathTest.status !== 0) {
        throw new Error(`zeroPathTest failed (${zeroPathTest.status}):\nstdout: ${zeroPathTest.stdout}\nstderr: ${zeroPathTest.stderr}`);
      }
      expect(zeroPathTest.status).toBe(0);
      expect(zeroPathTest.stdout).toContain('canon test: 1 area(s)');

      // P1: Custom local --emitter plugin still loads cleanly in AOT binary
      writeFileSync(
        join(wsTs, 'custom-emitter.mjs'),
        `export default { id: 'custom-aot', emitArea({ area }) { return [{ path: area.areaName + '.txt', content: 'ok\\n' }]; } };\n`,
        'utf8',
      );
      const customEmit = spawnSync(binPath, ['codegen', '--emitter', './custom-emitter.mjs', '--target', 'custom-aot'], {
        cwd: wsTs,
        encoding: 'utf8',
      });
      if (customEmit.status !== 0) {
        throw new Error(`customEmit failed (${customEmit.status}):\nstdout: ${customEmit.stdout}\nstderr: ${customEmit.stderr}`);
      }
      expect(customEmit.status).toBe(0);
      expect(readFileSync(join(wsTs, '.canon-gen/counter.txt'), 'utf8')).toBe('ok\n');

      // P1: AOT worker has Canon's pinned TypeScript 5.x bundled — explicit test_runner = "node"
      // and tsconfig `paths` aliases both work in a zero-node_modules workspace under bun and node!
      writeFileSync(
        join(wsTs, 'tsconfig.json'),
        '{"compilerOptions":{"target":"ES2022","module":"ESNext","moduleResolution":"Bundler","baseUrl":".","paths":{"@app/*":["./src/*"]},"strict":true}}\n',
        'utf8',
      );
      writeFileSync(
        join(wsTs, 'sp/counter.canon'),
        readFileSync(join(wsTs, 'sp/counter.canon'), 'utf8')
          .replace('binds fn clamp = "../src/counter.ts"::clamp', 'binds fn clamp = "@app/counter"::clamp')
          .replace('binds adapter mem = "../src/counter.ts"::counterAdapter', 'binds adapter mem = "../src/counter.js"::counterAdapter'),
        'utf8',
      );
      const aliasBunTest = spawnSync(binPath, ['test', '--runs', '5'], { cwd: wsTs, encoding: 'utf8' });
      if (aliasBunTest.status !== 0) {
        throw new Error(`aliasBunTest failed (${aliasBunTest.status}):\nstdout: ${aliasBunTest.stdout}\nstderr: ${aliasBunTest.stderr}`);
      }
      expect(aliasBunTest.status).toBe(0);

      writeFileSync(
        join(wsTs, 'canon.toml'),
        '[project]\ntarget = "typescript"\nspecs_dir = "sp"\ngen_dir = ".canon-gen"\n\n[targets.typescript]\ntest_runner = "node"\n',
        'utf8',
      );
      const aliasNodeTest = spawnSync(binPath, ['test', '--runs', '5'], { cwd: wsTs, encoding: 'utf8' });
      if (supportsAot) {
        if (aliasNodeTest.status !== 0) {
          throw new Error(`aliasNodeTest failed (${aliasNodeTest.status}):\nstdout: ${aliasNodeTest.stdout}\nstderr: ${aliasNodeTest.stderr}`);
        }
        expect(aliasNodeTest.status).toBe(0);
      } else {
        expect(aliasNodeTest.status).toBe(3);
        expect(aliasNodeTest.stderr).toContain('Failed to locate Canon TypeScript worker script');
      }

      // Zero-node_modules Python workspace (when Python 3.12+ + hypothesis is installed)
      const pyBin = detectPythonWithHypothesis();
      if (pyBin !== null) {
        const wsPy = makeTempDir('canon-aot-ws-py-');
        mkdirSync(join(wsPy, 'sp'), { recursive: true });
        mkdirSync(join(wsPy, 'src'), { recursive: true });
        writeFileSync(
          join(wsPy, 'canon.toml'),
          `[project]\ntarget = "python"\nspecs_dir = "sp"\ngen_dir = ".canon-gen"\n\n[targets.python]\npython = ${JSON.stringify(pyBin)}\n`,
          'utf8',
        );
        writeFileSync(
          join(wsPy, 'src/counter.py'),
          'def clamp(x: int) -> int:\n    return 0 if x < 0 else x\n',
          'utf8',
        );
        writeFileSync(
          join(wsPy, 'sp/counter.canon'),
          [
            'canon 0.8',
            '',
            'area counter',
            '  owns code "../src/**"',
            '  binds fn clamp = "../src/counter.py"::clamp',
            '',
            'rule clamp(x: Int) -> Int by priority',
            '  because "Clamps negative numbers to zero."',
            '{',
            '  when x < 0 => 0',
            '  otherwise => x',
            '}',
            '',
          ].join('\n'),
          'utf8',
        );
        const pyCheck = spawnSync(binPath, ['check'], { cwd: wsPy, encoding: 'utf8' });
        expect(pyCheck.status).toBe(0);
        expect(pyCheck.stdout).toContain('canon check: 1 file(s) ok');

        const pyTest = spawnSync(binPath, ['test', '--runs', '20'], { cwd: wsPy, encoding: 'utf8' });
        expect(pyTest.status).toBe(0);
        expect(pyTest.stdout).toContain('canon test: 1 area(s)');
      }
      void dirname(binPath);
    },
    60_000,
  );
});
