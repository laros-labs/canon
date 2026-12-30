/**
 * Pure SMT-LIB2 effect lowering and duplicate-write enforcement for Z3-BMC.
 *
 * Mirrors `collectIrEffects` in `src/core/runtime/step.ts`, asserting non-overlapping
 * write guards whenever the same state field or entity slot+field is targeted more than once.
 *
 * Zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { IrEffect, IrExpr } from '../ir/types.ts';
import type { SemType } from '../types.ts';
import type { ReachTraceQuestion } from '../verification/types.ts';
import { lowerExpr } from './bmc-expr.ts';
import {
  appendRefinementConstraints,
  smtAnd,
  smtInt,
  smtOr,
  stateFieldKey,
  symIte,
  type BmcCtx,
  type Res,
  type StepEnv,
} from './bmc-layout.ts';
import type { BmcSymVal, BmcTypeLayout } from './bmc-types.ts';

export interface BmcWriteTracker {
  readonly stateGuards: Map<string, string>;
  readonly entityGuards: Map<string, string>;
  readonly noDupConstraints: string[];
  readonly refinementConstraints: string[];
}

export function createBmcWriteTracker(): BmcWriteTracker {
  return { stateGuards: new Map(), entityGuards: new Map(), noDupConstraints: [], refinementConstraints: [] };
}

function recordBmcWrite(map: Map<string, string>, key: string, guard: string, noDup: string[]): void {
  const prev = map.get(key);
  if (prev !== undefined) {
    noDup.push(`(not ${smtAnd([prev, guard])})`);
    map.set(key, smtOr([prev, guard]));
  } else {
    map.set(key, guard);
  }
}

/** Lowers named value entries into `targetMap` while enforcing any declared refinement constraints. */
export function lowerRefinedBindings(
  entries: readonly { readonly name: string; readonly value: IrExpr; readonly type: SemType; readonly needsRefinement: boolean }[],
  env: StepEnv,
  guard: string,
  targetMap: Map<string, BmcSymVal>,
  outConstraints: string[],
  ctx: BmcCtx,
  question: ReachTraceQuestion,
): Res<void> {
  for (const item of entries) {
    const v = lowerExpr(item.value, env, ctx, question);
    if (!v.ok) return v;
    if (item.needsRefinement) {
      const rr = appendRefinementConstraints(v.value, item.type, guard, outConstraints, ctx, question);
      if (!rr.ok) return rr;
    }
    targetMap.set(item.name, v.value);
  }
  return { ok: true, value: undefined };
}

