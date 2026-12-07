import type { Decl, Expr, GridDecl, MatchArm } from './ast.ts';
import { makeDiagnostic, type Diagnostic, type Span } from './diagnostics.ts';
import { lookupCallable, lookupType, type AreaEnv, type ProgramEnv } from './env.ts';
import {
  enumerateFiniteValues,
  evalPureExpr,
  formatCanonValue,
  matchPattern,
  type CanonValue,
} from './evaluator.ts';
import { formatDeclWithoutComments } from './formatter.ts';
import type { CodeSurfaceDelta } from './target.ts';
import { compareCodePoints } from './tokens.ts';
import { isFiniteType, typeEquals, unwrapType, type SemType } from './types.ts';

export interface GridCellFlip {
  readonly inputs: readonly string[];
  readonly old_outcome: string;
  readonly new_outcome: string;
}

export interface ChangedSymbolDiff {
  readonly area: string;
  readonly kind: string;
  readonly name: string;
  readonly change: 'added' | 'modified' | 'removed';
  readonly grid_flips?: readonly GridCellFlip[];
  readonly old_decisions: readonly string[];
  readonly new_decisions: readonly string[];
}

export interface WildcardAbsorption {
  readonly area: string;
  readonly grid: string;
  readonly enum_name: string;
  readonly new_variants: readonly string[];
}

export interface CitedDecisionRecord {
  readonly area: string;
  readonly kind: string;
  readonly name: string;
  readonly decisions: readonly string[];
  readonly file?: string;
  readonly span?: Span;
}

export interface CanonDiffReport {
  readonly base_ref: string;
  readonly changed_symbols: readonly ChangedSymbolDiff[];
  readonly wildcard_absorptions: readonly WildcardAbsorption[];
  readonly diagnostics: readonly Diagnostic[];
  readonly cited_decisions: readonly CitedDecisionRecord[];
  readonly code_surface?: CodeSurfaceDelta;
}

interface IndexedDecl {
  readonly key: string;
  readonly kind: string;
  readonly name: string;
  readonly decl: Decl;
  readonly normalized: string;
  readonly decisions: readonly string[];
}

function extractDecisionsFromDecl(decl: Decl): readonly string[] {
  const raw: string[] = [];
  if ('decisions' in decl && decl.decisions !== undefined) {
    for (const d of decl.decisions) raw.push(d.value.trim());
  }
  if (decl.kind === 'RuleDecl' && decl.body.kind === 'cases') {
    for (const sk of decl.body.skips) {
      if (sk.decisions !== undefined) {
        for (const d of sk.decisions) raw.push(d.value.trim());
      }
    }
  } else if (decl.kind === 'GridDecl' || decl.kind === 'SweepDecl') {
    for (const sk of decl.skips) {
      if (sk.decisions !== undefined) {
        for (const d of sk.decisions) raw.push(d.value.trim());
      }
    }
  }
  return [...new Set(raw.filter((s) => s.length > 0))];
}

function declKeyAndMeta(decl: Decl): { readonly kind: string; readonly name: string } {
  switch (decl.kind) {
    case 'LatticeDecl':
      return { kind: 'lattice', name: decl.name.name };
    case 'EnumDecl':
      return { kind: 'enum', name: decl.name.name };
    case 'RecordDecl':
      return { kind: 'record', name: decl.name.name };
    case 'TypeDecl':
      return { kind: 'type', name: decl.name.name };
    case 'AtomDecl':
      return { kind: 'atom', name: decl.name.name };
    case 'EntityDecl':
      return { kind: 'entity', name: decl.name.name };
    case 'StateDecl':
      return { kind: 'state', name: 'state' };
    case 'AssumeDecl':
      return { kind: 'assume', name: decl.name.name };
    case 'InvariantDecl':
      return { kind: 'invariant', name: decl.name.name };
    case 'RuleDecl':
      return { kind: 'rule', name: decl.name.name };
    case 'GridDecl':
      return { kind: 'grid', name: decl.name.name };
    case 'ActionDecl':
      return { kind: 'action', name: decl.name.name };
    case 'LawDecl':
      return { kind: 'law', name: decl.name.name };
    case 'SweepDecl':
      return { kind: 'sweep', name: decl.name.name };
    case 'ExampleDecl':
      return { kind: 'example', name: decl.name.value };
  }
}

