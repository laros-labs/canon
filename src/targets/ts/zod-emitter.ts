import { codecForType, codecForTypeEntry, resolveAreaAppCodec, wireEnumMembers, type AppCodecMeta } from '../../core/app-codec.ts';
import type { TsAppCodegenConfig } from '../../core/config-codegen.ts';
import { resolveFieldOptionMode, resolveUnionVariantWireTag, resolveVariantCodecOptions, resolveWireFieldName, resolveWireMemberName, type CodecOptions } from '../../core/config-codec.ts';
import type { CanonEmitter, EmitContext, EmittedFile } from '../../core/emitter.ts';
import type { ProgramEnv } from '../../core/env.ts';
import { needsBoxedOption } from '../../core/ir/canonical.ts';
import { lowerProgram } from '../../core/ir/lower.ts';
import { stripGhostIr } from '../../core/ir/strip-ghost.ts';
import { unwrapType, type SemType } from '../../core/types.ts';
import {
  appendZodV09Helpers,
  emitZodDecimalCodecExpr,
  emitZodTemporalCodecExpr,
  type TsZodDecimalRuntime,
} from './codegen/zod-v09.ts';
import {
  compileUntaggedShapeCheckExpr,
  compileWireDefaultExpr,
  isNoneDefaultExpr,
  resolveUnionTagMeta,
  wireVariantTagLiteral,
} from './codegen/app-codec-wire.ts';
import { collectAreaPubSurface } from './codegen/app-modular-pub.ts';
import { tsObjPropKey, tsPropAccess } from './codegen/app-rewrite.ts';
import { buildNameTables, typeKey } from './codegen/names.ts';
import { lowerWhereToZodChains } from './codegen/zod-refinements.ts';
import {
  assertZodWireSchemaPure,
  buildZodMemberConstNames,
  collectDirectTypeDeps,
  emitZodTypeExpr,
  emitZodTypeTS,
  toposortZodTypes,
  type ZodEmitState,
} from './codegen/zod-types.ts';

export const DEFAULT_TS_ZOD_FILE_SUFFIX = '.zod.canon.ts';

export interface TsZodCodegenOptions {
  readonly out_dir?: string;
  readonly pub_only?: boolean;
  readonly file_suffix?: string;
  readonly areas?: Readonly<Record<string, string>>;
  readonly imports?: Readonly<Record<string, string>>;
  readonly int?: 'bigint' | 'number';
  readonly bigint_types?: readonly string[];
  readonly bigint_areas?: readonly string[];
  readonly enum_strip_prefix?: boolean;
  readonly enum_prefixes?: Readonly<Record<string, string>>;
  readonly types_import_suffix?: string;
  readonly wire_only?: boolean;
  readonly decimal_runtime?: TsZodDecimalRuntime;
}

function toCompatAppCfg(cfg?: TsZodCodegenOptions): TsAppCodegenConfig | undefined {
  if (cfg === undefined) return undefined;
  return {
    runtime_roots: [],
    areas: cfg.areas ?? {},
    imports: cfg.imports ?? {},
    ...(cfg.int !== undefined ? { int: cfg.int } : {}),
    ...(cfg.bigint_types !== undefined ? { bigint_types: cfg.bigint_types } : {}),
    ...(cfg.bigint_areas !== undefined ? { bigint_areas: cfg.bigint_areas } : {}),
    ...(cfg.enum_strip_prefix !== undefined ? { enum_strip_prefix: cfg.enum_strip_prefix } : {}),
    ...(cfg.enum_prefixes !== undefined ? { enum_prefixes: cfg.enum_prefixes } : {}),
    ...(cfg.decimal_runtime !== undefined ? { decimal_runtime: cfg.decimal_runtime } : {}),
  };
}

function resolveZodCfg(options?: Readonly<Record<string, unknown>>): TsZodCodegenOptions | undefined {
  return (options?.codegen as TsZodCodegenOptions | undefined) ?? (options?.ts_zod as TsZodCodegenOptions | undefined);
}

