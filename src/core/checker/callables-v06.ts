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

function checkCreateEachExpr(expr: CreateEachExpr, ctx: CheckContext): SemType {
  const iterT = unwrapType(synthExpr(expr.iter, ctx));
  let itemT: SemType = { kind: 'error' };
  let collKind: 'set' | 'list' | 'error' = 'error';
  if (iterT.kind === 'set' || iterT.kind === 'list') {
    itemT = iterT.elem;
    collKind = iterT.kind;
  } else if (iterT.kind !== 'error') {
    diag(ctx, 'E205', expr.iter.span, `"create_each" source must be Set or List, got ${formatSemType(iterT)}.`);
  }
  const loopCtx = cloneContext(ctx);
  bindLocal(loopCtx, expr.item, itemT, 'Create-each item');
  const entT = checkCreateExprType(expr.entityRef, expr.fields, expr.span, loopCtx);
  if (collKind === 'set') return { kind: 'map', key: itemT, value: entT };
  if (collKind === 'list') return { kind: 'list', elem: entT };
  return { kind: 'error' };
}

function checkChooseExpr(expr: ChooseExpr, ctx: CheckContext, seenBinders: Set<string>): SemType {
  if (seenBinders.has(expr.item.name)) {
    diag(ctx, 'E202', expr.item.span, `Duplicate "choose" witness binder "${expr.item.name}" in the same callable.`);
  } else {
    seenBinders.add(expr.item.name);
  }
  let domT: SemType = { kind: 'error' };
  if (expr.domain.kind === 'type') {
    domT = resolveTypeExpr(ctx.area, ctx.program, expr.domain.type, ctx.diags);
    if (domT.kind !== 'error' && !isValidChooseTypeDomain(domT, ctx.area, ctx.program)) {
      diag(
        ctx,
        'E205',
        expr.domain.type.span,
        `"choose ${expr.item.name}: ${formatSemType(domT)}" requires a finite, entity, atom, or bounded domain; use "choose ${expr.item.name} in <collection>" instead.`,
      );
    }
  } else {
    const collT = unwrapType(synthExpr(expr.domain.expr, ctx));
    if (collT.kind === 'set' || collT.kind === 'list') domT = collT.elem;
    else if (collT.kind !== 'error') {
      diag(ctx, 'E205', expr.domain.expr.span, `"choose ... in" requires Set or List, got ${formatSemType(collT)}.`);
    }
  }
  if (expr.where !== undefined) {
    const wCtx = cloneContext(ctx);
    bindLocal(wCtx, expr.item, domT, 'Choose binder');
    checkExpr(expr.where, { kind: 'bool' }, wCtx);
  }
  return domT;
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
      let valT: SemType;
      if (l.value.kind === 'CreateExpr') {
        const crT = allowAlloc
          ? checkCreateExprType(l.value.entityRef, l.value.fields, l.value.span, curCtx, { when: l.value.when })
          : { kind: 'error' as const };
        if (l.type !== undefined) {
          const annT = resolveTypeExpr(curCtx.area, curCtx.program, l.type, curCtx.diags);
          if (annT.kind !== 'error' && crT.kind !== 'error' && !isSubtype(crT, annT)) {
            diag(curCtx, 'E205', l.value.span, `Expected ${formatSemType(annT)}, got ${formatSemType(crT)}.`);
            valT = { kind: 'error' };
          } else valT = annT;
        } else valT = crT;
      } else if (l.value.kind === 'CreateEachExpr') {
        const ceT = allowAlloc ? checkCreateEachExpr(l.value, curCtx) : { kind: 'error' as const };
        if (l.type !== undefined) {
          const annT = resolveTypeExpr(curCtx.area, curCtx.program, l.type, curCtx.diags);
          if (annT.kind !== 'error' && ceT.kind !== 'error' && !isSubtype(ceT, annT)) {
            diag(curCtx, 'E205', l.value.span, `Expected ${formatSemType(annT)}, got ${formatSemType(ceT)}.`);
            valT = { kind: 'error' };
          } else valT = annT;
        } else valT = ceT;
      } else if (l.value.kind === 'ChooseExpr') {
        const chT = allowAlloc ? checkChooseExpr(l.value, curCtx, seenChooseBinders) : { kind: 'error' as const };
        if (l.type !== undefined) {
          const annT = resolveTypeExpr(curCtx.area, curCtx.program, l.type, curCtx.diags);
          if (annT.kind !== 'error' && chT.kind !== 'error' && !isSubtype(chT, annT)) {
            diag(curCtx, 'E205', l.value.span, `Expected ${formatSemType(annT)}, got ${formatSemType(chT)}.`);
            valT = { kind: 'error' };
          } else valT = annT;
        } else valT = chT;
      } else if (l.type !== undefined) {
        const annT = resolveTypeExpr(curCtx.area, curCtx.program, l.type, curCtx.diags);
        checkExpr(l.value, annT, curCtx);
        valT = annT;
      } else {
        valT = synthExpr(l.value, curCtx);
        if (valT.kind !== 'error' && containsNeverType(valT)) {
          diag(curCtx, 'E208', l.value.span, `Cannot infer type for "${l.name.name}" (${formatSemType(valT)}); add a type annotation.`);
        }
      }
      const nextCtx = cloneContext(curCtx);
      bindLocal(nextCtx, l.name, valT, 'Local binding');
      curCtx = nextCtx;
    } else if (pe.kind === 'refuse') {
      const r = pe.clause;
      checkExpr(r.condition, { kind: 'bool' }, curCtx);
      if (callerErrorType.kind === 'never') {
        diag(curCtx, 'E205', r.errorExpr.span, `${callerLabel} uses "refuse" without declaring an error type ("! ErrorType").`);
        synthExpr(r.errorExpr, curCtx);
      } else {
        checkExpr(r.errorExpr, callerErrorType, curCtx);
      }
      curCtx = narrowCondition(r.condition, curCtx).elseCtx;
    } else {
      const lookup = lookupCallable(curCtx.area, curCtx.program, pe.target);
      if (lookup.entry === undefined) {
        diag(curCtx, lookup.code ?? 'E201', pe.target.span, lookup.error ?? `Unknown check "${qnameText(pe.target)}".`);
        for (const a of pe.args) synthExpr(a, curCtx);
        continue;
      }
      const cEntry = lookup.entry;
      if (cEntry.kind !== 'check') {
        diag(curCtx, 'E205', pe.target.span, `"check" statement requires a check declaration, got ${cEntry.kind} "${cEntry.name}".`);
        for (const a of pe.args) synthExpr(a, curCtx);
        continue;
      }
      if (cEntry.area !== curCtx.area.areaName && !curCtx.area.readsAreas.has(cEntry.area)) {
        diag(curCtx, 'E220', pe.target.span, `Cannot call check "${cEntry.area}::${cEntry.name}" without "reads ${cEntry.area}".`);
      }
      if (pe.args.length !== cEntry.params.length) {
        diag(curCtx, 'E205', pe.span, `Check "${cEntry.name}" expects ${cEntry.params.length} argument(s), got ${pe.args.length}.`);
        for (const a of pe.args) synthExpr(a, curCtx);
      } else {
        for (let i = 0; i < pe.args.length; i++) checkExpr(pe.args[i]!, cEntry.params[i]!.type, curCtx);
      }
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
  const ctx = makeBaseContext(area, program, diags, mode, {
    enforceToListOrd: kind === 'effect' || decl.isPub === true,
    onMatchExpr,
  });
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
