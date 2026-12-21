import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'bun:test';
import * as fc from 'fast-check';
import {
  CanonConfigError,
  checkFile,
  checkProgram,
  createRuntimeInitialState,
  DEFAULT_CANON_CONFIG,
  mergeCodecOptions,
  parse,
  parseAstCodecOpts,
  parseCanonConfig,
  resolveWireFieldName,
  snakeToCamel,
  type Diagnostic,
} from '../src/core/index.ts';
import { canonValueToWire } from '../src/targets/ts/codec-marshal.ts';
import { generateOracleCode, tsTargetPlugin } from '../src/targets/ts/index.ts';

const ROOT = resolve(import.meta.dirname, '..');
const TSC_JS = join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');

function checkSrc(
  source: string,
  file = 'sample.canon',
): { diagnostics: readonly Diagnostic[]; program: ReturnType<typeof checkFile>['program'] } {
  const parsed = parse(source, file, { checkFileName: false });
  expect(parsed.diagnostics).toEqual([]);
  return checkFile({ file, ast: parsed.ast! });
}

function runStrictTsc(paths: readonly string[]): void {
  const res = spawnSync(
    process.execPath,
    [
      TSC_JS,
      '--noEmit',
      '--strict',
      '--noUncheckedIndexedAccess',
      '--erasableSyntaxOnly',
      '--verbatimModuleSyntax',
      '--noUnusedLocals',
      '--noPropertyAccessFromIndexSignature',
      '--target',
      'ES2023',
      '--module',
      'preserve',
      '--moduleResolution',
      'bundler',
      ...paths,
    ],
    { cwd: ROOT, encoding: 'utf8' },
  );
  if (res.status !== 0) {
    throw new Error(`strict tsc failed:\n${res.stderr}\n${res.stdout}`);
  }
}

