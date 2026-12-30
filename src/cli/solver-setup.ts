/**
 * CLI verification backend registry and `--solver <native|z3|auto>` setup helper.
 */

import type { Expr } from '../core/ast.ts';
import type { CollectedMatch } from '../core/decision/common.ts';
import {
  checkDecisionsAsync,
  createDefaultVerificationBackendRegistry,
  createZ3VerificationBackend,
  escalateAreaObligationsWithPortfolio,
  extractAreaLawObligations,
  isExternalArea,
  runPureLawPortfolio,
  type CanonConfig,
  type Diagnostic,
  type ObligationOutcome,
  type ProgramEnv,
  type VerificationBackend,
  type VerificationBackendRegistry,
  type VerificationBudget,
  type VerificationSolverMode,
} from '../core/index.ts';
import { getOrLowerArea } from '../core/ir/lower.ts';
import type { IrExpr } from '../core/ir/types.ts';
import { verifyView2SafetyWithSmt } from '../core/smt/view-ni.ts';
import type { SemType } from '../core/types.ts';
import { formatCliUsageError } from './args.ts';
import { detectZ3Executor, type SmtSolverExecutor } from './z3-driver.ts';

export type Z3BackendFactory = (executor: SmtSolverExecutor) => VerificationBackend;

export interface CliVerificationSetup {
  readonly mode: VerificationSolverMode;
  readonly registry: VerificationBackendRegistry;
  readonly solverBackendId?: string;
  readonly budget: VerificationBudget;
  readonly z3Executor: SmtSolverExecutor | null;
  readonly warnings: readonly string[];
}

const DECISION_DIAG_CODES: ReadonlySet<string> = new Set(['E302', 'E303', 'E304', 'E306']);

/** Validates `--solver <native|z3|auto>` CLI flag; returns `null` after logging on invalid input. */
export function parseSolverCliFlag(rawVal: unknown, subcmd: string): VerificationSolverMode | undefined | null {
  if (rawVal === undefined) return undefined;
  if (typeof rawVal !== 'string') {
    console.error(formatCliUsageError(subcmd, '"--solver" requires one of: native, z3, auto'));
    return null;
  }
  const clean = rawVal.trim().toLowerCase();
  if (clean === 'native' || clean === 'z3' || clean === 'auto') return clean;
  console.error(formatCliUsageError(subcmd, `"--solver" must be native, z3, or auto (got "${rawVal}")`));
  return null;
}

/**
 * Creates a `VerificationBackendRegistry` for `canon check` / `canon test`.
 * Always registers `native`; attaches Z3 when `mode` is `'z3'` or `'auto'` and
 * both an executor and `z3BackendFactory` are available.
 */
export async function createCliVerificationSetup(params: {
  readonly config: CanonConfig;
  readonly cliSolver?: VerificationSolverMode;
  readonly z3BackendFactory?: Z3BackendFactory;
  readonly z3Executor?: SmtSolverExecutor | null;
}): Promise<CliVerificationSetup> {
  const mode: VerificationSolverMode = params.cliSolver ?? params.config.verification.solver;
  const registry = createDefaultVerificationBackendRegistry();
  const budget: VerificationBudget = { timeoutMs: params.config.verification.z3_timeout_ms };
  const warnings: string[] = [];

  if (mode === 'native') {
    return { mode, registry, budget, z3Executor: null, warnings };
  }

  const z3Executor =
    params.z3Executor !== undefined ? params.z3Executor : await detectZ3Executor({ z3Bin: params.config.verification.z3_bin });

  if (z3Executor === null) {
    if (mode === 'z3') {
      warnings.push(
        'Requested solver "z3" is unavailable (no z3 binary on PATH / CANON_Z3_BIN and z3-solver WASM is not installed); falling back to native backend.',
      );
    }
    return { mode, registry, budget, z3Executor: null, warnings };
  }

  const factory = params.z3BackendFactory ?? ((exec: SmtSolverExecutor) => createZ3VerificationBackend(exec));
  const backend = factory(z3Executor);
  registry.register(backend);
  return {
    mode,
    registry,
    solverBackendId: backend.id,
    budget,
    z3Executor,
    warnings,
  };
}

/**
 * Emits solver unavailability notices directly to stderr instead of conflating
 * missing Z3 binaries with `W308` solver timeout diagnostics.
 */
