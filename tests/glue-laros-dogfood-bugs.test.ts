import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { checkProgram, parse, type SourceFileInput } from '../src/core/index.ts';
import { buildContractSpecPlan } from '../src/core/glue/contracts.ts';
import { buildExternParamGuardSteps } from '../src/core/glue/contract-expr-emit.ts';
import { resolveDefaultMaxGlueLines, resolveRoleMaxGlueLines } from '../src/core/glue/canon_glue_ownership.rules.canon.ts';
import { resolveExternTsCodecTable } from '../src/core/glue/extern-types.ts';
import { parseExternProvenance } from '../src/core/glue/extern-plan.ts';
import { compileTsFamily } from '../src/targets/ts/family.ts';
import { emitTsExternsModule } from '../src/targets/ts/codegen/glue-externs.ts';

const BIN = resolve(import.meta.dir, '../src/cli/bin.ts');

function parseAndCheck(files: readonly SourceFileInput[]) {
  const checked = [];
  const diags = [];
  for (const f of files) {
    const p = parse(f.content, f.path);
    diags.push(...p.diagnostics);
    if (p.ast !== null) checked.push({ file: f.path, ast: p.ast });
  }
  const res = checkProgram(checked);
  diags.push(...res.diagnostics);
  return { program: res.program, diagnostics: diags };
}

function writeFiles(dir: string, files: readonly { readonly path: string; readonly content: string }[]): void {
  for (const f of files) {
    const full = join(dir, f.path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, f.content, 'utf8');
  }
}

