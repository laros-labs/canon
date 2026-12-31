import type { Expr } from '../../../core/ast.ts';
import {
  asIntLiteral as asIntLit,
  extractSelfModK as selfModK,
  flipComparisonOp as flipOp,
  isLenOfSelf,
  isSelfExpr,
  unwrapParen,
} from '../../../core/refinement-atoms.ts';
import type { StringFormat } from '../../../core/types.ts';
import { pyFieldIdent } from './context.ts';
import { compilePydanticV09ResidualCall, emitPydanticV09HelpersBlock } from './pydantic-v09.ts';

/** Exact regex patterns aligned with `src/core/string-formats.ts`. */
export const STRING_FORMAT_PATTERNS: Readonly<Record<Exclude<StringFormat, 'iana_timezone' | 'https_url'>, string>> = {
  iso_date: '^\\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\\d|3[01])$',
  uuid: '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$',
  email: '^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}$',
  slug: '^[a-z0-9]+(?:-[a-z0-9]+)*$',
};

export interface PydanticFieldConstraints {
  ge?: number;
  gt?: number;
  le?: number;
  lt?: number;
  multiple_of?: number;
  min_length?: number;
  max_length?: number;
  pattern?: string;
  readonly residuals: Expr[];
}

export const pyStr = (val: string): string => JSON.stringify(val);
export const pyRawRegex = (p: string): string => (!p.includes('"') ? `r"${p}"` : !p.includes("'") ? `r'${p}'` : pyStr(p));

/** Converts a type name to `SCREAMING_SNAKE_CASE`. */
export function toScreamingSnake(name: string): string {
  return name
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase();
}

function callNameOf(e: Expr): { readonly name: string; readonly args: readonly Expr[] } | null {
  const u = unwrapParen(e);
  if (u.kind === 'builtin') return { name: u.name, args: u.args };
  if (u.kind === 'call') {
    const c = unwrapParen(u.callee);
    if (c.kind === 'ref' && c.name.segments.length === 1) return { name: c.name.segments[0]!.name, args: u.args };
  }
  return null;
}

function applyBound(t: { ge?: number; gt?: number; le?: number; lt?: number }, op: '<' | '<=' | '>' | '>=' | '==', k: number): void {
  if (op === '>=') {
    if (t.gt !== undefined && t.gt >= k) return;
    t.gt = undefined;
    t.ge = t.ge === undefined ? k : Math.max(t.ge, k);
  } else if (op === '>') {
    if (t.ge !== undefined && t.ge > k) return;
    t.ge = undefined;
    t.gt = t.gt === undefined ? k : Math.max(t.gt, k);
  } else if (op === '<=') {
    if (t.lt !== undefined && t.lt <= k) return;
    t.lt = undefined;
    t.le = t.le === undefined ? k : Math.min(t.le, k);
  } else if (op === '<') {
    if (t.le !== undefined && t.le < k) return;
    t.le = undefined;
    t.lt = t.lt === undefined ? k : Math.min(t.lt, k);
  } else {
    t.gt = undefined;
    t.lt = undefined;
    t.ge = t.ge === undefined ? k : Math.max(t.ge, k);
    t.le = t.le === undefined ? k : Math.min(t.le, k);
  }
}

