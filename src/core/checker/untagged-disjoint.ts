import { codecForType, codecForTypeEntry, resolveAreaAppCodec, type AppCodecMeta } from '../app-codec.ts';
import {
  decimalWireKind,
  discriminatorCollides,
  taggedUnionDefaultDiscriminator,
  temporalWireKind,
  untaggedObjectDisjoint,
  wireKeyRequired,
} from '../canon_core.rules.canon.ts';
import type {
  DecimalWireMode,
  TaggedDiscriminator,
  TemporalWireMode,
  WireOptionMode,
  WirePrimitiveKind,
} from '../canon_core.types.canon.ts';
import {
  resolveFieldOptionMode,
  resolveUnionVariantWireTag,
  resolveVariantCodecOptions,
  resolveWireFieldName,
  resolveWireMemberName,
  type CodecFieldOptionMode,
  type CodecOptions,
} from '../config-codec.ts';
import type { Diagnostic } from '../diagnostics.ts';
import { addDiag, fileForSpan, type AreaEnv, type ProgramEnv } from '../env.ts';
import { needsBoxedOption } from '../ir/canonical.ts';
import { extractRefinedIntRange, unwrapType, type NamedVariantField, type SemType } from '../types.ts';

const MAX_SHAPE_DEPTH = 8;

type IntInterval = { readonly min: number; readonly max: number };

type WireShape =
  | { readonly kind: 'null'; readonly nullable?: true }
  | { readonly kind: 'bool'; readonly closedValues?: ReadonlySet<boolean>; readonly nullable?: boolean }
  | { readonly kind: 'number'; readonly intRange?: IntInterval; readonly nullable?: boolean }
  | { readonly kind: 'string'; readonly closedLiterals?: ReadonlySet<string>; readonly nullable?: boolean }
  | { readonly kind: 'array'; readonly fixedLen?: number; readonly nullable?: boolean }
  | {
      readonly kind: 'object';
      readonly reqKeys: ReadonlySet<string>;
      readonly allKeys: ReadonlySet<string>;
      readonly fields: ReadonlyMap<string, WireShape>;
      readonly extraStrict: boolean;
      readonly keyCollisions: readonly string[];
      readonly nullable?: boolean;
    }
  | { readonly kind: 'unknown'; readonly nullable?: boolean };

function toWireOptionMode(mode: CodecFieldOptionMode): WireOptionMode {
  switch (mode) {
    case 'null':
      return 'opt_null';
    case 'omit':
      return 'opt_omit';
    case 'undefined':
      return 'opt_undefined';
    case 'nullish':
      return 'opt_nullish';
  }
}

function toTemporalWireMode(mode: CodecOptions['temporal']): TemporalWireMode {
  switch (mode) {
    case 'iso_string':
      return 'temporal_iso_string';
    case 'temporal_api':
      return 'temporal_temporal_api';
    case 'epoch_ms':
      return 'temporal_epoch_ms';
    default:
      return 'temporal_omitted';
  }
}

function toDecimalWireMode(mode: CodecOptions['decimal']): DecimalWireMode {
  return mode === 'number' ? 'dec_wire_number' : 'dec_wire_string';
}

function buildObjectShape(
  fields: readonly { readonly name: string; readonly type: SemType; readonly hasDefault: boolean }[],
  meta: AppCodecMeta,
  opts: CodecOptions,
  depth: number,
): Extract<WireShape, { kind: 'object' }> {
  const reqKeys = new Set<string>();
  const allKeys = new Set<string>();
  const fieldShapes = new Map<string, WireShape>();
  const keyCollisions: string[] = [];
  const wireRequireDefaults = opts.wire_require_defaults === true;

  for (const f of fields) {
    const wk = resolveWireFieldName(f.name, opts);
    if (allKeys.has(wk)) {
      keyCollisions.push(`"${f.name}" collides on wire key "${wk}"`);
    }
    allKeys.add(wk);
    const uf = unwrapType(f.type);
    const isOpt = uf.kind === 'option';
    const isBoxed = isOpt && needsBoxedOption(uf.elem);
    const optMode = resolveFieldOptionMode(f.name, wk, opts);
    if (wireKeyRequired(isOpt && !isBoxed, toWireOptionMode(optMode), f.hasDefault, wireRequireDefaults)) {
      reqKeys.add(wk);
    }
    const baseShape = wireShapeOfType(isOpt && !isBoxed ? uf.elem : f.type, meta, opts, depth + 1, false);
    const shape: WireShape =
      isOpt && !isBoxed && (optMode === 'null' || optMode === 'nullish') ? { ...baseShape, nullable: true } : baseShape;
    fieldShapes.set(wk, shape);
  }

  return { kind: 'object', reqKeys, allKeys, fields: fieldShapes, extraStrict: (opts.extra_keys ?? 'reject') === 'reject', keyCollisions };
}

