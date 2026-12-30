import type { Decl, SpecFile } from './ast.ts';
import { areaObligationsForOrigin } from './canon_core.rules.canon.ts';
import { checkActionDecl, checkEffectDeclWithBody } from './checker/actions.ts';
import { checkCheckDecl, checkQueryDecl } from './checker/callables-v06.ts';
import { checkAreaConsts } from './checker/const-eval.ts';
import { checkAreaExterns } from './checker/extern-check.ts';
import { checkAreaPorts } from './checker/port-check.ts';
import { checkAreaViews } from './checker/views-check.ts';
import { checkAreaWorkflows } from './checker/workflow-check.ts';
import {
  checkAssumeDecl,
  checkInvariantDecl,
  checkRecordWhere,
  checkRuleDecl,
  checkStateDecl,
  checkEntityDefaults,
  checkTypeAliasWhere,
  checkUnionVariantDefaults,
} from './checker/decls.ts';
import { checkAreaGhostTaint } from './checker/ghost-taint.ts';
import { checkAreaStorePlan } from './checker/store-plan.ts';
import { validateAreaCodecOptsKeys } from './config-codec.ts';
import { checkAreaUntaggedUnions } from './checker/untagged-disjoint.ts';
import { checkExampleDecl } from './checker/examples.ts';
import { checkGridDecl } from './checker/grids.ts';
import { checkLawDecl } from './checker/laws.ts';
import type { OnMatchExpr } from './checker/shared.ts';
import { checkSweepDecl } from './checker/sweeps.ts';
import { checkDecisions, type CollectedMatch } from './decision.ts';
import type { Diagnostic } from './diagnostics.ts';
import { addDiag, fileForSpan, resolveTypeExpr, type AreaEnv, type CheckedFileInput, type CheckOptions, type ProgramEnv } from './env.ts';
import { buildGlueOwnershipIndex, checkGlueOwnershipDiagnostics } from './glue/ownership-index.ts';
import { checkProseDecl } from './prose/index.ts';
import { resolveProgram } from './resolver.ts';
import { checkDeadActions, createRuntimeInitialState, verifyAreaExamples } from './runtime.ts';
import type { SolverVerdict } from './verification/types.ts';

export interface AreaCheckTiming {
  readonly area: string;
  readonly totalMs: number;
  readonly examplesMs: number;
  readonly deadActionsMs: number;
}

export interface CheckTimings {
  readonly resolveMs: number;
  readonly declsMs: number;
  readonly decisionsMs: number;
  readonly runtimeMs: number;
  readonly areas: readonly AreaCheckTiming[];
}

export type CheckResult = {
  readonly program: ProgramEnv;
  readonly diagnostics: readonly Diagnostic[];
  readonly draftHoles?: readonly Diagnostic[];
  readonly timings?: CheckTimings;
  readonly decisionVerdicts?: ReadonlyMap<string, SolverVerdict>;
  readonly collectedMatches?: readonly CollectedMatch[];
};

export function areaNeedsRuntimeCheck(area: AreaEnv): boolean {
  return (
    area.stateFields.size > 0 ||
    area.spec.decls.some(
      decl =>
        decl.kind === 'ActionDecl' ||
        decl.kind === 'QueryDecl' ||
        decl.kind === 'ExampleDecl' ||
        (decl.kind === 'EntityDecl' && decl.fields.some(f => f.defaultValue !== undefined)),
    )
  );
}

