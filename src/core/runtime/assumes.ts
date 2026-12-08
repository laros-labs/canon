import type { AssumeDecl } from '../ast.ts';
import type { Span } from '../diagnostics.ts';
import type { AreaEnv, ProgramEnv } from '../env.ts';
import { defaultPlaceholderValue, enumerateFiniteValues } from '../eval/enumerate.ts';
import { evalIrExpr, evalPureExpr } from '../eval/ir-exec.ts';
import { checkValueMatchesType as evalCheckType, type EvalRefinementExprFn } from '../eval/refinement.ts';
import { isExternalCallAbort, makeCanonMap, makeCanonSet, type CanonValue } from '../eval/values.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import { lowerExpr } from '../ir/lower-expr.ts';
import type { IrArea, IrExpr } from '../ir/types.ts';
import { visitIrExpr } from '../ir/visit.ts';
import { unwrapType, type SemType } from '../types.ts';
import { makeStateReaderHooks, type RuntimeState } from './types.ts';

export interface IrAssumeEntry {
  readonly name: string;
  readonly expr: IrExpr;
  readonly span: Span;
}

export type AssumeEvalResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly assumeName: string; readonly span: Span; readonly message: string };

const MAX_ASSUME_BACKTRACK_EVALS = 1024;
const loweredAssumeCache = new WeakMap<AreaEnv, readonly IrAssumeEntry[]>();

const evalAssumeRefinement: EvalRefinementExprFn = (expr, ownerArea, program, selfVal, stateReader) =>
  evalPureExpr(expr, new Map(), ownerArea, program, selfVal, 0, { kind: 'bool' }, stateReader);

/** Returns lowered `AssumeDecl` entries for `area` (reading `irArea.assumes` if present). */
export function getAreaAssumes(irArea: IrArea, area: AreaEnv, program: ProgramEnv): readonly IrAssumeEntry[] {
  const fromIr = (irArea as { readonly assumes?: readonly IrAssumeEntry[] }).assumes;
  if (fromIr !== undefined) return fromIr;
  const cached = loweredAssumeCache.get(area);
  if (cached !== undefined) return cached;
  const entries: IrAssumeEntry[] = [];
  const baseCtx = { area, program, vars: new Map(), pureCache: new WeakMap() };
  for (const decl of area.spec.decls) {
    if (decl.kind === 'AssumeDecl') {
      const ad: AssumeDecl = decl;
      entries.push({
        name: ad.name.name,
        expr: lowerExpr(ad.expr, baseCtx, { kind: 'bool' }),
        span: ad.span,
      });
    }
  }
  loweredAssumeCache.set(area, entries);
  return entries;
}

function collectAtomAreasFromType(
  t: SemType,
  localAreaName: string,
  outAreas: Set<string>,
  visited: Set<SemType> = new Set(),
): void {
  if (visited.has(t)) return;
  visited.add(t);
  switch (t.kind) {
    case 'atom':
      if (t.area !== localAreaName) outAreas.add(t.area);
      return;
    case 'refined_alias':
      collectAtomAreasFromType(t.base, localAreaName, outAreas, visited);
      return;
    case 'option':
    case 'list':
    case 'set':
      collectAtomAreasFromType(t.elem, localAreaName, outAreas, visited);
      return;
    case 'result':
      collectAtomAreasFromType(t.ok, localAreaName, outAreas, visited);
      collectAtomAreasFromType(t.err, localAreaName, outAreas, visited);
      return;
    case 'map':
      collectAtomAreasFromType(t.key, localAreaName, outAreas, visited);
      collectAtomAreasFromType(t.value, localAreaName, outAreas, visited);
      return;
    case 'record':
      for (const ft of t.fields.values()) collectAtomAreasFromType(ft, localAreaName, outAreas, visited);
      return;
    case 'union':
      for (const args of t.variants.values()) {
        for (const at of args) collectAtomAreasFromType(at, localAreaName, outAreas, visited);
      }
      return;
    case 'entity':
      for (const fi of t.fields.values()) collectAtomAreasFromType(fi.type, localAreaName, outAreas, visited);
      return;
    default:
      return;
  }
}

