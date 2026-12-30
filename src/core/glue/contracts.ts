/**
 * Shared pure `ContractSpecPlan` model and validators reused across `extern fn` (Slice B)
 * and `port` `op` (Slice C).
 *
 * Pure module: zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { ContractClause, Expr } from '../ast.ts';
import { makeDiagnostic, type Diagnostic, type Span } from '../diagnostics.ts';
import type { SemType } from '../types.ts';
import {
  classifyAsyncExternCallSite,
  classifyContractPredicateScope,
  classifyExternCallSite,
  classifyExternRuntimeGuard,
  propagateDependencies,
  requiredExterns,
} from './canon_glue_externs.rules.canon.ts';
import type {
  AsyncExternSiteVerdict,
  ContractPredicateVerdict,
  DependencyKind,
  DependencyPath,
  ExternCallSite,
  ExternSiteVerdict,
  PredicateCheck,
  RuntimeExternGuardVerdict,
} from './canon_glue_externs.types.canon.ts';

export type {
  AsyncExternSiteVerdict,
  ContractPredicateVerdict,
  DependencyKind,
  DependencyPath,
  ExternCallSite,
  ExternSiteVerdict,
  PredicateCheck,
  RuntimeExternGuardVerdict,
};

export interface ContractParamPlan {
  readonly name: string;
  readonly type: SemType;
  readonly needsBytesCopy: boolean;
}

export interface ContractPredicatePlan {
  readonly kind: 'requires' | 'ensures';
  readonly binder: string;
  readonly expr: Expr;
  readonly span: Span;
}

/** Unified contract plan shared between `extern fn` and `port` `op` declarations. */
export interface ContractSpecPlan {
  readonly area: string;
  readonly ownerName: string;
  readonly ownerKind: 'extern_fn' | 'port_op';
  readonly isAsync?: boolean;
  readonly qualifiedName: string;
  readonly typeParams: readonly string[];
  readonly params: readonly ContractParamPlan[];
  readonly returnType: SemType;
  readonly returnNeedsBytesCopy: boolean;
  readonly requires: readonly ContractPredicatePlan[];
  readonly ensures: readonly ContractPredicatePlan[];
  readonly file: string;
  readonly span: Span;
}

function typeContainsMatch(semType: SemType, pred: (t: SemType) => boolean, seen: Set<SemType> = new Set()): boolean {
  if (seen.has(semType)) return false;
  seen.add(semType);
  if (pred(semType)) return true;
  switch (semType.kind) {
    case 'option':
    case 'list':
    case 'set':
      return typeContainsMatch(semType.elem, pred, seen);
    case 'map':
      return typeContainsMatch(semType.key, pred, seen) || typeContainsMatch(semType.value, pred, seen);
    case 'result':
      return typeContainsMatch(semType.ok, pred, seen) || typeContainsMatch(semType.err, pred, seen);
    case 'tuple':
      return semType.elems.some(el => typeContainsMatch(el, pred, seen));
    case 'record':
      return [...semType.fields.values()].some(ft => typeContainsMatch(ft, pred, seen));
    case 'refined_alias':
      return typeContainsMatch(semType.base, pred, seen);
    case 'union': {
      for (const args of semType.variants.values()) {
        if (args.some(a => typeContainsMatch(a, pred, seen))) return true;
      }
      if (semType.namedVariants !== undefined) {
        for (const fields of semType.namedVariants.values()) {
          if (fields.some(f => typeContainsMatch(f.type, pred, seen))) return true;
        }
      }
      return false;
    }
    default:
      return false;
  }
}

/** Returns true when `semType` contains a `Bytes` scalar requiring defensive copy/freeze (`G02`). */
export function typeContainsBytes(semType: SemType, seen: Set<SemType> = new Set()): boolean {
  return typeContainsMatch(semType, t => t.kind === 'bytes' || t.kind === 'type_param', seen);
}

/** Returns true when `semType` contains an unresolved generic `type_param` (runtime value may hold `Bytes`). */
export function typeContainsTypeParam(semType: SemType, seen: Set<SemType> = new Set()): boolean {
  return typeContainsMatch(semType, t => t.kind === 'type_param', seen);
}

