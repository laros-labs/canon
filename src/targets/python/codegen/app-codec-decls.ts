import { codecForType, codecForTypeEntry, wireEnumMembers, type AppCodecMeta } from '../../../core/app-codec.ts';
import { resolveFieldOptionMode, type CodecOptions } from '../../../core/config-codec.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import type { OrderedTypeEntry } from '../../../core/ir/name-tables.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { allocateUniquePyIdents, pyFieldForType, pyTypeKey, type PyCompileContext } from './context.ts';
import { compilePyCodecConvertExpr, compilePyDecodeValueExpr, resolveWireFieldName, wireTypePy } from './app-codec.ts';
import { emitPyUnionHelpers } from './app-codec-unions.ts';

function allocPyDecStem(wName: string, usedStems: Set<string>): string {
  const base = wName.toLowerCase();
  if (!usedStems.has(base)) {
    usedStems.add(base);
    return base;
  }
  let i = 2;
  while (usedStems.has(`${base}_${i}`)) i += 1;
  const next = `${base}_${i}`;
  usedStems.add(next);
  return next;
}

/** Emits Python wire type declarations, `DecodeError`/`DecodeOk`/`DecodeErr`/`DecodeResult`, `decode_*`, `assert_*`, and internal converters. */
export function emitPyAppCodecDecls(
  lines: string[],
  orderedTypes: readonly OrderedTypeEntry[],
  wireCtx: PyCompileContext,
  oracleCtx: PyCompileContext,
  oraclePyNameByKey: ReadonlyMap<string, string>,
  meta: AppCodecMeta,
  localAreaName: string,
  usedPublicNames?: Set<string>,
  recordFieldAliasByKey?: ReadonlyMap<string, ReadonlyMap<string, string>>,
): void {
  const usedDecStems = new Set<string>(['action_input', 'query_input', 'actioninput', 'queryinput']);
  lines.push(
    '@dataclass(frozen=True)',
    'class DecodeError:',
    '    path: str',
    '    message: str',
    '',
    '@dataclass(frozen=True)',
    'class DecodeOk(Generic[_T]):',
    '    value: _T',
    '    ok: Literal[True] = True',
    '',
    '@dataclass(frozen=True)',
    'class DecodeErr:',
    '    errors: tuple[DecodeError, ...]',
    '    ok: Literal[False] = False',
    '',
    'DecodeResult = DecodeOk[_T] | DecodeErr',
    '',
  );

  for (const td of orderedTypes) {
    const opts = codecForTypeEntry(td.areaName, td.origName, meta);
    const wName = td.tsName;
    const oName = oraclePyNameByKey.get(pyTypeKey(td.areaName, td.origName)) ?? wName;
    const u = unwrapType(td.semType);

    if (td.isAlias && td.semType.kind === 'refined_alias') {
      lines.push(`${wName}: TypeAlias = ${wireTypePy(td.semType.base, wireCtx, opts)}`);
    } else if (td.isAlias) {
      lines.push(`${wName}: TypeAlias = ${wireTypePy(td.semType, wireCtx, opts)}`);
    } else if (u.kind === 'enum' || u.kind === 'lattice' || u.kind === 'subset') {
      const mems = wireEnumMembers(u, opts).map(m => JSON.stringify(m));
      lines.push(`${wName}: TypeAlias = ${mems.length > 0 ? `Literal[${mems.join(', ')}]` : 'Any'}`);
    } else if (u.kind === 'record') {
      emitPyWireRecordClass(lines, wName, u, wireCtx, opts);
    } else if (u.kind === 'union') {
      lines.push(`${wName}: TypeAlias = ${opts.union_style === 'untagged_exclusive' ? 'Any' : 'dict[str, Any]'}`);
    } else if (u.kind === 'opaque') {
      lines.push(`${wName}: TypeAlias = ${opts.wire === 'bytes' ? 'bytes' : 'str'}`);
    } else if (u.kind === 'atom' || u.kind === 'entity') {
      lines.push(`${wName}: TypeAlias = str`);
    }

    emitPyTypeHelpers(
      lines,
      td,
      wName,
      oName,
      wireCtx,
      oracleCtx,
      meta,
      opts,
      td.areaName === localAreaName,
      usedDecStems,
      usedPublicNames,
      recordFieldAliasByKey?.get(td.key),
    );
  }
}

