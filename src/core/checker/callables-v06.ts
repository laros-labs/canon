import type { CheckDecl, ChooseExpr, CreateEachExpr, EffectDecl, PreEffectStmt, QueryDecl } from '../ast.ts';
import type { Diagnostic } from '../diagnostics.ts';
import { lookupCallable, resolveTypeExpr, type AreaEnv, type ProgramEnv } from '../env.ts';
import {
  bindLocal,
  checkExpr,
  cloneContext,
  diag,
  makeBaseContext,
  narrowCondition,
  qnameText,
  synthExpr,
  type CheckContext,
} from '../expr.ts';
import { extractLinearIntBounds } from '../ir/canonical.ts';
import { containsNeverType, finiteCardinality, formatSemType, isSubtype, unwrapType, type SemType } from '../types.ts';
import { checkCreateExprType, type OnMatchExpr } from './shared.ts';

function isValidChooseTypeDomain(t: SemType, area: AreaEnv, program: ProgramEnv): boolean {
  const u = unwrapType(t);
  switch (u.kind) {
    case 'error':
    case 'unit':
    case 'bool':
    case 'enum':
    case 'subset':
    case 'lattice':
    case 'atom':
    case 'entity':
      return true;
    case 'int':
      return (
        t.kind === 'refined' ||
        (t.kind === 'refined_alias' &&
          (() => {
            const b = extractLinearIntBounds(t.where, area, program);
            return b.min <= b.max;
          })())
      );
    case 'timestamp':
    case 'duration':
      return (
        t.kind === 'refined_alias' &&
        (() => {
          const b = extractLinearIntBounds(t.where, area, program);
          return b.min <= b.max;
        })()
      );
    case 'option':
      return isValidChooseTypeDomain(u.elem, area, program);
    case 'result':
      return isValidChooseTypeDomain(u.ok, area, program) && isValidChooseTypeDomain(u.err, area, program);
    case 'tuple':
      return u.elems.every(e => isValidChooseTypeDomain(e, area, program));
    case 'record':
      return [...u.fields.values()].every(ft => isValidChooseTypeDomain(ft, area, program));
    default:
      return finiteCardinality(t) !== null;
  }
}

function resolveSetOrListDomain(
  sourceExpr: Parameters<typeof synthExpr>[0],
  ctx: CheckContext,
  errMsg: (got: SemType) => string,
): { readonly elem: SemType; readonly collKind: 'set' | 'list' | 'error' } {
  const t = unwrapType(synthExpr(sourceExpr, ctx));
  if (t.kind === 'set' || t.kind === 'list') return { elem: t.elem, collKind: t.kind };
  if (t.kind !== 'error') diag(ctx, 'E205', sourceExpr.span, errMsg(t));
  return { elem: { kind: 'error' }, collKind: 'error' };
}

function checkCreateEachExpr(expr: CreateEachExpr, ctx: CheckContext): SemType {
  const { elem: itemT, collKind } = resolveSetOrListDomain(
    expr.iter,
    ctx,
    t => `"create_each" source must be Set or List, got ${formatSemType(t)}.`,
  );
  const loopCtx = cloneContext(ctx);
  bindLocal(loopCtx, expr.item, itemT, 'Create-each item');
  const entT = checkCreateExprType(expr.entityRef, expr.fields, expr.span, loopCtx);
  if (collKind === 'set') return { kind: 'map', key: itemT, value: entT };
  if (collKind === 'list') return { kind: 'list', elem: entT };
  return { kind: 'error' };
}

function checkChooseDomainType(expr: ChooseExpr, ctx: CheckContext): SemType {
  if (expr.domain.kind === 'type') {
    const domT = resolveTypeExpr(ctx.area, ctx.program, expr.domain.type, ctx.diags);
    if (domT.kind !== 'error' && !isValidChooseTypeDomain(domT, ctx.area, ctx.program)) {
      diag(
        ctx,
        'E205',
        expr.domain.type.span,
        `"choose ${expr.item.name}: ${formatSemType(domT)}" requires a finite, entity, atom, or bounded domain; use "choose ${expr.item.name} in <collection>" instead.`,
      );
    }
    return domT;
  }
  return resolveSetOrListDomain(
    expr.domain.expr,
    ctx,
    t => `"choose ... in" requires Set or List, got ${formatSemType(t)}.`,
  ).elem;
}

