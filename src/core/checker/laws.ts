import type { Expr, LawDecl } from '../ast.ts';
import { visitExpr } from '../ast-visit.ts';
import type { Diagnostic } from '../diagnostics.ts';
import { addDiag, fileForSpan, resolveTypeExpr, type AreaEnv, type CallableEntry, type ProgramEnv } from '../env.ts';
import { bindLocal, checkExpr, cloneContext, diag, makeBaseContext, narrowCondition, synthExpr, type CheckContext } from '../expr.ts';
import {
  callableOutcomeType,
  finiteCardinality,
  formatSemType,
  isSubtype,
  lub,
  unwrapType,
  type SemType,
} from '../types.ts';
import { computeJoinedStepResultType, lookupLawStepCallable, resolveLawHeaderInfo, resolveStepParamAnnotation } from '../ir/params.ts';
import type { OnMatchExpr } from './shared.ts';

type TaggedCallable = Extract<CallableEntry, { kind: 'action' | 'query' }>;

interface ValueQuantifier {
  readonly name: string;
  readonly type: SemType;
}

function collectConjuncts(expr: Expr, out: Expr[]): void {
  let cur = expr;
  while (cur.kind === 'paren' || cur.kind === 'labeled') {
    cur = cur.kind === 'paren' ? cur.inner : cur.expr;
  }
  if (cur.kind === 'binary' && cur.op === 'and') {
    collectConjuncts(cur.left, out);
    collectConjuncts(cur.right, out);
    return;
  }
  out.push(cur);
}

function checkLawQuantifierCartesian(
  decl: LawDecl,
  valueQuantifiers: readonly ValueQuantifier[],
  hasStep: boolean,
  hasStateParam: boolean,
  area: AreaEnv,
  diags: Diagnostic[],
): void {
  if (hasStep || hasStateParam) return;
  const finiteVars: { readonly name: string; readonly card: number }[] = [];
  for (const v of valueQuantifiers) {
    if (v.type.kind === 'error') continue;
    const card = finiteCardinality(v.type);
    if (card !== null) finiteVars.push({ name: v.name, card });
  }
  if (finiteVars.length < 2) return;

  const prod = finiteVars.reduce((acc, v) => acc * v.card, 1);
  if (decl.where === undefined) {
    const conjuncts: Expr[] = [];
    collectConjuncts(decl.body, conjuncts);
    const indexByName = new Map(finiteVars.map((v, i) => [v.name, i]));
    const parent = finiteVars.map((_, i) => i);
    const find = (x: number): number => {
      while (parent[x] !== x) {
        parent[x] = parent[parent[x]!]!;
        x = parent[x]!;
      }
      return x;
    };
    const union = (a: number, b: number): void => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent[rb] = ra;
    };

    for (const conj of conjuncts) {
      const touched: number[] = [];
      visitExpr(conj, n => {
        if (n.kind === 'ref' && n.name.segments.length === 1) {
          const idx = indexByName.get(n.name.segments[0]!.name);
          if (idx !== undefined) touched.push(idx);
        }
      });
      if (touched.length >= 2) {
        const first = touched[0]!;
        for (let i = 1; i < touched.length; i++) union(first, touched[i]!);
      }
    }

    const byRoot = new Map<number, string[]>();
    for (let i = 0; i < finiteVars.length; i++) {
      const r = find(i);
      let group = byRoot.get(r);
      if (group === undefined) {
        group = [];
        byRoot.set(r, group);
      }
      group.push(finiteVars[i]!.name);
    }
    const components = [...byRoot.values()];
    if (components.length >= 2 && prod > 256) {
      const groups = components.map(c => c.join(', ')).join(') x (');
      addDiag(
        diags,
        'W415',
        fileForSpan(area, decl.name.span),
        decl.name.span,
        `Law "${decl.name.name}" combines independent quantifier groups (${groups}) into a ${prod}-tuple Cartesian product; split into separate laws.`,
        { area: area.areaName },
      );
      return;
    }
  }

  if (prod > 1024) {
    addDiag(
      diags,
      'W415',
      fileForSpan(area, decl.name.span),
      decl.name.span,
      `Law "${decl.name.name}" has a ${prod}-tuple finite quantifier Cartesian product (> 1024); runtime will sample jointly or consider splitting.`,
      { area: area.areaName },
    );
  }
}

function checkLawTagTargets(decl: LawDecl, area: AreaEnv, lawFile: string, diags: Diagnostic[]): void {
  for (const a of decl.adapters) {
    if (!area.adapters.has(a.name)) {
      addDiag(diags, 'E201', lawFile, a.span, `Unknown adapter "${a.name}" in law "${decl.name.name}".`, { area: area.areaName });
    }
  }
  for (const tg of decl.tagTargets) {
    const anyForTag = [...area.callables.values()].some(c => (c.kind === 'action' || c.kind === 'query') && c.tags.includes(tg.name));
    if (!anyForTag) {
      addDiag(
        diags,
        'E201',
        lawFile,
        tg.span,
        `Tag "@${tg.name}" on law "${decl.name.name}" does not match any action or query in area "${area.areaName}".`,
        { area: area.areaName },
      );
    }
  }
}

