/**
 * Disjointness (E312 / E313) and tagged discriminator collision (E315) checks
 * computed over Core `WirePlan` resolved shapes (T4 / F11 / F12).
 */

import {
  discriminatorCollides,
  positionalPayloadMode,
  resolvePositionalVariant,
  taggedUnionDefaultDiscriminator,
  untaggedObjectDisjoint,
} from '../../canon_core.rules.canon.ts';
import type { TaggedDiscriminator } from '../../canon_core.types.canon.ts';
import { resolveVariantCodecOptions, resolveWireFieldName, type CodecOptions } from '../../config-codec.ts';
import type { Span } from '../../diagnostics.ts';
import { matchesPattern } from '../../string-formats.ts';
import type { SemType } from '../../types.ts';
import { checkScalarWireOverlap, MAX_WIRE_SHAPE_DEPTH } from './shape.ts';
import type { WirePlanDiagnostic, WireShape } from './types.ts';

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
      if (s.closedValues !== undefined && s.closedValues.size > 0) return [...s.closedValues][0]!;
      return s.intRange !== undefined && Number.isFinite(s.intRange.min) ? s.intRange.min : 0;
    case 'string':
      return s.closedLiterals !== undefined && s.closedLiterals.size > 0 ? [...s.closedLiterals][0]! : '<string>';
    case 'bytes':
      return '<bytes>';
    case 'array':
      return s.fixedLen !== undefined ? Array(s.fixedLen).fill(null) : [];
    case 'object':
      return {};
    default:
      return null;
  }
}

export function witnessObjectJson(a: Extract<WireShape, { kind: 'object' }>, b: Extract<WireShape, { kind: 'object' }>): string {
  const keys = [...new Set([...a.reqKeys, ...b.reqKeys])].filter(k => a.allKeys.has(k) && b.allKeys.has(k)).sort();
  const obj: Record<string, unknown> = {};
  for (const k of keys) {
    const aF = a.fields.get(k);
    const bF = b.fields.get(k);
    obj[k] = aF?.nullable && bF?.nullable ? null : placeholderForShape(aF ?? bF);
  }
  return JSON.stringify(obj);
}