/** Returns true when `semType` contains a `Bytes` node matching `pred` or a generic `type_param`. */
export function typeContainsRawBytesOrTypeParam(
  semType: SemType,
  isRawBytes: (t: SemType) => boolean,
  seen: Set<SemType> = new Set(),
): boolean {
  return typeContainsMatch(
    semType,
    t =>
      t.kind === 'type_param' ||
      (t.kind === 'refined_alias' && t.base.kind === 'bytes' && isRawBytes(t)) ||
      (t.kind === 'bytes' && isRawBytes(t)),
    seen,
  );
}

/** Returns true when `semType` contains a `Result<T, E>` anywhere in its structural tree. */
export function typeContainsResult(semType: SemType, seen: Set<SemType> = new Set()): boolean {
  return typeContainsMatch(semType, t => t.kind === 'result', seen);
}

/** Returns true when `semType` is a typed `Result<T, E>` (shared helper for Slice C `E823`). */
export function isResultSemType(semType: SemType): boolean {
  let cur: SemType = semType;
  while (cur.kind === 'refined' || cur.kind === 'refined_alias') {
    if (cur.kind === 'refined_alias') cur = cur.base;
    else return false;
  }
  return cur.kind === 'result';
}

/** Builds a normalized `ContractSpecPlan` from resolved params, return type, and raw AST clauses. */
export function buildContractSpecPlan(params: {
  readonly area: string;
  readonly ownerName: string;
  readonly ownerKind: 'extern_fn' | 'port_op';
  readonly isAsync?: boolean;
  readonly typeParams?: readonly string[];
  readonly params: readonly { readonly name: string; readonly type: SemType }[];
  readonly returnType: SemType;
  readonly contracts: readonly ContractClause[];
  readonly file: string;
  readonly span: Span;
}): ContractSpecPlan {
  const reqs: ContractPredicatePlan[] = [];
  const ens: ContractPredicatePlan[] = [];
  for (const cl of params.contracts) {
    if (cl.kind === 'requires') {
      reqs.push({ kind: 'requires', binder: 'result', expr: cl.expr, span: cl.span });
    } else {
      ens.push({ kind: 'ensures', binder: cl.binder?.name ?? 'result', expr: cl.expr, span: cl.span });
    }
  }
  return {
    area: params.area,
    ownerName: params.ownerName,
    ownerKind: params.ownerKind,
    ...(params.isAsync ? { isAsync: true } : {}),
    qualifiedName: `${params.area}::${params.ownerName}`,
    typeParams: params.typeParams ?? [],
    params: params.params.map(p => ({ name: p.name, type: p.type, needsBytesCopy: typeContainsBytes(p.type) })),
    returnType: params.returnType,
    returnNeedsBytesCopy: typeContainsBytes(params.returnType),
    requires: reqs,
    ensures: ens,
    file: params.file,
    span: params.span,
  };
}

