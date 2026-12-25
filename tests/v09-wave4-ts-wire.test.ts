import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkProgram, parse } from '../src/core/index.ts';
import type { CanonValue } from '../src/core/eval/values.ts';
import { makeCanonMap } from '../src/core/eval/values.ts';
import { canonValueToWire, wireToCanonValue } from '../src/targets/ts/codec-marshal.ts';
import { compileTsFamily, generateTsAppCode, generateTsZodCode } from '../src/targets/ts/index.ts';

const TMP_DIRS: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  symlinkSync(join(process.cwd(), 'node_modules'), join(dir, 'node_modules'));
  TMP_DIRS.push(dir);
  return dir;
}

afterAll(() => {
  for (const d of TMP_DIRS) {
    rmSync(d, { recursive: true, force: true });
  }
});

function checkSpec(source: string, file?: string) {
  const full = source.trimStart().startsWith('canon ') ? source : `canon 0.9\n${source}`;
  const m = /\barea\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(full);
  const resolvedFile = file ?? (m !== null ? `${m[1]}.canon` : 'spec.canon');
  const parsed = parse(full, resolvedFile);
  const parseErrs = parsed.diagnostics.filter(d => d.severity === 'error');
  expect(parseErrs).toEqual([]);
  expect(parsed.ast).not.toBeNull();
  const checked = checkProgram([{ file: resolvedFile, ast: parsed.ast! }]);
  const checkErrs = checked.diagnostics.filter(d => d.severity === 'error');
  expect(checkErrs).toEqual([]);
  return checked.program;
}

function runTscStrictDeclaration(dir: string, files: readonly string[]): void {
  const tsconfig = {
    compilerOptions: {
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'bundler',
      strict: true,
      declaration: true,
      noEmit: true,
      skipLibCheck: true,
      types: [],
    },
    files,
  };
  writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify(tsconfig, null, 2));
  execFileSync(join(process.cwd(), 'node_modules/.bin/tsc'), ['-p', join(dir, 'tsconfig.json')], { encoding: 'utf8', stdio: 'pipe' });
}

async function importGenerated(dir: string, name: string, code: string) {
  const filePath = join(dir, name);
  writeFileSync(filePath, code, 'utf8');
  return import(pathToFileURL(filePath).href);
}

