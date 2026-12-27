import type { LawDecl, Param, StepParam, TypeExpr } from '../ast.ts';
import type { Diagnostic } from '../diagnostics.ts';
import type { AreaEnv, CallableEntry, ParamInfo, ProgramEnv } from '../env-state.ts';
import { resolveTypeExpr } from '../env.ts';
import { containsNeverType, lub, type SemType } from '../types.ts';
import { getOrLowerArea } from './lower.ts';
import type { IrStepTarget } from './types.ts';

export type TaggedCallableEntry = Extract<CallableEntry, { kind: 'action' | 'query' }>;

/** Returns all local actions and queries carrying at least one tag in `tagSet`. */
export function collectMatchedLawTagCallables(area: AreaEnv, tagSet: ReadonlySet<string>): TaggedCallableEntry[] {
  if (tagSet.size === 0) return [];
  const out: TaggedCallableEntry[] = [];
  for (const c of area.callables.values()) {
    if ((c.kind === 'action' || c.kind === 'query') && c.tags.some(t => tagSet.has(t))) {
      out.push(c);
    }
  }
  return out;
}

/** Looks up a local or imported callable referenced by a law `step` quantifier. */
export function lookupLawStepCallable(area: AreaEnv, name: string): CallableEntry | undefined {
  return area.callables.get(name) ?? area.importedCallables.get(name);
}

export interface LawHeaderInfo {
  readonly tagNames: string[];
  readonly tagSet: Set<string>;
  readonly matchedTagCallables: TaggedCallableEntry[];
  readonly hasStep: boolean;
  readonly hasStateParam: boolean;
}

/** Collects tag targets, matching callables, and step/state quantifier flags for a law declaration. */
export function resolveLawHeaderInfo(decl: LawDecl, area: AreaEnv): LawHeaderInfo {
  const tagNames = decl.tagTargets.map(t => t.name);
  const tagSet = new Set(tagNames);
  const matchedTagCallables = collectMatchedLawTagCallables(area, tagSet);
  let hasStep = false;
  let hasStateParam = false;
  for (const q of decl.quantifiers) {
    if (q.kind === 'step') hasStep = true;
    if (q.kind === 'vars' && q.domain.kind === 'state') hasStateParam = true;
  }
  return { tagNames, tagSet, matchedTagCallables, hasStep, hasStateParam };
}

/** Computes the joined outcome type across tagged step targets, falling back to `any_result`. */
export function computeJoinedStepResultType(outcomeTypes: readonly SemType[]): SemType {
  if (outcomeTypes.length === 0) return { kind: 'any_result' };
  let acc: SemType = outcomeTypes[0]!;
  for (let i = 1; i < outcomeTypes.length; i++) {
    const j = lub(acc, outcomeTypes[i]!);
    if (j === null) return { kind: 'any_result' };
    acc = j;
  }
  return !containsNeverType(acc) ? acc : { kind: 'any_result' };
}

/** Resolves a step parameter annotation if present, otherwise returns `fallbackType`. */
export function resolveStepParamAnnotation(
  sp: StepParam,
  fallbackType: SemType,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
): SemType {
  return sp.type !== undefined ? resolveTypeExpr(area, program, sp.type, diags) : fallbackType;
}

export interface ResolvedCallableParam {
  readonly param: ParamInfo;
  readonly typeExpr?: TypeExpr;
}

export interface ResolvedStepTargetParam {
  readonly paramName: string;
  readonly bindName: string | undefined;
  readonly type: SemType;
}

/**
 * Pairs lowered IR `ParamInfo` entries with their source AST `TypeExpr` (when available)
 * so target emitters can inspect alias annotations alongside semantic types consistently.
 */
export function resolveFullCallableParams(
  area: AreaEnv,
  callableName: string,
  params: readonly ParamInfo[],
): readonly ResolvedCallableParam[] {
  const decl = area.spec.decls.find(
    d =>
      (d.kind === 'RuleDecl' || d.kind === 'GridDecl' || d.kind === 'QueryDecl' || d.kind === 'ActionDecl') &&
      d.name.name === callableName,
  );
  const astParams: readonly Param[] | undefined =
    decl !== undefined && 'params' in decl ? (decl.params as readonly Param[]) : undefined;
  return params.map((param, idx) => {
    const typeExpr = astParams?.[idx]?.type;
    return typeExpr !== undefined ? { param, typeExpr } : { param };
  });
}

/**
 * Resolves the full parameter list of an `IrStepTarget` (`action` or `query`) against
 * its owning lowered `IrArea`, preserving bound variable names when present.
 */
export function resolveIrStepTargetParams(
  tgt: IrStepTarget,
  fallbackArea: AreaEnv,
  program: ProgramEnv,
): readonly ResolvedStepTargetParam[] {
  const ownerArea = program.areas.get(tgt.area) ?? fallbackArea;
  const ownerIr = getOrLowerArea(ownerArea, program);
  const cal = tgt.kind === 'query' ? ownerIr.queriesByName.get(tgt.name) : ownerIr.actions.find(a => a.name === tgt.name);
  if (cal === undefined) {
    return tgt.params.map(p => ({ paramName: p.paramName, bindName: p.name, type: p.type }));
  }
  const boundByParam = new Map(tgt.params.map(p => [p.paramName, p.name] as const));
  return cal.params.map(p => ({ paramName: p.name, bindName: boundByParam.get(p.name), type: p.type }));
}
