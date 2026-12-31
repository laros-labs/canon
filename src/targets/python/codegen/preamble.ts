import { PY_RUNTIME_V09_CODE, PY_RUNTIME_V09_IMPORTS } from './runtime-v09.ts';

const PY_PREAMBLE_HYPOTHESIS = `
try:
    from hypothesis import strategies as st
except ImportError:
    st = None  # type: ignore[assignment]
`;

const PY_PREAMBLE_HEAD = `from __future__ import annotations

from dataclasses import dataclass, field, fields as _dc_fields, is_dataclass, replace as _dc_replace
import enum, functools
import itertools
import re
from typing import Any, Callable, Generic, Literal, TypeAlias, TypeVar
${PY_RUNTIME_V09_IMPORTS}`;

const PY_PREAMBLE_CODE = `_T = TypeVar('_T')
_E = TypeVar('_E')
EntityHandle: TypeAlias = str
_HANDLE_RE = re.compile(r'^(.+)#(\\d+)$')

@dataclass(frozen=True)
class CanonResult(Generic[_T, _E]):
    ok: bool
    value: Any

def ok(value: _T) -> CanonResult[_T, Any]: return CanonResult(True, value)
def err(value: _E) -> CanonResult[Any, _E]: return CanonResult(False, value)
def _is_ok(v: Any) -> bool: return v.ok if isinstance(v, CanonResult) else True
def _is_err(v: Any) -> bool: return (not v.ok) if isinstance(v, CanonResult) else False

@dataclass(frozen=True)
class CanonSome(Generic[_T]):
    value: _T

@dataclass(frozen=True)
class CanonNone:
    pass

CANON_NONE = CanonNone()
def canon_some(v: _T) -> CanonSome[_T]: return CanonSome(v)
def canon_none() -> CanonNone: return CANON_NONE

@dataclass(frozen=True)
class CanonVariant:
    kind: str
    args: tuple[Any, ...] = ()

@dataclass(frozen=True)
class CanonRecord:
    _fields: tuple[tuple[str, Any], ...]
    def __getattr__(self, name: str) -> Any:
        for k, v in self._fields:
            if k == name:
                return v
        raise AttributeError(name)

def canon_record_make(d: dict[str, Any]) -> CanonRecord:
    return CanonRecord(tuple(d.items()))

def canon_record_update(base: Any, updates: dict[str, Any]) -> Any:
    if isinstance(base, CanonRecord):
        merged = dict(base._fields)
        merged.update(updates)
        return CanonRecord(tuple(merged.items()))
    return _dc_replace(base, **updates)

class SpecRefinementError(Exception): pass
class SpecDuplicateWriteError(Exception): pass
class SpecDanglingReferenceError(Exception): pass
class SpecChooseWitnessError(Exception): pass
class SpecExecutionAbortError(Exception): pass

def div_int(a: int, b: int) -> int:
    if b == 0:
        raise ZeroDivisionError('Integer division by zero')
    q = abs(a) // abs(b)
    return -q if (a < 0) ^ (b < 0) else q

def mod_int(a: int, b: int) -> int:
    return a - div_int(a, b) * b

def compare_int(a: int, b: int) -> int:
    return -1 if a < b else (1 if a > b else 0)

def compare_code_points(a: str, b: str) -> int:
    return -1 if a < b else (1 if a > b else 0)

def canon_slice_str(s: str, start: int, end: int) -> str:
    n = len(s)
    lo = 0 if start < 0 else (n if start > n else start)
    hi = lo if end < lo else (n if end > n else end)
    return s[lo:hi]

def canon_index_of_str(s: str, sub: str, from_cp: int = 0) -> int | None:
    n = len(s)
    start = 0 if from_cp < 0 else from_cp
    if start > n:
        return None
    if sub == "":
        return start
    idx = s.find(sub, start)
    return None if idx < 0 else idx

def compare_handles(a: str, b: str) -> int:
    ma = _HANDLE_RE.match(a)
    mb = _HANDLE_RE.match(b)
    if ma is not None and mb is not None:
        kc = compare_code_points(ma.group(1), mb.group(1))
        return kc if kc != 0 else compare_int(int(ma.group(2)), int(mb.group(2)))
    return compare_code_points(a, b)

def canon_eq(a: Any, b: Any) -> bool:
    if isinstance(a, bool) or isinstance(b, bool):
        return type(a) is type(b) and a == b
    if a is b:
        return True
    if a is None or b is None:
        return a is b
    if isinstance(a, _Decimal) or isinstance(b, _Decimal):
        return isinstance(a, _Decimal) and isinstance(b, _Decimal) and a == b
    if isinstance(a, int) and isinstance(b, int):
        return a == b
    if isinstance(a, str) and isinstance(b, str):
        return a == b
    if isinstance(a, CanonNone) or isinstance(b, CanonNone):
        return isinstance(a, CanonNone) and isinstance(b, CanonNone)
    if isinstance(a, CanonSome) and isinstance(b, CanonSome):
        return canon_eq(a.value, b.value)
    if isinstance(a, CanonResult) and isinstance(b, CanonResult):
        return a.ok == b.ok and canon_eq(a.value, b.value)
    if isinstance(a, CanonVariant) and isinstance(b, CanonVariant):
        return a.kind == b.kind and len(a.args) == len(b.args) and all(canon_eq(x, y) for x, y in zip(a.args, b.args))
    if isinstance(a, CanonRecord) and isinstance(b, CanonRecord):
        da, db = dict(a._fields), dict(b._fields)
        return da.keys() == db.keys() and all(canon_eq(da[k], db[k]) for k in da)
    if isinstance(a, CanonInterval) and isinstance(b, CanonInterval):
        return canon_eq(a.start, b.start) and canon_eq(a.end, b.end)
    if is_dataclass(a) and is_dataclass(b) and not isinstance(a, type) and not isinstance(b, type):
        return type(a) is type(b) and all(canon_eq(getattr(a, f.name), getattr(b, f.name)) for f in _dc_fields(a))
    if isinstance(a, (tuple, list)) and isinstance(b, (tuple, list)):
        return type(a) is type(b) and len(a) == len(b) and all(canon_eq(x, y) for x, y in zip(a, b))
    if isinstance(a, dict) and isinstance(b, dict):
        return a.keys() == b.keys() and all(canon_eq(a[k], b[k]) for k in a)
    return False

def _canon_type_tag(v: Any) -> int:
    if v is None: return 0
    if isinstance(v, bool): return 1
    if isinstance(v, int): return 2
    if isinstance(v, float): return 3
    if isinstance(v, str): return 4
    if isinstance(v, CanonNone): return 5
    if isinstance(v, CanonSome): return 6
    if isinstance(v, CanonResult): return 7
    if isinstance(v, CanonVariant): return 8
    if isinstance(v, CanonRecord): return 9
    if isinstance(v, tuple): return 10
    if isinstance(v, list): return 11
    if isinstance(v, dict): return 12
    if isinstance(v, _Decimal): return 14
    if isinstance(v, CanonInterval): return 15
    if is_dataclass(v) and not isinstance(v, type): return 13
    return 16

def canon_compare(a: Any, b: Any) -> int:
    if a is b: return 0
    ta, tb = _canon_type_tag(a), _canon_type_tag(b)
    if ta != tb: return -1 if ta < tb else 1
    if ta in (0, 5): return 0
    if ta == 1: return (1 if a else 0) - (1 if b else 0)
    if ta == 2: return compare_int(a, b)
    if ta == 3: return -1 if a < b else (1 if a > b else 0)
    if ta == 4: return compare_code_points(a, b)
    if ta == 6: return canon_compare(a.value, b.value)
    if ta == 7:
        if a.ok != b.ok: return 1 if a.ok else -1
        return canon_compare(a.value, b.value)
    if ta == 8:
        kc = compare_code_points(a.kind, b.kind)
        return kc if kc != 0 else _cmp_seq(a.args, b.args, canon_compare)
    if ta == 9:
        ia = sorted(dict(a._fields).items(), key=lambda kv: kv[0])
        ib = sorted(dict(b._fields).items(), key=lambda kv: kv[0])
        return _cmp_map(ia, ib, compare_code_points, canon_compare)
    if ta in (10, 11): return _cmp_seq(a, b, canon_compare)
    if ta == 12:
        kfn = functools.cmp_to_key(lambda x, y: canon_compare(x[0], y[0]))
        return _cmp_map(sorted(a.items(), key=kfn), sorted(b.items(), key=kfn), canon_compare, canon_compare)
    if ta == 14: return -1 if a < b else (1 if a > b else 0)
    if ta == 15:
        sc = canon_compare(a.start, b.start)
        return sc if sc != 0 else canon_compare(a.end, b.end)
    if ta == 13:
        nc = compare_code_points(type(a).__name__, type(b).__name__)
        if nc != 0: return nc
        for f in _dc_fields(a):
            fc = canon_compare(getattr(a, f.name), getattr(b, f.name))
            if fc != 0: return fc
        return 0
    return compare_code_points(repr(a), repr(b))

def _cmp_tuple(x: Any, y: Any, cmps: tuple[Callable[[Any, Any], int], ...]) -> int:
    for i, cmp_fn in enumerate(cmps):
        c = cmp_fn(x[i], y[i])
        if c != 0: return c
    return compare_int(len(x), len(y))

def _cmp_record(x: Any, y: Any, field_cmps: tuple[tuple[str, Callable[[Any, Any], int]], ...]) -> int:
    for fn, cmp_fn in field_cmps:
        c = cmp_fn(getattr(x, fn), getattr(y, fn))
        if c != 0: return c
    return 0

def _cmp_boxed_option(x: Any, y: Any, elem_cmp: Callable[[Any, Any], int]) -> int:
    xn, yn = isinstance(x, CanonNone), isinstance(y, CanonNone)
    if xn and yn: return 0
    if xn: return -1
    if yn: return 1
    return elem_cmp(x.value, y.value)

def _cmp_plain_option(x: Any, y: Any, elem_cmp: Callable[[Any, Any], int]) -> int:
    if x is None and y is None: return 0
    if x is None: return -1
    if y is None: return 1
    return elem_cmp(x, y)

def _cmp_result(x: Any, y: Any, ok_cmp: Callable[[Any, Any], int], err_cmp: Callable[[Any, Any], int]) -> int:
    if x.ok != y.ok: return 1 if x.ok else -1
    return ok_cmp(x.value, y.value) if x.ok else err_cmp(x.value, y.value)

def _cmp_seq(x: Any, y: Any, elem_cmp: Callable[[Any, Any], int]) -> int:
    for a, b in zip(x, y):
        c = elem_cmp(a, b)
        if c != 0: return c
    return compare_int(len(x), len(y))

def _cmp_map(x: Any, y: Any, k_cmp: Callable[[Any, Any], int], v_cmp: Callable[[Any, Any], int]) -> int:
    for (kx, vx), (ky, vy) in zip(x, y):
        kc = k_cmp(kx, ky)
        if kc != 0: return kc
        vc = v_cmp(vx, vy)
        if vc != 0: return vc
    return compare_int(len(x), len(y))

def canon_sort(items: Any, cmp: Callable[[Any, Any], int] = canon_compare) -> tuple[Any, ...]:
    ordered = sorted(items, key=functools.cmp_to_key(cmp))
    out: list[Any] = []
    for el in ordered:
        if not out or cmp(out[-1], el) != 0:
            out.append(el)
    return tuple(out)

def canon_sort_entries(entries: Any, kcmp: Callable[[Any, Any], int] = canon_compare) -> tuple[tuple[Any, Any], ...]:
    deduped: list[tuple[Any, Any]] = []
    for k, v in entries:
        idx = next((i for i, (ek, _) in enumerate(deduped) if kcmp(ek, k) == 0), -1)
        if idx >= 0: deduped[idx] = (k, v)
        else: deduped.append((k, v))
    deduped.sort(key=functools.cmp_to_key(lambda a, b: kcmp(a[0], b[0])))
    return tuple(deduped)

def set_union(a: Any, b: Any, cmp: Callable[[Any, Any], int] = canon_compare) -> tuple[Any, ...]:
    return canon_sort((*a, *b), cmp)

def set_inter(a: Any, b: Any, cmp: Callable[[Any, Any], int] = canon_compare) -> tuple[Any, ...]:
    return canon_sort([x for x in a if any(cmp(x, y) == 0 for y in b)], cmp)

def set_diff(a: Any, b: Any, cmp: Callable[[Any, Any], int] = canon_compare) -> tuple[Any, ...]:
    return canon_sort([x for x in a if not any(cmp(x, y) == 0 for y in b)], cmp)

def set_subset(a: Any, b: Any) -> bool:
    return all(any(canon_eq(x, y) for y in b) for x in a)

def set_strict_subset(a: Any, b: Any) -> bool: return len(a) < len(b) and set_subset(a, b)
def set_superset(a: Any, b: Any) -> bool: return set_subset(b, a)
def set_strict_superset(a: Any, b: Any) -> bool: return len(a) > len(b) and set_superset(a, b)

def map_get(m: Any, k: Any) -> Any:
    for ek, ev in m:
        if canon_eq(ek, k): return ev
    return None

def map_get_opt(m: Any, k: Any) -> CanonSome[Any] | CanonNone:
    for ek, ev in m:
        if canon_eq(ek, k): return canon_some(ev)
    return CANON_NONE

def map_put(m: Any, k: Any, v: Any, kcmp: Callable[[Any, Any], int] = canon_compare) -> tuple[tuple[Any, Any], ...]:
    return canon_sort_entries((*m, (k, v)), kcmp)

def map_remove(m: Any, k: Any) -> tuple[tuple[Any, Any], ...]:
    return tuple((ek, ev) for ek, ev in m if not canon_eq(ek, k))

def min_val(a: _T, b: _T, cmp: Callable[[_T, _T], int] = canon_compare) -> _T: return a if cmp(a, b) <= 0 else b
def max_val(a: _T, b: _T, cmp: Callable[[_T, _T], int] = canon_compare) -> _T: return a if cmp(a, b) >= 0 else b

def _extremum_of(xs: Any, sign: int, default_or_cmp: Any, cmp: Callable[[Any, Any], int]) -> Any:
    is_cmp = callable(default_or_cmp) and getattr(getattr(default_or_cmp, '__code__', None), 'co_argcount', 0) >= 2
    cmp_fn = default_or_cmp if is_cmp else cmp
    default_fn = None if is_cmp else default_or_cmp
    if not xs:
        if default_fn is not None: return default_fn() if callable(default_fn) else default_fn
        raise SpecExecutionAbortError('min_of/max_of called on empty collection')
    best = xs[0]
    for el in xs[1:]:
        if cmp_fn(el, best) * sign < 0: best = el
    return best

def min_of(xs: Any, default_or_cmp: Any = None, cmp: Callable[[Any, Any], int] = canon_compare) -> Any:
    return _extremum_of(xs, 1, default_or_cmp, cmp)

def max_of(xs: Any, default_or_cmp: Any = None, cmp: Callable[[Any, Any], int] = canon_compare) -> Any:
    return _extremum_of(xs, -1, default_or_cmp, cmp)

def canon_closure(roots: Any, step_fn: Callable[[Any], Any], inclusive: bool, cmp: Callable[[Any, Any], int] = canon_compare) -> tuple[Any, ...]:
    reached, frontier, expanded = [], [], []
    for r in roots:
        if not any(canon_eq(x, r) for x in frontier):
            frontier.append(r); expanded.append(r)
        if inclusive and not any(canon_eq(x, r) for x in reached):
            reached.append(r)
    while frontier:
        cur = frontier.pop(0)
        for nxt in step_fn(cur):
            if not any(canon_eq(x, nxt) for x in reached): reached.append(nxt)
            if not any(canon_eq(x, nxt) for x in expanded):
                expanded.append(nxt); frontier.append(nxt)
    return canon_sort(reached, cmp)

def canon_terminal(start: Any, step_fn: Callable[[Any], Any], boxed: bool) -> Any:
    cur = start
    visited: list[Any] = [cur]
    steps = 0
    while True:
        nxt = step_fn(cur)
        if boxed:
            if isinstance(nxt, CanonNone): return canon_some(cur)
            val = nxt.value
        else:
            if nxt is None: return cur
            val = nxt
        steps += 1
        if steps > 10000 or any(canon_eq(v, val) for v in visited):
            return CANON_NONE if boxed else None
        visited.append(val)
        cur = val

def canon_join_over(xs: Any, fn: Callable[[Any], Any], bottom_val: Any, combine: Callable[[Any, Any], Any]) -> Any:
    acc = bottom_val
    for item in xs:
        acc = combine(acc, fn(item))
    return acc

def _check_string_format(s: str, fmt: str) -> bool:
    if fmt == 'iana_timezone':
        if re.fullmatch(r'[A-Za-z_][A-Za-z0-9_+\\-/]*', s) is None: return False
        try:
            import zoneinfo
            zoneinfo.ZoneInfo(s)
            return True
        except Exception:
            return False
    if fmt == 'iso_date':
        if re.fullmatch(r'\\d{4}-\\d{2}-\\d{2}', s) is None: return False
        try:
            import datetime
            datetime.date.fromisoformat(s)
            return True
        except ValueError:
            return False
    if fmt == 'uuid':
        return re.fullmatch(r'[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}', s) is not None
    if fmt == 'email':
        return re.fullmatch(r'[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}', s) is not None
    if fmt == 'slug':
        return re.fullmatch(r'[a-z0-9]+(?:-[a-z0-9]+)*', s) is not None
    if fmt == 'https_url':
        if not s.startswith('https://') or re.search(r'[\\s\\x00-\\x1f\\x7f]', s) is not None: return False
        _rest = s[8:]
        _sep = re.search(r'[/?#]', _rest)
        _auth = _rest if _sep is None else _rest[:_sep.start()]
        if not _auth or '@' in _auth: return False
        _is_ipv4 = lambda _h: len(_h.split('.')) == 4 and all(re.fullmatch(r'(?:0|[1-9][0-9]{0,2})', _o) is not None and int(_o) <= 255 for _o in _h.split('.'))
        _port = None
        if _auth.startswith('['):
            _close = _auth.find(']')
            if _close <= 1: return False
            _inner = _auth[1:_close]
            _halves = _inner.split('::')
            if len(_halves) > 2: return False
            _comp = len(_halves) == 2
            _left = [] if _halves[0] == '' else _halves[0].split(':')
            _right = [] if (not _comp or _halves[1] == '') else _halves[1].split(':')
            _all = _left + _right
            _groups = 0
            for _idx, _g in enumerate(_all):
                if '.' in _g:
                    if _idx != len(_all) - 1 or not _is_ipv4(_g): return False
                    _groups += 2
                else:
                    if re.fullmatch(r'[0-9A-Fa-f]{1,4}', _g) is None: return False
                    _groups += 1
            if (_groups > 7) if _comp else (_groups != 8): return False
            _tail = _auth[_close + 1:]
            if _tail:
                if not _tail.startswith(':'): return False
                _port = _tail[1:]
        else:
            if _auth.count(':') > 1: return False
            _host, _sc, _p = _auth.partition(':')
            if _sc: _port = _p
            if not _host: return False
            _labels = _host.split('.')
            if not all(re.fullmatch(r'[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?', _l) for _l in _labels): return False
            if all(_l.isdigit() for _l in _labels) and not _is_ipv4(_host): return False
        if _port is not None:
            if re.fullmatch(r'[1-9][0-9]{0,4}', _port) is None or not (1 <= int(_port) <= 65535): return False
        return True
    return True

def check_refinement(val: _T, pred: bool | Callable[[_T], bool], msg: str) -> _T:
    ok_cond = pred(val) if callable(pred) else pred
    if not ok_cond: raise SpecRefinementError(msg)
    return val

def serialize_canon_json(val: Any) -> Any:
    if isinstance(val, bool): return val
    if isinstance(val, int): return {'$int': str(val)}
    if val is None or isinstance(val, (str, float)): return val
    if isinstance(val, CanonNone): return {'tag': 'none'}
    if isinstance(val, CanonSome): return {'tag': 'some', 'value': serialize_canon_json(val.value)}
    if isinstance(val, CanonResult): return {'ok': val.ok, 'value': serialize_canon_json(val.value)}
    if isinstance(val, CanonVariant):
        return {'kind': val.kind} if not val.args else {'kind': val.kind, 'args': [serialize_canon_json(a) for a in val.args]}
    if isinstance(val, CanonRecord): return {k: serialize_canon_json(v) for k, v in val._fields}
    if isinstance(val, _Decimal): return _canon_format_decimal(val)
    if isinstance(val, CanonInterval): return {'start': serialize_canon_json(val.start), 'end': serialize_canon_json(val.end)}
    if is_dataclass(val) and not isinstance(val, type):
        return {f.name: serialize_canon_json(getattr(val, f.name)) for f in _dc_fields(val)}
    if isinstance(val, dict): return {str(k): serialize_canon_json(v) for k, v in val.items()}
    if isinstance(val, (tuple, list)): return [serialize_canon_json(x) for x in val]
    return val
`;

/** Emits the Python 3.12+ Canon oracle runtime preamble into `lines`. */
export function emitPyPreamble(lines: string[], includeHypothesis = true): void {
  lines.push(PY_PREAMBLE_HEAD);
  if (includeHypothesis) lines.push(PY_PREAMBLE_HYPOTHESIS);
  lines.push(PY_PREAMBLE_CODE);
  lines.push(PY_RUNTIME_V09_CODE);
}