describe('Wave 4 TS wire & Zod fixes', () => {
  test('1. ts/family.ts threads wirePlans and runtime decimalFromInt enforces maxPrecision', async () => {
    const spec = `canon 0.9
area dec_family

pub type Price = Decimal(21, 2)
pub rule from_i(n: Int) -> Price because "from int" = decimal_from_int(n, 2)
`;
    const program = checkSpec(spec);
    const files = compileTsFamily(program, { features: ['app', 'zod'] });
    expect(files.length).toBeGreaterThanOrEqual(2);

    const appCode = generateTsAppCode(program.areas.get('dec_family')!, program);
    const dir = makeTempDir('w4-dec-');
    const mod = await importGenerated(dir, 'dec_family.canon.ts', appCode);
    expect(mod.decimalFromInt(99n, 2, 4)).toEqual({ kind: 'decimal', mantissa: 9900n, scale: 2 });
    expect(() => mod.decimalFromInt(100n, 2, 4)).toThrow(/exceeds precision 4/);
  });

  test('2. W-P0-1: numeric enum where in TS zod rejects invalid values and passes tsc --strict', async () => {
    const spec = `canon 0.9
area num_enum_where

pub enum Bucket: Int = small = 1 | large = 256
pub record BigOrder {
  bucket: Bucket,
  qty: Int,
} where self.bucket == large implies self.qty >= 10
`;
    const program = checkSpec(spec);
    const area = program.areas.get('num_enum_where')!;
    const zodCode = generateTsZodCode({ area, program });
    expect(zodCode).toContain('=== 256');
    expect(zodCode).not.toContain('=== "large"');

    const dir = makeTempDir('w4-num-enum-');
    const mod = await importGenerated(dir, 'num_enum_where.zod.canon.ts', zodCode);
    expect(mod.BigOrderWireSchema.safeParse({ bucket: 256, qty: 0 }).success).toBe(false);
    expect(mod.BigOrderWireSchema.safeParse({ bucket: 256, qty: 10 }).success).toBe(true);
    expect(mod.BigOrderWireSchema.safeParse({ bucket: 1, qty: 0 }).success).toBe(true);

    runTscStrictDeclaration(dir, ['num_enum_where.zod.canon.ts']);
  });

  test('3. P1 #5: TS app untagged union with temporal: "temporal_api" recognizes post-decode Temporal objects and ISO strings', () => {
    const spec = `canon 0.9
area temp_union
  codec with { union_style: "untagged_exclusive", temporal: "temporal_api" }

pub type TsOrInt =
  | instant(Timestamp)
  | num(Int)
pub type DurOrInt =
  | span(Duration)
  | count(Int)
pub rule is_instant(x: TsOrInt) -> Bool because "check" = match x { | instant(_) => true | num(_) => false }
pub rule is_span(x: DurOrInt) -> Bool because "check" = match x { | span(_) => true | count(_) => false }
`;
    const program = checkSpec(spec);
    const area = program.areas.get('temp_union')!;
    const appCode = generateTsAppCode(area, program);
    expect(appCode).toContain("'epochNanoseconds' in _v");
    expect(appCode).toContain("'blank' in _v");
    expect(appCode).toContain("typeof _v === 'string'");
  });

  test('4. P1 #6 & #7: Map lenBounds and Set/nested Timestamp keys in TS app & zod', async () => {
    const spec = `canon 0.9
area map_keys
  codec with { temporal: "iso_string" }

pub type BoundedMap = Map<String, Int>(len: 1..2)
pub type SetKeyMap = Map<Set<String>, Int>
pub record TsKey { ts: Timestamp }
pub type TsKeyMap = Map<TsKey, Int>
`;
    const program = checkSpec(spec);
    const area = program.areas.get('map_keys')!;
    const appCode = generateTsAppCode(area, program);
    const zodCode = generateTsZodCode({ area, program });

    const dir = makeTempDir('w4-map-keys-');
    const appMod = await importGenerated(dir, 'map_keys.canon.ts', appCode);
    const zodMod = await importGenerated(dir, 'map_keys.zod.canon.ts', zodCode);

    // Map lenBounds (1..2)
    expect(appMod.decodeBoundedMap([]).ok).toBe(false);
    expect(appMod.decodeBoundedMap([['a', 1]]).ok).toBe(true);
    expect(
      appMod.decodeBoundedMap([
        ['a', 1],
        ['b', 2],
        ['c', 3],
      ]).ok,
    ).toBe(false);

    expect(zodMod.BoundedMapWireSchema.safeParse([]).success).toBe(false);
    expect(zodMod.BoundedMapWireSchema.safeParse([['a', 1]]).success).toBe(true);
    expect(
      zodMod.BoundedMapWireSchema.safeParse([
        ['a', 1],
        ['b', 2],
        ['c', 3],
      ]).success,
    ).toBe(false);

    // Map<Set<String>, Int>: valid distinct sets decode cleanly without RangeError; duplicate reordered sets fail
    const distinctSets = [
      [['a', 'b'], 1],
      [['c'], 2],
    ];
    const dupSets = [
      [['a', 'b'], 1],
      [['b', 'a'], 2],
    ];
    expect(appMod.decodeSetKeyMap(distinctSets).ok).toBe(true);
    expect(appMod.decodeSetKeyMap(dupSets).ok).toBe(false);

    expect(zodMod.SetKeyMapWireSchema.safeParse(distinctSets).success).toBe(true);
    expect(zodMod.SetKeyMapWireSchema.safeParse(dupSets).success).toBe(false);
    const decodedDomainMap = zodMod.SetKeyMapCodec.decode(distinctSets);
    expect(decodedDomainMap instanceof Map).toBe(true);
    expect(decodedDomainMap.size).toBe(2);

    // Map<{ ts: Timestamp }, Int>: Z vs +01:00 collide
    const dupTs = [
      [{ ts: '2026-01-01T00:00:00Z' }, 1],
      [{ ts: '2026-01-01T01:00:00+01:00' }, 2],
    ];
    const distinctTs = [
      [{ ts: '2026-01-01T00:00:00Z' }, 1],
      [{ ts: '2026-01-01T02:00:00Z' }, 2],
    ];
    expect(appMod.decodeTsKeyMap(distinctTs).ok).toBe(true);
    expect(appMod.decodeTsKeyMap(dupTs).ok).toBe(false);
    expect(zodMod.TsKeyMapWireSchema.safeParse(distinctTs).success).toBe(true);
    expect(zodMod.TsKeyMapWireSchema.safeParse(dupTs).success).toBe(false);

    runTscStrictDeclaration(dir, ['map_keys.canon.ts', 'map_keys.zod.canon.ts']);
  });

  test('5. P1 #9: rec types with List<Self> and Set<Self> pass tsc --strict --declaration in zod-depth', async () => {
    const spec = `canon 0.9
area rec_tree

pub rec record Node depth 4 {
  label: String,
  children: List<Node>,
  peers: Set<Node>,
}
`;
    const program = checkSpec(spec);
    const area = program.areas.get('rec_tree')!;
    const zodCode = generateTsZodCode({ area, program });
    expect(zodCode).toContain('((_arr: unknown) => Array.isArray(_arr)');

    const dir = makeTempDir('w4-rec-tree-');
    const mod = await importGenerated(dir, 'rec_tree.zod.canon.ts', zodCode);
    expect(mod.NodeWireSchema.safeParse({ label: 'root', children: [], peers: [] }).success).toBe(true);
    runTscStrictDeclaration(dir, ['rec_tree.zod.canon.ts']);
  });

  test('6. P1 #10: default-value renders interval, result, timestamp, duration closed defaults', async () => {
    const spec = `canon 0.9
area v09_defaults
  codec with { temporal: "iso_string" }

pub type Config =
  | settings {
      win: Interval<Int> = interval_of(0, 10),
      res: Result<Int, String> = ok(42),
      at: Timestamp = timestamp_of(0),
      ttl: Duration = duration_of(5000),
    }
`;
    const program = checkSpec(spec);
    const area = program.areas.get('v09_defaults')!;
    const zodCode = generateTsZodCode({ area, program });
    expect(zodCode).toContain('{ start: 0, end: 10 }');
    expect(zodCode).toContain('{ ok: true, value: 42 }');
    expect(zodCode).toContain('"1970-01-01T00:00:00.000Z"');
    expect(zodCode).toContain('"PT5S"');

    const dir = makeTempDir('w4-defaults-');
    const mod = await importGenerated(dir, 'v09_defaults.zod.canon.ts', zodCode);
    const parsed = mod.ConfigWireSchema.parse({ tag: 'settings' });
    expect(parsed.win).toEqual({ start: 0, end: 10 });
    expect(parsed.res).toEqual({ ok: true, value: 42 });
    expect(parsed.at).toBe('1970-01-01T00:00:00.000Z');
    expect(parsed.ttl).toBe('PT5S');
    runTscStrictDeclaration(dir, ['v09_defaults.zod.canon.ts']);
  });

  test('7. P1 #11: app-codec-decls enforces extra_keys reject (default) and passthrough', async () => {
    const spec = `canon 0.9
area extra_rec

pub record StrictRec { id: String }
pub record PassRec { id: String }
  codec with { extra_keys: "passthrough" }
`;
    const program = checkSpec(spec);
    const area = program.areas.get('extra_rec')!;
    const appCode = generateTsAppCode(area, program);
    const dir = makeTempDir('w4-extra-keys-');
    const mod = await importGenerated(dir, 'extra_rec.canon.ts', appCode);

    expect(mod.decodeStrictRec({ id: 'a' }).ok).toBe(true);
    expect(mod.decodeStrictRec({ id: 'a', rogue: 1 }).ok).toBe(false);

    const passRes = mod.decodePassRec({ id: 'a', rogue: 99 });
    expect(passRes.ok).toBe(true);
    expect((passRes.value as Record<string, unknown>).rogue).toBe(99);
    runTscStrictDeclaration(dir, ['extra_rec.canon.ts']);
  });

  test('8. P1 #12: __proto__ catchall preservation and self.<rest> projection in zod where', async () => {
    const spec = `canon 0.9
area rest_proto

pub record Bag {
  id: String,
  ..rest: Map<String, Int>,
} where size(self.rest) <= 2
`;
    const program = checkSpec(spec);
    const area = program.areas.get('rest_proto')!;
    const appCode = generateTsAppCode(area, program);
    const zodCode = generateTsZodCode({ area, program });

    const dir = makeTempDir('w4-rest-proto-');
    const appMod = await importGenerated(dir, 'rest_proto.canon.ts', appCode);
    const zodMod = await importGenerated(dir, 'rest_proto.zod.canon.ts', zodCode);

    const rawProto = JSON.parse('{"id":"x","__proto__":42}');
    const appDec = appMod.decodeBag(rawProto);
    expect(appDec.ok).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(appDec.value, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(appDec.value, '__proto__')?.value).toBe(42);

    // self.rest where check (len <= 2)
    expect(zodMod.BagWireSchema.safeParse({ id: 'x', a: 1, b: 2 }).success).toBe(true);
    expect(zodMod.BagWireSchema.safeParse({ id: 'x', a: 1, b: 2, c: 3 }).success).toBe(false);

    runTscStrictDeclaration(dir, ['rest_proto.canon.ts', 'rest_proto.zod.canon.ts']);
  });

  test('9. P1 #13: expr-binary widens eq_strict LHS so narrowed comparisons pass tsc --strict', () => {
    const spec = `canon 0.9
area eq_narrow

pub enum Color = red | green | blue
pub enum Code: Int = ok_code = 200 | not_found = 404
pub type Tag = String(len: 1..8)

pub rule check_narrow(n: Int, b: Bool, c: Color, code: Code, t: Tag) -> Bool
  because "narrowed strict equalities"
  = let r1 = if n == 1 then n == 2 else n == 1;
    let r2 = if b then b == false else b == true;
    let r3 = if c == red then c == green else c == red;
    let r4 = if code == ok_code then code == not_found else code == ok_code;
    let r5 = if t == "a" then t == "b" else t == "a";
    r1 or r2 or r3 or r4 or r5
`;
    const program = checkSpec(spec);
    const area = program.areas.get('eq_narrow')!;
    const appCode = generateTsAppCode(area, program);
    const dir = makeTempDir('w4-eq-narrow-');
    writeFileSync(join(dir, 'eq_narrow.canon.ts'), appCode, 'utf8');
    runTscStrictDeclaration(dir, ['eq_narrow.canon.ts']);
  });

  test('10. P1 #14: codec-marshal supports Decimal, Interval, boxed Option, temporal iso_string, ..rest, and Core defaults', () => {
    const spec = `canon 0.9
area marshal_v09
  codec with { temporal: "iso_string" }

pub type Amt = Decimal(10, 2)
pub type Span = Interval<Int>
pub type BoxedOpt = Option<Option<Int>>
pub type UnitOpt = Option<Unit>
pub record Bag { id: String, ..rest: Map<String, Int> }
pub type Msg =
  | ping { retries: Int = 3, win: Interval<Int> = interval_of(1, 5) }
`;
    const program = checkSpec(spec);
    const area = program.areas.get('marshal_v09')!;
    const opts = { temporal: 'iso_string' as const };

    // Decimal
    const amtT = area.types.get('Amt')!.semType;
    const decVal: CanonValue = { kind: 'decimal', mantissa: 1234n, scale: 2 };
    expect(canonValueToWire(decVal, amtT, opts, area, program)).toBe('12.34');
    expect(wireToCanonValue('12.34', amtT, opts, area, program)).toEqual(decVal);
    expect(canonValueToWire(decVal, amtT, { decimal: 'number' }, area, program)).toBe(12.34);

    // Interval
    const spanT = area.types.get('Span')!.semType;
    const spanVal: CanonValue = { kind: 'interval', start: { kind: 'int', value: 1n }, end: { kind: 'int', value: 9n } };
    expect(canonValueToWire(spanVal, spanT, { int: 'number' }, area, program)).toEqual({ start: 1, end: 9 });
    expect(wireToCanonValue({ start: 1, end: 9 }, spanT, { int: 'number' }, area, program)).toEqual(spanVal);

    // Boxed Option<Option<Int>> & Option<Unit>
    const boxedT = area.types.get('BoxedOpt')!.semType;
    const noneOuter: CanonValue = { kind: 'option', value: null };
    const someNone: CanonValue = { kind: 'option', value: { kind: 'option', value: null } };
    const someVal: CanonValue = { kind: 'option', value: { kind: 'option', value: { kind: 'int', value: 7n } } };
    expect(canonValueToWire(noneOuter, boxedT, { int: 'number' }, area, program)).toEqual({ tag: 'none' });
    expect(canonValueToWire(someNone, boxedT, { int: 'number' }, area, program)).toEqual({ tag: 'some', value: null });
    expect(canonValueToWire(someVal, boxedT, { int: 'number' }, area, program)).toEqual({ tag: 'some', value: 7 });
    expect(wireToCanonValue({ tag: 'some', value: null }, boxedT, { int: 'number' }, area, program)).toEqual(someNone);

    const unitOptT = area.types.get('UnitOpt')!.semType;
    expect(canonValueToWire({ kind: 'option', value: { kind: 'unit' } }, unitOptT, opts, area, program)).toEqual({
      tag: 'some',
      value: undefined,
    });

    // Temporal iso_string
    const tsVal: CanonValue = { kind: 'timestamp', ticks: 0n };
    expect(canonValueToWire(tsVal, { kind: 'timestamp' }, opts, area, program)).toBe('1970-01-01T00:00:00.000Z');
    expect(wireToCanonValue('1970-01-01T00:00:00.000Z', { kind: 'timestamp' }, opts, area, program)).toEqual(tsVal);
    const durVal: CanonValue = { kind: 'duration', ticks: 2500n };
    expect(canonValueToWire(durVal, { kind: 'duration' }, opts, area, program)).toBe('PT2.5S');
    expect(wireToCanonValue('PT2.5S', { kind: 'duration' }, opts, area, program)).toEqual(durVal);

    // ..rest record including __proto__
    const bagT = area.types.get('Bag')!.semType;
    const bagVal: CanonValue = {
      kind: 'record',
      typeName: 'Bag',
      fields: [
        { name: 'id', value: { kind: 'string', value: 'b1' } },
        { name: 'rest', value: makeCanonMap([{ key: { kind: 'string', value: '__proto__' }, value: { kind: 'int', value: 7n } }]) },
      ],
    };
    const wireBag = canonValueToWire(bagVal, bagT, { int: 'number' }, area, program) as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(wireBag, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(wireBag, '__proto__')?.value).toBe(7);
    const roundBag = wireToCanonValue(wireBag, bagT, { int: 'number' }, area, program);
    expect(roundBag).toEqual(bagVal);

    // Union default evaluated via Core evalClosedDefaultExpr (including interval default!)
    const msgT = area.types.get('Msg')!.semType;
    const decodedMsg = wireToCanonValue({ tag: 'ping' }, msgT, { int: 'number' }, area, program);
    expect(decodedMsg).toEqual({
      kind: 'union',
      typeName: 'Msg',
      variant: 'ping',
      ordinal: 0,
      args: [
        { kind: 'int', value: 3n },
        { kind: 'interval', start: { kind: 'int', value: 1n }, end: { kind: 'int', value: 5n } },
      ],
    });
  });
});
