import type { EnumCompanionNames } from './enum-companion-names.ts';
import { codecForType, codecForTypeEntry, wireEnumMembers, type AppCodecMeta } from '../../../core/app-codec.ts';
import { resolveFieldOptionMode, resolveUnionVariantWireTag, resolveWireFieldName, type CodecOptions } from '../../../core/config-codec.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import type { OrderedTypeEntry } from '../../../core/ir/name-tables.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import type { CompileContext } from './context.ts';
import { typeKey } from './names.ts';
import { compileRestRecordDecodeBody, compileRestRecordToInternalExpr } from './app-codec-rest.ts';
import {
  compileCodecConvertExpr,
  compileDecodeValueExpr,
  compileTsRecordFromInternalExpr,
  formatWireRecordField,
  wireTypeTS,
} from './app-codec.ts';
import { formatWireVariantField, resolveNamedVariantKeys, resolveUnionTagMeta, wireVariantTagLiteral } from './app-codec-wire.ts';
import { emitUnionHelpers } from './app-codec-union.ts';
import type { NamedHelperBlock } from './app-contracts.ts';
import { emitEnumCompanionLines, resolveEnumWireMembers } from './app-enum-companions.ts';
import { tsHasOwnProp, tsObjPropKey, tsPropAccess, tsTypePropKey } from './app-rewrite.ts';

export interface AppCodecOutput {
  readonly publicLines: readonly string[];
  readonly internalCodecBlocks: readonly NamedHelperBlock[];
}

function emitExternalDepDecoderShim(wName: string, extDecodeAlias: string): NamedHelperBlock {
  return {
    name: `_dec_${wName}`,
    lines: [
      `function _dec_${wName}(raw: unknown, path: string, errs: DecodeError[]): ${wName} {`,
      `  const _r = ${extDecodeAlias}(raw);`,
      '  if (!_r.ok) {',
      '    for (const _e of _r.errors) errs.push({ path: _e.path ? (path ? (_e.path.startsWith("[") ? `${path}${_e.path}` : `${path}.${_e.path}`) : _e.path) : path, message: _e.message });',
      `    return undefined as unknown as ${wName};`,
      '  }',
      '  return _r.value;',
      '}',
    ],
  };
}