export function emitSolverSetupWarnings(setup: CliVerificationSetup, _configFileName: string, _diags: Diagnostic[]): void {
  for (const msg of setup.warnings) {
    console.error(`canon warning: ${msg}`);
  }
}

/** Returns `true` when the active solver backend is async-only (implements `verify` without `verifySync`). */
export function isAsyncOnlySolver(setup: CliVerificationSetup): boolean {
  if (setup.solverBackendId === undefined) return false;
  const backend = setup.registry.get(setup.solverBackendId);
  return backend !== undefined && typeof backend.verifySync !== 'function';
}

function spanKey(startOffset: number, endOffset: number): string {
  return `${startOffset}:${endOffset}`;
}

function indexIrMatchTypes(expr: IrExpr | undefined, out: Map<string, SemType>): void {
  if (expr === undefined) return;
  if (expr.kind === 'match') {
    out.set(spanKey(expr.span.start.offset, expr.span.end.offset), expr.scrutinee.type);
    indexIrMatchTypes(expr.scrutinee, out);
    for (const arm of expr.arms) indexIrMatchTypes(arm.expr, out);
    return;
  }
  switch (expr.kind) {
    case 'paren':
      indexIrMatchTypes(expr.inner, out);
      break;
    case 'labeled':
      indexIrMatchTypes(expr.expr, out);
      break;
    case 'if':
      indexIrMatchTypes(expr.cond, out);
      indexIrMatchTypes(expr.thenExpr, out);
      indexIrMatchTypes(expr.elseExpr, out);
      break;
    case 'let':
      indexIrMatchTypes(expr.value, out);
      indexIrMatchTypes(expr.body, out);
      break;
    case 'binary':
      indexIrMatchTypes(expr.left, out);
      indexIrMatchTypes(expr.right, out);
      break;
    case 'unary':
      indexIrMatchTypes(expr.operand, out);
      break;
    case 'call':
    case 'builtin':
      for (const a of expr.args) indexIrMatchTypes(a, out);
      break;
    case 'field':
    case 'tuple_proj':
    case 'record_update':
      indexIrMatchTypes(expr.target, out);
      if (expr.kind === 'record_update') for (const f of expr.fields) indexIrMatchTypes(f.value, out);
      break;
    case 'record_lit':
      for (const f of expr.fields) indexIrMatchTypes(f.value, out);
      break;
    case 'tuple_lit':
    case 'list_lit':
    case 'set_lit':
      for (const el of expr.elements) indexIrMatchTypes(el, out);
      break;
    default:
      break;
  }
}

function collectAstMatches(expr: Expr | undefined, scrutTypes: ReadonlyMap<string, SemType>, area: CollectedMatch['area'], out: CollectedMatch[]): void {
  if (expr === undefined) return;
  if (expr.kind === 'match') {
    const ty = scrutTypes.get(spanKey(expr.span.start.offset, expr.span.end.offset));
    if (ty !== undefined) out.push({ expr, scrutineeType: ty, area });
    collectAstMatches(expr.scrutinee, scrutTypes, area, out);
    for (const arm of expr.arms) collectAstMatches(arm.expr, scrutTypes, area, out);
    return;
  }
  const rec = expr as unknown as Record<string, unknown>;
  for (const val of Object.values(rec)) {
    if (!val || typeof val !== 'object') continue;
    if (Array.isArray(val)) {
      for (const item of val) {
        if (item && typeof item === 'object' && 'kind' in item && 'span' in item) {
          collectAstMatches(item as Expr, scrutTypes, area, out);
        }
      }
    } else if ('kind' in val && 'span' in val) {
      collectAstMatches(val as Expr, scrutTypes, area, out);
    }
  }
}

function collectProgramMatches(program: ProgramEnv): CollectedMatch[] {
  const out: CollectedMatch[] = [];
  for (const area of program.areaOrder) {
    const irArea = getOrLowerArea(area, program);
    const scrutTypes = new Map<string, SemType>();
    for (const r of irArea.rules) {
      if (r.body.kind === 'expr') indexIrMatchTypes(r.body.expr, scrutTypes);
      else {
        for (const s of r.body.skips) indexIrMatchTypes(s.condition, scrutTypes);
        for (const b of r.body.branches) {
          indexIrMatchTypes(b.condition, scrutTypes);
          if (b.outcome.kind === 'expr') indexIrMatchTypes(b.outcome.expr, scrutTypes);
        }
        if (r.body.otherwise?.kind === 'expr') indexIrMatchTypes(r.body.otherwise.expr, scrutTypes);
      }
    }
    if (scrutTypes.size === 0) continue;
    for (const d of area.spec.decls) {
      if (d.kind === 'RuleDecl' && d.body.kind === 'expr') {
        collectAstMatches(d.body.expr, scrutTypes, area, out);
      }
    }
  }
  return out;
}