/** Lists foreign area names whose `atom` types are imported or referenced in `area`. */
export function collectForeignAtomAreas(area: AreaEnv): readonly string[] {
  const out = new Set<string>();
  for (const te of area.importedTypes.values()) collectAtomAreasFromType(te.semType, area.areaName, out);
  for (const te of area.types.values()) collectAtomAreasFromType(te.semType, area.areaName, out);
  for (const sf of area.stateFields.values()) collectAtomAreasFromType(sf.type, area.areaName, out);
  return [...out];
}

function collectRelevantAssumeSuites(
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
): { readonly targetArea: AreaEnv; readonly targetIr: IrArea; readonly assumes: readonly IrAssumeEntry[] }[] {
  const suites: { readonly targetArea: AreaEnv; readonly targetIr: IrArea; readonly assumes: readonly IrAssumeEntry[] }[] = [];
  const localAssumes = getAreaAssumes(irArea, area, program);
  if (localAssumes.length > 0) {
    suites.push({ targetArea: area, targetIr: irArea, assumes: localAssumes });
  }
  for (const foreignName of collectForeignAtomAreas(area)) {
    const foreignArea = program.areas.get(foreignName);
    if (foreignArea === undefined) continue;
    const foreignIr = getOrLowerArea(foreignArea, program);
    const foreignAssumes = getAreaAssumes(foreignIr, foreignArea, program);
    if (foreignAssumes.length > 0) {
      suites.push({ targetArea: foreignArea, targetIr: foreignIr, assumes: foreignAssumes });
    }
  }
  return suites;
}

/**
 * Evaluates every `assume` in `irArea` and any foreign area whose `atom` types are imported into `area`.
 */
export function evaluateRuntimeAssumes(
  state: RuntimeState,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
): AssumeEvalResult {
  const suites = collectRelevantAssumeSuites(irArea, area, program);
  for (const suite of suites) {
    const hooks = makeStateReaderHooks(state, suite.targetArea);
    for (const assume of suite.assumes) {
      try {
        const res = evalIrExpr(assume.expr, new Map(), suite.targetIr, suite.targetArea, program, undefined, 0, hooks, { kind: 'bool' });
        if (res.kind !== 'bool' || !res.value) {
          return {
            ok: false,
            assumeName: assume.name,
            span: assume.span,
            message: `Assume "${assume.name}" evaluated to false.`,
          };
        }
      } catch (err) {
        if (isExternalCallAbort(err)) continue;
        return {
          ok: false,
          assumeName: assume.name,
          span: assume.span,
          message: err instanceof Error ? err.message : String(err),
        };
      }
    }
  }
  return { ok: true };
}

function collectIrHints(expr: IrExpr, ints: Set<bigint>, strings: Set<string>): void {
  visitIrExpr(expr, (node) => {
    if (node.kind === 'int') {
      ints.add(node.value);
      ints.add(node.value - 1n);
      ints.add(node.value + 1n);
    } else if (node.kind === 'string') {
      strings.add(node.value);
    } else if (node.kind === 'unary' && node.op === '-' && node.operand.kind === 'int') {
      const v = -node.operand.value;
      ints.add(v);
      ints.add(v - 1n);
      ints.add(v + 1n);
      return false;
    }
  });
}

