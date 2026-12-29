/**
 * Pure Canon 1.0 `extern fn` checker: builds `ContractSpecPlan`, typechecks `requires`/`ensures`
 * predicates as `Bool`, enforces program-level port detection (`E822`), computes full transitive
 * dependency fixed-point across all decl kinds (indirect `E231`, contract cycles `E824`), and
 * stores resolved plans/deps per area for codegen and `canon test` (`E821`).
 *
 * Pure module: zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { Decl, Expr, ExternFnDecl, Param } from '../ast.ts';
import { visitExpr } from '../ast-visit.ts';
import type { Diagnostic } from '../diagnostics.ts';
import { addDiag, fileForSpan, resolveTypeExpr, type AreaEnv, type ParamInfo, type ProgramEnv } from '../env.ts';
import { synthExpr } from '../expr.ts';
import { makeBaseContext } from '../expr/context.ts';
import { BUILTIN_FUNCTION_NAMES } from '../types-core.ts';
import { emitContractPredicateExpr, type ContractUnsupportedInfo } from '../glue/contract-expr-emit.ts';
import {
  buildContractSpecPlan,
  collectExprFreeIdents,
  evaluateAsyncExternCallSite,
  evaluateExternCallSite,
  propagateAndCollectExternDeps,
  validateContractPredicate,
  type ContractSpecPlan,
  type DependencyPath,
  type ExternCallSite,
} from '../glue/contracts.ts';
import { isSubtype } from '../types.ts';

const AREA_EXTERN_PLANS = new WeakMap<AreaEnv, ReadonlyMap<string, ContractSpecPlan>>();
const AREA_REQUIRED_EXTERNS = new WeakMap<AreaEnv, ReadonlyMap<string, readonly string[]>>();

/** Returns resolved `ContractSpecPlan`s for all `extern fn` declarations in `area`. */
export function getAreaExternPlans(area: AreaEnv): ReadonlyMap<string, ContractSpecPlan> {
  return AREA_EXTERN_PLANS.get(area) ?? new Map();
}

/** Returns cached `ContractSpecPlan`s, lazily building them when `skipStaticChecks` bypassed pass 1. */
export function ensureAreaExternPlans(area: AreaEnv, program: ProgramEnv): ReadonlyMap<string, ContractSpecPlan> {
  const cached = AREA_EXTERN_PLANS.get(area);
  if (cached !== undefined) return cached;
  const built = buildAreaExternPlans(area, program, []);
  AREA_EXTERN_PLANS.set(area, built);
  return built;
}

/** Returns transitive required extern fn keys for each declaration name in `area`. */
export function getAreaRequiredExterns(area: AreaEnv): ReadonlyMap<string, readonly string[]> {
  return AREA_REQUIRED_EXTERNS.get(area) ?? new Map();
}

/** Collects declared port names across the program (`owns glue ... implements port(P)` and future `PortDecl`). */
export function collectDeclaredPortNames(program: ProgramEnv): ReadonlySet<string> {
  const names = new Set<string>();
  for (const area of program.areaOrder) {
    for (const clause of area.header.clauses) {
      if (clause.kind === 'owns_glue') {
        for (const r of clause.roles) {
          if (r.kind === 'port' && r.target !== undefined) {
            names.add(r.target);
            const tail = r.target.split(/::|\./).pop();
            if (tail !== undefined) names.add(tail);
          }
        }
      }
    }
    for (const decl of area.spec.decls) {
      if ((decl as { readonly kind: string }).kind === 'PortDecl') {
        const pd = decl as unknown as {
          readonly name: { readonly name: string };
          readonly ops?: readonly { readonly name: { readonly name: string } }[];
        };
        const nm = pd.name.name;
        names.add(nm);
        names.add(`${area.areaName}::${nm}`);
        for (const op of pd.ops ?? []) {
          names.add(`${nm}.${op.name.name}`);
          names.add(`${nm}::${op.name.name}`);
          names.add(`${area.areaName}::${nm}.${op.name.name}`);
          names.add(`${area.areaName}::${nm}::${op.name.name}`);
        }
      }
    }
  }
  return names;
}

