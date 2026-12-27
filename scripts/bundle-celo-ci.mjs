import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const celoPkgPath = join(repoRoot, 'node_modules', '@laros', 'celo', 'package.json');
if (!existsSync(celoPkgPath)) {
  throw new Error(`Cannot locate @laros/celo/package.json at "${celoPkgPath}".`);
}

const pkg = JSON.parse(readFileSync(celoPkgPath, 'utf8'));
const ciExport = pkg.exports?.['./ci'];
const relEntry =
  typeof ciExport === 'string' ? ciExport : (ciExport?.default ?? ciExport?.bun ?? './dist/ci/index.js');
const entryPath = resolve(dirname(celoPkgPath), relEntry);
if (!existsSync(entryPath)) {
  throw new Error(`Cannot locate @laros/celo/ci entry at "${entryPath}".`);
}

const outFile = join(repoRoot, 'dist', 'cli', 'celo-ci.bundle.js');
mkdirSync(dirname(outFile), { recursive: true });
execFileSync('bun', ['build', '--target=node', '--format=esm', entryPath, '--outfile', outFile], {
  stdio: 'inherit',
  cwd: repoRoot,
});
