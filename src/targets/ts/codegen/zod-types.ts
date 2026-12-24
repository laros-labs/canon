import { codecForType, codecForTypeEntry, wireEnumMembers, type AppCodecMeta } from '../../../core/app-codec.ts';
import {
  resolveFieldOptionMode,
  resolveUnionVariantWireTag,
  resolveVariantCodecOptions,
  resolveWireFieldName,
  type CodecFieldOptionMode,
  type CodecOptions,
} from '../../../core/config-codec.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import type { OrderedTypeEntry } from '../../../core/ir/name-tables.ts';
import { unwrapType, type NamedVariantField, type SemType } from '../../../core/types.ts';
import { tsZodWireSchemaPure, zodOptionCombinator } from '../canon_typescript.rules.canon.ts';
import type { ZodOptionCombinator, ZodOptionMode } from '../canon_typescript.types.canon.ts';
import {
  compileWireDefaultExpr,
  isNoneDefaultExpr,
  isWireFieldRequired,
  resolveUnionTagMeta,
  wireOptionSuffix,
  wireVariantTagLiteral,
} from './app-codec-wire.ts';
import { tsObjPropKey, tsTypePropKey } from './app-rewrite.ts';
import { screamingSnake } from './enum-companion-names.ts';
import { typeKey } from './names.ts';
import { buildZodRefinedPrimitive } from './zod-refinements.ts';
import {
  emitZodDecimalTS,
  emitZodDecimalWireExpr,
  emitZodTemporalTS,
  emitZodTemporalWireExpr,
  lowerRecordWhereToZodCheck,
  zodIntervalWireCmpExpr,
  type TsZodDecimalRuntime,
} from './zod-v09.ts';

export interface ZodEmitState {
  readonly tsNameByKey: ReadonlyMap<string, string>;
  readonly membersByKey: ReadonlyMap<string, string>;
  readonly recursiveKeys: ReadonlySet<string>;
  readonly domainKeys?: ReadonlySet<string>;
  readonly meta: AppCodecMeta;
  readonly decimalRuntime?: TsZodDecimalRuntime;
  readonly enumMemberMap?: ReadonlyMap<string, string>;
  usesUniqueItems: boolean;
  usesIanaTz: boolean;
  usesMaxDepth: boolean;
  usesDecimalBuiltin?: boolean;
  usesDecimalMetior?: boolean;
  usesDecimalCmpStr?: boolean;
  usesDecimalNumConv?: boolean;
  usesCodePointCmp?: boolean;
  usesIsoDurationParse?: boolean;
  usesTemporalApi?: boolean;
}