/** Collects free identifier names referenced inside a contract predicate expression. */
export function collectExprFreeIdents(expr: Expr, bound: ReadonlySet<string>, out: Set<string>): void {
  switch (expr.kind) {
    case 'ref': {
      const segs = expr.name.segments;
      const head = segs[0]?.name;
      if (head !== undefined && !bound.has(head)) {
        out.add(segs.length === 1 ? head : segs.map(s => s.name).join('::'));
      }
      return;
    }
    case 'state_field':
      out.add(expr.area !== undefined ? `${expr.area.name}::${expr.field.name}` : expr.field.name);
      return;
    case 'binary':
      collectExprFreeIdents(expr.left, bound, out);
      collectExprFreeIdents(expr.right, bound, out);
      return;
    case 'unary':
      collectExprFreeIdents(expr.operand, bound, out);
      return;
    case 'call':
      collectExprFreeIdents(expr.callee, bound, out);
      for (const a of expr.args) collectExprFreeIdents(a, bound, out);
      return;
    case 'builtin':
      for (const a of expr.args) collectExprFreeIdents(a, bound, out);
      return;
    case 'field':
    case 'tuple_proj':
      collectExprFreeIdents(expr.target, bound, out);
      return;
    case 'if':
      collectExprFreeIdents(expr.cond, bound, out);
      collectExprFreeIdents(expr.thenExpr, bound, out);
      collectExprFreeIdents(expr.elseExpr, bound, out);
      return;
    case 'let': {
      collectExprFreeIdents(expr.value, bound, out);
      const inner = new Set(bound);
      inner.add(expr.name.name);
      collectExprFreeIdents(expr.body, inner, out);
      return;
    }
    case 'match':
      collectExprFreeIdents(expr.scrutinee, bound, out);
      for (const arm of expr.arms) {
        const inner = new Set(bound);
        for (const v of collectPatBoundNames(arm.pattern)) inner.add(v);
        collectExprFreeIdents(arm.expr, inner, out);
      }
      return;
    case 'lambda': {
      const inner = new Set(bound);
      for (const p of expr.params) inner.add(p.name.name);
      collectExprFreeIdents(expr.body, inner, out);
      return;
    }
    case 'list_lit':
    case 'set_lit':
    case 'tuple_lit':
      for (const el of expr.elements) collectExprFreeIdents(el, bound, out);
      return;
    case 'map_of':
      for (const e of expr.entries) {
        collectExprFreeIdents(e.key, bound, out);
        collectExprFreeIdents(e.value, bound, out);
      }
      return;
    case 'record_lit':
    case 'named_variant_lit':
      for (const f of expr.fields) collectExprFreeIdents(f.value, bound, out);
      return;
    case 'with':
      collectExprFreeIdents(expr.target, bound, out);
      for (const f of expr.fields) collectExprFreeIdents(f.value, bound, out);
      return;
    case 'paren':
      collectExprFreeIdents(expr.inner, bound, out);
      return;
    case 'labeled':
      collectExprFreeIdents(expr.expr, bound, out);
      return;
    case 'quantified': {
      collectExprFreeIdents(expr.iter, bound, out);
      const inner = new Set(bound);
      inner.add(expr.item.name);
      collectExprFreeIdents(expr.body, inner, out);
      return;
    }
    default:
      return;
  }
}

function collectPatBoundNames(pat: unknown): readonly string[] {
  if (pat === null || typeof pat !== 'object') return [];
  const p = pat as Record<string, unknown>;
  if (p.kind === 'binder' && p.name && typeof (p.name as { name?: unknown }).name === 'string') {
    return [(p.name as { name: string }).name];
  }
  const out: string[] = [];
  if ((p.kind === 'paren' || p.kind === 'ok' || p.kind === 'err' || p.kind === 'some') && p.inner) {
    out.push(...collectPatBoundNames(p.inner));
  }
  if (Array.isArray(p.items)) for (const a of p.items) out.push(...collectPatBoundNames(a));
  if (Array.isArray(p.args)) for (const a of p.args) out.push(...collectPatBoundNames(a));
  if (Array.isArray(p.fields)) {
    for (const f of p.fields) {
      if (f && typeof f === 'object' && 'pattern' in f) out.push(...collectPatBoundNames((f as { pattern: unknown }).pattern));
    }
  }
  return out;
}

/** Validates an extern call site via generated `classifyExternCallSite` (`E231` / `E824`). */
export function evaluateExternCallSite(
  site: ExternCallSite,
  hasContractCycle: boolean,
  file: string,
  span: Span,
  externName: string,
  area?: string,
): Diagnostic | null {
  const verdict: ExternSiteVerdict = classifyExternCallSite(site, hasContractCycle);
  if (verdict === 'extern_site_ok') return null;
  if (verdict === 'extern_site_reject_e231') {
    return makeDiagnostic('E231', file, span, `Constant initializer cannot depend on extern fn "${externName}".`, {
      ...(area !== undefined ? { area } : {}),
    });
  }
  const reason = hasContractCycle
    ? `contract cycle involving extern fn "${externName}"`
    : `extern fn "${externName}" cannot be called inside an extern contract predicate`;
  return makeDiagnostic('E824', file, span, `Invalid extern contract: ${reason}.`, { ...(area !== undefined ? { area } : {}) });
}