/** Runs `checkDecisionsAsync` when the selected solver backend is async-only (no `verifySync`). */
export async function maybeRunAsyncDecisionEscalation(params: {
  readonly setup: CliVerificationSetup;
  readonly program: ProgramEnv;
  readonly existingDiags: readonly Diagnostic[];
  readonly collectedMatches?: readonly CollectedMatch[];
}): Promise<readonly Diagnostic[]> {
  const { setup, program, existingDiags } = params;
  if (!isAsyncOnlySolver(setup) || setup.solverBackendId === undefined) return [];
  const matches = params.collectedMatches ?? collectProgramMatches(program);
  return checkDecisionsAsync(program, existingDiags, matches, {
    verificationBackends: setup.registry,
    solverBackendId: setup.solverBackendId,
    verificationBudget: setup.budget,
  });
}

/** Runs SMT-based 2-safety verification on declared views when a Z3 executor is active. */
export async function runCliView2SafetyChecks(params: {
  readonly setup: CliVerificationSetup;
  readonly program: ProgramEnv;
  readonly existingDiags: readonly Diagnostic[];
}): Promise<readonly Diagnostic[]> {
  const { setup, program, existingDiags } = params;
  if (setup.z3Executor === null) return [];
  const out: Diagnostic[] = [];
  for (const area of program.areaOrder) {
    const irArea = getOrLowerArea(area, program);
    for (const view of irArea.views ?? []) {
      const hasStaticE352 = existingDiags.some(
        d => d.code === 'E352' && d.area === area.areaName && d.span.start.line === view.span.start.line,
      );
      if (hasStaticE352) continue;
      const res = await verifyView2SafetyWithSmt({
        view,
        area,
        program,
        executor: setup.z3Executor,
        timeoutMs: setup.budget.timeoutMs ?? 5000,
        backendId: setup.solverBackendId ?? 'z3',
      });
      out.push(...res.diagnostics);
    }
  }
  return out;
}

/**
 * Resolves static diagnostics with async decision escalation (replacing stale sync
 * `E302`/`E303`/`E304`/`E306` when an async-only solver is active) and runs SMT
 * `view` 2-safety checks whenever a live Z3 executor is present.
 */
export async function resolveCliCheckDiagnostics(params: {
  readonly setup: CliVerificationSetup;
  readonly program: ProgramEnv;
  readonly staticDiags: readonly Diagnostic[];
  readonly collectedMatches?: readonly CollectedMatch[];
  readonly includeView2Safety?: boolean;
}): Promise<readonly Diagnostic[]> {
  const { setup, program, staticDiags } = params;
  let baseDiags = staticDiags;
  if (isAsyncOnlySolver(setup)) {
    const nonDecision = staticDiags.filter(d => !DECISION_DIAG_CODES.has(d.code));
    const asyncDecision = await maybeRunAsyncDecisionEscalation({
      setup,
      program,
      existingDiags: nonDecision,
      ...(params.collectedMatches !== undefined ? { collectedMatches: params.collectedMatches } : {}),
    });
    baseDiags = [...nonDecision, ...asyncDecision];
  }
  if (params.includeView2Safety === true && setup.z3Executor !== null) {
    const viewDiags = await runCliView2SafetyChecks({ setup, program, existingDiags: baseDiags });
    if (viewDiags.length > 0) return [...baseDiags, ...viewDiags];
  }
  return baseDiags;
}

function stripStaleLawW406(diags: Diagnostic[], areaName: string, lawName: string, adapter?: string): void {
  for (let i = diags.length - 1; i >= 0; i--) {
    const d = diags[i]!;
    if (d.code !== 'W406' || d.area !== areaName) continue;
    const lawMatches = d.coverage?.law === lawName || d.message.includes(`Law "${lawName}"`) || d.message.includes(`law "${lawName}"`);
    if (!lawMatches) continue;
    const adapterMatches = adapter === undefined ? d.coverage?.adapter === undefined : d.coverage?.adapter === adapter;
    if (adapterMatches) diags.splice(i, 1);
  }
}

