import type { EntityDecl, EntityField } from '../ast.ts';
import { acyclicMaxHopsValid, storeIndexRank, storePreferCandidate } from '../canon_core.rules.canon.ts';
import type { AcyclicCheckVerdict, IndexKind } from '../canon_core.types.canon.ts';
import type { Diagnostic, Span } from '../diagnostics.ts';
import { addDiag, fileForSpan, type AreaEnv, type ProgramEnv } from '../env-state.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import type { IrEffect, IrExpr, IrRule, ResolvedAccessPath } from '../ir/types.ts';
import { visitIrEffect, visitIrExpr } from '../ir/visit.ts';
import { someSemType } from '../type-walk.ts';
import { formatSemType, unwrapType, type SemType } from '../types.ts';
import { isOrdScalarType } from './decimal-check.ts';
import { resolveAccessPathForPredicate, unwrapParensLabels } from './store-plan-match.ts';

export { resolveAccessPathForPredicate } from './store-plan-match.ts';

export function checkAcyclicMaxHops(hops: number): AcyclicCheckVerdict {
  return acyclicMaxHopsValid(hops);
}

export function rankStoreIndexKind(kind: IndexKind): number {
  return storeIndexRank(kind);
}

export function preferStoreIndexCandidate(
  rankA: number,
  eqLenA: number,
  orderA: number,
  rankB: number,
  eqLenB: number,
  orderB: number,
): boolean {
  return storePreferCandidate(rankA, eqLenA, orderA, rankB, eqLenB, orderB);
}

type EntitySem = Extract<SemType, { kind: 'entity' }>;
export const MAX_ACYCLIC_HOPS = 1024;
export const DEFAULT_ACYCLIC_HOPS = 32;

export function isValidKeyType(t: SemType): boolean {
  const u = unwrapType(t);
  if (u.kind === 'error') return true;
  if (u.kind === 'option') return false;
  if (u.kind === 'tuple') return u.elems.length > 0 && u.elems.every(isOrdScalarType);
  if (u.kind === 'record') return u.fields.size > 0 && [...u.fields.values()].every(isOrdScalarType);
  return isOrdScalarType(u);
}

export function areaHasKeyedEntity(area: AreaEnv): boolean {
  for (const t of area.types.values()) {
    if (t.area !== area.areaName) continue;
    const u = unwrapType(t.semType);
    if (u.kind === 'entity' && u.keyField !== undefined) return true;
  }
  return false;
}

