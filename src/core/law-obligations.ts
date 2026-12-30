/**
 * Pure law obligation extraction and coverage report formatting.
 *
 * Separates `model_only` obligations from `adapter_observed` obligations and
 * explicitly tracks all five statuses without conflating `budget_exhausted`
 * with coverage or impossibility.
 *
 * Zero Node/Bun/TypeScript imports.
 */

import { evidenceContextsDisjoint, obligationCountsAsCovered, obligationStatusFromRun } from './canon_core.rules.canon.ts';
import type { EvidenceContext as SpecEvidenceContext, ObligationStatus as SpecObligationStatus } from './canon_core.types.canon.ts';
import type { Diagnostic } from './diagnostics.ts';
import type { AreaEnv, ProgramEnv } from './env.ts';
import { getOrLowerArea } from './ir/lower.ts';
import type { IrLaw } from './ir/types.ts';
import { analyzeLawAntecedent, type LawAntecedentPlan, type LawConjunctCoverageDetail, type LawConjunctSpec } from './law-coverage.ts';
import { computeLawGuardFingerprint } from './runtime/coverage-witness.ts';
import { escalateLawObligation, type ObligationEscalationOptions } from './verification/portfolio.ts';
import type { SolverVerdict } from './verification/types.ts';

export type ObligationStatus = 'covered' | 'failed' | 'budget_exhausted' | 'unsupported' | 'missing_adapter_capability';

export type EvidenceContext = 'model_only' | 'adapter_observed';

export type StateOrigin = 'constructed' | 'reached';

export function toSpecEvidenceContext(context: EvidenceContext): SpecEvidenceContext {
  return context === 'model_only' ? 'ctx_model_only' : 'ctx_adapter_observed';
}

export function areEvidenceContextsDisjoint(a: EvidenceContext, b: EvidenceContext): boolean {
  return evidenceContextsDisjoint(toSpecEvidenceContext(a), toSpecEvidenceContext(b));
}

export function fromSpecObligationStatus(status: SpecObligationStatus): ObligationStatus {
  return status.slice(3) as ObligationStatus;
}

export function toSpecObligationStatus(status: ObligationStatus): SpecObligationStatus {
  return `ob_${status}` as SpecObligationStatus;
}

export function classifyObligationStatus(params: {
  readonly supported: boolean;
  readonly hasAdapterCap: boolean;
  readonly runFailed: boolean;
  readonly guardHit: boolean;
  readonly consequenceOk: boolean;
  readonly strippedStillHits: boolean;
}): ObligationStatus {
  return fromSpecObligationStatus(
    obligationStatusFromRun(
      params.supported,
      params.hasAdapterCap,
      params.runFailed,
      params.guardHit,
      params.consequenceOk,
      params.strippedStillHits,
    ),
  );
}

export interface LawObligation {
  readonly id: string;
  readonly area: string;
  readonly law: string;
  readonly mode: IrLaw['mode'];
  readonly context: EvidenceContext;
  readonly adapter?: string;
  readonly guardFingerprint: string;
  readonly conjuncts: readonly LawConjunctSpec[];
  readonly plan: LawAntecedentPlan;
}

export interface ObligationOutcome {
  readonly obligationId: string;
  readonly area: string;
  readonly law: string;
  readonly mode: IrLaw['mode'];
  readonly context: EvidenceContext;
  readonly adapter?: string;
  readonly status: ObligationStatus;
  readonly guardFingerprint: string;
  readonly stateOrigin?: StateOrigin;
  readonly witnessPath?: string;
  readonly seed?: number;
  readonly bounds?: { readonly runs: number; readonly maxSteps: number };
  readonly guardHits: number;
  readonly attempts: number;
  readonly message?: string;
  readonly replayHint?: string;
  readonly missingCapability?: string;
  readonly counterexample?: unknown;
  readonly conjuncts?: readonly LawConjunctCoverageDetail[];
  readonly backendId?: string;
  readonly solverVerdict?: SolverVerdict;
}

