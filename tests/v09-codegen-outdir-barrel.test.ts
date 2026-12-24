import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { withTempWorkspace } from './dogfood-adapters/probe-helpers.ts';

const CLI_BIN = resolve(import.meta.dir, '..', 'src', 'cli', 'bin.ts');

describe('canon codegen --out-dir barrel placement', () => {
  test('emits canon-binds.gen.ts directly under --out-dir when run from monorepo root with --config', () => {
    withTempWorkspace(
      'v09-codegen-outdir-barrel',
      {
        'packages/protocol/canon.toml': `[project]\nspecs_dir = "specs"\ngen_dir = "tests/.canon-gen"\n`,
        'packages/protocol/specs/proto.canon': `
canon 0.9
area proto
  binds fn echo_num = "../src/impl.ts"::echoNum
pub rule echo_num(x: Int) -> Int because "Identity." = x
example "echo" because "Check." { expect echo_num(7) == 7 }
`,
        'packages/protocol/src/impl.ts': `export function echoNum(x: number): number { return x; }\n`,
      },
      rootDir => {
        const res = spawnSync(
          'bun',
          [
            CLI_BIN,
            'codegen',
            '--config',
            'packages/protocol/canon.toml',
            '--target',
            'ts',
            '--features',
            'zod',
            '--out-dir',
            'packages/protocol/zod',
          ],
          { cwd: rootDir, encoding: 'utf8' },
        );
        expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);

        const expectedBarrel = join(rootDir, 'packages', 'protocol', 'zod', 'canon-binds.gen.ts');
        const doubledBarrel = join(rootDir, 'packages', 'protocol', 'packages', 'protocol', 'zod', 'canon-binds.gen.ts');
        expect(existsSync(expectedBarrel)).toBe(true);
        expect(existsSync(doubledBarrel)).toBe(false);

        const barrelText = readFileSync(expectedBarrel, 'utf8');
        expect(barrelText).toContain('../src/impl.ts');
        expect(barrelText).toContain('echoNum');
      },
    );
  });
});
