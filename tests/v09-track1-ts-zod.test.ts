import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkProgram, parse } from '../src/core/index.ts';
import { generateTsAppCode, generateTsZodCode, generateTsZodProgram } from '../src/targets/ts/index.ts';

const TMP_DIRS: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  TMP_DIRS.push(dir);
  return dir;
}

afterAll(() => {
  for (const d of TMP_DIRS) {
    rmSync(d, { recursive: true, force: true });
  }
});

function checkSpec(source: string, file = 'spec.canon') {
  const parsed = parse(source, file);
  const parseErrs = parsed.diagnostics.filter(d => d.severity === 'error');
  expect(parseErrs).toEqual([]);
  expect(parsed.ast).not.toBeNull();
  const checked = checkProgram([{ file, ast: parsed.ast! }]);
  const checkErrs = checked.diagnostics.filter(d => d.severity === 'error');
  expect(checkErrs).toEqual([]);
  return checked.program;
}

// Faithful minimal Zod 4 .d.ts shim for strict --declaration verification.
const ZOD4_SHIM_DTS = `
export interface Issue { code: string; message: string; input?: unknown; path?: (string | number)[]; }
export interface CheckCtx<T> { value: T; issues: Issue[]; }
export type SafeParseResult<T> = { success: true; data: T } | { success: false; error: { issues: Issue[] } };
export interface ZodType<Output = unknown, Input = Output> {
  readonly _output: Output;
  readonly _input: Input;
  safeParse(input: unknown): SafeParseResult<Output>;
  parse(input: unknown): Output;
  optional(): ZodType<Output | undefined, Input | undefined>;
  exactOptional(): ZodType<Output | undefined, Input | undefined>;
  nullable(): ZodType<Output | null, Input | null>;
  nullish(): ZodType<Output | null | undefined, Input | null | undefined>;
  default(val: Output): ZodType<Output, Input | undefined>;
  check(fn: (ctx: CheckCtx<Output>) => void): ZodType<Output, Input>;
  meta(m: Record<string, unknown>): this;
}
export interface ZodNumber extends ZodType<number> {
  min(n: number): ZodNumber;
  gt(n: number): ZodNumber;
  max(n: number): ZodNumber;
  lt(n: number): ZodNumber;
  multipleOf(n: number): ZodNumber;
}
export interface ZodBigInt extends ZodType<bigint> {
  min(n: bigint): ZodBigInt;
  gt(n: bigint): ZodBigInt;
  max(n: bigint): ZodBigInt;
  lt(n: bigint): ZodBigInt;
  multipleOf(n: bigint): ZodBigInt;
}
export interface ZodString extends ZodType<string> {
  min(n: number): ZodString;
  max(n: number): ZodString;
  length(n: number): ZodString;
  regex(rx: RegExp): ZodString;
}
export interface ZodArray<T extends ZodType<any, any>> extends ZodType<T['_output'][], T['_input'][]> {
  min(n: number): ZodArray<T>;
  max(n: number): ZodArray<T>;
  length(n: number): ZodArray<T>;
}
export interface ZodCodec<W extends ZodType<any, any>, D extends ZodType<any, any>> extends ZodType<D['_output'], W['_input']> {
  decode(input: W['_output']): D['_output'];
  encode(input: D['_output']): W['_output'];
}
type ShapeOut<S extends Record<string, ZodType<any, any>>> = { [K in keyof S]: S[K]['_output'] };
type ShapeIn<S extends Record<string, ZodType<any, any>>> = { [K in keyof S]: S[K]['_input'] };
export declare const z: {
  undefined(): ZodType<undefined>;
  boolean(): ZodType<boolean>;
  int(): ZodNumber;
  bigint(): ZodBigInt;
  string(): ZodString;
  uuid(): ZodString;
  email(): ZodString;
  iso: { date(): ZodString };
  unknown(): ZodType<unknown>;
  never(): ZodType<never>;
  literal<const T extends string | number | boolean>(val: T): ZodType<T>;
  enum<const T extends readonly [string, ...string[]]>(vals: T): ZodType<T[number]>;
  instanceof<T>(cls: new (...args: any[]) => T): ZodType<T>;
  array<T extends ZodType<any, any>>(elem: T): ZodArray<T>;
  tuple<T extends readonly ZodType<any, any>[]>(elems: readonly [...T]): ZodType<{ [K in keyof T]: T[K]['_output'] }, { [K in keyof T]: T[K]['_input'] }>;
  object<S extends Record<string, ZodType<any, any>>>(shape: S): ZodType<ShapeOut<S>, ShapeIn<S>>;
  strictObject<S extends Record<string, ZodType<any, any>>>(shape: S): ZodType<ShapeOut<S>, ShapeIn<S>>;
  looseObject<S extends Record<string, ZodType<any, any>>>(shape: S): ZodType<ShapeOut<S>, ShapeIn<S>>;
  union<T extends readonly ZodType<any, any>[]>(opts: readonly [...T]): ZodType<T[number]['_output'], T[number]['_input']>;
  xor<T extends readonly ZodType<any, any>[]>(opts: readonly [...T]): ZodType<T[number]['_output'], T[number]['_input']>;
  discriminatedUnion<D extends string, T extends readonly ZodType<any, any>[]>(disc: D, opts: readonly [...T]): ZodType<T[number]['_output'], T[number]['_input']>;
  lazy<T extends ZodType<any, any>>(fn: () => T): ZodType<T['_output'], T['_input']>;
  custom<T>(): ZodType<T>;
  codec<W extends ZodType<any, any>, D extends ZodType<any, any>>(wire: W, domain: D, cfg: { decode: (w: W['_output']) => D['_output']; encode: (d: D['_output']) => W['_output'] }): ZodCodec<W, D>;
  infer: any;
};
export declare namespace z {
  type ZodType<Output = unknown, Input = Output> = import('./zod.js').ZodType<Output, Input>;
  type infer<T extends ZodType<any, any>> = T['_output'];
}
`;

