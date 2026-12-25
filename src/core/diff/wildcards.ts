import type { ActionDecl, EffectStmt, GridDecl, InvariantDecl, LawDecl, PreEffectStmt, QueryDecl, RuleDecl } from '../ast.ts';
import { makeDiagnostic, type Diagnostic } from '../diagnostics.ts';
import { fileForSpan, lookupCallable, lookupType, resolveTypeExpr, type AreaEnv, type ProgramEnv } from '../env.ts';
import { evalPureExpr, matchPattern } from '../evaluator.ts';
import { unwrapType, type SemType } from '../types.ts';
import type { WildcardAbsorption } from './types.ts';
import {
  buildArgsAndEnv,
  collectMatchesWithLocals,
  computeAddedEnumVariants,
  enumerateOtherParamTuples,
  evalSkipMatches,
  firstMatchingArm,
  inferSimpleScrutineeType,
  isCatchAllPattern,
  isCatchAllPatternNode,
  makeVariantCanonValue,
  type MatchWithLocals,
} from './wildcard-helpers.ts';

export { computeAddedEnumVariants };

function checkMatchesInDecl(
  declName: string,
  matches: readonly MatchWithLocals[],
  areaName: string,
  headArea: AreaEnv,
  headProgram: ProgramEnv,
  addedVariantsByEnumKey: ReadonlyMap<string, readonly string[]>,
  wildcardAbsorptions: WildcardAbsorption[],
  diffDiags: Diagnostic[],
): void {
  for (const { match: m, locals } of matches) {
    const scrT = inferSimpleScrutineeType(m.scrutinee, locals, headArea, headProgram);
    const pt = scrT !== null ? unwrapType(scrT) : null;
    if (pt === null || (pt.kind !== 'enum' && pt.kind !== 'lattice' && pt.kind !== 'union')) continue;
    const added = addedVariantsByEnumKey.get(`${pt.area}::${pt.name}`);
    if (added === undefined) continue;
    const absorbed = added.filter(v => {
      const arm = firstMatchingArm(m.arms, makeVariantCanonValue(pt, v), headArea, headProgram);
      return arm !== undefined && isCatchAllPattern(arm);
    });
    if (absorbed.length > 0) {
      const kindLabel = pt.kind === 'union' ? 'union' : pt.kind;
      wildcardAbsorptions.push({ area: areaName, grid: declName, enum_name: pt.name, new_variants: absorbed });
      diffDiags.push(
        makeDiagnostic(
          'W307',
          fileForSpan(headArea, m.span),
          m.span,
          `Wildcard pattern in match inside "${declName}" absorbed newly added ${kindLabel} variant(s) ${absorbed.join(', ')} of "${pt.name}".`,
          { severity: 'warning', area: areaName },
        ),
      );
    }
  }
}

