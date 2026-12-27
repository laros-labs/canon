/**
 * Thin Python literal/factory renderer over Core `ClosedDefaultEntry` (`CanonValue`).
 * Consumes `pyWireDefaultEmitMode` from `canon_python.rules.canon.ts` with zero
 * independent AST default evaluation under `src/targets/python/` (T4 / F15 / G7).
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
import { unwrapType, type SemType } from '../../../core/types.ts';
import { pyWireDefaultEmitMode } from '../canon_python.rules.canon.ts';

const pyStr = (v: string): string => JSON.stringify(v);
const pyLit = (v: string | boolean): string => (typeof v === 'boolean' ? (v ? 'True' : 'False') : pyStr(v));

function formatIsoDurationMs(ms: bigint): string {
  const neg = ms < 0n;
  const mag = neg ? -ms : ms;
  const sec = mag / 1000n;
  const rem = Number(mag % 1000n);
  const frac = rem === 0 ? '' : `.${String(rem).padStart(3, '0').replace(/0+$/, '')}`;
  return `${neg ? '-' : ''}PT${sec.toString()}${frac}S`;
}

function formatIsoTimestampMs(ms: bigint): string {
  return new Date(Number(ms)).toISOString().replace(/\.000Z$/, 'Z');
}

function formatDecimalForPyWire(val: CanonDecimal, u: SemType, opts: CodecOptions): string {
  const fitted = u.kind === 'decimal' ? fitDecimal(val, u.precision, u.scale) : { ok: true as const, value: val };
  if (!fitted.ok) throw new Error(fitted.error);
  const txt = formatDecimal(fitted.value);
  return opts.decimal === 'number' ? String(Number(txt)) : pyStr(txt);
}

const namedCodec = codecForType;

type PyRenderedDefault = { readonly code: string; readonly mutable: boolean; readonly needsValidate: boolean };

function renderPyScalarDefault(
  val: CanonValue,
  u: SemType,
  meta: AppCodecMeta,
  opts: CodecOptions,
  target: 'pydantic' | 'app',
): PyRenderedDefault | null {
  switch (val.kind) {
    case 'unit':
      return { code: 'None', mutable: false, needsValidate: false };
    case 'bool':
      return { code: val.value ? 'True' : 'False', mutable: false, needsValidate: false };
    case 'int':
      if (u.kind === 'decimal') {
        const code = formatDecimalForPyWire({ kind: 'decimal', mantissa: val.value, scale: 0 }, u, opts);
        return { code, mutable: false, needsValidate: true };
      }
      return { code: val.value.toString(), mutable: false, needsValidate: false };
    case 'decimal':
      return { code: formatDecimalForPyWire(val, u, opts), mutable: false, needsValidate: true };
    case 'string':
      return { code: pyStr(val.value), mutable: false, needsValidate: false };
    case 'bytes': {
      const hex = Array.from(val.value, b => b.toString(16).padStart(2, '0')).join('');
      return { code: `bytes.fromhex(${pyStr(hex)})`, mutable: false, needsValidate: false };
    }
    case 'enum':
    case 'lattice': {
      if (val.kind === 'enum' && val.intValue !== undefined) {
        return { code: val.intValue.toString(), mutable: false, needsValidate: false };
      }
      if ((u.kind === 'enum' || u.kind === 'subset') && u.intValues !== undefined) {
        const iv = u.intValues.get(val.member);
        if (iv !== undefined) return { code: String(iv), mutable: false, needsValidate: false };
      }
      const ownerFallback = ('area' in u && u.area !== undefined ? meta.byAreaName?.get(u.area) : undefined) ?? meta.areaCodec;
      return { code: pyStr(resolveWireMemberName(val.member, namedCodec(u, meta, ownerFallback))), mutable: false, needsValidate: false };
    }
    case 'timestamp': {
      if (opts.temporal === 'iso_string') {
        return { code: pyStr(formatIsoTimestampMs(val.ticks)), mutable: false, needsValidate: false };
      }
      if (opts.temporal === 'temporal_api') {
        if (target === 'app') {
          return { code: `_canon_from_epoch_ms(${val.ticks.toString()})`, mutable: false, needsValidate: false };
        }
        return { code: pyStr(formatIsoTimestampMs(val.ticks)), mutable: false, needsValidate: true };
      }
      if (opts.temporal === 'epoch_ms') {
        return { code: val.ticks.toString(), mutable: false, needsValidate: false };
      }
      if (opts.wire === 'bytes') {
        return { code: `b${pyStr(val.ticks.toString())}`, mutable: false, needsValidate: false };
      }
      if (opts.wire === 'string') {
        return { code: pyStr(val.ticks.toString()), mutable: false, needsValidate: false };
      }
      return { code: val.ticks.toString(), mutable: false, needsValidate: false };
    }
    case 'duration': {
      if (opts.temporal === 'iso_string') {
        return { code: pyStr(formatIsoDurationMs(val.ticks)), mutable: false, needsValidate: false };
      }
      if (opts.temporal === 'temporal_api') {
        if (target === 'app') {
          return { code: `_td(milliseconds=${val.ticks.toString()})`, mutable: false, needsValidate: false };
        }
        return { code: pyStr(formatIsoDurationMs(val.ticks)), mutable: false, needsValidate: true };
      }
      return { code: val.ticks.toString(), mutable: false, needsValidate: false };
    }
    default:
      return null;
  }
}

function renderPyCollectionDefault(
  val: CanonValue,
  u: SemType,
  meta: AppCodecMeta,
  opts: CodecOptions,
  target: 'pydantic' | 'app',
): PyRenderedDefault | null {
  switch (val.kind) {
    case 'list': {
      const elT = u.kind === 'list' ? u.elem : ({ kind: 'never' } as const);
      const eo = codecForType(elT, meta, opts);
      return {
        code: `[${val.elements.map(el => renderPyCanonValueDefault(el, elT, meta, eo, target).code).join(', ')}]`,
        mutable: true,
        needsValidate: false,
      };
    }
    case 'set': {
      const elT = u.kind === 'set' ? u.elem : ({ kind: 'never' } as const);
      const eo = codecForType(elT, meta, opts);
      return {
        code: `frozenset({${val.elements.map(el => renderPyCanonValueDefault(el, elT, meta, eo, target).code).join(', ')}})`,
        mutable: false,
        needsValidate: false,
      };
    }
    case 'tuple': {
      const elTs = u.kind === 'tuple' ? u.elems : [];
      const items = val.elements.map((el, i) => {
        const et = i < elTs.length ? elTs[i]! : ({ kind: 'never' } as const);
        return renderPyCanonValueDefault(el, et, meta, codecForType(et, meta, opts), target).code;
      });
      return { code: items.length === 1 ? `(${items[0]!},)` : `(${items.join(', ')})`, mutable: false, needsValidate: false };
    }
    case 'map': {
      const kt = u.kind === 'map' ? u.key : ({ kind: 'never' } as const);
      const vt = u.kind === 'map' ? u.value : ({ kind: 'never' } as const);
      const ko = codecForType(kt, meta, opts);
      const vo = codecForType(vt, meta, opts);
      const pairs = val.entries.map(
        en =>
          `(${renderPyCanonValueDefault(en.key, kt, meta, ko, target).code}, ${renderPyCanonValueDefault(en.value, vt, meta, vo, target).code})`,
      );
      return { code: `[${pairs.join(', ')}]`, mutable: true, needsValidate: false };
    }
    default:
      return null;
  }
}

function renderPyCompoundDefault(
  val: CanonValue,
  u: SemType,
  meta: AppCodecMeta,
  opts: CodecOptions,
  target: 'pydantic' | 'app',
): PyRenderedDefault | null {
  switch (val.kind) {
    case 'record': {
      const ownerFallback = (u.kind === 'record' && u.area !== undefined ? meta.byAreaName?.get(u.area) : undefined) ?? meta.areaCodec;
      const ro = u.kind === 'record' && u.name !== undefined ? namedCodec(u, meta, ownerFallback) : opts;
      const fMap = u.kind === 'record' ? u.fields : undefined;
      const pairs = val.fields.map(f => {
        const ft = fMap?.get(f.name) ?? ({ kind: 'never' } as const);
        return `${pyStr(resolveWireFieldName(f.name, ro))}: ${renderPyCanonValueDefault(f.value, ft, meta, codecForType(ft, meta, ro), target).code}`;
      });
      return { code: `{${pairs.join(', ')}}`, mutable: true, needsValidate: u.kind === 'record' && u.name !== undefined };
    }
    case 'union': {
      if (u.kind !== 'union') throw new Error(`Cannot render union default value for non-union type "${u.kind}"`);
      const ownerFallback = (u.area !== undefined ? meta.byAreaName?.get(u.area) : undefined) ?? meta.areaCodec;
      const uo = namedCodec(u, meta, ownerFallback);
      const vn = val.variant;
      const vCfg = uo.variants?.[vn];
      const nfList = u.namedVariants?.get(vn);
      const tagVal = vCfg?.tag ?? resolveUnionVariantWireTag(vn, uo);
      const isUntagged = uo.union_style === 'untagged_exclusive' || uo.union_style === 'untagged';
      if (nfList === undefined && val.args.length === 0) {
        if (isUntagged) return { code: pyLit(tagVal), mutable: false, needsValidate: false };
        const hasNamed = (u.namedVariants?.size ?? 0) > 0;
        const tagField = (vCfg?.tag_field ? vCfg.tag_field : undefined) ?? uo.tag_field ?? (hasNamed ? 'tag' : 'kind');
        return { code: `{${pyStr(tagField)}: ${pyLit(tagVal)}}`, mutable: true, needsValidate: true };
      }
      if (nfList === undefined && isUntagged) {
        const argTs = u.variants.get(vn) ?? [];
        if (val.args.length === 1) {
          return renderPyCanonValueDefault(val.args[0]!, argTs[0] ?? ({ kind: 'never' } as const), meta, uo, target);
        }
        const items = val.args.map((a, i) => renderPyCanonValueDefault(a, argTs[i] ?? ({ kind: 'never' } as const), meta, uo, target).code);
        return { code: `(${items.join(', ')})`, mutable: false, needsValidate: true };
      }
      const pairs: string[] = [];
      if (!isUntagged) {
        const hasNamed = (u.namedVariants?.size ?? 0) > 0;
        const tagField = (vCfg?.tag_field ? vCfg.tag_field : undefined) ?? uo.tag_field ?? (hasNamed ? 'tag' : 'kind');
        pairs.push(`${pyStr(tagField)}: ${pyLit(tagVal)}`);
      }
      if (nfList !== undefined) {
        const vOpts = resolveVariantCodecOptions(
          uo,
          vn,
          nfList.map(f => f.name),
        );
        nfList.forEach((nf, i) => {
          const fv = val.args[i];
          if (fv === undefined) return;
          const wk = resolveWireFieldName(nf.name, vOpts);
          const dv = renderPyCanonValueDefault(fv, nf.type, meta, codecForType(nf.type, meta, vOpts), target);
          const uf = unwrapType(nf.type);
          const fMode = resolveFieldOptionMode(nf.name, wk, vOpts);
          if (uf.kind === 'option' && !needsBoxedOption(uf.elem) && (fMode === 'omit' || fMode === 'undefined') && dv.code === 'None')
            return;
          pairs.push(`${pyStr(wk)}: ${dv.code}`);
        });
      }
      return { code: `{${pairs.join(', ')}}`, mutable: true, needsValidate: true };
    }
    case 'interval': {
      const elT = u.kind === 'interval' ? u.elem : ({ kind: 'never' } as const);
      const eo = codecForType(elT, meta, opts);
      const startCode = renderPyCanonValueDefault(val.start, elT, meta, eo, target).code;
      const endCode = renderPyCanonValueDefault(val.end, elT, meta, eo, target).code;
      return { code: `{"start": ${startCode}, "end": ${endCode}}`, mutable: true, needsValidate: true };
    }
    case 'result': {
      const innerT = u.kind === 'result' ? (val.ok ? u.ok : u.err) : ({ kind: 'never' } as const);
      const io = codecForType(innerT, meta, opts);
      const innerCode = renderPyCanonValueDefault(val.value, innerT, meta, io, target).code;
      if (target === 'app') {
        return { code: `${val.ok ? 'ok' : 'err'}(${innerCode})`, mutable: true, needsValidate: false };
      }
      return { code: `{"ok": ${val.ok ? 'True' : 'False'}, "value": ${innerCode}}`, mutable: true, needsValidate: true };
    }
    default:
      return null;
  }
}

/** Renders a Core-evaluated `CanonValue` as a Python wire literal plus mutability/validation flags. */
export function renderPyCanonValueDefault(
  val: CanonValue,
  fieldType: SemType,
  meta: AppCodecMeta,
  opts: CodecOptions,
  target: 'pydantic' | 'app' = 'pydantic',
): PyRenderedDefault {
  const u = unwrapType(fieldType);
  if (u.kind === 'option') {
    if (needsBoxedOption(u.elem)) {
      if (val.kind === 'option' && val.value === null) {
        return { code: '{"tag": "none"}', mutable: true, needsValidate: true };
      }
      const innerVal = val.kind === 'option' ? val.value! : val;
      const inner = renderPyCanonValueDefault(innerVal, u.elem, meta, namedCodec(u.elem, meta, opts), target);
      return { code: `{"tag": "some", "value": ${inner.code}}`, mutable: true, needsValidate: true };
    }
    if (val.kind === 'option' && val.value === null) {
      return { code: 'None', mutable: false, needsValidate: false };
    }
    const innerVal = val.kind === 'option' ? val.value! : val;
    return renderPyCanonValueDefault(innerVal, u.elem, meta, namedCodec(u.elem, meta, opts), target);
  }
  const rendered =
    renderPyScalarDefault(val, u, meta, opts, target) ??
    renderPyCollectionDefault(val, u, meta, opts, target) ??
    renderPyCompoundDefault(val, u, meta, opts, target);
  if (rendered !== null) return rendered;
  if (val.kind === 'option') {
    return val.value === null
      ? { code: 'None', mutable: false, needsValidate: false }
      : renderPyCanonValueDefault(val.value, fieldType, meta, opts, target);
  }
  throw new Error(`Unsupported Core ClosedDefaultEntry value kind "${val.kind}" for Python default emission`);
}