function validateEntityDeclDecls(decl: EntityDecl, area: AreaEnv, diags: Diagnostic[]): void {
  const tEntry = area.types.get(decl.name.name);
  if (tEntry === undefined) return;
  const ent = unwrapType(tEntry.semType);
  if (ent.kind !== 'entity') return;
  const diagAt = (code: Diagnostic['code'], span: Span, msg: string) =>
    addDiag(diags, code, fileForSpan(area, span), span, msg, { area: area.areaName });

  const keys: readonly EntityField[] = decl.keys ?? [];
  for (let i = 1; i < keys.length; i++) {
    diagAt('E420', keys[i]!.span, `Entity "${decl.name.name}" declares more than one "key" field.`);
  }
  if (keys.length >= 1) {
    const k = keys[0]!;
    const fInfo = ent.fields.get(k.name.name);
    if (k.isGhost || fInfo?.isGhost) {
      diagAt('E421', k.span, `Key field "${decl.name.name}.${k.name.name}" cannot be ghost.`);
    } else if (fInfo !== undefined && !isValidKeyType(fInfo.type)) {
      diagAt('E421', k.type.span, `Key field "${decl.name.name}.${k.name.name}" has invalid key type ${formatSemType(fInfo.type)}.`);
    }
  }

  const seenIdx = new Set<string>();
  for (const idx of decl.indexes ?? []) {
    if (seenIdx.has(idx.name.name))
      diagAt('E421', idx.name.span, `Duplicate ${idx.kind} "${idx.name.name}" on entity "${decl.name.name}".`);
    seenIdx.add(idx.name.name);
    if (idx.fields.length === 0) {
      diagAt('E421', idx.span, `${idx.kind} "${idx.name.name}" on entity "${decl.name.name}" must specify at least one field.`);
      continue;
    }
    for (const f of idx.fields) {
      const fInfo = ent.fields.get(f.name);
      if (fInfo === undefined) diagAt('E421', f.span, `${idx.kind} "${idx.name.name}" references unknown field "${f.name}".`);
      else if (fInfo.isGhost) diagAt('E421', f.span, `${idx.kind} "${idx.name.name}" cannot reference ghost field "${f.name}".`);
    }
  }

  for (const ac of decl.acyclics ?? []) {
    const fInfo = ent.fields.get(ac.field.name);
    if (fInfo === undefined) {
      diagAt('E421', ac.field.span, `acyclic references unknown field "${ac.field.name}" on entity "${decl.name.name}".`);
      continue;
    }
    if (fInfo.isGhost) {
      diagAt('E421', ac.field.span, `acyclic field "${decl.name.name}.${ac.field.name}" cannot be ghost.`);
      continue;
    }
    const fu = unwrapType(fInfo.type);
    const elemU = fu.kind === 'option' ? unwrapType(fu.elem) : undefined;
    if (fu.kind !== 'option' || elemU?.kind !== 'entity' || elemU.area !== ent.area || elemU.name !== ent.name) {
      diagAt(
        'E425',
        ac.span,
        `acyclic field "${decl.name.name}.${ac.field.name}" must have type ${decl.name.name}?, got ${formatSemType(fInfo.type)}.`,
      );
    }
    if (ac.maxHops !== undefined) {
      const hops = ac.isNegative ? -Number(ac.maxHops.value) : Number(ac.maxHops.value);
      if (!Number.isInteger(hops) || checkAcyclicMaxHops(hops) !== 'acyclic_ok') {
        diagAt('E425', ac.maxHops.span, `acyclic max_hops must be between 1 and ${MAX_ACYCLIC_HOPS}, got ${hops}.`);
      }
    }
  }
}

function asEntityScanBuiltin(expr: IrExpr): { kind: 'instances' | 'scan_all'; entity: EntitySem; span: Span } | null {
  const cur = unwrapParensLabels(expr);
  const name = cur.kind === 'builtin' ? cur.name : cur.kind === 'call' && cur.target.kind === 'builtin' ? cur.target.name : null;
  const args = cur.kind === 'builtin' || cur.kind === 'call' ? cur.args : null;
  if ((name !== 'instances' && name !== 'scan_all') || args === null || args.length !== 1) return null;
  const argU = unwrapType(args[0]!.type);
  return argU.kind === 'entity' ? { kind: name, entity: argU, span: cur.span } : null;
}

function checkEntityKeyed(t: SemType, span: Span, area: AreaEnv, diags: Diagnostic[], reported: Set<string>): void {
  someSemType(
    t,
    node => {
      if (node.kind === 'entity' && node.keyField === undefined) {
        const key = `${node.area}::${node.name}:${span.start.offset}`;
        if (!reported.has(key)) {
          reported.add(key);
          addDiag(
            diags,
            'E423',
            fileForSpan(area, span),
            span,
            `StorePort area "${area.areaName}" cannot touch unkeyed entity "${node.name}".`,
            { area: area.areaName },
          );
        }
      }
      return false;
    },
    { unwrap: true, enterEntity: false },
  );
}

function warnScanAll(area: AreaEnv, entity: string, span: Span, diags: Diagnostic[]): void {
  addDiag(diags, 'W431', fileForSpan(area, span), span, `Explicit full scan "scan_all(${entity})" in StorePort code.`, {
    severity: 'warning',
    area: area.areaName,
  });
}

