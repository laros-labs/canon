/**
 * Core IR analyzer building `TransactionPlan` descriptors for F06–F09.
 *
 * Pure module (zero `node:` / `bun:` / `typescript` imports).
 */

import { chooseOrderBasis } from '../../canon_core.rules.canon.ts';
import type { AreaEnv, ProgramEnv } from '../../env.ts';
import { unwrapType, type SemType } from '../../types.ts';
import type { IrArea, IrEffect, IrExpr, IrPat, IrPreEffect } from '../types.ts';
import { visitIrEffect, visitIrExpr, visitIrOutcome } from '../visit.ts';
import {
  resolveSetOrderBasisForElem,
  resolveUnionVariantProjection,
  type ChoosePlan,
  type SetAlgebraPlan,
  type UnionPatternProjectionPlan,
} from './types.ts';

function lookupUnionType(
  area: AreaEnv,
  program: ProgramEnv,
  typeName: string | undefined,
): Extract<SemType, { kind: 'union' }> | undefined {
  if (typeName === undefined) return undefined;
  const local = area.types.get(typeName)?.semType ?? area.importedTypes.get(typeName)?.semType;
  if (local !== undefined) {
    const u = unwrapType(local);
    if (u.kind === 'union') return u;
  }
  for (const dep of program.areaOrder) {
    const entry = dep.types.get(typeName)?.semType;
    if (entry !== undefined) {
      const u = unwrapType(entry);
      if (u.kind === 'union') return u;
    }
  }
  return undefined;
}

function collectPatternProjections(
  pat: IrPat,
  depth: number,
  ownerKind: UnionPatternProjectionPlan['ownerKind'],
  ownerName: string,
  area: AreaEnv,
  program: ProgramEnv,
  out: UnionPatternProjectionPlan[],
): void {
  const nextDepth = pat.kind === 'paren' ? depth : depth + 1;
  switch (pat.kind) {
    case 'wildcard':
    case 'bool':
    case 'none':
    case 'in_subset':
    case 'binder':
    case 'set':
      return;
    case 'some':
    case 'ok':
    case 'err':
      collectPatternProjections(pat.inner, nextDepth, ownerKind, ownerName, area, program, out);
      return;
    case 'paren':
      collectPatternProjections(pat.inner, depth, ownerKind, ownerName, area, program, out);
      return;
    case 'record':
      for (const fp of pat.fieldPats) {
        collectPatternProjections(fp.pattern, nextDepth, ownerKind, ownerName, area, program, out);
      }
      return;
    case 'tuple':
      for (const el of pat.elements) {
        collectPatternProjections(el, nextDepth, ownerKind, ownerName, area, program, out);
      }
      return;
    case 'any_of':
      for (const item of pat.items) {
        collectPatternProjections(item, depth, ownerKind, ownerName, area, program, out);
      }
      return;
    case 'variant': {
      if (pat.targetKind === 'union') {
        const patTypeUnwrapped = unwrapType(pat.type);
        const unionType = patTypeUnwrapped.kind === 'union' ? patTypeUnwrapped : lookupUnionType(area, program, pat.typeName);
        const proj = resolveUnionVariantProjection(unionType, pat.variantName);
        out.push({
          ownerKind,
          ownerName,
          typeName: pat.typeName ?? unionType?.name ?? '',
          variantName: pat.variantName,
          layout: proj.layout,
          accessMode: proj.accessMode,
          ...(proj.namedFields !== undefined ? { namedFields: proj.namedFields } : {}),
          positionalArity: proj.positionalArity,
          isNested: depth > 0,
          source: { area: area.areaName, symbol: `${ownerName}:${pat.variantName}`, span: pat.span },
        });
      }
      for (const arg of pat.args) {
        collectPatternProjections(arg, nextDepth, ownerKind, ownerName, area, program, out);
      }
      return;
    }
  }
}

