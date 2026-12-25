/**
 * Modular cross-area import catalog, reachability pruning, and Python import emitter
 * for `py-pydantic` (Wave 4B Laros Bugs 1–3 parity).
 *
 * Pure module: zero `node:` / `bun:` imports.
 */

import type { AreaEnv, ProgramEnv } from '../../../core/env.ts';
import type { IrProgram } from '../../../core/ir/types.ts';
import { buildNameTables, type OrderedTypeEntry } from '../../../core/ir/name-tables.ts';
import { relativePosixPath, toPosixPath } from '../../../core/paths.ts';
import { unwrapType } from '../../../core/types.ts';
import { PY_KEYWORDS, pyTypeKey } from './context.ts';
import { collectTypeDeps, topoSortPydanticTypes } from './pydantic-types.ts';

export const PYDANTIC_RESERVED_NAMES: readonly string[] = [
  'BaseModel',
  'ConfigDict',
  'Field',
  'AfterValidator',
  'BeforeValidator',
  'WrapValidator',
  'TypeAdapter',
  'model_validator',
  'PydanticCustomError',
];

export interface PydanticPeerAreaEntry {
  readonly areaName: string;
  readonly outDir: string;
  readonly moduleStem: string;
  readonly exportedKeys: ReadonlySet<string>;
  readonly ownerPyNameByKey: ReadonlyMap<string, string>;
}

export interface PydanticPeerCatalog {
  readonly byArea: ReadonlyMap<string, PydanticPeerAreaEntry>;
}

const PY_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Normalizes a relative directory path to clean POSIX form (`""` for root). */
export function normalizePyDir(raw: string): string {
  const clean = toPosixPath(raw)
    .replace(/^(\.\/)+/, '')
    .replace(/\/+$/, '');
  return clean === '.' ? '' : clean;
}

/** Collects `pub` type declaration names for an area. */
export function collectPubTypeNames(area: AreaEnv): ReadonlySet<string> {
  const pub = new Set<string>();
  for (const d of area.spec.decls) {
    if ((d.kind === 'TypeDecl' || d.kind === 'RecordDecl' || d.kind === 'EnumDecl' || d.kind === 'LatticeDecl') && d.isPub === true) {
      pub.add(d.name.name);
    }
  }
  return pub;
}

/** Maps record type keys to referenced alias type keys used by `collectNamedFieldAliasMap`. */
export function collectRecordFieldAliasKeys(area: AreaEnv, program: ProgramEnv): ReadonlyMap<string, ReadonlySet<string>> {
  const out = new Map<string, Set<string>>();
  for (const a of [area, ...program.areaOrder]) {
    for (const d of a.spec.decls) {
      if (d.kind !== 'RecordDecl') continue;
      const rKey = pyTypeKey(a.areaName, d.name.name);
      const keys = new Set<string>();
      for (const f of d.fields) {
        if (f.type.kind === 'named' && !f.type.optional && f.type.typeArgs.length === 0) {
          const refArea = f.type.ref.area?.name ?? a.areaName;
          const refName = f.type.ref.name.name;
          const target = (program.areas.get(refArea) ?? a).types.get(refName);
          if (target?.isAlias) keys.add(pyTypeKey(refArea, refName));
        }
      }
      if (keys.size > 0) out.set(rKey, keys);
    }
  }
  return out;
}

/** Builds a cross-area peer catalog of emitted Pydantic modules and their exported Python symbols. */
export function buildPydanticPeerCatalog(
  program: ProgramEnv,
  irProgram: IrProgram,
  resolveAreaOutDir: (areaName: string) => string,
  resolveAreaFileName: (areaName: string) => string,
  pubOnly?: boolean,
): PydanticPeerCatalog {
  const byArea = new Map<string, PydanticPeerAreaEntry>();
  for (const area of program.areaOrder) {
    const irArea = irProgram.areas.get(area.areaName)!;
    const tables = buildNameTables(area, program, irArea, PY_KEYWORDS);
    const ordered = topoSortPydanticTypes(tables.orderedTypes);
    const pubNames = collectPubTypeNames(area);
    const enforcePubOnly = pubOnly === true || (pubOnly === undefined && pubNames.size > 0);
    const usedNames = new Set<string>(PYDANTIC_RESERVED_NAMES);
    const exportedKeys = new Set<string>();
    const ownerPyNameByKey = new Map<string, string>();
    for (const td of ordered) {
      if (td.areaName !== area.areaName) continue;
      if (enforcePubOnly && !pubNames.has(td.origName)) continue;
      let finalName = td.tsName;
      while (usedNames.has(finalName)) finalName = `${finalName}_`;
      usedNames.add(finalName);
      exportedKeys.add(td.key);
      ownerPyNameByKey.set(td.key, finalName);
    }
    const fileName = resolveAreaFileName(area.areaName);
    const moduleStem = fileName.replace(/\.py$/, '');
    byArea.set(area.areaName, {
      areaName: area.areaName,
      outDir: normalizePyDir(resolveAreaOutDir(area.areaName)),
      moduleStem,
      exportedKeys,
      ownerPyNameByKey,
    });
  }
  return { byArea };
}