/** Validates an async-aware extern call site via generated `classifyAsyncExternCallSite` (`E231` / `E824`). */
export function evaluateAsyncExternCallSite(
  site: ExternCallSite,
  isAsync: boolean,
  hasContractCycle: boolean,
  file: string,
  span: Span,
  externName: string,
  area?: string,
): Diagnostic | null {
  const verdict: AsyncExternSiteVerdict = classifyAsyncExternCallSite(site, isAsync, hasContractCycle);
  if (verdict === 'async_extern_site_ok') return null;
  if (verdict === 'async_extern_site_reject_e231') {
    const kindLabel = isAsync ? 'async extern fn' : 'extern fn';
    return makeDiagnostic('E231', file, span, `Constant initializer cannot depend on ${kindLabel} "${externName}".`, {
      ...(area !== undefined ? { area } : {}),
    });
  }
  const reason = hasContractCycle
    ? `contract cycle involving ${isAsync ? 'async extern fn' : 'extern fn'} "${externName}"`
    : isAsync && (site === 'site_rule_or_grid' || site === 'site_view_or_invariant')
      ? `async extern fn "${externName}" cannot be called from pure ${site === 'site_rule_or_grid' ? 'rule or grid' : 'view or invariant'}`
      : `${isAsync ? 'async extern fn' : 'extern fn'} "${externName}" cannot be called inside an extern contract predicate`;
  return makeDiagnostic('E824', file, span, `Invalid extern contract: ${reason}.`, { ...(area !== undefined ? { area } : {}) });
}

/** Validates a `requires`/`ensures` predicate via `classifyContractPredicateScope` (`E822` / `E824`). */
export function validateContractPredicate(params: {
  readonly plan: ContractSpecPlan;
  readonly pred: ContractPredicatePlan;
  readonly classifyIdent: (ident: string) => DependencyPath | null;
}): readonly Diagnostic[] {
  const { plan, pred, classifyIdent } = params;
  const diags: Diagnostic[] = [];
  const isPost = pred.kind === 'ensures';
  const paramNames = new Set(plan.params.map(p => p.name));
  const free = new Set<string>();
  collectExprFreeIdents(pred.expr, paramNames, free);

  let readsResult = false;
  let badBinder = false;
  let worstPath: DependencyPath = { helpers: [], terminal: '', kind: 'dep_pure' };

  for (const ident of free) {
    if (ident === pred.binder) {
      readsResult = true;
      continue;
    }
    if (ident === 'result' && !isPost) {
      readsResult = true;
      continue;
    }
    const edge = classifyIdent(ident);
    if (edge === null) {
      badBinder = true;
      worstPath = { helpers: [], terminal: ident, kind: 'dep_pure' };
      continue;
    }
    const check = classifyContractPredicateScope(isPost ? 'clause_ensures' : 'clause_requires', false, false, edge);
    if (check.verdict === 'contract_pred_reject_e822') {
      const chain = [...check.path.helpers, check.path.terminal].join(' -> ');
      diags.push(
        makeDiagnostic('E822', plan.file, pred.span, `Contract on "${plan.qualifiedName}" references forbidden port path: ${chain}.`, {
          area: plan.area,
        }),
      );
      return diags;
    }
    if (check.verdict === 'contract_pred_reject_e824') {
      worstPath = edge;
    }
  }

  const finalCheck = classifyContractPredicateScope(isPost ? 'clause_ensures' : 'clause_requires', readsResult, badBinder, worstPath);
  if (finalCheck.verdict === 'contract_pred_reject_e822') {
    diags.push(
      makeDiagnostic(
        'E822',
        plan.file,
        pred.span,
        `Contract on "${plan.qualifiedName}" references forbidden port "${finalCheck.path.terminal}".`,
        { area: plan.area },
      ),
    );
  } else if (finalCheck.verdict === 'contract_pred_reject_e824') {
    const why =
      readsResult && !isPost
        ? `postcondition binder "${pred.binder}" is not in scope inside "requires"`
        : badBinder
          ? `unbound identifier "${worstPath.terminal}" in contract predicate`
          : `non-pure dependency "${[...worstPath.helpers, worstPath.terminal].join(' -> ')}" (${worstPath.kind}) in contract predicate`;
    diags.push(makeDiagnostic('E824', plan.file, pred.span, `Invalid contract on "${plan.qualifiedName}": ${why}.`, { area: plan.area }));
  }

  return diags;
}

