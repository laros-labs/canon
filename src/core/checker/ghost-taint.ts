import { pubGhostAllowed, taintJoin } from '../canon_core.rules.canon.ts';
import type { Diagnostic } from '../diagnostics.ts';
import { addDiag, fileForSpan, type AreaEnv, type ProgramEnv } from '../env-state.ts';
import { resolveTypeExpr } from '../env.ts';
import { lowerEffects } from '../ir/lower-actions.ts';
import { lowerExpr, type LowerContext } from '../ir/lower-expr.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import type { IrEffect, IrPreEffect } from '../ir/types.ts';
import { unwrapType } from '../types.ts';
import {
  checkNoEffectInErasedContext,
  GHOST_SINK_CHECK,
  irExprTaint,
  isEffectsAllGhost,
  isGhostAreaSymbol,
  isGhostEntityField,
  reportLeak,
  type GhostTaintLevel,
} from './ghost-taint-expr.ts';

export type { GhostTaintLevel };
export { taintJoin };

function checkIrEffectsGhostTaint(
  effects: readonly IrEffect[],
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  localTaint: ReadonlyMap<string, GhostTaintLevel>,
  pcTaint: GhostTaintLevel,
): void {
  const inGhost = pcTaint === 'ghost_taint';
  for (const eff of effects) {
    switch (eff.kind) {
      case 'ghost_block':
        checkIrEffectsGhostTaint(eff.effects, area, program, diags, localTaint, 'ghost_taint');
        break;
      case 'assign_state': {
        const isTargetGhost = isGhostAreaSymbol('state', area, program, area.areaName, eff.field);
        if (isTargetGhost || inGhost) {
          checkNoEffectInErasedContext(
            eff.value,
            isTargetGhost ? 'erased_ghost_assignment' : 'erased_ghost_branch',
            area,
            program,
            diags,
            isTargetGhost ? `ghost assignment to "state.${eff.field}"` : 'ghost control flow',
          );
        }
        const valTaint = irExprTaint(eff.value, area, program, localTaint);
        if (!isTargetGhost) {
          if (GHOST_SINK_CHECK(pcTaint, 'runtime_mutation')) {
            reportLeak(diags, area, eff.span, `Ghost control flow cannot mutate runtime field "state.${eff.field}".`);
          } else if (GHOST_SINK_CHECK(valTaint, 'runtime_mutation')) {
            reportLeak(diags, area, eff.value.span, `Cannot assign ghost value to runtime field "state.${eff.field}".`);
          }
        }
        break;
      }
      case 'assign_entity': {
        const isTargetGhost = isGhostEntityField(area, program, area.areaName, eff.entityName, eff.field);
        if (isTargetGhost || inGhost) {
          checkNoEffectInErasedContext(
            eff.value,
            isTargetGhost ? 'erased_ghost_assignment' : 'erased_ghost_branch',
            area,
            program,
            diags,
            isTargetGhost ? `ghost assignment to "${eff.entityName}.${eff.field}"` : 'ghost control flow',
          );
        }
        const valTaint = irExprTaint(eff.value, area, program, localTaint);
        if (!isTargetGhost) {
          if (GHOST_SINK_CHECK(pcTaint, 'runtime_mutation')) {
            reportLeak(diags, area, eff.span, `Ghost control flow cannot mutate runtime field "${eff.entityName}.${eff.field}".`);
          } else if (GHOST_SINK_CHECK(valTaint, 'runtime_mutation')) {
            reportLeak(diags, area, eff.value.span, `Cannot assign ghost value to runtime field "${eff.entityName}.${eff.field}".`);
          }
        }
        break;
      }
      case 'destroy':
        if (GHOST_SINK_CHECK(pcTaint, 'runtime_mutation')) {
          reportLeak(diags, area, eff.span, `Ghost control flow cannot destroy runtime entity "${eff.targetVar}".`);
        }
        break;
      case 'block': {
        const blockAllGhost = inGhost || isEffectsAllGhost(eff.effects, area, program);
        const nextTaint = new Map(localTaint);
        for (const b of eff.bindings) {
          const bt = irExprTaint(b.value, area, program, nextTaint);
          if (blockAllGhost || bt === 'ghost_taint') {
            checkNoEffectInErasedContext(b.value, 'erased_ghost_init', area, program, diags, `ghost binding "${b.name}" initializer`);
          }
          nextTaint.set(b.name, bt);
        }
        checkIrEffectsGhostTaint(eff.effects, area, program, diags, nextTaint, pcTaint);
        break;
      }
      case 'if': {
        const allBranchesGhost =
          inGhost ||
          (isEffectsAllGhost(eff.thenEffects, area, program) &&
            (eff.elseEffects === undefined || isEffectsAllGhost(eff.elseEffects, area, program)));
        if (allBranchesGhost) {
          checkNoEffectInErasedContext(eff.condition, 'erased_ghost_condition', area, program, diags, 'ghost branch condition');
        }
        const nextPc = taintJoin(pcTaint, irExprTaint(eff.condition, area, program, localTaint));
        checkIrEffectsGhostTaint(eff.thenEffects, area, program, diags, localTaint, nextPc);
        if (eff.elseEffects !== undefined) {
          checkIrEffectsGhostTaint(eff.elseEffects, area, program, diags, localTaint, nextPc);
        }
        break;
      }
      case 'for_each': {
        const bodyAllGhost = inGhost || isEffectsAllGhost(eff.effects, area, program);
        if (eff.where !== undefined && bodyAllGhost) {
          checkNoEffectInErasedContext(eff.where, 'erased_ghost_iterator', area, program, diags, 'ghost loop filter');
        }
        const wt = eff.where !== undefined ? irExprTaint(eff.where, area, program, localTaint) : 'runtime';
        checkIrEffectsGhostTaint(eff.effects, area, program, diags, localTaint, taintJoin(pcTaint, wt));
        break;
      }
      case 'for_each_in': {
        const bodyAllGhost = inGhost || isEffectsAllGhost(eff.effects, area, program);
        if (bodyAllGhost) {
          checkNoEffectInErasedContext(eff.iter, 'erased_ghost_iterator', area, program, diags, 'ghost loop iterator');
        }
        const it = irExprTaint(eff.iter, area, program, localTaint);
        checkIrEffectsGhostTaint(eff.effects, area, program, diags, localTaint, taintJoin(pcTaint, it));
        break;
      }
      case 'hole':
        break;
    }
  }
}

