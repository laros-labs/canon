import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '..');
const BIN = join(ROOT, 'src/cli/bin.ts');

function runGit(cwd: string, args: string[]): string {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

function runCli(cwd: string, args: string[]) {
  return spawnSync('bun', [BIN, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1' },
  });
}

function createTempGitRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'canon-v081-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  if (existsSync(join(ROOT, 'node_modules'))) {
    symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'), 'dir');
  }
  runGit(dir, ['init', '-b', 'main']);
  runGit(dir, ['config', 'user.email', 'canon@example.com']);
  runGit(dir, ['config', 'user.name', 'Canon Test']);
  runGit(dir, ['add', '.']);
  runGit(dir, ['commit', '-m', 'base commit']);
  return dir;
}

describe('Phase 8 — v0.8.1 Laros friction & gap closures', () => {
  test('1. canon task --help prints .canon/task.canon template and canon task init scaffolds valid contracts', () => {
    const help = runCli(ROOT, ['task', '--help']);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('canon task 0.8');
    expect(help.stdout).toContain('scope {');
    expect(help.stdout).toContain('repro {');
    expect(help.stdout).toContain('verify {');

    const dir = createTempGitRepo({
      'canon.toml': '[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n',
      'specs/filing.canon': `canon 0.6

area filing
  owns code "src/filing/"

rule is_ready(x: Bool) -> Bool
  because "Simple rule."
  = x
`,
    });

    try {
      const initFeat = runCli(dir, ['task', 'init', 'feature', 'Close filing holes', '--area', 'filing', '--draft']);
      expect(initFeat.status).toBe(0);
      expect(existsSync(join(dir, '.canon/task.canon'))).toBe(true);
      const rendered = readFileSync(join(dir, '.canon/task.canon'), 'utf8');
      expect(rendered).toContain('task feature "Close filing holes"');
      expect(rendered).toContain('draft: true');
      expect(rendered).toContain('owns(filing)');

      const status = runCli(dir, ['task', 'status', '--json']);
      expect(status.status).toBe(0);
      expect((JSON.parse(status.stdout) as { diagnostics: unknown[]; draft: boolean }).draft).toBe(true);
      expect((JSON.parse(status.stdout) as { diagnostics: unknown[] }).diagnostics).toEqual([]);

      // Without --force, refuses to overwrite existing .canon/task.canon.
      const noForce = runCli(dir, ['task', 'init', 'refactor', 'Overwrite check']);
      expect(noForce.status).toBe(2);

      // With --force, scaffolds refactor contract cleanly.
      const forceRef = runCli(dir, ['task', 'init', 'refactor', 'Clean internal helper', '--area', 'filing', '--force']);
      expect(forceRef.status).toBe(0);
      expect(readFileSync(join(dir, '.canon/task.canon'), 'utf8')).toContain('task refactor "Clean internal helper"');
      expect(runCli(dir, ['task', 'status']).status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('2. draft: true enforces E305 strictly inside task-scoped/modified symbols unless allow_holes: true', () => {
    const dir = createTempGitRepo({
      'canon.toml': '[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n',
      'specs/filing.canon': `canon 0.6

area filing
  owns code "src/filing/"

rule untouched_hole(x: Bool) -> Bool
  because "Pre-existing open hole outside task scope."
  = ?

rule target_rule(x: Bool) -> Bool
  because "To be closed in this task."
  = ?
`,
    });

    try {
      mkdirSync(join(dir, '.canon'), { recursive: true });
      writeFileSync(
        join(dir, '.canon/task.canon'),
        `canon task 0.8
task feature "Close target_rule hole" {
  base: "main"
  scope {
    allow_spec: [filing::target_rule]
    allow_code: [owns(filing)]
  }
  expect_diff {
    must_modify: [filing::target_rule]
  }
  verify {
    areas: [filing]
    draft: true
  }
}
`,
        'utf8',
      );

      // Edit target_rule while keeping a ? hole inside it -> E305 fires on target_rule (not untouched_hole).
      writeFileSync(
        join(dir, 'specs/filing.canon'),
        `canon 0.6

area filing
  owns code "src/filing/"

rule untouched_hole(x: Bool) -> Bool
  because "Pre-existing open hole outside task scope."
  = ?

rule target_rule(x: Bool) -> Bool
  because "Updated rationale but still left ? hole."
  = ?
`,
        'utf8',
      );
      const holeFail = runCli(dir, ['task', 'verify', '--json']);
      expect(holeFail.status).toBe(1);
      const holeDiags = JSON.parse(holeFail.stdout) as { code: string; message: string; hint?: string }[];
      const e305s = holeDiags.filter((d) => d.code === 'E305');
      expect(e305s.length).toBe(1);
      expect(e305s[0]?.hint).toContain('filing::target_rule');

      // Opt out with allow_holes: true -> passes despite ? inside target_rule.
      writeFileSync(
        join(dir, '.canon/task.canon'),
        readFileSync(join(dir, '.canon/task.canon'), 'utf8').replace('    draft: true', '    draft: true\n    allow_holes: true'),
        'utf8',
      );
      const allowRes = runCli(dir, ['task', 'verify', '--json']);
      expect(allowRes.status).toBe(0);
      expect(JSON.parse(allowRes.stdout)).toEqual([]);

      // Restore strict scoped holes and resolve target_rule -> passes cleanly even while untouched_hole still has ?.
      writeFileSync(
        join(dir, '.canon/task.canon'),
        readFileSync(join(dir, '.canon/task.canon'), 'utf8').replace('\n    allow_holes: true', ''),
        'utf8',
      );
      writeFileSync(
        join(dir, 'specs/filing.canon'),
        readFileSync(join(dir, 'specs/filing.canon'), 'utf8').replace(
          'rule target_rule(x: Bool) -> Bool\n  because "Updated rationale but still left ? hole."\n  = ?',
          'rule target_rule(x: Bool) -> Bool\n  because "Closed concrete implementation."\n  = x',
        ),
        'utf8',
      );
      const resolvedOk = runCli(dir, ['task', 'verify', '--json']);
      expect(resolvedOk.status).toBe(0);
      expect(JSON.parse(resolvedOk.stdout)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('3. canon task verify filters out unrelated-area W411 warnings outside verify.areas', () => {
    const dir = createTempGitRepo({
      'canon.toml': '[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n',
      'specs/filing.canon': `canon 0.6

area filing
  owns code "src/filing/"

rule ok_filing(x: Bool) -> Bool
  because "Filing rule."
  = x
`,
      'specs/metior.canon': `canon 0.6

area metior
  owns code "src/metior/"
  binds fn ext_id(n: Int) -> Int = "../src/metior/id.ts"::extId

rule is_pos(n: Int) -> Bool
  because "Positive."
  = n > 0

example "unrelated binds fn example"
  because "Triggers W411 on static check of metior."
{
  expect is_pos(ext_id(1))
}
`,
      'src/metior/id.ts': 'export function extId(n: bigint): bigint { return n; }\n',
    });

    try {
      mkdirSync(join(dir, '.canon'), { recursive: true });
      writeFileSync(
        join(dir, '.canon/task.canon'),
        `canon task 0.8
task refactor "Touch filing without unrelated metior W411 noise" {
  base: "main"
  scope {
    allow_code: [owns(filing)]
  }
  verify {
    areas: [filing]
  }
}
`,
        'utf8',
      );

      // Standalone canon check emits W411 on metior, while task verify scoped to [filing] suppresses it.
      const chk = runCli(dir, ['check', '--json']);
      expect((JSON.parse(chk.stdout) as { code: string; area?: string }[]).some((d) => d.code === 'W411' && d.area === 'metior')).toBe(true);

      const ver = runCli(dir, ['task', 'verify', '--json']);
      expect(ver.status).toBe(0);
      expect(JSON.parse(ver.stdout)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('4. binds schema in repro on binds, direct Zod schema binds fn predicate, codegen --draft, and knip barrel', () => {
    const buggySchemaTs = `export const StatementSchema = {
  safeParse(raw: unknown): { success: true; data: unknown } | { success: false; error: { message: string } } {
    if (raw !== null && typeof raw === 'object' && Array.isArray((raw as { quotes?: unknown }).quotes)) {
      // Bug on base: accepts empty quotes array!
      return { success: true, data: raw };
    }
    return { success: false, error: { message: 'Missing quotes array' } };
  },
};
`;
    const fixedSchemaTs = `export const StatementSchema = {
  safeParse(raw: unknown): { success: true; data: unknown } | { success: false; error: { message: string } } {
    const quotes = raw !== null && typeof raw === 'object' ? (raw as { quotes?: unknown }).quotes : undefined;
    if (Array.isArray(quotes) && quotes.length > 0 && quotes.every((q) => typeof q === 'string' && q.trim().length > 0)) {
      return { success: true, data: raw };
    }
    return { success: false, error: { message: 'quotes must be non-empty' } };
  },
};
`;

    const baseSpec = `canon 0.6

area filing
  owns code "src/filing/"
  binds schema Statement = "../src/filing/schema.ts"::StatementSchema
  binds fn statement_schema_ok(s: Statement) -> Bool = "../src/filing/schema.ts"::StatementSchema

record Statement {
  quotes: List<String>
}

rule draft_stub(x: Bool) -> Bool
  because "Deferred drafting hole."
  = ?
`;

    const dir = createTempGitRepo({
      'canon.toml': '[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n',
      'specs/filing.canon': baseSpec,
      'src/filing/schema.ts': buggySchemaTs,
    });

    try {
      mkdirSync(join(dir, '.canon'), { recursive: true });
      // canon codegen --draft emits canon-binds.gen.ts referencing StatementSchema for knip.
      const cg = runCli(dir, ['codegen', '--draft']);
      expect(cg.status).toBe(0);
      const barrelPath = join(dir, '.canon-gen/canon-binds.gen.ts');
      expect(existsSync(barrelPath)).toBe(true);
      expect(readFileSync(barrelPath, 'utf8')).toContain('StatementSchema');
      expect(readFileSync(barrelPath, 'utf8')).toContain('../src/filing/schema.ts');

      // Bugfix with repro asserting BOTH:
      // 1) schema_ok predicate fails when quotes is [] (so base passes? wait: we want base to fail! Notice: expect not statement_schema_ok(empty_stmt)!)
      // 2) valid Statement binding triggers direct `binds schema Statement` check as well.
      writeFileSync(
        join(dir, 'specs/filing.canon'),
        baseSpec + `
example "rejects empty statement quotes and accepts quoted statement"
  because "Locks StatementSchema empty-quote regression."
{
  let empty_stmt = Statement { quotes: [] }
  let valid_stmt = Statement { quotes: ["excerpt"] }
  expect not statement_schema_ok(empty_stmt) and statement_schema_ok(valid_stmt)
}
`,
        'utf8',
      );
      writeFileSync(
        join(dir, '.canon/task.canon'),
        `canon task 0.8
task bugfix "Reject empty quotes in StatementSchema" {
  base: "main"
  scope {
    allow_code: [owns(filing)]
  }
  repro {
    example filing::"rejects empty statement quotes and accepts quoted statement" on binds
  }
  verify {
    areas: []
    draft: true
  }
}
`,
        'utf8',
      );

      // Before fixing schema.ts, HEAD fails with E708 (`expect not statement_schema_ok(empty_stmt)` is false!).
      const headBugRes = runCli(dir, ['task', 'verify', '--json']);
      expect(headBugRes.status).toBe(1);
      expect((JSON.parse(headBugRes.stdout) as { code: string }[]).some((d) => d.code === 'E708')).toBe(true);

      // Fix schema.ts on HEAD -> statement_schema_ok(empty_stmt) == false AND StatementSchema validates valid_stmt -> exit 0!
      writeFileSync(join(dir, 'src/filing/schema.ts'), fixedSchemaTs, 'utf8');
      const passRes = runCli(dir, ['task', 'verify', '--json']);
      expect(passRes.status).toBe(0);
      expect(JSON.parse(passRes.stdout)).toEqual([]);

      // Also verify direct `binds schema` without `statement_schema_ok` rejects bad schema on HEAD (E708)!
      writeFileSync(
        join(dir, 'specs/filing.canon'),
        baseSpec + `
example "valid bound schema let"
  because "Validates bound schema on Statement let binding."
{
  let bad_stmt = Statement { quotes: [] }
  expect true
}
`,
        'utf8',
      );
      writeFileSync(
        join(dir, '.canon/task.canon'),
        readFileSync(join(dir, '.canon/task.canon'), 'utf8').replace(
          'rejects empty statement quotes and accepts quoted statement',
          'valid bound schema let',
        ),
        'utf8',
      );
      const schemaRejectRes = runCli(dir, ['task', 'verify', '--json']);
      expect(schemaRejectRes.status).toBe(1);
      const schemaRejectDiags = JSON.parse(schemaRejectRes.stdout) as { code: string; message: string }[];
      expect(schemaRejectDiags.some((d) => d.code === 'E708' && d.message.includes('StatementSchema'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
