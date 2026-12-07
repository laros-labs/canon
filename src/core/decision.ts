import type { Diagnostic } from './diagnostics.ts';
import type { ProgramEnv } from './env.ts';
import { MAX_PRODUCT_DOMAIN, type CollectedMatch } from './decision/common.ts';
import { checkGridDecision } from './decision/grid.ts';
import { checkMatchDecision } from './decision/match.ts';
import { checkRuleDecision } from './decision/rule.ts';

export { MAX_PRODUCT_DOMAIN, type CollectedMatch };

/**
 * Runs Phase 3 static decision checks (exhaustiveness, disjointness, dead clauses)
 * across all grids, case rules, and collected match expressions in `program`.
 */
export function checkDecisions(
  program: ProgramEnv,
  existingDiags: readonly Diagnostic[],
  matches: readonly CollectedMatch[],
): readonly Diagnostic[] {
  const diags: Diagnostic[] = [];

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
