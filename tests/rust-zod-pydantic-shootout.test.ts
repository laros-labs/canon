/**
 * Head-to-head 3-way adversarial JSON wire validation shootout:
 *   TypeScript Zod 4 (`*WireSchema.safeParse`)
 *   ≡ Python Pydantic v2 (`TypeAdapter.validate_json`)
 *   ≡ Rust Serde (`serde_json::from_str::<Serde<T>>`)
 *
 * Also verifies Rust round-trip (`to_serde_json_*` -> `from_serde_json_*`)
 * and zero-dep `app` (`from_json_*`) agree identically on every payload.
 */

import { describe, expect, test } from 'bun:test';
import { generatePythonPydanticCode } from '../src/targets/python/pydantic-emitter.ts';
import { generateTsZodCode } from '../src/targets/ts/zod-emitter.ts';
import { checkInlineSpec, runPyGeneratedModule, runTsGeneratedModule } from './consolidation/observation-runner.ts';
import { runRustWireProbeBatch } from './consolidation/rust-batch-runner.ts';

interface ShootoutProbe {
  readonly label: string;
  readonly typeName: string;
  readonly rawJson: string;
  readonly expectedValid: boolean;
}

const SHOOTOUT_SPEC = `canon 0.9
area shootout
  codec with { temporal: "iso_string", decimal: "string" }

pub enum Code: Int = http_ok = 200 | not_found = 404 | err_srv = 500
pub type PlainInt = Int
pub type EvenInt = Int where self mod 2 == 0
pub type Name2to5 = String(len: 2..5)
pub type EmailStr = String(format: email)
pub type UuidStr = String(format: uuid)
pub type DateStr = String(format: iso_date)
pub type SlugStr = String(format: slug)
pub type DigitsStr = String(len: 1..4, alphabet: digits)
pub type HexStr = String(len: 2..6, alphabet: hex)
pub type AsciiStr = String(len: 1..6, alphabet: ascii_printable)
pub type Price = Decimal(6, 2)
pub type BoundedList = List<Int>(len: 1..3)
pub type IntSet = Set<Int>
pub type DecMap = Map<Decimal(6, 2), Int>
pub type TsMap = Map<Timestamp, String>
pub type IsoTs = Timestamp
pub type IsoDur = Duration
pub type TsInterval = Interval<Timestamp>
pub type DecInterval = Interval<Decimal(6, 2)>

pub record Span {
  low: Int(min: 0, max: 100),
  high: Int(min: 0, max: 100),
} where self.low <= self.high

pub record Catchall {
  id: Int,
  ..rest: Map<SlugStr, Int>(len: 1..2),
}

pub type Msg =
  | item { label: String = "ok", count: Int = 1 + 2, note: Option<String> }
  | pos(Int)
  | empty
  codec with { option: "omit" }

pub type Alt =
  | num_box { amount: Int }
  | txt_box { title: String }
  codec with { union_style: "untagged_exclusive" }

pub rec record Node depth 2 {
  label: String,
  children: List<Node>,
}
`;