function checkPreEffectsGhostTaint(
  preEffects: readonly IrPreEffect[],
  ownerName: string,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  localTaint: Map<string, GhostTaintLevel>,
): void {
  for (const pe of preEffects) {
    if (pe.kind === 'let_expr') {
      const vt = irExprTaint(pe.value, area, program, localTaint);
      if (vt === 'ghost_taint') {
        checkNoEffectInErasedContext(pe.value, 'erased_ghost_init', area, program, diags, `ghost binding "${pe.name}" initializer`);
      }
      localTaint.set(pe.name, vt);
    } else if (pe.kind === 'create') {
      for (const f of pe.fields) {
        const isTargetGhost = isGhostEntityField(area, program, pe.entityArea, pe.entityName, f.name);
        if (isTargetGhost) {
          checkNoEffectInErasedContext(
            f.value,
            'erased_ghost_init',
            area,
            program,
            diags,
            `ghost field "${pe.entityName}.${f.name}" initializer`,
          );
        }
        const ft = irExprTaint(f.value, area, program, localTaint);
        if (GHOST_SINK_CHECK(ft, 'runtime_mutation') && !isTargetGhost) {
          reportLeak(diags, area, f.value.span, `Cannot initialize runtime field "${pe.entityName}.${f.name}" with a ghost value.`);
        }
      }
      if (pe.when !== undefined && GHOST_SINK_CHECK(irExprTaint(pe.when, area, program, localTaint), 'action_guard')) {
        reportLeak(diags, area, pe.when.span, `create ... when guard in "${ownerName}" cannot reference ghost values.`);
      }
    } else if (pe.kind === 'create_each') {
      const iterT = irExprTaint(pe.iter, area, program, localTaint);
      if (GHOST_SINK_CHECK(iterT, 'action_guard')) {
        reportLeak(diags, area, pe.iter.span, `create_each source in "${ownerName}" cannot reference ghost values.`);
      }
      const u = unwrapType(pe.entityType);
      const eArea = u.kind === 'entity' ? u.area : area.areaName;
      for (const f of pe.fields) {
        const isTargetGhost = isGhostEntityField(area, program, eArea, pe.entityName, f.name);
        if (isTargetGhost) {
          checkNoEffectInErasedContext(
            f.value,
            'erased_ghost_init',
            area,
            program,
            diags,
            `ghost field "${pe.entityName}.${f.name}" initializer`,
          );
        }
        const ft = irExprTaint(f.value, area, program, localTaint);
        if (GHOST_SINK_CHECK(ft, 'runtime_mutation') && !isTargetGhost) {
          reportLeak(diags, area, f.value.span, `Cannot initialize runtime field "${pe.entityName}.${f.name}" with a ghost value.`);
        }
      }
    } else if (pe.kind === 'choose') {
      if (pe.domain.kind === 'in' && GHOST_SINK_CHECK(irExprTaint(pe.domain.iter, area, program, localTaint), 'action_guard')) {
        reportLeak(diags, area, pe.domain.iter.span, `choose ... in domain in "${ownerName}" cannot reference ghost values.`);
      }
      if (pe.where !== undefined && GHOST_SINK_CHECK(irExprTaint(pe.where, area, program, localTaint), 'action_guard')) {
        reportLeak(diags, area, pe.where.span, `choose ... where guard in "${ownerName}" cannot reference ghost values.`);
      }
    } else if (pe.kind === 'refuse') {
      if (GHOST_SINK_CHECK(irExprTaint(pe.condition, area, program, localTaint), 'action_guard')) {
        reportLeak(diags, area, pe.condition.span, `"refuse when" guard in "${ownerName}" cannot reference ghost values.`);
      }
      if (GHOST_SINK_CHECK(irExprTaint(pe.errorExpr, area, program, localTaint), 'action_return')) {
        reportLeak(diags, area, pe.errorExpr.span, `"refuse" error payload in "${ownerName}" cannot reference ghost values.`);
      }
    }
  }
}

