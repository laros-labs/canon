import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, describe, expect, test } from 'bun:test';
import { inspectGeneratedTsQuality } from '../src/targets/ts/quality-ast.ts';

const ROOT = resolve(import.meta.dirname, '..');
const BIN = join(ROOT, 'src/cli/bin.ts');
const TSC_BIN = join(ROOT, 'node_modules/typescript/bin/tsc');
const GOLDEN_DIR = join(ROOT, 'tests/fixtures/golden');
const tempDirs: string[] = [];

afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

function makeWs(prefix: string, files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), `canon-quality-${prefix}-`));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  if (existsSync(join(ROOT, 'node_modules'))) {
    symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'), 'dir');
  }
  return dir;
}

const QUALITY_RULES_SPEC = `canon 0.8

area quality_rules

enum Mode = mode_fast | mode_safe | mode_off

pub rule header_ok(kw: String, ver: String, flag: Bool) -> Bool
  because "Checks header tokens and flag with primitive equality."
  = (kw == "canon") and (ver == "0.8" or ver == "0.7") and flag == true

pub grid mode_weight(m: Mode, active: Bool) -> Int
  because "Grid with enum and bool patterns."
{
  | m         | active | => weight |
  | mode_fast | true   | => 10     |
  | mode_fast | false  | => 5      |
  | mode_safe | true   | => 4      |
  | mode_safe | false  | => 2      |
  | mode_off  | _      | => 0      |
}

pub rule match_mode_direct(m: Mode) -> String
  because "Direct top-level return match over enum."
  = match m {
      | mode_fast => "fast"
      | mode_safe => "safe"
      | mode_off  => "off"
    }

pub rule match_mode_nested(m: Mode, bonus: Int) -> Int
  because "Nested expression match inside arithmetic."
  = bonus + (match m {
      | mode_fast => 3
      | mode_safe => 2
      | mode_off  => 1
    })

pub rule pick_label(primary: String?, fallback: String) -> String
  because "Option unwrapping with fallback chain."
  = unwrap_or(primary, unwrap_or(if fallback == "" then some("default") else some(fallback), "none"))
`;

const QUALITY_RECORDS_SPEC = `canon 0.8

area quality_records

enum Role = role_owner | role_member

type PositiveSeq = Int where self >= 1 and self <= 100

record Item {
  id: String,
  note: String?,
  role: Role,
  seq: PositiveSeq,
}

type Step = step_done | step_retry(Int)

pub rule describe_step(s: Step, item: Item) -> String
  because "Handles union + refined record + unprefixed enum."
  = match s {
      | step_done         => if item.role == role_owner then item.id else unwrap_or(item.note, "empty")
      | step_retry(let n) => if item.seq == n then "same" else "retry"
    }
`;

const QUALITY_STATEFUL_SPEC = `canon 0.8

area quality_stateful

entity Task bound 4 {
  title: String
  var done: Bool
}

state {
  count: Int = 0
}

pub rule is_done_flag(flag: Bool) -> Bool
  because "Pure bool rule in stateful area."
  = flag == true

pub action create_task(title: String) -> Task
  because "Creates a task."
{
  let t = create Task { title: title, done: false }
  return t
}

pub action complete_task(t: Task) -> Bool
  because "Row-eligible entity action."
{
  requires not t.done
  t.done := true
  return true
}

pub action bump_count() -> Int
  because "Stateful action."
{
  state.count := state.count + 1
  return next(state.count)
}
`;

function buildQualityWorkspace(): string {
  return makeWs('gate', {
    'canon.toml': `[project]
spec_version = "0.8"
specs_dir = "specs"
target = "typescript"

[codegen.ts_app]
out_dir = "src/gen"
runtime = "shared"
file_suffix = ".canon.ts"
split = ["types", "rules", "transitions", "machine"]
function_case = "camel"
exports = "pub_only"

[codegen.ts_app.enum_prefixes]
"quality_records::Role" = "role_"
`,
    'specs/quality_rules.canon': QUALITY_RULES_SPEC,
    'specs/quality_records.canon': QUALITY_RECORDS_SPEC,
    'specs/quality_stateful.canon': QUALITY_STATEFUL_SPEC,
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        strict: true,
        declaration: true,
        noUncheckedIndexedAccess: true,
        allowImportingTsExtensions: true,
        verbatimModuleSyntax: true,
        erasableSyntaxOnly: true,
        noUnusedLocals: true,
        noUnusedParameters: true,
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'bundler',
        noEmit: true,
        skipLibCheck: true,
      },
      include: ['src/gen/**/*.ts'],
    }),
  });
}