const PROBES: readonly ShootoutProbe[] = [
  // Strict Int & numeric enum (note: raw JSON 42.0 tested separately below due to JS JSON.parse -> 42)
  { label: 'int valid 42', typeName: 'PlainInt', rawJson: '42', expectedValid: true },
  { label: 'int valid -7', typeName: 'PlainInt', rawJson: '-7', expectedValid: true },
  { label: 'int valid 0', typeName: 'PlainInt', rawJson: '0', expectedValid: true },
  { label: 'int reject frac float 3.14', typeName: 'PlainInt', rawJson: '3.14', expectedValid: false },
  { label: 'int reject bool true', typeName: 'PlainInt', rawJson: 'true', expectedValid: false },
  { label: 'int reject string "42"', typeName: 'PlainInt', rawJson: '"42"', expectedValid: false },
  { label: 'int reject null', typeName: 'PlainInt', rawJson: 'null', expectedValid: false },
  { label: 'num enum valid 200', typeName: 'Code', rawJson: '200', expectedValid: true },
  { label: 'num enum valid 500', typeName: 'Code', rawJson: '500', expectedValid: true },
  { label: 'num enum reject 999', typeName: 'Code', rawJson: '999', expectedValid: false },
  { label: 'num enum reject "ok"', typeName: 'Code', rawJson: '"ok"', expectedValid: false },

  // Refined alias where
  { label: 'even valid 4', typeName: 'EvenInt', rawJson: '4', expectedValid: true },
  { label: 'even valid 0', typeName: 'EvenInt', rawJson: '0', expectedValid: true },
  { label: 'even valid -2', typeName: 'EvenInt', rawJson: '-2', expectedValid: true },
  { label: 'even reject 3', typeName: 'EvenInt', rawJson: '3', expectedValid: false },
  { label: 'even reject -1', typeName: 'EvenInt', rawJson: '-1', expectedValid: false },

  // String length (code points), formats, alphabets
  { label: 'unicode len 2 valid "éé"', typeName: 'Name2to5', rawJson: '"éé"', expectedValid: true },
  { label: 'len 1 reject "a"', typeName: 'Name2to5', rawJson: '"a"', expectedValid: false },
  { label: 'len 6 reject "abcdef"', typeName: 'Name2to5', rawJson: '"abcdef"', expectedValid: false },
  { label: 'email valid', typeName: 'EmailStr', rawJson: '"alice@example.com"', expectedValid: true },
  { label: 'email reject no tld', typeName: 'EmailStr', rawJson: '"alice@localhost"', expectedValid: false },
  { label: 'uuid valid', typeName: 'UuidStr', rawJson: '"550e8400-e29b-41d4-a716-446655440000"', expectedValid: true },
  { label: 'uuid reject bad', typeName: 'UuidStr', rawJson: '"not-a-uuid"', expectedValid: false },
  { label: 'iso_date valid leap 2024-02-29', typeName: 'DateStr', rawJson: '"2024-02-29"', expectedValid: true },
  { label: 'iso_date reject non-leap 2025-02-29', typeName: 'DateStr', rawJson: '"2025-02-29"', expectedValid: false },
  { label: 'slug valid', typeName: 'SlugStr', rawJson: '"alpha-1"', expectedValid: true },
  { label: 'slug reject upper', typeName: 'SlugStr', rawJson: '"Alpha"', expectedValid: false },
  { label: 'digits valid', typeName: 'DigitsStr', rawJson: '"1234"', expectedValid: true },
  { label: 'digits reject alpha', typeName: 'DigitsStr', rawJson: '"12a4"', expectedValid: false },
  { label: 'hex valid', typeName: 'HexStr', rawJson: '"aBc1"', expectedValid: true },
  { label: 'hex reject g', typeName: 'HexStr', rawJson: '"zz"', expectedValid: false },
  { label: 'ascii valid', typeName: 'AsciiStr', rawJson: '"Hi~!"', expectedValid: true },
  { label: 'ascii reject non-ascii', typeName: 'AsciiStr', rawJson: '"café"', expectedValid: false },

  // Decimal(6, 2) fixed scale & precision
  { label: 'dec valid 123.45', typeName: 'Price', rawJson: '"123.45"', expectedValid: true },
  { label: 'dec valid -0.00', typeName: 'Price', rawJson: '"-0.00"', expectedValid: true },
  { label: 'dec valid 0.05', typeName: 'Price', rawJson: '"0.05"', expectedValid: true },
  { label: 'dec reject wrong scale 123.4', typeName: 'Price', rawJson: '"123.4"', expectedValid: false },
  { label: 'dec reject overflow 12345.67', typeName: 'Price', rawJson: '"12345.67"', expectedValid: false },
  { label: 'dec reject leading zero 01.23', typeName: 'Price', rawJson: '"01.23"', expectedValid: false },
  { label: 'dec reject -00.00', typeName: 'Price', rawJson: '"-00.00"', expectedValid: false },
  { label: 'dec reject +1.23', typeName: 'Price', rawJson: '"+1.23"', expectedValid: false },
  { label: 'dec reject number token 12.34', typeName: 'Price', rawJson: '12.34', expectedValid: false },

  // Record where + extra_keys reject
  { label: 'span valid', typeName: 'Span', rawJson: '{"low":10,"high":20}', expectedValid: true },
  { label: 'span reject low>high', typeName: 'Span', rawJson: '{"low":30,"high":20}', expectedValid: false },
  { label: 'span reject extra key', typeName: 'Span', rawJson: '{"low":10,"high":20,"extra":1}', expectedValid: false },

  // Record ..rest catchall with Slug key + len bounds 1..2
  { label: 'catchall valid 1 key', typeName: 'Catchall', rawJson: '{"id":1,"alpha-1":9}', expectedValid: true },
  { label: 'catchall reject 0 keys', typeName: 'Catchall', rawJson: '{"id":1}', expectedValid: false },
  { label: 'catchall reject 3 keys', typeName: 'Catchall', rawJson: '{"id":1,"a":1,"b":2,"c":3}', expectedValid: false },
  { label: 'catchall reject bad slug key', typeName: 'Catchall', rawJson: '{"id":1,"BAD_KEY":2}', expectedValid: false },

  // Collections: List lenBounds, Set uniqueness, Map F14 semantic duplicates
  { label: 'list valid len 1', typeName: 'BoundedList', rawJson: '[1]', expectedValid: true },
  { label: 'list valid len 3', typeName: 'BoundedList', rawJson: '[1,2,3]', expectedValid: true },
  { label: 'list reject empty', typeName: 'BoundedList', rawJson: '[]', expectedValid: false },
  { label: 'list reject len 4', typeName: 'BoundedList', rawJson: '[1,2,3,4]', expectedValid: false },
  { label: 'set valid unique', typeName: 'IntSet', rawJson: '[1,2,3]', expectedValid: true },
  { label: 'set reject dup', typeName: 'IntSet', rawJson: '[1,2,1]', expectedValid: false },
  { label: 'decmap valid', typeName: 'DecMap', rawJson: '[["1.00",1],["2.00",2]]', expectedValid: true },
  { label: 'decmap reject -0.00 vs 0.00', typeName: 'DecMap', rawJson: '[["-0.00",1],["0.00",2]]', expectedValid: false },
  { label: 'decmap reject verbatim dup', typeName: 'DecMap', rawJson: '[["1.00",1],["1.00",1]]', expectedValid: false },
  {
    label: 'tsmap reject offset dup',
    typeName: 'TsMap',
    rawJson: '[["2026-03-01T12:00:00Z","a"],["2026-03-01T14:00:00+02:00","b"]]',
    expectedValid: false,
  },

  // Temporal & Interval
  { label: 'ts valid Z', typeName: 'IsoTs', rawJson: '"2026-06-01T12:00:00Z"', expectedValid: true },
  { label: 'ts valid +02:00', typeName: 'IsoTs', rawJson: '"2026-06-01T14:00:00+02:00"', expectedValid: true },
  { label: 'ts reject naive', typeName: 'IsoTs', rawJson: '"2026-06-01T12:00:00"', expectedValid: false },
  { label: 'ts reject +25:00', typeName: 'IsoTs', rawJson: '"2026-06-01T12:00:00+25:00"', expectedValid: false },
  { label: 'dur valid PT2.5S', typeName: 'IsoDur', rawJson: '"PT2.5S"', expectedValid: true },
  { label: 'dur valid -PT5S', typeName: 'IsoDur', rawJson: '"-PT5S"', expectedValid: true },
  { label: 'dur valid P1DT2H', typeName: 'IsoDur', rawJson: '"P1DT2H"', expectedValid: true },
  { label: 'dur reject P1Y', typeName: 'IsoDur', rawJson: '"P1Y"', expectedValid: false },
  { label: 'dur reject +PT1S', typeName: 'IsoDur', rawJson: '"+PT1S"', expectedValid: false },
  { label: 'dur reject bare PT', typeName: 'IsoDur', rawJson: '"PT"', expectedValid: false },
  { label: 'dur reject PT1.0001S', typeName: 'IsoDur', rawJson: '"PT1.0001S"', expectedValid: false },
  {
    label: 'ts interval valid cross-offset',
    typeName: 'TsInterval',
    rawJson: '{"start":"2026-06-01T14:00:00+02:00","end":"2026-06-01T12:00:01Z"}',
    expectedValid: true,
  },
  {
    label: 'ts interval reject inverted',
    typeName: 'TsInterval',
    rawJson: '{"start":"2026-06-01T12:00:05Z","end":"2026-06-01T12:00:01Z"}',
    expectedValid: false,
  },
  { label: 'dec interval valid', typeName: 'DecInterval', rawJson: '{"start":"1.00","end":"2.50"}', expectedValid: true },
  { label: 'dec interval reject lo/hi keys', typeName: 'DecInterval', rawJson: '{"lo":"1.00","hi":"2.50"}', expectedValid: false },

  // Unions: tagged (defaults + explicit null + positional args) & untagged_exclusive
  { label: 'union named defaults valid', typeName: 'Msg', rawJson: '{"tag":"item"}', expectedValid: true },
  { label: 'union named explicit null note reject', typeName: 'Msg', rawJson: '{"tag":"item","note":null}', expectedValid: false },
  { label: 'union named explicit null count reject', typeName: 'Msg', rawJson: '{"tag":"item","count":null}', expectedValid: false },
  { label: 'union named extra key reject', typeName: 'Msg', rawJson: '{"tag":"item","bogus":1}', expectedValid: false },
  { label: 'union pos args valid', typeName: 'Msg', rawJson: '{"tag":"pos","args":[7]}', expectedValid: true },
  { label: 'union pos empty args reject', typeName: 'Msg', rawJson: '{"tag":"pos","args":[]}', expectedValid: false },
  { label: 'union pos wrong key value reject', typeName: 'Msg', rawJson: '{"tag":"pos","value":7}', expectedValid: false },
  { label: 'union unit empty valid', typeName: 'Msg', rawJson: '{"tag":"empty"}', expectedValid: true },
  { label: 'untagged excl valid num', typeName: 'Alt', rawJson: '{"amount":42}', expectedValid: true },
  { label: 'untagged excl valid txt', typeName: 'Alt', rawJson: '{"title":"hi"}', expectedValid: true },
  { label: 'untagged excl reject neither', typeName: 'Alt', rawJson: '{"other":true}', expectedValid: false },

  // Recursive rec record depth 2
  { label: 'rec depth 1 valid', typeName: 'Node', rawJson: '{"label":"root","children":[]}', expectedValid: true },
  {
    label: 'rec depth 2 valid',
    typeName: 'Node',
    rawJson: '{"label":"root","children":[{"label":"leaf","children":[]}]}',
    expectedValid: true,
  },
  {
    label: 'rec depth 3 reject',
    typeName: 'Node',
    rawJson: '{"label":"r","children":[{"label":"m","children":[{"label":"l","children":[]}]}]}',
    expectedValid: false,
  },
];

