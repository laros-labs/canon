import type { AreaEnv, ProgramEnv } from '../../../core/env.ts';
import type { IrArea, IrStateField } from '../../../core/ir/types.ts';
import { compareCodePoints } from '../../../core/tokens.ts';
import { unwrapType, type EntityAcyclicInfo, type EntityIndexInfo, type SemEntityField, type SemType } from '../../../core/types.ts';
import { entityKeyStr, pySafeIdent, pySafeStem, toPascal, toSnake } from '../shared/idents.ts';

export { entityKeyStr, pySafeIdent, pySafeStem, toPascal, toSnake };

export type EntitySem = Extract<SemType, { kind: 'entity' }>;
export interface StoreFieldMeta {
  readonly name: string;
  readonly pyName: string;
  readonly field: SemEntityField;
}
export interface StoreStateFieldMeta {
  readonly name: string;
  readonly pyName: string;
  readonly field: IrStateField;
}
export interface StoreHelperType {
  readonly key: string;
  readonly name: string;
  readonly pyName: string;
  readonly area: string;
  readonly sem: SemType;
}

export interface StoreEntityMeta {
  readonly area: string;
  readonly name: string;
  readonly isLocal: boolean;
  readonly rowClass: string;
  readonly snakeName: string;
  readonly methodPrefix: string;
  readonly keyField: string;
  readonly keyType: SemType;
  readonly keyPyType: string;
  readonly sem: EntitySem;
  readonly nonGhostFields: readonly StoreFieldMeta[];
  readonly ghostFields: readonly StoreFieldMeta[];
  readonly indexes: readonly (EntityIndexInfo & { readonly queryClass: string; readonly methodName: string })[];
  readonly acyclics: readonly (EntityAcyclicInfo & { readonly methodName: string })[];
}

export interface StoreAreaMeta {
  readonly area: AreaEnv;
  readonly irArea: IrArea;
  readonly unstrippedIrArea: IrArea;
  readonly stem: string;
  readonly pascalArea: string;
  readonly stateRowClass: string;
  readonly stateGhostClass: string;
  readonly stateOracleClass: string;
  readonly localEntities: readonly StoreEntityMeta[];
  readonly depEntities: readonly StoreEntityMeta[];
  readonly depAreas: readonly string[];
  readonly allEntitiesByKey: ReadonlyMap<string, StoreEntityMeta>;
  readonly nonGhostStateFields: readonly StoreStateFieldMeta[];
  readonly ghostStateFields: readonly StoreStateFieldMeta[];
  readonly hasAnyGhost: boolean;
  readonly helperTypes: readonly StoreHelperType[];
  readonly storeModuleName: string;
  readonly commandsModuleName: string;
  readonly inmemoryModuleName: string;
  readonly adapterHooksModuleName: string;
  readonly storeFileName: string;
  readonly commandsFileName: string;
  readonly inmemoryFileName: string;
  readonly adapterHooksFileName: string;
}

export function resolveStoreFileNames(areaName: string, fileSuffix = '_store_canon.py') {
  const stem = pySafeStem(areaName);
  const tail = fileSuffix.startsWith('_store') ? fileSuffix.slice('_store'.length) : fileSuffix;
  const storeFileName = fileSuffix.startsWith('_store') ? `${stem}_store${tail}` : `${stem}${fileSuffix}`;
  const commandsFileName = `${stem}_commands${tail}`;
  const inmemoryFileName = `${stem}_inmemory${tail}`;
  const adapterHooksFileName = `${stem}_adapter_hooks${tail}`;
  const mod = (f: string) => f.replace(/\.py$/, '');
  return {
    storeFileName,
    commandsFileName,
    inmemoryFileName,
    adapterHooksFileName,
    storeModuleName: mod(storeFileName),
    commandsModuleName: mod(commandsFileName),
    inmemoryModuleName: mod(inmemoryFileName),
    adapterHooksModuleName: mod(adapterHooksFileName),
  };
}

