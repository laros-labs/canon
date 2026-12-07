import type { Expr, MatchArm, Param } from '../ast.ts';
import { visitExpr } from '../ast-visit.ts';
import type { AreaEnv, ProgramEnv } from '../env.ts';
import {
  enumerateFiniteValues,
  evalPureExpr,
  matchPattern,
  type CanonValue,
} from '../evaluator.ts';
import { unwrapType, type SemType } from '../types.ts';

type EnumOrLatticeType = Extract<SemType, { kind: 'enum' | 'lattice' }>;

function collectProgramEnumMembers(
  program: ProgramEnv,
): Map<string, { readonly area: string; readonly name: string; readonly members: readonly string[] }> {
  const out = new Map<string, { readonly area: string; readonly name: string; readonly members: readonly string[] }>();
  for (const area of program.areaOrder) {
    for (const [name, t] of area.types) {
      if (t.area !== area.areaName) continue;
      const u = unwrapType(t.semType);
      if (u.kind === 'enum' || u.kind === 'lattice') {
        out.set(`${area.areaName}::${name}`, { area: area.areaName, name, members: u.members });
      }
    }
  }
  return out;
}

/**
 * Computes added enum/lattice member names keyed by `<area>::<typeName>`.
 */
export function computeAddedEnumVariants(
  baseProgram: ProgramEnv,
  headProgram: ProgramEnv,
): Map<string, readonly string[]> {
  const baseGlobalEnums = collectProgramEnumMembers(baseProgram);
  const headGlobalEnums = collectProgramEnumMembers(headProgram);
  const addedVariantsByEnumKey = new Map<string, readonly string[]>();
  for (const [eKey, hInfo] of headGlobalEnums) {
    const bInfo = baseGlobalEnums.get(eKey);
    if (bInfo === undefined) continue;
    const bSet = new Set(bInfo.members);
    const added = hInfo.members.filter((m) => !bSet.has(m));
    if (added.length > 0) addedVariantsByEnumKey.set(eKey, added);
  }
  return addedVariantsByEnumKey;
}

export function collectMatchExprsInExpr(expr: Expr, out: Extract<Expr, { kind: 'match' }>[]): void {
  visitExpr(expr, (node) => {
    if (node.kind === 'match') out.push(node);
  });
}

export function inferSimpleScrutineeType(
  scr: Expr,
  locals: ReadonlyMap<string, SemType>,
  area: AreaEnv,
): SemType | null {
  if (scr.kind === 'ref' && scr.name.segments.length === 1) {
    return locals.get(scr.name.segments[0]!.name) ?? null;
  }
  if (scr.kind === 'state_field') {
    return area.stateFields.get(scr.field.name)?.type ?? null;
  }
  if (scr.kind === 'field') {
    const base = inferSimpleScrutineeType(scr.target, locals, area);
    const u = base !== null ? unwrapType(base) : null;
    if (u?.kind === 'record' || u?.kind === 'atom') {
      return u.fields.get(scr.field.name) ?? null;
    }
    if (u?.kind === 'entity') {
      return u.fields.get(scr.field.name)?.type ?? null;
    }
  }
  return null;
}

export function firstMatchingArm(
  arms: readonly MatchArm[],
  val: CanonValue,
  area: AreaEnv,
  program: ProgramEnv,
): MatchArm | undefined {
  for (const arm of arms) {
    if (matchPattern(arm.pattern, val, area, program) !== null) return arm;
  }
  return undefined;
}

export function isCatchAllPattern(arm: MatchArm): boolean {
  return (
    arm.pattern.kind === 'wildcard' ||
    (arm.pattern.kind === 'binder' && arm.pattern.subset === undefined)
  );
}

export function makeVariantCanonValue(pt: EnumOrLatticeType, member: string): CanonValue {
  const ordinal = pt.members.indexOf(member);
  return pt.kind === 'enum'
    ? { kind: 'enum', area: pt.area, name: pt.name, member, ordinal }
    : { kind: 'lattice', area: pt.area, name: pt.name, member, ordinal };
}

export function enumerateOtherParamTuples(
  params: readonly { readonly type: SemType }[],
  skipCol: number,
  area: AreaEnv,
  program: ProgramEnv,
  maxPerParam: number,
  maxTotal: number,
): CanonValue[][] | null {
  const otherDoms: (readonly CanonValue[])[] = [];
  let otherTotal = 1;
  for (let j = 0; j < params.length; j++) {
    if (j === skipCol) continue;
    const vals = enumerateFiniteValues(params[j]!.type, area, program, {
      allowOpaqueLeaf: false,
      maxSize: maxPerParam,
    });
    if (vals === null || vals.length === 0) return null;
    otherTotal *= vals.length;
    if (otherTotal > maxTotal) return null;
    otherDoms.push(vals);
  }
  let otherTuples: CanonValue[][] = [[]];
  for (const dom of otherDoms) {
    const next: CanonValue[][] = [];
    for (const prefix of otherTuples) {
      for (const val of dom) next.push([...prefix, val]);
    }
    otherTuples = next;
  }
  return otherTuples;
}

export function buildArgsAndEnv(
  paramCount: number,
  col: number,
  colVal: CanonValue,
  otherArgs: readonly CanonValue[],
  declParams: readonly Param[],
): { readonly fullArgs: CanonValue[]; readonly env: Map<string, CanonValue> } {
  const fullArgs: CanonValue[] = [];
  let oi = 0;
  for (let j = 0; j < paramCount; j++) {
    fullArgs.push(j === col ? colVal : otherArgs[oi++]!);
  }
  const env = new Map<string, CanonValue>();
  for (let j = 0; j < declParams.length; j++) {
    env.set(declParams[j]!.name.name, fullArgs[j]!);
  }
  return { fullArgs, env };
}

export function evalSkipMatches(
  skips: readonly { readonly condition: Expr }[],
  env: ReadonlyMap<string, CanonValue>,
  area: AreaEnv,
  program: ProgramEnv,
): boolean {
  return skips.some((sk) => {
    try {
      const sv = evalPureExpr(sk.condition, env, area, program);
      return sv.kind === 'bool' && sv.value;
    } catch {
      return false;
    }
  });
}