function buildRuntimeFieldCandidates(
  type: SemType,
  ownerArea: AreaEnv,
  program: ProgramEnv,
  state: RuntimeState,
  hintInts: ReadonlySet<bigint>,
  hintStrings: ReadonlySet<string>,
  depth = 0,
): readonly CanonValue[] {
  if (depth > 2) {
    const fallback = defaultPlaceholderValue(type, ownerArea, program, state);
    return fallback !== null ? [fallback] : [];
  }
  const u = unwrapType(type);
  const filterValid = (vals: readonly CanonValue[]): CanonValue[] => {
    const out: CanonValue[] = [];
    for (const v of vals) {
      if (evalCheckType(v, type, ownerArea, program, undefined, state, evalAssumeRefinement).ok) out.push(v);
    }
    return out;
  };
  if (u.kind === 'atom') return state.atoms.get(u.name) ?? [];
  const finite = enumerateFiniteValues(type, ownerArea, program, { allowOpaqueLeaf: false, maxSize: 16 });
  if (finite !== null && finite.length > 0) return finite;

  switch (u.kind) {
    case 'int': {
      const bounds = type.kind === 'refined' && type.base === 'int'
        ? [BigInt(type.min), BigInt(type.max), BigInt(type.min) + 1n]
        : [];
      const seen = new Set<bigint>();
      const raw: CanonValue[] = [];
      for (const n of [...bounds, ...hintInts, 0n, 1n, 2n, 3n, -1n, 4n, 10n]) {
        if (!seen.has(n)) {
          seen.add(n);
          raw.push({ kind: 'int', value: n });
        }
      }
      return filterValid(raw).slice(0, 10);
    }
    case 'string': {
      const minLen = type.kind === 'refined' && type.base === 'string' ? Math.max(0, type.min) : 0;
      const alpha = type.kind === 'refined' ? (type.alphabet ?? 'utf8') : 'utf8';
      const fill = alpha === 'digits' || alpha === 'hex' ? '0' : 'a';
      const alt = alpha === 'digits' || alpha === 'hex' ? '1' : 'b';
      const strs = [...new Set(['', 'a', 'b', '0', '1', fill.repeat(minLen), alt.repeat(Math.max(1, minLen)), ...hintStrings])];
      return filterValid(strs.map((value) => ({ kind: 'string' as const, value }))).slice(0, 8);
    }
    case 'option': {
      const elemCands = buildRuntimeFieldCandidates(u.elem, ownerArea, program, state, hintInts, hintStrings, depth + 1);
      return filterValid([{ kind: 'option', value: null }, ...elemCands.slice(0, 3).map((v) => ({ kind: 'option' as const, value: v }))]);
    }
    case 'list': {
      const minLen = u.lenBounds?.min ?? 0;
      const elemCands = buildRuntimeFieldCandidates(u.elem, ownerArea, program, state, hintInts, hintStrings, depth + 1);
      const out: CanonValue[] = [];
      if (minLen === 0) out.push({ kind: 'list', elements: [] });
      if (elemCands.length > 0) {
        out.push({ kind: 'list', elements: Array.from({ length: Math.max(1, minLen) }, () => elemCands[0]!) });
      }
      return filterValid(out);
    }
    case 'set': {
      const elemCands = buildRuntimeFieldCandidates(u.elem, ownerArea, program, state, hintInts, hintStrings, depth + 1);
      const out: CanonValue[] = [makeCanonSet([])];
      if (elemCands.length > 0) out.push(makeCanonSet([elemCands[0]!]));
      if (elemCands.length > 1) out.push(makeCanonSet([elemCands[1]!]));
      return filterValid(out);
    }
    case 'map': {
      const kCands = buildRuntimeFieldCandidates(u.key, ownerArea, program, state, hintInts, hintStrings, depth + 1);
      const vCands = buildRuntimeFieldCandidates(u.value, ownerArea, program, state, hintInts, hintStrings, depth + 1);
      const out: CanonValue[] = [makeCanonMap([])];
      if (kCands.length > 0 && vCands.length > 0) out.push(makeCanonMap([{ key: kCands[0]!, value: vCands[0]! }]));
      return filterValid(out);
    }
    case 'timestamp':
    case 'duration': {
      const raw: CanonValue[] = [0n, 1n, 10n, 100n, ...hintInts].map((ticks) => ({ kind: u.kind, ticks }));
      return filterValid(raw).slice(0, 8);
    }
    case 'opaque':
      return [
        { kind: 'opaque_val', area: u.area, typeName: u.name, id: `${u.name}#1` },
        { kind: 'opaque_val', area: u.area, typeName: u.name, id: `${u.name}#2` },
      ];
    case 'tuple': {
      let combos: CanonValue[][] = [[]];
      for (const el of u.elems) {
        const vals = buildRuntimeFieldCandidates(el, ownerArea, program, state, hintInts, hintStrings, depth + 1);
        if (vals.length === 0) return [];
        const next: CanonValue[][] = [];
        for (const prefix of combos) {
          for (const v of vals.slice(0, 2)) {
            next.push([...prefix, v]);
            if (next.length >= 6) break;
          }
          if (next.length >= 6) break;
        }
        combos = next;
      }
      return filterValid(combos.map((elements) => ({ kind: 'tuple' as const, elements })));
    }
    default: {
      const def = defaultPlaceholderValue(type, ownerArea, program, state);
      return def !== null ? [def] : [];
    }
  }
}