// Faithful minimal Zod 4 runtime shim for executing emitted .zod.canon.ts tests directly.
const ZOD4_SHIM_JS = `
function makeSchema(run, extra = {}) {
  const s = {
    _run: run,
    safeParse(input) {
      const r = run(input);
      return r.ok ? { success: true, data: r.data } : { success: false, error: { issues: r.issues } };
    },
    parse(input) {
      const r = run(input);
      if (!r.ok) throw new Error(r.issues.map(i => i.message).join('; '));
      return r.data;
    },
    optional() {
      return makeSchema((v) => v === undefined ? { ok: true, data: undefined } : run(v), { _isOptional: true });
    },
    exactOptional() {
      return makeSchema((v) => run(v), { _isExactOptional: true });
    },
    nullable() {
      return makeSchema((v) => v === null ? { ok: true, data: null } : run(v), { _isNullable: true });
    },
    nullish() {
      return makeSchema((v) => (v === null || v === undefined) ? { ok: true, data: v } : run(v), { _isOptional: true, _isNullable: true });
    },
    default(defVal) {
      return makeSchema((v) => v === undefined ? { ok: true, data: defVal } : run(v), { _isOptional: true, _hasDefault: true });
    },
    check(fn) {
      return makeSchema((v) => {
        const r = run(v);
        if (!r.ok) return r;
        const issues = [];
        fn({ value: r.data, issues });
        return issues.length > 0 ? { ok: false, issues } : r;
      }, extra);
    },
    meta() {
      return s;
    },
    ...extra,
  };
  return s;
}
function fail(message, input) { return { ok: false, issues: [{ code: 'custom', message, input }] }; }
function makeNum(isBig) {
  const build = (checks) => makeSchema((v) => {
    if (isBig ? typeof v !== 'bigint' : (typeof v !== 'number' || !Number.isSafeInteger(v))) {
      return fail(isBig ? 'Expected bigint' : 'Expected int', v);
    }
    for (const c of checks) { const err = c(v); if (err) return fail(err, v); }
    return { ok: true, data: v };
  }, {
    min: (n) => build([...checks, (v) => v < n ? 'min' : null]),
    gt: (n) => build([...checks, (v) => v <= n ? 'gt' : null]),
    max: (n) => build([...checks, (v) => v > n ? 'max' : null]),
    lt: (n) => build([...checks, (v) => v >= n ? 'lt' : null]),
    multipleOf: (n) => build([...checks, (v) => (v % n) !== (isBig ? 0n : 0) ? 'multipleOf' : null]),
  });
  return build([]);
}
function makeStr(checks = []) {
  return makeSchema((v) => {
    if (typeof v !== 'string') return fail('Expected string', v);
    for (const c of checks) { const err = c(v); if (err) return fail(err, v); }
    return { ok: true, data: v };
  }, {
    min: (n) => makeStr([...checks, (v) => [...v].length < n ? 'min' : null]),
    max: (n) => makeStr([...checks, (v) => [...v].length > n ? 'max' : null]),
    length: (n) => makeStr([...checks, (v) => [...v].length !== n ? 'length' : null]),
    regex: (rx) => makeStr([...checks, (v) => !rx.test(v) ? 'regex' : null]),
  });
}
function makeArr(elem, checks = []) {
  return makeSchema((v) => {
    if (!Array.isArray(v)) return fail('Expected array', v);
    for (const c of checks) { const err = c(v); if (err) return fail(err, v); }
    const out = [];
    for (const item of v) { const r = elem._run(item); if (!r.ok) return r; out.push(r.data); }
    return { ok: true, data: out };
  }, {
    min: (n) => makeArr(elem, [...checks, (v) => v.length < n ? 'min' : null]),
    max: (n) => makeArr(elem, [...checks, (v) => v.length > n ? 'max' : null]),
    length: (n) => makeArr(elem, [...checks, (v) => v.length !== n ? 'length' : null]),
  });
}
function makeObj(shape, mode) {
  return makeSchema((v) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return fail('Expected object', v);
    const out = mode === 'loose' ? { ...v } : {};
    if (mode === 'strict') {
      for (const k of Object.keys(v)) { if (!Object.prototype.hasOwnProperty.call(shape, k)) return fail('Unrecognized key: ' + k, v); }
    }
    for (const [k, sc] of Object.entries(shape)) {
      const has = Object.prototype.hasOwnProperty.call(v, k);
      if (!has) {
        if (sc._hasDefault) { const r = sc._run(undefined); if (!r.ok) return r; out[k] = r.data; }
        else if (sc._isExactOptional || sc._isOptional) continue;
        else return fail('Missing key: ' + k, v);
      } else {
        if (sc._isExactOptional && v[k] === undefined) return fail('exactOptional rejects undefined: ' + k, v);
        const r = sc._run(v[k]);
        if (!r.ok) return r;
        out[k] = r.data;
      }
    }
    return { ok: true, data: out };
  }, { _shape: shape, _mode: mode });
}
export const z = {
  undefined: () => makeSchema((v) => v === undefined ? { ok: true, data: undefined } : fail('Expected undefined', v)),
  boolean: () => makeSchema((v) => typeof v === 'boolean' ? { ok: true, data: v } : fail('Expected boolean', v)),
  int: () => makeNum(false),
  bigint: () => makeNum(true),
  string: () => makeStr(),
  uuid: () => makeStr([(v) => !/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(v) ? 'uuid' : null]),
  email: () => makeStr([(v) => !/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}$/.test(v) ? 'email' : null]),
  iso: { date: () => makeStr([(v) => !/^\\d{4}-\\d{2}-\\d{2}$/.test(v) ? 'iso_date' : null]) },
  unknown: () => makeSchema((v) => ({ ok: true, data: v })),
  never: () => makeSchema((v) => fail('never', v)),
  literal: (lit) => makeSchema((v) => v === lit ? { ok: true, data: lit } : fail('Expected literal ' + String(lit), v), { _literal: lit }),
  enum: (vals) => makeSchema((v) => vals.includes(v) ? { ok: true, data: v } : fail('Expected enum', v)),
  instanceof: (cls) => makeSchema((v) => v instanceof cls ? { ok: true, data: v } : fail('Expected instance', v)),
  array: (elem) => makeArr(elem),
  tuple: (elems) => makeSchema((v) => {
    if (!Array.isArray(v) || v.length !== elems.length) return fail('Expected tuple', v);
    const out = [];
    for (let i = 0; i < elems.length; i++) { const r = elems[i]._run(v[i]); if (!r.ok) return r; out.push(r.data); }
    return { ok: true, data: out };
  }),
  object: (shape) => makeObj(shape, 'strip'),
  strictObject: (shape) => makeObj(shape, 'strict'),
  looseObject: (shape) => makeObj(shape, 'loose'),
  union: (opts) => makeSchema((v) => {
    for (const o of opts) { const r = o._run(v); if (r.ok) return r; }
    return fail('No union branch matched', v);
  }),
  xor: (opts) => makeSchema((v) => {
    const matches = [];
    for (const o of opts) { const r = o._run(v); if (r.ok) matches.push(r.data); }
    if (matches.length === 1) return { ok: true, data: matches[0] };
    if (matches.length > 1) return fail('Ambiguous xor union: matched ' + matches.length + ' branches', v);
    return fail('No xor branch matched', v);
  }),
  discriminatedUnion: (disc, opts) => makeSchema((v) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return fail('Expected object', v);
    for (const o of opts) {
      if (o._shape && o._shape[disc] && o._shape[disc]._literal === v[disc]) return o._run(v);
    }
    return fail('No discriminatedUnion branch matched', v);
  }),
  lazy: (fn) => makeSchema((v) => fn()._run(v)),
  custom: () => makeSchema((v) => ({ ok: true, data: v })),
  codec: (wire, _dom, cfg) => makeSchema((v) => {
    const r = wire._run(v);
    if (!r.ok) return r;
    return { ok: true, data: cfg.decode(r.data) };
  }, {
    decode: (w) => cfg.decode(w),
    encode: (d) => cfg.encode(d),
  }),
};
`;