export interface CoverageReportSummary {
  readonly total: number;
  readonly covered: number;
  readonly failed: number;
  readonly budgetExhausted: number;
  readonly unsupported: number;
  readonly missingAdapterCapability: number;
  readonly modelOnlyCovered: number;
  readonly adapterObservedCovered: number;
}

export interface CoverageReport {
  readonly version: 1;
  readonly summary: CoverageReportSummary;
  readonly obligations: readonly ObligationOutcome[];
  readonly note: string;
}

export const BUDGET_EXHAUSTED_NOTE =
  'Note: budget_exhausted means no qualifying minimal witness was found within the configured search bounds; it never establishes impossibility or unreachability unless accompanied by an explicit unbounded solverVerdict proof.';

function makeObligationId(area: string, law: string, context: EvidenceContext, adapter?: string): string {
  return `${area}::${law}::${context}::${adapter ?? 'model'}`;
}

function collectBoundAdapters(area: AreaEnv): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const clause of area.header.clauses) {
    if (clause.kind === 'binds_adapter' && !seen.has(clause.name.name)) {
      seen.add(clause.name.name);
      out.push(clause.name.name);
    }
  }
  return out;
}

/**
 * Extracts deterministic law coverage obligations for an area, keeping
 * `model_only` and per-adapter `adapter_observed` obligations strictly separate
 * and respecting `law.adapters` scoping.
 */
export function extractAreaLawObligations(
  area: AreaEnv,
  program: ProgramEnv,
  opts?: { readonly adapters?: readonly string[]; readonly sourceText?: string; readonly includeModel?: boolean },
): LawObligation[] {
  const irArea = getOrLowerArea(area, program);
  const includeModel = opts?.includeModel ?? true;
  const rawAdapters = opts?.adapters ?? collectBoundAdapters(area);
  const adapters = [...new Set(rawAdapters)];
  const out: LawObligation[] = [];

  for (const irLaw of irArea.laws) {
    const plan = analyzeLawAntecedent(irLaw, area.areaName, opts?.sourceText);
    if (plan === null) continue;
    const guardFingerprint = computeLawGuardFingerprint(irLaw, irArea, program);

    if (includeModel && irLaw.adapters.length === 0) {
      out.push({
        id: makeObligationId(area.areaName, irLaw.name, 'model_only'),
        area: area.areaName,
        law: irLaw.name,
        mode: irLaw.mode,
        context: 'model_only',
        guardFingerprint,
        conjuncts: plan.conjuncts,
        plan,
      });
    }

    if (irLaw.mode === 'pure' && irLaw.adapters.length === 0) continue;
    for (const adapter of adapters) {
      if (irLaw.adapters.length > 0 && !irLaw.adapters.includes(adapter)) continue;
      out.push({
        id: makeObligationId(area.areaName, irLaw.name, 'adapter_observed', adapter),
        area: area.areaName,
        law: irLaw.name,
        mode: irLaw.mode,
        context: 'adapter_observed',
        adapter,
        guardFingerprint,
        conjuncts: plan.conjuncts,
        plan,
      });
    }
  }

  return out;
}

/** Aggregates individual obligation outcomes into a versioned `CoverageReport`. */
export function buildCoverageReport(outcomes: readonly ObligationOutcome[]): CoverageReport {
  let covered = 0;
  let failed = 0;
  let budgetExhausted = 0;
  let unsupported = 0;
  let missingAdapterCapability = 0;
  let modelOnlyCovered = 0;
  let adapterObservedCovered = 0;

  for (const o of outcomes) {
    switch (o.status) {
      case 'covered':
        if (obligationCountsAsCovered(o.guardHits > 0, true, false)) {
          covered += 1;
          if (!areEvidenceContextsDisjoint(o.context, 'model_only')) modelOnlyCovered += 1;
          else adapterObservedCovered += 1;
        } else {
          budgetExhausted += 1;
        }
        break;
      case 'failed':
        failed += 1;
        break;
      case 'budget_exhausted':
        budgetExhausted += 1;
        break;
      case 'unsupported':
        unsupported += 1;
        break;
      case 'missing_adapter_capability':
        missingAdapterCapability += 1;
        break;
    }
  }

  return {
    version: 1,
    summary: {
      total: outcomes.length,
      covered,
      failed,
      budgetExhausted,
      unsupported,
      missingAdapterCapability,
      modelOnlyCovered,
      adapterObservedCovered,
    },
    obligations: outcomes,
    note: BUDGET_EXHAUSTED_NOTE,
  };
}

