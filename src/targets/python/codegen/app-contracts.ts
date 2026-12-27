import { pascalAreaName, type AppCodecMeta, codecForType } from '../../../core/app-codec.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import { resolveFieldOptionMode } from '../../../core/config-codec.ts';
import type { IrAction, IrQuery } from '../../../core/ir/types.ts';
import { unwrapType } from '../../../core/types.ts';
import { allocateUniquePyIdents, type PyCompileContext } from './context.ts';
import { compilePyDecodeValueExpr, resolveWireFieldName, wireTypePy } from './app-codec.ts';

/** Emits stdlib-only Python runtime decode helpers shared by generated contracts. */
export function emitPyCodecPrimitives(lines: string[]): void {
  lines.push(
    '_MISSING = object()',
    'def _jp(b: str, s: str) -> str: return f"{b}.{s}" if b else s',
    'def _jpi(b: str, i: int) -> str: return f"{b}[{i}]"',
    'def _d_obj(raw: Any, path: str, errs: list[DecodeError]) -> dict[str, Any] | None:',
    '    if not isinstance(raw, dict):',
    '        errs.append(DecodeError(path, "Expected object/dict"))',
    '        return None',
    '    return raw',
    'def _d_unit(raw: Any, path: str, errs: list[DecodeError]) -> None:',
    '    if raw is not None and raw is not _MISSING: errs.append(DecodeError(path, "Expected None"))',
    '    return None',
    'def _d_bool(raw: Any, path: str, errs: list[DecodeError]) -> bool:',
    '    if not isinstance(raw, bool): errs.append(DecodeError(path, "Expected bool")); return False',
    '    return raw',
    'def _d_int(raw: Any, path: str, errs: list[DecodeError]) -> int:',
    '    if isinstance(raw, bool) or not isinstance(raw, int): errs.append(DecodeError(path, "Expected int (not bool or float)")); return 0',
    '    return raw',
    'def _d_str(raw: Any, path: str, errs: list[DecodeError]) -> str:',
    '    if not isinstance(raw, str): errs.append(DecodeError(path, "Expected str")); return ""',
    '    return raw',
    'def _d_handle(raw: Any, path: str, errs: list[DecodeError]) -> str:',
    '    if not isinstance(raw, str) or len(raw) == 0: errs.append(DecodeError(path, "Expected non-empty entity handle str")); return ""',
    '    return raw',
    'def _d_bytes(raw: Any, path: str, errs: list[DecodeError]) -> bytes:',
    '    if isinstance(raw, (bytes, bytearray)): return bytes(raw)',
    '    errs.append(DecodeError(path, "Expected bytes")); return b""',
    'def _d_ts_str(raw: Any, path: str, errs: list[DecodeError]) -> str:',
    '    if not isinstance(raw, str) or re.fullmatch(r"-?\\d+", raw) is None:',
    '        errs.append(DecodeError(path, "Expected integer timestamp str")); return "0"',
    '    return raw',
    'def _d_ts_bytes(raw: Any, path: str, errs: list[DecodeError]) -> bytes:',
    '    if not isinstance(raw, (bytes, bytearray)): errs.append(DecodeError(path, "Expected bytes timestamp")); return b"0"',
    '    b = bytes(raw)',
    '    try:',
    '        s = b.decode("utf-8")',
    '        if re.fullmatch(r"-?\\d+", s) is None: errs.append(DecodeError(path, "Expected integer timestamp bytes"))',
    '    except UnicodeDecodeError:',
    '        errs.append(DecodeError(path, "Expected UTF-8 integer timestamp bytes"))',
    '    return b',
    'def _d_ts_iso(raw: Any, path: str, errs: list[DecodeError]) -> str:',
    '    if not isinstance(raw, str): errs.append(DecodeError(path, "Expected ISO-8601 timestamp str")); return "1970-01-01T00:00:00Z"',
    '    try: _canon_parse_iso_dt(raw); return raw',
    '    except ValueError as _e: errs.append(DecodeError(path, str(_e))); return "1970-01-01T00:00:00Z"',
    'def _d_ts_dt(raw: Any, path: str, errs: list[DecodeError]) -> _dt:',
    '    if isinstance(raw, _dt): return _canon_parse_iso_dt(raw)',
    '    if isinstance(raw, str):',
    '        try: return _canon_parse_iso_dt(raw)',
    '        except ValueError as _e: errs.append(DecodeError(path, str(_e))); return _dt.fromtimestamp(0, tz=_tz.utc)',
    '    errs.append(DecodeError(path, "Expected datetime or ISO-8601 str")); return _dt.fromtimestamp(0, tz=_tz.utc)',
    'def _d_dur_dt(raw: Any, path: str, errs: list[DecodeError]) -> _td:',
    '    if isinstance(raw, _td): return raw',
    '    if isinstance(raw, str):',
    '        try: return _td(milliseconds=_canon_parse_iso_duration_ms(raw))',
    '        except ValueError as _e: errs.append(DecodeError(path, str(_e))); return _td(0)',
    '    if not isinstance(raw, bool) and isinstance(raw, int): return _td(milliseconds=raw)',
    '    errs.append(DecodeError(path, "Expected timedelta, ISO-8601 duration str, or int ms")); return _td(0)',
    'def _d_decimal_fixed(raw: Any, path: str, errs: list[DecodeError], p: int, s: int) -> str:',
    '    try:',
    '        d = _canon_parse_decimal_fixed(raw, p, s)',
    '        return _canon_format_decimal(d, s)',
    '    except ValueError as _e:',
    '        errs.append(DecodeError(path, str(_e)))',
    '        return "0" if s == 0 else "0." + ("0" * s)',
    'def _d_decimal_number(raw: Any, path: str, errs: list[DecodeError], p: int, s: int) -> _Decimal | int | float:',
    '    try:',
    '        return _canon_parse_decimal_number(raw, p, s)',
    '    except ValueError as _e:',
    '        errs.append(DecodeError(path, str(_e)))',
    '        return 0',
    'def _d_interval(raw: Any, path: str, errs: list[DecodeError], dec_elem: Callable[[Any, str], Any], cmp: Callable[[Any, Any], int] = canon_compare, to_domain: Callable[[Any], Any] | None = None) -> dict[str, Any]:',
    '    obj = _d_obj(raw, path, errs)',
    '    if obj is None: return {}',
    '    _before = len(errs)',
    '    _s = dec_elem(obj.get("start", _MISSING), _jp(path, "start"))',
    '    _e = dec_elem(obj.get("end", _MISSING), _jp(path, "end"))',
    '    if len(errs) == _before:',
    '        _cs = to_domain(_s) if to_domain is not None else _s',
    '        _ce = to_domain(_e) if to_domain is not None else _e',
    '        if cmp(_cs, _ce) > 0: errs.append(DecodeError(path, "Invalid interval: start must be <= end"))',
    '    return {"start": _s, "end": _e}',
    'def _d_ref_int(raw: Any, path: str, errs: list[DecodeError], min_v: int, max_v: int) -> int:',
    '    v = _d_int(raw, path, errs)',
    '    if not isinstance(raw, bool) and isinstance(raw, int) and (v < min_v or v > max_v):',
    '        errs.append(DecodeError(path, f"Integer {v} out of bounds [{min_v}, {max_v}]"))',
    '    return v',
    'def _d_ref_str(raw: Any, path: str, errs: list[DecodeError], min_l: int, max_l: int, pattern: str | None, fmt: str | None = None, custom_pat: str | None = None) -> str:',
    '    s = _d_str(raw, path, errs)',
    '    if not isinstance(raw, str): return s',
    '    if len(s) < min_l or len(s) > max_l: errs.append(DecodeError(path, f"String length {len(s)} out of bounds [{min_l}, {max_l}]"))',
    '    if pattern is not None and re.fullmatch(pattern, s) is None: errs.append(DecodeError(path, "String failed alphabet constraint"))',
    '    if fmt is not None and not _check_string_format(s, fmt): errs.append(DecodeError(path, f"String failed format constraint {fmt!r}"))',
    '    if custom_pat is not None and re.search(custom_pat, s) is None: errs.append(DecodeError(path, f"String failed pattern constraint {custom_pat!r}"))',
    '    return s',
    'def _d_enum(raw: Any, path: str, errs: list[DecodeError], map_to: dict[str, str], mems: list[str], label: str) -> str:',
    '    if not isinstance(raw, str) or raw not in map_to: errs.append(DecodeError(path, f"Expected {label} ({mems})")); return mems[0] if mems else ""',
    '    return raw',
    'def _d_int_enum(raw: Any, path: str, errs: list[DecodeError], mems: tuple[int, ...], label: str) -> int:',
    '    if isinstance(raw, bool) or not isinstance(raw, int) or raw not in mems: errs.append(DecodeError(path, f"Expected {label} ({list(mems)})")); return mems[0] if mems else 0',
    '    return int(raw)',
    'def _d_opt(raw: Any, path: str, errs: list[DecodeError], mode: str, dec: Callable[[Any, str], Any]) -> Any:',
    '    if raw is _MISSING:',
    '        if mode == "null": errs.append(DecodeError(path, "Missing field for option=\'null\'"))',
    '        return None',
    '    if raw is None:',
    '        if mode in ("omit", "undefined"): errs.append(DecodeError(path, f"Expected omitted field for option={mode!r} (got None)"))',
    '        return None',
    '    return dec(raw, path)',
    'def _d_box_opt(raw: Any, path: str, errs: list[DecodeError], dec: Callable[[Any, str], Any]) -> dict[str, Any]:',
    '    obj = _d_obj(raw, path, errs)',
    '    if obj is None: return {"tag": "none"}',
    '    tag = obj.get("tag")',
    '    if tag == "none": return {"tag": "none"}',
    '    if tag == "some" and "value" in obj: return {"tag": "some", "value": dec(obj["value"], _jp(path, "value"))}',
    '    errs.append(DecodeError(_jp(path, "tag"), "Expected boxed option {tag: none|some, value}"))',
    '    return {"tag": "none"}',
    'def _d_rec_fields(raw: Any, path: str, errs: list[DecodeError], specs: tuple[tuple[str, Callable[[Any, str], Any], bool], ...]) -> dict[str, Any]:',
    '    obj = _d_obj(raw, path, errs)',
    '    if obj is None: return {}',
    '    _out: dict[str, Any] = {}',
    '    for wk, fn, omit_none in specs:',
    '        _v = fn(obj.get(wk, _MISSING), _jp(path, wk))',
    '        if not (omit_none and _v is None): _out[wk] = _v',
    '    return _out',
    'def _d_res(raw: Any, path: str, errs: list[DecodeError], dec_ok: Callable[[Any, str], Any], dec_err: Callable[[Any, str], Any]) -> CanonResult[Any, Any]:',
    '    if isinstance(raw, CanonResult):',
    '        if not isinstance(raw.ok, bool): errs.append(DecodeError(_jp(path, "ok"), "Expected bool ok flag")); return err(None)',
    '        return ok(dec_ok(raw.value, _jp(path, "value"))) if raw.ok else err(dec_err(raw.value, _jp(path, "value")))',
    '    obj = _d_obj(raw, path, errs)',
    '    if obj is None or not isinstance(obj.get("ok"), bool):',
    '        if obj is not None: errs.append(DecodeError(_jp(path, "ok"), "Expected bool ok flag"))',
    '        return err(None)',
    '    return ok(dec_ok(obj.get("value", _MISSING), _jp(path, "value"))) if obj["ok"] else err(dec_err(obj.get("value", _MISSING), _jp(path, "value")))',
    'def _d_arr(raw: Any, path: str, errs: list[DecodeError], min_l: int, max_l: int | None, dec: Callable[[Any, str], Any]) -> list[Any]:',
    '    if not isinstance(raw, (list, tuple)): errs.append(DecodeError(path, "Expected list/tuple")); return []',
    '    if len(raw) < min_l or (max_l is not None and len(raw) > max_l): errs.append(DecodeError(path, f"Sequence length {len(raw)} out of bounds"))',
    '    return [dec(el, _jpi(path, i)) for i, el in enumerate(raw)]',
    'def _d_tup_seq(raw: Any, path: str, errs: list[DecodeError], length: int) -> list[Any]:',
    '    if not isinstance(raw, (list, tuple)) or len(raw) != length: errs.append(DecodeError(path, f"Expected sequence of length {length}")); return []',
    '    return list(raw)',
    'def _d_tup(raw: Any, path: str, errs: list[DecodeError], decs: tuple[Callable[[Any, str], Any], ...]) -> tuple[Any, ...]:',
    '    arr = _d_tup_seq(raw, path, errs, len(decs))',
    '    return tuple(fn(arr[i], path) for i, fn in enumerate(decs)) if len(arr) == len(decs) else ()',
    'def _canon_dec_key(d: Any) -> tuple[int, int, int]:',
    '    if d.is_zero(): return (0, 0, 0)',
    '    _t = d.as_tuple(); _digits = list(_t.digits)',
    '    _exp = _t.exponent if isinstance(_t.exponent, int) else 0',
    '    while _digits and _digits[-1] == 0: _digits.pop(); _exp += 1',
    '    _mag = 0',
    '    for _dg in _digits: _mag = _mag * 10 + _dg',
    '    return (1 if _t.sign else 0, _mag, _exp)',
    'def _d_map_key(v: Any, mode: Any = "default") -> Any:',
    '    if v is None: return ("none",)',
    '    if isinstance(v, bool): return ("b", v)',
    '    if isinstance(v, int): return ("i", v)',
    '    _tn = type(v).__name__',
    '    if _tn == "Decimal": return ("d", _canon_dec_key(v))',
    '    if _tn == "datetime": return ("ts", _canon_to_epoch_ms(v))',
    '    if isinstance(v, str):',
    '        if mode == "decimal":',
    '            try:',
    '                from decimal import Decimal as _Dec',
    '                return ("d", _canon_dec_key(_Dec(v)))',
    '            except Exception: pass',
    '        if mode == "timestamp":',
    '            try: return ("ts", _canon_to_epoch_ms(_canon_parse_iso_dt(v)))',
    '            except Exception: pass',
    '        return ("s", v)',
    '    if isinstance(v, (set, frozenset)):',
    '        _fm = mode["list"] if isinstance(mode, dict) and "list" in mode else "default"',
    '        return ("fset", tuple(sorted(_d_map_key(_el, _fm) for _el in v)))',
    '    if isinstance(v, (list, tuple)):',
    '        def _em(_i: int) -> Any:',
    '            if isinstance(mode, dict) and "tuple" in mode: return mode["tuple"][_i] if _i < len(mode["tuple"]) else "default"',
    '            if isinstance(mode, dict) and "list" in mode: return mode["list"]',
    '            return "default"',
    '        return ("seq", tuple(_d_map_key(_el, _em(_i)) for _i, _el in enumerate(v)))',
    '    _dcf = getattr(type(v), "__dataclass_fields__", None)',
    '    if _dcf is not None:',
    '        _rf = mode.get("fields", {}) if isinstance(mode, dict) else {}',
    '        return ("dc", _tn, tuple((_fn, _d_map_key(getattr(v, _fn), _rf.get(_fn, "default"))) for _fn in sorted(_dcf)))',
    '    if isinstance(v, dict):',
    '        _rf = mode.get("fields", {}) if isinstance(mode, dict) else {}',
    '        return ("dict", tuple(sorted((_k, _d_map_key(_val, _rf.get(_k, "default"))) for _k, _val in v.items())))',
    '    return (_tn, v)',
    'def _d_map(raw: Any, path: str, errs: list[DecodeError], dec_k: Callable[[Any, str], Any], dec_v: Callable[[Any, str], Any], mode: Any = "default", min_l: int = 0, max_l: int | None = None) -> list[tuple[Any, Any]]:',
    '    if isinstance(raw, dict): pairs_in: Any = list(raw.items())',
    '    elif isinstance(raw, (list, tuple)): pairs_in = raw',
    '    else: errs.append(DecodeError(path, "Expected list of [key, value] pairs or dict")); return []',
    '    if len(pairs_in) < min_l or (max_l is not None and len(pairs_in) > max_l): errs.append(DecodeError(path, f"Map length {len(pairs_in)} out of bounds"))',
    '    out: list[tuple[Any, Any]] = []',
    '    seen: dict[Any, int] = {}',
    '    for i, pair in enumerate(pairs_in):',
    '        ep = _jpi(path, i)',
    '        if not isinstance(pair, (list, tuple)) or len(pair) != 2: errs.append(DecodeError(ep, "Expected [key, value] pair"))',
    '        else:',
    '            before = len(errs)',
    '            dk = dec_k(pair[0], _jpi(ep, 0))',
    '            dv = dec_v(pair[1], _jpi(ep, 1))',
    '            if len(errs) == before:',
    '                sk = _d_map_key(dk, mode)',
    '                if sk in seen: errs.append(DecodeError(_jpi(ep, 0), f"Duplicate map key {dk!r} conflicts with entries [{seen[sk]}] and [{i}]"))',
    '                else: seen[sk] = i',
    '            out.append((dk, dv))',
    '    return out',
    '',
  );
}

