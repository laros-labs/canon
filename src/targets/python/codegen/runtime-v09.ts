/**
 * Stdlib-only Python 3.12+ runtime helpers for Canon 0.9:
 * exact fixed-scale Decimal (prec=76), CanonInterval + Allen helpers,
 * all 15 list_* combinators, _DescKey stable sorting, canonical to_list,
 * and temporal UTC codecs.
 */

import { PY_SHARED_TEMPORAL_HELPER_SRC } from '../shared/temporal.ts';

export const PY_RUNTIME_V09_IMPORTS = `import base64 as _base64
from datetime import datetime as _dt, timedelta as _td, timezone as _tz
from decimal import (
    Context as _DecContext,
    Decimal as _Decimal,
    InvalidOperation as _DecInvalidOp,
    ROUND_CEILING,
    ROUND_DOWN,
    ROUND_FLOOR,
    ROUND_HALF_DOWN,
    ROUND_HALF_EVEN,
    ROUND_HALF_UP,
    localcontext as _localcontext,
)
`;

export const PY_RUNTIME_V09_CODE = `
_CANON_DEC_CTX = _DecContext(prec=80)
_CANON_DEC_RE = re.compile(r'^-?[0-9]+(?:\\.[0-9]+)?$')
_CANON_ROUND_MODES: dict[str, str] = {
    'half_even': ROUND_HALF_EVEN,
    'half_up': ROUND_HALF_UP,
    'half_down': ROUND_HALF_DOWN,
    'floor': ROUND_FLOOR,
    'ceil': ROUND_CEILING,
    'trunc': ROUND_DOWN,
}

def _canon_norm_dec(v: _Decimal) -> _Decimal:
    if v.is_zero():
        exp = v.as_tuple().exponent
        scale = -exp if isinstance(exp, int) and exp < 0 else 0
        with _localcontext(_CANON_DEC_CTX):
            return _Decimal(0).quantize(_Decimal(1).scaleb(-scale))
    return v

def _canon_dec_scale(v: _Decimal) -> int:
    exp = v.as_tuple().exponent
    return -exp if isinstance(exp, int) and exp < 0 else 0

def _canon_neg_decimal(a: _Decimal) -> _Decimal:
    with _localcontext(_CANON_DEC_CTX):
        return _canon_norm_dec(-a)

def _canon_abs_decimal(a: _Decimal) -> _Decimal:
    with _localcontext(_CANON_DEC_CTX):
        return _canon_norm_dec(abs(a))

_CANON_DEC_MAX_MANT = 10 ** 38

def _canon_check_dec_overflow(v: _Decimal) -> _Decimal:
    if not v.is_finite():
        raise ValueError(f'Decimal {v} is not finite.')
    if v.is_zero():
        return v
    mant, _ = _canon_dec_to_int_exp(v)
    if abs(mant) >= _CANON_DEC_MAX_MANT:
        raise ValueError(f'Decimal {_canon_format_decimal(v)} exceeds precision 38.')
    return v

def _canon_add_decimal(a: _Decimal, b: _Decimal) -> _Decimal:
    with _localcontext(_CANON_DEC_CTX):
        return _canon_check_dec_overflow(_canon_norm_dec(a + b))

def _canon_sub_decimal(a: _Decimal, b: _Decimal) -> _Decimal:
    with _localcontext(_CANON_DEC_CTX):
        return _canon_check_dec_overflow(_canon_norm_dec(a - b))

def _canon_mul_decimal(a: _Decimal, b: _Decimal) -> _Decimal:
    with _localcontext(_CANON_DEC_CTX):
        return _canon_check_dec_overflow(_canon_norm_dec(a * b))

def _canon_decimal_from_int(n: int, scale: int, max_precision: int = 38) -> _Decimal:
    if isinstance(scale, bool) or not isinstance(scale, int) or scale < 0 or scale > 38:
        raise ValueError(f'Invalid decimal scale {scale}; expected 0..38.')
    if isinstance(max_precision, bool) or not isinstance(max_precision, int) or max_precision < 1 or max_precision > 38:
        raise ValueError(f'Invalid decimal max_precision {max_precision}; expected 1..38.')
    if scale > max_precision or abs(int(n)) * (10 ** scale) >= (10 ** max_precision):
        raise ValueError(f'Decimal from_int overflow: result exceeds precision {max_precision} at scale {scale}.')
    with _localcontext(_CANON_DEC_CTX):
        return _canon_norm_dec(_Decimal(int(n)).quantize(_Decimal(1).scaleb(-scale)))
def _canon_dec_from_mantissa(m: int, scale: int) -> _Decimal:
    with _localcontext(_CANON_DEC_CTX):
        return _canon_norm_dec(_Decimal(int(m)).scaleb(-scale))
def _canon_round_decimal(val: _Decimal, scale: int, mode: str) -> _Decimal:
    if isinstance(scale, bool) or not isinstance(scale, int) or scale < 0 or scale > 38:
        raise ValueError(f'Invalid decimal scale {scale}; expected 0..38.')
    if mode not in _CANON_ROUND_MODES:
        raise ValueError(f'Invalid rounding mode: {mode!r}')
    with _localcontext(_CANON_DEC_CTX):
        return _canon_check_dec_overflow(_canon_norm_dec(val.quantize(_Decimal(1).scaleb(-scale), rounding=_CANON_ROUND_MODES[mode])))

def _canon_round_ratio(num: int, den: int, mode: str) -> int:
    if den == 0:
        raise ZeroDivisionError('Decimal division by zero.')
    if num == 0:
        return 0
    neg = (num < 0) != (den < 0)
    abs_num, abs_den = abs(num), abs(den)
    q, r = divmod(abs_num, abs_den)
    if r == 0:
        return -q if neg else q
    if mode == 'trunc':
        inc = False
    elif mode == 'floor':
        inc = neg
    elif mode == 'ceil':
        inc = not neg
    elif mode == 'half_up':
        inc = 2 * r >= abs_den
    elif mode == 'half_down':
        inc = 2 * r > abs_den
    elif mode == 'half_even':
        inc = 2 * r > abs_den or (2 * r == abs_den and (q & 1) == 1)
    else:
        raise ValueError(f'Invalid rounding mode: {mode!r}')
    mag = q + 1 if inc else q
    return -mag if neg else mag

def _canon_dec_to_int_exp(v: _Decimal) -> tuple[int, int]:
    t = v.as_tuple()
    exp = t.exponent if isinstance(t.exponent, int) else 0
    digits = 0
    for d in t.digits:
        digits = digits * 10 + d
    if t.sign:
        digits = -digits
    return (digits, exp)

def _canon_div_decimal(num: _Decimal, den: _Decimal, scale: int, mode: str) -> _Decimal:
    if isinstance(scale, bool) or not isinstance(scale, int) or scale < 0 or scale > 38:
        raise ValueError(f'Invalid decimal scale {scale}; expected 0..38.')
    if mode not in _CANON_ROUND_MODES:
        raise ValueError(f'Invalid rounding mode: {mode!r}')
    if den.is_zero():
        raise ZeroDivisionError('Decimal division by zero.')
    n_int, n_exp = _canon_dec_to_int_exp(num)
    d_int, d_exp = _canon_dec_to_int_exp(den)
    shift = scale + (-d_exp) - (-n_exp)
    if shift >= 0:
        scaled_num, scaled_den = n_int * (10 ** shift), d_int
    else:
        scaled_num, scaled_den = n_int, d_int * (10 ** (-shift))
    q_int = _canon_round_ratio(scaled_num, scaled_den, mode)
    if abs(q_int) >= _CANON_DEC_MAX_MANT:
        raise ValueError(f'Decimal division overflow: result exceeds precision 38 at scale {scale}.')
    with _localcontext(_CANON_DEC_CTX):
        return _canon_norm_dec(_Decimal(q_int).scaleb(-scale))

def _canon_fit_decimal(val: _Decimal, p: int, s: int) -> CanonResult[_Decimal, str]:
    if not (1 <= p <= 38 and 0 <= s <= p):
        return err(f'Invalid Decimal({p}, {s}): precision 1..38, scale 0..precision.')
    if not val.is_finite():
        return err(f'Decimal {val} is not finite.')
    with _localcontext(_CANON_DEC_CTX):
        q = _Decimal(1).scaleb(-s)
        try:
            res = _canon_norm_dec(val.quantize(q))
        except _DecInvalidOp:
            return err(f'Decimal {_canon_format_decimal(val)} cannot be represented at scale {s}.')
        if res != val:
            return err(f'Decimal {_canon_format_decimal(val)} loses non-zero digits at scale {s}.')
        if abs(res) >= _Decimal(10) ** (p - s):
            return err(f'Decimal {_canon_format_decimal(res)} exceeds precision {p}.')
        return ok(res)

def _canon_sum_decimal(xs: Any, scale: int) -> _Decimal:
    if isinstance(scale, bool) or not isinstance(scale, int) or scale < 0 or scale > 38:
        raise ValueError(f'Invalid decimal scale {scale}; expected 0..38.')
    with _localcontext(_CANON_DEC_CTX):
        q = _Decimal(1).scaleb(-scale)
        total = _Decimal(0).quantize(q)
        for el in xs:
            aligned = _canon_norm_dec(el.quantize(q))
            if aligned != el:
                raise ValueError(f'Cannot align {_canon_format_decimal(el)} to scale {scale}.')
            total = _canon_norm_dec(total + aligned)
        return _canon_check_dec_overflow(_canon_norm_dec(total))

def _canon_format_decimal(val: _Decimal, scale: int | None = None) -> str:
    with _localcontext(_CANON_DEC_CTX):
        v = _canon_norm_dec(val if scale is None else val.quantize(_Decimal(1).scaleb(-scale)))
        return f'{v:f}'

def _canon_parse_decimal_fixed(raw: Any, p: int, s: int) -> _Decimal:
    if not isinstance(raw, str):
        raise ValueError(f'Expected decimal string, got {type(raw).__name__}.')
    if _CANON_DEC_RE.fullmatch(raw) is None:
        raise ValueError(f'Invalid fixed-scale decimal literal: {raw!r}.')
    frac = raw.split('.', 1)[1] if '.' in raw else ''
    if len(frac) != s:
        raise ValueError(f'Expected exact scale {s}, got {len(frac)} in {raw!r}.')
    digits = raw.lstrip('-').replace('.', '')
    if int(digits) >= 10 ** p:
        raise ValueError(f'Decimal {raw!r} exceeds precision {p}.')
    with _localcontext(_CANON_DEC_CTX):
        return _canon_norm_dec(_Decimal(raw))

def _canon_parse_decimal_number(raw: Any, p: int, s: int) -> _Decimal:
    if isinstance(raw, bool) or not isinstance(raw, (int, float, _Decimal)):
        raise ValueError(f'Expected numeric decimal, got {type(raw).__name__}.')
    with _localcontext(_CANON_DEC_CTX):
        if isinstance(raw, _Decimal):
            d = raw
        else:
            d = _Decimal(str(raw))
        if not d.is_finite():
            raise ValueError(f'Decimal {raw!r} must be finite.')
        q = _Decimal(1).scaleb(-s)
        try:
            res = _canon_norm_dec(d.quantize(q))
        except _DecInvalidOp as _e:
            raise ValueError(f'Decimal {raw!r} cannot be represented at scale {s}.') from _e
        if res != d:
            raise ValueError(f'Decimal {raw!r} exceeds scale {s}.')
        if abs(res) >= _Decimal(10) ** (p - s):
            raise ValueError(f'Decimal {raw!r} exceeds precision {p}.')
        return res

@dataclass(frozen=True, slots=True)
class CanonInterval(Generic[_T]):
    start: _T
    end: _T
    def __post_init__(self) -> None:
        if canon_compare(self.start, self.end) > 0:
            raise ValueError('Invalid interval: start must be less than or equal to end.')

def interval_of(start: _T, end: _T, cmp: Callable[[Any, Any], int] = canon_compare) -> CanonInterval[_T]:
    if cmp(start, end) > 0:
        raise ValueError('Invalid interval: start must be less than or equal to end.')
    inst = object.__new__(CanonInterval)
    object.__setattr__(inst, 'start', start)
    object.__setattr__(inst, 'end', end)
    return inst

def interval_is_empty(i: CanonInterval[Any], cmp: Callable[[Any, Any], int] = canon_compare) -> bool:
    return cmp(i.start, i.end) == 0

def interval_overlaps(a: CanonInterval[Any], b: CanonInterval[Any], cmp: Callable[[Any, Any], int] = canon_compare) -> bool:
    if interval_is_empty(a, cmp) or interval_is_empty(b, cmp):
        return False
    return cmp(a.start, b.end) < 0 and cmp(b.start, a.end) < 0

def interval_contains_elem(i: CanonInterval[Any], x: Any, cmp: Callable[[Any, Any], int] = canon_compare) -> bool:
    return cmp(i.start, x) <= 0 and cmp(x, i.end) < 0

def interval_contains(outer: CanonInterval[Any], inner: CanonInterval[Any], cmp: Callable[[Any, Any], int] = canon_compare) -> bool:
    return cmp(outer.start, inner.start) <= 0 and cmp(inner.end, outer.end) <= 0

def interval_adjacent(a: CanonInterval[Any], b: CanonInterval[Any], cmp: Callable[[Any, Any], int] = canon_compare) -> bool:
    return cmp(a.end, b.start) == 0 or cmp(b.end, a.start) == 0

def interval_intersect(a: CanonInterval[_T], b: CanonInterval[_T], cmp: Callable[[Any, Any], int] = canon_compare) -> CanonInterval[_T] | None:
    start = a.start if cmp(a.start, b.start) >= 0 else b.start
    end = a.end if cmp(a.end, b.end) <= 0 else b.end
    return interval_of(start, end, cmp) if cmp(start, end) < 0 else None

def interval_span(i: CanonInterval[Any]) -> Any:
    if isinstance(i.start, _Decimal) and isinstance(i.end, _Decimal):
        with _localcontext(_CANON_DEC_CTX):
            return _canon_norm_dec(i.end - i.start)
    return i.end - i.start

class _OrdKey:
    __slots__ = ('val', 'cmp')
    def __init__(self, val: Any, cmp: Callable[[Any, Any], int]) -> None:
        self.val = val
        self.cmp = cmp
    def __lt__(self, other: Any) -> bool:
        if isinstance(other, _OrdKey):
            return self.cmp(self.val, other.val) < 0
        return NotImplemented
    def __eq__(self, other: Any) -> bool:
        if isinstance(other, _OrdKey):
            return self.cmp(self.val, other.val) == 0
        return NotImplemented

class _DescKey:
    __slots__ = ('val',)
    def __init__(self, val: Any) -> None:
        self.val = val
    def __lt__(self, other: Any) -> bool:
        if isinstance(other, _DescKey):
            return other.val < self.val
        return NotImplemented
    def __eq__(self, other: Any) -> bool:
        if isinstance(other, _DescKey):
            return other.val == self.val
        return NotImplemented

def list_map(xs: Any, fn: Callable[[Any], Any]) -> tuple[Any, ...]:
    return tuple(fn(x) for x in xs)

def list_filter(xs: Any, pred: Callable[[Any], bool]) -> tuple[Any, ...]:
    return tuple(x for x in xs if pred(x))

def list_flat_map(xs: Any, fn: Callable[[Any], Any]) -> tuple[Any, ...]:
    return tuple(y for x in xs for y in fn(x))

def list_fold(xs: Any, init: Any, fn: Callable[[Any, Any], Any]) -> Any:
    acc = init
    for x in xs:
        acc = fn(acc, x)
    return acc

def list_any(xs: Any, pred: Callable[[Any], bool]) -> bool:
    return any(pred(x) for x in xs)

def list_all(xs: Any, pred: Callable[[Any], bool]) -> bool:
    return all(pred(x) for x in xs)

def list_count(xs: Any, pred: Callable[[Any], bool]) -> int:
    return sum(1 for x in xs if pred(x))

def list_find(xs: Any, pred: Callable[[Any], bool], boxed: bool = False) -> Any:
    for x in xs:
        if pred(x):
            return canon_some(x) if boxed else x
    return CANON_NONE if boxed else None

def list_partition(xs: Any, pred: Callable[[Any], bool]) -> tuple[tuple[Any, ...], tuple[Any, ...]]:
    yes: list[Any] = []
    no: list[Any] = []
    for x in xs:
        (yes if pred(x) else no).append(x)
    return (tuple(yes), tuple(no))

def list_dedup_by(xs: Any, key_fn: Callable[[Any], Any]) -> tuple[Any, ...]:
    seen: list[Any] = []
    out: list[Any] = []
    for x in xs:
        k = key_fn(x)
        if not any(canon_eq(sk, k) for sk in seen):
            seen.append(k)
            out.append(x)
    return tuple(out)

def list_group_by(xs: Any, key_fn: Callable[[Any], Any], kcmp: Callable[[Any, Any], int] = canon_compare) -> tuple[tuple[Any, tuple[Any, ...]], ...]:
    groups: list[tuple[Any, list[Any]]] = []
    for x in xs:
        k = key_fn(x)
        hit = next((g for g in groups if kcmp(g[0], k) == 0), None)
        if hit is not None:
            hit[1].append(x)
        else:
            groups.append((k, [x]))
    groups.sort(key=functools.cmp_to_key(lambda a, b: kcmp(a[0], b[0])))
    return tuple((k, tuple(vs)) for k, vs in groups)

def list_take(xs: Any, n: int) -> tuple[Any, ...]:
    return () if n <= 0 else tuple(xs[:n])

def list_sort_by(xs: Any, key_specs: tuple[tuple[Callable[[Any], Any], str, Callable[[Any, Any], int]], ...]) -> tuple[Any, ...]:
    def _wrap_key(item: Any) -> tuple[Any, ...]:
        parts: list[Any] = []
        for kfn, direction, kcmp in key_specs:
            ok = _OrdKey(kfn(item), kcmp)
            parts.append(_DescKey(ok) if direction == 'desc' else ok)
        return tuple(parts)
    return tuple(sorted(xs, key=_wrap_key))

def list_min_by(xs: Any, key_fn: Callable[[Any], Any], kcmp: Callable[[Any, Any], int] = canon_compare, boxed: bool = False) -> Any:
    seq = tuple(xs)
    if not seq:
        return CANON_NONE if boxed else None
    best_item = seq[0]
    best_key = key_fn(best_item)
    for it in seq[1:]:
        k = key_fn(it)
        if kcmp(k, best_key) < 0:
            best_item = it
            best_key = k
    return canon_some(best_item) if boxed else best_item

def list_max_by(xs: Any, key_fn: Callable[[Any], Any], kcmp: Callable[[Any, Any], int] = canon_compare, boxed: bool = False) -> Any:
    seq = tuple(xs)
    if not seq:
        return CANON_NONE if boxed else None
    best_item = seq[0]
    best_key = key_fn(best_item)
    for it in seq[1:]:
        k = key_fn(it)
        if kcmp(k, best_key) > 0:
            best_item = it
            best_key = k
    return canon_some(best_item) if boxed else best_item

def _canon_to_list(xs: Any, cmp: Callable[[Any, Any], int] = canon_compare) -> tuple[Any, ...]:
    if isinstance(xs, (set, frozenset)):
        return tuple(sorted(xs, key=functools.cmp_to_key(cmp)))
    return tuple(xs)

def _canon_bytes_hex(s: str) -> bytes:
    if not isinstance(s, str) or len(s) % 2 != 0 or re.fullmatch(r'[0-9a-fA-F]*', s) is None:
        raise ValueError('Hex byte literal must contain an even number of ASCII hex digits')
    return bytes.fromhex(s)

def _canon_bytes_from_hex(s: str) -> CanonResult[bytes, str]:
    try:
        if not isinstance(s, str) or len(s) % 2 != 0 or not re.fullmatch(r'[0-9a-fA-F]*', s):
            return err('Invalid hex string')
        return ok(bytes.fromhex(s))
    except ValueError as e:
        return err(str(e))

def _canon_bytes_to_hex(b: bytes) -> str:
    return bytes(b).hex()

def _canon_bytes_empty() -> bytes:
    return b''

def _canon_bytes_concat(a: bytes, b: bytes) -> bytes:
    return bytes(a) + bytes(b)

def _canon_bytes_slice(b: bytes, start: int, end: int) -> bytes:
    return bytes(b)[max(0, int(start)):max(0, int(end))]

def _canon_encode_bytes(b: bytes, enc: str = 'base64') -> Any:
    raw = bytes(b)
    if enc == 'base64url':
        return _base64.urlsafe_b64encode(raw).decode('ascii').rstrip('=')
    if enc == 'hex':
        return raw.hex()
    if enc == 'raw':
        return raw
    return _base64.b64encode(raw).decode('ascii')

def _canon_decode_bytes(raw: Any, enc: str = 'base64', min_len: int = 0, max_len: int | None = None) -> bytes:
    if enc == 'raw':
        if not isinstance(raw, (bytes, bytearray)):
            raise ValueError('Expected bytes')
        out = bytes(raw)
    else:
        if not isinstance(raw, str):
            raise ValueError(f'Expected {enc} string')
        if enc == 'base64url':
            if len(raw) % 4 == 1 or re.fullmatch(r'[A-Za-z0-9_-]*', raw) is None:
                raise ValueError('Invalid base64url string')
            out = _base64.urlsafe_b64decode(raw + '=' * ((4 - len(raw) % 4) % 4))
            if _base64.urlsafe_b64encode(out).decode('ascii').rstrip('=') != raw:
                raise ValueError('Non-canonical base64url string')
        elif enc == 'hex':
            if len(raw) % 2 != 0 or re.fullmatch(r'[0-9a-fA-F]*', raw) is None:
                raise ValueError('Invalid hex string')
            out = bytes.fromhex(raw)
        else:
            if len(raw) % 4 != 0 or re.fullmatch(r'(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?', raw) is None:
                raise ValueError('Invalid base64 string')
            out = _base64.b64decode(raw, validate=True)
            if _base64.b64encode(out).decode('ascii') != raw:
                raise ValueError('Non-canonical base64 string')
    if len(out) < min_len or (max_len is not None and len(out) > max_len):
        raise ValueError(f'Byte length {len(out)} out of bounds')
    return out

def _d_bytes(raw: Any, path: str, errs: list[Any], enc: str = 'base64', min_len: int = 0, max_len: int | None = None) -> bytes:
    try:
        return _canon_decode_bytes(raw, enc, min_len, max_len)
    except Exception as _e:
        errs.append(DecodeError(path, str(_e)))
        return b''

${PY_SHARED_TEMPORAL_HELPER_SRC}`;
