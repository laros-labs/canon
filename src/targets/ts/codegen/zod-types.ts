import { codecForType, wireEnumMembers, type AppCodecMeta } from '../../../core/app-codec.ts';
import { resolveFieldOptionMode, type CodecFieldOptionMode, type CodecOptions } from '../../../core/config-codec.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import type { OrderedTypeEntry } from '../../../core/ir/name-tables.ts';
import { unwrapType, type NamedVariantField, type SemType } from '../../../core/types.ts';
import { tsZodWireSchemaPure, zodOptionCombinator } from '../canon_typescript.rules.canon.ts';
import type { WireOptionMode } from '../../../core/canon_core.types.canon.ts';
import type { ZodOptionCombinator } from '../canon_typescript.types.canon.ts';
import { isNoneDefaultExpr, resolveTsBytesCodecPlan } from './app-codec-wire.ts';
import { compileTsClosedDefaultExpr } from './default-value.ts';
import { tsObjPropKey } from './app-rewrite.ts';
import { screamingSnake } from './enum-companion-names.ts';
import { typeKey } from './names.ts';
import { emitZodCompositeExpr } from './zod-composite.ts';
import { buildSetUniqueItemsMetaExpr } from './zod-json-schema-meta.ts';
import { buildZodRefinedPrimitive } from './zod-refinements.ts';
import { emitZodTypeTS, namedCodec, namedKeyOf, wrapReadonlyArray, wrapReadonlyTuple } from './zod-type-ts.ts';
import {
  emitZodDecimalWireExpr,
  emitZodTemporalWireExpr,
  tsMapKeyModeSpec,
  zodIntervalWireCmpExpr,
  type TsZodDecimalRuntime,
} from './zod-v09.ts';

export { emitZodTypeTS, wrapReadonlyArray, wrapReadonlyTuple };

export interface ZodEmitState {
  readonly tsNameByKey: ReadonlyMap<string, string>;
  readonly membersByKey: ReadonlyMap<string, string>;
  readonly recursiveKeys: ReadonlySet<string>;
  readonly domainKeys?: ReadonlySet<string>;
  readonly availableSchemaKeys?: ReadonlySet<string>;
  readonly meta: AppCodecMeta;
  readonly decimalRuntime?: TsZodDecimalRuntime;
  readonly enumMemberMap?: ReadonlyMap<string, string>;
  readonly jsonSchemaIds?: boolean;
  readonly oneOf?: boolean;
  usesUniqueItems: boolean;
  usesIanaTz: boolean;
  usesHttpsUrl?: boolean;
  usesMaxDepth: boolean;
  usesDecimalBuiltin?: boolean;
  usesDecimalMetior?: boolean;
  usesDecimalCmpStr?: boolean;
  usesDecimalNumConv?: boolean;
  usesCodePointCmp?: boolean;
  usesIsoDurationParse?: boolean;
  usesTemporalApi?: boolean;
  usesMapDupCheck?: boolean;
  usesBytesCodec?: boolean;
}

export function toZodOptionMode(mode: CodecFieldOptionMode): WireOptionMode {
  if (mode === 'omit') return 'opt_omit';
  if (mode === 'undefined') return 'opt_undefined';
  if (mode === 'nullish') return 'opt_nullish';
  return 'opt_null';
}

/** Applies the dogfooded Zod 4 option combinator (`zod_option_combinator`). */
export function applyZodOptionCombinator(schemaExpr: string, mode: CodecFieldOptionMode): string {
  const combinator: ZodOptionCombinator = zodOptionCombinator(toZodOptionMode(mode));
  if (combinator === 'zod_exact_optional') return `${schemaExpr}.exactOptional()`;
  if (combinator === 'zod_optional') return `${schemaExpr}.optional()`;
  if (combinator === 'zod_nullish') return `${schemaExpr}.nullish()`;
  return `${schemaExpr}.nullable()`;
}