function collectDirectEntryDeps(td: OrderedTypeEntry, deps: Set<string>): void {
  if (td.isAlias && td.semType.kind === 'refined_alias') {
    collectTypeDeps(td.semType.base, deps, false);
    return;
  }
  if (td.isAlias) {
    collectTypeDeps(td.semType, deps, false);
    return;
  }
  const u = unwrapType(td.semType);
  if (u.kind === 'record') {
    for (const ft of u.fields.values()) collectTypeDeps(ft, deps, false);
    if (u.restField !== undefined) {
      collectTypeDeps(u.restField.keyType, deps, false);
      collectTypeDeps(u.restField.valueType, deps, false);
    }
    return;
  }
  if (u.kind === 'union') {
    for (const [vn, argTs] of u.variants) {
      const nf = u.namedVariants?.get(vn);
      if (nf !== undefined) nf.forEach(f => collectTypeDeps(f.type, deps, false));
      else argTs.forEach(a => collectTypeDeps(a, deps, false));
    }
    return;
  }
  collectTypeDeps(td.semType, deps, false);
}

/** Computes reachable type keys via BFS from `exportedKeys`, stopping at `externalOwnedKeys`. */
export function computePydanticEmittedKeys(
  ordered: readonly OrderedTypeEntry[],
  exportedKeys: ReadonlySet<string>,
  externalOwnedKeys: ReadonlySet<string>,
  recordFieldAliasKeys?: ReadonlyMap<string, ReadonlySet<string>>,
): ReadonlySet<string> {
  const byKey = new Map<string, OrderedTypeEntry>(ordered.map(td => [td.key, td] as const));
  const emitted = new Set<string>();
  const queue: string[] = [];
  for (const k of exportedKeys) {
    if (!externalOwnedKeys.has(k) && !emitted.has(k)) {
      emitted.add(k);
      queue.push(k);
    }
  }
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const td = byKey.get(cur);
    if (td === undefined) continue;
    const deps = new Set<string>();
    collectDirectEntryDeps(td, deps);
    const aliasDeps = recordFieldAliasKeys?.get(cur);
    if (aliasDeps !== undefined) {
      for (const ak of aliasDeps) deps.add(ak);
    }
    for (const dk of deps) {
      if (externalOwnedKeys.has(dk) || emitted.has(dk)) continue;
      emitted.add(dk);
      queue.push(dk);
    }
  }
  return emitted;
}

function splitCleanSegs(dir: string): readonly string[] {
  const norm = normalizePyDir(dir);
  return norm.length === 0 ? [] : norm.split('/').filter(s => s.length > 0);
}

function emitPeerLoaderHelper(lines: string[]): void {
  lines.push(
    'def _canon_load_peer_module(_rel_parts: tuple[str, ...], _stem: str):',
    '    import importlib.util as _iu',
    '    import sys as _sys',
    '    from pathlib import Path as _Path',
    '    _target = _Path(__file__).resolve().parent.joinpath(*_rel_parts, f"{_stem}.py").resolve()',
    '    _key = f"_canon_peer_{_target}"',
    '    _mod = _sys.modules.get(_key)',
    '    if _mod is not None:',
    '        return _mod',
    '    for _existing in list(_sys.modules.values()):',
    '        _ef = getattr(_existing, "__file__", None)',
    '        if _ef is not None and _Path(_ef).resolve() == _target:',
    '            return _existing',
    '    _spec = _iu.spec_from_file_location(_key, _target)',
    '    assert _spec is not None and _spec.loader is not None',
    '    _mod = _iu.module_from_spec(_spec)',
    '    _sys.modules[_key] = _mod',
    '    _spec.loader.exec_module(_mod)',
    '    return _mod',
  );
}

