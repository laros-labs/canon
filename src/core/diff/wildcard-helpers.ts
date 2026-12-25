import type { Expr, MatchArm, Param, Pattern } from '../ast.ts';
import { lookupCallable, resolveTypeExpr, type AreaEnv, type ProgramEnv } from '../env.ts';
import { enumerateFiniteValues, evalPureExpr, matchPattern, type CanonValue } from '../evaluator.ts';
import { unwrapType, type SemType } from '../types.ts';

export type VariantOwnerType = Extract<SemType, { kind: 'enum' | 'lattice' | 'union' }>;

export interface MatchWithLocals {
  readonly match: Extract<Expr, { kind: 'match' }>;
  readonly locals: ReadonlyMap<string, SemType>;
}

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
      } else if (u.kind === 'union') {
        out.set(`${area.areaName}::${name}`, { area: area.areaName, name, members: [...u.variants.keys()] });
      }
    }
  }
  return out;
}

/**
 * Computes added enum/lattice/union member names keyed by `<area>::<typeName>`.
 */
export function computeAddedEnumVariants(baseProgram: ProgramEnv, headProgram: ProgramEnv): Map<string, readonly string[]> {
  const baseGlobalEnums = collectProgramEnumMembers(baseProgram);
  const headGlobalEnums = collectProgramEnumMembers(headProgram);
  const addedVariantsByEnumKey = new Map<string, readonly string[]>();
  for (const [eKey, hInfo] of headGlobalEnums) {
    const bInfo = baseGlobalEnums.get(eKey);
    if (bInfo === undefined) continue;
    const bSet = new Set(bInfo.members);
    const added = hInfo.members.filter(m => !bSet.has(m));
    if (added.length > 0) addedVariantsByEnumKey.set(eKey, added);
  }
  return addedVariantsByEnumKey;
}

export function collectMatchesWithLocals(
  expr: Expr,
  locals: ReadonlyMap<string, SemType>,
  area: AreaEnv,
  program: ProgramEnv,
  out: MatchWithLocals[],
): void {
  switch (expr.kind) {
    case 'match': {
      out.push({ match: expr, locals });
      collectMatchesWithLocals(expr.scrutinee, locals, area, program, out);
      for (const arm of expr.arms) {
        collectMatchesWithLocals(arm.expr, locals, area, program, out);
      }
      return;
    }
    case 'let': {
      collectMatchesWithLocals(expr.value, locals, area, program, out);
      const valT =
        expr.type !== undefined
          ? resolveTypeExpr(area, program, expr.type, [])
          : inferSimpleScrutineeType(expr.value, locals, area, program);
      const nextLocals = new Map(locals);
      if (valT !== null) nextLocals.set(expr.name.name, valT);
      collectMatchesWithLocals(expr.body, nextLocals, area, program, out);
      return;
    }
    case 'quantified': {
      collectMatchesWithLocals(expr.iter, locals, area, program, out);
      const iterT = inferSimpleScrutineeType(expr.iter, locals, area, program);
      const iu = iterT !== null ? unwrapType(iterT) : null;
      const nextLocals = new Map(locals);
      if (iu?.kind === 'set' || iu?.kind === 'list') nextLocals.set(expr.item.name, iu.elem);
      collectMatchesWithLocals(expr.body, nextLocals, area, program, out);
      return;
    }
    case 'paren':
      collectMatchesWithLocals(expr.inner, locals, area, program, out);
      return;
    case 'labeled':
      collectMatchesWithLocals(expr.expr, locals, area, program, out);
      return;
    case 'unary':
      collectMatchesWithLocals(expr.operand, locals, area, program, out);
      return;
    case 'binary':
      collectMatchesWithLocals(expr.left, locals, area, program, out);
      collectMatchesWithLocals(expr.right, locals, area, program, out);
      return;
    case 'if':
      collectMatchesWithLocals(expr.cond, locals, area, program, out);
      collectMatchesWithLocals(expr.thenExpr, locals, area, program, out);
      collectMatchesWithLocals(expr.elseExpr, locals, area, program, out);
      return;
    case 'call':
      collectMatchesWithLocals(expr.callee, locals, area, program, out);
      for (const a of expr.args) collectMatchesWithLocals(a, locals, area, program, out);
      return;
    case 'builtin':
      for (const a of expr.args) collectMatchesWithLocals(a, locals, area, program, out);
      return;
    case 'field':
      collectMatchesWithLocals(expr.target, locals, area, program, out);
      return;
    case 'tuple_proj':
      collectMatchesWithLocals(expr.target, locals, area, program, out);
      return;
    case 'record_lit':
    case 'named_variant_lit':
      for (const f of expr.fields) collectMatchesWithLocals(f.value, locals, area, program, out);
      return;
    case 'with':
      collectMatchesWithLocals(expr.target, locals, area, program, out);
      for (const f of expr.fields) collectMatchesWithLocals(f.value, locals, area, program, out);
      return;
    case 'set_lit':
    case 'list_lit':
    case 'tuple_lit':
      for (const el of expr.elements) collectMatchesWithLocals(el, locals, area, program, out);
      return;
    case 'map_of':
      for (const e of expr.entries) {
        collectMatchesWithLocals(e.key, locals, area, program, out);
        collectMatchesWithLocals(e.value, locals, area, program, out);
      }
      if (expr.comp !== undefined) {
        collectMatchesWithLocals(expr.comp.iter, locals, area, program, out);
        if (expr.comp.where !== undefined) collectMatchesWithLocals(expr.comp.where, locals, area, program, out);
        collectMatchesWithLocals(expr.comp.key, locals, area, program, out);
        collectMatchesWithLocals(expr.comp.value, locals, area, program, out);
      }
      return;
    case 'set_comp':
    case 'list_comp':
      collectMatchesWithLocals(expr.iter, locals, area, program, out);
      if (expr.where !== undefined) collectMatchesWithLocals(expr.where, locals, area, program, out);
      collectMatchesWithLocals(expr.expr, locals, area, program, out);
      return;
    case 'lambda':
      collectMatchesWithLocals(expr.body, locals, area, program, out);
      return;
    case 'closure':
      collectMatchesWithLocals(expr.roots, locals, area, program, out);
      collectMatchesWithLocals(expr.step, locals, area, program, out);
      return;
    case 'terminal':
      collectMatchesWithLocals(expr.start, locals, area, program, out);
      collectMatchesWithLocals(expr.step, locals, area, program, out);
      return;
    case 'join_over':
      collectMatchesWithLocals(expr.iter, locals, area, program, out);
      collectMatchesWithLocals(expr.body, locals, area, program, out);
      return;
    default:
      return;
  }
}