/** Emits wire types, `DecodeError`, `DecodeResult`, `decode<Type>`, `assert<Type>`, and internal converters. */
export function emitAppCodecDecls(
  orderedTypes: readonly OrderedTypeEntry[],
  wireCtx: CompileContext,
  oracleCtx: CompileContext,
  oracleTsNameByKey: ReadonlyMap<string, string>,
  meta: AppCodecMeta,
  localAreaName: string,
  options?: {
    readonly skipDecodeResultTypes?: boolean;
    readonly localTypesOnly?: boolean;
    readonly shouldEmitType?: (td: OrderedTypeEntry) => boolean;
    readonly skipWireDeclForType?: (td: OrderedTypeEntry) => boolean;
    readonly internalOnlyWireType?: (td: OrderedTypeEntry) => boolean;
    readonly externalDecodeAliasForType?: (td: OrderedTypeEntry) => string | undefined;
    readonly companionNames?: ReadonlyMap<string, EnumCompanionNames>;
    readonly skipCrossAreaViewKeys?: ReadonlySet<string>;
  },
): AppCodecOutput {
  const publicLines: string[] = [];
  const blocks: NamedHelperBlock[] = [];
  if (options?.skipDecodeResultTypes !== true) {
    publicLines.push('export interface DecodeError { readonly path: string; readonly message: string; }');
    publicLines.push(
      'export type DecodeResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly errors: readonly DecodeError[] };',
    );
    publicLines.push('');
  }

  for (const td of orderedTypes) {
    const emitThis =
      options?.shouldEmitType !== undefined
        ? options.shouldEmitType(td)
        : options?.localTypesOnly === true
          ? td.areaName === localAreaName
          : true;
    if (!emitThis) continue;
    if (td.areaName === localAreaName && wireCtx.area.views?.has(td.origName)) continue;
    if (options?.skipCrossAreaViewKeys?.has(typeKey(td.areaName, td.origName))) continue;
    const opts = td.semType.kind === 'subset' ? codecForType(td.semType, meta) : codecForTypeEntry(td.areaName, td.origName, meta);
    const wName = td.tsName;
    const oName = oracleTsNameByKey.get(typeKey(td.areaName, td.origName)) ?? wName;
    const companions = options?.companionNames?.get(typeKey(td.areaName, td.origName));
    const skipWireDecl = options?.skipWireDeclForType?.(td) === true;
    const isInternalWire = options?.internalOnlyWireType?.(td) === true;
    const extDecodeAlias = options?.externalDecodeAliasForType?.(td);
    const u = unwrapType(td.semType);
    const wireDeclStart = publicLines.length;
    if (!skipWireDecl) {
      if (td.isAlias && td.semType.kind === 'refined_alias') {
        publicLines.push(`export type ${wName} = ${wireTypeTS(td.semType.base, wireCtx, opts, false, meta)};`);
      } else if (td.isAlias) {
        publicLines.push(`export type ${wName} = ${wireTypeTS(td.semType, wireCtx, opts, false, meta)};`);
      } else if (u.kind === 'enum' || u.kind === 'lattice' || u.kind === 'subset') {
        const wireMems = resolveEnumWireMembers(td, meta);
        if (u.intValues !== undefined) {
          if (companions !== undefined) {
            publicLines.push(...emitEnumCompanionLines(td, u, wireMems, companions, oName));
            publicLines.push(`export type ${wName} = (typeof ${companions.members})[number];`);
          } else {
            const intMems = u.members.map(m => u.intValues!.get(m)!);
            publicLines.push(`export type ${wName} = ${intMems.length > 0 ? intMems.join(' | ') : 'never'};`);
          }
        } else {
          const mems = wireMems.map(m => JSON.stringify(m));
          publicLines.push(`export type ${wName} = ${mems.length > 0 ? mems.join(' | ') : 'never'};`);
          if (companions !== undefined) {
            publicLines.push(...emitEnumCompanionLines(td, u, wireMems, companions, oName));
          }
        }
      } else if (u.kind === 'record') {
        const rest = u.restField;
        if (rest !== undefined) {
          const fixed = [...u.fields.entries()].filter(([fn]) => fn !== rest.name);
          const valTs = wireTypeTS(rest.valueType, wireCtx, codecForType(rest.valueType, meta, opts), false, meta);
          if (fixed.length === 0) {
            publicLines.push(`export interface ${wName} { readonly [key: string]: ${valTs}; }`);
          } else {
            const body = fixed.map(([fn, ft]) => formatWireRecordField(fn, ft, wireCtx, opts, meta)).join('; ');
            publicLines.push(`export type ${wName} = { ${body} } & { readonly [key: string]: ${valTs} };`);
          }
        } else {
          publicLines.push(`export interface ${wName} {`);
          for (const [fn, ft] of u.fields) publicLines.push(`  ${formatWireRecordField(fn, ft, wireCtx, opts, meta)};`);
          publicLines.push('}');
        }
      } else if (u.kind === 'union') {
        emitWireUnionDecl(publicLines, wName, u, wireCtx, opts, meta);
      } else if (u.kind === 'opaque') {
        publicLines.push(`export type ${wName} = ${opts.wire === 'bytes' ? 'Uint8Array' : 'string'};`);
      } else if (u.kind === 'atom' || u.kind === 'entity') {
        publicLines.push(`export type ${wName} = string;`);
      }
      if (isInternalWire && publicLines.length > wireDeclStart) {
        const wireDeclLines = publicLines.splice(wireDeclStart).map(l => (l.startsWith('export ') ? l.slice('export '.length) : l));
        blocks.push({ name: wName, lines: wireDeclLines });
      }
    }
    const helperStart = blocks.length;
    emitTypeCodecHelpers(
      publicLines,
      blocks,
      td,
      wName,
      oName,
      wireCtx,
      oracleCtx,
      meta,
      opts,
      td.areaName === localAreaName,
      companions,
    );
    if (extDecodeAlias !== undefined) {
      const decIdx = blocks.findIndex((b, idx) => idx >= helperStart && b.name === `_dec_${wName}`);
      if (decIdx >= 0) blocks[decIdx] = emitExternalDepDecoderShim(wName, extDecodeAlias);
    }
  }
  return { publicLines, internalCodecBlocks: blocks };
}