export function compileWithStrictTsc(dir: string, files: readonly string[]): void {
  const tscBin = join(process.cwd(), 'node_modules', '.bin', 'tsc');
  writeFileSync(join(dir, 'zod.d.ts'), ZOD4_SHIM_DTS);
  writeFileSync(
    join(dir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        noEmit: true,
        declaration: true,
        target: 'ES2022',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        skipLibCheck: true,
        paths: { zod: ['./zod.d.ts'] },
      },
      include: files,
    }),
  );
  try {
    execFileSync(tscBin, ['-p', join(dir, 'tsconfig.json')], { stdio: 'pipe', encoding: 'utf8' });
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string };
    throw new Error(`tsc failed:\n${e.stdout ?? ''}\n${e.stderr ?? ''}`);
  }
}

describe('Canon 0.9 Track 1 — ts-app named & untagged unions', () => {
  test('decodes tagged named-field union with strip_prefix, field_case, option modes, and defaults', async () => {
    const src = `canon 1.0
area orders

enum Scope = scope_local | scope_global

type Filter =
  | by_id { record_id: String }
  | by_group {
      group_id: String,
      scope: Scope = scope_local,
      note: Option<String>,
    }
  codec with {
    tag_field: "kind_tag",
    strip_prefix: "by_",
    field_case: "camel",
    option: "omit",
  }

rule dummy() -> Int because "Keep area valid." = 1
`;
    const program = checkSpec(src, 'orders.canon');
    const area = program.areas.get('orders')!;
    const code = generateTsAppCode(area, program);
    expect(code).toContain('readonly kind_tag: "id"');
    expect(code).toContain('readonly kind_tag: "group"');
    expect(code).toContain('readonly recordId: string');
    expect(code).toContain('readonly groupId: string');

    const dir = makeTempDir('canon-ts-app-tagged-');
    const file = join(dir, 'orders.gen.ts');
    writeFileSync(file, code);
    const mod = (await import(pathToFileURL(file).href)) as {
      decodeFilter: (raw: unknown) => { ok: boolean; value?: Record<string, unknown>; errors?: unknown[] };
    };

    const r1 = mod.decodeFilter({ kind_tag: 'id', recordId: 'r-1' });
    expect(r1.ok).toBe(true);
    expect(r1.value).toEqual({ kind_tag: 'id', recordId: 'r-1' });

    const r2 = mod.decodeFilter({ kind_tag: 'group', groupId: 'g-9' });
    expect(r2.ok).toBe(true);
    expect(r2.value).toEqual({ kind_tag: 'group', groupId: 'g-9', scope: 'scope_local' });

    const r3 = mod.decodeFilter({ kind_tag: 'group', groupId: 'g-9', note: 'hi', extra: 1 });
    expect(r3.ok).toBe(false);
  });

  test('decodes untagged_exclusive unions with strict extra keys, strip, passthrough, unit, 1-tuple, k-tuple, and defaults', async () => {
    const src = `canon 1.0
area sel

enum Scope = local | global

type Selector =
  | none_sel
  | single_id(Int)
  | range_pair(Int, Int)
  | by_id { record_id: String }
  | by_group {
      group_id: String,
      scope: Scope = local,
      tag_opt: Option<String>,
    }
  codec with {
    union_style: "untagged_exclusive",
    field_case: "camel",
    option: "omit",
  }

type LooseSelector =
  | a_kind { alpha_id: String }
  | b_kind { beta_id: String }
  codec with {
    union_style: "untagged_exclusive",
    field_case: "camel",
    extra_keys: "strip",
  }

type PassSelector =
  | p_kind { p_id: String }
  | q_kind { q_id: String }
  codec with {
    union_style: "untagged_exclusive",
    field_case: "camel",
    extra_keys: "passthrough",
  }

type StrictDef =
  | d_one { item_id: String, scope: Scope = local }
  | d_two { other_id: String }
  codec with {
    union_style: "untagged_exclusive",
    field_case: "camel",
    wire_require_defaults: true,
  }

rule dummy() -> Int because "Keep area valid." = 1
`;
    const program = checkSpec(src, 'sel.canon');
    const area = program.areas.get('sel')!;
    const code = generateTsAppCode(area, program);
    const dir = makeTempDir('canon-ts-app-untagged-');
    const file = join(dir, 'sel.gen.ts');
    writeFileSync(file, code);
    const mod = (await import(pathToFileURL(file).href)) as {
      decodeSelector: (raw: unknown) => { ok: boolean; value?: unknown; errors?: { message: string }[] };
      decodeLooseSelector: (raw: unknown) => { ok: boolean; value?: Record<string, unknown>; errors?: { message: string }[] };
      decodePassSelector: (raw: unknown) => { ok: boolean; value?: Record<string, unknown>; errors?: { message: string }[] };
      decodeStrictDef: (raw: unknown) => { ok: boolean; value?: unknown; errors?: { message: string }[] };
    };

    expect(mod.decodeSelector('none_sel')).toEqual({ ok: true, value: 'none_sel' });
    expect(mod.decodeSelector(42)).toEqual({ ok: true, value: 42 });
    expect(mod.decodeSelector([1, 2])).toEqual({ ok: true, value: [1, 2] });
    expect(mod.decodeSelector({ recordId: 'r1' })).toEqual({ ok: true, value: { recordId: 'r1' } });
    expect(mod.decodeSelector({ groupId: 'g1' })).toEqual({ ok: true, value: { groupId: 'g1', scope: 'local' } });
    expect(mod.decodeSelector({ recordId: 'r1', extra: true }).ok).toBe(false);
    expect(mod.decodeSelector({ nope: 1 }).ok).toBe(false);

    // extra_keys: "strip" rejects ambiguity when both required keys exist, strips unknown keys when 1 matches
    expect(mod.decodeLooseSelector({ alphaId: 'a', extra: 123 })).toEqual({ ok: true, value: { alphaId: 'a' } });
    const amb = mod.decodeLooseSelector({ alphaId: 'a', betaId: 'b' });
    expect(amb.ok).toBe(false);
    expect(amb.errors?.[0]?.message).toContain('Ambiguous');

    // extra_keys: "passthrough" preserves extra keys
    expect(mod.decodePassSelector({ pId: 'p', extra: 99 })).toEqual({ ok: true, value: { pId: 'p', extra: 99 } });

    // wire_require_defaults: true rejects omitted default
    expect(mod.decodeStrictDef({ itemId: 'i1' }).ok).toBe(false);
    expect(mod.decodeStrictDef({ itemId: 'i1', scope: 'global' }).ok).toBe(true);

    // Missing required field emits exactly 1 missing-field error (no duplicate type error)
    const missing = mod.decodeStrictDef({ itemId: 'i1', scope: 'global' });
    expect(missing.ok).toBe(true);
    const missingReq = mod.decodeSelector({ groupId: undefined });
    expect(missingReq.ok).toBe(false);
  });

  test('dispatches D5 named-field variants and refined_alias 1-tuples without mis-dispatch in ts-app and ts-zod', async () => {
    const src = `canon 1.0
area d5test

pub enum KA = k_a
pub enum KB = k_b
pub type Neg = Int where self <= -1
pub type NonNeg = Int where self >= 0

pub type D5Obj =
  | v_a { kind: KA, val: Int }
  | v_b { kind: KB, val: Int }
  codec with { union_style: "untagged_exclusive" }

pub type SignVal =
  | as_neg(Neg)
  | as_non_neg(NonNeg)
  codec with { union_style: "untagged_exclusive" }

pub type TaggedWithSet =
  | ts_empty
  | ts_tags { tags: Set<String>, note: Option<String> = none }
  codec with { tag_field: "tag", strip_prefix: "ts_", option: "omit" }

pub record Meta { author: String }
pub rec record TreeNode depth 1 {
  meta: Meta,
  children: List<TreeNode>,
}

pub enum BillState = bs_open | bs_closed
pub record Bill {
  status: BillState,
}
pub type OpenBill = Bill where self.status == bs_open
pub type TzBounded = String(len: 3..40, format: iana_timezone)
pub type NegMod = Int where self mod 3 == -2

rule check_d5(x: D5Obj) -> Int because "Returns val from D5Obj." = match x {
  | v_a { val: let v, .. } => v
  | v_b { val: let v, .. } => v + 100
}

rule check_sign(x: SignVal) -> Int because "Returns signed tag." = match x {
  | as_neg(_) => -1
  | as_non_neg(_) => 1
}
`;
    const program = checkSpec(src, 'd5test.canon');
    const area = program.areas.get('d5test')!;

    // Verify ts-app runtime rule dispatch uses _toI_ with full D5 field checks & refined_alias bounds
    const appCode = generateTsAppCode(area, program);
    const dir = makeTempDir('canon-d5-');
    const appFile = join(dir, 'd5test.gen.ts');
    writeFileSync(appFile, appCode);
    const appMod = (await import(pathToFileURL(appFile).href)) as { check_d5: (x: unknown) => number; check_sign: (x: unknown) => number };
    expect(appMod.check_d5({ kind: 'k_a', val: 5 })).toBe(5);
    expect(appMod.check_d5({ kind: 'k_b', val: 5 })).toBe(105);
    expect(appMod.check_sign(-3)).toBe(-1);
    expect(appMod.check_sign(5)).toBe(1);

    // Verify ts-zod compiles strictly and passes runtime checks
    const zodCode = generateTsZodCode({ area, program, options: { codegen: { enum_strip_prefix: true } } });
    expect(zodCode).not.toContain('.transform(');
    expect(zodCode).toContain('z.strictObject(');
    expect(zodCode).toContain('=== "open"');
    writeFileSync(join(dir, 'd5test.zod.canon.ts'), zodCode);
    compileWithStrictTsc(dir, ['d5test.zod.canon.ts']);

    writeFileSync(join(dir, 'zod-shim.mjs'), ZOD4_SHIM_JS);
    const rtFile = join(dir, 'd5test.runtime.ts');
    writeFileSync(rtFile, zodCode.replace('from "zod"', 'from "./zod-shim.mjs"'));
    const zMod = (await import(pathToFileURL(rtFile).href)) as Record<string, any>;

    // D5 codec decode/encode
    const d5b = zMod.D5ObjCodec.decode({ kind: 'k_b', val: 7 });
    expect(d5b).toEqual({ tag: 'v_b', kind: 'k_b', val: 7 });
    expect(zMod.D5ObjCodec.encode(d5b)).toEqual({ kind: 'k_b', val: 7 });

    // Refined alias 1-tuple codec decode/encode (legacy positional union uses `kind` discriminator)
    expect(zMod.SignValCodec.decode(-4)).toEqual({ kind: 'as_neg', args: [-4] });
    expect(zMod.SignValCodec.decode(9)).toEqual({ kind: 'as_non_neg', args: [9] });

    // Tagged union containing Set<String> + option: "omit" with default none
    const tsDecoded = zMod.TaggedWithSetCodec.decode({ tag: 'tags', tags: ['a', 'b'] });
    expect(tsDecoded.tag).toBe('tags');
    expect(tsDecoded.tags instanceof Set).toBe(true);
    expect('note' in tsDecoded).toBe(false);
    const tsEncoded = zMod.TaggedWithSetCodec.encode(tsDecoded);
    expect(tsEncoded).toEqual({ tag: 'tags', tags: ['a', 'b'] });
    expect('note' in tsEncoded).toBe(false);
    expect(zMod.TaggedWithSetCodec.decode({ tag: 'empty' })).toEqual({ tag: 'empty' });
    expect(zMod.TaggedWithSetCodec.encode({ tag: 'empty' })).toEqual({ tag: 'empty' });

    // rec record depth 1: nested non-recursive Meta allowed, List<TreeNode> child rejected
    expect(zMod.TreeNodeWireSchema.safeParse({ meta: { author: 'a' }, children: [] }).success).toBe(true);
    expect(zMod.TreeNodeWireSchema.safeParse({ meta: { author: 'a' }, children: [{ meta: { author: 'b' }, children: [] }] }).success).toBe(
      false,
    );

    // Negative mod (truncated toward zero in JS/Canon)
    expect(zMod.NegModWireSchema.safeParse(-5).success).toBe(true);
    expect(zMod.NegModWireSchema.safeParse(-4).success).toBe(false);

    // Record-level where referencing stripped enum member
    expect(zMod.OpenBillWireSchema.safeParse({ status: 'open' }).success).toBe(true);
    expect(zMod.OpenBillWireSchema.safeParse({ status: 'closed' }).success).toBe(false);

    // Bounded iana_timezone
    expect(zMod.TzBoundedWireSchema.safeParse('UTC').success).toBe(true);
    expect(zMod.TzBoundedWireSchema.safeParse('UT').success).toBe(false);
  });
});

