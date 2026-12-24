/**
 * Codec conversion and recursion-depth helpers for Zod 4 codegen (`zod-emitter.ts`).
 */

import { codecForType, codecForTypeEntry, type AppCodecMeta } from '../../../core/app-codec.ts';
import {
  resolveFieldOptionMode,
  resolveUnionVariantWireTag,
  resolveVariantCodecOptions,
  resolveWireFieldName,
  type CodecOptions,
} from '../../../core/config-codec.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import { mapKeyModeSpec } from '../../../core/ir/wire-plan/defaults.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import {
  compileUntaggedShapeCheckExpr,
  isNoneDefaultExpr,
  resolveUnionTagMeta,
  wireVariantTagLiteral,
} from './app-codec-wire.ts';
import { compileTsClosedDefaultExpr } from './default-value.ts';
import { tsObjPropKey, tsPropAccess } from './app-rewrite.ts';
import { typeKey } from './names.ts';
import { emitZodTypeTS, wrapReadonlyArray, type ZodEmitState } from './zod-types.ts';
import { emitZodDecimalCodecExpr, emitZodTemporalCodecExpr } from './zod-v09.ts';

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
    case 'timestamp':
    case 'duration':
      return opts.temporal === 'temporal_api';
    case 'interval':
      return wireDiffersFromDomain(u.elem, meta, codecForType(u.elem, meta, opts), seen);
    case 'union': {
      const uOpts = codecForTypeEntry(u.area, u.name, meta, meta.byAreaName?.get(u.area) ?? meta.areaCodec);
      if (uOpts.union_style === 'untagged_exclusive') return true;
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
      const rOpts = u.area !== undefined && u.name !== undefined ? codecForTypeEntry(u.area, u.name, meta, meta.byAreaName?.get(u.area) ?? meta.areaCodec) : opts;
      const k = u.area !== undefined && u.name !== undefined ? `r:${typeKey(u.area, u.name)}` : undefined;
      if (k !== undefined) {
        if (seen.has(k)) return false;
        seen.add(k);
      }
      return [...u.fields.values()].some(ft => wireDiffersFromDomain(ft, meta, rOpts, seen));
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
  if (!skipNamedRef && t.kind === 'refined_alias') {
    const n = state.tsNameByKey.get(typeKey(t.area, t.name));
    if (n !== undefined) return `${n}Codec.${dir}(${val})`;
  }
  const u = unwrapType(t);
  if (!skipNamedRef && (u.kind === 'record' || u.kind === 'union') && u.area !== undefined && u.name !== undefined) {
    const n = state.tsNameByKey.get(typeKey(u.area, u.name));
    if (n !== undefined) return `${n}Codec.${dir}(${val})`;
  }
  const rec = (e: string, st: SemType) =>
    emitCodecConvertExpr(e, st, state, codecForType(st, state.meta, 'area' in st && typeof st.area === 'string' ? (state.meta.byAreaName?.get(st.area) ?? state.meta.areaCodec) : opts), dir);
  switch (u.kind) {
    case 'decimal':
      return emitZodDecimalCodecExpr(val, u, opts, dir, state.decimalRuntime ?? 'builtin');
    case 'timestamp':
    case 'duration': {
      const te = emitZodTemporalCodecExpr(val, u.kind, opts, dir);
      return te ?? val;
    }
    case 'interval': {
      const elOpts = codecForType(u.elem, state.meta, opts);
      const elT = emitZodTypeTS(u.elem, state, elOpts, dir === 'decode' ? 'wire' : 'domain');
      return `((_iv: { start: ${elT}; end: ${elT} }) => ({ start: ${emitCodecConvertExpr('_iv.start', u.elem, state, elOpts, dir)}, end: ${emitCodecConvertExpr('_iv.end', u.elem, state, elOpts, dir)} }))(${val} as { start: ${elT}; end: ${elT} })`;
    }
    case 'set': {
      const elT = emitZodTypeTS(u.elem, state, codecForType(u.elem, state.meta, opts), dir === 'decode' ? 'wire' : 'domain');
      return dir === 'decode'
        ? `new Set((${val} as ${wrapReadonlyArray(elT)}).map((_x: ${elT}) => ${rec('_x', u.elem)}))`
        : `[...(${val} as ReadonlySet<${elT}>)].map((_x: ${elT}) => ${rec('_x', u.elem)})`;
    }
    case 'list': {
      const elT = emitZodTypeTS(u.elem, state, codecForType(u.elem, state.meta, opts), dir === 'decode' ? 'wire' : 'domain');
      return `(${val} as ${wrapReadonlyArray(elT)}).map((_x: ${elT}) => ${rec('_x', u.elem)})`;
    }
    case 'option': {
      const elT = emitZodTypeTS(u.elem, state, codecForType(u.elem, state.meta, opts), dir === 'decode' ? 'wire' : 'domain');
      return needsBoxedOption(u.elem)
        ? `((_b: { readonly tag: "none" } | { readonly tag: "some"; readonly value: ${elT} }) => _b.tag === "none" ? _b : { tag: "some" as const, value: ${rec('_b.value', u.elem)} })(${val} as { readonly tag: "none" } | { readonly tag: "some"; readonly value: ${elT} })`
        : `((_o: ${elT} | null | undefined) => _o === null || _o === undefined ? _o : ${rec('_o', u.elem)})(${val} as ${elT} | null | undefined)`;
    }
    case 'tuple': {
      const mode = dir === 'decode' ? 'wire' : 'domain';
      const elTs = u.elems.map(el => emitZodTypeTS(el, state, codecForType(el, state.meta, opts), mode));
      return `((_t: readonly [${elTs.join(', ')}]) => [${u.elems.map((el, i) => rec(`_t[${i}]`, el)).join(', ')}] as const)(${val} as readonly [${elTs.join(', ')}])`;
    }
    case 'result': {
      const mode = dir === 'decode' ? 'wire' : 'domain';
      const okT = emitZodTypeTS(u.ok, state, codecForType(u.ok, state.meta, opts), mode);
      const errT = emitZodTypeTS(u.err, state, codecForType(u.err, state.meta, opts), mode);
      const rT = `({ readonly ok: true; readonly value: ${okT} } | { readonly ok: false; readonly value: ${errT} })`;
      return `((_res: ${rT}) => _res.ok ? { ok: true as const, value: ${rec('_res.value', u.ok)} } : { ok: false as const, value: ${rec('_res.value', u.err)} })(${val} as ${rT})`;
    }
    case 'map': {
      state.usesMapDupCheck = true;
      const mode = dir === 'decode' ? 'wire' : 'domain';
      const kOpts = codecForType(u.key, state.meta, opts);
      const kT = emitZodTypeTS(u.key, state, kOpts, mode);
      const vT = emitZodTypeTS(u.value, state, codecForType(u.value, state.meta, opts), mode);
      const keyMode = mapKeyModeSpec(u.key, state.meta, kOpts);
      const modeArg = keyMode === 'default' ? '' : `, ${JSON.stringify(keyMode)}`;
      return dir === 'decode'
        ? `_canonBuildMap((${val} as readonly (readonly [${kT}, ${vT}])[]).map(([_k, _v]: readonly [${kT}, ${vT}]) => [${rec('_k', u.key)}, ${rec('_v', u.value)}] as const)${modeArg})`
        : `[...(${val} as ReadonlyMap<${kT}, ${vT}>).entries()].map(([_k, _v]: readonly [${kT}, ${vT}]) => [${rec('_k', u.key)}, ${rec('_v', u.value)}] as const)`;
    }
    case 'record': {
      const rOpts = u.area !== undefined && u.name !== undefined ? codecForTypeEntry(u.area, u.name, state.meta, state.meta.byAreaName?.get(u.area) ?? state.meta.areaCodec) : opts;
      const fields = [...u.fields.entries()].map(([fn, ft]) => {
        const wk = resolveWireFieldName(fn, rOpts);
        return `${tsObjPropKey(wk)}: ${rec(tsPropAccess('_r', wk), ft)}`;
      });
      return `((_r) => ({ ${fields.join(', ')} }))(${val})`;
    }
    case 'union': {
      const isUntagged = opts.union_style === 'untagged_exclusive';
      const surf = dir === 'decode' ? 'wire' : 'domain';
      const branches = [...u.variants.entries()].map(([vn, argTs]) => {
        const nf = u.namedVariants?.get(vn);
        const vOpts = nf !== undefined ? resolveVariantCodecOptions(opts, vn, nf.map(f => f.name)) : opts;
        const { tagField, wireTag } = resolveUnionTagMeta(vn, u.namedVariants !== undefined && u.namedVariants.size > 0, opts);
        const tagLit = wireVariantTagLiteral(wireTag);
        const cKey = opts.content_field ?? 'args';
        if (dir === 'decode') {
          const guard = isUntagged
            ? compileUntaggedShapeCheckExpr('_u', argTs, nf, resolveUnionVariantWireTag(vn, opts), state.meta, vOpts, vn)
            : `typeof _u === "object" && _u !== null && !Array.isArray(_u) && (_u as Record<string, unknown>)[${JSON.stringify(tagField)}] === ${tagLit}`;
          if (nf !== undefined) {
            const props = [`${tsObjPropKey(tagField)}: ${tagLit}`];
            nf.forEach(f => {
              const wk = resolveWireFieldName(f.name, vOpts);
              const { isOpt, fMode } = namedFieldCodec(f.name, wk, f.type, vOpts);
              const fOpts: CodecOptions = isOpt ? { ...vOpts, option: fMode as CodecOptions['option'] } : vOpts;
              const ft = emitZodTypeTS(f.type, state, codecForType(f.type, state.meta, fOpts), surf);
              const defVal = f.defaultValue !== undefined && !isNoneDefaultExpr(f.defaultValue) ? compileTsClosedDefaultExpr(f.defaultValue, f.type, state.meta, fOpts, `${vn}.${f.name}`) : 'undefined';
              const read = `((Object.prototype.hasOwnProperty.call(_o, ${JSON.stringify(wk)}) ? ${tsPropAccess('_o', wk)} : ${defVal}) as ${ft})`;
              props.push(
                isOpt && fMode === 'omit'
                  ? `...(Object.prototype.hasOwnProperty.call(_o, ${JSON.stringify(wk)}) ? { ${tsObjPropKey(f.name)}: ${rec(`(${tsPropAccess('_o', wk)} as ${ft})`, f.type)} } : {})`
                  : `${tsObjPropKey(f.name)}: ${rec(read, f.type)}`,
              );
            });
            return `if (${guard}) { const _o = _u as Record<string, unknown>; return { ${props.join(', ')} }; }`;
          }
          if (argTs.length === 0) return `if (${guard}) return { ${tsObjPropKey(tagField)}: ${tagLit} };`;
          if (isUntagged && argTs.length === 1) return `if (${guard}) return { ${tsObjPropKey(tagField)}: ${tagLit}, ${tsObjPropKey(cKey)}: [${rec(`(_u as ${emitZodTypeTS(argTs[0]!, state, codecForType(argTs[0]!, state.meta, opts), surf)})`, argTs[0]!)}] };`;
          const vCfg = opts.variants?.[vn];
          if (!isUntagged && vCfg?.fields !== undefined && vCfg.fields.length > 0) {
            const pReads = argTs.map((a, i) => {
              const fk = vCfg.fields![i] ?? resolveWireFieldName(`arg${i}`, opts);
              return rec(`(${tsPropAccess('(_u as Record<string, unknown>)', fk)} as ${emitZodTypeTS(a, state, codecForType(a, state.meta, opts), surf)})`, a);
            });
            return `if (${guard}) return { ${tsObjPropKey(tagField)}: ${tagLit}, ${tsObjPropKey(cKey)}: [${pReads.join(', ')}] };`;
          }
          const srcArr = isUntagged ? '(_u as readonly unknown[])' : `(${tsPropAccess('(_u as Record<string, unknown>)', cKey)} as readonly unknown[])`;
          return `if (${guard}) { const _a = ${srcArr}; return { ${tsObjPropKey(tagField)}: ${tagLit}, ${tsObjPropKey(cKey)}: [${argTs.map((a, i) => rec(`(_a[${i}] as ${emitZodTypeTS(a, state, codecForType(a, state.meta, opts), surf)})`, a)).join(', ')}] }; }`;
        }
        const cond = `(_u as Record<string, unknown>)[${JSON.stringify(tagField)}] === ${tagLit}`;
        if (nf !== undefined) {
          const props = isUntagged ? [] : [`${tsObjPropKey(tagField)}: ${tagLit}`];
          nf.forEach(f => {
            const wk = resolveWireFieldName(f.name, vOpts);
            const { isOpt, fMode } = namedFieldCodec(f.name, wk, f.type, vOpts);
            const fOpts: CodecOptions = isOpt ? { ...vOpts, option: fMode as CodecOptions['option'] } : vOpts;
            const ft = emitZodTypeTS(f.type, state, codecForType(f.type, state.meta, fOpts), surf);
            const src = tsPropAccess('_o', f.name);
            props.push(
              isOpt && fMode === 'omit'
                ? `...(${src} === undefined ? {} : { ${tsObjPropKey(wk)}: ${rec(`(${src} as ${ft})`, f.type)} })`
                : `${tsObjPropKey(wk)}: ${rec(`(${src} as ${ft})`, f.type)}`,
            );
          });
          return `if (${cond}) { const _o = _u as Record<string, unknown>; return { ${props.join(', ')} }; }`;
        }
        if (argTs.length === 0) return `if (${cond}) return ${isUntagged ? tagLit : `{ ${tsObjPropKey(tagField)}: ${tagLit} }`};`;
        const srcArr = `(${tsPropAccess('(_u as Record<string, unknown>)', cKey)} as readonly unknown[])`;
        if (isUntagged && argTs.length === 1) return `if (${cond}) return ${rec(`(${srcArr}[0] as ${emitZodTypeTS(argTs[0]!, state, codecForType(argTs[0]!, state.meta, opts), surf)})`, argTs[0]!)};`;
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

function typeContainsTarget(t: SemType, targetKey: string, seen: Set<string> = new Set()): boolean {
  if (t.kind === 'refined_alias') return typeKey(t.area, t.name) === targetKey || typeContainsTarget(t.base, targetKey, seen);
  const u = unwrapType(t);
  if ('area' in u && 'name' in u && typeof u.area === 'string' && typeof u.name === 'string') {
    const k = typeKey(u.area, u.name);
    if (k === targetKey) return true;
    if (seen.has(k)) return false;
    seen.add(k);
  }
  switch (u.kind) {
    case 'option':
    case 'list':
    case 'set':
      return typeContainsTarget(u.elem, targetKey, seen);
    case 'result':
      return typeContainsTarget(u.ok, targetKey, seen) || typeContainsTarget(u.err, targetKey, seen);
    case 'tuple':
      return u.elems.some(e => typeContainsTarget(e, targetKey, seen));
    case 'map':
      return typeContainsTarget(u.key, targetKey, seen) || typeContainsTarget(u.value, targetKey, seen);
    case 'record':
      return [...u.fields.values()].some(ft => typeContainsTarget(ft, targetKey, seen));
    case 'union':
      return [...u.variants.entries()].some(([vn, ats]) => (u.namedVariants?.get(vn)?.map(f => f.type) ?? ats).some(a => typeContainsTarget(a, targetKey, seen)));
    default:
      return false;
  }
}

function emitDepthChildExpr(valExpr: string, t: SemType, targetKey: string, depthFn: string, opts: CodecOptions, meta: AppCodecMeta): string | null {
  if (!typeContainsTarget(t, targetKey)) return null;
  if (t.kind === 'refined_alias') return typeKey(t.area, t.name) === targetKey ? `${depthFn}(${valExpr}, cur + 1)` : emitDepthChildExpr(valExpr, t.base, targetKey, depthFn, opts, meta);
  const u = unwrapType(t);
  if ('area' in u && 'name' in u && typeof u.area === 'string' && typeof u.name === 'string' && typeKey(u.area, u.name) === targetKey) {
    return `${depthFn}(${valExpr}, cur + 1)`;
  }
  switch (u.kind) {
    case 'option': {
      const inner = emitDepthChildExpr(needsBoxedOption(u.elem) ? `${valExpr}.value` : valExpr, u.elem, targetKey, depthFn, opts, meta);
      if (inner === null) return null;
      return needsBoxedOption(u.elem) ? `(${valExpr}?.tag === "some" ? ${inner} : cur)` : `(${valExpr} != null ? ${inner} : cur)`;
    }
    case 'list':
    case 'set': {
      const inner = emitDepthChildExpr('_el', u.elem, targetKey, depthFn, opts, meta);
      return inner !== null ? `(Array.isArray(${valExpr}) ? Math.max(cur, ...${valExpr}.map((_el: unknown) => ${inner})) : cur)` : null;
    }
    case 'tuple': {
      const parts = u.elems.map((el, i) => emitDepthChildExpr(`${valExpr}[${i}]`, el, targetKey, depthFn, opts, meta)).filter((x): x is string => x !== null);
      return parts.length > 0 ? `Math.max(${parts.join(', ')})` : null;
    }
    case 'record': {
      const rOpts = u.area !== undefined && u.name !== undefined ? codecForTypeEntry(u.area, u.name, meta, meta.byAreaName?.get(u.area) ?? meta.areaCodec) : opts;
      const parts = [...u.fields.entries()]
        .map(([fn, ft]) => emitDepthChildExpr(`${valExpr}?.[${JSON.stringify(resolveWireFieldName(fn, rOpts))}]`, ft, targetKey, depthFn, rOpts, meta))
        .filter((x): x is string => x !== null);
      return parts.length > 0 ? `Math.max(${parts.join(', ')})` : null;
    }
    default:
      return null;
  }
}

export function emitTypeDepthHelper(tsName: string, targetKey: string, u: Extract<SemType, { kind: 'union' | 'record' }>, opts: CodecOptions, meta: AppCodecMeta): string[] {
  const fnName = `_depth_${tsName}`;
  const out = [`function ${fnName}(v: unknown, cur = 1): number {`, '  if (typeof v !== "object" || v === null) return 0;', '  const o = v as Record<string, unknown>; let m = cur;'];
  if (u.kind === 'record') {
    for (const [fn, ft] of u.fields) {
      const wk = resolveWireFieldName(fn, opts);
      const expr = emitDepthChildExpr(`o[${JSON.stringify(wk)}]`, ft, targetKey, fnName, opts, meta);
      if (expr !== null) out.push(`  m = Math.max(m, ${expr});`);
    }
  } else {
    const isUntagged = opts.union_style === 'untagged_exclusive';
    for (const [vn, argTs] of u.variants) {
      const nf = u.namedVariants?.get(vn);
      const { tagField, wireTag } = resolveUnionTagMeta(vn, u.namedVariants !== undefined && u.namedVariants.size > 0, opts);
      const checks: string[] = [];
      if (nf !== undefined) {
        const vOpts = resolveVariantCodecOptions(opts, vn, nf.map(f => f.name));
        nf.forEach(f => {
          const wk = resolveWireFieldName(f.name, vOpts);
          const expr = emitDepthChildExpr(`o[${JSON.stringify(wk)}]`, f.type, targetKey, fnName, vOpts, meta);
          if (expr !== null) checks.push(`m = Math.max(m, ${expr});`);
        });
      } else {
        argTs.forEach((at, i) => {
          const src = isUntagged && argTs.length === 1 ? 'v' : `(o[${JSON.stringify(opts.content_field ?? 'args')}] as unknown[])?.[${i}]`;
          const expr = emitDepthChildExpr(src, at, targetKey, fnName, opts, meta);
          if (expr !== null) checks.push(`m = Math.max(m, ${expr});`);
        });
      }
      if (checks.length === 0) continue;
      if (isUntagged) out.push(`  { ${checks.join(' ')} }`);
      else out.push(`  if (o[${JSON.stringify(tagField)}] === ${wireVariantTagLiteral(wireTag)}) { ${checks.join(' ')} }`);
    }
  }
  out.push('  return m;', '}');
  return out;
}