function handleScanNode(
  ownerNode: { resolvedAccessPath?: ResolvedAccessPath },
  scan: { kind: 'instances' | 'scan_all'; entity: EntitySem; span: Span },
  item: string,
  pred: IrExpr | undefined,
  errSpan: Span,
  area: AreaEnv,
  diags: Diagnostic[],
  reportedE423: Set<string>,
): void {
  checkEntityKeyed(scan.entity, scan.span, area, diags, reportedE423);
  if (scan.kind === 'scan_all') {
    ownerNode.resolvedAccessPath = {
      kind: 'scan_all',
      area: scan.entity.area,
      entity: scan.entity.name,
      ...(pred !== undefined ? { residualFilter: pred } : {}),
    };
    warnScanAll(area, scan.entity.name, scan.span, diags);
  } else {
    const ap = resolveAccessPathForPredicate(scan.entity, item, pred);
    if (ap !== null) ownerNode.resolvedAccessPath = ap;
    else
      addDiag(
        diags,
        'E426',
        fileForSpan(area, errSpan),
        errSpan,
        `Unindexed scan on entity "${scan.entity.name}"; add a matching key/unique/index prefix or wrap in scan_all(${scan.entity.name}).`,
        { area: area.areaName },
      );
  }
}

function inspectIrExpr(
  expr: IrExpr,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  visited: Set<string>,
  reportedE423: Set<string>,
): void {
  const handledIters = new Set<IrExpr>();
  visitIrExpr(expr, node => {
    if (handledIters.has(node)) return false;
    checkEntityKeyed(node.type, node.span, area, diags, reportedE423);

    if (node.kind === 'terminal') {
      const step = unwrapParensLabels(node.step);
      const itemU = unwrapType(node.itemType);
      const ac =
        itemU.kind === 'entity' && step.kind === 'field' && step.target.kind === 'local' && step.target.name === node.item
          ? itemU.acyclics?.find(a => a.field === step.field)
          : undefined;
      if (ac === undefined) {
        addDiag(
          diags,
          'E427',
          fileForSpan(area, node.span),
          node.span,
          `Executable terminal(...) requires direct traversal of an "acyclic" field.`,
          { area: area.areaName },
        );
      } else {
        (node as { maxHops?: number }).maxHops = ac.maxHops;
      }
    }

    if (node.kind === 'map_of' && node.comp !== undefined) {
      const scan = asEntityScanBuiltin(node.comp.iter);
      if (scan !== null) {
        handledIters.add(unwrapParensLabels(node.comp.iter));
        handleScanNode(
          node.comp as { resolvedAccessPath?: ResolvedAccessPath },
          scan,
          node.comp.item,
          node.comp.where,
          node.span,
          area,
          diags,
          reportedE423,
        );
      }
    }

    if (node.kind === 'quantified' || node.kind === 'set_comp' || node.kind === 'list_comp') {
      const scan = asEntityScanBuiltin(node.iter);
      if (scan !== null) {
        handledIters.add(unwrapParensLabels(node.iter));
        const bodyU = node.kind === 'quantified' ? unwrapParensLabels(node.body) : undefined;
        const pred =
          node.kind === 'quantified'
            ? node.quantifier === 'all' && bodyU?.kind === 'binary' && bodyU.op === 'implies'
              ? bodyU.left
              : node.quantifier === 'exists'
                ? node.body
                : undefined
            : node.where;
        handleScanNode(node as { resolvedAccessPath?: ResolvedAccessPath }, scan, node.item, pred, node.span, area, diags, reportedE423);
      }
    }

    const standalone = asEntityScanBuiltin(node);
    if (standalone !== null) {
      checkEntityKeyed(standalone.entity, standalone.span, area, diags, reportedE423);
      if (standalone.kind === 'scan_all') {
        const target = unwrapParensLabels(node);
        if (target.kind === 'builtin') {
          (target as { resolvedAccessPath?: ResolvedAccessPath }).resolvedAccessPath = {
            kind: 'scan_all',
            area: standalone.entity.area,
            entity: standalone.entity.name,
          };
        }
        warnScanAll(area, standalone.entity.name, standalone.span, diags);
      } else {
        addDiag(
          diags,
          'E426',
          fileForSpan(area, standalone.span),
          standalone.span,
          `Bare "instances(${standalone.entity.name})" requires an indexed predicate or explicit scan_all(${standalone.entity.name}).`,
          { area: area.areaName },
        );
      }
      return false;
    }

    if (node.kind === 'call' && (node.target.kind === 'rule' || node.target.kind === 'grid' || node.target.kind === 'query')) {
      const targetArea = node.target.area ?? area.areaName;
      const key = `${targetArea}::${node.target.kind}:${node.target.name}`;
      if (!visited.has(key)) {
        visited.add(key);
        const owner = program.areas.get(targetArea);
        if (owner !== undefined) {
          const irOwner = getOrLowerArea(owner, program);
          if (node.target.kind === 'query') {
            const q = irOwner.queriesByName.get(node.target.name);
            if (q !== undefined) inspectCallable(q, undefined, area, program, diags, visited, reportedE423);
          } else {
            const rule = irOwner.rulesByName.get(node.target.name);
            if (rule !== undefined && !rule.isGhost) inspectIrRule(rule, area, program, diags, visited, reportedE423);
          }
        }
      }
    }
  });
}