function indexAreaDecls(area: AreaEnv): Map<string, IndexedDecl> {
  const out = new Map<string, IndexedDecl>();
  for (const decl of area.spec.decls) {
    const meta = declKeyAndMeta(decl);
    const key = `${meta.kind}::${meta.name}`;
    out.set(key, {
      key,
      kind: meta.kind,
      name: meta.name,
      decl,
      normalized: formatDeclWithoutComments(decl),
      decisions: extractDecisionsFromDecl(decl),
    });
  }
  return out;
}

function evalGridCell(
  gridDecl: GridDecl,
  argVals: readonly CanonValue[],
  area: AreaEnv,
  program: ProgramEnv,
  expectedReturnType?: SemType,
): string | null {
  try {
    const env = new Map<string, CanonValue>();
    for (let i = 0; i < gridDecl.params.length; i++) {
      env.set(gridDecl.params[i]!.name.name, argVals[i]!);
    }
    for (const sk of gridDecl.skips) {
      const skVal = evalPureExpr(sk.condition, env, area, program);
      if (skVal.kind === 'bool' && skVal.value) return '<skipped>';
    }
    for (const row of gridDecl.rows) {
      if (row.patterns.every((p, i) => matchPattern(p, argVals[i]!, area, program) !== null)) {
        if (row.outcome.kind === 'hole') return '?';
        const outVal = evalPureExpr(
          row.outcome.expr,
          env,
          area,
          program,
          undefined,
          0,
          expectedReturnType,
        );
        return formatCanonValue(outVal);
      }
    }
    return null;
  } catch {
    return null;
  }
}

function computeGridFlips(
  baseGrid: GridDecl,
  headGrid: GridDecl,
  baseArea: AreaEnv,
  headArea: AreaEnv,
  baseProgram: ProgramEnv,
  headProgram: ProgramEnv,
): readonly GridCellFlip[] {
  const baseEntry = lookupCallable(baseArea, baseProgram, {
    segments: [{ name: baseGrid.name.name, span: baseGrid.name.span }],
    span: baseGrid.name.span,
  }).entry;
  const headEntry = lookupCallable(headArea, headProgram, {
    segments: [{ name: headGrid.name.name, span: headGrid.name.span }],
    span: headGrid.name.span,
  }).entry;
  if (baseEntry?.kind !== 'grid' || headEntry?.kind !== 'grid') return [];
  if (baseEntry.params.length !== headEntry.params.length) return [];
  for (let i = 0; i < baseEntry.params.length; i++) {
    if (!typeEquals(baseEntry.params[i]!.type, headEntry.params[i]!.type)) return [];
    if (!isFiniteType(headEntry.params[i]!.type)) return [];
  }

  // Intersect enumerated domains between base and head per parameter so newly added
  // enum/lattice variants never produce phantom flips against base wildcard `_` rows.
  const domains: (readonly { readonly baseVal: CanonValue; readonly headVal: CanonValue }[])[] = [];
  let total = 1;
  for (let i = 0; i < headEntry.params.length; i++) {
    const baseVals = enumerateFiniteValues(baseEntry.params[i]!.type, baseArea, baseProgram, {
      allowOpaqueLeaf: false,
      maxSize: 512,
    });
    const headVals = enumerateFiniteValues(headEntry.params[i]!.type, headArea, headProgram, {
      allowOpaqueLeaf: false,
      maxSize: 512,
    });
    if (baseVals === null || headVals === null) return [];
    const baseByKey = new Map<string, CanonValue>();
    for (const bv of baseVals) baseByKey.set(formatCanonValue(bv), bv);
    const shared: { baseVal: CanonValue; headVal: CanonValue }[] = [];
    for (const hv of headVals) {
      const bv = baseByKey.get(formatCanonValue(hv));
      if (bv !== undefined) shared.push({ baseVal: bv, headVal: hv });
    }
    if (shared.length === 0) return [];
    total *= shared.length;
    if (total > 4096) return [];
    domains.push(shared);
  }

  let tuples: { baseArgs: CanonValue[]; headArgs: CanonValue[] }[] = [{ baseArgs: [], headArgs: [] }];
  for (const dom of domains) {
    const next: { baseArgs: CanonValue[]; headArgs: CanonValue[] }[] = [];
    for (const prefix of tuples) {
      for (const pair of dom) {
        next.push({
          baseArgs: [...prefix.baseArgs, pair.baseVal],
          headArgs: [...prefix.headArgs, pair.headVal],
        });
      }
    }
    tuples = next;
  }

  const flips: GridCellFlip[] = [];
  for (const pair of tuples) {
    const oldOut = evalGridCell(baseGrid, pair.baseArgs, baseArea, baseProgram, baseEntry.returnType);
    const newOut = evalGridCell(headGrid, pair.headArgs, headArea, headProgram, headEntry.returnType);
    if (oldOut !== null && newOut !== null && oldOut !== newOut) {
      flips.push({
        inputs: pair.headArgs.map(formatCanonValue),
        old_outcome: oldOut,
        new_outcome: newOut,
      });
    }
  }
  return flips;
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
      }
    }
  }
  return out;
}