function emitWireUnionDecl(
  lines: string[],
  wName: string,
  u: Extract<SemType, { kind: 'union' }>,
  wireCtx: CompileContext,
  opts: CodecOptions,
  meta: AppCodecMeta,
): void {
  const branches: string[] = [];
  const isUntagged = opts.union_style === 'untagged_exclusive' || opts.union_style === 'untagged';
  for (const [vn, argTs] of u.variants) {
    const namedFields = u.namedVariants?.get(vn);
    const vCfg = opts.variants?.[vn];
    if (isUntagged) {
      if (namedFields !== undefined) {
        const props = resolveNamedVariantKeys(vn, namedFields, opts).map(({ nf, wk, fOpts }) =>
          formatWireVariantField(nf.name, wk, nf.type, nf.defaultValue !== undefined, wireCtx, fOpts, meta),
        );
        branches.push(`{ ${props.join('; ')} }`);
      } else if (argTs.length === 0) {
        branches.push(wireVariantTagLiteral(resolveUnionVariantWireTag(vn, opts)));
      } else if (argTs.length === 1) {
        branches.push(wireTypeTS(argTs[0]!, wireCtx, codecForType(argTs[0]!, meta, opts), false, meta));
      } else {
        branches.push(
          `readonly [${argTs.map(a => wireTypeTS(a, wireCtx, codecForType(a, meta, opts), false, meta)).join(', ')}]`,
        );
      }
      continue;
    }
    const { tagField, wireTag } = resolveUnionTagMeta(vn, u.namedVariants !== undefined && u.namedVariants.size > 0, opts);
    const tagProp = `readonly ${tsTypePropKey(tagField)}: ${wireVariantTagLiteral(wireTag)}`;
    if (namedFields !== undefined) {
      const fProps = resolveNamedVariantKeys(vn, namedFields, opts).map(({ nf, wk, fOpts }) =>
        formatWireVariantField(nf.name, wk, nf.type, nf.defaultValue !== undefined, wireCtx, fOpts, meta),
      );
      branches.push(`{ ${[tagProp, ...fProps].join('; ')} }`);
    } else if (vCfg?.fields !== undefined && vCfg.fields.length > 0 && argTs.length > 0) {
      const fProps = argTs.map(
        (at, i) =>
          `readonly ${tsTypePropKey(vCfg.fields?.[i] ?? resolveWireFieldName(`arg${i}`, opts))}: ${wireTypeTS(at, wireCtx, codecForType(at, meta, opts), false, meta)}`,
      );
      branches.push(`{ ${[tagProp, ...fProps].join('; ')} }`);
    } else if (argTs.length === 0) {
      branches.push(`{ ${tagProp} }`);
    } else {
      const contentKey = opts.content_field ?? 'args';
      branches.push(
        `{ ${tagProp}; readonly ${tsTypePropKey(contentKey)}: readonly [${argTs.map(a => wireTypeTS(a, wireCtx, codecForType(a, meta, opts), false, meta)).join(', ')}] }`,
      );
    }
  }
  lines.push(`export type ${wName} = ${branches.length > 0 ? branches.join(' | ') : 'never'};`);
}

