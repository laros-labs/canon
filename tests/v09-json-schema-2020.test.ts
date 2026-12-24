import { describe, expect, test } from 'bun:test';
import { format } from '../src/core/formatter.ts';
import { resolveWirePlan } from '../src/core/ir/wire-plan/index.ts';
import { generatePythonAppCode } from '../src/targets/python/app-emitter.ts';
import { generatePythonPydanticCode } from '../src/targets/python/pydantic-emitter.ts';
import { generateTsAppCode } from '../src/targets/ts/app-emitter.ts';
import { generateTsZodCode } from '../src/targets/ts/zod-emitter.ts';
import { checkInlineSpec, runPyGeneratedModule, runTsGeneratedModule } from './consolidation/observation-runner.ts';

function compileZodAndRun(
  areaName: string,
  zodSrc: string,
  driver: string,
) {
  return runTsGeneratedModule(
    { [`${areaName}.zod.ts`]: zodSrc },
    driver,
    { linkZod: true },
  );
}

describe('Track T7 — Lossless ts (zod) -> z.toJSONSchema() (Draft 2020-12) & Python parity', () => {
  test('Feature 1: String(pattern: "...") validates statically and emits ECMA-262 pattern in TS Zod, TS app, and JSON Schema', () => {
    const badRegex = checkInlineSpec(
      `canon 0.9\narea f1_bad\ntype Bad = String(pattern: "[unclosed")\n`,
      'f1_bad.canon',
    );
    expect(badRegex.errors.some(d => d.code === 'E205')).toBe(true);

    const badSample = checkInlineSpec(
      `canon 0.9\narea f1_samp\ntype Code = String(pattern: "^[A-Z]{2}\\\\d+$", sample: ["bad"])\n`,
      'f1_samp.canon',
    );
    expect(badSample.errors.some(d => d.code === 'E205')).toBe(true);

    const src = `
canon 0.9
area f1_ok
pub type TicketCode = String(len: 3..10, pattern: "^[A-Z]{2}\\\\d+$")
pub rule ok_code(c: TicketCode) -> Bool because "Check." = len(c) >= 3
`;
    const checked = checkInlineSpec(src, 'f1_ok.canon');
    expect(checked.errors).toEqual([]);
    const area = checked.program!.areas.get('f1_ok')!;

    const zodSrc = generateTsZodCode({ area, program: checked.program! });
    const zodRun = compileZodAndRun(
      'f1_ok',
      zodSrc,
      `import { z } from 'zod';
import { TicketCodeWireSchema } from './f1_ok.zod.ts';
const js = z.toJSONSchema(TicketCodeWireSchema, { target: "draft-2020-12" });
console.log(JSON.stringify({
  js,
  good: TicketCodeWireSchema.safeParse("AB123").success,
  badCase: TicketCodeWireSchema.safeParse("ab123").success,
  badShort: TicketCodeWireSchema.safeParse("A1").success,
}));`,
    );
    expect(zodRun.tscOk, zodRun.tscOutput).toBe(true);
    expect(zodRun.runStatus, zodRun.stderr).toBe(0);
    const zp = zodRun.parsed as { js: Record<string, unknown>; good: boolean; badCase: boolean; badShort: boolean };
    expect(zp.js.pattern).toBe('^[A-Z]{2}\\d+$');
    expect(zp.js.minLength).toBe(3);
    expect(zp.js.maxLength).toBe(10);
    expect(zp.good).toBe(true);
    expect(zp.badCase).toBe(false);
    expect(zp.badShort).toBe(false);

    const appSrc = generateTsAppCode(area, checked.program!, undefined, 'snake', {
      runtime: 'inline',
      runtime_roots: [],
      areas: {},
      imports: {},
    });
    const appRun = runTsGeneratedModule(
      { 'f1_ok.ts': appSrc },
      `import { decodeTicketCode } from './f1_ok.ts';
console.log(JSON.stringify({
  good: decodeTicketCode("AB123").ok,
  badCase: decodeTicketCode("ab123").ok,
  badShort: decodeTicketCode("A1").ok,
}));`,
    );
    expect(appRun.tscOk, appRun.tscOutput).toBe(true);
    expect(appRun.runStatus, appRun.stderr).toBe(0);
    expect(appRun.parsed).toEqual({ good: true, badCase: false, badShort: false });
  });

  test('Feature 2: json_schema_ids = true lifts shared types into $defs with #/$defs/<Name> refs', () => {
    const src = `
canon 0.9
area f2_ids
pub record Inner { tag: String }
pub record Outer { first: Inner, second: Inner }
`;
    const checked = checkInlineSpec(src, 'f2_ids.canon');
    expect(checked.errors).toEqual([]);
    const area = checked.program!.areas.get('f2_ids')!;

    const withIds = generateTsZodCode({ area, program: checked.program!, options: { codegen: { json_schema_ids: true } } });
    const runWith = compileZodAndRun(
      'f2_ids',
      withIds,
      `import { z } from 'zod';
import { OuterWireSchema } from './f2_ids.zod.ts';
const js = z.toJSONSchema(OuterWireSchema, { target: "draft-2020-12" });
console.log(JSON.stringify(js));`,
    );
    expect(runWith.tscOk, runWith.tscOutput).toBe(true);
    expect(runWith.runStatus, runWith.stderr).toBe(0);
    const parsedWith = runWith.parsed as {
      $ref?: string;
      $defs?: {
        Inner?: unknown;
        Outer?: { properties?: Record<string, { $ref?: string }> };
      };
    };
    expect(parsedWith.$ref).toBe('#/$defs/Outer');
    expect(parsedWith.$defs?.Inner).toBeDefined();
    expect(parsedWith.$defs?.Outer?.properties?.first?.$ref).toBe('#/$defs/Inner');
    expect(parsedWith.$defs?.Outer?.properties?.second?.$ref).toBe('#/$defs/Inner');

    const appWithIds = generateTsAppCode(area, checked.program!, undefined, 'snake', {
      runtime: 'inline',
      json_schema_ids: true,
      runtime_roots: [],
      areas: {},
      imports: {},
    });
    const appWithoutIds = generateTsAppCode(area, checked.program!, undefined, 'snake', {
      runtime: 'inline',
      json_schema_ids: false,
      runtime_roots: [],
      areas: {},
      imports: {},
    });
    expect(appWithIds).toBe(appWithoutIds);

    const withoutIds = generateTsZodCode({ area, program: checked.program!, options: { codegen: { json_schema_ids: false } } });
    const runWithout = compileZodAndRun(
      'f2_ids',
      withoutIds,
      `import { z } from 'zod';
import { OuterWireSchema } from './f2_ids.zod.ts';
const js = z.toJSONSchema(OuterWireSchema, { target: "draft-2020-12" });
console.log(JSON.stringify(js));`,
    );
    expect(runWithout.tscOk, runWithout.tscOutput).toBe(true);
    const parsedWithout = runWithout.parsed as { $defs?: Record<string, unknown> };
    expect(parsedWithout.$defs?.Inner).toBeUndefined();
  });

  test('Feature 3: one_of = true and untagged_exclusive unions emit z.xor([...]) -> JSON Schema oneOf', () => {
    const src = `
canon 0.9
area f3_xor
pub type Choice = alpha(Int) | beta(String)
`;
    const checked = checkInlineSpec(src, 'f3_xor.canon');
    expect(checked.errors).toEqual([]);
    const area = checked.program!.areas.get('f3_xor')!;

    const zodOneOf = generateTsZodCode({ area, program: checked.program!, options: { codegen: { one_of: true } } });
    expect(zodOneOf).toContain('z.xor(');
    const runOneOf = compileZodAndRun(
      'f3_xor',
      zodOneOf,
      `import { z } from 'zod';
import { ChoiceWireSchema } from './f3_xor.zod.ts';
console.log(JSON.stringify(z.toJSONSchema(ChoiceWireSchema, { target: "draft-2020-12" })));`,
    );
    expect(runOneOf.tscOk, runOneOf.tscOutput).toBe(true);
    expect((runOneOf.parsed as { oneOf?: unknown[] }).oneOf?.length).toBe(2);

    const zodUntagged = generateTsZodCode({
      area,
      program: checked.program!,
      options: { codec: { union_style: 'untagged_exclusive' }, codegen: { one_of: false } },
    });
    expect(zodUntagged).toContain('z.xor(');
    const runUntagged = compileZodAndRun(
      'f3_xor',
      zodUntagged,
      `import { z } from 'zod';
import { ChoiceWireSchema } from './f3_xor.zod.ts';
console.log(JSON.stringify(z.toJSONSchema(ChoiceWireSchema, { target: "draft-2020-12" })));`,
    );
    expect(runUntagged.tscOk, runUntagged.tscOutput).toBe(true);
    expect((runUntagged.parsed as { oneOf?: unknown[] }).oneOf?.length).toBe(2);
  });

  test('Feature 4: Set<T> emits uniqueItems and all 5 decidable where shapes emit merged JSON Schema .meta(...)', () => {
    const src = `
canon 0.9
area f4_meta
pub type Tags = Set<String>
pub type NonEmpty = String where self != "reserved"
pub record DepRec {
  a: Option<String>
  b: Option<String>
  c: Option<String>
  d: Option<String>
  mode: String
  token: Option<String>
} where (self.a != none implies self.b != none)
  and (not (self.c != none and self.d != none))
  and (self.a != none or self.c != none)
  and (self.mode == "anon" implies self.token == none)
`;
    const checked = checkInlineSpec(src, 'f4_meta.canon');
    expect(checked.errors).toEqual([]);
    const area = checked.program!.areas.get('f4_meta')!;
    const zodSrc = generateTsZodCode({ area, program: checked.program! });

    const run = compileZodAndRun(
      'f4_meta',
      zodSrc,
      `import { z } from 'zod';
import { TagsWireSchema, NonEmptyWireSchema, DepRecWireSchema } from './f4_meta.zod.ts';
console.log(JSON.stringify({
  tags: z.toJSONSchema(TagsWireSchema, { target: "draft-2020-12" }),
  dupTag: TagsWireSchema.safeParse(["dup", "dup"]).success,
  nonEmpty: z.toJSONSchema(NonEmptyWireSchema, { target: "draft-2020-12" }),
  dep: z.toJSONSchema(DepRecWireSchema, { target: "draft-2020-12" }),
  badDep: DepRecWireSchema.safeParse({ a: "x", b: null, c: null, d: null, mode: "user", token: null }).success,
  goodDep: DepRecWireSchema.safeParse({ a: "x", b: "y", c: null, d: null, mode: "anon", token: null }).success,
}));`,
    );
    expect(run.tscOk, run.tscOutput).toBe(true);
    expect(run.runStatus, run.stderr).toBe(0);
    const p = run.parsed as {
      tags: { uniqueItems?: boolean };
      dupTag: boolean;
      nonEmpty: Record<string, unknown>;
      dep: Record<string, unknown>;
      badDep: boolean;
      goodDep: boolean;
    };
    expect(p.tags.uniqueItems).toBe(true);
    expect(p.dupTag).toBe(false);
    expect(JSON.stringify(p.nonEmpty)).toContain('"reserved"');
    const depStr = JSON.stringify(p.dep);
    expect(depStr).toContain('"dependentRequired"');
    expect(depStr).toContain('"not"');
    expect(depStr).toContain('"anyOf"');
    expect(depStr).toContain('"if"');
    expect(depStr).toContain('"then"');
    expect(p.badDep).toBe(false);
    expect(p.goodDep).toBe(true);
  });

  test('Feature 5: mixed fixed-keys + ..rest: Map<K, V> validates statically, formats cleanly, and lowers in TS Zod', () => {
    const dupRest = checkInlineSpec(
      `canon 0.9\narea f5_dup\nrecord Bad { id: Int, ..a: Map<String, Int>, ..b: Map<String, Int> }\n`,
      'f5_dup.canon',
    );
    expect(dupRest.errors.some(d => d.code === 'E101')).toBe(true);

    const collide = checkInlineSpec(
      `canon 0.9\narea f5_col\nrecord Bad { a: Int, ..a: Map<String, Int> }\n`,
      'f5_col.canon',
    );
    expect(collide.errors.some(d => d.code === 'E204')).toBe(true);

    const nonMap = checkInlineSpec(
      `canon 0.9\narea f5_nm\nrecord Bad { id: Int, ..rest: List<Int> }\n`,
      'f5_nm.canon',
    );
    expect(nonMap.errors.some(d => d.code === 'E205')).toBe(true);

    const nonStrKey = checkInlineSpec(
      `canon 0.9\narea f5_nk\nrecord Bad { id: Int, ..rest: Map<Int, String> }\n`,
      'f5_nk.canon',
    );
    expect(nonStrKey.errors.some(d => d.code === 'E205')).toBe(true);

    const src = `
canon 0.9
area f5_ok
pub type NonAtKey = String(pattern: "^[^@].*$")
pub record Mixed {
  id: Int
  ..extra: Map<NonAtKey, String>
}
pub rule echo_mixed(m: Mixed) -> Mixed because "echo mixed record" = m
pub rule extra_count(m: Mixed) -> Int because "count extra entries" = size(m.extra)
`;
    const checked = checkInlineSpec(src, 'f5_ok.canon');
    expect(checked.errors).toEqual([]);
    expect(format(checked.ast!)).toContain('..extra: Map<NonAtKey, String>');

    const area = checked.program!.areas.get('f5_ok')!;
    const zodSrc = generateTsZodCode({ area, program: checked.program! });
    const appSrc = generateTsAppCode(area, checked.program!, undefined, 'snake', {
      runtime: 'inline',
      runtime_roots: [],
      areas: {},
      imports: {},
    });
    const run = runTsGeneratedModule(
      { 'f5_ok.zod.ts': zodSrc, 'f5_ok.app.ts': appSrc },
      `import { z } from 'zod';
import { MixedWireSchema } from './f5_ok.zod.ts';
import { decodeMixed, echo_mixed, extra_count } from './f5_ok.app.ts';
const parsed = MixedWireSchema.parse({ id: 1, ok_key: "val" });
console.log(JSON.stringify({
  js: z.toJSONSchema(MixedWireSchema, { target: "draft-2020-12" }),
  good: MixedWireSchema.safeParse({ id: 1, ok_key: "val" }).success,
  badKey: MixedWireSchema.safeParse({ id: 1, "@bad": "val" }).success,
  badVal: MixedWireSchema.safeParse({ id: 1, ok_key: 123 }).success,
  appGood: decodeMixed({ id: 1, ok_key: "val" }).ok,
  appBadKey: decodeMixed({ id: 1, "@bad": "val" }).ok,
  appBadVal: decodeMixed({ id: 1, ok_key: 123 }).ok,
  echoed: echo_mixed(parsed),
  count: extra_count(parsed),
}));`,
      { linkZod: true, runtime: 'bun' },
    );
    expect(run.tscOk, run.tscOutput).toBe(true);
    expect(run.runStatus, run.stderr).toBe(0);
    const p = run.parsed as {
      js: Record<string, unknown>;
      good: boolean;
      badKey: boolean;
      badVal: boolean;
      appGood: boolean;
      appBadKey: boolean;
      appBadVal: boolean;
      echoed: Record<string, unknown>;
      count: number;
    };
    expect(JSON.stringify(p.js)).toContain('"propertyNames"');
    expect(p.good).toBe(true);
    expect(p.badKey).toBe(false);
    expect(p.badVal).toBe(false);
    expect(p.appGood).toBe(true);
    expect(p.appBadKey).toBe(false);
    expect(p.appBadVal).toBe(false);
    expect(p.echoed).toEqual({ id: 1, ok_key: 'val' });
    expect(p.count).toBe(1);
  });

  test('Feature 1 + 5 intersection in Python app and Pydantic v2', () => {
    const src = `
canon 0.9
area py_t7
pub type NonAtKey = String(pattern: "^[^@].*$")
pub record Mixed {
  id: Int
  ..extra: Map<NonAtKey, String>
}
`;
    const checked = checkInlineSpec(src, 'py_t7.canon');
    expect(checked.errors).toEqual([]);
    const area = checked.program!.areas.get('py_t7')!;

    const pydSrc = generatePythonPydanticCode({ area, program: checked.program! });
    const pydRun = runPyGeneratedModule(
      { 'py_t7_pyd.py': pydSrc },
      `import json
from pydantic import ValidationError
import py_t7_pyd as m
def ok(payload):
    try:
        m.Mixed.model_validate(payload)
        return True
    except ValidationError:
        return False
print(json.dumps({
    "good": ok({"id": 1, "ok_key": "val"}),
    "badKey": ok({"id": 1, "@bad": "val"}),
    "badVal": ok({"id": 1, "ok_key": 123}),
}))`,
      { requireModules: ['pydantic'] },
    );
    expect(pydRun.compileOk, pydRun.compileOutput).toBe(true);
    expect(pydRun.runStatus, pydRun.stderr).toBe(0);
    expect(pydRun.parsed).toEqual({ good: true, badKey: false, badVal: false });

    const pyApp = generatePythonAppCode({ area, program: checked.program! });
    const appRun = runPyGeneratedModule(
      { 'py_t7.py': pyApp },
      `import json, py_t7 as m
print(json.dumps({
    "good": m.decode_mixed({"id": 1, "ok_key": "val"}).ok,
    "badKey": m.decode_mixed({"id": 1, "@bad": "val"}).ok,
    "badVal": m.decode_mixed({"id": 1, "ok_key": 123}).ok,
}))`,
    );
    expect(appRun.compileOk, appRun.compileOutput).toBe(true);
    expect(appRun.runStatus, appRun.stderr).toBe(0);
    expect(appRun.parsed).toEqual({ good: true, badKey: false, badVal: false });
  });

  test('A x B intersection: json_schema_ids + one_of + Set + pattern + ..rest record together', () => {
    const src = `
canon 0.9
area t7_combo
pub type SafeKey = String(pattern: "^[a-z_]+$")
pub record Inner { tags: Set<SafeKey> }
pub type Choice = first(Inner) | second(Int)
pub record Envelope {
  choice: Choice
  ..meta: Map<SafeKey, Inner>
}
`;
    const checked = checkInlineSpec(src, 't7_combo.canon');
    expect(checked.errors).toEqual([]);
    const area = checked.program!.areas.get('t7_combo')!;
    const zodSrc = generateTsZodCode({
      area,
      program: checked.program!,
      options: { codegen: { json_schema_ids: true, one_of: true } },
    });
    const run = compileZodAndRun(
      't7_combo',
      zodSrc,
      `import { z } from 'zod';
import { EnvelopeWireSchema } from './t7_combo.zod.ts';
const js = z.toJSONSchema(EnvelopeWireSchema, { target: "draft-2020-12" });
console.log(JSON.stringify({
  defs: Object.keys(js.$defs ?? {}).sort(),
  hasOneOf: JSON.stringify(js).includes('"oneOf"'),
  hasUnique: JSON.stringify(js).includes('"uniqueItems"'),
  hasPattern: JSON.stringify(js).includes('"pattern"'),
  hasPropNames: JSON.stringify(js).includes('"propertyNames"'),
  addProps: (js.$defs?.Envelope as { additionalProperties?: unknown } | undefined)?.additionalProperties ?? js.additionalProperties,
  ok: EnvelopeWireSchema.safeParse({ choice: { kind: "first", args: [{ tags: ["ok_tag"] }] }, extra_k: { tags: ["a_b"] } }).success,
  bad: EnvelopeWireSchema.safeParse({ choice: { kind: "first", args: [{ tags: ["BAD"] }] } }).success,
}));`,
    );
    expect(run.tscOk, run.tscOutput).toBe(true);
    expect(run.runStatus, run.stderr).toBe(0);
    const p = run.parsed as {
      defs: string[];
      hasOneOf: boolean;
      hasUnique: boolean;
      hasPattern: boolean;
      hasPropNames: boolean;
      addProps?: { $ref?: string };
      ok: boolean;
      bad: boolean;
    };
    expect(p.defs).toContain('Inner');
    expect(p.hasOneOf).toBe(true);
    expect(p.hasUnique).toBe(true);
    expect(p.hasPattern).toBe(true);
    expect(p.hasPropNames).toBe(true);
    expect(p.addProps?.$ref).toBe('#/$defs/Inner');
    expect(p.ok).toBe(true);
    expect(p.bad).toBe(false);
  });

  test('T7 follow-up: nested union & ..rest disjointness, union_style untagged, positive const, Map lenBounds', () => {
    // 1. Nested union + ..rest vs fixed-key object under untagged_exclusive (zero E312 + live runtime dispatch).
    const disjSrc = `
canon 0.9
area t7_disj
codec with { union_style: "untagged_exclusive" }
pub type KeyNoAt = String(pattern: "^[^@].*$")
pub type Scalar = num(Int) | flag(Bool)
pub record Header {
  header: String
} codec with { fields: { header: "@header" } }
pub record Body {
  ..entries: Map<KeyNoAt, String>(len: 1..)
}
pub type StreamLine = scalar(Scalar) | header(Header) | body(Body)
pub rule echo_line(x: StreamLine) -> StreamLine because "echo stream line" = x
`;
    const disjChecked = checkInlineSpec(disjSrc, 't7_disj.canon');
    expect(disjChecked.errors).toEqual([]);
    const disjArea = disjChecked.program!.areas.get('t7_disj')!;
    expect(resolveWirePlan(disjArea, disjChecked.program!).diagnostics).toEqual([]);
    const disjZod = generateTsZodCode({
      area: disjArea,
      program: disjChecked.program!,
      options: { codec: { union_style: 'untagged_exclusive' }, codegen: { json_schema_ids: true } },
    });
    const disjApp = generateTsAppCode(disjArea, disjChecked.program!, undefined, 'snake', {
      runtime: 'inline',
      runtime_roots: [],
      areas: {},
      imports: {},
    });
    const disjRun = runTsGeneratedModule(
      { 't7_disj.zod.ts': disjZod, 't7_disj.app.ts': disjApp },
      `import { StreamLineWireSchema, StreamLineCodec } from './t7_disj.zod.ts';
import { decodeStreamLine, echo_line } from './t7_disj.app.ts';
const sNum = StreamLineWireSchema.parse(42);
const sHdr = StreamLineWireSchema.parse({ "@header": "h1" });
const sBody = StreamLineWireSchema.parse({ k: "v" });
const aNumR = decodeStreamLine(42);
const aHdrR = decodeStreamLine({ "@header": "h1" });
const aBodyR = decodeStreamLine({ k: "v" });
console.log(JSON.stringify({
  zNum: StreamLineCodec.decode(sNum),
  zHdr: StreamLineCodec.decode(sHdr),
  zBody: StreamLineCodec.decode(sBody),
  aNum: aNumR.ok ? echo_line(aNumR.value) : null,
  aHdr: aHdrR.ok ? echo_line(aHdrR.value) : null,
  aBody: aBodyR.ok ? echo_line(aBodyR.value) : null,
}));`,
      { linkZod: true, runtime: 'bun' },
    );
    expect(disjRun.tscOk, disjRun.tscOutput).toBe(true);
    expect(disjRun.runStatus, disjRun.stderr).toBe(0);
    expect(disjRun.parsed).toEqual({
      zNum: { kind: 'scalar', args: [{ kind: 'num', args: [42] }] },
      zHdr: { kind: 'header', args: [{ '@header': 'h1' }] },
      zBody: { kind: 'body', args: [{ k: 'v' }] },
      aNum: 42,
      aHdr: { '@header': 'h1' },
      aBody: { k: 'v' },
    });

    // 2. union_style: "untagged" skips static E312; emits z.xor when one_of = true, z.union when false, and app _dec_ accepts overlap.
    const untaggedSrc = `
canon 0.9
area t7_ut
codec with { union_style: "untagged" }
pub type Ambig = left(Int) | right(Int)
`;
    const utChecked = checkInlineSpec(untaggedSrc, 't7_ut.canon');
    expect(utChecked.errors).toEqual([]);
    const utArea = utChecked.program!.areas.get('t7_ut')!;
    const utXor = generateTsZodCode({
      area: utArea,
      program: utChecked.program!,
      options: { codec: { union_style: 'untagged' }, codegen: { one_of: true } },
    });
    expect(utXor).toContain('z.xor(');
    const utAny = generateTsZodCode({
      area: utArea,
      program: utChecked.program!,
      options: { codec: { union_style: 'untagged' }, codegen: { one_of: false } },
    });
    expect(utAny).toContain('z.union(');
    const utApp = generateTsAppCode(utArea, utChecked.program!, undefined, 'snake', {
      runtime: 'inline',
      runtime_roots: [],
      areas: {},
      imports: {},
    });
    const utRun = runTsGeneratedModule(
      { 't7_ut.app.ts': utApp },
      `import { decodeAmbig } from './t7_ut.app.ts';
console.log(JSON.stringify(decodeAmbig(42)));`,
      { runtime: 'bun' },
    );
    expect(utRun.tscOk, utRun.tscOutput).toBe(true);
    expect((utRun.parsed as { ok: boolean }).ok).toBe(true);

    // 3. Positive literal const + 4. ..rest Map(len: 1..) open-ended minProperties + TS app G5 parity.
    const recSrc = `
canon 0.9
area t7_pos_len
pub type KeyNoAt = String(pattern: "^[^@].*$")
pub record Flagged {
  ok: Bool
  label: String
} where self.ok == true
pub type OnlyTrue = Bool where self == true
pub record NonEmptyMap {
  ..entries: Map<KeyNoAt, String>(len: 1..)
}
pub record BoundedMap {
  ..entries: Map<KeyNoAt, String>(len: 1..2)
}
pub rule echo_ne(m: NonEmptyMap) -> NonEmptyMap because "echo bounded rest map" = m
`;
    const recChecked = checkInlineSpec(recSrc, 't7_pos_len.canon');
    expect(recChecked.errors).toEqual([]);
    const formattedRec = format(recChecked.ast!);
    expect(formattedRec).toContain('len: 1..');
    expect(formattedRec).not.toContain('9007199254740991');
    const recArea = recChecked.program!.areas.get('t7_pos_len')!;
    const recZod = generateTsZodCode({ area: recArea, program: recChecked.program! });
    const recApp = generateTsAppCode(recArea, recChecked.program!, undefined, 'snake', {
      runtime: 'inline',
      runtime_roots: [],
      areas: {},
      imports: {},
    });
    const run = runTsGeneratedModule(
      { 't7_pos_len.zod.ts': recZod, 't7_pos_len.app.ts': recApp },
      `import { z } from 'zod';
import { FlaggedWireSchema, OnlyTrueWireSchema, NonEmptyMapWireSchema, BoundedMapWireSchema } from './t7_pos_len.zod.ts';
import { decodeNonEmptyMap, decodeBoundedMap, echo_ne } from './t7_pos_len.app.ts';
const okVal = NonEmptyMapWireSchema.parse({ a: "1" });
console.log(JSON.stringify({
  flagged: z.toJSONSchema(FlaggedWireSchema, { target: "draft-2020-12" }),
  onlyTrue: z.toJSONSchema(OnlyTrueWireSchema, { target: "draft-2020-12" }),
  nem: z.toJSONSchema(NonEmptyMapWireSchema, { target: "draft-2020-12" }),
  bm: z.toJSONSchema(BoundedMapWireSchema, { target: "draft-2020-12" }),
  zodEmpty: NonEmptyMapWireSchema.safeParse({}).success,
  zodOne: NonEmptyMapWireSchema.safeParse({ a: "1" }).success,
  zodThree: BoundedMapWireSchema.safeParse({ a: "1", b: "2", c: "3" }).success,
  appEmpty: decodeNonEmptyMap({}).ok,
  appOne: decodeNonEmptyMap({ a: "1" }).ok,
  appThree: decodeBoundedMap({ a: "1", b: "2", c: "3" }).ok,
  echoed: echo_ne(okVal),
}));`,
      { linkZod: true, runtime: 'bun' },
    );
    expect(run.tscOk, run.tscOutput).toBe(true);
    expect(run.runStatus, run.stderr).toBe(0);
    const p = run.parsed as {
      flagged: { properties?: Record<string, unknown>; allOf?: { properties?: Record<string, { const?: unknown }> }[] };
      onlyTrue: { const?: unknown };
      nem: { minProperties?: number; maxProperties?: number };
      bm: { minProperties?: number; maxProperties?: number };
      zodEmpty: boolean;
      zodOne: boolean;
      zodThree: boolean;
      appEmpty: boolean;
      appOne: boolean;
      appThree: boolean;
      echoed: Record<string, unknown>;
    };
    expect(p.flagged.properties?.label).toBeDefined();
    expect(p.flagged.allOf?.[0]?.properties?.ok?.const).toBe(true);
    expect(p.onlyTrue.const).toBe(true);
    expect(p.nem.minProperties).toBe(1);
    expect(p.nem.maxProperties).toBeUndefined();
    expect(p.bm.minProperties).toBe(1);
    expect(p.bm.maxProperties).toBe(2);
    expect(p.zodEmpty).toBe(false);
    expect(p.zodOne).toBe(true);
    expect(p.zodThree).toBe(false);
    expect(p.appEmpty).toBe(false);
    expect(p.appOne).toBe(true);
    expect(p.appThree).toBe(false);
    expect(p.echoed).toEqual({ a: '1' });
  });

  test('mutually recursive untagged union/record (Val <-> Obj) emits without stack overflow and compiles under tsc --strict', () => {
    const src = `
canon 0.9
area t7_rec_untagged
codec with { union_style: "untagged" }
rec type Val depth 4 = v_str(String) | v_arr(List<Val>) | v_obj(Obj)
rec record Obj depth 4 {
  ..entries: Map<String, Val>
}
`;
    const checked = checkInlineSpec(src, 't7_rec_untagged.canon');
    expect(checked.errors).toEqual([]);
    const area = checked.program!.areas.get('t7_rec_untagged')!;
    const appSrc = generateTsAppCode(area, checked.program!, undefined, 'snake', {
      runtime: 'inline',
      runtime_roots: [],
      areas: {},
      imports: {},
    });
    const zodSrc = generateTsZodCode({
      area,
      program: checked.program!,
      options: { codec: { union_style: 'untagged' }, codegen: { json_schema_ids: true } },
    });
    const run = runTsGeneratedModule(
      { 't7_rec_untagged.app.ts': appSrc, 't7_rec_untagged.zod.ts': zodSrc },
      `import { decodeVal } from './t7_rec_untagged.app.ts';
import { ValWireSchema } from './t7_rec_untagged.zod.ts';
console.log(JSON.stringify({
  appStr: decodeVal("hi").ok,
  appArr: decodeVal(["a", { nested: "b" }]).ok,
  zodObj: ValWireSchema.safeParse({ a: ["x", { b: "y" }] }).success,
}));`,
      { linkZod: true, runtime: 'bun' },
    );
    expect(run.tscOk, run.tscOutput).toBe(true);
    expect(run.runStatus, run.stderr).toBe(0);
    expect(run.parsed).toEqual({ appStr: true, appArr: true, zodObj: true });
  });

  test('Option<Enum> some(lit) unwraps in Zod .meta() if/then and != clauses (option: "omit", field_case: "camel", enum_strip_prefix: true)', () => {
    const src = `
canon 0.9
area t7_opt_some
codec with { field_case: "camel", option: "omit" }
enum Stance = stance_proposed | stance_accepted | stance_rejected
record Vote {
  object_by: Option<String>
  stance: Option<Stance>
} where self.object_by != none implies self.stance == some(stance_proposed)
record NotProposed {
  stance: Option<Stance>
} where self.stance != some(stance_proposed)
`;
    const checked = checkInlineSpec(src, 't7_opt_some.canon');
    expect(checked.errors).toEqual([]);
    const area = checked.program!.areas.get('t7_opt_some')!;
    const zodSrc = generateTsZodCode({
      area,
      program: checked.program!,
      options: { codec: { field_case: 'camel', option: 'omit' }, codegen: { enum_strip_prefix: true } },
    });
    const run = compileZodAndRun(
      't7_opt_some',
      zodSrc,
      `import { z } from 'zod';
import { VoteWireSchema, NotProposedWireSchema } from './t7_opt_some.zod.ts';
console.log(JSON.stringify({
  voteSchema: z.toJSONSchema(VoteWireSchema, { target: 'draft-2020-12' }),
  notPropSchema: z.toJSONSchema(NotProposedWireSchema, { target: 'draft-2020-12' }),
  voteOk: VoteWireSchema.safeParse({ objectBy: 'alice', stance: 'proposed' }).success,
  voteBadStance: VoteWireSchema.safeParse({ objectBy: 'alice', stance: 'accepted' }).success,
  voteMissingStance: VoteWireSchema.safeParse({ objectBy: 'alice' }).success,
  notPropBad: NotProposedWireSchema.safeParse({ stance: 'proposed' }).success,
  notPropOk: NotProposedWireSchema.safeParse({ stance: 'accepted' }).success,
}));`,
    );
    expect(run.tscOk, run.tscOutput).toBe(true);
    expect(run.runStatus, run.stderr).toBe(0);
    const p = run.parsed as {
      voteSchema: Record<string, unknown>;
      notPropSchema: Record<string, unknown>;
      voteOk: boolean;
      voteBadStance: boolean;
      voteMissingStance: boolean;
      notPropBad: boolean;
      notPropOk: boolean;
    };
    expect(p.voteSchema['if']).toEqual({ required: ['objectBy'] });
    expect(p.voteSchema['then']).toEqual({ properties: { stance: { const: 'proposed' } }, required: ['stance'] });
    expect(p.notPropSchema['not']).toEqual({ properties: { stance: { const: 'proposed' } }, required: ['stance'] });
    expect(p.voteOk).toBe(true);
    expect(p.voteBadStance).toBe(false);
    expect(p.voteMissingStance).toBe(false);
    expect(p.notPropBad).toBe(false);
    expect(p.notPropOk).toBe(true);
  });

  test('@laros/protocol strict+declaration: untagged refined interfaces with @-keys, recursive ..rest, and rec Selector', () => {
    const src = `
canon 0.9
area t7_proto_strict
codec with { union_style: "untagged" }
type NonEmptyKey = String(len: 1.., pattern: "^[A-Za-z0-9_@-]+$")
enum StatusCode: Int = code_ok = 200 | code_err = 500
record AtLiteral {
  val: NonEmptyKey
} codec with { fields: { val: "@value" } }
record PlainLiteral {
  code: StatusCode
}
type LiteralOrPlain = lit_at(AtLiteral) | lit_plain(PlainLiteral)
rec type IJsonValue depth 4 = j_str(String) | j_arr(List<IJsonValue>) | j_obj(IJsonObject)
rec record IJsonObject depth 4 {
  ..entries: Map<String, IJsonValue>
}
rec record Selector depth 4 {
  exact: String
  refined_by: Option<Selector>
}
`;
    const checked = checkInlineSpec(src, 't7_proto_strict.canon');
    expect(checked.errors).toEqual([]);
    const area = checked.program!.areas.get('t7_proto_strict')!;
    const appSrc = generateTsAppCode(area, checked.program!, undefined, 'snake', {
      runtime: 'inline',
      runtime_roots: [],
      areas: {},
      imports: {},
    });
    const zodSrc = generateTsZodCode({
      area,
      program: checked.program!,
      options: { codec: { union_style: 'untagged' }, codegen: { json_schema_ids: true } },
    });
    const run = runTsGeneratedModule(
      { 't7_proto_strict.app.ts': appSrc, 't7_proto_strict.zod.ts': zodSrc },
      `import { decodeLiteralOrPlain, decodeIJsonValue, decodeSelector } from './t7_proto_strict.app.ts';
import { LiteralOrPlainWireSchema, IJsonValueWireSchema, IJsonObjectWireSchema, SelectorWireSchema } from './t7_proto_strict.zod.ts';
const d4 = { a: { b: { c: { d: "leaf" } } } };
const d6 = { a: { b: { c: { d: { e: { f: "deep" } } } } } };
console.log(JSON.stringify({
  appAt: decodeLiteralOrPlain({ "@value": "ok-1" }).ok,
  appAtBad: decodeLiteralOrPlain({ "@value": "bad space" }).ok,
  appCode: decodeLiteralOrPlain({ code: 200 }).ok,
  appCodeBad: decodeLiteralOrPlain({ code: 404 }).ok,
  appJson: decodeIJsonValue({ a: ["x", { b: "y" }] }).ok,
  appSel: decodeSelector({ exact: "root", refined_by: { exact: "leaf", refined_by: null } }).ok,
  zodAt: LiteralOrPlainWireSchema.safeParse({ "@value": "ok-1" }).success,
  zodJson: IJsonValueWireSchema.safeParse({ a: ["x", { b: "y" }] }).success,
  zodObjD4: IJsonObjectWireSchema.safeParse(d4).success,
  zodObjD6: IJsonObjectWireSchema.safeParse(d6).success,
  zodSel: SelectorWireSchema.safeParse({ exact: "root", refined_by: { exact: "leaf", refined_by: null } }).success,
}));`,
      { linkZod: true, runtime: 'bun', checkDeclarations: true },
    );
    expect(run.tscOk, run.tscOutput).toBe(true);
    expect(run.runStatus, run.stderr).toBe(0);
    expect(run.parsed).toEqual({
      appAt: true,
      appAtBad: false,
      appCode: true,
      appCodeBad: false,
      appJson: true,
      appSel: true,
      zodAt: true,
      zodJson: true,
      zodObjD4: true,
      zodObjD6: false,
      zodSel: true,
    });
  });

  test('18 optional omit fields emit zero TS2590 union explosion under tsc --strict (app + zod)', () => {
    const fields = Array.from({ length: 18 }, (_, i) => `  f${i}: Option<String>`).join('\n');
    const src = `
canon 0.9
area t7_wide_omit
codec with { option: "omit", tag_field: "type" }
record WideRec {
${fields}
}
type WideUnion = wide_a {
${fields}
} | wide_b { x: String }
`;
    const checked = checkInlineSpec(src, 't7_wide_omit.canon');
    expect(checked.errors).toEqual([]);
    const area = checked.program!.areas.get('t7_wide_omit')!;
    const appSrc = generateTsAppCode(area, checked.program!, undefined, 'snake', {
      runtime: 'inline',
      runtime_roots: [],
      areas: {},
      imports: {},
    });
    const zodSrc = generateTsZodCode({
      area,
      program: checked.program!,
      options: { codec: { option: 'omit', tag_field: 'type' } },
    });
    const run = runTsGeneratedModule(
      { 't7_wide_omit.app.ts': appSrc, 't7_wide_omit.zod.ts': zodSrc },
      `import { decodeWideRec, decodeWideUnion } from './t7_wide_omit.app.ts';
import { WideRecWireSchema, WideUnionWireSchema } from './t7_wide_omit.zod.ts';
const r = decodeWideRec({ f0: "hi", f17: "bye" });
const u = decodeWideUnion({ type: "wide_a", f1: "one" });
const z = WideRecWireSchema.safeParse({ f2: "two" });
const zu = WideUnionWireSchema.safeParse({ type: "wide_a", f3: "three" });
console.log(JSON.stringify({ appRec: r.ok, appUnion: u.ok, zodRec: z.success, zodUnion: zu.success ? (zu.data.type === "wide_a" ? zu.data.f3 : undefined) : undefined }));`,
      { linkZod: true, runtime: 'bun' },
    );
    expect(run.tscOk, run.tscOutput).toBe(true);
    expect(run.runStatus, run.stderr).toBe(0);
    expect(run.parsed).toEqual({ appRec: true, appUnion: true, zodRec: true, zodUnion: 'three' });
  });
});
