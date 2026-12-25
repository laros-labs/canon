import { codecForType, type AppCodecMeta } from '../../../core/app-codec.ts';
import {
  resolveFieldOptionMode,
  resolveUnionVariantWireTag,
  resolveVariantCodecOptions,
  type CodecOptions,
} from '../../../core/config-codec.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import { unwrapType, type NamedVariantField, type SemType } from '../../../core/types.ts';
import type { PyCompileContext } from './context.ts';
import { compilePyCodecConvertExpr, compilePyDecodeValueExpr, compilePyDefaultWireExpr, pyLit, resolveWireFieldName } from './app-codec.ts';

function pyTagCond(target: string, tagField: string, tag: string | boolean): string {
  return typeof tag === 'boolean'
    ? `isinstance(${target}.get(${JSON.stringify(tagField)}), bool) and ${target}.get(${JSON.stringify(tagField)}) is ${pyLit(tag)}`
    : `${target}.get(${JSON.stringify(tagField)}) == ${JSON.stringify(tag)}`;
}

function resolveTaggedVariantSpec(
  vn: string,
  u: Extract<SemType, { kind: 'union' }>,
  opts: CodecOptions,
): { readonly tagField: string; readonly tag: string | boolean } {
  const vCfg = opts.variants?.[vn];
  const hasNamed = u.namedVariants !== undefined && u.namedVariants.size > 0;
  if (vCfg !== undefined) {
    const tagField = vCfg.tag_field || opts.tag_field || (hasNamed ? 'tag' : 'kind');
    return { tagField, tag: vCfg.tag };
  }
  if (hasNamed || opts.tag_field !== undefined || opts.strip_prefix !== undefined || opts.content_field !== undefined) {
    return { tagField: opts.tag_field ?? (hasNamed ? 'tag' : 'kind'), tag: resolveUnionVariantWireTag(vn, opts) };
  }
  return { tagField: 'kind', tag: vn };
}

function emitPyNamedFieldDecodeBlock(
  lines: string[],
  ind: string,
  objVar: string,
  errsVar: string,
  namedFields: readonly NamedVariantField[],
  wireCtx: PyCompileContext,
  meta: AppCodecMeta,
  opts: CodecOptions,
  extraItems: readonly string[],
  checkExtraKeys: boolean,
  reservedTagKey?: string,
): string {
  const wireReqDef = opts.wire_require_defaults === true;
  const extraKeys = opts.extra_keys ?? 'reject';
  const wkList = namedFields.map(nf => resolveWireFieldName(nf.name, opts));
  if (reservedTagKey !== undefined && !wkList.includes(reservedTagKey)) wkList.push(reservedTagKey);
  const wkSet = wkList.map(k => JSON.stringify(k)).join(', ');
  if (checkExtraKeys && extraKeys === 'reject') {
    lines.push(
      `${ind}_allowed = {${wkSet}}`,
      `${ind}for _ek in ${objVar}:`,
      `${ind}    if _ek not in _allowed: ${errsVar}.append(DecodeError(_jp(path, str(_ek)), f'Unexpected key {_ek!r}'))`,
    );
  }
  lines.push(`${ind}_out: dict[str, Any] = {${extraItems.join(', ')}}`);
  for (const nf of namedFields) {
    const wk = resolveWireFieldName(nf.name, opts);
    const wkLit = JSON.stringify(wk);
    const uf = unwrapType(nf.type);
    const isUnboxedOpt = uf.kind === 'option' && !needsBoxedOption(uf.elem);
    const fMode = resolveFieldOptionMode(nf.name, wk, opts);
    const fOpts = codecForType(nf.type, meta, opts);
    const decExpr = isUnboxedOpt
      ? `_d_opt(${objVar}.get(${wkLit}, _MISSING), _jp(path, ${wkLit}), ${errsVar}, ${JSON.stringify(fMode)}, lambda _rv, _rp: ${compilePyDecodeValueExpr('_rv', uf.elem, '_rp', errsVar, wireCtx, meta, codecForType(uf.elem, meta, opts))})`
      : compilePyDecodeValueExpr(`${objVar}.get(${wkLit}, _MISSING)`, nf.type, `_jp(path, ${wkLit})`, errsVar, wireCtx, meta, fOpts);
    if (nf.defaultValue !== undefined && !wireReqDef) {
      const defExpr = compilePyDefaultWireExpr(nf.defaultValue, nf.type, { opts: fOpts, meta });
      if (isUnboxedOpt && (fMode === 'omit' || fMode === 'undefined') && defExpr === 'None') {
        lines.push(`${ind}if ${wkLit} in ${objVar}: _out[${wkLit}] = ${decExpr}`);
      } else {
        lines.push(`${ind}if ${wkLit} not in ${objVar}: _out[${wkLit}] = ${defExpr}`, `${ind}else: _out[${wkLit}] = ${decExpr}`);
      }
    } else if (isUnboxedOpt && fMode === 'omit') {
      lines.push(`${ind}_fv = ${decExpr}`, `${ind}if _fv is not None: _out[${wkLit}] = _fv`);
    } else {
      lines.push(`${ind}_out[${wkLit}] = ${decExpr}`);
    }
  }
  if (checkExtraKeys && extraKeys === 'passthrough') {
    lines.push(`${ind}_known = {${wkSet}}`, `${ind}for _ek, _ev in ${objVar}.items():`, `${ind}    if _ek not in _known: _out[_ek] = _ev`);
  }
  return '_out';
}