/** Renders a Core `ClosedDefaultEntry` as Pydantic `Field(...)` keyword arguments. */
export function renderPyDefaultFieldArgFromEntry(entry: ClosedDefaultEntry, meta: AppCodecMeta, opts: CodecOptions): string {
  const isClosed = entry.status === 'ok' && entry.value !== undefined;
  if (pyWireDefaultEmitMode(isClosed, false) === 'py_def_diag_non_closed') {
    throw new Error(
      `Non-closed default on ${entry.source.symbol} (line ${entry.source.span.start.line}): ${entry.error ?? 'cannot evaluate at compile time'}`,
    );
  }
  const rendered = renderPyCanonValueDefault(entry.value!, entry.expectedType, meta, opts);
  const emitMode = pyWireDefaultEmitMode(true, rendered.mutable);
  const base = emitMode === 'py_def_factory' ? `default_factory=lambda: ${rendered.code}` : `default=${rendered.code}`;
  return rendered.needsValidate ? `${base}, validate_default=True` : base;
}

/** Evaluates a default expression strictly through Core and renders either Pydantic `Field(...)` args or a Python wire literal. */
export function compilePyClosedDefault(
  expr: Expr,
  t: SemType,
  opts: CodecOptions,
  meta: AppCodecMeta,
  mode: 'field_arg' | 'wire_expr',
  ownerLabel = 'default',
): string {
  const entry = evalDefaultEntryFromMeta(expr, t, meta, ownerLabel);
  if (mode === 'field_arg') return renderPyDefaultFieldArgFromEntry(entry, meta, opts);
  if (pyWireDefaultEmitMode(entry.status === 'ok' && entry.value !== undefined, false) === 'py_def_diag_non_closed') {
    throw new Error(
      `Non-closed default on ${entry.source.symbol} (line ${entry.source.span.start.line}): ${entry.error ?? 'cannot evaluate at compile time'}`,
    );
  }
  return renderPyCanonValueDefault(entry.value!, entry.expectedType, meta, opts, 'app').code;
}
