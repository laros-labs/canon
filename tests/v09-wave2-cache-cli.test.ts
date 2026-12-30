import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { CeloCiFileInput } from '@laros/celo/ci';
import { checkProgram, DEFAULT_CANON_CONFIG, parse, parseCanonConfig, type SemType } from '../src/core/index.ts';
import { computeTargetBoundariesCacheKey } from '../src/cli/check-cache.ts';
import { serializeSemTypeStructural } from '../src/cli/check-cache-surface.ts';
import { formatSecretScanError, runWorkspaceSecretScanWithCelo, type CeloCiModule } from '../src/cli/secret-scan.ts';
import { subcommandUsage } from '../src/cli/args.ts';
import { collectWorkspaceTargetFiles, readGitCanonConfig, resolveCliWorkspaceConfig } from '../src/cli/workspace.ts';

const REPO_ROOT = join(import.meta.dir, '..');
const createdDirs: string[] = [];

function makeTmpDir(prefix: string, files: Record<string, string> = {}): string {
  const dir = mkdtempSync(`/tmp/w2-cli-${prefix}-`);
  createdDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

function git(cwd: string, args: readonly string[]): void {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  }
}

function initGitRepo(dir: string): void {
  git(dir, ['init', '-q']);
  git(dir, ['config', 'user.email', 'test@laros.local']);
  git(dir, ['config', 'user.name', 'Canon Test']);
  git(dir, ['add', '.']);
  git(dir, ['commit', '-q', '-m', 'init']);
}

function runCli(args: readonly string[], cwd: string) {
  return spawnSync('bun', [join(REPO_ROOT, 'src', 'cli', 'bin.ts'), ...args], { cwd, encoding: 'utf8' });
}

