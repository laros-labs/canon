import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import {
  collectCodegenOutputDirs,
  DEFAULT_PY_STORE_FILE_SUFFIX,
  DEFAULT_PY_STORE_PUB_ONLY,
  DEFAULT_TS_STORE_DECIMAL_RUNTIME,
  DEFAULT_TS_STORE_FILE_SUFFIX,
  DEFAULT_TS_STORE_PUB_ONLY,
  GENERATED_LOCK_REL_PATH,
  parseCanonConfig,
  parseGeneratedLock,
} from '../src/core/index.ts';
import {
  buildCodegenTargetOptions,
  isRoutedCodegenTarget,
  mapCodegenTargetAlias,
  splitCheckAndCodegenTargets,
} from '../src/cli/codegen-check.ts';
import { verifyCodegenOutputs, writeCodegenOutputs } from '../src/cli/generated-lock.ts';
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

describe('Canon 0.9 Track 3 — [codegen.ts_store] and [codegen.py_store] manifest parsing', () => {
  test('applies defaults for empty [codegen.ts_store] and [codegen.py_store] tables', () => {
    const cfg = parseCanonConfig(`
[project]
spec_version = "0.9"
[codegen.ts_store]
[codegen.py_store]
`);
    expect(cfg.codegen.ts_store).toEqual({
      pub_only: DEFAULT_TS_STORE_PUB_ONLY,
      file_suffix: DEFAULT_TS_STORE_FILE_SUFFIX,
      areas: {},
      imports: {},
      bigint_types: [],
      bigint_areas: [],
      decimal_runtime: DEFAULT_TS_STORE_DECIMAL_RUNTIME,
    });
    expect(cfg.codegen.py_store).toEqual({
      pub_only: DEFAULT_PY_STORE_PUB_ONLY,
      file_suffix: DEFAULT_PY_STORE_FILE_SUFFIX,
      areas: {},
    });
  });

  test('parses full [codegen.ts_store] (incl. decimal_runtime: metior) and [codegen.py_store] configs', () => {
    const cfg = parseCanonConfig(`
[project]
spec_version = "0.9"
gen_dir = "generated"

[codegen.ts_store]
out_dir = "src/store"
pub_only = false
file_suffix = ".repo.canon.ts"
int = "bigint"
bigint_types = ["SeqId", "SeqId", "RowVer"]
bigint_areas = ["locks", "locks"]
decimal_runtime = "metior"

[codegen.ts_store.areas]
locks = "packages/locks/store"

[codegen.ts_store.imports]
shared = "@acme/shared-store/"

[codegen.py_store]
out_dir = "py/store"
pub_only = false
file_suffix = "_repo_canon.py"
int = "number"

[codegen.py_store.areas]
locks = "services/locks/store"
`);
    expect(cfg.codegen.ts_store).toEqual({
      out_dir: 'src/store',
      pub_only: false,
      file_suffix: '.repo.canon.ts',
      areas: { locks: 'packages/locks/store' },
      imports: { shared: '@acme/shared-store' },
      int: 'bigint',
      bigint_types: ['SeqId', 'RowVer'],
      bigint_areas: ['locks'],
      decimal_runtime: 'metior',
    });
    expect(cfg.codegen.py_store).toEqual({
      out_dir: 'py/store',
      pub_only: false,
      file_suffix: '_repo_canon.py',
      areas: { locks: 'services/locks/store' },
      int: 'number',
    });
    expect(collectCodegenOutputDirs(cfg)).toEqual([
      'generated',
      'packages/locks/store',
      'py/store',
      'services/locks/store',
      'src/store',
    ]);
  });

  test('rejects invalid keys, suffixes, paths, int modes, and decimal_runtime', () => {
    const badConfigs = [
      `[codegen.ts_store]\nunknown_key = true`,
      `[codegen.ts_store]\nout_dir = "../escape"`,
      `[codegen.ts_store]\nfile_suffix = "store.ts"`,
      `[codegen.ts_store]\nfile_suffix = ".bad"`,
      `[codegen.ts_store]\nfile_suffix = "..store.canon.ts"`,
      `[codegen.ts_store]\ndecimal_runtime = "decimaljs"`,
      `[codegen.ts_store]\nint = "float"`,
      `[codegen.ts_store.areas]\nlocks = "../bad"`,
      `[codegen.py_store]\nunknown_key = 1`,
      `[codegen.py_store]\nout_dir = "../escape"`,
      `[codegen.py_store]\nfile_suffix = ".store.py"`,
      `[codegen.py_store]\nfile_suffix = "_bad.ts"`,
      `[codegen.py_store]\nint = "decimal"`,
      `[codegen.py_store.areas]\nlocks = "/abs"`,
    ];
    for (const raw of badConfigs) {
      expect(() => parseCanonConfig(raw)).toThrow();
    }
  });
});

