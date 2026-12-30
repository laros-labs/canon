import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { withTempWorkspace } from './dogfood-adapters/probe-helpers.ts';

const CLI_BIN = resolve(import.meta.dir, '..', 'src', 'cli', 'bin.ts');

function runCli(args: readonly string[], cwd: string) {
  return spawnSync('bun', [CLI_BIN, ...args], { cwd, encoding: 'utf8' });
}

describe('Canon 0.9 nested workspace & feature-scoped canon.lock.json hygiene', () => {
  test('parent canon check skips nested canon.toml workspaces while nested check inspects its own files', () => {
    withTempWorkspace(
      'v09-nested-ws',
      {
        'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = "tests/.canon-gen"
target = "typescript"

[hygiene]
max_code_lines = 5
[hygiene.clones]
generated_type_clones = "warn"
generated_member_clones = "warn"
`,
        'specs/root_area.canon': `canon 1.0
area root_area
pub enum Mode = alpha | beta | gamma
pub rule id(m: Mode) -> Mode because "Identity." = m
example "ok" because "Check." { expect id(alpha) == alpha }
`,
        'src/root.ts': `export const ok = 1;\n`,
        'packages/protocol/canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = "tests/.canon-gen"
target = "typescript"

[hygiene]
max_code_lines = 200
`,
        'packages/protocol/specs/proto.canon': `canon 1.0
area proto
pub enum Mode = alpha | beta | gamma
pub rule id(m: Mode) -> Mode because "Identity." = m
example "ok" because "Check." { expect id(alpha) == alpha }
`,
        'packages/protocol/src/long_nested.ts': `${Array.from({ length: 12 }, (_, i) => `export const v${i} = ${i};`).join('\n')}\nexport type DupMode = 'alpha' | 'beta' | 'gamma';\n`,
      },
      dir => {
        const parentCheck = runCli(['check', '--json'], dir);
        expect(parentCheck.status, `${parentCheck.stdout}\n${parentCheck.stderr}`).toBe(0);
        const parentDiags = JSON.parse(parentCheck.stdout) as Array<{ code: string; file: string }>;
        expect(parentDiags.filter(d => d.file.includes('packages/protocol'))).toEqual([]);
        expect(parentDiags.filter(d => d.code === 'W514' || d.code === 'W525' || d.code === 'W526')).toEqual([]);

        const nestedCheck = runCli(['check', '--config', 'packages/protocol/canon.toml', '--json'], dir);
        expect(nestedCheck.status, `${nestedCheck.stdout}\n${nestedCheck.stderr}`).toBe(0);

        // When specs_dir = ".", discoverCanonFiles skips nested canon.toml subdirectories too.
        writeFileSync(
          join(dir, 'root_dot.canon'),
          `canon 1.0\narea root_dot\npub rule root_ready() -> Bool because "Ready." = true\n`,
          'utf8',
        );
        writeFileSync(
          join(dir, 'canon.toml'),
          `[project]\nspec_version = "1.0"\nspecs_dir = "."\ngen_dir = "tests/.canon-gen"\ntarget = "typescript"\n`,
          'utf8',
        );
        const dotCheck = runCli(['check', '--json'], dir);
        expect(dotCheck.status, `${dotCheck.stdout}\n${dotCheck.stderr}`).toBe(0);
        const dotDiags = JSON.parse(dotCheck.stdout) as Array<{ file: string }>;
        expect(dotDiags.filter(d => d.file.includes('packages/protocol'))).toEqual([]);
      },
    );
  });

  test('feature-scoped ts:zod lock entries coexist with ts, exempt valid files, catch tampering, and ignore external --out-dir', () => {
    const extOut = mkdtempSync(join(tmpdir(), 'canon-ext-out-'));
    try {
      withTempWorkspace(
        'v09-scoped-lock',
        {
          'packages/protocol/canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = "tests/.canon-gen"
target = "typescript"

[codegen.ts]
features = ["app"]
out_dir = "src/gen"
file_suffix = ".canon.ts"

[hygiene]
max_code_lines = 5
[hygiene.clones]
generated_type_clones = "warn"
generated_member_clones = "warn"
`,
          'packages/protocol/specs/proto.canon': `canon 1.0
area proto
pub enum Role = reader | writer | admin
pub rule id(r: Role) -> Role because "Identity." = r
example "ok" because "Check." { expect id(reader) == reader }
`,
        },
        dir => {
          const genApp = runCli(['codegen', '--config', 'packages/protocol/canon.toml', '--target', 'ts'], dir);
          expect(genApp.status, `${genApp.stdout}\n${genApp.stderr}`).toBe(0);

          const genZod = runCli(
            [
              'codegen',
              '--config',
              'packages/protocol/canon.toml',
              '--target',
              'ts',
              '--features',
              'validator',
              '--out-dir',
              'packages/protocol/zod',
            ],
            dir,
          );
          expect(genZod.status, `${genZod.stdout}\n${genZod.stderr}`).toBe(0);

          const lockPath = join(dir, 'packages', 'protocol', 'canon.lock.json');
          const lockJson = JSON.parse(readFileSync(lockPath, 'utf8')) as {
            version: number;
            targets: Record<string, Record<string, string>>;
          };
          expect(Object.keys(lockJson.targets).sort()).toEqual(['ts', 'ts:validator']);
          expect(Object.keys(lockJson.targets.ts!).some(k => k.includes('src/gen/'))).toBe(true);
          expect(Object.keys(lockJson.targets['ts:validator']!).some(k => k.startsWith('zod/'))).toBe(true);

          const lockSnapshot = readFileSync(lockPath, 'utf8');

          // --check passes for both default ts and feature-scoped ts:zod
          const checkZod = runCli(
            [
              'codegen',
              '--config',
              'packages/protocol/canon.toml',
              '--target',
              'ts',
              '--features',
              'validator',
              '--out-dir',
              'packages/protocol/zod',
              '--check',
            ],
            dir,
          );
          expect(checkZod.status, `${checkZod.stdout}\n${checkZod.stderr}`).toBe(0);

          // canon check --codegen verifies both ts and ts:zod with zero W514/W515/W524/W525/W526/E523
          const checkAll = runCli(['check', '--config', 'packages/protocol/canon.toml', '--codegen', '--json'], dir);
          expect(checkAll.status, `${checkAll.stdout}\n${checkAll.stderr}`).toBe(0);
          expect(JSON.parse(checkAll.stdout)).toEqual([]);

          // External --out-dir outside workspace leaves canon.lock.json untouched
          mkdirSync(extOut, { recursive: true });
          const genExt = runCli(
            ['codegen', '--config', 'packages/protocol/canon.toml', '--target', 'ts', '--features', 'validator', '--out-dir', extOut],
            dir,
          );
          expect(genExt.status, `${genExt.stdout}\n${genExt.stderr}`).toBe(0);
          expect(readFileSync(lockPath, 'utf8')).toBe(lockSnapshot);
          expect(existsSync(join(extOut, 'proto.zod.canon.ts'))).toBe(true);

          // Tampering with locked .zod.canon.ts triggers BOTH W514 and E523
          const zodRel = Object.keys(lockJson.targets['ts:validator']!).find(k => k.endsWith('.zod.canon.ts'))!;
          const zodAbs = join(dir, 'packages', 'protocol', zodRel);
          writeFileSync(zodAbs, `${readFileSync(zodAbs, 'utf8')}\n// tampered\n`, 'utf8');

          const tampered = runCli(['check', '--config', 'packages/protocol/canon.toml', '--codegen', '--json'], dir);
          expect(tampered.status).toBe(1);
          const tDiags = JSON.parse(tampered.stdout) as Array<{ code: string; file: string }>;
          expect(tDiags.some(d => d.code === 'W514' && d.file === zodRel)).toBe(true);
          expect(tDiags.some(d => d.code === 'E523' && d.file === zodRel)).toBe(true);
        },
      );
    } finally {
      rmSync(extOut, { recursive: true, force: true });
    }
  });
});
