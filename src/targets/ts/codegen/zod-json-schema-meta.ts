/**
 * Lowers structural Canon `where` predicates and `Set<T>` uniqueness into a single
 * merged JSON Schema 2020-12 `.meta({ ... })` literal for Zod 4 (`z.toJSONSchema()`).
 *
 * Consumes `whereShapeEmitsMeta` and `shouldEmitJsonSchemaId` from
 * `canon_typescript.rules.canon.ts`.
 */

import type { AppCodecMeta } from '../../../core/app-codec.ts';
import { codecForType } from '../../../core/app-codec.ts';
import type { Expr } from '../../../core/ast-expr.ts';
import { resolveWireFieldName, resolveWireMemberName, type CodecOptions } from '../../../core/config-codec.ts';
import { isSelfExpr, unwrapParen, unwrapSomeExpr } from '../../../core/refinement-atoms.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { shouldEmitJsonSchemaId, whereShapeEmitsMeta } from '../canon_typescript.rules.canon.ts';
import type { JsonSchemaIdAction, WhereMetaShape } from '../canon_typescript.types.canon.ts';
import { splitLogicalChain } from './zod-refinements.ts';

type JsonScalar = string | number | boolean | null;
type JsonObj = Record<string, unknown>;

type LitResult = { readonly ok: true; readonly value: JsonScalar } | { readonly ok: false };

function extractSelfField(expr: Expr, requireRecord: boolean, baseType: SemType): string | null {
  if (requireRecord && unwrapType(baseType).kind !== 'record') return null;
  const u = unwrapParen(expr);
  return u.kind === 'field' && isSelfExpr(u.target) ? u.field.name : null;
}

function fieldSemType(baseType: SemType, fieldName: string | undefined): SemType {
  if (fieldName === undefined) return baseType;
  const bt = unwrapType(baseType);
  if (bt.kind !== 'record') return baseType;
  return bt.fields.get(fieldName) ?? baseType;
}

function extractJsonLiteral(
  expr: Expr,
  baseType: SemType,
  opts: CodecOptions,
  meta: AppCodecMeta,
  enumMemberMap?: ReadonlyMap<string, string>,
  fieldName?: string,
): LitResult {
  const u = unwrapParen(expr);
  const someArg = unwrapSomeExpr(u);
  if (someArg !== null) {
    const rawTarget = unwrapType(fieldSemType(baseType, fieldName));
    if (rawTarget.kind !== 'option') return { ok: false };
    const inner = extractJsonLiteral(someArg, rawTarget.elem, opts, meta, enumMemberMap);
    return inner.ok && inner.value !== null ? inner : { ok: false };
  }
  const targetType = unwrapType(fieldSemType(baseType, fieldName));
  const decStr = (opts.decimal ?? 'string') !== 'number';

  switch (u.kind) {
    case 'bool':
      return { ok: true, value: u.value };
    case 'int':
      return Number.isSafeInteger(u.value) ? { ok: true, value: u.value } : { ok: false };
    case 'string':
      return { ok: true, value: u.value };
    case 'none':
      return { ok: true, value: null };
    case 'decimal':
      return { ok: true, value: decStr ? u.raw : Number(u.raw) };
    case 'unary': {
      if (u.op !== '-') return { ok: false };
      const inner = unwrapParen(u.operand);
      if (inner.kind === 'int' && Number.isSafeInteger(-inner.value)) return { ok: true, value: -inner.value };
      if (inner.kind === 'decimal') return { ok: true, value: decStr ? `-${inner.raw}` : -Number(inner.raw) };
      return { ok: false };
    }
    case 'ref': {
      const seg = u.name.segments[u.name.segments.length - 1]?.name ?? '';
      if (seg.length === 0) return { ok: false };
      if (targetType.kind === 'enum' || targetType.kind === 'lattice' || targetType.kind === 'subset') {
        if (targetType.intValues !== undefined) {
          const iv = targetType.intValues.get(seg);
          return iv !== undefined ? { ok: true, value: iv } : { ok: false };
        }
        const ownerBase = meta.byAreaName?.get(targetType.area) ?? meta.areaCodec;
        return { ok: true, value: resolveWireMemberName(seg, codecForType(targetType, meta, ownerBase)) };
      }
      return { ok: true, value: enumMemberMap?.get(seg) ?? seg };
    }
    default:
      return { ok: false };
  }
}