export function pyStoreType(
  t: SemType,
  _program: ProgramEnv,
  helperNameByKey: ReadonlyMap<string, string>,
  mode: 'physical' | 'oracle' = 'physical',
): string {
  const u = unwrapType(t);
  switch (u.kind) {
    case 'unit':
      return 'None';
    case 'bool':
      return 'bool';
    case 'int':
    case 'timestamp':
    case 'duration':
      return 'int';
    case 'decimal':
      return 'Decimal';
    case 'string':
    case 'atom':
    case 'opaque':
    case 'enum':
    case 'subset':
    case 'lattice':
      return 'str';
    case 'bytes':
      return 'bytes';
    case 'never':
    case 'error':
    case 'any_result':
    case 'type_param':
    case 'state':
      return 'Any';
    case 'result':
      return 'dict[str, Any]';
    case 'union':
      return 'CanonVariant';
    case 'interval':
      return `CanonInterval[${pyStoreType(u.elem, _program, helperNameByKey, mode)}]`;
    case 'option':
      return `${pyStoreType(u.elem, _program, helperNameByKey, mode)} | None`;
    case 'list':
    case 'set':
      return `tuple[${pyStoreType(u.elem, _program, helperNameByKey, mode)}, ...]`;
    case 'tuple':
      return u.elems.length === 0 ? 'tuple[()]' : `tuple[${u.elems.map(e => pyStoreType(e, _program, helperNameByKey, mode)).join(', ')}]`;
    case 'map':
      return `tuple[tuple[${pyStoreType(u.key, _program, helperNameByKey, mode)}, ${pyStoreType(u.value, _program, helperNameByKey, mode)}], ...]`;
    case 'entity':
      if (mode === 'oracle' || u.keyField === undefined) return 'str';
      return u.fields.has(u.keyField) ? pyStoreType(u.fields.get(u.keyField)!.type, _program, helperNameByKey, 'physical') : 'str';
    case 'record':
      return u.name !== undefined && u.area !== undefined
        ? (helperNameByKey.get(entityKeyStr(u.area, u.name)) ?? toPascal(u.name))
        : 'dict[str, Any]';
    case 'refined':
      return u.base === 'int' ? 'int' : 'str';
    case 'refined_alias':
      return pyStoreType(u.base, _program, helperNameByKey, mode);
  }
}

function collectHelperTypes(
  area: AreaEnv,
  localEntities: readonly EntitySem[],
  depEntities: readonly EntitySem[],
  stateFields: readonly IrStateField[],
): StoreHelperType[] {
  const seen = new Map<string, StoreHelperType>();
  const visitedSem = new Set<SemType>();
  const usedNames = new Set<string>();
  const register = (a: string, name: string, sem: SemType): boolean => {
    const k = entityKeyStr(a, name);
    if (seen.has(k)) return false;
    let pyName = toPascal(name);
    if (usedNames.has(pyName)) pyName = `${toPascal(a)}${pyName}`;
    while (usedNames.has(pyName)) pyName += '_';
    usedNames.add(pyName);
    seen.set(k, { key: k, name, pyName, area: a, sem });
    return true;
  };
  const visit = (t: SemType): void => {
    const u = unwrapType(t);
    if (u.kind === 'option' || u.kind === 'list' || u.kind === 'set' || u.kind === 'interval') return visit(u.elem);
    if (u.kind === 'result') {
      visit(u.ok);
      return visit(u.err);
    }
    if (u.kind === 'map') {
      visit(u.key);
      return visit(u.value);
    }
    if (u.kind === 'tuple') {
      for (const e of u.elems) visit(e);
      return;
    }
    if (u.kind === 'record') {
      if (u.name !== undefined && u.area !== undefined && !register(u.area, u.name, u)) return;
      for (const ft of u.fields.values()) visit(ft);
      return;
    }
    if (u.kind === 'enum' || u.kind === 'lattice' || u.kind === 'subset') {
      register(u.area, u.name, u);
      if (u.kind === 'subset') {
        const pArea = area.areaName === u.parentEnum.area ? area : undefined;
        const pEntry = pArea?.types.get(u.parentEnum.name) ?? area.importedTypes.get(u.parentEnum.name);
        if (pEntry !== undefined) {
          const pSem = unwrapType(pEntry.semType);
          if (pSem.kind === 'enum') register(pSem.area, pSem.name, pSem);
        }
      }
      return;
    }
    if (u.kind === 'union') {
      if (visitedSem.has(u)) return;
      visitedSem.add(u);
      for (const ats of u.variants.values()) for (const at of ats) visit(at);
    }
  };
  for (const e of [...localEntities, ...depEntities]) for (const f of e.fields.values()) visit(f.type);
  for (const sf of stateFields) visit(sf.type);
  for (const t of area.types.values()) {
    const u = unwrapType(t.semType);
    if (u.kind === 'record' || u.kind === 'enum' || u.kind === 'lattice' || u.kind === 'subset') visit(u);
  }
  const ordered: StoreHelperType[] = [],
    visited = new Set<string>(),
    visiting = new Set<string>();
  const dfs = (item: StoreHelperType): void => {
    if (visited.has(item.key) || visiting.has(item.key)) return;
    visiting.add(item.key);
    if (item.sem.kind === 'record') {
      for (const ft of item.sem.fields.values()) {
        const fu = unwrapType(ft);
        if (fu.kind === 'record' && fu.name !== undefined && fu.area !== undefined) {
          const dep = seen.get(entityKeyStr(fu.area, fu.name));
          if (dep !== undefined) dfs(dep);
        }
      }
    }
    visiting.delete(item.key);
    visited.add(item.key);
    ordered.push(item);
  };
  for (const item of seen.values()) dfs(item);
  return ordered;
}