export function checkAreaGhostTaint(area: AreaEnv, program: ProgramEnv, diags: Diagnostic[]): void {
  for (const decl of area.spec.decls) {
    if (decl.kind === 'RuleDecl' && !pubGhostAllowed(Boolean(decl.isPub), Boolean(decl.isGhost))) {
      addDiag(diags, 'E310', fileForSpan(area, decl.span), decl.name.span, `Ghost rule "${decl.name.name}" cannot be declared "pub".`, {
        area: area.areaName,
      });
    }
  }

  const irArea = getOrLowerArea(area, program);
  const emptyTaint = new Map<string, GhostTaintLevel>();
  const baseLowerCtx: LowerContext = { area, program, vars: new Map() };

  for (const rule of irArea.rules) {
    if (rule.isGhost) {
      if (rule.body.kind === 'expr') {
        checkNoEffectInErasedContext(rule.body.expr, 'erased_ghost_arg', area, program, diags, `ghost rule "${rule.name}"`);
      }
      continue;
    }
    if (rule.body.kind === 'expr') {
      if (GHOST_SINK_CHECK(irExprTaint(rule.body.expr, area, program, emptyTaint), 'runtime_expr')) {
        reportLeak(diags, area, rule.body.expr.span, `Non-ghost ${rule.sourceKind} "${rule.name}" cannot read or return ghost values.`);
      }
    } else {
      for (const sk of rule.body.skips) {
        if (GHOST_SINK_CHECK(irExprTaint(sk.condition, area, program, emptyTaint), 'runtime_expr')) {
          reportLeak(diags, area, sk.condition.span, `Non-ghost ${rule.sourceKind} "${rule.name}" cannot branch on ghost values.`);
        }
      }
      for (const br of rule.body.branches) {
        if (br.condition !== undefined && GHOST_SINK_CHECK(irExprTaint(br.condition, area, program, emptyTaint), 'runtime_expr')) {
          reportLeak(diags, area, br.condition.span, `Non-ghost ${rule.sourceKind} "${rule.name}" cannot branch on ghost values.`);
        }
        if (br.outcome.kind === 'expr' && GHOST_SINK_CHECK(irExprTaint(br.outcome.expr, area, program, emptyTaint), 'runtime_expr')) {
          reportLeak(diags, area, br.outcome.expr.span, `Non-ghost ${rule.sourceKind} "${rule.name}" cannot return ghost values.`);
        }
      }
      if (
        rule.body.otherwise?.kind === 'expr' &&
        GHOST_SINK_CHECK(irExprTaint(rule.body.otherwise.expr, area, program, emptyTaint), 'runtime_expr')
      ) {
        reportLeak(diags, area, rule.body.otherwise.expr.span, `Non-ghost ${rule.sourceKind} "${rule.name}" cannot return ghost values.`);
      }
    }
  }

  for (const sf of irArea.stateFields) {
    if (sf.isGhost) {
      checkNoEffectInErasedContext(sf.init, 'erased_ghost_init', area, program, diags, `ghost state field "${sf.name}" initializer`);
      continue;
    }
    if (GHOST_SINK_CHECK(irExprTaint(sf.init, area, program, emptyTaint), 'runtime_expr')) {
      reportLeak(diags, area, sf.init.span, `Non-ghost state field "${sf.name}" initializer cannot depend on ghost values.`);
    }
  }

  for (const q of irArea.queries) {
    const lt = new Map<string, GhostTaintLevel>();
    for (const req of q.requires) {
      if (GHOST_SINK_CHECK(irExprTaint(req, area, program, lt), 'action_guard')) {
        reportLeak(diags, area, req.span, `"requires" clause in query "${q.name}" cannot reference ghost values.`);
      }
    }
    checkPreEffectsGhostTaint(q.preEffects, q.name, area, program, diags, lt);
    if (q.returnExpr !== undefined && GHOST_SINK_CHECK(irExprTaint(q.returnExpr, area, program, lt), 'action_return')) {
      reportLeak(diags, area, q.returnExpr.span, `"return" expression in query "${q.name}" cannot reference ghost values.`);
    }
  }

  for (const act of irArea.actions) {
    const lt = new Map<string, GhostTaintLevel>();
    for (const req of act.requires) {
      if (GHOST_SINK_CHECK(irExprTaint(req, area, program, lt), 'action_guard')) {
        reportLeak(diags, area, req.span, `"requires" clause in action "${act.name}" cannot reference ghost values.`);
      }
    }
    checkPreEffectsGhostTaint(act.preEffects, act.name, area, program, diags, lt);
    checkIrEffectsGhostTaint(act.effects, area, program, diags, lt, 'runtime');
    if (act.returnExpr !== undefined && GHOST_SINK_CHECK(irExprTaint(act.returnExpr, area, program, lt), 'action_return')) {
      reportLeak(diags, area, act.returnExpr.span, `"return" expression in action "${act.name}" cannot reference ghost values.`);
    }
  }

  for (const decl of area.spec.decls) {
    if (decl.kind === 'EffectDecl') {
      const c = area.callables.get(decl.name.name);
      if (c?.kind !== 'effect') continue;
      const ctx: LowerContext = { area, program, vars: new Map(c.params.map(p => [p.name, p.type] as const)) };
      checkIrEffectsGhostTaint(lowerEffects(decl.effects, ctx), area, program, diags, emptyTaint, 'runtime');
    } else if (decl.kind === 'CheckDecl') {
      const c = area.callables.get(decl.name.name);
      if (c?.kind !== 'check') continue;
      const vars = new Map(c.params.map(p => [p.name, p.type] as const));
      const ctx: LowerContext = { area, program, vars };
      const irPreEffects: IrPreEffect[] = [];
      for (const pe of decl.preEffects) {
        if (pe.kind === 'let') {
          const ls = pe.stmt;
          if (ls.value.kind === 'CreateExpr' || ls.value.kind === 'CreateEachExpr' || ls.value.kind === 'ChooseExpr') continue;
          const declaredType = ls.type !== undefined ? resolveTypeExpr(area, program, ls.type, []) : undefined;
          const value = lowerExpr(ls.value, ctx, declaredType);
          const finalType = declaredType ?? value.type;
          vars.set(ls.name.name, finalType);
          irPreEffects.push({ kind: 'let_expr', name: ls.name.name, value, type: finalType, needsRefinement: false, span: ls.span });
        } else if (pe.kind === 'refuse') {
          irPreEffects.push({
            kind: 'refuse',
            condition: lowerExpr(pe.clause.condition, ctx, { kind: 'bool' }),
            errorExpr: lowerExpr(pe.clause.errorExpr, ctx),
            errorNeedsRefinement: false,
            span: pe.clause.span,
          });
        }
      }
      const lt = new Map<string, GhostTaintLevel>();
      checkPreEffectsGhostTaint(irPreEffects, decl.name.name, area, program, diags, lt);
    } else if (decl.kind === 'EntityDecl') {
      for (const f of decl.fields) {
        if (f.defaultValue === undefined) continue;
        if (f.isGhost) {
          checkNoEffectInErasedContext(
            lowerExpr(f.defaultValue, baseLowerCtx),
            'erased_ghost_init',
            area,
            program,
            diags,
            `ghost entity field "${decl.name.name}.${f.name.name}" default`,
          );
          continue;
        }
        if (GHOST_SINK_CHECK(irExprTaint(lowerExpr(f.defaultValue, baseLowerCtx), area, program, emptyTaint), 'runtime_expr')) {
          reportLeak(
            diags,
            area,
            f.defaultValue.span,
            `Non-ghost entity field "${decl.name.name}.${f.name.name}" default cannot depend on ghost values.`,
          );
        }
      }
    } else if (decl.kind === 'RecordDecl' && decl.where !== undefined) {
      const selfType = area.types.get(decl.name.name)?.semType;
      const wCtx: LowerContext = { area, program, vars: new Map(), ...(selfType !== undefined ? { selfType } : {}) };
      if (GHOST_SINK_CHECK(irExprTaint(lowerExpr(decl.where, wCtx, { kind: 'bool' }), area, program, emptyTaint), 'runtime_expr')) {
        reportLeak(diags, area, decl.where.span, `Record "${decl.name.name}" where clause cannot reference ghost values.`);
      }
    } else if (decl.kind === 'TypeDecl') {
      if (decl.def.kind === 'alias' && decl.def.where !== undefined) {
        const selfType = area.types.get(decl.name.name)?.semType;
        const wCtx: LowerContext = { area, program, vars: new Map(), ...(selfType !== undefined ? { selfType } : {}) };
        if (GHOST_SINK_CHECK(irExprTaint(lowerExpr(decl.def.where, wCtx, { kind: 'bool' }), area, program, emptyTaint), 'runtime_expr')) {
          reportLeak(diags, area, decl.def.where.span, `Type "${decl.name.name}" where clause cannot reference ghost values.`);
        }
      } else if (decl.def.kind === 'union') {
        for (const v of decl.def.variants) {
          for (const nf of v.namedFields ?? []) {
            if (nf.defaultValue === undefined) continue;
            if (GHOST_SINK_CHECK(irExprTaint(lowerExpr(nf.defaultValue, baseLowerCtx), area, program, emptyTaint), 'runtime_expr')) {
              reportLeak(
                diags,
                area,
                nf.defaultValue.span,
                `Variant field "${v.name.name}.${nf.name.name}" default cannot depend on ghost values.`,
              );
            }
          }
        }
      }
    }
  }
}
