import type { IrAction, IrArea, IrExpr, IrPat, IrPreEffect, IrQuery, IrRule } from '../../../core/ir/types.ts';
import { visitIrEffect, visitIrExpr, visitIrOutcome } from '../../../core/ir/visit.ts';
import { unwrapType } from '../../../core/types.ts';
import { entityKeyStr, pySafeIdent, toPascal, type StoreAreaMeta } from './store-types.ts';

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
        return tuple(sorted(xs, key=lambda _x: ord_map[_x])) if ord_map is not None else tuple(sorted(xs))
    return tuple(xs)

def _canon_to_set(xs: Any, ord_map: dict[str, int] | None = None) -> tuple[Any, ...]:
    seen: list[Any] = []
    for x in xs:
        if x not in seen:
            seen.append(x)
    return tuple(sorted(seen, key=lambda _x: ord_map[_x])) if ord_map is not None else tuple(sorted(seen))

def _map_get(m: Any, k: Any) -> Any:
    return next((mv for mk, mv in m if mk == k), None)

def _map_put(m: Any, k: Any, v: Any) -> tuple[tuple[Any, Any], ...]:
    d = dict(m)
    d[k] = v
    return tuple((mk, d[mk]) for mk in sorted(d))

def _map_remove(m: Any, k: Any) -> tuple[tuple[Any, Any], ...]:
    return tuple((mk, mv) for mk, mv in m if mk != k)

class _DescKey:
    __slots__ = ("val",)
    def __init__(self, val: Any) -> None:
        self.val = val
    def __lt__(self, other: Any) -> bool:
        return other.val < self.val
    def __eq__(self, other: Any) -> bool:
        return other.val == self.val
`;

/** Compiles an IR pattern into a Python boolean condition and collects variable bindings. */
export function compilePatternCondPy(pat: IrPat, target: string, bindings: Map<string, string>): string {
  switch (pat.kind) {
    case 'wildcard': return 'True';
    case 'in_subset': {
      const su = unwrapType(pat.subset);
      const mems = su.kind === 'subset' ? su.members : [];
      return `(${target} in (${mems.map(m => JSON.stringify(m)).join(', ')}${mems.length === 1 ? ',' : ''}))`;
    }
    case 'set': {
      const lit = pat.items.map(x => JSON.stringify(x)).join(', ');
      return `(isinstance(${target}, (tuple, list, set, frozenset)) and frozenset(${target}) == frozenset([${lit}]))`;
    }
    case 'paren': return compilePatternCondPy(pat.inner, target, bindings);
    case 'bool': return `(isinstance(${target}, bool) and ${target} is ${pat.value ? 'True' : 'False'})`;
    case 'none': return `(${target} is None)`;
    case 'binder': bindings.set(pat.name, target); return 'True';
    case 'some': { const inner = compilePatternCondPy(pat.inner, target, bindings); return inner === 'True' ? `(${target} is not None)` : `(${target} is not None and ${inner})`; }
    case 'ok': case 'err': return `(isinstance(${target}, dict) and ${target}.get("ok") is ${pat.kind === 'ok' ? 'True' : 'False'} and ${compilePatternCondPy(pat.inner, `${target}["value"]`, bindings)})`;
    case 'tuple': { const ps = pat.elements.map((el, i) => compilePatternCondPy(el, `${target}[${i}]`, bindings)); return ps.length === 0 ? 'True' : `(${ps.join(' and ')})`; }
    case 'record': { const ps = pat.fieldPats.map(fp => compilePatternCondPy(fp.pattern, `${target}.${pySafeIdent(fp.name)}`, bindings)); return ps.length === 0 ? 'True' : `(${ps.join(' and ')})`; }
    case 'variant': {
      if (pat.targetKind === 'enum') return `(${target} == ${JSON.stringify(pat.variantName)})`;
      const ps = pat.args.map((a, i) => compilePatternCondPy(a, `${target}.args[${i}]`, bindings));
      const head = `(isinstance(${target}, CanonVariant) and ${target}.kind == ${JSON.stringify(pat.variantName)})`;
      return ps.length === 0 ? head : `(${head} and ${ps.join(' and ')})`;
    }
    case 'any_of': return `(${pat.items.map(it => compilePatternCondPy(it, target, bindings)).join(' or ')})`;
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
  const seenR = new Set<string>(), seenQ = new Set<string>();
  const pendingR: IrRule[] = [], pendingQ: IrQuery[] = [...rootQueries];
  for (const q of rootQueries) seenQ.add(q.name);
  const record = (node: IrExpr): void => {
    if (node.kind !== 'call') return;
    const nm = node.target.name;
    if ((node.target.kind === 'rule' || node.target.kind === 'grid') && ruleMap.has(nm) && !seenR.has(nm)) {
      seenR.add(nm); pendingR.push(ruleMap.get(nm)!);
    } else if (node.target.kind === 'query' && queryMap.has(nm) && !seenQ.has(nm)) {
      seenQ.add(nm); pendingQ.push(queryMap.get(nm)!);
    }
  };
  const walkPre = (pes: readonly IrPreEffect[]): void => {
    for (const pe of pes) {
      if (pe.kind === 'let_expr') visitIrExpr(pe.value, record);
      else if (pe.kind === 'refuse') { visitIrExpr(pe.condition, record); visitIrExpr(pe.errorExpr, record); }
      else if (pe.kind === 'create') { if (pe.when) visitIrExpr(pe.when, record); for (const f of pe.fields) visitIrExpr(f.value, record); }
      else if (pe.kind === 'create_each') { visitIrExpr(pe.iter, record); for (const f of pe.fields) visitIrExpr(f.value, record); }
      else if (pe.kind === 'choose') { if (pe.domain.kind === 'in') visitIrExpr(pe.domain.iter, record); if (pe.where) visitIrExpr(pe.where, record); }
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
      for (const br of r.body.branches) { if (br.condition) visitIrExpr(br.condition, record); visitIrOutcome(br.outcome, record); }
      if (r.body.otherwise) visitIrOutcome(r.body.otherwise, record);
    }
  }
  return {
    rules: irArea.rules.filter(r => !r.isGhost && seenR.has(r.name)),
    queries: irArea.queries.filter(q => seenQ.has(q.name)),
  };
}

/** Emits the `SimultaneousBatchBuilder` class supporting in-place create-then-update and `next_seq` rollback. */
export function emitBatchBuilderClass(lines: string[], meta: StoreAreaMeta): void {
  const batchCls = `${meta.pascalArea}MutationBatch`;
  const uniqueIdxEntries = meta.localEntities
    .map(e => {
      const us = e.indexes.filter(i => i.kind === 'unique').map(i => `(${JSON.stringify(i.name)}, (${i.fields.map(f => JSON.stringify(pySafeIdent(f))).join(', ')}${i.fields.length === 1 ? ',' : ''}))`);
      return us.length > 0 ? `${JSON.stringify(e.name)}: (${us.join(', ')}${us.length === 1 ? ',' : ''})` : null;
    })
    .filter((x): x is string => x !== null);
  const cacheKeyEntries = meta.localEntities.map(e => `${JSON.stringify(e.name)}: ${JSON.stringify(entityKeyStr(e.area, e.name))}`);
  lines.push(`
