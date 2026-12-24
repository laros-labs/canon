import type { ProgramEnv } from '../../../core/env.ts';
import { formatDecimal } from '../../../core/eval/decimal.ts';
import { evalIrExpr } from '../../../core/eval/ir-exec.ts';
import type { CanonValue } from '../../../core/eval/values.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { entityKeyStr, pySafeIdent, toPascal, type StoreAreaMeta, type StoreEntityMeta } from './store-types.ts';

function formatPyTuple(items: readonly string[]): string {
  if (items.length === 0) return '()';
  return items.length === 1 ? `(${items[0]!},)` : `(${items.join(', ')})`;
}

/** Emits a Python literal expression matching an already-evaluated Core `CanonValue`. */
function emitCanonValueToPy(
  val: CanonValue,
  semType: SemType,
  helperNameByKey: ReadonlyMap<string, string>,
  storeNeeds: Set<string>,
): string {
  const u = unwrapType(semType);
  const rec = (v: CanonValue, t: SemType): string => emitCanonValueToPy(v, t, helperNameByKey, storeNeeds);
  switch (val.kind) {
    case 'unit': return 'None';
    case 'bool': return val.value ? 'True' : 'False';
    case 'int': return `${val.value}`;
    case 'timestamp':
    case 'duration': return `${val.ticks}`;
    case 'decimal': return `Decimal(${JSON.stringify(formatDecimal(val))})`;
    case 'string': return JSON.stringify(val.value);
    case 'enum':
    case 'lattice': return JSON.stringify(val.member);
    case 'option':
      return val.value === null ? 'None' : rec(val.value, u.kind === 'option' ? u.elem : { kind: 'unit' });
    case 'result': {
      const innerT: SemType = u.kind === 'result' ? (val.ok ? u.ok : u.err) : { kind: 'unit' };
      return `{"ok": ${val.ok ? 'True' : 'False'}, "value": ${rec(val.value, innerT)}}`;
    }
    case 'list': {
      const elT: SemType = u.kind === 'list' ? u.elem : { kind: 'unit' };
      return formatPyTuple(val.elements.map(el => rec(el, elT)));
    }
    case 'tuple':
      return formatPyTuple(val.elements.map((el, i) => rec(el, u.kind === 'tuple' ? (u.elems[i] ?? { kind: 'unit' }) : { kind: 'unit' })));
    case 'set': {
      const elT: SemType = u.kind === 'set' ? u.elem : { kind: 'unit' };
      const sorted = [...val.elements].sort((a, b) =>
        (a.kind === 'enum' || a.kind === 'lattice') && (b.kind === 'enum' || b.kind === 'lattice')
          ? a.ordinal - b.ordinal
          : 0,
      );
      return formatPyTuple(sorted.map(el => rec(el, elT)));
    }
    case 'map': {
      const kT: SemType = u.kind === 'map' ? u.key : { kind: 'unit' };
      const vT: SemType = u.kind === 'map' ? u.value : { kind: 'unit' };
      return formatPyTuple(val.entries.map(e => `(${rec(e.key, kT)}, ${rec(e.value, vT)})`));
    }
    case 'record': {
      const fMap = u.kind === 'record' ? u.fields : undefined;
      const cls = u.kind === 'record' && u.name !== undefined && u.area !== undefined ? helperNameByKey.get(entityKeyStr(u.area, u.name)) : undefined;
      if (cls !== undefined) {
        return `${cls}(${val.fields.map(f => `${pySafeIdent(f.name)}=${rec(f.value, fMap?.get(f.name) ?? { kind: 'unit' })}`).join(', ')})`;
      }
      return `{${val.fields.map(f => `${JSON.stringify(f.name)}: ${rec(f.value, fMap?.get(f.name) ?? { kind: 'unit' })}`).join(', ')}}`;
    }
    case 'interval': {
      storeNeeds.add('CanonInterval');
      const elT: SemType = u.kind === 'interval' ? u.elem : { kind: 'unit' };
      return `CanonInterval(start=${rec(val.start, elT)}, end=${rec(val.end, elT)})`;
    }
    case 'union': {
      storeNeeds.add('CanonVariant');
      const argTs = u.kind === 'union' ? (u.variants.get(val.variant) ?? []) : [];
      if (val.args.length === 0) return `CanonVariant(kind=${JSON.stringify(val.variant)})`;
      return `CanonVariant(kind=${JSON.stringify(val.variant)}, args=${formatPyTuple(val.args.map((a, i) => rec(a, argTs[i] ?? { kind: 'unit' })))})`;
    }
    default:
      throw new Error(`Unsupported evaluated state value kind "${val.kind}" in Python StorePort codegen`);
  }
}