function emitPyWireRecordClass(
  lines: string[],
  wName: string,
  u: Extract<SemType, { kind: 'record' }>,
  wireCtx: PyCompileContext,
  opts: CodecOptions,
): void {
  const fields = [...u.fields.entries()];
  lines.push('@dataclass(frozen=True)');
  lines.push(`class ${wName}:`);
  if (fields.length === 0) {
    lines.push('    pass');
    return;
  }
  const hasTrailingDefault = fields.map(([, ft], idx) => {
    for (let j = idx; j < fields.length; j++) {
      const ufj = unwrapType(fields[j]![1]);
      if (ufj.kind !== 'option' || needsBoxedOption(ufj.elem)) return false;
    }
    const ufi = unwrapType(ft);
    return ufi.kind === 'option' && !needsBoxedOption(ufi.elem);
  });
  const pyFields = allocateUniquePyIdents(fields.map(([fn]) => resolveWireFieldName(fn, opts)));
  fields.forEach(([, ft], idx) => {
    const defSuffix = hasTrailingDefault[idx] ? ' = None' : '';
    lines.push(`    ${pyFields[idx]}: ${wireTypePy(ft, wireCtx, opts)}${defSuffix}`);
  });
}

function emitPyTypeHelpers(
  lines: string[],
  td: OrderedTypeEntry,
  wName: string,
  oName: string,
  wireCtx: PyCompileContext,
  oracleCtx: PyCompileContext,
  meta: AppCodecMeta,
  opts: CodecOptions,
  isLocal: boolean,
  usedDecStems: Set<string>,
  usedPublicNames?: Set<string>,
  fieldAliasMap?: ReadonlyMap<string, string>,
): void {
  const u = unwrapType(td.semType);
  const skipSelf = 'name' in td.semType && 'area' in td.semType && td.semType.area === td.areaName && td.semType.name === td.origName;
  if (td.aliasWhere !== undefined && td.semType.kind === 'refined_alias') {
    const base = td.semType.base;
    lines.push(
      `def _to_i_${wName}(v: ${wName}) -> ${oName}: return ${compilePyCodecConvertExpr('v', base, wireCtx, meta, opts, 'to', oracleCtx, false)}`,
    );
    lines.push(
      `def _from_i_${wName}(v: ${oName}) -> ${wName}: return ${compilePyCodecConvertExpr('v', base, wireCtx, meta, opts, 'from', oracleCtx, false)}`,
    );
    lines.push(
      `def _dec_${wName}(raw: Any, path: str, errs: list[DecodeError]) -> ${wName}:`,
      '    _before = len(errs)',
      `    _v = ${compilePyDecodeValueExpr('raw', base, 'path', 'errs', wireCtx, meta, opts, false)}`,
      `    if len(errs) == _before and not wf_${oName}(_to_i_${wName}(_v)): errs.append(DecodeError(path, ${JSON.stringify(`Refinement failed for ${td.origName}`)}))`,
      '    return _v',
    );
  } else if (td.isAlias) {
    lines.push(
      `def _to_i_${wName}(v: ${wName}) -> ${oName}: return ${compilePyCodecConvertExpr('v', td.semType, wireCtx, meta, opts, 'to', oracleCtx, skipSelf)}`,
    );
    lines.push(
      `def _from_i_${wName}(v: ${oName}) -> ${wName}: return ${compilePyCodecConvertExpr('v', td.semType, wireCtx, meta, opts, 'from', oracleCtx, skipSelf)}`,
    );
    lines.push(
      `def _dec_${wName}(raw: Any, path: str, errs: list[DecodeError]) -> ${wName}: return ${compilePyDecodeValueExpr('raw', td.semType, 'path', 'errs', wireCtx, meta, opts, skipSelf)}`,
    );
  } else if (u.kind === 'enum' || u.kind === 'lattice' || u.kind === 'subset') {
    const canonMems = u.members;
    const wireMems = wireEnumMembers(u, opts);
    const toDict = wireMems.map((wm, i) => `${JSON.stringify(wm)}: ${JSON.stringify(canonMems[i]!)}`).join(', ');
    const fromDict = canonMems.map((cm, i) => `${JSON.stringify(cm)}: ${JSON.stringify(wireMems[i]!)}`).join(', ');
    lines.push(
      `_MAP_TO_${wName}: dict[str, str] = {${toDict}}`,
      `_MAP_FROM_${wName}: dict[str, str] = {${fromDict}}`,
      `def _to_i_${wName}(v: ${wName}) -> ${oName}: return _MAP_TO_${wName}[v]`,
      `def _from_i_${wName}(v: ${oName}) -> ${wName}: return _MAP_FROM_${wName}[v]`,
      `def _dec_${wName}(raw: Any, path: str, errs: list[DecodeError]) -> ${wName}: return _d_enum(raw, path, errs, _MAP_TO_${wName}, ${JSON.stringify(wireMems)}, ${JSON.stringify(td.origName)})`,
    );
  } else if (u.kind === 'record') {
    emitPyRecordHelpers(lines, wName, oName, u, td.origName, wireCtx, oracleCtx, meta, opts, fieldAliasMap);
  } else if (u.kind === 'union') {
    emitPyUnionHelpers(lines, wName, oName, u, wireCtx, oracleCtx, meta, opts);
  } else {
    lines.push(
      `def _to_i_${wName}(v: ${wName}) -> ${oName}: return ${compilePyCodecConvertExpr('v', u, wireCtx, meta, opts, 'to', oracleCtx, true)}`,
    );
    lines.push(
      `def _from_i_${wName}(v: ${oName}) -> ${wName}: return ${compilePyCodecConvertExpr('v', u, wireCtx, meta, opts, 'from', oracleCtx, true)}`,
    );
    lines.push(
      `def _dec_${wName}(raw: Any, path: str, errs: list[DecodeError]) -> ${wName}: return ${compilePyDecodeValueExpr('raw', u, 'path', 'errs', wireCtx, meta, opts, true)}`,
    );
  }

  if (isLocal) {
    const decBaseName = allocPyDecStem(wName, usedDecStems);
    const decodeName = `decode_${decBaseName}`;
    const assertName = `assert_${decBaseName}`;
    usedPublicNames?.add(decodeName);
    usedPublicNames?.add(assertName);
    lines.push(
      `def ${decodeName}(raw: Any) -> DecodeResult[${wName}]:`,
      '    errs: list[DecodeError] = []',
      `    val = _dec_${wName}(raw, '', errs)`,
      '    return DecodeOk(val) if len(errs) == 0 else DecodeErr(tuple(errs))',
      `def ${assertName}(raw: Any) -> ${wName}:`,
      `    r = ${decodeName}(raw)`,
      `    if not r.ok: raise ValueError(f'Invalid ${wName}: ' + '; '.join((e.path + ': ' if e.path else '') + e.message for e in r.errors))`,
      '    return r.value',
      '',
    );
  }
}

