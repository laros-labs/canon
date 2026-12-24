/**
 * Runtime untagged-union shape-check guard emitters for `ts-app` and `ts-zod`
 * (split from `app-codec-wire.ts` to keep files ≤ 400 lines).
 */

import { codecForType, type AppCodecMeta } from '../../../core/app-codec.ts';
import {
  resolveFieldOptionMode,
  resolveVariantCodecOptions,
  resolveWireFieldName,
  resolveWireMemberName,
  type CodecOptions,
} from '../../../core/config-codec.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import { extractRefinedIntRange, unwrapType, type NamedVariantField, type SemType } from '../../../core/types.ts';
import { tsHasOwnProp, tsPropAccess } from './app-rewrite.ts';

const namedTypeCodec = codecForType;

export function wireVariantTagLiteral(tag: string | boolean): string {
  return typeof tag === 'boolean' ? String(tag) : JSON.stringify(tag);
}

/** Emits a wire-level runtime type guard expression for dispatching untagged union branches in `_toI_`. */
export function compileUntaggedShapeCheckExpr(
  valExpr: string,
  argTs: readonly SemType[],
  namedFields: readonly NamedVariantField[] | undefined,
  wireTag: string | boolean,
  meta: AppCodecMeta,
  opts: CodecOptions,
  isFieldRequired: (isOpt: boolean, fMode: string, hasDefault: boolean, wireRequireDefaults: boolean) => boolean,
  variantName?: string,
): string {
  if (namedFields !== undefined) {
    const vOpts = variantName !== undefined ? resolveVariantCodecOptions(opts, variantName, namedFields.map(f => f.name)) : opts;
    const fieldChecks: string[] = [];
    const allowedKeys: string[] = [];
    const wireReqDefs = vOpts.wire_require_defaults === true;
    const objCast = `(${valExpr} as Record<string, unknown>)`;
    for (const nf of namedFields) {
      const wk = resolveWireFieldName(nf.name, vOpts);
      allowedKeys.push(wk);
      const uf = unwrapType(nf.type);
      const isOpt = uf.kind === 'option' && !needsBoxedOption(uf.elem);
      const fMode = isOpt ? resolveFieldOptionMode(nf.name, wk, vOpts) : (vOpts.option ?? 'null');
      const fOpts: CodecOptions = isOpt ? { ...vOpts, option: fMode } : vOpts;
      const hasP = tsHasOwnProp(valExpr, wk);
      const vChk = compileScalarShapeCheck(tsPropAccess(objCast, wk), nf.type, meta, fOpts, isFieldRequired);
      if (isFieldRequired(isOpt, fMode, nf.defaultValue !== undefined, wireReqDefs)) {
        fieldChecks.push(hasP, vChk);
      } else {
        fieldChecks.push(`(!${hasP} || (${vChk}))`);
      }
    }
    const base = `typeof ${valExpr} === 'object' && ${valExpr} !== null && !Array.isArray(${valExpr})`;
    const extraCheck =
      (vOpts.extra_keys ?? 'reject') === 'reject'
        ? `Object.keys(${valExpr}).every((_k) => ${JSON.stringify(allowedKeys)}.includes(_k))`
        : '';
    return [base, ...fieldChecks, ...(extraCheck ? [extraCheck] : [])].join(' && ');
  }
  if (argTs.length === 0) return `${valExpr} === ${wireVariantTagLiteral(wireTag)}`;
  if (argTs.length === 1) return compileScalarShapeCheck(valExpr, argTs[0]!, meta, opts, isFieldRequired);
  const elChecks = argTs.map((at, i) => compileScalarShapeCheck(`${valExpr}[${i}]`, at, meta, opts, isFieldRequired));
  return `Array.isArray(${valExpr}) && ${valExpr}.length === ${argTs.length} && ${elChecks.join(' && ')}`;
}

function compileIntRangeCheck(valExpr: string, range: { readonly min: number; readonly max: number }, isBig: boolean): string {
  const parts: string[] = [isBig ? `typeof ${valExpr} === 'bigint'` : `typeof ${valExpr} === 'number' && Number.isSafeInteger(${valExpr})`];
  if (Number.isSafeInteger(range.min) && range.min > Number.MIN_SAFE_INTEGER) {
    parts.push(isBig ? `${valExpr} >= ${range.min}n` : `${valExpr} >= ${range.min}`);
  }
  if (Number.isSafeInteger(range.max) && range.max < Number.MAX_SAFE_INTEGER) {
    parts.push(isBig ? `${valExpr} <= ${range.max}n` : `${valExpr} <= ${range.max}`);
  }
  return parts.join(' && ');
}