function enumOrdName(t: import('../../../core/types.ts').SemType, helperNameByKey: ReadonlyMap<string, string>): string | null {
  const u = unwrapType(t);
  if (u.kind === 'enum' || u.kind === 'lattice') {
    const pyName = helperNameByKey.get(entityKeyStr(u.area, u.name));
    return pyName !== undefined ? `${pyName}_ORDINAL` : null;
  }
  if (u.kind === 'subset') {
    const pyName = helperNameByKey.get(entityKeyStr(u.parentEnum.area, u.parentEnum.name));
    return pyName !== undefined ? `${pyName}_ORDINAL` : null;
  }
  return null;
}

function emitEntityReadMethods(
  lines: string[],
  ent: StoreEntityMeta,
  tableExpr: string,
  helperNameByKey: ReadonlyMap<string, string>,
): void {
  const keyAttr = pySafeIdent(ent.keyField);
  lines.push(
    `    async def get_${ent.methodPrefix}_by_key(self, key: ${ent.keyPyType}) -> ${ent.rowClass} | None:`,
    `        return ${tableExpr}.get(key)`,
    '',
    `    async def list_all_${ent.methodPrefix}(self) -> tuple[${ent.rowClass}, ...]:`,
    `        return tuple(${tableExpr}[k] for k in sorted(${tableExpr}.keys()))`,
    '',
  );
  for (const idx of ent.indexes) {
    lines.push(
      `    async def ${idx.methodName}(self, query: ${idx.queryClass}) -> tuple[${ent.rowClass}, ...]:`,
      `        out: list[${ent.rowClass}] = []`,
      `        for _row in ${tableExpr}.values():`,
    );
    for (const col of idx.fields) {
      const colPy = pySafeIdent(col);
      const colMeta = ent.nonGhostFields.find(f => f.name === col);
      const ordMap = colMeta !== undefined ? enumOrdName(colMeta.field.type, helperNameByKey) : null;
      const lhs = ordMap !== null ? `${ordMap}[_val_${colPy}]` : `_val_${colPy}`;
      const rhs = ordMap !== null ? `${ordMap}[_bound]` : `_bound`;
      lines.push(
        `            _val_${colPy} = _row.${colPy}`,
        `            if not isinstance(query.${colPy}, _UnsetType) and _val_${colPy} != query.${colPy}:`,
        `                continue`,
        `            if query.${colPy}_in is not None and _val_${colPy} not in query.${colPy}_in:`,
        `                continue`,
        `            if query.${colPy}_range is not None:`,
        `                _rb = query.${colPy}_range`,
        `                if _rb.lower is not None:`,
        `                    _op, _bound = _rb.lower`,
        `                    if (_op == ">" and not (${lhs} > ${rhs})) or (_op == ">=" and not (${lhs} >= ${rhs})):`,
        `                        continue`,
        `                if _rb.upper is not None:`,
        `                    _op, _bound = _rb.upper`,
        `                    if (_op == "<" and not (${lhs} < ${rhs})) or (_op == "<=" and not (${lhs} <= ${rhs})):`,
        `                        continue`,
      );
    }
    lines.push(
      `            out.append(_row)`,
      `        out.sort(key=lambda _r: _r.${keyAttr})`,
      `        return tuple(out)`,
      '',
    );
  }
  for (const ac of ent.acyclics) {
    const fPy = pySafeIdent(ac.field);
    lines.push(
      `    async def ${ac.methodName}(self, keys: tuple[${ent.keyPyType}, ...], max_hops: int) -> dict[${ent.keyPyType}, ${ent.keyPyType} | None]:`,
      `        res: dict[${ent.keyPyType}, ${ent.keyPyType} | None] = {}`,
      `        _table = ${tableExpr}`,
      `        for _start in keys:`,
      `            if _start not in _table:`,
      `                res[_start] = None`,
      `                continue`,
      `            _cur = _start`,
      `            _visited = {_start}`,
      `            _hops = 0`,
      `            while True:`,
      `                _row = _table.get(_cur)`,
      `                if _row is None:`,
      `                    res[_start] = None`,
      `                    break`,
      `                _nxt = _row.${fPy}`,
      `                if _nxt is None:`,
      `                    res[_start] = _cur`,
      `                    break`,
      `                if _nxt in _visited:`,
      `                    res[_start] = None`,
      `                    break`,
      `                _hops += 1`,
      `                if _hops > max_hops:`,
      `                    res[_start] = None`,
      `                    break`,
      `                if _nxt not in _table:`,
      `                    res[_start] = None`,
      `                    break`,
      `                _visited.add(_nxt)`,
      `                _cur = _nxt`,
      `        return res`,
      '',
    );
  }
}

