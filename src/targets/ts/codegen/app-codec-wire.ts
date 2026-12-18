import { resolveFieldOptionMode, resolveWireFieldName, type CodecOptions } from '../../../core/config-codec.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { tsTypePropKey } from './app-rewrite.ts';
import type { CompileContext } from './context.ts';
import { sanitizeIdent, typeKey } from './names.ts';

export function wireOptionSuffix(mode: string): string {
  if (mode === 'undefined' || mode === 'omit') return ' | undefined';
  if (mode === 'nullish') return ' | null | undefined';
  return ' | null';
}

/** Returns the wire-level TypeScript type expression for `t`. */
export function wireTypeTS(
  t: SemType,
  wireCtx: CompileContext,
  opts: CodecOptions,
  forReturn = false,
): string {
  if (t.kind === 'refined_alias') {
    return wireCtx.tsNameByKey.get(typeKey(t.area, t.name)) ?? sanitizeIdent(t.name);
  }
  const u = unwrapType(t);
  switch (u.kind) {
    case 'unit': return forReturn ? 'void' : 'undefined';
    case 'bool': return 'boolean';
    case 'string': return 'string';
    case 'int':
      return opts.int === 'bigint' ? 'bigint' : 'number';
    case 'duration':
      return (opts.duration_int ?? opts.int) === 'bigint' ? 'bigint' : 'number';
    case 'timestamp':
      if (opts.wire === 'bytes') return 'Uint8Array';
      if (opts.wire === 'string') return 'string';
      return (opts.timestamp_int ?? opts.int) === 'bigint' ? 'bigint' : 'number';
    case 'refined':
      return u.base === 'int' ? (opts.int === 'bigint' ? 'bigint' : 'number') : 'string';
    case 'opaque':
      return wireCtx.tsNameByKey.get(typeKey(u.area, u.name)) ?? (opts.wire === 'bytes' ? 'Uint8Array' : 'string');
    case 'atom':
    case 'entity':
    case 'enum':
    case 'lattice':
    case 'subset':
    case 'union':
      return wireCtx.tsNameByKey.get(typeKey(u.area, u.name)) ?? sanitizeIdent(u.name);
    case 'record':
      if (u.area !== undefined && u.name !== undefined) {
        return wireCtx.tsNameByKey.get(typeKey(u.area, u.name)) ?? sanitizeIdent(u.name);
      }
      return emitInlineWireRecordTS(u.fields, wireCtx, opts);
    case 'option':
      if (needsBoxedOption(u.elem)) {
        return `({ readonly tag: 'none' } | { readonly tag: 'some'; readonly value: ${wireTypeTS(u.elem, wireCtx, opts)} })`;
      }
      return `(${wireTypeTS(u.elem, wireCtx, opts)}${wireOptionSuffix(opts.option ?? 'null')})`;
    case 'result':
      return `CanonResult<${wireTypeTS(u.ok, wireCtx, opts)}, ${wireTypeTS(u.err, wireCtx, opts)}>`;
    case 'list':
    case 'set':
      return `readonly (${wireTypeTS(u.elem, wireCtx, opts)})[]`;
    case 'tuple':
      return `readonly [${u.elems.map((e) => wireTypeTS(e, wireCtx, opts)).join(', ')}]`;
    case 'map':
      return `readonly (readonly [${wireTypeTS(u.key, wireCtx, opts)}, ${wireTypeTS(u.value, wireCtx, opts)}])[]`;
    case 'never':
      return 'never';
    default:
      return 'unknown';
  }
}

function emitInlineWireRecordTS(
  fields: ReadonlyMap<string, SemType>,
  wireCtx: CompileContext,
  opts: CodecOptions,
): string {
  const parts: string[] = [];
  for (const [fn, ft] of fields) {
    parts.push(formatWireRecordField(fn, ft, wireCtx, opts));
  }
  return `{ ${parts.join('; ')} }`;
}

/** Formats one record field for wire TS types. */
export function formatWireRecordField(
  fn: string,
  ft: SemType,
  wireCtx: CompileContext,
  opts: CodecOptions,
): string {
  const wk = resolveWireFieldName(fn, opts);
  const k = tsTypePropKey(wk);
  const uf = unwrapType(ft);
  if (uf.kind === 'option' && !needsBoxedOption(uf.elem)) {
    const fMode = resolveFieldOptionMode(fn, wk, opts);
    const optMark = fMode === 'undefined' || fMode === 'omit' || fMode === 'nullish' ? '?' : '';
    return `readonly ${k}${optMark}: ${wireTypeTS(uf.elem, wireCtx, opts)}${wireOptionSuffix(fMode)}`;
  }
  return `readonly ${k}: ${wireTypeTS(ft, wireCtx, opts)}`;
}
