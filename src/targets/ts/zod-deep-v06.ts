import ts from 'typescript';
import { resolveWireFieldName, type CodecOptions } from '../../core/config-codec.ts';
import type { SemType } from '../../core/types.ts';
import { unwrapTsExpr } from './ts-program.ts';

export const V06_PRIMITIVE_COMPAT: Record<string, ReadonlySet<string>> = {
  timestamp: new Set(['z.bigint', 'z.number', 'z.date', 'z.string', 'z.literal']),
  duration: new Set(['z.bigint', 'z.number', 'z.literal']),
  opaque: new Set(['z.string', 'z.literal']),
};

export interface ZodUnionOps {
  readonly inspectChain: (
    expr: ts.Expression,
    onRefine?: () => void,
  ) => { readonly baseDotted?: string; readonly baseCall?: ts.CallExpression; readonly hasTransform: boolean };
  readonly unwrapArr: (arg: ts.Expression | undefined) => ts.ArrayLiteralExpression | null;
  readonly evalObjShape: (expr: ts.Expression, onRefine?: () => void) => Map<string, ts.Expression> | null;
  readonly extractLit: (expr: ts.Expression, onRefine?: () => void) => string | boolean | null;
}

/** Checks a Zod union (`z.discriminatedUnion` / `z.union`) against a Canon tagged `union` type. */
export function checkZodUnionShapeWithOps(
  semType: Extract<SemType, { kind: 'union' }>,
  expr: ts.Expression,
  codecOpts: CodecOptions,
  ops: ZodUnionOps,
  onRefine?: () => void,
): string | null {
  const info = ops.inspectChain(expr, onRefine);
  if (info.hasTransform || info.baseCall === undefined) return null;
  const dotted = info.baseDotted;
  if (dotted !== 'z.discriminatedUnion' && dotted !== 'z.union') return null;

  let discKey: string | undefined;
  let rawArms: ts.Expression | undefined = info.baseCall.arguments[0];
  if (dotted === 'z.discriminatedUnion') {
    const dk = rawArms !== undefined ? unwrapTsExpr(rawArms) : undefined;
    if (dk !== undefined && ts.isStringLiteral(dk)) discKey = dk.text;
    rawArms = info.baseCall.arguments[1];
  }
  const arms = ops.unwrapArr(rawArms);
  if (arms === null) return null;

  const expectedByTagKey = new Map<string, { vName: string; tagField: string; fields?: readonly string[] }>();
  for (const [vName] of semType.variants) {
    const vc = codecOpts.variants?.[vName];
    const tagField = vc?.tag_field ?? discKey ?? 'kind';
    const tagVal = vc !== undefined ? vc.tag : vName;
    if (discKey !== undefined && vc?.tag_field !== undefined && vc.tag_field !== discKey) {
      return `discriminatedUnion key "${discKey}" mismatches CodecOptions tag_field "${vc.tag_field}" on variant "${vName}"`;
    }
    expectedByTagKey.set(`${tagField}:${String(tagVal)}`, { vName, tagField, ...(vc?.fields !== undefined ? { fields: vc.fields } : {}) });
  }

  const matched = new Set<string>(),
    extraTags: string[] = [];
  for (const arm of arms.elements) {
    if (!ts.isExpression(arm)) return null;
    const armFields = ops.evalObjShape(arm, onRefine);
    if (armFields === null) return null;
    let foundTag: { field: string; val: string | boolean } | undefined;
    for (const exp of expectedByTagKey.values()) {
      const fExpr = armFields.get(exp.tagField);
      if (fExpr !== undefined) {
        const lit = ops.extractLit(fExpr, onRefine);
        if (lit !== null) {
          foundTag = { field: exp.tagField, val: lit };
          break;
        }
      }
    }
    if (foundTag === undefined) {
      const fExpr = armFields.get(discKey ?? 'kind');
      const lit = fExpr !== undefined ? ops.extractLit(fExpr, onRefine) : null;
      if (lit === null) return null;
      extraTags.push(String(lit));
      continue;
    }
    const hit = expectedByTagKey.get(`${foundTag.field}:${String(foundTag.val)}`);
    if (hit === undefined) {
      extraTags.push(String(foundTag.val));
      continue;
    }
    matched.add(hit.vName);
    if (hit.fields !== undefined) {
      for (const reqField of hit.fields) {
        if (!armFields.has(reqField) && !armFields.has(resolveWireFieldName(reqField, codecOpts))) {
          return `variant "${hit.vName}" missing expected payload field "${reqField}"`;
        }
      }
    }
  }

  const missing = [...semType.variants.keys()].filter(v => !matched.has(v));
  if (missing.length > 0 || extraTags.length > 0) {
    return (
      (missing.length > 0 ? `missing variants: ${missing.join(', ')}` : '') +
      (extraTags.length > 0 ? `${missing.length > 0 ? '; ' : ''}extra variants: ${extraTags.join(', ')}` : '')
    );
  }
  return null;
}

/** Checks `v0.6` `SemType` variants (`tuple`, `timestamp`, `duration`, `opaque`) against Zod chains. */
export function checkZodV06FieldCompatibility(
  u: SemType,
  baseDotted: string,
  baseCall: ts.CallExpression | undefined,
  codecOpts: CodecOptions,
  localInits: ReadonlyMap<string, ts.Expression>,
  checker: ts.TypeChecker,
  visited: Set<ts.Node>,
  unwrapArr: (
    arg: ts.Expression | undefined,
    localInits: ReadonlyMap<string, ts.Expression>,
    checker: ts.TypeChecker,
    visited: Set<ts.Node>,
  ) => ts.ArrayLiteralExpression | null,
  checkCompat: (
    semType: SemType,
    expr: ts.Expression,
    codecOpts: CodecOptions,
    localInits: ReadonlyMap<string, ts.Expression>,
    checker: ts.TypeChecker,
    visited: Set<ts.Node>,
    onRefine?: () => void,
  ) => string | null,
  onRefine?: () => void,
): string | null | undefined {
  if (u.kind === 'timestamp' || u.kind === 'duration' || u.kind === 'opaque') {
    return V06_PRIMITIVE_COMPAT[u.kind]!.has(baseDotted) ? null : `Canon ${u.kind} is incompatible with ${baseDotted}()`;
  }
  if (u.kind === 'tuple') {
    if (baseDotted === 'z.array') return null;
    if (baseDotted !== 'z.tuple') return `Canon tuple is incompatible with ${baseDotted}()`;
    const tupleArr = unwrapArr(baseCall?.arguments[0], localInits, checker, visited);
    if (tupleArr === null) return null;
    if (tupleArr.elements.length !== u.elems.length) {
      return `tuple arity mismatch (expected ${u.elems.length}, got ${tupleArr.elements.length})`;
    }
    for (let i = 0; i < u.elems.length; i++) {
      const elExpr = tupleArr.elements[i];
      if (elExpr === undefined || !ts.isExpression(elExpr)) continue;
      const err = checkCompat(u.elems[i]!, elExpr, codecOpts, localInits, checker, visited, onRefine);
      if (err !== null) return `tuple[${i}]: ${err}`;
    }
    return null;
  }
  return undefined;
}
