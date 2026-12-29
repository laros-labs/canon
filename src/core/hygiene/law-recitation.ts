/**
 * Pillar 1 (`W528`): Law Recitation & CKV Subformula Vacuity analyzer.
 *
 * Pure Core pass consuming `classifyLawRecitation`, `effectiveSpecHygieneMode`,
 * and `egraph-canon` beta-inlining + canonicalization.
 */

import { areaObligationsForOrigin } from '../canon_core.rules.canon.ts';
import { classifyLawRecitation } from '../canon_guardrails.rules.canon.ts';
import type { CanonConfig } from '../config.ts';
import { effectiveSpecHygieneMode } from '../config-hygiene.ts';
import { makeDiagnostic, type Diagnostic } from '../diagnostics.ts';
import { fileForSpan, type ProgramEnv } from '../env.ts';
import { isSpecHygieneAllowlisted } from '../hygiene-canon.ts';
import { attachSpecHygieneRatchetKey } from '../hygiene-ratchet.ts';
import { checkContractVacuityHygiene } from './contract-vacuity.ts';
import {
  canonicalExprKey,
  canonicalizeIrExpr,
  flattenConjunctNodes,
  inlineLocalPureCalls,
  normKey,
  ruleBodyToExpr,
  type CanonNormNode,
} from '../ir/egraph-canon.ts';
import { substIrExpr } from '../ir/egraph-inline.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import type { IrAction, IrArea, IrExpr, IrLaw } from '../ir/types.ts';
import {
  analyzePureFold,
  isPureRecitation,
  resolveRootLocalCallee,
  unwrapLawExpr as unwrapExpr,
  type PureFoldAnalysis,
} from './law-recitation-fold.ts';
import { findSingleLocalViewRecitation } from './law-recitation-view.ts';

const PARITY_SNAKE_RE =
  /(?:^|_)(?:matches|parity|impl)(?:$|_)|^live_|_live$|_bound_to(?:$|_)|(?:^|_)(?:matches|parity|vs)_(?:ts|py|rust)$|(?:^|_)(?:ts|py|rust)_(?:parity|impl|oracle)(?:$|_)/i;
const PARITY_CAMEL_RE =
  /(?<=[a-z0-9])(?:Matches|Parity|Impl)(?:$|_|(?=[A-Z]))|^Live(?=[A-Z])|(?<=[a-z0-9])Live$|(?<=[a-z0-9])BoundTo(?:$|_|(?=[A-Z]))|(?:^|(?<=[a-z0-9]))(?:Matches|Parity|Vs)(?:Ts|Py|Rust)$|(?:^|(?<=[a-z0-9]))(?:Ts|Py|Rust)(?:Parity|Impl|Oracle)(?:$|_|(?=[A-Z]))/;

function isParityClaimName(name: string): boolean {
  return PARITY_SNAKE_RE.test(name) || PARITY_CAMEL_RE.test(name);
}