function emitPyUntaggedUnionHelpers(
  lines: string[],
  wName: string,
  oName: string,
  u: Extract<SemType, { kind: 'union' }>,
  wireCtx: PyCompileContext,
  oracleCtx: PyCompileContext,
  meta: AppCodecMeta,
  opts: CodecOptions,
  exclusive: boolean,
): void {
  const variants = [...u.variants.entries()];
  const tryNames = variants.map(([vn, argTs], idx) => {
    const fn = `_try_var_${wName}_${idx}`;
    const namedFields = u.namedVariants?.get(vn);
    lines.push(`def ${fn}(raw: Any, path: str) -> tuple[bool, Any, list[DecodeError]]:`, '    _ve: list[DecodeError] = []');
    if (namedFields !== undefined) {
      const vOpts = resolveVariantCodecOptions(
        opts,
        vn,
        namedFields.map(f => f.name),
      );
      lines.push('    if not isinstance(raw, dict): return (False, None, [DecodeError(path, "Expected object/dict")])');
      const outVar = emitPyNamedFieldDecodeBlock(lines, '    ', 'raw', '_ve', namedFields, wireCtx, meta, vOpts, [], true);
      lines.push(`    return (len(_ve) == 0, ${outVar}, _ve)`);
    } else if (argTs.length === 0) {
      const wTag = resolveUnionVariantWireTag(vn, opts);
      const cond =
        typeof wTag === 'boolean'
          ? `isinstance(raw, bool) and raw is ${pyLit(wTag)}`
          : `isinstance(raw, str) and raw == ${JSON.stringify(wTag)}`;
      lines.push(
        `    if ${cond}: return (True, raw, _ve)`,
        `    return (False, None, [DecodeError(path, ${JSON.stringify(`Expected ${String(wTag)}`)})])`,
      );
    } else if (argTs.length === 1) {
      lines.push(
        `    _v = ${compilePyDecodeValueExpr('raw', argTs[0]!, 'path', '_ve', wireCtx, meta, codecForType(argTs[0]!, meta, opts))}`,
        '    return (len(_ve) == 0, _v, _ve)',
      );
    } else {
      const items = argTs.map((at, i) =>
        compilePyDecodeValueExpr(`raw[${i}]`, at, `_jpi(path, ${i})`, '_ve', wireCtx, meta, codecForType(at, meta, opts)),
      );
      lines.push(
        `    if not isinstance(raw, (list, tuple)) or len(raw) != ${argTs.length}: return (False, None, [DecodeError(path, ${JSON.stringify(`Expected sequence of length ${argTs.length}`)})])`,
        `    return (len(_ve) == 0, [${items.join(', ')}], _ve)`,
      );
    }
    return fn;
  });

  const matchLoop = (target: string, pathLit: string): void => {
    lines.push('    _matches: list[tuple[str, Any]] = []');
    variants.forEach(([vn], idx) => {
      lines.push(
        `    _ok, _val, _ = ${tryNames[idx]!}(${target}, ${pathLit})`,
        `    if _ok: _matches.append((${JSON.stringify(vn)}, _val))`,
      );
    });
  };
  lines.push(`def _dec_${wName}(raw: Any, path: str, errs: list[DecodeError]) -> ${wName}:`);
  matchLoop('raw', 'path');
  if (exclusive) {
    lines.push(
      '    if len(_matches) == 1: return _matches[0][1]',
      `    if len(_matches) > 1: errs.append(DecodeError(path, f'Ambiguous untagged exclusive union ${wName}: matched ' + ', '.join(_m[0] for _m in _matches))); return None`,
      `    errs.append(DecodeError(path, ${JSON.stringify(`No variant matched untagged exclusive union ${wName}`)}))`,
      '    return None',
      `def _to_i_${wName}(v: ${wName}) -> ${oName}:`,
    );
    matchLoop('v', "''");
    lines.push(
      `    if len(_matches) != 1: raise ValueError(f'Invalid or ambiguous variant for ${wName}: {v}')`,
      '    _vn, _dv = _matches[0]',
    );
  } else {
    lines.push(
      '    if len(_matches) >= 1: return _matches[0][1]',
      `    errs.append(DecodeError(path, ${JSON.stringify(`No variant matched untagged union ${wName}`)}))`,
      '    return None',
      `def _to_i_${wName}(v: ${wName}) -> ${oName}:`,
    );
    matchLoop('v', "''");
    lines.push(`    if len(_matches) == 0: raise ValueError(f'Invalid variant for ${wName}: {v}')`, '    _vn, _dv = _matches[0]');
  }
  for (const [vn, argTs] of variants) {
    const nfList = u.namedVariants?.get(vn);
    if (nfList !== undefined) {
      const vOpts = resolveVariantCodecOptions(
        opts,
        vn,
        nfList.map(f => f.name),
      );
      const args = nfList.map(nf =>
        compilePyCodecConvertExpr(
          `_dv.get(${JSON.stringify(resolveWireFieldName(nf.name, vOpts))})`,
          nf.type,
          wireCtx,
          meta,
          codecForType(nf.type, meta, vOpts),
          'to',
          oracleCtx,
        ),
      );
      lines.push(
        `    if _vn == ${JSON.stringify(vn)}: return CanonVariant(${JSON.stringify(vn)}, (${args.join(', ')}${args.length === 1 ? ',' : ''}))`,
      );
    } else if (argTs.length === 0) {
      lines.push(`    if _vn == ${JSON.stringify(vn)}: return CanonVariant(${JSON.stringify(vn)}, ())`);
    } else if (argTs.length === 1) {
      lines.push(
        `    if _vn == ${JSON.stringify(vn)}: return CanonVariant(${JSON.stringify(vn)}, (${compilePyCodecConvertExpr('_dv', argTs[0]!, wireCtx, meta, codecForType(argTs[0]!, meta, opts), 'to', oracleCtx)},))`,
      );
    } else {
      const args = argTs.map((at, i) =>
        compilePyCodecConvertExpr(`_dv[${i}]`, at, wireCtx, meta, codecForType(at, meta, opts), 'to', oracleCtx),
      );
      lines.push(`    if _vn == ${JSON.stringify(vn)}: return CanonVariant(${JSON.stringify(vn)}, (${args.join(', ')}))`);
    }
  }
  lines.push(`    raise ValueError(f'Unknown variant for ${wName}: {v}')`, `def _from_i_${wName}(v: ${oName}) -> ${wName}:`);
  for (const [vn, argTs] of variants) {
    const nfList = u.namedVariants?.get(vn);
    lines.push(`    if v.kind == ${JSON.stringify(vn)}:`);
    if (nfList !== undefined) {
      const vOpts = resolveVariantCodecOptions(
        opts,
        vn,
        nfList.map(f => f.name),
      );
      const tuples = nfList.map((nf, i) => {
        const wk = resolveWireFieldName(nf.name, vOpts);
        const uf = unwrapType(nf.type);
        const omitNone = uf.kind === 'option' && !needsBoxedOption(uf.elem) && resolveFieldOptionMode(nf.name, wk, vOpts) === 'omit';
        return `(${JSON.stringify(wk)}, ${compilePyCodecConvertExpr(`v.args[${i}]`, nf.type, wireCtx, meta, codecForType(nf.type, meta, vOpts), 'from', oracleCtx)}, ${omitNone ? 'True' : 'False'})`;
      });
      lines.push(
        `        return {_k: _v for _k, _v, _om in (${tuples.join(', ')}${tuples.length === 1 ? ',' : ''}) if not (_om and _v is None)}`,
      );
    } else if (argTs.length === 0) {
      lines.push(`        return ${pyLit(resolveUnionVariantWireTag(vn, opts))}`);
    } else if (argTs.length === 1) {
      lines.push(
        `        return ${compilePyCodecConvertExpr('v.args[0]', argTs[0]!, wireCtx, meta, codecForType(argTs[0]!, meta, opts), 'from', oracleCtx)}`,
      );
    } else {
      lines.push(
        `        return [${argTs.map((at, i) => compilePyCodecConvertExpr(`v.args[${i}]`, at, wireCtx, meta, codecForType(at, meta, opts), 'from', oracleCtx)).join(', ')}]`,
      );
    }
  }
  lines.push(`    raise ValueError(f'Unknown variant for ${wName}: {v}')`);
}