/** Emits deterministic cross-area Python imports for all externally owned types referenced in `area`. */
export function emitPydanticCrossAreaImports(
  currentAreaName: string,
  usedExternalKeys: ReadonlySet<string>,
  nameByKey: ReadonlyMap<string, string>,
  externalOwnerByKey: ReadonlyMap<string, { readonly areaName: string; readonly ownerSym: string }>,
  peerCatalog: PydanticPeerCatalog,
  importOverrides?: Readonly<Record<string, string>>,
): readonly string[] {
  if (usedExternalKeys.size === 0) return [];
  const currentEntry = peerCatalog.byArea.get(currentAreaName);
  const currentDir = currentEntry?.outDir ?? '';

  const grouped = new Map<string, { readonly ownerSym: string; readonly localAlias: string }[]>();
  for (const key of usedExternalKeys) {
    const info = externalOwnerByKey.get(key);
    const localAlias = nameByKey.get(key);
    if (info === undefined || localAlias === undefined) continue;
    let list = grouped.get(info.areaName);
    if (list === undefined) {
      list = [];
      grouped.set(info.areaName, list);
    }
    list.push({ ownerSym: info.ownerSym, localAlias });
  }
  if (grouped.size === 0) return [];

  const sortedAreas = [...grouped.keys()].sort();
  const importLines: string[] = [];
  let needsPeerLoader = false;

  for (const ownerArea of sortedAreas) {
    const owner = peerCatalog.byArea.get(ownerArea);
    if (owner === undefined) continue;
    const entries = grouped
      .get(ownerArea)!
      .sort((a, b) => a.ownerSym.localeCompare(b.ownerSym) || a.localAlias.localeCompare(b.localAlias));
    const importClause = entries.map(e => `${e.ownerSym} as ${e.localAlias}`).join(', ');
    const overridePkg = importOverrides !== undefined && Object.hasOwn(importOverrides, ownerArea) ? importOverrides[ownerArea] : undefined;

    if (overridePkg !== undefined && overridePkg.trim().length > 0) {
      const pkg = overridePkg.trim().replace(/\.+$/, '');
      importLines.push(`from ${pkg}.${owner.moduleStem} import ${importClause}`);
      continue;
    }

    if (currentDir === owner.outDir) {
      importLines.push(
        'if __package__:',
        `    from .${owner.moduleStem} import ${importClause}`,
        'else:',
        `    from ${owner.moduleStem} import ${importClause}`,
      );
      continue;
    }

    const relPosix = relativePosixPath(currentDir, owner.outDir);
    const relParts = relPosix.split('/').filter(s => s.length > 0 && s !== '.');
    let upCount = 0;
    while (upCount < relParts.length && relParts[upCount] === '..') upCount++;
    const downSegs = relParts.slice(upCount);
    const ownerSegs = splitCleanSegs(owner.outDir);
    const downValid = downSegs.every(s => PY_IDENT_RE.test(s));
    const ownerValid = ownerSegs.every(s => PY_IDENT_RE.test(s));
    const relTupleLit = `(${relParts.map(s => JSON.stringify(s)).join(', ')}${relParts.length === 1 ? ',' : ''})`;

    needsPeerLoader = true;
    const loaderFallback = (indent: string): string[] => [
      `${indent}_canon_mod = _canon_load_peer_module(${relTupleLit}, ${JSON.stringify(owner.moduleStem)})`,
      ...entries.map(e => `${indent}${e.localAlias} = _canon_mod.${e.ownerSym}`),
    ];

    const elseBranch = (indent: string): string[] => {
      if (ownerValid) {
        const dotted = [...ownerSegs, owner.moduleStem].join('.');
        return [
          `${indent}try:`,
          `${indent}    from ${dotted} import ${importClause}`,
          `${indent}except ModuleNotFoundError:`,
          ...loaderFallback(`${indent}    `),
        ];
      }
      return loaderFallback(indent);
    };

    if (downValid) {
      const dots = '.'.repeat(upCount + 1);
      const relTarget = downSegs.length > 0 ? `${dots}${downSegs.join('.')}.${owner.moduleStem}` : `${dots}${owner.moduleStem}`;
      const pkgCond =
        upCount === 0
          ? '__package__'
          : upCount === 1
            ? '__package__ and "." in __package__'
            : `__package__ and __package__.count(".") >= ${upCount}`;
      importLines.push(`if ${pkgCond}:`, `    from ${relTarget} import ${importClause}`, 'else:', ...elseBranch('    '));
    } else {
      importLines.push(...elseBranch(''));
    }
  }

  if (!needsPeerLoader) return importLines;
  const out: string[] = [];
  emitPeerLoaderHelper(out);
  out.push(...importLines);
  return out;
}