function emitTypeCodecHelpers(
  publicLines: string[],
  blocks: NamedHelperBlock[],
  td: OrderedTypeEntry,
  wName: string,
  oName: string,
  wireCtx: CompileContext,
  oracleCtx: CompileContext,
  meta: AppCodecMeta,
  opts: CodecOptions,
  isLocal: boolean,
  companions?: EnumCompanionNames,
): void {
  const u = unwrapType(td.semType);
  const skipSelf = 'name' in td.semType && 'area' in td.semType && td.semType.area === td.areaName && td.semType.name === td.origName;
  if (td.aliasWhere !== undefined && td.semType.kind === 'refined_alias') {
    const base = td.semType.base;
    blocks.push({
      name: `_toI_${wName}`,
      lines: [
        `function _toI_${wName}(v: ${wName}): ${oName} { return ${compileCodecConvertExpr('v', base, wireCtx, meta, opts, 'to', oracleCtx, false)}; }`,
      ],
    });
    blocks.push({
      name: `_fromI_${wName}`,
      lines: [
        `function _fromI_${wName}(v: ${oName}): ${wName} { return ${compileCodecConvertExpr('v', base, wireCtx, meta, opts, 'from', oracleCtx, false)}; }`,
      ],
    });
    const toOracleV = compileCodecConvertExpr('v', base, wireCtx, meta, opts, 'to', oracleCtx, false);
    blocks.push({
      name: `_dec_${wName}`,
      lines: [
        `function _dec_${wName}(raw: unknown, path: string, errs: DecodeError[]): ${wName} {`,
        '  const before = errs.length;',
        `  const v = ${compileDecodeValueExpr('raw', base, 'path', 'errs', wireCtx, meta, opts, false)} as ${wName};`,
        `  if (errs.length === before && !wf_${oName}(${toOracleV})) errs.push({ path, message: ${JSON.stringify(`Refinement failed for ${td.origName}`)} });`,
        '  return v;',
        '}',
      ],
    });
  } else if (td.isAlias) {
    blocks.push({
      name: `_toI_${wName}`,
      lines: [
        `function _toI_${wName}(v: ${wName}): ${oName} { return ${compileCodecConvertExpr('v', td.semType, wireCtx, meta, opts, 'to', oracleCtx, skipSelf)}; }`,
      ],
    });
    blocks.push({
      name: `_fromI_${wName}`,
      lines: [
        `function _fromI_${wName}(v: ${oName}): ${wName} { return ${compileCodecConvertExpr('v', td.semType, wireCtx, meta, opts, 'from', oracleCtx, skipSelf)}; }`,
      ],
    });
    blocks.push({
      name: `_dec_${wName}`,
      lines: [
        `function _dec_${wName}(raw: unknown, path: string, errs: DecodeError[]): ${wName} { return ${compileDecodeValueExpr('raw', td.semType, 'path', 'errs', wireCtx, meta, opts, skipSelf)} as ${wName}; }`,
      ],
    });
  } else if (u.kind === 'enum' || u.kind === 'lattice' || u.kind === 'subset') {
    const canonMems = u.members;
    if (u.intValues !== undefined) {
      const intMems = canonMems.map(m => u.intValues!.get(m)!);
      const toCases = canonMems.map((cm, i) => `${JSON.stringify(String(intMems[i]!))}: ${JSON.stringify(cm)}`).join(', ');
      const fromCases = canonMems.map((cm, i) => `${tsObjPropKey(cm)}: ${intMems[i]!}`).join(', ');
      blocks.push({ name: `_mapTo_${wName}`, lines: [`const _mapTo_${wName}: Readonly<Record<string, ${oName}>> = { ${toCases} };`] });
      blocks.push({
        name: `_mapFrom_${wName}`,
        lines: [`const _mapFrom_${wName}: Readonly<Record<string, ${wName}>> = { ${fromCases} };`],
      });
      blocks.push({
        name: `_toI_${wName}`,
        lines: [`function _toI_${wName}(v: ${wName}): ${oName} { return _mapTo_${wName}[String(v)]!; }`],
      });
      blocks.push({
        name: `_fromI_${wName}`,
        lines: [`function _fromI_${wName}(v: ${oName}): ${wName} { return _mapFrom_${wName}[v]!; }`],
      });
      const memsArg = companions !== undefined ? companions.members : JSON.stringify(intMems);
      blocks.push({
        name: `_dec_${wName}`,
        lines: [
          `function _dec_${wName}(raw: unknown, path: string, errs: DecodeError[]): ${wName} { return _dIntEnum(raw, path, errs, _mapTo_${wName}, ${memsArg}, ${JSON.stringify(td.origName)}) as ${wName}; }`,
        ],
      });
    } else {
      const wireMems = wireEnumMembers(u, opts);
      const toCases = wireMems.map((wm, i) => `${tsObjPropKey(wm)}: ${JSON.stringify(canonMems[i]!)}`).join(', ');
      const fromCases = canonMems.map((cm, i) => `${tsObjPropKey(cm)}: ${JSON.stringify(wireMems[i]!)}`).join(', ');
      blocks.push({ name: `_mapTo_${wName}`, lines: [`const _mapTo_${wName}: Readonly<Record<string, ${oName}>> = { ${toCases} };`] });
      blocks.push({
        name: `_mapFrom_${wName}`,
        lines: [`const _mapFrom_${wName}: Readonly<Record<string, ${wName}>> = { ${fromCases} };`],
      });
      blocks.push({ name: `_toI_${wName}`, lines: [`function _toI_${wName}(v: ${wName}): ${oName} { return _mapTo_${wName}[v]!; }`] });
      blocks.push({
        name: `_fromI_${wName}`,
        lines: [`function _fromI_${wName}(v: ${oName}): ${wName} { return _mapFrom_${wName}[v]!; }`],
      });
      const memsArg = companions !== undefined ? companions.members : JSON.stringify(wireMems);
      blocks.push({
        name: `_dec_${wName}`,
        lines: [
          `function _dec_${wName}(raw: unknown, path: string, errs: DecodeError[]): ${wName} { return _dEnum(raw, path, errs, _mapTo_${wName}, ${memsArg}, ${JSON.stringify(td.origName)}) as ${wName}; }`,
        ],
      });
    }
  } else if (u.kind === 'record') {
    emitRecordHelpers(blocks, wName, oName, u, wireCtx, oracleCtx, meta, opts);
  } else if (u.kind === 'union') {
    emitUnionHelpers(blocks, wName, oName, u, wireCtx, oracleCtx, meta, opts);
  } else {
    blocks.push({
      name: `_toI_${wName}`,
      lines: [
        `function _toI_${wName}(v: ${wName}): ${oName} { return ${compileCodecConvertExpr('v', u, wireCtx, meta, opts, 'to', oracleCtx, true)} as ${oName}; }`,
      ],
    });
    blocks.push({
      name: `_fromI_${wName}`,
      lines: [
        `function _fromI_${wName}(v: ${oName}): ${wName} { return ${compileCodecConvertExpr('v', u, wireCtx, meta, opts, 'from', oracleCtx, true)} as ${wName}; }`,
      ],
    });
    blocks.push({
      name: `_dec_${wName}`,
      lines: [
        `function _dec_${wName}(raw: unknown, path: string, errs: DecodeError[]): ${wName} { return ${compileDecodeValueExpr('raw', u, 'path', 'errs', wireCtx, meta, opts, true)} as ${wName}; }`,
      ],
    });
  }

  if (isLocal) {
    publicLines.push(`export function decode${wName}(raw: unknown): DecodeResult<${wName}> { return _runDecoder(_dec_${wName}, raw); }`);
    publicLines.push(
      `export function assert${wName}(raw: unknown): ${wName} { return _runAsserter(${JSON.stringify(wName)}, decode${wName}, raw); }`,
    );
    publicLines.push('');
  }
}

