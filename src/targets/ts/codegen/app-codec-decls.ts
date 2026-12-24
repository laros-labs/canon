import type { EnumCompanionNames } from './enum-companion-names.ts';
import { codecForType, codecForTypeEntry, wireEnumMembers, type AppCodecMeta } from '../../../core/app-codec.ts';
import { resolveFieldOptionMode, resolveUnionVariantWireTag, resolveVariantCodecOptions, resolveWireFieldName, type CodecOptions } from '../../../core/config-codec.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import type { OrderedTypeEntry } from '../../../core/ir/name-tables.ts';
import { unwrapType, type NamedVariantField, type SemType } from '../../../core/types.ts';
import type { CompileContext } from './context.ts';
import { typeKey } from './names.ts';
import {
  compileCodecConvertExpr,
  compileDecodeValueExpr,
  compileTsRecordFromInternalExpr,
  formatWireRecordField,
  wireTypeTS,
} from './app-codec.ts';
import {
  compileUntaggedShapeCheckExpr,
  compileWireDefaultExpr,
  formatWireVariantField,
  isNoneDefaultExpr,
  isWireFieldRequired,
  resolveNamedVariantKeys,
  resolveUnionTagMeta,
  wireVariantTagLiteral,
} from './app-codec-wire.ts';
import type { NamedHelperBlock } from './app-contracts.ts';
import { emitEnumCompanionLines, resolveEnumWireMembers } from './app-enum-companions.ts';
import { tsHasOwnProp, tsObjPropKey, tsPropAccess, tsTypePropKey } from './app-rewrite.ts';

export interface AppCodecOutput {
  readonly publicLines: readonly string[];
  readonly internalCodecBlocks: readonly NamedHelperBlock[];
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
    readonly companionNames?: ReadonlyMap<string, EnumCompanionNames>;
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
    const opts = td.semType.kind === 'subset' ? codecForType(td.semType, meta) : codecForTypeEntry(td.areaName, td.origName, meta);
    const wName = td.tsName;
    const oName = oracleTsNameByKey.get(typeKey(td.areaName, td.origName)) ?? wName;
    const companions = options?.companionNames?.get(typeKey(td.areaName, td.origName));
    const u = unwrapType(td.semType);
    if (td.isAlias && td.semType.kind === 'refined_alias') {
      publicLines.push(`export type ${wName} = ${wireTypeTS(td.semType.base, wireCtx, opts)};`);
    } else if (td.isAlias) {
      publicLines.push(`export type ${wName} = ${wireTypeTS(td.semType, wireCtx, opts)};`);
    } else if (u.kind === 'enum' || u.kind === 'lattice' || u.kind === 'subset') {
      const wireMems = resolveEnumWireMembers(td, meta);
      const mems = wireMems.map(m => JSON.stringify(m));
      publicLines.push(`export type ${wName} = ${mems.length > 0 ? mems.join(' | ') : 'never'};`);
      if (companions !== undefined) {
        publicLines.push(...emitEnumCompanionLines(td, u, wireMems, companions, oName));
      }
    } else if (u.kind === 'record') {
      publicLines.push(`export interface ${wName} {`);
      for (const [fn, ft] of u.fields) publicLines.push(`  ${formatWireRecordField(fn, ft, wireCtx, opts)};`);
      publicLines.push('}');
    } else if (u.kind === 'union') {
      emitWireUnionDecl(publicLines, wName, u, wireCtx, opts);
    } else if (u.kind === 'opaque') {
      publicLines.push(`export type ${wName} = ${opts.wire === 'bytes' ? 'Uint8Array' : 'string'};`);
    } else if (u.kind === 'atom' || u.kind === 'entity') {
      publicLines.push(`export type ${wName} = string;`);
    }
    emitTypeCodecHelpers(publicLines, blocks, td, wName, oName, wireCtx, oracleCtx, meta, opts, td.areaName === localAreaName, companions);
  }
  return { publicLines, internalCodecBlocks: blocks };
}

