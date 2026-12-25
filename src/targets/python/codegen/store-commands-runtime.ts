import type { TransactionPlan } from '../../../core/ir/plan-types.ts';
import type { IrAction, IrArea, IrExpr, IrPat, IrPreEffect, IrQuery, IrRule } from '../../../core/ir/types.ts';
import { visitIrEffect, visitIrExpr, visitIrOutcome } from '../../../core/ir/visit.ts';
import { unwrapType } from '../../../core/types.ts';
import { pySafeIdent } from './store-types.ts';

/** Stdlib-only Python runtime helpers for `<area>_commands_canon.py` (exact prec=76 Decimal, Interval, Map, ordering). */
export const PY_STORE_COMMANDS_RUNTIME = `
_MISSING = object()
_CANON_DEC_CTX = _DecContext(prec=76)
_CANON_ROUND_MODES: dict[str, str] = {
    "half_even": ROUND_HALF_EVEN,
    "half_up": ROUND_HALF_UP,
    "half_down": ROUND_HALF_DOWN,
    "floor": ROUND_FLOOR,
    "ceil": ROUND_CEILING,
    "trunc": ROUND_DOWN,
}

def _canon_norm_dec(v: Decimal) -> Decimal:
    if v.is_zero():
        exp = v.as_tuple().exponent
        scale = -exp if isinstance(exp, int) and exp < 0 else 0
        with _localcontext(_CANON_DEC_CTX):
            return Decimal(0).quantize(Decimal(1).scaleb(-scale))
    return v

def _canon_dec_to_int_exp(v: Decimal) -> tuple[int, int]:
    t = v.as_tuple()
    exp = t.exponent if isinstance(t.exponent, int) else 0
    digits = 0
    for d in t.digits:
        digits = digits * 10 + d
    return (-digits if t.sign else digits, exp)

def _canon_round_ratio(num: int, den: int, mode: str) -> int:
    if den == 0:
        raise ZeroDivisionError("Decimal division by zero.")
    if num == 0:
        return 0
    neg = (num < 0) != (den < 0)
    abs_num, abs_den = abs(num), abs(den)
    q, r = divmod(abs_num, abs_den)
    if r == 0:
        return -q if neg else q
    if mode == "trunc":
        inc = False
    elif mode == "floor":
        inc = neg
    elif mode == "ceil":
        inc = not neg
    elif mode == "half_up":
        inc = 2 * r >= abs_den
    elif mode == "half_down":
        inc = 2 * r > abs_den
    elif mode == "half_even":
        inc = 2 * r > abs_den or (2 * r == abs_den and (q & 1) == 1)
    else:
        raise ValueError(f"Invalid rounding mode: {mode!r}")
    mag = q + 1 if inc else q
    return -mag if neg else mag

def _canon_add_decimal(a: Decimal, b: Decimal) -> Decimal:
    with _localcontext(_CANON_DEC_CTX):
        return _canon_norm_dec(a + b)

def _canon_sub_decimal(a: Decimal, b: Decimal) -> Decimal:
    with _localcontext(_CANON_DEC_CTX):
        return _canon_norm_dec(a - b)

def _canon_mul_decimal(a: Decimal, b: Decimal) -> Decimal:
    with _localcontext(_CANON_DEC_CTX):
        return _canon_norm_dec(a * b)

def _canon_neg_decimal(a: Decimal) -> Decimal:
    with _localcontext(_CANON_DEC_CTX):
        return _canon_norm_dec(-a)

def _canon_abs_decimal(a: Decimal) -> Decimal:
    with _localcontext(_CANON_DEC_CTX):
        return _canon_norm_dec(abs(a))

def _canon_sum_decimal(xs: Any, scale: int) -> Decimal:
    with _localcontext(_CANON_DEC_CTX):
        q = Decimal(1).scaleb(-scale)
        total = Decimal(0).quantize(q)
        for el in xs:
            aligned = _canon_norm_dec(el.quantize(q))
            if aligned != el:
                raise ValueError(f"Cannot align {el} to scale {scale}.")
            total = _canon_norm_dec(total + aligned)
        if not total.is_zero():
            mant, _ = _canon_dec_to_int_exp(total)
            if abs(mant) >= 10 ** 38:
                raise ValueError(f"Decimal {total} exceeds precision 38.")
        return _canon_norm_dec(total)

def _canon_round_decimal(val: Decimal, scale: int, mode: str) -> Decimal:
    if mode not in _CANON_ROUND_MODES:
        raise ValueError(f"Invalid rounding mode: {mode!r}")
    with _localcontext(_CANON_DEC_CTX):
        return _canon_norm_dec(val.quantize(Decimal(1).scaleb(-scale), rounding=_CANON_ROUND_MODES[mode]))

def _canon_div_decimal(num: Decimal, den: Decimal, scale: int, mode: str) -> Decimal:
    if mode not in _CANON_ROUND_MODES:
        raise ValueError(f"Invalid rounding mode: {mode!r}")
    if den.is_zero():
        raise ZeroDivisionError("Decimal division by zero.")
    n_int, n_exp = _canon_dec_to_int_exp(num)
    d_int, d_exp = _canon_dec_to_int_exp(den)
    shift = scale + (-d_exp) - (-n_exp)
    scaled_num, scaled_den = (n_int * (10 ** shift), d_int) if shift >= 0 else (n_int, d_int * (10 ** (-shift)))
    q_int = _canon_round_ratio(scaled_num, scaled_den, mode)
    with _localcontext(_CANON_DEC_CTX):
        return _canon_norm_dec(Decimal(q_int).scaleb(-scale))

def _canon_decimal_from_int(n: int, scale: int) -> Decimal:
    with _localcontext(_CANON_DEC_CTX):
        return _canon_norm_dec(Decimal(int(n)).quantize(Decimal(1).scaleb(-scale)))

def _canon_fit_decimal(val: Decimal, p: int, s: int) -> dict[str, Any]:
    if not (1 <= p <= 38 and 0 <= s <= p):
        return {"ok": False, "value": f"Invalid Decimal({p}, {s})"}
    if not val.is_finite():
        return {"ok": False, "value": f"Decimal {val} is not finite."}
    with _localcontext(_CANON_DEC_CTX):
        q = Decimal(1).scaleb(-s)
        try:
            res = _canon_norm_dec(val.quantize(q))
        except _DecInvalidOp:
            return {"ok": False, "value": f"Decimal {val} cannot be represented at scale {s}."}
        if res != val:
            return {"ok": False, "value": f"Decimal {val} loses non-zero digits at scale {s}."}
        if abs(res) >= Decimal(10) ** (p - s):
            return {"ok": False, "value": f"Decimal {res} exceeds precision {p}."}
        return {"ok": True, "value": res}

def _cmp_ord(a: Any, b: Any, ord_map: dict[str, int] | None = None) -> int:
    if ord_map is not None:
        return ord_map[a] - ord_map[b]
    return -1 if a < b else (1 if a > b else 0)

def _interval_of(start: Any, end: Any, ord_map: dict[str, int] | None = None) -> CanonInterval[Any]:
    if _cmp_ord(start, end, ord_map) > 0:
        raise ValueError("Invalid interval: start must be less than or equal to end.")
    return CanonInterval(start=start, end=end)

def _interval_is_empty(i: CanonInterval[Any], ord_map: dict[str, int] | None = None) -> bool:
    return _cmp_ord(i.start, i.end, ord_map) == 0

def _interval_overlaps(a: CanonInterval[Any], b: CanonInterval[Any], ord_map: dict[str, int] | None = None) -> bool:
    if _interval_is_empty(a, ord_map) or _interval_is_empty(b, ord_map):
        return False
    return _cmp_ord(a.start, b.end, ord_map) < 0 and _cmp_ord(b.start, a.end, ord_map) < 0

def _interval_contains_elem(i: CanonInterval[Any], x: Any, ord_map: dict[str, int] | None = None) -> bool:
    return _cmp_ord(i.start, x, ord_map) <= 0 and _cmp_ord(x, i.end, ord_map) < 0

def _interval_contains(outer: CanonInterval[Any], inner: CanonInterval[Any], ord_map: dict[str, int] | None = None) -> bool:
    return _cmp_ord(outer.start, inner.start, ord_map) <= 0 and _cmp_ord(inner.end, outer.end, ord_map) <= 0

def _interval_adjacent(a: CanonInterval[Any], b: CanonInterval[Any], ord_map: dict[str, int] | None = None) -> bool:
    return _cmp_ord(a.end, b.start, ord_map) == 0 or _cmp_ord(b.end, a.start, ord_map) == 0

def _interval_intersect(a: CanonInterval[Any], b: CanonInterval[Any], ord_map: dict[str, int] | None = None) -> CanonInterval[Any] | None:
    start = a.start if _cmp_ord(a.start, b.start, ord_map) >= 0 else b.start
    end = a.end if _cmp_ord(a.end, b.end, ord_map) <= 0 else b.end
    return _interval_of(start, end, ord_map) if _cmp_ord(start, end, ord_map) < 0 else None

def _interval_span(i: CanonInterval[Any]) -> Any:
    if isinstance(i.start, Decimal) and isinstance(i.end, Decimal):
        with _localcontext(_CANON_DEC_CTX):
            return _canon_norm_dec(i.end - i.start)
    return i.end - i.start

def _div_int(a: int, b: int) -> int:
    q = abs(a) // abs(b)
    return -q if (a < 0) ^ (b < 0) else q

def _mod_int(a: int, b: int) -> int:
    return a - _div_int(a, b) * b

def _canon_to_list(xs: Any, ord_map: dict[str, int] | None = None) -> tuple[Any, ...]:
    if isinstance(xs, (set, frozenset)):
        return tuple(sorted(xs, key=lambda _x: _canon_sem_key(_x, ord_map)))
    return tuple(xs)

def _canon_to_set(xs: Any, ord_map: dict[str, int] | None = None) -> tuple[Any, ...]:
    by_key: dict[tuple[Any, ...], Any] = {}
    for x in xs:
        k = _canon_sem_key(x, ord_map)
        if k not in by_key:
            by_key[k] = x
    return tuple(by_key[k] for k in sorted(by_key.keys()))

def _map_get(m: Any, k: Any) -> Any:
    return next((mv for mk, mv in m if mk == k), None)

def _map_put(m: Any, k: Any, v: Any, ord_map: dict[str, int] | None = None) -> tuple[tuple[Any, Any], ...]:
    by_key: dict[tuple[Any, ...], tuple[Any, Any]] = {}
    for mk, mv in m:
        by_key[_canon_sem_key(mk, ord_map)] = (mk, mv)
    by_key[_canon_sem_key(k, ord_map)] = (k, v)
    return tuple(by_key[sk] for sk in sorted(by_key.keys()))

def _map_remove(m: Any, k: Any) -> tuple[tuple[Any, Any], ...]:
    return tuple((mk, mv) for mk, mv in m if mk != k)

def _canon_variant_tag(val: Any) -> str | None:
    if isinstance(val, CanonVariant):
        return val.kind
    if isinstance(val, dict):
        t = val.get("tag", val.get("kind"))
        return t if isinstance(t, str) else None
    t = getattr(val, "tag", getattr(val, "kind", None))
    return t if isinstance(t, str) else None

def _canon_variant_field(val: Any, field: str) -> Any:
    if isinstance(val, dict):
        if field in val:
            return val[field]
        raise KeyError(f"Missing named union field {field!r} on variant {_canon_variant_tag(val)!r}")
    if hasattr(val, field):
        return getattr(val, field)
    raise AttributeError(f"Named union variant {_canon_variant_tag(val)!r} has no field {field!r}")

def _canon_sem_key(val: Any, ord_map: dict[str, int] | None = None) -> tuple[Any, ...]:
    if val is None:
        return (0,)
    if isinstance(val, bool):
        return (1, int(val))
    if isinstance(val, int):
        return (2, val)
    if isinstance(val, Decimal):
        return (3, val)
    if isinstance(val, str):
        if ord_map is not None and val in ord_map:
            return (7, ord_map[val], val)
        return (6, val)
    if isinstance(val, (tuple, list)):
        return (13, tuple(_canon_sem_key(x, ord_map) for x in val))
    if isinstance(val, dict):
        return (15, tuple(sorted((_canon_sem_key(k, ord_map), _canon_sem_key(v, ord_map)) for k, v in val.items())))
    if isinstance(val, CanonVariant):
        return (16, val.kind, tuple(_canon_sem_key(a, ord_map) for a in val.args))
    if isinstance(val, CanonInterval):
        return (17, _canon_sem_key(val.start, ord_map), _canon_sem_key(val.end, ord_map))
    if hasattr(val, "__dataclass_fields__"):
        return (18, type(val).__name__, tuple((fn, _canon_sem_key(getattr(val, fn), ord_map)) for fn in sorted(val.__dataclass_fields__)))
    return (19, type(val).__name__, str(val))

def _canon_choose_select(
    candidates: Any,
    ord_map: dict[str, int] | None = None,
    has_witness: bool = False,
    witness: Any = None,
) -> tuple[bool, Any]:
    by_key: dict[tuple[Any, ...], Any] = {}
    for c in candidates:
        k = _canon_sem_key(c, ord_map)
        if k not in by_key:
            by_key[k] = c
    if len(by_key) == 0:
        if has_witness:
            raise SpecPreconditionError("Invalid choose witness: eligible domain is empty")
        return (False, None)
    if has_witness:
        wk = _canon_sem_key(witness, ord_map)
        if wk not in by_key:
            raise SpecPreconditionError(f"Invalid choose witness {witness!r}: not in eligible domain")
        return (True, by_key[wk])
    return (True, by_key[min(by_key.keys())])

class _DescKey:
    __slots__ = ("val",)
    def __init__(self, val: Any) -> None:
        self.val = val
    def __lt__(self, other: Any) -> bool:
        return other.val < self.val
    def __eq__(self, other: Any) -> bool:
        return other.val == self.val
`;

