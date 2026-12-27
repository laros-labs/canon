import { codecForTypeEntry, collectRecMaxDepthByKey, resolveAreaAppCodec, type AppCodecMeta } from '../../core/app-codec.ts';
import type { CodecOptions } from '../../core/config-codec.ts';
import { computeStrippedEnumVariants, DEFAULT_PY_PYDANTIC_FILE_SUFFIX, type PythonFamilyCodegenConfig } from '../../core/config-codegen.ts';

type PydanticEmitterConfig = PythonFamilyCodegenConfig & {
  readonly file_suffix?: string;
  readonly enum_strip_prefix?: boolean;
  readonly enum_prefixes?: Readonly<Record<string, string>>;
  readonly wire_uuid?: 'str' | 'native';
};
import type { CanonEmitter, EmitContext, EmittedFile } from '../../core/emitter.ts';
import { isExternalArea, type AreaEnv, type ProgramEnv } from '../../core/env.ts';
import { lowerProgram } from '../../core/ir/lower.ts';
import { buildNameTables, type OrderedTypeEntry } from '../../core/ir/name-tables.ts';
import { stripGhostIr } from '../../core/ir/strip-ghost.ts';
import { unwrapType } from '../../core/types.ts';
import { PY_KEYWORDS, pyTypeKey } from './codegen/context.ts';
import { buildPyExternalPydanticExportMap, emitPyMappedPydanticImports, resolvePyAreaLink } from './codegen/dep-links.ts';
import {
  buildPydanticPeerCatalog,
  collectPubTypeNames,
  collectRecordFieldAliasKeys,
  computePydanticEmittedKeys,
  emitPydanticCrossAreaImports,
  PYDANTIC_RESERVED_NAMES,
  type PydanticPeerCatalog,
} from './codegen/pydantic-modular.ts';
import { emitPydanticHelpersBlock } from './codegen/pydantic-refinements.ts';
import { emitPydanticTypeDecl, pascalVariantSuffix, topoSortPydanticTypes, type PydanticEmitState } from './codegen/pydantic-types.ts';
import { emitPyPydanticViews } from './codegen/v010-emit.ts';
import { collectNamedFieldAliasMap } from './codegen/pydantic-v09.ts';

function applyPydanticEnumOverrides(baseMeta: AppCodecMeta, area: AreaEnv, program: ProgramEnv, cfg?: PydanticEmitterConfig): AppCodecMeta {
  if (cfg === undefined || (cfg.enum_strip_prefix !== true && cfg.enum_prefixes === undefined)) return baseMeta;
  const byTypeName = new Map(baseMeta.byTypeName);
  const autoStrip = cfg.enum_strip_prefix === true;
  const prefixes = cfg.enum_prefixes ?? {};
  for (const a of [area, ...program.areaOrder]) {
    if (a !== area && isExternalArea(a)) continue;
    const owningCodec = baseMeta.byAreaName?.get(a.areaName) ?? baseMeta.areaCodec;
    for (const t of a.types.values()) {
      const u = unwrapType(t.semType);
      if (u.kind !== 'enum' && u.kind !== 'lattice') continue;
      const key = pyTypeKey(a.areaName, t.name);
      const cur = byTypeName.get(key) ?? owningCodec;
      const hasExplicit = cur.enum_variants !== undefined && u.members.some(m => Object.hasOwn(cur.enum_variants!, m));
      if (hasExplicit) continue;
      const explicitPrefix = Object.hasOwn(prefixes, key) ? prefixes[key] : Object.hasOwn(prefixes, t.name) ? prefixes[t.name] : undefined;
      const stripped = computeStrippedEnumVariants(u.members, explicitPrefix, autoStrip);
      if (Object.keys(stripped).length > 0) {
        byTypeName.set(key, { ...cur, enum_variants: { ...stripped, ...cur.enum_variants } });
      }
    }
  }
  for (const a of [area, ...program.areaOrder]) {
    for (const t of a.types.values()) {
      const u = unwrapType(t.semType);
      if (u.kind !== 'subset') continue;
      const parentOpts = byTypeName.get(pyTypeKey(u.parentEnum.area, u.parentEnum.name)) ?? baseMeta.byAreaName?.get(u.parentEnum.area);
      if (parentOpts?.enum_variants === undefined) continue;
      const key = pyTypeKey(a.areaName, t.name);
      const cur = byTypeName.get(key) ?? baseMeta.byAreaName?.get(a.areaName) ?? baseMeta.areaCodec;
      byTypeName.set(key, { ...cur, enum_variants: { ...parentOpts.enum_variants, ...cur.enum_variants } });
    }
  }
  return { ...baseMeta, byTypeName };
}

