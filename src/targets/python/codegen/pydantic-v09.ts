import { codecForType, wireEnumMembers } from '../../../core/app-codec.ts';
import type { AreaEnv, ProgramEnv } from '../../../core/env.ts';
import { pyTypeKey } from './context.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import type { Expr } from '../../../core/ast.ts';
import type { CodecOptions } from '../../../core/config-codec.ts';
import { flipComparisonOp as flipOp, isSelfExpr, unwrapParen } from '../../../core/refinement-atoms.ts';
import type { PydanticEmitState } from './pydantic-types.ts';
import { compilePydanticResidualExpr, pyStr } from './pydantic-refinements.ts';

export interface DecimalWhereConstraints {
  ge?: string;
  gt?: string;
  le?: string;
  lt?: string;
  readonly residuals: Expr[];
}

function asNumericBoundLiteral(expr: Expr): string | null {
  const e = unwrapParen(expr);
  if (e.kind === 'decimal') return e.raw;
  if (e.kind === 'int') return String(e.value);
  if (e.kind === 'unary' && e.op === '-') {
    const inner = unwrapParen(e.operand);
    if (inner.kind === 'decimal') return inner.raw.startsWith('-') ? inner.raw.slice(1) : `-${inner.raw}`;
    if (inner.kind === 'int') return String(-inner.value);
  }
  return null;
}

/** Extracts linear `Decimal` comparison bounds (`ge`/`gt`/`le`/`lt`) from a `where` expression. */
export function extractDecimalWhereConstraints(whereExpr: Expr): DecimalWhereConstraints {
  const out: DecimalWhereConstraints = { residuals: [] };
  const walk = (expr: Expr): void => {
    const e = unwrapParen(expr);
    if (e.kind === 'binary' && e.op === 'and') {
      walk(e.left);
      walk(e.right);
      return;
    }
    if (e.kind === 'binary' && (e.op === '<' || e.op === '<=' || e.op === '>' || e.op === '>=' || e.op === '==')) {
      const lNum = asNumericBoundLiteral(e.left);
      const rNum = asNumericBoundLiteral(e.right);
      if (isSelfExpr(e.left) && rNum !== null) {
        if (e.op === '>=') out.ge = rNum;
        else if (e.op === '>') out.gt = rNum;
        else if (e.op === '<=') out.le = rNum;
        else if (e.op === '<') out.lt = rNum;
        else {
          out.ge = rNum;
          out.le = rNum;
        }
        return;
      }
      if (isSelfExpr(e.right) && lNum !== null) {
        const op = flipOp(e.op);
        if (op === '>=') out.ge = lNum;
        else if (op === '>') out.gt = lNum;
        else if (op === '<=') out.le = lNum;
        else if (op === '<') out.lt = lNum;
        else {
          out.ge = lNum;
          out.le = lNum;
        }
        return;
      }
    }
    out.residuals.push(e);
  };
  walk(whereExpr);
  return out;
}

/** Emits a Pydantic v2 `Decimal(P, S)` type annotation respecting `decimal: "string" | "number"` and optional `where` bounds. */
export function emitPydanticDecimalType(
  precision: number,
  scale: number,
  opts: CodecOptions,
  state: PydanticEmitState,
  bounds?: Omit<DecimalWhereConstraints, 'residuals'>,
): string {
  state.usedStdlibImports.add('decimal');
  state.usedTypingImports.add('Annotated');
  state.usedTypingImports.add('Any');
  state.usedPydanticImports.add('Field');
  state.usedPydanticImports.add('BeforeValidator');
  state.usedPydanticImports.add('PlainSerializer');
  state.usedHelpers.add('decimal_core');

  const fArgs: string[] = [`max_digits=${precision}`, `decimal_places=${scale}`];
  if (bounds?.ge !== undefined) fArgs.push(`ge=Decimal(${pyStr(bounds.ge)})`);
  if (bounds?.gt !== undefined) fArgs.push(`gt=Decimal(${pyStr(bounds.gt)})`);
  if (bounds?.le !== undefined) fArgs.push(`le=Decimal(${pyStr(bounds.le)})`);
  if (bounds?.lt !== undefined) fArgs.push(`lt=Decimal(${pyStr(bounds.lt)})`);

  if (opts.decimal === 'number') {
    state.usedHelpers.add('decimal_num');
    return `Annotated[Decimal, BeforeValidator(lambda _v: _parse_dec_num(_v, ${precision}, ${scale})), Field(${fArgs.join(', ')}), PlainSerializer(lambda _d: float(_d), return_type=float, when_used="json")]`;
  }
  state.usedHelpers.add('decimal_str');
  return `Annotated[Decimal, BeforeValidator(lambda _v: _parse_dec_str(_v, ${precision}, ${scale})), Field(${fArgs.join(', ')}), PlainSerializer(lambda _d: _fmt_dec_fixed(_d, ${scale}), return_type=str, when_used="json")]`;
}