/** Emits `<area>_inmemory_canon.py` (zero-dep `InMemory<Area>StorePort` with `asyncio.Lock` & snapshot isolation). */
export function emitStoreInMemoryPy(meta: StoreAreaMeta, program: ProgramEnv): string {
  const helperNameByKey = new Map(meta.helperTypes.map(h => [h.key, h.pyName] as const));
  const initStoreNeeds = new Set<string>();
  let defaultStateLines: string[];
  if (meta.nonGhostStateFields.length === 0) {
    defaultStateLines = [`    return ${meta.stateRowClass}()`];
  } else {
    try {
      const evaluated = meta.nonGhostStateFields.map(sf => {
        const val = evalIrExpr(sf.field.init, new Map(), meta.irArea, meta.area, program, undefined, 0, undefined, sf.field.type);
        return `        ${sf.pyName}=${emitCanonValueToPy(val, sf.field.type, helperNameByKey, initStoreNeeds)},`;
      });
      defaultStateLines = [`    return ${meta.stateRowClass}(`, ...evaluated, '    )'];
    } catch {
      initStoreNeeds.clear();
      defaultStateLines = ['    raise RuntimeError("Default state requires explicit initial_state")'];
    }
  }
  const storeImports = [
    ...initStoreNeeds,
    'RangeBound',
    'SpecUniqueConstraintError',
    '_UnsetType',
    meta.stateRowClass,
    `${meta.pascalArea}MutationBatch`,
    `${meta.pascalArea}StoreTx`,
    ...meta.depEntities.flatMap(e => [e.rowClass, ...e.indexes.map(i => i.queryClass)]),
    ...meta.localEntities.flatMap(e => [e.rowClass, ...e.indexes.map(i => i.queryClass)]),
    ...meta.helperTypes.filter(h => h.sem.kind === 'record').map(h => h.pyName),
    ...meta.helperTypes.filter(h => h.sem.kind === 'enum' || h.sem.kind === 'lattice' || h.sem.kind === 'subset').map(h => `${h.pyName}_ORDINAL`),
  ];
  const uniqueImports = [...new Set(storeImports)];
  const lines: string[] = [
    `# Generated by Canon py-store emitter — do not edit.`,
    `# Area: ${meta.area.areaName} (InMemory StorePort)`,
    `from __future__ import annotations`,
    '',
    'import asyncio',
    'import copy',
    'from dataclasses import replace as _dc_replace',
    'from decimal import Decimal',
    'from typing import Any, Awaitable, Callable, Iterable, TypeVar',
    '',
    'try:',
    `    from .${meta.storeModuleName} import (`,
    ...uniqueImports.map(n => `        ${n},`),
    '    )',
    'except ImportError:',
    `    from ${meta.storeModuleName} import (`,
    ...uniqueImports.map(n => `        ${n},`),
    '    )',
    '',
    '_T = TypeVar("_T")',
    '',
    '',
    'def _default_state() -> ' + meta.stateRowClass + ':',
    ...defaultStateLines,
    '',
    '',
  ];

  // Transaction class
  lines.push(
    `class _InMemory${meta.pascalArea}StoreTx:`,
    '    def __init__(',
    '        self,',
    '        tables: dict[str, dict[Any, Any]],',
    `        state: ${meta.stateRowClass},`,
    '        dep_tables: dict[str, dict[str, dict[Any, Any]]],',
    '    ) -> None:',
    '        self._tables = tables',
    '        self._state = state',
    '        self._dep_tables = dep_tables',
    '        self._committed = False',
    '',
  );

  // Dep read-only methods
  for (const ent of meta.depEntities) {
    emitEntityReadMethods(
      lines,
      ent,
      `self._dep_tables.get(${JSON.stringify(ent.area)}, {}).get(${JSON.stringify(ent.name)}, {})`,
      helperNameByKey,
    );
  }
  // Local read methods
  for (const ent of meta.localEntities) {
    emitEntityReadMethods(lines, ent, `self._tables[${JSON.stringify(ent.name)}]`, helperNameByKey);
  }

  // read_state + apply_mutation_batch
  lines.push(
    `    async def read_state(self) -> ${meta.stateRowClass}:`,
    '        return self._state',
    '',
    `    async def apply_mutation_batch(self, batch: ${meta.pascalArea}MutationBatch) -> None:`,
    '        next_tables = {e: dict(rows) for e, rows in self._tables.items()}',
    '        next_state = self._state',
  );
  for (const ent of meta.localEntities) {
    const keyAttr = pySafeIdent(ent.keyField);
    const eLit = JSON.stringify(ent.name);
    lines.push(
      `        for _del in batch.delete_${ent.snakeName}:`,
      `            next_tables[${eLit}].pop(_del.key, None)`,
      `        for _cre in batch.create_${ent.snakeName}:`,
      `            _k = _cre.row.${keyAttr}`,
      `            if _k in next_tables[${eLit}]:`,
      `                raise SpecUniqueConstraintError(f"Duplicate key {_k!r} on entity ${ent.name}")`,
      `            next_tables[${eLit}][_k] = _cre.row`,
      `        for _upd in batch.update_${ent.snakeName}:`,
      `            if _upd.key not in next_tables[${eLit}]:`,
      `                raise SpecUniqueConstraintError(f"Missing row for key {_upd.key!r} on entity ${ent.name}")`,
      `            if _upd.after.${keyAttr} != _upd.key:`,
      `                raise SpecUniqueConstraintError(f"Cannot mutate key field ${ent.name}.${ent.keyField}")`,
      `            next_tables[${eLit}][_upd.key] = _upd.after`,
    );
    // Unique constraint checks
    for (const idx of ent.indexes) {
      if (idx.kind !== 'unique') continue;
      const tupExpr = `(${idx.fields.map(f => `_r.${pySafeIdent(f)}`).join(', ')}${idx.fields.length === 1 ? ',' : ''})`;
      lines.push(
        `        _seen_${ent.snakeName}_${idx.name}: set[Any] = set()`,
        `        for _r in next_tables[${eLit}].values():`,
        `            _uv = ${tupExpr}`,
        `            if _uv in _seen_${ent.snakeName}_${idx.name}:`,
        `                raise SpecUniqueConstraintError(f"Duplicate unique index ${ent.name}.${idx.name}: {_uv!r}")`,
        `            _seen_${ent.snakeName}_${idx.name}.add(_uv)`,
      );
    }
  }
  lines.push(
    '        if batch.state_patch is not None and len(batch.state_patch) > 0:',
    '            next_state = _dc_replace(next_state, **batch.state_patch)',
    '        self._tables = next_tables',
    '        self._state = next_state',
    '        self._committed = True',
    '',
    '',
  );

  // InMemory<Area>StorePort class
  const initTables = meta.localEntities.map(e => `${JSON.stringify(e.name)}: {}`).join(', ');
  lines.push(
    `class InMemory${meta.pascalArea}StorePort:`,
    `    """Zero-dependency in-memory StorePort for ${meta.area.areaName} with asyncio.Lock serialization."""`,
    '',
    '    def __init__(',
    '        self,',
    '        *,',
    '        deps: dict[str, Any] | None = None,',
    `        initial_state: ${meta.stateRowClass} | None = None,`,
    '    ) -> None:',
    '        self._lock = asyncio.Lock()',
    `        self._tables: dict[str, dict[Any, Any]] = {${initTables}}`,
    '        self._state = initial_state if initial_state is not None else _default_state()',
    '        self._deps: dict[str, Any] = dict(deps) if deps is not None else {}',
    '',
    '    async def _snapshot_deps(self) -> dict[str, dict[str, dict[Any, Any]]]:',
    '        out: dict[str, dict[str, dict[Any, Any]]] = {}',
    '        for dep_name, dep_store in self._deps.items():',
    '            if hasattr(dep_store, "inspect_raw"):',
    '                raw = dep_store.inspect_raw()',
    '                out[dep_name] = {e: dict(rows) for e, rows in raw.get("tables", {}).items()}',
    '            elif hasattr(dep_store, "transact"):',
    '                async def _read_dep(_dtx: Any) -> dict[str, dict[Any, Any]]:',
    '                    dt: dict[str, dict[Any, Any]] = {}',
  );
  // Populate via generic StoreTx fallback for declared dep entities
  const depByArea = new Map<string, StoreEntityMeta[]>();
  for (const de of meta.depEntities) {
    const arr = depByArea.get(de.area) ?? [];
    arr.push(de);
    depByArea.set(de.area, arr);
  }
  if (depByArea.size === 0) {
    lines.push('                    return dt');
  } else {
    for (const [depArea, ents] of depByArea) {
      lines.push(`                    if dep_name == ${JSON.stringify(depArea)}:`);
      for (const de of ents) {
        const keyAttr = pySafeIdent(de.keyField);
        lines.push(
          `                        if hasattr(_dtx, "list_all_${de.snakeName}"):`,
          `                            dt[${JSON.stringify(de.name)}] = {r.${keyAttr}: r for r in await _dtx.list_all_${de.snakeName}()}`,
        );
      }
    }
    lines.push('                    return dt');
  }
  lines.push(
    '                out[dep_name] = await dep_store.transact(_read_dep)',
    '        return out',
    '',
    '    async def transact(self, fn: Callable[[' + meta.pascalArea + 'StoreTx], Awaitable[_T]]) -> _T:',
    '        async with self._lock:',
    '            snap_tables = {e: dict(rows) for e, rows in self._tables.items()}',
    '            snap_state = self._state',
    '            dep_tables = await self._snapshot_deps()',
    `            tx = _InMemory${meta.pascalArea}StoreTx(snap_tables, snap_state, dep_tables)`,
    '            result = await fn(tx)',
    '            if tx._committed:',
    '                self._tables = tx._tables',
    '                self._state = tx._state',
    '            return result',
    '',
    '    def snapshot(self) -> dict[str, Any]:',
    '        return {',
    '            "tables": {e: copy.deepcopy(rows) for e, rows in self._tables.items()},',
    '            "state": copy.deepcopy(self._state),',
    '        }',
    '',
    '    def restore(self, snap: dict[str, Any]) -> None:',
    '        self._tables = {e: copy.deepcopy(snap["tables"].get(e, {})) for e in self._tables}',
    '        self._state = copy.deepcopy(snap["state"])',
    '',
    '    def inspect_raw(self) -> dict[str, Any]:',
    '        return {',
    '            "tables": {e: dict(rows) for e, rows in self._tables.items()},',
    '            "state": self._state,',
    '        }',
    '',
    '    def seed_rows(self, entity: str, rows: Iterable[Any]) -> None:',
    '        table = self._tables[entity]',
    '        key_fields = {' + meta.localEntities.map(e => `${JSON.stringify(e.name)}: ${JSON.stringify(pySafeIdent(e.keyField))}`).join(', ') + '}',
    '        kf = key_fields[entity]',
    '        for row in rows:',
    '            table[getattr(row, kf)] = row',
    '',
    `    def set_state(self, state: ${meta.stateRowClass}) -> None:`,
    '        self._state = state',
    '',
  );

  // Silence unused import warning cleanly
  void program;
  void toPascal;
  return lines.join('\n');
}