function buildEntityMeta(
  sem: EntitySem,
  isLocal: boolean,
  program: ProgramEnv,
  helperNameByKey: ReadonlyMap<string, string>,
): StoreEntityMeta {
  const keyField = sem.keyField!,
    keyType = sem.fields.get(keyField)!.type;
  const snakeName = toSnake(sem.name),
    depPrefix = isLocal ? '' : `${toSnake(sem.area)}_`;
  const rowClass = isLocal ? `${toPascal(sem.name)}Row` : `${toPascal(sem.area)}${toPascal(sem.name)}Row`;
  const nonGhostFields: StoreFieldMeta[] = [],
    ghostFields: StoreFieldMeta[] = [];
  for (const [fn, fd] of sem.fields) (fd.isGhost ? ghostFields : nonGhostFields).push({ name: fn, pyName: pySafeIdent(fn), field: fd });
  const indexes = (sem.indexes ?? []).map(idx => ({
    ...idx,
    queryClass: `${isLocal ? '' : toPascal(sem.area)}${toPascal(sem.name)}${toPascal(idx.name)}Query`,
    methodName: `find_${depPrefix}${snakeName}_${toSnake(idx.name)}`,
  }));
  const acyclics = (sem.acyclics ?? []).map(ac => ({
    ...ac,
    methodName: `resolve_${depPrefix}${snakeName}_terminal_by_${toSnake(ac.field)}`,
  }));
  return {
    area: sem.area,
    name: sem.name,
    isLocal,
    rowClass,
    snakeName,
    methodPrefix: `${depPrefix}${snakeName}`,
    keyField,
    keyType,
    keyPyType: pyStoreType(keyType, program, helperNameByKey, 'physical'),
    sem,
    nonGhostFields,
    ghostFields,
    indexes,
    acyclics,
  };
}