function collectMatchExprsInExpr(expr: Expr, out: Extract<Expr, { kind: 'match' }>[]): void {
  switch (expr.kind) {
    case 'match':
      out.push(expr);
      collectMatchExprsInExpr(expr.scrutinee, out);
      for (const arm of expr.arms) collectMatchExprsInExpr(arm.expr, out);
      return;
    case 'if':
      collectMatchExprsInExpr(expr.cond, out);
      collectMatchExprsInExpr(expr.thenExpr, out);
      collectMatchExprsInExpr(expr.elseExpr, out);
      return;
    case 'let':
      collectMatchExprsInExpr(expr.value, out);
      collectMatchExprsInExpr(expr.body, out);
      return;
    case 'binary':
      collectMatchExprsInExpr(expr.left, out);
      collectMatchExprsInExpr(expr.right, out);
      return;
    case 'unary':
      collectMatchExprsInExpr(expr.operand, out);
      return;
    case 'labeled':
      collectMatchExprsInExpr(expr.expr, out);
      return;
    case 'paren':
      collectMatchExprsInExpr(expr.inner, out);
      return;
    case 'field':
      collectMatchExprsInExpr(expr.target, out);
      return;
    case 'call':
      collectMatchExprsInExpr(expr.callee, out);
      for (const a of expr.args) collectMatchExprsInExpr(a, out);
      return;
    case 'builtin':
      for (const a of expr.args) collectMatchExprsInExpr(a, out);
      return;
    case 'map_of':
      for (const e of expr.entries) {
        collectMatchExprsInExpr(e.key, out);
        collectMatchExprsInExpr(e.value, out);
      }
      return;
    case 'record_lit':
    case 'with':
      if (expr.kind === 'with') collectMatchExprsInExpr(expr.target, out);
      for (const f of expr.fields) collectMatchExprsInExpr(f.value, out);
      return;
    case 'set_lit':
    case 'list_lit':
      for (const el of expr.elements) collectMatchExprsInExpr(el, out);
      return;
    case 'list_comp':
      collectMatchExprsInExpr(expr.expr, out);
      collectMatchExprsInExpr(expr.iter, out);
      if (expr.where !== undefined) collectMatchExprsInExpr(expr.where, out);
      return;
    case 'quantified':
      collectMatchExprsInExpr(expr.iter, out);
      collectMatchExprsInExpr(expr.body, out);
      return;
    default:
      return;
  }
}

