import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DEFAULT_CANON_CONFIG } from '../src/core/config.ts';
import { runWorkspaceSecretScanWithCelo, type CeloCiModule } from '../src/cli/secret-scan.ts';

const BIN = resolve(import.meta.dir, '../src/cli/bin.ts');
const tempDirs: string[] = [];

function makeTempWorkspace(files: Record<string, string | Uint8Array>): string {
  const dir = mkdtempSync(join(tmpdir(), 'canon-celo-'));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(resolve(abs, '..'), { recursive: true });
    writeFileSync(abs, content);
  }
  return dir;
}

function runCanon(cwd: string, args: readonly string[]) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8' });
}

function runGit(cwd: string, args: readonly string[]) {
  const res = spawnSync('git', [...args], { cwd, encoding: 'utf8' });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout;
}

function fakeGhToken(seed: string): string {
  // Dynamically constructed so zero static secret literals live in tests.
  return ['gh', 'p_', seed.repeat(36).slice(0, 36)].join('');
}

function fakeAwsKey(seed: string): string {
  return ['AK', 'IA', seed.toUpperCase().repeat(16).slice(0, 16)].join('');
}

const FINGERPRINT_RE = /\[fingerprint: ([0-9a-f]{64})\]/;
const CLEAN_SPEC = 'canon 0.8\narea sample\nrule id(x: Int) -> Int because "Identity." = x\n';

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('hygiene.scan_secrets (@laros/celo/ci)', () => {
  test('(a) detects secret in source and .canon files with exit 1, masked preview, and zero raw secret leak', () => {
    const srcToken = fakeGhToken('Ab12');
    const specToken = fakeAwsKey('Z9X8');
    const dir = makeTempWorkspace({
      'canon.toml': '[project]\nspec_version = "0.8"\n[hygiene]\nscan_secrets = true\n',
      'specs/sample.canon': `canon 0.8\narea sample\n-- leaked ${specToken}\nrule id(x: Int) -> Int because "Identity." = x\n`,
      'src/app.ts': `export const token = "${srcToken}";\n`,
    });

    const human = runCanon(dir, ['check']);
    expect(human.status).toBe(1);
    expect(human.stderr).toContain('E527');
    expect(human.stderr).toContain('[REDACTED:');
    expect(human.stderr).toContain('fingerprint:');
    expect(human.stdout).not.toContain(srcToken);
    expect(human.stderr).not.toContain(srcToken);
    expect(human.stdout).not.toContain(specToken);
    expect(human.stderr).not.toContain(specToken);

    const jsonRes = runCanon(dir, ['check', '--json']);
    expect(jsonRes.status).toBe(1);
    expect(jsonRes.stdout).not.toContain(srcToken);
    expect(jsonRes.stderr).not.toContain(srcToken);
    expect(jsonRes.stdout).not.toContain(specToken);
    const diags = JSON.parse(jsonRes.stdout) as Array<{ code: string; file: string; message: string }>;
    const e527s = diags.filter(d => d.code === 'E527');
    expect(e527s.map(d => d.file).sort()).toEqual(['specs/sample.canon', 'src/app.ts']);
    for (const d of e527s) expect(d.message).toMatch(FINGERPRINT_RE);
  });

  test('(b) allowlist_fingerprints suppresses exact finding without storing raw secret', () => {
    const tokenA = fakeGhToken('Cd34');
    const tokenB = fakeGhToken('Ef56');
    const dir = makeTempWorkspace({
      'canon.toml': '[project]\nspec_version = "0.8"\n[hygiene]\nscan_secrets = true\n',
      'specs/sample.canon': CLEAN_SPEC,
      'src/a.ts': `export const a = "${tokenA}";\n`,
    });

    const initial = runCanon(dir, ['check', '--json']);
    expect(initial.status).toBe(1);
    const diags = JSON.parse(initial.stdout) as Array<{ code: string; message: string }>;
    const fp = FINGERPRINT_RE.exec(diags[0]!.message)?.[1];
    expect(fp).toBeDefined();

    writeFileSync(
      join(dir, 'canon.toml'),
      `[project]\nspec_version = "0.8"\n[hygiene]\nscan_secrets = true\n[hygiene.secrets]\nallowlist_fingerprints = ["${fp}"]\n`,
    );
    expect(runCanon(dir, ['check']).status).toBe(0);

    // Different secret still fails.
    writeFileSync(join(dir, 'src/b.ts'), `export const b = "${tokenB}";\n`);
    const second = runCanon(dir, ['check', '--json']);
    expect(second.status).toBe(1);
    expect(second.stdout).not.toContain(tokenB);
    const secondDiags = JSON.parse(second.stdout) as Array<{ code: string; file: string }>;
    expect(secondDiags.filter(d => d.code === 'E527').map(d => d.file)).toEqual(['src/b.ts']);
  });

  test('(c) catches forbidden filenames including binary .p12, .env, and dangling .age symlink while allowing .env.example/.env.test', () => {
    const dir = makeTempWorkspace({
      'canon.toml': '[project]\nspec_version = "0.8"\n[hygiene]\nscan_secrets = true\n',
      'specs/sample.canon': CLEAN_SPEC,
      '.env': 'PORT=3000\n',
      '.env.example': 'PORT=3000\n',
      '.env.test': 'PORT=3001\n',
      'certs/dev.p12': new Uint8Array([0x00, 0x30, 0x82, 0x01, 0x02]),
    });
    symlinkSync(join(dir, 'missing-target.age'), join(dir, 'backup.age'));

    const res = runCanon(dir, ['check', '--json']);
    expect(res.status).toBe(1);
    const diags = JSON.parse(res.stdout) as Array<{ code: string; file: string }>;
    const files = diags
      .filter(d => d.code === 'E527')
      .map(d => d.file)
      .sort();
    expect(files).toEqual(['.env', 'backup.age', 'certs/dev.p12']);
  });

  test('(d) scan_secrets = false (default) skips scanning with zero errors even when secrets and .env exist', () => {
    const token = fakeGhToken('Gh78');
    const dir = makeTempWorkspace({
      'canon.toml': '[project]\nspec_version = "0.8"\n',
      'specs/sample.canon': CLEAN_SPEC,
      '.env': 'PORT=3000\n',
      'src/app.ts': `export const token = "${token}";\n`,
    });

    const res = runCanon(dir, ['check']);
    expect(res.status).toBe(0);
    expect(res.stderr).not.toContain('E527');
  });

  test('(e) rejects non-64-hex allowlist_fingerprints entries in canon.toml', () => {
    const rawSecret = fakeGhToken('Ij90');
    const dir = makeTempWorkspace({
      'canon.toml': `[project]\nspec_version = "0.8"\n[hygiene]\nscan_secrets = true\n[hygiene.secrets]\nallowlist_fingerprints = ["${rawSecret}"]\n`,
      'specs/sample.canon': CLEAN_SPEC,
    });

    const res = runCanon(dir, ['check']);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain('64-hex');
  });

  test('(f) --changed scans unified diff + untracked files and ignores unchanged tracked secrets', () => {
    const oldToken = fakeGhToken('Kl12');
    const newToken = fakeGhToken('Mn34');
    const dir = makeTempWorkspace({
      'canon.toml': '[project]\nspec_version = "0.8"\n[hygiene]\nscan_secrets = true\n',
      'specs/sample.canon': CLEAN_SPEC,
      'src/old.ts': `export const legacy = "${oldToken}";\n`,
    });
    runGit(dir, ['init']);
    runGit(dir, ['config', 'user.email', 'test@example.com']);
    runGit(dir, ['config', 'user.name', 'Test']);
    runGit(dir, ['add', '.']);
    runGit(dir, ['commit', '-m', 'init']);

    expect(runCanon(dir, ['check', '--changed']).status).toBe(0);

    writeFileSync(join(dir, 'src/added.ts'), `export const added = "${newToken}";\n`);
    // Also modify an existing tracked file to exercise scanUnifiedDiff on added lines.
    const diffToken = fakeAwsKey('Qp56');
    writeFileSync(join(dir, 'src/old.ts'), `export const legacy = "${oldToken}";\nexport const fresh = "${diffToken}";\n`);
    mkdirSync(join(dir, 'certs'), { recursive: true });
    writeFileSync(join(dir, 'certs/new.p12'), new Uint8Array([0x00, 0x01, 0x02]));
    const res = runCanon(dir, ['check', '--changed', '--json']);
    expect(res.status).toBe(1);
    expect(res.stdout).not.toContain(newToken);
    expect(res.stderr).not.toContain(newToken);
    expect(res.stdout).not.toContain(diffToken);
    expect(res.stderr).not.toContain(diffToken);
    expect(res.stdout).not.toContain(oldToken);
    const diags = JSON.parse(res.stdout) as Array<{ code: string; file: string; span: { start: { line: number } } }>;
    const e527s = diags.filter(d => d.code === 'E527');
    expect(e527s.map(d => d.file).sort()).toEqual(['certs/new.p12', 'src/added.ts', 'src/old.ts']);
    expect(e527s.find(d => d.file === 'src/old.ts')?.span.start.line).toBe(2);
  });

  test('(g) catches CredentialRulesInvalid from @laros/celo and returns actionable Node 24+/Bun error', () => {
    const dir = makeTempWorkspace({ 'specs/sample.canon': CLEAN_SPEC, 'src/app.ts': 'export const ok = 1;\n' });
    const stubCelo: CeloCiModule = {
      forbiddenName: () => undefined,
      scanFiles: () => {
        const err = new Error('Invalid regular expression flags');
        err.name = 'CredentialRulesInvalid';
        throw err;
      },
      scanUnifiedDiff: () => ({ findings: [] }) as unknown as ReturnType<CeloCiModule['scanUnifiedDiff']>,
    };
    const res = runWorkspaceSecretScanWithCelo(
      { workspaceRoot: dir, hygiene: { ...DEFAULT_CANON_CONFIG.hygiene, scan_secrets: true } },
      stubCelo,
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain('Node 24+');
      expect(res.error).toContain('Bun');
    }
  });
});
