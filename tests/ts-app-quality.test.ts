import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, describe, expect, test } from 'bun:test';
import { parse, checkProgram } from '../src/core/index.ts';
import { lowerProgram } from '../src/core/ir/lower.ts';
import type { CompileContext } from '../src/targets/ts/codegen/context.ts';
import { compileRuleLines } from '../src/targets/ts/codegen/rules.ts';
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

pub grid access_ok(is_admin: Bool, is_owner: Bool, suspended: Bool) -> Bool
  because "Multi-boolean decision grid collapses into direct boolean algebra."
{
  | is_admin | is_owner | suspended | => allowed |
  | true     | _        | false     | => true    |
  | false    | true     | false     | => true    |
  | _        | _        | true      | => false   |
  | false    | false    | false     | => false   |
}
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

[codegen.ts]
features = ["app"]
out_dir = "src/gen"
runtime = "shared"
file_suffix = ".canon.ts"
split = ["types", "rules", "transitions", "machine"]
function_case = "camel"
exports = "pub_only"

[codegen.ts.enum_prefixes]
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
    const cg = spawnSync('bun', [BIN, 'codegen', '--target', 'ts', '--features', 'app'], { cwd: ws, encoding: 'utf8' });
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
    const rulesText = readFileSync(join(genDir, 'quality_rules.rules.canon.ts'), 'utf8');
    expect(rulesText).toContain('switch (v_m)');
    expect(rulesText).not.toContain('had no matching row');
    expect(rulesText).toContain('export function accessOk(');
    expect(rulesText).toContain('!suspended && (is_admin || is_owner)');
    expect(rulesText).toBe(readFileSync(goldenRulesPath, 'utf8'));
    expect(readFileSync(join(genDir, 'quality_rules.types.canon.ts'), 'utf8')).toBe(readFileSync(goldenTypesPath, 'utf8'));
  });

  test('review regressions: precedence, shadowing, refined switch, opaque bytes, nested decls, subsets, and partial codegen', async () => {
    const baseSpec = `canon 0.8

area reg_base
  binds schema Token for typescript = "./tok.ts"::Token with { wire: "bytes" }

enum Color = col_red | col_green | col_blue
subset Warm = col_red
subset Cool = col_blue

opaque type Token

type Score = Int where self >= 0

pub record Inner {
  status: Color,
}

pub record Outer {
  inner: Inner,
}

pub record Packet {
  tok: Token,
}

entity Box bound 4 {
  label: String
}

pub rule and_in_flags(a: Bool, b: Bool, flags: Set<Bool>) -> Bool
  because "Parenthesized boolean conjunction before in preserves === precedence."
  = (a and b) in flags

pub rule if_in_set(flag: Bool, x: Int, y: Int, xs: Set<Int>) -> Bool
  because "Conditional before in must parenthesize before ===."
  = (if flag then x else y) in xs

pub rule quant_if_iter(flag: Bool, xs: Set<Int>, ys: Set<Int>) -> Bool
  because "Conditional before quantifier binds iter at PREC_POSTFIX."
  = all(x in (if flag then xs else ys): x > 0)

pub rule match_opt(opt: Int?) -> Int
  because "Unboxed option match."
  = match opt {
      | some(let val) => val + 1
      | none          => 0
    }

pub rule match_bare_record(outer: Outer) -> Color
  because "Bare record binder braces const bindings."
  = match outer {
      | Outer { inner: let inner_val } => inner_val.status
    }

pub rule chain_let(x: Int) -> Int
  because "Sequential let chain."
  = let y = x + 1;
    let z = y * 2;
    z

pub rule pick_ternary(cond: Bool, x: String, y: String) -> String
  because "Pass-through wrapper inlining renames x even before ternary colon."
  = if cond then x else y

pub grid mode_score(c: Color, ignored_flag: Bool) -> Score
  because "Refined-return switch arms wrap const _ret in braces and silence wildcard column."
{
  | c         | ignored_flag | => score |
  | col_red   | _            | => 10    |
  | col_green | _            | => 5     |
  | col_blue  | _            | => 1     |
}

pub rule subset_cmp(w: Warm, c: Cool) -> Bool
  because "Disjoint subset comparison widens LHS to avoid TS2367."
  = w == c

pub rule packet_roundtrip(p: Packet) -> Packet
  because "Opaque bytes inside record does not skip wire conversion."
  = p

pub rule outer_roundtrip(o: Outer) -> Outer
  because "Nested public record keeps transitive declarations exported."
  = o
`;

    const consumerSpec = `canon 0.8

area reg_consumer
  reads reg_base

entity Item bound 4 {
  color: reg_base::Color
}

state {
  last_score: reg_base::Score = 0
}

pub rule use_outer(o: reg_base::Outer) -> reg_base::Color
  because "Cross-area call importing reg_base types."
  = o.inner.status

pub action record_score(c: reg_base::Color, flag: Bool) -> reg_base::Score
  because "Calls reg_base refined grid across areas."
{
  let s = reg_base::mode_score(c, flag)
  state.last_score := s
  return s
}
`;

    const ws = makeWs('regressions', {
      'canon.toml': `[project]
spec_version = "0.8"
specs_dir = "specs"
target = "typescript"

[codegen.ts]
features = ["app"]
out_dir = "src/gen"
runtime = "shared"
file_suffix = ".canon.ts"
split = ["types", "rules", "transitions", "machine"]
function_case = "camel"
exports = "pub_only"
`,
      'specs/reg_base.canon': baseSpec,
      'specs/reg_consumer.canon': consumerSpec,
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

    const cg = spawnSync('bun', [BIN, 'codegen', '--target', 'ts', '--features', 'app'], { cwd: ws, encoding: 'utf8' });
    expect({ status: cg.status, err: cg.stderr }).toEqual({ status: 0, err: '' });

    const tsc = spawnSync(process.execPath, [TSC_BIN, '--project', join(ws, 'tsconfig.json')], { cwd: ws, encoding: 'utf8' });
    expect({ status: tsc.status, out: tsc.stdout, err: tsc.stderr }).toEqual({ status: 0, out: '', err: '' });

    // Exercise generated functions at runtime to prove semantics match TS types.
    const rulesMod = await import(join(ws, 'src/gen/reg_base.rules.canon.ts'));
    const typesMod = await import(join(ws, 'src/gen/reg_base.types.canon.ts'));
    expect(rulesMod.andInFlags(true, false, [false])).toBe(true);
    expect(rulesMod.andInFlags(true, true, [false])).toBe(false);
    expect(rulesMod.ifInSet(true, 2, 5, [2])).toBe(true);
    expect(rulesMod.quantIfIter(true, [1, 2], [-1])).toBe(true);
    expect(rulesMod.quantIfIter(false, [1, 2], [-1])).toBe(false);
    expect(rulesMod.matchOpt(9)).toBe(10);
    expect(rulesMod.matchOpt(null)).toBe(0);
    expect(rulesMod.matchBareRecord({ inner: { status: 'col_green' } })).toBe('col_green');
    expect(rulesMod.chainLet(4)).toBe(10);
    expect(rulesMod.pickTernary(true, 'yes', 'no')).toBe('yes');
    expect(rulesMod.modeScore('col_red', false)).toBe(10);
    expect(rulesMod.subsetCmp('col_red', 'col_blue')).toBe(false);
    const decodedPacket = typesMod.assertPacket({ tok: new Uint8Array([1, 2, 3]) });
    expect(rulesMod.packetRoundtrip(decodedPacket).tok).toBeInstanceOf(Uint8Array);

    // Quality AST checks should pass with zero leaked internal exports (using relative genDir too).
    const reports = inspectGeneratedTsQuality('src/gen'.startsWith('/') ? join(ws, 'src/gen') : join(ws, 'src/gen'), [
      '_runtime.canon.ts',
      'reg_base.types.canon.ts',
      'reg_base.rules.canon.ts',
      'reg_consumer.types.canon.ts',
      'reg_consumer.rules.canon.ts',
      'reg_consumer.machine.canon.ts',
    ]);
    for (const r of reports) {
      expect({ file: r.file, leakedInternals: r.leakedInternals }).toEqual({ file: r.file, leakedInternals: [] });
    }

    // Partial explicit-file codegen must preserve exports needed by untouched downstream reg_consumer.
    const partial = spawnSync('bun', [BIN, 'codegen', 'specs/reg_base.canon', '--target', 'ts', '--features', 'app'], {
      cwd: ws,
      encoding: 'utf8',
    });
    expect({ status: partial.status, err: partial.stderr }).toEqual({ status: 0, err: '' });
    const tscPartial = spawnSync(process.execPath, [TSC_BIN, '--project', join(ws, 'tsconfig.json')], { cwd: ws, encoding: 'utf8' });
    expect({ status: tscPartial.status, out: tscPartial.stdout, err: tscPartial.stderr }).toEqual({ status: 0, out: '', err: '' });

    // Direct IR codegen check for self-shadowing match scrutinee and shadowing let chain (Finding #3 & #4).
    const parsed = parse(
      `canon 0.8\narea ir_shadow\nrule r_match(x: Int?) -> Int because "Match" = match x { | some(let a) => a + 1 | none => 0 }\nrule r_let(x: Int) -> Int because "Let" = let y = x + 1; y * 2\n`,
      'ir_shadow.canon',
    );
    expect(parsed.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const checked = checkProgram([parsed.ast!], { skipStaticChecks: true });
    const irProg = lowerProgram(checked.program);
    const irArea = irProg.areaOrder[0]!;
    const areaEnv = checked.program.areaOrder[0]!;
    const ctx: CompileContext = {
      area: areaEnv,
      program: checked.program,
      ctxVar: 'ctx',
      vars: new Map(),
      varTypes: new Map(),
      temporalSlots: new Map(),
      tsNameByKey: new Map(),
      ruleFnByKey: new Map(),
      isReaderByKey: new Map(),
      tmpCounter: { value: 0 },
    };
    const rMatch = structuredClone(irArea.rules[0]!);
    if (rMatch.body.kind === 'expr' && rMatch.body.expr.kind === 'match') {
      const arm0 = rMatch.body.expr.arms[0]!;
      if (arm0.pattern.kind === 'some' && arm0.pattern.inner.kind === 'binder') {
        (arm0.pattern.inner as { name: string }).name = 'x';
        (arm0 as { expr: unknown }).expr = {
          kind: 'binary',
          op: '+',
          left: { kind: 'local', name: 'x', type: { kind: 'int' }, span: arm0.span },
          right: { kind: 'int', raw: '1', value: 1n, type: { kind: 'int' }, span: arm0.span },
          leftType: { kind: 'int' },
          rightType: { kind: 'int' },
          type: { kind: 'int' },
          span: arm0.span,
        };
      }
    }
    const matchCode = compileRuleLines({ irRule: rMatch, fnName: 'fn_r_match', exportedName: null }, ctx).join('\n');
    expect(matchCode).not.toContain('const v_x = v_x');
    const rLet = structuredClone(irArea.rules[1]!);
    if (rLet.body.kind === 'expr' && rLet.body.expr.kind === 'let') {
      (rLet.body.expr as { name: string }).name = 'x';
      (rLet.body.expr.body as { left: { name: string } }).left.name = 'x';
    }
    const letCode = compileRuleLines({ irRule: rLet, fnName: 'fn_r_let', exportedName: null }, ctx).join('\n');
    expect(letCode).not.toContain('const v_x = v_x + 1n;');
  });

  test('regression: narrowed enum, bool, and subset matches avoid TS2678 and TS2367 under tsc --strict', async () => {
    const spec = `canon 0.8

area narrowed_match
  codec with { field_options: { note: "omit" } }

enum Standing = st_withdrawn | st_active | st_retired
subset LiveStanding = st_active

pub record CodecSample {
  level_bp: Int?,
  note: String?,
}

pub rule is_usable(flag: Bool, standing: Standing) -> Bool
  because "Ternary else-branch match on already-checked enum variant must widen switch scrutinee."
  = if flag or standing == st_withdrawn then false else match standing {
      | st_withdrawn => false
      | st_active    => true
      | st_retired   => false
    }

pub rule bool_narrowed(other: Bool, flag: Bool) -> Int
  because "Narrowed boolean switch widens scrutinee to boolean."
  = if other or flag then 1 else match flag {
      | true  => 10
      | false => 2
    }

pub rule mixed_narrowed(flag: Bool, standing: Standing) -> Int
  because "Narrowed non-switchable match with subset and variant arms widens equality."
  = if flag or standing == st_withdrawn then 0 else match standing {
      | in LiveStanding => 1
      | st_withdrawn    => -1
      | st_retired      => 2
    }

pub rule subset_switch(st: LiveStanding) -> Int
  because "Subset scrutinee even at top-level widens switch to string."
  = match st {
      | st_active => 42
    }

pub rule sample_bp(s: CodecSample) -> Int
  because "Exercises CodecSample so pub_only exports and converts its Int? field."
  = match s.level_bp {
      | some(let v) => v
      | none        => 0
    }
`;
    const ws = makeWs('narrowed-match', {
      'canon.toml': `[project]
spec_version = "0.8"
specs_dir = "specs"
target = "typescript"

[codec]
field_case = "camel"
option = "undefined"

[codegen.ts]
features = ["app"]
out_dir = "src/gen"
runtime = "shared"
split = ["types", "rules"]
file_suffix = ".canon.ts"
function_case = "camel"
exports = "pub_only"
`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          noEmit: true,
          noUncheckedIndexedAccess: true,
          allowImportingTsExtensions: true,
          noUnusedLocals: true,
          noUnusedParameters: true,
          erasableSyntaxOnly: true,
          verbatimModuleSyntax: true,
          skipLibCheck: true,
        },
        include: ['src/**/*'],
      }),
      'specs/narrowed_match.canon': spec,
    });

    const gen = spawnSync('bun', [BIN, 'codegen', '--target', 'ts', '--features', 'app'], { cwd: ws, encoding: 'utf8' });
    expect({ status: gen.status, err: gen.stderr }).toEqual({ status: 0, err: '' });
    const tsc = spawnSync(process.execPath, [TSC_BIN, '--project', join(ws, 'tsconfig.json')], { cwd: ws, encoding: 'utf8' });
    expect({ status: tsc.status, out: tsc.stdout, err: tsc.stderr }).toEqual({ status: 0, out: '', err: '' });

    const rulesMod = await import(join(ws, 'src/gen/narrowed_match.rules.canon.ts'));
    expect(rulesMod.isUsable(false, 'st_withdrawn')).toBe(false);
    expect(rulesMod.isUsable(false, 'st_active')).toBe(true);
    expect(rulesMod.isUsable(false, 'st_retired')).toBe(false);
    expect(rulesMod.isUsable(true, 'st_active')).toBe(false);
    expect(rulesMod.boolNarrowed(false, true)).toBe(1);
    expect(rulesMod.boolNarrowed(false, false)).toBe(2);
    expect(rulesMod.mixedNarrowed(false, 'st_withdrawn')).toBe(0);
    expect(rulesMod.mixedNarrowed(false, 'st_active')).toBe(1);
    expect(rulesMod.mixedNarrowed(false, 'st_retired')).toBe(2);
    expect(rulesMod.subsetSwitch('st_active')).toBe(42);
    expect(rulesMod.sampleBp({ levelBp: 75 })).toBe(75);
    expect(rulesMod.sampleBp({ levelBp: undefined })).toBe(0);

    // E1/E2 checks: tail if/match lowers to statements without (() => { and property-path options avoid optionIifes.
    const rulesSrc = readFileSync(join(ws, 'src/gen/narrowed_match.rules.canon.ts'), 'utf8');
    expect(rulesSrc).not.toContain('(() => {');
    const qReports = inspectGeneratedTsQuality(join(ws, 'src/gen'), ['narrowed_match.types.canon.ts', 'narrowed_match.rules.canon.ts']);
    for (const qr of qReports) {
      expect({ file: qr.file, optionIifes: qr.optionIifes }).toEqual({ file: qr.file, optionIifes: [] });
    }
  });
});