function emitWireUnionDecl(
  lines: string[],
  wName: string,
  u: Extract<SemType, { kind: 'union' }>,
  wireCtx: CompileContext,
  opts: CodecOptions,
): void {
  const branches: string[] = [];
  const isUntagged = opts.union_style === 'untagged_exclusive';
  for (const [vn, argTs] of u.variants) {
    const namedFields = u.namedVariants?.get(vn);
    const vCfg = opts.variants?.[vn];
    if (isUntagged) {
      if (namedFields !== undefined) {
        const props = resolveNamedVariantKeys(vn, namedFields, opts).map(({ nf, wk, fOpts }) =>
          formatWireVariantField(nf.name, wk, nf.type, nf.defaultValue !== undefined, wireCtx, fOpts),
        );
        branches.push(`{ ${props.join('; ')} }`);
      } else if (argTs.length === 0) {
        branches.push(wireVariantTagLiteral(resolveUnionVariantWireTag(vn, opts)));
      } else if (argTs.length === 1) {
        branches.push(wireTypeTS(argTs[0]!, wireCtx, opts));
      } else {
        branches.push(`readonly [${argTs.map(a => wireTypeTS(a, wireCtx, opts)).join(', ')}]`);
      }
      continue;
    }
    const { tagField, wireTag } = resolveUnionTagMeta(vn, u.namedVariants !== undefined && u.namedVariants.size > 0, opts);
    const tagProp = `readonly ${tsTypePropKey(tagField)}: ${wireVariantTagLiteral(wireTag)}`;
    if (namedFields !== undefined) {
      const fProps = resolveNamedVariantKeys(vn, namedFields, opts).map(({ nf, wk, fOpts }) =>
        formatWireVariantField(nf.name, wk, nf.type, nf.defaultValue !== undefined, wireCtx, fOpts),
      );
      branches.push(`{ ${[tagProp, ...fProps].join('; ')} }`);
    } else if (vCfg !== undefined) {
      const fProps = argTs.map(
        (at, i) => `readonly ${tsTypePropKey(vCfg.fields?.[i] ?? resolveWireFieldName(`arg${i}`, opts))}: ${wireTypeTS(at, wireCtx, opts)}`,
      );
      branches.push(`{ ${[tagProp, ...fProps].join('; ')} }`);
    } else if (argTs.length === 0) {
      branches.push(`{ ${tagProp} }`);
    } else {
      const contentKey = opts.content_field ?? 'args';
      branches.push(`{ ${tagProp}; readonly ${tsTypePropKey(contentKey)}: readonly [${argTs.map(a => wireTypeTS(a, wireCtx, opts)).join(', ')}] }`);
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
    const wireMems = wireEnumMembers(u, opts);
    const toCases = wireMems.map((wm, i) => `${tsObjPropKey(wm)}: ${JSON.stringify(canonMems[i]!)}`).join(', ');
    const fromCases = canonMems.map((cm, i) => `${tsObjPropKey(cm)}: ${JSON.stringify(wireMems[i]!)}`).join(', ');
    blocks.push({ name: `_mapTo_${wName}`, lines: [`const _mapTo_${wName}: Readonly<Record<string, ${oName}>> = { ${toCases} };`] });
    blocks.push({ name: `_mapFrom_${wName}`, lines: [`const _mapFrom_${wName}: Readonly<Record<string, ${wName}>> = { ${fromCases} };`] });
    blocks.push({ name: `_toI_${wName}`, lines: [`function _toI_${wName}(v: ${wName}): ${oName} { return _mapTo_${wName}[v]!; }`] });
    blocks.push({ name: `_fromI_${wName}`, lines: [`function _fromI_${wName}(v: ${oName}): ${wName} { return _mapFrom_${wName}[v]!; }`] });
    const memsArg = companions !== undefined ? companions.members : JSON.stringify(wireMems);
    blocks.push({
      name: `_dec_${wName}`,
      lines: [
        `function _dec_${wName}(raw: unknown, path: string, errs: DecodeError[]): ${wName} { return _dEnum(raw, path, errs, _mapTo_${wName}, ${memsArg}, ${JSON.stringify(td.origName)}) as ${wName}; }`,
      ],
    });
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
  const fields = [...u.fields.entries()];
  const toProps = fields.map(([fn, ft]) => {
    const wk = resolveWireFieldName(fn, opts);
    const uf = unwrapType(ft);
    const fOpts: CodecOptions =
      uf.kind === 'option' && !needsBoxedOption(uf.elem) ? { ...opts, option: resolveFieldOptionMode(fn, wk, opts) } : opts;
    return `${tsObjPropKey(fn)}: ${compileCodecConvertExpr(tsPropAccess('v', wk), ft, wireCtx, meta, fOpts, 'to', oracleCtx)}`;
  });
  blocks.push({ name: `_toI_${wName}`, lines: [`function _toI_${wName}(v: ${wName}): ${oName} { return { ${toProps.join(', ')} }; }`] });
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
  if (fields.length === 0) {
    decLines.push(`  void obj; return {} as ${wName}; }`);
  } else {
    decLines.push(`  if (obj === null) return {} as ${wName};`);
    if (u.where !== undefined) decLines.push('  const before = errs.length;');
    const decFields = fields.map(([fn, ft]) => {
      const wk = resolveWireFieldName(fn, opts);
      const uf = unwrapType(ft);
      const ownRead = `${tsHasOwnProp('obj', wk)} ? ${tsPropAccess('obj', wk)} : undefined`;
      if (uf.kind === 'option' && !needsBoxedOption(uf.elem)) {
        const fMode = resolveFieldOptionMode(fn, wk, opts);
        const fOpts: CodecOptions = { ...opts, option: fMode };
        const decExpr = compileDecodeValueExpr(ownRead, ft, `_jp(path, ${JSON.stringify(wk)})`, 'errs', wireCtx, meta, fOpts);
        return fMode === 'omit'
          ? `...((_ov) => (_ov === undefined || _ov === null ? {} : { ${tsObjPropKey(wk)}: _ov }))(${decExpr})`
          : `${tsObjPropKey(wk)}: ${decExpr}`;
      }
      return `${tsObjPropKey(wk)}: ${compileDecodeValueExpr(ownRead, ft, `_jp(path, ${JSON.stringify(wk)})`, 'errs', wireCtx, meta, opts)}`;
    });
    if (u.where !== undefined) {
      decLines.push(`  const _rv: ${wName} = { ${decFields.join(', ')} };`);
      decLines.push(`  if (errs.length === before && !wf_${oName}(_toI_${wName}(_rv))) errs.push({ path, message: ${JSON.stringify(`Record invariant failed for ${wName}`)} });`);
      decLines.push('  return _rv;', '}');
    } else {
      decLines.push(`  return { ${decFields.join(', ')} };`, '}');
    }
  }
  blocks.push({ name: `_dec_${wName}`, lines: decLines });
}

function emitNamedObjDecodeStmts(
  vn: string,
  namedFields: readonly NamedVariantField[],
  objVar: string,
  errsVar: string,
  extraAllowedKeys: readonly string[],
  wireCtx: CompileContext,
  meta: AppCodecMeta,
  opts: CodecOptions,
  indent: string,
): { readonly checks: readonly string[]; readonly props: readonly string[] } {
  const resolved = resolveNamedVariantKeys(vn, namedFields, opts);
  const wireReqDefs = opts.wire_require_defaults === true;
  const extraMode = resolveVariantCodecOptions(opts, vn, namedFields.map(f => f.name)).extra_keys ?? 'reject';
  const checks: string[] = [];
  if (extraMode === 'reject') {
    const allowed = [...extraAllowedKeys, ...resolved.map(r => r.wk)];
    checks.push(
      `${indent}for (const _k of Object.keys(${objVar})) { if (!${JSON.stringify(allowed)}.includes(_k)) ${errsVar}.push({ path: _jp(path, _k), message: \`Unknown key "\${_k}"\` }); }`,
    );
  }
  const props: string[] = [];
  for (const { nf, wk, isOpt, fMode, fOpts } of resolved) {
    const hasDef = nf.defaultValue !== undefined;
    const isReq = isWireFieldRequired(isOpt, fMode, hasDef, wireReqDefs);
    const hasProp = tsHasOwnProp(objVar, wk);
    const pExpr = `_jp(path, ${JSON.stringify(wk)})`;
    const decRead = compileDecodeValueExpr(tsPropAccess(objVar, wk), nf.type, pExpr, errsVar, wireCtx, meta, fOpts);
    if (isReq) {
      checks.push(`${indent}if (!${hasProp}) ${errsVar}.push({ path: ${pExpr}, message: 'Missing required field' });`);
      props.push(`${tsObjPropKey(wk)}: ${hasProp} ? ${decRead} : (undefined as never)`);
    } else if (hasDef && !wireReqDefs) {
      if (isOpt && fMode === 'omit' && isNoneDefaultExpr(nf.defaultValue)) {
        props.push(`...(${hasProp} ? { ${tsObjPropKey(wk)}: ${decRead} } : {})`);
      } else {
        const defExpr = compileWireDefaultExpr(nf.defaultValue!, nf.type, meta, fOpts);
        props.push(`${tsObjPropKey(wk)}: ${hasProp} ? ${decRead} : ${defExpr}`);
      }
    } else if (isOpt && fMode === 'omit') {
      props.push(`...(${hasProp} ? { ${tsObjPropKey(wk)}: ${decRead} } : {})`);
    } else {
      const fallback = fMode === 'undefined' ? 'undefined' : fMode === 'nullish' ? 'undefined' : 'null';
      props.push(`${tsObjPropKey(wk)}: ${hasProp} ? ${decRead} : ${fallback}`);
    }
  }
  return { checks, props };
}

function emitNamedObjFromInternalProps(
  vn: string,
  namedFields: readonly NamedVariantField[],
  wireCtx: CompileContext,
  oracleCtx: CompileContext,
  meta: AppCodecMeta,
  opts: CodecOptions,
): string[] {
  const props: string[] = [];
  resolveNamedVariantKeys(vn, namedFields, opts).forEach(({ nf, wk, isOpt, fMode, fOpts }, i) => {
    const src = `v.args[${i}]`;
    const conv = compileCodecConvertExpr(src, nf.type, wireCtx, meta, fOpts, 'from', oracleCtx);
    if (isOpt && fMode === 'omit') {
      const uf = unwrapType(nf.type);
      const elemConv = compileCodecConvertExpr('_fo', uf.kind === 'option' ? uf.elem : nf.type, wireCtx, meta, codecForType(uf.kind === 'option' ? uf.elem : nf.type, meta, opts), 'from', oracleCtx);
      props.push(`...((_fo) => _fo === null ? {} : { ${tsObjPropKey(wk)}: ${elemConv} })(${src})`);
    } else {
      props.push(`${tsObjPropKey(wk)}: ${conv}`);
    }
  });
  return props;
}

function emitNamedObjToInternalArgs(
  vn: string,
  namedFields: readonly NamedVariantField[],
  wireCtx: CompileContext,
  oracleCtx: CompileContext,
  meta: AppCodecMeta,
  opts: CodecOptions,
): string[] {
  const wireReqDefs = opts.wire_require_defaults === true;
  return resolveNamedVariantKeys(vn, namedFields, opts).map(({ nf, wk, isOpt, fMode, fOpts }) => {
    const rawRead = `((v as Record<string, unknown>)[${JSON.stringify(wk)}] as ${wireTypeTS(nf.type, wireCtx, fOpts)})`;
    const srcExpr =
      nf.defaultValue !== undefined && !wireReqDefs
        ? `(${tsHasOwnProp('v', wk)} ? ${rawRead} : ${compileWireDefaultExpr(nf.defaultValue, nf.type, meta, fOpts)})`
        : isOpt && fMode !== 'null'
          ? `(${tsHasOwnProp('v', wk)} ? ${rawRead} : undefined)`
          : rawRead;
    return compileCodecConvertExpr(srcExpr, nf.type, wireCtx, meta, fOpts, 'to', oracleCtx);
  });
}

function emitUnionHelpers(
  blocks: NamedHelperBlock[],
  wName: string,
  oName: string,
  u: Extract<SemType, { kind: 'union' }>,
  wireCtx: CompileContext,
  oracleCtx: CompileContext,
  meta: AppCodecMeta,
  opts: CodecOptions,
): void {
  const variants = [...u.variants.entries()];
  const isUntagged = opts.union_style === 'untagged_exclusive';
  const toLines = [`function _toI_${wName}(v: ${wName}): ${oName} {`];
  for (const [vn, argTs] of variants) {
    const namedFields = u.namedVariants?.get(vn);
    const vCfg = opts.variants?.[vn];
    if (isUntagged) {
      const wireTag = resolveUnionVariantWireTag(vn, opts);
      const cond = compileUntaggedShapeCheckExpr('v', argTs, namedFields, wireTag, meta, opts, vn);
      if (namedFields !== undefined) {
        const args = emitNamedObjToInternalArgs(vn, namedFields, wireCtx, oracleCtx, meta, opts);
        toLines.push(`  if (${cond}) return { kind: ${JSON.stringify(vn)}, args: [${args.join(', ')}] } as ${oName};`);
      } else if (argTs.length === 0) {
        toLines.push(`  if (${cond}) return { kind: ${JSON.stringify(vn)} } as ${oName};`);
      } else if (argTs.length === 1) {
        const a0 = compileCodecConvertExpr(`v as ${wireTypeTS(argTs[0]!, wireCtx, opts)}`, argTs[0]!, wireCtx, meta, opts, 'to', oracleCtx);
        toLines.push(`  if (${cond}) return { kind: ${JSON.stringify(vn)}, args: [${a0}] } as ${oName};`);
      } else {
        const args = argTs.map((at, i) =>
          compileCodecConvertExpr(`(v as readonly unknown[])[${i}] as ${wireTypeTS(at, wireCtx, opts)}`, at, wireCtx, meta, opts, 'to', oracleCtx),
        );
        toLines.push(`  if (${cond}) return { kind: ${JSON.stringify(vn)}, args: [${args.join(', ')}] } as ${oName};`);
      }
      continue;
    }
    const { tagField, wireTag } = resolveUnionTagMeta(vn, u.namedVariants !== undefined && u.namedVariants.size > 0, opts);
    const cond = `(${tsHasOwnProp('v', tagField)} && (v as Record<string, unknown>)[${JSON.stringify(tagField)}] === ${wireVariantTagLiteral(wireTag)})`;
    if (namedFields !== undefined) {
      const args = emitNamedObjToInternalArgs(vn, namedFields, wireCtx, oracleCtx, meta, opts);
      toLines.push(`  if (${cond}) return { kind: ${JSON.stringify(vn)}, args: [${args.join(', ')}] } as ${oName};`);
    } else {
      const contentKey = opts.content_field ?? 'args';
      const argExprs = argTs.map((at, i) => {
        const access =
          vCfg !== undefined
            ? `(v as Record<string, unknown>)[${JSON.stringify(vCfg.fields?.[i] ?? resolveWireFieldName(`arg${i}`, opts))}] as ${wireTypeTS(at, wireCtx, opts)}`
            : `((v as Record<string, unknown>)[${JSON.stringify(contentKey)}] as readonly unknown[])[${i}] as ${wireTypeTS(at, wireCtx, opts)}`;
        return compileCodecConvertExpr(access, at, wireCtx, meta, opts, 'to', oracleCtx);
      });
      const rhs = argTs.length === 0 ? `{ kind: ${JSON.stringify(vn)} }` : `{ kind: ${JSON.stringify(vn)}, args: [${argExprs.join(', ')}] }`;
      toLines.push(`  if (${cond}) return ${rhs} as ${oName};`);
    }
  }
  toLines.push(`  throw new Error(${JSON.stringify(`Invalid variant for ${wName}`)});`, '}');
  blocks.push({ name: `_toI_${wName}`, lines: toLines });

  const fromLines = [`function _fromI_${wName}(v: ${oName}): ${wName} {`, '  switch (v.kind) {'];
  for (const [vn, argTs] of variants) {
    const namedFields = u.namedVariants?.get(vn);
    const vCfg = opts.variants?.[vn];
    if (isUntagged) {
      if (namedFields !== undefined) {
        const props = emitNamedObjFromInternalProps(vn, namedFields, wireCtx, oracleCtx, meta, opts);
        fromLines.push(`    case ${JSON.stringify(vn)}: return { ${props.join(', ')} };`);
      } else if (argTs.length === 0) {
        fromLines.push(`    case ${JSON.stringify(vn)}: return ${wireVariantTagLiteral(resolveUnionVariantWireTag(vn, opts))};`);
      } else if (argTs.length === 1) {
        fromLines.push(`    case ${JSON.stringify(vn)}: return ${compileCodecConvertExpr('v.args[0]', argTs[0]!, wireCtx, meta, opts, 'from', oracleCtx)};`);
      } else {
        const args = argTs.map((at, i) => compileCodecConvertExpr(`v.args[${i}]`, at, wireCtx, meta, opts, 'from', oracleCtx));
        fromLines.push(`    case ${JSON.stringify(vn)}: return [${args.join(', ')}];`);
      }
      continue;
    }
    const { tagField, wireTag } = resolveUnionTagMeta(vn, u.namedVariants !== undefined && u.namedVariants.size > 0, opts);
    if (namedFields !== undefined) {
      const props = [`${tsObjPropKey(tagField)}: ${wireVariantTagLiteral(wireTag)}`, ...emitNamedObjFromInternalProps(vn, namedFields, wireCtx, oracleCtx, meta, opts)];
      fromLines.push(`    case ${JSON.stringify(vn)}: return { ${props.join(', ')} };`);
    } else if (vCfg !== undefined) {
      const props = [`${tsObjPropKey(tagField)}: ${wireVariantTagLiteral(wireTag)}`];
      argTs.forEach((at, i) => {
        const fn = vCfg.fields?.[i] ?? resolveWireFieldName(`arg${i}`, opts);
        props.push(`${tsObjPropKey(fn)}: ${compileCodecConvertExpr(`v.args[${i}]`, at, wireCtx, meta, opts, 'from', oracleCtx)}`);
      });
      fromLines.push(`    case ${JSON.stringify(vn)}: return { ${props.join(', ')} };`);
    } else if (argTs.length === 0) {
      fromLines.push(`    case ${JSON.stringify(vn)}: return { ${tsObjPropKey(tagField)}: ${wireVariantTagLiteral(wireTag)} };`);
    } else {
      const contentKey = opts.content_field ?? 'args';
      const args = argTs.map((at, i) => compileCodecConvertExpr(`v.args[${i}]`, at, wireCtx, meta, opts, 'from', oracleCtx));
      fromLines.push(`    case ${JSON.stringify(vn)}: return { ${tsObjPropKey(tagField)}: ${wireVariantTagLiteral(wireTag)}, ${tsObjPropKey(contentKey)}: [${args.join(', ')}] };`);
    }
  }
  fromLines.push('  }', '}');
  blocks.push({ name: `_fromI_${wName}`, lines: fromLines });

  if (isUntagged) {
    const decLines = [
      `function _dec_${wName}(raw: unknown, path: string, errs: DecodeError[]): ${wName} {`,
      `  const _matches: { name: string; val: ${wName} }[] = [];`,
    ];
    for (const [vn, argTs] of variants) {
      const namedFields = u.namedVariants?.get(vn);
      decLines.push('  {');
      decLines.push('    const _ve: DecodeError[] = [];');
      if (namedFields !== undefined) {
        decLines.push('    const _vo = _dObj(raw, path, _ve);');
        decLines.push('    if (_vo !== null) {');
        const { checks, props } = emitNamedObjDecodeStmts(vn, namedFields, '_vo', '_ve', [], wireCtx, meta, opts, '      ');
        decLines.push(...checks);
        const spread = resolveVariantCodecOptions(opts, vn, namedFields.map(f => f.name)).extra_keys === 'passthrough' ? '..._vo, ' : '';
        decLines.push(`      const _vv = { ${spread}${props.join(', ')} } as ${wName};`);
        decLines.push(`      if (_ve.length === 0) _matches.push({ name: ${JSON.stringify(vn)}, val: _vv });`);
        decLines.push('    }');
      } else if (argTs.length === 0) {
        const lit = wireVariantTagLiteral(resolveUnionVariantWireTag(vn, opts));
        decLines.push(`    if (raw === ${lit}) _matches.push({ name: ${JSON.stringify(vn)}, val: ${lit} as ${wName} });`);
      } else if (argTs.length === 1) {
        const valExpr = compileDecodeValueExpr('raw', argTs[0]!, 'path', '_ve', wireCtx, meta, opts);
        decLines.push(`    const _vv = ${valExpr};`);
        decLines.push(`    if (_ve.length === 0) _matches.push({ name: ${JSON.stringify(vn)}, val: _vv as ${wName} });`);
      } else {
        decLines.push(`    const _va = _dTupleArr(raw, path, _ve, ${argTs.length});`);
        decLines.push(`    if (_va.length === ${argTs.length}) {`);
        const args = argTs.map((at, i) => compileDecodeValueExpr(`_va[${i}]`, at, `_jpi(path, ${i})`, '_ve', wireCtx, meta, opts));
        decLines.push(`      const _vv: ${wName} = [${args.join(', ')}];`);
        decLines.push(`      if (_ve.length === 0) _matches.push({ name: ${JSON.stringify(vn)}, val: _vv });`);
        decLines.push('    }');
      }
      decLines.push('  }');
    }
    decLines.push('  if (_matches.length === 1) return _matches[0]!.val;');
    decLines.push(`  if (_matches.length > 1) errs.push({ path, message: \`Ambiguous untagged union ${wName}: matched multiple variants (\${_matches.map((m) => m.name).join(', ')})\` });`);
    decLines.push(`  else errs.push({ path, message: ${JSON.stringify(`Invalid untagged union ${wName}: matched no variants`)} });`);
    decLines.push(`  return {} as ${wName};`, '}');
    blocks.push({ name: `_dec_${wName}`, lines: decLines });
    return;
  }

  const decLines = [
    `function _dec_${wName}(raw: unknown, path: string, errs: DecodeError[]): ${wName} {`,
    '  const obj = _dObj(raw, path, errs);',
    `  if (obj === null) return {} as ${wName};`,
  ];
  for (const [vn, argTs] of variants) {
    const namedFields = u.namedVariants?.get(vn);
    const vCfg = opts.variants?.[vn];
    const { tagField, wireTag } = resolveUnionTagMeta(vn, u.namedVariants !== undefined && u.namedVariants.size > 0, opts);
    const cond = `(${tsHasOwnProp('obj', tagField)} && obj[${JSON.stringify(tagField)}] === ${wireVariantTagLiteral(wireTag)})`;
    decLines.push(`  if (${cond}) {`);
    if (namedFields !== undefined) {
      const { checks, props } = emitNamedObjDecodeStmts(vn, namedFields, 'obj', 'errs', [tagField], wireCtx, meta, opts, '    ');
      decLines.push(...checks);
      const spread = resolveVariantCodecOptions(opts, vn, namedFields.map(f => f.name)).extra_keys === 'passthrough' ? '...obj, ' : '';
      decLines.push(`    return { ${spread}${tsObjPropKey(tagField)}: ${wireVariantTagLiteral(wireTag)}, ${props.join(', ')} } as ${wName};`);
    } else if (vCfg !== undefined) {
      const props = [`${tsObjPropKey(tagField)}: ${wireVariantTagLiteral(wireTag)}`];
      argTs.forEach((at, i) => {
        const fn = vCfg.fields?.[i] ?? resolveWireFieldName(`arg${i}`, opts);
        const readArg = `${tsHasOwnProp('obj', fn)} ? obj[${JSON.stringify(fn)}] : undefined`;
        props.push(
          `${tsObjPropKey(fn)}: ${compileDecodeValueExpr(readArg, at, `_jp(path, ${JSON.stringify(fn)})`, 'errs', wireCtx, meta, opts)}`,
        );
      });
      decLines.push(`    return { ${props.join(', ')} };`);
    } else if (argTs.length === 0) {
      decLines.push(`    return { ${tsObjPropKey(tagField)}: ${wireVariantTagLiteral(wireTag)} };`);
    } else {
      const contentKey = opts.content_field ?? 'args';
      const readArgs = `${tsHasOwnProp('obj', contentKey)} ? obj[${JSON.stringify(contentKey)}] : undefined`;
      decLines.push(`    const rawArgs = _dTupleArr(${readArgs}, _jp(path, ${JSON.stringify(contentKey)}), errs, ${argTs.length});`);
      const args = argTs.map((at, i) =>
        compileDecodeValueExpr(`rawArgs[${i}]`, at, `_jpi(_jp(path, ${JSON.stringify(contentKey)}), ${i})`, 'errs', wireCtx, meta, opts),
      );
      decLines.push(
        `    return { ${tsObjPropKey(tagField)}: ${wireVariantTagLiteral(wireTag)}, ${tsObjPropKey(contentKey)}: rawArgs.length === ${argTs.length} ? [${args.join(', ')}] : ([] as never) } as ${wName};`,
      );
    }
    decLines.push('  }');
  }
  decLines.push(`  errs.push({ path, message: ${JSON.stringify(`Invalid variant for ${wName}`)} });`, `  return {} as ${wName};`, '}');
  blocks.push({ name: `_dec_${wName}`, lines: decLines });
}
