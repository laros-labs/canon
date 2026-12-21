import { makeDiagnostic, type Diagnostic, type Span } from './diagnostics.ts';
import { unwrapTopImplies } from './ir/temporal.ts';
import type { IrExpr, IrLaw } from './ir/types.ts';

export type ConjunctStatus = 'satisfied' | 'always_false' | 'short_circuited' | 'no_bindings';
export type ConjunctOutcomeCode = 'conj_satisfied' | 'conj_eval_false' | 'conj_short_circuited' | 'conj_no_bindings';

export interface LawConjunctSpec {
  readonly index: number;
  readonly source: 'where' | 'implies';
  readonly expr: IrExpr;
  readonly span: Span;
  readonly text: string;
}

export interface LawAntecedentPlan {
  readonly lawName: string;
  readonly areaName: string;
  readonly mode: IrLaw['mode'];
  readonly adapters: readonly string[];
  readonly span: Span;
  readonly whereExpr?: IrExpr;
  readonly antecedentExpr?: IrExpr;
  readonly consequentExpr: IrExpr;
  readonly conjuncts: readonly LawConjunctSpec[];
}

export interface LawCoverageObservation {
  attempts: number;
  fullHits: number;
  evals: number[];
  hits: number[];
}

export interface LawConjunctCoverageDetail {
  readonly text: string;
  readonly span: Span;
  readonly hits: number;
  readonly evals: number;
  readonly status: ConjunctStatus;
}

export interface LawVacuityCoverage {
  readonly law: string;
  readonly area: string;
  readonly mode: IrLaw['mode'];
  readonly adapter?: string;
  readonly runs: number;
  readonly attempts: number;
  readonly fullHits: number;
  readonly conjuncts: readonly LawConjunctCoverageDetail[];
}

/** Flattens top-level `and` conjuncts in strict left-to-right order without altering semantics. */
export function flattenAndConjuncts(expr: IrExpr): readonly IrExpr[] {
  let cur = expr;
  while (cur.kind === 'paren' || cur.kind === 'labeled') {
    cur = cur.kind === 'paren' ? cur.inner : cur.expr;
  }
  if (cur.kind === 'binary' && cur.op === 'and') {
    return [...flattenAndConjuncts(cur.left), ...flattenAndConjuncts(cur.right)];
  }
  return [cur];
}

function formatIrFallback(expr: IrExpr): string {
  switch (expr.kind) {
    case 'paren':
      return formatIrFallback(expr.inner);
    case 'labeled':
      return formatIrFallback(expr.expr);
    case 'local':
      return expr.name;
    case 'self':
      return 'self';
    case 'state_field':
      return `state.${expr.field}`;
    case 'field':
      return `${formatIrFallback(expr.target)}.${expr.field}`;
    case 'bool':
      return expr.value ? 'true' : 'false';
    case 'int':
      return expr.raw;
    case 'string':
      return JSON.stringify(expr.value);
    case 'none':
      return 'none';
    case 'ctor_ref':
      return expr.memberOrVariant;
    case 'unary':
      return `${expr.op === 'not' ? 'not ' : '-'}${formatIrFallback(expr.operand)}`;
    case 'binary':
      return `${formatIrFallback(expr.left)} ${expr.op} ${formatIrFallback(expr.right)}`;
    case 'call':
      return `${expr.target.name}(${expr.args.map(formatIrFallback).join(', ')})`;
    case 'builtin':
      return `${expr.name}(${expr.args.map(formatIrFallback).join(', ')})`;
    default:
      return expr.kind;
  }
}

function extractConjunctText(expr: IrExpr, sourceText: string | undefined): string {
  if (sourceText !== undefined) {
    const start = expr.span.start.offset;
    const end = expr.span.end.offset;
    if (start >= 0 && end > start && end <= sourceText.length) {
      const sliced = sourceText.slice(start, end).replace(/\s+/g, ' ').trim();
      if (sliced.length > 0) return sliced;
    }
  }
  return formatIrFallback(expr);
}

/** Extracts a reusable static antecedent + conjunct plan for a conditional law (`where` and/or `implies`). */
export function analyzeLawAntecedent(law: IrLaw, areaName: string, sourceText?: string): LawAntecedentPlan | null {
  const topImp = unwrapTopImplies(law.body);
  if (law.where === undefined && topImp === null) return null;
  const rawParts: { readonly source: 'where' | 'implies'; readonly expr: IrExpr }[] = [];
  if (law.where !== undefined) {
    for (const c of flattenAndConjuncts(law.where)) rawParts.push({ source: 'where', expr: c });
  }
  if (topImp !== null) {
    for (const c of flattenAndConjuncts(topImp.antecedent)) rawParts.push({ source: 'implies', expr: c });
  }
  const conjuncts: LawConjunctSpec[] = rawParts.map((p, index) => ({
    index,
    source: p.source,
    expr: p.expr,
    span: p.expr.span,
    text: extractConjunctText(p.expr, sourceText),
  }));
  return {
    lawName: law.name,
    areaName,
    mode: law.mode,
    adapters: law.adapters,
    span: law.span,
    ...(law.where !== undefined ? { whereExpr: law.where } : {}),
    ...(topImp !== null ? { antecedentExpr: topImp.antecedent } : {}),
    consequentExpr: topImp !== null ? topImp.consequent : law.body,
    conjuncts,
  };
}

