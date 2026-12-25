/**
 * Thin TypeScript literal renderer over Core `ClosedDefaultEntry` (`CanonValue`).
 * Zero independent AST default evaluation lives under `src/targets/ts/` (T4 / F15 / G7).
 */

import type { Expr } from '../../../core/ast-expr.ts';
import { codecForType, type AppCodecMeta } from '../../../core/app-codec.ts';
import {
  resolveFieldOptionMode,
  resolveUnionVariantWireTag,
  resolveVariantCodecOptions,
  resolveWireFieldName,
  resolveWireMemberName,
  type CodecOptions,
} from '../../../core/config-codec.ts';
import { fitDecimal, formatDecimal, type CanonDecimal } from '../../../core/eval/decimal.ts';
import type { CanonValue } from '../../../core/eval/values.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import type { ClosedDefaultEntry } from '../../../core/ir/plan-types.ts';
import { evalDefaultEntryFromMeta } from '../../../core/ir/wire-plan/defaults.ts';
import { formatIsoDurationTicks } from '../codec-marshal-v09.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { tsObjPropKey } from './app-rewrite.ts';

function formatDecimalForTsWire(val: CanonDecimal, u: SemType, opts: CodecOptions): string {
  const fitted = u.kind === 'decimal' ? fitDecimal(val, u.precision, u.scale) : { ok: true as const, value: val };
  if (!fitted.ok) throw new Error(fitted.error);
  const txt = formatDecimal(fitted.value);
  return (opts.decimal ?? 'string') === 'number' ? String(Number(txt)) : JSON.stringify(txt);
}

function variantTagLit(tag: string | boolean): string {
  return typeof tag === 'boolean' ? String(tag) : JSON.stringify(tag);
}

const namedCodec = codecForType;