function resolveExternParams(area: AreaEnv, program: ProgramEnv, params: readonly Param[], diags: Diagnostic[]): readonly ParamInfo[] {
  return params.map(p => ({ name: p.name.name, type: resolveTypeExpr(area, program, p.type, diags), span: p.span }));
}

function collectCalledNames(expr: Expr, out: Set<string>): void {
  visitExpr(expr, node => {
    if (node.kind === 'call') {
      if (node.callee.kind === 'ref') {
        const segs = node.callee.name.segments;
        out.add(segs.length === 1 ? segs[0]!.name : segs.map(s => s.name).join('::'));
      } else if (node.callee.kind === 'field' && node.callee.target.kind === 'ref') {
        const segs = node.callee.target.name.segments;
        const base = segs.map(s => s.name).join('::');
        out.add(base);
        out.add(`${base}.${node.callee.field.name}`);
      }
    }
  });
}

function collectPreEffectExprs(stmts: readonly import('../ast-v06.ts').PreEffectStmt[], out: Expr[], calls?: Set<string>): void {
  for (const st of stmts) {
    if (st.kind === 'let') {
      const v = st.stmt.value;
      if (v.kind === 'CreateExpr') for (const f of v.fields) out.push(f.value);
      else if (v.kind === 'CreateEachExpr') {
        out.push(v.iter);
        for (const f of v.fields) out.push(f.value);
      } else if (v.kind === 'ChooseExpr') {
        if (v.domain.kind === 'in') out.push(v.domain.expr);
        if (v.where !== undefined) out.push(v.where);
      } else {
        out.push(v);
      }
    } else if (st.kind === 'refuse') {
      out.push(st.clause.condition);
    } else if (st.kind === 'check_call') {
      if (calls !== undefined) {
        const segs = st.target.segments;
        calls.add(segs.length === 1 ? segs[0]!.name : segs.map(s => s.name).join('::'));
      }
      for (const a of st.args) out.push(a);
    }
  }
}

function collectEffectExprs(stmts: readonly import('../ast-expr.ts').EffectStmt[], out: Expr[], calls?: Set<string>): void {
  for (const st of stmts) {
    if (st.kind === 'assign') out.push(st.value);
    else if (st.kind === 'effect_call') {
      if (calls !== undefined) {
        const segs = st.target.segments;
        calls.add(segs.length === 1 ? segs[0]!.name : segs.map(s => s.name).join('::'));
      }
      for (const a of st.args) out.push(a);
    } else if (st.kind === 'if') {
      out.push(st.condition);
      collectEffectExprs(st.thenEffects, out, calls);
      if (st.elseEffects !== undefined) collectEffectExprs(st.elseEffects, out, calls);
    } else if (st.kind === 'for_each') {
      if (st.where !== undefined) out.push(st.where);
      collectEffectExprs(st.effects, out, calls);
    } else if (st.kind === 'for_each_in') {
      out.push(st.iter);
      collectEffectExprs(st.effects, out, calls);
    } else if (st.kind === 'ghost_block') {
      collectEffectExprs(st.effects, out, calls);
    }
  }
}

