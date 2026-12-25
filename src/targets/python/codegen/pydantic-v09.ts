import { codecForType, wireEnumMembers } from '../../../core/app-codec.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import type { Expr } from '../../../core/ast.ts';
import type { CodecOptions } from '../../../core/config-codec.ts';
import { flipComparisonOp as flipOp, isSelfExpr, unwrapParen } from '../../../core/refinement-atoms.ts';
import type { PydanticEmitState } from './pydantic-types.ts';
import { pyTypeKey } from './context.ts';
import { compilePydanticResidualExpr, pyStr, type PydanticResidualContext } from './pydantic-refinements.ts';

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
export function emitPydanticIntervalType(elemPy: string, state: PydanticEmitState, elemType?: SemType, opts?: CodecOptions): string {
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
  if (eu !== undefined && eu.kind === 'timestamp' && opts?.temporal === undefined && opts?.wire === 'bytes') {
    state.usedTypingImports.add('Annotated');
    state.usedPydanticImports.add('AfterValidator');
    state.usedHelpers.add('interval_timestamp_bytes');
    return '_CanonIntervalTimestampBytes';
  }
  if (eu !== undefined && eu.kind === 'timestamp' && opts?.temporal === undefined && opts?.wire === 'string') {
    state.usedTypingImports.add('Annotated');
    state.usedPydanticImports.add('AfterValidator');
    state.usedHelpers.add('interval_timestamp_str');
    return '_CanonIntervalTimestampStr';
  }
  if (eu !== undefined && (eu.kind === 'enum' || eu.kind === 'subset' || eu.kind === 'lattice')) {
    if (eu.intValues !== undefined) {
      const intMems = eu.members.map(m => eu.intValues!.get(m)!);
      const key = `interval_enum_int:${eu.area}::${eu.name}:${intMems.join(',')}`;
      const clsName = `_CanonInterval_${(state.nameByKey.get(pyTypeKey(eu.area, eu.name)) ?? eu.name).replace(/[^A-Za-z0-9_]/g, '_')}`;
      const payload = JSON.stringify({ clsName, elemPy, isInt: true });
      state.usedHelpers.add(`interval_enum:${key}|${payload}`);
      return clsName;
    }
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
    state.usedTypingImports.add('Annotated');
    state.usedTypingImports.add('Any');
    state.usedPydanticImports.add('BeforeValidator');
    state.usedHelpers.add('iso_datetime');
    return 'Annotated[datetime, BeforeValidator(_canon_parse_iso_dt)]';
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
  residualCtx?: PydanticResidualContext,
): void {
  const cond = compilePydanticResidualExpr(whereExpr, 'self', state.usedHelpers, state.globalEnumWireMap, residualCtx);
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
export function compilePydanticV09ResidualCall(name: string, args: readonly string[], usedHelpers: Set<string>): string | null {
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

export { emitPydanticV09HelpersBlock } from './pydantic-v09-helpers.ts';

export function isDecimalSemType(t: SemType): t is Extract<SemType, { kind: 'decimal' }> {
  return t.kind === 'decimal';
}

export { collectNamedFieldAliasMap } from '../shared/named-aliases.ts';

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
  const baseU =
    base.kind === 'refined_alias'
      ? (() => {
          let cur: SemType = base;
          while (cur.kind === 'refined_alias') cur = cur.base;
          return cur;
        })()
      : base;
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