/** Resolves the named field list for a union variant pattern if declared with named fields. */
export function resolveNamedVariantFields(pat: Extract<IrPat, { kind: 'variant' }>): readonly string[] | null {
  const u = unwrapType(pat.type);
  if (u.kind !== 'union') return null;
  const nf = u.namedVariants?.get(pat.variantName);
  return nf !== undefined ? nf.map(f => f.name) : null;
}

/** Compiles an IR pattern into a Python boolean condition using Core `TransactionPlan` variant access modes. */
export function compilePatternCondPy(pat: IrPat, target: string, bindings: Map<string, string>, txPlan: TransactionPlan): string {
  switch (pat.kind) {
    case 'wildcard':
      return 'True';
    case 'in_subset': {
      const su = unwrapType(pat.subset);
      const mems = su.kind === 'subset' ? su.members : [];
      return `(${target} in (${mems.map(m => JSON.stringify(m)).join(', ')}${mems.length === 1 ? ',' : ''}))`;
    }
    case 'set': {
      const lit = pat.items.map(x => JSON.stringify(x)).join(', ');
      return `(isinstance(${target}, (tuple, list, set, frozenset)) and frozenset(${target}) == frozenset([${lit}]))`;
    }
    case 'paren':
      return compilePatternCondPy(pat.inner, target, bindings, txPlan);
    case 'bool':
      return `(isinstance(${target}, bool) and ${target} is ${pat.value ? 'True' : 'False'})`;
    case 'none':
      return `(${target} is None)`;
    case 'binder':
      bindings.set(pat.name, target);
      return 'True';
    case 'some': {
      const inner = compilePatternCondPy(pat.inner, target, bindings, txPlan);
      return inner === 'True' ? `(${target} is not None)` : `(${target} is not None and ${inner})`;
    }
    case 'ok':
    case 'err':
      return `(isinstance(${target}, dict) and ${target}.get("ok") is ${pat.kind === 'ok' ? 'True' : 'False'} and ${compilePatternCondPy(pat.inner, `${target}["value"]`, bindings, txPlan)})`;
    case 'tuple': {
      const ps = pat.elements.map((el, i) => compilePatternCondPy(el, `${target}[${i}]`, bindings, txPlan));
      return ps.length === 0 ? 'True' : `(${ps.join(' and ')})`;
    }
    case 'record': {
      const ps = pat.fieldPats.map(fp => compilePatternCondPy(fp.pattern, `${target}.${pySafeIdent(fp.name)}`, bindings, txPlan));
      return ps.length === 0 ? 'True' : `(${ps.join(' and ')})`;
    }
    case 'variant': {
      if (pat.targetKind === 'enum') return `(${target} == ${JSON.stringify(pat.variantName)})`;
      const u = unwrapType(pat.type);
      const unionType = u.kind === 'union' ? u : undefined;
      const namedFields = resolveNamedVariantFields(pat);
      const mode = txPlan.variantAccessModeFor(unionType, pat.variantName);
      if (mode === 'access_by_field_name' && namedFields !== null) {
        const head = `(_canon_variant_tag(${target}) == ${JSON.stringify(pat.variantName)})`;
        const ps = pat.args.map((a, i) =>
          compilePatternCondPy(a, `_canon_variant_field(${target}, ${JSON.stringify(namedFields[i]!)})`, bindings, txPlan),
        );
        return ps.length === 0 ? head : `(${head} and ${ps.join(' and ')})`;
      }
      const ps = pat.args.map((a, i) => compilePatternCondPy(a, `${target}.args[${i}]`, bindings, txPlan));
      const head = `(isinstance(${target}, CanonVariant) and ${target}.kind == ${JSON.stringify(pat.variantName)})`;
      return ps.length === 0 ? head : `(${head} and ${ps.join(' and ')})`;
    }
    case 'any_of':
      return `(${pat.items.map(it => compilePatternCondPy(it, target, bindings, txPlan)).join(' or ')})`;
  }
}