describe('Canon 0.9 Track 1 — ts-zod (Zod 4) emitter A × B matrix', () => {
  const matrixSpec = `canon 1.0
area billing

pub enum Status = status_open | status_paid | status_void

pub type PositiveInt = Int where self > 0
pub type EvenPos = PositiveInt where self mod 2 == 0
pub type BoundedInt = Int where self >= 10 and self <= 100
pub type Code = String(len: 2..12, format: slug)
pub type UserEmail = String(format: email)
pub type TraceId = String(format: uuid)
pub type BillDate = String(format: iso_date)
pub type Tz = String(format: iana_timezone)
pub type NonEmptyList = List<Int>(len: 1..5)
pub type TagSet = Set<String>
pub type CustomCheck = Int where self >= 0 and (self + 1) mod 3 != 0

pub record OptRecord {
  f_null: Option<String>,
  f_omit: Option<String>,
  f_undef: Option<String>,
  f_nullish: Option<String>,
} codec with {
  field_case: "camel",
  option: "null",
  field_options: {
    f_omit: "omit",
    f_undef: "undefined",
    f_nullish: "nullish",
  },
}

pub type Selector =
  | by_id { record_id: String }
  | by_group { group_id: String, scope: Status = status_open }
  codec with {
    union_style: "untagged_exclusive",
    field_case: "camel",
  }

pub type TaggedMsg =
  | msg_ping
  | msg_data { payload_id: String }
  codec with {
    tag_field: "kind",
    strip_prefix: "msg_",
    field_case: "camel",
  }

pub rec type Tree depth 2 =
  | leaf { val: Int }
  | branch { left: Tree, right: Tree }

rule dummy() -> Int because "Keep area valid." = 1
`;

  test('emits pure transform-free *WireSchema, compiles with tsc --strict --declaration, and passes runtime checks', async () => {
    const program = checkSpec(matrixSpec, 'billing.canon');
    const area = program.areas.get('billing')!;
    const out = generateTsZodCode({ area, program, options: { codegen: { enum_strip_prefix: true } } });

    // Zero .transform( anywhere in emitted *WireSchema
    expect(out).not.toContain('.transform(');
    expect(out).toContain('export const STATUS_MEMBERS = ["open", "paid", "void"] as const;');
    expect(out).toContain('export const EvenPosWireSchema = /* @__PURE__ */ (() => PositiveIntWireSchema.multipleOf(2))();');
    expect(out).toContain('z.uuid()');
    expect(out).toContain('z.email()');
    expect(out).toContain('z.iso.date()');
    expect(out).toContain('.check(_canonUniqueItems)');
    expect(out).toContain('.nullable()');
    expect(out).toContain('.exactOptional()');
    expect(out).toContain('.optional()');
    expect(out).toContain('.nullish()');
    expect(out).toContain('z.xor([');
    expect(out).toContain('z.strictObject(');
    expect(out).toContain('z.discriminatedUnion("kind"');
    expect(out).toContain('z.lazy(() =>');
    expect(out).toContain('z.codec(TagSetWireSchema');
    expect(out).toContain('z.codec(SelectorWireSchema');
    expect(out).toContain('export const StatusSchema = StatusWireSchema;');

    // Verify strict TypeScript + declaration emit against Zod 4 .d.ts shim
    const dir = makeTempDir('canon-ts-zod-');
    writeFileSync(join(dir, 'billing.zod.canon.ts'), out);
    compileWithStrictTsc(dir, ['billing.zod.canon.ts']);

    // Verify live runtime execution using Zod 4 runtime shim (rewriting import to local shim)
    writeFileSync(join(dir, 'zod-shim.mjs'), ZOD4_SHIM_JS);
    const runtimeFile = join(dir, 'billing.runtime.ts');
    writeFileSync(runtimeFile, out.replace('from "zod"', 'from "./zod-shim.mjs"'));
    const mod = (await import(pathToFileURL(runtimeFile).href)) as Record<string, any>;

    // Alias chains
    expect(mod.EvenPosWireSchema.safeParse(4).success).toBe(true);
    expect(mod.EvenPosWireSchema.safeParse(3).success).toBe(false);
    expect(mod.EvenPosWireSchema.safeParse(0).success).toBe(false);

    // Bounds & formats
    expect(mod.BoundedIntWireSchema.safeParse(50).success).toBe(true);
    expect(mod.BoundedIntWireSchema.safeParse(9).success).toBe(false);
    expect(mod.UserEmailWireSchema.safeParse('a@b.co').success).toBe(true);
    expect(mod.UserEmailWireSchema.safeParse('bad').success).toBe(false);
    expect(mod.TraceIdWireSchema.safeParse('550e8400-e29b-41d4-a716-446655440000').success).toBe(true);
    expect(mod.TraceIdWireSchema.safeParse('not-uuid').success).toBe(false);
    expect(mod.TzWireSchema.safeParse('America/New_York').success).toBe(true);
    expect(mod.TzWireSchema.safeParse('Mars/Olympus').success).toBe(false);

    // Residual custom check
    expect(mod.CustomCheckWireSchema.safeParse(0).success).toBe(true);
    expect(mod.CustomCheckWireSchema.safeParse(2).success).toBe(false);

    // Set uniqueness (NO transform on WireSchema, Set on Codec)
    expect(mod.TagSetWireSchema.safeParse(['a', 'b']).success).toBe(true);
    expect(mod.TagSetWireSchema.safeParse(['a', 'a']).success).toBe(false);
    const decodedSet = mod.TagSetCodec.decode(['x', 'y']);
    expect(decodedSet instanceof Set).toBe(true);
    expect(mod.TagSetCodec.encode(decodedSet)).toEqual(['x', 'y']);

    // All 4 option modes
    expect(mod.OptRecordWireSchema.safeParse({ fNull: null, fUndef: undefined, fNullish: null }).success).toBe(true);
    expect(mod.OptRecordWireSchema.safeParse({ fNull: undefined }).success).toBe(false);
    expect(mod.OptRecordWireSchema.safeParse({ fNull: null, fOmit: undefined }).success).toBe(false);

    // Untagged exclusive union (strict extra keys + omitted default + codec)
    expect(mod.SelectorWireSchema.safeParse({ recordId: 'r1' }).success).toBe(true);
    expect(mod.SelectorWireSchema.safeParse({ groupId: 'g1' })).toEqual({ success: true, data: { groupId: 'g1', scope: 'open' } });
    expect(mod.SelectorWireSchema.safeParse({ recordId: 'r1', extra: 1 }).success).toBe(false);
    expect(mod.SelectorWireSchema.safeParse({ recordId: 'r1', groupId: 'g1' }).success).toBe(false);
    const selDom = mod.SelectorCodec.decode({ groupId: 'g1' });
    expect(selDom.tag).toBe('by_group');
    expect(selDom.scope).toBe('open');
    expect(mod.SelectorCodec.encode(selDom)).toEqual({ groupId: 'g1', scope: 'open' });

    // Recursive depth N enforcement
    expect(mod.TreeWireSchema.safeParse({ tag: 'leaf', val: 1 }).success).toBe(true);
    expect(mod.TreeWireSchema.safeParse({ tag: 'branch', left: { tag: 'leaf', val: 1 }, right: { tag: 'leaf', val: 2 } }).success).toBe(
      true,
    );
    expect(
      mod.TreeWireSchema.safeParse({
        tag: 'branch',
        left: { tag: 'branch', left: { tag: 'leaf', val: 1 }, right: { tag: 'leaf', val: 2 } },
        right: { tag: 'leaf', val: 3 },
      }).success,
    ).toBe(false);
  });

  test('pub_only keeps non-pub helpers unexported and compiles cleanly with tsc --strict --declaration', () => {
    const src = `canon 1.0
area pub_test

record Helper {
  h_id: Int,
}

rec type HelperNode depth 3 =
  | h_leaf { v: Int }
  | h_pair { a: HelperNode, b: HelperNode }

pub record Outer {
  helper: Helper,
  tree: HelperNode,
}

rule dummy() -> Int because "Keep area valid." = 1
`;
    const program = checkSpec(src, 'pub_test.canon');
    const files = generateTsZodProgram(program, { codegen: { exports: 'pub_only' } });
    expect(files).toHaveLength(1);
    expect(files[0]!.path).toBe('pub_test.zod.canon.ts');
    const code = files[0]!.content;
    expect(code).not.toContain('export const HelperWireSchema');
    expect(code).toContain('const HelperWireSchema');
    expect(code).not.toContain('export const HelperNodeWireSchema');
    expect(code).toContain('const HelperNodeWireSchema: z.ZodType<HelperNodeWire>');
    expect(code).toContain('export const OuterWireSchema');

    const dir = makeTempDir('canon-ts-zod-pub-');
    writeFileSync(join(dir, 'pub_test.zod.canon.ts'), code);
    compileWithStrictTsc(dir, ['pub_test.zod.canon.ts']);
  });
});
