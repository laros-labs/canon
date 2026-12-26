import { PY_SHARED_TEMPORAL_HELPER_SRC } from '../shared/temporal.ts';
import { pyStr } from './pydantic-refinements.ts';

/** Emits v0.9 private helpers referenced by generated Pydantic v2 schemas. */
export function emitPydanticV09HelpersBlock(lines: string[], usedHelpers: ReadonlySet<string>): void {
  if (usedHelpers.has('decimal_core')) {
    lines.push(
      '_CANON_DEC_CTX = _DecContext(prec=76)',
      '_CANON_DEC_RE = _re.compile(r"^-?(?:0|[1-9][0-9]*)(?:\\.[0-9]+)?$")',
      'def _norm_dec(v: Decimal) -> Decimal:',
      '    if v.is_zero():',
      '        exp = v.as_tuple().exponent',
      '        scale = -exp if isinstance(exp, int) and exp < 0 else 0',
      '        with _localcontext(_CANON_DEC_CTX): return Decimal(0).quantize(Decimal(1).scaleb(-scale))',
      '    return v',
      'def _fmt_dec_fixed(v: Decimal, scale: int) -> str:',
      '    with _localcontext(_CANON_DEC_CTX):',
      '        return f"{_norm_dec(v.quantize(Decimal(1).scaleb(-scale))):f}"',
      '',
    );
  }
  if (usedHelpers.has('decimal_str')) {
    lines.push(
      'def _parse_dec_str(v: Any, p: int, s: int) -> Decimal:',
      '    if isinstance(v, Decimal):',
      '        if not v.is_finite(): raise ValueError(f"Non-finite decimal: {v!r}")',
      '        exp = v.as_tuple().exponent',
      '        sc = -exp if isinstance(exp, int) and exp < 0 else 0',
      '        if sc != s: raise ValueError(f"Expected exact scale {s}, got {sc}")',
      '        with _localcontext(_CANON_DEC_CTX):',
      '            res = _norm_dec(v)',
      '            if abs(res) >= Decimal(10) ** (p - s): raise ValueError(f"Decimal exceeds precision {p}")',
      '            return res',
      '    if not isinstance(v, str): raise ValueError(f"Expected decimal string, got {type(v).__name__}")',
      '    if _CANON_DEC_RE.fullmatch(v) is None: raise ValueError(f"Invalid fixed-scale decimal literal: {v!r}")',
      '    frac = v.split(".", 1)[1] if "." in v else ""',
      '    if len(frac) != s: raise ValueError(f"Expected exact scale {s}, got {len(frac)}")',
      '    if int(v.lstrip("-").replace(".", "")) >= 10 ** p: raise ValueError(f"Decimal exceeds precision {p}")',
      '    with _localcontext(_CANON_DEC_CTX): return _norm_dec(Decimal(v))',
      '',
    );
  }
  if (usedHelpers.has('decimal_num')) {
    lines.push(
      'def _parse_dec_num(v: Any, p: int, s: int) -> Decimal:',
      '    if isinstance(v, bool) or not isinstance(v, (int, float, Decimal)): raise ValueError(f"Expected numeric decimal, got {type(v).__name__}")',
      '    with _localcontext(_CANON_DEC_CTX):',
      '        d = v if isinstance(v, Decimal) else Decimal(str(v))',
      '        if not d.is_finite(): raise ValueError(f"Non-finite decimal: {v!r}")',
      '        q = Decimal(1).scaleb(-s)',
      '        try: res = _norm_dec(d.quantize(q))',
      '        except _DecInvalidOp as _e: raise ValueError(f"Decimal cannot be represented at scale {s}: {v!r}") from _e',
      '        if res != d: raise ValueError(f"Decimal exceeds scale {s}")',
      '        if abs(res) >= Decimal(10) ** (p - s): raise ValueError(f"Decimal exceeds precision {p}")',
      '        return res',
      '',
    );
  }
  if (usedHelpers.has('interval_model')) {
    lines.push(
      '_CanonIvT = TypeVar("_CanonIvT")',
      'class _CanonInterval(BaseModel, Generic[_CanonIvT]):',
      '    model_config = ConfigDict(frozen=True, extra="forbid")',
      '    start: _CanonIvT',
      '    end: _CanonIvT',
      '    @model_validator(mode="after")',
      '    def _check_ordered(self) -> _CanonInterval[_CanonIvT]:',
      '        if self.start > self.end:  # type: ignore[operator]',
      '            raise PydanticCustomError("invalid_interval", "Interval start must be <= end", {})',
      '        return self',
      '',
    );
  }
  const needsSharedTemporal = usedHelpers.has('iso_datetime') || usedHelpers.has('iso_duration') || usedHelpers.has('unique_map_keys');
  if (needsSharedTemporal) {
    lines.push(...PY_SHARED_TEMPORAL_HELPER_SRC.trimEnd().split('\n'), '');
  }
  if (usedHelpers.has('iso_datetime')) {
    lines.push('def _check_iso_datetime(v: str) -> str:', '    _canon_parse_iso_dt(v)', '    return v', '');
  }
  if (usedHelpers.has('iso_duration')) {
    lines.push(
      '_parse_iso_duration_ms = _canon_parse_iso_duration_ms',
      '_fmt_iso_duration_ms = _canon_format_iso_duration_ms',
      'def _check_iso_duration(v: str) -> str:',
      '    _canon_parse_iso_duration_ms(v)',
      '    return v',
      '',
    );
  }
  if (usedHelpers.has('iso_duration_td')) {
    lines.push(
      'def _parse_iso_duration_td(v: Any) -> timedelta:',
      '    if isinstance(v, timedelta): return v',
      '    return timedelta(milliseconds=_parse_iso_duration_ms(v))',
      'def _fmt_iso_duration_td(v: timedelta) -> str:',
      '    return _fmt_iso_duration_ms((v.days * 86400 + v.seconds) * 1000 + v.microseconds // 1000)',
      '',
    );
  }
  if (usedHelpers.has('interval_duration_iso')) {
    lines.push(
      'class _CanonIntervalDurationIso(BaseModel):',
      '    model_config = ConfigDict(frozen=True, extra="forbid")',
      '    start: Annotated[str, AfterValidator(_check_iso_duration)]',
      '    end: Annotated[str, AfterValidator(_check_iso_duration)]',
      '    @model_validator(mode="after")',
      '    def _check_ordered(self) -> _CanonIntervalDurationIso:',
      '        if _parse_iso_duration_ms(self.start) > _parse_iso_duration_ms(self.end):',
      '            raise PydanticCustomError("invalid_interval", "Interval start must be <= end", {})',
      '        return self',
      '',
    );
  }
  if (usedHelpers.has('interval_timestamp_iso')) {
    lines.push(
      'class _CanonIntervalTimestampIso(BaseModel):',
      '    model_config = ConfigDict(frozen=True, extra="forbid")',
      '    start: Annotated[str, AfterValidator(_check_iso_datetime)]',
      '    end: Annotated[str, AfterValidator(_check_iso_datetime)]',
      '    @model_validator(mode="after")',
      '    def _check_ordered(self) -> _CanonIntervalTimestampIso:',
      '        if _canon_parse_iso_dt(self.start) > _canon_parse_iso_dt(self.end):',
      '            raise PydanticCustomError("invalid_interval", "Interval start must be <= end", {})',
      '        return self',
      '',
    );
  }
  if (usedHelpers.has('interval_timestamp_bytes')) {
    lines.push(
      'def _check_ts_bytes(v: bytes) -> bytes:',
      '    if not isinstance(v, (bytes, bytearray)): raise ValueError("Expected integer ASCII timestamp bytes")',
      '    _b = bytes(v)',
      '    _st = 1 if _b.startswith(b"-") else 0',
      '    if _st >= len(_b) or not all(48 <= _c <= 57 for _c in _b[_st:]): raise ValueError("Expected integer ASCII timestamp bytes")',
      '    return _b',
      'class _CanonIntervalTimestampBytes(BaseModel):',
      '    model_config = ConfigDict(frozen=True, extra="forbid")',
      '    start: Annotated[bytes, AfterValidator(_check_ts_bytes)]',
      '    end: Annotated[bytes, AfterValidator(_check_ts_bytes)]',
      '    @model_validator(mode="after")',
      '    def _check_ordered(self) -> _CanonIntervalTimestampBytes:',
      '        if int(self.start.decode("ascii")) > int(self.end.decode("ascii")):',
      '            raise PydanticCustomError("invalid_interval", "Interval start must be <= end", {})',
      '        return self',
      '',
    );
  }
  if (usedHelpers.has('interval_timestamp_str')) {
    lines.push(
      'def _check_ts_str(v: str) -> str:',
      '    if not isinstance(v, str): raise ValueError("Expected integer ASCII timestamp string")',
      '    _st = 1 if v.startswith("-") else 0',
      '    if _st >= len(v) or not all("0" <= _c <= "9" for _c in v[_st:]): raise ValueError("Expected integer ASCII timestamp string")',
      '    return v',
      'class _CanonIntervalTimestampStr(BaseModel):',
      '    model_config = ConfigDict(frozen=True, extra="forbid")',
      '    start: Annotated[str, AfterValidator(_check_ts_str)]',
      '    end: Annotated[str, AfterValidator(_check_ts_str)]',
      '    @model_validator(mode="after")',
      '    def _check_ordered(self) -> _CanonIntervalTimestampStr:',
      '        if int(self.start) > int(self.end):',
      '            raise PydanticCustomError("invalid_interval", "Interval start must be <= end", {})',
      '        return self',
      '',
    );
  }
  const emittedEnumIvs = new Set<string>();
  for (const h of usedHelpers) {
    if (!h.startsWith('interval_enum:')) continue;
    const sep = h.indexOf('|');
    if (sep < 0) continue;
    const key = h.slice(0, sep);
    if (emittedEnumIvs.has(key)) continue;
    emittedEnumIvs.add(key);
    const { clsName, elemPy, wireMems, isInt } = JSON.parse(h.slice(sep + 1)) as {
      clsName: string;
      elemPy: string;
      wireMems?: string[];
      isInt?: boolean;
    };
    if (isInt) {
      lines.push(
        `class ${clsName}(BaseModel):`,
        '    model_config = ConfigDict(frozen=True, extra="forbid")',
        `    start: ${elemPy}`,
        `    end: ${elemPy}`,
        '    @model_validator(mode="after")',
        `    def _check_ordered(self) -> ${clsName}:`,
        '        if int(self.start) > int(self.end):',
        '            raise PydanticCustomError("invalid_interval", "Interval start must be <= end", {})',
        '        return self',
        '',
      );
    } else {
      const rankLit = `{${(wireMems ?? []).map((m, i) => `${pyStr(m)}: ${i}`).join(', ')}}`;
      lines.push(
        `class ${clsName}(BaseModel):`,
        '    model_config = ConfigDict(frozen=True, extra="forbid")',
        `    start: ${elemPy}`,
        `    end: ${elemPy}`,
        '    @model_validator(mode="after")',
        `    def _check_ordered(self) -> ${clsName}:`,
        `        _rank = ${rankLit}`,
        '        if _rank[self.start] > _rank[self.end]:',
        '            raise PydanticCustomError("invalid_interval", "Interval start must be <= end", {})',
        '        return self',
        '',
      );
    }
  }
  if (usedHelpers.has('interval_helpers')) {
    lines.push('def _canon_interval_span(iv: Any) -> Any:', '    return iv.end - iv.start', '');
  }
  if (usedHelpers.has('unique_map_keys')) {
    lines.push(
      'def _canon_dec_key(d: Any) -> tuple[int, int, int]:',
      '    if d.is_zero(): return (0, 0, 0)',
      '    _t = d.as_tuple(); _digits = list(_t.digits)',
      '    _exp = _t.exponent if isinstance(_t.exponent, int) else 0',
      '    while _digits and _digits[-1] == 0: _digits.pop(); _exp += 1',
      '    _mag = 0',
      '    for _dg in _digits: _mag = _mag * 10 + _dg',
      '    return (1 if _t.sign else 0, _mag, _exp)',
      'def _canon_map_key(v: Any, mode: Any = "default") -> Any:',
      '    if v is None: return ("none",)',
      '    if isinstance(v, bool): return ("b", v)',
      '    if isinstance(v, int): return ("i", v)',
      '    _tn = type(v).__name__',
      '    if _tn == "Decimal": return ("d", _canon_dec_key(v))',
      '    if _tn == "datetime": return ("ts", _canon_to_epoch_ms(v))',
      '    if isinstance(v, str):',
      '        if mode == "decimal":',
      '            try: return ("d", _canon_dec_key(Decimal(v)))',
      '            except Exception: pass',
      '        if mode == "timestamp":',
      '            try: return ("ts", _canon_to_epoch_ms(_canon_parse_iso_dt(v)))',
      '            except Exception: pass',
      '        return ("s", v)',
      '    if isinstance(v, bytes): return ("bytes", v)',
      '    if isinstance(v, (set, frozenset)):',
      '        _fm = mode["list"] if isinstance(mode, dict) and "list" in mode else "default"',
      '        return ("fset", tuple(sorted(_canon_map_key(_el, _fm) for _el in v)))',
      '    if isinstance(v, (list, tuple)):',
      '        def _em(_i: int) -> Any:',
      '            if isinstance(mode, dict) and "tuple" in mode: return mode["tuple"][_i] if _i < len(mode["tuple"]) else "default"',
      '            if isinstance(mode, dict) and "list" in mode: return mode["list"]',
      '            return "default"',
      '        return ("seq", tuple(_canon_map_key(_el, _em(_i)) for _i, _el in enumerate(v)))',
      '    if hasattr(type(v), "model_fields"):',
      '        _rf = mode.get("fields", {}) if isinstance(mode, dict) else {}',
      '        _items = [(_fn, _canon_map_key(getattr(v, _fn), _rf.get(_fn, "default"))) for _fn in sorted(type(v).model_fields)]',
      '        _extra = getattr(v, "model_extra", None) or {}',
      '        if _extra: _items.extend((_ek, _canon_map_key(_ev, "default")) for _ek, _ev in sorted(_extra.items()))',
      '        return ("model", type(v).__name__, tuple(_items))',
      '    if isinstance(v, dict):',
      '        _rf = mode.get("fields", {}) if isinstance(mode, dict) else {}',
      '        return ("dict", tuple(sorted((_k, _canon_map_key(_val, _rf.get(_k, "default"))) for _k, _val in v.items())))',
      '    return ("other", repr(v))',
      'def _check_unique_map_keys(entries: list[tuple[Any, Any]], mode: Any = "default") -> list[tuple[Any, Any]]:',
      '    seen: dict[Any, int] = {}',
      '    for _i, (_k, _v) in enumerate(entries):',
      '        _sk = _canon_map_key(_k, mode)',
      '        if _sk in seen:',
      '            raise ValueError(f"Duplicate map key {_k!r} at entries [{seen[_sk]}] and [{_i}]")',
      '        seen[_sk] = _i',
      '    return entries',
      '',
    );
  }
}