/** Collects all declaration-derived metadata needed across the 4 Python StorePort modules for one area. */
export function collectStoreAreaMeta(
  area: AreaEnv,
  strippedIrArea: IrArea,
  unstrippedIrArea: IrArea,
  program: ProgramEnv,
  fileSuffix?: string,
): StoreAreaMeta {
  const localSems: EntitySem[] = [];
  for (const t of area.types.values()) {
    if (t.area !== area.areaName) continue;
    const u = unwrapType(t.semType);
    if (u.kind === 'entity' && u.keyField !== undefined) localSems.push(u);
  }
  localSems.sort((a, b) => compareCodePoints(a.name, b.name));

  // Cross-area entities strictly from `use <dep>::{Entity}` where `dep` is in `readsAreas`.
  const depSeen = new Set<string>(),
    depSems: EntitySem[] = [],
    depAreasSet = new Set<string>();
  for (const u of area.spec.uses) {
    if (u.area.name === area.areaName || !area.readsAreas.has(u.area.name)) continue;
    const depArea = program.areas.get(u.area.name);
    if (depArea === undefined) continue;
    for (const sym of u.symbols) {
      const te = depArea.types.get(sym.name);
      if (te === undefined) continue;
      const sem = unwrapType(te.semType);
      if (sem.kind === 'entity' && sem.keyField !== undefined) {
        const k = entityKeyStr(sem.area, sem.name);
        if (!depSeen.has(k)) {
          depSeen.add(k);
          depSems.push(sem);
          depAreasSet.add(sem.area);
        }
      }
    }
  }
  depSems.sort((a, b) => compareCodePoints(a.area, b.area) || compareCodePoints(a.name, b.name));

  const helperTypes = collectHelperTypes(area, localSems, depSems, unstrippedIrArea.stateFields);
  const helperNameByKey = new Map(helperTypes.map(h => [h.key, h.pyName] as const));
  const localEntities = localSems.map(s => buildEntityMeta(s, true, program, helperNameByKey));
  const depEntities = depSems.map(s => buildEntityMeta(s, false, program, helperNameByKey));
  const allEntitiesByKey = new Map<string, StoreEntityMeta>();
  for (const e of [...localEntities, ...depEntities]) allEntitiesByKey.set(entityKeyStr(e.area, e.name), e);

  const nonGhostStateFields = unstrippedIrArea.stateFields
    .filter(sf => !sf.isGhost)
    .map(sf => ({ name: sf.name, pyName: pySafeIdent(sf.name), field: sf }));
  const ghostStateFields = unstrippedIrArea.stateFields
    .filter(sf => sf.isGhost)
    .map(sf => ({ name: sf.name, pyName: pySafeIdent(sf.name), field: sf }));
  const pascalArea = toPascal(area.areaName);
  return {
    area,
    irArea: strippedIrArea,
    unstrippedIrArea,
    stem: pySafeStem(area.areaName),
    pascalArea,
    stateRowClass: `${pascalArea}StateRow`,
    stateGhostClass: `${pascalArea}StateGhostFields`,
    stateOracleClass: `${pascalArea}OracleStateRow`,
    localEntities,
    depEntities,
    depAreas: [...depAreasSet].sort(compareCodePoints),
    allEntitiesByKey,
    nonGhostStateFields,
    ghostStateFields,
    hasAnyGhost: ghostStateFields.length > 0 || localEntities.some(e => e.ghostFields.length > 0),
    helperTypes,
    ...resolveStoreFileNames(area.areaName, fileSuffix),
  };
}

/** Topologically sorts local entities by non-acyclic FK references (acyclic self-FKs are broken for 2-phase hydration). */
export function topoSortEntities(entities: readonly StoreEntityMeta[]): readonly StoreEntityMeta[] {
  const byName = new Map(entities.map(e => [e.name, e] as const));
  const ordered: StoreEntityMeta[] = [],
    visited = new Set<string>(),
    visiting = new Set<string>();
  const collectDeps = (t: SemType, out: Set<string>, ownerArea: string, seenSem: Set<SemType> = new Set()): void => {
    if (seenSem.has(t)) return;
    seenSem.add(t);
    const u = unwrapType(t);
    if (u !== t) {
      if (seenSem.has(u)) return;
      seenSem.add(u);
    }
    if (u.kind === 'entity' && u.area === ownerArea) {
      out.add(u.name);
      return;
    }
    if (u.kind === 'option' || u.kind === 'list' || u.kind === 'set' || u.kind === 'interval') collectDeps(u.elem, out, ownerArea, seenSem);
    else if (u.kind === 'tuple') for (const el of u.elems) collectDeps(el, out, ownerArea, seenSem);
    else if (u.kind === 'record') for (const ft of u.fields.values()) collectDeps(ft, out, ownerArea, seenSem);
    else if (u.kind === 'map') {
      collectDeps(u.key, out, ownerArea, seenSem);
      collectDeps(u.value, out, ownerArea, seenSem);
    }
  };
  const dfs = (ent: StoreEntityMeta): void => {
    if (visited.has(ent.name) || visiting.has(ent.name)) return;
    visiting.add(ent.name);
    const acyclicFields = new Set(ent.acyclics.map(a => a.field)),
      deps = new Set<string>();
    for (const f of ent.nonGhostFields) if (!acyclicFields.has(f.name)) collectDeps(f.field.type, deps, ent.area);
    for (const depName of deps)
      if (depName !== ent.name) {
        const dep = byName.get(depName);
        if (dep !== undefined) dfs(dep);
      }
    visiting.delete(ent.name);
    visited.add(ent.name);
    ordered.push(ent);
  };
  for (const e of entities) dfs(e);
  return ordered;
}