function extractNullCheck(expr: Expr, baseType: SemType): { readonly field: string; readonly isNone: boolean } | null {
  const u = unwrapParen(expr);
  if (u.kind !== 'binary' || (u.op !== '==' && u.op !== '!=')) return null;
  const lf = extractSelfField(u.left, true, baseType);
  const rf = extractSelfField(u.right, true, baseType);
  const ln = unwrapParen(u.left).kind === 'none';
  const rn = unwrapParen(u.right).kind === 'none';
  if (lf !== null && rn) return { field: lf, isNone: u.op === '==' };
  if (rf !== null && ln) return { field: rf, isNone: u.op === '==' };
  return null;
}

function extractEqLit(
  expr: Expr,
  baseType: SemType,
  opts: CodecOptions,
  meta: AppCodecMeta,
  enumMemberMap?: ReadonlyMap<string, string>,
): { readonly field?: string; readonly value: JsonScalar; readonly negated: boolean } | null {
  const u = unwrapParen(expr);
  if (u.kind !== 'binary' || (u.op !== '==' && u.op !== '!=')) return null;
  const negated = u.op === '!=';
  const lf = extractSelfField(u.left, true, baseType);
  const rf = extractSelfField(u.right, true, baseType);
  if (lf !== null) {
    const lit = extractJsonLiteral(u.right, baseType, opts, meta, enumMemberMap, lf);
    return lit.ok ? { field: lf, value: lit.value, negated } : null;
  }
  if (rf !== null) {
    const lit = extractJsonLiteral(u.left, baseType, opts, meta, enumMemberMap, rf);
    return lit.ok ? { field: rf, value: lit.value, negated } : null;
  }
  if (isSelfExpr(u.left)) {
    const lit = extractJsonLiteral(u.right, baseType, opts, meta, enumMemberMap);
    return lit.ok ? { value: lit.value, negated } : null;
  }
  if (isSelfExpr(u.right)) {
    const lit = extractJsonLiteral(u.left, baseType, opts, meta, enumMemberMap);
    return lit.ok ? { value: lit.value, negated } : null;
  }
  return null;
}

function addDepReq(depReq: Map<string, Set<string>>, fromWire: string, toWire: string): void {
  let set = depReq.get(fromWire);
  if (set === undefined) {
    set = new Set<string>();
    depReq.set(fromWire, set);
  }
  set.add(toWire);
}

/** Returns `.meta({ uniqueItems: true })` for `Set<T>` wire schemas. */
export function buildSetUniqueItemsMetaExpr(): string {
  const shape: WhereMetaShape = 'meta_set_unique_items';
  return whereShapeEmitsMeta(shape) ? '.meta({ uniqueItems: true })' : '';
}

/** Returns `.meta({ id: "<TypeName>" })` when `json_schema_ids` is enabled and `typeName` is non-empty. */
export function buildJsonSchemaIdMetaExpr(jsonSchemaIds: boolean, typeName: string | undefined): string {
  const hasName = typeName !== undefined && typeName.length > 0;
  const action: JsonSchemaIdAction = shouldEmitJsonSchemaId(jsonSchemaIds, hasName);
  return action === 'emit_schema_id' ? `.meta({ id: ${JSON.stringify(typeName)} })` : '';
}

