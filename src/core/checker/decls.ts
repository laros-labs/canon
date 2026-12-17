import type {
  AssumeDecl,
  InvariantDecl,
  RuleDecl,
  StateDecl,
  TypeDecl,
} from '../ast.ts';
import type { Diagnostic } from '../diagnostics.ts';
import type { AreaEnv, ProgramEnv } from '../env.ts';
import {
  checkExpr,
  checkOutcome,
  diag,
  makeBaseContext,
  narrowCondition,
} from '../expr.ts';
import { refinementSamplingDiagnostic } from '../canon_core.rules.canon.ts';
import { isDirectLinearIntBoundsPredicate } from '../ir/canonical.ts';
import { withTypeParams } from '../resolver/generics.ts';
import { unwrapType } from '../types.ts';
import type { OnMatchExpr } from './shared.ts';

export function checkTypeAliasWhere(
  decl: TypeDecl,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  onMatchExpr: OnMatchExpr,
): void {
  if (decl.def.kind !== 'alias' || decl.def.where === undefined) return;
  const entry = area.types.get(decl.name.name);
  if (entry === undefined) return;
  const selfType = unwrapType(entry.semType);
  const ctx = makeBaseContext(area, program, diags, 'refinement', { selfType, onMatchExpr });

  checkExpr(decl.def.where, { kind: 'bool' }, ctx);

  const baseIsInt =
    selfType.kind === 'int' ||
    selfType.kind === 'timestamp' ||
    selfType.kind === 'duration' ||
    (selfType.kind === 'refined' && selfType.base === 'int');
  if (refinementSamplingDiagnostic(baseIsInt, isDirectLinearIntBoundsPredicate(decl.def.where)) === 'W309') {
    diag(
      ctx,
      'W309',
      decl.def.where.span,
      `Refinement predicate on "${decl.name.name}" falls back to filter sampling and may starve fast-check.`,
      'warning',
    );
  }
}

export function checkStateDecl(
  decl: StateDecl,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  onMatchExpr: OnMatchExpr,
): void {
  const ctx = makeBaseContext(area, program, diags, 'state_init', { onMatchExpr });
  for (const f of decl.fields) {
    const sf = area.stateFields.get(f.name.name);
    const expected = sf?.type ?? { kind: 'error' as const };
    checkExpr(f.init, expected, ctx);
  }
}

export function checkRuleDecl(
  decl: RuleDecl,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  onMatchExpr: OnMatchExpr,
): void {
  const entry = area.callables.get(decl.name.name);
  if (entry === undefined || entry.kind !== 'rule') return;
  const ctx = makeBaseContext(
    area,
    program,
    diags,
    entry.purity === 'state_reader' ? 'state_rule' : 'pure_rule',
    { onMatchExpr },
  );
  for (const p of entry.params) {
    ctx.locals.set(p.name, p.type);
  }

  withTypeParams(area, entry.typeParams, () => {
    if (decl.body.kind === 'expr') {
      checkExpr(decl.body.expr, entry.returnType, ctx);
      return;
    }

    let curCtx = ctx;
    for (const sk of decl.body.skips) {
      checkExpr(sk.condition, { kind: 'bool' }, curCtx);
      curCtx = narrowCondition(sk.condition, curCtx).elseCtx;
    }
    for (const wh of decl.body.whens) {
      checkExpr(wh.condition, { kind: 'bool' }, curCtx);
      const { thenCtx, elseCtx } = narrowCondition(wh.condition, curCtx);
      checkOutcome(wh.outcome, entry.returnType, thenCtx);
      curCtx = elseCtx;
    }
    if (decl.body.otherwise !== undefined) {
      checkOutcome(decl.body.otherwise, entry.returnType, curCtx);
    }
  });
}

function checkBoolDecl(
  decl: AssumeDecl | InvariantDecl,
  mode: 'assume' | 'invariant',
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  onMatchExpr: OnMatchExpr,
): void {
  const ctx = makeBaseContext(area, program, diags, mode, { onMatchExpr });
  checkExpr(decl.expr, { kind: 'bool' }, ctx);
}

export function checkAssumeDecl(
  decl: AssumeDecl,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  onMatchExpr: OnMatchExpr,
): void {
  checkBoolDecl(decl, 'assume', area, program, diags, onMatchExpr);
}

export function checkInvariantDecl(
  decl: InvariantDecl,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  onMatchExpr: OnMatchExpr,
): void {
  checkBoolDecl(decl, 'invariant', area, program, diags, onMatchExpr);
}