describe('3-way wire validator shootout: Zod 4 ≡ Pydantic v2 ≡ Rust Serde', () => {
  test('all valid and adversarial JSON payloads agree 100% across Zod 4, Pydantic v2, Rust app, and Rust Serde', async () => {
    const checked = checkInlineSpec(SHOOTOUT_SPEC, 'shootout.canon');
    expect(checked.errors).toEqual([]);
    const program = checked.program!;
    const area = program.areas.get('shootout')!;
    const codec = { temporal: 'iso_string' as const, decimal: 'string' as const };

    // Group probes by typeName
    const byType = new Map<string, ShootoutProbe[]>();
    for (const p of PROBES) {
      const list = byType.get(p.typeName) ?? [];
      list.push(p);
      byType.set(p.typeName, list);
    }

    // 1. TypeScript Zod 4
    const zodSrc = generateTsZodCode({ area, program, options: { codec } });
    const tsDriver = [
      `import * as zMod from './shootout.zod.ts';`,
      `const probes = ${JSON.stringify(PROBES.map(p => ({ typeName: p.typeName, rawJson: p.rawJson })))};`,
      `const res = probes.map(p => {`,
      `  const parsed = JSON.parse(p.rawJson);`,
      `  return (zMod as unknown as Record<string, { safeParse: (v: unknown) => { success: boolean } }>)[p.typeName + 'WireSchema']!.safeParse(parsed).success;`,
      `});`,
      `console.log(JSON.stringify({ res }));`,
    ].join('\n');
    const tsRun = runTsGeneratedModule({ 'shootout.zod.ts': zodSrc }, tsDriver, { linkZod: true });
    expect(tsRun.tscOk, `TS zod tsc failed:\n${tsRun.tscOutput}`).toBe(true);
    expect(tsRun.runStatus, `TS zod run failed:\n${tsRun.stderr}`).toBe(0);
    const zodFlags = (tsRun.parsed as { res: boolean[] }).res;

    // 2. Python Pydantic v2
    const pydSrc = generatePythonPydanticCode({ area, program, options: { codec } });
    const pyDriver = [
      `import json`,
      `from pydantic import TypeAdapter, ValidationError`,
      `import shootout_pyd as p`,
      `probes = json.loads(${JSON.stringify(JSON.stringify(PROBES.map(x => ({ typeName: x.typeName, rawJson: x.rawJson }))))})`,
      `res = []`,
      `for pr in probes:`,
      `    try:`,
      `        TypeAdapter(getattr(p, pr["typeName"])).validate_json(pr["rawJson"])`,
      `        res.append(True)`,
      `    except ValidationError:`,
      `        res.append(False)`,
      `print(json.dumps({"res": res}))`,
    ].join('\n');
    const pyRun = runPyGeneratedModule({ 'shootout_pyd.py': pydSrc }, pyDriver, { requireModules: ['pydantic'] });
    expect(pyRun.compileOk, `Py pydantic compile failed:\n${pyRun.compileOutput}`).toBe(true);
    expect(pyRun.runStatus, `Py pydantic run failed:\n${pyRun.stderr}`).toBe(0);
    const pydFlags = (pyRun.parsed as { res: boolean[] }).res;

    // 3. Rust zero-dep app + Rust Serde (offline Cargo)
    const rsOut = await runRustWireProbeBatch([
      {
        areaName: 'shootout',
        program,
        codec,
        probes: [...byType.entries()].map(([typeName, list]) => ({
          typeName,
          rawJsonPayloads: list.map(x => x.rawJson),
        })),
      },
    ]);
    const rsRes = rsOut['shootout']!;
    const rsAppByLabel = new Map<string, boolean>();
    const rsSerdeByLabel = new Map<string, boolean>();
    for (const [typeName, list] of byType.entries()) {
      const af = rsRes.appWire[typeName]!;
      const sf = rsRes.serdeWire[typeName]!;
      list.forEach((p, idx) => {
        rsAppByLabel.set(p.label, af[idx]!);
        rsSerdeByLabel.set(p.label, sf[idx]!);
      });
    }

    // Compare all 4 results against expectedValid and print exact mismatch table if any
    const mismatches: string[] = [];
    for (let i = 0; i < PROBES.length; i++) {
      const p = PROBES[i]!;
      const z = zodFlags[i]!;
      const py = pydFlags[i]!;
      const ra = rsAppByLabel.get(p.label)!;
      const rs = rsSerdeByLabel.get(p.label)!;
      const exp = p.expectedValid;
      if (z !== exp || py !== exp || ra !== exp || rs !== exp) {
        mismatches.push(`${p.label} (${p.typeName} ${p.rawJson}): expected=${exp} zod=${z} pydantic=${py} rustApp=${ra} rustSerde=${rs}`);
      }
    }
    expect(mismatches).toEqual([]);
  }, 60_000);

  test('raw JSON token strictness: whole float 42.0 and i64 overflow rejected at token level (Pydantic v2, Rust app, Rust Serde)', async () => {
    const checked = checkInlineSpec(SHOOTOUT_SPEC, 'shootout.canon');
    expect(checked.errors).toEqual([]);
    const program = checked.program!;
    const area = program.areas.get('shootout')!;
    const codec = { temporal: 'iso_string' as const, decimal: 'string' as const };
    const rawIntProbes = ['42.0', '9223372036854775808'];

    // Zod 4 rejects out-of-range integer via z.int() (note: JSON.parse('42.0') collapses to JS 42 before Zod runs)
    const zodSrc = generateTsZodCode({ area, program, options: { codec } });
    const tsRun = runTsGeneratedModule(
      { 'shootout.zod.ts': zodSrc },
      `import { PlainIntWireSchema } from './shootout.zod.ts';
console.log(JSON.stringify({ overflowOk: PlainIntWireSchema.safeParse(9223372036854775808).success }));`,
      { linkZod: true },
    );
    expect(tsRun.tscOk, tsRun.tscOutput).toBe(true);
    expect((tsRun.parsed as { overflowOk: boolean }).overflowOk).toBe(false);

    // Python Pydantic v2 validate_json inspects raw JSON tokens -> rejects 42.0
    const pydSrc = generatePythonPydanticCode({ area, program, options: { codec } });
    const pyRun = runPyGeneratedModule(
      { 'shootout_pyd.py': pydSrc },
      `import json
from pydantic import TypeAdapter, ValidationError
import shootout_pyd as p
def ok(s):
    try:
        TypeAdapter(p.PlainInt).validate_json(s)
        return True
    except ValidationError:
        return False
print(json.dumps({"wholeFloatOk": ok("42.0")}))`,
      { requireModules: ['pydantic'] },
    );
    expect(pyRun.compileOk, pyRun.compileOutput).toBe(true);
    expect((pyRun.parsed as { wholeFloatOk: boolean }).wholeFloatOk).toBe(false);

    // Rust zero-dep app & Serde both reject raw 42.0 and i64::MAX + 1
    const rsOut = await runRustWireProbeBatch([
      {
        areaName: 'shootout',
        program,
        codec,
        probes: [{ typeName: 'PlainInt', rawJsonPayloads: rawIntProbes }],
      },
    ]);
    expect(rsOut['shootout']?.appWire['PlainInt']).toEqual([false, false]);
    expect(rsOut['shootout']?.serdeWire['PlainInt']).toEqual([false, false]);
  }, 60_000);
});
