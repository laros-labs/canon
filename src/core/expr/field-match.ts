import type { Expr, FieldInit, FieldPat } from '../ast.ts';
import type { Span } from '../diagnostics.ts';
import { containsTypeParam } from '../resolver/generics.ts';
import { containsNeverType, formatSemType, isSubtype, unwrapType, type SemType } from '../types.ts';
import { diag, type CheckContext, type SynthOps } from './context.ts';
import { isEmptyOrAmbiguousExpr } from './helpers.ts';

/** Returns `expectedHint`'s type arguments when it matches the given generic nominal type. */
export function matchGenericHintTypeArgs(
  expectedHint: SemType | undefined,
  kind: 'record' | 'union',
  area: string,
  baseName: string,
): readonly SemType[] | undefined {
  if (expectedHint === undefined) return undefined;
  const h = unwrapType(expectedHint);
  if (h.kind === kind && h.area === area && (h.genericBaseName ?? h.name) === baseName && h.typeArgs !== undefined) {
    return h.typeArgs;
  }
  return undefined;
}

/** Validates a single expression whose type was inferred from generic type parameters. */
export function validateInferredGenericExpr(
  expr: Expr,
  rawType: SemType,
  synthesizedType: SemType | undefined,
  instType: SemType | undefined,
  ctx: CheckContext,
  ops: SynthOps,
): void {
  if (synthesizedType === undefined || instType === undefined || !containsTypeParam(rawType)) return;
  if (isEmptyOrAmbiguousExpr(expr, ctx) || containsNeverType(synthesizedType)) {
    ops.checkExpr(expr, instType, ctx);
  } else if (synthesizedType.kind !== 'error' && !isSubtype(synthesizedType, instType)) {
    diag(ctx, 'E205', expr.span, `Expected ${formatSemType(instType)}, got ${formatSemType(synthesizedType)}.`);
  }
}

/** Checks named field patterns against a schema map and merges pattern bindings into `out`. */
export function checkNamedPatternFields(
  fields: readonly FieldPat[],
  schema: ReadonlyMap<string, SemType>,
  out: Map<string, SemType>,
  ctx: CheckContext,
  checkSub: (pat: FieldPat['pattern'], rawScrutineeType: SemType, ctx: CheckContext) => Map<string, SemType>,
  dupMsg: (fieldName: string) => string,
  unknownMsg: (fieldName: string) => string,
): Set<string> {
  const seen = new Set<string>();
  for (const fp of fields) {
    const fName = fp.name.name;
    if (seen.has(fName)) {
      diag(ctx, 'E221', fp.name.span, dupMsg(fName));
      continue;
    }
    seen.add(fName);
    const ft = schema.get(fName);
    if (ft === undefined) {
      diag(ctx, 'E221', fp.name.span, unknownMsg(fName));
      continue;
    }
    const subMap = checkSub(fp.pattern, ft, ctx);
    for (const [k, v] of subMap) {
      if (out.has(k)) {
        diag(ctx, 'E202', fp.span, `Duplicate pattern variable binding "${k}".`);
      } else {
        out.set(k, v);
      }
    }
  }
  return seen;
}

/** Checks named literal fields against a schema map for duplicates, unknown fields, and types. */
export function checkNamedLiteralFields(
  inits: readonly FieldInit[],
  schema: ReadonlyMap<string, SemType>,
  ctx: CheckContext,
  ops: SynthOps,
  dupMsg: (fieldName: string) => string,
  unknownMsg: (fieldName: string) => string,
): Set<string> {
  const seen = new Set<string>();
  for (const f of inits) {
    const fName = f.name.name;
    if (seen.has(fName)) {
      diag(ctx, 'E221', f.name.span, dupMsg(fName));
      continue;
    }
    seen.add(fName);
    const expectedFieldT = schema.get(fName);
    if (expectedFieldT === undefined) {
      diag(ctx, 'E221', f.name.span, unknownMsg(fName));
      ops.synthExpr(f.value, ctx);
    } else {
      ops.checkExpr(f.value, expectedFieldT, ctx);
    }
  }
  return seen;
}

/** Reports any missing required fields from `schema` not present in `seen`. */
export function reportMissingFields(
  seen: ReadonlySet<string>,
  requiredNames: Iterable<string>,
  span: Span,
  ctx: CheckContext,
  missingMsg: (fieldName: string) => string,
): void {
  for (const reqName of requiredNames) {
    if (!seen.has(reqName)) {
      diag(ctx, 'E221', span, missingMsg(reqName));
    }
  }
}

/** Synthesizes/checks fields for generic type-argument inference. */
export function collectGenericFieldInference(
  inits: readonly FieldInit[],
  schema: ReadonlyMap<string, SemType>,
  seen: Set<string>,
  ctx: CheckContext,
  ops: SynthOps,
  dupMsg: (fieldName: string) => string,
  unknownMsg: (fieldName: string) => string,
): { readonly patTypes: SemType[]; readonly argTypes: SemType[]; readonly synthMap: Map<string, SemType> } {
  const patTypes: SemType[] = [];
  const argTypes: SemType[] = [];
  const synthMap = new Map<string, SemType>();
  for (const f of inits) {
    const fName = f.name.name;
    if (seen.has(fName)) {
      diag(ctx, 'E221', f.name.span, dupMsg(fName));
      continue;
    }
    seen.add(fName);
    const rawFieldT = schema.get(fName);
    if (rawFieldT === undefined) {
      diag(ctx, 'E221', f.name.span, unknownMsg(fName));
      ops.synthExpr(f.value, ctx);
      continue;
    }
    const ft = !containsTypeParam(rawFieldT) ? ops.checkExpr(f.value, rawFieldT, ctx) : ops.synthExpr(f.value, ctx);
    synthMap.set(fName, ft);
    if (containsTypeParam(rawFieldT)) {
      patTypes.push(rawFieldT);
      argTypes.push(ft);
    }
  }
  return { patTypes, argTypes, synthMap };
}