function hasAnyBindsFnCall(expr: IrExpr, irArea: IrArea, visited: Set<string> = new Set()): boolean {
  switch (expr.kind) {
    case 'paren':
      return hasAnyBindsFnCall(expr.inner, irArea, visited);
    case 'labeled':
      return hasAnyBindsFnCall(expr.expr, irArea, visited);
    case 'field':
    case 'tuple_proj':
      return hasAnyBindsFnCall(expr.target, irArea, visited);
    case 'unary':
      return hasAnyBindsFnCall(expr.operand, irArea, visited);
    case 'binary':
      return hasAnyBindsFnCall(expr.left, irArea, visited) || hasAnyBindsFnCall(expr.right, irArea, visited);
    case 'if':
      return (
        hasAnyBindsFnCall(expr.cond, irArea, visited) ||
        hasAnyBindsFnCall(expr.thenExpr, irArea, visited) ||
        hasAnyBindsFnCall(expr.elseExpr, irArea, visited)
      );
    case 'let':
      return hasAnyBindsFnCall(expr.value, irArea, visited) || hasAnyBindsFnCall(expr.body, irArea, visited);
    case 'builtin':
      return expr.args.some(a => hasAnyBindsFnCall(a, irArea, visited));
    case 'list_lit':
    case 'set_lit':
    case 'tuple_lit':
      return expr.elements.some(e => hasAnyBindsFnCall(e, irArea, visited));
    case 'record_lit':
      return expr.fields.some(f => hasAnyBindsFnCall(f.value, irArea, visited));
    case 'record_update':
      return hasAnyBindsFnCall(expr.target, irArea, visited) || expr.fields.some(f => hasAnyBindsFnCall(f.value, irArea, visited));
    case 'quantified':
      return hasAnyBindsFnCall(expr.iter, irArea, visited) || hasAnyBindsFnCall(expr.body, irArea, visited);
    case 'match':
      return hasAnyBindsFnCall(expr.scrutinee, irArea, visited) || expr.arms.some(a => hasAnyBindsFnCall(a.expr, irArea, visited));
    case 'call': {
      if (expr.target.kind === 'binds_fn') return true;
      if (expr.args.some(a => hasAnyBindsFnCall(a, irArea, visited))) return true;
      if ((expr.target.kind === 'rule' || expr.target.kind === 'grid') && expr.target.area === irArea.areaName) {
        const key = `${expr.target.area}::${expr.target.name}`;
        if (!visited.has(key)) {
          visited.add(key);
          const callee = irArea.rulesByName.get(expr.target.name);
          const body = callee !== undefined ? ruleBodyToExpr(callee) : null;
          if (body !== null && hasAnyBindsFnCall(body, irArea, visited)) return true;
        }
      }
      return false;
    }
    default:
      return false;
  }
}

function containsUnchangedAll(expr: IrExpr): boolean {
  switch (expr.kind) {
    case 'unchanged_all':
      return true;
    case 'paren':
      return containsUnchangedAll(expr.inner);
    case 'labeled':
      return containsUnchangedAll(expr.expr);
    case 'unary':
      return containsUnchangedAll(expr.operand);
    case 'binary':
      return containsUnchangedAll(expr.left) || containsUnchangedAll(expr.right);
    case 'if':
      return containsUnchangedAll(expr.cond) || containsUnchangedAll(expr.thenExpr) || containsUnchangedAll(expr.elseExpr);
    case 'let':
      return containsUnchangedAll(expr.value) || containsUnchangedAll(expr.body);
    case 'match':
      return containsUnchangedAll(expr.scrutinee) || expr.arms.some(a => containsUnchangedAll(a.expr));
    case 'quantified':
      return containsUnchangedAll(expr.body);
    default:
      return false;
  }
}

function extractErrPayload(expr: IrExpr): { matched: true; errExpr?: IrExpr } | { matched: false } {
  const u = unwrapExpr(expr);
  if (u.kind === 'builtin' && u.name === 'err') {
    return { matched: true, ...(u.args[0] !== undefined ? { errExpr: u.args[0] } : {}) };
  }
  if (u.kind === 'call' && u.target.kind === 'builtin' && u.target.name === 'err') {
    return { matched: true, ...(u.args[0] !== undefined ? { errExpr: u.args[0] } : {}) };
  }
  return { matched: false };
}

function isErrCheckExpr(expr: IrExpr, resVar: string): { isErr: boolean; errExpr?: IrExpr } {
  const u = unwrapExpr(expr);
  if (
    ((u.kind === 'builtin' && u.name === 'is_err') || (u.kind === 'call' && u.target.kind === 'builtin' && u.target.name === 'is_err')) &&
    u.args.length === 1
  ) {
    const arg = unwrapExpr(u.args[0]!);
    if (arg.kind === 'local' && arg.name === resVar) return { isErr: true };
  }
  if (u.kind === 'binary' && u.op === '==') {
    const l = unwrapExpr(u.left);
    const r = unwrapExpr(u.right);
    if (l.kind === 'local' && l.name === resVar) {
      const ep = extractErrPayload(r);
      if (ep.matched) return { isErr: true, ...(ep.errExpr !== undefined ? { errExpr: ep.errExpr } : {}) };
    }
    if (r.kind === 'local' && r.name === resVar) {
      const ep = extractErrPayload(l);
      if (ep.matched) return { isErr: true, ...(ep.errExpr !== undefined ? { errExpr: ep.errExpr } : {}) };
    }
  }
  return { isErr: false };
}