function emitRecordHelpers(
  blocks: NamedHelperBlock[],
  wName: string,
  oName: string,
  u: Extract<SemType, { kind: 'record' }>,
  wireCtx: CompileContext,
  oracleCtx: CompileContext,
  meta: AppCodecMeta,
  opts: CodecOptions,
): void {
  const rest = u.restField;
  const fields = [...u.fields.entries()].filter(([fn]) => rest === undefined || fn !== rest.name);
  const fixedWireKeys = fields.map(([fn]) => resolveWireFieldName(fn, opts));
  const toProps = fields.map(([fn, ft], i) => {
    const wk = fixedWireKeys[i]!;
    const uf = unwrapType(ft);
    const fOpts: CodecOptions =
      uf.kind === 'option' && !needsBoxedOption(uf.elem) ? { ...opts, option: resolveFieldOptionMode(fn, wk, opts) } : opts;
    return `${tsObjPropKey(fn)}: ${compileCodecConvertExpr(tsPropAccess('v', wk), ft, wireCtx, meta, fOpts, 'to', oracleCtx)}`;
  });
  const toIBody =
    rest !== undefined
      ? compileRestRecordToInternalExpr('v', rest, fixedWireKeys, toProps, wireCtx, oracleCtx, meta, opts, compileCodecConvertExpr)
      : `{ ${toProps.join(', ')} }`;
  blocks.push({ name: `_toI_${wName}`, lines: [`function _toI_${wName}(v: ${wName}): ${oName} { return ${toIBody}; }`] });
  blocks.push({
    name: `_fromI_${wName}`,
    lines: [
      `function _fromI_${wName}(v: ${oName}): ${wName} { return ${compileTsRecordFromInternalExpr('v', u, wireCtx, oracleCtx, meta, opts)}; }`,
    ],
  });
  const decLines = [
    `function _dec_${wName}(raw: unknown, path: string, errs: DecodeError[]): ${wName} {`,
    '  const obj = _dObj(raw, path, errs);',
  ];
  const extraKeys = opts.extra_keys ?? 'reject';
  if (fields.length === 0 && rest === undefined) {
    decLines.push(`  if (obj === null) return {} as ${wName};`);
    if (extraKeys === 'reject') {
      decLines.push('  for (const _uk of Object.keys(obj)) errs.push({ path: _jp(path, _uk), message: `Unknown property "${_uk}"` });');
      decLines.push(`  return {} as ${wName};`, '}');
    } else if (extraKeys === 'passthrough') {
      decLines.push('  const _out: Record<string, unknown> = {};');
      decLines.push(
        '  for (const _uk of Object.keys(obj)) Object.defineProperty(_out, _uk, { value: obj[_uk], enumerable: true, configurable: true, writable: true });',
      );
      decLines.push(`  return _out as unknown as ${wName};`, '}');
    } else {
      decLines.push(`  return {} as ${wName};`, '}');
    }
  } else {
    decLines.push(`  if (obj === null) return {} as ${wName};`);
    if (u.where !== undefined) decLines.push('  const before = errs.length;');
    const decFields: string[] = [];
    const omitStmts: string[] = [];
    fields.forEach(([fn, ft], i) => {
      const wk = fixedWireKeys[i]!;
      const uf = unwrapType(ft);
      const ownRead = `${tsHasOwnProp('obj', wk)} ? ${tsPropAccess('obj', wk)} : undefined`;
      if (uf.kind === 'option' && !needsBoxedOption(uf.elem)) {
        const fMode = resolveFieldOptionMode(fn, wk, opts);
        const fOpts: CodecOptions = { ...opts, option: fMode };
        const decExpr = compileDecodeValueExpr(ownRead, ft, `_jp(path, ${JSON.stringify(wk)})`, 'errs', wireCtx, meta, fOpts);
        if (fMode === 'omit') {
          omitStmts.push(`{ const _ov = ${decExpr}; if (_ov !== undefined && _ov !== null) _out[${JSON.stringify(wk)}] = _ov; }`);
          return;
        }
        decFields.push(`${tsObjPropKey(wk)}: ${decExpr}`);
        return;
      }
      decFields.push(
        `${tsObjPropKey(wk)}: ${compileDecodeValueExpr(ownRead, ft, `_jp(path, ${JSON.stringify(wk)})`, 'errs', wireCtx, meta, opts)}`,
      );
    });
    if (rest !== undefined) {
      decLines.push(
        `  ${compileRestRecordDecodeBody('obj', 'path', 'errs', rest, fixedWireKeys, decFields, wireCtx, meta, opts, compileDecodeValueExpr)}`,
      );
      for (const s of omitStmts) decLines.push(`  ${s}`);
      decLines.push(`  const _rv = _out as unknown as ${wName};`);
      if (u.where !== undefined) {
        decLines.push(
          `  if (errs.length === before && !wf_${oName}(_toI_${wName}(_rv))) errs.push({ path, message: ${JSON.stringify(`Record invariant failed for ${wName}`)} });`,
        );
      }
      decLines.push('  return _rv;', '}');
    } else {
      if (extraKeys === 'reject') {
        decLines.push(
          `  const _fx = new Set<string>(${JSON.stringify(fixedWireKeys)});`,
          '  for (const _uk of Object.keys(obj)) { if (!_fx.has(_uk)) errs.push({ path: _jp(path, _uk), message: `Unknown property "${_uk}"` }); }',
        );
      }
      if (omitStmts.length > 0 || extraKeys === 'passthrough') {
        decLines.push(`  const _out: Record<string, unknown> = { ${decFields.join(', ')} };`);
        for (const s of omitStmts) decLines.push(`  ${s}`);
        if (extraKeys === 'passthrough') {
          decLines.push(
            `  const _fx = new Set<string>(${JSON.stringify(fixedWireKeys)});`,
            '  for (const _uk of Object.keys(obj)) { if (!_fx.has(_uk)) Object.defineProperty(_out, _uk, { value: obj[_uk], enumerable: true, configurable: true, writable: true }); }',
          );
        }
        decLines.push(`  const _rv = _out as unknown as ${wName};`);
        if (u.where !== undefined) {
          decLines.push(
            `  if (errs.length === before && !wf_${oName}(_toI_${wName}(_rv))) errs.push({ path, message: ${JSON.stringify(`Record invariant failed for ${wName}`)} });`,
          );
        }
        decLines.push('  return _rv;', '}');
      } else if (u.where !== undefined) {
        decLines.push(`  const _rv: ${wName} = { ${decFields.join(', ')} };`);
        decLines.push(
          `  if (errs.length === before && !wf_${oName}(_toI_${wName}(_rv))) errs.push({ path, message: ${JSON.stringify(`Record invariant failed for ${wName}`)} });`,
        );
        decLines.push('  return _rv;', '}');
      } else {
        decLines.push(`  return { ${decFields.join(', ')} };`, '}');
      }
    }
  }
  blocks.push({ name: `_dec_${wName}`, lines: decLines });
}
