import type { LawDecl } from '../ast.ts';
import type { Diagnostic } from '../diagnostics.ts';
import { addDiag, resolveTypeExpr, type AreaEnv, type CallableEntry, type ProgramEnv } from '../env.ts';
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
import { containsNeverType, formatSemType, isSubtype, lub, unwrapType, type SemType } from '../types.ts';
import type { OnMatchExpr } from './shared.ts';

type TaggedCallable = Extract<CallableEntry, { kind: 'action' | 'query' }>;

function callableOutcomeType(c: TaggedCallable): SemType {
  return c.errorType.kind !== 'never' ? { kind: 'result', ok: c.returnType, err: c.errorType } : c.returnType;
}

export function checkLawDecl(
  decl: LawDecl,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  onMatchExpr: OnMatchExpr,
): void {
  for (const a of decl.adapters) {
    if (!area.adapters.has(a.name)) {
      addDiag(diags, 'E201', area.file, a.span, `Unknown adapter "${a.name}" in law "${decl.name.name}".`, { area: area.areaName });
    }
  }

  const tagSet = new Set(decl.tagTargets.map((t) => t.name));
  const matchedTagCallables: TaggedCallable[] = [];
  for (const c of area.callables.values()) {
    if ((c.kind === 'action' || c.kind === 'query') && c.tags.some((t) => tagSet.has(t))) {
      matchedTagCallables.push(c);
    }
  }
  for (const tg of decl.tagTargets) {
    const anyForTag = [...area.callables.values()].some(
      (c) => (c.kind === 'action' || c.kind === 'query') && c.tags.includes(tg.name),
    );
    if (!anyForTag) {
      addDiag(diags, 'E201', area.file, tg.span, `Tag "@${tg.name}" on law "${decl.name.name}" does not match any action or query in area "${area.areaName}".`, { area: area.areaName });
    }
  }

  const lawMode: CheckContext['mode'] =
    decl.mode === 'pure' ? 'law_pure' : decl.mode === 'any' ? 'law_any' : 'law_reachable';

  let hasStep = false;
  let hasStateParam = false;
  for (const q of decl.quantifiers) {
    if (q.kind === 'step') hasStep = true;
    if (q.kind === 'vars' && q.domain.kind === 'state') hasStateParam = true;
  }

  if (decl.mode === 'pure' && hasStep) {
    addDiag(diags, 'E213', area.file, decl.name.span, `Pure law "${decl.name.name}" cannot quantify over "step".`, { area: area.areaName });
  }
  if (decl.mode === 'pure' && hasStateParam) {
    addDiag(diags, 'E212', area.file, decl.name.span, `Pure law "${decl.name.name}" cannot quantify over "state".`, { area: area.areaName });
  }
  if (decl.mode === 'reachable' && hasStateParam) {
    addDiag(diags, 'E205', area.file, decl.name.span, `Reachable law "${decl.name.name}" cannot quantify explicitly over "state" variables; use [any].`, { area: area.areaName });
  }

  const ctx = cloneContext(makeBaseContext(area, program, diags, lawMode, { onMatchExpr }), {
    hasStepQuantifier: hasStep,
    hasExplicitStateParam: hasStateParam,
  });

  for (const q of decl.quantifiers) {
    if (q.kind === 'vars') {
      let varT: SemType = { kind: 'error' };
      if (q.domain.kind === 'state') varT = { kind: 'state' };
      else if (q.domain.kind === 'permutation') {
        const permT = unwrapType(synthExpr(q.domain.expr, ctx));
        if (permT.kind === 'list' || permT.kind === 'set') varT = { kind: 'list', elem: permT.elem };
        else if (permT.kind !== 'error') {
          diag(ctx, 'E205', q.domain.expr.span, `"permutation(...)" requires a List or Set, got ${formatSemType(permT)}.`);
        }
      } else {
        varT = resolveTypeExpr(area, program, q.domain.type, diags);
        if (decl.mode === 'pure' && unwrapType(varT).kind === 'entity') {
          diag(ctx, 'E212', q.domain.type.span, `Pure law cannot quantify over live entity "${formatSemType(varT)}".`);
        }
      }
      for (const n of q.names) bindLocal(ctx, n, varT, 'Law quantifier');
    } else if (q.action !== undefined) {
      const actEntry = area.callables.get(q.action.name) ?? area.importedCallables.get(q.action.name);
      if (actEntry === undefined) {
        diag(ctx, 'E201', q.action.span, `Unknown action or query "${q.action.name}" in law step.`);
      } else if (actEntry.kind !== 'action' && actEntry.kind !== 'query') {
        diag(ctx, 'E205', q.action.span, `"step" target "${q.action.name}" must be an action or query.`);
      } else {
        if (decl.tagTargets.length > 0 && !actEntry.tags.some((t) => tagSet.has(t))) {
          diag(ctx, 'E205', q.action.span, `"step" target "${q.action.name}" does not carry any @tag listed on law "${decl.name.name}".`);
        }
        const sps = q.stepParams ?? [];
        if (q.stepParams !== undefined && sps.length !== actEntry.params.length) {
          diag(ctx, 'E205', q.span, `${actEntry.kind === 'query' ? 'Query' : 'Action'} "${actEntry.name}" expects ${actEntry.params.length} argument(s), got ${sps.length}.`);
        }
        for (let i = 0; i < sps.length; i++) {
          const sp = sps[i]!;
          const pType = actEntry.params[i]?.type ?? { kind: 'error' as const };
          if (sp.type !== undefined) {
            const annT = resolveTypeExpr(area, program, sp.type, diags);
            if (pType.kind !== 'error' && annT.kind !== 'error' && !isSubtype(pType, annT)) {
              diag(ctx, 'E205', sp.span, `Step parameter "${sp.name.name}" annotation ${formatSemType(annT)} is incompatible with ${formatSemType(pType)}.`);
            }
            bindLocal(ctx, sp.name, annT, 'Step argument');
          } else {
            bindLocal(ctx, sp.name, pType, 'Step argument');
          }
        }
        if (q.resultVar !== undefined) {
          bindLocal(ctx, q.resultVar, callableOutcomeType(actEntry), 'Step result');
        }
      }
    } else {
      const sps = q.stepParams;
      if (sps !== undefined) {
        if (decl.tagTargets.length === 0) {
          diag(ctx, 'E205', q.span, `Unnamed "step(...)" parameter list requires an "on @tag" target on law "${decl.name.name}".`);
        }
        for (let i = 0; i < sps.length; i++) {
          const sp = sps[i]!;
          const annT = sp.type !== undefined ? resolveTypeExpr(area, program, sp.type, diags) : undefined;
          let joined: SemType = annT ?? { kind: 'never' };
          for (const mc of matchedTagCallables) {
            if (i >= mc.params.length) {
              diag(ctx, 'E205', sp.span, `Tagged ${mc.kind} "${mc.name}" has ${mc.params.length} parameter(s), fewer than step parameter "${sp.name.name}" at position ${i + 1}.`);
              joined = { kind: 'error' };
              break;
            }
            const pt = mc.params[i]!.type;
            if (annT !== undefined) {
              if (pt.kind !== 'error' && annT.kind !== 'error' && !isSubtype(pt, annT)) {
                diag(ctx, 'E205', sp.span, `Tagged ${mc.kind} "${mc.name}" parameter ${i + 1} (${formatSemType(pt)}) is incompatible with ${formatSemType(annT)}.`);
              }
            } else {
              const j = lub(joined, pt);
              if (j === null) {
                diag(ctx, 'E205', sp.span, `Tagged callables have incompatible parameter types at position ${i + 1}: ${formatSemType(joined)} and ${formatSemType(pt)}.`);
                joined = { kind: 'error' };
                break;
              }
              joined = j;
            }
          }
          bindLocal(ctx, sp.name, joined.kind === 'never' ? { kind: 'error' } : joined, 'Step argument');
        }
      }
      if (q.resultVar !== undefined) {
        let resType: SemType = { kind: 'any_result' };
        if (decl.tagTargets.length > 0 && matchedTagCallables.length > 0) {
          let acc: SemType = callableOutcomeType(matchedTagCallables[0]!);
          let okAll = true;
          for (let i = 1; i < matchedTagCallables.length; i++) {
            const j = lub(acc, callableOutcomeType(matchedTagCallables[i]!));
            if (j === null) { okAll = false; break; }
            acc = j;
          }
          if (okAll && !containsNeverType(acc)) resType = acc;
        }
        bindLocal(ctx, q.resultVar, resType, 'Step result');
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