/** Returns `true` when every `local` reference inside `expr` is bound by `inScope` or an inner binder. */
export function exprHasAllLocalsBound(expr: IrExpr, inScope: ReadonlySet<string>): boolean {
  let ok = true;
  const boundLocals = new Set<string>(inScope);
  const walk = (node: IrExpr): void => {
    if (!ok) return;
    if (node.kind === 'local') {
      if (!boundLocals.has(node.name)) ok = false;
      return;
    }
    if (node.kind === 'let') {
      walk(node.value);
      const had = boundLocals.has(node.name);
      boundLocals.add(node.name);
      walk(node.body);
      if (!had) boundLocals.delete(node.name);
      return;
    }
    if (node.kind === 'set_comp' || node.kind === 'list_comp') {
      walk(node.iter);
      const had = boundLocals.has(node.item);
      boundLocals.add(node.item);
      if (node.where !== undefined) walk(node.where);
      walk(node.expr);
      if (!had) boundLocals.delete(node.item);
      return;
    }
    if (node.kind === 'quantified' || node.kind === 'join_over') {
      walk(node.iter);
      const had = boundLocals.has(node.item);
      boundLocals.add(node.item);
      walk(node.body);
      if (!had) boundLocals.delete(node.item);
      return;
    }
    visitIrExpr(node, child => {
      if (child === node) return;
      walk(child);
      return false;
    });
  };
  walk(expr);
  return ok;
}

function analyzePreEffects(
  preEffects: readonly IrPreEffect[],
  ownerKind: 'action' | 'query',
  ownerName: string,
  paramNames: readonly string[],
  area: AreaEnv,
  program: ProgramEnv,
  unionPatterns: UnionPatternProjectionPlan[],
  chooses: ChoosePlan[],
  setOps: SetAlgebraPlan[],
  onExpr: (e: IrExpr, kind: SetAlgebraPlan['ownerKind'], name: string) => void,
): void {
  const scope = new Set<string>(paramNames);
  for (const pe of preEffects) {
    switch (pe.kind) {
      case 'let_expr':
        onExpr(pe.value, ownerKind, ownerName);
        scope.add(pe.name);
        break;
      case 'create':
        for (const f of pe.fields) onExpr(f.value, ownerKind, ownerName);
        if (pe.when !== undefined) onExpr(pe.when, ownerKind, ownerName);
        scope.add(pe.name);
        break;
      case 'create_each':
        onExpr(pe.iter, ownerKind, ownerName);
        for (const f of pe.fields) onExpr(f.value, ownerKind, ownerName);
        scope.add(pe.name);
        break;
      case 'refuse':
        onExpr(pe.condition, ownerKind, ownerName);
        onExpr(pe.errorExpr, ownerKind, ownerName);
        break;
      case 'choose': {
        if (pe.domain.kind === 'in') onExpr(pe.domain.iter, ownerKind, ownerName);
        if (pe.where !== undefined) onExpr(pe.where, ownerKind, ownerName);
        const iterOk = pe.domain.kind !== 'in' || exprHasAllLocalsBound(pe.domain.iter, scope);
        const whereScope = new Set(scope);
        whereScope.add(pe.binderName);
        const whereOk = pe.where === undefined || exprHasAllLocalsBound(pe.where, whereScope);
        const itemUnwrapped = unwrapType(pe.itemType);
        const isKeyedEntity = itemUnwrapped.kind === 'entity' || itemUnwrapped.kind === 'atom';
        chooses.push({
          ownerKind,
          ownerName,
          name: pe.name,
          binderName: pe.binderName,
          itemType: pe.itemType,
          isKeyedEntity,
          orderBasis: chooseOrderBasis(isKeyedEntity),
          domainKind: pe.domain.kind,
          hasWhere: pe.where !== undefined,
          dominatingBindings: Object.freeze([...scope]),
          hasDominatingBinding: iterOk && whereOk,
          source: { area: area.areaName, symbol: `${ownerName}:${pe.name}`, span: pe.span },
        });
        scope.add(pe.name);
        break;
      }
    }
  }
  void unionPatterns;
  void setOps;
}

