/**
 * TypeScript surface type renderer (`*Wire` / `*Domain`) for Zod 4 codegen.
 * Consumes `tsReadonlyModifier` (`canon_typescript.rules.canon.ts`) to prevent
 * repeated `readonly` modifiers on nested tuples/arrays (`TS1354`, T4 / F13).
 */

import { codecForType, codecForTypeEntry, wireEnumMembers } from '../../../core/app-codec.ts';
import {
  resolveCodecBytesEncoding,
  resolveFieldOptionMode,
  resolveUnionVariantWireTag,
  resolveVariantCodecOptions,
  resolveWireFieldName,
  type CodecOptions,
} from '../../../core/config-codec.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { tsReadonlyModifier } from '../canon_typescript.rules.canon.ts';
import { isWireFieldRequired, resolveUnionTagMeta, wireOptionSuffix, wireVariantTagLiteral } from './app-codec-wire.ts';
import { tsTypePropKey } from './app-rewrite.ts';
import { typeKey } from './names.ts';
import type { ZodEmitState } from './zod-types.ts';
import { emitZodDecimalTS, emitZodTemporalTS } from './zod-v09.ts';

/** Returns true when `tsType` contains a `|` or `&` at top level (outside strings, `()`, `[]`, `{}`, `<>`). */
function hasTopLevelUnionOrIntersection(tsType: string): boolean {
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let angle = 0;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < tsType.length; i++) {
    const ch = tsType[i]!;
    if (quote !== null) {
      if (ch === '\\') {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '(') paren++;
    else if (ch === ')') paren = Math.max(0, paren - 1);
    else if (ch === '[') bracket++;
    else if (ch === ']') bracket = Math.max(0, bracket - 1);
    else if (ch === '{') brace++;
    else if (ch === '}') brace = Math.max(0, brace - 1);
    else if (ch === '<') angle++;
    else if (ch === '>' && tsType[i - 1] !== '=') angle = Math.max(0, angle - 1);
    else if (paren === 0 && bracket === 0 && brace === 0 && angle === 0 && (ch === '|' || ch === '&')) return true;
  }
  return false;
}

/** Wraps `elemTypeTs` in `readonly ...[]`, parenthesizing nested `readonly ` (TS1354) and top-level unions/intersections. */
export function wrapReadonlyArray(elemTypeTs: string): string {
  const alreadyReadonly = elemTypeTs.trimStart().startsWith('readonly ');
  const placement = tsReadonlyModifier(false, true, alreadyReadonly);
  const wrapParens = placement !== 'ts_ro_emit' || hasTopLevelUnionOrIntersection(elemTypeTs);
  return wrapParens ? `readonly (${elemTypeTs})[]` : `readonly ${elemTypeTs}[]`;
}

/** Wraps tuple elements in `readonly [...]` via `tsReadonlyModifier`. */
export function wrapReadonlyTuple(elemTypeTsList: readonly string[]): string {
  const body = `[${elemTypeTsList.join(', ')}]`;
  return tsReadonlyModifier(true, false, false) === 'ts_ro_emit' ? `readonly ${body}` : body;
}

export function namedKeyOf(t: SemType): string | undefined {
  if (t.kind === 'refined_alias') return typeKey(t.area, t.name);
  const u = unwrapType(t);
  return 'area' in u && 'name' in u && u.area !== undefined && u.name !== undefined ? typeKey(u.area, u.name) : undefined;
}

export function namedCodec(t: SemType, state: ZodEmitState, fallback: CodecOptions): CodecOptions {
  const u = unwrapType(t);
  if ('area' in u && typeof u.area === 'string' && 'name' in u && typeof u.name === 'string') {
    return codecForType(u, state.meta, state.meta.byAreaName?.get(u.area) ?? state.meta.areaCodec);
  }
  return codecForType(t, state.meta, fallback);
}

function resolveNamedZodTypeRef(
  k: string,
  n: string,
  mode: 'wire' | 'domain',
  sfx: string,
  state: ZodEmitState,
): string | null {
  if (state.availableSchemaKeys?.has(k)) {
    if (mode === 'wire') return state.recursiveKeys.has(k) ? `${n}Wire` : `z.infer<typeof ${n}WireSchema>`;
    return state.domainKeys?.has(k) ? `${n}Domain` : state.recursiveKeys.has(k) ? `${n}Wire` : `z.infer<typeof ${n}WireSchema>`;
  }
  if (state.recursiveKeys.has(k)) {
    return mode === 'domain' && state.domainKeys?.has(k) ? `${n}Domain` : `${n}Wire`;
  }
  const keepRef = mode === 'domain' ? state.domainKeys?.has(k) : false;
  return keepRef ? `${n}${sfx}` : null;
}