function checkChooseExpr(expr: ChooseExpr, ctx: CheckContext, seenBinders: Set<string>): SemType {
  if (seenBinders.has(expr.item.name)) {
    diag(ctx, 'E202', expr.item.span, `Duplicate "choose" witness binder "${expr.item.name}" in the same callable.`);
  } else {
    seenBinders.add(expr.item.name);
  }
  const domT = checkChooseDomainType(expr, ctx);
  if (expr.where !== undefined) {
    const wCtx = cloneContext(ctx);
    bindLocal(wCtx, expr.item, domT, 'Choose binder');
    checkExpr(expr.where, { kind: 'bool' }, wCtx);
  }
  return domT;
}

function checkOptionalLetAnnotation(
  typeAnn: import('../ast.ts').TypeExpr | undefined,
  inferred: SemType,
  span: import('../diagnostics.ts').Span,
  ctx: CheckContext,
): SemType {
  if (typeAnn === undefined) return inferred;
  const annT = resolveTypeExpr(ctx.area, ctx.program, typeAnn, ctx.diags);
  if (annT.kind !== 'error' && inferred.kind !== 'error' && !isSubtype(inferred, annT)) {
    diag(ctx, 'E205', span, `Expected ${formatSemType(annT)}, got ${formatSemType(inferred)}.`);
    return { kind: 'error' };
  }
  return annT;
}

export function checkTypedOrInferredLetValue(
  name: string,
  typeAnn: import('../ast.ts').TypeExpr | undefined,
  valueExpr: Parameters<typeof synthExpr>[0],
  ctx: CheckContext,
): SemType {
  if (typeAnn !== undefined) {
    const annT = resolveTypeExpr(ctx.area, ctx.program, typeAnn, ctx.diags);
    checkExpr(valueExpr, annT, ctx);
    return annT;
  }
  const valT = synthExpr(valueExpr, ctx);
  if (valT.kind !== 'error' && containsNeverType(valT)) {
    diag(ctx, 'E208', valueExpr.span, `Cannot infer type for "${name}" (${formatSemType(valT)}); add a type annotation.`);
  }
  return valT;
}

function checkPreEffectLetValue(
  l: Extract<PreEffectStmt, { kind: 'let' }>['stmt'],
  allowAlloc: boolean,
  seenChooseBinders: Set<string>,
  curCtx: CheckContext,
): SemType {
  if (l.value.kind === 'CreateExpr') {
    const crT = allowAlloc
      ? checkCreateExprType(l.value.entityRef, l.value.fields, l.value.span, curCtx, { when: l.value.when })
      : { kind: 'error' as const };
    return checkOptionalLetAnnotation(l.type, crT, l.value.span, curCtx);
  }
  if (l.value.kind === 'CreateEachExpr') {
    const ceT = allowAlloc ? checkCreateEachExpr(l.value, curCtx) : { kind: 'error' as const };
    return checkOptionalLetAnnotation(l.type, ceT, l.value.span, curCtx);
  }
  if (l.value.kind === 'ChooseExpr') {
    const chT = allowAlloc ? checkChooseExpr(l.value, curCtx, seenChooseBinders) : { kind: 'error' as const };
    return checkOptionalLetAnnotation(l.type, chT, l.value.span, curCtx);
  }
  return checkTypedOrInferredLetValue(l.name.name, l.type, l.value, curCtx);
}

function checkPreEffectRefuse(
  clause: Extract<PreEffectStmt, { kind: 'refuse' }>['clause'],
  callerErrorType: SemType,
  callerLabel: string,
  curCtx: CheckContext,
): CheckContext {
  checkExpr(clause.condition, { kind: 'bool' }, curCtx);
  if (callerErrorType.kind === 'never') {
    diag(curCtx, 'E205', clause.errorExpr.span, `${callerLabel} uses "refuse" without declaring an error type ("! ErrorType").`);
    synthExpr(clause.errorExpr, curCtx);
  } else {
    checkExpr(clause.errorExpr, callerErrorType, curCtx);
  }
  return narrowCondition(clause.condition, curCtx).elseCtx;
}

