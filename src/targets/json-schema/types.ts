/**
 * Type-to-JSON-Schema Draft 2020-12 lowering pass (including exact depth-unrolled recursion).
 */

import { codecForTypeEntry, type AppCodecMeta } from '../../core/app-codec.ts';
import {
  resolveFieldOptionMode,
  resolveUnionVariantWireTag,
  resolveWireFieldName,
  resolveWireMemberName,
  type CodecOptions,
} from '../../core/config-codec.ts';
import type { AreaEnv, ProgramEnv } from '../../core/env.ts';
import { unwrapType, type SemType } from '../../core/types.ts';
import { resolveJsonSchemaRecursion } from '../canon_targets.rules.canon.ts';
import type { JsonSchemaRecursionMode, JsonSchemaStrictMode } from '../canon_targets.types.canon.ts';
import { finalizeWithResiduals, lowerPredicateToJsonSchema, mergeJsonSchemaFragments, type JsonSchemaObj } from './predicates.ts';

export interface JsonSchemaEmitContext {
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
  readonly codec: CodecOptions;
  readonly meta: AppCodecMeta;
  readonly mode: JsonSchemaStrictMode;
  readonly explicitCyclic: boolean;
  readonly defs: Record<string, JsonSchemaObj>;
  readonly emittedDefs: Set<string>;
  readonly visiting: Set<string>;
}

function typeCodec(t: SemType, ctx: JsonSchemaEmitContext): CodecOptions {
  if ('area' in t && 'name' in t && typeof t.area === 'string' && typeof t.name === 'string') {
    return codecForTypeEntry(t.area, t.name, ctx.meta, ctx.codec);
  }
  return ctx.codec;
}

function isFieldRequired(name: string, wireName: string, type: SemType, opts: CodecOptions, hasDefault = false): boolean {
  if (hasDefault) return false;
  const optMode = resolveFieldOptionMode(name, wireName, opts);
  return unwrapType(type).kind !== 'option' || (optMode !== 'omit' && optMode !== 'undefined');
}

function addPatternConstraint(s: JsonSchemaObj, pat: string): void {
  if (s.pattern === undefined) s.pattern = pat;
  else if (s.pattern !== pat) {
    const prev = Array.isArray(s.allOf) ? (s.allOf as JsonSchemaObj[]) : [];
    s.allOf = [...prev, { pattern: pat }];
  }
}

function decimalRegex(precision: number, scale: number): string {
  const intDigits = Math.max(1, precision - scale);
  return scale === 0 ? `^-?\\d{1,${intDigits}}$` : `^-?\\d{1,${intDigits}}(?:\\.\\d{1,${scale}})?$`;
}

function alphabetPattern(alphabet: string): string | undefined {
  switch (alphabet) {
    case 'digits':
      return '^[0-9]*$';
    case 'hex':
      return '^[0-9a-fA-F]*$';
    case 'ascii_printable':
      return '^[\\x20-\\x7e]*$';
    default:
      return undefined;
  }
}

function formatToJsonSchema(format: string): JsonSchemaObj {
  switch (format) {
    case 'email':
      return { format: 'email' };
    case 'uuid':
      return { format: 'uuid' };
    case 'iso_date':
      return { format: 'date' };
    case 'slug':
      return { pattern: '^[a-z0-9]+(?:-[a-z0-9]+)*$' };
    default:
      return {};
  }
}

function makeFieldWireFn(opts: CodecOptions): (field: string) => string {
  return (field: string) => resolveWireFieldName(field, opts);
}

