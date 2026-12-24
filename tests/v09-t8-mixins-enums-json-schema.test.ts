import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { format } from '../src/core/formatter.ts';
import { resolveWirePlan } from '../src/core/ir/wire-plan/index.ts';
import { generateJsonSchemaForArea } from '../src/targets/json-schema/emitter.ts';
import { generatePythonAppCode } from '../src/targets/python/app-emitter.ts';
import { generatePythonPydanticCode } from '../src/targets/python/pydantic-emitter.ts';
import { generateTsAppCode } from '../src/targets/ts/app-emitter.ts';
import { generateTsZodCode } from '../src/targets/ts/zod-emitter.ts';
import { checkInlineSpec, runPyGeneratedModule, runTsGeneratedModule } from './consolidation/observation-runner.ts';
import { ROOT, withTempWorkspace } from './dogfood-adapters/probe-helpers.ts';

function runSrcCli(args: readonly string[], cwd: string) {
  return spawnSync('bun', [join(ROOT, 'src', 'cli', 'bin.ts'), ...args], { cwd, encoding: 'utf8' });
}

describe('Track T8 — Structural Mixins, Numeric Enums, & Direct JSON Schema Draft 2020-12 Emitter', () => {
  test('structural record mixins (...MixIn) flatten local/transitive/generic/variant mixins, conjoin where, format cleanly, and reject E331–E333', () => {
    const src = `
canon 0.9
area t8_mixin
pub record IdMix {
  id: Int
}

pub record Base {
  id: Int
} where self.id > 0

pub record Timestamped<T> {
  created_at: T
}

pub record Audit {
  ...Base
  ...Timestamped<String>
  actor: String
} where len(self.actor) > 0

pub type Event = created {
  ...IdMix
  note: String
} | ping
`;
    const checked = checkInlineSpec(src, 't8_mixin.canon');
    expect(checked.errors).toEqual([]);
    expect(format(checked.ast!)).toContain('...Base');
    expect(format(checked.ast!)).toContain('...Timestamped<String>');

    const area = checked.program!.areas.get('t8_mixin')!;
    const auditTy = area.types.get('Audit')!.semType;
    expect(auditTy.kind === 'record' ? [...auditTy.fields.keys()] : []).toEqual(['id', 'created_at', 'actor']);

    const nonRec = checkInlineSpec(`canon 0.9\narea t8_e331\nenum E = a | b\nrecord R { ...E, x: Int }\n`, 't8_e331.canon');
    expect(nonRec.errors.some(d => d.code === 'E331')).toBe(true);

    const cyc = checkInlineSpec(`canon 0.9\narea t8_e332\nrecord A { ...B }\nrecord B { ...A }\n`, 't8_e332.canon');
    expect(cyc.errors.some(d => d.code === 'E332')).toBe(true);

    const dup = checkInlineSpec(`canon 0.9\narea t8_e333\nrecord M { x: Int }\nrecord R { ...M, x: String }\n`, 't8_e333.canon');
    expect(dup.errors.some(d => d.code === 'E333')).toBe(true);

    const varWhere = checkInlineSpec(
      `canon 0.9\narea t8_vw\nrecord W { id: Int } where self.id > 0\ntype U = v { ...W, note: String } | empty\n`,
      't8_vw.canon',
    );
    expect(varWhere.errors.some(d => d.code === 'E331')).toBe(true);
  });

  test('typed numeric enums (enum Name: Int) enforce value_of, intValue Ord, E334–E337, and WirePlan disjointness', () => {
    const src = `
canon 0.9
area t8_numenum
pub enum Bits: Int = b_64 = 64 | b_256 = 256 | b_128 = 128
  subset HighBits = b_256 | b_128
pub rule bits_val(b: Bits) -> Int because "Exact integer value." = value_of(b)
example "value_of and intValue ordering" because "b_128 < b_256 despite declaration order." {
  expect value_of(b_64) == 64
  expect value_of(b_256) == 256
  expect b_128 < b_256
  expect b_64 < b_128
}
`;
    const checked = checkInlineSpec(src, 't8_numenum.canon');
    expect(checked.errors).toEqual([]);
    const area = checked.program!.areas.get('t8_numenum')!;
    const subTy = area.types.get('HighBits')!.semType;
    expect(subTy.kind === 'subset' ? subTy.intValues?.get('b_256') : undefined).toBe(256);

    const e334 = checkInlineSpec(`canon 0.9\narea t8_e334\nenum S = a = 1 | b = 2\n`, 't8_e334.canon');
    expect(e334.errors.some(d => d.code === 'E334')).toBe(true);

    const e335 = checkInlineSpec(`canon 0.9\narea t8_e335\nenum N: Int = a = 1 | b\n`, 't8_e335.canon');
    expect(e335.errors.some(d => d.code === 'E335')).toBe(true);

    const e336 = checkInlineSpec(`canon 0.9\narea t8_e336\nenum N: Int = a = 8 | b = 8\n`, 't8_e336.canon');
    expect(e336.errors.some(d => d.code === 'E336')).toBe(true);

    const e337 = checkInlineSpec(
      `canon 0.9\narea t8_e337\nenum N: Int = p_1 = 1 | p_2 = 2 codec with { strip_prefix: "p_" }\n`,
      't8_e337.canon',
    );
    expect(e337.errors.some(d => d.code === 'E337')).toBe(true);

    const e337Var = checkInlineSpec(
      `canon 0.9\narea t8_e337v\nenum N: Int = p_1 = 1 | p_2 = 2 codec with { enum_variants: { p_1: "one" } }\n`,
      't8_e337v.canon',
    );
    expect(e337Var.errors.some(d => d.code === 'E337')).toBe(true);

    // WirePlan distinguishes numeric enum vs overlapping numeric enum subsets (E312)
    const overlap = checkInlineSpec(
      `canon 0.9\narea t8_wp\nenum A: Int = a1 = 1 | a2 = 2\nenum B: Int = b2 = 2 | b3 = 3\npub type U = left(A) | right(B) codec with { union_style: "untagged_exclusive" }\n`,
      't8_wp.canon',
    );
    const wp = resolveWirePlan(overlap.program!.areas.get('t8_wp')!, overlap.program!);
    expect((wp.diagnostics ?? []).some(d => d.code === 'E312')).toBe(true);
  });

  test('direct JSON Schema Draft 2020-12 emitter lowers numeric enums, ..rest, rec depth unroll vs cyclic_ref', () => {
    const src = `
canon 0.9
area t8_js
pub enum Bits: Int = b_64 = 64 | b_256 = 256 | b_128 = 128
pub type SafeKey = String(pattern: "^[a-z_]+$")
pub type Tags = Set<SafeKey>
pub record Mixed {
  bits: Bits
  tags: Tags
  ..extra: Map<SafeKey, Int>
}
pub rec record Node depth 3 {
  val: Int
  kids: List<Node>
}
`;
    const checked = checkInlineSpec(src, 't8_js.canon');
    expect(checked.errors).toEqual([]);
    const area = checked.program!.areas.get('t8_js')!;

    const unrolled = generateJsonSchemaForArea(area, checked.program!);
    expect(unrolled.$schema).toBe('https://json-schema.org/draft/2020-12/schema');
    const defs = unrolled.$defs as Record<string, Record<string, unknown>>;
    expect(defs.Bits).toEqual({ type: 'integer', enum: [64, 256, 128] });
    expect(JSON.stringify(defs.Tags)).toContain('"uniqueItems":true');
    expect(JSON.stringify(defs.Mixed)).toContain('"propertyNames"');
    expect(JSON.stringify(defs.Mixed)).toContain('"additionalProperties"');
    // Unrolled rec depth 3 emits finite Node_d3 -> ... -> Node_d0 with maxItems: 0 at leaf
    expect(defs.Node_d3 ?? defs.Node).toBeDefined();
    expect(defs.Node_d0).toBeDefined();
    expect(JSON.stringify(defs.Node_d0)).toContain('"maxItems":0');

    const cyclic = generateJsonSchemaForArea(area, checked.program!, { json_schema_recursion: 'cyclic_ref' });
    const cdefs = cyclic.$defs as Record<string, Record<string, unknown>>;
    expect(cdefs.Node).toBeDefined();
    expect(JSON.stringify(cdefs.Node)).toContain('"#/$defs/Node"');
  });

  test('predicate lowering handles grid, list_all, list_any, list_count, not list_any, implies, and strict E338 / best_effort x-meta', () => {
    const src = `
canon 0.9
area t8_pred
pub enum Level = low | high
pub grid allow_pair(a: Level, b: Bool) -> Bool because "Grid check." {
  | a    | b     | => allowed |
  | low  | true  | => true    |
  | high | false | => true    |
  | low  | false | => false   |
  | high | true  | => false   |
}
pub record PredRec {
  a: Level
  b: Bool
  xs: List<Int>
  flag: Option<String>
  note: Option<String>
} where allow_pair(self.a, self.b)
  and list_all(self.xs, fn(x: Int) => x >= 0)
  and list_any(self.xs, fn(x: Int) => x >= 5)
  and list_count(self.xs, fn(x: Int) => x >= 1) >= 2
  and (not list_any(self.xs, fn(x: Int) => x == 99))
  and (self.flag != none implies self.note != none)
`;
    const checked = checkInlineSpec(src, 't8_pred.canon');
    expect(checked.errors).toEqual([]);
    const area = checked.program!.areas.get('t8_pred')!;
    const doc = generateJsonSchemaForArea(area, checked.program!);
    const predStr = JSON.stringify((doc.$defs as Record<string, unknown>).PredRec);
    expect(predStr).toContain('"oneOf"');
    expect(predStr).toContain('"items"');
    expect(predStr).toContain('"contains"');
    expect(predStr).toContain('"minContains"');
    expect(predStr).toContain('"maxContains":0');
    expect(predStr).toContain('"not":{"type":"null"}');
    expect(predStr).not.toContain('"dependentRequired"');

    // Under option: "omit", `flag != none implies note != none` lowers to `dependentRequired`
    const omitDepSrc = `
canon 0.9
area t8_dep_omit
  codec with { option: "omit" }
pub record DepOmit { flag: Option<String>, note: Option<String> }
  where self.flag != none implies self.note != none
`;
    const omitDepChk = checkInlineSpec(omitDepSrc, 't8_dep_omit.canon');
    expect(omitDepChk.errors).toEqual([]);
    const omitDepDoc = generateJsonSchemaForArea(omitDepChk.program!.areas.get('t8_dep_omit')!, omitDepChk.program!, {
      json_schema: 'strict',
    });
    expect((omitDepDoc.$defs as Record<string, Record<string, unknown>>).DepOmit?.dependentRequired).toEqual({ flag: ['note'] });

    // Residual handling: best_effort emits x-canon-residual-refinements; strict throws E338
    const resSrc = `
canon 0.9
area t8_res
pub record WithRes {
  a: Int
  b: Int
} where (self.a * self.b) == 12
`;
    const resChk = checkInlineSpec(resSrc, 't8_res.canon');
    expect(resChk.errors).toEqual([]);
    const resArea = resChk.program!.areas.get('t8_res')!;

    const bestEffort = generateJsonSchemaForArea(resArea, resChk.program!, { json_schema: 'best_effort' });
    expect(JSON.stringify((bestEffort.$defs as Record<string, unknown>).WithRes)).toContain('x-canon-residual-refinements');

    expect(() => generateJsonSchemaForArea(resArea, resChk.program!, { json_schema: 'strict' })).toThrow(/E338/);

    // Sequential priority-match lowering negates earlier arm guards before fallback wildcard arm
    const seqSrc = `
canon 0.9
area t8_seq
pub enum Level = low | high
pub record SeqRec { a: Level, b: Bool } where match by priority self.a { | low => not self.b | _ => true }
`;
    const seqChk = checkInlineSpec(seqSrc, 't8_seq.canon');
    expect(seqChk.errors).toEqual([]);
    const seqDoc = generateJsonSchemaForArea(seqChk.program!.areas.get('t8_seq')!, seqChk.program!);
    expect(JSON.stringify((seqDoc.$defs as Record<string, unknown>).SeqRec)).toContain('"not"');

    // Set<T> size(...) lowers to minItems/maxItems with zero residuals even under strict mode
    const sizeSrc = `
canon 0.9
area t8_size
pub type NonEmptySet = Set<String> where size(self) >= 1
pub record Batch { commitments: Set<String> } where size(self.commitments) >= 16
`;
    const sizeChk = checkInlineSpec(sizeSrc, 't8_size.canon');
    expect(sizeChk.errors).toEqual([]);
    const sizeDoc = generateJsonSchemaForArea(sizeChk.program!.areas.get('t8_size')!, sizeChk.program!, { json_schema: 'strict' });
    const sizeDefs = sizeDoc.$defs as Record<string, Record<string, unknown>>;
    expect(sizeDefs.NonEmptySet?.minItems).toBe(1);
    expect(sizeDefs.NonEmptySet?.uniqueItems).toBe(true);
    expect(sizeDefs.NonEmptySet?.['x-canon-residual-refinements']).toBeUndefined();
    const batchCommitments = (sizeDefs.Batch?.properties as Record<string, Record<string, unknown>>)?.commitments;
    expect(batchCommitments?.minItems).toBe(16);
    expect(batchCommitments?.uniqueItems).toBe(true);
    expect(sizeDefs.Batch?.['x-canon-residual-refinements']).toBeUndefined();

    // Option<Enum> equality/inequality with some(lit) lowers cleanly under strict mode + camel/omit/enum_variants
    const optSrc = `
canon 0.9
area t8_opt_some
  codec with { field_case: "camel", option: "omit" }
pub enum Stance = stance_proposed | stance_accepted
  codec with { enum_variants: { stance_proposed: "proposed", stance_accepted: "accepted" } }
pub record Claim { object_by: Option<String>, stance: Option<Stance> }
  where self.object_by != none implies self.stance == some(stance_proposed)
pub record NotProposed { stance: Option<Stance> }
  where self.stance != some(stance_proposed)
`;
    const optChk = checkInlineSpec(optSrc, 't8_opt_some.canon');
    expect(optChk.errors).toEqual([]);
    const optDoc = generateJsonSchemaForArea(optChk.program!.areas.get('t8_opt_some')!, optChk.program!, { json_schema: 'strict' });
    const optDefs = optDoc.$defs as Record<string, Record<string, unknown>>;
    expect(optDefs.Claim?.if).toEqual({ required: ['objectBy'] });
    expect(optDefs.Claim?.then).toEqual({ required: ['stance'], properties: { stance: { const: 'proposed' } } });
    expect(optDefs.Claim?.['x-canon-residual-refinements']).toBeUndefined();
    expect(optDefs.NotProposed?.not).toEqual({ required: ['stance'], properties: { stance: { const: 'proposed' } } });
    expect(optDefs.NotProposed?.['x-canon-residual-refinements']).toBeUndefined();

    // size(self.<restField>) adjusts parent minProperties/maxProperties; standalone Map<K,V> uses [K, V] 2-tuples
    const restMapSrc = `
canon 0.9
area t8_rest_map
pub record Ext {
  id: String
  ..extra: Map<String, Int>
} where size(self.extra) >= 1 and size(self.extra) <= 3
pub type IntMap = Map<Int, String>
pub type NonEmptyMap = Map<String, Int> where size(self) >= 1 and size(self) <= 4
`;
    const rmChk = checkInlineSpec(restMapSrc, 't8_rest_map.canon');
    expect(rmChk.errors).toEqual([]);
    const rmDoc = generateJsonSchemaForArea(rmChk.program!.areas.get('t8_rest_map')!, rmChk.program!, { json_schema: 'strict' });
    const rmDefs = rmDoc.$defs as Record<string, Record<string, unknown>>;
    expect(rmDefs.Ext?.minProperties).toBe(2);
    expect(rmDefs.Ext?.maxProperties).toBe(4);
    expect((rmDefs.Ext?.properties as Record<string, unknown>)?.extra).toBeUndefined();
    expect(rmDefs.IntMap).toEqual({
      type: 'array',
      items: { type: 'array', prefixItems: [{ type: 'integer' }, { type: 'string' }], items: false, minItems: 2, maxItems: 2 },
    });
    expect(rmDefs.NonEmptyMap?.minItems).toBe(1);
    expect(rmDefs.NonEmptyMap?.maxItems).toBe(4);
    expect(rmDefs.NonEmptyMap?.minProperties).toBeUndefined();
    expect(rmDefs.NonEmptyMap?.maxProperties).toBeUndefined();

    // Multiple conjoined implies clauses (including via mixin) and multiple contains clauses stay atomically paired
    const coupledSrc = `
canon 0.9
area t8_coupled
  codec with { field_case: "camel", option: "omit" }
pub enum Stance = stance_proposed | stance_accepted
  codec with { enum_variants: { stance_proposed: "proposed", stance_accepted: "accepted" } }
record BaseImplies { a: Option<String>, b: Option<String> }
  where self.a != none implies self.b == some("x")
pub record MultiImplies {
  ...BaseImplies
  object_by: Option<String>
  stance: Option<Stance>
  xs: List<Int>
} where (self.object_by != none implies self.stance == some(stance_proposed))
    and list_any(self.xs, fn(x: Int) => x >= 10)
    and list_count(self.xs, fn(x: Int) => x >= 1) >= 2
    and (not list_any(self.xs, fn(x: Int) => x == 99))
`;
    const cChk = checkInlineSpec(coupledSrc, 't8_coupled.canon');
    expect(cChk.errors).toEqual([]);
    const cDoc = generateJsonSchemaForArea(cChk.program!.areas.get('t8_coupled')!, cChk.program!, { json_schema: 'strict' });
    const mi = (cDoc.$defs as Record<string, Record<string, unknown>>).MultiImplies!;
    expect(mi['x-canon-residual-refinements']).toBeUndefined();
    // Every if/then pair lives inside the same schema object (no orphan { if } or { then } in allOf).
    const allCondObjs = [mi, ...((mi.allOf as Record<string, unknown>[] | undefined) ?? [])].filter(
      o => 'if' in o || 'then' in o || 'else' in o,
    );
    expect(allCondObjs.length).toBe(2);
    for (const cObj of allCondObjs) {
      expect('if' in cObj && 'then' in cObj).toBe(true);
    }
    const evalIfThen = (obj: Record<string, unknown>, doc: Record<string, unknown>): boolean => {
      const checkSub = (sub: Record<string, unknown>): boolean => {
        if (Array.isArray(sub.required) && !sub.required.every(k => Object.hasOwn(doc, String(k)))) return false;
        if (typeof sub.properties === 'object' && sub.properties !== null) {
          for (const [pk, pv] of Object.entries(sub.properties as Record<string, Record<string, unknown>>)) {
            if (Object.hasOwn(doc, pk) && 'const' in pv && doc[pk] !== pv.const) return false;
          }
        }
        return true;
      };
      return !checkSub(obj.if as Record<string, unknown>) || checkSub(obj.then as Record<string, unknown>);
    };
    const validDoc = { a: 'yes', b: 'x', objectBy: 'alice', stance: 'proposed', xs: [1, 10] };
    const badFirst = { a: 'yes', b: 'wrong', objectBy: 'alice', stance: 'proposed', xs: [1, 10] };
    const badSecond = { a: 'yes', b: 'x', objectBy: 'alice', stance: 'accepted', xs: [1, 10] };
    expect(allCondObjs.every(cObj => evalIfThen(cObj, validDoc))).toBe(true);
    expect(allCondObjs.every(cObj => evalIfThen(cObj, badFirst))).toBe(false);
    expect(allCondObjs.every(cObj => evalIfThen(cObj, badSecond))).toBe(false);
    // Every contains clause on xs stays paired with its own minContains / maxContains.
    const xsSchema = (mi.properties as Record<string, Record<string, unknown>>).xs!;
    const allContainsObjs = [xsSchema, ...((xsSchema.allOf as Record<string, unknown>[] | undefined) ?? [])].filter(
      o => 'contains' in o || 'minContains' in o || 'maxContains' in o,
    );
    expect(allContainsObjs.length).toBe(3);
    for (const cObj of allContainsObjs) {
      expect('contains' in cObj && ('minContains' in cObj || 'maxContains' in cObj)).toBe(true);
    }
    expect(allContainsObjs.some(o => o.minContains === 1 && (o.contains as Record<string, unknown>).minimum === 10)).toBe(true);
    expect(allContainsObjs.some(o => o.minContains === 2 && (o.contains as Record<string, unknown>).minimum === 1)).toBe(true);
    expect(allContainsObjs.some(o => o.maxContains === 0 && (o.contains as Record<string, unknown>).const === 99)).toBe(true);
  });

  test('CLI canon codegen --target json-schema writes valid parseable Draft 2020-12 schema file', () => {
    withTempWorkspace(
      't8-cli-js',
      {
        'canon.toml': `[project]\nspecs_dir = "specs"\ngen_dir = "gen"\n`,
        'specs/cli_js.canon': `
canon 0.9
area cli_js
pub enum Code: Int = c_ok = 200 | c_err = 500
pub record Reply { code: Code, msg: String(pattern: "^[A-Za-z ]+$") }
`,
      },
      dir => {
        const res = runSrcCli(['codegen', '--target', 'json-schema', '--out-dir', 'out'], dir);
        expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
        const outFile = join(dir, 'out', 'cli_js.schema.json');
        expect(existsSync(outFile)).toBe(true);
        const parsed = JSON.parse(readFileSync(outFile, 'utf8')) as { $schema?: string; $defs?: Record<string, unknown> };
        expect(parsed.$schema).toBe('https://json-schema.org/draft/2020-12/schema');
        expect(parsed.$defs?.Code).toEqual({ type: 'integer', enum: [200, 500] });
        expect(JSON.stringify(parsed.$defs?.Reply)).toContain('"pattern":"^[A-Za-z ]+$"');

        const chk = runSrcCli(['codegen', '--target', 'json-schema', '--out-dir', 'out', '--check'], dir);
        expect(chk.status, `${chk.stdout}\n${chk.stderr}`).toBe(0);
      },
    );
  });

  test('TS app + Zod + tsc --strict: mixins (flat interface + conjoined where) and numeric enums (zero enum keyword, Int values, Ord)', () => {
    const src = `
canon 0.9
area t8_ts
pub record Stamp {
  created_at: String
} where len(self.created_at) > 0
pub record AuditItem {
  ...Stamp
  id: Int
}
pub enum BucketSize: Int = b_256 = 256 | b_64 = 64 | b_1024 = 1024
  subset SmallBucket = b_64 | b_256
pub rule bucket_val(b: BucketSize) -> Int because "Exact int value." = value_of(b)
pub rule is_smaller(a: BucketSize, b: BucketSize) -> Bool because "Numeric order." = a < b
`;
    const checked = checkInlineSpec(src, 't8_ts.canon');
    expect(checked.errors).toEqual([]);
    const area = checked.program!.areas.get('t8_ts')!;

    const tsApp = generateTsAppCode(area, checked.program!, undefined, 'snake', {
      runtime: 'inline',
      int: 'number',
      runtime_roots: [],
      areas: {},
      imports: {},
    });
    expect(tsApp).not.toMatch(/\benum\s+BucketSize\b/);
    expect(tsApp).toContain('BUCKET_SIZE');
    expect(tsApp).toContain('BUCKET_SIZE_MEMBERS');

    const tsRun = runTsGeneratedModule(
      { 't8_ts.ts': tsApp },
      `import { BUCKET_SIZE, bucket_val, is_smaller, decodeBucketSize, decodeAuditItem } from './t8_ts.ts';
console.log(JSON.stringify({
  b64: bucket_val(BUCKET_SIZE.b_64),
  smaller: is_smaller(BUCKET_SIZE.b_64, BUCKET_SIZE.b_256),
  okNum: decodeBucketSize(64).ok,
  badStr: decodeBucketSize("64").ok,
  badNum: decodeBucketSize(65).ok,
  badBool: decodeBucketSize(true).ok,
  evOk: decodeAuditItem({ created_at: "2026-01-01T00:00:00Z", id: 1 }).ok,
  evBad: decodeAuditItem({ created_at: "", id: 1 }).ok,
}));`,
    );
    expect(tsRun.tscOk, tsRun.tscOutput).toBe(true);
    expect(tsRun.runStatus, tsRun.stderr).toBe(0);
    expect(tsRun.parsed).toEqual({
      b64: 64,
      smaller: true,
      okNum: true,
      badStr: false,
      badNum: false,
      badBool: false,
      evOk: true,
      evBad: false,
    });

    const zodSrc = generateTsZodCode({ area, program: checked.program! });
    const zodRun = runTsGeneratedModule(
      { 't8_ts.zod.ts': zodSrc },
      `import { z } from 'zod';
import { BucketSizeWireSchema } from './t8_ts.zod.ts';
console.log(JSON.stringify({
  js: z.toJSONSchema(BucketSizeWireSchema, { target: "draft-2020-12" }),
  ok: BucketSizeWireSchema.safeParse(64).success,
  badStr: BucketSizeWireSchema.safeParse("64").success,
  badBool: BucketSizeWireSchema.safeParse(true).success,
}));`,
      { linkZod: true },
    );
    expect(zodRun.tscOk, zodRun.tscOutput).toBe(true);
    expect(zodRun.runStatus, zodRun.stderr).toBe(0);
    const zp = zodRun.parsed as { js: Record<string, unknown>; ok: boolean; badStr: boolean; badBool: boolean };
    expect(zp.js).toEqual({ $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'integer', enum: [256, 64, 1024] });
    expect(zp.ok).toBe(true);
    expect(zp.badStr).toBe(false);
    expect(zp.badBool).toBe(false);
  });

  test('Python app + Pydantic v2: defaulted mixin + required local field and numeric IntEnum (rejects bool)', () => {
    const src = `
canon 0.9
area t8_py
pub record Meta {
  note: Option<String>
}
pub record Entry {
  ...Meta
  id: Int
}
pub enum BucketSize: Int = b_256 = 256 | b_64 = 64 | b_1024 = 1024
pub rule bucket_val(b: BucketSize) -> Int because "Exact int value." = value_of(b)
pub rule is_smaller(a: BucketSize, b: BucketSize) -> Bool because "Numeric order." = a < b
`;
    const checked = checkInlineSpec(src, 't8_py.canon');
    expect(checked.errors).toEqual([]);
    const area = checked.program!.areas.get('t8_py')!;

    const pyApp = generatePythonAppCode({ area, program: checked.program! });
    const appRun = runPyGeneratedModule(
      { 't8_py.py': pyApp },
      `import json, t8_py as m
print(json.dumps({
  "b64": m.bucket_val(64),
  "smaller": m.is_smaller(64, 256),
  "okNum": m.decode_bucketsize(64).ok,
  "badStr": m.decode_bucketsize("64").ok,
  "badBool": m.decode_bucketsize(True).ok,
  "entryOk": m.decode_entry({"note": None, "id": 1}).ok,
}))`,
    );
    expect(appRun.compileOk, appRun.compileOutput).toBe(true);
    expect(appRun.runStatus, appRun.stderr).toBe(0);
    expect(appRun.parsed).toEqual({ b64: 64, smaller: true, okNum: true, badStr: false, badBool: false, entryOk: true });

    const pydSrc = generatePythonPydanticCode({ area, program: checked.program! });
    const pydRun = runPyGeneratedModule(
      { 't8_py_pyd.py': pydSrc },
      `import json
from pydantic import TypeAdapter, ValidationError
import t8_py_pyd as m
ta = TypeAdapter(m.BucketSize)
def ok_b(v):
    try:
        ta.validate_python(v)
        return True
    except ValidationError:
        return False
print(json.dumps({
  "okNum": ok_b(64),
  "badStr": ok_b("64"),
  "badBool": ok_b(True),
  "entryOk": m.Entry.model_validate({"note": None, "id": 1}).id == 1,
}))`,
      { requireModules: ['pydantic'] },
    );
    expect(pydRun.compileOk, pydRun.compileOutput).toBe(true);
    expect(pydRun.runStatus, pydRun.stderr).toBe(0);
    expect(pydRun.parsed).toEqual({ okNum: true, badStr: false, badBool: false, entryOk: true });
  });

  test('Gate G7 parity: numeric enum defaults, ownerFallback isolation, and untagged union defaults (TS + Python)', () => {
    const src = `
canon 0.9
area g7_par
pub enum Size: Int = s_64 = 64 | s_256 = 256
pub record Cfg {
  retry_count: Int
}
pub type UntaggedVal = u_flag | u_num(Int) | u_cfg { cfg: Cfg }
  codec with { union_style: "untagged" }
pub type KwTagUnion =
  | k_one {
      size: Size = s_64
      cfg: Cfg = Cfg { retry_count: 3 }
      uv: UntaggedVal = u_flag
      un: UntaggedVal = u_num(7)
    }
  | k_two { label: String }
  codec with { field_case: "camel" }
`;
    const checked = checkInlineSpec(src, 'g7_par.canon');
    expect(checked.errors).toEqual([]);
    const area = checked.program!.areas.get('g7_par')!;

    const tsApp = generateTsAppCode(area, checked.program!, undefined, 'snake', {
      runtime: 'inline',
      int: 'number',
      runtime_roots: [],
      areas: {},
      imports: {},
    });
    const tsZod = generateTsZodCode({ area, program: checked.program! });
    const tsRun = runTsGeneratedModule(
      { 'g7_par.app.ts': tsApp, 'g7_par.zod.ts': tsZod },
      `import { decodeKwTagUnion } from './g7_par.app.ts';
import { KwTagUnionWireSchema } from './g7_par.zod.ts';
const appRes = decodeKwTagUnion({ tag: 'k_one' });
const zodRes = KwTagUnionWireSchema.safeParse({ tag: 'k_one' });
console.log(JSON.stringify({
  appOk: appRes.ok,
  appVal: appRes.ok ? appRes.value : null,
  zodOk: zodRes.success,
  zodVal: zodRes.success ? zodRes.data : null,
}));`,
      { linkZod: true },
    );
    expect(tsRun.tscOk, tsRun.tscOutput).toBe(true);
    expect(tsRun.runStatus, tsRun.stderr).toBe(0);
    expect(tsRun.parsed).toEqual({
      appOk: true,
      appVal: { tag: 'k_one', size: 64, cfg: { retry_count: 3 }, uv: 'u_flag', un: 7 },
      zodOk: true,
      zodVal: { tag: 'k_one', size: 64, cfg: { retry_count: 3 }, uv: 'u_flag', un: 7 },
    });

    const pydSrc = generatePythonPydanticCode({ area, program: checked.program! });
    const pydRun = runPyGeneratedModule(
      { 'g7_par_pyd.py': pydSrc },
      `import json
from pydantic import TypeAdapter
import g7_par_pyd as m
ta = TypeAdapter(m.KwTagUnion)
v = ta.validate_python({"tag": "k_one"})
print(json.dumps({
  "size": int(v.size),
  "cfg": v.cfg.model_dump(),
  "uv": v.uv,
  "un": v.un,
}))`,
      { requireModules: ['pydantic'] },
    );
    expect(pydRun.compileOk, pydRun.compileOutput).toBe(true);
    expect(pydRun.runStatus, pydRun.stderr).toBe(0);
    expect(pydRun.parsed).toEqual({ size: 64, cfg: { retry_count: 3 }, uv: 'u_flag', un: 7 });
  });
});