/** Emits a TypeScript type expression for either the wire (`*Wire`) or domain (`*Domain`) surface. */
export function emitZodTypeTS(t: SemType, state: ZodEmitState, opts: CodecOptions, mode: 'wire' | 'domain', skipNamedRef = false): string {
  const sfx = mode === 'domain' ? 'Domain' : 'Wire';
  const rec = (st: SemType, so = namedCodec(st, state, opts), skip = false) => emitZodTypeTS(st, state, so, mode, skip);
  if (!skipNamedRef && t.kind === 'refined_alias') {
    const k = typeKey(t.area, t.name);
    const n = state.tsNameByKey.get(k);
    if (n !== undefined) {
      return resolveNamedZodTypeRef(k, n, mode, sfx, state) ?? emitZodTypeTS(t.base, state, opts, mode, false);
    }
    return emitZodTypeTS(t.base, state, opts, mode, true);
  }
  const u = unwrapType(t);
  const k = !skipNamedRef ? namedKeyOf(u) : undefined;
  if (k !== undefined && state.tsNameByKey.has(k)) {
    const n = state.tsNameByKey.get(k)!;
    return resolveNamedZodTypeRef(k, n, mode, sfx, state) ?? emitZodTypeTS(u, state, opts, mode, true);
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
    case 'bytes':
      return mode === 'domain' || resolveCodecBytesEncoding(opts) === 'raw' ? 'Uint8Array' : 'string';
    case 'int':
      return opts.int === 'bigint' ? 'bigint' : 'number';
    case 'decimal':
      if (mode === 'domain') {
        if (state.decimalRuntime === 'metior') state.usesDecimalMetior = true;
        else state.usesDecimalBuiltin = true;
      }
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
      if (u.intValues !== undefined) {
        const vals = u.members.map(m => String(u.intValues!.get(m)!));
        return vals.length > 0 ? vals.join(' | ') : 'never';
      }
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
      return wrapReadonlyArray(rec(u.elem));
    case 'set':
      return mode === 'domain' ? `ReadonlySet<${rec(u.elem)}>` : wrapReadonlyArray(rec(u.elem));
    case 'tuple':
      return wrapReadonlyTuple(u.elems.map(el => rec(el)));
    case 'map':
      return mode === 'domain'
        ? `ReadonlyMap<${rec(u.key)}, ${rec(u.value)}>`
        : wrapReadonlyArray(wrapReadonlyTuple([rec(u.key), rec(u.value)]));
    case 'record': {
      const rOpts = u.area !== undefined && u.name !== undefined ? codecForTypeEntry(u.area, u.name, state.meta, opts) : opts;
      const rest = u.restField;
      const entries = [...u.fields.entries()].filter(([fn]) => rest === undefined || fn !== rest.name);
      if (rest !== undefined) {
        const restSig = `{ readonly [key: string]: ${rec(rest.valueType)} }`;
        if (entries.length === 0) return restSig;
        const fixedObj = `{ ${entries.map(([fn, ft]) => formatTsField(fn, resolveWireFieldName(fn, rOpts), ft, false, state, rOpts, mode)).join('; ')} }`;
        return `${fixedObj} & ${restSig}`;
      }
      return `{ ${entries.map(([fn, ft]) => formatTsField(fn, resolveWireFieldName(fn, rOpts), ft, false, state, rOpts, mode)).join('; ')} }`;
    }
    case 'union': {
      const isUntagged = mode === 'wire' && (opts.union_style === 'untagged_exclusive' || opts.union_style === 'untagged');
      const branches = [...u.variants.entries()].map(([vn, argTs]) => {
        const nf = u.namedVariants?.get(vn);
        const vCfg = opts.variants?.[vn];
        const vOpts =
          nf !== undefined
            ? resolveVariantCodecOptions(
                opts,
                vn,
                nf.map(f => f.name),
              )
            : opts;
        if (isUntagged) {
          if (nf !== undefined) {
            return `{ ${nf.map(f => formatTsField(f.name, resolveWireFieldName(f.name, vOpts), f.type, f.defaultValue !== undefined, state, vOpts, mode)).join('; ')} }`;
          }
          if (argTs.length === 0) return wireVariantTagLiteral(resolveUnionVariantWireTag(vn, opts));
          return argTs.length === 1 ? rec(argTs[0]!) : wrapReadonlyTuple(argTs.map(a => rec(a)));
        }
        const { tagField, wireTag } = resolveUnionTagMeta(vn, u.namedVariants !== undefined && u.namedVariants.size > 0, opts);
        const props = [`readonly ${tsTypePropKey(tagField)}: ${wireVariantTagLiteral(wireTag)}`];
        if (nf !== undefined) {
          nf.forEach(f => {
            const key = mode === 'domain' ? f.name : resolveWireFieldName(f.name, vOpts);
            const hasDef = mode === 'wire' && f.defaultValue !== undefined;
            props.push(formatTsField(f.name, key, f.type, hasDef, state, vOpts, mode));
          });
        } else if (vCfg?.fields !== undefined && vCfg.fields.length > 0 && argTs.length > 0 && mode === 'wire') {
          argTs.forEach((a, i) =>
            props.push(`readonly ${tsTypePropKey(vCfg.fields?.[i] ?? resolveWireFieldName(`arg${i}`, opts))}: ${rec(a)}`),
          );
        } else if (argTs.length > 0) {
          props.push(`readonly ${tsTypePropKey(opts.content_field ?? 'args')}: ${wrapReadonlyTuple(argTs.map(a => rec(a)))}`);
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