interface AtomFieldSlot {
  readonly atomName: string;
  readonly id: number;
  readonly fieldName: string;
  readonly cands: readonly CanonValue[];
}

/**
 * Runs a bounded backtracking search (up to 1,024 combinations) to find atom field
 * assignments satisfying all `area` and imported-atom `assume` clauses.
 */
export function solveRuntimeAtomAssumes(
  state: RuntimeState,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
): AssumeEvalResult {
  const initialRes = evaluateRuntimeAssumes(state, irArea, area, program);
  if (initialRes.ok) return initialRes;

  const suites = collectRelevantAssumeSuites(irArea, area, program);
  const hintInts = new Set<bigint>();
  const hintStrings = new Set<string>();
  for (const s of suites) {
    for (const a of s.assumes) collectIrHints(a.expr, hintInts, hintStrings);
  }

  const slots: AtomFieldSlot[] = [];
  for (const [atomName, rows] of state.atomFields) {
    const tEntry = area.types.get(atomName) ?? area.importedTypes.get(atomName) ??
      program.areaOrder.map((a) => a.types.get(atomName)).find((e) => e !== undefined);
    if (tEntry === undefined) continue;
    const u = unwrapType(tEntry.semType);
    if (u.kind !== 'atom') continue;
    const ownerArea = program.areas.get(u.area) ?? area;
    const ids = [...rows.keys()].sort((a, b) => a - b);
    for (const id of ids) {
      for (const [fieldName, fType] of u.fields) {
        const cands = buildRuntimeFieldCandidates(fType, ownerArea, program, state, hintInts, hintStrings);
        if (cands.length > 1) slots.push({ atomName, id, fieldName, cands });
      }
    }
  }

  if (slots.length === 0) return initialRes;

  const applyChoice = (picked: readonly CanonValue[]): AssumeEvalResult => {
    for (let i = 0; i < slots.length; i++) {
      const sl = slots[i]!;
      const rows = state.atomFields.get(sl.atomName)!;
      const nextFields = new Map(rows.get(sl.id)!);
      nextFields.set(sl.fieldName, picked[i]!);
      rows.set(sl.id, nextFields);
    }
    return evaluateRuntimeAssumes(state, irArea, area, program);
  };

  let evalCount = 0;
  // 1. Offset-by-instance attempt (immediately solves uniqueness constraints)
  evalCount++;
  const rotated = slots.map((sl) => sl.cands[(sl.id - 1) % sl.cands.length]!);
  if (applyChoice(rotated).ok) return { ok: true };

  // 2. Bounded backtracking DFS
  let product = 1;
  for (const sl of slots) {
    product = Math.min(2048, product * sl.cands.length);
  }
  const dfsBudget = product <= 768 ? MAX_ASSUME_BACKTRACK_EVALS : 768;
  const maxPerSlot = product <= 768 ? 16 : 4;
  const current: CanonValue[] = slots.map((sl) => sl.cands[0]!);

  const backtrack = (depth: number): boolean => {
    if (evalCount >= dfsBudget) return false;
    if (depth === slots.length) {
      evalCount++;
      return applyChoice(current).ok;
    }
    const cands = slots[depth]!.cands;
    const limit = Math.min(cands.length, maxPerSlot);
    for (let i = 0; i < limit; i++) {
      current[depth] = cands[i]!;
      if (backtrack(depth + 1)) return true;
      if (evalCount >= dfsBudget) return false;
    }
    return false;
  };

  if (backtrack(0)) return { ok: true };

  // 3. Deterministic LCG sampling up to MAX_ASSUME_BACKTRACK_EVALS
  let seed = 42;
  while (evalCount < MAX_ASSUME_BACKTRACK_EVALS) {
    evalCount++;
    const sampled = slots.map((sl) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return sl.cands[seed % sl.cands.length]!;
    });
    if (applyChoice(sampled).ok) return { ok: true };
  }

  return initialRes;
}
