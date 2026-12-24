import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { ROOT, withTempWorkspace } from './dogfood-adapters/probe-helpers.ts';

function runSrcCli(args: readonly string[], cwd: string) {
  return spawnSync('bun', [join(ROOT, 'src', 'cli', 'bin.ts'), ...args], { cwd, encoding: 'utf8' });
}

const AREA_A_SPEC = `
canon 0.9
area alpha
pub record WireItem { id: Int }
pub record SchemaItem { id: Int }
pub record CodecItem { id: Int }
pub record WireOnly { id: Int }
pub record DomainItem { id: Int }
`;

const AREA_A_WITH_UNUSED = `${AREA_A_SPEC}pub record UnusedPub { id: Int }\n`;

const CALLER_TS = (modSpec: string) => `
import {
  WireItemWireSchema,
  SchemaItemSchema,
  CodecItemCodec,
  type WireOnlyWire,
  type DomainItemDomain,
} from '${modSpec}';

export const refs = [WireItemWireSchema, SchemaItemSchema, CodecItemCodec] as const;
export type Pair = [WireOnlyWire, DomainItemDomain];
`;

describe('Wave 2 Laros Dogfood Fixes', () => {
  test('E518 recognizes *.zod.canon.ts and custom zod_file_suffix imports, and still flags unimported pub types', () => {
    const mkConfig = (zodSuffixLine = '') => `
[project]
specs_dir = "specs"
gen_dir = "gen"
[codegen.ts]
features = ["app", "zod"]
out_dir = "gen"
file_suffix = ".canon.ts"
pub_only = true
unused_pub = "error"
caller_roots = ["src"]
${zodSuffixLine}
`;

    // 1a: default .zod.canon.ts suffix + .js extension specifier
    withTempWorkspace(
      'wave2-zod-e518-ok',
      {
        'canon.toml': mkConfig(),
        'specs/alpha.canon': AREA_A_SPEC,
        'src/consumer.ts': CALLER_TS('../gen/alpha.zod.canon.js'),
      },
      dir => {
        const cg = runSrcCli(['codegen', '--target', 'ts'], dir);
        expect(cg.status, `${cg.stdout}\n${cg.stderr}`).toBe(0);
        const chk = runSrcCli(['check'], dir);
        expect(chk.status, `${chk.stdout}\n${chk.stderr}`).toBe(0);
        expect(`${chk.stdout}\n${chk.stderr}`).not.toContain('E518');
      },
    );

    // 1b: namespace import from custom zod_file_suffix
    withTempWorkspace(
      'wave2-zod-custom-suffix',
      {
        'canon.toml': mkConfig('zod_file_suffix = ".schema.ts"'),
        'specs/alpha.canon': AREA_A_SPEC,
        'src/consumer.ts': `import * as AlphaZod from '../gen/alpha.schema.ts';\nexport const mod = AlphaZod;\n`,
      },
      dir => {
        const cg = runSrcCli(['codegen', '--target', 'ts'], dir);
        expect(cg.status, `${cg.stdout}\n${cg.stderr}`).toBe(0);
        const chk = runSrcCli(['check'], dir);
        expect(chk.status, `${chk.stdout}\n${chk.stderr}`).toBe(0);
        expect(`${chk.stdout}\n${chk.stderr}`).not.toContain('E518');
      },
    );

    // 1c: unimported pub type still emits E518 even when generated files live inside caller_roots
    withTempWorkspace(
      'wave2-zod-e518-unused',
      {
        'canon.toml': `
[project]
specs_dir = "specs"
gen_dir = "tests/.canon-gen"
[codegen.ts]
features = ["app", "zod"]
out_dir = "src/gen"
file_suffix = ".canon.ts"
pub_only = true
unused_pub = "error"
caller_roots = ["src"]
`,
        'specs/alpha.canon': AREA_A_WITH_UNUSED,
        'src/consumer.ts': CALLER_TS('./gen/alpha.zod.canon.ts'),
      },
      dir => {
        const cg = runSrcCli(['codegen', '--target', 'ts'], dir);
        expect(cg.status, `${cg.stdout}\n${cg.stderr}`).toBe(0);
        const chk = runSrcCli(['check'], dir);
        expect(chk.status).toBe(1);
        expect(`${chk.stdout}\n${chk.stderr}`).toContain('E518');
        expect(`${chk.stdout}\n${chk.stderr}`).toContain('UnusedPub');
      },
    );
  });

  test('orphaned *.zod.canon.ts is flagged by --check / E523 and removed by codegen write mode', () => {
    const mkConfig = (pubOnly: boolean) => `
[project]
specs_dir = "specs"
gen_dir = "tests/.canon-gen"
[codegen.ts]
features = ["app", "zod"]
out_dir = "src/gen"
file_suffix = ".canon.ts"
pub_only = ${pubOnly ? 'true' : 'false'}
`;

    withTempWorkspace(
      'wave2-zod-orphan',
      {
        'canon.toml': mkConfig(false),
        'specs/a.canon': `canon 0.9\narea a\npub record Alpha { id: Int }\n`,
        'specs/b.canon': `canon 0.9\narea b\nrecord Beta { id: Int }\n`,
      },
      dir => {
        const gen1 = runSrcCli(['codegen', '--target', 'ts'], dir);
        expect(gen1.status, `${gen1.stdout}\n${gen1.stderr}`).toBe(0);
        const aZod = join(dir, 'src/gen/a.zod.canon.ts');
        const bZod = join(dir, 'src/gen/b.zod.canon.ts');
        expect(existsSync(aZod)).toBe(true);
        expect(existsSync(bZod)).toBe(true);

        // Switch to pub_only = true and inject a tampered mid-path ".." lock entry pointing outside dir.
        const victimPath = join(dirname(dir), `canon-wave2-victim-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`);
        const relFromSrc = `src/../../${basename(victimPath)}`;
        writeFileSync(victimPath, 'keep me', 'utf8');
        try {
          const lockPath = join(dir, 'canon.lock.json');
          const lockObj = JSON.parse(readFileSync(lockPath, 'utf8')) as {
            targets: Record<string, Record<string, string>>;
          };
          lockObj.targets.ts![relFromSrc] = 'sha256:0000';
          writeFileSync(lockPath, JSON.stringify(lockObj, null, 2), 'utf8');
          writeFileSync(join(dir, 'canon.toml'), mkConfig(true), 'utf8');

          const chkFlag = runSrcCli(['codegen', '--target', 'ts', '--check'], dir);
          expect(chkFlag.status).toBe(1);
          expect(`${chkFlag.stdout}\n${chkFlag.stderr}`).toContain('b.zod.canon.ts');
          expect(`${chkFlag.stdout}\n${chkFlag.stderr}`).toMatch(/stale|orphan/i);

          const chkCodegen = runSrcCli(['check', '--codegen'], dir);
          expect(chkCodegen.status).toBe(1);
          expect(`${chkCodegen.stdout}\n${chkCodegen.stderr}`).toContain('E523');
          expect(`${chkCodegen.stdout}\n${chkCodegen.stderr}`).toContain('b.zod.canon.ts');

          const gen2 = runSrcCli(['codegen', '--target', 'ts'], dir);
          expect(gen2.status, `${gen2.stdout}\n${gen2.stderr}`).toBe(0);
          expect(`${gen2.stdout}\n${gen2.stderr}`).toMatch(/removed.*b\.zod\.canon\.ts/);
          expect(existsSync(aZod)).toBe(true);
          expect(existsSync(bZod)).toBe(false);
          expect(existsSync(victimPath)).toBe(true);

          const lockText = readFileSync(lockPath, 'utf8');
          expect(lockText).toContain('a.zod.canon.ts');
          expect(lockText).not.toContain('b.zod.canon.ts');

          const chkAfter = runSrcCli(['codegen', '--target', 'ts', '--check'], dir);
          expect(chkAfter.status, `${chkAfter.stdout}\n${chkAfter.stderr}`).toBe(0);
          const chkCodegenAfter = runSrcCli(['check', '--codegen'], dir);
          expect(chkCodegenAfter.status, `${chkCodegenAfter.stdout}\n${chkCodegenAfter.stderr}`).toBe(0);
        } finally {
          rmSync(victimPath, { force: true });
        }
      },
    );
  });
});