/** Emits Python wire decoder and `_to_i_`/`_from_i_` helpers for tagged, `untagged`, and `untagged_exclusive` unions. */
export function emitPyUnionHelpers(
  lines: string[],
  wName: string,
  oName: string,
  u: Extract<SemType, { kind: 'union' }>,
  wireCtx: PyCompileContext,
  oracleCtx: PyCompileContext,
  meta: AppCodecMeta,
  opts: CodecOptions,
): void {
  if (opts.union_style === 'untagged_exclusive' || opts.union_style === 'untagged') {
    emitPyUntaggedUnionHelpers(lines, wName, oName, u, wireCtx, oracleCtx, meta, opts, opts.union_style === 'untagged_exclusive');
    return;
  }
  const variants = [...u.variants.entries()];
  const wireRequireDefaults = opts.wire_require_defaults === true;
  lines.push(`def _to_i_${wName}(v: ${wName}) -> ${oName}:`);
  for (const [vn, argTs] of variants) {
    const vCfg = opts.variants?.[vn];
    const spec = resolveTaggedVariantSpec(vn, u, opts);
    const namedFields = u.namedVariants?.get(vn);
    const cond = pyTagCond('v', spec.tagField, spec.tag);
    if (namedFields !== undefined) {
      const vOpts = resolveVariantCodecOptions(
        opts,
        vn,
        namedFields.map(f => f.name),
      );
      const args = namedFields.map(nf => {
        const wk = resolveWireFieldName(nf.name, vOpts);
        const fOpts = codecForType(nf.type, meta, vOpts);
        const hasDef = nf.defaultValue !== undefined && !wireRequireDefaults;
        const access = hasDef
          ? `(v[${JSON.stringify(wk)}] if ${JSON.stringify(wk)} in v else ${compilePyDefaultWireExpr(nf.defaultValue!, nf.type, { opts: fOpts, meta })})`
          : `v.get(${JSON.stringify(wk)})`;
        return compilePyCodecConvertExpr(access, nf.type, wireCtx, meta, fOpts, 'to', oracleCtx);
      });
      lines.push(`    if ${cond}: return CanonVariant(${JSON.stringify(vn)}, (${args.join(', ')}${args.length === 1 ? ',' : ''}))`);
    } else {
      const contentKey = opts.content_field;
      const args = argTs.map((at, i) => {
        const access =
          vCfg !== undefined
            ? `v.get(${JSON.stringify(vCfg.fields?.[i] ?? resolveWireFieldName(`arg${i}`, opts))})`
            : contentKey !== undefined && argTs.length === 1
              ? `v.get(${JSON.stringify(contentKey)})`
              : `(v.get(${JSON.stringify(contentKey ?? 'args')}) or [])[${i}]`;
        return compilePyCodecConvertExpr(access, at, wireCtx, meta, opts, 'to', oracleCtx);
      });
      lines.push(`    if ${cond}: return CanonVariant(${JSON.stringify(vn)}, (${args.join(', ')}${args.length === 1 ? ',' : ''}))`);
    }
  }
  lines.push(`    raise ValueError(f'Unknown variant for ${wName}: {v}')`);

  lines.push(`def _from_i_${wName}(v: ${oName}) -> ${wName}:`);
  for (const [vn, argTs] of variants) {
    const vCfg = opts.variants?.[vn];
    const spec = resolveTaggedVariantSpec(vn, u, opts);
    const namedFields = u.namedVariants?.get(vn);
    lines.push(`    if v.kind == ${JSON.stringify(vn)}:`);
    if (namedFields !== undefined) {
      const vOpts = resolveVariantCodecOptions(
        opts,
        vn,
        namedFields.map(f => f.name),
      );
      const tuples = namedFields.map((nf, i) => {
        const wk = resolveWireFieldName(nf.name, vOpts);
        const fOpts = codecForType(nf.type, meta, vOpts);
        const uf = unwrapType(nf.type);
        const omitNone = uf.kind === 'option' && !needsBoxedOption(uf.elem) && resolveFieldOptionMode(nf.name, wk, vOpts) === 'omit';
        const conv = compilePyCodecConvertExpr(`v.args[${i}]`, nf.type, wireCtx, meta, fOpts, 'from', oracleCtx);
        return `(${JSON.stringify(wk)}, ${conv}, ${omitNone ? 'True' : 'False'})`;
      });
      lines.push(
        `        _out: dict[str, Any] = {${JSON.stringify(spec.tagField)}: ${pyLit(spec.tag)}}`,
        `        for _k, _v, _om in (${tuples.join(', ')}${tuples.length === 1 ? ',' : ''}):`,
        '            if not (_om and _v is None): _out[_k] = _v',
        '        return _out',
      );
    } else if (vCfg !== undefined) {
      const items = [`${JSON.stringify(spec.tagField)}: ${pyLit(spec.tag)}`];
      argTs.forEach((at, i) => {
        const fn = vCfg.fields?.[i] ?? resolveWireFieldName(`arg${i}`, opts);
        items.push(`${JSON.stringify(fn)}: ${compilePyCodecConvertExpr(`v.args[${i}]`, at, wireCtx, meta, opts, 'from', oracleCtx)}`);
      });
      lines.push(`        return {${items.join(', ')}}`);
    } else if (argTs.length === 0) {
      lines.push(`        return {${JSON.stringify(spec.tagField)}: ${pyLit(spec.tag)}}`);
    } else if (opts.content_field !== undefined && argTs.length === 1) {
      lines.push(
        `        return {${JSON.stringify(spec.tagField)}: ${pyLit(spec.tag)}, ${JSON.stringify(opts.content_field)}: ${compilePyCodecConvertExpr('v.args[0]', argTs[0]!, wireCtx, meta, opts, 'from', oracleCtx)}}`,
      );
    } else {
      const cKey = opts.content_field ?? 'args';
      const args = argTs.map((at, i) => compilePyCodecConvertExpr(`v.args[${i}]`, at, wireCtx, meta, opts, 'from', oracleCtx));
      lines.push(`        return {${JSON.stringify(spec.tagField)}: ${pyLit(spec.tag)}, ${JSON.stringify(cKey)}: [${args.join(', ')}]}`);
    }
  }
  lines.push(`    raise ValueError(f'Unknown variant for ${wName}: {v}')`);

  lines.push(
    `def _dec_${wName}(raw: Any, path: str, errs: list[DecodeError]) -> ${wName}:`,
    '    obj = _d_obj(raw, path, errs)',
    '    if obj is None: return {}',
  );
  const checkTaggedExtra = opts.extra_keys !== undefined;
  for (const [vn, argTs] of variants) {
    const vCfg = opts.variants?.[vn];
    const spec = resolveTaggedVariantSpec(vn, u, opts);
    const namedFields = u.namedVariants?.get(vn);
    lines.push(`    if ${pyTagCond('obj', spec.tagField, spec.tag)}:`);
    if (namedFields !== undefined) {
      const vOpts = resolveVariantCodecOptions(
        opts,
        vn,
        namedFields.map(f => f.name),
      );
      const outVar = emitPyNamedFieldDecodeBlock(
        lines,
        '        ',
        'obj',
        'errs',
        namedFields,
        wireCtx,
        meta,
        vOpts,
        [`${JSON.stringify(spec.tagField)}: ${pyLit(spec.tag)}`],
        checkTaggedExtra || vOpts.extra_keys !== undefined,
        spec.tagField,
      );
      lines.push(`        return ${outVar}`);
    } else if (vCfg !== undefined) {
      const items = [`${JSON.stringify(spec.tagField)}: ${pyLit(spec.tag)}`];
      argTs.forEach((at, i) => {
        const fn = vCfg.fields?.[i] ?? resolveWireFieldName(`arg${i}`, opts);
        items.push(
          `${JSON.stringify(fn)}: ${compilePyDecodeValueExpr(`obj.get(${JSON.stringify(fn)}, _MISSING)`, at, `_jp(path, ${JSON.stringify(fn)})`, 'errs', wireCtx, meta, opts)}`,
        );
      });
      lines.push(`        return {${items.join(', ')}}`);
    } else if (argTs.length === 0) {
      lines.push(`        return {${JSON.stringify(spec.tagField)}: ${pyLit(spec.tag)}}`);
    } else if (opts.content_field !== undefined && argTs.length === 1) {
      const cKey = opts.content_field;
      lines.push(
        `        return {${JSON.stringify(spec.tagField)}: ${pyLit(spec.tag)}, ${JSON.stringify(cKey)}: ${compilePyDecodeValueExpr(`obj.get(${JSON.stringify(cKey)}, _MISSING)`, argTs[0]!, `_jp(path, ${JSON.stringify(cKey)})`, 'errs', wireCtx, meta, opts)}}`,
      );
    } else {
      const cKey = opts.content_field ?? 'args';
      lines.push(`        _ra = _d_tup_seq(obj.get(${JSON.stringify(cKey)}), _jp(path, ${JSON.stringify(cKey)}), errs, ${argTs.length})`);
      const args = argTs.map((at, i) =>
        compilePyDecodeValueExpr(`_ra[${i}]`, at, `_jpi(_jp(path, ${JSON.stringify(cKey)}), ${i})`, 'errs', wireCtx, meta, opts),
      );
      lines.push(
        `        return {${JSON.stringify(spec.tagField)}: ${pyLit(spec.tag)}, ${JSON.stringify(cKey)}: [${args.join(', ')}]} if len(_ra) == ${argTs.length} else {${JSON.stringify(spec.tagField)}: ${pyLit(spec.tag)}, ${JSON.stringify(cKey)}: []}`,
      );
    }
  }
  lines.push(`    errs.append(DecodeError(path, ${JSON.stringify(`Invalid variant for ${wName}`)}))`, '    return {}');
}