function collectPreEffectMatches(
  preEffects: readonly PreEffectStmt[],
  locals: Map<string, SemType>,
  area: AreaEnv,
  program: ProgramEnv,
  out: MatchWithLocals[],
): void {
  for (const pe of preEffects) {
    if (pe.kind === 'refuse') {
      collectMatchesWithLocals(pe.clause.condition, locals, area, program, out);
      collectMatchesWithLocals(pe.clause.errorExpr, locals, area, program, out);
    } else if (pe.kind === 'check_call') {
      for (const a of pe.args) collectMatchesWithLocals(a, locals, area, program, out);
    } else if (pe.kind === 'let') {
      const v = pe.stmt.value;
      if (v.kind === 'CreateExpr') {
        for (const f of v.fields) collectMatchesWithLocals(f.value, locals, area, program, out);
        if (v.when !== undefined) collectMatchesWithLocals(v.when, locals, area, program, out);
        const t = lookupType(area, v.entityRef.name.name)?.semType;
        if (t !== undefined) locals.set(pe.stmt.name.name, t);
      } else if (v.kind === 'CreateEachExpr') {
        collectMatchesWithLocals(v.iter, locals, area, program, out);
        for (const f of v.fields) collectMatchesWithLocals(f.value, locals, area, program, out);
      } else if (v.kind === 'ChooseExpr') {
        if (v.domain.kind === 'in') collectMatchesWithLocals(v.domain.expr, locals, area, program, out);
        const itemT =
          v.domain.kind === 'type'
            ? resolveTypeExpr(area, program, v.domain.type, [])
            : (() => {
                const it = inferSimpleScrutineeType(v.domain.expr, locals, area, program);
                const iu = it !== null ? unwrapType(it) : null;
                return iu?.kind === 'set' || iu?.kind === 'list' ? iu.elem : null;
              })();
        const whereLocals = new Map(locals);
        if (itemT !== null) {
          whereLocals.set(v.item.name, itemT);
          locals.set(pe.stmt.name.name, itemT);
        }
        if (v.where !== undefined) collectMatchesWithLocals(v.where, whereLocals, area, program, out);
      } else {
        collectMatchesWithLocals(v, locals, area, program, out);
        const t =
          pe.stmt.type !== undefined
            ? resolveTypeExpr(area, program, pe.stmt.type, [])
            : inferSimpleScrutineeType(v, locals, area, program);
        if (t !== null) locals.set(pe.stmt.name.name, t);
      }
    }
  }
}

function collectEffectMatches(
  effects: readonly EffectStmt[],
  locals: ReadonlyMap<string, SemType>,
  area: AreaEnv,
  program: ProgramEnv,
  out: MatchWithLocals[],
): void {
  for (const eff of effects) {
    if (eff.kind === 'assign') {
      collectMatchesWithLocals(eff.value, locals, area, program, out);
    } else if (eff.kind === 'effect_call') {
      for (const a of eff.args) collectMatchesWithLocals(a, locals, area, program, out);
    } else if (eff.kind === 'if') {
      collectMatchesWithLocals(eff.condition, locals, area, program, out);
      collectEffectMatches(eff.thenEffects, locals, area, program, out);
      if (eff.elseEffects !== undefined) collectEffectMatches(eff.elseEffects, locals, area, program, out);
    } else if (eff.kind === 'for_each') {
      const loopLocals = new Map(locals);
      const entT =
        eff.entityRef.area !== undefined
          ? program.areas.get(eff.entityRef.area.name)?.types.get(eff.entityRef.name.name)?.semType
          : lookupType(area, eff.entityRef.name.name)?.semType;
      if (entT !== undefined) loopLocals.set(eff.item.name, entT);
      if (eff.where !== undefined) collectMatchesWithLocals(eff.where, loopLocals, area, program, out);
      collectEffectMatches(eff.effects, loopLocals, area, program, out);
    } else if (eff.kind === 'for_each_in') {
      collectMatchesWithLocals(eff.iter, locals, area, program, out);
      const loopLocals = new Map(locals);
      const it = inferSimpleScrutineeType(eff.iter, locals, area, program);
      const iu = it !== null ? unwrapType(it) : null;
      if (iu?.kind === 'set' || iu?.kind === 'list') loopLocals.set(eff.item.name, iu.elem);
      collectEffectMatches(eff.effects, loopLocals, area, program, out);
    } else if (eff.kind === 'ghost_block') {
      collectEffectMatches(eff.effects, locals, area, program, out);
    }
  }
}

