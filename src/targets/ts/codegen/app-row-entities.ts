import { resolveFieldOptionMode, resolveWireFieldName, type CodecOptions } from '../../../core/config-codec.ts';
import type { AreaEnv, ProgramEnv } from '../../../core/env.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { codecForType, codecForTypeEntry, compileCodecConvertExpr, formatWireRecordField, type AppCodecMeta } from './app-codec.ts';
import { tsObjPropKey, tsPropAccess } from './app-rewrite.ts';
import type { RowActionSpec } from './app-modular-imports.ts';
import type { CompileContext } from './context.ts';
import { sanitizeIdent, typeKey } from './names.ts';

export interface RowEntitySpec {
  readonly key: string;
  readonly areaName: string;
  readonly entityName: string;
  readonly rowTypeName: string;
  readonly converterSuffix: string;
  readonly oracleTypeName: string;
  readonly fields: ReadonlyMap<string, SemType>;
  readonly needsFromRow: boolean;
  readonly needsToRow: boolean;
  readonly hasNonStringIdField: boolean;
}

export function collectRowEntities(
  rowActions: readonly RowActionSpec[],
  area: AreaEnv,
  program: ProgramEnv,
  wireCtx: CompileContext,
  oracleCtx: CompileContext,
): readonly RowEntitySpec[] {
  const fromRowKeys = new Set<string>();
  const toRowKeys = new Set<string>();
  const map = new Map<string, Omit<RowEntitySpec, 'needsFromRow' | 'needsToRow'>>();
  const addEntity = (entArea: string, entName: string): void => {
    const k = typeKey(entArea, entName);
    if (map.has(k)) return;
    const owner = program.areas.get(entArea) ?? area;
    const te = owner.types.get(entName);
    const u = te !== undefined ? unwrapType(te.semType) : undefined;
    if (u === undefined || u.kind !== 'entity') return;
    const fields = new Map<string, SemType>();
    for (const [fn, fi] of u.fields) {
      if (fi.isGhost) continue;
      fields.set(fn, fi.type);
    }
    const wName = wireCtx.tsNameByKey.get(k) ?? sanitizeIdent(entName);
    const oName = oracleCtx.tsNameByKey.get(k) ?? `_O_${sanitizeIdent(entName)}`;
    const rowTypeName = `${wName}Row`;
    const idFt = fields.get('id');
    const idUnwrapped = idFt !== undefined ? unwrapType(idFt) : undefined;
    const hasNonStringIdField = idUnwrapped !== undefined && idUnwrapped.kind !== 'string';
    map.set(k, {
      key: k,
      areaName: entArea,
      entityName: entName,
      rowTypeName,
      converterSuffix: sanitizeIdent(rowTypeName),
      oracleTypeName: oName,
      fields,
      hasNonStringIdField,
    });
  };
  for (const ra of rowActions) {
    for (const ep of ra.analysis.entityParams) {
      addEntity(ep.entityArea, ep.entityName);
      fromRowKeys.add(typeKey(ep.entityArea, ep.entityName));
    }
    for (const cv of ra.analysis.createdVars) {
      addEntity(cv.entityArea, cv.entityName);
      toRowKeys.add(typeKey(cv.entityArea, cv.entityName));
    }
  }
  return [...map.values()].map(s => ({ ...s, needsFromRow: fromRowKeys.has(s.key), needsToRow: toRowKeys.has(s.key) }));
}

export function compileRowFieldToInternalExpr(
  fn: string,
  ft: SemType,
  rowExpr: string,
  wireCtx: CompileContext,
  oracleCtx: CompileContext,
  meta: AppCodecMeta,
  opts: CodecOptions,
): string {
  const wk = resolveWireFieldName(fn, opts);
  const uf = unwrapType(ft);
  const fieldOpts: CodecOptions =
    uf.kind === 'option' && !needsBoxedOption(uf.elem)
      ? { ...opts, option: resolveFieldOptionMode(fn, wk, opts) }
      : codecForType(ft, meta, opts);
  return compileCodecConvertExpr(tsPropAccess(rowExpr, wk), ft, wireCtx, meta, fieldOpts, 'to', oracleCtx);
}

