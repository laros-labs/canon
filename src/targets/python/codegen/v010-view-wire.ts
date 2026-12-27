/**
 * Recursive Python 3.12+ wire encoder helpers for Canon 0.10 `view` projections.
 * Handles all `SemType` variants, explicit `keep ... as ...` aliases, nested views,
 * boxed `Option<Option<T>>`, and `option: "omit"` on unboxed optional fields.
 */

import { codecForType, wireEnumMembers, type AppCodecMeta } from '../../../core/app-codec.ts';
import {
  resolveCodecBytesEncoding,
  resolveFieldOptionMode,
  resolveUnionVariantWireTag,
  resolveWireFieldName,
  type CodecOptions,
} from '../../../core/config-codec.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import type { IrView } from '../../../core/ir/types.ts';
import { buildViewWirePlan } from '../../../core/ir/view-wire-plan.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { pyFieldForType, pyFieldIdent, type PyCompileContext } from './context.ts';

export function snakeViewName(name: string): string {
  return name
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9_]+/g, '_')
    .toLowerCase();
}

/** Recursively compiles a JSON-safe Python wire encoding expression for `expr` of type `ft`. */
export function compilePyViewWireExpr(
  expr: string,
  ft: SemType,
  vOpts: CodecOptions,
  ownerArea: PyCompileContext['area'],
  ctx: PyCompileContext,
  meta?: AppCodecMeta,
  seen: Set<SemType> = new Set(),
): string {
  const u = unwrapType(ft);
  if (seen.has(u)) return expr;
  const fOpts = meta !== undefined ? codecForType(ft, meta, vOpts) : vOpts;
  if ('name' in u && typeof u.name === 'string') {
    const viewOwner = 'area' in u && typeof u.area === 'string' ? ctx.program.areas.get(u.area) : ownerArea;
    if (viewOwner?.views?.has(u.name)) {
      return `encode_${snakeViewName(u.name)}_wire(${expr})`;
    }
  }
  const recur = (subExpr: string, subType: SemType, subOpts = meta !== undefined ? codecForType(subType, meta, fOpts) : fOpts): string => {
    const nextSeen = new Set(seen);
    nextSeen.add(u);
    return compilePyViewWireExpr(subExpr, subType, subOpts, ownerArea, ctx, meta, nextSeen);
  };
  switch (u.kind) {
    case 'unit':
    case 'bool':
    case 'int':
    case 'string':
    case 'refined':
      return expr;
    case 'bytes':
      return `_canon_encode_bytes(${expr}, ${JSON.stringify(resolveCodecBytesEncoding(fOpts))})`;
    case 'decimal':
      return fOpts.decimal === 'number' ? `float(${expr})` : `_canon_format_decimal(${expr}, ${u.scale})`;
    case 'duration':
      return fOpts.temporal === 'iso_string' ? `_canon_format_iso_duration_ms(${expr})` : `int(${expr})`;
    case 'timestamp':
      if (fOpts.temporal === 'iso_string') return `_canon_format_iso_dt(${expr})`;
      if (fOpts.wire === 'string' && fOpts.temporal !== 'epoch_ms') return `str(_canon_to_epoch_ms(${expr}))`;
      return `_canon_to_epoch_ms(${expr})`;
    case 'interval': {
      const eOpts = meta !== undefined ? codecForType(u.elem, meta, fOpts) : fOpts;
      const sRead = '_iv["start"] if isinstance(_iv, dict) else _iv.start';
      const eRead = '_iv["end"] if isinstance(_iv, dict) else _iv.end';
      return `(lambda _iv: {"start": ${recur(sRead, u.elem, eOpts)}, "end": ${recur(eRead, u.elem, eOpts)}})(${expr})`;
    }
    case 'enum':
    case 'lattice':
    case 'subset': {
      if (u.kind === 'enum') {
        const wireMems = wireEnumMembers(u, fOpts);
        const mappingEntries: string[] = [];
        let hasRenames = false;
        for (let i = 0; i < u.members.length; i++) {
          const m = u.members[i]!;
          const wm = wireMems[i] ?? u.intValues?.get(m) ?? m;
          if (wm !== m) hasRenames = true;
          mappingEntries.push(`${JSON.stringify(m)}: ${JSON.stringify(wm)}`);
        }
        if (hasRenames && u.intValues === undefined) {
          return `(lambda _ev: {${mappingEntries.join(', ')}}.get(_ev.value if isinstance(_ev, enum.Enum) else _ev, _ev.value if isinstance(_ev, enum.Enum) else _ev))(${expr})`;
        }
      }
      return `(lambda _ev: _ev.value if isinstance(_ev, enum.Enum) else _ev)(${expr})`;
    }
    case 'option': {
      const innerOpts: CodecOptions = meta !== undefined ? codecForType(u.elem, meta, fOpts) : fOpts;
      if (needsBoxedOption(u.elem)) {
        const safeInnerOpts: CodecOptions = { ...innerOpts, option: 'null' };
        return `(lambda _cv: {"tag": "none"} if (isinstance(_cv, CanonNone) or _cv is None) else {"tag": "some", "value": ${recur('_cv.value', u.elem, safeInnerOpts)}})(${expr})`;
      }
      return `(lambda _cv: None if _cv is None else ${recur('_cv', u.elem, innerOpts)})(${expr})`;
    }
    case 'result':
      return `(lambda _rw: {"ok": True, "value": ${recur('_rw.value', u.ok)}} if _rw.ok else {"ok": False, "error": ${recur('_rw.value', u.err)}})(${expr})`;
    case 'list':
    case 'set':
      return `[${recur('_el', u.elem)} for _el in (${expr})]`;
    case 'tuple': {
      const elems = u.elems.map((et, i) => recur(`_tv[${i}]`, et));
      return `(lambda _tv: [${elems.join(', ')}])(${expr})`;
    }
    case 'map':
      return `[[${recur('_mk', u.key)}, ${recur('_mv', u.value)}] for _mk, _mv in ((${expr}).items() if isinstance(${expr}, dict) else (${expr}))]`;
    case 'record': {
      const pairs: string[] = [];
      for (const [fn2, ft2] of u.fields.entries()) {
        const wk = resolveWireFieldName(fn2, fOpts);
        const attr = pyFieldForType(fn2, u);
        const fRead = `(_rv[${JSON.stringify(fn2)}] if isinstance(_rv, dict) and ${JSON.stringify(fn2)} in _rv else getattr(_rv, ${JSON.stringify(attr)}))`;
        const ft2Opts = meta !== undefined ? codecForType(ft2, meta, fOpts) : fOpts;
        const conv = recur(fRead, ft2, ft2Opts);
        const fu2 = unwrapType(ft2);
        const omitNone = fu2.kind === 'option' && !needsBoxedOption(fu2.elem) && resolveFieldOptionMode(fn2, wk, fOpts) === 'omit';
        pairs.push(`(${JSON.stringify(wk)}, ${conv}, ${omitNone ? 'True' : 'False'})`);
      }
      const sep = pairs.length === 1 ? ',' : '';
      return `(lambda _rv: {_k: _val for _k, _val, _om in (${pairs.join(', ')}${sep}) if not (_om and _val is None)})(${expr})`;
    }
    case 'union': {
      const hasNamed = u.namedVariants !== undefined && u.namedVariants.size > 0;
      const isUntagged = fOpts.union_style === 'untagged';
      const branches: string[] = [];
      if (isUntagged) {
        for (const [vn, argTypes] of u.variants.entries()) {
          const nfs = u.namedVariants?.get(vn);
          if (nfs !== undefined) {
            const entries = nfs.map((nf, idx) => {
              const wk = resolveWireFieldName(nf.name, fOpts);
              const nfOpts = meta !== undefined ? codecForType(nf.type, meta, fOpts) : fOpts;
              const conv = recur(`_uv.args[${idx}]`, nf.type, nfOpts);
              const uft = unwrapType(nf.type);
              const omitNone = uft.kind === 'option' && !needsBoxedOption(uft.elem) && resolveFieldOptionMode(nf.name, wk, fOpts) === 'omit';
              return `(${JSON.stringify(wk)}, ${conv}, ${omitNone ? 'True' : 'False'})`;
            });
            const sep = entries.length === 1 ? ',' : '';
            branches.push(`({_k: _val for _k, _val, _om in (${entries.join(', ')}${sep}) if not (_om and _val is None)} if _uv.kind == ${JSON.stringify(vn)} else `);
          } else if (argTypes.length === 0) {
            branches.push(`(${JSON.stringify(resolveUnionVariantWireTag(vn, fOpts))} if _uv.kind == ${JSON.stringify(vn)} else `);
          } else if (argTypes.length === 1) {
            branches.push(`(${recur('_uv.args[0]', argTypes[0]!)} if _uv.kind == ${JSON.stringify(vn)} else `);
          } else {
            const argsEnc = argTypes.map((at, i) => recur(`_uv.args[${i}]`, at));
            branches.push(`([${argsEnc.join(', ')}] if _uv.kind == ${JSON.stringify(vn)} else `);
          }
        }
      } else {
        const defaultTagField = hasNamed ? 'tag' : 'kind';
        for (const [vn, argTypes] of u.variants.entries()) {
          const vOpts = fOpts.variants?.[vn];
          const tagField = vOpts?.tag_field || fOpts.tag_field || defaultTagField;
          const tagVal = vOpts?.tag ?? resolveUnionVariantWireTag(vn, fOpts);
          const nfs = hasNamed ? u.namedVariants?.get(vn) : undefined;
          if (nfs !== undefined) {
            const entries = [`(${JSON.stringify(tagField)}, ${JSON.stringify(tagVal)}, False)`];
            nfs.forEach((nf, idx) => {
              const wk = resolveWireFieldName(nf.name, fOpts);
              const nfOpts = meta !== undefined ? codecForType(nf.type, meta, fOpts) : fOpts;
              const conv = recur(`_uv.args[${idx}]`, nf.type, nfOpts);
              const uft = unwrapType(nf.type);
              const omitNone = uft.kind === 'option' && !needsBoxedOption(uft.elem) && resolveFieldOptionMode(nf.name, wk, fOpts) === 'omit';
              entries.push(`(${JSON.stringify(wk)}, ${conv}, ${omitNone ? 'True' : 'False'})`);
            });
            const sep = entries.length === 1 ? ',' : '';
            branches.push(`({_k: _val for _k, _val, _om in (${entries.join(', ')}${sep}) if not (_om and _val is None)} if _uv.kind == ${JSON.stringify(vn)} else `);
          } else if (argTypes.length === 0) {
            branches.push(`({${JSON.stringify(tagField)}: ${JSON.stringify(tagVal)}} if _uv.kind == ${JSON.stringify(vn)} else `);
          } else {
            const argsEnc = argTypes.map((at, i) => recur(`_uv.args[${i}]`, at));
            branches.push(`({${JSON.stringify(tagField)}: ${JSON.stringify(tagVal)}, "args": [${argsEnc.join(', ')}]} if _uv.kind == ${JSON.stringify(vn)} else `);
          }
        }
      }
      const defTagField = JSON.stringify(fOpts.tag_field || (hasNamed ? 'tag' : 'kind'));
      const fallback = `({${defTagField}: _uv.kind, "args": list(_uv.args)} if _uv.args else {${defTagField}: _uv.kind})`;
      return `(lambda _uv: ${branches.join('')}${fallback}${')'.repeat(branches.length)} if isinstance(_uv, CanonVariant) else _uv)(${expr})`;
    }
    default:
      return expr;
  }
}

