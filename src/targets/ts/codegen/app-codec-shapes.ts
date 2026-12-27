/**
 * Runtime untagged-union shape-check guard emitters for `ts-app` and `ts-zod`
 * (split from `app-codec-wire.ts` to keep files ≤ 400 lines).
 */

import { codecForType, type AppCodecMeta } from '../../../core/app-codec.ts';
import {
  resolveCodecBytesEncoding,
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
  visited: ReadonlySet<string> = new Set(),
): string {
  if (namedFields !== undefined) {
    const vOpts =
      variantName !== undefined
        ? resolveVariantCodecOptions(
            opts,
            variantName,
            namedFields.map(f => f.name),
          )
        : opts;
    const fieldChecks: string[] = [];
    const allowedKeys: string[] = [];
    const wireReqDefs = vOpts.wire_require_defaults === true;
    const objCast = '(_o as Record<string, unknown>)';
    for (const nf of namedFields) {
      const wk = resolveWireFieldName(nf.name, vOpts);
      allowedKeys.push(wk);
      const uf = unwrapType(nf.type);
      const isOpt = uf.kind === 'option' && !needsBoxedOption(uf.elem);
      const fMode = isOpt ? resolveFieldOptionMode(nf.name, wk, vOpts) : (vOpts.option ?? 'null');
      const fOpts: CodecOptions = isOpt ? { ...vOpts, option: fMode } : vOpts;
      const hasP = tsHasOwnProp('_o', wk);
      const vChk = compileScalarShapeCheck(tsPropAccess(objCast, wk), nf.type, meta, fOpts, isFieldRequired, visited);
      if (isFieldRequired(isOpt, fMode, nf.defaultValue !== undefined, wireReqDefs)) {
        fieldChecks.push(hasP, vChk);
      } else {
        fieldChecks.push(`(!${hasP} || (${vChk}))`);
      }
    }
    const base = `typeof _o === 'object' && _o !== null && !Array.isArray(_o)`;
    const extraCheck =
      (vOpts.extra_keys ?? 'reject') === 'reject' ? `Object.keys(_o).every((_k) => ${JSON.stringify(allowedKeys)}.includes(_k))` : '';
    return `((_o: unknown) => ${[base, ...fieldChecks, ...(extraCheck ? [extraCheck] : [])].join(' && ')})(${valExpr})`;
  }
  if (argTs.length === 0) return `${valExpr} === ${wireVariantTagLiteral(wireTag)}`;
  if (argTs.length === 1) return compileScalarShapeCheck(valExpr, argTs[0]!, meta, opts, isFieldRequired, visited);
  const elChecks = argTs.map((at, i) => compileScalarShapeCheck(`_a[${i}]`, at, meta, opts, isFieldRequired, visited));
  return `((_a: unknown) => Array.isArray(_a) && _a.length === ${argTs.length} && ${elChecks.join(' && ')})(${valExpr})`;
}

function compileIntRangeCheck(valExpr: string, range: { readonly min: number; readonly max: number }, isBig: boolean): string {
  const hasMin = Number.isSafeInteger(range.min) && range.min > Number.MIN_SAFE_INTEGER;
  const hasMax = Number.isSafeInteger(range.max) && range.max < Number.MAX_SAFE_INTEGER;
  if (!hasMin && !hasMax) {
    return isBig ? `typeof ${valExpr} === 'bigint'` : `typeof ${valExpr} === 'number' && Number.isSafeInteger(${valExpr})`;
  }
  const parts: string[] = [isBig ? `typeof _n === 'bigint'` : `typeof _n === 'number' && Number.isSafeInteger(_n)`];
  if (hasMin) parts.push(isBig ? `_n >= ${range.min}n` : `_n >= ${range.min}`);
  if (hasMax) parts.push(isBig ? `_n <= ${range.max}n` : `_n <= ${range.max}`);
  return `((_n: unknown) => ${parts.join(' && ')})(${valExpr})`;
}

