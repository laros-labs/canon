import { codecForTypeEntry, resolveAreaAppCodec, type AppCodecMeta } from '../../core/app-codec.ts';
import type { CodecOptions } from '../../core/config-codec.ts';
import { computeStrippedEnumVariants, DEFAULT_PY_PYDANTIC_FILE_SUFFIX, type PythonFamilyCodegenConfig } from '../../core/config-codegen.ts';

type PydanticEmitterConfig = PythonFamilyCodegenConfig & {
  readonly file_suffix?: string;
  readonly enum_strip_prefix?: boolean;
  readonly enum_prefixes?: Readonly<Record<string, string>>;
  readonly wire_uuid?: 'str' | 'native';
};
import type { CanonEmitter, EmitContext, EmittedFile } from '../../core/emitter.ts';
import type { AreaEnv, ProgramEnv } from '../../core/env.ts';
import { lowerProgram } from '../../core/ir/lower.ts';
import { buildNameTables, type OrderedTypeEntry } from '../../core/ir/name-tables.ts';
import { stripGhostIr } from '../../core/ir/strip-ghost.ts';
import { unwrapType } from '../../core/types.ts';
import { PY_KEYWORDS, pyTypeKey } from './codegen/context.ts';
import { emitPydanticHelpersBlock } from './codegen/pydantic-refinements.ts';
import { emitPydanticTypeDecl, pascalVariantSuffix, topoSortPydanticTypes, type PydanticEmitState } from './codegen/pydantic-types.ts';
import { collectNamedFieldAliasMap } from './codegen/pydantic-v09.ts';

function collectPubTypeNames(area: AreaEnv): ReadonlySet<string> {
  const pub = new Set<string>();
  for (const d of area.spec.decls) {
    if ((d.kind === 'TypeDecl' || d.kind === 'RecordDecl' || d.kind === 'EnumDecl' || d.kind === 'LatticeDecl') && d.isPub === true) {
      pub.add(d.name.name);
    }
  }
  return pub;
}

function collectMaxDepthByKey(area: AreaEnv, program: ProgramEnv): ReadonlyMap<string, number> {
  const out = new Map<string, number>();
  for (const a of [area, ...program.areaOrder]) {
    for (const d of a.spec.decls) {
      if ((d.kind === 'TypeDecl' || d.kind === 'RecordDecl') && d.maxDepth !== undefined) {
        out.set(pyTypeKey(a.areaName, d.name.name), d.maxDepth.value);
      }
    }
  }
  return out;
}

function applyPydanticEnumOverrides(baseMeta: AppCodecMeta, area: AreaEnv, program: ProgramEnv, cfg?: PydanticEmitterConfig): AppCodecMeta {
  if (cfg === undefined || (cfg.enum_strip_prefix !== true && cfg.enum_prefixes === undefined)) return baseMeta;
  const byTypeName = new Map(baseMeta.byTypeName);
  const autoStrip = cfg.enum_strip_prefix === true;
  const prefixes = cfg.enum_prefixes ?? {};
  for (const a of [area, ...program.areaOrder]) {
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

  const irArea = stripGhostIr(lowerProgram(program)).areas.get(area.areaName)!;
  const tables = buildNameTables(area, program, irArea, PY_KEYWORDS);
  const ordered = topoSortPydanticTypes(tables.orderedTypes);
  const pubNames = collectPubTypeNames(area);
  const enforcePubOnly = cfg?.pub_only === true || (cfg?.pub_only === undefined && pubNames.size > 0);

  const nameByKey = new Map<string, string>();
  const exportedSymbols: string[] = [];
  const enumWireByKey = new Map<string, ReadonlyMap<string, string>>();
  const usedNames = new Set<string>([
    'BaseModel',
    'ConfigDict',
    'Field',
    'AfterValidator',
    'BeforeValidator',
    'WrapValidator',
    'TypeAdapter',
    'model_validator',
    'PydanticCustomError',
  ]);

  for (const td of ordered) {
    const isLocal = td.areaName === area.areaName;
    const isExported = isLocal && (!enforcePubOnly || pubNames.has(td.origName));
    const baseName = isExported ? td.tsName : `_${td.tsName.replace(/^_+/, '')}`;
    let finalName = baseName;
    while (usedNames.has(finalName)) finalName = `${finalName}_`;
    usedNames.add(finalName);
    nameByKey.set(td.key, finalName);
    if (isExported) {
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
    const u = unwrapType(td.semType);
    if (!td.isAlias && (u.kind === 'enum' || u.kind === 'subset' || u.kind === 'lattice')) {
      const opts = codecForTypeEntry(td.areaName, td.origName, meta);
      const m = new Map<string, string>();
      for (const mem of u.members) {
        m.set(mem, opts.enum_variants?.[mem] ?? mem);
      }
      enumWireByKey.set(td.key, m);
    }
  }

  // Reserve collision-free variant model names and export those belonging to pub unions.
  const variantModelNamesByKey = new Map<string, Map<string, string>>();
  for (const td of ordered) {
    const u = unwrapType(td.semType);
    if (td.isAlias || u.kind !== 'union') continue;
    const pyName = nameByKey.get(td.key)!;
    const opts = codecForTypeEntry(td.areaName, td.origName, meta);
    const isUntagged = opts.union_style === 'untagged_exclusive';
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

  const globalEnumWire = new Map<string, string>();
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
    maxDepthByKey: collectMaxDepthByKey(area, program),
    recordFieldAliasByKey: collectNamedFieldAliasMap(area, program, nameByKey),
  };

  const bodyLines: string[] = [];
  for (const td of ordered) {
    const pyName = nameByKey.get(td.key)!;
    emitPydanticTypeDecl(bodyLines, td as OrderedTypeEntry, pyName, state);
  }

  const headerLines: string[] = [
    '# Generated by Canon — Python 3.12+ Pydantic v2 Models & Wire Schemas (do not edit).',
    'from __future__ import annotations',
    '',
  ];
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
  headerLines.push('');

  if (enforcePubOnly) {
    headerLines.push(`__all__ = [${exportedSymbols.map(s => JSON.stringify(s)).join(', ')}]`, '');
  }

  const helperLines: string[] = [];
  emitPydanticHelpersBlock(helperLines, state.usedHelpers);

  const footerLines: string[] = [];
  if (state.deferredAdapters.length > 0) {
    for (const line of state.deferredAdapters) footerLines.push(line);
    footerLines.push('');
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
    return program.areaOrder.map(area => {
      const dir = cfg?.areas?.[area.areaName] ?? defaultDir;
      const file = areaPyFileName(area.areaName, suffix);
      return { path: dir.length > 0 ? `${dir}/${file}` : file, content: generatePythonPydanticCode({ area, program, options }) };
    });
  },
};
