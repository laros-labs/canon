import { describe, expect, test } from 'bun:test';
import {
  canonicalSemanticKey,
  checkProgram,
  checkUniqueSemanticMapKeys,
  decimalFixedWireRegexSource,
  mapKeyModeSpec,
  parse,
  parseAstCodecOpts,
  parseJsonSchemaCodegenConfig,
  parseManifestCodecConfig,
  parsePythonFamilyCodegenConfig,
  resolveWirePlan,
  type CanonValue,
  type Expr,
} from '../src/core/index.ts';
import { resolveAreaAppCodec } from '../src/core/app-codec.ts';

function compileArea(src: string, file = 'wave4_wire.canon') {
  const parsed = parse(src, file, { checkFileName: false });
  expect(parsed.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  const checked = checkProgram([{ file, ast: parsed.ast! }]);
  expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  const area = checked.program.areas.get(parsed.ast!.area.name.name)!;
  return { program: checked.program, area };
}

describe('v0.9 wave4 config codec & python family config', () => {
  test('[codegen.json-schema] parses and validates json_schema and json_schema_recursion (and [codec] rejects them)', () => {
    const cfg = parseJsonSchemaCodegenConfig({
      out_dir: 'schemas',
      json_schema: 'strict',
      json_schema_recursion: 'cyclic_ref',
    });
    expect(cfg.out_dir).toBe('schemas');
    expect(cfg.json_schema).toBe('strict');
    expect(cfg.json_schema_recursion).toBe('cyclic_ref');

    const bestEffort = parseJsonSchemaCodegenConfig({ json_schema: 'best_effort', json_schema_recursion: 'unroll' });
    expect(bestEffort.json_schema).toBe('best_effort');
    expect(bestEffort.json_schema_recursion).toBe('unroll');

    expect(() => parseJsonSchemaCodegenConfig({ json_schema: 'loose' })).toThrow(/codegen\.json-schema\.json_schema/);
    expect(() => parseJsonSchemaCodegenConfig({ json_schema: 123 })).toThrow(/codegen\.json-schema\.json_schema/);
    expect(() => parseJsonSchemaCodegenConfig({ json_schema_recursion: 'infinite' })).toThrow(/codegen\.json-schema\.json_schema_recursion/);
    expect(() => parseManifestCodecConfig({ json_schema: 'strict' })).toThrow(/codec\.json_schema/);
    expect(() => parseManifestCodecConfig({ json_schema_recursion: 'cyclic_ref' })).toThrow(/codec\.json_schema_recursion/);
  });

  test('variant-only tag_field override is preserved by parseAstCodecOpts', () => {
    const { area } = compileArea(`canon 1.0
area variant_tag
pub type Choice =
  | a { x: Int }
  | b { y: String }
  codec with { variants: { a: { tag_field: "disc" } } }
`);
    const entry = area.types.get('Choice')!;
    const parsed = parseAstCodecOpts(entry.codecOpts);
    expect(parsed.variants?.a).toBeDefined();
    expect(parsed.variants?.a?.tag_field).toBe('disc');
    expect(parsed.variants?.a?.tag).toBe('a');
  });

  test('[codegen.python] parses and validates adapter_out_dir, exports, enum_strip_prefix, enum_prefixes (rejecting dead keys)', () => {
    const cfg = parsePythonFamilyCodegenConfig({
      features: ['app', 'validator', 'adapter'],
      out_dir: 'gen/py',
      adapter_out_dir: 'gen/py_adapters',
      exports: 'pub_only',
      enum_strip_prefix: true,
      enum_prefixes: { Status: 'status_', Priority: 'prio_' },
    });
    expect(cfg.adapter_out_dir).toBe('gen/py_adapters');
    expect(cfg.exports).toBe('pub_only');
    expect(cfg.enum_strip_prefix).toBe(true);
    expect(cfg.enum_prefixes).toEqual({ Status: 'status_', Priority: 'prio_' });

    expect(() => parsePythonFamilyCodegenConfig({ one_of: true })).toThrow(/codegen\.python\.one_of/);
    expect(() => parsePythonFamilyCodegenConfig({ json_schema_ids: true })).toThrow(/codegen\.python\.json_schema_ids/);
    expect(() => parsePythonFamilyCodegenConfig({ pub_only: true })).toThrow(/codegen\.python\.pub_only/);
    expect(() => parsePythonFamilyCodegenConfig({ enum_strip_prefix: 1 })).toThrow(/codegen\.python\.enum_strip_prefix/);
    expect(() => parsePythonFamilyCodegenConfig({ adapter_out_dir: '../escape' })).toThrow(/codegen\.python\.adapter_out_dir/);
    expect(() => parsePythonFamilyCodegenConfig({ adapter_out_dir: 42 })).toThrow(/codegen\.python\.adapter_out_dir/);
    expect(() => parsePythonFamilyCodegenConfig({ enum_prefixes: { Status: 99 } })).toThrow(/codegen\.python\.enum_prefixes/);
  });
});

describe('v0.9 wave4 WirePlan enhancements', () => {
  test('mapKeyModeSpec recurses across set, record (wire names), interval, result, and union', () => {
    const { area, program } = compileArea(`canon 1.0
area key_modes
  codec with { field_case: "camel", temporal: "iso_string" }

pub record PriceKey {
  unit_price: Decimal(10, 2)
  created_at: Timestamp
  label: String
}

pub type AmountOrTs =
  | amt(Decimal(10, 2))
  | pair(Int, Timestamp)
  | named { line_total: Decimal(10, 2), note: String }
  | empty

pub record Holder {
  s_int: Set<Int>
  s_dec: Set<Decimal(10, 2)>
  iv_dec: Interval<Decimal(10, 2)>
  iv_int: Interval<Int>
  res_dec: Result<Decimal(10, 2), String>
  res_int: Result<Int, String>
}
`);
    const meta = resolveAreaAppCodec(area, undefined, 'typescript', program);
    const holder = area.types.get('Holder')!.semType;
    expect(holder.kind).toBe('record');
    if (holder.kind !== 'record') return;

    expect(mapKeyModeSpec(holder.fields.get('s_int')!, meta, meta.areaCodec)).toEqual({ set: 'default' });
    expect(mapKeyModeSpec(holder.fields.get('s_dec')!, meta, meta.areaCodec)).toEqual({ set: 'decimal' });
    expect(mapKeyModeSpec(holder.fields.get('iv_dec')!, meta, meta.areaCodec)).toEqual({ interval: 'decimal' });
    expect(mapKeyModeSpec(holder.fields.get('iv_int')!, meta, meta.areaCodec)).toBe('default');
    expect(mapKeyModeSpec(holder.fields.get('res_dec')!, meta, meta.areaCodec)).toEqual({ result: { ok: 'decimal', err: 'default' } });
    expect(mapKeyModeSpec(holder.fields.get('res_int')!, meta, meta.areaCodec)).toBe('default');

    const priceKey = area.types.get('PriceKey')!.semType;
    expect(mapKeyModeSpec(priceKey, meta, meta.areaCodec)).toEqual({ record: { createdAt: 'timestamp', unitPrice: 'decimal' } });
    expect(mapKeyModeSpec(priceKey, meta, { ...meta.areaCodec, fields: { unit_price: 'amt_wire' } })).toEqual({
      record: { amt_wire: 'decimal', createdAt: 'timestamp' },
    });

    const unionType = area.types.get('AmountOrTs')!.semType;
    expect(mapKeyModeSpec(unionType, meta, meta.areaCodec)).toEqual({
      union: { amt: 'decimal', named: { record: { lineTotal: 'decimal' } }, pair: { tuple: ['default', 'timestamp'] } },
    });
  });

  test('canonicalSemanticKey sorts set/map/record entries and normalizes nested decimal/timestamp values', () => {
    const decA: CanonValue = { kind: 'decimal', mantissa: 150n, scale: 2 };
    const decB: CanonValue = { kind: 'decimal', mantissa: 15n, scale: 1 };
    const negZero: CanonValue = { kind: 'decimal', mantissa: 0n, scale: 2 };
    const posZero: CanonValue = { kind: 'decimal', mantissa: 0n, scale: 0 };
    const ts: CanonValue = { kind: 'timestamp', ticks: 1_700_000_000_000n };

    const set1: CanonValue = { kind: 'set', elements: [decA, negZero] };
    const set2: CanonValue = { kind: 'set', elements: [posZero, decB] };
    expect(canonicalSemanticKey(set1)).toBe(canonicalSemanticKey(set2));

    const rec1: CanonValue = {
      kind: 'record',
      fields: [
        { name: 'z', value: { kind: 'option', value: decA } },
        { name: 'a', value: { kind: 'result', ok: true, value: ts } },
      ],
    };
    const rec2: CanonValue = {
      kind: 'record',
      fields: [
        { name: 'a', value: { kind: 'result', ok: true, value: ts } },
        { name: 'z', value: { kind: 'option', value: decB } },
      ],
    };
    expect(canonicalSemanticKey(rec1)).toBe(canonicalSemanticKey(rec2));

    const map1: CanonValue = {
      kind: 'map',
      entries: [
        { key: { kind: 'string', value: 'b' }, value: decA },
        { key: { kind: 'string', value: 'a' }, value: negZero },
      ],
    };
    const map2: CanonValue = {
      kind: 'map',
      entries: [
        { key: { kind: 'string', value: 'a' }, value: posZero },
        { key: { kind: 'string', value: 'b' }, value: decB },
      ],
    };
    expect(canonicalSemanticKey(map1)).toBe(canonicalSemanticKey(map2));

    const dup = checkUniqueSemanticMapKeys([
      [rec1, { kind: 'int', value: 1n }],
      [rec2, { kind: 'int', value: 1n }],
    ]);
    expect(dup.ok).toBe(false);
  });

  test('decimalFixedWireRegexSource enforces exact precision for S=0, P=S, P>S>0, and allowOptionalFraction', () => {
    const r10 = new RegExp(decimalFixedWireRegexSource(1, 0));
    expect(r10.test('0')).toBe(true);
    expect(r10.test('-9')).toBe(true);
    expect(r10.test('10')).toBe(false);
    expect(r10.test('1.0')).toBe(false);

    const r40 = new RegExp(decimalFixedWireRegexSource(4, 0));
    expect(r40.test('0')).toBe(true);
    expect(r40.test('-9999')).toBe(true);
    expect(r40.test('10000')).toBe(false);
    expect(r40.test('01')).toBe(false);

    const r22 = new RegExp(decimalFixedWireRegexSource(2, 2));
    expect(r22.test('0.00')).toBe(true);
    expect(r22.test('-0.00')).toBe(true);
    expect(r22.test('0.99')).toBe(true);
    expect(r22.test('1.00')).toBe(false);
    expect(r22.test('0.5')).toBe(false);
    expect(r22.test('0')).toBe(false);

    const r22Opt = new RegExp(decimalFixedWireRegexSource(2, 2, true));
    expect(r22Opt.test('0')).toBe(true);
    expect(r22Opt.test('-0')).toBe(true);
    expect(r22Opt.test('0.5')).toBe(true);
    expect(r22Opt.test('-0.50')).toBe(true);
    expect(r22Opt.test('1')).toBe(false);
    expect(r22Opt.test('1.0')).toBe(false);
    expect(r22Opt.test('0.123')).toBe(false);

    const r42 = new RegExp(decimalFixedWireRegexSource(4, 2));
    expect(r42.test('0.00')).toBe(true);
    expect(r42.test('-0.00')).toBe(true);
    expect(r42.test('99.99')).toBe(true);
    expect(r42.test('-99.99')).toBe(true);
    expect(r42.test('100.00')).toBe(false);
    expect(r42.test('01.00')).toBe(false);
    expect(r42.test('12.3')).toBe(false);
    expect(r42.test('12')).toBe(false);

    const r42Opt = new RegExp(decimalFixedWireRegexSource(4, 2, true));
    expect(r42Opt.test('0')).toBe(true);
    expect(r42Opt.test('-0')).toBe(true);
    expect(r42Opt.test('99')).toBe(true);
    expect(r42Opt.test('99.9')).toBe(true);
    expect(r42Opt.test('-99.99')).toBe(true);
    expect(r42Opt.test('100')).toBe(false);
    expect(r42Opt.test('100.0')).toBe(false);
    expect(r42Opt.test('99.999')).toBe(false);
    expect(r42Opt.test('99.')).toBe(false);
    expect(r42Opt.test('01.5')).toBe(false);
  });

  test('resolveWirePlan populates state, entity, union_variant, and record closed defaults', () => {
    const { area, program } = compileArea(`canon 1.0
area wire_defs
  state {
    counter: Int = 7
  }
  entity Item {
    var qty: Int = 3
  }
  pub record Config {
    retries: Int
  }
  pub type Msg =
    | ping { ttl: Int = 60 }
`);
    // Attach a closed default expression onto Config.retries to exercise record default lowering.
    const cfgRec = area.types.get('Config')!.semType;
    expect(cfgRec.kind).toBe('record');
    if (cfgRec.kind === 'record') {
      const litFive: Expr = { kind: 'int', raw: '5', value: '5', span: area.types.get('Config')!.span };
      (cfgRec as { fieldDefaults?: ReadonlyMap<string, Expr> }).fieldDefaults = new Map([['retries', litFive]]);
    }

    const plan = resolveWirePlan(area, program);
    expect(plan.resolvedDefaults.find(d => d.ownerKind === 'state' && d.fieldName === 'counter')?.value).toEqual({
      kind: 'int',
      value: 7n,
    });
    expect(plan.resolvedDefaults.find(d => d.ownerKind === 'entity' && d.ownerName === 'Item' && d.fieldName === 'qty')?.value).toEqual({
      kind: 'int',
      value: 3n,
    });
    expect(
      plan.resolvedDefaults.find(d => d.ownerKind === 'union_variant' && d.ownerName === 'Msg::ping' && d.fieldName === 'ttl')?.value,
    ).toEqual({ kind: 'int', value: 60n });
    expect(
      plan.resolvedDefaults.find(d => d.ownerKind === 'record' && d.ownerName === 'Config' && d.fieldName === 'retries')?.value,
    ).toEqual({ kind: 'int', value: 5n });
  });
});