function compileStringRefinedCheck(valExpr: string, u: Extract<SemType, { kind: 'refined' }>): string {
  const checks: string[] = [];
  if (u.min > 0) checks.push(`[..._s].length >= ${u.min}`);
  if (u.max < Number.MAX_SAFE_INTEGER) checks.push(`[..._s].length <= ${u.max}`);
  if (u.alphabet === 'digits') checks.push(`/^[0-9]*$/.test(_s)`);
  else if (u.alphabet === 'hex') checks.push(`/^[0-9a-fA-F]*$/.test(_s)`);
  else if (u.alphabet === 'ascii_printable') checks.push(`/^[\\x20-\\x7e]*$/.test(_s)`);
  if (u.pattern !== undefined) checks.push(`new RegExp(${JSON.stringify(u.pattern)}, "u").test(_s)`);
  if (checks.length === 0) return `typeof ${valExpr} === 'string'`;
  return `((_s: unknown) => typeof _s === 'string' && ${checks.join(' && ')})(${valExpr})`;
}

function resolveUnionTagForGuard(
  vn: string,
  hasNamed: boolean,
  opts: CodecOptions,
): { readonly tagField: string; readonly wireTag: string | boolean } {
  const vCfg = opts.variants?.[vn];
  const useNew = vCfg !== undefined || hasNamed || opts.tag_field !== undefined || opts.strip_prefix !== undefined;
  const tagField = vCfg?.tag_field ?? (useNew ? (opts.tag_field ?? 'tag') : 'kind');
  const wireTag =
    vCfg?.tag ??
    (useNew ? (opts.strip_prefix !== undefined && vn.startsWith(opts.strip_prefix) ? vn.slice(opts.strip_prefix.length) : vn) : vn);
  return { tagField, wireTag };
}

