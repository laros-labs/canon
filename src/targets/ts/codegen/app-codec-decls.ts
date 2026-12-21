import type { EnumCompanionNames } from './enum-companion-names.ts';
import { codecForType, codecForTypeEntry, wireEnumMembers, type AppCodecMeta } from '../../../core/app-codec.ts';
import { resolveFieldOptionMode, resolveWireFieldName, type CodecOptions } from '../../../core/config-codec.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import type { OrderedTypeEntry } from '../../../core/ir/name-tables.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import type { CompileContext } from './context.ts';
import { typeKey } from './names.ts';
import {
  compileCodecConvertExpr,
  compileDecodeValueExpr,
  compileTsRecordFromInternalExpr,
  formatWireRecordField,
  wireTypeTS,
} from './app-codec.ts';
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
  for (const [vn, argTs] of u.variants) {
    const vCfg = opts.variants?.[vn];
    if (vCfg !== undefined) {
      const tagLit = typeof vCfg.tag === 'boolean' ? String(vCfg.tag) : JSON.stringify(vCfg.tag);
      const props = [`readonly ${tsTypePropKey(vCfg.tag_field)}: ${tagLit}`];
      argTs.forEach((at, i) => {
        const fn = vCfg.fields?.[i] ?? resolveWireFieldName(`arg${i}`, opts);
        props.push(`readonly ${tsTypePropKey(fn)}: ${wireTypeTS(at, wireCtx, opts)}`);
      });
      branches.push(`{ ${props.join('; ')} }`);
    } else if (argTs.length === 0) {
      branches.push(`{ readonly kind: ${JSON.stringify(vn)} }`);
    } else {
      branches.push(
        `{ readonly kind: ${JSON.stringify(vn)}; readonly args: readonly [${argTs.map(a => wireTypeTS(a, wireCtx, opts)).join(', ')}] }`,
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
    decLines.push(`  return { ${decFields.join(', ')} };`, '}');
  }
  blocks.push({ name: `_dec_${wName}`, lines: decLines });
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
  const toLines = [`function _toI_${wName}(v: ${wName}): ${oName} {`];
  for (const [vn, argTs] of variants) {
    const vCfg = opts.variants?.[vn];
    const cond =
      vCfg !== undefined
        ? `(${tsHasOwnProp('v', vCfg.tag_field)} && (v as Record<string, unknown>)[${JSON.stringify(vCfg.tag_field)}] === ${JSON.stringify(vCfg.tag)})`
        : `(${tsHasOwnProp('v', 'kind')} && (v as Record<string, unknown>)['kind'] === ${JSON.stringify(vn)})`;
    const argExprs = argTs.map((at, i) => {
      const access =
        vCfg !== undefined
          ? `(v as Record<string, unknown>)[${JSON.stringify(vCfg.fields?.[i] ?? resolveWireFieldName(`arg${i}`, opts))}] as ${wireTypeTS(at, wireCtx, opts)}`
          : `(v as { readonly args: readonly [${argTs.map(a => wireTypeTS(a, wireCtx, opts)).join(', ')}] }).args[${i}]`;
      return compileCodecConvertExpr(access, at, wireCtx, meta, opts, 'to', oracleCtx);
    });
    const rhs = argTs.length === 0 ? `{ kind: ${JSON.stringify(vn)} }` : `{ kind: ${JSON.stringify(vn)}, args: [${argExprs.join(', ')}] }`;
    toLines.push(`  if (${cond}) return ${rhs} as ${oName};`);
  }
  toLines.push(`  throw new Error(${JSON.stringify(`Invalid variant for ${wName}`)});`, '}');
  blocks.push({ name: `_toI_${wName}`, lines: toLines });

  const fromLines = [`function _fromI_${wName}(v: ${oName}): ${wName} {`, '  switch (v.kind) {'];
  for (const [vn, argTs] of variants) {
    const vCfg = opts.variants?.[vn];
    if (vCfg !== undefined) {
      const props = [`${tsObjPropKey(vCfg.tag_field)}: ${JSON.stringify(vCfg.tag)}`];
      argTs.forEach((at, i) => {
        const fn = vCfg.fields?.[i] ?? resolveWireFieldName(`arg${i}`, opts);
        props.push(`${tsObjPropKey(fn)}: ${compileCodecConvertExpr(`v.args[${i}]`, at, wireCtx, meta, opts, 'from', oracleCtx)}`);
      });
      fromLines.push(`    case ${JSON.stringify(vn)}: return { ${props.join(', ')} };`);
    } else if (argTs.length === 0) {
      fromLines.push(`    case ${JSON.stringify(vn)}: return { kind: ${JSON.stringify(vn)} };`);
    } else {
      const args = argTs.map((at, i) => compileCodecConvertExpr(`v.args[${i}]`, at, wireCtx, meta, opts, 'from', oracleCtx));
      fromLines.push(`    case ${JSON.stringify(vn)}: return { kind: ${JSON.stringify(vn)}, args: [${args.join(', ')}] };`);
    }
  }
  fromLines.push('  }', '}');
  blocks.push({ name: `_fromI_${wName}`, lines: fromLines });

  const decLines = [
    `function _dec_${wName}(raw: unknown, path: string, errs: DecodeError[]): ${wName} {`,
    '  const obj = _dObj(raw, path, errs);',
    `  if (obj === null) return {} as ${wName};`,
  ];
  for (const [vn, argTs] of variants) {
    const vCfg = opts.variants?.[vn];
    const cond =
      vCfg !== undefined
        ? `(${tsHasOwnProp('obj', vCfg.tag_field)} && obj[${JSON.stringify(vCfg.tag_field)}] === ${JSON.stringify(vCfg.tag)})`
        : `(${tsHasOwnProp('obj', 'kind')} && obj['kind'] === ${JSON.stringify(vn)})`;
    decLines.push(`  if (${cond}) {`);
    if (vCfg !== undefined) {
      const props = [`${tsObjPropKey(vCfg.tag_field)}: ${JSON.stringify(vCfg.tag)}`];
      argTs.forEach((at, i) => {
        const fn = vCfg.fields?.[i] ?? resolveWireFieldName(`arg${i}`, opts);
        const readArg = `${tsHasOwnProp('obj', fn)} ? obj[${JSON.stringify(fn)}] : undefined`;
        props.push(
          `${tsObjPropKey(fn)}: ${compileDecodeValueExpr(readArg, at, `_jp(path, ${JSON.stringify(fn)})`, 'errs', wireCtx, meta, opts)}`,
        );
      });
      decLines.push(`    return { ${props.join(', ')} };`);
    } else if (argTs.length === 0) {
      decLines.push(`    return { kind: ${JSON.stringify(vn)} };`);
    } else {
      const readArgs = `${tsHasOwnProp('obj', 'args')} ? obj['args'] : undefined`;
      decLines.push(`    const rawArgs = _dTupleArr(${readArgs}, _jp(path, 'args'), errs, ${argTs.length});`);
      const args = argTs.map((at, i) =>
        compileDecodeValueExpr(`rawArgs[${i}]`, at, `_jpi(_jp(path, 'args'), ${i})`, 'errs', wireCtx, meta, opts),
      );
      decLines.push(
        `    return { kind: ${JSON.stringify(vn)}, args: rawArgs.length === ${argTs.length} ? [${args.join(', ')}] : ([] as never) } as ${wName};`,
      );
    }
    decLines.push('  }');
  }
  decLines.push(`  errs.push({ path, message: ${JSON.stringify(`Invalid variant for ${wName}`)} });`, `  return {} as ${wName};`, '}');
  blocks.push({ name: `_dec_${wName}`, lines: decLines });
}
