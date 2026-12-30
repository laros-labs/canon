import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import {
  collectCodegenOutputDirs,
  DEFAULT_TS_STORE_DECIMAL_RUNTIME,
  GENERATED_LOCK_REL_PATH,
  parseCanonConfig,
  parseGeneratedLock,
} from '../src/core/index.ts';
import { buildCodegenTargetOptions, isRoutedCodegenTarget, splitCheckAndCodegenTargets } from '../src/cli/codegen-check.ts';
import { verifyCodegenOutputs, writeCodegenOutputs } from '../src/cli/generated-lock.ts';
import { resolveCliCodegenTarget } from '../src/cli/target-resolve.ts';
import { subcommandUsage } from '../src/cli/usage.ts';

const ROOT = resolve(import.meta.dirname, '..');
const BIN = join(ROOT, 'src', 'cli', 'bin.ts');
const TEMP_DIRS: string[] = [];

function makeTempWorkspace(files: Readonly<Record<string, string>>): string {
  const dir = mkdtempSync(join(tmpdir(), 'canon-v09-track3-cli-'));
  TEMP_DIRS.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(resolve(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

afterEach(() => {
  while (TEMP_DIRS.length > 0) {
    rmSync(TEMP_DIRS.pop()!, { recursive: true, force: true });
  }
});

describe('Canon 0.9 Track 3 — Option A [codegen.ts] / [codegen.python] store manifest parsing', () => {
  test('parses Option A ts/python store configs (incl. decimal_runtime: metior) and collects dirs', () => {
    const cfg = parseCanonConfig(`
[project]
spec_version = "1.0"
gen_dir = "generated"

[codegen.ts]
features = ["store"]
out_dir = "src/store"
exports = "auto"
store_file_suffix = ".repo.canon.ts"
int = "bigint"
bigint_types = ["SeqId", "SeqId", "RowVer"]
bigint_areas = ["locks", "locks"]
decimal_runtime = "metior"

[codegen.ts.areas]
locks = "packages/locks/store"

[codegen.ts.imports]
shared = "@acme/shared-store/"

[codegen.python]
features = ["store"]
out_dir = "py/store"
exports = "auto"
store_file_suffix = "_repo_canon.py"

[codegen.python.areas]
locks = "services/locks/store"
`);
    expect(cfg.codegen.ts?.features).toEqual(['store']);
    expect(cfg.codegen.ts?.out_dir).toBe('src/store');
    expect(cfg.codegen.ts?.exports).toBe('auto');
    expect(cfg.codegen.ts?.store_file_suffix).toBe('.repo.canon.ts');
    expect(cfg.codegen.ts?.decimal_runtime).toBe('metior');
    expect(cfg.codegen.ts?.bigint_types).toEqual(['SeqId', 'RowVer']);
    expect(cfg.codegen.ts?.bigint_areas).toEqual(['locks']);
    expect(cfg.codegen.ts?.areas).toEqual({ locks: 'packages/locks/store' });
    expect(cfg.codegen.ts?.imports).toEqual({ shared: '@acme/shared-store' });

    expect(cfg.codegen.python?.features).toEqual(['store']);
    expect(cfg.codegen.python?.out_dir).toBe('py/store');
    expect(cfg.codegen.python?.exports).toBe('auto');
    expect(cfg.codegen.python?.store_file_suffix).toBe('_repo_canon.py');
    expect(cfg.codegen.python?.areas).toEqual({ locks: 'services/locks/store' });

    expect(DEFAULT_TS_STORE_DECIMAL_RUNTIME).toBe('builtin');
    expect(collectCodegenOutputDirs(cfg)).toEqual(['generated', 'packages/locks/store', 'py/store', 'services/locks/store', 'src/store']);
  });

  test('preserves unknown custom codegen tables and rejects invalid built-in values', () => {
    expect(parseCanonConfig(`[codegen.ts_store]\nout_dir = "src/store"`).codegen.custom?.ts_store).toEqual({ out_dir: 'src/store' });
    expect(parseCanonConfig(`[codegen.py_store]\nout_dir = "py/store"`).codegen.custom?.py_store).toEqual({ out_dir: 'py/store' });
    const badConfigs = [
      `[codegen.ts]\nunknown_key = true`,
      `[codegen.ts]\nout_dir = "../escape"`,
      `[codegen.ts]\nstore_file_suffix = "store.ts"`,
      `[codegen.ts]\ndecimal_runtime = "decimaljs"`,
      `[codegen.ts]\nint = "float"`,
      `[codegen.ts.areas]\nlocks = "../bad"`,
      `[codegen.python]\nunknown_key = 1`,
      `[codegen.python]\nout_dir = "../escape"`,
      `[codegen.python]\nstore_file_suffix = ".store.py"`,
      `[codegen.python.areas]\nlocks = "/abs"`,
    ];
    for (const raw of badConfigs) {
      expect(() => parseCanonConfig(raw)).toThrow();
    }
  });
});

describe('Canon 0.9 Track 3 — CLI usage, Option A rejection, routing, and lockfile', () => {
  test('usage documents canonical ts and python targets with --features', () => {
    const codegenHelp = subcommandUsage('codegen');
    expect(codegenHelp).toContain('--features');
    expect(codegenHelp).toContain('ts');
    expect(codegenHelp).toContain('python');

    const checkHelp = subcommandUsage('check');
    expect(checkHelp).toContain('ts');
    expect(checkHelp).toContain('python');
  });

  test('rejects legacy ts-store/py-store names and gates ts/python behind --codegen', () => {
    for (const legacy of ['ts-store', 'store', 'ts-storeport', 'py-store', 'python-store', 'py-storeport']) {
      const res = resolveCliCodegenTarget(legacy);
      expect(res.ok).toBe(false);
      expect(res.resolution).toBe('res_unknown');
    }

    const withCodegen = splitCheckAndCodegenTargets(['ts', 'python'], true);
    expect(withCodegen).toEqual({ ok: true, analyzerTargets: ['ts', 'python'], skipTargetAnalysis: false });

    for (const target of ['ts-store', 'py-store']) {
      expect(splitCheckAndCodegenTargets([target], false).ok).toBe(false);
    }
  });

  test('routes ts and python and forwards decimal_runtime', () => {
    const cfg = parseCanonConfig(`
[project]
gen_dir = "gen"
[codegen.ts]
features = ["store"]
decimal_runtime = "metior"
areas = { locks = "pkg/locks/store" }
[codegen.python]
features = ["store"]
out_dir = "py/store"
`);
    const routed = buildCodegenTargetOptions(cfg, false);
    expect(routed['ts']?.defaultOutDir).toBe('gen');
    expect((routed['ts']?.codegen as { readonly decimal_runtime?: string }).decimal_runtime).toBe('metior');
    expect(isRoutedCodegenTarget('ts', routed, false)).toBe(true);
    expect(routed['python']?.defaultOutDir).toBeUndefined();
    expect(isRoutedCodegenTarget('python', routed, false)).toBe(true);

    const explicitOut = buildCodegenTargetOptions(cfg, true);
    expect(isRoutedCodegenTarget('ts', explicitOut, true)).toBe(false);
    expect(isRoutedCodegenTarget('python', explicitOut, true)).toBe(false);
    expect((explicitOut['ts']?.codegen as { readonly areas: Record<string, string> }).areas).toEqual({});
    expect((explicitOut['python']?.codegen as { readonly out_dir?: string }).out_dir).toBeUndefined();
  });

  test('lockfile records and verifies all 8 StorePort artifact suffixes under ts/python', () => {
    const ws = makeTempWorkspace({});
    const outputs = [
      {
        targetId: 'ts',
        files: [
          { path: 'src/store/locks.store.canon.ts', content: 'export interface LocksStorePort {}\n' },
          { path: 'src/store/locks.commands.canon.ts', content: 'export const cmd = 1;\n' },
          { path: 'src/store/locks.inmemory.canon.ts', content: 'export class InMemoryLocksStorePort {}\n' },
          { path: 'src/store/locks.adapter-hooks.canon.ts', content: 'export interface LocksAdapterHooks {}\n' },
        ],
      },
      {
        targetId: 'python',
        files: [
          { path: 'py/store/locks_store_canon.py', content: 'class LocksStorePort: ...\n' },
          { path: 'py/store/locks_commands_canon.py', content: 'async def cmd(): ...\n' },
          { path: 'py/store/locks_inmemory_canon.py', content: 'class InMemoryLocksStorePort: ...\n' },
          { path: 'py/store/locks_adapter_hooks_canon.py', content: 'class LocksAdapterHooks: ...\n' },
        ],
      },
    ];
    const resolveOut = (_targetId: string, rel: string): string => join(ws, rel);
    writeCodegenOutputs(outputs, resolveOut, ws, 'gen');

    const lock = parseGeneratedLock(readFileSync(join(ws, GENERATED_LOCK_REL_PATH), 'utf8'));
    expect(lock).not.toBeNull();
    expect(Object.keys(lock!.targets['ts'] ?? {}).sort()).toEqual([
      'src/store/locks.adapter-hooks.canon.ts',
      'src/store/locks.commands.canon.ts',
      'src/store/locks.inmemory.canon.ts',
      'src/store/locks.store.canon.ts',
    ]);
    expect(Object.keys(lock!.targets['python'] ?? {}).sort()).toEqual([
      'py/store/locks_adapter_hooks_canon.py',
      'py/store/locks_commands_canon.py',
      'py/store/locks_inmemory_canon.py',
      'py/store/locks_store_canon.py',
    ]);

    expect(verifyCodegenOutputs(outputs, resolveOut, ws, 'gen').diffs).toEqual([]);

    writeFileSync(join(ws, 'src/store/locks.commands.canon.ts'), '// drifted\n', 'utf8');
    const staleDiffs = verifyCodegenOutputs(outputs, resolveOut, ws, 'gen').diffs;
    expect(staleDiffs.some(d => d.startsWith('stale:') && d.includes('locks.commands.canon.ts'))).toBe(true);

    writeFileSync(join(ws, GENERATED_LOCK_REL_PATH), '{"version":1,"targets":{}}\n', 'utf8');
    const lockDiffs = verifyCodegenOutputs(outputs, resolveOut, ws, 'gen').diffs;
    expect(lockDiffs.some(d => d.startsWith('stale:') && d.includes('canon.lock.json'))).toBe(true);
  });
});

describe('Canon 0.9 Track 3 — CLI codegen & canon check --codegen end-to-end', () => {
  const sampleSpec = `canon 1.0

area locks

entity Record {
  key id: String
  var group_id: String
  var version: Int = 0
  index by_group(group_id)
}

state {
  var seq: Int = 0
}

pub action bump(id: String) -> Unit because "Bump record version with next_seq." {
  requires id != ""
  for each r: Record where r.id == id {
    r.version := next_seq(state.seq)
  }
}
`;

  test('canon codegen --target ts,python --features store emits routed StorePort files, updates lockfile, and passes check --codegen', () => {
    const ws = makeTempWorkspace({
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = "gen"
target = "typescript"

[codegen.ts]
features = ["store"]
out_dir = "src/store"

[codegen.python]
features = ["store"]
out_dir = "py/store"
`,
      'specs/locks.canon': sampleSpec,
    });

    const cgRes = spawnSync('bun', [BIN, 'codegen', '--target', 'ts,python', '--features', 'store'], { cwd: ws, encoding: 'utf8' });
    expect({ status: cgRes.status, err: cgRes.stderr }).toEqual({ status: 0, err: '' });

    const lockPath = join(ws, GENERATED_LOCK_REL_PATH);
    expect(existsSync(lockPath)).toBe(true);
    const lock = parseGeneratedLock(readFileSync(lockPath, 'utf8'));
    expect(lock).not.toBeNull();
    expect(Object.keys(lock!.targets['ts'] ?? {}).length).toBeGreaterThanOrEqual(4);
    expect(Object.keys(lock!.targets['python'] ?? {}).length).toBeGreaterThanOrEqual(4);

    const checkFlag = spawnSync('bun', [BIN, 'codegen', '--target', 'ts,python', '--features', 'store', '--check'], {
      cwd: ws,
      encoding: 'utf8',
    });
    expect({ status: checkFlag.status, err: checkFlag.stderr }).toEqual({ status: 0, err: '' });

    const canonCheckOk = spawnSync('bun', [BIN, 'check', '--codegen', '--json'], { cwd: ws, encoding: 'utf8' });
    expect({ status: canonCheckOk.status, err: canonCheckOk.stderr }).toEqual({ status: 0, err: '' });

    const firstTsRel = Object.keys(lock!.targets['ts']!)[0]!;
    writeFileSync(join(ws, firstTsRel), '// drifted\n', 'utf8');

    const staleCheck = spawnSync('bun', [BIN, 'check', '--codegen', '--json'], { cwd: ws, encoding: 'utf8' });
    expect(staleCheck.status).toBe(1);
    expect(staleCheck.stdout).toContain('E523');
  });
});