const PY_STORE_PREAMBLE = `from __future__ import annotations

from dataclasses import dataclass
from decimal import Decimal
from typing import Any, Awaitable, Callable, Generic, Protocol, TypeVar

_T = TypeVar("_T")


class SpecPreconditionError(Exception):
    """Raised when a command or query requires clause fails."""


class SpecUniqueConstraintError(Exception):
    """Raised when a key or unique index constraint is violated."""


class DuplicateEffectWriteError(Exception):
    """Raised when a simultaneous WriteBatch writes the same field twice."""


class SpecDanglingReferenceError(ValueError):
    """Raised when a post-state FK references a non-existent or destroyed entity."""


class SpecAcyclicConstraintError(ValueError):
    """Raised when an acyclic self-FK introduces a cycle or exceeds max_hops."""


class _UnsetType:
    """Sentinel distinguishing omitted index query fields from explicit None."""
    def __repr__(self) -> str:
        return "UNSET"


_UNSET = _UnsetType()


@dataclass(frozen=True, slots=True)
class RangeBound(Generic[_T]):
    """Lower/upper range bound tuple: (op, value) where op is >, >=, <, or <=."""
    lower: tuple[str, _T] | None = None
    upper: tuple[str, _T] | None = None


@dataclass(frozen=True, slots=True)
class CanonVariant:
    kind: str
    args: tuple[Any, ...] = ()


@dataclass(frozen=True, slots=True)
class CanonInterval(Generic[_T]):
    start: _T
    end: _T
`;

function emitEntityRowAndQueries(
  lines: string[],
  ent: StoreEntityMeta,
  program: ProgramEnv,
  helperNameByKey: ReadonlyMap<string, string>,
): void {
  lines.push('@dataclass(frozen=True, slots=True)', `class ${ent.rowClass}:`);
  if (ent.nonGhostFields.length === 0) lines.push('    pass');
  else
    for (const f of ent.nonGhostFields) lines.push(`    ${f.pyName}: ${pyStoreType(f.field.type, program, helperNameByKey, 'physical')}`);
  lines.push('');
  for (const idx of ent.indexes) {
    lines.push('@dataclass(frozen=True, slots=True)', `class ${idx.queryClass}:`);
    for (const col of idx.fields) {
      const fEntry = ent.nonGhostFields.find(f => f.name === col);
      const colT = fEntry !== undefined ? pyStoreType(fEntry.field.type, program, helperNameByKey, 'physical') : 'Any';
      const colPy = pySafeIdent(col);
      lines.push(
        `    ${colPy}: ${colT} | _UnsetType = _UNSET`,
        `    ${colPy}_in: tuple[${colT}, ...] | frozenset[${colT}] | list[${colT}] | None = None`,
        `    ${colPy}_range: RangeBound[${colT}] | None = None`,
      );
    }
    lines.push('');
  }
}

function emitTxEntityMethods(lines: string[], ent: StoreEntityMeta): void {
  lines.push(`    async def get_${ent.methodPrefix}_by_key(self, key: ${ent.keyPyType}) -> ${ent.rowClass} | None: ...`);
  for (const idx of ent.indexes)
    lines.push(`    async def ${idx.methodName}(self, query: ${idx.queryClass}) -> tuple[${ent.rowClass}, ...]: ...`);
  lines.push(`    async def list_all_${ent.methodPrefix}(self) -> tuple[${ent.rowClass}, ...]: ...`);
  for (const ac of ent.acyclics) {
    lines.push(
      `    async def ${ac.methodName}(self, keys: tuple[${ent.keyPyType}, ...], max_hops: int) -> dict[${ent.keyPyType}, ${ent.keyPyType} | None]: ...`,
    );
  }
}