function rawConjuncts(expr: IrExpr): readonly IrExpr[] {
  const u = unwrapExpr(expr);
  if (u.kind === 'binary' && u.op === 'and') return [...rawConjuncts(u.left), ...rawConjuncts(u.right)];
  return [u];
}

function splitImplication(law: IrLaw): { ant: readonly IrExpr[]; cons: IrExpr } | null {
  const b = unwrapExpr(law.body);
  if (b.kind === 'binary' && b.op === 'implies') {
    const ant = [...(law.where !== undefined ? rawConjuncts(law.where) : []), ...rawConjuncts(b.left)];
    return { ant, cons: unwrapExpr(b.right) };
  }
  if (law.where !== undefined) {
    return { ant: rawConjuncts(law.where), cons: b };
  }
  return null;
}

function hasErrOrQueryUnchanged(law: IrLaw, irArea: IrArea): boolean {
  if (!containsUnchangedAll(law.body)) return false;
  for (const q of law.quantifiers) {
    if (q.kind !== 'step') continue;
    if (q.targets?.some(t => t.kind === 'query')) return true;
    if (q.actionName !== undefined && irArea.queriesByName.has(q.actionName)) return true;
  }
  const stepQ = law.quantifiers.find(q => q.kind === 'step' && q.resultVar !== undefined);
  const resVar = stepQ?.kind === 'step' ? stepQ.resultVar : undefined;
  if (resVar === undefined) return false;
  const imp = splitImplication(law);
  const all = imp !== null ? [...imp.ant, ...rawConjuncts(imp.cons)] : rawConjuncts(law.body);
  return all.some(c => isErrCheckExpr(c, resVar).isErr);
}

function stripStateAt(expr: IrExpr, stateVar: string | undefined): IrExpr {
  const rec = (e: IrExpr) => stripStateAt(e, stateVar);
  switch (expr.kind) {
    case 'paren':
      return { ...expr, inner: rec(expr.inner) };
    case 'labeled':
      return { ...expr, expr: rec(expr.expr) };
    case 'builtin':
      if (expr.name === 'at' && expr.args.length === 2) {
        const sArg = unwrapExpr(expr.args[0]!);
        if (sArg.kind === 'local' && (stateVar === undefined || sArg.name === stateVar)) {
          return rec(expr.args[1]!);
        }
      }
      return { ...expr, args: expr.args.map(rec) };
    case 'call':
      if (expr.target.kind === 'builtin' && expr.target.name === 'at' && expr.args.length === 2) {
        const sArg = unwrapExpr(expr.args[0]!);
        if (sArg.kind === 'local' && (stateVar === undefined || sArg.name === stateVar)) {
          return rec(expr.args[1]!);
        }
      }
      return { ...expr, args: expr.args.map(rec) };
    case 'unary':
      return { ...expr, operand: rec(expr.operand) };
    case 'binary':
      return { ...expr, left: rec(expr.left), right: rec(expr.right) };
    case 'if':
      return { ...expr, cond: rec(expr.cond), thenExpr: rec(expr.thenExpr), elseExpr: rec(expr.elseExpr) };
    case 'field':
      return { ...expr, target: rec(expr.target) };
    case 'tuple_proj':
      return { ...expr, target: rec(expr.target) };
    default:
      return expr;
  }
}