function checkLawQuantifierList(
  decl: LawDecl,
  tagSet: ReadonlySet<string>,
  matchedTagCallables: readonly TaggedCallable[],
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  ctx: CheckContext,
  valueQuantifiers: ValueQuantifier[],
): void {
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
        if (q.domain.kind === 'type') {
          for (const n of q.names) valueQuantifiers.push({ name: n.name, type: varT });
        }
      }
      for (const n of q.names) bindLocal(ctx, n, varT, 'Law quantifier');
    } else if (q.action !== undefined) {
      const actEntry = lookupLawStepCallable(area, q.action.name);
      if (actEntry === undefined) {
        diag(ctx, 'E201', q.action.span, `Unknown action or query "${q.action.name}" in law step.`);
      } else if (actEntry.kind !== 'action' && actEntry.kind !== 'query') {
        diag(ctx, 'E205', q.action.span, `"step" target "${q.action.name}" must be an action or query.`);
      } else {
        if (decl.tagTargets.length > 0 && !actEntry.tags.some(t => tagSet.has(t))) {
          diag(ctx, 'E205', q.action.span, `"step" target "${q.action.name}" does not carry any @tag listed on law "${decl.name.name}".`);
        }
        const sps = q.stepParams ?? [];
        if (q.stepParams !== undefined && sps.length !== actEntry.params.length) {
          diag(
            ctx,
            'E205',
            q.span,
            `${actEntry.kind === 'query' ? 'Query' : 'Action'} "${actEntry.name}" expects ${actEntry.params.length} argument(s), got ${sps.length}.`,
          );
        }
        for (let i = 0; i < sps.length; i++) {
          const sp = sps[i]!;
          const pType = actEntry.params[i]?.type ?? { kind: 'error' as const };
          const boundT = resolveStepParamAnnotation(sp, pType, area, program, diags);
          if (sp.type !== undefined && pType.kind !== 'error' && boundT.kind !== 'error' && !isSubtype(pType, boundT)) {
            diag(
              ctx,
              'E205',
              sp.span,
              `Step parameter "${sp.name.name}" annotation ${formatSemType(boundT)} is incompatible with ${formatSemType(pType)}.`,
            );
          }
          bindLocal(ctx, sp.name, boundT, 'Step argument');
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
              diag(
                ctx,
                'E205',
                sp.span,
                `Tagged ${mc.kind} "${mc.name}" has ${mc.params.length} parameter(s), fewer than step parameter "${sp.name.name}" at position ${i + 1}.`,
              );
              joined = { kind: 'error' };
              break;
            }
            const pt = mc.params[i]!.type;
            if (annT !== undefined) {
              if (pt.kind !== 'error' && annT.kind !== 'error' && !isSubtype(pt, annT)) {
                diag(
                  ctx,
                  'E205',
                  sp.span,
                  `Tagged ${mc.kind} "${mc.name}" parameter ${i + 1} (${formatSemType(pt)}) is incompatible with ${formatSemType(annT)}.`,
                );
              }
            } else {
              const j = lub(joined, pt);
              if (j === null) {
                diag(
                  ctx,
                  'E205',
                  sp.span,
                  `Tagged callables have incompatible parameter types at position ${i + 1}: ${formatSemType(joined)} and ${formatSemType(pt)}.`,
                );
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
        const resType: SemType =
          decl.tagTargets.length > 0 && matchedTagCallables.length > 0
            ? computeJoinedStepResultType(matchedTagCallables.map(callableOutcomeType))
            : { kind: 'any_result' };
        bindLocal(ctx, q.resultVar, resType, 'Step result');
      }
    }
  }
}

export function checkLawDecl(decl: LawDecl, area: AreaEnv, program: ProgramEnv, diags: Diagnostic[], onMatchExpr: OnMatchExpr): void {
  const lawFile = fileForSpan(area, decl.name.span);
  checkLawTagTargets(decl, area, lawFile, diags);
  const { tagSet, matchedTagCallables: matchedTagCallablesRaw, hasStep, hasStateParam } = resolveLawHeaderInfo(decl, area);
  const matchedTagCallables: TaggedCallable[] = matchedTagCallablesRaw;
  const lawMode: CheckContext['mode'] = decl.mode === 'pure' ? 'law_pure' : decl.mode === 'any' ? 'law_any' : 'law_reachable';

  if (decl.mode === 'pure' && hasStep) {
    addDiag(diags, 'E213', lawFile, decl.name.span, `Pure law "${decl.name.name}" cannot quantify over "step".`, { area: area.areaName });
  }
  if (decl.mode === 'pure' && hasStateParam) {
    addDiag(diags, 'E212', lawFile, decl.name.span, `Pure law "${decl.name.name}" cannot quantify over "state".`, { area: area.areaName });
  }
  if (decl.mode === 'reachable' && hasStateParam) {
    addDiag(
      diags,
      'E205',
      lawFile,
      decl.name.span,
      `Reachable law "${decl.name.name}" cannot quantify explicitly over "state" variables; use [any].`,
      { area: area.areaName },
    );
  }

  const ctx = cloneContext(makeBaseContext(area, program, diags, lawMode, { onMatchExpr }), {
    hasStepQuantifier: hasStep,
    hasExplicitStateParam: hasStateParam,
  });

  const valueQuantifiers: ValueQuantifier[] = [];
  checkLawQuantifierList(decl, tagSet, matchedTagCallables, area, program, diags, ctx, valueQuantifiers);

  let bodyCtx = ctx;
  if (decl.where !== undefined) {
    checkExpr(decl.where, { kind: 'bool' }, ctx);
    bodyCtx = narrowCondition(decl.where, ctx).thenCtx;
  }
  checkExpr(decl.body, { kind: 'bool' }, bodyCtx);
  checkLawQuantifierCartesian(decl, valueQuantifiers, hasStep, hasStateParam, area, diags);
}