/** Verifies via `ts_zod_wire_schema_pure` that emitted `*WireSchema` expressions remain `.transform`-free. */
export function assertZodWireSchemaPure(schemaExpr: string, label: string): void {
  if (!tsZodWireSchemaPure(/\.transform\s*\(/.test(schemaExpr))) {
    throw new Error(`ts-zod purity violation on ${label}: *WireSchema must not contain .transform()`);
  }
}

/** Collects all `area::type` keys directly referenced inside `t` without recursing through named decls. */
export function collectDirectTypeDeps(t: SemType, out: Set<string> = new Set(), skipSelfKey?: string): Set<string> {
  if (t.kind === 'refined_alias') {
    const k = typeKey(t.area, t.name);
    if (k !== skipSelfKey) {
      out.add(k);
      return out;
    }
    return collectDirectTypeDeps(t.base, out, skipSelfKey);
  }
  const u = unwrapType(t);
  const k = namedKeyOf(u);
  if (k !== undefined && k !== skipSelfKey) {
    out.add(k);
    return out;
  }
  switch (u.kind) {
    case 'option':
    case 'list':
    case 'set':
      return (collectDirectTypeDeps(u.elem, out), out);
    case 'result':
      return (collectDirectTypeDeps(u.ok, out), collectDirectTypeDeps(u.err, out), out);
    case 'tuple':
      return (u.elems.forEach(el => collectDirectTypeDeps(el, out)), out);
    case 'map':
      return (collectDirectTypeDeps(u.key, out), collectDirectTypeDeps(u.value, out), out);
    case 'record':
      for (const ft of u.fields.values()) collectDirectTypeDeps(ft, out);
      break;
    case 'union':
      for (const [vn, argTs] of u.variants) {
        const nf = u.namedVariants?.get(vn);
        (nf !== undefined ? nf.map(f => f.type) : argTs).forEach(at => collectDirectTypeDeps(at, out));
      }
      break;
  }
  return out;
}

/** Topologically sorts `orderedTypes` (dependencies first) and flags cyclic/recursive keys. */
export function toposortZodTypes(orderedTypes: readonly OrderedTypeEntry[]): {
  readonly sorted: readonly OrderedTypeEntry[];
  readonly recursiveKeys: ReadonlySet<string>;
} {
  const byKey = new Map(orderedTypes.map(td => [typeKey(td.areaName, td.origName), td] as const));
  const depsByKey = new Map(
    orderedTypes.map(td => {
      const k = typeKey(td.areaName, td.origName);
      return [k, collectDirectTypeDeps(td.semType, new Set(), k)] as const;
    }),
  );
  const recursiveKeys = new Set<string>();
  for (const td of orderedTypes) {
    const u = unwrapType(td.semType);
    if ((u.kind === 'union' || u.kind === 'record') && u.isRec === true) recursiveKeys.add(typeKey(td.areaName, td.origName));
  }
  const color = new Map<string, 1 | 2>();
  const stack: string[] = [];
  const visitCycle = (k: string): void => {
    const c = color.get(k);
    if (c === 2) return;
    if (c === 1) {
      for (let i = Math.max(0, stack.indexOf(k)); i < stack.length; i++) recursiveKeys.add(stack[i]!);
      recursiveKeys.add(k);
      return;
    }
    color.set(k, 1);
    stack.push(k);
    for (const d of depsByKey.get(k) ?? []) if (byKey.has(d)) visitCycle(d);
    stack.pop();
    color.set(k, 2);
  };
  for (const k of byKey.keys()) visitCycle(k);

  const visited = new Set<string>();
  const active = new Set<string>();
  const sorted: OrderedTypeEntry[] = [];
  const visit = (k: string): void => {
    if (visited.has(k) || active.has(k) || !byKey.has(k)) return;
    active.add(k);
    for (const d of depsByKey.get(k) ?? []) if (d !== k && byKey.has(d)) visit(d);
    active.delete(k);
    visited.add(k);
    sorted.push(byKey.get(k)!);
  };
  for (const td of orderedTypes) visit(typeKey(td.areaName, td.origName));
  return { sorted, recursiveKeys };
}

/** Computes collision-free SCREAMING_SNAKE `_MEMBERS` constant names for enum/subset/lattice types. */
export function buildZodMemberConstNames(orderedTypes: readonly OrderedTypeEntry[]): Map<string, string> {
  const out = new Map<string, string>();
  const used = new Set<string>();
  for (const td of orderedTypes) {
    if (td.isAlias) continue;
    const u = unwrapType(td.semType);
    if (u.kind !== 'enum' && u.kind !== 'subset' && u.kind !== 'lattice') continue;
    let cand = `${screamingSnake(td.tsName)}_MEMBERS`;
    while (used.has(cand)) cand += '_';
    used.add(cand);
    out.set(typeKey(td.areaName, td.origName), cand);
  }
  return out;
}

function emitZodBytesWireSchema(u: Extract<SemType, { kind: 'bytes' }>, state: ZodEmitState, opts: CodecOptions): string {
  const { encoding: enc, minB, maxB } = resolveTsBytesCodecPlan(u, state.meta, opts);
  if (enc === 'raw') {
    let expr = 'z.instanceof(Uint8Array)';
    if (minB !== undefined || maxB !== undefined) {
      const checks: string[] = [];
      if (minB !== undefined) checks.push(`ctx.value.byteLength < ${minB}`);
      if (maxB !== undefined) checks.push(`ctx.value.byteLength > ${maxB}`);
      expr += `.check((ctx) => { if (${checks.join(' || ')}) ctx.issues.push({ code: "custom", message: "Bytes length out of bounds", input: ctx.value }); })`;
    }
    return expr;
  }
  if (enc === 'hex') {
    let expr = 'z.string().regex(/^(?:[0-9a-fA-F]{2})*$/)';
    if (minB !== undefined) expr += `.min(${minB * 2})`;
    if (maxB !== undefined) expr += `.max(${maxB * 2})`;
    return expr;
  }
  const rx = enc === 'base64url' ? '/^[A-Za-z0-9_-]*$/' : '/^[A-Za-z0-9+/]*={0,2}$/';
  let expr = `z.string().regex(${rx})`;
  const checks: string[] = [enc === 'base64url' ? 'ctx.value.length % 4 === 1' : '(ctx.value.length % 4 !== 0)'];
  if (minB !== undefined || maxB !== undefined) {
    const lenExpr =
      enc === 'base64url'
        ? 'Math.floor((ctx.value.length * 3) / 4)'
        : '((ctx.value.length * 3) / 4 - (ctx.value.endsWith("==") ? 2 : ctx.value.endsWith("=") ? 1 : 0))';
    if (minB !== undefined) checks.push(`${lenExpr} < ${minB}`);
    if (maxB !== undefined) checks.push(`${lenExpr} > ${maxB}`);
  }
  expr += `.check((ctx) => { if (${checks.join(' || ')}) ctx.issues.push({ code: "custom", message: "Invalid ${enc} bytes or length out of bounds", input: ctx.value }); })`;
  return expr;
}

function emitZodEnumWireSchema(
  u: Extract<SemType, { kind: 'enum' | 'subset' | 'lattice' }>,
  state: ZodEmitState,
  opts: CodecOptions,
): string {
  if (u.intValues !== undefined) {
    const vals = u.members.map(m => u.intValues!.get(m)!);
    if (vals.length === 0) return 'z.never()';
    return vals.length === 1
      ? `z.literal(${vals[0]}).meta({ type: "integer" })`
      : `z.literal([${vals.join(', ')}]).meta({ type: "integer" })`;
  }
  const constName = state.membersByKey.get(typeKey(u.area, u.name));
  if (constName !== undefined) return `z.enum(${constName})`;
  const mems = wireEnumMembers(u, namedCodec(u, state, opts));
  return `z.enum([${mems.map(m => JSON.stringify(m)).join(', ')}])`;
}

function emitZodContainerWireSchema(
  u: Extract<SemType, { kind: 'option' | 'result' | 'list' | 'set' | 'tuple' | 'map' }>,
  state: ZodEmitState,
  opts: CodecOptions,
): string {
  switch (u.kind) {
    case 'option': {
      const boxed = needsBoxedOption(u.elem);
      const baseInnerOpts = namedCodec(u.elem, state, opts);
      const innerOpts = boxed ? { ...baseInnerOpts, option: 'null' as const } : baseInnerOpts;
      const inner = emitZodTypeExpr(u.elem, state, innerOpts);
      return boxed
        ? `z.discriminatedUnion("tag", [z.object({ tag: z.literal("none") }), z.object({ tag: z.literal("some"), value: ${inner} })])`
        : applyZodOptionCombinator(inner, opts.option ?? 'null');
    }
    case 'result':
      return `z.discriminatedUnion("ok", [z.object({ ok: z.literal(true), value: ${emitZodTypeExpr(u.ok, state, namedCodec(u.ok, state, opts))} }), z.object({ ok: z.literal(false), value: ${emitZodTypeExpr(u.err, state, namedCodec(u.err, state, opts))} })])`;
    case 'list': {
      let expr = `z.array(${emitZodTypeExpr(u.elem, state, namedCodec(u.elem, state, opts))})`;
      if (u.lenBounds !== undefined) {
        if (u.lenBounds.min > 0) expr += `.min(${u.lenBounds.min})`;
        if (u.lenBounds.max < Number.MAX_SAFE_INTEGER) expr += `.max(${u.lenBounds.max})`;
      }
      return expr;
    }
    case 'set':
      state.usesUniqueItems = true;
      return `z.array(${emitZodTypeExpr(u.elem, state, namedCodec(u.elem, state, opts))}).check(_canonUniqueItems)${buildSetUniqueItemsMetaExpr()}`;
    case 'tuple':
      return `z.tuple([${u.elems.map(el => emitZodTypeExpr(el, state, codecForType(el, state.meta, opts))).join(', ')}])`;
    case 'map': {
      state.usesMapDupCheck = true;
      const kOpts = codecForType(u.key, state.meta, opts);
      const keyMode = tsMapKeyModeSpec(u.key, state.meta, kOpts);
      const checkExpr = keyMode === 'default' ? '_canonUniqueMapKeys' : `(_ctx) => _canonUniqueMapKeys(_ctx, ${JSON.stringify(keyMode)})`;
      let expr = `z.array(z.tuple([${emitZodTypeExpr(u.key, state, kOpts)}, ${emitZodTypeExpr(u.value, state, codecForType(u.value, state.meta, opts))}]))`;
      if (u.lenBounds !== undefined) {
        if (u.lenBounds.min > 0) expr += `.min(${u.lenBounds.min})`;
        if (u.lenBounds.max < Number.MAX_SAFE_INTEGER) expr += `.max(${u.lenBounds.max})`;
      }
      return `${expr}.check(${checkExpr})`;
    }
  }
}

/** Emits a Zod 4 schema expression for `t`. */
export function emitZodTypeExpr(t: SemType, state: ZodEmitState, opts: CodecOptions, skipNamedRef = false): string {
  if (!skipNamedRef && t.kind === 'refined_alias') {
    const name = state.tsNameByKey.get(typeKey(t.area, t.name));
    if (name !== undefined) return `${name}WireSchema`;
  }
  const u = unwrapType(t);
  const k = !skipNamedRef ? namedKeyOf(u) : undefined;
  if (k !== undefined && state.tsNameByKey.has(k)) return `${state.tsNameByKey.get(k)!}WireSchema`;

  switch (u.kind) {
    case 'unit':
      return 'z.undefined()';
    case 'bool':
      return 'z.boolean()';
    case 'string':
      return 'z.string()';
    case 'bytes':
      return emitZodBytesWireSchema(u, state, opts);
    case 'int':
      return opts.int === 'bigint' ? 'z.bigint()' : 'z.int()';
    case 'decimal': {
      if ((opts.decimal ?? 'string') === 'number') state.usesDecimalNumConv = true;
      return emitZodDecimalWireExpr(u, opts);
    }
    case 'interval': {
      const elOpts = codecForType(u.elem, state.meta, opts);
      const elSchema = emitZodTypeExpr(u.elem, state, elOpts);
      const elU = unwrapType(u.elem);
      if (elU.kind === 'decimal' && (elOpts.decimal ?? 'string') !== 'number') state.usesDecimalCmpStr = true;
      if (elU.kind === 'string' || (elU.kind === 'refined' && elU.base === 'string')) state.usesCodePointCmp = true;
      if (elU.kind === 'bytes') state.usesBytesCodec = true;
      if (elU.kind === 'duration' && (elOpts.temporal === 'iso_string' || elOpts.temporal === 'temporal_api'))
        state.usesIsoDurationParse = true;
      const cmpExpr = zodIntervalWireCmpExpr(u.elem, elOpts);
      return `z.strictObject({ start: ${elSchema}, end: ${elSchema} }).check((ctx) => { if ((${cmpExpr})(ctx.value.start, ctx.value.end) > 0) ctx.issues.push({ code: "custom", message: "Interval start must be <= end", input: ctx.value }); })`;
    }
    case 'duration': {
      const tExpr = emitZodTemporalWireExpr('duration', opts);
      if (tExpr !== null) {
        if (opts.temporal === 'iso_string' || opts.temporal === 'temporal_api') state.usesIsoDurationParse = true;
        if (opts.temporal === 'temporal_api') state.usesTemporalApi = true;
        return tExpr;
      }
      return (opts.duration_int ?? opts.int) === 'bigint' ? 'z.bigint()' : 'z.int()';
    }
    case 'timestamp': {
      const tExpr = emitZodTemporalWireExpr('timestamp', opts);
      if (tExpr !== null) {
        if (opts.temporal === 'temporal_api') state.usesTemporalApi = true;
        return tExpr;
      }
      if (opts.wire === 'bytes') {
        return `z.instanceof(Uint8Array).check((ctx) => { const _b = ctx.value; let _ok = _b.length > 0; const _st = _b[0] === 45 ? 1 : 0; if (_st >= _b.length) _ok = false; for (let _i = _st; _ok && _i < _b.length; _i++) { const _c = _b[_i]!; if (_c < 48 || _c > 57) _ok = false; } if (!_ok) ctx.issues.push({ code: "custom", message: "Expected integer ASCII timestamp bytes", input: ctx.value }); })`;
      }
      if (opts.wire === 'string') return 'z.string().regex(/^-?\\d+$/)';
      return (opts.timestamp_int ?? opts.int) === 'bigint' ? 'z.bigint()' : 'z.int()';
    }
    case 'refined': {
      const res = buildZodRefinedPrimitive(u, opts);
      if (res.usesIanaTz) state.usesIanaTz = true;
      if (res.usesHttpsUrl) state.usesHttpsUrl = true;
      return res.expr;
    }
    case 'opaque':
      return opts.wire === 'bytes' ? 'z.instanceof(Uint8Array)' : 'z.string()';
    case 'atom':
    case 'entity':
      return 'z.string().min(1)';
    case 'enum':
    case 'subset':
    case 'lattice':
      return emitZodEnumWireSchema(u, state, opts);
    case 'option':
    case 'result':
    case 'list':
    case 'set':
    case 'tuple':
    case 'map':
      return emitZodContainerWireSchema(u, state, opts);
    case 'record':
    case 'union':
      return emitZodCompositeExpr(u, state, opts, emitZodTypeExpr, formatZodField);
    default:
      return 'z.unknown()';
  }
}

function formatZodField(
  canonField: string,
  wireField: string,
  ft: SemType,
  defaultExpr: NonNullable<NamedVariantField['defaultValue']> | undefined,
  state: ZodEmitState,
  opts: CodecOptions,
): string {
  const uf = unwrapType(ft);
  const isOpt = uf.kind === 'option' && !needsBoxedOption(uf.elem);
  const fMode = isOpt ? resolveFieldOptionMode(canonField, wireField, opts) : (opts.option ?? 'null');
  let schema = isOpt
    ? applyZodOptionCombinator(emitZodTypeExpr(uf.elem, state, codecForType(uf.elem, state.meta, opts)), fMode)
    : emitZodTypeExpr(ft, state, codecForType(ft, state.meta, opts));
  if (defaultExpr !== undefined && opts.wire_require_defaults !== true) {
    if (!(isOpt && fMode === 'omit' && isNoneDefaultExpr(defaultExpr))) {
      const defLit = compileTsClosedDefaultExpr(defaultExpr, ft, state.meta, isOpt ? { ...opts, option: fMode } : opts, canonField);
      schema = `${schema}.default(${defLit})`;
    }
  }
  return `${tsObjPropKey(wireField)}: ${schema}`;
}
