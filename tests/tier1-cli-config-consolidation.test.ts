import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  checkProgram,
  collectGeneratedSuffixes,
  parse,
  parseCanonConfig,
  parseManifestCodecConfig,
  type SourceFileInput,
} from '../src/core/index.ts';
import { deriveCliValueOptionFlags } from '../src/cli/option-schemas.ts';
import { subcommandUsage, usage } from '../src/cli/usage.ts';
import { extractMemberFlags } from '../src/cli/workspace-dispatch.ts';
import { analyzeRustBoundaries } from '../src/targets/rust/boundaries.ts';
import { jsonSchemaEmitter } from '../src/targets/json-schema/emitter.ts';

const REPO_ROOT = resolve(import.meta.dir, '..');
const BIN = join(REPO_ROOT, 'src/cli/bin.ts');
const TEMP_DIRS: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

function writeFiles(root: string, files: Readonly<Record<string, string>>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
}

function runCli(args: readonly string[], cwd: string): { status: number; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8', timeout: 30000 });
  return { status: res.status ?? -1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

afterEach(() => {
  while (TEMP_DIRS.length > 0) rmSync(TEMP_DIRS.pop()!, { recursive: true, force: true });
});

describe('Tier 1 — CLI option schemas & workspace dispatch', () => {
  test('deriveCliValueOptionFlags includes all 11 previously dropped value flags', () => {
    const flags = deriveCliValueOptionFlags();
    for (const expected of [
      '--solver',
      '--replay-mode',
      '--port-provider',
      '--coverage-lcov',
      '--fuzz-corpus-max',
      '--mutation-min',
      '--mutation-max',
      '--mutation-timeout',
      '--audience',
      '--doc-lang',
      '--file',
    ]) {
      expect(flags.has(expected), `missing flag ${expected}`).toBe(true);
    }
    const extracted = extractMemberFlags(['--solver', 'z3', '--replay-mode', 'exact_live']);
    expect(extracted.ok).toBe(true);
    if (extracted.ok) {
      expect(extracted.positionals).toEqual([]);
    }
  });

  test('canon test --solver z3 at a workspace root does not treat z3 as a positional file argument', () => {
    const ws = makeTempDir('canon-tier1-ws-solver-');
    writeFiles(ws, {
      'canon.toml': `[project]\nspec_version = "1.0"\n[workspace]\nmembers = ["packages/*"]\n`,
      'packages/alpha/canon.toml': `[project]\nspec_version = "1.0"\nspecs_dir = "specs"\n`,
      'packages/alpha/specs/alpha.canon': `canon 1.0\narea alpha\npub rule inc(x: Int) -> Int because "Increment." = x + 1\n`,
    });
    const res = runCli(['test', '--solver', 'z3', '--json'], ws);
    const combined = `${res.stdout}\n${res.stderr}`;
    expect(combined).not.toContain('ENOENT');
    expect(combined).not.toContain('File not found');
    expect(combined).not.toMatch(/cannot read.*z3/i);
    // Workspace root dispatches to packages/alpha instead of failing on positional "z3"
    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout) as { members: { member: string; exitCode: number; result: { ok: boolean } }[] };
    expect(parsed.members).toHaveLength(1);
    expect(parsed.members[0]!.member).toBe('packages/alpha');
    expect(parsed.members[0]!.result.ok).toBe(true);
  });

  test('usage documents --replay-mode on canon test', () => {
    expect(usage()).toContain('--replay-mode');
    expect(subcommandUsage('test')).toContain('--replay-mode');
  });
});

describe('Tier 1 — Unified validator_file_suffix, exports, and [codegen.json-schema]', () => {
  test('validator_file_suffix works across ts, js, python, and rust while legacy suffix keys and pub_only are rejected', () => {
    const cfg = parseCanonConfig(`
[project]
spec_version = "1.0"
[codegen.ts]
validator_file_suffix = ".val.canon.ts"
exports = "pub_only"
[codegen.js]
validator_file_suffix = ".val.canon.mjs"
exports = "pub_only"
[codegen.python]
validator_file_suffix = "_val_canon.py"
exports = "pub_only"
[codegen.rust]
validator_file_suffix = ".val.canon.rs"
exports = "pub_only"
`);
    expect(cfg.codegen.ts?.validator_file_suffix).toBe('.val.canon.ts');
    expect(cfg.codegen.js?.validator_file_suffix).toBe('.val.canon.mjs');
    expect(cfg.codegen.python?.validator_file_suffix).toBe('_val_canon.py');
    expect(cfg.codegen.python?.exports).toBe('pub_only');
    expect(cfg.codegen.rust?.validator_file_suffix).toBe('.val.canon.rs');
    const allSuffixes = collectGeneratedSuffixes(cfg.codegen);
    expect(allSuffixes).toContain('.val.canon.ts');
    expect(allSuffixes).toContain('.val.canon.mjs');
    expect(allSuffixes).toContain('_val_canon.py');
    expect(allSuffixes).toContain('.val.canon.rs');

    for (const rejected of [
      `[codegen.ts]\nzod_file_suffix = ".zod.ts"`,
      `[codegen.js]\nzod_file_suffix = ".zod.mjs"`,
      `[codegen.python]\npydantic_file_suffix = "_pyd.py"`,
      `[codegen.rust]\nserde_file_suffix = ".serde.rs"`,
      `[codegen.ts]\npub_only = true`,
      `[codegen.js]\npub_only = true`,
      `[codegen.python]\npub_only = true`,
      `[codegen.rust]\npub_only = true`,
      `[boundaries.glue_roles.port]\nmax_lines = 200`,
      `[boundaries.glue_roles.port]\nmax_branch_depth = 4`,
    ]) {
      expect(() => parseCanonConfig(rejected), `expected throw for:\n${rejected}`).toThrow();
    }
    expect(() => parseManifestCodecConfig({ members: {} })).toThrow(/codec\.members/);
  });

  test('[codegen.json-schema] configures jsonSchemaEmitter and emits schemas via canon codegen', () => {
    const cfg = parseCanonConfig(`
[project]
spec_version = "1.0"
[codegen.json-schema]
out_dir = "schemas"
json_schema = "strict"
json_schema_recursion = "cyclic_ref"
`);
    expect(jsonSchemaEmitter.isConfigured?.(cfg)).toBe(true);
    expect(cfg.codegen.json_schema?.out_dir).toBe('schemas');
    expect(cfg.codegen.json_schema?.json_schema).toBe('strict');
    expect(cfg.codegen.json_schema?.json_schema_recursion).toBe('cyclic_ref');

    const ws = makeTempDir('canon-tier1-json-schema-');
    writeFiles(ws, {
      'canon.toml': `[project]\nspec_version = "1.0"\nspecs_dir = "specs"\n[codegen.json-schema]\nout_dir = "schemas"\njson_schema = "best_effort"\n`,
      'specs/order.canon': `canon 1.0\narea order\npub record Order { id: String, amount: Int }\n`,
    });
    const cg = runCli(['codegen', '--target', 'json-schema'], ws);
    expect(cg.status, `${cg.stdout}\n${cg.stderr}`).toBe(0);
    const outFile = join(ws, 'schemas/order.schema.json');
    expect(existsSync(outFile)).toBe(true);
    const doc = JSON.parse(readFileSync(outFile, 'utf8')) as { $defs: Record<string, unknown> };
    expect(doc.$defs.Order).toBeDefined();
    // canon check --codegen discovers [codegen.json-schema] automatically via isConfigured
    const chk = runCli(['check', '--codegen', '--no-cache'], ws);
    expect(chk.status, `${chk.stdout}\n${chk.stderr}`).toBe(0);
  });
});

describe('Tier 1 — Rust unused_pub preset fallback & frozen canon test --json shape', () => {
  test('checkRustUnusedPub honors [hygiene].preset = "strict" when [codegen.rust].unused_pub is omitted', () => {
    const spec: SourceFileInput = {
      path: 'specs/billing.canon',
      content: `canon 1.0\narea billing\n  owns code "src/billing/**"\npub rule total(x: Int) -> Int because "Identity." = x\n`,
    };
    const parsed = parse(spec.content, spec.path);
    const checked = checkProgram([{ file: spec.path, ast: parsed.ast! }]);
    const config = parseCanonConfig(`
[project]
spec_version = "1.0"
[hygiene]
preset = "strict"
[codegen.rust]
out_dir = "src/gen"
`);
    const diags = analyzeRustBoundaries({
      program: checked.program,
      config,
      workspaceRoot: '/tmp/rust-preset',
      files: [{ path: 'src/billing/helper.rs', content: 'pub fn orphan_helper(x: i64) -> i64 { x }\n' }],
    });
    expect(diags.some(d => d.code === 'E518' && d.message.includes('orphan_helper'))).toBe(true);
  });

  test('canon test --json always emits { ok, diagnostics } on pass and early-exit error paths', () => {
    const wsOk = makeTempDir('canon-tier1-json-ok-');
    writeFiles(wsOk, {
      'canon.toml': `[project]\nspec_version = "1.0"\nspecs_dir = "specs"\n`,
      'specs/alpha.canon': `canon 1.0\narea alpha\npub rule f(x: Int) -> Int because "Id." = x\n`,
    });
    const okRes = runCli(['test', '--json'], wsOk);
    expect(okRes.status, okRes.stderr).toBe(0);
    const okPayload = JSON.parse(okRes.stdout) as { ok: boolean; diagnostics: unknown[] };
    expect(okPayload.ok).toBe(true);
    expect(Array.isArray(okPayload.diagnostics)).toBe(true);

    const wsErr = makeTempDir('canon-tier1-json-err-');
    writeFiles(wsErr, {
      'canon.toml': `[project]\nspec_version = "1.0"\nspecs_dir = "specs"\n`,
      'specs/bad.canon': `canon 1.0\narea bad\npub rule f(x: Int) -> Int because "Type error." = "nope"\n`,
    });
    const errRes = runCli(['test', '--json'], wsErr);
    expect(errRes.status).toBe(1);
    const errPayload = JSON.parse(errRes.stdout) as { ok: boolean; diagnostics: { severity: string }[] };
    expect(errPayload.ok).toBe(false);
    expect(Array.isArray(errPayload.diagnostics)).toBe(true);
    expect(errPayload.diagnostics.some(d => d.severity === 'error')).toBe(true);
  });
});