function collectDeclExprs(decl: Decl, directStmtCalls?: Set<string>): readonly Expr[] {
  const out: Expr[] = [];
  switch (decl.kind) {
    case 'ConstDecl':
      out.push(decl.value);
      break;
    case 'RuleDecl':
      if (decl.body.kind === 'expr') out.push(decl.body.expr);
      else if (decl.body.kind === 'cases') {
        for (const s of decl.body.skips) out.push(s.condition);
        for (const w of decl.body.whens) {
          out.push(w.condition);
          if (w.outcome.kind === 'expr') out.push(w.outcome.expr);
        }
        if (decl.body.otherwise !== undefined && decl.body.otherwise.kind === 'expr') {
          out.push(decl.body.otherwise.expr);
        }
      }
      break;
    case 'GridDecl':
      for (const s of decl.skips) out.push(s.condition);
      for (const r of decl.rows) {
        if (r.outcome.kind === 'expr') out.push(r.outcome.expr);
      }
      break;
    case 'CheckDecl':
      collectPreEffectExprs(decl.preEffects, out, directStmtCalls);
      break;
    case 'EffectDecl':
      collectEffectExprs(decl.effects, out, directStmtCalls);
      break;
    case 'QueryDecl':
      for (const req of decl.requires) out.push(req);
      collectPreEffectExprs(decl.preEffects, out, directStmtCalls);
      if (decl.returnExpr !== undefined) out.push(decl.returnExpr);
      break;
    case 'ActionDecl':
      for (const req of decl.requires) out.push(req);
      collectPreEffectExprs(decl.preEffects, out, directStmtCalls);
      collectEffectExprs(decl.effects, out, directStmtCalls);
      if (decl.returnExpr !== undefined) out.push(decl.returnExpr);
      break;
    case 'ViewDecl':
      for (const cl of decl.clauses) {
        if (cl.kind === 'redact') {
          out.push(cl.whenExpr);
          if (cl.thenExpr !== undefined) out.push(cl.thenExpr);
          if (cl.elseExpr !== undefined) out.push(cl.elseExpr);
        } else if (cl.kind === 'compute') {
          out.push(cl.expr);
        }
      }
      break;
    case 'InvariantDecl':
      out.push(decl.expr);
      break;
    case 'LawDecl':
      if ('where' in decl && Array.isArray(decl.where)) {
        for (const w of decl.where as readonly Expr[]) out.push(w);
      }
      out.push(decl.body);
      break;
    case 'ExampleDecl':
      for (const g of decl.givens) {
        if (g.kind === 'assigned' || g.kind === 'state') {
          if (g.value.kind !== 'CreateExpr') out.push(g.value);
          else for (const f of g.value.fields) out.push(f.value);
        } else if (g.kind === 'typed' && g.fields !== undefined) {
          for (const f of g.fields) out.push(f.value);
        } else if (g.kind === 'given_fn') {
          for (const a of g.args) out.push(a);
          out.push(g.value);
        }
      }
      for (const st of decl.stmts) {
        if (st.kind === 'let') out.push(st.value);
        else if (st.kind === 'expect') out.push(st.expr);
        else if (st.kind === 'step') {
          if (directStmtCalls !== undefined) directStmtCalls.add(st.action.name);
          for (const a of st.args) out.push(a);
        }
      }
      break;
    case 'ExternFnDecl':
      for (const cl of decl.contracts) out.push(cl.expr);
      break;
    default:
      break;
  }
  return out;
}

/** Extracts all `ContractSpecPlan`s for `ExternFnDecl`s inside an area. */
export function buildAreaExternPlans(area: AreaEnv, program: ProgramEnv, diags: Diagnostic[]): ReadonlyMap<string, ContractSpecPlan> {
  const plans = new Map<string, ContractSpecPlan>();
  for (const decl of area.spec.decls) {
    if (decl.kind !== 'ExternFnDecl') continue;
    const entry = area.callables.get(decl.name.name);
    const params =
      entry !== undefined && entry.params.length === decl.params.length
        ? entry.params
        : resolveExternParams(area, program, decl.params, diags);
    const returnType =
      entry !== undefined && 'returnType' in entry && entry.returnType.kind !== 'error'
        ? entry.returnType
        : resolveTypeExpr(area, program, decl.returnType, diags);
    plans.set(
      decl.name.name,
      buildContractSpecPlan({
        area: area.areaName,
        ownerName: decl.name.name,
        ownerKind: 'extern_fn',
        isAsync: decl.isAsync === true,
        ...(decl.typeParams !== undefined ? { typeParams: decl.typeParams.map(t => t.name) } : {}),
        params,
        returnType,
        contracts: decl.contracts,
        file: fileForSpan(area, decl.span),
        span: decl.span,
      }),
    );
  }
  return plans;
}