export function compileRowFieldFromInternalExpr(
  fn: string,
  ft: SemType,
  valExpr: string,
  wireCtx: CompileContext,
  oracleCtx: CompileContext,
  meta: AppCodecMeta,
  opts: CodecOptions,
): { readonly wk: string; readonly fMode?: string; readonly valueExpr: string; readonly omitStmt?: string } {
  const wk = resolveWireFieldName(fn, opts);
  const uf = unwrapType(ft);
  if (uf.kind === 'option' && !needsBoxedOption(uf.elem)) {
    const fMode = resolveFieldOptionMode(fn, wk, opts);
    const fieldOpts: CodecOptions = { ...opts, option: fMode };
    const converted = compileCodecConvertExpr(valExpr, ft, wireCtx, meta, fieldOpts, 'from', oracleCtx);
    if (fMode === 'omit') {
      const innerConv = compileCodecConvertExpr('_fo', uf.elem, wireCtx, meta, opts, 'from', oracleCtx);
      return {
        wk,
        fMode,
        valueExpr: `((_fo) => _fo === null ? undefined : ${innerConv})(${valExpr})`,
        omitStmt: `{ const _fo = ${valExpr}; if (_fo !== null) _out[${JSON.stringify(wk)}] = ${innerConv}; }`,
      };
    }
    return { wk, fMode, valueExpr: converted };
  }
  return { wk, valueExpr: compileCodecConvertExpr(valExpr, ft, wireCtx, meta, codecForType(ft, meta, opts), 'from', oracleCtx) };
}

export function emitRowEntityConverters(
  lines: string[],
  spec: RowEntitySpec,
  wireCtx: CompileContext,
  oracleCtx: CompileContext,
  meta: AppCodecMeta,
): void {
  const opts = codecForTypeEntry(spec.areaName, spec.entityName, meta);
  const hasIdField = [...spec.fields.keys()].some(fn => resolveWireFieldName(fn, opts) === 'id' || fn === 'id');
  lines.push(`export interface ${spec.rowTypeName} {`);
  if (!hasIdField) lines.push('  readonly id?: string;');
  for (const [fn, ft] of spec.fields) lines.push(`  ${formatWireRecordField(fn, ft, wireCtx, opts, meta)};`);
  lines.push('}');

  const entries = [...spec.fields.entries()];
  if (spec.needsFromRow) {
    const toProps = entries.map(
      ([fn, ft]) => `${tsObjPropKey(fn)}: ${compileRowFieldToInternalExpr(fn, ft, 'row', wireCtx, oracleCtx, meta, opts)}`,
    );
    lines.push(`function _rowTo_${spec.converterSuffix}(row: ${spec.rowTypeName}): ${spec.oracleTypeName}_Fields {`);
    if (entries.length === 0) lines.push('  void row;');
    lines.push(`  return { ${toProps.join(', ')} };`);
    lines.push('}');
  }
  if (spec.needsToRow) {
    const fromProps: string[] = [];
    const omitStmts: string[] = [];
    for (const [fn, ft] of entries) {
      const conv = compileRowFieldFromInternalExpr(fn, ft, `f.${fn}`, wireCtx, oracleCtx, meta, opts);
      if (conv.omitStmt !== undefined) omitStmts.push(conv.omitStmt);
      else fromProps.push(`${tsObjPropKey(conv.wk)}: ${conv.valueExpr}`);
    }
    lines.push(`function _fieldsToRow_${spec.converterSuffix}(f: ${spec.oracleTypeName}_Fields): ${spec.rowTypeName} {`);
    if (entries.length === 0) lines.push('  void f;');
    if (omitStmts.length > 0) {
      lines.push(`  const _out: Record<string, unknown> = { ${fromProps.join(', ')} };`);
      for (const s of omitStmts) lines.push(`  ${s}`);
      lines.push(`  return _out as unknown as ${spec.rowTypeName};`);
    } else {
      lines.push(`  return { ${fromProps.join(', ')} };`);
    }
    lines.push('}');
  }
  lines.push('');
}