/** Pairwise disjointness check over two resolved `WireShape` trees (F11). */
export function pairDisjointness(a: WireShape, b: WireShape, depth: number): 'disjoint_ok' | 'overlap_e312' | 'non_strict_e313' {
  if (a.kind === 'unknown' || b.kind === 'unknown') return 'overlap_e312';
  const aNull = a.kind === 'null' || a.nullable === true;
  const bNull = b.kind === 'null' || b.nullable === true;
  if (aNull && bNull) return 'overlap_e312';
  if (a.kind === 'null' || b.kind === 'null') return 'disjoint_ok';
  if (a.kind === 'union' || b.kind === 'union') {
    const aAlts = a.kind === 'union' ? a.alternatives : [a];
    const bAlts = b.kind === 'union' ? b.alternatives : [b];
    let sawNonStrict = false;
    for (const aa of aAlts) {
      for (const bb of bAlts) {
        const v = pairDisjointness(aa, bb, depth + 1);
        if (v === 'overlap_e312') return 'overlap_e312';
        if (v === 'non_strict_e313') sawNonStrict = true;
      }
    }
    return sawNonStrict ? 'non_strict_e313' : 'disjoint_ok';
  }

  // Scalar shapes delegate domain overlap directly to the Core spec rule.
  if (
    (a.kind === 'string' || a.kind === 'number' || a.kind === 'bool' || a.kind === 'bytes') &&
    (b.kind === 'string' || b.kind === 'number' || b.kind === 'bool' || b.kind === 'bytes')
  ) {
    if (a.scalarKind !== undefined && b.scalarKind !== undefined) {
      if (checkScalarWireOverlap(a.scalarKind, b.scalarKind) === 'wso_disjoint') return 'disjoint_ok';
    } else if (a.kind !== b.kind) {
      return 'disjoint_ok';
    }
    if (a.kind === 'bool' && b.kind === 'bool') {
      return a.closedValues !== undefined && b.closedValues !== undefined && !setsIntersect(a.closedValues, b.closedValues)
        ? 'disjoint_ok'
        : 'overlap_e312';
    }
    if (a.kind === 'string' && b.kind === 'string') {
      return a.closedLiterals !== undefined && b.closedLiterals !== undefined && !setsIntersect(a.closedLiterals, b.closedLiterals)
        ? 'disjoint_ok'
        : 'overlap_e312';
    }
    if (a.kind === 'number' && b.kind === 'number') {
      if (a.closedValues !== undefined && b.closedValues !== undefined && !setsIntersect(a.closedValues, b.closedValues)) {
        return 'disjoint_ok';
      }
      if (a.intRange !== undefined && b.intRange !== undefined) {
        if (a.intRange.max < b.intRange.min || b.intRange.max < a.intRange.min) return 'disjoint_ok';
      }
      return 'overlap_e312';
    }
    return 'overlap_e312';
  }

  if (a.kind !== b.kind) return 'disjoint_ok';
  if (a.kind === 'array' && b.kind === 'array') {
    return a.fixedLen !== undefined && b.fixedLen !== undefined && a.fixedLen !== b.fixedLen ? 'disjoint_ok' : 'overlap_e312';
  }
  if (a.kind === 'object' && b.kind === 'object') {
    if (a.restKeyPattern !== undefined) {
      for (const rk of b.reqKeys) {
        if (!a.allKeys.has(rk) && !matchesPattern(rk, a.restKeyPattern)) return 'disjoint_ok';
      }
    }
    if (b.restKeyPattern !== undefined) {
      for (const rk of a.reqKeys) {
        if (!b.allKeys.has(rk) && !matchesPattern(rk, b.restKeyPattern)) return 'disjoint_ok';
      }
    }
    const aReqSubBAll = [...a.reqKeys].every(k => b.allKeys.has(k));
    const bReqSubAAll = [...b.reqKeys].every(k => a.allKeys.has(k));
    const aHasExclReq = [...a.reqKeys].some(k => !b.allKeys.has(k));
    const bHasExclReq = [...b.reqKeys].some(k => !a.allKeys.has(k));
    const verdict = untaggedObjectDisjoint(aReqSubBAll, bReqSubAAll, a.extraStrict && b.extraStrict, aHasExclReq, bHasExclReq);
    if (verdict === 'disjoint_ok') return 'disjoint_ok';
    if (depth < MAX_WIRE_SHAPE_DEPTH) {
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

/** Checks a tagged union for `E315` discriminator collisions across named AND positional variants (F12). */
export function checkTaggedUnionCollisions(
  areaName: string,
  unionName: string,
  u: Extract<SemType, { kind: 'union' }>,
  opts: CodecOptions,
  file: string,
  span: Span,
): WirePlanDiagnostic[] {
  const diags: WirePlanDiagnostic[] = [];
  const hasNamed = u.namedVariants !== undefined && u.namedVariants.size > 0;
  const defaultDisc: TaggedDiscriminator = taggedUnionDefaultDiscriminator(hasNamed);
  const defaultTagField = defaultDisc === 'disc_tag' ? 'tag' : 'kind';

  for (const [vn, argTs] of u.variants) {
    const vCfg = opts.variants?.[vn];
    const tagField = (vCfg?.tag_field ? vCfg.tag_field : undefined) ?? opts.tag_field ?? defaultTagField;
    const nf = u.namedVariants?.get(vn);
    if (nf !== undefined && nf.length > 0) {
      const vOpts = resolveVariantCodecOptions(
        opts,
        vn,
        nf.map(f => f.name),
      );
      for (const f of nf) {
        const wk = resolveWireFieldName(f.name, vOpts);
        if (discriminatorCollides(f.name === tagField, wk === tagField)) {
          diags.push({
            code: 'E315',
            file,
            span,
            area: areaName,
            message: `Tagged union "${unionName}" variant "${vn}" field "${f.name}" (wire key "${wk}") collides with discriminator "${tagField}".`,
            hint: `Rename field "${f.name}" via codec fields: { ... } or set a different tag_field.`,
          });
        }
      }
      continue;
    }

    const configuredFields = vCfg?.fields ?? [];
    const hasNamedPayload = positionalPayloadMode(configuredFields.length > 0) === 'pos_payload_named';
    if (!hasNamedPayload || argTs.length === 0) continue;
    for (let i = 0; i < argTs.length; i++) {
      const fieldName = configuredFields[i] ?? resolveWireFieldName(`arg${i}`, opts);
      if (resolvePositionalVariant(true, discriminatorCollides(false, fieldName === tagField)) === 'pos_verdict_e315') {
        diags.push({
          code: 'E315',
          file,
          span,
          area: areaName,
          message: `Tagged union "${unionName}" positional variant "${vn}" payload field "${fieldName}" collides with discriminator "${tagField}".`,
          hint: `Rename payload field "${fieldName}" in variants.${vn}.fields or set a different tag_field.`,
        });
      }
    }
  }
  return diags;
}

/** Checks an untagged exclusive union for key collisions, `E312` overlap, and `E313` non-strictness (F11). */
export function checkUntaggedUnionShapes(
  areaName: string,
  unionName: string,
  entries: readonly { readonly name: string; readonly shape: WireShape }[],
  opts: CodecOptions,
  file: string,
  span: Span,
): WirePlanDiagnostic[] {
  const diags: WirePlanDiagnostic[] = [];
  for (const v of entries) {
    if (v.shape.kind === 'object' && v.shape.keyCollisions.length > 0) {
      diags.push({
        code: 'E312',
        file,
        span,
        area: areaName,
        message: `Untagged exclusive union "${unionName}" variant "${v.name}" has colliding wire keys: ${v.shape.keyCollisions.join(', ')}.`,
        hint: 'Rename the colliding field(s) via codec fields: { ... }.',
      });
    }
  }
  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      const a = entries[i]!;
      const b = entries[j]!;
      const verdict = pairDisjointness(a.shape, b.shape, 0);
      if (verdict === 'disjoint_ok') continue;
      if (verdict === 'non_strict_e313') {
        diags.push({
          code: 'E313',
          file,
          span,
          area: areaName,
          message: `Untagged exclusive union "${unionName}" uses non-strict extra_keys "${opts.extra_keys}" without symmetric required-key exclusion between variants "${a.name}" and "${b.name}".`,
          hint: 'Set extra_keys: "reject" or ensure each variant requires a wire key absent from the other.',
        });
      } else {
        const witness =
          a.shape.kind === 'object' && b.shape.kind === 'object' ? ` Witness JSON: ${witnessObjectJson(a.shape, b.shape)}.` : '';
        diags.push({
          code: 'E312',
          file,
          span,
          area: areaName,
          message: `Untagged exclusive union "${unionName}" variants "${a.name}" and "${b.name}" have overlapping wire shapes.${witness}`,
          hint: 'Add a distinguishing required wire key, tighten disjoint literal/interval domains, or use union_style: "tagged".',
        });
      }
    }
  }
  return diags;
}