class SimultaneousBatchBuilder:
    """Pre-state snapshot cache and simultaneous WriteBatch builder."""
    _UNIQUE_INDEXES: dict[str, tuple[tuple[str, tuple[str, ...]], ...]] = {${uniqueIdxEntries.join(', ')}}
    _CACHE_KEYS: dict[str, str] = {${cacheKeyEntries.join(', ')}}

    def __init__(self, tx: ${meta.pascalArea}StoreTx) -> None:
        self.tx = tx
        self._row_cache: dict[tuple[str, Any], Any] = {}
        self._db_cache: dict[tuple[str, Any], Any] = {}
        self._state_cache: ${meta.stateRowClass} | None = None
        self._creates: dict[str, dict[Any, Any]] = {}
        self._updates: dict[str, dict[Any, tuple[Any, dict[str, Any]]]] = {}
        self._deletes: dict[str, dict[Any, Any]] = {}
        self._deleted_created: dict[str, set[Any]] = {}
        self._written_fields: set[tuple[str, Any, str]] = set()
        self._state_patch: dict[str, Any] = {}
        self._written_state: set[str] = set()
        self._seq_next: dict[str, int] = {}

    async def read_state(self) -> ${meta.stateRowClass}:
        if self._state_cache is None:
            self._state_cache = await self.tx.read_state()
        return self._state_cache

    def cache_row(self, cache_key: str, key: Any, row: Any) -> None:
        if (cache_key, key) not in self._db_cache:
            self._db_cache[(cache_key, key)] = row
        if (cache_key, key) not in self._row_cache:
            self._row_cache[(cache_key, key)] = row

    async def read_entity(self, entity: str, key: Any, loader: Callable[[], Awaitable[Any]], *, cache_key: str | None = None) -> Any:
        ck = (cache_key if cache_key is not None else entity, key)
        if ck not in self._row_cache:
            loaded = await loader()
            val0 = _MISSING if loaded is None else loaded
            self._db_cache[ck] = val0
            self._row_cache[ck] = val0
        val = self._row_cache[ck]
        return None if val is _MISSING else val

    def stage_create(self, entity: str, key: Any, row: Any) -> None:
        ent_creates = self._creates.setdefault(entity, {})
        if key in ent_creates:
            raise SpecUniqueConstraintError(f"Duplicate {entity} key {key!r}")
        ent_del_created = self._deleted_created.get(entity)
        if ent_del_created is not None:
            ent_del_created.discard(key)
        ent_creates[key] = row
        ck_prefix = self._CACHE_KEYS.get(entity, entity)
        self._row_cache[(ck_prefix, key)] = row

    def stage_update(self, entity: str, key: Any, field: str, value: Any, before_row: Any) -> None:
        wk = (entity, key, field)
        if wk in self._written_fields:
            raise DuplicateEffectWriteError(f"Duplicate write to {entity}[{key!r}].{field}")
        self._written_fields.add(wk)
        staged_creates = self._creates.get(entity)
        if staged_creates is not None and key in staged_creates:
            updated = _dc_replace(staged_creates[key], **{field: value})
            staged_creates[key] = updated
            ck_prefix = self._CACHE_KEYS.get(entity, entity)
            self._row_cache[(ck_prefix, key)] = updated
            return
        ent_upds = self._updates.setdefault(entity, {})
        if key not in ent_upds:
            ent_upds[key] = (before_row, {})
        ent_upds[key][1][field] = value

    def stage_delete(self, entity: str, key: Any, before_row: Any) -> None:
        ent_creates = self._creates.get(entity)
        if ent_creates is not None and key in ent_creates:
            del ent_creates[key]
            self._deleted_created.setdefault(entity, set()).add(key)
            ck_prefix = self._CACHE_KEYS.get(entity, entity)
            if (ck_prefix, key) in self._db_cache:
                self._row_cache[(ck_prefix, key)] = self._db_cache[(ck_prefix, key)]
            else:
                self._row_cache.pop((ck_prefix, key), None)
            return
        self._deletes.setdefault(entity, {})[key] = before_row

    def stage_state(self, field: str, value: Any) -> None:
        if field in self._written_state or field in self._seq_next:
            raise DuplicateEffectWriteError(f"Duplicate write to state.{field}")
        self._written_state.add(field)
        self._state_patch[field] = value

    async def next_seq(self, field: str) -> int:
        if field in self._written_state:
            raise DuplicateEffectWriteError(f"Cannot combine next_seq(state.{field}) with explicit write to state.{field}")
        if field not in self._seq_next:
            self._seq_next[field] = int(getattr(await self.read_state(), field))
        val = self._seq_next[field]
        self._seq_next[field] = val + 1
        return val

    def read_after_entity(self, entity: str, key: Any, before_row: Any) -> Any:
        if key in self._deletes.get(entity, {}) or key in self._deleted_created.get(entity, set()):
            return None
        if key in self._creates.get(entity, {}):
            return self._creates[entity][key]
        upd = self._updates.get(entity, {}).get(key)
        return _dc_replace(before_row, **upd[1]) if upd is not None and before_row is not None else before_row

    def read_after_state(self, before_state: ${meta.stateRowClass}) -> ${meta.stateRowClass}:
        merged = {**self._state_patch, **self._seq_next}
        return _dc_replace(before_state, **merged) if merged else before_state

    def has_mutations(self) -> bool:
        return bool(self._creates or self._updates or self._deletes or self._state_patch or self._seq_next)

    def build_batch(self) -> ${batchCls}:
        for entity, ent_creates in self._creates.items():
            ent_dels = self._deletes.get(entity, {})
            ent_upds = self._updates.get(entity, {})
            ck_prefix = self._CACHE_KEYS.get(entity, entity)
            for key in ent_creates:
                if key not in ent_dels and self._db_cache.get((ck_prefix, key), _MISSING) is not _MISSING:
                    raise SpecUniqueConstraintError(f"Duplicate {entity} key {key!r}")
            for idx_name, idx_fields in self._UNIQUE_INDEXES.get(entity, ()):
                seen_u: set[Any] = set()
                for (ck_ent, ek), er in self._db_cache.items():
                    if ck_ent != ck_prefix or er is _MISSING or ek in ent_dels or ek in ent_creates:
                        continue
                    eff = _dc_replace(er, **ent_upds[ek][1]) if ek in ent_upds else er
                    uval = tuple(getattr(eff, fn) for fn in idx_fields)
                    if uval in seen_u:
                        raise SpecUniqueConstraintError(f"Duplicate {entity}.{idx_name} unique value {uval!r}")
                    seen_u.add(uval)
                for eff in ent_creates.values():
                    uval = tuple(getattr(eff, fn) for fn in idx_fields)
                    if uval in seen_u:
                        raise SpecUniqueConstraintError(f"Duplicate {entity}.{idx_name} unique value {uval!r}")
                    seen_u.add(uval)
        st_patch = {**self._state_patch, **self._seq_next}
        return ${batchCls}(`);
  for (const ent of meta.localEntities) {
    const p = toPascal(ent.name);
    const eLit = JSON.stringify(ent.name);
    lines.push(
      `            create_${ent.snakeName}=tuple(${p}Create(row=r) for r in self._creates.get(${eLit}, {}).values()),`,
      `            update_${ent.snakeName}=tuple(${p}Update(key=k, before=b, patch=dict(pt), after=_dc_replace(b, **pt)) for k, (b, pt) in self._updates.get(${eLit}, {}).items()),`,
      `            delete_${ent.snakeName}=tuple(${p}Delete(key=k, before=b) for k, b in self._deletes.get(${eLit}, {}).items()),`,
    );
  }
  lines.push('            state_patch=st_patch if st_patch else None,', '        )', '', '');
}