function inferSimpleScrutineeType(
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

function firstMatchingArm(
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

function isCatchAllPattern(arm: MatchArm): boolean {
  return (
    arm.pattern.kind === 'wildcard' ||
    (arm.pattern.kind === 'binder' && arm.pattern.subset === undefined)
  );
}

export function collectCitedDecisions(program: ProgramEnv): readonly CitedDecisionRecord[] {
  const records: CitedDecisionRecord[] = [];
  for (const area of program.areaOrder) {
    for (const decl of area.spec.decls) {
      const decisions = extractDecisionsFromDecl(decl);
      if (decisions.length > 0) {
        const meta = declKeyAndMeta(decl);
        records.push({
          area: area.areaName,
          kind: meta.kind,
          name: meta.name,
          decisions,
          file: area.file,
          span: decl.span,
        });
      }
    }
  }
  return records;
}

export function diffPrograms(
  baseProgram: ProgramEnv,
  headProgram: ProgramEnv,
  baseRef = 'origin/main',
): CanonDiffReport {
  const allAreaNames = [...new Set([...baseProgram.areas.keys(), ...headProgram.areas.keys()])].sort(compareCodePoints);
  const changedSymbols: ChangedSymbolDiff[] = [];
  const wildcardAbsorptions: WildcardAbsorption[] = [];
  const diffDiags: Diagnostic[] = [];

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

  for (const areaName of allAreaNames) {
    const baseArea = baseProgram.areas.get(areaName);
    const headArea = headProgram.areas.get(areaName);
    const baseMap = baseArea !== undefined ? indexAreaDecls(baseArea) : new Map<string, IndexedDecl>();
    const headMap = headArea !== undefined ? indexAreaDecls(headArea) : new Map<string, IndexedDecl>();
    const keys = [...new Set([...baseMap.keys(), ...headMap.keys()])].sort(compareCodePoints);

    for (const k of keys) {
      const b = baseMap.get(k);
      const h = headMap.get(k);
      if (b === undefined && h !== undefined) {
        changedSymbols.push({
          area: areaName,
          kind: h.kind,
          name: h.name,
          change: 'added',
          old_decisions: [],
          new_decisions: h.decisions,
        });
      } else if (b !== undefined && h === undefined) {
        changedSymbols.push({
          area: areaName,
          kind: b.kind,
          name: b.name,
          change: 'removed',
          old_decisions: b.decisions,
          new_decisions: [],
        });
      } else if (b !== undefined && h !== undefined) {
        let flips: readonly GridCellFlip[] | undefined;
        if (b.decl.kind === 'GridDecl' && h.decl.kind === 'GridDecl' && baseArea && headArea) {
          const computed = computeGridFlips(b.decl, h.decl, baseArea, headArea, baseProgram, headProgram);
          if (computed.length > 0) flips = computed;
        }
        if (b.normalized !== h.normalized || flips !== undefined) {
          changedSymbols.push({
            area: areaName,
            kind: h.kind,
            name: h.name,
            change: 'modified',
            ...(flips !== undefined ? { grid_flips: flips } : {}),
            old_decisions: b.decisions,
            new_decisions: h.decisions,
          });
        }
      }
    }

    // Check W307: new enum/lattice variant absorbed by existing `_` wildcard (grid row, match arm, or rule otherwise)
    if (headArea !== undefined && addedVariantsByEnumKey.size > 0) {
      for (const decl of headArea.spec.decls) {
        if (decl.kind === 'GridDecl') {
          const gEntry = lookupCallable(headArea, headProgram, {
            segments: [{ name: decl.name.name, span: decl.name.span }],
            span: decl.name.span,
          }).entry;
          if (gEntry?.kind !== 'grid') continue;
          for (let col = 0; col < gEntry.params.length; col++) {
            const pt: SemType = unwrapType(gEntry.params[col]!.type);
            if (pt.kind !== 'enum' && pt.kind !== 'lattice') continue;
            const added = addedVariantsByEnumKey.get(`${pt.area}::${pt.name}`);
            if (added === undefined) continue;

            const otherDoms: (readonly CanonValue[])[] = [];
            let canEnumerateOtherCols = true;
            let otherTotal = 1;
            for (let j = 0; j < gEntry.params.length; j++) {
              if (j === col) continue;
              const vals = enumerateFiniteValues(gEntry.params[j]!.type, headArea, headProgram, {
                allowOpaqueLeaf: false,
                maxSize: 256,
              });
              if (vals === null || vals.length === 0) {
                canEnumerateOtherCols = false;
                break;
              }
              otherTotal *= vals.length;
              if (otherTotal > 4096) {
                canEnumerateOtherCols = false;
                break;
              }
              otherDoms.push(vals);
            }

            let otherTuples: CanonValue[][] = [[]];
            if (canEnumerateOtherCols) {
              for (const dom of otherDoms) {
                const next: CanonValue[][] = [];
                for (const prefix of otherTuples) {
                  for (const v of dom) next.push([...prefix, v]);
                }
                otherTuples = next;
              }
            }

            const absorbed = added.filter((v) => {
              const cv: CanonValue =
                pt.kind === 'enum'
                  ? { kind: 'enum', area: pt.area, name: pt.name, member: v, ordinal: pt.members.indexOf(v) }
                  : { kind: 'lattice', area: pt.area, name: pt.name, member: v, ordinal: pt.members.indexOf(v) };
              if (!canEnumerateOtherCols) {
                return decl.rows.some(
                  (r) =>
                    r.patterns[col]?.kind === 'wildcard' &&
                    matchPattern(r.patterns[col]!, cv, headArea, headProgram) !== null,
                );
              }
              for (const other of otherTuples) {
                const fullArgs: CanonValue[] = [];
                let oi = 0;
                for (let j = 0; j < gEntry.params.length; j++) {
                  fullArgs.push(j === col ? cv : other[oi++]!);
                }
                const env = new Map<string, CanonValue>();
                for (let j = 0; j < decl.params.length; j++) {
                  env.set(decl.params[j]!.name.name, fullArgs[j]!);
                }
                const skipped = decl.skips.some((sk) => {
                  try {
                    const skVal = evalPureExpr(sk.condition, env, headArea, headProgram);
                    return skVal.kind === 'bool' && skVal.value;
                  } catch {
                    return false;
                  }
                });
                if (skipped) continue;
                const firstMatch = decl.rows.find((r) =>
                  r.patterns.every((p, j) => matchPattern(p, fullArgs[j]!, headArea, headProgram) !== null),
                );
                if (firstMatch?.patterns[col]?.kind === 'wildcard') {
                  return true;
                }
              }
              return false;
            });
            if (absorbed.length > 0) {
              wildcardAbsorptions.push({
                area: areaName,
                grid: decl.name.name,
                enum_name: pt.name,
                new_variants: absorbed,
              });
              diffDiags.push(
                makeDiagnostic(
                  'W307',
                  headArea.file,
                  decl.span,
                  `Wildcard pattern "_" in grid "${decl.name.name}" absorbed newly added enum variant(s) ${absorbed.join(', ')} of "${pt.name}".`,
                  { severity: 'warning', area: areaName },
                ),
              );
            }
          }
        } else if (decl.kind === 'RuleDecl') {
          const rEntry = lookupCallable(headArea, headProgram, {
            segments: [{ name: decl.name.name, span: decl.name.span }],
            span: decl.name.span,
          }).entry;
          if (rEntry?.kind !== 'rule') continue;
          const locals = new Map<string, SemType>();
          for (const p of rEntry.params) locals.set(p.name, p.type);

          // 1) Check MatchExprs anywhere in the rule
          const matches: Extract<Expr, { kind: 'match' }>[] = [];
          if (decl.body.kind === 'expr') {
            collectMatchExprsInExpr(decl.body.expr, matches);
          } else {
            for (const w of decl.body.whens) {
              collectMatchExprsInExpr(w.condition, matches);
              if (w.outcome.kind === 'expr') collectMatchExprsInExpr(w.outcome.expr, matches);
            }
            if (decl.body.otherwise?.kind === 'expr') {
              collectMatchExprsInExpr(decl.body.otherwise.expr, matches);
            }
          }
          for (const m of matches) {
            const scrT = inferSimpleScrutineeType(m.scrutinee, locals, headArea);
            const pt = scrT !== null ? unwrapType(scrT) : null;
            if (pt === null || (pt.kind !== 'enum' && pt.kind !== 'lattice')) continue;
            const added = addedVariantsByEnumKey.get(`${pt.area}::${pt.name}`);
            if (added === undefined) continue;
            const absorbed = added.filter((v) => {
              const cv: CanonValue =
                pt.kind === 'enum'
                  ? { kind: 'enum', area: pt.area, name: pt.name, member: v, ordinal: pt.members.indexOf(v) }
                  : { kind: 'lattice', area: pt.area, name: pt.name, member: v, ordinal: pt.members.indexOf(v) };
              const arm = firstMatchingArm(m.arms, cv, headArea, headProgram);
              return arm !== undefined && isCatchAllPattern(arm);
            });
            if (absorbed.length > 0) {
              wildcardAbsorptions.push({
                area: areaName,
                grid: decl.name.name,
                enum_name: pt.name,
                new_variants: absorbed,
              });
              diffDiags.push(
                makeDiagnostic(
                  'W307',
                  headArea.file,
                  m.span,
                  `Wildcard pattern in match inside "${decl.name.name}" absorbed newly added enum variant(s) ${absorbed.join(', ')} of "${pt.name}".`,
                  { severity: 'warning', area: areaName },
                ),
              );
            }
          }

          // 2) Check rule `otherwise` absorption for added variants on finite params
          if (decl.body.kind === 'cases' && decl.body.otherwise !== undefined) {
            for (let col = 0; col < rEntry.params.length; col++) {
              const pt = unwrapType(rEntry.params[col]!.type);
              if (pt.kind !== 'enum' && pt.kind !== 'lattice') continue;
              const added = addedVariantsByEnumKey.get(`${pt.area}::${pt.name}`);
              if (added === undefined) continue;
              const otherDoms: (readonly CanonValue[])[] = [];
              let canEnum = true;
              let otherTotal = 1;
              for (let j = 0; j < rEntry.params.length; j++) {
                if (j === col) continue;
                const vals = enumerateFiniteValues(rEntry.params[j]!.type, headArea, headProgram, {
                  allowOpaqueLeaf: false,
                  maxSize: 64,
                });
                if (vals === null || vals.length === 0 || otherTotal * vals.length > 1024) {
                  canEnum = false;
                  break;
                }
                otherTotal *= vals.length;
                otherDoms.push(vals);
              }
              if (!canEnum) continue;
              let otherTuples: CanonValue[][] = [[]];
              for (const dom of otherDoms) {
                const next: CanonValue[][] = [];
                for (const prefix of otherTuples) {
                  for (const val of dom) next.push([...prefix, val]);
                }
                otherTuples = next;
              }
              const absorbed = added.filter((v) => {
                const cv: CanonValue =
                  pt.kind === 'enum'
                    ? { kind: 'enum', area: pt.area, name: pt.name, member: v, ordinal: pt.members.indexOf(v) }
                    : { kind: 'lattice', area: pt.area, name: pt.name, member: v, ordinal: pt.members.indexOf(v) };
                for (const other of otherTuples) {
                  const fullArgs: CanonValue[] = [];
                  let oi = 0;
                  for (let j = 0; j < rEntry.params.length; j++) {
                    fullArgs.push(j === col ? cv : other[oi++]!);
                  }
                  const env = new Map<string, CanonValue>();
                  for (let j = 0; j < decl.params.length; j++) {
                    env.set(decl.params[j]!.name.name, fullArgs[j]!);
                  }
                  const skipped = decl.body.kind === 'cases' && decl.body.skips.some((sk) => {
                    try {
                      const sv = evalPureExpr(sk.condition, env, headArea, headProgram);
                      return sv.kind === 'bool' && sv.value;
                    } catch {
                      return false;
                    }
                  });
                  if (skipped) continue;
                  const matchedWhen =
                    decl.body.kind === 'cases' &&
                    decl.body.whens.some((w) => {
                      try {
                        const wv = evalPureExpr(w.condition, env, headArea, headProgram);
                        return wv.kind === 'bool' && wv.value;
                      } catch {
                        return false;
                      }
                    });
                  if (!matchedWhen) return true;
                }
                return false;
              });
              if (absorbed.length > 0) {
                wildcardAbsorptions.push({
                  area: areaName,
                  grid: decl.name.name,
                  enum_name: pt.name,
                  new_variants: absorbed,
                });
                diffDiags.push(
                  makeDiagnostic(
                    'W307',
                    headArea.file,
                    decl.body.otherwise.span,
                    `"otherwise" fallback in rule "${decl.name.name}" absorbed newly added enum variant(s) ${absorbed.join(', ')} of "${pt.name}".`,
                    { severity: 'warning', area: areaName },
                  ),
                );
              }
            }
          }
        }
      }
      void lookupType;
    }
  }

  return {
    base_ref: baseRef,
    changed_symbols: changedSymbols,
    wildcard_absorptions: wildcardAbsorptions,
    diagnostics: diffDiags,
    cited_decisions: collectCitedDecisions(headProgram),
  };
}
