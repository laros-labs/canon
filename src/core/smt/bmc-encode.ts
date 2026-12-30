/**
 * Pure Core SMT-LIB2 bounded model checking encoder for `ReachTraceQuestion`.
 *
 * Zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { AreaEnv } from "../env.ts";
import { getOrLowerArea } from "../ir/lower.ts";
import type { IrAction, IrArea } from "../ir/types.ts";
import type { RuntimeState } from "../runtime/types.ts";
import { unwrapType } from "../types.ts";
import type { ReachTraceQuestion } from "../verification/types.ts";
import type {
  BmcActionPlan,
  BmcEncodeResult,
  BmcQuantifierPlan,
  BmcSymVal,
  BmcTypeLayout,
} from "./bmc-types.ts";
import { createBmcWriteTracker, encodeEffects, lowerRefinedBindings } from "./bmc-effects.ts";
import { lowerExpr } from "./bmc-expr.ts";
import { sumBoolTerms } from "./sexpr.ts";
import { selectSmtLogicName } from "./types.ts";
import {
  appendRefinementConstraints,
  canonValueToSym,
  declareLayout,
  layoutDomainConstraints,
  lowerTypeLayout,
  resolveBound,
  smtAnd,
  smtId,
  smtInt,
  smtOr,
  stateFieldKey,
  stateSymStem,
  symEq,
  symIte,
  type BmcCtx,
  type EntityStepFrame,
  type Res,
  type StepEnv,
} from "./bmc-layout.ts";

function initStateForArea(
  areaEnv: AreaEnv,
  irArea: IrArea,
  runtimeInit: RuntimeState | undefined,
  stateVars0: Map<string, BmcSymVal>,
  ctx: BmcCtx,
  question: ReachTraceQuestion,
): Res<void> {
  for (const sf of irArea.stateFields) {
    const key = stateFieldKey(areaEnv.areaName, sf.name);
    const meta = ctx.stateFields.get(key)!;
    const v0 = stateVars0.get(key)!;
    if (runtimeInit !== undefined && runtimeInit.state.has(sf.name)) {
      const sym = canonValueToSym(runtimeInit.state.get(sf.name)!, meta.layout);
      if (!sym.ok) return sym;
      ctx.asserts.push(`(assert ${symEq(v0, sym.value)})`);
    } else {
      const initEnv: StepEnv = { t: 0, stateVars: stateVars0, entities: new Map(), locals: new Map() };
      const initVal = lowerExpr(sf.init, initEnv, ctx, question);
      if (!initVal.ok) return initVal;
      ctx.asserts.push(`(assert ${symEq(v0, initVal.value)})`);
    }
  }
  return { ok: true, value: undefined };
}

function cloneEntityFrames(
  frames: ReadonlyMap<string, EntityStepFrame>,
): Map<string, EntityStepFrame> {
  const out = new Map<string, EntityStepFrame>();
  for (const [entName, frame] of frames) {
    out.set(entName, {
      live: [...frame.live],
      fields: new Map([...frame.fields].map(([fn, arr]) => [fn, [...arr]])),
      nextId: frame.nextId,
    });
  }
  return out;
}

/** Encodes a `ReachTraceQuestion` for exact horizon `k` into a standalone SMT-LIB2 query. */
export function encodeReachTraceStep(
  question: ReachTraceQuestion,
  horizon: number,
  defaultAtoms = 4,
): BmcEncodeResult {
  const ctx: BmcCtx = {
    area: question.area,
    irArea: question.irArea,
    program: question.program,
    defaultAtoms: Math.max(1, defaultAtoms),
    bounds: {},
    entitySlotCounts: new Map(),
    decls: [],
    asserts: [],
    querySymbols: [],
    entityPools: new Map(),
    stateFields: new Map(),
    usesStrings: false,
    usesNonlinearInt: false,
    tmpSeq: 0,
  };

  // Precompute per-entity capacity bounds and monotonic slot counts before lowering any layouts.
  const entityMetaList: { name: string; area: string; bound: number; slotCount: number; semType: Extract<ReturnType<typeof unwrapType>, { kind: 'entity' }> }[] = [];
  for (const [tName, tEntry] of question.area.types) {
    const u = unwrapType(tEntry.semType);
    if (u.kind !== 'entity' || tEntry.area !== question.area.areaName) continue;
    const rtPool = question.initialState?.entities.get(tName);
    if (rtPool !== undefined && rtPool.nextId < 1) {
      return { ok: false, reason: `Initial state has invalid nextId ${rtPool.nextId} for entity "${tName}".` };
    }
    const declBound =
      tEntry.decl.kind === 'EntityDecl' && tEntry.decl.bound !== undefined
        ? Math.max(1, Number(tEntry.decl.bound.value))
        : undefined;
    const bound = resolveBound(tName, question, ctx.defaultAtoms, rtPool?.bound ?? declBound);
    let maxCreatesPerStep = 0;
    for (const act of question.irArea.actions) {
      let c = 0;
      for (const pe of act.preEffects) {
        if (pe.kind === 'create' && pe.entityName === tName) c++;
      }
      if (c > maxCreatesPerStep) maxCreatesPerStep = c;
    }
    const initMaxId = rtPool ? Math.max(rtPool.nextId - 1, 0, ...rtPool.live.keys()) : 0;
    const slotCount = Math.max(bound, initMaxId + horizon * maxCreatesPerStep);
    ctx.bounds[tName] = bound;
    ctx.entitySlotCounts.set(tName, slotCount);
    entityMetaList.push({ name: tName, area: tEntry.area, bound, slotCount, semType: u });
  }

  const trackedAreas: { readonly areaEnv: AreaEnv; readonly irArea: IrArea; readonly isLocal: boolean }[] = [];
  for (const depName of question.area.transitiveReadsAreas) {
    const depArea = question.program.areas.get(depName);
    if (!depArea) continue;
    trackedAreas.push({ areaEnv: depArea, irArea: getOrLowerArea(depArea, question.program), isLocal: false });
  }
  trackedAreas.push({ areaEnv: question.area, irArea: question.irArea, isLocal: true });

  for (const entry of trackedAreas) {
    for (const sf of entry.irArea.stateFields) {
      const l = lowerTypeLayout(sf.type, ctx, question);
      if (!l.ok) return l;
      ctx.stateFields.set(stateFieldKey(entry.areaEnv.areaName, sf.name), {
        area: entry.areaEnv.areaName,
        field: sf.name,
        layout: l.value,
      });
    }
  }

  for (const em of entityMetaList) {
    const fields: { name: string; layout: BmcTypeLayout }[] = [];
    for (const [fn, fi] of em.semType.fields) {
      const fl = lowerTypeLayout(fi.type, ctx, question);
      if (!fl.ok) return fl;
      fields.push({ name: fn, layout: fl.value });
    }
    ctx.entityPools.set(em.name, { name: em.name, area: em.area, bound: em.bound, slotCount: em.slotCount, fields });
  }

  // Declare state and entity variables for steps 0..horizon
  const stepStates: Map<string, BmcSymVal>[] = [];
  const stepEntities: Map<string, EntityStepFrame>[] = [];
  for (let t = 0; t <= horizon; t++) {
    const sv = new Map<string, BmcSymVal>();
    for (const [key, meta] of ctx.stateFields) {
      const v = declareLayout(stateSymStem(meta.area, meta.field, t), meta.layout, ctx, false);
      sv.set(key, v);
      for (const c of layoutDomainConstraints(v, meta.layout)) ctx.asserts.push(`(assert ${c})`);
    }
    stepStates.push(sv);

    const em = new Map<string, EntityStepFrame>();
    for (const [entName, spec] of ctx.entityPools) {
      const nextId = `ent_next__${smtId(entName)}__${t}`;
      ctx.decls.push(`(declare-const ${nextId} Int)`);
      ctx.asserts.push(`(assert (>= ${nextId} 1))`, `(assert (<= ${nextId} ${smtInt(spec.slotCount + 1)}))`);
      const live: BmcSymVal[] = [];
      const fields = new Map<string, BmcSymVal[]>();
      for (const f of spec.fields) fields.set(f.name, []);
      for (let s = 1; s <= spec.slotCount; s++) {
        const lv = declareLayout(`ent_live__${smtId(entName)}__${s}__${t}`, { kind: 'bool', semType: { kind: 'bool' } }, ctx, false);
        live.push(lv);
        for (const f of spec.fields) {
          const fv = declareLayout(`ent_f__${smtId(entName)}__${smtId(f.name)}__${s}__${t}`, f.layout, ctx, false);
          fields.get(f.name)!.push(fv);
          for (const c of layoutDomainConstraints(fv, f.layout)) ctx.asserts.push(`(assert ${c})`);
        }
      }
      em.set(entName, { live, nextId, fields });
    }
    stepEntities.push(em);
  }

  // Initial state constraints at t = 0
  for (const entry of trackedAreas) {
    const rt = entry.isLocal ? question.initialState : question.initialState?.imported?.get(entry.areaEnv.areaName);
    const initRes = initStateForArea(entry.areaEnv, entry.irArea, rt, stepStates[0]!, ctx, question);
    if (!initRes.ok) return initRes;
  }
  for (const [entName, spec] of ctx.entityPools) {
    const frame0 = stepEntities[0]!.get(entName)!;
    const rtPool = question.initialState?.entities.get(entName);
    const nextStart = rtPool ? rtPool.nextId : 1;
    ctx.asserts.push(`(assert (= ${frame0.nextId} ${smtInt(nextStart)}))`);
    for (let s = 1; s <= spec.slotCount; s++) {
      const liveRow = rtPool?.live.get(s);
      const lv = (frame0.live[s - 1] as { expr: string }).expr;
      ctx.asserts.push(`(assert ${liveRow ? lv : `(not ${lv})`})`);
      if (liveRow) {
        for (const f of spec.fields) {
          const rv = liveRow.get(f.name);
          if (rv !== undefined) {
            const sym = canonValueToSym(rv, f.layout);
            if (!sym.ok) return sym;
            ctx.asserts.push(`(assert ${symEq(frame0.fields.get(f.name)![s - 1]!, sym.value)})`);
          }
        }
      }
    }
  }

  // Prepare action plans
  const actions: readonly IrAction[] = question.irArea.actions;
  if (horizon > 0 && actions.length === 0) {
    const logic = selectSmtLogicName({ usesStrings: false, usesNonlinearInt: false, usesDatatypes: false }).logic;
    return {
      ok: true,
      plan: { horizon, defaultAtoms: ctx.defaultAtoms, bounds: ctx.bounds, actions: [], quantifiers: [], querySymbols: [] },
      smtLib2: `(set-option :produce-models true)\n(set-logic ${logic})\n(assert false)\n(check-sat)\n`,
    };
  }
  const actionPlans: BmcActionPlan[] = [];
  for (let aid = 0; aid < actions.length; aid++) {
    const act = actions[aid]!;
    const params: { name: string; stem: string; layout: BmcTypeLayout }[] = [];
    for (const p of act.params) {
      const pl = lowerTypeLayout(p.type, ctx, question);
      if (!pl.ok) return pl;
      params.push({ name: p.name, stem: `arg__${aid}__${smtId(p.name)}`, layout: pl.value });
    }
    const witnesses: { peIdx: number; name: string; stem: string; layout: BmcTypeLayout }[] = [];
    for (let peIdx = 0; peIdx < act.preEffects.length; peIdx++) {
      const pe = act.preEffects[peIdx]!;
      if (pe.kind === 'choose') {
        const wl = lowerTypeLayout(pe.declaredType ?? pe.itemType, ctx, question);
        if (!wl.ok) return wl;
        witnesses.push({ peIdx, name: pe.binderName, stem: `ch__${aid}__${peIdx}__${smtId(pe.binderName)}`, layout: wl.value });
      }
    }
    actionPlans.push({ id: aid, area: act.area, name: act.name, params, witnesses });
  }

  // Unroll transition steps t = 0..horizon-1
  for (let t = 0; t < horizon; t++) {
    const actSel = `act__${t}`;
    ctx.decls.push(`(declare-const ${actSel} Int)`);
    ctx.querySymbols.push(actSel);
    ctx.asserts.push(`(assert (>= ${actSel} 0))`, `(assert (< ${actSel} ${smtInt(actions.length)}))`);

    // Imported read-only areas are framed constant across every step
    for (const [key, meta] of ctx.stateFields) {
      if (meta.area !== question.area.areaName) {
        ctx.asserts.push(`(assert ${symEq(stepStates[t + 1]!.get(key)!, stepStates[t]!.get(key)!)})`);
      }
    }

    for (let aid = 0; aid < actions.length; aid++) {
      const act = actions[aid]!;
      const ap = actionPlans[aid]!;
      const preConstraints: string[] = [];
      const locals = new Map<string, BmcSymVal>();
      for (const p of ap.params) {
        const sym = declareLayout(`${p.stem}__${t}`, p.layout, ctx, true);
        locals.set(p.name, sym);
        preConstraints.push(...layoutDomainConstraints(sym, p.layout));
        if (p.layout.kind === 'entity' && sym.kind === 'scalar') {
          const pool = stepEntities[t]!.get(p.layout.name);
          if (pool) {
            preConstraints.push(smtOr(pool.live.map((lv, i) => `(and (= ${sym.expr} ${smtInt(i + 1)}) ${(lv as { expr: string }).expr})`)));
          }
        }
      }

      // Mirror `hooksWithTentative` (`src/core/runtime/types.ts`):
      // - `readEntityField` sees tentative created fields (`tentativeReadEntities.fields`)
      // - `isLive` and `instancesOf` (`for_each`, `choose`) see pre-step live flags (`stepEntities[t].live`)
      // - `committedEntities` accumulates both tentative live activations and tentative fields for `t + 1`.
      const committedEntities = cloneEntityFrames(stepEntities[t]!);
      const tentativeReadEntities = new Map<string, EntityStepFrame>();
      for (const [entName, preFrame] of stepEntities[t]!) {
        const comm = committedEntities.get(entName)!;
        tentativeReadEntities.set(entName, { live: preFrame.live, nextId: comm.nextId, fields: comm.fields });
      }
      const preEnv: StepEnv = { t, stateVars: stepStates[t]!, entities: tentativeReadEntities, locals };
      for (const req of act.requires) {
        const r = lowerExpr(req, preEnv, ctx, question);
        if (!r.ok || r.value.kind !== 'scalar') return { ok: false, reason: `Action "${act.name}" requires unsupported in BMC.` };
        preConstraints.push(r.value.expr);
      }

      const createGuardsByEntity = new Map<string, string[]>();
      for (let peIdx = 0; peIdx < act.preEffects.length; peIdx++) {
        const pe = act.preEffects[peIdx]!;
        if (pe.kind === 'let_expr') {
          const v = lowerExpr(pe.value, preEnv, ctx, question);
          if (!v.ok) return v;
          if (pe.needsRefinement) {
            const rr = appendRefinementConstraints(v.value, pe.declaredType ?? pe.type, 'true', preConstraints, ctx, question);
            if (!rr.ok) return rr;
          }
          locals.set(pe.name, v.value);
        } else if (pe.kind === 'refuse') {
          const rc = lowerExpr(pe.condition, preEnv, ctx, question);
          if (!rc.ok || rc.value.kind !== 'scalar') return { ok: false, reason: `Action "${act.name}" refuse unsupported in BMC.` };
          preConstraints.push(`(not ${rc.value.expr})`);
        } else if (pe.kind === 'create') {
          const spec = ctx.entityPools.get(pe.entityName);
          const eu = committedEntities.get(pe.entityName);
          if (!spec || !eu) return { ok: false, reason: `Unknown entity "${pe.entityName}" in create.` };
          const hExpr = eu.nextId;
          const whenExpr = pe.when ? lowerExpr(pe.when, preEnv, ctx, question) : undefined;
          if (whenExpr && (!whenExpr.ok || whenExpr.value.kind !== 'scalar')) return { ok: false, reason: 'create when unsupported.' };
          const createGuard = whenExpr && whenExpr.ok && whenExpr.value.kind === 'scalar' ? whenExpr.value.expr : 'true';
          const guards = createGuardsByEntity.get(pe.entityName) ?? [];
          guards.push(createGuard);
          createGuardsByEntity.set(pe.entityName, guards);

          const fieldVals = new Map<string, BmcSymVal>();
          const fieldRes = lowerRefinedBindings(
            pe.fields.map(f => ({ name: f.name, value: f.value, type: f.fieldType, needsRefinement: f.needsRefinement })),
            preEnv,
            createGuard,
            fieldVals,
            preConstraints,
            ctx,
            question,
          );
          if (!fieldRes.ok) return fieldRes;
          for (let s = 1; s <= spec.slotCount; s++) {
            const hit = smtAnd([createGuard, `(= ${hExpr} ${smtInt(s)})`]);
            eu.live[s - 1] = symIte(hit, { kind: 'scalar', sort: 'Bool', expr: 'true', layout: { kind: 'bool', semType: { kind: 'bool' } } }, eu.live[s - 1]!);
            for (const f of spec.fields) {
              const nv = fieldVals.get(f.name);
              if (nv) eu.fields.get(f.name)![s - 1] = symIte(hit, nv, eu.fields.get(f.name)![s - 1]!);
            }
          }
          eu.nextId = createGuard === 'true' ? `(+ ${hExpr} 1)` : `(ite ${createGuard} (+ ${hExpr} 1) ${hExpr})`;
          tentativeReadEntities.get(pe.entityName)!.nextId = eu.nextId;
          const entLayout: BmcTypeLayout = {
            kind: 'entity',
            area: pe.entityArea,
            name: pe.entityName,
            bound: spec.slotCount,
            semType: pe.entityType,
          };
          const entSym: BmcSymVal = { kind: 'scalar', sort: 'Int', expr: hExpr, layout: entLayout };
          locals.set(
            pe.name,
            pe.when !== undefined
              ? { kind: 'option', isSome: createGuard, elem: entSym, layout: { kind: 'option', elem: entLayout, semType: pe.type } }
              : entSym,
          );
        } else if (pe.kind === 'choose') {
          const wMeta = ap.witnesses.find(w => w.peIdx === peIdx)!;
          const wSym = declareLayout(`${wMeta.stem}__${t}`, wMeta.layout, ctx, true);
          preConstraints.push(...layoutDomainConstraints(wSym, wMeta.layout));
          if (pe.domain.kind === 'in') {
            const iterVal = lowerExpr(pe.domain.iter, preEnv, ctx, question);
            if (!iterVal.ok) return iterVal;
            if (iterVal.value.kind === 'set_enum' && wSym.kind === 'scalar') {
              preConstraints.push(smtOr(iterVal.value.bits.map((b, i) => `(and ${b} (= ${wSym.expr} ${smtInt(i)}))`)));
            } else {
              return { ok: false, reason: `choose "${pe.name}" over unsupported iterable domain in BMC.` };
            }
          } else if (wMeta.layout.kind === 'entity' && wSym.kind === 'scalar') {
            const pool = stepEntities[t]!.get(wMeta.layout.name);
            if (pool) preConstraints.push(smtOr(pool.live.map((lv, i) => `(and (= ${wSym.expr} ${smtInt(i + 1)}) ${(lv as { expr: string }).expr})`)));
          }
          if (pe.where !== undefined) {
            const whereLocals = new Map(locals);
            whereLocals.set(pe.binderName, wSym);
            const wc = lowerExpr(pe.where, { ...preEnv, locals: whereLocals }, ctx, question);
            if (!wc.ok || wc.value.kind !== 'scalar') return { ok: false, reason: 'choose where unsupported in BMC.' };
            preConstraints.push(wc.value.expr);
          }
          locals.set(pe.name, wSym);
        } else {
          return { ok: false, reason: `Pre-effect "${pe.kind}" unsupported in BMC fragment.` };
        }
      }

      // Pool capacity guard matching runtime: preState.live.size + createdCount <= spec.bound
      for (const [entName, guards] of createGuardsByEntity) {
        const prePool = stepEntities[t]!.get(entName)!;
        const spec = ctx.entityPools.get(entName)!;
        const preLiveSum = sumBoolTerms(prePool.live.map(lv => (lv as { expr: string }).expr));
        const createdSum = sumBoolTerms(guards);
        preConstraints.push(`(<= (+ ${preLiveSum} ${createdSum}) ${smtInt(spec.bound)})`);
      }

      // Snapshot read-side fields before simultaneous effect mutations.
      const effectReadEntities = cloneEntityFrames(tentativeReadEntities);
      const effectEnv: StepEnv = { t, stateVars: stepStates[t]!, entities: effectReadEntities, locals };
      const entityUpdates = cloneEntityFrames(committedEntities);
      const stateUpdates = new Map<string, BmcSymVal>();
      const writeTracker = createBmcWriteTracker();
      const effRes = encodeEffects(act.effects, 'true', effectEnv, stateUpdates, entityUpdates, writeTracker, ctx, question);
      if (!effRes.ok) return effRes;
      preConstraints.push(...writeTracker.noDupConstraints, ...writeTracker.refinementConstraints);

      const transEqs: string[] = [];
      for (const [key, meta] of ctx.stateFields) {
        if (meta.area !== question.area.areaName) continue;
        const rhs = stateUpdates.get(key) ?? stepStates[t]!.get(key)!;
        transEqs.push(symEq(stepStates[t + 1]!.get(key)!, rhs));
      }
      for (const [entName, eu] of entityUpdates) {
        const nextFrame = stepEntities[t + 1]!.get(entName)!;
        transEqs.push(`(= ${nextFrame.nextId} ${eu.nextId})`);
        for (let s = 0; s < eu.live.length; s++) {
          transEqs.push(symEq(nextFrame.live[s]!, eu.live[s]!));
          for (const [fn, arr] of eu.fields) {
            transEqs.push(symEq(nextFrame.fields.get(fn)![s]!, arr[s]!));
          }
        }
      }
      ctx.asserts.push(`(assert (=> (= ${actSel} ${smtInt(aid)}) ${smtAnd([...preConstraints, ...transEqs])}))`);
    }
  }

  // Law quantifiers and target guard at step k
  const quantifiers: BmcQuantifierPlan[] = [];
  const targetLocals = new Map<string, BmcSymVal>();
  for (const q of question.law.quantifiers) {
    if (q.kind === 'step') return { ok: false, reason: 'Step-quantified laws unsupported in reach_trace BMC.' };
    if (q.domainKind !== 'type') return { ok: false, reason: `Quantifier domain "${q.domainKind}" unsupported in BMC.` };
    const ql = lowerTypeLayout(q.varType, ctx, question);
    if (!ql.ok) return ql;
    for (const qName of q.names) {
      const stem = `qv__${smtId(qName)}`;
      const sym = declareLayout(stem, ql.value, ctx, true);
      targetLocals.set(qName, sym);
      for (const c of layoutDomainConstraints(sym, ql.value)) ctx.asserts.push(`(assert ${c})`);
      if (ql.value.kind === 'entity' && sym.kind === 'scalar') {
        const pool = stepEntities[horizon]!.get(ql.value.name);
        if (pool) {
          ctx.asserts.push(`(assert ${smtOr(pool.live.map((lv, i) => `(and (= ${sym.expr} ${smtInt(i + 1)}) ${(lv as { expr: string }).expr})`))})`);
        }
      }
      quantifiers.push({ name: qName, stem, layout: ql.value });
    }
  }

  const targetEnv: StepEnv = { t: horizon, stateVars: stepStates[horizon]!, entities: stepEntities[horizon]!, locals: targetLocals };
  const goalConjuncts = question.obligation.plan.conjuncts;
  if (goalConjuncts.length > 0) {
    for (const conj of goalConjuncts) {
      const cv = lowerExpr(conj.expr, targetEnv, ctx, question);
      if (!cv.ok || cv.value.kind !== 'scalar') return { ok: false, reason: `Goal conjunct "${conj.text}" unsupported in BMC.` };
      ctx.asserts.push(`(assert ${cv.value.expr})`);
    }
  } else if (question.law.where !== undefined) {
    const wv = lowerExpr(question.law.where, targetEnv, ctx, question);
    if (!wv.ok || wv.value.kind !== 'scalar') return { ok: false, reason: 'Law where guard unsupported in BMC.' };
    ctx.asserts.push(`(assert ${wv.value.expr})`);
  }

  const { logic } = selectSmtLogicName({
    usesStrings: ctx.usesStrings,
    usesNonlinearInt: ctx.usesNonlinearInt,
    usesDatatypes: false,
  });
  const lines = [
    '(set-option :produce-models true)',
    `(set-logic ${logic})`,
    ...ctx.decls,
    ...ctx.asserts,
    '(check-sat)',
    ...(ctx.querySymbols.length > 0 ? [`(get-value (${ctx.querySymbols.join(' ')}))`] : []),
  ];
  return {
    ok: true,
    plan: { horizon, defaultAtoms: ctx.defaultAtoms, bounds: ctx.bounds, actions: actionPlans, quantifiers, querySymbols: ctx.querySymbols },
    smtLib2: `${lines.join('\n')}\n`,
  };
}

