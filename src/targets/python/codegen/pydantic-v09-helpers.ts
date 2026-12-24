import { PY_SHARED_TEMPORAL_HELPER_SRC } from '../shared/temporal.ts';
import { pyStr } from './pydantic-refinements.ts';

/** Emits v0.9 private helpers referenced by generated Pydantic v2 schemas. */
export function emitPydanticV09HelpersBlock(lines: string[], usedHelpers: ReadonlySet<string>): void {
  if (usedHelpers.has('decimal_core')) {
    lines.push(
      '_CANON_DEC_CTX = _DecContext(prec=76)',
      '_CANON_DEC_RE = _re.compile(r"^-?[0-9]+(?:\\.[0-9]+)?$")',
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
  const needsSharedTemporal = usedHelpers.has('iso_datetime') || usedHelpers.has('iso_duration');
  if (needsSharedTemporal) {
    lines.push(...PY_SHARED_TEMPORAL_HELPER_SRC.trimEnd().split('\n'), '');
  }
  if (usedHelpers.has('iso_datetime')) {
    lines.push(
      'def _check_iso_datetime(v: str) -> str:',
      '    _canon_parse_iso_dt(v)',
      '    return v',
      '',
    );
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
  const emittedEnumIvs = new Set<string>();
  for (const h of usedHelpers) {
    if (!h.startsWith('interval_enum:')) continue;
    const sep = h.indexOf('|');
    if (sep < 0) continue;
    const key = h.slice(0, sep);
    if (emittedEnumIvs.has(key)) continue;
    emittedEnumIvs.add(key);
    const { clsName, elemPy, wireMems } = JSON.parse(h.slice(sep + 1)) as { clsName: string; elemPy: string; wireMems: string[] };
    const rankLit = `{${wireMems.map((m, i) => `${pyStr(m)}: ${i}`).join(', ')}}`;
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
  if (usedHelpers.has('interval_helpers')) {
    lines.push(
      'def _canon_interval_span(iv: Any) -> Any:',
      '    return iv.end - iv.start',
      '',
    );
  }
}