function checkGridWildcardAbsorption(
  decl: GridDecl,
  areaName: string,
  headArea: AreaEnv,
  headProgram: ProgramEnv,
  addedVariantsByEnumKey: ReadonlyMap<string, readonly string[]>,
  wildcardAbsorptions: WildcardAbsorption[],
  diffDiags: Diagnostic[],
): void {
  const gEntry = lookupCallable(headArea, headProgram, {
    segments: [{ name: decl.name.name, span: decl.name.span }],
    span: decl.name.span,
  }).entry;
  if (gEntry?.kind !== 'grid') return;

  for (let col = 0; col < gEntry.params.length; col++) {
    const pt = unwrapType(gEntry.params[col]!.type);
    if (pt.kind !== 'enum' && pt.kind !== 'lattice') continue;
    const added = addedVariantsByEnumKey.get(`${pt.area}::${pt.name}`);
    if (added === undefined) continue;

    const otherTuples = enumerateOtherParamTuples(gEntry.params, col, headArea, headProgram, 256, 4096);
    const absorbed = added.filter(v => {
      const cv = makeVariantCanonValue(pt, v);
      if (otherTuples === null) {
        return decl.rows.some(
          r =>
            r.patterns[col] !== undefined &&
            isCatchAllPatternNode(r.patterns[col]!) &&
            matchPattern(r.patterns[col]!, cv, headArea, headProgram) !== null,
        );
      }
      for (const other of otherTuples) {
        const { fullArgs, env } = buildArgsAndEnv(gEntry.params.length, col, cv, other, decl.params);
        if (evalSkipMatches(decl.skips, env, headArea, headProgram)) continue;
        const firstMatch = decl.rows.find(r => r.patterns.every((p, j) => matchPattern(p, fullArgs[j]!, headArea, headProgram) !== null));
        if (firstMatch?.patterns[col] !== undefined && isCatchAllPatternNode(firstMatch.patterns[col]!)) {
          return true;
        }
      }
      return false;
    });

    if (absorbed.length > 0) {
      wildcardAbsorptions.push({ area: areaName, grid: decl.name.name, enum_name: pt.name, new_variants: absorbed });
      diffDiags.push(
        makeDiagnostic(
          'W307',
          fileForSpan(headArea, decl.span),
          decl.span,
          `Wildcard pattern "_" in grid "${decl.name.name}" absorbed newly added enum variant(s) ${absorbed.join(', ')} of "${pt.name}".`,
          { severity: 'warning', area: areaName },
        ),
      );
    }
  }
}

