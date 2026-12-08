import type { Decl, SpecFile } from './ast.ts';
import { checkActionDecl, checkEffectDeclWithBody } from './checker/actions.ts';
import { checkAreaAlloySubset } from './checker/alloy-subset.ts';
import { checkCheckDecl, checkQueryDecl } from './checker/callables-v06.ts';
import {
  checkAssumeDecl,
  checkInvariantDecl,
  checkRuleDecl,
  checkStateDecl,
  checkTypeAliasWhere,
} from './checker/decls.ts';
import { checkExampleDecl } from './checker/examples.ts';
import { checkGridDecl } from './checker/grids.ts';
import { checkLawDecl } from './checker/laws.ts';
import type { OnMatchExpr } from './checker/shared.ts';
import { checkSweepDecl } from './checker/sweeps.ts';
import { checkDecisions, type CollectedMatch } from './decision.ts';
import type { Diagnostic } from './diagnostics.ts';
import {
  addDiag,
  type AreaEnv,
  type CheckedFileInput,
  type CheckOptions,
  type ProgramEnv,
} from './env.ts';
import { resolveProgram } from './resolver.ts';
import { checkDeadActions, createRuntimeInitialState, verifyAreaExamples } from './runtime.ts';

export type CheckResult = {
  readonly program: ProgramEnv;
  readonly diagnostics: readonly Diagnostic[];
  readonly draftHoles?: readonly Diagnostic[];
};

export function checkProgram(
  files: readonly (SpecFile | CheckedFileInput)[],
  options?: CheckOptions,
): CheckResult {
  const { program, diagnostics: resolveDiags } = resolveProgram(files, options);
  const diags = [...resolveDiags];
  const collectedMatches: CollectedMatch[] = [];
  const seenMatchOffsets = new Set<string>();

  for (const area of program.areaOrder) {
    const onMatchExpr: OnMatchExpr = (expr, scrutineeType) => {
      const key = `${area.file}:${expr.span.start.offset}:${expr.span.end.offset}`;
      if (seenMatchOffsets.has(key)) return;
      seenMatchOffsets.add(key);
      collectedMatches.push({ expr, scrutineeType, area });
    };
    for (const decl of area.spec.decls) {
      checkDecl(decl, area, program, diags, onMatchExpr);
    }
  }

  const decisionDiags = checkDecisions(program, diags, collectedMatches);
  diags.push(...decisionDiags);

  const areaHasBlockingErrors = (area: AreaEnv): boolean =>
    diags.some(
      (d) =>
        d.severity === 'error' &&
        (d.area === area.areaName || d.file === area.file) &&
        !(options?.draft === true && d.code === 'E305'),
    );

  for (const area of program.areaOrder) {
    if (areaHasBlockingErrors(area)) continue;
    checkAreaAlloySubset(area, program, diags);
    if (area.stateFields.size === 0 && !area.spec.decls.some(
      (decl) => decl.kind === 'ActionDecl' || decl.kind === 'QueryDecl' || decl.kind === 'ExampleDecl',
    )) continue;

    const initial = createRuntimeInitialState(area, program);
    if ('error' in initial) {
      if (!(options?.draft && initial.error.unresolvedHole)) {
        addDiag(diags, initial.error.code, area.file, initial.error.span, initial.error.message, {
          area: area.areaName,
        });
      }
      continue;
    }
    const seedInfo = verifyAreaExamples(area, program, diags, initial.state, {
      draft: options?.draft === true,
    });
    checkDeadActions(area, program, diags, initial.state, seedInfo);
  }

  const draftHoles = options?.draft === true ? diags.filter((d) => d.code === 'E305') : undefined;
  const finalDiags =
    options?.draft === true ? diags.filter((d) => d.code !== 'E305') : diags;

  return { program, diagnostics: finalDiags, ...(draftHoles !== undefined ? { draftHoles } : {}) };
}

export function checkFile(
  file: SpecFile | CheckedFileInput,
  options?: CheckOptions,
): CheckResult {
  return checkProgram([file], options);
}

function checkDecl(
  decl: Decl,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  onMatchExpr: OnMatchExpr,
): void {
  switch (decl.kind) {
    case 'TypeDecl':
      checkTypeAliasWhere(decl, area, program, diags, onMatchExpr);
      break;
    case 'StateDecl':
      checkStateDecl(decl, area, program, diags, onMatchExpr);
      break;
    case 'RuleDecl':
      checkRuleDecl(decl, area, program, diags, onMatchExpr);
      break;
    case 'GridDecl':
      checkGridDecl(decl, area, program, diags, onMatchExpr);
      break;
    case 'CheckDecl':
      checkCheckDecl(decl, area, program, diags, onMatchExpr);
      break;
    case 'EffectDecl':
      checkEffectDeclWithBody(decl, area, program, diags, onMatchExpr);
      break;
    case 'QueryDecl':
      checkQueryDecl(decl, area, program, diags, onMatchExpr);
      break;
    case 'ActionDecl':
      checkActionDecl(decl, area, program, diags, onMatchExpr);
      break;
    case 'AssumeDecl':
      checkAssumeDecl(decl, area, program, diags, onMatchExpr);
      break;
    case 'InvariantDecl':
      checkInvariantDecl(decl, area, program, diags, onMatchExpr);
      break;
    case 'LawDecl':
      checkLawDecl(decl, area, program, diags, onMatchExpr);
      break;
    case 'SweepDecl':
      checkSweepDecl(decl, area, program, diags, onMatchExpr);
      break;
    case 'ExampleDecl':
      checkExampleDecl(decl, area, program, diags, onMatchExpr);
      break;
    default:
      break;
  }
}
