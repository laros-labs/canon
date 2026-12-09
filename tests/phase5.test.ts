import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  checkFile,
  checkProgram,
  diffPrograms,
  evaluatePreToolHook,
  isCanonTargetPlugin,
  isProtectedSpecPath,
  parse,
  parseCanonConfig,
} from '../src/core/index.ts';
import { tsTargetPlugin } from '../src/targets/ts/index.ts';

const ROOT = resolve(import.meta.dirname, '..');

function getNodeMajorVersion(nodePath: string): number | null {
  const ver = spawnSync(nodePath, ['-v'], { encoding: 'utf8' });
  if (ver.status !== 0) return null;
  const match = /^v(\d+)\./.exec(ver.stdout.trim());
  return match !== null ? Number(match[1]) : null;
}

function resolveNodeBin(): string {
  const probe = spawnSync('which', ['node'], { encoding: 'utf8' });
  if (probe.status === 0 && probe.stdout.trim().length > 0) {
    const candidate = probe.stdout.trim();
    const major = getNodeMajorVersion(candidate);
    if (major !== null && major >= 22) {
      return candidate;
    }
  }
  const nvmDir = join(homedir(), '.nvm', 'versions', 'node');
  if (existsSync(nvmDir)) {
    const versions = readdirSync(nvmDir)
      .map((dir) => {
        const m = /^v(\d+)\.(\d+)\.(\d+)$/.exec(dir);
        if (m === null) return null;
        return { dir, major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
      })
      .filter((v): v is { dir: string; major: number; minor: number; patch: number } => v !== null && v.major >= 22)
      .sort((a, b) => b.major - a.major || b.minor - a.minor || b.patch - a.patch);
    for (const v of versions) {
      const candidate = join(nvmDir, v.dir, 'bin', 'node');
      if (existsSync(candidate)) return candidate;
    }
  }
  return 'node';
}

const NODE_BIN = resolveNodeBin();
const NODE_PATH_PREFIX = dirname(NODE_BIN).startsWith('/')
  ? `${dirname(NODE_BIN)}:${process.env.PATH ?? ''}`
  : (process.env.PATH ?? '');

let tmpDistRoot = '';
let tmpDistDir = '';

beforeAll(() => {
  tmpDistRoot = mkdtempSync(join(tmpdir(), 'canon-dist-'));
  tmpDistDir = join(tmpDistRoot, 'dist');
  const tscBin = join(ROOT, 'node_modules/typescript/bin/tsc');
  const buildRes = spawnSync(
    NODE_BIN,
    [tscBin, '-p', join(ROOT, 'tsconfig.build.json'), '--outDir', tmpDistDir],
    { cwd: ROOT, encoding: 'utf8' },
  );
  if (buildRes.status !== 0) {
    throw new Error(`tsc build failed:\n${buildRes.stdout}\n${buildRes.stderr}`);
  }
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as Record<string, unknown>;
  writeFileSync(
    join(tmpDistRoot, 'package.json'),
    JSON.stringify({ ...pkg, type: 'module' }, null, 2),
    'utf8',
  );
  // Sibling symlink lets Node resolve peer `typescript` when executing tmpDistDir,
  // while keeping tmpDistDir itself free of node_modules for standalone copying.
  symlinkSync(join(ROOT, 'node_modules'), join(tmpDistRoot, 'node_modules'), 'dir');
}, 20_000);

afterAll(() => {
  if (tmpDistRoot.length > 0) {
    rmSync(tmpDistRoot, { recursive: true, force: true });
  }
});

function runCli(args: readonly string[], options?: { cwd?: string; stdin?: string; env?: Record<string, string> }) {
  return spawnSync(process.execPath, [join(ROOT, 'src/cli/bin.ts'), ...args], {
    cwd: options?.cwd ?? ROOT,
    input: options?.stdin,
    encoding: 'utf8',
    env: { ...process.env, PATH: NODE_PATH_PREFIX, ...(options?.env ?? {}) },
  });
}

describe('Phase 5: diffPrograms AST + finite grid comparison', () => {
  test('reports ownership and use changes without counting comments or import order', () => {
    const programFor = (metadata: string) => {
      const inputs = [
        { file: 'shared.canon', source: 'canon 0.8\narea shared\nenum Kind = first | second\nenum Other = x | y\n' },
        { file: 'app.canon', source: `canon 0.8\narea app\n${metadata}\n` },
      ];
      const checked = checkProgram(inputs.map(({ file, source }) => ({ file, ast: parse(source, file).ast! })));
      expect(checked.diagnostics).toEqual([]);
      return checked.program;
    };
    const base = programFor('  owns code "src/app/"\nuse shared::Kind\nuse shared::Other');
    const reordered = programFor('  -- Ownership\n  owns code "src/app/"\nuse shared::{ Other, Kind }');
    expect(diffPrograms(base, reordered).changed_symbols).toEqual([]);

    for (const head of [
      programFor('  owns code "src/new/"\nuse shared::Kind\nuse shared::Other'),
      programFor('  owns code "src/app/"\nuse shared::Other'),
    ]) {
      expect(diffPrograms(base, head).changed_symbols).toEqual([
        { area: 'app', kind: 'area_header', name: 'app', change: 'modified', old_decisions: [], new_decisions: [] },
      ]);
    }
  });

  test('compares valid grids beyond the former 4096-cell diff limit', () => {
    const names = Array.from({ length: 13 }, (_, index) => `input_${index}`);
    const programFor = (outcome: boolean) => {
      const parsed = parse(`canon 0.8
area sample
grid decide(${names.map((name) => `${name}: Bool`).join(', ')}) -> Bool because "One outcome for all inputs." {
  | ${names.join(' | ')} | => result |
  | ${names.map(() => '_').join(' | ')} | => ${outcome} |
}
`, 'sample.canon');
      expect(parsed.diagnostics).toEqual([]);
      const checked = checkFile(parsed.ast!);
      expect(checked.diagnostics).toEqual([]);
      return checked.program;
    };
    const report = diffPrograms(programFor(false), programFor(true));
    const flips = report.changed_symbols[0]?.grid_flips;
    expect(flips).toHaveLength(8192);
    expect(flips?.[0]).toEqual({
      inputs: names.map(() => 'false'),
      old_outcome: 'false',
      new_outcome: 'true',
    });
  });

  test('reports added, modified, removed symbols, finite grid_flips, decisions, and W307', () => {
    const baseSrc = `canon 0.8
area route
enum Mode = direct | proxied | blocked
grid decide(m: Mode, trusted: Bool) -> Bool
  because "Routing base policy." ["d_base"]
  | m       | trusted | => out  |
  | direct  | _       | => true |
  | _       | true    | => true |
  | _       | false   | => false |

rule legacy() -> Int because "Will be removed." = 1
`;
    const headSrc = `canon 0.8
area route
enum Mode = direct | proxied | blocked | audited
grid decide(m: Mode, trusted: Bool) -> Bool
  because "Tightened routing policy." ["d_base", "ADR-42"]
  | m       | trusted | => out   |
  | direct  | _       | => true  |
  | _       | true    | => false |
  | _       | false   | => false |

rule added_fn() -> Int because "Newly added." ["ADR-43"] = 2
`;

    const baseAst = parse(baseSrc, 'specs/route.canon').ast!;
    const headAst = parse(headSrc, 'specs/route.canon').ast!;
    const baseProg = checkFile({ file: 'specs/route.canon', ast: baseAst }).program;
    const headProg = checkFile({ file: 'specs/route.canon', ast: headAst }).program;

    const report = diffPrograms(baseProg, headProg, 'origin/main');
    expect(report.base_ref).toBe('origin/main');

    const gridDiff = report.changed_symbols.find((s) => s.name === 'decide');
    expect(gridDiff).toBeDefined();
    expect(gridDiff!.change).toBe('modified');
    expect(gridDiff!.old_decisions).toEqual(['d_base']);
    expect(gridDiff!.new_decisions).toEqual(['d_base', 'ADR-42']);
    expect(gridDiff!.grid_flips?.length).toBeGreaterThanOrEqual(2);
    expect(gridDiff!.grid_flips).toContainEqual({
      inputs: ['proxied', 'true'],
      old_outcome: 'true',
      new_outcome: 'false',
    });

    const added = report.changed_symbols.find((s) => s.name === 'added_fn');
    expect(added?.change).toBe('added');
    expect(added?.new_decisions).toEqual(['ADR-43']);

    const removed = report.changed_symbols.find((s) => s.name === 'legacy');
    expect(removed?.change).toBe('removed');

    expect(report.wildcard_absorptions).toEqual([
      {
        area: 'route',
        grid: 'decide',
        enum_name: 'Mode',
        new_variants: ['audited'],
      },
    ]);
    expect(report.diagnostics.some((d) => d.code === 'W307' && d.severity === 'warning')).toBe(true);
  });
});

describe('Phase 5: canon hook pre-tool read-only spec lock & --no-verify protection', () => {
  test('blocks edits to specs/*.canon, *.known.json, canon.toml and unlocks on CANON_SPEC_UNLOCK or --decision', () => {
    const blockedCanon = evaluatePreToolHook(
      JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: 'specs/payments.canon' } }),
    );
    expect(blockedCanon.allow).toBe(false);
    expect(blockedCanon.code).toBe('SPEC_LOCKED');

    const blockedKnown = evaluatePreToolHook(
      JSON.stringify({ tool_name: 'Write', tool_input: { path: 'tests/payments.known.json' } }),
    );
    expect(blockedKnown.allow).toBe(false);
    expect(blockedKnown.code).toBe('SPEC_LOCKED');

    const blockedToml = evaluatePreToolHook(
      JSON.stringify({ tool_name: 'edit_file', tool_input: { TargetFile: './canon.toml' } }),
    );
    expect(blockedToml.allow).toBe(false);

    const allowedSrc = evaluatePreToolHook(
      JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: 'src/payments/service.ts' } }),
    );
    expect(allowedSrc.allow).toBe(true);

    const unlockedEnv = evaluatePreToolHook(
      JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: 'specs/payments.canon' } }),
      { specUnlocked: true },
    );
    expect(unlockedEnv.allow).toBe(true);

    const unlockedDec = evaluatePreToolHook(
      JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: 'specs/payments.canon' } }),
      { decisionUnlock: 'd_01J9X' },
    );
    expect(unlockedDec.allow).toBe(true);
  });

  test('blocks mutating bash on protected paths while allowing read-only bash, and always blocks --no-verify', () => {
    const mutatingEcho = evaluatePreToolHook(
      JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'echo "oops" >> specs/auth.canon' } }),
    );
    expect(mutatingEcho.allow).toBe(false);
    expect(mutatingEcho.code).toBe('SPEC_LOCKED');

    const readOnlyCat = evaluatePreToolHook(
      JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'cat specs/auth.canon | head -n 20' } }),
    );
    expect(readOnlyCat.allow).toBe(true);

    // Even when specs are unlocked, git --no-verify / -n / HUSKY=0 stay blocked.
    for (const cmd of [
      'git commit --no-verify -m "skip"',
      'git commit -n -m "skip"',
      'git commit -an -m "skip"',
      'HUSKY=0 git commit -m "skip"',
    ]) {
      const res = evaluatePreToolHook(
        JSON.stringify({ tool_name: 'Bash', tool_input: { command: cmd } }),
        { specUnlocked: true },
      );
      expect(res.allow).toBe(false);
      expect(res.code).toBe('NO_VERIFY_BLOCKED');
    }
  });

  test('CLI canon hook pre-tool exits 2 with stderr reason on block and 0 on allow', () => {
    const blocked = runCli(['hook', 'pre-tool'], {
      stdin: JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: 'specs/auth.canon' } }),
    });
    expect(blocked.status).toBe(2);
    expect(blocked.stderr).toContain('read-only');

    const unlockedCli = runCli(['hook', 'pre-tool', '--decision', 'ADR-7'], {
      stdin: JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: 'specs/auth.canon' } }),
    });
    expect(unlockedCli.status).toBe(0);
  });

  test('CLI spec lock recognizes workspace aliases for existing and new files', () => {
    const root = mkdtempSync(join(tmpdir(), 'canon-hook-paths-'));
    try {
      const workspace = join(root, 'workspace');
      const alias = join(root, 'workspace-alias');
      mkdirSync(join(workspace, 'specs'), { recursive: true });
      writeFileSync(join(workspace, 'canon.toml'), '');
      symlinkSync(workspace, alias, 'dir');

      for (const file of ['canon.toml', 'specs/draft.canon']) {
        const blocked = runCli(['hook', 'pre-tool'], {
          cwd: workspace,
          stdin: JSON.stringify({ tool_name: 'Write', tool_input: { file_path: join(alias, file) } }),
        });
        expect(blocked.status).toBe(2);
      }
      const allowed = runCli(['hook', 'pre-tool'], {
        cwd: workspace,
        stdin: JSON.stringify({ tool_name: 'Write', tool_input: { file_path: join(alias, 'src/app.ts') } }),
      });
      expect(allowed.status).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('Phase 5: tsTargetPlugin boundaries, schemas, hygiene & code surface', () => {
  test('resolves bare schema bindings through workspace tsconfig paths before checking their members', () => {
    const file = 'specs/sample.canon';
    const parsed = parse(`canon 0.8
area sample
  binds schema Mode = "@app/shape"::ModeSchema
enum Mode = ready | done
`, file);
    expect(parsed.diagnostics).toEqual([]);
    const checked = checkFile({ file, ast: parsed.ast! });
    expect(checked.diagnostics).toEqual([]);

    const context = {
      config: parseCanonConfig(''),
      program: checked.program,
      workspaceRoot: ROOT,
    };
    const analyze = (members: string) => tsTargetPlugin.analyzeBoundaries!({
      ...context,
      files: [
        { path: 'tsconfig.json', content: '{"compilerOptions":{"baseUrl":".","paths":{"@app/*":["src/*"]}}}' },
        { path: 'src/shape.ts', content: `export const ModeSchema = z.enum(${members});` },
      ],
    });
    expect(analyze('["ready","done"]')).toEqual([]);
    expect(analyze('["ready"]').map((d) => d.code)).toEqual(['E502']);
  });

  test('enforces owns code (E504), owns enum (E505), binds schema (E501/E502), siblings_isolated (E511), only_in (E512), banned_calls (E513), and W514', () => {
    const coreSpec = `canon 0.8
area egress
  owns code "src/core/security/egress/"
`;
    const routeSpec = `canon 0.8
area routing
  owns code "src/routing/"
  owns enum RouteKind
  imports code egress
  binds schema RouteKind = "src/routing/schema.ts"::RouteKindSchema
  binds schema MissingSchema = "src/routing/schema.ts"::MissingSchemaExport

enum RouteKind = direct | proxied
record MissingSchema {
  x: Int
}
`;
    const checked = checkProgram([
      { file: 'specs/egress.canon', ast: parse(coreSpec, 'specs/egress.canon').ast! },
      { file: 'specs/routing.canon', ast: parse(routeSpec, 'specs/routing.canon').ast! },
    ]);
    expect(checked.diagnostics).toHaveLength(0);

    const cfg = parseCanonConfig(`
[code_areas]
billing = ["src/billing/"]

[boundaries]
siblings_isolated = ["packages/packs/"]
only_in = [{ packages = ["@anthropic-ai/*"], folders = ["src/core/security/egress/"] }]
banned_calls = [{ folders = ["src/core/"], patterns = ["Date.now", "Math.random"] }]

[hygiene]
max_code_lines = 5
max_test_lines = 8
`);

    const files = [
      {
        path: 'src/routing/schema.ts',
        content: `import { z } from 'zod';\nexport const RouteKindSchema = z.enum(['direct', 'wrong']);\n`,
      },
      {
        path: 'src/routing/router.ts',
        content: `import { send } from '../core/security/egress/client';\nimport { bill } from '../billing/charge';\nexport { send, bill };\n`,
      },
      {
        path: 'src/billing/charge.ts',
        content: `import { RouteKind } from '../routing/schema';\nexport function check(k: string) {\n  if (k === RouteKind.direct || k === 'proxied') return 1;\n  return 0;\n}\n`,
      },
      {
        path: 'packages/packs/slack/index.ts',
        content: `import { helper } from '../github/index';\nimport Anthropic from '@anthropic-ai/sdk';\nexport { helper, Anthropic };\n`,
      },
      {
        path: 'packages/packs/github/index.ts',
        content: `export const helper = 1;\n`,
      },
      {
        path: 'src/core/security/egress/client.ts',
        content: `import Anthropic from '@anthropic-ai/sdk';\nexport function now() {\n  const x = Date.now();\n  const y = Math.random();\n  return x + y;\n}\nexport { Anthropic };\n`,
      },
    ];

    const boundaryDiags = tsTargetPlugin.analyzeBoundaries!({
      program: checked.program,
      config: cfg,
      workspaceRoot: '/virtual',
      files,
    });
    const codes = boundaryDiags.map((d) => d.code);

    expect(codes).toContain('E504'); // routing importing billing without imports code
    expect(codes).toContain('E505'); // billing branching on owned RouteKind enum
    expect(codes).toContain('E501'); // MissingSchemaExport missing
    expect(codes).toContain('E502'); // RouteKindSchema member mismatch ('wrong' vs 'proxied')
    expect(codes).toContain('E511'); // slack pack importing sibling github pack
    expect(codes).toContain('E512'); // @anthropic-ai/sdk outside egress folder
    expect(codes).toContain('E513'); // Date.now & Math.random inside src/core/

    // Verify src/core/security/egress importing @anthropic-ai/sdk did NOT emit E512
    const e512s = boundaryDiags.filter((d) => d.code === 'E512');
    expect(e512s.every((d) => d.file === 'packages/packs/slack/index.ts')).toBe(true);

    const hygieneDiags = tsTargetPlugin.analyzeHygiene!({
      program: checked.program,
      config: cfg,
      workspaceRoot: '/virtual',
      files,
    });
    expect(hygieneDiags.some((d) => d.code === 'W514' && d.file === 'src/core/security/egress/client.ts')).toBe(true);

    const delta = tsTargetPlugin.analyzeCodeSurface!({
      program: checked.program,
      config: cfg,
      baseRef: 'origin/main',
      changedFiles: [
        {
          path: 'src/db/schema.ts',
          baseContent: 'export type OldType = string;\n',
          headContent: `export type OldType = string;
export interface AuditEntry { id: string; }
export const usersTable = pgTable('users', {});
export function badFn(x: any) {
  try { return x; } catch {}
}
`,
        },
      ],
    });
    expect(delta.newTypes).toEqual(['src/db/schema.ts::AuditEntry']);
    expect(delta.newExports).toEqual(['src/db/schema.ts::badFn', 'src/db/schema.ts::usersTable']);
    expect(delta.newTables).toEqual(['src/db/schema.ts::usersTable']);
    expect(delta.warnings.some((w) => w.includes('explicit "any"'))).toBe(true);
    expect(delta.warnings.some((w) => w.includes('empty catch'))).toBe(true);
  });
});

describe('Phase 5: end-to-end canon check, diff --json --strict, [governance], and Node built CLI', () => {
  test('auto-discovers specs_dir in canon check, runs canon diff --json/--strict with governance pipe in temp git repo', () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-phase5-git-'));
    try {
      const write = (rel: string, content: string) => {
        const full = join(dir, rel);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, content, 'utf8');
      };

      const git = (...args: string[]) => {
        const res = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
        if (res.status !== 0) {
          throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
        }
      };

      git('init');
      git('config', 'user.email', 'test@example.com');
      git('config', 'user.name', 'Test');

      write(
        'canon.toml',
        `[project]
specs_dir = "specs"
target = "ts"

[governance]
enabled = true
require_decisions = true
`,
      );
      write(
        'specs/auth.canon',
        `canon 0.8
area auth
enum Role = guest | admin
rule can_edit(r: Role) -> Bool because "Admins only." ["ADR-1"] = r == admin
`,
      );
      write('src/app.ts', 'export const baseVal = 1;\n');
      git('add', '.');
      git('commit', '-m', 'base commit');
      git('branch', '-M', 'main');

      // Modify spec without a decision ID on a new rule & add TS export + table
      write(
        'specs/auth.canon',
        `canon 0.8
area auth
enum Role = guest | admin
rule can_edit(r: Role) -> Bool because "Admins only." ["ADR-1"] = r == admin
rule can_delete(r: Role) -> Bool because "Missing decision id." = r == admin
`,
      );
      write('src/app.ts', 'export const baseVal = 1;\nexport interface NewSession { id: string; }\n');

      // 1. canon check auto-discovers specs/auth.canon
      const chk = runCli(['check'], { cwd: dir });
      expect(chk.status).toBe(0);

      // 2. canon diff main --json emits changed_symbols + code_surface
      const diffJson = runCli(['diff', 'main', '--json'], { cwd: dir });
      expect(diffJson.status).toBe(0);
      const parsedDiff = JSON.parse(diffJson.stdout) as {
        base_ref: string;
        changed_symbols: { name: string; change: string }[];
        code_surface?: { newTypes: string[] };
      };
      expect(parsedDiff.base_ref).toBe('main');
      expect(parsedDiff.changed_symbols.some((s) => s.name === 'can_delete' && s.change === 'added')).toBe(true);
      expect(parsedDiff.code_surface?.newTypes).toEqual(['src/app.ts::NewSession']);

      // 3. canon diff main --strict fails with E701 because require_decisions = true
      const strictMissingDec = runCli(['diff', 'main', '--json', '--strict'], { cwd: dir });
      expect(strictMissingDec.status).toBe(1);
      const strictReport = JSON.parse(strictMissingDec.stdout) as { diagnostics: { code: string }[] };
      expect(strictReport.diagnostics.some((d) => d.code === 'E701')).toBe(true);

      // 4. Add decision ID + wire mock [governance].verify_cmd returning W702 & E701
      write(
        'scripts/gov.mjs',
        `import { readFileSync } from 'node:fs';
const input = JSON.parse(readFileSync(0, 'utf8'));
const hasDeleted = input.cited_decisions.some(c => c.decisions.includes('d_bad'));
console.log(JSON.stringify({
  ok: !hasDeleted,
  diagnostics: hasDeleted
    ? [
        { symbol: 'auth::can_edit', status: 'superseded', message: 'Old decision', superseded_by: 'ADR-99' },
        { symbol: 'auth::can_delete', status: 'rejected', message: 'Rejected decision d_bad' }
      ]
    : []
}));
`,
      );
      write(
        'canon.toml',
        `[project]
specs_dir = "specs"
target = "ts"

[governance]
enabled = true
require_decisions = true
verify_cmd = "node scripts/gov.mjs"
`,
      );
      write(
        'specs/auth.canon',
        `canon 0.8
area auth
enum Role = guest | admin
rule can_edit(r: Role) -> Bool because "Admins only." ["ADR-1"] = r == admin
rule can_delete(r: Role) -> Bool because "Audited delete." ["d_bad"] = r == admin
`,
      );

      const strictGov = runCli(['diff', 'main', '--json', '--strict'], { cwd: dir });
      expect(strictGov.status).toBe(1);
      const govReport = JSON.parse(strictGov.stdout) as { diagnostics: { code: string }[] };
      expect(govReport.diagnostics.some((d) => d.code === 'W702')).toBe(true);
      expect(govReport.diagnostics.some((d) => d.code === 'E701')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('built dist/cli/bin.js runs cleanly under Node 22+', () => {
    const builtCli = join(tmpDistDir, 'cli/bin.js');
    const payments = join(ROOT, 'examples/payments.canon');
    const res = spawnSync(NODE_BIN, [builtCli, 'check', payments], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('canon check: 1 file(s) ok');
  });
});

describe('Phase 5 reviewer regression suite', () => {
  test('Bugs 1–3: ambiguous outcome grid_flips, no phantom flips on added variants, and multi-column W307', () => {
    const baseSrc = `canon 0.8
area dec
enum A = a1 | a2
enum B = b1 | b2
enum Out1 = shared | only1
enum Out2 = shared | only2

grid g(flag: Bool, b: B) -> Out1 because "Test ambiguous & multi-col." ["d1"] {
  | flag  | b  | => out    |
  | true  | b1 | => shared |
  | true  | b2 | => only1  |
  | false | _  | => shared |
}
`;
    const headSrc = `canon 0.8
area dec
enum A = a1 | a2
enum B = b1 | b2 | b3
enum Out1 = shared | only1
enum Out2 = shared | only2

grid g(flag: Bool, b: B) -> Out1 because "Test ambiguous & multi-col." ["d1"] {
  | flag  | b  | => out    |
  | true  | b1 | => only1  |
  | true  | _  | => only1  |
  | false | _  | => shared |
}
`;
    const baseProg = checkFile({ file: 'specs/dec.canon', ast: parse(baseSrc, 'specs/dec.canon').ast! }).program;
    const headProg = checkFile({ file: 'specs/dec.canon', ast: parse(headSrc, 'specs/dec.canon').ast! }).program;
    const report = diffPrograms(baseProg, headProg, 'origin/main');
    const gDiff = report.changed_symbols.find((s) => s.name === 'g');

    // Bug 1: ambiguous `shared` (Out1 vs Out2) still evaluates via expectedHint
    // Bug 3: (true, b3) and (false, b3) must NOT produce phantom flips
    expect(gDiff?.grid_flips).toEqual([
      { inputs: ['true', 'b1'], old_outcome: 'shared', new_outcome: 'only1' },
    ]);
    // Bug 2: row `| true | b1 | => only1 |` does NOT stop W307 from catching `b3` absorbed by `| true | _ |`
    expect(report.wildcard_absorptions).toEqual([
      { area: 'dec', grid: 'g', enum_name: 'B', new_variants: ['b3'] },
    ]);
  });

  test('Bugs 4–5 & Nit 6: shell arg target accuracy, git push/hooksPath block, and target emitter validation', () => {
    // Allow stdout redirect to /tmp & cp out of specs
    expect(
      evaluatePreToolHook(
        JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'canon check specs/a.canon > /tmp/out.txt' } }),
      ).allow,
    ).toBe(true);
    expect(
      evaluatePreToolHook(
        JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'cp specs/a.canon /tmp/backup.txt' } }),
      ).allow,
    ).toBe(true);

    // Block overwrite into specs & inline node writeFileSync
    expect(
      evaluatePreToolHook(
        JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'cp /tmp/x specs/a.canon' } }),
      ).allow,
    ).toBe(false);
    expect(
      evaluatePreToolHook(
        JSON.stringify({
          tool_name: 'Bash',
          tool_input: { command: `node -e "fs.writeFileSync('specs/a.canon', '')"` },
        }),
      ).allow,
    ).toBe(false);

    // Block git push --no-verify and git -c core.hooksPath=...
    expect(
      evaluatePreToolHook(
        JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git push --no-verify origin main' } }),
        { specUnlocked: true },
      ).code,
    ).toBe('NO_VERIFY_BLOCKED');
    expect(
      evaluatePreToolHook(
        JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git -c core.hooksPath=/tmp/h commit -m x' } }),
        { specUnlocked: true },
      ).code,
    ).toBe('NO_VERIFY_BLOCKED');

    // Bug 5: isCanonTargetPlugin validates emitter shape
    expect(isCanonTargetPlugin({ id: 'bad', emitter: {} })).toBe(false);
    expect(isCanonTargetPlugin(tsTargetPlugin)).toBe(true);
  });

  test('Bugs 6–10 & Nits 5,7: POSIX line count, export {}, Zod chained/as const, packs root, Date.now.bind, enum scoping', () => {
    const spec = `canon 0.8
area routing
  owns code "src/routing/"
  owns enum RouteKind
  binds schema RouteKind = "src/routing/schema.ts"::RouteKindSchema

enum RouteKind = direct | proxied
`;
    const checked = checkProgram([
      { file: 'specs/routing.canon', ast: parse(spec, 'specs/routing.canon').ast! },
    ]);
    expect(checked.diagnostics).toHaveLength(0);

    const cfg = parseCanonConfig(`
[boundaries]
siblings_isolated = ["packages/packs/"]
banned_calls = [{ folders = ["src/core/"], patterns = ["Date.now"] }]

[hygiene]
max_code_lines = 3
`);

    const files = [
      // Bug 8: z.enum([... ] as const).readonly() exported via `export { RouteKindSchema }`
      {
        path: 'src/routing/schema.ts',
        content: `import { z } from 'zod';\nconst RouteKindSchema = z.enum(['direct', 'bad'] as const).readonly();\nexport { RouteKindSchema };\n`,
      },
      // Bug 9: root file directly under packages/packs/ importing ./slack/index is allowed
      {
        path: 'packages/packs/index.ts',
        content: `export { ok } from './slack/index';\n`,
      },
      {
        path: 'packages/packs/slack/index.ts',
        content: `export const ok = 1;\n`,
      },
      // Bug 10: Date.now.bind(Date) must trigger E513
      {
        path: 'src/core/clock.ts',
        content: `export const getNow = Date.now.bind(Date);\n`,
      },
      // Nit 5: importing `type { RouteKind }` does NOT taint unrelated `err.code === 'direct'`
      {
        path: 'src/other/unrelated.ts',
        content: `import type { RouteKind } from '../routing/schema';\nexport const fn = (err: { code: string }, r?: RouteKind) => err.code === 'direct';\n`,
      },
      // Bug 6: exact 3-line POSIX file with trailing \n must NOT trigger W514 against max_code_lines = 3
      {
        path: 'src/routing/three_lines.ts',
        content: 'const a = 1;\nconst b = 2;\nexport { a, b };\n',
      },
    ];

    const bDiags = tsTargetPlugin.analyzeBoundaries!({
      program: checked.program,
      config: cfg,
      workspaceRoot: '/virtual',
      files,
    });
    expect(bDiags.some((d) => d.code === 'E502' && d.message.includes('RouteKind'))).toBe(true);
    expect(bDiags.some((d) => d.code === 'E511')).toBe(false);
    expect(bDiags.filter((d) => d.code === 'E513' && d.file === 'src/core/clock.ts').length).toBe(1);
    expect(bDiags.some((d) => d.code === 'E505' && d.file === 'src/other/unrelated.ts')).toBe(false);

    const hDiags = tsTargetPlugin.analyzeHygiene!({
      program: checked.program,
      config: cfg,
      workspaceRoot: '/virtual',
      files: [files[5]!],
    });
    expect(hDiags.some((d) => d.code === 'W514')).toBe(false);

    // Bug 7 & Nit 7: `export { LocalFn }` captured, string `"// @ts-ignore"` ignored while comment flagged
    const delta = tsTargetPlugin.analyzeCodeSurface!({
      program: checked.program,
      config: cfg,
      baseRef: 'origin/main',
      changedFiles: [
        {
          path: 'src/surface.ts',
          baseContent: '',
          headContent: `const LocalFn = () => 1;\nconst txt = "// @ts-ignore";\n// @ts-nocheck\nexport { LocalFn, txt };\n`,
        },
      ],
    });
    expect(delta.newExports).toEqual(['src/surface.ts::LocalFn', 'src/surface.ts::txt']);
    expect(delta.warnings).toHaveLength(1);
    expect(delta.warnings[0]).toContain('@ts-nocheck');
  });

  test('Bugs 11–12 & Nits 2–3: governance enabled=false respected, codegen reads canon.toml defaults, exact E701 span', () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-phase5-regs-'));
    try {
      const write = (rel: string, content: string) => {
        const full = join(dir, rel);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, content, 'utf8');
      };
      const git = (...args: string[]) => {
        const res = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
        if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
      };

      git('init');
      git('config', 'user.email', 'test@example.com');
      git('config', 'user.name', 'Test');

      // Bug 11: governance.enabled = false disables verify_cmd & require_decisions
      // Nit 2: examples/ in baseRef must NOT appear as removed when specs_dir = "specs"
      write('examples/sample.canon', 'canon 0.8\narea sample\n');
      write(
        'canon.toml',
        `[project]
specs_dir = "specs"
gen_dir = "out-gen"
target = "typescript"

[governance]
enabled = false
require_decisions = true
verify_cmd = "exit 1"
`,
      );
      git('add', '.');
      git('commit', '-m', 'base');
      git('branch', '-M', 'main');

      write(
        'specs/rules.canon',
        `canon 0.8
area rules
rule always_ok(x: Bool) -> Bool because "No id yet." = x
`,
      );

      // canon check ignores verify_cmd because enabled = false
      expect(runCli(['check'], { cwd: dir }).status).toBe(0);

      // canon diff --strict succeeds because enabled = false, AND examples/sample.canon is not listed as removed (Nit 2)
      const diffDisabled = runCli(['diff', 'main', '--json', '--strict'], { cwd: dir });
      expect(diffDisabled.status).toBe(0);
      const parsedDisabled = JSON.parse(diffDisabled.stdout) as {
        changed_symbols: { area: string; change: string }[];
      };
      expect(parsedDisabled.changed_symbols.some((s) => s.area === 'sample')).toBe(false);

      // Bug 12: canon codegen reads gen_dir + specs_dir from canon.toml when omitted
      const cgRes = runCli(['codegen'], { cwd: dir });
      expect(cgRes.status).toBe(0);
      expect(existsSync(join(dir, 'out-gen/rules.oracle.gen.ts'))).toBe(true);

      // Nit 3: enable governance -> E701 uses the real rule decl line (>= 3), not line 1:1
      write(
        'canon.toml',
        `[project]
specs_dir = "specs"
gen_dir = "out-gen"
target = "typescript"

[governance]
enabled = true
require_decisions = true
`,
      );
      const strictEnabled = runCli(['diff', 'main', '--json', '--strict'], { cwd: dir });
      expect(strictEnabled.status).toBe(1);
      const strictJson = JSON.parse(strictEnabled.stdout) as {
        diagnostics: { code: string; span: { start: { line: number } } }[];
      };
      const e701 = strictJson.diagnostics.find((d) => d.code === 'E701');
      expect(e701?.span.start.line).toBe(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Full-repo Audit Phase 5 HIGH fixes (#1, #3–#13)', () => {
  test('#1 & #4: standalone dist/cli/bin.js runs without node_modules/typescript for --version, fmt, check; exits 2 on missing typescript or unknown target', () => {
    const tmpPkg = mkdtempSync(join(tmpdir(), 'canon-no-ts-'));
    try {
      cpSync(tmpDistDir, join(tmpPkg, 'dist'), { recursive: true });
      const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as Record<string, unknown>;
      writeFileSync(
        join(tmpPkg, 'package.json'),
        JSON.stringify({ ...pkg, type: 'module' }, null, 2),
        'utf8',
      );
      expect(existsSync(join(tmpPkg, 'node_modules'))).toBe(false);
      expect(existsSync(join(tmpPkg, 'dist/node_modules'))).toBe(false);
      const specPath = join(tmpPkg, 'specs/sample.canon');
      mkdirSync(join(tmpPkg, 'specs'), { recursive: true });
      const formattedSpec = [
        'canon 0.8',
        '',
        'area sample',
        '',
        'rule id(x: Int) -> Int',
        '  because "Identity."',
        '  = x',
        '',
      ].join('\n');
      writeFileSync(specPath, formattedSpec, 'utf8');

      const cli = join(tmpPkg, 'dist/cli/bin.js');
      expect(spawnSync(NODE_BIN, [cli, '--version'], { cwd: tmpPkg, encoding: 'utf8' }).status).toBe(0);
      expect(spawnSync(NODE_BIN, [cli, 'fmt', '--check', 'specs/sample.canon'], { cwd: tmpPkg, encoding: 'utf8' }).status).toBe(0);
      // No canon.toml and no owns code/owns enum/binds schema -> exits 0 without typescript
      expect(spawnSync(NODE_BIN, [cli, 'check', 'specs/sample.canon'], { cwd: tmpPkg, encoding: 'utf8' }).status).toBe(0);

      // With canon.toml (target = "typescript") and NO node_modules/typescript -> exits 2 with clear message
      writeFileSync(join(tmpPkg, 'canon.toml'), '[project]\ntarget = "typescript"\n', 'utf8');
      const missingTs = spawnSync(NODE_BIN, [cli, 'check'], { cwd: tmpPkg, encoding: 'utf8' });
      expect(missingTs.status).toBe(2);
      expect(missingTs.stderr.toLowerCase()).toContain('typescript');

      // Unknown target fails cleanly with exit 2 instead of silently exiting 0
      writeFileSync(join(tmpPkg, 'canon.toml'), '[project]\ntarget = "rust"\n', 'utf8');
      const unkTarget = runCli(['check'], { cwd: tmpPkg });
      expect(unkTarget.status).toBe(2);
      expect(unkTarget.stderr).toContain('Unknown target plugin');

      // `target = "ts-oracle"` resolves cleanly
      writeFileSync(join(tmpPkg, 'canon.toml'), '[project]\ntarget = "ts-oracle"\n', 'utf8');
      expect(runCli(['check'], { cwd: tmpPkg }).status).toBe(0);
    } finally {
      rmSync(tmpPkg, { recursive: true, force: true });
    }
  });

  test('#3, #5, #6: W514 test glob matching, E504 import=require / template / tsconfig paths, and binds_schema relative to .canon dir', () => {
    const coreSpec = `canon 0.8
area payments
  owns code "src/payments/"
`;
    const appSpec = `canon 0.8
area app
  owns code "src/app/"
  binds schema Item = "../src/app/schema.ts"::ItemSchema
  binds schema Escaped = "../../outside/bad.ts"::EscapedSchema

record Item { id: Int }
record Escaped { id: Int }
`;
    const checked = checkProgram([
      { file: 'specs/payments.canon', ast: parse(coreSpec, 'specs/payments.canon').ast! },
      { file: 'specs/app.canon', ast: parse(appSpec, 'specs/app.canon').ast! },
    ]);
    expect(checked.diagnostics).toEqual([]);

    const cfg = parseCanonConfig(`
[hygiene]
max_code_lines = 2
max_test_lines = 4
`);
    const files = [
      {
        path: 'tsconfig.json',
        content: JSON.stringify({
          compilerOptions: {
            baseUrl: '.',
            paths: { '@pay/*': ['src/payments/*'] },
          },
        }),
      },
      { path: 'src/payments/pay.ts', content: 'export const p = 1;\n' },
      {
        path: 'src/app/a.ts',
        content: "import x = require('../payments/pay');\nconst y = import(`../payments/pay`);\nimport { p } from '@pay/pay';\nexport { x, y, p };\n",
      },
      {
        path: 'src/app/schema.ts',
        content: 'import { z } from "zod";\nexport const ItemSchema = z.object({ id: z.number() });\n',
      },
      { path: 'tests/long.ts', content: 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\n' },
      { path: 'src/a/__tests__/big.test.ts', content: 'const 1=1;\nconst 2=2;\nconst 3=3;\nconst 4=4;\nconst 5=5;\n' },
    ];

    const bDiags = tsTargetPlugin.analyzeBoundaries!({
      program: checked.program,
      config: cfg,
      workspaceRoot: '/virtual-root',
      files,
    });
    // import = require, template import, and @pay/pay all hit E504
    expect(bDiags.filter((d) => d.code === 'E504').length).toBe(3);
    // Relative "../src/app/schema.ts" resolves cleanly without E501, while "../../outside/bad.ts" hits E501
    const e501s = bDiags.filter((d) => d.code === 'E501');
    expect(e501s).toHaveLength(1);
    expect(e501s[0]!.message).toContain('outside/bad.ts');

    const hDiags = tsTargetPlugin.analyzeHygiene!({
      program: checked.program,
      config: cfg,
      workspaceRoot: '/virtual-root',
      files: [files[4]!, files[5]!],
    });
    // tests/long.ts has 3 lines <= max_test_lines=4 -> NO W514 (previously matched max_code_lines=2)
    expect(hDiags.some((d) => d.file === 'tests/long.ts')).toBe(false);
    // src/a/__tests__/big.test.ts has 5 lines > max_test_lines=4 -> W514
    expect(hDiags.some((d) => d.file === 'src/a/__tests__/big.test.ts' && d.code === 'W514')).toBe(true);
  });

  test('#7–#9: hook catches quoted/abbreviated --no-ver, -ccore.hookspath, &, >|, --target-directory=, sed --in-place, python3.12, case paths, and apply_patch', () => {
    for (const cmd of [
      'git commit "--no-verify" -m x',
      'git commit --no-veri -m x',
      'git -ccore.hookspath=/dev/null commit -m x',
      'sleep 1 & rm specs/a.canon',
      'echo hi >| specs/a.canon',
      'cp --target-directory=specs/a.canon /tmp/x',
      'sed --in-place "s/a/b/" specs/a.canon',
      'git -C . checkout specs/a.canon',
      'python3.12 -c "import shutil; shutil.copy(\'/tmp/x\', \'specs/a.canon\')"',
    ]) {
      const r = evaluatePreToolHook(
        JSON.stringify({ tool_name: 'run_shell_command', tool_input: { command: cmd } }),
      );
      expect(r.allow).toBe(false);
    }

    // Non-Claude argv shell & apply_patch & case-insensitive paths
    expect(
      evaluatePreToolHook(
        JSON.stringify({ tool_name: 'shell', tool_input: { command: ['rm', 'SPECS/a.canon'] } }),
      ).allow,
    ).toBe(false);
    expect(
      evaluatePreToolHook(
        JSON.stringify({
          tool_name: 'apply_patch',
          tool_input: { patch: '*** Begin Patch\n*** Update File: specs/a.CANON\n*** End Patch' },
        }),
      ).allow,
    ).toBe(false);
    expect(
      evaluatePreToolHook(
        JSON.stringify({ tool_name: 'replace', tool_input: { path: 'Canon.toml' } }),
      ).allow,
    ).toBe(false);
  });

  test('#10–#11: governance handles null JSON, [null] diagnostics, and non-zero exit with warnings', () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-gov-hardening-'));
    try {
      mkdirSync(join(dir, 'specs'), { recursive: true });
      writeFileSync(join(dir, 'specs/a.canon'), 'canon 0.8\narea a\nrule r() -> Int because "Ok." ["D1"] = 1\n');

      for (const scriptBody of [
        'console.log("null");',
        'console.log(JSON.stringify({ ok: true, diagnostics: [null] }));',
        'console.log(JSON.stringify({ diagnostics: [{ symbol: "a::r", status: "superseded", message: "Warn" }] })); process.exit(1);',
      ]) {
        writeFileSync(join(dir, 'gov.mjs'), scriptBody, 'utf8');
        writeFileSync(
          join(dir, 'canon.toml'),
          '[project]\nspecs_dir = "specs"\n[governance]\nenabled = true\nverify_cmd = "node gov.mjs"\n',
        );
        const res = runCli(['check'], { cwd: dir });
        expect(res.status).toBe(1);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('#12 & #13: canon diff works from subdirectories with specs_dir="." and catches cross-area W307 across match & otherwise', () => {
    // #13 cross-area enum W307 in grid, match wildcard, and rule otherwise
    const baseCore = 'canon 0.8\narea core\nenum Kind = k1 | k2\n';
    const headCore = 'canon 0.8\narea core\nenum Kind = k1 | k2 | k3\n';
    const appSpec = `canon 0.8
area app
use core::Kind
grid g(k: Kind) -> Int because "Grid wildcard." {
  | k  | => out |
  | k1 | => 1   |
  | _  | => 0   |
}
rule r_match(k: Kind) -> Int because "Match wildcard." = match k {
  | k1 => 1
  | _ => 0
}
rule r_cases(k: Kind) -> Int because "Rule otherwise." {
  when k == k1 => 1
  when k == k2 => 2
  otherwise => 0
}
`;
    const bProg = checkProgram([
      { file: 'core.canon', ast: parse(baseCore, 'core.canon').ast! },
      { file: 'app.canon', ast: parse(appSpec, 'app.canon').ast! },
    ]).program;
    const hProg = checkProgram([
      { file: 'core.canon', ast: parse(headCore, 'core.canon').ast! },
      { file: 'app.canon', ast: parse(appSpec, 'app.canon').ast! },
    ]).program;
    const diffRes = diffPrograms(bProg, hProg, 'origin/main');
    expect(diffRes.wildcard_absorptions.length).toBeGreaterThanOrEqual(3);
    expect(diffRes.diagnostics.filter((d) => d.code === 'W307').length).toBeGreaterThanOrEqual(3);

    // #12 specs_dir = "." + running canon diff from a subdirectory
    const repo = mkdtempSync(join(tmpdir(), 'canon-subdir-diff-'));
    try {
      const git = (...args: string[]) => {
        const res = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
        if (res.status !== 0) throw new Error(res.stderr);
      };
      git('init');
      git('config', 'user.email', 'test@example.com');
      git('config', 'user.name', 'Test');
      mkdirSync(join(repo, 'pkg/specs'), { recursive: true });
      writeFileSync(join(repo, 'pkg/canon.toml'), '[project]\nspecs_dir = "."\n', 'utf8');
      writeFileSync(join(repo, 'pkg/a.canon'), 'canon 0.8\narea a\nrule keep() -> Int because "Stay." = 1\n', 'utf8');
      git('add', '.');
      git('commit', '-m', 'base');
      git('branch', '-M', 'main');

      writeFileSync(
        join(repo, 'pkg/a.canon'),
        'canon 0.8\narea a\nrule keep() -> Int because "Stay." = 1\nrule add_one() -> Int because "Added." = 2\n',
        'utf8',
      );
      const subDiff = runCli(['diff', 'main', '--json'], { cwd: join(repo, 'pkg') });
      expect(subDiff.status).toBe(0);
      const subJson = JSON.parse(subDiff.stdout) as {
        changed_symbols: { name: string; change: string }[];
      };
      expect(subJson.changed_symbols).toHaveLength(1);
      expect(subJson.changed_symbols[0]).toMatchObject({ name: 'add_one', change: 'added' });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('Phase 5 Hook HIGHs (#6–#8) and Target/Hygiene/CLI MEDIUM regressions', () => {
  test('Hook HIGHs #6–#8: write_file/Path, config-env/GIT_CONFIG_PARAMETERS/HUSKY=0, bash -c, quoted redir, mv -t, Bun.write/fs.rmSync/find -delete, []/{} fail-closed, workspace-anchored paths', () => {
    // write_file tool & Path input key
    expect(
      evaluatePreToolHook(
        JSON.stringify({ tool_name: 'write_file', tool_input: { Path: 'specs/auth.canon' } }),
      ).allow,
    ).toBe(false);

    // --config-env core.hooksPath, GIT_CONFIG_PARAMETERS, HUSKY=0
    for (const cmd of [
      'git --config-env core.hookspath=MY_VAR commit -m x',
      "GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/tmp/h'\" git commit -m x",
      'HUSKY=0 git push origin main',
      'bash -c "echo bad > specs/a.canon"',
      'echo bad > ""specs/a.canon',
      'echo bad > canon."toml"',
      'mv -t specs /tmp/new.canon',
      `bun -e "Bun.write('specs/a.canon', 'x')"`,
      `node -e "fs.rmSync('specs/a.canon')"`,
      'find specs -name "*.canon" -delete',
    ]) {
      const res = evaluatePreToolHook(
        JSON.stringify({ tool_name: 'Bash', tool_input: { command: cmd } }),
      );
      expect(res.allow).toBe(false);
    }

    // Fail-closed on non-object JSON payloads `[]` and `{}`
    expect(evaluatePreToolHook('[]').allow).toBe(false);
    expect(evaluatePreToolHook('{}').allow).toBe(false);

    // Workspace-anchored isProtectedSpecPath
    expect(isProtectedSpecPath('/repo/specs/a.canon', 'specs', '/repo')).toBe(true);
    expect(isProtectedSpecPath('/repo/canon.toml', 'specs', '/repo')).toBe(true);
    expect(isProtectedSpecPath('/other/specs/a.canon', 'specs', '/repo')).toBe(false);
    expect(isProtectedSpecPath('/other/canon.toml', 'specs', '/repo')).toBe(false);
  });

  test('Target boundaries MEDIUMs: union only_in, node:fs normalization, bracket/global/alias/shadowed banned_calls, E505 switch tightening, E504 ImportTypeNode, E502 export * + .extend/.omit + absolute area.file', () => {
    const coreSpec = `canon 0.8
area payments
  owns code "src/payments/"
`;
    const appSpec = `canon 0.8
area app
  owns code "src/app/"
  owns enum StatusKind
  binds schema StatusKind = "../src/app/schema/index.ts"::StatusKindSchema
  binds schema User = "../src/app/schema/index.ts"::UserSchema
  binds schema PartialUser = "../src/app/schema/index.ts"::PartialUserSchema

enum StatusKind = ok | error
record User {
  id: Int
  name: String
  role: String
}
record PartialUser {
  id: Int
  name: String
}
`;
    const checked = checkProgram([
      { file: '/virtual/specs/payments.canon', ast: parse(coreSpec, '/virtual/specs/payments.canon').ast! },
      { file: '/virtual/specs/app.canon', ast: parse(appSpec, '/virtual/specs/app.canon').ast! },
    ]);
    expect(checked.diagnostics).toEqual([]);

    const cfg = parseCanonConfig(`
[boundaries]
only_in = [
  { packages = ["@acme/*", "node:fs"], folders = ["src/a/"] },
  { packages = ["@acme/*"], folders = ["src/b/"] },
]
banned_calls = [{ folders = ["src/app/"], patterns = ["Date.now", "Math.random"] }]
`);

    const files = [
      // Union only_in: @acme/sdk allowed in src/b/, node:fs normalized against "node:fs" & "fs"
      { path: 'src/b/allowed.ts', content: `import { x } from '@acme/sdk';\nexport { x };\n` },
      { path: 'src/c/bad_pkg.ts', content: `import { x } from '@acme/sdk';\nimport fs from 'fs';\nexport { x, fs };\n` },
      { path: 'src/a/ok_fs.ts', content: `import fs from 'node:fs/promises';\nexport { fs };\n` },
      // Banned calls: bracket access, globalThis, destructuring, local alias -> E513; shadowed Date -> no E513
      {
        path: 'src/app/calls.ts',
        content: `
export function badCalls() {
  const a = Date['now']();
  const b = globalThis.Math['random']();
  const { now } = Date;
  const c = now();
  const fn = Date.now;
  const d = fn();
  return a + b + c + d;
}
export function shadowedCall(Date: { now(): number }) {
  return Date.now();
}
`,
      },
      // E505 tightened bare string switch: generic status switch with extra 'timeout' does NOT false-positive
      {
        path: 'src/other/switch.ts',
        content: `
export function describeResult(status: string) {
  switch (status) {
    case 'ok': return 1;
    case 'error': return 2;
    case 'timeout': return 3;
    default: return 0;
  }
}
`,
      },
      // E504 ImportTypeNode
      {
        path: 'src/app/type_import.ts',
        content: `export type PayRef = import('../payments/pay').Pay;\n`,
      },
      { path: 'src/payments/pay.ts', content: `export interface Pay { id: string }\n` },
      // E502 export * + .extend/.merge/.omit/.readonly/.describe
      {
        path: 'src/app/schema/index.ts',
        content: `export * from './sub';\n`,
      },
      {
        path: 'src/app/schema/sub.ts',
        content: `
import { z } from 'zod';
export const StatusKindSchema = z.enum(['ok', 'error']);
const BaseSchema = z.object({ id: z.number(), secret: z.string() });
const ExtraSchema = z.object({ role: z.string() });
export const UserSchema = BaseSchema.extend({ name: z.string() }).merge(ExtraSchema).omit({ secret: true }).readonly().describe('user');
export const PartialUserSchema = BaseSchema.pick({ id: true }).extend({ wrong: z.string() }).partial();
`,
      },
    ];

    const diags = tsTargetPlugin.analyzeBoundaries!({
      program: checked.program,
      config: cfg,
      workspaceRoot: '/virtual',
      files,
    });

    // Union only_in: src/b/allowed.ts & src/a/ok_fs.ts pass; src/c/bad_pkg.ts hits E512 twice
    expect(diags.filter((d) => d.code === 'E512' && d.file === 'src/b/allowed.ts')).toHaveLength(0);
    expect(diags.filter((d) => d.code === 'E512' && d.file === 'src/a/ok_fs.ts')).toHaveLength(0);
    expect(diags.filter((d) => d.code === 'E512' && d.file === 'src/c/bad_pkg.ts')).toHaveLength(2);

    // E513: badCalls triggers E513, shadowedCall (line 12) does NOT trigger E513
    const e513Calls = diags.filter((d) => d.code === 'E513' && d.file === 'src/app/calls.ts');
    expect(e513Calls.length).toBeGreaterThanOrEqual(4);
    expect(e513Calls.some((d) => d.span.start.line >= 11)).toBe(false);

    // E505: generic switch with extra 'timeout' does NOT false-positive
    expect(diags.some((d) => d.code === 'E505' && d.file === 'src/other/switch.ts')).toBe(false);

    // E504: ImportTypeNode caught
    expect(diags.some((d) => d.code === 'E504' && d.file === 'src/app/type_import.ts')).toBe(true);

    // E502: UserSchema matches via export * + extend/merge/omit/readonly/describe (no E502),
    // while PartialUserSchema mismatches (wrong vs name) -> E502; and no E501 despite absolute area.file!
    expect(diags.some((d) => d.code === 'E501')).toBe(false);
    const e502s = diags.filter((d) => d.code === 'E502');
    expect(e502s).toHaveLength(1);
    expect(e502s[0]!.message).toContain('PartialUser');
  });

  test('Hygiene MEDIUMs: diff smells against base & ignore @ts-ignore inside template literals', () => {
    const cfg = parseCanonConfig('');
    const checked = checkProgram([]);
    const delta = tsTargetPlugin.analyzeCodeSurface!({
      program: checked.program,
      config: cfg,
      baseRef: 'origin/main',
      changedFiles: [
        {
          path: 'src/existing.ts',
          baseContent: `export function keep(x: any) {\n  return x;\n}\n`,
          headContent: `// shifted down\nexport function keep(x: any) {\n  return x;\n}\nexport function brandNew() {\n  const s = \`ok \${1}\n// @ts-ignore\`;\n  return s;\n}\n`,
        },
        {
          path: 'src/added_smell.ts',
          baseContent: `export function a(x: any) { return x; }\n`,
          headContent: `export function a(x: any) { return x; }\nexport function b(y: any) { return y; }\n`,
        },
      ],
    });

    // Existing `any` in src/existing.ts moved lines -> NOT re-warned; template-literal `@ts-ignore` -> NOT warned
    expect(delta.warnings.some((w) => w.startsWith('src/existing.ts:'))).toBe(false);
    // Count of `any` in src/added_smell.ts increased from 1 to 2 -> exactly 1 warning emitted
    const addedSmellWarns = delta.warnings.filter((w) => w.startsWith('src/added_smell.ts:'));
    expect(addedSmellWarns).toHaveLength(1);
    expect(addedSmellWarns[0]).toContain('explicit "any"');
  });

  test('CLI MEDIUMs: fmt auto-discovery + E105/E108, target checks without canon.toml, diff non-strict diags + removed E701, broken canon.toml hook fallback, --config workspaceRoot', () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-cli-med-'));
    try {
      const write = (rel: string, content: string) => {
        const full = join(dir, rel);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, content, 'utf8');
      };
      const git = (...args: string[]) => {
        const res = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
        if (res.status !== 0) throw new Error(res.stderr);
      };

      // 1. canon fmt with --config workspace auto-discovery + formatting despite E105 & E108
      write('pkg/canon.toml', '[project]\nspecs_dir = "specs"\n');
      write(
        'pkg/specs/wrong_file.canon',
        'canon 0.8\narea real_area\nrule BadName(x: Int)->Int because "Case."=x\n',
      );
      const fmtRes = runCli(['fmt', '--config', 'pkg/canon.toml'], { cwd: dir });
      expect(fmtRes.status).toBe(0);
      expect(fmtRes.stdout).toContain('formatted');

      // 2. canon check triggers target analysis (E504) when .canon declares owns code WITHOUT canon.toml
      const noTomlDir = join(dir, 'no-toml');
      mkdirSync(join(noTomlDir, 'specs'), { recursive: true });
      mkdirSync(join(noTomlDir, 'src/a'), { recursive: true });
      mkdirSync(join(noTomlDir, 'src/b'), { recursive: true });
      writeFileSync(
        join(noTomlDir, 'specs/a.canon'),
        'canon 0.8\narea a\n  owns code "src/a/"\n',
      );
      writeFileSync(
        join(noTomlDir, 'specs/b.canon'),
        'canon 0.8\narea b\n  owns code "src/b/"\n',
      );
      writeFileSync(join(noTomlDir, 'src/a/index.ts'), "import { x } from '../b/index';\nexport { x };\n");
      writeFileSync(join(noTomlDir, 'src/b/index.ts'), 'export const x = 1;\n');
      const noTomlChk = runCli(['check', 'specs/a.canon', 'specs/b.canon'], { cwd: noTomlDir });
      expect(noTomlChk.status).toBe(1);
      expect(noTomlChk.stderr).toContain('E504');

      // 3. canon diff: non-strict surfaces headChecked.diags; --strict with require_decisions flags removed symbols with E701
      git('init');
      git('config', 'user.email', 'test@example.com');
      git('config', 'user.name', 'Test');
      write(
        'canon.toml',
        '[project]\nspecs_dir = "specs"\n[governance]\nenabled = true\nrequire_decisions = true\n',
      );
      write(
        'specs/auth.canon',
        'canon 0.8\narea auth\nrule stay() -> Int because "Stay." ["D1"] = 1\nrule to_remove() -> Int because "Legacy." ["D1"] = 2\n',
      );
      git('add', 'canon.toml', 'specs/auth.canon');
      git('commit', '-m', 'base');
      git('branch', '-M', 'main');

      // Remove `to_remove` AND introduce a type error `x + true` (or unknown var) for non-strict diff check
      write(
        'specs/auth.canon',
        'canon 0.8\narea auth\nrule stay() -> Int because "Stay." ["D1"] = missing_var\n',
      );
      const nonStrict = runCli(['diff', 'main', '--json'], { cwd: dir });
      expect(nonStrict.status).toBe(0);
      const nonStrictJson = JSON.parse(nonStrict.stdout) as { diagnostics: { code: string }[] };
      expect(nonStrictJson.diagnostics.length).toBeGreaterThan(0);

      write(
        'specs/auth.canon',
        'canon 0.8\narea auth\nrule stay() -> Int because "Stay." ["D1"] = 1\n',
      );
      const strictRemoved = runCli(['diff', 'main', '--json', '--strict'], { cwd: dir });
      expect(strictRemoved.status).toBe(1);
      const strictRemovedJson = JSON.parse(strictRemoved.stdout) as {
        diagnostics: { code: string; file: string; message: string }[];
      };
      const removedE701 = strictRemovedJson.diagnostics.find(
        (d) => d.code === 'E701' && d.message.includes('to_remove'),
      );
      expect(removedE701).toBeDefined();
      expect(removedE701!.file).toBe('specs/auth.canon');

      // 4. Broken canon.toml + hook pre-tool allows safe Read (exit 0), blocks Edit on canon.toml (exit 2), fails bad --config (exit 2)
      write('broken/canon.toml', 'not valid toml ===\n');
      const hookRead = runCli(['hook', 'pre-tool', '--config', 'broken/canon.toml'], {
        cwd: dir,
        stdin: JSON.stringify({ tool_name: 'Read', tool_input: { file_path: 'broken/canon.toml' } }),
      });
      expect(hookRead.status).toBe(0);

      const hookEdit = runCli(['hook', 'pre-tool', '--config', 'broken/canon.toml'], {
        cwd: dir,
        stdin: JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: join(dir, 'broken/canon.toml') } }),
      });
      expect(hookEdit.status).toBe(2);

      const hookBadFlag = runCli(['hook', 'pre-tool', '--config', 'nonexistent/canon.toml'], {
        cwd: dir,
        stdin: JSON.stringify({ tool_name: 'Read', tool_input: { file_path: 'a.ts' } }),
      });
      expect(hookBadFlag.status).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Regressions: destructured banned_calls + .call, HoldState 2-of-3 switch E505, and bash -c -- hook unwrap', () => {
    // 1. E513 on destructuring re-export & destructured .call()
    const cfg = parseCanonConfig(`
[boundaries]
banned_calls = [{ folders = ["src/app/"], patterns = ["Date.now", "Math.random"] }]
`);
    const paySpec = `canon 0.8
area payments
  owns code "src/payments/"
  owns enum HoldState
  binds schema HoldState = "src/payments/schema.ts"::HoldStateSchema

enum HoldState = authorized | captured | expired
`;
    const checked = checkProgram([
      { file: 'specs/payments.canon', ast: parse(paySpec, 'specs/payments.canon').ast! },
    ]);
    expect(checked.diagnostics).toEqual([]);

    const diags = tsTargetPlugin.analyzeBoundaries!({
      program: checked.program,
      config: cfg,
      workspaceRoot: '/virtual',
      files: [
        {
          path: 'src/payments/schema.ts',
          content: `import { z } from 'zod';\nexport const HoldStateSchema = z.enum(['authorized', 'captured', 'expired']);\n`,
        },
        {
          path: 'src/app/reexport_now.ts',
          content: `const { now } = Date;\nexport { now };\n`,
        },
        {
          path: 'src/app/destructure_call.ts',
          content: `const { random } = Math;\nexport const val = random.call(Math);\n`,
        },
        {
          path: 'src/other/hold_switch.ts',
          content: `
export function labelMethod(method: string) {
  switch (method) {
    case 'captured': return 1;
    case 'expired': return 2;
    default: return 0;
  }
}
`,
        },
      ],
    });

    const reexportE513 = diags.filter((d) => d.code === 'E513' && d.file === 'src/app/reexport_now.ts');
    expect(reexportE513).toHaveLength(1);
    expect(reexportE513[0]!.message).toContain('Date.now');

    const destructureE513 = diags.filter((d) => d.code === 'E513' && d.file === 'src/app/destructure_call.ts');
    expect(destructureE513).toHaveLength(2);
    expect(destructureE513.every((d) => d.message.includes('Math.random'))).toBe(true);

    // 2. E505 does NOT false-positive on HoldState (3 members) when switch only matches 2 bare string cases
    expect(diags.some((d) => d.code === 'E505' && d.file === 'src/other/hold_switch.ts')).toBe(false);

    // 3. Hook unwraps `bash -c -- "..."`
    for (const cmd of [
      'bash -c -- "rm specs/a.canon"',
      'bash -c -- "git commit --no-verify"',
    ]) {
      const res = evaluatePreToolHook(
        JSON.stringify({ tool_name: 'Bash', tool_input: { command: cmd } }),
      );
      expect(res.allow).toBe(false);
    }
  });

  test('MEDIUM #7–#9 & nits: virtual lib unwrapping (Array/Record/Promise), E505 lexical scoping + alias, imported z.enum(STATUSES), computed destructuring E513', () => {
    const spec = `canon 0.8
area routing
  owns code "src/routing/"
  owns enum RouteKind
  binds schema RouteKind = "src/routing/schema.ts"::RouteKindSchema

enum RouteKind = direct | proxied
`;
    const checked = checkProgram([
      { file: 'specs/routing.canon', ast: parse(spec, 'specs/routing.canon').ast! },
    ]);
    expect(checked.diagnostics).toEqual([]);

    const cfg = parseCanonConfig(`
[boundaries]
banned_calls = [{ folders = ["src/app/"], patterns = ["Date.now"] }]
`);

    const diags = tsTargetPlugin.analyzeBoundaries!({
      program: checked.program,
      config: cfg,
      workspaceRoot: '/virtual-lib-test',
      files: [
        {
          path: 'tsconfig.json',
          content: JSON.stringify({ compilerOptions: { strict: true, lib: ['ES2023'] } }),
        },
        {
          path: 'src/routing/statuses.ts',
          content: `export const IMPORTED_STATUSES = ['direct', 'stale'] as const;\n`,
        },
        {
          path: 'src/routing/schema.ts',
          content: `import { z } from 'zod';
import { IMPORTED_STATUSES } from './statuses';
export type RouteKind = 'direct' | 'proxied';
export const RouteKind = { direct: 'direct', proxied: 'proxied' } as const;
export const RouteKindSchema = z.enum(IMPORTED_STATUSES);
`,
        },
        {
          path: 'src/app/containers.ts',
          content: `import type { RouteKind } from '../routing/schema';
export async function checkContainers(
  routes: Array<RouteKind>,
  map: Readonly<Record<string, RouteKind>>,
  getRoute: () => Promise<RouteKind>,
) {
  let count = 0;
  if (routes[0] === 'direct') count++;
  if (map['main'] === 'proxied') count++;
  const awaited = await getRoute();
  if (awaited === 'direct') count++;
  return count;
}
`,
        },
        {
          path: 'src/app/scoping.ts',
          content: `import type { RouteKind } from '../routing/schema';
export function a(x: RouteKind) {
  return x;
}
export function b(x: string) {
  if (x === 'direct') return 1;
  return 0;
}
`,
        },
        {
          path: 'src/app/aliased_enum.ts',
          content: `import { RouteKind as RK } from '../routing/schema';
export function isDirect(v: string) {
  return v === RK.direct;
}
`,
        },
        {
          path: 'src/app/computed_ban.ts',
          content: `const { ['now']: f } = Date;
export const ts = f();
`,
        },
      ],
    });

    // Virtual lib unwrapping: Array<RouteKind>, Readonly<Record<string, RouteKind>>, Promise<RouteKind> all flag E505
    const containerE505 = diags.filter((d) => d.code === 'E505' && d.file === 'src/app/containers.ts');
    expect(containerE505).toHaveLength(3);

    // E505 lexical scoping: `function a(x: RouteKind)` does NOT taint `function b(x: string)`
    expect(diags.some((d) => d.code === 'E505' && d.file === 'src/app/scoping.ts')).toBe(false);

    // E505 aliased enum import `RK.direct` is flagged
    expect(diags.filter((d) => d.code === 'E505' && d.file === 'src/app/aliased_enum.ts')).toHaveLength(1);

    // E502: `z.enum(IMPORTED_STATUSES)` resolves imported identifier and catches 'stale' vs 'proxied'
    const e502s = diags.filter((d) => d.code === 'E502');
    expect(e502s).toHaveLength(1);
    expect(e502s[0]!.message).toContain('proxied');
    expect(e502s[0]!.message).toContain('stale');

    // E513: computed property destructuring `const { ['now']: f } = Date` triggers E513
    const computedE513 = diags.filter((d) => d.code === 'E513' && d.file === 'src/app/computed_ban.ts');
    expect(computedE513.length).toBeGreaterThanOrEqual(1);
    expect(computedE513.every((d) => d.message.includes('Date.now'))).toBe(true);
  });
});
