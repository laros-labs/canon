import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { parseCanonConfig } from '../src/core/config.ts';
import type { Diagnostic } from '../src/core/diagnostics.ts';
import { checkProgram, parse } from '../src/core/index.ts';
import { analyzeTsContractDuplicates } from '../src/targets/ts/contract-dupes.ts';
import { createTsSourceCache } from '../src/targets/ts/ts-source-cache.ts';
import { withTempWorkspace } from './dogfood-adapters/probe-helpers.ts';

const CLI_BIN = resolve(import.meta.dir, '..', 'src', 'cli', 'bin.ts');

function runSrcCli(args: readonly string[], cwd: string) {
  return spawnSync('bun', [CLI_BIN, ...args], { cwd, encoding: 'utf8' });
}

describe('Laros 15-area pass — Bugs 2 & 6', () => {
  test('Bug 2: narrowed canon test --area skips E504 against omitted areas while full canon test enforces it', () => {
    withTempWorkspace(
      'laros-pass2-bug2',
      {
        'canon.toml': `
[project]
specs_dir = "specs"
gen_dir = "tests/.canon-gen"
[code_areas]
shared = ["src/shared/"]
`,
        'specs/alpha.canon': `
canon 1.0
area alpha
  owns code "src/alpha/"
  imports code beta
rule alpha_ok(x: Int) -> Int because "Identity." = x
example "ok" because "Check." { expect alpha_ok(1) == 1 }
`,
        'specs/beta.canon': `
canon 1.0
area beta
  owns code "src/beta/"
rule beta_ok(x: Int) -> Int because "Identity." = x
example "ok" because "Check." { expect beta_ok(2) == 2 }
`,
        'src/alpha/a.ts': `import { helper } from '../beta/b.ts';\nexport const a = helper();\n`,
        'src/beta/b.ts': `export const helper = () => 1;\n`,
      },
      dir => {
        const full = runSrcCli(['test', '--quiet-warnings'], dir);
        expect(full.status, `${full.stdout}\n${full.stderr}`).toBe(0);

        const narrowed = runSrcCli(['test', '--area', 'alpha', '--quiet-warnings'], dir);
        expect(narrowed.status, `${narrowed.stdout}\n${narrowed.stderr}`).toBe(0);
        expect(`${narrowed.stdout}\n${narrowed.stderr}`).not.toContain('E504');
      },
    );

    // Real E504 (alpha imports beta without `imports code beta`) still fails on full `canon test`.
    withTempWorkspace(
      'laros-pass2-bug2-real',
      {
        'canon.toml': `
[project]
specs_dir = "specs"
gen_dir = "tests/.canon-gen"
`,
        'specs/alpha.canon': `
canon 1.0
area alpha
  owns code "src/alpha/"
rule alpha_ok(x: Int) -> Int because "Identity." = x
example "ok" because "Check." { expect alpha_ok(1) == 1 }
`,
        'specs/beta.canon': `
canon 1.0
area beta
  owns code "src/beta/"
rule beta_ok(x: Int) -> Int because "Identity." = x
example "ok" because "Check." { expect beta_ok(2) == 2 }
`,
        'src/alpha/a.ts': `import { helper } from '../beta/b.ts';\nexport const a = helper();\n`,
        'src/beta/b.ts': `export const helper = () => 1;\n`,
      },
      dir => {
        const full = runSrcCli(['test', '--quiet-warnings'], dir);
        expect(full.status).toBe(1);
        expect(`${full.stdout}\n${full.stderr}`).toContain('E504');
      },
    );

    // Narrowed `canon test --area alpha` still enforces `binds fn` checks (E501) on `alpha`.
    withTempWorkspace(
      'laros-pass2-bug2-binds',
      {
        'canon.toml': `
[project]
specs_dir = "specs"
gen_dir = "tests/.canon-gen"
`,
        'specs/alpha.canon': `
canon 1.0
area alpha
  owns code "src/alpha/"
  binds fn alpha_ok = "src/alpha/missing.ts"::alphaOk
rule alpha_ok(x: Int) -> Int because "Identity." = x
example "ok" because "Check." { expect alpha_ok(1) == 1 }
`,
        'specs/beta.canon': `
canon 1.0
area beta
  owns code "src/beta/"
rule beta_ok(x: Int) -> Int because "Identity." = x
example "ok" because "Check." { expect beta_ok(2) == 2 }
`,
        'src/alpha/a.ts': `import { helper } from '../beta/b.ts';\nexport const a = helper();\n`,
        'src/beta/b.ts': `export const helper = () => 1;\n`,
      },
      dir => {
        const narrowed = runSrcCli(['test', '--area', 'alpha', '--quiet-warnings'], dir);
        expect(narrowed.status).toBe(1);
        const out = `${narrowed.stdout}\n${narrowed.stderr}`;
        expect(out).toContain('E501');
        expect(out).not.toContain('E504');
      },
    );
  });

  test('Bug 6: files importing solely from *.zod.canon.ts or custom zod_file_suffix do not trigger false W525/W526', () => {
    const src = `
canon 1.0
area auth
pub enum Role = viewer | editor | admin
`;
    const p = parse(src, 'auth.canon');
    const checked = checkProgram([{ file: 'auth.canon', ast: p.ast! }]);
    const program = checked.program;

    const run = (zodSuffix: string | undefined, content: string): Diagnostic[] => {
      const cfg = parseCanonConfig(`
[project]
specs_dir = "specs"
gen_dir = "tests/.canon-gen"
[codegen.ts]
features = ["app", "validator"]
out_dir = "src/gen"
file_suffix = ".canon.ts"
${zodSuffix !== undefined ? `validator_file_suffix = "${zodSuffix}"` : ''}
[hygiene.clones]
generated_type_clones = "warn"
generated_member_clones = "warn"
`);
      const files = [{ path: 'src/auth-consumer.ts', content }];
      const diags: Diagnostic[] = [];
      analyzeTsContractDuplicates(
        { program, config: cfg, workspaceRoot: process.cwd(), files },
        ['src/gen'],
        null,
        createTsSourceCache(),
        diags,
      );
      return diags;
    };

    const labelMapFromZod = `
import { RoleWireSchema } from './gen/auth.zod.canon.ts';
export const LABELS: Readonly<Record<string, string>> = { viewer: 'V', editor: 'E', admin: 'A' };
export const roleCheck = RoleWireSchema;
`;
    expect(run(undefined, labelMapFromZod).filter(d => d.code === 'W525' || d.code === 'W526')).toEqual([]);

    const customSuffixInline = `
import { z } from 'zod';
import { RoleCodec } from './gen/auth.custom-zod.ts';
export const UserSchema = z.object({ role: z.enum(['viewer', 'editor', 'admin']) });
export const codecRef = RoleCodec;
`;
    expect(run('.custom-zod.ts', customSuffixInline).filter(d => d.code === 'W525' || d.code === 'W526')).toEqual([]);

    const namespaceImport = `
import * as authZod from './gen/auth.zod.canon.ts';
export function label(r: string): string {
  switch (r) {
    case 'viewer': return 'V';
    case 'editor': return 'E';
    case 'admin': return 'A';
    default: return '';
  }
}
export const ref = authZod;
`;
    expect(run(undefined, namespaceImport).filter(d => d.code === 'W525' || d.code === 'W526')).toEqual([]);

    const wireAndDomainTyped = `
import type { RoleWire, RoleDomain } from './gen/auth.zod.canon.ts';
export const ORDERED_ROLES: readonly RoleWire[] = ['viewer', 'editor', 'admin'];
export const DOMAIN_LABELS: Readonly<Record<RoleDomain, string>> = { viewer: 'V', editor: 'E', admin: 'A' };
`;
    expect(run(undefined, wireAndDomainTyped).filter(d => d.code === 'W525' || d.code === 'W526')).toEqual([]);
  });
});