function hasLawFailureDiag(diags: readonly Diagnostic[], areaName: string, lawName: string): boolean {
  return diags.some(
    d =>
      d.code === 'E506' &&
      d.area === areaName &&
      (d.message.includes(`"${lawName}"`) || d.message.includes(`law ${lawName}`)),
  );
}

/**
 * Runs portfolio escalation across active areas when a non-native solver backend is registered:
 * 1) Obligation escalation (`solve_guard`, `reach_trace`) with stale `W406` cleanup (RC-07), and
 * 2) Pure-law `prove_pure` escalation independently of `--coverage-report` and `outcomes.length` (RC-01).
 */
export async function runCliObligationPortfolio(params: {
  readonly setup: CliVerificationSetup;
  readonly program: ProgramEnv;
  readonly activeAreas: ReadonlySet<string>;
  readonly outcomes: ObligationOutcome[];
  readonly diags: Diagnostic[];
}): Promise<void> {
  const { setup, program, activeAreas, outcomes, diags } = params;
  if (setup.solverBackendId === undefined) return;
  const byArea = new Map<string, ObligationOutcome[]>();
  for (const out of outcomes) {
    const list = byArea.get(out.area);
    if (list !== undefined) list.push(out);
    else byArea.set(out.area, [out]);
  }
  const updated: ObligationOutcome[] = [];
  const hasPureSolver =
    setup.registry.findSolverFor('prove_pure', {
      preferredId: setup.solverBackendId,
      excludeNative: true,
    }) !== undefined;

  for (const areaName of activeAreas) {
    const areaEnv = program.areas.get(areaName);
    if (areaEnv === undefined || isExternalArea(areaEnv)) continue;

    const nativeList = byArea.get(areaName);
    if (nativeList !== undefined && nativeList.length > 0) {
      const obs = extractAreaLawObligations(areaEnv, program);
      const res = await escalateAreaObligationsWithPortfolio(obs, nativeList, areaEnv, program, {
        registry: setup.registry,
        preferredSolverId: setup.solverBackendId,
        budget: setup.budget,
      });
      updated.push(...res.outcomes);
      diags.push(...res.diagnostics);
      for (const out of res.outcomes) {
        if (out.status === 'covered' || out.status === 'failed') {
          stripStaleLawW406(diags, out.area, out.law, out.adapter);
        }
      }
    }

    if (hasPureSolver) {
      const irArea = getOrLowerArea(areaEnv, program);
      for (const law of irArea.laws) {
        if (law.mode !== 'pure' || law.quantifiers.some(q => q.kind === 'step')) continue;
        if (hasLawFailureDiag(diags, areaEnv.areaName, law.name)) continue;
        const pureRes = await runPureLawPortfolio({
          law,
          area: areaEnv,
          program,
          registry: setup.registry,
          preferredSolverId: setup.solverBackendId,
          budget: setup.budget,
        });
        for (const d of pureRes.diagnostics) diags.push(d);
        if (pureRes.verdict.kind === 'witness' && pureRes.diagnostics.some(d => d.code === 'E506')) {
          stripStaleLawW406(diags, areaEnv.areaName, law.name);
          const failDiag = pureRes.diagnostics.find(d => d.code === 'E506')!;
          for (let i = 0; i < outcomes.length; i++) {
            const cur = outcomes[i]!;
            if (cur.area === areaEnv.areaName && cur.law === law.name && cur.context === 'model_only') {
              const { message: _m, conjuncts: _c, replayHint: _r, missingCapability: _mc, ...clean } = cur;
              outcomes[i] = {
                ...clean,
                status: 'failed',
                backendId: pureRes.verdict.backendId,
                solverVerdict: pureRes.verdict,
                counterexample: pureRes.verdict.witness,
                message: failDiag.message,
              };
            }
          }
        }
      }
    }
  }
  if (updated.length > 0) {
    const replaced = new Map(updated.map(o => [o.obligationId, o]));
    for (let i = 0; i < outcomes.length; i++) {
      const hit = replaced.get(outcomes[i]!.obligationId);
      if (hit !== undefined) outcomes[i] = hit;
    }
  }
}