export function toZodOptionMode(mode: CodecFieldOptionMode): ZodOptionMode {
  if (mode === 'omit') return 'zod_opt_omit';
  if (mode === 'undefined') return 'zod_opt_undefined';
  if (mode === 'nullish') return 'zod_opt_nullish';
  return 'zod_opt_null';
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

function namedCodec(t: SemType, state: ZodEmitState, fallback: CodecOptions): CodecOptions {
  const u = unwrapType(t);
  if ('area' in u && typeof u.area === 'string' && 'name' in u && typeof u.name === 'string') {
    return codecForType(u, state.meta, state.meta.byAreaName?.get(u.area) ?? state.meta.areaCodec);
  }
  return codecForType(t, state.meta, fallback);
}

function objectBuilderForExtraKeys(opts: CodecOptions): 'z.strictObject' | 'z.looseObject' | 'z.object' {
  const mode = opts.extra_keys ?? 'reject';
  return mode === 'reject' ? 'z.strictObject' : mode === 'passthrough' ? 'z.looseObject' : 'z.object';
}

function namedKeyOf(t: SemType): string | undefined {
  if (t.kind === 'refined_alias') return typeKey(t.area, t.name);
  const u = unwrapType(t);
  return 'area' in u && 'name' in u && u.area !== undefined && u.name !== undefined ? typeKey(u.area, u.name) : undefined;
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
    case 'option': case 'list': case 'set': return collectDirectTypeDeps(u.elem, out), out;
    case 'result': return collectDirectTypeDeps(u.ok, out), collectDirectTypeDeps(u.err, out), out;
    case 'tuple': return u.elems.forEach(el => collectDirectTypeDeps(el, out)), out;
    case 'map': return collectDirectTypeDeps(u.key, out), collectDirectTypeDeps(u.value, out), out;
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
    case 'int':
      return opts.int === 'bigint' ? 'z.bigint()' : 'z.int()';
    case 'decimal': {
      if ((opts.decimal ?? 'string') === 'number') state.usesDecimalNumConv = true;
      if (state.decimalRuntime === 'metior') state.usesDecimalMetior = true;
      else state.usesDecimalBuiltin = true;
      return emitZodDecimalWireExpr(u, opts);
    }
    case 'interval': {
      const elOpts = codecForType(u.elem, state.meta, opts);
      const elSchema = emitZodTypeExpr(u.elem, state, elOpts);
      const elU = unwrapType(u.elem);
      if (elU.kind === 'decimal' && (elOpts.decimal ?? 'string') !== 'number') state.usesDecimalCmpStr = true;
      if (elU.kind === 'string' || (elU.kind === 'refined' && elU.base === 'string')) state.usesCodePointCmp = true;
      if (elU.kind === 'duration' && (elOpts.temporal === 'iso_string' || elOpts.temporal === 'temporal_api')) state.usesIsoDurationParse = true;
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
      if (opts.wire === 'bytes') return 'z.instanceof(Uint8Array)';
      if (opts.wire === 'string') return 'z.string().regex(/^-?\\d+$/)';
      return (opts.timestamp_int ?? opts.int) === 'bigint' ? 'z.bigint()' : 'z.int()';
    }
    case 'refined': {
      const res = buildZodRefinedPrimitive(u, opts);
      if (res.usesIanaTz) state.usesIanaTz = true;
      return res.expr;
    }
    case 'opaque':
      return opts.wire === 'bytes' ? 'z.instanceof(Uint8Array)' : 'z.string()';
    case 'atom':
    case 'entity':
      return 'z.string().min(1)';
    case 'enum':
    case 'subset':
    case 'lattice': {
      const constName = state.membersByKey.get(typeKey(u.area, u.name));
      if (constName !== undefined) return `z.enum(${constName})`;
      const mems = wireEnumMembers(u, namedCodec(u, state, opts));
      return `z.enum([${mems.map(m => JSON.stringify(m)).join(', ')}])`;
    }
    case 'option': {
      const inner = emitZodTypeExpr(u.elem, state, namedCodec(u.elem, state, opts));
      return needsBoxedOption(u.elem)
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
      return `z.array(${emitZodTypeExpr(u.elem, state, namedCodec(u.elem, state, opts))}).check(_canonUniqueItems)`;
    case 'tuple':
      return `z.tuple([${u.elems.map(el => emitZodTypeExpr(el, state, codecForType(el, state.meta, opts))).join(', ')}])`;
    case 'map':
      return `z.array(z.tuple([${emitZodTypeExpr(u.key, state, codecForType(u.key, state.meta, opts))}, ${emitZodTypeExpr(u.value, state, codecForType(u.value, state.meta, opts))}]))`;
    case 'record': {
      const rOpts = u.area !== undefined && u.name !== undefined ? codecForTypeEntry(u.area, u.name, state.meta, opts) : opts;
      const fields = [...u.fields.entries()].map(([fn, ft]) =>
        formatZodField(fn, resolveWireFieldName(fn, rOpts), ft, undefined, state, rOpts),
      );
      let expr = `${objectBuilderForExtraKeys(rOpts)}({ ${fields.join(', ')} })`;
      if (u.where !== undefined) {
        const w = lowerRecordWhereToZodCheck(u.where, u, rOpts, state.meta, u.name ?? 'Record', state.enumMemberMap);
        if (w.usesIanaTz) state.usesIanaTz = true;
        if (w.usesDecimalCmpStr) state.usesDecimalCmpStr = true;
        expr += w.chains.join('');
      }
      return expr;
    }
    case 'union':
      return emitZodUnionExpr(u, state, opts);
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
      const defLit = compileWireDefaultExpr(defaultExpr, ft, state.meta, isOpt ? { ...opts, option: fMode } : opts);
      schema = `${schema}.default(${defLit})`;
    }
  }
  return `${tsObjPropKey(wireField)}: ${schema}`;
}

