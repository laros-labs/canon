/**
 * Union codec/decoder helper emission for `ts-app` (split from `app-codec-decls.ts` to stay ≤ 400L).
 */

import { codecForType, type AppCodecMeta } from '../../../core/app-codec.ts';
import {
  resolveUnionVariantWireTag,
  resolveVariantCodecOptions,
  resolveWireFieldName,
  type CodecOptions,
} from '../../../core/config-codec.ts';
import { unwrapType, type NamedVariantField, type SemType } from '../../../core/types.ts';
import { compileCodecConvertExpr, compileDecodeValueExpr, wireTypeTS } from './app-codec.ts';
import {
  compileUntaggedShapeCheckExpr,
  isNoneDefaultExpr,
  isWireFieldRequired,
  resolveNamedVariantKeys,
  resolveUnionTagMeta,
  wireVariantTagLiteral,
} from './app-codec-wire.ts';
import type { NamedHelperBlock } from './app-contracts.ts';
import { tsHasOwnProp, tsObjPropKey, tsPropAccess } from './app-rewrite.ts';
import type { CompileContext } from './context.ts';
import { compileTsClosedDefaultExpr } from './default-value.ts';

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
): { readonly checks: readonly string[]; readonly props: readonly string[]; readonly omitAssigns: readonly string[] } {
  const resolved = resolveNamedVariantKeys(vn, namedFields, opts);
  const wireReqDefs = opts.wire_require_defaults === true;
  const extraMode =
    resolveVariantCodecOptions(
      opts,
      vn,
      namedFields.map(f => f.name),
    ).extra_keys ?? 'reject';
  const checks: string[] = [];
  if (extraMode === 'reject') {
    const allowed = [...extraAllowedKeys, ...resolved.map(r => r.wk)];
    checks.push(
      `${indent}for (const _k of Object.keys(${objVar})) { if (!${JSON.stringify(allowed)}.includes(_k)) ${errsVar}.push({ path: _jp(path, _k), message: \`Unknown key "\${_k}"\` }); }`,
    );
  }
  const props: string[] = [];
  const omitAssigns: string[] = [];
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
        omitAssigns.push(`if (${hasProp}) _out[${JSON.stringify(wk)}] = ${decRead};`);
      } else {
        const defExpr = compileTsClosedDefaultExpr(nf.defaultValue!, nf.type, meta, fOpts, `${vn}.${nf.name}`);
        props.push(`${tsObjPropKey(wk)}: ${hasProp} ? ${decRead} : ${defExpr}`);
      }
    } else if (isOpt && fMode === 'omit') {
      omitAssigns.push(`if (${hasProp}) _out[${JSON.stringify(wk)}] = ${decRead};`);
    } else {
      const fallback = fMode === 'undefined' ? 'undefined' : fMode === 'nullish' ? 'undefined' : 'null';
      props.push(`${tsObjPropKey(wk)}: ${hasProp} ? ${decRead} : ${fallback}`);
    }
  }
  return { checks, props, omitAssigns };
}

function emitNamedObjFromInternalExpr(
  vn: string,
  namedFields: readonly NamedVariantField[],
  prefixProps: readonly string[],
  wName: string,
  wireCtx: CompileContext,
  oracleCtx: CompileContext,
  meta: AppCodecMeta,
  opts: CodecOptions,
): string {
  const props: string[] = [...prefixProps];
  const omitStmts: string[] = [];
  resolveNamedVariantKeys(vn, namedFields, opts).forEach(({ nf, wk, isOpt, fMode, fOpts }, i) => {
    const src = `v.args[${i}]`;
    if (isOpt && fMode === 'omit') {
      const uf = unwrapType(nf.type);
      const elemT = uf.kind === 'option' ? uf.elem : nf.type;
      const elemConv = compileCodecConvertExpr('_fo', elemT, wireCtx, meta, codecForType(elemT, meta, opts), 'from', oracleCtx);
      omitStmts.push(`{ const _fo = ${src}; if (_fo !== null) _out[${JSON.stringify(wk)}] = ${elemConv}; }`);
    } else {
      props.push(`${tsObjPropKey(wk)}: ${compileCodecConvertExpr(src, nf.type, wireCtx, meta, fOpts, 'from', oracleCtx)}`);
    }
  });
  if (omitStmts.length > 0) {
    return `(() => { const _out: Record<string, unknown> = { ${props.join(', ')} }; ${omitStmts.join(' ')} return _out as unknown as ${wName}; })()`;
  }
  return `{ ${props.join(', ')} }`;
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
    const rawRead = `((v as Record<string, unknown>)[${JSON.stringify(wk)}] as ${wireTypeTS(nf.type, wireCtx, fOpts, false, meta)})`;
    const srcExpr =
      nf.defaultValue !== undefined && !wireReqDefs
        ? `(${tsHasOwnProp('v', wk)} ? ${rawRead} : ${compileTsClosedDefaultExpr(nf.defaultValue, nf.type, meta, fOpts, `${vn}.${nf.name}`)})`
        : isOpt && fMode !== 'null'
          ? `(${tsHasOwnProp('v', wk)} ? ${rawRead} : undefined)`
          : rawRead;
    return compileCodecConvertExpr(srcExpr, nf.type, wireCtx, meta, fOpts, 'to', oracleCtx);
  });
}