function wireShapeOfType(t: SemType, meta: AppCodecMeta, ownerOpts: CodecOptions, depth: number, isVariantRoot: boolean): WireShape {
  if (depth > MAX_SHAPE_DEPTH) return { kind: 'unknown' };
  const intRangeRaw = extractRefinedIntRange(t);
  const u = unwrapType(t);
  switch (u.kind) {
    case 'unit':
      return { kind: 'null', nullable: true };
    case 'bool':
      return { kind: 'bool' };
    case 'timestamp':
    case 'duration': {
      const tOpts = isVariantRoot ? ownerOpts : codecForType(u, meta, meta.areaCodec);
      const prim: WirePrimitiveKind = temporalWireKind(
        u.kind === 'timestamp',
        toTemporalWireMode(tOpts.temporal),
        tOpts.temporal === undefined && tOpts.wire === 'string',
      );
      if (prim === 'wpk_string') return { kind: 'string' };
      return u.kind === 'duration' && intRangeRaw !== null
        ? { kind: 'number', intRange: { min: intRangeRaw.min, max: intRangeRaw.max } }
        : { kind: 'number' };
    }
    case 'int':
      return intRangeRaw !== null ? { kind: 'number', intRange: { min: intRangeRaw.min, max: intRangeRaw.max } } : { kind: 'number' };
    case 'decimal': {
      const dOpts = isVariantRoot ? ownerOpts : codecForType(u, meta, meta.areaCodec);
      const prim: WirePrimitiveKind = decimalWireKind(toDecimalWireMode(dOpts.decimal));
      return prim === 'wpk_number' ? { kind: 'number' } : { kind: 'string' };
    }
    case 'interval': {
      const elemShape = wireShapeOfType(u.elem, meta, ownerOpts, depth + 1, false);
      return {
        kind: 'object',
        reqKeys: new Set(['start', 'end']),
        allKeys: new Set(['start', 'end']),
        fields: new Map([
          ['start', elemShape],
          ['end', elemShape],
        ]),
        extraStrict: (ownerOpts.extra_keys ?? 'reject') === 'reject',
        keyCollisions: [],
      };
    }
    case 'refined':
      return u.base === 'int' ? { kind: 'number', intRange: { min: u.min, max: u.max } } : { kind: 'string' };
    case 'string':
    case 'atom':
    case 'entity':
    case 'opaque':
      return { kind: 'string' };
    case 'enum':
    case 'subset':
    case 'lattice': {
      // Never leak an outer union's per-type codec into top-level named enum/subset/lattice types.
      const ownFallback = meta.byAreaName?.get(u.area) ?? meta.areaCodec;
      const mOpts = codecForType(u, meta, ownFallback);
      return { kind: 'string', closedLiterals: new Set(u.members.map(m => resolveWireMemberName(m, mOpts))) };
    }
    case 'list':
    case 'set':
    case 'map':
      return { kind: 'array' };
    case 'tuple':
      return { kind: 'array', fixedLen: u.elems.length };
    case 'record': {
      // Only inline anonymous records inherit the enclosing union's codec options.
      const rOpts = u.name === undefined ? ownerOpts : codecForType(u, meta, meta.byAreaName?.get(u.area ?? '') ?? meta.areaCodec);
      const list = [...u.fields.entries()].map(([name, type]) => ({ name, type, hasDefault: false }));
      return buildObjectShape(list, meta, rOpts, depth);
    }
    case 'option': {
      if (needsBoxedOption(u.elem)) {
        return {
          kind: 'object',
          reqKeys: new Set(['tag']),
          allKeys: new Set(['tag', 'value']),
          fields: new Map([['tag', { kind: 'string', closedLiterals: new Set(['none', 'some']) }]]),
          extraStrict: true,
          keyCollisions: [],
        };
      }
      const inner = wireShapeOfType(u.elem, meta, ownerOpts, depth + 1, false);
      return { ...inner, nullable: true };
    }
    default:
      return { kind: 'unknown' };
  }
}