/** Collects all F06/F07/F08/F09 `TransactionPlan` descriptors across `irArea`. */
export function analyzeAreaTransactionPlan(
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
): {
  readonly unionPatterns: readonly UnionPatternProjectionPlan[];
  readonly chooses: readonly ChoosePlan[];
  readonly setOps: readonly SetAlgebraPlan[];
} {
  const unionPatterns: UnionPatternProjectionPlan[] = [];
  const chooses: ChoosePlan[] = [];
  const setOps: SetAlgebraPlan[] = [];

  const onExpr = (expr: IrExpr, ownerKind: UnionPatternProjectionPlan['ownerKind'], ownerName: string): void => {
    visitIrExpr(expr, node => {
      if (node.kind === 'match') {
        for (const arm of node.arms) {
          collectPatternProjections(arm.pattern, 0, ownerKind, ownerName, area, program, unionPatterns);
        }
      } else if (node.kind === 'binary' && (node.op === 'inter' || node.op === 'diff')) {
        const resType = unwrapType(node.type);
        const elemType = resType.kind === 'set' ? resType.elem : undefined;
        if (elemType !== undefined) {
          const orderBasis = resolveSetOrderBasisForElem(elemType);
          setOps.push({
            ownerKind,
            ownerName,
            op: node.op === 'inter' ? 'set_op_intersect' : 'set_op_difference',
            isEnumOrSubset: orderBasis === 'enum_order_declaration',
            orderBasis,
            source: { area: area.areaName, symbol: ownerName, span: node.span },
          });
        }
      }
    });
  };
  const onEffect = (eff: IrEffect, ownerKind: 'action', ownerName: string): void => {
    visitIrEffect(eff, node => {
      onExpr(node, ownerKind, ownerName);
      return false;
    });
  };

  for (const rule of irArea.rules) {
    if (rule.body.kind === 'expr') {
      onExpr(rule.body.expr, 'rule', rule.name);
      continue;
    }
    for (const s of rule.body.skips) onExpr(s.condition, 'rule', rule.name);
    for (const b of rule.body.branches) {
      if (b.patterns !== undefined) {
        for (const p of b.patterns) collectPatternProjections(p, 0, 'rule', rule.name, area, program, unionPatterns);
      }
      if (b.condition !== undefined) onExpr(b.condition, 'rule', rule.name);
      visitIrOutcome(b.outcome, e => {
        onExpr(e, 'rule', rule.name);
        return false;
      });
    }
    if (rule.body.otherwise !== undefined) {
      visitIrOutcome(rule.body.otherwise, e => {
        onExpr(e, 'rule', rule.name);
        return false;
      });
    }
  }
  for (const q of irArea.queries) {
    for (const req of q.requires) onExpr(req, 'query', q.name);
    analyzePreEffects(
      q.preEffects,
      'query',
      q.name,
      q.params.map(p => p.name),
      area,
      program,
      unionPatterns,
      chooses,
      setOps,
      onExpr,
    );
    if (q.returnExpr !== undefined) onExpr(q.returnExpr, 'query', q.name);
  }
  for (const a of irArea.actions) {
    for (const req of a.requires) onExpr(req, 'action', a.name);
    analyzePreEffects(
      a.preEffects,
      'action',
      a.name,
      a.params.map(p => p.name),
      area,
      program,
      unionPatterns,
      chooses,
      setOps,
      onExpr,
    );
    for (const eff of a.effects) onEffect(eff, 'action', a.name);
    if (a.returnExpr !== undefined) onExpr(a.returnExpr, 'action', a.name);
  }
  for (const inv of irArea.invariants) onExpr(inv.expr, 'invariant', inv.name);
  for (const law of irArea.laws) {
    if (law.where !== undefined) onExpr(law.where, 'law', law.name);
    onExpr(law.body, 'law', law.name);
  }

  return { unionPatterns, chooses, setOps };
}