describe('Canon 0.9 Track 3 — CLI usage, aliases, routing, and lockfile', () => {
  test('usage documents ts-store and py-store with aliases', () => {
    const codegenHelp = subcommandUsage('codegen');
    expect(codegenHelp).toContain('ts-store');
    expect(codegenHelp).toContain('store, ts-storeport');
    expect(codegenHelp).toContain('py-store');
    expect(codegenHelp).toContain('python-store, py-storeport');

    const checkHelp = subcommandUsage('check');
    expect(checkHelp).toContain('ts-store');
    expect(checkHelp).toContain('py-store');
  });

  test('maps ts-store and py-store aliases and gates them behind --codegen in canon check', () => {
    expect(mapCodegenTargetAlias('ts-store')).toBe('ts-store');
    expect(mapCodegenTargetAlias('store')).toBe('ts-store');
    expect(mapCodegenTargetAlias('ts-storeport')).toBe('ts-store');
    expect(mapCodegenTargetAlias('py-store')).toBe('py-store');
    expect(mapCodegenTargetAlias('python-store')).toBe('py-store');
    expect(mapCodegenTargetAlias('py-storeport')).toBe('py-store');

    const withCodegen = splitCheckAndCodegenTargets(['store', 'ts-storeport', 'python-store', 'py-storeport'], true);
    expect(withCodegen).toEqual({ ok: true, analyzerTargets: [], skipTargetAnalysis: true });

    for (const target of ['ts-store', 'py-store']) {
      const withoutCodegen = splitCheckAndCodegenTargets([target], false);
      expect(withoutCodegen.ok).toBe(false);
      if (!withoutCodegen.ok) {
        expect(withoutCodegen.error).toContain(`Unknown target plugin "${target}"`);
      }
    }
  });

  test('routes ts-store and py-store and forwards decimal_runtime', () => {
    const cfg = parseCanonConfig(`
[project]
gen_dir = "gen"
[codegen.ts_store]
decimal_runtime = "metior"
areas = { locks = "pkg/locks/store" }
[codegen.py_store]
out_dir = "py/store"
`);
    const routed = buildCodegenTargetOptions(cfg, false);
    expect(routed['ts-store']?.defaultOutDir).toBe('gen');
    expect((routed['ts-store']?.codegen as { readonly decimal_runtime?: string }).decimal_runtime).toBe('metior');
    expect(isRoutedCodegenTarget('ts-store', routed, false)).toBe(true);
    expect(routed['py-store']?.defaultOutDir).toBeUndefined();
    expect(isRoutedCodegenTarget('py-store', routed, false)).toBe(true);

    const explicitOut = buildCodegenTargetOptions(cfg, true);
    expect(isRoutedCodegenTarget('ts-store', explicitOut, true)).toBe(false);
    expect(isRoutedCodegenTarget('py-store', explicitOut, true)).toBe(false);
    expect((explicitOut['ts-store']?.codegen as { readonly areas: Record<string, string> }).areas).toEqual({});
    expect((explicitOut['py-store']?.codegen as { readonly out_dir?: string }).out_dir).toBeUndefined();
  });

  test('lockfile records and verifies all 8 StorePort artifact suffixes', () => {
    const ws = makeTempWorkspace({});
    const outputs = [
      {
        targetId: 'ts-store',
        files: [
          { path: 'src/store/locks.store.canon.ts', content: 'export interface LocksStorePort {}\n' },
          { path: 'src/store/locks.commands.canon.ts', content: 'export const cmd = 1;\n' },
          { path: 'src/store/locks.inmemory.canon.ts', content: 'export class InMemoryLocksStorePort {}\n' },
          { path: 'src/store/locks.adapter-hooks.canon.ts', content: 'export interface LocksAdapterHooks {}\n' },
        ],
      },
      {
        targetId: 'py-store',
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
    expect(Object.keys(lock!.targets['ts-store'] ?? {}).sort()).toEqual([
      'src/store/locks.adapter-hooks.canon.ts',
      'src/store/locks.commands.canon.ts',
      'src/store/locks.inmemory.canon.ts',
      'src/store/locks.store.canon.ts',
    ]);
    expect(Object.keys(lock!.targets['py-store'] ?? {}).sort()).toEqual([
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
  const sampleSpec = `canon 0.9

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

  test('canon codegen --target store,python-store emits routed StorePort files, updates lockfile, and passes check --codegen', () => {
    const ws = makeTempWorkspace({
      'canon.toml': `[project]
spec_version = "0.9"
specs_dir = "specs"
gen_dir = "gen"
target = "typescript"

[codegen.ts_store]
out_dir = "src/store"

[codegen.py_store]
out_dir = "py/store"
`,
      'specs/locks.canon': sampleSpec,
    });

    const listRes = spawnSync('bun', [BIN, 'codegen', '--list-targets'], { cwd: ws, encoding: 'utf8' });
    expect(listRes.status).toBe(0);
    expect(listRes.stdout).toContain('ts-store');
    expect(listRes.stdout).toContain('py-store');

    const cgRes = spawnSync('bun', [BIN, 'codegen', '--target', 'store,python-store'], { cwd: ws, encoding: 'utf8' });
    expect({ status: cgRes.status, err: cgRes.stderr }).toEqual({ status: 0, err: '' });

    const lockPath = join(ws, GENERATED_LOCK_REL_PATH);
    expect(existsSync(lockPath)).toBe(true);
    const lock = parseGeneratedLock(readFileSync(lockPath, 'utf8'));
    expect(lock).not.toBeNull();
    expect(Object.keys(lock!.targets['ts-store'] ?? {}).length).toBeGreaterThanOrEqual(4);
    expect(Object.keys(lock!.targets['py-store'] ?? {}).length).toBeGreaterThanOrEqual(4);

    const checkFlag = spawnSync('bun', [BIN, 'codegen', '--target', 'ts-store,py-store', '--check'], { cwd: ws, encoding: 'utf8' });
    expect({ status: checkFlag.status, err: checkFlag.stderr }).toEqual({ status: 0, err: '' });

    const canonCheckOk = spawnSync('bun', [BIN, 'check', '--codegen', '--json'], { cwd: ws, encoding: 'utf8' });
    expect({ status: canonCheckOk.status, err: canonCheckOk.stderr }).toEqual({ status: 0, err: '' });

    const firstTsRel = Object.keys(lock!.targets['ts-store']!)[0]!;
    writeFileSync(join(ws, firstTsRel), '// drifted\n', 'utf8');

    const staleCheck = spawnSync('bun', [BIN, 'check', '--codegen', '--json'], { cwd: ws, encoding: 'utf8' });
    expect(staleCheck.status).toBe(1);
    expect(staleCheck.stdout).toContain('E523');
  });
});