function inspectIrRule(
  rule: IrRule,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  visited: Set<string>,
  reportedE423: Set<string>,
): void {
  for (const p of rule.params) checkEntityKeyed(p.type, p.span, area, diags, reportedE423);
  checkEntityKeyed(rule.returnType, rule.span, area, diags, reportedE423);
  if (rule.body.kind === 'expr') return inspectIrExpr(rule.body.expr, area, program, diags, visited, reportedE423);
  for (const sk of rule.body.skips) inspectIrExpr(sk.condition, area, program, diags, visited, reportedE423);
  for (const br of rule.body.branches) {
    if (br.condition !== undefined) inspectIrExpr(br.condition, area, program, diags, visited, reportedE423);
    if (br.outcome.kind === 'expr') inspectIrExpr(br.outcome.expr, area, program, diags, visited, reportedE423);
  }
  if (rule.body.otherwise?.kind === 'expr') inspectIrExpr(rule.body.otherwise.expr, area, program, diags, visited, reportedE423);
}

function inspectIrEffects(
  effects: readonly IrEffect[],
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  visited: Set<string>,
  reportedE423: Set<string>,
): void {
  for (const eff of effects) {
    if (eff.kind === 'ghost_block') continue;
    if (eff.kind === 'for_each') {
      checkEntityKeyed(eff.entityType, eff.span, area, diags, reportedE423);
      const entU = unwrapType(eff.entityType);
      if (entU.kind === 'entity') {
        const ap = resolveAccessPathForPredicate(entU, eff.item, eff.where);
        if (ap !== null) (eff as { resolvedAccessPath?: ResolvedAccessPath }).resolvedAccessPath = ap;
        else
          addDiag(
            diags,
            'E426',
            fileForSpan(area, eff.span),
            eff.span,
            `Unindexed "for each ${eff.item}: ${entU.name}" in StorePort area "${area.areaName}".`,
            { area: area.areaName },
          );
      }
      if (eff.where !== undefined) inspectIrExpr(eff.where, area, program, diags, visited, reportedE423);
      inspectIrEffects(eff.effects, area, program, diags, visited, reportedE423);
    } else if (eff.kind === 'for_each_in') {
      checkEntityKeyed(eff.itemType, eff.span, area, diags, reportedE423);
      inspectIrExpr(eff.iter, area, program, diags, visited, reportedE423);
      inspectIrEffects(eff.effects, area, program, diags, visited, reportedE423);
    } else if (eff.kind === 'if') {
      inspectIrExpr(eff.condition, area, program, diags, visited, reportedE423);
      inspectIrEffects(eff.thenEffects, area, program, diags, visited, reportedE423);
      if (eff.elseEffects !== undefined) inspectIrEffects(eff.elseEffects, area, program, diags, visited, reportedE423);
    } else if (eff.kind === 'block') {
      for (const b of eff.bindings) inspectIrExpr(b.value, area, program, diags, visited, reportedE423);
      inspectIrEffects(eff.effects, area, program, diags, visited, reportedE423);
    } else {
      visitIrEffect(eff, node => inspectIrExpr(node, area, program, diags, visited, reportedE423));
    }
  }
}