/** Renders a concise human-readable summary of a `CoverageReport`. */
export function formatCoverageReportHuman(report: CoverageReport): string {
  const s = report.summary;
  const lines: string[] = [
    `Law coverage: ${s.covered}/${s.total} covered (model_only: ${s.modelOnlyCovered}, adapter_observed: ${s.adapterObservedCovered})`,
    `  failed: ${s.failed}, budget_exhausted: ${s.budgetExhausted}, unsupported: ${s.unsupported}, missing_adapter_capability: ${s.missingAdapterCapability}`,
  ];
  for (const o of report.obligations) {
    const scope = o.adapter !== undefined ? `${o.context}:${o.adapter}` : o.context;
    const origin = o.stateOrigin !== undefined ? ` [${o.stateOrigin}]` : '';
    const hits = `${o.guardHits}/${o.attempts}`;
    let line = `  - [${o.status}] ${o.area}::${o.law} (${o.mode}, ${scope})${origin} hits=${hits}`;
    if (o.missingCapability !== undefined) line += ` missing=${o.missingCapability}`;
    if (o.witnessPath !== undefined) line += ` witness=${o.witnessPath}`;
    if (o.message !== undefined && o.message.length > 0) line += ` — ${o.message}`;
    lines.push(line);
  }
  lines.push(report.note);
  return lines.join('\n');
}

/** Serializes a coverage payload to stable JSON, encoding BigInts as `{ $int: "..." }`. */
export function serializeCoverageJson(value: unknown, space = 2): string {
  return `${JSON.stringify(value, (_k, v: unknown) => (typeof v === 'bigint' ? { $int: v.toString() } : v), space)}\n`;
}

/** Renders a stable JSON serialization of a `CoverageReport`. */
export function formatCoverageReportJson(report: CoverageReport): string {
  return serializeCoverageJson(report, 2);
}

export interface PortfolioObligationPassResult {
  readonly outcomes: readonly ObligationOutcome[];
  readonly report: CoverageReport;
  readonly diagnostics: readonly Diagnostic[];
  readonly escalatedIds: readonly string[];
}

/**
 * Pure portfolio escalation pass over native obligation outcomes.
 *
 * Keeps `covered`, `failed`, and `missing_adapter_capability` outcomes untouched while
 * escalating remaining `budget_exhausted` / `unsupported` obligations to a registered
 * solver backend and replaying any witness through Canon's runtime + optional `SpecAdapter`.
 */
export async function escalateAreaObligationsWithPortfolio(
  obligations: readonly LawObligation[],
  nativeOutcomes: readonly ObligationOutcome[],
  area: AreaEnv,
  program: ProgramEnv,
  options: ObligationEscalationOptions,
): Promise<PortfolioObligationPassResult> {
  const byId = new Map<string, LawObligation>();
  for (const ob of obligations) byId.set(ob.id, ob);

  const outcomes: ObligationOutcome[] = [];
  const diagnostics: Diagnostic[] = [];
  const escalatedIds: string[] = [];

  for (const nativeOut of nativeOutcomes) {
    const ob = byId.get(nativeOut.obligationId);
    if (ob === undefined) {
      outcomes.push(nativeOut);
      continue;
    }
    const res = await escalateLawObligation(ob, nativeOut, area, program, options);
    outcomes.push(res.outcome);
    diagnostics.push(...res.diagnostics);
    if (res.escalated) escalatedIds.push(ob.id);
  }

  return {
    outcomes,
    report: buildCoverageReport(outcomes),
    diagnostics,
    escalatedIds,
  };
}