function entailsSingleRefuse(law: IrLaw, irArea: IrArea): boolean {
  if (law.tagTargets.length > 0) return false;
  const stepQs = law.quantifiers.filter(q => q.kind === 'step');
  if (stepQs.length !== 1) return false;
  const stepQ = stepQs[0]!;
  if (stepQ.kind !== 'step' || stepQ.actionName === undefined || stepQ.resultVar === undefined) return false;
  const action: IrAction | undefined = irArea.actions.find(a => a.name === stepQ.actionName);
  if (action === undefined) return false;
  const imp = splitImplication(law);
  if (imp === null) return false;
  const consConjuncts = rawConjuncts(imp.cons);
  let errCheck: { isErr: boolean; errExpr?: IrExpr } = { isErr: false };
  for (const c of consConjuncts) {
    const chk = isErrCheckExpr(c, stepQ.resultVar);
    if (chk.isErr) {
      errCheck = chk;
      break;
    }
  }
  if (!errCheck.isErr) return false;
  const stateQ = law.quantifiers.find(q => q.kind === 'vars' && q.domainKind === 'state' && q.names.length > 0);
  const stateVar = stateQ?.kind === 'vars' ? stateQ.names[0] : undefined;
  const antKeys = new Set(
    imp.ant.flatMap(c => rawConjuncts(stripStateAt(c, stateVar))).map(c => canonicalExprKey(inlineLocalPureCalls(c, irArea))),
  );
  const paramSubst = new Map<string, IrExpr>();
  for (const a of stepQ.args ?? []) {
    paramSubst.set(a.paramName, { kind: 'local', name: a.name, type: a.type, span: stepQ.span });
  }
  const errKey = errCheck.errExpr !== undefined ? canonicalExprKey(errCheck.errExpr) : null;
  for (const pe of action.preEffects) {
    if (pe.kind !== 'refuse') continue;
    if (errKey !== null && canonicalExprKey(pe.errorExpr) !== errKey) continue;
    const refCond = substIrExpr(pe.condition, paramSubst);
    const refConjuncts = rawConjuncts(refCond).map(c => canonicalExprKey(inlineLocalPureCalls(c, irArea)));
    if (refConjuncts.length > 0 && refConjuncts.every(k => antKeys.has(k))) return true;
  }
  return false;
}

function negateKey(n: CanonNormNode): string {
  if (n.kind === 'un' && n.op === 'not') return normKey(n.operand);
  return `un:not(${normKey(n)})`;
}

function hasCkvVacuousConjunct(law: IrLaw, irArea: IrArea): boolean {
  const imp = splitImplication(law);
  if (imp === null || imp.ant.length === 0) return false;
  const antNodes: CanonNormNode[] = [];
  for (const c of imp.ant) {
    const n = canonicalizeIrExpr(inlineLocalPureCalls(c, irArea)).node;
    antNodes.push(...flattenConjunctNodes(n));
  }
  if (antNodes.length === 0) return false;
  const antKeys = new Set(antNodes.map(normKey));
  for (const an of antNodes) {
    if (an.kind === 'leaf' && an.tag === 'bool:false') return true;
    if (antKeys.has(negateKey(an))) return true;
  }
  const consNode = canonicalizeIrExpr(inlineLocalPureCalls(imp.cons, irArea)).node;
  const consKeys = new Set(flattenConjunctNodes(consNode).map(normKey));
  if (consKeys.size === 0) return false;
  return [...consKeys].every(k => antKeys.has(k));
}

/** Returns local workspace areas (with lowered IR) subject to spec-hygiene obligations. */
export function collectLocalHygieneAreas(
  program: ProgramEnv,
): { readonly area: ProgramEnv['areaOrder'][number]; readonly irArea: IrArea }[] {
  const out: { readonly area: ProgramEnv['areaOrder'][number]; readonly irArea: IrArea }[] = [];
  for (const area of program.areaOrder) {
    if (!areaObligationsForOrigin(area.origin).check_hygiene) continue;
    out.push({ area, irArea: getOrLowerArea(area, program) });
  }
  return out;
}

/** Emits a spec-hygiene diagnostic with its canonical ratchet key unless allowlisted. */
export function recordSpecHygieneDiag(
  diags: Diagnostic[],
  config: CanonConfig,
  area: ProgramEnv['areaOrder'][number],
  code: 'W528' | 'W532' | 'W533',
  symbol: string,
  span: IrLaw['span'],
  message: string,
  severity: 'warning' | 'error',
): Diagnostic | null {
  if (isSpecHygieneAllowlisted(config.hygiene.spec_hygiene_allowlist, area.areaName, symbol, code)) return null;
  const d = makeDiagnostic(code, fileForSpan(area, span), span, message, { severity, area: area.areaName });
  attachSpecHygieneRatchetKey(d, `${code}|${area.areaName}::${symbol}`);
  diags.push(d);
  return d;
}