/** Emits `<area>_store_canon.py` (100% declaration-derived, ghost-erased, zero external deps). */
export function emitStoreTypesPy(meta: StoreAreaMeta, program: ProgramEnv): string {
  const helperNameByKey = new Map(meta.helperTypes.map(h => [h.key, h.pyName] as const));
  const lines: string[] = [
    `# Generated by Canon py-store emitter — do not edit.`,
    `# Area: ${meta.area.areaName} (StorePort types & Protocol)`,
    PY_STORE_PREAMBLE,
    '',
  ];
  for (const ht of meta.helperTypes) {
    if (ht.sem.kind === 'enum' || ht.sem.kind === 'lattice' || ht.sem.kind === 'subset') {
      const mems = ht.sem.members.map(m => JSON.stringify(m)).join(', ');
      const ords = ht.sem.members.map((m, i) => `${JSON.stringify(m)}: ${i}`).join(', ');
      lines.push(
        `${ht.pyName}_MEMBERS: tuple[str, ...] = (${mems}${ht.sem.members.length === 1 ? ',' : ''})`,
        `${ht.pyName}_ORDINAL: dict[str, int] = {${ords}}`,
      );
      if (ht.sem.kind === 'lattice') {
        if (ht.sem.members.length > 0) {
          lines.push(`${ht.pyName}_BOTTOM: str = ${JSON.stringify(ht.sem.members[ht.sem.bottomOrdinal ?? 0])}`);
        }
        const fmtMat = (mat: readonly (readonly number[])[]): string =>
          `(${mat.map(row => `(${row.join(', ')}${row.length === 1 ? ',' : ''})`).join(', ')}${mat.length === 1 ? ',' : ''})`;
        if (ht.sem.joinMatrix !== undefined) {
          lines.push(`${ht.pyName}_JOIN: tuple[tuple[int, ...], ...] = ${fmtMat(ht.sem.joinMatrix)}`);
        }
        if (ht.sem.meetMatrix !== undefined) {
          lines.push(`${ht.pyName}_MEET: tuple[tuple[int, ...], ...] = ${fmtMat(ht.sem.meetMatrix)}`);
        }
      }
      lines.push('');
    } else if (ht.sem.kind === 'record') {
      lines.push('@dataclass(frozen=True, slots=True)', `class ${ht.pyName}:`);
      if (ht.sem.fields.size === 0) lines.push('    pass');
      else
        for (const [fn, ft] of ht.sem.fields)
          lines.push(`    ${pySafeIdent(fn)}: ${pyStoreType(ft, program, helperNameByKey, 'physical')}`);
      lines.push('');
    }
  }
  lines.push('@dataclass(frozen=True, slots=True)', `class ${meta.stateRowClass}:`);
  if (meta.nonGhostStateFields.length === 0) lines.push('    pass');
  else
    for (const sf of meta.nonGhostStateFields)
      lines.push(`    ${sf.pyName}: ${pyStoreType(sf.field.type, program, helperNameByKey, 'physical')}`);
  lines.push('');
  for (const ent of [...meta.depEntities, ...meta.localEntities]) emitEntityRowAndQueries(lines, ent, program, helperNameByKey);
  for (const ent of meta.localEntities) {
    const p = toPascal(ent.name);
    lines.push(
      `@dataclass(frozen=True, slots=True)\nclass ${p}Create:\n    row: ${ent.rowClass}\n`,
      `@dataclass(frozen=True, slots=True)\nclass ${p}Update:\n    key: ${ent.keyPyType}\n    before: ${ent.rowClass}\n    patch: dict[str, Any]\n    after: ${ent.rowClass}\n`,
      `@dataclass(frozen=True, slots=True)\nclass ${p}Delete:\n    key: ${ent.keyPyType}\n    before: ${ent.rowClass}\n`,
    );
  }
  lines.push('@dataclass(frozen=True, slots=True)', `class ${meta.pascalArea}MutationBatch:`);
  for (const ent of meta.localEntities) {
    const p = toPascal(ent.name);
    lines.push(
      `    create_${ent.snakeName}: tuple[${p}Create, ...] = ()`,
      `    update_${ent.snakeName}: tuple[${p}Update, ...] = ()`,
      `    delete_${ent.snakeName}: tuple[${p}Delete, ...] = ()`,
    );
  }
  lines.push('    state_patch: dict[str, Any] | None = None', '', `class ${meta.pascalArea}StoreTx(Protocol):`);
  for (const ent of [...meta.depEntities, ...meta.localEntities]) emitTxEntityMethods(lines, ent);
  lines.push(
    `    async def read_state(self) -> ${meta.stateRowClass}: ...`,
    `    async def apply_mutation_batch(self, batch: ${meta.pascalArea}MutationBatch) -> None: ...`,
    '',
    `class ${meta.pascalArea}StorePort(Protocol):`,
    `    async def transact(self, fn: Callable[[${meta.pascalArea}StoreTx], Awaitable[_T]]) -> _T: ...`,
    '',
  );
  return lines.join('\n');
}