/** Emits a Pydantic v2 `Interval<T>` annotation, using declaration-order rank validation for enums/subsets/lattices. */
export function emitPydanticIntervalType(
  elemPy: string,
  state: PydanticEmitState,
  elemType?: SemType,
  opts?: CodecOptions,
): string {
  state.usedPydanticImports.add('BaseModel');
  state.usedPydanticImports.add('ConfigDict');
  state.usedPydanticImports.add('model_validator');
  state.usedPydanticImports.add('PydanticCustomError');
  const eu = elemType !== undefined ? unwrapType(elemType) : undefined;
  if (eu !== undefined && eu.kind === 'duration' && opts?.temporal === 'iso_string') {
    state.usedTypingImports.add('Annotated');
    state.usedPydanticImports.add('AfterValidator');
    state.usedHelpers.add('iso_duration');
    state.usedHelpers.add('interval_duration_iso');
    return '_CanonIntervalDurationIso';
  }
  if (eu !== undefined && eu.kind === 'timestamp' && opts?.temporal === 'iso_string') {
    state.usedStdlibImports.add('datetime_utc');
    state.usedTypingImports.add('Annotated');
    state.usedPydanticImports.add('AfterValidator');
    state.usedHelpers.add('iso_datetime');
    state.usedHelpers.add('interval_timestamp_iso');
    return '_CanonIntervalTimestampIso';
  }
  if (eu !== undefined && (eu.kind === 'enum' || eu.kind === 'subset' || eu.kind === 'lattice')) {
    const wireMems = wireEnumMembers(eu, opts !== undefined ? codecForType(eu, state.meta, opts) : state.meta.areaCodec);
    const key = `interval_enum:${eu.area}::${eu.name}:${wireMems.join(',')}`;
    const clsName = `_CanonInterval_${(state.nameByKey.get(pyTypeKey(eu.area, eu.name)) ?? eu.name).replace(/[^A-Za-z0-9_]/g, '_')}`;
    const payload = JSON.stringify({ clsName, elemPy, wireMems });
    state.usedHelpers.add(`interval_enum:${key}|${payload}`);
    return clsName;
  }
  state.usedTypingImports.add('Generic');
  state.usedTypingImports.add('TypeVar');
  state.usedHelpers.add('interval_model');
  return `_CanonInterval[${elemPy}]`;
}

/** Emits a Pydantic v2 `Timestamp` annotation honoring `temporal: "iso_string" | "epoch_ms" | "temporal_api"`. */
export function emitPydanticTimestampType(opts: CodecOptions, state: PydanticEmitState): string {
  if (opts.temporal === 'temporal_api') {
    state.usedStdlibImports.add('datetime_utc');
    return 'datetime';
  }
  if (opts.temporal === 'epoch_ms') return 'int';
  if (opts.temporal === 'iso_string') {
    state.usedStdlibImports.add('datetime_utc');
    state.usedTypingImports.add('Annotated');
    state.usedPydanticImports.add('AfterValidator');
    state.usedHelpers.add('iso_datetime');
    return 'Annotated[str, AfterValidator(_check_iso_datetime)]';
  }
  return opts.wire === 'bytes' ? 'bytes' : opts.wire === 'string' ? 'str' : 'int';
}

/** Emits a Pydantic v2 `Duration` annotation honoring `temporal: "iso_string" | "epoch_ms" | "temporal_api"`. */
export function emitPydanticDurationType(opts: CodecOptions, state: PydanticEmitState): string {
  if (opts.temporal === 'temporal_api') {
    state.usedStdlibImports.add('datetime_utc');
    state.usedTypingImports.add('Annotated');
    state.usedTypingImports.add('Any');
    state.usedPydanticImports.add('BeforeValidator');
    state.usedPydanticImports.add('PlainSerializer');
    state.usedHelpers.add('iso_duration');
    state.usedHelpers.add('iso_duration_td');
    return 'Annotated[timedelta, BeforeValidator(_parse_iso_duration_td), PlainSerializer(_fmt_iso_duration_td, return_type=str, when_used="json")]';
  }
  if (opts.temporal === 'iso_string') {
    state.usedTypingImports.add('Annotated');
    state.usedPydanticImports.add('AfterValidator');
    state.usedHelpers.add('iso_duration');
    return 'Annotated[str, AfterValidator(_check_iso_duration)]';
  }
  return 'int';
}

