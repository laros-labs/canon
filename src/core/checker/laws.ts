import type { LawDecl } from '../ast.ts';
import type { Diagnostic } from '../diagnostics.ts';
import {
  addDiag,
  resolveTypeExpr,
  type AreaEnv,
  type ProgramEnv,
} from '../env.ts';
import {
  bindLocal,
  checkExpr,
  cloneContext,
  diag,
  makeBaseContext,
  narrowCondition,
  synthExpr,
  type CheckContext,
} from '../expr.ts';
import { formatSemType, unwrapType, type SemType } from '../types.ts';
import type { OnMatchExpr } from './shared.ts';

export function checkLawDecl(
  decl: LawDecl,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  onMatchExpr: OnMatchExpr,
): void {
  for (const a of decl.adapters) {
    if (!area.adapters.has(a.name)) {
      addDiag(
        diags,
        'E201',
        area.file,
        a.span,
        `Unknown adapter "${a.name}" in law "${decl.name.name}".`,
        { area: area.areaName },
      );
    }
  }

  const lawMode: CheckContext['mode'] =
    decl.mode === 'pure'
      ? 'law_pure'
      : decl.mode === 'any'
        ? 'law_any'
        : 'law_reachable';

  let hasStep = false;
  let hasStateParam = false;
  for (const q of decl.quantifiers) {
    if (q.kind === 'step') hasStep = true;
    if (q.kind === 'vars' && q.domain.kind === 'state') hasStateParam = true;
  }

  if (decl.mode === 'pure' && hasStep) {
    addDiag(
      diags,
      'E213',
      area.file,
      decl.name.span,
      `Pure law "${decl.name.name}" cannot quantify over "step".`,
      { area: area.areaName },
    );
  }
  if (decl.mode === 'pure' && hasStateParam) {
    addDiag(
      diags,
      'E212',
      area.file,
      decl.name.span,
      `Pure law "${decl.name.name}" cannot quantify over "state".`,
      { area: area.areaName },
    );
  }
  if (decl.mode === 'reachable' && hasStateParam) {
    addDiag(
      diags,
      'E205',
      area.file,
      decl.name.span,
      `Reachable law "${decl.name.name}" cannot quantify explicitly over "state" variables; use [any].`,
      { area: area.areaName },
    );
  }

  const ctx = cloneContext(
    makeBaseContext(area, program, diags, lawMode, { onMatchExpr }),
    {
      hasStepQuantifier: hasStep,
      hasExplicitStateParam: hasStateParam,
    },
  );

  for (const q of decl.quantifiers) {
    if (q.kind === 'vars') {
      let varT: SemType = { kind: 'error' };
      if (q.domain.kind === 'state') {
        varT = { kind: 'state' };
      } else if (q.domain.kind === 'permutation') {
        const permT = unwrapType(synthExpr(q.domain.expr, ctx));
        if (permT.kind === 'list' || permT.kind === 'set') {
          varT = { kind: 'list', elem: permT.elem };
        } else if (permT.kind !== 'error') {
          diag(
            ctx,
            'E205',
            q.domain.expr.span,
            `"permutation(...)" requires a List or Set, got ${formatSemType(permT)}.`,
          );
        }
      } else {
        varT = resolveTypeExpr(area, program, q.domain.type, diags);
        if (decl.mode === 'pure' && unwrapType(varT).kind === 'entity') {
          diag(
            ctx,
            'E212',
            q.domain.type.span,
            `Pure law cannot quantify over live entity "${formatSemType(varT)}".`,
          );
        }
      }
      for (const n of q.names) {
        bindLocal(ctx, n, varT, 'Law quantifier');
      }
    } else {
      if (q.action !== undefined) {
        const actEntry =
          area.callables.get(q.action.name) ?? area.importedCallables.get(q.action.name);
        if (actEntry === undefined) {
          diag(ctx, 'E201', q.action.span, `Unknown action "${q.action.name}" in law step.`);
        } else if (actEntry.kind !== 'action') {
          diag(ctx, 'E205', q.action.span, `"step" target "${q.action.name}" must be an action.`);
        } else {
          const argNodes = q.args ?? [];
          if (argNodes.length !== actEntry.params.length) {
            diag(
              ctx,
              'E205',
              q.span,
              `Action "${actEntry.name}" expects ${actEntry.params.length} argument(s), got ${argNodes.length}.`,
            );
          }
          for (let i = 0; i < argNodes.length; i++) {
            const pType = actEntry.params[i]?.type ?? { kind: 'error' as const };
            bindLocal(ctx, argNodes[i]!, pType, 'Step argument');
          }
          if (q.resultVar !== undefined) {
            const resType: SemType =
              actEntry.errorType.kind !== 'never'
                ? { kind: 'result', ok: actEntry.returnType, err: actEntry.errorType }
                : actEntry.returnType;
            bindLocal(ctx, q.resultVar, resType, 'Step result');
          }
        }
      } else if (q.resultVar !== undefined) {
        bindLocal(ctx, q.resultVar, { kind: 'any_result' }, 'Step result');
      }
    }
  }

  let bodyCtx = ctx;
  if (decl.where !== undefined) {
    checkExpr(decl.where, { kind: 'bool' }, ctx);
    bodyCtx = narrowCondition(decl.where, ctx).thenCtx;
  }
  checkExpr(decl.body, { kind: 'bool' }, bodyCtx);
}
