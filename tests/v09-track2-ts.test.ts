import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkProgram, parse, parseManifestCodegenConfig } from '../src/core/index.ts';
import { parseTomlDocument } from '../src/core/toml.ts';
import { formatDecimal } from '../src/core/eval/decimal.ts';
import { evalIrRule } from '../src/core/eval/ir-exec.ts';
import { getOrLowerArea } from '../src/core/ir/lower.ts';
import {
  generateOracleCode,
  generateTsAppCode,
  generateTsZodCode,
  tsAppEmitter,
} from '../src/targets/ts/index.ts';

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

function checkSpec(source: string, file?: string) {
  const areaMatch = /\barea\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(source);
  const resolvedFile = file ?? `${areaMatch?.[1] ?? 'spec'}.canon`;
  const parsed = parse(source, resolvedFile);
  const parseErrs = parsed.diagnostics.filter(d => d.severity === 'error');
  expect(parseErrs).toEqual([]);
  expect(parsed.ast).not.toBeNull();
  const checked = checkProgram([{ file: resolvedFile, ast: parsed.ast! }]);
  const checkErrs = checked.diagnostics.filter(d => d.severity === 'error');
  expect(checkErrs).toEqual([]);
  return checked.program;
}

async function importTsSource(dir: string, filename: string, code: string): Promise<Record<string, unknown>> {
  const fullPath = join(dir, filename);
  writeFileSync(fullPath, code, 'utf8');
  return (await import(pathToFileURL(fullPath).href)) as Record<string, unknown>;
}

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
}
export interface ZodNumber extends ZodType<number> {
  finite(): ZodNumber;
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
  number(): ZodNumber;
  bigint(): ZodBigInt;
  string(): ZodString;
  uuid(): ZodString;
  email(): ZodString;
  iso: { date(): ZodString; datetime(): ZodString };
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

const ZOD4_SHIM_JS = `
function makeSchema(run, extra = {}) {
  const s = {
    _run: run,
    safeParse(input) {
      const issues = [];
      const data = run(input, issues);
      return issues.length === 0 ? { success: true, data } : { success: false, error: { issues } };
    },
    parse(input) {
      const r = s.safeParse(input);
      if (!r.success) throw new Error(r.error.issues.map(i => i.message).join('; '));
      return r.data;
    },
    optional() { return makeSchema((v, iss) => v === undefined ? undefined : run(v, iss)); },
    exactOptional() { return makeSchema((v, iss) => v === undefined ? undefined : run(v, iss)); },
    nullable() { return makeSchema((v, iss) => v === null ? null : run(v, iss)); },
    nullish() { return makeSchema((v, iss) => v === null || v === undefined ? v : run(v, iss)); },
    default(val) { return makeSchema((v, iss) => v === undefined ? val : run(v, iss)); },
    check(fn) {
      return makeSchema((v, iss) => {
        const out = run(v, iss);
        if (iss.length === 0) fn({ value: out, issues: iss });
        return out;
      }, extra);
    },
    ...extra,
  };
  return s;
}
function numSchema(isInt) {
  let minV = null, maxV = null, finite = false;
  const api = {};
  const build = () => makeSchema((v, iss) => {
    if (typeof v !== 'number' || Number.isNaN(v)) { iss.push({ code: 'custom', message: 'Expected number' }); return v; }
    if (finite && !Number.isFinite(v)) { iss.push({ code: 'custom', message: 'Expected finite number' }); return v; }
    if (isInt && !Number.isInteger(v)) { iss.push({ code: 'custom', message: 'Expected integer' }); return v; }
    if (minV !== null && v < minV) iss.push({ code: 'custom', message: 'Too small' });
    if (maxV !== null && v > maxV) iss.push({ code: 'custom', message: 'Too big' });
    return v;
  }, api);
  api.finite = () => { finite = true; return build(); };
  api.min = (n) => { minV = n; return build(); };
  api.gt = (n) => { minV = n + 1; return build(); };
  api.max = (n) => { maxV = n; return build(); };
  api.lt = (n) => { maxV = n - 1; return build(); };
  api.multipleOf = () => build();
  return build();
}
function strSchema(rx0 = null) {
  let minL = null, maxL = null;
  const rxs = rx0 ? [rx0] : [];
  const api = {};
  const build = () => makeSchema((v, iss) => {
    if (typeof v !== 'string') { iss.push({ code: 'custom', message: 'Expected string' }); return v; }
    if (minL !== null && v.length < minL) iss.push({ code: 'custom', message: 'String too short' });
    if (maxL !== null && v.length > maxL) iss.push({ code: 'custom', message: 'String too long' });
    for (const r of rxs) if (!r.test(v)) iss.push({ code: 'custom', message: 'Pattern mismatch' });
    return v;
  }, api);
  api.min = (n) => { minL = n; return build(); };
  api.max = (n) => { maxL = n; return build(); };
  api.length = (n) => { minL = n; maxL = n; return build(); };
  api.regex = (r) => { rxs.push(r); return build(); };
  return build();
}
function objSchema(shape, strict) {
  return makeSchema((v, iss) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) { iss.push({ code: 'custom', message: 'Expected object' }); return v; }
    const out = {};
    for (const [k, s] of Object.entries(shape)) {
      const sub = [];
      out[k] = s._run(v[k], sub);
      iss.push(...sub);
    }
    if (strict) {
      for (const k of Object.keys(v)) {
        if (!Object.prototype.hasOwnProperty.call(shape, k)) iss.push({ code: 'custom', message: 'Unknown key ' + k });
      }
    }
    return out;
  });
}
export const z = {
  undefined: () => makeSchema((v, iss) => { if (v !== undefined) iss.push({ code: 'custom', message: 'Expected undefined' }); return v; }),
  boolean: () => makeSchema((v, iss) => { if (typeof v !== 'boolean') iss.push({ code: 'custom', message: 'Expected boolean' }); return v; }),
  int: () => numSchema(true),
  number: () => numSchema(false),
  bigint: () => makeSchema((v, iss) => { if (typeof v !== 'bigint') iss.push({ code: 'custom', message: 'Expected bigint' }); return v; }),
  string: () => strSchema(),
  uuid: () => strSchema(/^[0-9a-f-]{36}$/i),
  email: () => strSchema(/^[^@]+@[^@]+$/),
  iso: {
    date: () => strSchema(/^\\d{4}-\\d{2}-\\d{2}$/),
    datetime: () => strSchema(/^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?(?:Z|[+-]\\d{2}:\\d{2})$/),
  },
  unknown: () => makeSchema((v) => v),
  never: () => makeSchema((v, iss) => { iss.push({ code: 'custom', message: 'Never' }); return v; }),
  literal: (lit) => makeSchema((v, iss) => { if (v !== lit) iss.push({ code: 'custom', message: 'Expected ' + lit }); return v; }),
  enum: (vals) => makeSchema((v, iss) => { if (!vals.includes(v)) iss.push({ code: 'custom', message: 'Invalid enum' }); return v; }),
  instanceof: (cls) => makeSchema((v, iss) => { if (!(v instanceof cls)) iss.push({ code: 'custom', message: 'Wrong instance' }); return v; }),
  array: (elem) => {
    let minL = null, maxL = null;
    const api = {};
    const build = () => makeSchema((v, iss) => {
      if (!Array.isArray(v)) { iss.push({ code: 'custom', message: 'Expected array' }); return v; }
      if (minL !== null && v.length < minL) iss.push({ code: 'custom', message: 'Array too short' });
      if (maxL !== null && v.length > maxL) iss.push({ code: 'custom', message: 'Array too long' });
      return v.map(x => elem._run(x, iss));
    }, api);
    api.min = (n) => { minL = n; return build(); };
    api.max = (n) => { maxL = n; return build(); };
    api.length = (n) => { minL = n; maxL = n; return build(); };
    return build();
  },
  tuple: (elems) => makeSchema((v, iss) => {
    if (!Array.isArray(v) || v.length !== elems.length) { iss.push({ code: 'custom', message: 'Tuple length' }); return v; }
    return elems.map((s, i) => s._run(v[i], iss));
  }),
  object: (shape) => objSchema(shape, false),
  strictObject: (shape) => objSchema(shape, true),
  looseObject: (shape) => objSchema(shape, false),
  union: (opts) => makeSchema((v, iss) => {
    for (const o of opts) { const sub = []; const r = o._run(v, sub); if (sub.length === 0) return r; }
    iss.push({ code: 'custom', message: 'No union branch matched' });
    return v;
  }),
  xor: (opts) => makeSchema((v, iss) => {
    let hits = 0, last = v;
    for (const o of opts) { const sub = []; const r = o._run(v, sub); if (sub.length === 0) { hits++; last = r; } }
    if (hits !== 1) iss.push({ code: 'custom', message: 'xor failed' });
    return last;
  }),
  discriminatedUnion: (disc, opts) => makeSchema((v, iss) => {
    for (const o of opts) { const sub = []; const r = o._run(v, sub); if (sub.length === 0) return r; }
    iss.push({ code: 'custom', message: 'discriminatedUnion failed ' + disc });
    return v;
  }),
  lazy: (fn) => makeSchema((v, iss) => fn()._run(v, iss)),
  custom: () => makeSchema((v) => v),
  codec: (wire, _domain, cfg) => ({
    ...wire,
    decode: (w) => cfg.decode(wire.parse(w)),
    encode: (d) => wire.parse(cfg.encode(d)),
  }),
};
`;

const METIOR_SHIM_DTS = `
declare const opaque: unique symbol;
export type Dec = { readonly [opaque]: 'Dec' };
export type Ratio = { n: Dec; d: Dec };
export declare function isDecimal(text: unknown): text is string;
export declare function toDec(text: string): Dec;
export declare function formatDec(d: Dec, places?: number): string;
export declare function add(a: Dec, b: Dec): Dec;
export declare function sub(a: Dec, b: Dec): Dec;
export declare function mul(a: Dec, b: Dec): Dec;
export declare function neg(a: Dec): Dec;
export declare function abs(a: Dec): Dec;
export declare function cmp(a: Dec | Ratio, b: Dec | Ratio): -1 | 0 | 1;
export declare function ratio(n: Dec, d: Dec): Ratio;
export declare function round(r: Dec | Ratio, places: number, mode: 'halfAway' | 'up' | 'floor' | 'ceiling'): Dec;
`;

const METIOR_SHIM_JS = `
const SCALE = 18;
const P = 10n ** BigInt(SCALE);
function toJsShape(v) {
  const neg = v < 0n;
  const a = neg ? -v : v;
  const digits = a.toString();
  const e = a === 0n ? 0 : digits.length - SCALE - 1;
  return { s: neg ? -1 : 1, e, d: a === 0n ? [0] : [Number(digits.slice(0, 7))], __v: v };
}
function parseM(s) {
  const m = /^(-)?([0-9]+)(?:\\.([0-9]+))?$/.exec(s);
  if (!m) throw new RangeError('invalid_decimal');
  const frac = m[3] ?? '';
  if (frac.length > SCALE) throw new RangeError('invalid_decimal');
  let v = BigInt(m[2] + frac.padEnd(SCALE, '0'));
  if (m[1] === '-') {
    if (v === 0n) throw new RangeError('invalid_decimal');
    v = -v;
  }
  return v;
}
function fmtM(v, places) {
  const neg = v < 0n;
  const a = neg ? -v : v;
  const whole = a / P;
  const frac = (a % P).toString().padStart(SCALE, '0');
  const p = neg ? '-' : '';
  if (places === undefined) {
    const trimmed = frac.replace(/0+$/, '');
    return trimmed.length === 0 ? p + whole.toString() : p + whole.toString() + '.' + trimmed;
  }
  const f = frac.slice(0, places).padEnd(places, '0');
  return places === 0 ? p + whole.toString() : p + whole.toString() + '.' + f;
}
function roundScaled(num, den, mode) {
  if (num === 0n) return 0n;
  const neg = (num < 0n) !== (den < 0n);
  const an = num < 0n ? -num : num;
  const ad = den < 0n ? -den : den;
  const q = an / ad;
  const r = an % ad;
  if (r === 0n) return neg ? -q : q;
  const inc = mode === 'up' ? true : mode === 'floor' ? neg : mode === 'ceiling' ? !neg : 2n * r >= ad;
  const mag = inc ? q + 1n : q;
  return neg ? -mag : mag;
}
export const roundCalls = [];
export const isDecimal = (t) => typeof t === 'string' && /^-?(0|[1-9]\\d*)(\\.\\d+)?$/.test(t) && !/^-0(\\.0+)?$/.test(t);
export const toDec = (text) => toJsShape(parseM(text));
export const formatDec = (d, places) => fmtM(d.__v, places);
export const add = (a, b) => toJsShape(a.__v + b.__v);
export const sub = (a, b) => toJsShape(a.__v - b.__v);
export const mul = (a, b) => toJsShape((a.__v * b.__v) / P);
export const neg = (a) => toJsShape(a.__v === 0n ? 0n : -a.__v);
export const abs = (a) => toJsShape(a.__v < 0n ? -a.__v : a.__v);
export const cmp = (a, b) => { const av = a.__v ?? a.n.__v; const bv = b.__v ?? b.n.__v; return av < bv ? -1 : av > bv ? 1 : 0; };
export const ratio = (n, d) => { if (d.__v === 0n) throw new RangeError('zero_denominator'); return { n, d }; };
export const round = (r, places, mode) => {
  roundCalls.push(mode);
  const factor = 10n ** BigInt(places);
  const num = r.n !== undefined ? r.n.__v * factor : r.__v * factor;
  const den = r.n !== undefined ? r.d.__v : P;
  const q = roundScaled(num, den, mode);
  return toJsShape(q * (P / factor));
};
`;

function writeMetiorStubPkg(dir: string): void {
  const pkgDir = join(dir, 'node_modules', '@laros', 'metior', 'decimal');
  execFileSync('mkdir', ['-p', pkgDir]);
  writeFileSync(join(dir, 'node_modules', '@laros', 'metior', 'package.json'), JSON.stringify({
    name: '@laros/metior',
    type: 'module',
    exports: {
      './decimal': {
        types: './decimal/index.d.ts',
        import: './decimal/index.js',
      },
    },
  }));
  writeFileSync(join(pkgDir, 'index.d.ts'), METIOR_SHIM_DTS, 'utf8');
  writeFileSync(join(pkgDir, 'index.js'), METIOR_SHIM_JS, 'utf8');
}

function writeZodStubPkg(dir: string): void {
  const pkgDir = join(dir, 'node_modules', 'zod');
  execFileSync('mkdir', ['-p', pkgDir]);
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'zod', type: 'module', types: './index.d.ts', main: './index.js' }));
  writeFileSync(join(pkgDir, 'index.d.ts'), ZOD4_SHIM_DTS, 'utf8');
  writeFileSync(join(pkgDir, 'index.js'), ZOD4_SHIM_JS, 'utf8');
}