/** Propagates transitive dependency chains and extracts deduplicated extern dictionary keys. */
export function propagateAndCollectExternDeps(
  caller: string,
  direct: readonly DependencyPath[],
  inherited: readonly DependencyPath[],
): { readonly edges: readonly DependencyPath[]; readonly externKeys: readonly string[] } {
  const edges = propagateDependencies(caller, direct, inherited);
  return { edges, externKeys: requiredExterns(edges) };
}

export interface ExternTypeTable {
  readonly bool: string;
  readonly int: string;
  readonly duration?: string;
  readonly decimal: string;
  readonly string: string;
  readonly bytes: string;
  readonly bytesForType?: (t: Extract<SemType, { kind: 'bytes' }>) => string;
  readonly unit: string;
  readonly fallback: string;
  readonly option: (inner: string) => string;
  readonly list: (inner: string) => string;
  readonly set: (inner: string) => string;
  readonly result: (ok: string, err: string) => string;
  readonly map?: (key: string, val: string) => string;
  readonly tuple?: (elems: readonly string[]) => string;
  readonly record?: (name: string | undefined, fields: readonly { readonly name: string; readonly type: string }[]) => string;
  readonly union?: (name: string) => string;
  readonly enum?: (name: string) => string;
  readonly lattice?: (name: string) => string;
  readonly refinedAlias?: (name: string) => string;
  readonly opaque?: (name: string) => string;
}

/** Shared target-type formatter reused by TS, Python, and Rust extern emitters. */
export function formatExternTargetType(t: SemType, table: ExternTypeTable): string {
  switch (t.kind) {
    case 'bool':
      return table.bool;
    case 'int':
      return table.int;
    case 'duration':
      return table.duration !== undefined ? table.duration : table.int;
    case 'decimal':
      return table.decimal;
    case 'string':
      return table.string;
    case 'bytes':
      return table.bytesForType !== undefined ? table.bytesForType(t) : table.bytes;
    case 'unit':
      return table.unit;
    case 'option':
      return table.option(formatExternTargetType(t.elem, table));
    case 'list':
      return table.list(formatExternTargetType(t.elem, table));
    case 'set':
      return table.set(formatExternTargetType(t.elem, table));
    case 'result':
      return table.result(formatExternTargetType(t.ok, table), formatExternTargetType(t.err, table));
    case 'map':
      return table.map !== undefined
        ? table.map(formatExternTargetType(t.key, table), formatExternTargetType(t.value, table))
        : table.fallback;
    case 'tuple':
      return table.tuple !== undefined ? table.tuple(t.elems.map(el => formatExternTargetType(el, table))) : table.fallback;
    case 'record':
      return table.record !== undefined
        ? table.record(
            t.name,
            [...t.fields.entries()].map(([name, ft]) => ({ name, type: formatExternTargetType(ft, table) })),
          )
        : table.fallback;
    case 'union':
      return table.union !== undefined ? table.union(t.name) : table.fallback;
    case 'enum':
    case 'subset':
      return table.enum !== undefined ? table.enum(t.name) : table.fallback;
    case 'lattice':
      return table.lattice !== undefined ? table.lattice(t.name) : table.enum !== undefined ? table.enum(t.name) : table.fallback;
    case 'refined':
      return t.base === 'string' ? table.string : table.int;
    case 'refined_alias':
      return table.refinedAlias !== undefined ? table.refinedAlias(t.name) : formatExternTargetType(t.base, table);
    case 'opaque':
      return table.opaque !== undefined ? table.opaque(t.name) : table.fallback;
    case 'type_param':
      return t.name;
    default:
      return table.fallback;
  }
}

/** Evaluates a runtime extern guard decision via `classifyExternRuntimeGuard`. */
export function evaluateExternGuardVerdict(params: {
  readonly inputRefinementOk: boolean;
  readonly requiresOk: boolean;
  readonly outputShapeOk: boolean;
  readonly isDomainErrVariant: boolean;
  readonly ensuresOk: boolean;
}): RuntimeExternGuardVerdict {
  return classifyExternRuntimeGuard(
    params.inputRefinementOk,
    params.requiresOk,
    params.outputShapeOk,
    params.isDomainErrVariant,
    params.ensuresOk,
  );
}