function declGraphKey(decl: Decl, idx: number): string | undefined {
  if ('name' in decl && typeof decl.name === 'object') {
    if ('name' in decl.name && typeof decl.name.name === 'string') return decl.name.name;
    if ('value' in decl.name && typeof decl.name.value === 'string') return `example#${idx}:${decl.name.value}`;
  }
  return undefined;
}

export function buildTransitiveCallGraph(program: ProgramEnv): {
  readonly directCalls: Map<string, Set<string>>;
  readonly externKeys: Set<string>;
  readonly asyncExternKeys: Set<string>;
} {
  const directCalls = new Map<string, Set<string>>();
  const externKeys = new Set<string>();
  const asyncExternKeys = new Set<string>();
  for (const a of program.areaOrder) {
    a.spec.decls.forEach((d, idx) => {
      const nm = declGraphKey(d, idx);
      if (nm === undefined) return;
      const qual = `${a.areaName}::${nm}`;
      if (d.kind === 'ExternFnDecl') {
        externKeys.add(qual);
        if (d.isAsync === true) asyncExternKeys.add(qual);
      }
      const calls = new Set<string>();
      for (const expr of collectDeclExprs(d, calls)) collectCalledNames(expr, calls);
      const normalized = new Set<string>();
      for (const c of calls) {
        if (c.includes('::')) {
          normalized.add(c);
        } else {
          const imp = a.importedCallables.get(c);
          if (imp !== undefined) {
            normalized.add(`${imp.area}::${imp.name}`);
          } else {
            normalized.add(`${a.areaName}::${c}`);
          }
        }
      }
      directCalls.set(qual, normalized);
    });
  }
  return { directCalls, externKeys, asyncExternKeys };
}

function declExternCallSite(kind: Decl['kind']): ExternCallSite | undefined {
  switch (kind) {
    case 'ConstDecl':
      return 'site_const_init';
    case 'RuleDecl':
    case 'GridDecl':
      return 'site_rule_or_grid';
    case 'ViewDecl':
    case 'InvariantDecl':
      return 'site_view_or_invariant';
    case 'CheckDecl':
    case 'EffectDecl':
      return 'site_check_or_effect';
    case 'QueryDecl':
    case 'ActionDecl':
      return 'site_query_or_action';
    case 'ExternFnDecl':
      return 'site_extern_contract';
    default:
      return undefined;
  }
}

function computeReachableFrom(start: string, directCalls: ReadonlyMap<string, ReadonlySet<string>>): Set<string> {
  const visited = new Set<string>();
  const stack = [...(directCalls.get(start) ?? [])];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (visited.has(cur)) continue;
    visited.add(cur);
    for (const nxt of directCalls.get(cur) ?? []) {
      if (!visited.has(nxt)) stack.push(nxt);
    }
  }
  return visited;
}