export function inferSimpleScrutineeType(
  scr: Expr,
  locals: ReadonlyMap<string, SemType>,
  area: AreaEnv,
  program?: ProgramEnv,
): SemType | null {
  if (scr.kind === 'paren') return inferSimpleScrutineeType(scr.inner, locals, area, program);
  if (scr.kind === 'labeled') return inferSimpleScrutineeType(scr.expr, locals, area, program);
  if (scr.kind === 'ref' && scr.name.segments.length === 1) {
    return locals.get(scr.name.segments[0]!.name) ?? null;
  }
  if (scr.kind === 'state_field') {
    const targetArea = scr.area !== undefined && program !== undefined ? (program.areas.get(scr.area.name) ?? area) : area;
    return targetArea.stateFields.get(scr.field.name)?.type ?? null;
  }
  if (scr.kind === 'field') {
    const base = inferSimpleScrutineeType(scr.target, locals, area, program);
    const u = base !== null ? unwrapType(base) : null;
    if (u?.kind === 'record' || u?.kind === 'atom') {
      return u.fields.get(scr.field.name) ?? null;
    }
    if (u?.kind === 'entity') {
      return u.fields.get(scr.field.name)?.type ?? null;
    }
  }
  if (scr.kind === 'call' && scr.callee.kind === 'ref' && program !== undefined) {
    const entry = lookupCallable(area, program, scr.callee.name).entry;
    if (entry !== undefined && 'returnType' in entry) {
      return entry.returnType;
    }
  }
  if (scr.kind === 'if') {
    return inferSimpleScrutineeType(scr.thenExpr, locals, area, program) ?? inferSimpleScrutineeType(scr.elseExpr, locals, area, program);
  }
  if (scr.kind === 'let') {
    const valT =
      scr.type !== undefined && program !== undefined
        ? resolveTypeExpr(area, program, scr.type, [])
        : inferSimpleScrutineeType(scr.value, locals, area, program);
    const nextLocals = new Map(locals);
    if (valT !== null) nextLocals.set(scr.name.name, valT);
    return inferSimpleScrutineeType(scr.body, nextLocals, area, program);
  }
  return null;
}

export function firstMatchingArm(arms: readonly MatchArm[], val: CanonValue, area: AreaEnv, program: ProgramEnv): MatchArm | undefined {
  for (const arm of arms) {
    if (matchPattern(arm.pattern, val, area, program) !== null) return arm;
  }
  return undefined;
}

export function isCatchAllPatternNode(pat: Pattern): boolean {
  if (pat.kind === 'wildcard') return true;
  if (pat.kind === 'binder' && pat.subset === undefined) return true;
  if (pat.kind === 'paren') return isCatchAllPatternNode(pat.inner);
  if (pat.kind === 'any_of') return pat.items.some(isCatchAllPatternNode);
  return false;
}

export function isCatchAllPattern(arm: MatchArm): boolean {
  return isCatchAllPatternNode(arm.pattern);
}

function placeholderValue(t: SemType): CanonValue {
  const u = unwrapType(t);
  switch (u.kind) {
    case 'bool':
      return { kind: 'bool', value: false };
    case 'int':
      return { kind: 'int', value: 0n };
    case 'string':
      return { kind: 'string', value: '' };
    case 'unit':
      return { kind: 'unit' };
    case 'option':
      return { kind: 'option', value: null };
    default:
      return { kind: 'opaque', typeLabel: u.kind };
  }
}

export function makeVariantCanonValue(pt: VariantOwnerType, member: string): CanonValue {
  if (pt.kind === 'union') {
    const keys = [...pt.variants.keys()];
    const ordinal = keys.indexOf(member);
    const argTypes = pt.variants.get(member) ?? [];
    return { kind: 'union', typeName: pt.name, variant: member, ordinal, args: argTypes.map(placeholderValue) };
  }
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
    const vals = enumerateFiniteValues(params[j]!.type, area, program, { allowOpaqueLeaf: false, maxSize: maxPerParam });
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
  return skips.some(sk => {
    try {
      const sv = evalPureExpr(sk.condition, env, area, program);
      return sv.kind === 'bool' && sv.value;
    } catch {
      return false;
    }
  });
}