/** Emits Python `ActionInput`, `ActionOutcome`, `QueryInput`, `QueryOutcome`, decoders, `Handlers(Protocol)`, and dispatcher. */
export function emitPyAppContracts(
  lines: string[],
  areaName: string,
  actions: readonly IrAction[],
  queries: readonly IrQuery[],
  wireCtx: PyCompileContext,
  meta: AppCodecMeta,
): void {
  const areaPascal = pascalAreaName(areaName);
  const areaStem = areaName.replace(/[^A-Za-z0-9_]/g, '_');

  lines.push(
    '@dataclass(frozen=True)',
    'class ActionInput:',
    '    action: str',
    '    args: dict[str, Any]',
    '',
    '@dataclass(frozen=True)',
    'class ActionOutcome:',
    '    action: str',
    '    result: Any',
    '',
    '@dataclass(frozen=True)',
    'class QueryInput:',
    '    query: str',
    '    args: dict[str, Any]',
    '',
    '@dataclass(frozen=True)',
    'class QueryOutcome:',
    '    query: str',
    '    result: Any',
    '',
  );

  emitPyEnvelopeDecoder(
    lines,
    'decode_action_input',
    'ActionInput',
    'action',
    actions.map(a => ({ name: a.name, params: a.params })),
    wireCtx,
    meta,
  );
  emitPyEnvelopeDecoder(
    lines,
    'decode_query_input',
    'QueryInput',
    'query',
    queries.map(q => ({ name: q.name, params: q.params })),
    wireCtx,
    meta,
  );

  lines.push(`class ${areaPascal}Handlers(Protocol):`);
  const actionMethods = allocateUniquePyIdents(actions.map(a => a.name));
  if (actions.length === 0) {
    lines.push('    pass');
  } else {
    actions.forEach((act, actIdx) => {
      const mName = actionMethods[actIdx]!;
      const wireKeys = act.params.map(p => resolveWireFieldName(p.name, meta.areaCodec));
      const pyParamNames = allocateUniquePyIdents(wireKeys, new Set(['self']));
      const params = [
        'self',
        ...pyParamNames.map(
          (name, idx) => `${name}: ${wireTypePy(act.params[idx]!.type, wireCtx, codecForType(act.params[idx]!.type, meta), meta)}`,
        ),
      ];
      const retAnn =
        act.errorType.kind !== 'never'
          ? `CanonResult[${wireTypePy(act.returnType, wireCtx, codecForType(act.returnType, meta), meta)}, ${wireTypePy(act.errorType, wireCtx, codecForType(act.errorType, meta), meta)}]`
          : wireTypePy(act.returnType, wireCtx, codecForType(act.returnType, meta), meta);
      lines.push(`    def ${mName}(${params.join(', ')}) -> ${retAnn}: ...`);
    });
  }
  lines.push('');
  lines.push(`def dispatch_${areaStem}_action(handlers: ${areaPascal}Handlers, action_input: ActionInput) -> ActionOutcome:`);
  if (actions.length === 0) {
    lines.push("    raise ValueError('Area declares no actions')");
  } else {
    actions.forEach((act, actIdx) => {
      const mName = actionMethods[actIdx]!;
      const wireKeys = act.params.map(p => resolveWireFieldName(p.name, meta.areaCodec));
      const pyParamNames = allocateUniquePyIdents(wireKeys, new Set(['self']));
      const kwArgs = wireKeys.map((wk, idx) => `${pyParamNames[idx]}=action_input.args.get(${JSON.stringify(wk)})`).join(', ');
      lines.push(
        `    if action_input.action == ${JSON.stringify(act.name)}: return ActionOutcome(${JSON.stringify(act.name)}, handlers.${mName}(${kwArgs}))`,
      );
    });
    lines.push("    raise ValueError(f'Unknown action: {action_input.action}')");
  }
  lines.push('');
}