function wireShapeOfVariant(
  variantName: string,
  argTypes: readonly SemType[],
  namedFields: readonly NamedVariantField[] | undefined,
  meta: AppCodecMeta,
  opts: CodecOptions,
): WireShape {
  if (namedFields !== undefined) {
    const vOpts = resolveVariantCodecOptions(
      opts,
      variantName,
      namedFields.map(f => f.name),
    );
    return buildObjectShape(
      namedFields.map(f => ({ name: f.name, type: f.type, hasDefault: f.defaultValue !== undefined })),
      meta,
      vOpts,
      0,
    );
  }
  if (argTypes.length === 0) {
    const tagVal = resolveUnionVariantWireTag(variantName, opts);
    if (typeof tagVal === 'boolean') {
      return { kind: 'bool', closedValues: new Set([tagVal]) };
    }
    return { kind: 'string', closedLiterals: new Set([tagVal]) };
  }
  if (argTypes.length === 1) {
    const vOpts = resolveVariantCodecOptions(opts, variantName);
    return wireShapeOfType(argTypes[0]!, meta, vOpts, 1, true);
  }
  return { kind: 'array', fixedLen: argTypes.length };
}

function setsIntersect<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): boolean {
  for (const x of a) if (b.has(x)) return true;
  return false;
}

function placeholderForShape(s: WireShape | undefined): unknown {
  if (s === undefined) return null;
  switch (s.kind) {
    case 'null':
      return null;
    case 'bool':
      return s.closedValues !== undefined && s.closedValues.size > 0 ? [...s.closedValues][0]! : false;
    case 'number':
      return s.intRange !== undefined && Number.isFinite(s.intRange.min) ? s.intRange.min : 0;
    case 'string':
      return s.closedLiterals !== undefined && s.closedLiterals.size > 0 ? [...s.closedLiterals][0]! : '<string>';
    case 'array':
      return s.fixedLen !== undefined ? Array(s.fixedLen).fill(null) : [];
    case 'object':
      return {};
    default:
      return null;
  }
}

function witnessObjectJson(
  a: Extract<WireShape, { kind: 'object' }>,
  b: Extract<WireShape, { kind: 'object' }>,
): string {
  const keys = [...new Set([...a.reqKeys, ...b.reqKeys])].filter(k => a.allKeys.has(k) && b.allKeys.has(k)).sort();
  const obj: Record<string, unknown> = {};
  for (const k of keys) {
    const aF = a.fields.get(k);
    const bF = b.fields.get(k);
    obj[k] = aF?.nullable && bF?.nullable ? null : placeholderForShape(aF ?? bF);
  }
  return JSON.stringify(obj);
}

function pairDisjointness(a: WireShape, b: WireShape, depth: number): 'disjoint_ok' | 'overlap_e312' | 'non_strict_e313' {
  if (a.kind === 'unknown' || b.kind === 'unknown') return 'overlap_e312';
  const aNull = a.kind === 'null' || a.nullable === true;
  const bNull = b.kind === 'null' || b.nullable === true;
  if (aNull && bNull) return 'overlap_e312';
  if (a.kind === 'null' || b.kind === 'null') return 'disjoint_ok';
  if (a.kind !== b.kind) return 'disjoint_ok';

  if (a.kind === 'bool' && b.kind === 'bool') {
    if (a.closedValues !== undefined && b.closedValues !== undefined && !setsIntersect(a.closedValues, b.closedValues)) {
      return 'disjoint_ok';
    }
    return 'overlap_e312';
  }
  if (a.kind === 'array' && b.kind === 'array') {
    return a.fixedLen !== undefined && b.fixedLen !== undefined && a.fixedLen !== b.fixedLen ? 'disjoint_ok' : 'overlap_e312';
  }
  if (a.kind === 'string' && b.kind === 'string') {
    if (a.closedLiterals !== undefined && b.closedLiterals !== undefined && !setsIntersect(a.closedLiterals, b.closedLiterals)) {
      return 'disjoint_ok';
    }
    return 'overlap_e312';
  }
  if (a.kind === 'number' && b.kind === 'number') {
    if (a.intRange !== undefined && b.intRange !== undefined) {
      if (a.intRange.max < b.intRange.min || b.intRange.max < a.intRange.min) return 'disjoint_ok';
    }
    return 'overlap_e312';
  }
  if (a.kind === 'object' && b.kind === 'object') {
    const aReqSubBAll = [...a.reqKeys].every(k => b.allKeys.has(k));
    const bReqSubAAll = [...b.reqKeys].every(k => a.allKeys.has(k));
    const aHasExclReq = [...a.reqKeys].some(k => !b.allKeys.has(k));
    const bHasExclReq = [...b.reqKeys].some(k => !a.allKeys.has(k));
    const extraStrict = a.extraStrict && b.extraStrict;
    const verdict = untaggedObjectDisjoint(aReqSubBAll, bReqSubAAll, extraStrict, aHasExclReq, bHasExclReq);
    if (verdict === 'disjoint_ok') return 'disjoint_ok';
    if (depth < MAX_SHAPE_DEPTH) {
      for (const k of a.reqKeys) {
        if (!b.reqKeys.has(k)) continue;
        const af = a.fields.get(k);
        const bf = b.fields.get(k);
        if (af !== undefined && bf !== undefined && pairDisjointness(af, bf, depth + 1) === 'disjoint_ok') {
          return 'disjoint_ok';
        }
      }
    }
    return verdict;
  }
  return 'overlap_e312';
}

