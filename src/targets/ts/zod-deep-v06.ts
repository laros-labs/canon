import ts from 'typescript';
import type { CodecOptions } from '../../core/config-codec.ts';
import type { SemType } from '../../core/types.ts';

export const V06_PRIMITIVE_COMPAT: Record<string, ReadonlySet<string>> = {
  timestamp: new Set(['z.bigint', 'z.number', 'z.date', 'z.string', 'z.literal']),
  duration: new Set(['z.bigint', 'z.number', 'z.literal']),
  opaque: new Set(['z.string', 'z.literal']),
};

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
    return V06_PRIMITIVE_COMPAT[u.kind]!.has(baseDotted)
      ? null
      : `Canon ${u.kind} is incompatible with ${baseDotted}()`;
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