function makeEnumWireFn(ctx: JsonSchemaEmitContext): (enumArea: string, enumName: string, member: string) => string | number {
  return (enumArea: string, enumName: string, member: string) => {
    const area = ctx.program.areas.get(enumArea);
    if (area !== undefined) {
      if (enumName.length > 0) {
        const td = area.types.get(enumName);
        if (td !== undefined) {
          const u = unwrapType(td.semType);
          if ((u.kind === 'enum' || u.kind === 'subset' || u.kind === 'lattice') && u.intValues !== undefined && u.intValues.has(member)) {
            return u.intValues.get(member)!;
          }
          return resolveWireMemberName(member, codecForTypeEntry(enumArea, enumName, ctx.meta, ctx.codec));
        }
      } else {
        for (const td of area.types.values()) {
          const u = unwrapType(td.semType);
          if ((u.kind === 'enum' || u.kind === 'subset' || u.kind === 'lattice') && u.members.includes(member)) {
            if (u.intValues !== undefined && u.intValues.has(member)) return u.intValues.get(member)!;
            return resolveWireMemberName(member, codecForTypeEntry(u.area, u.name, ctx.meta, ctx.codec));
          }
        }
      }
    }
    return resolveWireMemberName(member, ctx.codec);
  };
}

function lowerRecordBody(
  t: Extract<SemType, { kind: 'record' }>,
  ctx: JsonSchemaEmitContext,
  recCtx?: { readonly defName: string; readonly depth: number; readonly mode: JsonSchemaRecursionMode },
): JsonSchemaObj {
  const opts = typeCodec(t, ctx);
  const properties: Record<string, JsonSchemaObj> = {};
  const required: string[] = [];
  const restName = t.restField?.name;
  for (const [fn, ft] of t.fields) {
    if (fn === restName) continue;
    const wk = resolveWireFieldName(fn, opts);
    properties[wk] = lowerTypeToJsonSchema(ft, ctx, recCtx);
    if (isFieldRequired(fn, wk, ft, opts)) required.push(wk);
  }
  let schema: JsonSchemaObj = { type: 'object', properties };
  if (required.length > 0) schema.required = required;
  if (t.restField !== undefined) {
    const fixedKeys = Object.keys(properties);
    const keySchema = lowerTypeToJsonSchema(t.restField.keyType, ctx, recCtx);
    schema.additionalProperties = lowerTypeToJsonSchema(t.restField.valueType, ctx, recCtx);
    schema.propertyNames = fixedKeys.length > 0 ? { anyOf: [{ enum: fixedKeys }, keySchema] } : keySchema;
    if (t.restField.lenBounds !== undefined) {
      schema.minProperties = required.length + t.restField.lenBounds.min;
      if (t.restField.lenBounds.max < Number.MAX_SAFE_INTEGER) {
        schema.maxProperties = fixedKeys.length + t.restField.lenBounds.max;
      }
    }
  } else {
    schema.additionalProperties = false;
  }
  if (t.where !== undefined) {
    const pred = lowerPredicateToJsonSchema(t.where, {
      area: ctx.area,
      program: ctx.program,
      mode: ctx.mode,
      selfType: t,
      fieldWireName: makeFieldWireFn(opts),
      fieldOptionMode: (f, wk) => resolveFieldOptionMode(f, wk, opts),
      recordRequiredCount: required.length,
      recordFixedCount: Object.keys(properties).length,
      enumWireValue: makeEnumWireFn(ctx),
    });
    if (pred.schema !== null) schema = mergeJsonSchemaFragments(schema, pred.schema);
    schema = finalizeWithResiduals(schema, pred.residuals, ctx.mode, t.name ?? 'record');
  }
  return schema;
}