/** Splits a `where` expression into structurally lowered Pydantic `Field(...)` constraints and residual AST predicates. */
export function extractPydanticWhereConstraints(whereExpr: Expr): PydanticFieldConstraints {
  const out: PydanticFieldConstraints = { residuals: [] };
  const walk = (expr: Expr): void => {
    const e = unwrapParen(expr);
    if (e.kind === 'binary' && e.op === 'and') {
      walk(e.left);
      walk(e.right);
      return;
    }
    if (e.kind === 'binary' && (e.op === '<' || e.op === '<=' || e.op === '>' || e.op === '>=' || e.op === '==')) {
      const lInt = asIntLit(e.left);
      const rInt = asIntLit(e.right);
      if (e.op === '==') {
        const modK = rInt === 0 ? selfModK(e.left) : lInt === 0 ? selfModK(e.right) : null;
        if (modK !== null) {
          if (out.multiple_of === undefined) out.multiple_of = modK;
          else if (out.multiple_of !== modK) out.residuals.push(e);
          return;
        }
      }
      if (isSelfExpr(e.left) && rInt !== null) return applyBound(out, e.op, rInt);
      if (isSelfExpr(e.right) && lInt !== null) return applyBound(out, flipOp(e.op), lInt);
      const lenOp =
        isLenOfSelf(e.left) && rInt !== null
          ? { op: e.op, k: rInt }
          : isLenOfSelf(e.right) && lInt !== null
            ? { op: flipOp(e.op), k: lInt }
            : null;
      if (lenOp !== null) {
        if (lenOp.op === '>=') out.min_length = Math.max(out.min_length ?? 0, Math.max(0, lenOp.k));
        else if (lenOp.op === '>') out.min_length = Math.max(out.min_length ?? 0, Math.max(0, lenOp.k + 1));
        else if (lenOp.op === '<=') out.max_length = Math.min(out.max_length ?? Number.MAX_SAFE_INTEGER, Math.max(0, lenOp.k));
        else if (lenOp.op === '<') out.max_length = Math.min(out.max_length ?? Number.MAX_SAFE_INTEGER, Math.max(0, lenOp.k - 1));
        else {
          out.min_length = Math.max(out.min_length ?? 0, Math.max(0, lenOp.k));
          out.max_length = Math.min(out.max_length ?? Number.MAX_SAFE_INTEGER, Math.max(0, lenOp.k));
        }
        return;
      }
    }
    out.residuals.push(e);
  };
  walk(whereExpr);
  return out;
}

/** Formats non-empty `Field(...)` keyword arguments from extracted constraints. */
export function formatFieldConstraintArgs(c: Omit<PydanticFieldConstraints, 'residuals'>): string[] {
  const args: string[] = [];
  if (c.ge !== undefined && Number.isFinite(c.ge)) args.push(`ge=${c.ge}`);
  if (c.gt !== undefined && Number.isFinite(c.gt)) args.push(`gt=${c.gt}`);
  if (c.le !== undefined && Number.isFinite(c.le)) args.push(`le=${c.le}`);
  if (c.lt !== undefined && Number.isFinite(c.lt)) args.push(`lt=${c.lt}`);
  if (c.multiple_of !== undefined && Number.isFinite(c.multiple_of)) args.push(`multiple_of=${c.multiple_of}`);
  if (c.min_length !== undefined && Number.isFinite(c.min_length)) args.push(`min_length=${c.min_length}`);
  if (c.max_length !== undefined && Number.isFinite(c.max_length)) args.push(`max_length=${c.max_length}`);
  if (c.pattern !== undefined) args.push(`pattern=${pyRawRegex(c.pattern)}`);
  return args;
}

export interface PydanticResidualContext {
  readonly selfFieldAttrMap?: ReadonlyMap<string, string>;
  readonly selfRestFieldName?: string;
  readonly selfDictFields?: ReadonlyMap<string, string>;
}

