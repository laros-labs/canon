/**
 * Schema fragment merging, literal/path extraction, and residual policy helpers
 * for direct Draft 2020-12 JSON Schema lowering.
 */

import type { Expr } from '../../core/ast.ts';
import type { CodecFieldOptionMode } from '../../core/config-codec.ts';
import type { AreaEnv, ProgramEnv } from '../../core/env.ts';
import { asIntLiteral, unwrapParen, unwrapSomeExpr } from '../../core/refinement-atoms.ts';
import { unwrapType, type SemType } from '../../core/types.ts';
import { jsonSchemaResidualAction } from '../canon_targets.rules.canon.ts';
import {
  JSON_SCHEMA_RESIDUAL_ACTION_MEMBERS,
  type JsonSchemaResidualAction,
  type JsonSchemaStrictMode,
} from '../canon_targets.types.canon.ts';

export type JsonSchemaObj = Record<string, unknown>;

export interface PredicateLowerContext {
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
  readonly mode: JsonSchemaStrictMode;
  readonly selfVar?: string;
  readonly selfType?: SemType;
  readonly fieldWireName: (field: string) => string;
  readonly fieldOptionMode?: (field: string, wireName: string) => CodecFieldOptionMode;
  readonly recordRequiredCount?: number;
  readonly recordFixedCount?: number;
  readonly enumWireValue?: (enumArea: string, enumName: string, member: string) => string | number;
  readonly visitedGrids?: ReadonlySet<string>;
}

export interface PredicateLowerResult {
  readonly schema: JsonSchemaObj | null;
  readonly residuals: readonly string[];
}

export function isSelfRef(expr: Expr, selfVar?: string): boolean {
  const e = unwrapParen(expr);
  if (e.kind === 'self') return true;
  return selfVar !== undefined && e.kind === 'ref' && e.name.segments.length === 1 && e.name.segments[0]!.name === selfVar;
}

export function extractSelfFieldPath(expr: Expr, selfVar?: string): readonly string[] | null {
  const e = unwrapParen(expr);
  if (e.kind !== 'field') return null;
  const inner = unwrapParen(e.target);
  if (isSelfRef(inner, selfVar)) return [e.field.name];
  const parent = extractSelfFieldPath(inner, selfVar);
  return parent !== null ? [...parent, e.field.name] : null;
}

export { asIntLiteral, unwrapParen, unwrapSomeExpr };

export function extractLiteral(expr: Expr, ctx: PredicateLowerContext): { readonly value: string | number | boolean | null } | null {
  const e = unwrapParen(expr);
  if (e.kind === 'string' || e.kind === 'bool') return { value: e.value };
  if (e.kind === 'none') return { value: null };
  const intLit = asIntLiteral(e);
  if (intLit !== null) return { value: intLit };
  if (e.kind === 'ref') {
    const last = e.name.segments[e.name.segments.length - 1]!.name;
    const areaName = e.name.segments.length > 1 ? e.name.segments[0]!.name : ctx.area.areaName;
    const area = ctx.program.areas.get(areaName);
    if (area !== undefined) {
      for (const td of area.types.values()) {
        const u = unwrapType(td.semType);
        if ((u.kind === 'enum' || u.kind === 'subset' || u.kind === 'lattice') && u.members.includes(last)) {
          return { value: ctx.enumWireValue ? ctx.enumWireValue(u.area, u.name, last) : last };
        }
      }
    }
  }
  return null;
}

export function isFieldOmitMode(field: string, wireKey: string, ctx: PredicateLowerContext): boolean {
  const optMode = ctx.fieldOptionMode ? ctx.fieldOptionMode(field, wireKey) : 'null';
  return optMode === 'omit' || optMode === 'undefined';
}

export function isFieldPresentSchema(field: string, wireKey: string, ctx: PredicateLowerContext): JsonSchemaObj {
  return isFieldOmitMode(field, wireKey, ctx)
    ? { required: [wireKey] }
    : { required: [wireKey], properties: { [wireKey]: { not: { type: 'null' } } } };
}

export function wrapFieldPath(path: readonly string[], leaf: JsonSchemaObj, ctx: PredicateLowerContext): JsonSchemaObj {
  let cur = leaf;
  for (let i = path.length - 1; i >= 0; i--) {
    cur = { properties: { [ctx.fieldWireName(path[i]!)]: cur } };
  }
  return cur;
}