describe('Unit 6A — assume enforcement, world solver & atom-in-atom', () => {
  test('atom-in-atom two-pass initialization works when Outer precedes Inner', async () => {
    const res = checkSrc(`canon 0.8
area atom_ref
state { ready: Bool = true }
atom Outer bound 2 {
  inner: Inner
}
atom Inner bound 2 {
  flag: Bool
}
rule outer_flag(o: Outer) -> Bool because "Reads nested atom field." = state.ready and o.inner.flag
`);
    expect(res.diagnostics).toEqual([]);
    const code = generateOracleCode(res.program.areas.get('atom_ref')!, res.program);
    const tmpDir = mkdtempSync(join(tmpdir(), 'canon-6a-atom-'));
    try {
      symlinkSync(join(ROOT, 'node_modules'), join(tmpDir, 'node_modules'), 'dir');
      const outPath = join(tmpDir, 'atom_ref.oracle.gen.ts');
      writeFileSync(outPath, code, 'utf8');
      runStrictTsc([outPath]);
      const mod = await import(pathToFileURL(outPath).href);
      const s0 = mod.createInitialState();
      expect(s0.atoms.Outer).toEqual(['Outer#1', 'Outer#2']);
      expect(s0.atoms.Inner).toEqual(['Inner#1', 'Inner#2']);
      expect(s0.atomFields.Outer.get('Outer#1')!.inner).toBe('Inner#1');
      expect(s0.atomFields.Outer.get('Outer#2')!.inner).toBe('Inner#2');
      expect(mod.outer_flag(s0, 'Outer#1')).toBe(false);
      expect(mod.outer_flag(s0, 'Outer#2')).toBe(true);
      const rtInit = createRuntimeInitialState(res.program.areas.get('atom_ref')!, res.program);
      expect('state' in rtInit).toBe(true);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 30_000);

  test('TS oracle $checkAssumes, $solveInitialAtomWorld, and arbValidWorld satisfy non-default assumes and reject unsat assumes', async () => {
    const satSpec = checkSrc(`canon 0.8
area world_sat
atom Slot bound 3 {
  code: Int
  active: Bool
}
assume distinct_positive because "Every slot must have a positive unique code and at least one active." {
  all(a in instances(Slot): a.code > 0 and all(b in instances(Slot): a != b implies a.code != b.code))
  and exists(a in instances(Slot): a.active)
}
`);
    expect(satSpec.diagnostics).toEqual([]);
    const satCode = generateOracleCode(satSpec.program.areas.get('world_sat')!, satSpec.program);

    const unsatSpec = checkSrc(`canon 0.8
area world_unsat
state { ok: Bool = true }
atom Slot bound 2 {
  code: Int
}
assume impossible because "Cannot be satisfied." {
  all(a in instances(Slot): a.code > 0 and a.code < 0)
}
`);
    // Runtime createRuntimeInitialState fails E407 on unsat assume
    expect(unsatSpec.diagnostics.some(d => d.code === 'E407')).toBe(true);
    const unsatCode = generateOracleCode(unsatSpec.program.areas.get('world_unsat')!, unsatSpec.program);

    const tmpDir = mkdtempSync(join(tmpdir(), 'canon-6a-world-'));
    try {
      symlinkSync(join(ROOT, 'node_modules'), join(tmpDir, 'node_modules'), 'dir');
      const satPath = join(tmpDir, 'world_sat.oracle.gen.ts');
      const unsatPath = join(tmpDir, 'world_unsat.oracle.gen.ts');
      writeFileSync(satPath, satCode, 'utf8');
      writeFileSync(unsatPath, unsatCode, 'utf8');
      runStrictTsc([satPath, unsatPath]);

      const satMod = await import(pathToFileURL(satPath).href);
      const s0 = satMod.createInitialState();
      const codes = [...s0.atomFields.Slot.values()].map((f: { code: bigint }) => f.code);
      expect(new Set(codes).size).toBe(3);
      expect(codes.every((c: bigint) => c > 0n)).toBe(true);
      expect([...s0.atomFields.Slot.values()].some((f: { active: boolean }) => f.active)).toBe(true);

      const worlds = fc.sample(satMod.arbValidWorld(), { numRuns: 5, seed: 42 }) as {
        readonly atomFields: { readonly Slot: ReadonlyMap<string, { readonly code: bigint }> };
      }[];
      expect(worlds).toHaveLength(5);
      for (const w of worlds) {
        const wCodes = [...w.atomFields.Slot.values()].map(f => f.code);
        expect(new Set(wCodes).size).toBe(3);
        expect(wCodes.every((c: bigint) => c > 0n)).toBe(true);
      }

      const unsatMod = await import(pathToFileURL(unsatPath).href);
      expect(() => unsatMod.createInitialState()).toThrow('Cannot satisfy area assume clauses in createInitialState');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 30_000);

  test('runtime example checks local and imported atom assumes (E401 on violation)', () => {
    const coreAst = parse(
      `canon 0.8
area core_atoms
atom Key bound 2 {
  val: Int
}
assume positive_keys because "Keys must be positive." {
  all(k in instances(Key): k.val > 0)
}
`,
      'core_atoms.canon',
    ).ast!;
    const appBadAst = parse(
      `canon 0.8
area app_bad
use core_atoms::Key
example "violates imported assume" because "Negative key violates core assume." {
  given k: Key { val: -5 }
  expect k.val == -5
}
`,
      'app_bad.canon',
    ).ast!;
    const appGoodAst = parse(
      `canon 0.8
area app_good
use core_atoms::Key
example "satisfies imported assume" because "Default solved world has positive keys." {
  given k: Key { val: 7 }
  expect k.val == 7
}
`,
      'app_good.canon',
    ).ast!;

    const badRes = checkProgram([
      { file: 'core_atoms.canon', ast: coreAst },
      { file: 'app_bad.canon', ast: appBadAst },
    ]);
    expect(badRes.diagnostics.some(d => d.code === 'E401' && d.message.includes('positive_keys'))).toBe(true);

    const goodRes = checkProgram([
      { file: 'core_atoms.canon', ast: coreAst },
      { file: 'app_good.canon', ast: appGoodAst },
    ]);
    expect(goodRes.diagnostics).toEqual([]);
  });
});

describe('Unit 6B — example invariants/laws, pure/any codegen, permutations & BFS', () => {
  test('examples enforce invariants, [reachable] temporal state laws, and step laws (E401)', () => {
    const badInit = checkSrc(`canon 0.8
area ex_init
state { count: Int = -1 }
invariant non_neg because "Count must stay non-negative." { state.count >= 0 }
example "bad initial state" because "Fails invariant at S0." {
  expect state.count == -1
}
`);
    expect(badInit.diagnostics.some(d => d.code === 'E401' && d.message.includes('non_neg'))).toBe(true);

    const badStepInv = checkSrc(`canon 0.8
area ex_step_inv
state { count: Int = 1 }
invariant non_neg because "Count must stay non-negative." { state.count >= 0 }
action drop() because "Drops count below zero." {
  state.count := -2
}
example "violates invariant on step" because "Step violates non_neg." {
  step drop()
  expect state.count == -2
}
`);
    expect(badStepInv.diagnostics.some(d => d.code === 'E401' && d.message.includes('non_neg'))).toBe(true);

    const badStepLaw = checkSrc(`canon 0.8
area ex_step_law
state { count: Int = 0, locked: Bool = false }
action inc() because "Increments count." {
  state.count := state.count + 2
}
law step_by_one [reachable] because "inc only increments by 1." {
  for any step inc():
    next(state.count) == state.count + 1
}
example "violates step law" because "inc adds 2 instead of 1." {
  step inc()
  expect state.count == 2
}
`);
    expect(badStepLaw.diagnostics.some(d => d.code === 'E401' && d.message.includes('step_by_one'))).toBe(true);

    const temporalSpec = checkSrc(`canon 0.8
area ex_temporal
state { ok: Bool = false }
action flip(v: Bool) because "Sets ok." {
  state.ok := v
}
law sticky_ok [reachable] because "Once ok is true, it must remain true." {
  once(state.ok) implies state.ok
}
example "violates once law" because "Turning ok false after true violates sticky_ok." {
  step flip(true)
  step flip(false)
  expect not state.ok
}
`);
    expect(temporalSpec.diagnostics.some(d => d.code === 'E401' && d.message.includes('sticky_ok'))).toBe(true);

    const goodSpec = checkSrc(`canon 0.8
area ex_good
state { count: Int = 0 }
invariant non_neg because "Non-negative count." { state.count >= 0 }
action inc(d: Int) -> Int because "Adds d." {
  requires d >= 0
  state.count := state.count + d
  return state.count + d
}
law monotonic [reachable] because "Count never decreases." {
  for any step inc(d) -> r:
    next(state.count) >= state.count and r == next(state.count)
}
law unbounded_int_skipped [reachable] because "Unbounded Int quantifier in reachable law is skipped in example checks." {
  for any x: Int:
    x + 0 == x
}
example "valid trace" because "Satisfies invariant and step law." {
  step r1 = inc(2)
  step r2 = inc(3)
  expect r1 == 2 and r2 == 5
}
`);
    expect(goodSpec.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  });

  test('codegen emits checkPureLaws, checkAnyLaws, optional options on checkInitialLaws/checkStepLaws, and exact permutations', async () => {
    const res = checkSrc(`canon 0.8
area cg_6b
binds fn ext_pure(x: Int) -> Int = "./ext.ts"::extPure

state {
  items: List<Int> = [1, 2, 3, 4]
  val: Int = 0
}

action set_val(v: Int) because "Sets val." {
  state.val := v
}

law pure_ok [pure] because "Addition commutes." {
  for any x, y: Int:
    @comm: x + y == y + x
}

law pure_fail [pure] because "Deliberately false pure law with label." {
  for any x: Int:
    @gt_check: x + 1 < x
}

law pure_ext_skipped [pure] because "External binds fn law is skipped in checkPureLaws." {
  for any x: Int:
    ext_pure(x) == ext_pure(x)
}

law any_hyper [any] because "State hyperproperty compares two states." {
  for any s1, s2: state:
    @same_val: at(s1, state.val) == at(s2, state.val)
}

law perm_transposition [reachable] because "True on cyclic shifts and reverse, false only on non-cyclic transposition." {
  for any p: permutation(state.items):
    not (p == [1, 2, 4, 3])
}
`);
    expect(res.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const code = generateOracleCode(res.program.areas.get('cg_6b')!, res.program);
    const tmpDir = mkdtempSync(join(tmpdir(), 'canon-6b-cg-'));
    try {
      symlinkSync(join(ROOT, 'node_modules'), join(tmpDir, 'node_modules'), 'dir');
      const outPath = join(tmpDir, 'cg_6b.oracle.gen.ts');
      writeFileSync(outPath, code, 'utf8');
      runStrictTsc([outPath]);

      const mod = await import(pathToFileURL(outPath).href);
      const pureFail = mod.checkPureLaws({ seed: 7, numRuns: 10 });
      expect(pureFail).not.toBeNull();
      expect(pureFail.law).toBe('pure_fail');
      expect(pureFail.label).toBe('gt_check');

      const s0 = mod.createInitialState();
      const s1 = mod.stepAction(s0, { action: 'set_val', args: { v: 10n } }).nextState;
      expect(mod.checkAnyLaws([s0, s0])).toBeNull();
      const anyFail = mod.checkAnyLaws([s0, s1]);
      expect(anyFail).not.toBeNull();
      expect(anyFail.law).toBe('any_hyper');
      expect(anyFail.label).toBe('same_val');

      const permFail = mod.checkInitialLaws(s0, mod.initLawMemory(s0), { seed: 9, numRuns: 16 });
      expect(permFail).not.toBeNull();
      expect(permFail.law).toBe('perm_transposition');
      expect(permFail.witness.p).toEqual([1n, 2n, 4n, 3n]);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 30_000);

  test('dead-actions BFS explores non-empty map candidates and depth up to 16', () => {
    const res = checkSrc(`canon 0.8
area bfs_6b
enum Key = k1 | k2
state { count: Int = 0 }
action inc() because "Increments counter." {
  state.count := state.count + 1
}
action reach_14() because "Reachable at BFS depth 14." {
  requires state.count == 14
}
action use_map(m: Map<Key, Int>) because "Requires non-empty map." {
  requires not is_empty(m)
}
`);
    expect(res.diagnostics).toEqual([]);
  });
});

describe('Unit 6C — [codec], CodecOptions & deep TS binds checks', () => {
  test('[codec] TOML parsing, snakeToCamel, resolveWireFieldName & AST CodecOpts', () => {
    expect(parseCanonConfig('').codec).toEqual(DEFAULT_CANON_CONFIG.codec);
    const cfg = parseCanonConfig(`
[codec]
field_case = "camel"
option = "undefined"
int = "number"
`);
    expect(cfg.codec).toEqual({ field_case: 'camel', option: 'undefined', int: 'number' });
    expect(() => parseCanonConfig('[codec]\nfield_case = "snake"\n')).toThrow(CanonConfigError);
    expect(() => parseCanonConfig('[codec]\nextra_key = true\n')).toThrow(CanonConfigError);

    expect(snakeToCamel('user_id')).toBe('userId');
    expect(snakeToCamel('created_at_ms')).toBe('createdAtMs');
    expect(resolveWireFieldName('user_id', { field_case: 'camel' })).toBe('userId');
    expect(resolveWireFieldName('user_id', { field_case: 'camel', fields: { user_id: 'uid' } })).toBe('uid');

    const parsed = parse(
      `canon 0.8
area codec_ast
  binds schema Item = "./item.ts"::ItemSchema with {
    field_case: "camel",
    fields: { item_id: "id", alt_name: "alt" },
    option: "undefined",
    int: "number",
    wire: "string",
    variants: {
      ok_tag: { tag_field: "kind", tag: "ok", fields: ["val"] },
      err_tag: { tag_field: "kind", tag: "err", fields: ["msg"] },
    },
  }
record Item { item_id: String, created_at: Int, alt_name: String }
`,
      'codec_ast.canon',
    );
    expect(parsed.diagnostics).toEqual([]);
    const clause = parsed.ast!.area.clauses[0]!;
    expect(clause.kind).toBe('binds_schema');
    if (clause.kind === 'binds_schema') {
      const opts = parseAstCodecOpts(clause.codecOpts);
      expect(opts).toEqual({
        field_case: 'camel',
        fields: { item_id: 'id', alt_name: 'alt' },
        option: 'undefined',
        int: 'number',
        wire: 'string',
        variants: {
          ok_tag: { tag_field: 'kind', tag: 'ok', fields: ['val'] },
          err_tag: { tag_field: 'kind', tag: 'err', fields: ['msg'] },
        },
      });
      const merged = mergeCodecOptions({ field_case: 'preserve', option: 'null', int: 'bigint' }, opts);
      expect(merged.field_case).toBe('camel');
      expect(resolveWireFieldName('created_at', merged)).toBe('createdAt');
      expect(resolveWireFieldName('item_id', merged)).toBe('id');
    }
  });

  test('CodecOptions supports option: "omit" and union-level tag_field default', () => {
    const cfg = parseCanonConfig(`
[codec]
option = "omit"
`);
    expect(cfg.codec.option).toBe('omit');

    const src = `canon 0.8
area codec_ergonomics
  binds schema Item = "src/s.ts"::ItemSchema with {
    option: "omit",
    variants: {
      tag_field: "kind",
      ok_tag: { tag: "ok", fields: ["val"] },
      err_tag: { tag_field: "status", tag: "err", fields: ["msg"] },
    },
  }
record Item { required_id: String, note: Option<String> }
`;
    const parsed = parse(src, 'codec_ergonomics.canon');
    expect(parsed.diagnostics).toEqual([]);
    const checked = checkFile({ file: 'codec_ergonomics.canon', ast: parsed.ast! });
    expect(checked.diagnostics).toEqual([]);
    const clause = parsed.ast!.area.clauses[0]!;
    expect(clause.kind).toBe('binds_schema');
    if (clause.kind === 'binds_schema') {
      const opts = parseAstCodecOpts(clause.codecOpts);
      expect(opts).toEqual({
        option: 'omit',
        variants: {
          ok_tag: { tag_field: 'kind', tag: 'ok', fields: ['val'] },
          err_tag: { tag_field: 'status', tag: 'err', fields: ['msg'] },
        },
      });
      const area = checked.program.areas.get('codec_ergonomics')!;
      const itemType = area.types.get('Item')!.semType;
      const wire = canonValueToWire(
        {
          kind: 'record',
          fields: [
            { name: 'required_id', value: { kind: 'string', value: 'abc' } },
            { name: 'note', value: { kind: 'option', value: null } },
          ],
        },
        itemType,
        opts,
        area,
        checked.program,
      );
      expect(wire).toEqual({ required_id: 'abc' });
      expect(Object.prototype.hasOwnProperty.call(wire, 'note')).toBe(false);
      expect(() =>
        canonValueToWire(
          { kind: 'int', value: BigInt(Number.MAX_SAFE_INTEGER) + 2n },
          { kind: 'int' },
          { int: 'number' },
          area,
          checked.program,
        ),
      ).toThrow('safe integer');
    }
  });

  test('deep Zod binds schema checks field_case, lattice/subset, union, nested types & W503', () => {
    const spec = `canon 0.8
area binds_deep
  binds schema Tier = "src/schemas.ts"::TierSchema
  binds schema SubMode = "src/schemas.ts"::SubModeSchema
  binds schema Outcome = "src/schemas.ts"::OutcomeSchema with {
    variants: {
      assigned: { tag_field: "kind", tag: "assigned", fields: ["pool_name"] },
      rejected: { tag_field: "kind", tag: "rejected", fields: ["reason"] },
    },
  }
  binds schema Payload = "src/schemas.ts"::PayloadSchema with {
    field_case: "camel",
    fields: { user_id: "uid", alt_id: "altId" },
  }

lattice Tier = low < mid < high
enum Mode = fast | safe | slow
  subset SubMode = fast | safe
type Outcome = assigned(String) | rejected(String)
record Payload {
  user_id: String
  alt_id: String
  retry_count: Int
  is_active: Bool
  note: String?
}
`;
    const checked = checkSrc(spec, 'specs/binds_deep.canon');
    expect(checked.diagnostics).toEqual([]);

    const runAnalysis = (schemasTs: string) =>
      tsTargetPlugin.analyzeBoundaries!({
        program: checked.program,
        config: DEFAULT_CANON_CONFIG,
        workspaceRoot: '/virtual',
        files: [{ path: 'src/schemas.ts', content: schemasTs }],
      });

    // Valid schemas with .refine() triggering W503 only
    const okDiags = runAnalysis(`
import { z } from 'zod';
export const TierSchema = z.enum(['low', 'mid', 'high']);
export const SubModeSchema = z.enum(['fast', 'safe']);
export const OutcomeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('assigned'), pool_name: z.string() }),
  z.object({ kind: z.literal('rejected'), reason: z.string() }),
]);
export const PayloadSchema = z.strictObject({
  uid: z.string().refine((s) => s.length > 0),
  altId: z.string(),
  retryCount: z.number(),
  isActive: z.boolean(),
  note: z.string().optional(),
});
`);
    expect(okDiags.map(d => d.code)).toEqual(['W503']);

    // Mismatches across lattice, subset, union, primitive types, and missing optional
    const badDiags = runAnalysis(`
import { z } from 'zod';
export const TierSchema = z.enum(['low', 'high']);
export const SubModeSchema = z.enum(['fast', 'slow']);
export const OutcomeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('assigned'), pool_name: z.string() }),
]);
export const PayloadSchema = z.strictObject({
  uid: z.string(),
  altId: z.string(),
  retryCount: z.string(),
  isActive: z.boolean(),
  note: z.string(),
});
`);
    expect(badDiags.filter(d => d.code === 'E502')).toHaveLength(4);

    // Bool vs z.number() mismatch
    const boolNumDiags = runAnalysis(`
import { z } from 'zod';
export const TierSchema = z.enum(['low', 'mid', 'high']);
export const SubModeSchema = z.enum(['fast', 'safe']);
export const OutcomeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('assigned'), pool_name: z.string() }),
  z.object({ kind: z.literal('rejected'), reason: z.string() }),
]);
export const PayloadSchema = z.strictObject({
  uid: z.string(),
  altId: z.string(),
  retryCount: z.bigint(),
  isActive: z.number(),
  note: z.string().nullable(),
});
`);
    expect(boolNumDiags.map(d => d.code)).toEqual(['E502']);
    expect(boolNumDiags[0]!.message).toContain('isActive');
  });

  test('binds fn & binds adapter check E501, E502 signatures/methods, and E510 missing project', () => {
    const spec = `canon 0.8
area binds_fn_ad
  binds fn hash_pair(a: String, b: Int) -> Int = "src/impl.ts"::hashPair
  binds fn bad_fn(a: Int) -> Int = "src/impl.ts"::notAFn
  binds fn too_many(a: Int) -> Int = "src/impl.ts"::needsThree
  binds fn missing_fn(a: Int) -> Int = "src/impl.ts"::missingExport
  binds adapter pg_ad = "src/impl.ts"::pgAdapter

entity Item bound 4 {
  var label: String
}
action create_two() because "Creates two items in one step." {
  let a = create Item { label: "a" }
  let b = create Item { label: "b" }
}
`;
    const checked = checkSrc(spec, 'specs/binds_fn_ad.canon');
    expect(checked.diagnostics).toEqual([]);

    const analyzeImpl = (implTs: string) =>
      tsTargetPlugin.analyzeBoundaries!({
        program: checked.program,
        config: DEFAULT_CANON_CONFIG,
        workspaceRoot: '/virtual',
        files: [{ path: 'src/impl.ts', content: implTs }],
      });

    const diagsMissingProject = analyzeImpl(`
export function hashPair(a: string, b: bigint, opt?: boolean): bigint { return b + BigInt(a.length) + (opt ? 1n : 0n); }
export const notAFn = 42;
export function needsThree(a: number, b: number, c: number): number { return a + b + c; }
export const pgAdapter = {
  init() { return {}; },
  step() { return {}; },
};
`);
    expect(diagsMissingProject.some(d => d.code === 'E501' && d.message.includes('missingExport'))).toBe(true);
    expect(diagsMissingProject.some(d => d.code === 'E502' && d.message.includes('notAFn'))).toBe(true);
    expect(diagsMissingProject.some(d => d.code === 'E502' && d.message.includes('needsThree'))).toBe(true);
    expect(diagsMissingProject.some(d => d.code === 'E510' && d.message.includes('pgAdapter'))).toBe(true);
    // hashPair has 2 required + 1 optional param -> valid (no diag on hashPair)
    expect(diagsMissingProject.some(d => d.message.includes('hashPair'))).toBe(false);

    const diagsBadAdapter = analyzeImpl(`
export function hashPair(a: string, b: bigint): bigint { return b; }
export const notAFn = 42;
export function needsThree(a: number, b: number, c: number): number { return a + b + c; }
export const pgAdapter = {
  init() { return {}; },
};
`);
    expect(diagsBadAdapter.some(d => d.code === 'E502' && d.message.includes('pgAdapter') && d.message.includes('step'))).toBe(true);
  });

  test('Lane 1 + Lane 2 integration: area-level canon 0.8 codec with { field_case: "camel" } governs binds schema', () => {
    const spec = `canon 0.8
area codec_area
  codec with {
    field_case: "camel",
  }
  binds schema PolicyCfg = "src/policy.ts"::PolicyCfgSchema

record PolicyCfg {
  allow_private: Bool,
  max_tokens: Int,
}
`;
    const checked = checkSrc(spec, 'specs/codec_area.canon');
    expect(checked.diagnostics).toEqual([]);

    const run = (policyTs: string) =>
      tsTargetPlugin.analyzeBoundaries!({
        program: checked.program,
        config: DEFAULT_CANON_CONFIG,
        workspaceRoot: '/virtual',
        files: [{ path: 'src/policy.ts', content: policyTs }],
      });

    const okDiags = run(`
import { z } from 'zod';
export const PolicyCfgSchema = z.object({
  allowPrivate: z.boolean(),
  maxTokens: z.bigint(),
});
`);
    expect(okDiags).toEqual([]);

    const badDiags = run(`
import { z } from 'zod';
export const PolicyCfgSchema = z.object({
  allow_private: z.boolean(),
  maxTokens: z.bigint(),
});
`);
    expect(badDiags.map(d => d.code)).toEqual(['E502']);
    expect(badDiags[0]!.message).toContain('allowPrivate');
  });
});
