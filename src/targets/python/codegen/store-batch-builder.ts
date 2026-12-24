import { entityKeyStr, pySafeIdent, toPascal, type StoreAreaMeta } from './store-types.ts';

/** Emits the `SimultaneousBatchBuilder` class supporting in-place create-then-update and `next_seq` rollback. */
export function emitBatchBuilderClass(lines: string[], meta: StoreAreaMeta): void {
  const batchCls = `${meta.pascalArea}MutationBatch`;
  const uniqueIdxEntries = meta.localEntities
    .map(e => {
      const us = e.indexes
        .filter(i => i.kind === 'unique')
        .map(
          i =>
            `(${JSON.stringify(i.name)}, (${i.fields.map(f => JSON.stringify(pySafeIdent(f))).join(', ')}${i.fields.length === 1 ? ',' : ''}))`,
        );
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