/** Emits `encode_<view>_wire(_v)` using Core `buildViewWirePlan` (honoring `option: "omit"` on unboxed options only). */
export function emitPyViewEncoderFn(
  lines: string[],
  v: IrView,
  clsName: string,
  vOpts: CodecOptions,
  ownerArea: PyCompileContext['area'],
  ctx: PyCompileContext,
  meta?: AppCodecMeta,
): void {
  const plan =
    meta !== undefined
      ? buildViewWirePlan(v, ownerArea, ctx.program, vOpts, meta)
      : [...v.outputFields.entries()].map(([canonName, type]) => {
          const fu = unwrapType(type);
          const isBoxedOption = fu.kind === 'option' && needsBoxedOption(fu.elem);
          const wireName = resolveWireFieldName(canonName, vOpts);
          return {
            canonName,
            wireName,
            explicitAlias: false,
            kind: 'keep' as const,
            type,
            fieldCodec: vOpts,
            isBoxedOption,
            omitWhenNone: resolveFieldOptionMode(canonName, wireName, vOpts) === 'omit' && !isBoxedOption,
          };
        });
  lines.push(`def encode_${snakeViewName(v.name)}_wire(_v: ${clsName}) -> dict[str, Any]:`);
  if (plan.length === 0) {
    lines.push('    return {}', '');
    return;
  }
  lines.push('    _out: dict[str, Any] = {}');
  for (const fp of plan) {
    const attr = pyFieldIdent(fp.canonName);
    const encExpr = compilePyViewWireExpr(`_v.${attr}`, fp.type, fp.fieldCodec, ownerArea, ctx, meta);
    if (fp.omitWhenNone) {
      lines.push(`    _wv_${attr} = ${encExpr}`);
      lines.push(`    if _wv_${attr} is not None:`);
      lines.push(`        _out[${JSON.stringify(fp.wireName)}] = _wv_${attr}`);
    } else {
      lines.push(`    _out[${JSON.stringify(fp.wireName)}] = ${encExpr}`);
    }
  }
  lines.push('    return _out', '');
}