function buildStringKeyJsonSchema(keyType: SemType): JsonObj {
  const u = unwrapType(keyType);
  const schema: JsonObj = { type: 'string' };
  if (u.kind === 'refined' && u.base === 'string') {
    if (u.min > 0) schema['minLength'] = u.min;
    if (u.max < Number.MAX_SAFE_INTEGER) schema['maxLength'] = u.max;
    const patterns: string[] = [];
    if (u.pattern !== undefined) patterns.push(u.pattern);
    if (u.alphabet === 'digits') patterns.push('^[0-9]*$');
    else if (u.alphabet === 'hex') patterns.push('^[0-9a-fA-F]*$');
    else if (u.alphabet === 'ascii_printable') patterns.push('^[\\x20-\\x7e]*$');
    if (u.format === 'uuid') schema['format'] = 'uuid';
    else if (u.format === 'email') schema['format'] = 'email';
    else if (u.format === 'iso_date') schema['format'] = 'date';
    else if (u.format === 'slug') patterns.push('^[a-z0-9]+(?:-[a-z0-9]+)*$');
    else if (u.format === 'https_url') {
      schema['format'] = 'uri';
      patterns.push('^https://(\\[[0-9A-Fa-f:.]+\\]|[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?)(:[0-9]{1,5})?([/?#][^\\s\\x00-\\x1f\\x7f]*)?$');
    }
    if (patterns.length === 1) schema['pattern'] = patterns[0];
    else if (patterns.length > 1) schema['allOf'] = patterns.map(pattern => ({ pattern }));
  }
  return schema;
}

/** Returns `.meta({ propertyNames, minProperties?, maxProperties? })` for a mixed fixed + `..rest: Map<K, V>` record. */
export function buildRecordRestPropertyNamesMetaExpr(
  fixedWireKeys: readonly string[],
  keyType: SemType,
  fixedRequiredCount = 0,
  lenBounds?: { readonly min: number; readonly max: number },
): string {
  const keySchema = buildStringKeyJsonSchema(keyType);
  const propNames: JsonObj = fixedWireKeys.length > 0 ? { anyOf: [{ enum: [...fixedWireKeys] }, keySchema] } : keySchema;
  const meta: JsonObj = { propertyNames: propNames };
  if (lenBounds !== undefined) {
    if (lenBounds.min > 0) meta['minProperties'] = fixedRequiredCount + lenBounds.min;
    if (lenBounds.max < Number.MAX_SAFE_INTEGER) meta['maxProperties'] = fixedWireKeys.length + lenBounds.max;
  }
  return `.meta(${JSON.stringify(meta)})`;
}

function emitClassifiedClause(
  shape: WhereMetaShape,
  clause: JsonObj,
  notClauses: JsonObj[],
  anyOfClauses: JsonObj[],
  ifThenClauses: JsonObj[],
): void {
  if (!whereShapeEmitsMeta(shape)) return;
  if (shape === 'meta_mutual_exclusion' || shape === 'meta_forbidden_literal') notClauses.push(clause);
  else if (shape === 'meta_at_least_one_of') anyOfClauses.push(clause);
  else if (shape === 'meta_if_then') ifThenClauses.push(clause);
}

function propConstSchema(wireField: string, value: JsonScalar): JsonObj {
  return { properties: { [wireField]: { const: value } }, required: [wireField] };
}

/**
 * Lowers decidable `where` conjuncts into a single merged `.meta({...})` string,
 * or `""` when no conjunct matches any supported JSON Schema 2020-12 shape.
 */