/** Renders a Core-evaluated `CanonValue` as a TypeScript/JS wire literal expression. */
export function renderTsCanonValueDefault(val: CanonValue, fieldType: SemType, meta: AppCodecMeta, opts: CodecOptions): string {
  const u = unwrapType(fieldType);
  if (u.kind === 'option') {
    if (needsBoxedOption(u.elem)) {
      if (val.kind === 'option' && val.value === null) return "{ tag: 'none' }";
      const innerVal = val.kind === 'option' ? val.value! : val;
      return `{ tag: 'some', value: ${renderTsCanonValueDefault(innerVal, u.elem, meta, namedCodec(u.elem, meta, opts))} }`;
    }
    if (val.kind === 'option' && val.value === null) {
      const mode = opts.option ?? 'null';
      return mode === 'undefined' || mode === 'omit' ? 'undefined' : 'null';
    }
    const innerVal = val.kind === 'option' ? val.value! : val;
    return renderTsCanonValueDefault(innerVal, u.elem, meta, namedCodec(u.elem, meta, opts));
  }
  switch (val.kind) {
    case 'unit':
      return 'undefined';
    case 'bool':
      return val.value ? 'true' : 'false';
    case 'int':
      if (u.kind === 'decimal') {
        return formatDecimalForTsWire({ kind: 'decimal', mantissa: val.value, scale: 0 }, u, opts);
      }
      return opts.int === 'bigint' ? `${val.value.toString()}n` : val.value.toString();
    case 'decimal':
      return formatDecimalForTsWire(val, u, opts);
    case 'string':
      return JSON.stringify(val.value);
    case 'enum':
    case 'lattice': {
      if (val.kind === 'enum' && val.intValue !== undefined) {
        return val.intValue.toString();
      }
      if ((u.kind === 'enum' || u.kind === 'subset') && u.intValues !== undefined) {
        const iv = u.intValues.get(val.member);
        if (iv !== undefined) return String(iv);
      }
      const ownerFallback = ('area' in u && u.area !== undefined ? meta.byAreaName?.get(u.area) : undefined) ?? meta.areaCodec;
      return JSON.stringify(resolveWireMemberName(val.member, namedCodec(u, meta, ownerFallback)));
    }
    case 'list':
    case 'set': {
      const elT = u.kind === 'list' || u.kind === 'set' ? u.elem : ({ kind: 'unit' } as SemType);
      const elOpts = codecForType(elT, meta, opts);
      return `[${val.elements.map(el => renderTsCanonValueDefault(el, elT, meta, elOpts)).join(', ')}]`;
    }
    case 'tuple': {
      const elTs = u.kind === 'tuple' ? u.elems : [];
      return `[${val.elements.map((el, i) => renderTsCanonValueDefault(el, elTs[i] ?? ({ kind: 'unit' } as SemType), meta, opts)).join(', ')}]`;
    }
    case 'map': {
      const kt = u.kind === 'map' ? u.key : ({ kind: 'unit' } as SemType);
      const vt = u.kind === 'map' ? u.value : ({ kind: 'unit' } as SemType);
      return `[${val.entries.map(en => `[${renderTsCanonValueDefault(en.key, kt, meta, opts)}, ${renderTsCanonValueDefault(en.value, vt, meta, opts)}]`).join(', ')}]`;
    }
    case 'record': {
      const ownerFallback = (u.kind === 'record' && u.area !== undefined ? meta.byAreaName?.get(u.area) : undefined) ?? meta.areaCodec;
      const rOpts = u.kind === 'record' && u.name !== undefined ? namedCodec(u, meta, ownerFallback) : opts;
      const fMap = u.kind === 'record' ? u.fields : undefined;
      const props = val.fields.map(f => {
        const ft = fMap?.get(f.name) ?? ({ kind: 'unit' } as SemType);
        const wk = resolveWireFieldName(f.name, rOpts);
        const uf = unwrapType(ft);
        const fOpts: CodecOptions =
          uf.kind === 'option' && !needsBoxedOption(uf.elem) ? { ...rOpts, option: resolveFieldOptionMode(f.name, wk, rOpts) } : rOpts;
        return `${tsObjPropKey(wk)}: ${renderTsCanonValueDefault(f.value, ft, meta, fOpts)}`;
      });
      return `{ ${props.join(', ')} }`;
    }
    case 'union': {
      if (u.kind !== 'union') throw new Error(`Cannot render union default value for non-union type "${u.kind}"`);
      const ownerFallback = (u.area !== undefined ? meta.byAreaName?.get(u.area) : undefined) ?? meta.areaCodec;
      const uOpts = namedCodec(u, meta, ownerFallback);
      const vn = val.variant;
      const vCfg = uOpts.variants?.[vn];
      const nfList = u.namedVariants?.get(vn);
      const wireTag = vCfg?.tag ?? resolveUnionVariantWireTag(vn, uOpts);
      if (nfList === undefined && val.args.length === 0) {
        if (uOpts.union_style === 'untagged_exclusive' || uOpts.union_style === 'untagged') return variantTagLit(wireTag);
        const hasNamed = (u.namedVariants?.size ?? 0) > 0;
        const tagField = (vCfg?.tag_field ? vCfg.tag_field : undefined) ?? uOpts.tag_field ?? (hasNamed ? 'tag' : 'kind');
        return `{ ${tsObjPropKey(tagField)}: ${variantTagLit(wireTag)} }`;
      }
      if (nfList !== undefined) {
        const props: string[] = [];
        if (uOpts.union_style !== 'untagged_exclusive' && uOpts.union_style !== 'untagged') {
          const tagField = (vCfg?.tag_field ? vCfg.tag_field : undefined) ?? uOpts.tag_field ?? 'tag';
          props.push(`${tsObjPropKey(tagField)}: ${variantTagLit(wireTag)}`);
        }
        const vOpts = resolveVariantCodecOptions(
          uOpts,
          vn,
          nfList.map(f => f.name),
        );
        nfList.forEach((nf, i) => {
          const wk = resolveWireFieldName(nf.name, vOpts);
          const fv = val.args[i];
          if (fv === undefined) return;
          const uf = unwrapType(nf.type);
          const fOpts: CodecOptions =
            uf.kind === 'option' && !needsBoxedOption(uf.elem) ? { ...vOpts, option: resolveFieldOptionMode(nf.name, wk, vOpts) } : vOpts;
          props.push(`${tsObjPropKey(wk)}: ${renderTsCanonValueDefault(fv, nf.type, meta, fOpts)}`);
        });
        return `{ ${props.join(', ')} }`;
      }
      const argTs = u.variants.get(vn) ?? [];
      if (uOpts.union_style === 'untagged_exclusive' || uOpts.union_style === 'untagged') {
        if (val.args.length === 1) return renderTsCanonValueDefault(val.args[0]!, argTs[0] ?? ({ kind: 'unit' } as SemType), meta, uOpts);
        return `[${val.args.map((a, i) => renderTsCanonValueDefault(a, argTs[i] ?? ({ kind: 'unit' } as SemType), meta, uOpts)).join(', ')}]`;
      }
      const hasNamed = (u.namedVariants?.size ?? 0) > 0;
      const tagField = (vCfg?.tag_field ? vCfg.tag_field : undefined) ?? uOpts.tag_field ?? (hasNamed ? 'tag' : 'kind');
      const props = [`${tsObjPropKey(tagField)}: ${variantTagLit(wireTag)}`];
      if (vCfg?.fields !== undefined && vCfg.fields.length > 0) {
        val.args.forEach((a, i) => {
          const fk = vCfg.fields![i] ?? resolveWireFieldName(`arg${i}`, uOpts);
          props.push(`${tsObjPropKey(fk)}: ${renderTsCanonValueDefault(a, argTs[i] ?? ({ kind: 'unit' } as SemType), meta, uOpts)}`);
        });
      } else {
        const cKey = uOpts.content_field ?? 'args';
        props.push(
          `${tsObjPropKey(cKey)}: [${val.args.map((a, i) => renderTsCanonValueDefault(a, argTs[i] ?? ({ kind: 'unit' } as SemType), meta, uOpts)).join(', ')}]`,
        );
      }
      return `{ ${props.join(', ')} }`;
    }
    case 'option':
      return val.value === null
        ? (opts.option ?? 'null') === 'undefined' || opts.option === 'omit'
          ? 'undefined'
          : 'null'
        : renderTsCanonValueDefault(val.value, fieldType, meta, opts);
    case 'interval': {
      const elemT = u.kind === 'interval' ? u.elem : ({ kind: 'unit' } as SemType);
      const elemOpts = codecForType(elemT, meta, opts);
      return `{ start: ${renderTsCanonValueDefault(val.start, elemT, meta, elemOpts)}, end: ${renderTsCanonValueDefault(val.end, elemT, meta, elemOpts)} }`;
    }
    case 'result': {
      const vt = u.kind === 'result' ? (val.ok ? u.ok : u.err) : ({ kind: 'unit' } as SemType);
      const vOpts = codecForType(vt, meta, opts);
      return `{ ok: ${val.ok ? 'true' : 'false'}, value: ${renderTsCanonValueDefault(val.value, vt, meta, vOpts)} }`;
    }
    case 'timestamp': {
      if (opts.temporal === 'iso_string' || opts.temporal === 'temporal_api') {
        return JSON.stringify(new Date(Number(val.ticks)).toISOString());
      }
      if (opts.wire === 'string') return JSON.stringify(val.ticks.toString());
      if (opts.wire === 'bytes') return `new TextEncoder().encode(${JSON.stringify(val.ticks.toString())})`;
      return (opts.timestamp_int ?? opts.int) === 'bigint' ? `${val.ticks.toString()}n` : val.ticks.toString();
    }
    case 'duration': {
      if (opts.temporal === 'iso_string' || opts.temporal === 'temporal_api') {
        return JSON.stringify(formatIsoDurationTicks(val.ticks));
      }
      return (opts.duration_int ?? opts.int) === 'bigint' ? `${val.ticks.toString()}n` : val.ticks.toString();
    }
    default:
      throw new Error(`Unsupported Core ClosedDefaultEntry value kind "${val.kind}" for TS default emission`);
  }
}

/** Renders a pre-evaluated Core `ClosedDefaultEntry` or emits a source diagnostic on non-closed defaults. */
export function renderTsClosedDefaultEntry(entry: ClosedDefaultEntry, meta: AppCodecMeta, opts: CodecOptions): string {
  if (entry.status !== 'ok' || entry.value === undefined) {
    throw new Error(
      `Non-closed default on ${entry.source.symbol} (line ${entry.source.span.start.line}): ${entry.error ?? 'cannot evaluate at compile time'}`,
    );
  }
  return renderTsCanonValueDefault(entry.value, entry.expectedType, meta, opts);
}

/**
 * Evaluates a default expression strictly through Core's `evalClosedDefaultExpr`
 * (zero local AST interpreter in TS emitters) and renders the resulting `CanonValue`.
 */
export function compileTsClosedDefaultExpr(
  expr: Expr,
  fieldType: SemType,
  meta: AppCodecMeta,
  opts: CodecOptions,
  ownerLabel = 'default',
): string {
  return renderTsClosedDefaultEntry(evalDefaultEntryFromMeta(expr, fieldType, meta, ownerLabel), meta, opts);
}