export function emitUnionHelpers(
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
  const isUntagged = opts.union_style === 'untagged_exclusive' || opts.union_style === 'untagged';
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
        const a0 = compileCodecConvertExpr(
          `v as ${wireTypeTS(argTs[0]!, wireCtx, opts, false, meta)}`,
          argTs[0]!,
          wireCtx,
          meta,
          opts,
          'to',
          oracleCtx,
        );
        toLines.push(`  if (${cond}) return { kind: ${JSON.stringify(vn)}, args: [${a0}] } as ${oName};`);
      } else {
        const args = argTs.map((at, i) =>
          compileCodecConvertExpr(
            `(v as readonly unknown[])[${i}] as ${wireTypeTS(at, wireCtx, opts, false, meta)}`,
            at,
            wireCtx,
            meta,
            opts,
            'to',
            oracleCtx,
          ),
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
          vCfg?.fields !== undefined && vCfg.fields.length > 0 && argTs.length > 0
            ? `(v as Record<string, unknown>)[${JSON.stringify(vCfg.fields[i] ?? resolveWireFieldName(`arg${i}`, opts))}] as ${wireTypeTS(at, wireCtx, opts, false, meta)}`
            : `((v as Record<string, unknown>)[${JSON.stringify(contentKey)}] as readonly unknown[])[${i}] as ${wireTypeTS(at, wireCtx, opts, false, meta)}`;
        return compileCodecConvertExpr(access, at, wireCtx, meta, opts, 'to', oracleCtx);
      });
      const rhs =
        argTs.length === 0 ? `{ kind: ${JSON.stringify(vn)} }` : `{ kind: ${JSON.stringify(vn)}, args: [${argExprs.join(', ')}] }`;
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
        fromLines.push(
          `    case ${JSON.stringify(vn)}: return ${emitNamedObjFromInternalExpr(vn, namedFields, [], wName, wireCtx, oracleCtx, meta, opts)};`,
        );
      } else if (argTs.length === 0) {
        fromLines.push(`    case ${JSON.stringify(vn)}: return ${wireVariantTagLiteral(resolveUnionVariantWireTag(vn, opts))};`);
      } else if (argTs.length === 1) {
        fromLines.push(
          `    case ${JSON.stringify(vn)}: return ${compileCodecConvertExpr('v.args[0]', argTs[0]!, wireCtx, meta, opts, 'from', oracleCtx)};`,
        );
      } else {
        const args = argTs.map((at, i) => compileCodecConvertExpr(`v.args[${i}]`, at, wireCtx, meta, opts, 'from', oracleCtx));
        fromLines.push(`    case ${JSON.stringify(vn)}: return [${args.join(', ')}];`);
      }
      continue;
    }
    const { tagField, wireTag } = resolveUnionTagMeta(vn, u.namedVariants !== undefined && u.namedVariants.size > 0, opts);
    if (namedFields !== undefined) {
      fromLines.push(
        `    case ${JSON.stringify(vn)}: return ${emitNamedObjFromInternalExpr(vn, namedFields, [`${tsObjPropKey(tagField)}: ${wireVariantTagLiteral(wireTag)}`], wName, wireCtx, oracleCtx, meta, opts)};`,
      );
    } else if (vCfg?.fields !== undefined && vCfg.fields.length > 0 && argTs.length > 0) {
      const props = [`${tsObjPropKey(tagField)}: ${wireVariantTagLiteral(wireTag)}`];
      argTs.forEach((at, i) => {
        const fn = vCfg.fields![i] ?? resolveWireFieldName(`arg${i}`, opts);
        props.push(`${tsObjPropKey(fn)}: ${compileCodecConvertExpr(`v.args[${i}]`, at, wireCtx, meta, opts, 'from', oracleCtx)}`);
      });
      fromLines.push(`    case ${JSON.stringify(vn)}: return { ${props.join(', ')} };`);
    } else if (argTs.length === 0) {
      fromLines.push(`    case ${JSON.stringify(vn)}: return { ${tsObjPropKey(tagField)}: ${wireVariantTagLiteral(wireTag)} };`);
    } else {
      const contentKey = opts.content_field ?? 'args';
      const args = argTs.map((at, i) => compileCodecConvertExpr(`v.args[${i}]`, at, wireCtx, meta, opts, 'from', oracleCtx));
      fromLines.push(
        `    case ${JSON.stringify(vn)}: return { ${tsObjPropKey(tagField)}: ${wireVariantTagLiteral(wireTag)}, ${tsObjPropKey(contentKey)}: [${args.join(', ')}] };`,
      );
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
      decLines.push('  {', '    const _ve: DecodeError[] = [];');
      if (namedFields !== undefined) {
        decLines.push('    const _vo = _dObj(raw, path, _ve);', '    if (_vo !== null) {');
        const { checks, props, omitAssigns } = emitNamedObjDecodeStmts(vn, namedFields, '_vo', '_ve', [], wireCtx, meta, opts, '      ');
        decLines.push(...checks);
        const spread =
          resolveVariantCodecOptions(
            opts,
            vn,
            namedFields.map(f => f.name),
          ).extra_keys === 'passthrough'
            ? '..._vo, '
            : '';
        if (omitAssigns.length > 0) {
          decLines.push(`      const _out: Record<string, unknown> = { ${spread}${props.join(', ')} };`);
          for (const oa of omitAssigns) decLines.push(`      ${oa}`);
          decLines.push(
            `      const _vv = _out as unknown as ${wName};`,
            `      if (_ve.length === 0) _matches.push({ name: ${JSON.stringify(vn)}, val: _vv });`,
            '    }',
          );
        } else {
          decLines.push(
            `      const _vv = { ${spread}${props.join(', ')} } as ${wName};`,
            `      if (_ve.length === 0) _matches.push({ name: ${JSON.stringify(vn)}, val: _vv });`,
            '    }',
          );
        }
      } else if (argTs.length === 0) {
        const lit = wireVariantTagLiteral(resolveUnionVariantWireTag(vn, opts));
        decLines.push(`    if (raw === ${lit}) _matches.push({ name: ${JSON.stringify(vn)}, val: ${lit} as ${wName} });`);
      } else if (argTs.length === 1) {
        const valExpr = compileDecodeValueExpr('raw', argTs[0]!, 'path', '_ve', wireCtx, meta, opts);
        decLines.push(
          `    const _vv = ${valExpr};`,
          `    if (_ve.length === 0) _matches.push({ name: ${JSON.stringify(vn)}, val: _vv as ${wName} });`,
        );
      } else {
        decLines.push(`    const _va = _dTupleArr(raw, path, _ve, ${argTs.length});`, `    if (_va.length === ${argTs.length}) {`);
        const args = argTs.map((at, i) => compileDecodeValueExpr(`_va[${i}]`, at, `_jpi(path, ${i})`, '_ve', wireCtx, meta, opts));
        decLines.push(
          `      const _vv: ${wName} = [${args.join(', ')}];`,
          `      if (_ve.length === 0) _matches.push({ name: ${JSON.stringify(vn)}, val: _vv });`,
          '    }',
        );
      }
      decLines.push('  }');
    }
    if (opts.union_style === 'untagged_exclusive') {
      decLines.push(
        '  if (_matches.length === 1) return _matches[0]!.val;',
        `  if (_matches.length > 1) errs.push({ path, message: \`Ambiguous untagged union ${wName}: matched multiple variants (\${_matches.map((m) => m.name).join(', ')})\` });`,
        `  else errs.push({ path, message: ${JSON.stringify(`Invalid untagged union ${wName}: matched no variants`)} });`,
        `  return {} as ${wName};`,
        '}',
      );
    } else {
      decLines.push(
        '  if (_matches.length >= 1) return _matches[0]!.val;',
        `  errs.push({ path, message: ${JSON.stringify(`Invalid untagged union ${wName}: matched no variants`)} });`,
        `  return {} as ${wName};`,
        '}',
      );
    }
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
      const { checks, props, omitAssigns } = emitNamedObjDecodeStmts(
        vn,
        namedFields,
        'obj',
        'errs',
        [tagField],
        wireCtx,
        meta,
        opts,
        '    ',
      );
      decLines.push(...checks);
      const spread =
        resolveVariantCodecOptions(
          opts,
          vn,
          namedFields.map(f => f.name),
        ).extra_keys === 'passthrough'
          ? '...obj, '
          : '';
      if (omitAssigns.length > 0) {
        decLines.push(
          `    const _out: Record<string, unknown> = { ${spread}${tsObjPropKey(tagField)}: ${wireVariantTagLiteral(wireTag)}, ${props.join(', ')} };`,
        );
        for (const oa of omitAssigns) decLines.push(`    ${oa}`);
        decLines.push(`    return _out as unknown as ${wName};`);
      } else {
        decLines.push(
          `    return { ${spread}${tsObjPropKey(tagField)}: ${wireVariantTagLiteral(wireTag)}, ${props.join(', ')} } as ${wName};`,
        );
      }
    } else if (vCfg?.fields !== undefined && vCfg.fields.length > 0 && argTs.length > 0) {
      const props = [`${tsObjPropKey(tagField)}: ${wireVariantTagLiteral(wireTag)}`];
      argTs.forEach((at, i) => {
        const fn = vCfg.fields![i] ?? resolveWireFieldName(`arg${i}`, opts);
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
