import { describe, expect, test } from 'bun:test';
import {
  buildEmitterProgramBundle,
  EmitterRegistry,
  emitWithRegistry,
  parseCanonConfig,
} from '../src/core/emitter-sdk.ts';
import { generateJsonSchemaForArea, jsonSchemaEmitter } from '../src/targets/json-schema/emitter.ts';
import { checkInlineSpec } from './consolidation/observation-runner.ts';

type DefsMap = Record<string, Record<string, unknown>>;

function emitDefs(src: string, areaName: string, options?: Readonly<Record<string, unknown>>): DefsMap {
  const checked = checkInlineSpec(src, `${areaName}.canon`);
  expect(checked.errors).toEqual([]);
  const area = checked.program!.areas.get(areaName)!;
  const doc = generateJsonSchemaForArea(area, checked.program!, options);
  return doc.$defs as DefsMap;
}

describe('Wave 4 — Direct JSON Schema Draft 2020-12 emitter fixes', () => {
  test('Task 2: emits boxed Option schema for Option<Option<T>> and Option<Unit>, keeping boxed fields required even under option: "omit"', () => {
    const src = `
canon 1.0
area w4_boxed_opt
  codec with { option: "omit" }

pub record BoxedHolder {
  nested: Option<Option<Int>>
  unit_opt: Option<Unit>
  plain_opt: Option<Int>
}
`;
    const defs = emitDefs(src, 'w4_boxed_opt');
    const holder = defs.BoxedHolder as { properties: Record<string, Record<string, unknown>>; required?: string[] };

    // Boxed options are always required even under option: "omit"; unboxed plain_opt is omitted from required.
    expect(holder.required).toEqual(['nested', 'unit_opt']);

    // Option<Option<Int>> -> boxed { tag: "none" } | { tag: "some", value: anyOf[integer, null] }
    expect(holder.properties.nested).toEqual({
      oneOf: [
        { type: 'object', properties: { tag: { const: 'none' } }, required: ['tag'], additionalProperties: false },
        {
          type: 'object',
          properties: { tag: { const: 'some' }, value: { anyOf: [{ type: 'integer' }, { type: 'null' }] } },
          required: ['tag', 'value'],
          additionalProperties: false,
        },
      ],
    });

    // Option<Unit> -> boxed { tag: "none" } | { tag: "some", value: { type: "null" } }
    expect(holder.properties.unit_opt).toEqual({
      oneOf: [
        { type: 'object', properties: { tag: { const: 'none' } }, required: ['tag'], additionalProperties: false },
        {
          type: 'object',
          properties: { tag: { const: 'some' }, value: { type: 'null' } },
          required: ['tag', 'value'],
          additionalProperties: false,
        },
      ],
    });

    // Unboxed Option<Int> remains anyOf [integer, null]
    expect(holder.properties.plain_opt).toEqual({ anyOf: [{ type: 'integer' }, { type: 'null' }] });
  });

  test('Task 3: honors decimal: "number" and enforces exact fixed-scale Decimal(P, S) regex', () => {
    const src = `
canon 1.0
area w4_decimal

pub record StringDecimals {
  frac_only: Decimal(2, 2)
  money: Decimal(4, 2)
  whole: Decimal(3, 0)
}

pub record NumericDecimals {
  amount: Decimal(6, 2)
} codec with { decimal: "number" }
`;
    const defs = emitDefs(src, 'w4_decimal');
    const strProps = (defs.StringDecimals as { properties: Record<string, { type: string; pattern?: string }> }).properties;

    // P === S (Decimal(2, 2)): ^-?0\.[0-9]{2}$
    expect(strProps.frac_only!.type).toBe('string');
    const fracRe = new RegExp(strProps.frac_only!.pattern!);
    expect(strProps.frac_only!.pattern).toBe('^-?0\\.[0-9]{2}$');
    expect(fracRe.test('0.99')).toBe(true);
    expect(fracRe.test('-0.05')).toBe(true);
    expect(fracRe.test('0.00')).toBe(true);
    expect(fracRe.test('9.99')).toBe(false);
    expect(fracRe.test('1')).toBe(false);
    expect(fracRe.test('0.9')).toBe(false);
    expect(fracRe.test('0.999')).toBe(false);

    // P > S > 0 (Decimal(4, 2)): ^-?(?:0|[1-9][0-9]{0,1}|0{1,2})\.[0-9]{2}$
    expect(strProps.money!.type).toBe('string');
    const moneyRe = new RegExp(strProps.money!.pattern!);
    expect(strProps.money!.pattern).toBe('^-?(?:0|[1-9][0-9]{0,1}|0{1,2})\\.[0-9]{2}$');
    expect(moneyRe.test('0.00')).toBe(true);
    expect(moneyRe.test('00.00')).toBe(true);
    expect(moneyRe.test('99.99')).toBe(true);
    expect(moneyRe.test('-12.34')).toBe(true);
    expect(moneyRe.test('100.00')).toBe(false);
    expect(moneyRe.test('1.2')).toBe(false);
    expect(moneyRe.test('1')).toBe(false);

    // S === 0 (Decimal(3, 0)): ^-?[0-9]{1,3}$
    expect(strProps.whole!.type).toBe('string');
    const wholeRe = new RegExp(strProps.whole!.pattern!);
    expect(strProps.whole!.pattern).toBe('^-?[0-9]{1,3}$');
    expect(wholeRe.test('0')).toBe(true);
    expect(wholeRe.test('999')).toBe(true);
    expect(wholeRe.test('-123')).toBe(true);
    expect(wholeRe.test('1000')).toBe(false);
    expect(wholeRe.test('1.0')).toBe(false);

    // decimal: "number" emits { type: "number" }
    const numProps = (defs.NumericDecimals as { properties: Record<string, Record<string, unknown>> }).properties;
    expect(numProps.amount).toEqual({ type: 'number' });
  });

  test('Task 4a: propagates per-record CodecOptions into child fields without leaking to sibling named records', () => {
    const src = `
canon 1.0
area w4_rec_prop

pub record PlainChild {
  created_at: Timestamp
  price: Decimal(4, 2)
}

pub record IsoRecord {
  created_at: Timestamp
  ttl: Duration
  price: Decimal(4, 2)
  child: PlainChild
} codec with { field_case: "camel", temporal: "iso_string", decimal: "number" }
`;
    const defs = emitDefs(src, 'w4_rec_prop');
    const iso = defs.IsoRecord as { properties: Record<string, Record<string, unknown>> };
    expect(iso.properties.createdAt).toEqual({ type: 'string', format: 'date-time' });
    expect(iso.properties.ttl).toEqual({ type: 'string', format: 'duration' });
    expect(iso.properties.price).toEqual({ type: 'number' });
    expect(iso.properties.child).toEqual({ $ref: '#/$defs/PlainChild' });

    // PlainChild keeps the area default codec (integer timestamp, string decimal, snake_case)
    const child = defs.PlainChild as { properties: Record<string, Record<string, unknown>> };
    expect(child.properties.created_at).toEqual({ type: 'integer' });
    expect(child.properties.price?.type).toBe('string');
  });

  test('Task 4b: propagates per-variant CodecOptions via resolveVariantCodecOptions (tagged and untagged)', () => {
    const src = `
canon 1.0
area w4_var_prop

pub type PaymentEvent =
  | paid { paid_at: Timestamp, amount_due: Decimal(5, 2), memo: Option<String> }
  | refunded { refunded_at: Timestamp, amount_due: Decimal(5, 2) }
  codec with {
    tag_field: "type",
    variants: {
      paid: {
        tag: "paid",
        field_case: "camel",
        temporal: "iso_string",
        decimal: "number",
        option: "omit",
        extra_keys: "passthrough"
      },
      refunded: {
        tag: "refunded",
        extra_keys: "reject"
      }
    }
  }
`;
    const defs = emitDefs(src, 'w4_var_prop');
    const ev = defs.PaymentEvent as { oneOf: Array<Record<string, unknown>> };
    expect(ev.oneOf).toHaveLength(2);

    const paid = ev.oneOf[0] as { properties: Record<string, Record<string, unknown>>; required: string[]; additionalProperties: boolean };
    expect(paid.properties.type).toEqual({ const: 'paid' });
    expect(paid.properties.paidAt).toEqual({ type: 'string', format: 'date-time' });
    expect(paid.properties.amountDue).toEqual({ type: 'number' });
    expect(paid.required).toEqual(['type', 'paidAt', 'amountDue']);
    expect(paid.additionalProperties).toBe(true);

    const refunded = ev.oneOf[1] as {
      properties: Record<string, Record<string, unknown>>;
      required: string[];
      additionalProperties: boolean;
    };
    expect(refunded.properties.type).toEqual({ const: 'refunded' });
    expect(refunded.properties.refunded_at).toEqual({ type: 'integer' });
    expect(refunded.properties.amount_due?.type).toBe('string');
    expect(refunded.additionalProperties).toBe(false);
  });

  test('Task 4c: propagates base record CodecOptions into refined_alias where predicate lowering (including chained aliases)', () => {
    const src = `
canon 1.0
area w4_refined_alias

pub record CamelOrder {
  user_id: String
  note: Option<String>
} codec with { field_case: "camel", option: "omit" }

pub type NonEmptyOrder = CamelOrder where self.user_id != "" and self.note != none
pub type LongUserOrder = NonEmptyOrder where len(self.user_id) >= 3
`;
    const defs = emitDefs(src, 'w4_refined_alias', { json_schema: 'strict' });
    const nonEmpty = defs.NonEmptyOrder as { $ref?: string; properties?: Record<string, unknown>; required?: string[] };
    expect(nonEmpty.$ref).toBe('#/$defs/CamelOrder');
    expect(nonEmpty.properties?.userId).toEqual({ not: { const: '' } });
    expect(nonEmpty.properties?.user_id).toBeUndefined();
    expect(nonEmpty.required).toEqual(['note']);

    const longUser = defs.LongUserOrder as { $ref?: string; properties?: Record<string, unknown> };
    expect(longUser.$ref).toBe('#/$defs/NonEmptyOrder');
    expect(longUser.properties?.userId).toEqual({ minLength: 3 });
    expect(longUser.properties?.user_id).toBeUndefined();
  });

  test('Task 5: honors extra_keys ("strip" | "passthrough" -> additionalProperties: true, default/"reject" -> false, restField preserved)', () => {
    const src = `
canon 1.0
area w4_extra_keys

pub record DefaultRec {
  id: Int
}

pub record StripRec {
  id: Int
} codec with { extra_keys: "strip" }

pub record PassthroughRec {
  id: Int
} codec with { extra_keys: "passthrough" }

pub record RestRec {
  id: Int
  ..extras: Map<String, Int>
} codec with { extra_keys: "passthrough" }
`;
    const defs = emitDefs(src, 'w4_extra_keys');
    expect(defs.DefaultRec!.additionalProperties).toBe(false);
    expect(defs.StripRec!.additionalProperties).toBe(true);
    expect(defs.PassthroughRec!.additionalProperties).toBe(true);
    // restField still lowers its value schema instead of boolean true
    expect(defs.RestRec!.additionalProperties).toEqual({ type: 'integer' });
  });

  test('CanonEmitter 1.0 contract: kind, isConfigured, resolveOptions, and emitWithRegistry via EmitProgramInput', () => {
    expect(jsonSchemaEmitter.kind).toBe('emitter_schema');
    expect(jsonSchemaEmitter.manifestKey).toBe('json-schema');

    const cfg = parseCanonConfig(`[project]\nspec_version = "1.0"\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "ts"\n`);
    expect(jsonSchemaEmitter.isConfigured!(cfg)).toBe(false);

    const checked = checkInlineSpec(
      `canon 1.0\narea js_contract\npub record Item { id: Int }\n`,
      'js_contract.canon',
    );
    expect(checked.errors).toEqual([]);
    const program = checked.program!;

    const resolved = jsonSchemaEmitter.resolveOptions!({
      config: cfg,
      program,
      usedExplicitOutDir: false,
    });
    expect(resolved.routedToWorkspace).toBe(false);
    expect(resolved.lockKey).toBe('json-schema');
    expect(resolved.options.defaultOutDir).toBeUndefined();

    const bundle = buildEmitterProgramBundle(program, cfg.codec, 'json-schema');
    const directFiles = jsonSchemaEmitter.emitProgram!({ bundle, options: resolved.options });
    expect(directFiles.map(f => f.path)).toEqual(['js_contract.schema.json']);

    const registry = new EmitterRegistry().register(jsonSchemaEmitter);
    const viaRegistry = emitWithRegistry(program, registry, {
      targets: ['jsonschema'],
      targetOptions: { 'json-schema': resolved.options },
    });
    expect(viaRegistry).toHaveLength(1);
    expect(viaRegistry[0]!.targetId).toBe('json-schema');
    expect(viaRegistry[0]!.files).toEqual(directFiles);
  });
});