/** Compiles a residual `where` AST expression to native Python 3.12+ code, or `null` if unsupported. */
export function compilePydanticResidualExpr(
  expr: Expr,
  selfName: string,
  usedHelpers: Set<string>,
  enumWireMap?: ReadonlyMap<string, string | number>,
  ctx?: PydanticResidualContext,
): string | null {
  const e = unwrapParen(expr);
  switch (e.kind) {
    case 'self':
      return selfName;
    case 'unit':
    case 'none':
      return 'None';
    case 'bool':
      return e.value ? 'True' : 'False';
    case 'int':
      return String(e.value);
    case 'decimal':
      usedHelpers.add('decimal_core');
      return `Decimal(${pyStr(e.raw)})`;
    case 'string':
      return pyStr(e.value);
    case 'ref': {
      const leaf = e.name.segments[e.name.segments.length - 1]?.name ?? '';
      const mapped = enumWireMap?.get(leaf);
      return mapped !== undefined ? (typeof mapped === 'number' ? String(mapped) : pyStr(mapped)) : pyFieldIdent(leaf);
    }
    case 'unary': {
      const opd = compilePydanticResidualExpr(e.operand, selfName, usedHelpers, enumWireMap, ctx);
      return opd === null ? null : e.op === '-' ? `(-(${opd}))` : `(not (${opd}))`;
    }
    case 'binary': {
      const l = compilePydanticResidualExpr(e.left, selfName, usedHelpers, enumWireMap, ctx);
      const r = compilePydanticResidualExpr(e.right, selfName, usedHelpers, enumWireMap, ctx);
      if (l === null || r === null) return null;
      if (e.op === 'and' || e.op === 'or') return `((${l}) ${e.op} (${r}))`;
      if (e.op === 'implies') return `((not (${l})) or (${r}))`;
      if (e.op === 'div') {
        usedHelpers.add('canon_div');
        return `_canon_div(${l}, ${r})`;
      }
      if (e.op === 'mod') {
        usedHelpers.add('canon_mod');
        return `_canon_mod(${l}, ${r})`;
      }
      if (e.op === 'in' || e.op === 'not in') return `((${l}) ${e.op} (${r}))`;
      return `((${l}) ${e.op} (${r}))`;
    }
    case 'field': {
      const targetExpr = unwrapParen(e.target);
      if (isSelfExpr(targetExpr)) {
        const fname = e.field.name;
        if (ctx?.selfRestFieldName !== undefined && fname === ctx.selfRestFieldName) {
          return `(getattr(${selfName}, '__pydantic_extra__', None) or {})`;
        }
        if (ctx?.selfDictFields !== undefined) {
          const wireKey = ctx.selfDictFields.get(fname) ?? fname;
          return `${selfName}[${pyStr(wireKey)}]`;
        }
        const attr = ctx?.selfFieldAttrMap?.get(fname) ?? pyFieldIdent(fname);
        return `${selfName}.${attr}`;
      }
      const target = compilePydanticResidualExpr(e.target, selfName, usedHelpers, enumWireMap, ctx);
      return target !== null ? `${target}.${pyFieldIdent(e.field.name)}` : null;
    }
    case 'if': {
      const c = compilePydanticResidualExpr(e.cond, selfName, usedHelpers, enumWireMap, ctx);
      const t = compilePydanticResidualExpr(e.thenExpr, selfName, usedHelpers, enumWireMap, ctx);
      const el = compilePydanticResidualExpr(e.elseExpr, selfName, usedHelpers, enumWireMap, ctx);
      return c !== null && t !== null && el !== null ? `((${t}) if (${c}) else (${el}))` : null;
    }
    case 'call':
    case 'builtin': {
      const c = callNameOf(e);
      if (c === null) return null;
      const args: string[] = [];
      for (const a of c.args) {
        const ca = compilePydanticResidualExpr(a, selfName, usedHelpers, enumWireMap, ctx);
        if (ca === null) return null;
        args.push(ca);
      }
      if ((c.name === 'len' || c.name === 'size' || c.name === 'count') && args.length === 1) return `len(${args[0]})`;
      if (c.name === 'is_empty' && args.length === 1) return `(len(${args[0]}) == 0)`;
      if (c.name === 'contains' && args.length === 2) return `(${args[1]} in ${args[0]})`;
      if (c.name === 'starts_with' && args.length === 2) return `(${args[0]}).startswith(${args[1]})`;
      if (c.name === 'ends_with' && args.length === 2) return `(${args[0]}).endswith(${args[1]})`;
      if (c.name === 'trim' && args.length === 1) return `(${args[0]}).strip()`;
      if (c.name === 'int_to_str' && args.length === 1) return `str(${args[0]})`;
      if (c.name === 'concat_str' && args.length === 2) return `((${args[0]}) + (${args[1]}))`;
      if (c.name === 'join_str' && args.length === 2) return `(${args[1]}).join(${args[0]})`;
      if (c.name === 'slice_str' && args.length === 3)
        return `(lambda _s, _st, _en: (lambda _lo: _s[_lo:max(_lo, min(_en, len(_s)))])(max(0, min(_st, len(_s)))))(${args[0]}, ${args[1]}, ${args[2]})`;
      if (c.name === 'index_of_str' && (args.length === 2 || args.length === 3))
        return `(lambda _s, _sub, _f=0: (lambda _st: None if _st > len(_s) else (_st if _sub == "" else (lambda _i: None if _i < 0 else _i)(_s.find(_sub, _st))))(max(0, _f)))(${args.join(', ')})`;
      if ((c.name === 'min' || c.name === 'max') && args.length === 2) return `${c.name}(${args[0]}, ${args[1]})`;
      if (c.name === 'lower_ascii' && args.length === 1)
        return `"".join(chr(ord(_c) + 32) if 65 <= ord(_c) <= 90 else _c for _c in (${args[0]}))`;
      if (c.name === 'upper_ascii' && args.length === 1)
        return `"".join(chr(ord(_c) - 32) if 97 <= ord(_c) <= 122 else _c for _c in (${args[0]}))`;
      return compilePydanticV09ResidualCall(c.name, args, usedHelpers);
    }
    case 'list_lit':
    case 'set_lit':
    case 'tuple_lit': {
      const items: string[] = [];
      for (const el of e.elements) {
        const c = compilePydanticResidualExpr(el, selfName, usedHelpers, enumWireMap, ctx);
        if (c === null) return null;
        items.push(c);
      }
      if (e.kind === 'list_lit') return `[${items.join(', ')}]`;
      if (e.kind === 'set_lit') return `frozenset({${items.join(', ')}})`;
      return items.length === 1 ? `(${items[0]},)` : `(${items.join(', ')})`;
    }
    default:
      return null;
  }
}