function emitPyEnvelopeDecoder(
  lines: string[],
  fnName: string,
  clsName: 'ActionInput' | 'QueryInput',
  tagKey: 'action' | 'query',
  entries: readonly { readonly name: string; readonly params: IrAction['params'] }[],
  wireCtx: PyCompileContext,
  meta: AppCodecMeta,
): void {
  lines.push(`def ${fnName}(raw: Any) -> DecodeResult[${clsName}]:`);
  if (entries.length === 0) {
    lines.push(`    return DecodeErr((DecodeError('', ${JSON.stringify(`Area declares no ${tagKey}s`)}),))`);
    lines.push('');
    return;
  }
  lines.push(
    '    errs: list[DecodeError] = []',
    `    if isinstance(raw, ${clsName}):`,
    `        tag = raw.${tagKey}; raw_args = raw.args`,
    '    else:',
    '        obj = _d_obj(raw, "", errs)',
    '        if obj is None: return DecodeErr(tuple(errs))',
    `        tag = obj.get(${JSON.stringify(tagKey)}, _MISSING); raw_args = obj.get("args", {})`,
    `    if not isinstance(tag, str): return DecodeErr((DecodeError(${JSON.stringify(tagKey)}, ${JSON.stringify(`Expected ${tagKey} str`)}),))`,
    '    args_obj = _d_obj(raw_args, "args", errs)',
    '    if args_obj is None: return DecodeErr(tuple(errs))',
  );
  for (const item of entries) {
    const decodedLines: string[] = [];
    item.params.forEach((p, idx) => {
      const wk = resolveWireFieldName(p.name, meta.areaCodec);
      const rawExpr = `args_obj.get(${JSON.stringify(wk)}, _MISSING)`;
      const pathExpr = JSON.stringify(`args.${wk}`);
      const valueVar = `_av_${idx}`;
      const po = codecForType(p.type, meta);
      const unwrapped = unwrapType(p.type);
      if (unwrapped.kind === 'option' && !needsBoxedOption(unwrapped.elem)) {
        const fMode = resolveFieldOptionMode(p.name, wk, meta.areaCodec);
        const elementDec = compilePyDecodeValueExpr(
          '_rv',
          unwrapped.elem,
          '_rp',
          'errs',
          wireCtx,
          meta,
          codecForType(unwrapped.elem, meta, po),
        );
        decodedLines.push(
          `        ${valueVar} = _d_opt(${rawExpr}, ${pathExpr}, errs, ${JSON.stringify(fMode)}, lambda _rv, _rp: ${elementDec})`,
        );
        if (fMode === 'omit') {
          decodedLines.push(
            `        omit_none_${idx} = True`,
            `        if not (omit_none_${idx} and ${valueVar} is None):`,
            `            decoded_args[${JSON.stringify(wk)}] = ${valueVar}`,
          );
        } else {
          decodedLines.push(`        decoded_args[${JSON.stringify(wk)}] = ${valueVar}`);
        }
        return;
      }
      const decoded = compilePyDecodeValueExpr(rawExpr, p.type, pathExpr, 'errs', wireCtx, meta, po);
      decodedLines.push(`        ${valueVar} = ${decoded}`, `        decoded_args[${JSON.stringify(wk)}] = ${valueVar}`);
    });
    lines.push(
      `    if tag == ${JSON.stringify(item.name)}:`,
      '        decoded_args: dict[str, Any] = {}',
      ...decodedLines,
      `        val = ${clsName}(${tagKey}=${JSON.stringify(item.name)}, args=decoded_args)`,
      '        return DecodeOk(val) if len(errs) == 0 else DecodeErr(tuple(errs))',
    );
  }
  lines.push(`    return DecodeErr((DecodeError(${JSON.stringify(tagKey)}, f"Unknown ${tagKey}: {tag}"),))`, '');
}