function checkRuleWildcardAbsorption(
  decl: RuleDecl,
  areaName: string,
  headArea: AreaEnv,
  headProgram: ProgramEnv,
  addedVariantsByEnumKey: ReadonlyMap<string, readonly string[]>,
  wildcardAbsorptions: WildcardAbsorption[],
  diffDiags: Diagnostic[],
): void {
  const rEntry = lookupCallable(headArea, headProgram, {
    segments: [{ name: decl.name.name, span: decl.name.span }],
    span: decl.name.span,
  }).entry;
  if (rEntry?.kind !== 'rule') return;
  const locals = new Map<string, SemType>();
  for (const p of rEntry.params) locals.set(p.name, p.type);

  // 1) Check MatchExprs anywhere in the rule
  const matches: MatchWithLocals[] = [];
  if (decl.body.kind === 'expr') {
    collectMatchesWithLocals(decl.body.expr, locals, headArea, headProgram, matches);
  } else {
    for (const w of decl.body.whens) {
      collectMatchesWithLocals(w.condition, locals, headArea, headProgram, matches);
      if (w.outcome.kind === 'expr') collectMatchesWithLocals(w.outcome.expr, locals, headArea, headProgram, matches);
    }
    if (decl.body.otherwise?.kind === 'expr') {
      collectMatchesWithLocals(decl.body.otherwise.expr, locals, headArea, headProgram, matches);
    }
  }
  checkMatchesInDecl(decl.name.name, matches, areaName, headArea, headProgram, addedVariantsByEnumKey, wildcardAbsorptions, diffDiags);

  // 2) Check rule `otherwise` absorption for added variants on finite params
  if (decl.body.kind === 'cases' && decl.body.otherwise !== undefined) {
    const body = decl.body;
    const otherwiseSpan = decl.body.otherwise.span;
    for (let col = 0; col < rEntry.params.length; col++) {
      const pt = unwrapType(rEntry.params[col]!.type);
      if (pt.kind !== 'enum' && pt.kind !== 'lattice') continue;
      const added = addedVariantsByEnumKey.get(`${pt.area}::${pt.name}`);
      if (added === undefined) continue;
      const otherTuples = enumerateOtherParamTuples(rEntry.params, col, headArea, headProgram, 64, 1024);
      if (otherTuples === null) continue;

      const absorbed = added.filter(v => {
        const cv = makeVariantCanonValue(pt, v);
        for (const other of otherTuples) {
          const { env } = buildArgsAndEnv(rEntry.params.length, col, cv, other, decl.params);
          if (evalSkipMatches(body.skips, env, headArea, headProgram)) continue;
          const matchedWhen = body.whens.some(w => {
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
        wildcardAbsorptions.push({ area: areaName, grid: decl.name.name, enum_name: pt.name, new_variants: absorbed });
        diffDiags.push(
          makeDiagnostic(
            'W307',
            fileForSpan(headArea, otherwiseSpan),
            otherwiseSpan,
            `"otherwise" fallback in rule "${decl.name.name}" absorbed newly added enum variant(s) ${absorbed.join(', ')} of "${pt.name}".`,
            { severity: 'warning', area: areaName },
          ),
        );
      }
    }
  }
}

function checkActionWildcardAbsorption(
  decl: ActionDecl,
  areaName: string,
  headArea: AreaEnv,
  headProgram: ProgramEnv,
  addedVariantsByEnumKey: ReadonlyMap<string, readonly string[]>,
  wildcardAbsorptions: WildcardAbsorption[],
  diffDiags: Diagnostic[],
): void {
  const aEntry = lookupCallable(headArea, headProgram, {
    segments: [{ name: decl.name.name, span: decl.name.span }],
    span: decl.name.span,
  }).entry;
  const locals = new Map<string, SemType>();
  if (aEntry?.kind === 'action') {
    for (const p of aEntry.params) locals.set(p.name, p.type);
  }
  const matches: MatchWithLocals[] = [];
  for (const r of decl.requires) collectMatchesWithLocals(r, locals, headArea, headProgram, matches);
  collectPreEffectMatches(decl.preEffects, locals, headArea, headProgram, matches);
  collectEffectMatches(decl.effects, locals, headArea, headProgram, matches);
  if (decl.returnExpr !== undefined) collectMatchesWithLocals(decl.returnExpr, locals, headArea, headProgram, matches);
  checkMatchesInDecl(decl.name.name, matches, areaName, headArea, headProgram, addedVariantsByEnumKey, wildcardAbsorptions, diffDiags);
}

function checkQueryWildcardAbsorption(
  decl: QueryDecl,
  areaName: string,
  headArea: AreaEnv,
  headProgram: ProgramEnv,
  addedVariantsByEnumKey: ReadonlyMap<string, readonly string[]>,
  wildcardAbsorptions: WildcardAbsorption[],
  diffDiags: Diagnostic[],
): void {
  const qEntry = lookupCallable(headArea, headProgram, {
    segments: [{ name: decl.name.name, span: decl.name.span }],
    span: decl.name.span,
  }).entry;
  const locals = new Map<string, SemType>();
  if (qEntry?.kind === 'query') {
    for (const p of qEntry.params) locals.set(p.name, p.type);
  }
  const matches: MatchWithLocals[] = [];
  for (const r of decl.requires) collectMatchesWithLocals(r, locals, headArea, headProgram, matches);
  collectPreEffectMatches(decl.preEffects, locals, headArea, headProgram, matches);
  if (decl.returnExpr !== undefined) collectMatchesWithLocals(decl.returnExpr, locals, headArea, headProgram, matches);
  checkMatchesInDecl(decl.name.name, matches, areaName, headArea, headProgram, addedVariantsByEnumKey, wildcardAbsorptions, diffDiags);
}

function checkLawWildcardAbsorption(
  decl: LawDecl,
  areaName: string,
  headArea: AreaEnv,
  headProgram: ProgramEnv,
  addedVariantsByEnumKey: ReadonlyMap<string, readonly string[]>,
  wildcardAbsorptions: WildcardAbsorption[],
  diffDiags: Diagnostic[],
): void {
  const locals = new Map<string, SemType>();
  for (const q of decl.quantifiers) {
    if (q.kind === 'vars' && q.domain.kind === 'type') {
      const t = resolveTypeExpr(headArea, headProgram, q.domain.type, []);
      for (const n of q.names) locals.set(n.name, t);
    } else if (q.kind === 'step' && q.action !== undefined) {
      const aEntry = lookupCallable(headArea, headProgram, {
        segments: [{ name: q.action.name, span: q.action.span }],
        span: q.action.span,
      }).entry;
      if (aEntry?.kind === 'action') {
        if (q.stepParams !== undefined) {
          for (let i = 0; i < q.stepParams.length; i++) {
            const sp = q.stepParams[i]!;
            const pt = sp.type !== undefined ? resolveTypeExpr(headArea, headProgram, sp.type, []) : aEntry.params[i]?.type;
            if (pt !== undefined) locals.set(sp.name.name, pt);
          }
        }
        if (q.resultVar !== undefined) {
          const resT: SemType =
            aEntry.errorType.kind !== 'never' ? { kind: 'result', ok: aEntry.returnType, err: aEntry.errorType } : aEntry.returnType;
          locals.set(q.resultVar.name, resT);
        }
      }
    }
  }
  const matches: MatchWithLocals[] = [];
  if (decl.where !== undefined) collectMatchesWithLocals(decl.where, locals, headArea, headProgram, matches);
  collectMatchesWithLocals(decl.body, locals, headArea, headProgram, matches);
  checkMatchesInDecl(decl.name.name, matches, areaName, headArea, headProgram, addedVariantsByEnumKey, wildcardAbsorptions, diffDiags);
}

function checkInvariantWildcardAbsorption(
  decl: InvariantDecl,
  areaName: string,
  headArea: AreaEnv,
  headProgram: ProgramEnv,
  addedVariantsByEnumKey: ReadonlyMap<string, readonly string[]>,
  wildcardAbsorptions: WildcardAbsorption[],
  diffDiags: Diagnostic[],
): void {
  const matches: MatchWithLocals[] = [];
  collectMatchesWithLocals(decl.expr, new Map(), headArea, headProgram, matches);
  checkMatchesInDecl(decl.name.name, matches, areaName, headArea, headProgram, addedVariantsByEnumKey, wildcardAbsorptions, diffDiags);
}

/**
 * Checks W307 wildcard absorption in `headArea` for newly added enum/lattice/union variants.
 */
export function checkAreaWildcardAbsorptions(
  areaName: string,
  headArea: AreaEnv,
  headProgram: ProgramEnv,
  addedVariantsByEnumKey: ReadonlyMap<string, readonly string[]>,
  wildcardAbsorptions: WildcardAbsorption[],
  diffDiags: Diagnostic[],
): void {
  for (const decl of headArea.spec.decls) {
    if (decl.kind === 'GridDecl') {
      checkGridWildcardAbsorption(decl, areaName, headArea, headProgram, addedVariantsByEnumKey, wildcardAbsorptions, diffDiags);
    } else if (decl.kind === 'RuleDecl') {
      checkRuleWildcardAbsorption(decl, areaName, headArea, headProgram, addedVariantsByEnumKey, wildcardAbsorptions, diffDiags);
    } else if (decl.kind === 'ActionDecl') {
      checkActionWildcardAbsorption(decl, areaName, headArea, headProgram, addedVariantsByEnumKey, wildcardAbsorptions, diffDiags);
    } else if (decl.kind === 'QueryDecl') {
      checkQueryWildcardAbsorption(decl, areaName, headArea, headProgram, addedVariantsByEnumKey, wildcardAbsorptions, diffDiags);
    } else if (decl.kind === 'LawDecl') {
      checkLawWildcardAbsorption(decl, areaName, headArea, headProgram, addedVariantsByEnumKey, wildcardAbsorptions, diffDiags);
    } else if (decl.kind === 'InvariantDecl') {
      checkInvariantWildcardAbsorption(decl, areaName, headArea, headProgram, addedVariantsByEnumKey, wildcardAbsorptions, diffDiags);
    }
  }
}