describe('Canon v0.9 Track 2 — TypeScript Targets', () => {
  test('config parsing validates decimal_runtime = "builtin" | "metior"', () => {
    const okCfg = parseManifestCodegenConfig(
      parseTomlDocument('[ts]\nfeatures = ["app", "zod"]\ndecimal_runtime = "metior"\n'),
    );
    expect(okCfg.ts?.decimal_runtime).toBe('metior');

    const builtinCfg = parseManifestCodegenConfig(
      parseTomlDocument('[ts]\nfeatures = ["zod"]\ndecimal_runtime = "builtin"\n'),
    );
    expect(builtinCfg.ts?.decimal_runtime).toBe('builtin');

    expect(() =>
      parseManifestCodegenConfig(parseTomlDocument('[ts]\nfeatures = ["app"]\ndecimal_runtime = "float64"\n')),
    ).toThrow(/decimal_runtime/);
    expect(() =>
      parseManifestCodegenConfig(parseTomlDocument('[ts]\nfeatures = ["zod"]\ndecimal_runtime = "decimaljs"\n')),
    ).toThrow(/decimal_runtime/);
  });

  test('ghost erasure strips ghost fields, state vars, rules, blocks, assignments, and creates from ts-app & ts-zod while keeping them in oracle', () => {
    const src = `
canon 0.9
area ghost_demo

entity Item {
  var qty: Int = 0
  ghost var shadow_audit: Int = 0
}

state {
  var total: Int = 0
  ghost var debug_trace: Int = 0
}

ghost rule secret_ghost_check() -> Int
  because "only for verification"
  = 42

pub rule public_double(x: Int) -> Int
  because "public rule"
  = x * 2

pub action record_item(q: Int) -> Item
  because "creates an item with a ghost field"
{
  let it = create Item { qty: q, shadow_audit: 99 }
  state.total := state.total + q
  ghost {
    state.debug_trace := state.debug_trace + 1
    it.shadow_audit := 100
  }
  return it
}
`;
    const program = checkSpec(src);
    const area = program.areas.get('ghost_demo')!;

    // Oracle keeps ghost state for verification
    const oracleCode = generateOracleCode(area, program);
    expect(oracleCode).toContain('shadow_audit');
    expect(oracleCode).toContain('debug_trace');
    expect(oracleCode).toContain('secret_ghost_check');

    // Inline ts-app erases ALL ghost artifacts
    const appCode = generateTsAppCode(area, program);
    expect(appCode).not.toContain('shadow_audit');
    expect(appCode).not.toContain('debug_trace');
    expect(appCode).not.toContain('secret_ghost_check');
    expect(appCode).toContain('public_double');

    // Modular ts-app erases ALL ghost artifacts
    const modFiles = tsAppEmitter.emitProgram!(program, { codegen: { runtime: 'shared', runtime_roots: [], areas: {}, imports: {} } });
    for (const f of modFiles) {
      expect(f.content).not.toContain('shadow_audit');
      expect(f.content).not.toContain('debug_trace');
      expect(f.content).not.toContain('secret_ghost_check');
    }

    // ts-zod erases ALL ghost artifacts
    const zodCode = generateTsZodCode({ area, program });
    expect(zodCode).not.toContain('shadow_audit');
    expect(zodCode).not.toContain('debug_trace');
    expect(zodCode).not.toContain('secret_ghost_check');
  });

  test('all 15 list_* combinators, asc/desc tuples, astral cmpCodePoint, and to_list(Set) match Core evaluator', async () => {
    const src = `
canon 0.9
area lists

record Row {
  tag: String
  score: Int
}

rule test_map(xs: List<Int>) -> List<Int> because "map" = xs |> list_map(fn(x) => x * 2)
rule test_filter(xs: List<Int>) -> List<Int> because "filter" = xs |> list_filter(fn(x) => x > 1)
rule test_flat_map(xs: List<Int>) -> List<Int> because "flat_map" = xs |> list_flat_map(fn(x) => [x, x + 10])
rule test_fold(xs: List<Int>) -> Int because "fold" = xs |> list_fold(0, fn(acc, x) => acc + x)
rule test_any(xs: List<Int>) -> Bool because "any" = xs |> list_any(fn(x) => x == 3)
rule test_all(xs: List<Int>) -> Bool because "all" = xs |> list_all(fn(x) => x > 0)
rule test_count(xs: List<Int>) -> Int because "count" = xs |> list_count(fn(x) => x >= 2)
rule test_find(xs: List<Int>) -> Option<Int> because "find" = xs |> list_find(fn(x) => x > 2)
rule test_partition(xs: List<Int>) -> (List<Int>, List<Int>) because "partition" = xs |> list_partition(fn(x) => x >= 2)
rule test_dedup(xs: List<Int>) -> List<Int> because "dedup" = xs |> list_dedup_by(fn(x) => x mod 2)
rule test_group(xs: List<Int>) -> Map<Int, List<Int>> because "group" = xs |> list_group_by(fn(x) => x mod 2)
rule test_take(xs: List<Int>) -> List<Int> because "take" = xs |> list_take(2)
rule test_sort_rows(rs: List<Row>) -> List<Row> because "multi-key sort" = rs |> list_sort_by(fn(r) => (desc(r.score), asc(r.tag)))
rule test_sort_astral(ss: List<String>) -> List<String> because "code-point sort" = ss |> list_sort_by(fn(s) => s)
rule test_min_by(rs: List<Row>) -> Option<Row> because "min_by" = rs |> list_min_by(fn(r) => r.score)
rule test_max_by(rs: List<Row>) -> Option<Row> because "max_by" = rs |> list_max_by(fn(r) => r.score)
rule test_to_list(s: Set<String>) -> List<String> because "canonical Ord" = to_list(s)
`;
    const program = checkSpec(src);
    const area = program.areas.get('lists')!;
    const dir = makeTempDir('canon-v09-lists-');
    const appCode = generateTsAppCode(area, program, { field_case: 'preserve', option: 'null', int: 'bigint' });
    const mod = await importTsSource(dir, 'lists.gen.ts', appCode);

    expect((mod.test_map as Function)([1n, 2n, 3n])).toEqual([2n, 4n, 6n]);
    expect((mod.test_filter as Function)([1n, 2n, 3n])).toEqual([2n, 3n]);
    expect((mod.test_flat_map as Function)([1n, 2n])).toEqual([1n, 11n, 2n, 12n]);
    expect((mod.test_fold as Function)([1n, 2n, 3n])).toBe(6n);
    expect((mod.test_any as Function)([1n, 2n, 3n])).toBe(true);
    expect((mod.test_all as Function)([1n, 2n, 3n])).toBe(true);
    expect((mod.test_count as Function)([1n, 2n, 3n])).toBe(2n);
    expect((mod.test_find as Function)([1n, 2n, 3n])).toBe(3n);
    expect((mod.test_partition as Function)([1n, 2n, 3n])).toEqual([[2n, 3n], [1n]]);
    expect((mod.test_dedup as Function)([1n, 3n, 2n, 4n])).toEqual([1n, 2n]);
    expect((mod.test_group as Function)([1n, 2n, 3n, 4n])).toEqual([[0n, [2n, 4n]], [1n, [1n, 3n]]]);
    expect((mod.test_take as Function)([1n, 2n, 3n])).toEqual([1n, 2n]);

    const rows = [
      { tag: 'b', score: 10n },
      { tag: 'a', score: 20n },
      { tag: 'a', score: 10n },
    ];
    expect((mod.test_sort_rows as Function)(rows)).toEqual([
      { tag: 'a', score: 20n },
      { tag: 'a', score: 10n },
      { tag: 'b', score: 10n },
    ]);
    // U+FF00 < U+1F600 (😀) in Unicode scalar code-point order!
    expect((mod.test_sort_astral as Function)(['😀', '\uff00', 'a'])).toEqual(['a', '\uff00', '😀']);
    expect((mod.test_min_by as Function)(rows)).toEqual({ tag: 'b', score: 10n });
    expect((mod.test_max_by as Function)(rows)).toEqual({ tag: 'a', score: 20n });
    expect((mod.test_to_list as Function)(['😀', 'b', '\uff00', 'a'])).toEqual(['a', 'b', '\uff00', '😀']);
  });

  test('Decimal(P, S) arithmetic, all 6 rounding modes, Interval<T> Allen helpers, record where, and span_ranking match Core', async () => {
    const src = `
canon 0.9
area span_ranking

type Score = Decimal(10, 2)

record Window {
  label: String
  span: Interval<Int>
  weight: Score
} where self.span.start <= self.span.end and self.weight >= 0.00

rule round_all(x: Decimal(10, 3)) -> (Score, Score, Score, Score, Score, Score)
  because "verify all 6 rounding modes"
  = (
    round_decimal(x, 2, half_even),
    round_decimal(x, 2, half_up),
    round_decimal(x, 2, half_down),
    round_decimal(x, 2, floor),
    round_decimal(x, 2, ceil),
    round_decimal(x, 2, trunc)
  )

rule div_check(a: Score, b: Score) -> Score
  because "exact division"
  = div_decimal(a, b, 2, half_even)

rule fit_check(x: Decimal(10, 3)) -> Result<Score, String>
  because "fit decimal precision and scale"
  = fit_decimal(x, 10, 2)

rule dec_arith(a: Score, b: Score) -> Score
  because "neg + sub + add + mul + abs"
  = abs_decimal(a - b) + (-(-a))

rule interval_props(a: Interval<Int>, b: Interval<Int>) -> (Bool, Bool, Bool, Bool, Option<Interval<Int>>, Int)
  because "exact Allen helpers"
  = (
    interval_is_empty(a),
    interval_overlaps(a, b),
    interval_contains(a, b),
    interval_adjacent(a, b),
    interval_intersect(a, b),
    interval_span(a)
  )

rule rank_windows(ws: List<Window>) -> List<Window>
  because "end-to-end pipe + combinators + decimal + interval"
  = ws
    |> list_filter(fn(w) => not interval_is_empty(w.span))
    |> list_sort_by(fn(w) => (desc(w.weight), asc(interval_span(w.span)), asc(w.label)))
    |> list_take(2)
`;
    const program = checkSpec(src);
    const area = program.areas.get('span_ranking')!;
    const irArea = getOrLowerArea(area, program);
    const dir = makeTempDir('canon-v09-span-');
    const appCode = generateTsAppCode(area, program, { field_case: 'preserve', option: 'null', int: 'bigint' });
    const mod = await importTsSource(dir, 'span.gen.ts', appCode);

    // Core vs TS parity on all 6 rounding modes for 1.005, 1.015, -1.005
    for (const raw of ['1.005', '1.015', '-1.005', '-1.015']) {
      const m = BigInt(raw.replace('.', ''));
      const coreRes = evalIrRule(
        irArea.rulesByName.get('round_all')!,
        [{ kind: 'decimal', mantissa: m, scale: 3 }],
        irArea,
        area,
        program,
        0,
      );
      expect(coreRes.kind).toBe('tuple');
      const expected = coreRes.kind === 'tuple'
        ? coreRes.elements.map(e => (e.kind === 'decimal' ? formatDecimal(e) : ''))
        : [];
      const tsRes = (mod.round_all as Function)(raw);
      expect(tsRes).toEqual(expected);
    }

    expect((mod.div_check as Function)('1.00', '3.00')).toBe('0.33');
    expect((mod.fit_check as Function)('1.500')).toEqual({ ok: true, value: '1.50' });
    expect(((mod.fit_check as Function)('1.501') as { ok: boolean }).ok).toBe(false);
    expect((mod.dec_arith as Function)('2.00', '5.00')).toBe('5.00');

    // Empty intervals never overlap!
    const emptyIv = { start: 5n, end: 5n };
    const spanA = { start: 0n, end: 10n };
    const spanB = { start: 10n, end: 20n };
    expect((mod.interval_props as Function)(emptyIv, spanA)).toEqual([true, false, false, false, null, 0n]);
    expect((mod.interval_props as Function)(spanA, spanB)).toEqual([false, false, false, true, null, 10n]);
    expect((mod.interval_props as Function)(spanA, { start: 2n, end: 8n })).toEqual([
      false,
      true,
      true,
      false,
      { start: 2n, end: 8n },
      8n,
    ].map((v, i) => (i === 5 ? 10n : v)));

    // Record-level where rejected by decodeWindow
    expect(((mod.decodeWindow as Function)({ label: 'bad', span: { start: 0n, end: 5n }, weight: '-1.00' }) as { ok: boolean }).ok).toBe(false);
    expect(((mod.decodeWindow as Function)({ label: 'ok', span: { start: 0n, end: 5n }, weight: '2.50' }) as { ok: boolean }).ok).toBe(true);

    // End-to-end span_ranking pipe
    const ranked = (mod.rank_windows as Function)([
      { label: 'empty', span: { start: 1n, end: 1n }, weight: '99.00' },
      { label: 'b', span: { start: 0n, end: 10n }, weight: '5.00' },
      { label: 'a', span: { start: 0n, end: 4n }, weight: '5.00' },
      { label: 'c', span: { start: 0n, end: 2n }, weight: '10.00' },
    ]) as Array<{ label: string }>;
    expect(ranked.map(w => w.label)).toEqual(['c', 'a']);
  });

  test('decimal_runtime = "metior" compiles under tsc --strict --declaration and executes with Metior shim', async () => {
    const src = `
canon 0.9
area metior_demo

type Money = Decimal(12, 2)

pub rule calc(a: Money, b: Money) -> (Money, Money, Money, Money)
  because "exercise Metior native and bridged rounding"
  = (
    a + b,
    round_decimal(mul_val, 2, half_up),
    round_decimal(mul_val, 2, half_even),
    div_decimal(a, b, 2, floor)
  )
  where { mul_val: Decimal(24, 4) }
`.replace('  where { mul_val: Decimal(24, 4) }', '');

    const cleanSrc = `
canon 0.9
area metior_demo

type Money = Decimal(12, 2)

pub rule calc(a: Money, b: Money) -> (Money, Money, Money, Money, Money)
  because "exercise Metior native and bridged rounding"
  = (
    a + b,
    round_decimal(a * b, 2, half_up),
    round_decimal(a * b, 2, half_even),
    round_decimal(a * b, 2, trunc),
    div_decimal(a, b, 2, floor)
  )
`;
    void src;
    const program = checkSpec(cleanSrc);
    const area = program.areas.get('metior_demo')!;
    const dir = makeTempDir('canon-v09-metior-');
    writeMetiorStubPkg(dir);
    writeZodStubPkg(dir);

    const appCode = generateTsAppCode(area, program, undefined, 'snake', {
      runtime_roots: [],
      areas: {},
      imports: {},
      decimal_runtime: 'metior',
    });
    expect(appCode).toContain("import type { Dec } from '@laros/metior/decimal';");
    expect(appCode).toContain("from '@laros/metior/decimal';");

    const zodCode = generateTsZodCode({
      area,
      program,
      options: { codegen: { decimal_runtime: 'metior' } },
    });
    expect(zodCode).toContain('import type { Dec } from "@laros/metior/decimal";');
    expect(zodCode).toContain('import { toDec, formatDec } from "@laros/metior/decimal";');
    expect(zodCode).not.toContain('.transform(');

    writeFileSync(join(dir, 'app.ts'), appCode, 'utf8');
    writeFileSync(join(dir, 'schema.ts'), zodCode, 'utf8');
    writeFileSync(
      join(dir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          declaration: true,
          noEmit: true,
          skipLibCheck: true,
        },
        include: ['app.ts', 'schema.ts'],
      }),
      'utf8',
    );
    execFileSync('bunx', ['tsc', '-p', join(dir, 'tsconfig.json')], { stdio: 'pipe' });

    const appMod = (await import(pathToFileURL(join(dir, 'app.ts')).href)) as Record<string, unknown>;
    const res = (appMod.calc as Function)('1.05', '1.00');
    expect(res).toEqual(['2.05', '1.05', '1.05', '1.05', '1.05']);

    const metiorMod = (await import(pathToFileURL(join(dir, 'node_modules/@laros/metior/decimal/index.js')).href)) as {
      roundCalls: string[];
    };
    expect(metiorMod.roundCalls).toContain('halfAway');
    expect(metiorMod.roundCalls).toContain('floor');

    const zodMod = (await import(pathToFileURL(join(dir, 'schema.ts')).href)) as {
      MoneyWireSchema: { safeParse: (v: unknown) => { success: boolean } };
      MoneyCodec: { decode: (v: string) => { __v: bigint }; encode: (d: { __v: bigint }) => string };
    };
    expect(zodMod.MoneyWireSchema.safeParse('12.34').success).toBe(true);
    expect(zodMod.MoneyWireSchema.safeParse('1e2').success).toBe(false);
    expect(zodMod.MoneyWireSchema.safeParse('+12.34').success).toBe(false);
    expect(zodMod.MoneyWireSchema.safeParse('NaN').success).toBe(false);
    expect(zodMod.MoneyWireSchema.safeParse('12.345').success).toBe(false);
    const dec = zodMod.MoneyCodec.decode('-0.00');
    expect(zodMod.MoneyCodec.encode(dec)).toBe('0.00');
  });

  test('ts-zod handles decimal string/number, Interval, record where, temporal modes, and stays transform-free', async () => {
    const src = `
canon 0.9
area wire_v09

type Price = Decimal(8, 2)
type Span = Interval<Price>
record Quote {
  price: Price
  span: Span
  at: Timestamp
  ttl: Duration
} where self.price >= 0.00
`;
    const program = checkSpec(src);
    const area = program.areas.get('wire_v09')!;
    const dir = makeTempDir('canon-v09-zod-');
    writeZodStubPkg(dir);

    // String decimal + iso_string temporal
    const strCode = generateTsZodCode({
      area,
      program,
      options: { codec: { decimal: 'string', temporal: 'iso_string' } },
    });
    expect(strCode).not.toContain('.transform(');
    const strMod = await importTsSource(dir, 'str.ts', strCode);
    const priceWire = strMod.PriceWireSchema as { safeParse: (v: unknown) => { success: boolean } };
    expect(priceWire.safeParse('123.45').success).toBe(true);
    expect(priceWire.safeParse('1234567.89').success).toBe(false); // 9 digits > P=8
    expect(priceWire.safeParse('123.4').success).toBe(false); // scale 1 != 2
    expect(priceWire.safeParse('1e2').success).toBe(false);
    expect(priceWire.safeParse('+1.00').success).toBe(false);
    expect(priceWire.safeParse('NaN').success).toBe(false);

    const spanWire = strMod.SpanWireSchema as { safeParse: (v: unknown) => { success: boolean } };
    expect(spanWire.safeParse({ start: '1.00', end: '2.50' }).success).toBe(true);
    expect(spanWire.safeParse({ start: '5.00', end: '2.00' }).success).toBe(false);

    const quoteWire = strMod.QuoteWireSchema as { safeParse: (v: unknown) => { success: boolean } };
    expect(
      quoteWire.safeParse({
        price: '10.00',
        span: { start: '1.00', end: '2.00' },
        at: '2026-01-01T00:00:00Z',
        ttl: 'PT30S',
      }).success,
    ).toBe(true);
    expect(
      quoteWire.safeParse({
        price: '-1.00',
        span: { start: '1.00', end: '2.00' },
        at: '2026-01-01T00:00:00Z',
        ttl: 'PT30S',
      }).success,
    ).toBe(false);

    // Number decimal + epoch_ms temporal
    const numCode = generateTsZodCode({
      area,
      program,
      options: { codec: { decimal: 'number', temporal: 'epoch_ms' } },
    });
    expect(numCode).not.toContain('.transform(');
    const numMod = await importTsSource(dir, 'num.ts', numCode);
    const priceNumWire = numMod.PriceWireSchema as { safeParse: (v: unknown) => { success: boolean } };
    expect(priceNumWire.safeParse(12.34).success).toBe(true);
    expect(priceNumWire.safeParse(Number.POSITIVE_INFINITY).success).toBe(false);
    expect(priceNumWire.safeParse(12.345).success).toBe(false);

    // temporal_api mode keeps *WireSchema transform-free and emits Temporal.Instant/Duration codecs
    const tempCode = generateTsZodCode({
      area,
      program,
      options: { codec: { decimal: 'string', temporal: 'temporal_api' } },
    });
    expect(tempCode).not.toContain('.transform(');
    expect(tempCode).toContain('Temporal.Instant.from');
    expect(tempCode).toContain('Temporal.Duration.from');
  });

  test('oracle emits boundary-biased fast-check arbitraries for Decimal(P, S) and Interval<T>', () => {
    const src = `
canon 0.9
area arb_v09

type Price = Decimal(6, 2)
type BoundedPrice = Decimal(12, 2) where self >= 0.00 and self <= 100.00
type Window = Interval<Int>
`;
    const program = checkSpec(src);
    const area = program.areas.get('arb_v09')!;
    const oracleCode = generateOracleCode(area, program);
    expect(oracleCode).toContain('fc.bigInt({ min: -999999n, max: 999999n })');
    expect(oracleCode).toContain('fc.bigInt({ min: 0n, max: 10000n })');
    expect(oracleCode).toContain('makeCanonDecimal(m, 2)');
    expect(oracleCode).toContain('intervalOf(a, a,');
    expect(oracleCode).toContain('intervalOf(a, b,');
  });

  test('review regressions: interval decode checks, decimal number sci-notation, non-alpha enums, negative decimal where, metior canonCompare', async () => {
    const src = `
canon 0.9
area rev_ts

enum Tier = z_first | a_second

type Money = Decimal(10, 2)
type Tiny = Decimal(10, 7)
type IntIv = Interval<Int>
type DecIv = Interval<Money>
type TierIv = Interval<Tier>
type TsIv = Interval<Timestamp>
type SignedMoney = Decimal(10, 2) where self >= -1.00
type SumCheck = Decimal(10, 2) where self + 1.00 >= 0.00

pub rule id_money(m: Money) -> Money because "number decimal round-trip" = m
pub rule id_tiny(t: Tiny) -> Tiny because "sci notation round-trip" = t
`;
    const program = checkSpec(src);
    const area = program.areas.get('rev_ts')!;
    const dir = makeTempDir('canon-v09-rev-ts-');
    writeZodStubPkg(dir);
    writeMetiorStubPkg(dir);

    // ts-app: default string decimal + Interval validation without record where
    const appStr = generateTsAppCode(area, program, { field_case: 'preserve', option: 'null', int: 'bigint' });
    const appStrMod = await importTsSource(dir, 'rev_app_str.ts', appStr);
    expect(((appStrMod.decodeIntIv as Function)({ start: 10n, end: 2n }) as { ok: boolean }).ok).toBe(false);
    expect(((appStrMod.decodeIntIv as Function)({ start: 2n, end: 5n, extra: 1 }) as { ok: boolean }).ok).toBe(false);
    expect(((appStrMod.decodeDecIv as Function)({ start: '9.00', end: '10.00' }) as { ok: boolean }).ok).toBe(true);
    expect(((appStrMod.decodeDecIv as Function)({ start: '10.00', end: '9.00' }) as { ok: boolean }).ok).toBe(false);
    expect(((appStrMod.decodeTierIv as Function)({ start: 'z_first', end: 'a_second' }) as { ok: boolean }).ok).toBe(true);
    expect(((appStrMod.decodeTierIv as Function)({ start: 'a_second', end: 'z_first' }) as { ok: boolean }).ok).toBe(false);

    // ts-app: decimal: "number" accepts 1.5, 10, and 1e-7
    const appNum = generateTsAppCode(area, program, { field_case: 'preserve', option: 'null', int: 'bigint', decimal: 'number' });
    const appNumMod = await importTsSource(dir, 'rev_app_num.ts', appNum);
    expect((appNumMod.id_money as Function)(1.5)).toBe(1.5);
    expect((appNumMod.id_money as Function)(10)).toBe(10);
    expect((appNumMod.id_tiny as Function)(0.0000001)).toBe(0.0000001);

    // ts-zod: non-alphabetical Interval<Tier>, Interval<Timestamp> under iso_string, negative decimal where, omitted decimal + where, sci notation
    const zodCode = generateTsZodCode({
      area,
      program,
      options: { codec: { decimal: 'string', temporal: 'iso_string' } },
    });
    expect(zodCode).not.toContain('.transform(');
    expect(zodCode).toContain('omitted');
    const zodNumCode = generateTsZodCode({
      area,
      program,
      options: { codec: { decimal: 'number', temporal: 'iso_string' } },
    });
    writeFileSync(join(dir, 'rev_zod_str.ts'), zodCode, 'utf8');
    writeFileSync(join(dir, 'rev_zod_num.ts'), zodNumCode, 'utf8');
    writeFileSync(
      join(dir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          declaration: true,
          noEmit: true,
          skipLibCheck: true,
        },
        include: ['rev_zod_str.ts', 'rev_zod_num.ts'],
      }),
      'utf8',
    );
    execFileSync('bunx', ['tsc', '-p', join(dir, 'tsconfig.json')], { stdio: 'pipe' });

    const zodStrMod = (await import(pathToFileURL(join(dir, 'rev_zod_str.ts')).href)) as {
      TierIvWireSchema: { safeParse: (v: unknown) => { success: boolean } };
      SignedMoneyWireSchema: { safeParse: (v: unknown) => { success: boolean } };
      TsIvWireSchema: { safeParse: (v: unknown) => { success: boolean } };
    };
    expect(zodStrMod.TierIvWireSchema.safeParse({ start: 'z_first', end: 'a_second' }).success).toBe(true);
    expect(zodStrMod.TierIvWireSchema.safeParse({ start: 'a_second', end: 'z_first' }).success).toBe(false);
    expect(zodStrMod.SignedMoneyWireSchema.safeParse('-1.00').success).toBe(true);
    expect(zodStrMod.SignedMoneyWireSchema.safeParse('-1.01').success).toBe(false);
    expect(zodStrMod.TsIvWireSchema.safeParse({ start: '2026-01-01T00:00:00Z', end: '2026-01-02T00:00:00Z' }).success).toBe(true);
    expect(zodStrMod.TsIvWireSchema.safeParse({ start: '2026-01-02T00:00:00Z', end: '2026-01-01T00:00:00Z' }).success).toBe(false);

    const zodNumMod = (await import(pathToFileURL(join(dir, 'rev_zod_num.ts')).href)) as {
      TinyWireSchema: { safeParse: (v: unknown) => { success: boolean } };
    };
    expect(zodNumMod.TinyWireSchema.safeParse(0.0000001).success).toBe(true);

    // metior mode: canonCompare / canonEq compare real { s, e, d } Dec values numerically
    const appMetior = generateTsAppCode(area, program, undefined, 'snake', {
      runtime_roots: [],
      areas: {},
      imports: {},
      decimal_runtime: 'metior',
    });
    const appMetiorMod = await importTsSource(dir, 'rev_metior.ts', appMetior);
    const metior = (await import(pathToFileURL(join(dir, 'node_modules/@laros/metior/decimal/index.js')).href)) as {
      toDec: (s: string) => unknown;
    };
    expect((appMetiorMod.canonCompare as Function)(metior.toDec('2'), metior.toDec('-9'))).toBe(1);
    expect((appMetiorMod.canonEq as Function)(metior.toDec('1.5'), metior.toDec('1.50'))).toBe(true);
    expect(appMetior).not.toContain('as unknown as');

    // ts-app: temporal: "iso_string" duration parse/format round-trip (no BigInt(0) stub!)
    const durSrc = `canon 0.9\narea dur_rt\npub rule id_dur(d: Duration) -> Duration because "iso dur" = d\n`;
    const durProg = checkSpec(durSrc);
    const durApp = generateTsAppCode(durProg.areas.get('dur_rt')!, durProg, { field_case: 'preserve', option: 'null', int: 'bigint', temporal: 'iso_string' });
    const durMod = await importTsSource(dir, 'dur_rt.ts', durApp);
    expect((durMod.id_dur as Function)('PT1H2M3.5S')).toBe('PT3723.5S');
    expect((durMod.id_dur as Function)('-PT5S')).toBe('-PT5S');
    expect(() => (durMod.id_dur as Function)('P')).toThrow(/Invalid ISO duration/);
  });
});