/** Generates Python 3.12+ Pydantic v2 models, field constraints, validators, and wire schemas for one area. */
export function generatePythonPydanticCode(ctx: EmitContext): string {
  const { area, program } = ctx;
  const manifestCodec = ctx.options?.codec as CodecOptions | undefined;
  const cfg = ctx.options?.codegen as PydanticEmitterConfig | undefined;
  const baseMeta = resolveAreaAppCodec(area, manifestCodec, 'python', program);
  const meta = applyPydanticEnumOverrides(baseMeta, area, program, cfg);

  const peerCatalog = ctx.options?.pydanticPeerCatalog as PydanticPeerCatalog | undefined;
  const irArea = stripGhostIr(lowerProgram(program)).areas.get(area.areaName)!;
  const tables = buildNameTables(area, program, irArea, PY_KEYWORDS);
  const ordered = topoSortPydanticTypes(tables.orderedTypes);
  const pubNames = collectPubTypeNames(area);
  const enforcePubOnly = cfg?.pub_only === true || (cfg?.pub_only === undefined && pubNames.size > 0);

  const nameByKey = new Map<string, string>();
  const exportedKeys = new Set<string>();
  const exportedSymbols: string[] = [];
  const externalOwnedKeys = new Set<string>();
  const externalOwnerByKey = new Map<string, { readonly areaName: string; readonly ownerSym: string }>();
  const externalDepOwnerByKey = new Map<string, { readonly modPath: string; readonly ownerSym: string }>();
  const depExportCache = new Map<string, ReadonlyMap<string, string>>();
  const externalKeyByLocalName = new Map<string, string>();
  const enumWireByKey = new Map<string, ReadonlyMap<string, string | number>>();
  const usedNames = new Set<string>(PYDANTIC_RESERVED_NAMES);

  const allocName = (base: string): string => {
    let finalName = base;
    while (usedNames.has(finalName)) finalName = `${finalName}_`;
    usedNames.add(finalName);
    return finalName;
  };

  for (const td of ordered) {
    if (td.areaName !== area.areaName) continue;
    if (enforcePubOnly && !pubNames.has(td.origName)) continue;
    const finalName = allocName(td.tsName);
    nameByKey.set(td.key, finalName);
    exportedKeys.add(td.key);
    exportedSymbols.push(finalName);
    const u = unwrapType(td.semType);
    if (!td.isAlias && (u.kind === 'enum' || u.kind === 'subset' || u.kind === 'lattice')) {
      const memConst = `${finalName
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
        .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
        .replace(/[^A-Za-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .toUpperCase()}_MEMBERS`;
      exportedSymbols.push(memConst);
    }
  }

  const pydanticFileSuffix = cfg?.pydantic_file_suffix ?? cfg?.file_suffix ?? DEFAULT_PY_PYDANTIC_FILE_SUFFIX;
  for (const td of ordered) {
    if (!nameByKey.has(td.key)) {
      const link =
        td.areaName !== area.areaName
          ? resolvePyAreaLink(td.areaName, program, cfg?.imports, 'pydantic', pydanticFileSuffix)
          : undefined;
      if (link !== undefined && link.mode === 'dep_link_external_import' && link.importPath !== undefined) {
        let depMap = depExportCache.get(td.areaName);
        if (depMap === undefined) {
          const depArea = program.areas.get(td.areaName);
          depMap = depArea !== undefined ? buildPyExternalPydanticExportMap(depArea, program, cfg?.pub_only) : new Map();
          depExportCache.set(td.areaName, depMap);
        }
        const ownerSym = depMap.get(td.key);
        if (ownerSym !== undefined) {
          const finalName = allocName(`_${ownerSym.replace(/^_+/, '')}`);
          nameByKey.set(td.key, finalName);
          externalOwnedKeys.add(td.key);
          externalDepOwnerByKey.set(td.key, { modPath: link.importPath, ownerSym });
          externalKeyByLocalName.set(finalName, td.key);
        } else {
          nameByKey.set(td.key, allocName(`_${td.tsName.replace(/^_+/, '')}`));
        }
      } else {
        const owner =
          link?.mode === 'dep_link_local_area' && peerCatalog !== undefined && td.areaName !== area.areaName
            ? peerCatalog.byArea.get(td.areaName)
            : undefined;
        if (owner !== undefined && owner.exportedKeys.has(td.key)) {
          const ownerSym = owner.ownerPyNameByKey.get(td.key)!;
          const finalName = allocName(`_${ownerSym.replace(/^_+/, '')}`);
          nameByKey.set(td.key, finalName);
          externalOwnedKeys.add(td.key);
          externalOwnerByKey.set(td.key, { areaName: td.areaName, ownerSym });
          externalKeyByLocalName.set(finalName, td.key);
        } else {
          nameByKey.set(td.key, allocName(`_${td.tsName.replace(/^_+/, '')}`));
        }
      }
    }
    const u = unwrapType(td.semType);
    if (!td.isAlias && (u.kind === 'enum' || u.kind === 'subset' || u.kind === 'lattice')) {
      const opts = codecForTypeEntry(td.areaName, td.origName, meta);
      const m = new Map<string, string | number>();
      for (const mem of u.members) {
        if (u.intValues !== undefined) {
          m.set(mem, u.intValues.get(mem)!);
        } else {
          m.set(mem, opts.enum_variants?.[mem] ?? mem);
        }
      }
      enumWireByKey.set(td.key, m);
    }
  }

  const emittedKeys =
    (enforcePubOnly || cfg?.wire_only === true) && exportedKeys.size > 0
      ? computePydanticEmittedKeys(ordered, exportedKeys, externalOwnedKeys, collectRecordFieldAliasKeys(area, program))
      : undefined;

  // Reserve collision-free variant model names and export those belonging to pub unions.
  const variantModelNamesByKey = new Map<string, Map<string, string>>();
  for (const td of ordered) {
    if (externalOwnedKeys.has(td.key) || (emittedKeys !== undefined && !emittedKeys.has(td.key))) continue;
    const u = unwrapType(td.semType);
    if (td.isAlias || u.kind !== 'union') continue;
    const pyName = nameByKey.get(td.key)!;
    const opts = codecForTypeEntry(td.areaName, td.origName, meta);
    const isUntagged = opts.union_style === 'untagged_exclusive' || opts.union_style === 'untagged';
    const isLocalPub = td.areaName === area.areaName && (!enforcePubOnly || pubNames.has(td.origName));
    const vMap = new Map<string, string>();
    for (const vn of u.variants.keys()) {
      if (isUntagged && u.namedVariants?.get(vn) === undefined) continue;
      let vName = `${pyName}_${pascalVariantSuffix(vn)}`;
      while (usedNames.has(vName)) vName = `${vName}_`;
      usedNames.add(vName);
      vMap.set(vn, vName);
      if (isLocalPub) exportedSymbols.push(vName);
    }
    variantModelNamesByKey.set(td.key, vMap);
  }

  const globalEnumWire = new Map<string, string | number>();
  const ambiguousEnumMems = new Set<string>();
  for (const m of enumWireByKey.values()) {
    for (const [k, v] of m) {
      if (ambiguousEnumMems.has(k)) continue;
      const prev = globalEnumWire.get(k);
      if (prev !== undefined && prev !== v) {
        globalEnumWire.delete(k);
        ambiguousEnumMems.add(k);
      } else {
        globalEnumWire.set(k, v);
      }
    }
  }

  const usedExternalKeys = new Set<string>();
  const state: PydanticEmitState = {
    meta,
    nameByKey,
    wireUuid: cfg?.wire_uuid ?? 'str',
    usedHelpers: new Set<string>(),
    usedPydanticImports: new Set<string>(),
    usedTypingImports: new Set<string>(),
    usedStdlibImports: new Set<string>(),
    enumWireByKey,
    globalEnumWireMap: globalEnumWire,
    variantModelNamesByKey,
    deferredAdapters: [],
    maxDepthByKey: collectRecMaxDepthByKey(area, program),
    recordFieldAliasByKey: collectNamedFieldAliasMap(area, program, nameByKey),
    recordFieldAttrByKey: new Map(),
    recordRestFieldByKey: new Map(),
    externalOwnedKeys,
    externalKeyByLocalName,
    usedExternalKeys,
  };

  const bodyLines: string[] = [];
  for (const td of ordered) {
    if (externalOwnedKeys.has(td.key) || (emittedKeys !== undefined && !emittedKeys.has(td.key))) continue;
    if ((program.areas.get(td.areaName) ?? area).types.get(td.origName)?.decl.kind === 'ViewDecl') continue;
    const pyName = nameByKey.get(td.key)!;
    emitPydanticTypeDecl(bodyLines, td as OrderedTypeEntry, pyName, state);
  }
  emitPyPydanticViews(bodyLines, irArea.views, meta.areaCodec, state, enforcePubOnly, program, area);

  const headerLines: string[] = [
    '# Generated by Canon — Python 3.12+ Pydantic v2 Models & Wire Schemas (do not edit).',
    'from __future__ import annotations',
    '',
  ];
  if (state.usedStdlibImports.has('base64')) headerLines.push('import base64');
  if (state.usedStdlibImports.has('re')) headerLines.push('import re');
  if (state.usedStdlibImports.has('datetime')) headerLines.push('from datetime import date as _date');
  if (state.usedStdlibImports.has('enum')) headerLines.push('import enum');
  if (state.usedStdlibImports.has('datetime_utc')) headerLines.push('from datetime import datetime, timedelta');
  if (state.usedStdlibImports.has('decimal') || state.usedHelpers.has('decimal_core')) {
    headerLines.push(
      'from decimal import Context as _DecContext, Decimal, InvalidOperation as _DecInvalidOp, localcontext as _localcontext',
      'import re as _re',
    );
  }
  if (state.usedStdlibImports.has('uuid')) headerLines.push('from uuid import UUID');
  if (state.usedStdlibImports.has('zoneinfo')) headerLines.push('from zoneinfo import ZoneInfo as _ZoneInfo');
  if (state.usedTypingImports.size > 0) {
    headerLines.push(`from typing import ${[...state.usedTypingImports].sort().join(', ')}`);
  }
  const corePydantic = [...state.usedPydanticImports].filter(x => x !== 'PydanticCustomError').sort();
  if (corePydantic.length > 0) {
    headerLines.push(`from pydantic import ${corePydantic.join(', ')}`);
  }
  if (state.usedPydanticImports.has('PydanticCustomError')) {
    headerLines.push('from pydantic_core import PydanticCustomError');
  }
  if (usedExternalKeys.size > 0) {
    const depImports = emitPyMappedPydanticImports(usedExternalKeys, nameByKey, externalDepOwnerByKey);
    const localCrossImports =
      peerCatalog !== undefined
        ? emitPydanticCrossAreaImports(area.areaName, usedExternalKeys, nameByKey, externalOwnerByKey, peerCatalog, cfg?.imports)
        : [];
    const allCross = [...depImports, ...localCrossImports];
    if (allCross.length > 0) headerLines.push('', ...allCross);
  }
  headerLines.push('');

  if (enforcePubOnly) {
    headerLines.push(`__all__ = [${exportedSymbols.map(s => JSON.stringify(s)).join(', ')}]`, '');
  }

  const helperLines: string[] = [];
  emitPydanticHelpersBlock(helperLines, state.usedHelpers);

  const footerLines: string[] = [];
  if (state.deferredAdapters.length > 0) {
    let inBytesFn = false;
    for (const line of state.deferredAdapters) {
      if (line.startsWith('def _canon_pyd_')) {
        inBytesFn = true;
        helperLines.push(line);
      } else if (inBytesFn && (line.startsWith('    ') || line.length === 0)) {
        helperLines.push(line);
      } else {
        inBytesFn = false;
        footerLines.push(line);
      }
    }
    if (helperLines.length > 0 && helperLines[helperLines.length - 1] !== '') helperLines.push('');
    if (footerLines.length > 0) footerLines.push('');
  }

  return [...headerLines, ...helperLines, ...bodyLines, ...footerLines].join('\n');
}