/** Shared contract predicate scope, Bool-typecheck, and codegen-lowering validator reused by `extern fn` and `port` `op`. */
export function validateContractPlanPredicates(params: {
  readonly plan: ContractSpecPlan;
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
  readonly diags: Diagnostic[];
  readonly hasCycle: boolean;
  readonly classifyIdent: (id: string) => DependencyPath | null;
}): void {
  const { plan, area, program, diags, hasCycle, classifyIdent } = params;
  for (const pred of [...plan.requires, ...plan.ensures]) {
    const free = new Set<string>();
    collectExprFreeIdents(pred.expr, new Set(plan.params.map(p => p.name)), free);
    for (const d of validateContractPredicate({ plan, pred, classifyIdent })) {
      addDiag(diags, d.code, d.file, d.span, d.message, { area: d.area });
    }
    const exprCtx = makeBaseContext(area, program, diags, 'pure_rule');
    for (const p of plan.params) exprCtx.locals.set(p.name, p.type);
    if (pred.kind === 'ensures') exprCtx.locals.set(pred.binder, plan.returnType);
    const predType = synthExpr(pred.expr, exprCtx);
    if (predType.kind !== 'error' && !isSubtype(predType, { kind: 'bool' })) {
      addDiag(
        diags,
        'E824',
        plan.file,
        pred.span,
        `Contract "${pred.kind}" predicate on "${plan.qualifiedName}" must evaluate to Bool, got ${predType.kind}.`,
        { area: plan.area },
      );
    } else if (!hasCycle && predType.kind !== 'error') {
      const typeEnv = new Map<string, import('../types.ts').SemType>();
      for (const p of plan.params) typeEnv.set(p.name, p.type);
      if (pred.kind === 'ensures') {
        typeEnv.set(pred.binder, plan.returnType);
        typeEnv.set('result', plan.returnType);
      }
      const onUnsupported: ContractUnsupportedInfo = {};
      const lowered = emitContractPredicateExpr(
        pred.expr,
        'ts',
        pred.kind === 'ensures' ? '_res' : undefined,
        pred.kind === 'ensures' ? pred.binder : undefined,
        { typeEnv, area, program, onUnsupported },
      );
      if (lowered === null) {
        const targetSpan = onUnsupported.expr?.span ?? pred.span;
        const detail = onUnsupported.reason !== undefined ? ` (${onUnsupported.reason})` : '';
        addDiag(
          diags,
          'E824',
          plan.file,
          targetSpan,
          `Contract "${pred.kind}" predicate on "${plan.qualifiedName}" cannot be lowered to runtime guard codegen${detail} (refusing to drop guard silently).`,
          { area: plan.area },
        );
      }
    }
  }
}

/**
 * Checks all `extern fn` declarations in `area`:
 * - Builds and caches `ContractSpecPlan`s (`getAreaExternPlans`).
 * - Typechecks every `requires`/`ensures` predicate as `Bool` (`ensures 42` fails!).
 * - Detects port references (`E822`) via program-level `collectDeclaredPortNames`.
 * - Runs full fixed-point transitive dependency analysis for indirect `E231`, contract cycles `E824`,
 *   and caches exact required externs per declaration (`getAreaRequiredExterns`).
 */