function inspectCallable(
  callable: {
    readonly params: readonly { readonly type: SemType; readonly span: Span }[];
    readonly returnType: SemType;
    readonly errorType: SemType;
    readonly span: Span;
    readonly requires: readonly IrExpr[];
    readonly preEffects: readonly import('../ir/types.ts').IrPreEffect[];
    readonly returnExpr?: IrExpr;
  },
  effects: readonly IrEffect[] | undefined,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  visited: Set<string>,
  reportedE423: Set<string>,
): void {
  for (const p of callable.params) checkEntityKeyed(p.type, p.span, area, diags, reportedE423);
  checkEntityKeyed(callable.returnType, callable.span, area, diags, reportedE423);
  checkEntityKeyed(callable.errorType, callable.span, area, diags, reportedE423);
  for (const r of callable.requires) inspectIrExpr(r, area, program, diags, visited, reportedE423);
  for (const pe of callable.preEffects) {
    if (pe.kind === 'let_expr') inspectIrExpr(pe.value, area, program, diags, visited, reportedE423);
    else if (pe.kind === 'create') {
      checkEntityKeyed(pe.entityType, pe.span, area, diags, reportedE423);
      for (const f of pe.fields) inspectIrExpr(f.value, area, program, diags, visited, reportedE423);
      if (pe.when !== undefined) inspectIrExpr(pe.when, area, program, diags, visited, reportedE423);
    } else if (pe.kind === 'create_each') {
      checkEntityKeyed(pe.entityType, pe.span, area, diags, reportedE423);
      inspectIrExpr(pe.iter, area, program, diags, visited, reportedE423);
      for (const f of pe.fields) inspectIrExpr(f.value, area, program, diags, visited, reportedE423);
    } else if (pe.kind === 'choose') {
      if (pe.domain.kind === 'in') inspectIrExpr(pe.domain.iter, area, program, diags, visited, reportedE423);
      if (pe.where !== undefined) inspectIrExpr(pe.where, area, program, diags, visited, reportedE423);
    } else if (pe.kind === 'refuse') {
      inspectIrExpr(pe.condition, area, program, diags, visited, reportedE423);
      inspectIrExpr(pe.errorExpr, area, program, diags, visited, reportedE423);
    }
  }
  if (effects !== undefined) inspectIrEffects(effects, area, program, diags, visited, reportedE423);
  if (callable.returnExpr !== undefined) inspectIrExpr(callable.returnExpr, area, program, diags, visited, reportedE423);
}

export function checkAreaStorePlan(area: AreaEnv, program: ProgramEnv, diags: Diagnostic[]): void {
  for (const decl of area.spec.decls) {
    if (decl.kind === 'EntityDecl') validateEntityDeclDecls(decl, area, diags);
  }
  if (!areaHasKeyedEntity(area)) return;

  const irArea = getOrLowerArea(area, program);
  (irArea as { isStorePort?: boolean }).isStorePort = true;
  const visited = new Set<string>();
  const reportedE423 = new Set<string>();

  for (const decl of area.spec.decls) {
    if ((decl.kind === 'ActionDecl' || decl.kind === 'QueryDecl') && decl.isPub) {
      const irAct = decl.kind === 'ActionDecl' ? irArea.actions.find(a => a.name === decl.name.name) : undefined;
      const callable = irAct ?? irArea.queriesByName.get(decl.name.name);
      if (callable !== undefined) inspectCallable(callable, irAct?.effects, area, program, diags, visited, reportedE423);
    } else if ((decl.kind === 'RuleDecl' || decl.kind === 'GridDecl') && decl.isPub && !(decl.kind === 'RuleDecl' && decl.isGhost)) {
      const key = `${area.areaName}::${decl.kind === 'RuleDecl' ? 'rule' : 'grid'}:${decl.name.name}`;
      if (!visited.has(key)) {
        visited.add(key);
        const rule = irArea.rulesByName.get(decl.name.name);
        if (rule !== undefined && !rule.isGhost) inspectIrRule(rule, area, program, diags, visited, reportedE423);
      }
    }
  }
}