export function checkProgram(files: readonly (SpecFile | CheckedFileInput)[], options?: CheckOptions): CheckResult {
  const collectTimings = options?.collectTimings === true;
  const tResolveStart = collectTimings ? Date.now() : 0;
  const { program, diagnostics: resolveDiags } = resolveProgram(files, options);
  const resolveMs = collectTimings ? Date.now() - tResolveStart : 0;
  const diags = options?.skipStaticChecks === true ? [] : [...resolveDiags];
  const collectedMatches: CollectedMatch[] = [];
  const seenMatchOffsets = new Set<string>();

  const areaHasBlockingErrors = (area: AreaEnv): boolean =>
    (options?.skipStaticChecks === true ? [...resolveDiags, ...diags] : diags).some(
      d =>
        d.severity === 'error' && (d.area === area.areaName || area.fileSet.has(d.file)) && !(options?.draft === true && d.code === 'E305'),
    );

  const tDeclsStart = collectTimings ? Date.now() : 0;
  if (options?.skipStaticChecks !== true) {
    // Pass 1: evaluate all consts and views across every area BEFORE any checkDecl can trigger lowerProgram().
    for (const area of program.areaOrder) {
      checkAreaConsts(area, program, diags);
    }
    for (const area of program.areaOrder) {
      checkAreaViews(area, program, (te, ds) => resolveTypeExpr(area, program, te, ds), diags);
    }
    for (const area of program.areaOrder) {
      checkAreaExterns(area, program, diags);
    }
    for (const area of program.areaOrder) {
      checkAreaPorts(area, program, diags);
    }
    for (const area of program.areaOrder) {
      checkAreaWorkflows(area, program, diags);
    }
    // Pass 2: check all other declarations across every area.
    for (const area of program.areaOrder) {
      const onMatchExpr: OnMatchExpr = (expr, scrutineeType) => {
        const key = `${fileForSpan(area, expr.span)}:${expr.span.start.offset}:${expr.span.end.offset}`;
        if (seenMatchOffsets.has(key)) return;
        seenMatchOffsets.add(key);
        collectedMatches.push({ expr, scrutineeType, area });
      };
      for (const decl of area.spec.decls) {
        checkDecl(decl, area, program, diags, onMatchExpr);
      }
    }
  }
  const declsMs = collectTimings ? Date.now() - tDeclsStart : 0;

  const tDecisionsStart = collectTimings ? Date.now() : 0;
  const decisionVerdicts = options?.verificationBackends !== undefined ? new Map<string, SolverVerdict>() : undefined;
  if (options?.skipStaticChecks !== true) {
    const glueCfg =
      options?.codeAreas !== undefined ? ({ code_areas: options.codeAreas } as Parameters<typeof buildGlueOwnershipIndex>[1]) : undefined;
    const glueOpts = options?.resolveRealPath !== undefined ? { resolveRealPath: options.resolveRealPath } : undefined;
    const glueIndex = buildGlueOwnershipIndex(program, glueCfg, glueOpts);
    if (glueIndex.entries.some(e => e.isGlue) || Object.keys(options?.codeAreas ?? {}).length > 0) {
      diags.push(...checkGlueOwnershipDiagnostics(glueIndex));
    }
    const decisionDiags = checkDecisions(
      program,
      diags,
      collectedMatches,
      options?.verificationBackends !== undefined
        ? {
            verificationBackends: options.verificationBackends,
            ...(options.solverBackendId !== undefined ? { solverBackendId: options.solverBackendId } : {}),
            ...(options.verificationBudget !== undefined ? { verificationBudget: options.verificationBudget } : {}),
            ...(decisionVerdicts !== undefined ? { decisionVerdicts } : {}),
          }
        : undefined,
    );
    diags.push(...decisionDiags);
    for (const area of program.areaOrder) {
      validateAreaCodecOptsKeys(area, diags);
      checkAreaGhostTaint(area, program, diags);
      checkAreaStorePlan(area, program, diags);
      if (areaHasBlockingErrors(area)) continue;
      checkAreaUntaggedUnions(area, program, diags, options?.manifestCodec, options?.targetId);
    }
  }
  const decisionsMs = collectTimings ? Date.now() - tDecisionsStart : 0;

  const areaTimings: AreaCheckTiming[] = [];
  const tRuntimeStart = collectTimings ? Date.now() : 0;
  if (options?.skipRuntimeChecks !== true) {
    for (const area of program.areaOrder) {
      if (options?.onlyAreas !== undefined && !options.onlyAreas.has(area.areaName)) continue;
      if (!areaObligationsForOrigin(area.origin).run_tests_and_examples) continue;
      if (areaHasBlockingErrors(area)) continue;
      if (!areaNeedsRuntimeCheck(area)) continue;

      const tAreaStart = collectTimings ? Date.now() : 0;
      const initial = createRuntimeInitialState(area, program);
      if ('error' in initial) {
        if (!(options?.draft && initial.error.unresolvedHole)) {
          addDiag(diags, initial.error.code, fileForSpan(area, initial.error.span), initial.error.span, initial.error.message, {
            area: area.areaName,
          });
        }
        continue;
      }
      const tExStart = collectTimings ? Date.now() : 0;
      const seedInfo = verifyAreaExamples(area, program, diags, initial.state, { draft: options?.draft === true });
      const examplesMs = collectTimings ? Date.now() - tExStart : 0;
      const tDeadStart = collectTimings ? Date.now() : 0;
      checkDeadActions(area, program, diags, initial.state, seedInfo);
      const deadActionsMs = collectTimings ? Date.now() - tDeadStart : 0;
      if (collectTimings) {
        areaTimings.push({
          area: area.areaName,
          totalMs: Date.now() - tAreaStart,
          examplesMs,
          deadActionsMs,
        });
      }
    }
  }
  const runtimeMs = collectTimings ? Date.now() - tRuntimeStart : 0;

  const draftHoles = options?.draft === true ? diags.filter(d => d.code === 'E305') : undefined;
  const finalDiags = options?.draft === true ? diags.filter(d => d.code !== 'E305') : diags;

  return {
    program,
    diagnostics: finalDiags,
    ...(draftHoles !== undefined ? { draftHoles } : {}),
    ...(collectTimings ? { timings: { resolveMs, declsMs, decisionsMs, runtimeMs, areas: areaTimings } } : {}),
    ...(decisionVerdicts !== undefined ? { decisionVerdicts } : {}),
    collectedMatches,
  };
}

export function checkFile(file: SpecFile | CheckedFileInput, options?: CheckOptions): CheckResult {
  return checkProgram([file], options);
}

function checkDecl(decl: Decl, area: AreaEnv, program: ProgramEnv, diags: Diagnostic[], onMatchExpr: OnMatchExpr): void {
  switch (decl.kind) {
    case 'RecordDecl':
      checkRecordWhere(decl, area, program, diags, onMatchExpr);
      break;
    case 'TypeDecl':
      checkTypeAliasWhere(decl, area, program, diags, onMatchExpr);
      checkUnionVariantDefaults(decl, area, program, diags, onMatchExpr);
      break;
    case 'EntityDecl':
      checkEntityDefaults(decl, area, program, diags, onMatchExpr);
      break;
    case 'ConstDecl':
    case 'MixinDecl':
    case 'ViewDecl':
    case 'ExternFnDecl':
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
    case 'SectionDecl':
      break;
    case 'ProseDecl':
      checkProseDecl(decl, area, program, diags);
      break;
    default:
      break;
  }
}
