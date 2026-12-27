import { codecForType, wireEnumMembers, type AppCodecMeta } from '../../../core/app-codec.ts';
import { resolveCodecBytesEncoding, type CodecOptions } from '../../../core/config-codec.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { tsAppIdentityCodecPolicy } from '../canon_typescript.rules.canon.ts';
import { typeKey } from './names.ts';

interface CodecProps {
  readonly isBrandedHandle: boolean;
  readonly requiresSorting: boolean;
  readonly representationMatches: boolean;
}

function classifyEnumCodecProps(
  u: Extract<SemType, { kind: 'enum' | 'lattice' | 'subset' }>,
  meta: AppCodecMeta,
  opts: CodecOptions,
): CodecProps {
  if (u.intValues !== undefined) {
    return { isBrandedHandle: false, requiresSorting: false, representationMatches: false };
  }
  const tOpts = codecForType(u, meta, opts);
  const wireMems = wireEnumMembers(u, tOpts);
  const matches = u.members.length === wireMems.length && u.members.every((m, i) => m === wireMems[i]);
  return { isBrandedHandle: false, requiresSorting: false, representationMatches: matches };
}

function classifyContainerCodecProps(
  u: Extract<SemType, { kind: 'option' | 'list' | 'set' | 'tuple' | 'map' }>,
  meta: AppCodecMeta,
  opts: CodecOptions,
  dir: 'to' | 'from',
  seen: Set<string>,
): CodecProps {
  switch (u.kind) {
    case 'option':
      return {
        isBrandedHandle: false,
        requiresSorting: false,
        representationMatches:
          !needsBoxedOption(u.elem) &&
          (opts.option ?? 'null') === 'null' &&
          isIdentityCodec(u.elem, meta, codecForType(u.elem, meta, opts), dir, seen),
      };
    case 'list':
      return {
        isBrandedHandle: false,
        requiresSorting: false,
        representationMatches: isIdentityCodec(u.elem, meta, codecForType(u.elem, meta, opts), dir, seen),
      };
    case 'set':
      return {
        isBrandedHandle: false,
        requiresSorting: true,
        representationMatches: isIdentityCodec(u.elem, meta, codecForType(u.elem, meta, opts), dir, seen),
      };
    case 'tuple':
      return {
        isBrandedHandle: false,
        requiresSorting: false,
        representationMatches: u.elems.every(e => isIdentityCodec(e, meta, codecForType(e, meta, opts), dir, seen)),
      };
    case 'map':
      return {
        isBrandedHandle: false,
        requiresSorting: true,
        representationMatches:
          isIdentityCodec(u.key, meta, codecForType(u.key, meta, opts), dir, seen) &&
          isIdentityCodec(u.value, meta, codecForType(u.value, meta, opts), dir, seen),
      };
  }
}

function classifyCodecProps(t: SemType, meta: AppCodecMeta, opts: CodecOptions, dir: 'to' | 'from', seen: Set<string>): CodecProps {
  if (t.kind === 'refined_alias') {
    const k = `ra:${dir}:${typeKey(t.area, t.name)}`;
    if (seen.has(k)) return { isBrandedHandle: false, requiresSorting: false, representationMatches: true };
    seen.add(k);
    const baseOpts = codecForType(t, meta);
    const mergedOpts = opts.option !== undefined ? { ...baseOpts, option: opts.option } : baseOpts;
    return { isBrandedHandle: false, requiresSorting: false, representationMatches: isIdentityCodec(t.base, meta, mergedOpts, dir, seen) };
  }
  const u = unwrapType(t);
  switch (u.kind) {
    case 'bool':
    case 'string':
      return { isBrandedHandle: false, requiresSorting: false, representationMatches: true };
    case 'bytes':
      return { isBrandedHandle: false, requiresSorting: false, representationMatches: resolveCodecBytesEncoding(opts) === 'raw' };
    case 'int':
      return { isBrandedHandle: false, requiresSorting: false, representationMatches: opts.int === 'bigint' };
    case 'duration':
      return {
        isBrandedHandle: false,
        requiresSorting: false,
        representationMatches:
          opts.temporal !== 'iso_string' && opts.temporal !== 'temporal_api' && (opts.duration_int ?? opts.int) === 'bigint',
      };
    case 'timestamp':
      return {
        isBrandedHandle: false,
        requiresSorting: false,
        representationMatches:
          opts.temporal !== 'iso_string' &&
          opts.temporal !== 'temporal_api' &&
          opts.wire !== 'bytes' &&
          opts.wire !== 'string' &&
          (opts.timestamp_int ?? opts.int) === 'bigint',
      };
    case 'refined':
      return { isBrandedHandle: false, requiresSorting: false, representationMatches: u.base === 'string' || opts.int === 'bigint' };
    case 'atom':
    case 'entity':
      return { isBrandedHandle: true, requiresSorting: false, representationMatches: true };
    case 'opaque': {
      const tOpts = codecForType(u, meta, opts);
      return { isBrandedHandle: true, requiresSorting: false, representationMatches: tOpts.wire !== 'bytes' };
    }
    case 'enum':
    case 'lattice':
    case 'subset':
      return classifyEnumCodecProps(u, meta, opts);
    case 'option':
    case 'list':
    case 'set':
    case 'tuple':
    case 'map':
      return classifyContainerCodecProps(u, meta, opts, dir, seen);
    case 'record':
    case 'union':
    case 'result':
    case 'decimal':
    case 'interval':
    case 'unit':
    default:
      return { isBrandedHandle: false, requiresSorting: false, representationMatches: false };
  }
}

/**
 * Returns `true` when the wire-level TypeScript type and internal oracle type have
 * identical runtime values in `dir` (`'to'` = wire -> oracle, `'from'` = oracle -> wire)
 * according to `ts_app_identity_codec_policy`.
 */
export function isIdentityCodec(
  t: SemType,
  meta: AppCodecMeta,
  opts: CodecOptions,
  dir: 'to' | 'from',
  seen: Set<string> = new Set(),
): boolean {
  const props = classifyCodecProps(t, meta, opts, dir, seen);
  return tsAppIdentityCodecPolicy(
    dir === 'to' ? 'codec_to' : 'codec_from',
    props.isBrandedHandle,
    props.requiresSorting,
    props.representationMatches,
  );
}
