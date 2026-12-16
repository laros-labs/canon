import type { Expr, GridDecl, RuleDecl } from '../ast.ts';
import { makeDiagnostic, type Diagnostic } from '../diagnostics.ts';
import { fileForSpan, lookupCallable, type AreaEnv, type ProgramEnv } from '../env.ts';
import { evalPureExpr, matchPattern } from '../evaluator.ts';
import { unwrapType, type SemType } from '../types.ts';
import type { WildcardAbsorption } from './types.ts';
import {
  buildArgsAndEnv,
  collectMatchExprsInExpr,
  computeAddedEnumVariants,
  enumerateOtherParamTuples,
  evalSkipMatches,
  firstMatchingArm,
  inferSimpleScrutineeType,
  isCatchAllPattern,
  makeVariantCanonValue,
} from './wildcard-helpers.ts';

export { computeAddedEnumVariants };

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
    const absorbed = added.filter((v) => {
      const cv = makeVariantCanonValue(pt, v);
      if (otherTuples === null) {
        return decl.rows.some(
          (r) =>
            r.patterns[col]?.kind === 'wildcard' &&
            matchPattern(r.patterns[col]!, cv, headArea, headProgram) !== null,
        );
      }
      for (const other of otherTuples) {
        const { fullArgs, env } = buildArgsAndEnv(gEntry.params.length, col, cv, other, decl.params);
        if (evalSkipMatches(decl.skips, env, headArea, headProgram)) continue;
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
      const arm = firstMatchingArm(m.arms, makeVariantCanonValue(pt, v), headArea, headProgram);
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
          fileForSpan(headArea, m.span),
          m.span,
          `Wildcard pattern in match inside "${decl.name.name}" absorbed newly added enum variant(s) ${absorbed.join(', ')} of "${pt.name}".`,
          { severity: 'warning', area: areaName },
        ),
      );
    }
  }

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

      const absorbed = added.filter((v) => {
        const cv = makeVariantCanonValue(pt, v);
        for (const other of otherTuples) {
          const { env } = buildArgsAndEnv(rEntry.params.length, col, cv, other, decl.params);
          if (evalSkipMatches(body.skips, env, headArea, headProgram)) continue;
          const matchedWhen = body.whens.some((w) => {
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

/**
 * Checks W307 wildcard absorption in `headArea` for newly added enum/lattice variants.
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
      checkGridWildcardAbsorption(
        decl,
        areaName,
        headArea,
        headProgram,
        addedVariantsByEnumKey,
        wildcardAbsorptions,
        diffDiags,
      );
    } else if (decl.kind === 'RuleDecl') {
      checkRuleWildcardAbsorption(
        decl,
        areaName,
        headArea,
        headProgram,
        addedVariantsByEnumKey,
        wildcardAbsorptions,
        diffDiags,
      );
    }
  }
}
