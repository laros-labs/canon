import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { checkProgram, DEFAULT_CANON_CONFIG, parse, type ProgramEnv } from '../../src/core/index.ts';

const ROOT = join(import.meta.dir, '../..');
export const CANON_BIN = join(ROOT, 'src/cli/bin.ts');
const TSC_BIN = join(ROOT, 'node_modules/typescript/bin/tsc');

export function memoCase(fn: (caseName: string) => boolean): (caseName: string) => boolean {
  const cache = new Map<string, boolean>();
  return (caseName: string): boolean => {
    if (cache.has(caseName)) return cache.get(caseName)!;
    let ok = false;
    try {
      ok = fn(caseName);
    } catch (err) {
      console.error(`[v089-enum-companions] case "${caseName}" threw:`, err);
      ok = false;
    }
    if (!ok) console.error(`[v089-enum-companions] case "${caseName}" returned false`);
    cache.set(caseName, ok);
    return ok;
  };
}

export function withTempDir<T>(prefix: string, files: Record<string, string>, fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), `canon-v089-${prefix}-`));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = join(dir, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content, 'utf8');
    }
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function checkSpecsProgram(files: readonly { readonly path: string; readonly content: string }[]): ProgramEnv {
  const inputs = files.map(f => {
    const parsed = parse(f.content, f.path);
    if (parsed.diagnostics.length > 0 || parsed.ast === null) {
      throw new Error(`Parse failed for ${f.path}: ${parsed.diagnostics.map(d => d.message).join('; ')}`);
    }
    return { file: f.path, ast: parsed.ast };
  });
  const checked = checkProgram(inputs, { strictImportsOnly: true });
  const errs = checked.diagnostics.filter(d => d.severity === 'error');
  if (errs.length > 0) {
    throw new Error(`Check failed: ${errs.map(d => `${d.code}:${d.message}`).join('; ')}`);
  }
  return checked.program;
}

export function runTscStrictDecl(
  dir: string,
  includeGlob = '**/*.ts',
  emitDtsDir = 'dts-out',
): { readonly ok: boolean; readonly output: string } {
  const tsconfigPath = join(dir, 'tsconfig.v089.json');
  writeFileSync(
    tsconfigPath,
    JSON.stringify({
      compilerOptions: {
        strict: true,
        declaration: true,
        emitDeclarationOnly: true,
        outDir: emitDtsDir,
        noUncheckedIndexedAccess: true,
        allowImportingTsExtensions: true,
        verbatimModuleSyntax: true,
        erasableSyntaxOnly: true,
        noUnusedLocals: true,
        skipLibCheck: true,
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'bundler',
      },
      include: [includeGlob],
    }),
    'utf8',
  );
  const res = spawnSync(process.execPath, [TSC_BIN, '--project', tsconfigPath], { cwd: dir, encoding: 'utf8', timeout: 20_000 });
  return { ok: res.status === 0, output: `${res.stdout}\n${res.stderr}`.trim() };
}

export function runBunVerify(dir: string, relEntry: string): string {
  const res = spawnSync(process.execPath, ['run', join(dir, relEntry)], { cwd: dir, encoding: 'utf8', timeout: 20_000 });
  if (res.status !== 0) {
    throw new Error(`bun run ${relEntry} failed (${res.status}): ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

export function runCanonCli(
  dir: string,
  args: readonly string[],
): { readonly status: number; readonly stdout: string; readonly stderr: string } {
  const res = spawnSync(process.execPath, [CANON_BIN, ...args], { cwd: dir, encoding: 'utf8', timeout: 30_000 });
  return { status: res.status ?? 1, stdout: res.stdout, stderr: res.stderr };
}

export function readDts(dir: string, relPath: string): string {
  return readFileSync(join(dir, 'dts-out', relPath), 'utf8');
}

export { DEFAULT_CANON_CONFIG };