/** Looks up a `check` or `effect` callable statement target, checks kind/area/arity/args, and returns its entry on success. */
export function resolveAndCheckCallableStmtArgs<K extends 'check' | 'effect'>(
  expectedKind: K,
  target: import('../ast.ts').CheckCallStmt['target'],
  args: readonly import('../ast.ts').Expr[],
  span: import('../diagnostics.ts').Span,
  ctx: CheckContext,
  checkAreaAllowed: (entry: Extract<import('../env.ts').CallableEntry, { readonly kind: K }>) => void,
): { readonly entry: Extract<import('../env.ts').CallableEntry, { readonly kind: K }>; readonly arityOk: boolean } | null {
  const label = expectedKind === 'check' ? 'Check' : 'Effect';
  const lookup = lookupCallable(ctx.area, ctx.program, target);
  if (lookup.entry === undefined) {
    diag(ctx, lookup.code ?? 'E201', target.span, lookup.error ?? `Unknown ${expectedKind} "${qnameText(target)}".`);
    for (const a of args) synthExpr(a, ctx);
    return null;
  }
  const entry = lookup.entry;
  if (entry.kind !== expectedKind) {
    diag(ctx, 'E205', target.span, `"${expectedKind}" statement requires a${expectedKind === 'effect' ? 'n' : ''} ${expectedKind} declaration, got ${entry.kind} "${entry.name}".`);
    for (const a of args) synthExpr(a, ctx);
    return null;
  }
  const typed = entry as Extract<import('../env.ts').CallableEntry, { readonly kind: K }>;
  checkAreaAllowed(typed);
  const { name, params } = entry as Extract<import('../env.ts').CallableEntry, { readonly kind: 'check' | 'effect' }>;
  if (args.length !== params.length) {
    diag(ctx, 'E205', span, `${label} "${name}" expects ${params.length} argument(s), got ${args.length}.`);
    for (const a of args) synthExpr(a, ctx);
    return { entry: typed, arityOk: false };
  }
  for (let i = 0; i < args.length; i++) checkExpr(args[i]!, params[i]!.type, ctx);
  return { entry: typed, arityOk: true };
}

function checkPreEffectCheckCall(
  pe: import('../ast.ts').CheckCallStmt,
  callerErrorType: SemType,
  callerLabel: string,
  curCtx: CheckContext,
): void {
  const resolved = resolveAndCheckCallableStmtArgs('check', pe.target, pe.args, pe.span, curCtx, cEntry => {
    if (cEntry.area !== curCtx.area.areaName && !curCtx.area.readsAreas.has(cEntry.area)) {
      diag(curCtx, 'E220', pe.target.span, `Cannot call check "${cEntry.area}::${cEntry.name}" without "reads ${cEntry.area}".`);
    }
  });
  if (resolved === null) return;
  const cEntry = resolved.entry;
  if (callerErrorType.kind === 'never') {
    diag(curCtx, 'E205', pe.span, `${callerLabel} calls check "${cEntry.name}" without declaring an error type ("! ErrorType").`);
  } else if (!isSubtype(cEntry.errorType, callerErrorType)) {
    diag(
      curCtx,
      'E205',
      pe.span,
      `Check "${cEntry.name}" error type ${formatSemType(cEntry.errorType)} is not compatible with ${callerLabel} error type ${formatSemType(callerErrorType)}.`,
    );
  }
}

export function checkPreEffectsSequence(
  preEffects: readonly PreEffectStmt[],
  callerErrorType: SemType,
  callerLabel: string,
  initCtx: CheckContext,
  allowAlloc: boolean,
): CheckContext {
  let curCtx = initCtx;
  const seenChooseBinders = new Set<string>();
  for (const pe of preEffects) {
    if (pe.kind === 'let') {
      const l = pe.stmt;
      const valT = checkPreEffectLetValue(l, allowAlloc, seenChooseBinders, curCtx);
      const nextCtx = cloneContext(curCtx);
      bindLocal(nextCtx, l.name, valT, 'Local binding');
      curCtx = nextCtx;
    } else if (pe.kind === 'refuse') {
      curCtx = checkPreEffectRefuse(pe.clause, callerErrorType, callerLabel, curCtx);
    } else {
      checkPreEffectCheckCall(pe, callerErrorType, callerLabel, curCtx);
    }
  }
  return curCtx;
}