describe('PR #17: Laros glue dogfood regressions', () => {
  test('Bug #1: extern fn TS codegen honors codec int=number, option=undefined, enum_strip_prefix, subset types, Result .value, and imports ./<area>.types.canon.ts under tsc --strict --declaration', () => {
    const spec = `canon 1.0

area units

pub enum UnitScaleKind = unit_none | unit_kilo | unit_mega
  subset NonTrivialScale = unit_kilo | unit_mega

pub enum ScaleError =
  | err_bad_input
  | err_overflow

pub record ScaledValue {
  amount: Int
  scale: NonTrivialScale
  note: String?
}

pub extern fn apply_scale(amount: Int, scale: NonTrivialScale, note: String?) -> Result<ScaledValue, ScaleError>
  requires amount >= 0
  ensures res => match res {
    | ok(let sv) => sv.amount >= 0
    | err(let e) => e == err_bad_input or e == err_overflow
  }
  because "Host applies unit scaling."

pub rule double_scale(amount: Int, scale: NonTrivialScale) -> Result<ScaledValue, ScaleError>
  because "Wraps extern fn."
  = apply_scale(amount * 2, scale, none)
`;
    const checked = parseAndCheck([{ path: 'units.canon', content: spec }]);
    expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);

    const table = resolveExternTsCodecTable({ int: 'number', option: 'undefined' });
    expect(table.int).toBe('number');
    expect(table.option('string')).toBe('(string | undefined)');
    expect(table.result('Ok', 'Err')).toBe('{ readonly ok: true; readonly value: Ok } | { readonly ok: false; readonly value: Err }');

    const files = compileTsFamily(checked.program, {
      features: ['app'],
      codec: { int: 'number', option: 'undefined' },
      codegen: { split: ['types', 'rules'], file_suffix: '.canon.ts', enum_strip_prefix: true },
    });
    const extFile = files.find(f => f.path.endsWith('units.externs.canon.ts'))!;
    expect(extFile.content).toContain('import type {');
    expect(extFile.content).toContain('from "./units.types.canon.ts"');
    expect(extFile.content).toContain('export type {');
    expect(extFile.content).toContain('NonTrivialScale');
    expect(extFile.content).not.toContain('scale: unknown');
    expect(extFile.content).toContain('"bad_input"');
    expect(extFile.content).toContain('"overflow"');
    expect(extFile.content).not.toContain('readonly error:');
    expect(extFile.content).toContain('import type { CanonResult } from "./_runtime.canon.ts";');
    expect(extFile.content).toContain('CanonResult<ScaledValue, ScaleError>');
    expect(extFile.content).toContain('amount: number');
    expect(extFile.content).toContain('(string | undefined)');
    expect(extFile.content).not.toMatch(/export interface ScaledValue\b/);
    expect(extFile.content).not.toMatch(/export type UnitScaleKind\b/);

    // Standalone mode without importTypesFrom keeps emitting named types inline.
    const area = checked.program.areas.get('units')!;
    const soloPlans = [...area.spec.decls.filter(d => d.kind === 'ExternFnDecl')].map(decl =>
      buildContractSpecPlan({
        area: 'units',
        ownerName: decl.name.name,
        ownerKind: 'extern_fn',
        params: decl.params.map(p => ({ name: p.name.name, type: { kind: 'int' } })),
        returnType: {
          kind: 'subset',
          area: 'units',
          name: 'NonTrivialScale',
          parentEnum: { area: 'units', name: 'UnitScaleKind' },
          members: ['kilo', 'mega'],
        },
        contracts: [],
        file: 'units.canon',
        span: decl.span,
      }),
    );
    const solo = emitTsExternsModule('units', soloPlans);
    expect(solo).toContain('export type NonTrivialScale = "kilo" | "mega";');

    const dir = mkdtempSync(join(tmpdir(), 'canon-p17-bug1-'));
    try {
      writeFiles(dir, files);
      writeFileSync(
        join(dir, 'check.ts'),
        [
          `import { createGuardedUnitsExterns, type UnitsExterns } from './units.externs.canon.ts';`,
          `const raw: UnitsExterns = {`,
          `  applyScale(amount, scale, note) {`,
          `    if (amount < 0) return { ok: false, value: 'bad_input' };`,
          `    return { ok: true, value: { amount, scale, note } };`,
          `  },`,
          `};`,
          `const guarded = createGuardedUnitsExterns(raw);`,
          `export const out = guarded.applyScale(5, 'kilo', undefined);`,
          ``,
        ].join('\n'),
        'utf8',
      );
      writeFileSync(
        join(dir, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            declaration: true,
            noEmit: true,
            skipLibCheck: true,
            allowImportingTsExtensions: true,
          },
          include: ['./units.types.canon.ts', './units.externs.canon.ts', './check.ts'],
        }),
        'utf8',
      );
      execFileSync(resolve(import.meta.dir, '../node_modules/.bin/tsc'), ['-p', join(dir, 'tsconfig.json')], { stdio: 'pipe' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Bug #4: ensures match binders (ok/err/some) bind without E824, lower to TS/Python guards, and report fragment filenames', () => {
    const rootSpec = `canon 1.0

area frag_area

pub enum FragErr = err_empty | err_bad

pub record FragOut {
  value: Int
}
`;
    const fragSpec = `canon 1.0

fragment area frag_area

pub extern fn compute_val(x: Int) -> Result<FragOut, FragErr>
  ensures res => match res {
    | ok(let p) => p.value >= 0
    | err(let e) => e == err_empty or e == err_bad
  }
  because "Returns a non-negative value or domain error."

pub extern fn maybe_len(s: String?) -> Int
  requires match s {
    | some(let t) => len(t) >= 0
    | none => true
  }
  ensures res => res >= 0
  because "Optional string length."

pub extern fn bad_contract(x: Int) -> Int
  ensures res => unknown_ident == x
  because "Intentional E824 to verify fragment filename in span."

pub port FragPort because "External port declared in fragment." {
  op ping(k: String) -> Int
    because "Intentional E823 to verify fragment filename in span."
}
`;
    const checked = parseAndCheck([
      { path: 'specs/frag_area.canon', content: rootSpec },
      { path: 'specs/frag_externs.canon', content: fragSpec },
    ]);

    const e824 = checked.diagnostics.filter(d => d.code === 'E824');
    expect(e824.length).toBe(1);
    expect(e824[0]!.file).toBe('specs/frag_externs.canon');
    expect(e824[0]!.message).toContain('unknown_ident');

    const e823 = checked.diagnostics.filter(d => d.code === 'E823');
    expect(e823.length).toBe(1);
    expect(e823[0]!.file).toBe('specs/frag_externs.canon');

    // Verify compute_val and maybe_len lower cleanly to BOTH TS and Python guards!
    const area = checked.program.areas.get('frag_area')!;
    const extDecl = area.spec.decls.find(d => d.kind === 'ExternFnDecl' && d.name.name === 'compute_val')!;
    if (extDecl.kind !== 'ExternFnDecl') throw new Error('expected ExternFnDecl');
    const plan = buildContractSpecPlan({
      area: 'frag_area',
      ownerName: 'compute_val',
      ownerKind: 'extern_fn',
      params: [{ name: 'x', type: { kind: 'int' } }],
      returnType: {
        kind: 'result',
        ok: { kind: 'record', name: 'FragOut', fields: new Map([['value', { kind: 'int' }]]) },
        err: { kind: 'enum', area: 'frag_area', name: 'FragErr', members: ['err_empty', 'err_bad'] },
      },
      contracts: extDecl.contracts,
      file: 'specs/frag_externs.canon',
      span: extDecl.span,
    });
    const tsGuard = buildExternParamGuardSteps(plan, 'ts', { area, program: checked.program, resultErrKey: 'value' });
    expect(tsGuard.unsupportedPredicates).toEqual([]);
    expect(tsGuard.ensuresChecks[0]!.cond).toContain('_res.value.value >= 0n');
    expect(tsGuard.ensuresChecks[0]!.cond).not.toContain('.error');

    const pyGuard = buildExternParamGuardSteps(plan, 'python', { area, program: checked.program });
    expect(pyGuard.unsupportedPredicates).toEqual([]);
    expect(pyGuard.ensuresChecks[0]!.cond).toContain('_res["value"]["value"] >= 0');
    expect(pyGuard.ensuresChecks[0]!.cond).toContain('_res["error"]');
  });

  test('Bug #6: canon test writes <gen_dir>/extern-profiles.json with valid provenance for areas with extern fns', () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-p17-bug6-'));
    try {
      writeFiles(dir, [
        {
          path: 'canon.toml',
          content: `[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = "tests/.canon-gen"
target = "typescript"

[codec]
int = "bigint"
`,
        },
        { path: 'src/calc.ts', content: `export function hostDouble(x: bigint): bigint { return x * 2n; }\n` },
        {
          path: 'specs/ext_prof.canon',
          content: `canon 1.0

area ext_prof
  owns glue "src/" implements externs
  binds fn host_double for ts = "../src/calc.ts"::hostDouble

pub extern fn host_double(x: Int) -> Int
  ensures res => res == x * 2
  because "Deterministic host doubling."

pub rule wrap_double(x: Int) -> Int
  because "Calls extern."
  = host_double(x)

example "double works"
  because "Smoke test for live extern profile emission."
{
  given fn host_double(3) = 6
  expect wrap_double(3) == 6
}
`,
        },
      ]);

      execFileSync(process.execPath, [BIN, 'test', '--no-witness-cache'], { cwd: dir, stdio: 'pipe' });
      const profilesPath = join(dir, 'tests/.canon-gen/extern-profiles.json');
      expect(existsSync(profilesPath)).toBe(true);
      const parsed = JSON.parse(readFileSync(profilesPath, 'utf8')) as Record<string, unknown>;
      expect(Object.keys(parsed)).toEqual(['ext_prof']);
      const prov = parseExternProvenance(parsed.ext_prof, 'extern-profiles.json#ext_prof');
      expect(prov.semanticProfile.length).toBeGreaterThan(0);
      expect(prov.providerIdentity.length).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Bug #8: thin I/O default max_glue_lines is 250; externs default to 600', () => {
    expect(resolveDefaultMaxGlueLines(null)).toBe(250);
    expect(resolveDefaultMaxGlueLines(400)).toBe(400);
    expect(resolveRoleMaxGlueLines('role_externs', null, null, null)).toBe(600);
  });

  test('P1 codex regressions: optionMode=undefined refinements, enum_strip_prefix match/set/any_of, and extern-rule/refinement enum lowering under tsc --strict + runtime', () => {
    const spec = `canon 1.0

area p1_codex

pub enum StatusCode = status_ok | status_bad_input | status_timeout

pub type TaggedStatus = StatusCode where self != status_timeout

pub extern fn check_status(label: String(len: 1..10)?, code: StatusCode) -> Result<TaggedStatus, StatusCode>
  ensures res => match res {
    | ok(let s) => s == status_ok
    | err(status_bad_input, status_timeout) => true
    | err(status_ok) => false
  }
  because "Checks optional refined label and stripped enum match/set/any_of patterns."

pub rule classify_status(label: String(len: 1..10)?, code: StatusCode) -> StatusCode
  because "Extern-dependent rule returning and matching stripped enum literals."
  = match check_status(label, code) {
    | ok(let s) => s
    | err(status_bad_input) => status_bad_input
    | err(status_timeout) => status_timeout
    | err(status_ok) => status_bad_input
  }

pub rule is_failure_status(label: String(len: 1..10)?, code: StatusCode) -> Bool
  because "Tests any_of pattern with stripped enum literals."
  = match check_status(label, code) {
    | ok(_) => false
    | err(status_bad_input, status_timeout) => true
    | err(status_ok) => false
  }
`;
    const checked = parseAndCheck([{ path: 'p1_codex.canon', content: spec }]);
    expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);

    const files = compileTsFamily(checked.program, {
      features: ['app'],
      codec: { int: 'number', option: 'undefined' },
      codegen: { split: ['types', 'rules'], file_suffix: '.canon.ts', enum_strip_prefix: true },
    });
    const ext = files.find(f => f.path.endsWith('p1_codex.externs.canon.ts'))!;
    expect(ext.content).toContain('label === undefined ||');
    expect(ext.content).not.toContain('label === null ||');
    expect(ext.content).toContain('"ok"');
    expect(ext.content).toContain('"bad_input"');
    expect(ext.content).toContain('"timeout"');
    expect(ext.content).not.toContain('"status_ok"');
    expect(ext.content).not.toContain('"status_bad_input"');
    expect(ext.content).not.toContain('"status_timeout"');

    const dir = mkdtempSync(join(tmpdir(), 'canon-p17-codex-p1-'));
    try {
      writeFiles(dir, files);
      writeFileSync(
        join(dir, 'run.ts'),
        [
          `import { classifyStatus, isFailureStatus, createGuardedP1CodexExterns, CanonExternContractError, type P1CodexExterns } from './p1_codex.externs.canon.ts';`,
          `const raw: P1CodexExterns = {`,
          `  checkStatus(_label, code) {`,
          `    if (code === 'ok') return { ok: true, value: 'ok' };`,
          `    return { ok: false, value: code };`,
          `  },`,
          `};`,
          `const g = createGuardedP1CodexExterns(raw);`,
          `const okRes = g.checkStatus(undefined, 'ok');`,
          `if (!okRes.ok || okRes.value !== 'ok') throw new Error('expected ok with undefined option');`,
          `const errRes = g.checkStatus('abc', 'bad_input');`,
          `if (errRes.ok || errRes.value !== 'bad_input') throw new Error('expected stripped bad_input err');`,
          `const errTimeout = g.checkStatus(undefined, 'timeout');`,
          `if (errTimeout.ok || errTimeout.value !== 'timeout') throw new Error('expected stripped timeout err');`,
          `if (classifyStatus(undefined, 'ok', raw) !== 'ok') throw new Error('expected classifyStatus ok');`,
          `if (classifyStatus('hi', 'bad_input', raw) !== 'bad_input') throw new Error('expected classifyStatus bad_input');`,
          `if (classifyStatus(undefined, 'timeout', raw) !== 'timeout') throw new Error('expected classifyStatus timeout');`,
          `if (isFailureStatus(undefined, 'ok', raw) !== false) throw new Error('expected isFailureStatus false for ok');`,
          `if (isFailureStatus(undefined, 'timeout', raw) !== true) throw new Error('expected isFailureStatus true for timeout');`,
          `let caughtEmpty = false;`,
          `try { g.checkStatus('', 'ok'); } catch (e) { caughtEmpty = e instanceof CanonExternContractError; }`,
          `if (!caughtEmpty) throw new Error('expected E506 for empty label');`,
          `let caughtBadTimeout = false;`,
          `try { createGuardedP1CodexExterns({ checkStatus: () => ({ ok: true, value: 'timeout' }) }).checkStatus(undefined, 'ok'); } catch (e) { caughtBadTimeout = e instanceof CanonExternContractError; }`,
          `if (!caughtBadTimeout) throw new Error('expected E506 for TaggedStatus where self != timeout');`,
          ``,
        ].join('\n'),
        'utf8',
      );
      writeFileSync(
        join(dir, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            declaration: true,
            noEmit: true,
            skipLibCheck: true,
            allowImportingTsExtensions: true,
          },
          include: ['./p1_codex.types.canon.ts', './p1_codex.externs.canon.ts', './run.ts'],
        }),
        'utf8',
      );
      execFileSync(resolve(import.meta.dir, '../node_modules/.bin/tsc'), ['-p', join(dir, 'tsconfig.json')], { stdio: 'pipe' });
      execFileSync(process.execPath, [join(dir, 'run.ts')], { stdio: 'pipe' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