export function checkAreaExterns(
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  options?: { readonly isPortName?: (name: string) => boolean },
): { readonly plans: ReadonlyMap<string, ContractSpecPlan>; readonly requiredExternsByDecl: ReadonlyMap<string, readonly string[]> } {
  const { directCalls, externKeys, asyncExternKeys } = buildTransitiveCallGraph(program);
  if (externKeys.size === 0) {
    return { plans: new Map(), requiredExternsByDecl: new Map() };
  }

  const plans = buildAreaExternPlans(area, program, diags);
  AREA_EXTERN_PLANS.set(area, plans);
  const declaredPorts = collectDeclaredPortNames(program);
  const isPortName = options?.isPortName ?? ((nm: string) => declaredPorts.has(nm));

  const STATEFUL_OR_TEMPORAL_BUILTINS = new Set(['instances', 'live', 'at', 'next', 'once', 'historically', 'unchanged']);
  const pureBuiltins = new Set([...BUILTIN_FUNCTION_NAMES].filter(b => !STATEFUL_OR_TEMPORAL_BUILTINS.has(b)));
  for (const extra of ['none', 'true', 'false', 'result', 'lower', 'upper', 'abs']) pureBuiltins.add(extra);

  const classifyIdent = (ident: string, ownerName: string): DependencyPath | null => {
    if (isPortName(ident)) return { helpers: [], terminal: ident, kind: 'dep_port' };
    const qual = ident.includes('::') ? ident : `${area.areaName}::${ident}`;
    if (ident === ownerName || externKeys.has(qual)) return { helpers: [], terminal: qual, kind: 'dep_extern' };
    if (area.stateFields.has(ident)) return { helpers: [], terminal: ident, kind: 'dep_state' };
    if (pureBuiltins.has(ident)) return { helpers: [], terminal: ident, kind: 'dep_pure' };
    if (
      (area.consts?.has(ident) ?? false) ||
      (area.importedConsts?.has(ident) ?? false) ||
      area.constructors.has(ident) ||
      area.types.has(ident)
    ) {
      return { helpers: [], terminal: ident, kind: 'dep_pure' };
    }
    const call = area.callables.get(ident) ?? area.importedCallables.get(ident);
    if (call !== undefined) {
      if (call.kind === 'action' || call.kind === 'effect') return { helpers: [], terminal: ident, kind: 'dep_impure' };
      if (call.kind === 'query' || ('purity' in call && call.purity === 'state_reader')) {
        return { helpers: [], terminal: ident, kind: 'dep_state' };
      }
      if (call.kind === 'binds_fn') return { helpers: [], terminal: ident, kind: 'dep_extern' };
      return { helpers: [], terminal: ident, kind: 'dep_pure' };
    }
    if (ident.includes('::')) {
      const [aName, sym] = ident.split('::');
      const other = aName !== undefined ? program.areas.get(aName) : undefined;
      if (other !== undefined && sym !== undefined) {
        if (other.callables.has(sym) || (other.consts?.has(sym) ?? false) || other.constructors.has(sym)) {
          return { helpers: [], terminal: ident, kind: 'dep_pure' };
        }
      }
    }
    return null;
  };

  // 1. Typecheck & scope-validate every extern contract (requires/ensures must be Bool!).
  for (const plan of plans.values()) {
    const selfQual = `${area.areaName}::${plan.ownerName}`;
    const reachableFromContract = computeReachableFrom(selfQual, directCalls);
    const hasCycle = reachableFromContract.has(selfQual);
    if (hasCycle) {
      const cycDiag = evaluateExternCallSite('site_extern_contract', true, plan.file, plan.span, plan.ownerName, plan.area);
      if (cycDiag !== null) diags.push(cycDiag);
    }

    validateContractPlanPredicates({ plan, area, program, diags, hasCycle, classifyIdent: id => classifyIdent(id, plan.ownerName) });
  }

  // 2. Full fixed-point transitive extern dependency analysis across ALL decl kinds (including string-named examples & indirect E231).
  const requiredExternsByDecl = new Map<string, readonly string[]>();
  area.spec.decls.forEach((decl, idx) => {
    const nm = declGraphKey(decl, idx);
    if (nm === undefined) return;
    const qual = `${area.areaName}::${nm}`;
    const reachable = computeReachableFrom(qual, directCalls);
    const hitExterns = [...reachable].filter(r => externKeys.has(r));
    if (hitExterns.length === 0) return;
    const hitAsyncExterns = hitExterns.filter(r => asyncExternKeys.has(r));
    const site = declExternCallSite(decl.kind);
    if (hitAsyncExterns.length > 0 && site !== undefined) {
      const d = evaluateAsyncExternCallSite(site, true, false, fileForSpan(area, decl.span), decl.span, hitAsyncExterns[0]!, area.areaName);
      if (d !== null) diags.push(d);
    } else if (decl.kind === 'ConstDecl') {
      const d = evaluateExternCallSite('site_const_init', false, fileForSpan(area, decl.span), decl.span, hitExterns[0]!, area.areaName);
      if (d !== null) diags.push(d);
    }
    const directEdges: DependencyPath[] = hitExterns.map(t => ({ helpers: [], terminal: t, kind: 'dep_extern' }));
    const propagated = propagateAndCollectExternDeps(nm, directEdges, []);
    requiredExternsByDecl.set(nm, propagated.externKeys);
  });
  AREA_REQUIRED_EXTERNS.set(area, requiredExternsByDecl);

  return { plans, requiredExternsByDecl };
}

/** Collects all identifier references to extern fns across all specs in `program` (for `W831`). */
export function collectSpecExternConsumers(program: ProgramEnv): ReadonlySet<string> {
  const consumers = new Set<string>();
  const { directCalls, externKeys } = buildTransitiveCallGraph(program);
  for (const [caller, targets] of directCalls) {
    if (externKeys.has(caller)) continue;
    for (const t of targets) {
      if (externKeys.has(t)) {
        consumers.add(t);
        const tail = t.split('::').pop();
        if (tail !== undefined) consumers.add(tail);
      }
    }
  }
  return consumers;
}

export type { ExternFnDecl };