/** Runs Pillar 1 (`W528`) law recitation and CKV subformula vacuity analysis across local workspace areas. */
export function checkLawRecitationHygiene(program: ProgramEnv, config: CanonConfig): readonly Diagnostic[] {
  const mode = effectiveSpecHygieneMode(config.hygiene, 'chk_law_recitation', 'W528');
  if (mode === 'hygiene_off') return [];
  const severity = mode === 'hygiene_error' ? 'error' : 'warning';
  const diags: Diagnostic[] = [];

  for (const { area, irArea } of collectLocalHygieneAreas(program)) {
    const areaHasBindsAdapter = area.header.clauses.some(c => c.kind === 'binds_adapter');

    const pureFoldByLaw = new Map<string, PureFoldAnalysis | null>();
    const pureFoldCountByCallee = new Map<string, number>();
    for (const law of irArea.laws) {
      const hasExtBind =
        law.adapters.length > 0 || hasAnyBindsFnCall(law.body, irArea) || (law.where !== undefined && hasAnyBindsFnCall(law.where, irArea));
      if (hasExtBind) continue;
      const pf = analyzePureFold(law, irArea);
      pureFoldByLaw.set(law.name, pf);
      if (pf?.primaryName !== undefined) {
        const rootName = resolveRootLocalCallee(pf.primaryName, irArea);
        pureFoldCountByCallee.set(rootName, (pureFoldCountByCallee.get(rootName) ?? 0) + 1);
      }
    }

    for (const law of irArea.laws) {
      if (isSpecHygieneAllowlisted(config.hygiene.spec_hygiene_allowlist, area.areaName, law.name, 'W528')) continue;
      const hasExtBind =
        law.adapters.length > 0 || hasAnyBindsFnCall(law.body, irArea) || (law.where !== undefined && hasAnyBindsFnCall(law.where, irArea));
      const claimsParity =
        isParityClaimName(law.name) && (law.mode === 'pure' || !areaHasBindsAdapter) && law.adapters.length === 0 && !hasExtBind;
      const errOrQueryUnchanged = hasErrOrQueryUnchanged(law, irArea);
      let pureRecit = !hasExtBind && isPureRecitation(law, pureFoldByLaw.get(law.name) ?? null, irArea, pureFoldCountByCallee);
      if (!pureRecit && !hasExtBind && law.mode === 'pure' && law.where === undefined) {
        const conjs = rawConjuncts(law.body);
        if (conjs.length >= 2) {
          pureRecit = conjs.every(c => {
            const subLaw: IrLaw = { ...law, where: undefined, body: c };
            return isPureRecitation(subLaw, analyzePureFold(subLaw, irArea), irArea, pureFoldCountByCallee);
          });
        }
      }
      const refuseRecit = !hasExtBind && entailsSingleRefuse(law, irArea);
      const recitedViewName = !hasExtBind && !pureRecit ? findSingleLocalViewRecitation(law, irArea) : null;
      const ckvVac = hasCkvVacuousConjunct(law, irArea);

      const verdict = classifyLawRecitation(
        hasExtBind,
        claimsParity,
        errOrQueryUnchanged,
        pureRecit || recitedViewName !== null,
        refuseRecit,
        ckvVac,
      );
      if (verdict === 'law_hygiene_ok') continue;

      const msg =
        verdict === 'law_err_unchanged_tautology_w528'
          ? `Law "${law.name}" asserts unchanged_all on a query or error path (tautological frame condition).`
          : verdict === 'law_ckv_vacuous_antecedent_w528'
            ? `Law "${law.name}" contains a vacuous or redundant antecedent conjunct (CKV subformula vacuity).`
            : verdict === 'law_fake_parity_w528'
              ? `Law "${law.name}" suggests parity/live binding in its name without calling any binds_fn or adapter.`
              : recitedViewName !== null && verdict === 'law_pure_recitation_w528'
                ? `Law "${law.name}" recites clauses of view "${recitedViewName}" (reduces to true under view inlining).`
                : verdict === 'law_pure_recitation_w528'
                  ? `Law "${law.name}" reduces to a pure recitation of its callee body under beta-inlining.`
                  : `Law "${law.name}" merely restates a single action refuse guard.`;

      recordSpecHygieneDiag(diags, config, area, 'W528', law.name, law.span, msg, severity);
    }
    checkContractVacuityHygiene(area, program, config, severity, diags);
  }
  return diags;
}
