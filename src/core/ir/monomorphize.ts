import type { RuleDecl } from '../ast.ts';
import { getAreaPortPlans } from '../checker/port-check.ts';
import type { AreaEnv, CallableEntry, ConstructorEntry, ProgramEnv, TypeDeclEntry } from '../env.ts';
import { inferTypeParams, instantiateGenericType, mangleGenericName, substituteSemType, typeKeySegment } from '../resolver/generics.ts';
import { unwrapType, type SemType } from '../types.ts';
import type { IrRule } from './types.ts';

export interface GeneratedTypeEntry {
  readonly key: string;
  readonly area: string;
  readonly name: string;
  readonly semType: SemType;
}

export interface MonoRuleRequest {
  readonly areaName: string;
  readonly mangledName: string;
  readonly decl: RuleDecl;
  readonly entry: Extract<CallableEntry, { kind: 'rule' }>;
  readonly subst: ReadonlyMap<string, SemType>;
}

export interface ProgramMonoState {
  readonly generatedByArea: Map<string, Map<string, GeneratedTypeEntry>>;
  readonly seenRules: Set<string>;
  readonly pendingRules: MonoRuleRequest[];
  readonly monoRulesByArea: Map<string, IrRule[]>;
}

export function createProgramMonoState(): ProgramMonoState {
  return { generatedByArea: new Map(), seenRules: new Set(), pendingRules: [], monoRulesByArea: new Map() };
}

export function recordGeneratedType(state: ProgramMonoState | undefined, t: SemType, visited: Set<SemType> = new Set()): void {
  if (state === undefined || visited.has(t)) return;
  visited.add(t);

  const u = unwrapType(t);
  if ((u.kind === 'record' || u.kind === 'union' || u.kind === 'opaque') && u.genericBaseName !== undefined && u.area !== undefined && u.name !== undefined) {
    let areaMap = state.generatedByArea.get(u.area);
    if (areaMap === undefined) {
      areaMap = new Map();
      state.generatedByArea.set(u.area, areaMap);
    }
    const key = `${u.area}::${u.name}::${u.typeArgs?.map(typeKeySegment).join(',') ?? ''}`;
    if (!areaMap.has(key)) {
      areaMap.set(key, { key, area: u.area, name: u.name, semType: u });
    }
    if (u.typeArgs !== undefined) {
      for (const arg of u.typeArgs) recordGeneratedType(state, arg, visited);
    }
  }

  switch (t.kind) {
    case 'option':
    case 'set':
    case 'list':
    case 'interval':
      recordGeneratedType(state, t.elem, visited);
      return;
    case 'result':
      recordGeneratedType(state, t.ok, visited);
      recordGeneratedType(state, t.err, visited);
      return;
    case 'map':
      recordGeneratedType(state, t.key, visited);
      recordGeneratedType(state, t.value, visited);
      return;
    case 'tuple':
      for (const el of t.elems) recordGeneratedType(state, el, visited);
      return;
    case 'record':
      for (const ft of t.fields.values()) recordGeneratedType(state, ft, visited);
      return;
    case 'union':
      for (const pts of t.variants.values()) {
        for (const pt of pts) recordGeneratedType(state, pt, visited);
      }
      return;
    case 'refined_alias':
      recordGeneratedType(state, t.base, visited);
      return;
    case 'entity':
    case 'atom':
      for (const fi of t.fields.values()) {
        recordGeneratedType(state, 'type' in fi ? fi.type : fi, visited);
      }
      return;
    default:
      return;
  }
}

export function requestMonoRule(
  state: ProgramMonoState | undefined,
  program: ProgramEnv,
  entry: Extract<CallableEntry, { kind: 'rule' }>,
  typeArgs: readonly SemType[],
): string {
  const mangledName = mangleGenericName(entry.name, typeArgs);
  if (state === undefined || entry.typeParams === undefined) return mangledName;
  const key = `${entry.area}::${mangledName}`;
  if (state.seenRules.has(key)) return mangledName;

  const owner = program.areas.get(entry.area);
  const decl = owner?.spec.decls.find((d): d is RuleDecl => d.kind === 'RuleDecl' && d.name.name === entry.name);
  if (decl === undefined) return mangledName;

  state.seenRules.add(key);
  const subst = new Map<string, SemType>(entry.typeParams.map((tp, i) => [tp, typeArgs[i]!]));
  for (const ta of typeArgs) recordGeneratedType(state, ta);
  for (const p of entry.params) recordGeneratedType(state, substituteSemType(p.type, subst));
  recordGeneratedType(state, substituteSemType(entry.returnType, subst));
  state.pendingRules.push({ areaName: entry.area, mangledName, decl, entry, subst });
  return mangledName;
}