/** Returns `true` for `{}` (trivially true), `false` for `{"not":{}}` (trivially false), else `null`. */
export function trivialBoolSchema(schema: JsonSchemaObj): boolean | null {
  const keys = Object.keys(schema);
  if (keys.length === 0) return true;
  if (keys.length === 1 && schema.not !== undefined && typeof schema.not === 'object' && Object.keys(schema.not as object).length === 0) {
    return false;
  }
  return null;
}

const COUPLED_KEYWORD_GROUPS: readonly (readonly string[])[] = [
  ['if', 'then', 'else'],
  ['contains', 'minContains', 'maxContains'],
];

function pickKeywordGroup(obj: JsonSchemaObj, keys: readonly string[]): JsonSchemaObj | null {
  const picked: JsonSchemaObj = {};
  let found = false;
  for (const k of keys) {
    if (k in obj) {
      picked[k] = obj[k];
      found = true;
    }
  }
  return found ? picked : null;
}

/** Merges two JSON Schema fragments cleanly without overwriting colliding or splitting coupled keywords. */
export function mergeJsonSchemaFragments(base: JsonSchemaObj, extra: JsonSchemaObj): JsonSchemaObj {
  if (trivialBoolSchema(base) === true) return extra;
  if (trivialBoolSchema(extra) === true) return base;
  const out: JsonSchemaObj = { ...base };
  const allOfExtra: JsonSchemaObj[] = [];
  const skipKeys = new Set<string>();
  for (const group of COUPLED_KEYWORD_GROUPS) {
    const outGroup = pickKeywordGroup(out, group);
    const extraGroup = pickKeywordGroup(extra, group);
    if (outGroup !== null && extraGroup !== null) {
      for (const k of group) skipKeys.add(k);
      if (JSON.stringify(outGroup) !== JSON.stringify(extraGroup)) allOfExtra.push(extraGroup);
    }
  }
  for (const [k, v] of Object.entries(extra)) {
    if (skipKeys.has(k)) continue;
    if (k === 'allOf' && Array.isArray(v)) {
      allOfExtra.push(...(v as JsonSchemaObj[]));
      continue;
    }
    if (k === 'required' && Array.isArray(v)) {
      const prev = Array.isArray(out.required) ? (out.required as string[]) : [];
      out.required = [...new Set([...prev, ...(v as string[])])];
      continue;
    }
    if (k === 'dependentRequired' && typeof v === 'object' && v !== null) {
      const prev = (typeof out.dependentRequired === 'object' && out.dependentRequired !== null ? out.dependentRequired : {}) as Record<
        string,
        string[]
      >;
      const next: Record<string, string[]> = { ...prev };
      for (const [dk, dv] of Object.entries(v as Record<string, string[]>)) {
        next[dk] = [...new Set([...(next[dk] ?? []), ...dv])];
      }
      out.dependentRequired = next;
      continue;
    }
    if (k === 'properties' && typeof v === 'object' && v !== null) {
      if (typeof out.properties === 'object' && out.properties !== null) {
        const mergedProps: Record<string, JsonSchemaObj> = { ...(out.properties as Record<string, JsonSchemaObj>) };
        for (const [pk, pv] of Object.entries(v as Record<string, JsonSchemaObj>)) {
          mergedProps[pk] = pk in mergedProps ? mergeJsonSchemaFragments(mergedProps[pk]!, pv) : pv;
        }
        out.properties = mergedProps;
      } else {
        out.properties = v;
      }
      continue;
    }
    if (k in out) {
      if (JSON.stringify(out[k]) !== JSON.stringify(v)) allOfExtra.push({ [k]: v });
      continue;
    }
    out[k] = v;
  }
  if (allOfExtra.length > 0) {
    const prevAllOf = Array.isArray(out.allOf) ? (out.allOf as JsonSchemaObj[]) : [];
    out.allOf = [...prevAllOf, ...allOfExtra];
  }
  return out;
}

/** Applies residual policy (`js_residual_none` / `js_residual_emit_x_meta` / `js_residual_error_e338`). */
export function finalizeWithResiduals(
  schema: JsonSchemaObj,
  residuals: readonly string[],
  mode: JsonSchemaStrictMode,
  subjectName: string,
): JsonSchemaObj {
  const action: JsonSchemaResidualAction = jsonSchemaResidualAction(mode, residuals.length > 0);
  if (action === JSON_SCHEMA_RESIDUAL_ACTION_MEMBERS[0]) return schema;
  if (action === JSON_SCHEMA_RESIDUAL_ACTION_MEMBERS[2]) {
    throw new Error(`E338: Cannot lower predicate(s) on "${subjectName}" to strict JSON Schema: ${residuals.join('; ')}`);
  }
  return { ...schema, 'x-canon-residual-refinements': [...residuals] };
}