function emitPyRecordHelpers(
  lines: string[],
  wName: string,
  oName: string,
  u: Extract<SemType, { kind: 'record' }>,
  origName: string,
  wireCtx: PyCompileContext,
  oracleCtx: PyCompileContext,
  meta: AppCodecMeta,
  opts: CodecOptions,
  fieldAliasMap?: ReadonlyMap<string, string>,
): void {
  const fields = [...u.fields.entries()];
  const pyFields = allocateUniquePyIdents(fields.map(([fn]) => resolveWireFieldName(fn, opts)));
  const toArgs = fields.map(([fn, ft], idx) => {
    const wk = resolveWireFieldName(fn, opts);
    const attr = pyFields[idx];
    const readExpr = `(_v.get(${JSON.stringify(wk)}) if isinstance(_v, dict) else _v.${attr})`;
    const aliasName = fieldAliasMap?.get(fn);
    return `${pyFieldForType(fn, u)}=${aliasName !== undefined ? `_to_i_${aliasName}(${readExpr})` : compilePyCodecConvertExpr(readExpr, ft, wireCtx, meta, codecForType(ft, meta, opts), 'to', oracleCtx)}`;
  });
  const fromArgs = fields.map(([fn, ft], idx) => {
    const wk = resolveWireFieldName(fn, opts);
    const attr = pyFields[idx];
    const uf = unwrapType(ft);
    const fo = codecForType(ft, meta, opts);
    const fOpts: CodecOptions =
      uf.kind === 'option' && !needsBoxedOption(uf.elem) ? { ...fo, option: resolveFieldOptionMode(fn, wk, opts) } : fo;
    const aliasName = fieldAliasMap?.get(fn);
    return `${attr}=${aliasName !== undefined ? `_from_i_${aliasName}(v.${pyFieldForType(fn, u)})` : compilePyCodecConvertExpr(`v.${pyFieldForType(fn, u)}`, ft, wireCtx, meta, fOpts, 'from', oracleCtx)}`;
  });
  lines.push(`def _to_i_${wName}(_v: ${wName} | dict[str, Any]) -> ${oName}: return ${oName}(${toArgs.join(', ')})`);
  lines.push(`def _from_i_${wName}(v: ${oName}) -> ${wName}: return ${wName}(${fromArgs.join(', ')})`);
  lines.push(`def _dec_${wName}(raw: Any, path: str, errs: list[DecodeError]) -> ${wName}:`);
  const emitWhereCheck = (resVar: string, pad: string): void => {
    if (u.where === undefined) return;
    lines.push(`${pad}if len(errs) == _before:`);
    lines.push(`${pad}    try: _to_i_${wName}(${resVar})`);
    lines.push(`${pad}    except (SpecRefinementError, ValueError) as _we: errs.append(DecodeError(path, str(_we) or ${JSON.stringify(`Record invariant failed for ${origName}`)}))`);
  };
  lines.push('    _before = len(errs)');
  lines.push(`    if isinstance(raw, ${wName}):`);
  if (fields.length === 0) {
    lines.push('        return raw');
  } else {
    const attrChecks = fields.map(([fn, ft], idx) => {
      const wk = resolveWireFieldName(fn, opts);
      const attr = pyFields[idx];
      const uf = unwrapType(ft);
      if (uf.kind === 'option' && !needsBoxedOption(uf.elem)) {
        const fMode = resolveFieldOptionMode(fn, wk, opts);
        const passVal = fMode === 'omit' || fMode === 'undefined' ? `(_MISSING if raw.${attr} is None else raw.${attr})` : `raw.${attr}`;
        const dec = `_d_opt(${passVal}, _jp(path, ${JSON.stringify(wk)}), errs, ${JSON.stringify(fMode)}, lambda _rv, _rp: ${compilePyDecodeValueExpr('_rv', uf.elem, '_rp', 'errs', wireCtx, meta, codecForType(uf.elem, meta, opts))})`;
        return `${attr}=${dec}`;
      }
      const aliasName = fieldAliasMap?.get(fn);
      return `${attr}=${aliasName !== undefined ? `_dec_${aliasName}(raw.${attr}, _jp(path, ${JSON.stringify(wk)}), errs)` : compilePyDecodeValueExpr(`raw.${attr}`, ft, `_jp(path, ${JSON.stringify(wk)})`, 'errs', wireCtx, meta, opts)}`;
    });
    lines.push(`        _res = ${wName}(${attrChecks.join(', ')})`);
    emitWhereCheck('_res', '        ');
    lines.push('        return _res');
  }
  lines.push('    obj = _d_obj(raw, path, errs)');
  lines.push('    if obj is None: return None  # type: ignore[return-value]');
  if (fields.length === 0) {
    lines.push(`    return ${wName}()`);
    return;
  }
  const dictDecs = fields.map(([fn, ft], idx) => {
    const wk = resolveWireFieldName(fn, opts);
    const attr = pyFields[idx];
    const uf = unwrapType(ft);
    const aliasName = fieldAliasMap?.get(fn);
    const dec =
      aliasName !== undefined
        ? `_dec_${aliasName}(obj.get(${JSON.stringify(wk)}, _MISSING), _jp(path, ${JSON.stringify(wk)}), errs)`
        : uf.kind === 'option' && !needsBoxedOption(uf.elem)
        ? `_d_opt(obj.get(${JSON.stringify(wk)}, _MISSING), _jp(path, ${JSON.stringify(wk)}), errs, ${JSON.stringify(resolveFieldOptionMode(fn, wk, opts))}, lambda _rv, _rp: ${compilePyDecodeValueExpr('_rv', uf.elem, '_rp', 'errs', wireCtx, meta, codecForType(uf.elem, meta, opts))})`
        : compilePyDecodeValueExpr(
            `obj.get(${JSON.stringify(wk)}, _MISSING)`,
            ft,
            `_jp(path, ${JSON.stringify(wk)})`,
            'errs',
            wireCtx,
            meta,
            opts,
          );
    return `${attr}=${dec}`;
  });
  lines.push(`    _res = ${wName}(${dictDecs.join(', ')})`);
  emitWhereCheck('_res', '    ');
  lines.push('    return _res');
}
