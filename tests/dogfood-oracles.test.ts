import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { EmitterRegistry, checkProgram, emitProgram, format, parse, type CanonEmitter, type CheckedFileInput } from '../src/core/index.ts';
import { tsFamilyEmitter } from '../src/targets/ts/index.ts';
import { discoverCanonFiles } from '../src/cli/workspace.ts';

const ROOT = resolve(import.meta.dirname, '..');
const TSC_JS = join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');

let oracleTmpDir = '';

beforeAll(() => {
  const specPaths = discoverCanonFiles(ROOT, 'specs');
  const inputs: CheckedFileInput[] = specPaths.map(relPath => {
    const src = readFileSync(join(ROOT, relPath), 'utf8');
    const parsed = parse(src, relPath);
    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.ast).not.toBeNull();
    expect(format(parsed.ast!)).toBe(src);
    return { file: relPath, ast: parsed.ast! };
  });

  const checked = checkProgram(inputs, { draft: false, strictImportsOnly: true });
  expect(checked.diagnostics).toEqual([]);

  const emitted = emitProgram(checked.program, {
    registry: new EmitterRegistry().register(tsFamilyEmitter as unknown as CanonEmitter),
    targets: ['ts'],
    targetOptions: { ts: { features: ['oracle'] } },
  });
  expect(emitted.length).toBe(1);
  expect(emitted[0]!.files.length).toBe(checked.program.areaOrder.length);

  oracleTmpDir = mkdtempSync(join(tmpdir(), 'canon-dogfood-oracles-'));
  symlinkSync(join(ROOT, 'node_modules'), join(oracleTmpDir, 'node_modules'), 'dir');

  const outPaths: string[] = [];
  for (const f of emitted[0]!.files) {
    const outPath = join(oracleTmpDir, f.path);
    writeFileSync(outPath, f.content, 'utf8');
    outPaths.push(outPath);
  }

  const tsc = Bun.spawnSync({
    cmd: [
      process.execPath,
      TSC_JS,
      '--noEmit',
      '--strict',
      '--noUncheckedIndexedAccess',
      '--erasableSyntaxOnly',
      '--verbatimModuleSyntax',
      '--noUnusedLocals',
      '--noPropertyAccessFromIndexSignature',
      '--target',
      'ES2023',
      '--module',
      'preserve',
      '--moduleResolution',
      'bundler',
      ...outPaths,
    ],
    cwd: ROOT,
  });
  if (tsc.exitCode !== 0) {
    throw new Error(`Strict tsc failed on dogfood oracles:\n${tsc.stderr.toString()}\n${tsc.stdout.toString()}`);
  }
}, 25_000);

afterAll(() => {
  if (oracleTmpDir.length > 0) {
    rmSync(oracleTmpDir, { recursive: true, force: true });
  }
});

describe('Self-dogfooding Canon specs: strict oracle build and live canon test', () => {
  test('generated dogfood TypeScript oracles compile strictly', () => {
    expect(oracleTmpDir.length).toBeGreaterThan(0);
  });

  test('canon test executes all repo specs, bound fns, SpecAdapters, concurrency, and witnesses', () => {
    const res = Bun.spawnSync({
      cmd: [process.execPath, join(ROOT, 'src/cli/bin.ts'), 'test', '--concurrency', '--replay-witnesses', 'tests/witnesses', '--json'],
      cwd: ROOT,
    });
    expect(res.exitCode).toBe(0);
    expect(JSON.parse(res.stdout.toString())).toEqual({ ok: true, diagnostics: [] });
  }, 240_000);

  test('co-located ts-app generated modules and canon.lock.json are fresh', () => {
    const chk = Bun.spawnSync({ cmd: [process.execPath, join(ROOT, 'src/cli/bin.ts'), 'codegen', '--target', 'ts', '--check'], cwd: ROOT });
    expect({ exitCode: chk.exitCode, err: chk.stderr.toString() }).toEqual({ exitCode: 0, err: '' });
  });
});