/** Emits only the private runtime helpers referenced by generated Pydantic v2 schemas. */
export function emitPydanticHelpersBlock(lines: string[], usedHelpers: ReadonlySet<string>): void {
  if (usedHelpers.has('canon_div')) {
    lines.push(
      'def _canon_div(a: int, b: int) -> int:',
      '    if b == 0: raise ZeroDivisionError("Integer division by zero")',
      '    q = abs(a) // abs(b)',
      '    return -q if (a < 0) ^ (b < 0) else q',
      '',
    );
  }
  if (usedHelpers.has('canon_mod')) {
    lines.push(
      'def _canon_mod(a: int, b: int) -> int:',
      '    if b == 0: raise ZeroDivisionError("Integer modulo by zero")',
      '    q = abs(a) // abs(b)',
      '    return a - (-q if (a < 0) ^ (b < 0) else q) * b',
      '',
    );
  }
  if (usedHelpers.has('unique_items')) {
    lines.push(
      'def _check_unique_items(v: Any) -> Any:',
      '    if isinstance(v, (list, tuple)):',
      '        seen: list[Any] = []',
      '        for _item in v:',
      '            if any(type(_s) is type(_item) and _s == _item for _s in seen): raise ValueError("Set contains duplicate items")',
      '            seen.append(_item)',
      '        return frozenset(v)',
      '    return v',
      '',
    );
  }
  if (usedHelpers.has('unique_list_items')) {
    lines.push(
      'def _check_unique_list_items(v: Any) -> Any:',
      '    if isinstance(v, (list, tuple)):',
      '        seen: list[Any] = []',
      '        for _item in v:',
      '            if any(type(_s) is type(_item) and _s == _item for _s in seen): raise ValueError("Set contains duplicate items")',
      '            seen.append(_item)',
      '        return list(v)',
      '    return v',
      '',
    );
  }
  if (usedHelpers.has('list_to_tuple')) {
    lines.push('def _coerce_list_to_tuple(v: Any) -> Any: return tuple(v) if isinstance(v, list) else v', '');
  }
  if (usedHelpers.has('uuid_str')) {
    lines.push('def _coerce_uuid_str(v: Any) -> Any: return UUID(v) if isinstance(v, str) else v', '');
  }
  if (usedHelpers.has('boxed_option')) {
    lines.push(
      '_CanonBoxT = TypeVar("_CanonBoxT")',
      'class _CanonBoxNone(BaseModel):',
      '    model_config = ConfigDict(frozen=True, extra="forbid")',
      '    tag: Literal["none"]',
      'class _CanonBoxSome(BaseModel, Generic[_CanonBoxT]):',
      '    model_config = ConfigDict(frozen=True, extra="forbid")',
      '    tag: Literal["some"]',
      '    value: _CanonBoxT',
      '',
    );
  }
  if (usedHelpers.has('canon_result')) {
    lines.push(
      '_CanonOkT = TypeVar("_CanonOkT")',
      '_CanonErrT = TypeVar("_CanonErrT")',
      'class _CanonResultOk(BaseModel, Generic[_CanonOkT]):',
      '    model_config = ConfigDict(frozen=True, extra="forbid")',
      '    ok: Literal[True]',
      '    value: _CanonOkT',
      'class _CanonResultErr(BaseModel, Generic[_CanonErrT]):',
      '    model_config = ConfigDict(frozen=True, extra="forbid")',
      '    ok: Literal[False]',
      '    value: _CanonErrT',
      '',
    );
  }
  if (usedHelpers.has('iana_timezone')) {
    lines.push(
      'def _check_iana_timezone(v: str) -> str:',
      '    try: _ZoneInfo(v)',
      '    except Exception as _e: raise ValueError(f"Invalid IANA timezone: {v!r}") from _e',
      '    return v',
      '',
    );
  }
  if (usedHelpers.has('iso_date')) {
    lines.push(
      'def _check_iso_date(v: str) -> str:',
      '    try: _date.fromisoformat(v)',
      '    except Exception as _e: raise ValueError(f"Invalid ISO date: {v!r}") from _e',
      '    return v',
      '',
    );
  }
  if (usedHelpers.has('https_url')) {
    lines.push(
      'def _check_https_url(v: str) -> str:',
      '    import re as _re',
      '    if not v.startswith("https://") or _re.search(r"[\\s\\x00-\\x1f\\x7f]", v) is not None:',
      '        raise ValueError("Invalid HTTPS URL")',
      '    _rest = v[8:]',
      '    _sep = _re.search(r"[/?#]", _rest)',
      '    _auth = _rest if _sep is None else _rest[:_sep.start()]',
      '    if not _auth or "@" in _auth:',
      '        raise ValueError("Invalid HTTPS URL")',
      '    _is_ipv4 = lambda _h: len(_h.split(".")) == 4 and all(_re.fullmatch(r"(?:0|[1-9][0-9]{0,2})", _o) is not None and int(_o) <= 255 for _o in _h.split("."))',
      '    _port = None',
      '    if _auth.startswith("["):',
      '        _close = _auth.find("]")',
      '        if _close <= 1: raise ValueError("Invalid HTTPS URL")',
      '        _inner = _auth[1:_close]',
      '        _halves = _inner.split("::")',
      '        if len(_halves) > 2: raise ValueError("Invalid HTTPS URL")',
      '        _comp = len(_halves) == 2',
      '        _left = [] if _halves[0] == "" else _halves[0].split(":")',
      '        _right = [] if (not _comp or _halves[1] == "") else _halves[1].split(":")',
      '        _all = _left + _right',
      '        _groups = 0',
      '        for _idx, _g in enumerate(_all):',
      '            if "." in _g:',
      '                if _idx != len(_all) - 1 or not _is_ipv4(_g): raise ValueError("Invalid HTTPS URL")',
      '                _groups += 2',
      '            else:',
      '                if _re.fullmatch(r"[0-9A-Fa-f]{1,4}", _g) is None: raise ValueError("Invalid HTTPS URL")',
      '                _groups += 1',
      '        if (_groups > 7) if _comp else (_groups != 8): raise ValueError("Invalid HTTPS URL")',
      '        _tail = _auth[_close + 1:]',
      '        if _tail:',
      '            if not _tail.startswith(":"): raise ValueError("Invalid HTTPS URL")',
      '            _port = _tail[1:]',
      '    else:',
      '        if _auth.count(":") > 1: raise ValueError("Invalid HTTPS URL")',
      '        _host, _sep_c, _p = _auth.partition(":")',
      '        if _sep_c: _port = _p',
      '        if not _host: raise ValueError("Invalid HTTPS URL")',
      '        _labels = _host.split(".")',
      '        if not all(_re.fullmatch(r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?", _lbl) for _lbl in _labels):',
      '            raise ValueError("Invalid HTTPS URL")',
      '        if all(_lbl.isdigit() for _lbl in _labels) and not _is_ipv4(_host):',
      '            raise ValueError("Invalid HTTPS URL")',
      '    if _port is not None:',
      '        if _re.fullmatch(r"[1-9][0-9]{0,4}", _port) is None or not (1 <= int(_port) <= 65535):',
      '            raise ValueError("Invalid HTTPS URL")',
      '    return v',
      '',
    );
  }
  if (usedHelpers.has('depth_check')) {
    lines.push(
      'def _measure_depth(v: Any, target_cls: type[Any] | tuple[type[Any], ...]) -> int:',
      '    if isinstance(v, target_cls): return 1 + max((_measure_depth(getattr(v, _fn), target_cls) for _fn in type(v).model_fields), default=0)',
      '    if isinstance(v, BaseModel): return max((_measure_depth(getattr(v, _fn), target_cls) for _fn in type(v).model_fields), default=0)',
      '    if isinstance(v, (list, tuple, set, frozenset)): return max((_measure_depth(_el, target_cls) for _el in v), default=0)',
      '    if isinstance(v, dict): return max((_measure_depth(_val, target_cls) for _val in v.values()), default=0)',
      '    return 0',
      '',
    );
  }
  emitPydanticV09HelpersBlock(lines, usedHelpers);
}