function compileScalarShapeCheck(
  valExpr: string,
  t: SemType,
  meta: AppCodecMeta,
  opts: CodecOptions,
  isFieldRequired: (isOpt: boolean, fMode: string, hasDefault: boolean, wireRequireDefaults: boolean) => boolean,
  visited: ReadonlySet<string> = new Set(),
): string {
  let nextVisited = visited;
  if (t.kind === 'refined_alias') {
    const ak = `ra:${t.area}::${t.name}`;
    if (visited.has(ak)) return 'true';
    nextVisited = new Set([...visited, ak]);
  }
  const intRange = extractRefinedIntRange(t);
  const u = unwrapType(t);
  if (intRange !== null && (u.kind === 'int' || (u.kind === 'refined' && u.base === 'int'))) {
    return compileIntRangeCheck(valExpr, intRange, opts.int === 'bigint');
  }
  switch (u.kind) {
    case 'bool':
      return `typeof ${valExpr} === 'boolean'`;
    case 'int':
      return opts.int === 'bigint'
        ? `typeof ${valExpr} === 'bigint'`
        : `typeof ${valExpr} === 'number' && Number.isSafeInteger(${valExpr})`;
    case 'decimal':
      return (opts.decimal ?? 'string') === 'number'
        ? `typeof ${valExpr} === 'number' && Number.isFinite(${valExpr})`
        : `typeof ${valExpr} === 'string'`;
    case 'bytes':
      return resolveCodecBytesEncoding(opts) === 'raw' ? `${valExpr} instanceof Uint8Array` : `typeof ${valExpr} === 'string'`;
    case 'interval':
      return `typeof ${valExpr} === 'object' && ${valExpr} !== null && !Array.isArray(${valExpr}) && ${tsHasOwnProp(valExpr, 'start')} && ${tsHasOwnProp(valExpr, 'end')}`;
    case 'duration':
      if (opts.temporal === 'temporal_api') {
        return `((_v: unknown) => typeof _v === 'string' || (typeof _v === 'object' && _v !== null && 'blank' in _v))(${valExpr})`;
      }
      if (opts.temporal === 'iso_string') return `typeof ${valExpr} === 'string'`;
      return (opts.duration_int ?? opts.int) === 'bigint'
        ? `typeof ${valExpr} === 'bigint'`
        : `typeof ${valExpr} === 'number' && Number.isSafeInteger(${valExpr})`;
    case 'timestamp':
      if (opts.temporal === 'temporal_api') {
        return `((_v: unknown) => typeof _v === 'string' || (typeof _v === 'object' && _v !== null && 'epochNanoseconds' in _v))(${valExpr})`;
      }
      if (opts.temporal === 'iso_string') return `typeof ${valExpr} === 'string'`;
      if (opts.wire === 'bytes') return `${valExpr} instanceof Uint8Array`;
      if (opts.wire === 'string') return `typeof ${valExpr} === 'string'`;
      return (opts.timestamp_int ?? opts.int) === 'bigint'
        ? `typeof ${valExpr} === 'bigint'`
        : `typeof ${valExpr} === 'number' && Number.isSafeInteger(${valExpr})`;
    case 'refined':
      return u.base === 'int'
        ? compileIntRangeCheck(valExpr, { min: u.min, max: u.max }, opts.int === 'bigint')
        : compileStringRefinedCheck(valExpr, u);
    case 'enum':
    case 'subset':
    case 'lattice': {
      if (u.intValues !== undefined) {
        const vals = u.members.map(m => u.intValues!.get(m)!);
        return `((_n: unknown) => typeof _n === 'number' && Number.isSafeInteger(_n) && ${JSON.stringify(vals)}.includes(_n))(${valExpr})`;
      }
      const mOpts = namedTypeCodec(u, meta, opts);
      const mems = u.members.map(m => resolveWireMemberName(m, mOpts));
      return `((_e: unknown) => typeof _e === 'string' && ${JSON.stringify(mems)}.includes(_e))(${valExpr})`;
    }
    case 'option': {
      if (needsBoxedOption(u.elem)) {
        const innerChk = compileScalarShapeCheck(
          '(_o as { value: unknown }).value',
          u.elem,
          meta,
          namedTypeCodec(u.elem, meta, opts),
          isFieldRequired,
          nextVisited,
        );
        return `((_o: unknown) => typeof _o === 'object' && _o !== null && !Array.isArray(_o) && (((_o as { tag?: unknown }).tag === 'none') || ((_o as { tag?: unknown }).tag === 'some' && (${innerChk}))))(${valExpr})`;
      }
      const mode = opts.option ?? 'null';
      const innerChk = compileScalarShapeCheck('_x', u.elem, meta, namedTypeCodec(u.elem, meta, opts), isFieldRequired, nextVisited);
      if (mode === 'null') return `((_x: unknown) => _x === null || (${innerChk}))(${valExpr})`;
      if (mode === 'nullish') return `((_x: unknown) => _x === null || _x === undefined || (${innerChk}))(${valExpr})`;
      if (mode === 'undefined') return `((_x: unknown) => _x === undefined || (${innerChk}))(${valExpr})`;
      return `(${compileScalarShapeCheck(valExpr, u.elem, meta, namedTypeCodec(u.elem, meta, opts), isFieldRequired, nextVisited)})`;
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
      return `((_a: unknown) => Array.isArray(_a) && _a.length === ${u.elems.length})(${valExpr})`;
    case 'record': {
      const base = `typeof _r === 'object' && _r !== null && !Array.isArray(_r)`;
      const rk = u.name !== undefined ? `r:${u.area ?? ''}::${u.name}` : undefined;
      if (rk !== undefined && nextVisited.has(rk))
        return `typeof ${valExpr} === 'object' && ${valExpr} !== null && !Array.isArray(${valExpr})`;
      const recVisited = rk !== undefined ? new Set([...nextVisited, rk]) : nextVisited;
      const rOpts = namedTypeCodec(u, meta, opts);
      const rest = u.restField;
      const fixedEntries = [...u.fields.entries()].filter(([f]) => rest === undefined || f !== rest.name);
      const allowed = fixedEntries.map(([f]) => resolveWireFieldName(f, rOpts));
      const objCast = '(_r as Record<string, unknown>)';
      const fieldChks = fixedEntries.map(([f, ft], idx) => {
        const wk = allowed[idx]!;
        const uf = unwrapType(ft);
        const isOpt = uf.kind === 'option' && !needsBoxedOption(uf.elem);
        const fMode = isOpt ? resolveFieldOptionMode(f, wk, rOpts) : (rOpts.option ?? 'null');
        const hasP = tsHasOwnProp('_r', wk);
        const vChk = compileScalarShapeCheck(
          tsPropAccess(objCast, wk),
          ft,
          meta,
          isOpt ? { ...rOpts, option: fMode } : rOpts,
          isFieldRequired,
          recVisited,
        );
        return isFieldRequired(isOpt, fMode, false, rOpts.wire_require_defaults === true)
          ? `${hasP} && (${vChk})`
          : `(!${hasP} || (${vChk}))`;
      });
      let extra = '';
      if (rest !== undefined) {
        const kOpts = namedTypeCodec(rest.keyType, meta, rOpts);
        const vOpts = namedTypeCodec(rest.valueType, meta, rOpts);
        const kChk = compileScalarShapeCheck('_k', rest.keyType, meta, kOpts, isFieldRequired, recVisited);
        const vChk = compileScalarShapeCheck(`${objCast}[_k]`, rest.valueType, meta, vOpts, isFieldRequired, recVisited);
        const fixedLit = JSON.stringify(allowed);
        const lb = rest.lenBounds;
        const minOk = lb !== undefined && lb.min > 0 ? ` && _extraKeys.length >= ${lb.min}` : '';
        const maxOk = lb !== undefined && lb.max < Number.MAX_SAFE_INTEGER ? ` && _extraKeys.length <= ${lb.max}` : '';
        const keysExpr = allowed.length === 0 ? `Object.keys(_r)` : `Object.keys(_r).filter((_k) => !${fixedLit}.includes(_k))`;
        extra = `(() => { const _extraKeys = ${keysExpr}; return _extraKeys.every((_k) => (${kChk}) && (${vChk}))${minOk}${maxOk}; })()`;
      } else if ((rOpts.extra_keys ?? 'reject') === 'reject') {
        extra =
          allowed.length === 0 ? `Object.keys(_r).length === 0` : `Object.keys(_r).every((_k) => ${JSON.stringify(allowed)}.includes(_k))`;
      }
      return `((_r: unknown) => ${[base, ...fieldChks, ...(extra ? [extra] : [])].join(' && ')})(${valExpr})`;
    }
    case 'union': {
      const uk = u.name !== undefined ? `u:${u.area ?? ''}::${u.name}` : undefined;
      if (uk !== undefined && nextVisited.has(uk)) return 'true';
      const uVisited = uk !== undefined ? new Set([...nextVisited, uk]) : nextVisited;
      const uOpts = namedTypeCodec(u, meta, opts);
      const isNestedUntagged = uOpts.union_style === 'untagged_exclusive' || uOpts.union_style === 'untagged';
      const hasNamed = u.namedVariants !== undefined && u.namedVariants.size > 0;
      const alts: string[] = [];
      for (const [vn, argTs] of u.variants) {
        const nf = u.namedVariants?.get(vn);
        if (isNestedUntagged) {
          const wt =
            uOpts.variants?.[vn]?.tag ??
            (uOpts.strip_prefix !== undefined && vn.startsWith(uOpts.strip_prefix) ? vn.slice(uOpts.strip_prefix.length) : vn);
          alts.push(`(${compileUntaggedShapeCheckExpr(valExpr, argTs, nf, wt, meta, uOpts, isFieldRequired, vn, uVisited)})`);
        } else {
          const { tagField, wireTag } = resolveUnionTagForGuard(vn, hasNamed, uOpts);
          alts.push(
            `((_u: unknown) => typeof _u === 'object' && _u !== null && !Array.isArray(_u) && (_u as Record<string, unknown>)[${JSON.stringify(tagField)}] === ${wireVariantTagLiteral(wireTag)})(${valExpr})`,
          );
        }
      }
      return alts.length > 0 ? `(${alts.join(' || ')})` : 'false';
    }
    case 'unit':
      return `(${valExpr} === null || ${valExpr} === undefined)`;
    default:
      return 'true';
  }
}