function compileScalarShapeCheck(
  valExpr: string,
  t: SemType,
  meta: AppCodecMeta,
  opts: CodecOptions,
  isFieldRequired: (isOpt: boolean, fMode: string, hasDefault: boolean, wireRequireDefaults: boolean) => boolean,
): string {
  const intRange = extractRefinedIntRange(t);
  const u = unwrapType(t);
  if (intRange !== null && (u.kind === 'int' || (u.kind === 'refined' && u.base === 'int'))) {
    return compileIntRangeCheck(valExpr, intRange, opts.int === 'bigint');
  }
  switch (u.kind) {
    case 'bool':
      return `typeof ${valExpr} === 'boolean'`;
    case 'int':
      return opts.int === 'bigint' ? `typeof ${valExpr} === 'bigint'` : `typeof ${valExpr} === 'number' && Number.isSafeInteger(${valExpr})`;
    case 'decimal':
      return (opts.decimal ?? 'string') === 'number'
        ? `typeof ${valExpr} === 'number' && Number.isFinite(${valExpr})`
        : `typeof ${valExpr} === 'string'`;
    case 'interval':
      return `typeof ${valExpr} === 'object' && ${valExpr} !== null && !Array.isArray(${valExpr}) && ${tsHasOwnProp(valExpr, 'start')} && ${tsHasOwnProp(valExpr, 'end')}`;
    case 'duration':
      if (opts.temporal === 'iso_string' || opts.temporal === 'temporal_api') return `typeof ${valExpr} === 'string'`;
      return (opts.duration_int ?? opts.int) === 'bigint' ? `typeof ${valExpr} === 'bigint'` : `typeof ${valExpr} === 'number' && Number.isSafeInteger(${valExpr})`;
    case 'timestamp':
      if (opts.temporal === 'iso_string' || opts.temporal === 'temporal_api') return `typeof ${valExpr} === 'string'`;
      if (opts.wire === 'bytes') return `${valExpr} instanceof Uint8Array`;
      if (opts.wire === 'string') return `typeof ${valExpr} === 'string'`;
      return (opts.timestamp_int ?? opts.int) === 'bigint' ? `typeof ${valExpr} === 'bigint'` : `typeof ${valExpr} === 'number' && Number.isSafeInteger(${valExpr})`;
    case 'refined':
      return u.base === 'int'
        ? compileIntRangeCheck(valExpr, { min: u.min, max: u.max }, opts.int === 'bigint')
        : `typeof ${valExpr} === 'string'`;
    case 'enum':
    case 'subset':
    case 'lattice': {
      const mOpts = namedTypeCodec(u, meta, opts);
      const mems = u.members.map(m => resolveWireMemberName(m, mOpts));
      return `${JSON.stringify(mems)}.includes(${valExpr} as string)`;
    }
    case 'option': {
      if (needsBoxedOption(u.elem)) {
        const innerChk = compileScalarShapeCheck(`(${valExpr} as { value: unknown }).value`, u.elem, meta, namedTypeCodec(u.elem, meta, opts), isFieldRequired);
        return `(typeof ${valExpr} === 'object' && ${valExpr} !== null && !Array.isArray(${valExpr}) && (((${valExpr} as { tag?: unknown }).tag === 'none') || ((${valExpr} as { tag?: unknown }).tag === 'some' && (${innerChk}))))`;
      }
      const mode = opts.option ?? 'null';
      const innerChk = compileScalarShapeCheck(valExpr, u.elem, meta, namedTypeCodec(u.elem, meta, opts), isFieldRequired);
      if (mode === 'null') return `(${valExpr} === null || (${innerChk}))`;
      if (mode === 'nullish') return `(${valExpr} === null || ${valExpr} === undefined || (${innerChk}))`;
      if (mode === 'undefined') return `(${valExpr} === undefined || (${innerChk}))`;
      return `(${innerChk})`;
    }
    case 'string':
    case 'atom':
    case 'entity':
      return `typeof ${valExpr} === 'string'`;
    case 'opaque':
      return opts.wire === 'bytes' ? `${valExpr} instanceof Uint8Array` : `typeof ${valExpr} === 'string'`;
    case 'list':
    case 'set':
    case 'map':
      return `Array.isArray(${valExpr})`;
    case 'tuple':
      return `Array.isArray(${valExpr}) && ${valExpr}.length === ${u.elems.length}`;
    case 'record': {
      const rOpts = namedTypeCodec(u, meta, opts);
      const allowed = [...u.fields.keys()].map(f => resolveWireFieldName(f, rOpts));
      const objCast = `(${valExpr} as Record<string, unknown>)`;
      const fieldChks = [...u.fields.entries()].map(([f, ft]) => {
        const wk = resolveWireFieldName(f, rOpts);
        const uf = unwrapType(ft);
        const isOpt = uf.kind === 'option' && !needsBoxedOption(uf.elem);
        const fMode = isOpt ? resolveFieldOptionMode(f, wk, rOpts) : (rOpts.option ?? 'null');
        const hasP = tsHasOwnProp(valExpr, wk);
        const vChk = compileScalarShapeCheck(tsPropAccess(objCast, wk), ft, meta, isOpt ? { ...rOpts, option: fMode } : rOpts, isFieldRequired);
        return isFieldRequired(isOpt, fMode, false, rOpts.wire_require_defaults === true)
          ? `${hasP} && (${vChk})`
          : `(!${hasP} || (${vChk}))`;
      });
      const base = `typeof ${valExpr} === 'object' && ${valExpr} !== null && !Array.isArray(${valExpr})`;
      const extra =
        (rOpts.extra_keys ?? 'reject') === 'reject'
          ? `Object.keys(${valExpr}).every((_k) => ${JSON.stringify(allowed)}.includes(_k))`
          : '';
      return [base, ...fieldChks, ...(extra ? [extra] : [])].join(' && ');
    }
    case 'unit':
      return `(${valExpr} === null || ${valExpr} === undefined)`;
    default:
      return 'true';
  }
}
