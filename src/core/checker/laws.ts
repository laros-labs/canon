import type { Expr, LawDecl } from '../ast.ts';
import { visitExpr } from '../ast-visit.ts';
import type { Diagnostic } from '../diagnostics.ts';
import { addDiag, fileForSpan, resolveTypeExpr, type AreaEnv, type CallableEntry, type ProgramEnv } from '../env.ts';
import { bindLocal, checkExpr, cloneContext, diag, makeBaseContext, narrowCondition, synthExpr, type CheckContext } from '../expr.ts';
import {
  callableOutcomeType,
  containsNeverType,
  finiteCardinality,
  formatSemType,
  isSubtype,
  lub,
  unwrapType,
  type SemType,
} from '../types.ts';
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

export function checkLawDecl(decl: LawDecl, area: AreaEnv, program: ProgramEnv, diags: Diagnostic[], onMatchExpr: OnMatchExpr): void {
  const lawFile = fileForSpan(area, decl.name.span);
  for (const a of decl.adapters) {
    if (!area.adapters.has(a.name)) {
      addDiag(diags, 'E201', lawFile, a.span, `Unknown adapter "${a.name}" in law "${decl.name.name}".`, { area: area.areaName });
    }
  }

  const tagSet = new Set(decl.tagTargets.map(t => t.name));
  const matchedTagCallables: TaggedCallable[] = [];
  for (const c of area.callables.values()) {
    if ((c.kind === 'action' || c.kind === 'query') && c.tags.some(t => tagSet.has(t))) {
      matchedTagCallables.push(c);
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

  const lawMode: CheckContext['mode'] = decl.mode === 'pure' ? 'law_pure' : decl.mode === 'any' ? 'law_any' : 'law_reachable';

  let hasStep = false;
  let hasStateParam = false;
  for (const q of decl.quantifiers) {
    if (q.kind === 'step') hasStep = true;
    if (q.kind === 'vars' && q.domain.kind === 'state') hasStateParam = true;
  }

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
      const actEntry = area.callables.get(q.action.name) ?? area.importedCallables.get(q.action.name);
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
          if (sp.type !== undefined) {
            const annT = resolveTypeExpr(area, program, sp.type, diags);
            if (pType.kind !== 'error' && annT.kind !== 'error' && !isSubtype(pType, annT)) {
              diag(
                ctx,
                'E205',
                sp.span,
                `Step parameter "${sp.name.name}" annotation ${formatSemType(annT)} is incompatible with ${formatSemType(pType)}.`,
              );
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
        let resType: SemType = { kind: 'any_result' };
        if (decl.tagTargets.length > 0 && matchedTagCallables.length > 0) {
          let acc: SemType = callableOutcomeType(matchedTagCallables[0]!);
          let okAll = true;
          for (let i = 1; i < matchedTagCallables.length; i++) {
            const j = lub(acc, callableOutcomeType(matchedTagCallables[i]!));
            if (j === null) {
              okAll = false;
              break;
            }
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
  checkLawQuantifierCartesian(decl, valueQuantifiers, hasStep, hasStateParam, area, diags);
}