export function classifyConjunctOutcome(attempts: number, evals: number, hits: number): ConjunctOutcomeCode {
  if (attempts <= 0) return 'conj_no_bindings';
  if (evals <= 0) return 'conj_short_circuited';
  if (hits <= 0) return 'conj_eval_false';
  return 'conj_satisfied';
}

function outcomeToStatus(code: ConjunctOutcomeCode): ConjunctStatus {
  switch (code) {
    case 'conj_no_bindings':
      return 'no_bindings';
    case 'conj_short_circuited':
      return 'short_circuited';
    case 'conj_eval_false':
      return 'always_false';
    case 'conj_satisfied':
      return 'satisfied';
  }
}

export function createEmptyObservation(conjunctCount: number): LawCoverageObservation {
  return {
    attempts: 0,
    fullHits: 0,
    evals: Array.from({ length: conjunctCount }, () => 0),
    hits: Array.from({ length: conjunctCount }, () => 0),
  };
}

function truncCell(s: string, max = 44): string {
  return s.length > max ? `${s.slice(0, max - 3)}...` : s;
}

/** Formats actionable short-circuit `W406` diagnostics + structured `LawVacuityCoverage` payload. */
export function formatVacuousLawW406(
  plan: LawAntecedentPlan,
  obs: LawCoverageObservation | undefined,
  opts: { readonly runs: number; readonly adapterName?: string },
): { readonly message: string; readonly coverage: LawVacuityCoverage } {
  const attempts = obs?.attempts ?? 0;
  const fullHits = obs?.fullHits ?? 0;
  const details: LawConjunctCoverageDetail[] = plan.conjuncts.map((c, idx) => {
    const ev = obs?.evals[idx] ?? 0;
    const h = obs?.hits[idx] ?? 0;
    const status = outcomeToStatus(classifyConjunctOutcome(attempts, ev, h));
    return { text: c.text, span: c.span, hits: h, evals: ev, status };
  });

  const whereScope =
    opts.adapterName !== undefined ? ` on adapter "${opts.adapterName}" across ${opts.runs} run(s)` : ` across ${opts.runs} run(s)`;
  const head =
    attempts === 0
      ? `Conditional law "${plan.lawName}" (${plan.mode}) had 0 eligible bindings${whereScope} (vacuous check).`
      : `Conditional law "${plan.lawName}" (${plan.mode}) had 0 antecedent hits${whereScope} (vacuous check).`;

  const lines: string[] = [head];
  if (details.length > 0) {
    const labels = details.map(d => truncCell(d.text));
    const width = Math.max('Antecedent'.length, 'Full antecedent'.length, ...labels.map(l => l.length)) + 2;
    lines.push('');
    lines.push(`  ${'Antecedent'.padEnd(width)}Hits / Evals`);
    for (let i = 0; i < details.length; i++) {
      const d = details[i]!;
      const ratio = `${d.hits} / ${d.evals}`;
      const note =
        d.status === 'no_bindings'
          ? '  no eligible bindings'
          : d.status === 'short_circuited'
            ? '  short-circuited'
            : d.status === 'always_false'
              ? '  always false'
              : '';
      lines.push(`  ${labels[i]!.padEnd(width)}${ratio.padEnd(11)}${note}`.trimEnd());
    }
    lines.push('');
    lines.push(`  ${'Full antecedent'.padEnd(width)}${fullHits} / ${attempts}`);
  }

  return {
    message: lines.join('\n'),
    coverage: {
      law: plan.lawName,
      area: plan.areaName,
      mode: plan.mode,
      ...(opts.adapterName !== undefined ? { adapter: opts.adapterName } : {}),
      runs: opts.runs,
      attempts,
      fullHits,
      conjuncts: details,
    },
  };
}

/** Builds a structured `W406` diagnostic from a lowered `IrLaw`, source text, and coverage observation. */
export function buildVacuousLawW406DiagFromLaw(params: {
  readonly irLaw: IrLaw;
  readonly areaName: string;
  readonly specFile: string;
  readonly sourceText: string | undefined;
  readonly runs: number;
  readonly obs?: LawCoverageObservation;
  readonly adapterName?: string;
}): Diagnostic | null {
  const { irLaw, areaName, specFile, sourceText, runs, obs, adapterName } = params;
  const plan = analyzeLawAntecedent(irLaw, areaName, sourceText);
  if (plan === null) return null;
  const formatted = formatVacuousLawW406(plan, obs, { runs, ...(adapterName !== undefined ? { adapterName } : {}) });
  return makeDiagnostic('W406', specFile, irLaw.span, formatted.message, {
    area: areaName,
    severity: 'warning',
    coverage: formatted.coverage,
  });
}