function lowerUnionBody(
  t: Extract<SemType, { kind: 'union' }>,
  ctx: JsonSchemaEmitContext,
  recCtx?: { readonly defName: string; readonly depth: number; readonly mode: JsonSchemaRecursionMode },
): JsonSchemaObj {
  const opts = typeCodec(t, ctx);
  const isUntagged = opts.union_style === 'untagged_exclusive' || opts.union_style === 'untagged';
  const hasNamed = t.namedVariants !== undefined && t.namedVariants.size > 0;
  const branches: JsonSchemaObj[] = [];
  for (const [vn, argTs] of t.variants) {
    const namedFields = t.namedVariants?.get(vn);
    const tagValue = resolveUnionVariantWireTag(vn, opts);
    if (isUntagged) {
      if (namedFields !== undefined) {
        const props: Record<string, JsonSchemaObj> = {};
        const req: string[] = [];
        for (const f of namedFields) {
          const wk = resolveWireFieldName(f.name, opts);
          props[wk] = lowerTypeToJsonSchema(f.type, ctx, recCtx);
          if (isFieldRequired(f.name, wk, f.type, opts, f.defaultValue !== undefined)) req.push(wk);
        }
        const br: JsonSchemaObj = { type: 'object', properties: props, additionalProperties: false };
        if (req.length > 0) br.required = req;
        branches.push(br);
      } else if (argTs.length === 1) {
        branches.push(lowerTypeToJsonSchema(argTs[0]!, ctx, recCtx));
      } else if (argTs.length === 0) {
        branches.push({ const: tagValue });
      } else {
        branches.push({
          type: 'array',
          prefixItems: argTs.map(a => lowerTypeToJsonSchema(a, ctx, recCtx)),
          items: false,
          minItems: argTs.length,
          maxItems: argTs.length,
        });
      }
      continue;
    }
    const vCfg = opts.variants?.[vn];
    const useNewTag = vCfg !== undefined || hasNamed || opts.tag_field !== undefined || opts.strip_prefix !== undefined;
    const tagField = (vCfg?.tag_field ? vCfg.tag_field : undefined) ?? (useNewTag ? (opts.tag_field ?? 'tag') : 'kind');
    const props: Record<string, JsonSchemaObj> = { [tagField]: { const: tagValue } };
    const req: string[] = [tagField];
    if (namedFields !== undefined) {
      for (const f of namedFields) {
        const wk = resolveWireFieldName(f.name, opts);
        props[wk] = lowerTypeToJsonSchema(f.type, ctx, recCtx);
        if (isFieldRequired(f.name, wk, f.type, opts, f.defaultValue !== undefined)) req.push(wk);
      }
    } else if (vCfg?.fields !== undefined && vCfg.fields.length === argTs.length) {
      for (let i = 0; i < argTs.length; i++) {
        const fk = vCfg.fields[i]!;
        props[fk] = lowerTypeToJsonSchema(argTs[i]!, ctx, recCtx);
        if (isFieldRequired(fk, fk, argTs[i]!, opts)) req.push(fk);
      }
    } else if (argTs.length > 0) {
      const ck = opts.content_field ?? 'args';
      props[ck] = {
        type: 'array',
        prefixItems: argTs.map(a => lowerTypeToJsonSchema(a, ctx, recCtx)),
        items: false,
        minItems: argTs.length,
        maxItems: argTs.length,
      };
      req.push(ck);
    }
    branches.push({ type: 'object', properties: props, required: req, additionalProperties: false });
  }
  return branches.length === 0
    ? { not: {} }
    : branches.length === 1
      ? branches[0]!
      : opts.union_style === 'untagged'
        ? { anyOf: branches }
        : { oneOf: branches };
}

function emitNamedComposite(
  defName: string,
  t: Extract<SemType, { kind: 'record' | 'union' }>,
  ctx: JsonSchemaEmitContext,
  recCtx?: { readonly defName: string; readonly depth: number; readonly mode: JsonSchemaRecursionMode },
): JsonSchemaObj {
  if (recCtx !== undefined && recCtx.defName === defName) {
    if (recCtx.mode === 'js_rec_cyclic_ref') return { $ref: `#/$defs/${defName}` };
    if (recCtx.depth <= 0) return { not: {} };
    return { $ref: `#/$defs/${defName}_d${recCtx.depth - 1}` };
  }
  if (t.isRec === true) {
    const mode: JsonSchemaRecursionMode = resolveJsonSchemaRecursion(ctx.explicitCyclic, t.maxDepth ?? 8);
    if (mode === 'js_rec_cyclic_ref') {
      if (!ctx.emittedDefs.has(defName)) {
        ctx.emittedDefs.add(defName);
        const childCtx = { defName, depth: 1, mode };
        ctx.defs[defName] = t.kind === 'record' ? lowerRecordBody(t, ctx, childCtx) : lowerUnionBody(t, ctx, childCtx);
      }
      return { $ref: `#/$defs/${defName}` };
    }
    const maxD = Math.max(0, t.maxDepth ?? 8);
    for (let d = 0; d <= maxD; d++) {
      const slot = `${defName}_d${d}`;
      if (ctx.emittedDefs.has(slot)) continue;
      ctx.emittedDefs.add(slot);
      const childCtx = { defName, depth: d, mode };
      ctx.defs[slot] = t.kind === 'record' ? lowerRecordBody(t, ctx, childCtx) : lowerUnionBody(t, ctx, childCtx);
    }
    return { $ref: `#/$defs/${defName}_d${maxD}` };
  }
  if (!ctx.emittedDefs.has(defName) && !ctx.visiting.has(defName)) {
    ctx.visiting.add(defName);
    ctx.defs[defName] = t.kind === 'record' ? lowerRecordBody(t, ctx) : lowerUnionBody(t, ctx);
    ctx.visiting.delete(defName);
    ctx.emittedDefs.add(defName);
  }
  return { $ref: `#/$defs/${defName}` };
}