function parseAndCheck(specText: string, file = 'specs/demo.canon') {
  const p = parse(specText, file);
  expect(p.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  const c = checkProgram([{ file, ast: p.ast! }], { skipRuntimeChecks: true });
  expect(c.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  return c.program;
}

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Wave 2 — Cache, Secret-Scan, Workspace & CLI', () => {
  test('K-P0-1: structural boundary cache key detects record, enum, union, refined_alias, refined, decimal, lenBounds, and cycles', () => {
    const ws = makeTmpDir('kp01');
    const cfg = DEFAULT_CANON_CONFIG;

    const pRec1 = parseAndCheck(`
canon 1.0
area demo
record Item {
  id: String
  qty: Int
} where self.qty > 0
`);
    const pRec2 = parseAndCheck(`
canon 1.0
area demo
record Item {
  id: String
  qty: Int
} where self.qty > 10
`);
    const pRec3 = parseAndCheck(`
canon 1.0
area demo
record Item {
  id: String
  qty: Decimal(10, 2)
}
`);
    const kRec1 = computeTargetBoundariesCacheKey('ts', cfg, ws, [], pRec1);
    const kRec2 = computeTargetBoundariesCacheKey('ts', cfg, ws, [], pRec2);
    const kRec3 = computeTargetBoundariesCacheKey('ts', cfg, ws, [], pRec3);
    expect(kRec1).not.toBe(kRec2);
    expect(kRec1).not.toBe(kRec3);

    const pEnum1 = parseAndCheck(`
canon 1.0
area demo
enum Status = open | closed
`);
    const pEnum2 = parseAndCheck(`
canon 1.0
area demo
enum Status = open | closed | archived
`);
    expect(computeTargetBoundariesCacheKey('ts', cfg, ws, [], pEnum1)).not.toBe(computeTargetBoundariesCacheKey('ts', cfg, ws, [], pEnum2));

    const pAlias1 = parseAndCheck(`
canon 1.0
area demo
type PosInt = Int where self > 0
`);
    const pAlias2 = parseAndCheck(`
canon 1.0
area demo
type PosInt = Int where self > 5
`);
    expect(computeTargetBoundariesCacheKey('ts', cfg, ws, [], pAlias1)).not.toBe(
      computeTargetBoundariesCacheKey('ts', cfg, ws, [], pAlias2),
    );

    // Cycle-safety check on recursive SemType
    const recFields = new Map<string, SemType>();
    const recNode: SemType = { kind: 'record', area: 'demo', name: 'TreeNode', isRec: true, fields: recFields };
    recFields.set('value', { kind: 'decimal', precision: 12, scale: 4 });
    recFields.set('next', { kind: 'option', elem: recNode });
    recFields.set('tags', {
      kind: 'list',
      elem: { kind: 'refined', base: 'string', min: 1, max: 16, pattern: '^[a-z]+$' },
      lenBounds: { min: 1, max: 5 },
    });
    const serialized = serializeSemTypeStructural(recNode);
    expect(serialized).toContain('cycle(record:demo::TreeNode)');
    expect(serialized).toContain('decimal(12,4)');
    expect(serialized).toContain('len=1..5');
    expect(serialized).toContain('^[a-z]+$');
  });

  test('K-P0-2: computeTargetBoundariesCacheKey tracks .d.ts/.js, gen_dir bound files, nested tsconfig, and tsconfig extends', () => {
    const ws = makeTmpDir('kp02', {
      'tsconfig.base.json': JSON.stringify({ compilerOptions: { strict: true } }),
      'tsconfig.json': JSON.stringify({ extends: './tsconfig.base.json', compilerOptions: { target: 'ES2022' } }),
      'packages/sub/tsconfig.sub.json': JSON.stringify({ compilerOptions: { module: 'ESNext' } }),
      'src/ambient.d.ts': 'declare const X: number;\n',
      'src/helper.mjs': 'export const h = 1;\n',
      'gen/bound_fn.ts': 'export function calc(x: number) { return x + 1; }\n',
    });
    const cfg = parseCanonConfig(`
[project]
specs_dir = "specs"
gen_dir = "gen"
`);
    const program = parseAndCheck(
      `
canon 1.0
area math
binds fn calc = "gen/bound_fn.ts"::calc
pub rule calc(x: Int) -> Int because "Add one." = x + 1
`,
      'specs/math.canon',
    );
    const files = collectWorkspaceTargetFiles(ws, cfg.project.gen_dir, 'ts');
    const k0 = computeTargetBoundariesCacheKey('ts', cfg, ws, files, program);

    // 1. Editing .d.ts invalidates key
    writeFileSync(join(ws, 'src/ambient.d.ts'), 'declare const X: string;\n');
    const k1 = computeTargetBoundariesCacheKey('ts', cfg, ws, files, program);
    expect(k1).not.toBe(k0);

    // 2. Editing .mjs invalidates key
    writeFileSync(join(ws, 'src/helper.mjs'), 'export const h = 2;\n');
    const k2 = computeTargetBoundariesCacheKey('ts', cfg, ws, files, program);
    expect(k2).not.toBe(k1);

    // 3. Editing bound file inside gen_dir invalidates key
    writeFileSync(join(ws, 'gen/bound_fn.ts'), 'export function calc(x: number) { return x + 2; }\n');
    const k3 = computeTargetBoundariesCacheKey('ts', cfg, ws, files, program);
    expect(k3).not.toBe(k2);

    // 4. Editing nested tsconfig invalidates key
    writeFileSync(join(ws, 'packages/sub/tsconfig.sub.json'), JSON.stringify({ compilerOptions: { module: 'NodeNext' } }));
    const k4 = computeTargetBoundariesCacheKey('ts', cfg, ws, files, program);
    expect(k4).not.toBe(k3);

    // 5. Editing extends-resolved base tsconfig invalidates key
    writeFileSync(join(ws, 'tsconfig.base.json'), JSON.stringify({ compilerOptions: { strict: false } }));
    const k5 = computeTargetBoundariesCacheKey('ts', cfg, ws, files, program);
    expect(k5).not.toBe(k4);
  });

  test('Warm secret-scan cache skips unchanged clean files, invalidates on edit/version, and honors noCache', () => {
    const ws = makeTmpDir('sec-cache', { 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': 'export const b = 2;\n' });
    const hygiene = { ...DEFAULT_CANON_CONFIG.hygiene, scan_secrets: true };
    const scannedBatches: string[][] = [];
    const spyCelo: CeloCiModule = {
      forbiddenName: f => (f.endsWith('.env') ? 'forbidden_env' : undefined),
      scanFiles: (files: readonly CeloCiFileInput[]) => {
        scannedBatches.push(files.map(f => f.path).sort());
        return { findings: [], scannedFiles: files.length, skippedFiles: 0 } as ReturnType<CeloCiModule['scanFiles']>;
      },
      scanUnifiedDiff: () => ({ findings: [], scannedFiles: 0, skippedFiles: 0 }) as ReturnType<CeloCiModule['scanUnifiedDiff']>,
    };

    // Cold scan: scans both files and writes cache
    const r1 = runWorkspaceSecretScanWithCelo({ workspaceRoot: ws, hygiene, celoVersion: '0.1.1' }, spyCelo);
    expect(r1.ok).toBe(true);
    expect(scannedBatches).toEqual([['src/a.ts', 'src/b.ts']]);
    expect(existsSync(join(ws, '.canon', 'cache', 'secret-scan-v1.json'))).toBe(true);

    // Warm scan: skips both unchanged clean files (scanFiles not even called)
    const r2 = runWorkspaceSecretScanWithCelo({ workspaceRoot: ws, hygiene, celoVersion: '0.1.1' }, spyCelo);
    expect(r2.ok).toBe(true);
    expect(scannedBatches.length).toBe(1);

    // Edit one file: re-scans only src/b.ts
    writeFileSync(join(ws, 'src/b.ts'), 'export const b = 99;\n');
    const r3 = runWorkspaceSecretScanWithCelo({ workspaceRoot: ws, hygiene, celoVersion: '0.1.1' }, spyCelo);
    expect(r3.ok).toBe(true);
    expect(scannedBatches[1]).toEqual(['src/b.ts']);

    // Celo version change invalidates cache: re-scans all
    const r4 = runWorkspaceSecretScanWithCelo({ workspaceRoot: ws, hygiene, celoVersion: '0.2.0' }, spyCelo);
    expect(r4.ok).toBe(true);
    expect(scannedBatches[2]).toEqual(['src/a.ts', 'src/b.ts']);

    // noCache bypasses cache: re-scans all
    const r5 = runWorkspaceSecretScanWithCelo({ workspaceRoot: ws, hygiene, celoVersion: '0.2.0', noCache: true }, spyCelo);
    expect(r5.ok).toBe(true);
    expect(scannedBatches[3]).toEqual(['src/a.ts', 'src/b.ts']);

    // Actionable Node 24+ error formatting on RegExp modifier SyntaxError
    const msg = formatSecretScanError(new SyntaxError('Invalid regular expression: /(?i:abc)/: Invalid group'));
    expect(msg).toContain('Node 24+');
    expect(msg).toContain('>=24.0.0');
  });

  test('P1: workspace --changed secret scan scopes via --relative and skips nested canon.toml subdirs', () => {
    const ws = makeTmpDir('sec-changed', {
      'canon.toml': '[workspace]\nmembers = ["packages/*"]\n[hygiene.secrets]\nenabled = true\n',
      'src/root.ts': 'export const r = 1;\n',
      'packages/sub/canon.toml': 'extends = "//"\n',
      'packages/sub/src/sub.ts': 'export const s = 1;\n',
    });
    initGitRepo(ws);

    // Add untracked .env inside nested member and modify root file
    writeFileSync(join(ws, 'packages/sub/.env'), 'SECRET=1\n');
    writeFileSync(join(ws, 'src/root.ts'), 'export const r = 2;\n');

    const seenPaths: string[] = [];
    const seenDiffs: string[] = [];
    const spyCelo: CeloCiModule = {
      forbiddenName: f => (f.endsWith('.env') ? 'forbidden_env' : undefined),
      scanFiles: files => {
        for (const f of files) seenPaths.push(f.path);
        return { findings: [], scannedFiles: files.length, skippedFiles: 0 } as ReturnType<CeloCiModule['scanFiles']>;
      },
      scanUnifiedDiff: diff => {
        seenDiffs.push(diff);
        return { findings: [], scannedFiles: 0, skippedFiles: 0 } as ReturnType<CeloCiModule['scanUnifiedDiff']>;
      },
    };
    const hygiene = { ...DEFAULT_CANON_CONFIG.hygiene, scan_secrets: true };

    // Root --changed scan skips packages/sub/.env
    const rootRes = runWorkspaceSecretScanWithCelo({ workspaceRoot: ws, hygiene, changedBaseRef: 'HEAD' }, spyCelo);
    expect(rootRes.ok).toBe(true);
    expect(seenPaths.some(p => p.includes('packages/sub'))).toBe(false);

    // Member --changed scan sees .env relative to member dir (not packages/sub/.env) and excludes root diff
    seenPaths.length = 0;
    seenDiffs.length = 0;
    const subRes = runWorkspaceSecretScanWithCelo({ workspaceRoot: join(ws, 'packages/sub'), hygiene, changedBaseRef: 'HEAD' }, spyCelo);
    expect(subRes.ok).toBe(true);
    expect(seenPaths).toContain('.env');
    expect(seenDiffs.join('\n')).not.toContain('src/root.ts');
  });

  test('P1: subdir cwd walks up to git root canon.toml, never walks outside non-git /tmp dir, and -p rebases positional files', () => {
    // 1. Non-git temp dir: must NOT walk up to parent canon.toml
    const nonGit = makeTmpDir('nogit', { 'canon.toml': '[project]\nspecs_dir = "specs"\n', 'nested/deep/file.txt': 'hello\n' });
    const noGitCfg = resolveCliWorkspaceConfig([], join(nonGit, 'nested/deep'));
    expect(noGitCfg.ok).toBe(true);
    if (noGitCfg.ok) expect(noGitCfg.hasConfigFile).toBe(false);

    // 2. Git repo: walks up to nearest canon.toml within git repo
    const gitWs = makeTmpDir('git-subdir', {
      'canon.toml': '[workspace]\nmembers = ["packages/*"]\n[codec]\nint = "bigint"\n',
      'packages/celo/canon.toml': 'extends = "//"\n[project]\nspecs_dir = "specs"\n',
      'packages/celo/specs/celo.canon': 'canon 1.0\narea celo\npub rule is_positive(x: Int) -> Bool because "Positive." = x > 0\n',
      'packages/celo/src/deep/placeholder.ts': 'export const ok = true;\n',
    });
    initGitRepo(gitWs);

    const subCfg = resolveCliWorkspaceConfig([], join(gitWs, 'packages/celo/src/deep'));
    expect(subCfg.ok).toBe(true);
    if (subCfg.ok) {
      expect(subCfg.hasConfigFile).toBe(true);
      expect(subCfg.workspaceRoot).toBe(join(gitWs, 'packages/celo'));
      expect(subCfg.config.codec.int).toBe('bigint');
    }

    // 3. readGitCanonConfig resolves extends = "//" from git ref
    const gitBaseCfg = readGitCanonConfig(join(gitWs, 'packages/celo'), 'HEAD', DEFAULT_CANON_CONFIG);
    expect(gitBaseCfg.ok).toBe(true);
    if (gitBaseCfg.ok) expect(gitBaseCfg.config.codec.int).toBe('bigint');

    // 4. -p path rebasing: root-relative positional file arg works with -p
    const cliRes = runCli(['check', '-p', 'packages/celo', 'packages/celo/specs/celo.canon'], gitWs);
    expect(cliRes.status).toBe(0);
    expect(cliRes.stdout).toContain('1 file(s) ok');
  });

  test('P2: usage lists json-schema and canon exports handles nested TS dirs and Python .py areas', () => {
    expect(subcommandUsage('codegen')).toContain('json-schema');

    const ws = makeTmpDir('exports-p2', {
      'canon.toml': '[project]\nspecs_dir = "specs"\n',
      'specs/nested_ts.canon': 'canon 1.0\narea nested_ts\nowns code "src/ts_pkg"\n',
      'src/ts_pkg/sub/calc.ts': '/** Adds two numbers. */\nexport function addNums(a: number, b: number): number { return a + b; }\n',
      'specs/py_area.canon': 'canon 1.0\narea py_area\nowns code "py_pkg"\n',
      'py_pkg/core/math_ops.py':
        'def compute_total(a: int, b: int) -> int:\n    """Compute sum of inputs."""\n    return a + b\n\ndef _internal():\n    return 0\n\nclass Ledger:\n    """In-memory ledger."""\n    pass\n',
    });

    const tsOut = runCli(['exports', '--area', 'nested_ts', '--json'], ws);
    expect(tsOut.status).toBe(0);
    const tsJson = JSON.parse(tsOut.stdout) as { entries: { file: string; name: string; signature: string; doc: string }[] };
    expect(tsJson.entries.some(e => e.name === 'addNums' && e.file.endsWith('src/ts_pkg/sub/calc.ts'))).toBe(true);

    const pyOut = runCli(['exports', '--area', 'py_area', '--json'], ws);
    expect(pyOut.status).toBe(0);
    const pyJson = JSON.parse(pyOut.stdout) as { entries: { file: string; name: string; signature: string; doc: string }[] };
    expect(pyJson.entries.some(e => e.name === 'compute_total' && e.doc === 'Compute sum of inputs.')).toBe(true);
    expect(pyJson.entries.some(e => e.name === 'Ledger' && e.doc === 'In-memory ledger.')).toBe(true);
    expect(pyJson.entries.some(e => e.name === '_internal')).toBe(false);
  });
});