export function buildWhereJsonSchemaMetaExpr(
  where: Expr,
  baseType: SemType,
  opts: CodecOptions,
  meta: AppCodecMeta,
  enumMemberMap?: ReadonlyMap<string, string>,
): string {
  const wireName = (canon: string): string => (unwrapType(baseType).kind === 'record' ? resolveWireFieldName(canon, opts) : canon);

  const depReq = new Map<string, Set<string>>();
  const posProps: Record<string, JsonObj> = {};
  let posConst: JsonScalar | undefined;
  const notClauses: JsonObj[] = [];
  const anyOfClauses: JsonObj[] = [];
  const ifThenClauses: JsonObj[] = [];
  const allOfExtra: JsonObj[] = [];

  for (const conj of splitLogicalChain(where, 'and')) {
    // 1. Optional-field implication: `self.a != none implies self.b != none`
    if (conj.kind === 'binary' && conj.op === 'implies') {
      const ln = extractNullCheck(conj.left, baseType);
      const rn = extractNullCheck(conj.right, baseType);
      if (ln !== null && !ln.isNone && rn !== null && !rn.isNone) {
        if (whereShapeEmitsMeta('meta_dependent_required')) {
          addDepReq(depReq, wireName(ln.field), wireName(rn.field));
        }
        continue;
      }
      // 5. Simple field-value / presence if/then:
      //    `self.f == <lit> implies self.k == none | != none | == <lit2>`
      //    `self.f != none | == none implies self.k == <lit2> | != <lit2>`
      const rhsLit = extractEqLit(conj.right, baseType, opts, meta, enumMemberMap);
      if (ln !== null && rhsLit !== null && rhsLit.field !== undefined && rhsLit.value !== null) {
        const wL = wireName(ln.field);
        const ifSchema: JsonObj = ln.isNone ? { not: { required: [wL] } } : { required: [wL] };
        const cObj = propConstSchema(wireName(rhsLit.field), rhsLit.value);
        const thenSchema: JsonObj = rhsLit.negated ? { not: cObj } : cObj;
        emitClassifiedClause('meta_if_then', { if: ifSchema, then: thenSchema }, notClauses, anyOfClauses, ifThenClauses);
        continue;
      }
      const cond = extractEqLit(conj.left, baseType, opts, meta, enumMemberMap);
      if (cond !== null && cond.field !== undefined && !cond.negated) {
        const ifSchema = propConstSchema(wireName(cond.field), cond.value);
        if (rn !== null) {
          const wK = wireName(rn.field);
          const thenSchema: JsonObj = rn.isNone ? { not: { required: [wK] } } : { required: [wK] };
          emitClassifiedClause('meta_if_then', { if: ifSchema, then: thenSchema }, notClauses, anyOfClauses, ifThenClauses);
          continue;
        }
        if (rhsLit !== null && rhsLit.field !== undefined) {
          const wK = wireName(rhsLit.field);
          const cObj = propConstSchema(wK, rhsLit.value);
          const thenSchema: JsonObj = rhsLit.negated ? { not: cObj } : cObj;
          emitClassifiedClause('meta_if_then', { if: ifSchema, then: thenSchema }, notClauses, anyOfClauses, ifThenClauses);
          continue;
        }
      }
    }

    // 2. Mutual exclusion: `not (self.a != none and self.b != none)`
    if (conj.kind === 'unary' && conj.op === 'not') {
      const innerParts = splitLogicalChain(conj.operand, 'and');
      if (innerParts.length >= 2) {
        const checks = innerParts.map(p => extractNullCheck(p, baseType));
        if (checks.every((c): c is { field: string; isNone: boolean } => c !== null && !c.isNone)) {
          const reqFields = checks.map(c => wireName(c.field));
          emitClassifiedClause('meta_mutual_exclusion', { not: { required: reqFields } }, notClauses, anyOfClauses, ifThenClauses);
          continue;
        }
      }
    }

    // 1b / 2b / 3. Disjunction forms (`or`)
    if (conj.kind === 'binary' && conj.op === 'or') {
      const dis = splitLogicalChain(conj, 'or');
      const checks = dis.map(p => extractNullCheck(p, baseType));
      const a = checks[0];
      const b = checks[1];
      if (dis.length === 2 && a !== undefined && a !== null && b !== undefined && b !== null) {
        if (a.isNone && !b.isNone) {
          if (whereShapeEmitsMeta('meta_dependent_required')) addDepReq(depReq, wireName(a.field), wireName(b.field));
          continue;
        }
        if (!a.isNone && b.isNone) {
          if (whereShapeEmitsMeta('meta_dependent_required')) addDepReq(depReq, wireName(b.field), wireName(a.field));
          continue;
        }
        if (a.isNone && b.isNone) {
          emitClassifiedClause(
            'meta_mutual_exclusion',
            { not: { required: [wireName(a.field), wireName(b.field)] } },
            notClauses,
            anyOfClauses,
            ifThenClauses,
          );
          continue;
        }
      }
      if (dis.length >= 2 && checks.every((c): c is { field: string; isNone: boolean } => c !== null && !c.isNone)) {
        const branches = checks.map(c => ({ required: [wireName(c.field)] }));
        emitClassifiedClause('meta_at_least_one_of', { anyOf: branches }, notClauses, anyOfClauses, ifThenClauses);
        continue;
      }
      if (dis.length >= 2 && checks.every((c): c is { field: string; isNone: boolean } => c !== null && c.isNone)) {
        const reqFields = checks.map(c => wireName(c.field));
        emitClassifiedClause('meta_mutual_exclusion', { not: { required: reqFields } }, notClauses, anyOfClauses, ifThenClauses);
        continue;
      }
    }

    // 4. Forbidden literal: `self != <lit>` or `self.f != <lit>`, and positive literal `const`
    const eqLit = extractEqLit(conj, baseType, opts, meta, enumMemberMap);
    if (eqLit !== null && eqLit.value !== null) {
      if (eqLit.negated) {
        const clause: JsonObj =
          eqLit.field !== undefined ? { not: propConstSchema(wireName(eqLit.field), eqLit.value) } : { not: { const: eqLit.value } };
        emitClassifiedClause('meta_forbidden_literal', clause, notClauses, anyOfClauses, ifThenClauses);
        continue;
      }
      if (eqLit.field !== undefined) {
        const wf = wireName(eqLit.field);
        if (posProps[wf] === undefined) posProps[wf] = { const: eqLit.value };
        else allOfExtra.push({ properties: { [wf]: { const: eqLit.value } } });
      } else if (posConst === undefined) {
        posConst = eqLit.value;
      } else {
        allOfExtra.push({ const: eqLit.value });
      }
      continue;
    }

    // Unrecognized shape -> `meta_none` (skip `.meta(...)`, kept in `.check(...)`).
    void whereShapeEmitsMeta('meta_none');
  }

  const out: JsonObj = {};
  const allOf: JsonObj[] = [];
  if (posConst !== undefined) out['const'] = posConst;
  // Use `allOf` for record `properties` const constraints so Zod 4 `z.toJSONSchema()` does not overwrite emitted sibling properties.
  if (Object.keys(posProps).length > 0) allOf.push({ properties: posProps });
  allOf.push(...allOfExtra);
  if (depReq.size > 0) {
    const depObj: Record<string, string[]> = {};
    for (const [k, set] of depReq) depObj[k] = [...set];
    out['dependentRequired'] = depObj;
  }
  if (notClauses.length === 1) out['not'] = notClauses[0]!['not'];
  else if (notClauses.length > 1) allOf.push(...notClauses);
  if (anyOfClauses.length === 1) out['anyOf'] = anyOfClauses[0]!['anyOf'];
  else if (anyOfClauses.length > 1) allOf.push(...anyOfClauses);
  if (ifThenClauses.length === 1) {
    out['if'] = ifThenClauses[0]!['if'];
    out['then'] = ifThenClauses[0]!['then'];
  } else if (ifThenClauses.length > 1) {
    allOf.push(...ifThenClauses);
  }
  if (allOf.length > 0) out['allOf'] = allOf;

  return Object.keys(out).length > 0 ? `.meta(${JSON.stringify(out)})` : '';
}