/** Computes transitive closure of local non-ghost rules/grids and helper queries called by exported commands. */
export function collectPyStoreReachable(
  irArea: IrArea,
  rootActions: readonly IrAction[],
  rootQueries: readonly IrQuery[],
): { readonly rules: readonly IrRule[]; readonly queries: readonly IrQuery[] } {
  const ruleMap = new Map(irArea.rules.filter(r => !r.isGhost).map(r => [r.name, r] as const));
  const queryMap = new Map(irArea.queries.map(q => [q.name, q] as const));
  const seenR = new Set<string>(),
    seenQ = new Set<string>();
  const pendingR: IrRule[] = [],
    pendingQ: IrQuery[] = [...rootQueries];
  for (const q of rootQueries) seenQ.add(q.name);
  const record = (node: IrExpr): void => {
    if (node.kind !== 'call') return;
    const nm = node.target.name;
    if ((node.target.kind === 'rule' || node.target.kind === 'grid') && ruleMap.has(nm) && !seenR.has(nm)) {
      seenR.add(nm);
      pendingR.push(ruleMap.get(nm)!);
    } else if (node.target.kind === 'query' && queryMap.has(nm) && !seenQ.has(nm)) {
      seenQ.add(nm);
      pendingQ.push(queryMap.get(nm)!);
    }
  };
  const walkPre = (pes: readonly IrPreEffect[]): void => {
    for (const pe of pes) {
      if (pe.kind === 'let_expr') visitIrExpr(pe.value, record);
      else if (pe.kind === 'refuse') {
        visitIrExpr(pe.condition, record);
        visitIrExpr(pe.errorExpr, record);
      } else if (pe.kind === 'create') {
        if (pe.when) visitIrExpr(pe.when, record);
        for (const f of pe.fields) visitIrExpr(f.value, record);
      } else if (pe.kind === 'create_each') {
        visitIrExpr(pe.iter, record);
        for (const f of pe.fields) visitIrExpr(f.value, record);
      } else if (pe.kind === 'choose') {
        if (pe.domain.kind === 'in') visitIrExpr(pe.domain.iter, record);
        if (pe.where) visitIrExpr(pe.where, record);
      }
    }
  };
  for (const a of rootActions) {
    for (const req of a.requires) visitIrExpr(req, record);
    walkPre(a.preEffects);
    for (const eff of a.effects) visitIrEffect(eff, record);
    if (a.returnExpr) visitIrExpr(a.returnExpr, record);
  }
  while (pendingQ.length > 0 || pendingR.length > 0) {
    const q = pendingQ.pop();
    if (q !== undefined) {
      for (const req of q.requires) visitIrExpr(req, record);
      walkPre(q.preEffects);
      if (q.returnExpr) visitIrExpr(q.returnExpr, record);
      continue;
    }
    const r = pendingR.pop()!;
    if (r.body.kind === 'expr') visitIrExpr(r.body.expr, record);
    else {
      for (const sk of r.body.skips) visitIrExpr(sk.condition, record);
      for (const br of r.body.branches) {
        if (br.condition) visitIrExpr(br.condition, record);
        visitIrOutcome(br.outcome, record);
      }
      if (r.body.otherwise) visitIrOutcome(r.body.otherwise, record);
    }
  }
  return { rules: irArea.rules.filter(r => !r.isGhost && seenR.has(r.name)), queries: irArea.queries.filter(q => seenQ.has(q.name)) };
}