/** Lowers a Canon `SemType` directly into a JSON Schema Draft 2020-12 schema object. */
export function lowerTypeToJsonSchema(
  t: SemType,
  ctx: JsonSchemaEmitContext,
  recCtx?: { readonly defName: string; readonly depth: number; readonly mode: JsonSchemaRecursionMode },
): JsonSchemaObj {
  if (t.kind === 'refined_alias') {
    if (!ctx.emittedDefs.has(t.name) && !ctx.visiting.has(t.name)) {
      ctx.visiting.add(t.name);
      let baseSchema = lowerTypeToJsonSchema(t.base, ctx, recCtx);
      const pred = lowerPredicateToJsonSchema(t.where, {
        area: ctx.area,
        program: ctx.program,
        mode: ctx.mode,
        selfType: t.base,
        fieldWireName: makeFieldWireFn(ctx.codec),
        fieldOptionMode: (f, wk) => resolveFieldOptionMode(f, wk, ctx.codec),
        enumWireValue: makeEnumWireFn(ctx),
      });
      if (pred.schema !== null) baseSchema = mergeJsonSchemaFragments(baseSchema, pred.schema);
      ctx.defs[t.name] = finalizeWithResiduals(baseSchema, pred.residuals, ctx.mode, t.name);
      ctx.visiting.delete(t.name);
      ctx.emittedDefs.add(t.name);
    }
    return { $ref: `#/$defs/${t.name}` };
  }
  const u = unwrapType(t);
  switch (u.kind) {
    case 'unit':
      return { type: 'null' };
    case 'bool':
      return { type: 'boolean' };
    case 'int':
      return { type: 'integer' };
    case 'decimal':
      return { type: 'string', pattern: decimalRegex(u.precision, u.scale) };
    case 'timestamp': {
      const isIso = ctx.codec.temporal === 'iso_string' || ctx.codec.temporal === 'temporal_api';
      return isIso ? { type: 'string', format: 'date-time' } : ctx.codec.wire === 'string' ? { type: 'string' } : { type: 'integer' };
    }
    case 'duration': {
      const isIso = ctx.codec.temporal === 'iso_string' || ctx.codec.temporal === 'temporal_api';
      return isIso ? { type: 'string', format: 'duration' } : ctx.codec.wire === 'string' ? { type: 'string' } : { type: 'integer' };
    }
    case 'string':
    case 'opaque':
    case 'entity':
    case 'atom':
      return { type: 'string' };
    case 'never':
      return { not: {} };
    case 'error':
    case 'type_param':
    case 'any_result':
    case 'state':
      return {};
    case 'refined': {
      if (u.base === 'int') {
        const s: JsonSchemaObj = { type: 'integer' };
        if (u.min > Number.MIN_SAFE_INTEGER) s.minimum = u.min;
        if (u.max < Number.MAX_SAFE_INTEGER) s.maximum = u.max;
        return s;
      }
      const s: JsonSchemaObj = { type: 'string' };
      if (u.min > 0) s.minLength = u.min;
      if (u.max < Number.MAX_SAFE_INTEGER) s.maxLength = u.max;
      if (u.format !== undefined) Object.assign(s, formatToJsonSchema(u.format));
      if (u.alphabet !== undefined) {
        const ap = alphabetPattern(u.alphabet);
        if (ap !== undefined) addPatternConstraint(s, ap);
      }
      if (u.pattern !== undefined) addPatternConstraint(s, u.pattern);
      return s;
    }
    case 'enum':
    case 'subset':
    case 'lattice': {
      const enumOpts = typeCodec(u, ctx);
      const schema: JsonSchemaObj =
        u.intValues !== undefined
          ? { type: 'integer', enum: u.members.map(m => u.intValues!.get(m)!) }
          : { type: 'string', enum: u.members.map(m => resolveWireMemberName(m, enumOpts)) };
      if (!ctx.emittedDefs.has(u.name)) {
        ctx.defs[u.name] = schema;
        ctx.emittedDefs.add(u.name);
      }
      return { $ref: `#/$defs/${u.name}` };
    }
    case 'interval': {
      const el = lowerTypeToJsonSchema(u.elem, ctx, recCtx);
      return { type: 'object', properties: { start: el, end: el }, required: ['start', 'end'], additionalProperties: false };
    }
    case 'list': {
      const s: JsonSchemaObj = { type: 'array', items: lowerTypeToJsonSchema(u.elem, ctx, recCtx) };
      if (recCtx !== undefined && recCtx.mode === 'js_rec_unroll' && recCtx.depth === 0 && JSON.stringify(s.items) === '{"not":{}}') {
        s.maxItems = 0;
        s.items = {};
      }
      if (u.lenBounds !== undefined && u.lenBounds.min > 0) s.minItems = u.lenBounds.min;
      if (u.lenBounds !== undefined && u.lenBounds.max < Number.MAX_SAFE_INTEGER) s.maxItems = u.lenBounds.max;
      return s;
    }
    case 'set':
      return { type: 'array', uniqueItems: true, items: lowerTypeToJsonSchema(u.elem, ctx, recCtx) };
    case 'tuple':
      return {
        type: 'array',
        prefixItems: u.elems.map(el => lowerTypeToJsonSchema(el, ctx, recCtx)),
        items: false,
        minItems: u.elems.length,
        maxItems: u.elems.length,
      };
    case 'map': {
      const s: JsonSchemaObj = {
        type: 'array',
        items: {
          type: 'array',
          prefixItems: [lowerTypeToJsonSchema(u.key, ctx, recCtx), lowerTypeToJsonSchema(u.value, ctx, recCtx)],
          items: false,
          minItems: 2,
          maxItems: 2,
        },
      };
      if (u.lenBounds !== undefined && u.lenBounds.min > 0) s.minItems = u.lenBounds.min;
      if (u.lenBounds !== undefined && u.lenBounds.max < Number.MAX_SAFE_INTEGER) s.maxItems = u.lenBounds.max;
      return s;
    }
    case 'option': {
      const inner = lowerTypeToJsonSchema(u.elem, ctx, recCtx);
      if (recCtx !== undefined && recCtx.mode === 'js_rec_unroll' && recCtx.depth === 0 && JSON.stringify(inner) === '{"not":{}}') {
        return { type: 'null' };
      }
      return { anyOf: [inner, { type: 'null' }] };
    }
    case 'result':
      return {
        oneOf: [
          {
            type: 'object',
            properties: { ok: { const: true }, value: lowerTypeToJsonSchema(u.ok, ctx, recCtx) },
            required: ['ok', 'value'],
            additionalProperties: false,
          },
          {
            type: 'object',
            properties: { ok: { const: false }, value: lowerTypeToJsonSchema(u.err, ctx, recCtx) },
            required: ['ok', 'value'],
            additionalProperties: false,
          },
        ],
      };
    case 'record':
      return u.name !== undefined ? emitNamedComposite(u.name, u, ctx, recCtx) : lowerRecordBody(u, ctx, recCtx);
    case 'union':
      return emitNamedComposite(u.name, u, ctx, recCtx);
    default:
      return {};
  }
}
