import type { Diagnostic } from './diagnostics.ts';
import type { ProgramEnv } from './env.ts';
import { MAX_PRODUCT_DOMAIN, type CollectedMatch } from './decision/common.ts';
import { checkGridDecision } from './decision/grid.ts';
import { checkMatchDecision } from './decision/match.ts';
import { checkRuleDecision } from './decision/rule.ts';
import { getOrLowerArea } from './ir/lower.ts';
import { escalateDecisionCheck, escalateDecisionCheckAsync } from './verification/portfolio.ts';
import type { VerificationBackendRegistry } from './verification/registry.ts';
import type { CheckDecisionQuestion, SolverVerdict, VerificationBudget } from './verification/types.ts';

export { MAX_PRODUCT_DOMAIN, type CollectedMatch };

export interface CheckDecisionsOptions {
  readonly verificationBackends?: VerificationBackendRegistry;
  readonly solverBackendId?: string;
  readonly verificationBudget?: VerificationBudget;
  readonly decisionVerdicts?: Map<string, SolverVerdict>;
}

interface IndexedDecisionQuestion {
  readonly key: string;
  readonly question: CheckDecisionQuestion;
}

function collectDecisionQuestions(
  program: ProgramEnv,
  existingDiags: readonly Diagnostic[],
  matches: readonly CollectedMatch[],
  budget: VerificationBudget | undefined,
): IndexedDecisionQuestion[] {
  const out: IndexedDecisionQuestion[] = [];
  for (const area of program.areaOrder) {
    const irArea = getOrLowerArea(area, program);
    for (const decl of area.spec.decls) {
      if (decl.kind === 'GridDecl') {
        const irRule = irArea.rulesByName.get(decl.name.name);
        out.push({
          key: `${area.areaName}::grid::${decl.name.name}`,
          question: {
            capability: 'check_decision',
            area,
            irArea,
            program,
            target: { kind: 'grid', decl, ...(irRule !== undefined ? { irRule } : {}) },
            existingDiagnostics: existingDiags,
            ...(budget !== undefined ? { budget } : {}),
          },
        });
      } else if (decl.kind === 'RuleDecl' && decl.body.kind === 'cases') {
        const irRule = irArea.rulesByName.get(decl.name.name);
        out.push({
          key: `${area.areaName}::rule::${decl.name.name}`,
          question: {
            capability: 'check_decision',
            area,
            irArea,
            program,
            target: { kind: 'rule', decl, ...(irRule !== undefined ? { irRule } : {}) },
            existingDiagnostics: existingDiags,
            ...(budget !== undefined ? { budget } : {}),
          },
        });
      }
    }
  }
  for (const m of matches) {
    const irArea = getOrLowerArea(m.area, program);
    out.push({
      key: `${m.area.areaName}::match::${m.expr.span.start.offset}:${m.expr.span.end.offset}`,
      question: {
        capability: 'check_decision',
        area: m.area,
        irArea,
        program,
        target: { kind: 'match', match: m },
        existingDiagnostics: existingDiags,
        ...(budget !== undefined ? { budget } : {}),
      },
    });
  }
  return out;
}

/**
 * Runs Phase 3 static decision checks (exhaustiveness, disjointness, dead clauses)
 * across all grids, case rules, and collected match expressions in `program`.
 */
export function checkDecisions(
  program: ProgramEnv,
  existingDiags: readonly Diagnostic[],
  matches: readonly CollectedMatch[],
  options?: CheckDecisionsOptions,
): readonly Diagnostic[] {
  const diags: Diagnostic[] = [];
  const registry = options?.verificationBackends;

  if (registry === undefined) {
    for (const area of program.areaOrder) {
      for (const decl of area.spec.decls) {
        if (decl.kind === 'GridDecl') {
          checkGridDecision(decl, area, program, existingDiags, diags);
        } else if (decl.kind === 'RuleDecl' && decl.body.kind === 'cases') {
          checkRuleDecision(decl, area, program, existingDiags, diags);
        }
      }
    }
    for (const m of matches) {
      checkMatchDecision(m, program, existingDiags, diags);
    }
    return diags;
  }

  const escOpts = options?.solverBackendId !== undefined ? { preferredSolverId: options.solverBackendId } : undefined;
  for (const item of collectDecisionQuestions(program, existingDiags, matches, options?.verificationBudget)) {
    const res = escalateDecisionCheck(item.question, registry, escOpts);
    diags.push(...res.diagnostics);
    options?.decisionVerdicts?.set(item.key, res.verdict);
  }
  return diags;
}

/**
 * Asynchronous variant of {@link checkDecisions} enabling async `check_decision` solver
 * backends (such as WASM Z3) to participate in portfolio escalation.
 */
export async function checkDecisionsAsync(
  program: ProgramEnv,
  existingDiags: readonly Diagnostic[],
  matches: readonly CollectedMatch[],
  options: CheckDecisionsOptions & { readonly verificationBackends: VerificationBackendRegistry },
): Promise<readonly Diagnostic[]> {
  const diags: Diagnostic[] = [];
  const escOpts = options.solverBackendId !== undefined ? { preferredSolverId: options.solverBackendId } : undefined;
  for (const item of collectDecisionQuestions(program, existingDiags, matches, options.verificationBudget)) {
    const res = await escalateDecisionCheckAsync(item.question, options.verificationBackends, escOpts);
    diags.push(...res.diagnostics);
    options.decisionVerdicts?.set(item.key, res.verdict);
  }
  return diags;
}