function emitZodUnionExpr(u: Extract<SemType, { kind: 'union' }>, state: ZodEmitState, opts: CodecOptions): string {
  const isUntagged = opts.union_style === 'untagged_exclusive';
  const objFn = objectBuilderForExtraKeys(opts);
  const branches: string[] = [];
  const tagFields = new Set<string>();
  let allStringTags = true;

  for (const [vn, argTs] of u.variants) {
    const nf = u.namedVariants?.get(vn);
    const vCfg = opts.variants?.[vn];
    if (isUntagged) {
      if (nf !== undefined) {
        const vOpts = resolveVariantCodecOptions(opts, vn, nf.map(f => f.name));
        branches.push(
          `${objectBuilderForExtraKeys(vOpts)}({ ${nf.map(f => formatZodField(f.name, resolveWireFieldName(f.name, vOpts), f.type, f.defaultValue, state, vOpts)).join(', ')} })`,
        );
      } else if (argTs.length === 0) {
        branches.push(`z.literal(${wireVariantTagLiteral(resolveUnionVariantWireTag(vn, opts))})`);
      } else if (argTs.length === 1) {
        branches.push(emitZodTypeExpr(argTs[0]!, state, codecForType(argTs[0]!, state.meta, opts)));
      } else {
        branches.push(`z.tuple([${argTs.map(at => emitZodTypeExpr(at, state, codecForType(at, state.meta, opts))).join(', ')}])`);
      }
      continue;
    }
    const { tagField, wireTag } = resolveUnionTagMeta(vn, u.namedVariants !== undefined && u.namedVariants.size > 0, opts);
    tagFields.add(tagField);
    if (typeof wireTag !== 'string') allStringTags = false;
    const props = [`${tsObjPropKey(tagField)}: z.literal(${wireVariantTagLiteral(wireTag)})`];
    const vOpts = nf !== undefined ? resolveVariantCodecOptions(opts, vn, nf.map(f => f.name)) : opts;
    if (nf !== undefined) {
      nf.forEach(f =>
        props.push(formatZodField(f.name, resolveWireFieldName(f.name, vOpts), f.type, f.defaultValue, state, vOpts)),
      );
    } else if (vCfg !== undefined) {
      argTs.forEach((at, i) =>
        props.push(
          `${tsObjPropKey(vCfg.fields?.[i] ?? resolveWireFieldName(`arg${i}`, opts))}: ${emitZodTypeExpr(at, state, codecForType(at, state.meta, opts))}`,
        ),
      );
    } else if (argTs.length > 0) {
      props.push(
        `${tsObjPropKey(opts.content_field ?? 'args')}: z.tuple([${argTs.map(at => emitZodTypeExpr(at, state, codecForType(at, state.meta, opts))).join(', ')}])`,
      );
    }
    branches.push(`${objectBuilderForExtraKeys(vOpts)}({ ${props.join(', ')} })`);
  }

  if (branches.length === 0) return 'z.never()';
  if (isUntagged) return branches.length === 1 ? branches[0]! : `z.xor([${branches.join(', ')}])`;
  if (tagFields.size === 1 && allStringTags && branches.length >= 2) {
    return `z.discriminatedUnion(${JSON.stringify([...tagFields][0]!)}, [${branches.join(', ')}])`;
  }
  return branches.length === 1 ? branches[0]! : `z.union([${branches.join(', ')}])`;
}