function wireDiffersFromDomain(t: SemType, meta: AppCodecMeta, opts: CodecOptions, seen: Set<string> = new Set()): boolean {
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

function emitCodecConvertExpr(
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
        ? `new Set((${val} as readonly ${elT}[]).map((_x: ${elT}) => ${rec('_x', u.elem)}))`
        : `[...(${val} as ReadonlySet<${elT}>)].map((_x: ${elT}) => ${rec('_x', u.elem)})`;
    }
    case 'list': {
      const elT = emitZodTypeTS(u.elem, state, codecForType(u.elem, state.meta, opts), dir === 'decode' ? 'wire' : 'domain');
      return `(${val} as readonly ${elT}[]).map((_x: ${elT}) => ${rec('_x', u.elem)})`;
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
      const mode = dir === 'decode' ? 'wire' : 'domain';
      const kT = emitZodTypeTS(u.key, state, codecForType(u.key, state.meta, opts), mode);
      const vT = emitZodTypeTS(u.value, state, codecForType(u.value, state.meta, opts), mode);
      return dir === 'decode'
        ? `new Map((${val} as readonly (readonly [${kT}, ${vT}])[]).map(([_k, _v]: readonly [${kT}, ${vT}]) => [${rec('_k', u.key)}, ${rec('_v', u.value)}] as const))`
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
      const typeOf = (st: SemType, so: CodecOptions) => emitZodTypeTS(st, state, codecForType(st, state.meta, so), surf);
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
              const ft = typeOf(f.type, fOpts);
              const defVal = f.defaultValue !== undefined && !isNoneDefaultExpr(f.defaultValue) ? compileWireDefaultExpr(f.defaultValue, f.type, state.meta, fOpts) : 'undefined';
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
          if (isUntagged && argTs.length === 1) return `if (${guard}) return { ${tsObjPropKey(tagField)}: ${tagLit}, ${tsObjPropKey(cKey)}: [${rec(`(_u as ${typeOf(argTs[0]!, opts)})`, argTs[0]!)}] };`;
          const srcArr = isUntagged ? '(_u as readonly unknown[])' : `(${tsPropAccess('(_u as Record<string, unknown>)', cKey)} as readonly unknown[])`;
          return `if (${guard}) { const _a = ${srcArr}; return { ${tsObjPropKey(tagField)}: ${tagLit}, ${tsObjPropKey(cKey)}: [${argTs.map((a, i) => rec(`(_a[${i}] as ${typeOf(a, opts)})`, a)).join(', ')}] }; }`;
        }
        const cond = `(_u as Record<string, unknown>)[${JSON.stringify(tagField)}] === ${tagLit}`;
        if (nf !== undefined) {
          const props = isUntagged ? [] : [`${tsObjPropKey(tagField)}: ${tagLit}`];
          nf.forEach(f => {
            const wk = resolveWireFieldName(f.name, vOpts);
            const { isOpt, fMode } = namedFieldCodec(f.name, wk, f.type, vOpts);
            const fOpts: CodecOptions = isOpt ? { ...vOpts, option: fMode as CodecOptions['option'] } : vOpts;
            const ft = typeOf(f.type, fOpts);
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
        if (isUntagged && argTs.length === 1) return `if (${cond}) return ${rec(`(${srcArr}[0] as ${typeOf(argTs[0]!, opts)})`, argTs[0]!)};`;
        const mapped = `[${argTs.map((a, i) => rec(`(_a[${i}] as ${typeOf(a, opts)})`, a)).join(', ')}]`;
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

function emitTypeDepthHelper(tsName: string, targetKey: string, u: Extract<SemType, { kind: 'union' | 'record' }>, opts: CodecOptions, meta: AppCodecMeta): string[] {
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

function appendRuntimeHelpers(lines: string[], state: ZodEmitState, depthHelpers: readonly string[]): void {
  if (state.usesUniqueItems) {
    lines.push(
      'function _canonKey(v: unknown): string {',
      '  if (typeof v === "bigint") return `b:${v.toString()}`;',
      '  if (Array.isArray(v)) return `[${v.map(_canonKey).join(",")}]`;',
      '  if (typeof v === "object" && v !== null) {',
      '    const ks = Object.keys(v as Record<string, unknown>).sort();',
      '    return `{${ks.map((k) => `${JSON.stringify(k)}:${_canonKey((v as Record<string, unknown>)[k])}`).join(",")}}`;',
      '  }',
      '  return JSON.stringify(v);',
      '}',
      'function _canonUniqueItems(ctx: { value: readonly unknown[]; issues: { push(issue: { code: "custom"; message: string; input: unknown }): number } }): void {',
      '  const seen = new Set<string>();',
      '  for (const item of ctx.value) {',
      '    const k = _canonKey(item);',
      '    if (seen.has(k)) { ctx.issues.push({ code: "custom", message: "Set contains duplicate items", input: ctx.value }); return; }',
      '    seen.add(k);',
      '  }',
      '}',
      '',
    );
  }
  if (state.usesIanaTz) {
    lines.push(
      'function _canonIsIanaTimezone(v: string): boolean {',
      '  if (!/^[A-Za-z_][A-Za-z0-9_+\\-/]*$/.test(v)) return false;',
      '  try { new Intl.DateTimeFormat("en-US", { timeZone: v }); return true; } catch { return false; }',
      '}',
      '',
    );
  }
  if (depthHelpers.length > 0) lines.push(...depthHelpers, '');
}

/** Generates a Zod 4 companion module (`*.zod.canon.ts`) for a single Canon area. */
export function generateTsZodCode(ctx: EmitContext): string {
  const { area, program } = ctx;
  const manifestCodec = ctx.options?.codec as CodecOptions | undefined;
  const cfg = resolveZodCfg(ctx.options);
  const irArea = stripGhostIr(lowerProgram(program)).areas.get(area.areaName)!;
  const tables = buildNameTables(area, program, irArea);
  const meta = resolveAreaAppCodec(area, manifestCodec, 'typescript', program, toCompatAppCfg(cfg));
  const { sorted, recursiveKeys } = toposortZodTypes(tables.orderedTypes);
  const membersByKey = buildZodMemberConstNames(sorted);
  const enumMemberMap = new Map<string, string>();
  for (const td of sorted) {
    const u = unwrapType(td.semType);
    if (u.kind !== 'enum' && u.kind !== 'subset' && u.kind !== 'lattice') continue;
    const eOpts = codecForTypeEntry(td.areaName, td.origName, meta, meta.byAreaName?.get(td.areaName) ?? meta.areaCodec);
    for (const m of u.members) enumMemberMap.set(m, resolveWireMemberName(m, eOpts));
  }
  const domainKeys = new Set<string>();
  for (const td of sorted) {
    const opts = td.semType.kind === 'subset' ? codecForType(td.semType, meta) : codecForTypeEntry(td.areaName, td.origName, meta);
    if (wireDiffersFromDomain(td.semType, meta, opts)) domainKeys.add(typeKey(td.areaName, td.origName));
  }
  const decimalRuntime: TsZodDecimalRuntime = cfg?.decimal_runtime ?? 'builtin';
  const state: ZodEmitState = {
    tsNameByKey: tables.tsNameByKey,
    membersByKey,
    recursiveKeys,
    domainKeys,
    meta,
    decimalRuntime,
    enumMemberMap,
    usesUniqueItems: false,
    usesIanaTz: false,
    usesMaxDepth: false,
  };

  const pubOnly = cfg?.pub_only === true;
  const pubNames = collectAreaPubSurface(area).pubTypes;
  const exportedKeys = new Set(sorted.filter(td => !pubOnly || (td.areaName === area.areaName && pubNames.has(td.origName))).map(td => typeKey(td.areaName, td.origName)));
  const emittedKeys = new Set<string>(exportedKeys);
  if (pubOnly) {
    const byKey = new Map(sorted.map(td => [typeKey(td.areaName, td.origName), td] as const));
    const queue = [...exportedKeys];
    while (queue.length > 0) {
      const k = queue.shift()!;
      const td = byKey.get(k);
      if (td === undefined) continue;
      for (const dep of collectDirectTypeDeps(td.semType, new Set(), k)) {
        if (byKey.has(dep) && !emittedKeys.has(dep)) { emittedKeys.add(dep); queue.push(dep); }
      }
    }
  }

  const declLines: string[] = [];
  const typeLines: string[] = [];
  const depthHelpers: string[] = [];
  const wireOnly = cfg?.wire_only === true;

  for (const td of sorted) {
    const k = typeKey(td.areaName, td.origName);
    if (!emittedKeys.has(k)) continue;
    const isExp = exportedKeys.has(k);
    const exp = isExp ? 'export ' : '';
    const opts = td.semType.kind === 'subset' ? codecForType(td.semType, meta) : codecForTypeEntry(td.areaName, td.origName, meta);
    const u = unwrapType(td.semType);
    const isRec = recursiveKeys.has(k);

    if (!td.isAlias && (u.kind === 'enum' || u.kind === 'subset' || u.kind === 'lattice')) {
      const wireMems = wireEnumMembers(u, opts);
      declLines.push(`${exp}const ${membersByKey.get(k)!} = [${wireMems.map(m => JSON.stringify(m)).join(', ')}] as const;`);
    }

    let schemaExpr: string;
    if (td.isAlias && td.aliasWhere !== undefined && td.semType.kind === 'refined_alias') {
      const lowered = lowerWhereToZodChains(td.aliasWhere, td.semType.base, opts, meta, td.tsName, enumMemberMap);
      if (lowered.usesIanaTz) state.usesIanaTz = true;
      if (lowered.usesDecimalCmpStr) state.usesDecimalCmpStr = true;
      if (lowered.omittedCount > 0) declLines.push(`// Note: ${lowered.omittedCount} unsupported residual refinement clause(s) omitted for ${td.tsName}.`);
      schemaExpr = `${emitZodTypeExpr(td.semType.base, state, opts, false)}${lowered.chains.join('')}`;
    } else {
      schemaExpr = emitZodTypeExpr(td.semType, state, opts, !td.isAlias);
    }

    if ((u.kind === 'union' || u.kind === 'record') && u.isRec === true && u.maxDepth !== undefined) {
      depthHelpers.push(...emitTypeDepthHelper(td.tsName, k, u, opts, meta));
      schemaExpr += `.check((ctx) => { if (_depth_${td.tsName}(ctx.value) > ${u.maxDepth}) ctx.issues.push({ code: "custom", message: ${JSON.stringify(`Exceeds maximum recursion depth ${u.maxDepth}`)}, input: ctx.value }); })`;
    }

    assertZodWireSchemaPure(schemaExpr, `${td.tsName}WireSchema`);

    if (isRec) {
      typeLines.push(`${pubOnly ? 'export ' : exp}type ${td.tsName}Wire = ${emitZodTypeTS(td.semType, state, opts, 'wire', true)};`);
      declLines.push(`${exp}const ${td.tsName}WireSchema: z.ZodType<${td.tsName}Wire> = z.lazy(() => ${schemaExpr});`);
    } else {
      declLines.push(`${exp}const ${td.tsName}WireSchema = ${schemaExpr};`);
    }

    if (!wireOnly) {
      if (domainKeys.has(k)) {
        const dTypeName = `${td.tsName}Domain`;
        const wTypeRef = isRec ? `${td.tsName}Wire` : `z.infer<typeof ${td.tsName}WireSchema>`;
        typeLines.push(`${pubOnly ? 'export ' : exp}type ${dTypeName} = ${emitZodTypeTS(td.semType, state, opts, 'domain', true)};`);
        const decExpr = emitCodecConvertExpr('_w', td.semType, state, opts, 'decode', true);
        const encExpr = emitCodecConvertExpr('_d', td.semType, state, opts, 'encode', true);
        declLines.push(
          `${exp}const ${td.tsName}Codec = z.codec(${td.tsName}WireSchema, z.custom<${dTypeName}>(), { decode: (_w: ${wTypeRef}): ${dTypeName} => ${decExpr} as ${dTypeName}, encode: (_d: ${dTypeName}): ${wTypeRef} => ${encExpr} as ${wTypeRef} });`,
        );
      } else {
        declLines.push(`${exp}const ${td.tsName}Schema = ${td.tsName}WireSchema;`);
      }
    }
    declLines.push('');
  }

  const lines: string[] = [`// Generated by Canon — ${area.areaName} Zod 4 Wire Schemas & Codecs (do not edit).`, 'import { z } from "zod";'];
  if (state.usesDecimalMetior) {
    lines.push('import type { Dec } from "@laros/metior/decimal";');
    lines.push('import { toDec, formatDec } from "@laros/metior/decimal";');
  }
  lines.push('');
  appendZodV09Helpers(lines, {
    usesDecimalBuiltin: state.usesDecimalBuiltin === true,
    usesDecimalMetior: state.usesDecimalMetior === true,
    usesDecimalCmpStr: state.usesDecimalCmpStr === true,
    usesDecimalNumConv: state.usesDecimalNumConv === true,
    usesCodePointCmp: state.usesCodePointCmp === true,
    usesIsoDurationParse: state.usesIsoDurationParse === true,
  });
  appendRuntimeHelpers(lines, state, depthHelpers);
  lines.push(...typeLines);
  if (typeLines.length > 0) lines.push('');
  lines.push(...declLines);
  return lines.join('\n').trimEnd() + '\n';
}

/** Built-in Canon emitter producing Zod 4 wire schemas and domain codecs (`ts-zod`). */
export const tsZodEmitter: CanonEmitter = {
  id: 'ts-zod',
  aliases: ['zod', 'ts-zod4'],
  description: 'Zod 4 wire schemas and domain codecs',
  emitProgram(program: ProgramEnv, options?: Readonly<Record<string, unknown>>): readonly EmittedFile[] {
    const cfg = resolveZodCfg(options);
    const suffix = cfg?.file_suffix ?? DEFAULT_TS_ZOD_FILE_SUFFIX;
    const defaultOut = cfg?.out_dir ?? (typeof options?.defaultOutDir === 'string' ? options.defaultOutDir : '');
    const areas = cfg?.pub_only === true ? program.areaOrder.filter(a => collectAreaPubSurface(a).pubTypes.size > 0) : program.areaOrder;
    return areas.map(area => {
      const dir = cfg?.areas?.[area.areaName] ?? defaultOut;
      const file = `${area.areaName}${suffix}`;
      return {
        path: dir.length > 0 ? `${dir}/${file}` : file,
        content: generateTsZodCode({ area, program, ...(options !== undefined ? { options } : {}) }),
      };
    });
  },
};
