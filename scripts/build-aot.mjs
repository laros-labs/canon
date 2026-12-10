import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const EMBEDDED_WORKER_TS = resolve(ROOT, 'src/targets/ts/embedded-ts-worker.ts');
const WORKER_OUT = resolve(ROOT, 'build/ts-worker.mjs');
const ORIGINAL_STUB = readFileSync(EMBEDDED_WORKER_TS, 'utf8');

function runOrThrow(cmd, args) {
  const res = spawnSync(cmd, args, { cwd: ROOT, stdio: 'inherit' });
  if (res.status !== 0) {
    throw new Error(`Command failed (${res.status}): ${cmd} ${args.join(' ')}`);
  }
}

const extraArgs = process.argv.slice(2);
const outIdx = extraArgs.indexOf('--outfile');
const outfile = outIdx >= 0 && extraArgs[outIdx + 1] ? extraArgs[outIdx + 1] : 'build/canon';
const passThrough = extraArgs.filter((_, i) => i !== outIdx && i !== outIdx + 1);

mkdirSync(resolve(ROOT, 'build'), { recursive: true });
runOrThrow(process.execPath, [resolve(ROOT, 'scripts/sync-embedded-docs.mjs')]);

// Bundle self-contained TS worker (fast-check included; user repos run in their own bun/node subprocess)
runOrThrow('bun', [
  'build',
  '--target=node',
  '--format=esm',
  '--minify',
  '--external=typescript',
  resolve(ROOT, 'src/targets/ts/ts-worker.ts'),
  '--outfile',
  WORKER_OUT,
]);

const workerCode = readFileSync(WORKER_OUT, 'utf8');
try {
  writeFileSync(
    EMBEDDED_WORKER_TS,
    `// Auto-populated during build:aot by scripts/build-aot.mjs.\nexport const EMBEDDED_TS_WORKER: string | null = ${JSON.stringify(workerCode)};\n`,
    'utf8',
  );
  runOrThrow('bun', [
    'build',
    '--compile',
    '--aot',
    '--aot-allow-code-from-disk',
    '--trim',
    '--no-compile-function-source',
    '--no-compile-autoload-dotenv',
    '--no-compile-autoload-bunfig',
    ...passThrough,
    resolve(ROOT, 'src/cli/bin.ts'),
    '--outfile',
    outfile,
  ]);
} finally {
  writeFileSync(EMBEDDED_WORKER_TS, ORIGINAL_STUB, 'utf8');
}