/** Emits a TypeScript type expression for either the wire (`*Wire`) or domain (`*Domain`) surface. */
export function emitZodTypeTS(
  t: SemType,
  state: ZodEmitState,
  opts: CodecOptions,
  mode: 'wire' | 'domain',
  skipNamedRef = false,
): string {
  const sfx = mode === 'domain' ? 'Domain' : 'Wire';
  const rec = (st: SemType, so = namedCodec(st, state, opts)) => emitZodTypeTS(st, state, so, mode, false);
  if (!skipNamedRef && t.kind === 'refined_alias') {
    const k = typeKey(t.area, t.name);
    const n = state.tsNameByKey.get(k);
    if (n !== undefined) {
      const keepRef = mode === 'domain' ? state.domainKeys?.has(k) : state.recursiveKeys.has(k);
      return keepRef ? `${n}${sfx}` : emitZodTypeTS(t.base, state, opts, mode, false);
    }
    return emitZodTypeTS(t.base, state, opts, mode, true);
  }
  const u = unwrapType(t);
  const k = !skipNamedRef ? namedKeyOf(u) : undefined;
  if (k !== undefined && state.tsNameByKey.has(k)) {
    const keepRef = mode === 'domain' ? state.domainKeys?.has(k) : state.recursiveKeys.has(k);
    return keepRef ? `${state.tsNameByKey.get(k)!}${sfx}` : emitZodTypeTS(u, state, opts, mode, true);
  }
  switch (u.kind) {
    case 'unit':
      return 'undefined';
    case 'bool':
      return 'boolean';
    case 'string':
    case 'atom':
    case 'entity':
      return 'string';
    case 'int':
      return opts.int === 'bigint' ? 'bigint' : 'number';
    case 'decimal':
      return emitZodDecimalTS(u, opts, mode, state.decimalRuntime ?? 'builtin');
    case 'interval':
      return `Readonly<{ start: ${rec(u.elem)}; end: ${rec(u.elem)} }>`;
    case 'duration': {
      const tTs = emitZodTemporalTS('duration', opts, mode);
      if (tTs !== null) return tTs;
      return (opts.duration_int ?? opts.int) === 'bigint' ? 'bigint' : 'number';
    }
    case 'timestamp': {
      const tTs = emitZodTemporalTS('timestamp', opts, mode);
      if (tTs !== null) return tTs;
      if (opts.wire === 'bytes') return 'Uint8Array';
      if (opts.wire === 'string') return 'string';
      return (opts.timestamp_int ?? opts.int) === 'bigint' ? 'bigint' : 'number';
    }
    case 'refined':
      return u.base === 'int' ? (opts.int === 'bigint' ? 'bigint' : 'number') : 'string';
    case 'opaque':
      return opts.wire === 'bytes' ? 'Uint8Array' : 'string';
    case 'enum':
    case 'subset':
    case 'lattice': {
      const mems = wireEnumMembers(u, codecForType(u, state.meta, opts));
      return mems.length > 0 ? mems.map(m => JSON.stringify(m)).join(' | ') : 'never';
    }
    case 'option': {
      const inner = rec(u.elem);
      return needsBoxedOption(u.elem)
        ? `({ readonly tag: "none" } | { readonly tag: "some"; readonly value: ${inner} })`
        : `(${inner}${wireOptionSuffix(opts.option ?? 'null')})`;
    }
    case 'result':
      return `({ readonly ok: true; readonly value: ${rec(u.ok)} } | { readonly ok: false; readonly value: ${rec(u.err)} })`;
    case 'list':
      return `readonly (${rec(u.elem)})[]`;
    case 'set':
      return mode === 'domain' ? `ReadonlySet<${rec(u.elem)}>` : `readonly (${rec(u.elem)})[]`;
    case 'tuple':
      return `readonly [${u.elems.map(el => rec(el)).join(', ')}]`;
    case 'map':
      return mode === 'domain' ? `ReadonlyMap<${rec(u.key)}, ${rec(u.value)}>` : `readonly (readonly [${rec(u.key)}, ${rec(u.value)}])[]`;
    case 'record': {
      const rOpts = u.area !== undefined && u.name !== undefined ? codecForTypeEntry(u.area, u.name, state.meta, opts) : opts;
      return `{ ${[...u.fields.entries()].map(([fn, ft]) => formatTsField(fn, resolveWireFieldName(fn, rOpts), ft, false, state, rOpts, mode)).join('; ')} }`;
    }
    case 'union': {
      const isUntagged = mode === 'wire' && opts.union_style === 'untagged_exclusive';
      const branches = [...u.variants.entries()].map(([vn, argTs]) => {
        const nf = u.namedVariants?.get(vn);
        const vCfg = opts.variants?.[vn];
        const vOpts = nf !== undefined ? resolveVariantCodecOptions(opts, vn, nf.map(f => f.name)) : opts;
        if (isUntagged) {
          if (nf !== undefined) {
            return `{ ${nf.map(f => formatTsField(f.name, resolveWireFieldName(f.name, vOpts), f.type, f.defaultValue !== undefined, state, vOpts, mode)).join('; ')} }`;
          }
          if (argTs.length === 0) return wireVariantTagLiteral(resolveUnionVariantWireTag(vn, opts));
          return argTs.length === 1 ? rec(argTs[0]!) : `readonly [${argTs.map(a => rec(a)).join(', ')}]`;
        }
        const { tagField, wireTag } = resolveUnionTagMeta(vn, u.namedVariants !== undefined && u.namedVariants.size > 0, opts);
        const props = [`readonly ${tsTypePropKey(tagField)}: ${wireVariantTagLiteral(wireTag)}`];
        if (nf !== undefined) {
          nf.forEach(f => {
            const key = mode === 'domain' ? f.name : resolveWireFieldName(f.name, vOpts);
            const hasDef = mode === 'wire' && f.defaultValue !== undefined;
            props.push(formatTsField(f.name, key, f.type, hasDef, state, vOpts, mode));
          });
        } else if (vCfg !== undefined && mode === 'wire') {
          argTs.forEach((a, i) => props.push(`readonly ${tsTypePropKey(vCfg.fields?.[i] ?? resolveWireFieldName(`arg${i}`, opts))}: ${rec(a)}`));
        } else if (argTs.length > 0) {
          props.push(`readonly ${tsTypePropKey(opts.content_field ?? 'args')}: readonly [${argTs.map(a => rec(a)).join(', ')}]`);
        }
        return `{ ${props.join('; ')} }`;
      });
      return branches.length > 0 ? branches.join(' | ') : 'never';
    }
    default:
      return 'unknown';
  }
}

function formatTsField(
  canonField: string,
  outKey: string,
  ft: SemType,
  hasDefault: boolean,
  state: ZodEmitState,
  opts: CodecOptions,
  mode: 'wire' | 'domain',
): string {
  const uf = unwrapType(ft);
  const isOpt = uf.kind === 'option' && !needsBoxedOption(uf.elem);
  const fMode = isOpt ? resolveFieldOptionMode(canonField, outKey, opts) : (opts.option ?? 'null');
  const q = mode === 'wire' && !isWireFieldRequired(isOpt, fMode, hasDefault, opts.wire_require_defaults === true) ? '?' : '';
  const tsT = isOpt
    ? `${emitZodTypeTS(uf.elem, state, codecForType(uf.elem, state.meta, opts), mode)}${wireOptionSuffix(fMode)}`
    : emitZodTypeTS(ft, state, codecForType(ft, state.meta, opts), mode);
  return `readonly ${tsTypePropKey(outKey)}${q}: ${tsT}`;
}
