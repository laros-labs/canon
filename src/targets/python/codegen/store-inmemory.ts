import type { ProgramEnv } from '../../../core/env.ts';
import type { IrExpr } from '../../../core/ir/types.ts';
import { unwrapType } from '../../../core/types.ts';
import { entityKeyStr, pySafeIdent, toPascal, type StoreAreaMeta, type StoreEntityMeta } from './store-types.ts';

/** Emits a simple Python literal/default initializer for constant state field expressions. */
function compileInitExpr(
  expr: IrExpr,
  meta: StoreAreaMeta,
  helperNameByKey: ReadonlyMap<string, string>,
): string {
  switch (expr.kind) {
    case 'unit':
    case 'none':
      return 'None';
    case 'bool':
      return expr.value ? 'True' : 'False';
    case 'int':
      return `${expr.value}`;
    case 'decimal': {
      const s = expr.raw;
      return `Decimal(${JSON.stringify(s)})`;
    }
    case 'string':
      return JSON.stringify(expr.value);
    case 'paren':
      return compileInitExpr(expr.inner, meta, helperNameByKey);
    case 'labeled':
      return compileInitExpr(expr.expr, meta, helperNameByKey);
    case 'unary':
      return expr.op === '-' ? `-(${compileInitExpr(expr.operand, meta, helperNameByKey)})` : `(not (${compileInitExpr(expr.operand, meta, helperNameByKey)}))`;
    case 'list_lit':
    case 'set_lit':
    case 'tuple_lit': {
      const els = expr.elements.map(e => compileInitExpr(e, meta, helperNameByKey));
      return els.length === 0 ? '()' : els.length === 1 ? `(${els[0]!},)` : `(${els.join(', ')})`;
    }
    case 'map_of':
      if (expr.entries.length === 0) return '()';
      return `(${expr.entries.map(e => `(${compileInitExpr(e.key, meta, helperNameByKey)}, ${compileInitExpr(e.value, meta, helperNameByKey)})`).join(', ')}${expr.entries.length === 1 ? ',' : ''})`;
    case 'ctor_ref':
      return expr.ctorKind === 'enum' || expr.ctorKind === 'lattice'
        ? JSON.stringify(expr.memberOrVariant)
        : `CanonVariant(kind=${JSON.stringify(expr.memberOrVariant)})`;
    case 'record_lit': {
      const u = unwrapType(expr.type);
      const cls = u.kind === 'record' && u.name !== undefined && u.area !== undefined ? helperNameByKey.get(entityKeyStr(u.area, u.name)) : undefined;
      if (cls !== undefined) {
        return `${cls}(${expr.fields.map(f => `${pySafeIdent(f.name)}=${compileInitExpr(f.value, meta, helperNameByKey)}`).join(', ')})`;
      }
      return `{${expr.fields.map(f => `${JSON.stringify(f.name)}: ${compileInitExpr(f.value, meta, helperNameByKey)}`).join(', ')}}`;
    }
    case 'call':
      if (expr.target.kind === 'builtin' && expr.target.name === 'map_empty') return '()';
      if (expr.target.kind === 'builtin' && expr.target.name === 'some' && expr.args[0] !== undefined) {
        return compileInitExpr(expr.args[0], meta, helperNameByKey);
      }
      if (expr.target.kind === 'union_variant') {
        const args = expr.args.map(a => compileInitExpr(a, meta, helperNameByKey));
        return args.length === 0
          ? `CanonVariant(kind=${JSON.stringify(expr.target.name)})`
          : `CanonVariant(kind=${JSON.stringify(expr.target.name)}, args=(${args.join(', ')}${args.length === 1 ? ',' : ''}))`;
      }
      return 'None';
    case 'builtin':
      if (expr.name === 'map_empty') return '()';
      if (expr.name === 'some' && expr.args[0] !== undefined) return compileInitExpr(expr.args[0], meta, helperNameByKey);
      return 'None';
    default:
      return defaultValueForType(expr.type);
  }
}

function defaultValueForType(t: import('../../../core/types.ts').SemType): string {
  const u = unwrapType(t);
  switch (u.kind) {
    case 'bool':
      return 'False';
    case 'int':
    case 'timestamp':
    case 'duration':
      return '0';
    case 'decimal':
      return 'Decimal("0")';
    case 'string':
      return '""';
    case 'list':
    case 'set':
    case 'map':
    case 'tuple':
      return '()';
    case 'enum':
    case 'lattice':
      return u.members.length > 0 ? JSON.stringify(u.members[0]!) : '""';
    default:
      return 'None';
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
  const storeImports = [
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
  ];
  if (meta.nonGhostStateFields.length === 0) {
    lines.push(`    return ${meta.stateRowClass}()`);
  } else {
    lines.push(`    return ${meta.stateRowClass}(`);
    for (const sf of meta.nonGhostStateFields) {
      const initCode = compileInitExpr(sf.field.init, meta, helperNameByKey);
      lines.push(`        ${sf.pyName}=${initCode},`);
    }
    lines.push('    )');
  }
  lines.push('', '');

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