export function resolveTypeInCtx(t: SemType, typeSubst?: ReadonlyMap<string, SemType>, monoState?: ProgramMonoState): SemType {
  const res = typeSubst !== undefined ? substituteSemType(t, typeSubst) : t;
  recordGeneratedType(monoState, res);
  return res;
}

export function resolveGenericRecordInst(
  entry: TypeDeclEntry,
  explicitArgs: readonly SemType[] | undefined,
  hint: SemType | undefined,
  patFieldTypes: readonly SemType[],
  argFieldTypes: readonly SemType[],
  program: ProgramEnv,
  monoState?: ProgramMonoState,
): SemType | null {
  if (entry.typeParams === undefined || entry.typeParams.length === 0) return null;
  const owner = program.areas.get(entry.area);
  if (owner === undefined) return null;
  let typeArgs: readonly SemType[] | null = explicitArgs ?? null;
  if (typeArgs === null && hint !== undefined) {
    const h = unwrapType(hint);
    if (h.kind === 'record' && h.area === entry.area && (h.genericBaseName ?? h.name) === entry.name && h.typeArgs !== undefined) {
      typeArgs = h.typeArgs;
    }
  }
  if (typeArgs === null) {
    typeArgs = inferTypeParams(entry.typeParams, patFieldTypes, argFieldTypes);
  }
  if (typeArgs === null) return null;
  const inst = instantiateGenericType(entry, typeArgs, owner, program);
  recordGeneratedType(monoState, inst);
  return inst;
}

export function resolveGenericUnionInst(
  ctor: Extract<ConstructorEntry, { kind: 'union_variant' }>,
  hint: SemType | undefined,
  argTypes: readonly SemType[] | undefined,
  program: ProgramEnv,
  monoState?: ProgramMonoState,
): SemType | null {
  const owner = program.areas.get(ctor.area);
  const tDecl = owner?.types.get(ctor.unionName);
  if (owner === undefined || tDecl?.typeParams === undefined || tDecl.typeParams.length === 0) {
    return null;
  }
  let typeArgs: readonly SemType[] | null = null;
  if (hint !== undefined) {
    const h = unwrapType(hint);
    if (h.kind === 'union' && h.area === ctor.area && (h.genericBaseName ?? h.name) === ctor.unionName && h.typeArgs !== undefined) {
      typeArgs = h.typeArgs;
    }
  }
  if (typeArgs === null && argTypes !== undefined) {
    typeArgs = inferTypeParams(
      tDecl.typeParams,
      ctor.argTypes,
      argTypes,
      hint !== undefined && hint.kind !== 'error' ? { pat: ctor.unionType, expected: hint } : undefined,
    );
  }
  if (typeArgs === null) return null;
  const inst = instantiateGenericType(tDecl, typeArgs, owner, program);
  recordGeneratedType(monoState, inst);
  return inst;
}

export function collectAreaGeneratedTypes(area: AreaEnv, state: ProgramMonoState): void {
  for (const t of area.types.values()) {
    if (t.typeParams !== undefined && t.typeParams.length > 0) continue;
    recordGeneratedType(state, t.semType);
  }
  for (const sf of area.stateFields.values()) recordGeneratedType(state, sf.type);
  for (const c of area.callables.values()) {
    if (c.kind === 'rule' && c.typeParams !== undefined && c.typeParams.length > 0) continue;
    for (const p of c.params) recordGeneratedType(state, p.type);
    if ('returnType' in c) recordGeneratedType(state, c.returnType);
    if ('errorType' in c) recordGeneratedType(state, c.errorType);
  }
  for (const wf of area.workflowSigs?.values() ?? []) {
    for (const p of wf.params) recordGeneratedType(state, p.type);
    recordGeneratedType(state, wf.returnType);
  }
  for (const pp of getAreaPortPlans(area).values()) {
    for (const op of pp.ops) {
      for (const p of op.contract.params) recordGeneratedType(state, p.type);
      recordGeneratedType(state, op.contract.returnType);
    }
  }
}