/** Checks that every `union_style: "untagged_exclusive"` union has provably disjoint wire shapes (E312 / E313). */
export function checkAreaUntaggedUnions(
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  manifestCodec?: CodecOptions,
  targetId = 'typescript',
): void {
  const meta = resolveAreaAppCodec(area, manifestCodec, targetId, program);
  for (const decl of area.spec.decls) {
    if (decl.kind !== 'TypeDecl' || decl.def.kind !== 'union') continue;
    const entry = area.types.get(decl.name.name);
    if (entry === undefined || entry.semType.kind !== 'union') continue;
    const opts = codecForTypeEntry(area.areaName, decl.name.name, meta);
    const u = entry.semType;
    const file = fileForSpan(area, decl.name.span);
    if (opts.union_style !== 'untagged_exclusive') {
      const hasNamed = u.namedVariants !== undefined && u.namedVariants.size > 0;
      const defaultDisc: TaggedDiscriminator = taggedUnionDefaultDiscriminator(hasNamed);
      const defaultTagField = defaultDisc === 'disc_tag' ? 'tag' : 'kind';
      for (const [vn] of u.variants) {
        const nf = u.namedVariants?.get(vn);
        if (nf === undefined || nf.length === 0) continue;
        const vCfg = opts.variants?.[vn];
        const tagField = (vCfg?.tag_field ? vCfg.tag_field : undefined) ?? opts.tag_field ?? defaultTagField;
        const vOpts = resolveVariantCodecOptions(opts, vn, nf.map(f => f.name));
        for (const f of nf) {
          const wk = resolveWireFieldName(f.name, vOpts);
          if (discriminatorCollides(f.name === tagField, wk === tagField)) {
            addDiag(
              diags,
              'E315',
              file,
              decl.name.span,
              `Tagged union "${decl.name.name}" variant "${vn}" field "${f.name}" (wire key "${wk}") collides with discriminator "${tagField}".`,
              {
                area: area.areaName,
                hint: `Rename field "${f.name}" via codec fields: { ... } or set a different tag_field.`,
              },
            );
          }
        }
      }
      continue;
    }

    const entries = [...u.variants.entries()].map(([name, argTypes]) => ({
      name,
      shape: wireShapeOfVariant(name, argTypes, u.namedVariants?.get(name), meta, opts),
    }));

    for (const v of entries) {
      if (v.shape.kind === 'object' && v.shape.keyCollisions.length > 0) {
        addDiag(
          diags,
          'E312',
          file,
          decl.name.span,
          `Untagged exclusive union "${decl.name.name}" variant "${v.name}" has colliding wire keys: ${v.shape.keyCollisions.join(', ')}.`,
          { area: area.areaName, hint: 'Rename the colliding field(s) via codec fields: { ... }.' },
        );
      }
    }

    for (let i = 0; i < entries.length; i++) {
      for (let j = i + 1; j < entries.length; j++) {
        const a = entries[i]!;
        const b = entries[j]!;
        const verdict = pairDisjointness(a.shape, b.shape, 0);
        if (verdict === 'disjoint_ok') continue;
        if (verdict === 'non_strict_e313') {
          addDiag(
            diags,
            'E313',
            file,
            decl.name.span,
            `Untagged exclusive union "${decl.name.name}" uses non-strict extra_keys "${opts.extra_keys}" without symmetric required-key exclusion between variants "${a.name}" and "${b.name}".`,
            {
              area: area.areaName,
              hint: 'Set extra_keys: "reject" or ensure each variant requires a wire key absent from the other.',
            },
          );
        } else {
          const witness =
            a.shape.kind === 'object' && b.shape.kind === 'object' ? ` Witness JSON: ${witnessObjectJson(a.shape, b.shape)}.` : '';
          addDiag(
            diags,
            'E312',
            file,
            decl.name.span,
            `Untagged exclusive union "${decl.name.name}" variants "${a.name}" and "${b.name}" have overlapping wire shapes.${witness}`,
            {
              area: area.areaName,
              hint: 'Add a distinguishing required wire key, tighten disjoint literal/interval domains, or use union_style: "tagged".',
            },
          );
        }
      }
    }
  }
}
