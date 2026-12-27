/**
 * Codec conversion and recursion-depth helpers for Zod 4 codegen (`zod-emitter.ts`).
 */

import { codecForType, codecForTypeEntry, type AppCodecMeta } from '../../../core/app-codec.ts';
import { resolveTsBytesCodecPlan, resolveTsCodecElemOpts, resolveTsNamedCodecRef } from './app-codec-wire.ts';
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
import { compileUntaggedShapeCheckExpr, isNoneDefaultExpr, resolveUnionTagMeta, wireVariantTagLiteral } from './app-codec-wire.ts';
import { compileTsClosedDefaultExpr } from './default-value.ts';
import { tsObjPropKey, tsPropAccess } from './app-rewrite.ts';
import { typeKey } from './names.ts';
import { emitZodTypeTS, wrapReadonlyArray, type ZodEmitState } from './zod-types.ts';
import { emitZodDecimalCodecExpr, emitZodTemporalCodecExpr, tsMapKeyModeSpec } from './zod-v09.ts';

export function wireDiffersFromDomain(t: SemType, meta: AppCodecMeta, opts: CodecOptions, seen: Set<string> = new Set()): boolean {
  if (t.kind === 'refined_alias') {
    const k = `ra:${typeKey(t.area, t.name)}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return wireDiffersFromDomain(t.base, meta, codecForType(t, meta, meta.byAreaName?.get(t.area) ?? meta.areaCodec), seen);
  }
  const u = unwrapType(t);
  switch (u.kind) {
    case 'set':
    case 'decimal':
      return true;
    case 'bytes':
      return resolveCodecBytesEncoding(opts) !== 'raw';
    case 'timestamp':
    case 'duration':
      return opts.temporal === 'temporal_api';
    case 'interval':
      return wireDiffersFromDomain(u.elem, meta, codecForType(u.elem, meta, opts), seen);
    case 'union': {
      const uOpts = codecForTypeEntry(u.area, u.name, meta, meta.byAreaName?.get(u.area) ?? meta.areaCodec);
      if (uOpts.union_style === 'untagged_exclusive' || uOpts.union_style === 'untagged') return true;
      const k = `u:${typeKey(u.area, u.name)}`;
      if (seen.has(k)) return false;
      seen.add(k);
      for (const [vn, argTs] of u.variants) {
        const list = u.namedVariants?.get(vn)?.map(f => f.type) ?? argTs;
        if (list.some(at => wireDiffersFromDomain(at, meta, uOpts, seen))) return true;
      }
      return false;
    }
    case 'record': {
      const rOpts =
        u.area !== undefined && u.name !== undefined
          ? codecForTypeEntry(u.area, u.name, meta, meta.byAreaName?.get(u.area) ?? meta.areaCodec)
          : opts;
      const k = u.area !== undefined && u.name !== undefined ? `r:${typeKey(u.area, u.name)}` : undefined;
      if (k !== undefined) {
        if (seen.has(k)) return false;
        seen.add(k);
      }
      const rest = u.restField;
      if (rest !== undefined && wireDiffersFromDomain(rest.valueType, meta, rOpts, seen)) return true;
      return [...u.fields.entries()].some(
        ([fn, ft]) => (rest === undefined || fn !== rest.name) && wireDiffersFromDomain(ft, meta, rOpts, seen),
      );
    }
    case 'option':
    case 'list':
      return wireDiffersFromDomain(u.elem, meta, opts, seen);
    case 'result':
      return wireDiffersFromDomain(u.ok, meta, opts, seen) || wireDiffersFromDomain(u.err, meta, opts, seen);
    case 'tuple':
      return u.elems.some(e => wireDiffersFromDomain(e, meta, opts, seen));
    case 'map':
      return true;
    default:
      return false;
  }
}

function namedFieldCodec(fn: string, wk: string, ft: SemType, opts: CodecOptions): { isOpt: boolean; fMode: string } {
  const uf = unwrapType(ft);
  const isOpt = uf.kind === 'option' && !needsBoxedOption(uf.elem);
  return { isOpt, fMode: isOpt ? resolveFieldOptionMode(fn, wk, opts) : (opts.option ?? 'null') };
}

export function emitCodecConvertExpr(
  val: string,
  t: SemType,
  state: ZodEmitState,
  opts: CodecOptions,
  dir: 'decode' | 'encode',
  skipNamedRef = false,
): string {
  if (!wireDiffersFromDomain(t, state.meta, opts)) return val;
  const namedRef = resolveTsNamedCodecRef(t, state.tsNameByKey, skipNamedRef);
  if (namedRef !== undefined) return `${namedRef}Codec.${dir}(${val} as Parameters<typeof ${namedRef}Codec.${dir}>[0])`;
  const u = unwrapType(t);
  const rec = (e: string, st: SemType) =>
    emitCodecConvertExpr(e, st, state, resolveTsCodecElemOpts(st, state.meta, opts), dir);
  switch (u.kind) {
    case 'decimal':
      if ((opts.decimal ?? 'string') === 'number') state.usesDecimalNumConv = true;
      if (state.decimalRuntime === 'metior') state.usesDecimalMetior = true;
      else state.usesDecimalBuiltin = true;
      return emitZodDecimalCodecExpr(val, u, opts, dir, state.decimalRuntime ?? 'builtin');
    case 'bytes': {
      const { encoding: enc, minB: minVal, maxB: maxVal } = resolveTsBytesCodecPlan(u, state.meta, opts);
      if (enc === 'raw') return val;
      state.usesBytesCodec = true;
      if (dir === 'encode') return `encodeBytesWire(${val}, ${JSON.stringify(enc)}) as string`;
      const minB = minVal ?? 'undefined';
      const maxB = maxVal ?? 'undefined';
      return minB === 'undefined' && maxB === 'undefined'
        ? `decodeBytesWire(${val}, ${JSON.stringify(enc)})`
        : `decodeBytesWire(${val}, ${JSON.stringify(enc)}, ${minB}, ${maxB})`;
    }
    case 'timestamp':
    case 'duration': {
      const te = emitZodTemporalCodecExpr(val, u.kind, opts, dir);
      return te ?? val;
    }
    case 'interval': {
      const elOpts = codecForType(u.elem, state.meta, opts);
      const elT = emitZodTypeTS(u.elem, state, elOpts, dir === 'decode' ? 'wire' : 'domain');
      return `((_iv) => ({ start: ${emitCodecConvertExpr('_iv.start', u.elem, state, elOpts, dir)}, end: ${emitCodecConvertExpr('_iv.end', u.elem, state, elOpts, dir)} }))(${val} as { start: ${elT}; end: ${elT} })`;
    }
    case 'set': {
      const elT = emitZodTypeTS(u.elem, state, codecForType(u.elem, state.meta, opts), dir === 'decode' ? 'wire' : 'domain');
      return dir === 'decode'
        ? `new Set((${val} as ${wrapReadonlyArray(elT)}).map((_x) => ${rec('_x', u.elem)}))`
        : `[...(${val} as ReadonlySet<${elT}>)].map((_x) => ${rec('_x', u.elem)})`;
    }
    case 'list': {
      const elT = emitZodTypeTS(u.elem, state, codecForType(u.elem, state.meta, opts), dir === 'decode' ? 'wire' : 'domain');
      return `(${val} as ${wrapReadonlyArray(elT)}).map((_x) => ${rec('_x', u.elem)})`;
    }
    case 'option': {
      const elT = emitZodTypeTS(u.elem, state, codecForType(u.elem, state.meta, opts), dir === 'decode' ? 'wire' : 'domain');
      return needsBoxedOption(u.elem)
        ? `((_b) => _b.tag === "none" ? _b : { tag: "some" as const, value: ${rec('_b.value', u.elem)} })(${val} as { readonly tag: "none" } | { readonly tag: "some"; readonly value: ${elT} })`
        : `((_o) => _o === null || _o === undefined ? _o : ${rec('_o', u.elem)})(${val} as ${elT} | null | undefined)`;
    }
    case 'tuple': {
      const mode = dir === 'decode' ? 'wire' : 'domain';
      const elTs = u.elems.map(el => emitZodTypeTS(el, state, codecForType(el, state.meta, opts), mode));
      return `((_t) => [${u.elems.map((el, i) => rec(`_t[${i}]`, el)).join(', ')}] as const)(${val} as readonly [${elTs.join(', ')}])`;
    }
    case 'result': {
      const mode = dir === 'decode' ? 'wire' : 'domain';
      const okT = emitZodTypeTS(u.ok, state, codecForType(u.ok, state.meta, opts), mode);
      const errT = emitZodTypeTS(u.err, state, codecForType(u.err, state.meta, opts), mode);
      const rT = `({ readonly ok: true; readonly value: ${okT} } | { readonly ok: false; readonly value: ${errT} })`;
      return `((_res) => _res.ok ? { ok: true as const, value: ${rec('_res.value', u.ok)} } : { ok: false as const, value: ${rec('_res.value', u.err)} })(${val} as ${rT})`;
    }
    case 'map': {
      state.usesMapDupCheck = true;
      const mode = dir === 'decode' ? 'wire' : 'domain';
      const kOpts = codecForType(u.key, state.meta, opts);
      const kT = emitZodTypeTS(u.key, state, kOpts, mode);
      const vT = emitZodTypeTS(u.value, state, codecForType(u.value, state.meta, opts), mode);
      const keyMode = tsMapKeyModeSpec(u.key, state.meta, kOpts);
      const modeArg = keyMode === 'default' ? '' : `, ${JSON.stringify(keyMode)}`;
      return dir === 'decode'
        ? `_canonBuildMap((${val} as readonly (readonly [${kT}, ${vT}])[]).map(([_k, _v]) => [${rec('_k', u.key)}, ${rec('_v', u.value)}] as const)${modeArg})`
        : `[...(${val} as ReadonlyMap<${kT}, ${vT}>).entries()].map(([_k, _v]) => [${rec('_k', u.key)}, ${rec('_v', u.value)}] as const)`;
    }
    case 'record': {
      const rOpts =
        u.area !== undefined && u.name !== undefined
          ? codecForTypeEntry(u.area, u.name, state.meta, state.meta.byAreaName?.get(u.area) ?? state.meta.areaCodec)
          : opts;
      const rest = u.restField;
      const fixedEntries = [...u.fields.entries()].filter(([fn]) => rest === undefined || fn !== rest.name);
      const fixedWireKeys = fixedEntries.map(([fn]) => resolveWireFieldName(fn, rOpts));
      const fields = fixedEntries.map(([, ft], i) => {
        const wk = fixedWireKeys[i]!;
        return `${tsObjPropKey(wk)}: ${rec(tsPropAccess('_r', wk), ft)}`;
      });
      if (rest === undefined) return `((_r) => ({ ${fields.join(', ')} }))(${val})`;
      const fixedSet = JSON.stringify(fixedWireKeys);
      const restValT = emitZodTypeTS(
        rest.valueType,
        state,
        codecForType(rest.valueType, state.meta, rOpts),
        dir === 'decode' ? 'wire' : 'domain',
      );
      return `((_r) => { const _out: Record<string, unknown> = { ${fields.join(', ')} }; const _fx = new Set<string>(${fixedSet}); for (const [_ek, _ev] of Object.entries(_r as Record<string, unknown>)) { if (!_fx.has(_ek)) Object.defineProperty(_out, _ek, { value: ${rec(`(_ev as ${restValT})`, rest.valueType)}, enumerable: true, configurable: true, writable: true }); } return _out; })(${val})`;
    }
    case 'union': {
      const isUntagged = opts.union_style === 'untagged_exclusive' || opts.union_style === 'untagged';
      const surf = dir === 'decode' ? 'wire' : 'domain';
      const branches = [...u.variants.entries()].map(([vn, argTs]) => {
        const nf = u.namedVariants?.get(vn);
        const vOpts =
          nf !== undefined
            ? resolveVariantCodecOptions(
                opts,
                vn,
                nf.map(f => f.name),
              )
            : opts;
        const { tagField, wireTag } = resolveUnionTagMeta(vn, u.namedVariants !== undefined && u.namedVariants.size > 0, opts);
        const tagLit = wireVariantTagLiteral(wireTag);
        const cKey = opts.content_field ?? 'args';
        if (dir === 'decode') {
          const guard = isUntagged
            ? compileUntaggedShapeCheckExpr('_u', argTs, nf, resolveUnionVariantWireTag(vn, opts), state.meta, vOpts, vn)
            : `typeof _u === "object" && _u !== null && !Array.isArray(_u) && (_u as Record<string, unknown>)[${JSON.stringify(tagField)}] === ${tagLit}`;
          if (nf !== undefined) {
            const props = [`${tsObjPropKey(tagField)}: ${tagLit}`];
            const omitStmts: string[] = [];
            nf.forEach(f => {
              const wk = resolveWireFieldName(f.name, vOpts);
              const { isOpt, fMode } = namedFieldCodec(f.name, wk, f.type, vOpts);
              const fOpts: CodecOptions = isOpt ? { ...vOpts, option: fMode as CodecOptions['option'] } : vOpts;
              const ft = emitZodTypeTS(f.type, state, codecForType(f.type, state.meta, fOpts), surf);
              const defVal =
                f.defaultValue !== undefined && !isNoneDefaultExpr(f.defaultValue)
                  ? compileTsClosedDefaultExpr(f.defaultValue, f.type, state.meta, fOpts, `${vn}.${f.name}`)
                  : 'undefined';
              const read = `((Object.prototype.hasOwnProperty.call(_o, ${JSON.stringify(wk)}) ? ${tsPropAccess('_o', wk)} : ${defVal}) as ${ft})`;
              if (isOpt && fMode === 'omit') {
                omitStmts.push(
                  `if (Object.prototype.hasOwnProperty.call(_o, ${JSON.stringify(wk)})) _out[${JSON.stringify(f.name)}] = ${rec(`(${tsPropAccess('_o', wk)} as ${ft})`, f.type)};`,
                );
              } else {
                props.push(`${tsObjPropKey(f.name)}: ${rec(read, f.type)}`);
              }
            });
            return omitStmts.length > 0
              ? `if (${guard}) { const _o = _u as Record<string, unknown>; const _out: Record<string, unknown> = { ${props.join(', ')} }; ${omitStmts.join(' ')} return _out; }`
              : `if (${guard}) { const _o = _u as Record<string, unknown>; return { ${props.join(', ')} }; }`;
          }
          if (argTs.length === 0) return `if (${guard}) return { ${tsObjPropKey(tagField)}: ${tagLit} };`;
          if (isUntagged && argTs.length === 1)
            return `if (${guard}) return { ${tsObjPropKey(tagField)}: ${tagLit}, ${tsObjPropKey(cKey)}: [${rec(`(_u as ${emitZodTypeTS(argTs[0]!, state, codecForType(argTs[0]!, state.meta, opts), surf)})`, argTs[0]!)}] };`;
          const vCfg = opts.variants?.[vn];
          if (!isUntagged && vCfg?.fields !== undefined && vCfg.fields.length > 0) {
            const pReads = argTs.map((a, i) => {
              const fk = vCfg.fields![i] ?? resolveWireFieldName(`arg${i}`, opts);
              return rec(
                `(${tsPropAccess('(_u as Record<string, unknown>)', fk)} as ${emitZodTypeTS(a, state, codecForType(a, state.meta, opts), surf)})`,
                a,
              );
            });
            return `if (${guard}) return { ${tsObjPropKey(tagField)}: ${tagLit}, ${tsObjPropKey(cKey)}: [${pReads.join(', ')}] };`;
          }
          const srcArr = isUntagged
            ? '(_u as readonly unknown[])'
            : `(${tsPropAccess('(_u as Record<string, unknown>)', cKey)} as readonly unknown[])`;
          return `if (${guard}) { const _a = ${srcArr}; return { ${tsObjPropKey(tagField)}: ${tagLit}, ${tsObjPropKey(cKey)}: [${argTs.map((a, i) => rec(`(_a[${i}] as ${emitZodTypeTS(a, state, codecForType(a, state.meta, opts), surf)})`, a)).join(', ')}] }; }`;
        }
        const cond = `(_u as Record<string, unknown>)[${JSON.stringify(tagField)}] === ${tagLit}`;
        if (nf !== undefined) {
          const props = isUntagged ? [] : [`${tsObjPropKey(tagField)}: ${tagLit}`];
          const omitStmts: string[] = [];
          nf.forEach(f => {
            const wk = resolveWireFieldName(f.name, vOpts);
            const { isOpt, fMode } = namedFieldCodec(f.name, wk, f.type, vOpts);
            const fOpts: CodecOptions = isOpt ? { ...vOpts, option: fMode as CodecOptions['option'] } : vOpts;
            const ft = emitZodTypeTS(f.type, state, codecForType(f.type, state.meta, fOpts), surf);
            const src = tsPropAccess('_o', f.name);
            if (isOpt && fMode === 'omit') {
              omitStmts.push(`if (${src} !== undefined) _out[${JSON.stringify(wk)}] = ${rec(`(${src} as ${ft})`, f.type)};`);
            } else {
              props.push(`${tsObjPropKey(wk)}: ${rec(`(${src} as ${ft})`, f.type)}`);
            }
          });
          return omitStmts.length > 0
            ? `if (${cond}) { const _o = _u as Record<string, unknown>; const _out: Record<string, unknown> = { ${props.join(', ')} }; ${omitStmts.join(' ')} return _out; }`
            : `if (${cond}) { const _o = _u as Record<string, unknown>; return { ${props.join(', ')} }; }`;
        }
        if (argTs.length === 0) return `if (${cond}) return ${isUntagged ? tagLit : `{ ${tsObjPropKey(tagField)}: ${tagLit} }`};`;
        const srcArr = `(${tsPropAccess('(_u as Record<string, unknown>)', cKey)} as readonly unknown[])`;
        if (isUntagged && argTs.length === 1)
          return `if (${cond}) return ${rec(`(${srcArr}[0] as ${emitZodTypeTS(argTs[0]!, state, codecForType(argTs[0]!, state.meta, opts), surf)})`, argTs[0]!)};`;
        const vCfg = opts.variants?.[vn];
        if (!isUntagged && vCfg?.fields !== undefined && vCfg.fields.length > 0) {
          const pProps = argTs.map((a, i) => {
            const fk = vCfg.fields![i] ?? resolveWireFieldName(`arg${i}`, opts);
            return `${tsObjPropKey(fk)}: ${rec(`(_a[${i}] as ${emitZodTypeTS(a, state, codecForType(a, state.meta, opts), surf)})`, a)}`;
          });
          return `if (${cond}) { const _a = ${srcArr}; return { ${tsObjPropKey(tagField)}: ${tagLit}, ${pProps.join(', ')} }; }`;
        }
        const mapped = `[${argTs.map((a, i) => rec(`(_a[${i}] as ${emitZodTypeTS(a, state, codecForType(a, state.meta, opts), surf)})`, a)).join(', ')}]`;
        return `if (${cond}) { const _a = ${srcArr}; return ${isUntagged ? mapped : `{ ${tsObjPropKey(tagField)}: ${tagLit}, ${tsObjPropKey(cKey)}: ${mapped} }`}; }`;
      });
      return `((_u: unknown) => { ${branches.join(' ')} throw new Error("Invalid union variant"); })(${val})`;
    }
    default:
      return val;
  }
}

export { emitTypeDepthHelper } from './zod-depth.ts';