export function initCallableContext<K extends 'action' | 'check' | 'query' | 'effect'>(
  kind: K,
  mode: CheckContext['mode'],
  decl: { readonly isPub?: boolean; readonly name: { readonly name: string }; readonly invalidPhaseStmts?: CheckDecl['invalidPhaseStmts'] },
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  onMatchExpr: OnMatchExpr,
): { readonly entry: Extract<import('../env.ts').CallableEntry, { readonly kind: K }>; readonly ctx: CheckContext } | null {
  const entry = area.callables.get(decl.name.name);
  if (entry === undefined || entry.kind !== kind) return null;
  const ctx = makeBaseContext(area, program, diags, mode, { enforceToListOrd: kind === 'effect' || decl.isPub === true, onMatchExpr });
  for (const inv of decl.invalidPhaseStmts ?? []) diag(ctx, 'E228', inv.span, inv.message);
  for (const p of entry.params) ctx.locals.set(p.name, p.type);
  return { entry: entry as Extract<import('../env.ts').CallableEntry, { readonly kind: K }>, ctx };
}

export function checkCallableReturn(
  label: string,
  decl: Pick<QueryDecl, 'name' | 'returnType' | 'returnExpr'>,
  entryReturnType: SemType,
  ctx: CheckContext,
): void {
  if (decl.returnExpr !== undefined) {
    if (decl.returnType === undefined) {
      diag(ctx, 'E205', decl.returnExpr.span, `${label} "${decl.name.name}" has a return statement without declaring a return type.`);
      synthExpr(decl.returnExpr, ctx);
    } else {
      checkExpr(decl.returnExpr, entryReturnType, ctx);
    }
  } else if (decl.returnType !== undefined && entryReturnType.kind !== 'unit') {
    diag(
      ctx,
      'E205',
      decl.name.span,
      `${label} "${decl.name.name}" declares return type ${formatSemType(entryReturnType)} but has no "return" statement.`,
    );
  }
}

export function checkCheckDecl(decl: CheckDecl, area: AreaEnv, program: ProgramEnv, diags: Diagnostic[], onMatchExpr: OnMatchExpr): void {
  const init = initCallableContext('check', 'check', decl, area, program, diags, onMatchExpr);
  if (init === null) return;
  checkPreEffectsSequence(decl.preEffects, init.entry.errorType, `Check "${decl.name.name}"`, init.ctx, false);
}

export function checkQueryDecl(decl: QueryDecl, area: AreaEnv, program: ProgramEnv, diags: Diagnostic[], onMatchExpr: OnMatchExpr): void {
  const init = initCallableContext('query', 'query', decl, area, program, diags, onMatchExpr);
  if (init === null) return;
  let qCtx = init.ctx;
  for (const req of decl.requires) {
    checkExpr(req, { kind: 'bool' }, qCtx);
    qCtx = narrowCondition(req, qCtx).thenCtx;
  }
  qCtx = checkPreEffectsSequence(decl.preEffects, init.entry.errorType, `Query "${decl.name.name}"`, qCtx, false);
  checkCallableReturn('Query', decl, init.entry.returnType, qCtx);
}

export function checkEffectDecl(
  decl: EffectDecl,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  onMatchExpr: OnMatchExpr,
  checkEffectsFn: (stmts: EffectDecl['effects'], ctx: CheckContext, written: Set<string>, loopVars: ReadonlySet<string>) => void,
): void {
  const init = initCallableContext('effect', 'effect', decl, area, program, diags, onMatchExpr);
  if (init === null) return;
  checkEffectsFn(decl.effects, init.ctx, new Set<string>(), new Set<string>());
}