function areaPyFileName(areaName: string, fileSuffix: string): string {
  const stem = areaName.replace(/[^A-Za-z0-9_]/g, '_');
  const safeStem = /^[0-9]/.test(stem) ? `_${stem}` : stem;
  return `${safeStem}${fileSuffix}`;
}

/** Built-in Canon emitter producing Python 3.12+ Pydantic v2 models and wire schemas (`py-pydantic`). */
export const pythonPydanticEmitter: CanonEmitter = {
  id: 'py-pydantic',
  aliases: ['python-pydantic', 'pydantic'],
  description: 'Pydantic v2 models, validators, and wire schemas',
  emitProgram(program: ProgramEnv, options?: Readonly<Record<string, unknown>>): readonly EmittedFile[] {
    const cfg = options?.codegen as PydanticEmitterConfig | undefined;
    const suffix = cfg?.pydantic_file_suffix ?? cfg?.file_suffix ?? DEFAULT_PY_PYDANTIC_FILE_SUFFIX;
    const fallbackOutDir = typeof options?.defaultOutDir === 'string' ? options.defaultOutDir : '';
    const defaultDir = cfg?.out_dir ?? fallbackOutDir;
    const irProgram = stripGhostIr(lowerProgram(program));
    const localAreas = program.areaOrder.filter(a => !isExternalArea(a));
    const peerProgram = localAreas.length === program.areaOrder.length ? program : { ...program, areaOrder: localAreas };
    const peerCatalog = buildPydanticPeerCatalog(
      peerProgram,
      irProgram,
      areaName => cfg?.areas?.[areaName] ?? defaultDir,
      areaName => areaPyFileName(areaName, suffix),
      cfg?.pub_only,
    );
    const emitOptions: Readonly<Record<string, unknown>> = { ...options, pydanticPeerCatalog: peerCatalog };
    return localAreas.map(area => {
      const dir = cfg?.areas?.[area.areaName] ?? defaultDir;
      const file = areaPyFileName(area.areaName, suffix);
      return {
        path: dir.length > 0 ? `${dir}/${file}` : file,
        content: generatePythonPydanticCode({ area, program, options: emitOptions }),
      };
    });
  },
};