describe('ts-app generated code quality gate', () => {
  test('strict tsc, zero AST smells, tree-shaken bundle budget, and golden snapshots', () => {
    const ws = buildQualityWorkspace();
    const cg = spawnSync('bun', [BIN, 'codegen', '--target', 'ts-app'], { cwd: ws, encoding: 'utf8' });
    expect({ status: cg.status, err: cg.stderr }).toEqual({ status: 0, err: '' });

    const tsc = spawnSync(process.execPath, [TSC_BIN, '--project', join(ws, 'tsconfig.json')], { cwd: ws, encoding: 'utf8' });
    expect({ status: tsc.status, out: tsc.stdout, err: tsc.stderr }).toEqual({ status: 0, out: '', err: '' });

    const genDir = join(ws, 'src/gen');
    const relFiles = [
      '_runtime.canon.ts',
      'quality_rules.types.canon.ts',
      'quality_rules.rules.canon.ts',
      'quality_records.types.canon.ts',
      'quality_records.rules.canon.ts',
      'quality_stateful.types.canon.ts',
      'quality_stateful.rules.canon.ts',
      'quality_stateful.transitions.canon.ts',
      'quality_stateful.machine.canon.ts',
    ];
    for (const rel of relFiles) expect(existsSync(join(genDir, rel))).toBe(true);

    for (const rep of inspectGeneratedTsQuality(genDir, relFiles)) {
      const rel = rep.file;
      expect({ file: rel, identityLambdas: rep.identityLambdas }).toEqual({ file: rel, identityLambdas: [] });
      expect({ file: rel, optionIifes: rep.optionIifes }).toEqual({ file: rel, optionIifes: [] });
      expect({ file: rel, maxParenDepth: rep.maxParenDepth, examples: rep.parenExamples }).toEqual({
        file: rel,
        maxParenDepth: rep.maxParenDepth <= 1 ? rep.maxParenDepth : 1,
        examples: [],
      });

      if (rel !== '_runtime.canon.ts' && !rel.endsWith('.types.canon.ts')) {
        expect({ file: rel, boolEq: rep.boolEq }).toEqual({ file: rel, boolEq: [] });
        expect({ file: rel, directMatchIife: rep.directMatchIife }).toEqual({ file: rel, directMatchIife: [] });
      }
      if (rel === 'quality_rules.rules.canon.ts') {
        expect({ file: rel, canonEq: rep.canonEq }).toEqual({ file: rel, canonEq: [] });
      }
      expect({ file: rel, leakedInternals: rep.leakedInternals }).toEqual({ file: rel, leakedInternals: [] });
    }

    const bundleEntry = join(ws, 'bundle-entry.ts');
    writeFileSync(
      bundleEntry,
      `import { headerOk } from './src/gen/quality_rules.rules.canon.ts';\nconsole.log(headerOk('canon', '0.8', true));\n`,
      'utf8',
    );
    const bundled = spawnSync('bun', ['build', bundleEntry, '--minify'], { cwd: ws, encoding: 'utf8' });
    expect({ status: bundled.status, err: bundled.stderr }).toEqual({ status: 0, err: '' });
    expect(Buffer.byteLength(bundled.stdout, 'utf8')).toBeLessThan(500);
    expect(bundled.stdout).not.toContain('canonCompare');
    expect(bundled.stdout).not.toContain('SpecRefinementError');
    expect(bundled.stdout).not.toContain('_dObj');

    const goldenRulesPath = join(GOLDEN_DIR, 'quality_rules.rules.canon.golden');
    const goldenTypesPath = join(GOLDEN_DIR, 'quality_rules.types.canon.golden');
    expect(existsSync(goldenRulesPath)).toBe(true);
    expect(existsSync(goldenTypesPath)).toBe(true);
    expect(readFileSync(join(genDir, 'quality_rules.rules.canon.ts'), 'utf8')).toBe(readFileSync(goldenRulesPath, 'utf8'));
    expect(readFileSync(join(genDir, 'quality_rules.types.canon.ts'), 'utf8')).toBe(readFileSync(goldenTypesPath, 'utf8'));
  });
});