/** Emits `@model_validator(mode="after")` for a record-level `where` invariant. */
export function emitPydanticRecordWhereValidator(
  lines: string[],
  modelName: string,
  whereExpr: Expr,
  origName: string,
  state: PydanticEmitState,
): void {
  const cond = compilePydanticResidualExpr(whereExpr, 'self', state.usedHelpers, state.globalEnumWireMap);
  if (cond === null) {
    lines.push(`    # NOTE: unsupported record where clause omitted for ${origName}`);
    return;
  }
  state.usedPydanticImports.add('model_validator');
  state.usedPydanticImports.add('PydanticCustomError');
  lines.push(
    '    @model_validator(mode="after")',
    `    def _check_record_where(self) -> ${modelName}:`,
    `        if not (${cond}):`,
    `            raise PydanticCustomError("record_where_failed", "Record invariant failed for ${origName}", {})`,
    '        return self',
  );
}

/** Compiles v0.9-specific residual AST expressions (`decimal`, `interval_*`) for Pydantic validators. */
export function compilePydanticV09ResidualCall(
  name: string,
  args: readonly string[],
  usedHelpers: Set<string>,
): string | null {
  if (name === 'interval_span' && args.length === 1) {
    usedHelpers.add('interval_helpers');
    return `_canon_interval_span(${args[0]})`;
  }
  if (name === 'interval_is_empty' && args.length === 1) return `((${args[0]}).start == (${args[0]}).end)`;
  if (name === 'interval_overlaps' && args.length === 2) {
    return `(((${args[0]}).start < (${args[0]}).end) and ((${args[1]}).start < (${args[1]}).end) and ((${args[0]}).start < (${args[1]}).end) and ((${args[1]}).start < (${args[0]}).end))`;
  }
  if (name === 'interval_contains_elem' && args.length === 2) {
    return `(((${args[0]}).start <= (${args[1]})) and ((${args[1]}) < (${args[0]}).end))`;
  }
  if (name === 'interval_contains' && args.length === 2) {
    return `(((${args[0]}).start <= (${args[1]}).start) and ((${args[1]}).end <= (${args[0]}).end))`;
  }
  if (name === 'interval_adjacent' && args.length === 2) {
    return `(((${args[0]}).end == (${args[1]}).start) or ((${args[1]}).end == (${args[0]}).start))`;
  }
  if (name === 'abs_decimal' && args.length === 1) {
    usedHelpers.add('decimal_core');
    return `abs(${args[0]})`;
  }
  return null;
}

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
  if (usedHelpers.has('iso_datetime')) {
    lines.push(
      'def _check_iso_datetime(v: str) -> str:',
      '    try: datetime.fromisoformat(v[:-1] + "+00:00" if v.endswith("Z") else v)',
      '    except Exception as _e: raise ValueError(f"Invalid ISO-8601 datetime: {v!r}") from _e',
      '    return v',
      '',
    );
  }
  if (usedHelpers.has('iso_duration')) {
    lines.push(
      'import re as _dur_re',
      '_CANON_ISO_DUR_RE = _dur_re.compile(r"^([+-])?P(?:(\\d+)D)?(?:T(?:(\\d+)H)?(?:(\\d+)M)?(?:(\\d+)(?:\\.(\\d+))?S)?)?$")',
      'def _parse_iso_duration_ms(v: str) -> int:',
      '    if not isinstance(v, str): raise ValueError(f"Expected ISO-8601 duration str, got {type(v).__name__}")',
      '    _m = _CANON_ISO_DUR_RE.fullmatch(v)',
      '    if _m is None: raise ValueError(f"Invalid ISO-8601 duration: {v!r}")',
      '    _s, _d, _h, _mn, _sec, _frac = _m.groups()',
      '    if _d is None and _h is None and _mn is None and _sec is None: raise ValueError(f"Invalid ISO-8601 duration: {v!r}")',
      '    if "T" in v and _h is None and _mn is None and _sec is None: raise ValueError(f"Invalid ISO-8601 duration: {v!r}")',
      '    _ms = int(_d or "0") * 86400000 + int(_h or "0") * 3600000 + int(_mn or "0") * 60000 + int(_sec or "0") * 1000',
      '    if _frac is not None:',
      '        if len(_frac) > 3 and any(_c != "0" for _c in _frac[3:]): raise ValueError(f"Invalid ISO-8601 duration: {v!r}")',
      '        _ms += int(_frac[:3].ljust(3, "0"))',
      '    return -_ms if _s == "-" else _ms',
      'def _check_iso_duration(v: str) -> str:',
      '    _parse_iso_duration_ms(v)',
      '    return v',
      'def _fmt_iso_duration_ms(ms: int) -> str:',
      '    _neg = ms < 0; _mag = -ms if _neg else ms; _sec, _rem = divmod(_mag, 1000)',
      '    _body = f"PT{_sec}S" if _rem == 0 else f"PT{_sec}.{f\'{_rem:03d}\'.rstrip(\'0\')}S"',
      '    return f"-{_body}" if _neg else _body',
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
      '        _ps = datetime.fromisoformat(self.start[:-1] + "+00:00" if self.start.endswith("Z") else self.start)',
      '        _pe = datetime.fromisoformat(self.end[:-1] + "+00:00" if self.end.endswith("Z") else self.end)',
      '        if _ps > _pe:',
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

export function isDecimalSemType(t: SemType): t is Extract<SemType, { kind: 'decimal' }> {
  return t.kind === 'decimal';
}

/** Maps record/union type keys and field names to their declared non-refined Python type alias names when present. */
export function collectNamedFieldAliasMap(
  area: AreaEnv,
  program: ProgramEnv,
  nameByKey: ReadonlyMap<string, string>,
): ReadonlyMap<string, ReadonlyMap<string, string>> {
  const out = new Map<string, Map<string, string>>();
  for (const a of [area, ...program.areaOrder]) {
    for (const d of a.spec.decls) {
      if (d.kind !== 'RecordDecl') continue;
      const rKey = pyTypeKey(a.areaName, d.name.name);
      const fm = new Map<string, string>();
      for (const f of d.fields) {
        if (f.type.kind === 'named' && !f.type.optional && f.type.typeArgs.length === 0) {
          const refArea = f.type.ref.area?.name ?? a.areaName;
          const refName = f.type.ref.name.name;
          const target = (program.areas.get(refArea) ?? a).types.get(refName);
          const pyAlias = nameByKey.get(pyTypeKey(refArea, refName));
          if (target?.isAlias && pyAlias !== undefined) fm.set(f.name.name, pyAlias);
        }
      }
      if (fm.size > 0) out.set(rKey, fm);
    }
  }
  return out;
}

/** Emits a Pydantic v2 declaration for a refined alias over a `Decimal(P, S)` base (direct or chained). */
export function emitPydanticDecimalAliasDecl(
  lines: string[],
  pyName: string,
  origName: string,
  base: SemType,
  whereExpr: Expr,
  opts: CodecOptions,
  state: PydanticEmitState,
  compileBase: (b: SemType) => string,
): void {
  const baseU = base.kind === 'refined_alias' ? (() => {
    let cur: SemType = base;
    while (cur.kind === 'refined_alias') cur = cur.base;
    return cur;
  })() : base;
  if (baseU.kind !== 'decimal') return;
  const decC = extractDecimalWhereConstraints(whereExpr);
  const isDirect = base.kind === 'decimal';
  if (isDirect && decC.residuals.length === 0) {
    lines.push(`type ${pyName} = ${emitPydanticDecimalType(baseU.precision, baseU.scale, opts, state, decC)}`, '');
    return;
  }
  const dBase = isDirect ? emitPydanticDecimalType(baseU.precision, baseU.scale, opts, state, decC) : compileBase(base);
  const metas: string[] = [];
  if (!isDirect) {
    const bArgs = [
      decC.ge !== undefined ? `ge=Decimal(${pyStr(decC.ge)})` : '',
      decC.gt !== undefined ? `gt=Decimal(${pyStr(decC.gt)})` : '',
      decC.le !== undefined ? `le=Decimal(${pyStr(decC.le)})` : '',
      decC.lt !== undefined ? `lt=Decimal(${pyStr(decC.lt)})` : '',
    ].filter(Boolean);
    if (bArgs.length > 0) {
      state.usedStdlibImports.add('decimal');
      state.usedPydanticImports.add('Field');
      metas.push(`Field(${bArgs.join(', ')})`);
    }
  }
  if (decC.residuals.length > 0) {
    const conds = decC.residuals
      .map(r => compilePydanticResidualExpr(r, 'v', state.usedHelpers, state.globalEnumWireMap))
      .filter((x): x is string => x !== null);
    if (conds.length > 0) {
      const fn = `_check_${pyName.replace(/^_+/, '')}`;
      lines.push(
        `def ${fn}(v: ${dBase}) -> ${dBase}:`,
        `    if not (${conds.join(' and ')}): raise ValueError(${pyStr(`Refinement failed for ${origName}`)})`,
        '    return v',
      );
      state.usedPydanticImports.add('AfterValidator');
      metas.push(`AfterValidator(${fn})`);
    }
  }
  if (metas.length > 0) {
    state.usedTypingImports.add('Annotated');
    lines.push(`type ${pyName} = Annotated[${dBase}, ${metas.join(', ')}]`, '');
  } else {
    lines.push(`type ${pyName} = ${dBase}`, '');
  }
}