export function encodeEffects(
  effects: readonly IrEffect[],
  guard: string,
  env: StepEnv,
  stateUpdates: Map<string, BmcSymVal>,
  entityUpdates: Map<string, { live: BmcSymVal[]; fields: Map<string, BmcSymVal[]> }>,
  writeTracker: BmcWriteTracker,
  ctx: BmcCtx,
  question: ReachTraceQuestion,
): Res<void> {
  for (const eff of effects) {
    switch (eff.kind) {
      case 'assign_state': {
        const val = lowerExpr(eff.value, env, ctx, question);
        if (!val.ok) return val;
        const key = stateFieldKey(ctx.area.areaName, eff.field);
        recordBmcWrite(writeTracker.stateGuards, key, guard, writeTracker.noDupConstraints);
        const cur = stateUpdates.get(key) ?? env.stateVars.get(key)!;
        stateUpdates.set(key, symIte(guard, val.value, cur));
        break;
      }
      case 'assign_entity': {
        const tgt = env.locals.get(eff.targetVar);
        if (!tgt || tgt.kind !== 'scalar') return { ok: false, reason: `Unknown entity target "${eff.targetVar}".` };
        const val = lowerExpr(eff.value, env, ctx, question);
        if (!val.ok) return val;
        const eu = entityUpdates.get(eff.entityName);
        const fArr = eu?.fields.get(eff.field);
        if (!eu || !fArr) return { ok: false, reason: `Unknown entity field "${eff.entityName}.${eff.field}".` };
        for (let s = 0; s < fArr.length; s++) {
          const hit = smtAnd([guard, `(= ${tgt.expr} ${smtInt(s + 1)})`]);
          recordBmcWrite(writeTracker.entityGuards, `${eff.entityName}#${s + 1}.${eff.field}`, hit, writeTracker.noDupConstraints);
          fArr[s] = symIte(hit, val.value, fArr[s]!);
        }
        break;
      }
      case 'destroy': {
        const tgt = env.locals.get(eff.targetVar);
        if (!tgt || tgt.kind !== 'scalar') return { ok: false, reason: `Unknown destroy target "${eff.targetVar}".` };
        const eu = entityUpdates.get(eff.entityName);
        if (!eu) return { ok: false, reason: `Unknown entity "${eff.entityName}".` };
        for (let s = 0; s < eu.live.length; s++) {
          const hit = smtAnd([guard, `(= ${tgt.expr} ${smtInt(s + 1)})`]);
          eu.live[s] = symIte(
            hit,
            {
              kind: 'scalar',
              sort: 'Bool',
              expr: 'false',
              layout:
                eu.live[s]!.kind === 'scalar'
                  ? (eu.live[s] as { layout: BmcTypeLayout }).layout
                  : { kind: 'bool', semType: { kind: 'bool' } },
            },
            eu.live[s]!,
          );
        }
        break;
      }
      case 'block': {
        const nextLocals = new Map(env.locals);
        const br = lowerRefinedBindings(
          eff.bindings,
          { ...env, locals: nextLocals },
          guard,
          nextLocals,
          writeTracker.refinementConstraints,
          ctx,
          question,
        );
        if (!br.ok) return br;
        const inner = encodeEffects(
          eff.effects,
          guard,
          { ...env, locals: nextLocals },
          stateUpdates,
          entityUpdates,
          writeTracker,
          ctx,
          question,
        );
        if (!inner.ok) return inner;
        break;
      }
      case 'if': {
        const c = lowerExpr(eff.condition, env, ctx, question);
        if (!c.ok || c.value.kind !== 'scalar') return { ok: false, reason: 'if effect condition unsupported in BMC.' };
        const th = encodeEffects(
          eff.thenEffects,
          smtAnd([guard, c.value.expr]),
          env,
          stateUpdates,
          entityUpdates,
          writeTracker,
          ctx,
          question,
        );
        if (!th.ok) return th;
        if (eff.elseEffects && eff.elseEffects.length > 0) {
          const el = encodeEffects(
            eff.elseEffects,
            smtAnd([guard, `(not ${c.value.expr})`]),
            env,
            stateUpdates,
            entityUpdates,
            writeTracker,
            ctx,
            question,
          );
          if (!el.ok) return el;
        }
        break;
      }
      case 'ghost_block': {
        const inner = encodeEffects(eff.effects, guard, env, stateUpdates, entityUpdates, writeTracker, ctx, question);
        if (!inner.ok) return inner;
        break;
      }
      case 'for_each': {
        const pool = env.entities.get(eff.entityName);
        if (!pool) return { ok: false, reason: `Unknown entity pool "${eff.entityName}" for for_each.` };
        for (let s = 0; s < pool.live.length; s++) {
          const slotLive = (pool.live[s] as { expr: string }).expr;
          const nextLocals = new Map(env.locals);
          nextLocals.set(eff.item, {
            kind: 'scalar',
            sort: 'Int',
            expr: smtInt(s + 1),
            layout: { kind: 'entity', area: eff.entityArea, name: eff.entityName, bound: pool.live.length, semType: eff.entityType },
          });
          const itemEnv: StepEnv = { ...env, locals: nextLocals };
          let g = smtAnd([guard, slotLive]);
          if (eff.where !== undefined) {
            const w = lowerExpr(eff.where, itemEnv, ctx, question);
            if (!w.ok || w.value.kind !== 'scalar') return { ok: false, reason: 'for_each where unsupported in BMC.' };
            g = smtAnd([g, w.value.expr]);
          }
          const inner = encodeEffects(eff.effects, g, itemEnv, stateUpdates, entityUpdates, writeTracker, ctx, question);
          if (!inner.ok) return inner;
        }
        break;
      }
      default:
        return { ok: false, reason: `Effect "${eff.kind}" unsupported in BMC fragment.` };
    }
  }
  return { ok: true, value: undefined };
}
