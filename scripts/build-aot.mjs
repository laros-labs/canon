import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const EMBEDDED_WORKER_TS = resolve(ROOT, 'src/targets/ts/embedded-ts-worker.ts');
const WORKER_OUT = resolve(ROOT, 'build/ts-worker.mjs');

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

// Bundle self-contained TS worker (includes fast-check and Canon's pinned TypeScript 5.x for Node transpilation & tsconfig paths)
runOrThrow('bun', [
  'build',
  '--target=node',
  '--format=esm',
  '--minify',
  resolve(ROOT, 'src/targets/ts/ts-worker.ts'),
  '--outfile',
  WORKER_OUT,
]);

const workerCode = readFileSync(WORKER_OUT, 'utf8');
const stageDir = mkdtempSync(join(tmpdir(), 'canon-aot-stage-'));
try {
  // Stage CLI bundle in a temp dir using a Bun.build virtual onLoad plugin so tracked src/ is never modified in place.
  const bundleResult = await Bun.build({
    entrypoints: [resolve(ROOT, 'src/cli/bin.ts')],
    outdir: stageDir,
    target: 'bun',
    format: 'esm',
    naming: 'bin.mjs',
    plugins: [
      {
        name: 'canon-embedded-ts-worker',
        setup(build) {
          build.onLoad({ filter: /embedded-ts-worker\.ts$/ }, args => {
            if (resolve(args.path) !== EMBEDDED_WORKER_TS) return undefined;
            return {
              contents: `// Virtual module populated during build:aot by scripts/build-aot.mjs.\nexport const EMBEDDED_TS_WORKER: string | null = ${JSON.stringify(workerCode)};\n`,
              loader: 'ts',
            };
          });
        },
      },
    ],
  });
  if (!bundleResult.success) {
    const msgs = bundleResult.logs.map(l => l.message).join('\n');
    throw new Error(`Bun.build staging failed:\n${msgs}`);
  }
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
    join(stageDir, 'bin.mjs'),
    '--outfile',
    outfile,
  ]);
} finally {
  rmSync(stageDir, { recursive: true, force: true });
}
