/**
 * Shared recursive Python map-key canonicalization spec resolver for both
 * stdlib `python-app` codecs and Pydantic v2 wire schemas.
 */

import { codecForType, type AppCodecMeta } from '../../../core/app-codec.ts';
import type { CodecOptions } from '../../../core/config-codec.ts';
import { mapKeyModeSpec } from '../../../core/ir/wire-plan/defaults.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';

export type PyRecordKeyFieldMapper = (
  record: Extract<SemType, { kind: 'record' }>,
  recordOpts: CodecOptions,
) => readonly { readonly type: SemType; readonly keys: readonly string[] }[];

/** Resolves a recursive map-key normalization descriptor for `t`, parameterized by record field naming. */
export function resolvePyMapKeyMode(
  t: SemType,
  meta: AppCodecMeta,
  opts: CodecOptions,
  mapRecordFields: PyRecordKeyFieldMapper,
  seen: Set<SemType> = new Set(),
): unknown {
  if (seen.has(t)) return 'default';
  seen.add(t);
  const u = unwrapType(t);
  if (u.kind === 'record') {
    const rOpts = codecForType(u, meta, opts);
    const fields: Record<string, unknown> = {};
    for (const entry of mapRecordFields(u, rOpts)) {
      const m = resolvePyMapKeyMode(entry.type, meta, codecForType(entry.type, meta, rOpts), mapRecordFields, seen);
      if (m !== 'default') {
        for (const k of entry.keys) fields[k] = m;
      }
    }
    return Object.keys(fields).length > 0 ? { fields } : 'default';
  }
  if (u.kind === 'tuple') {
    const elems = u.elems.map(el => resolvePyMapKeyMode(el, meta, codecForType(el, meta, opts), mapRecordFields, seen));
    return elems.some(m => m !== 'default') ? { tuple: elems } : 'default';
  }
  if (u.kind === 'list' || u.kind === 'set') {
    const inner = resolvePyMapKeyMode(u.elem, meta, codecForType(u.elem, meta, opts), mapRecordFields, seen);
    return inner !== 'default' ? { list: inner } : 'default';
  }
  return mapKeyModeSpec(t, meta, opts);
}
