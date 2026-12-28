import type { EffectStmt, Expr, Outcome, QualifiedName } from '../ast.ts';
import { visitExpr, visitOutcome } from '../ast-visit.ts';
import { areaObligationsForOrigin } from '../canon_core.rules.canon.ts';
import type { Diagnostic } from '../diagnostics.ts';
import {
  addDiag,
  checkCrossPackageCallableRef,
  fileForSpan,
  isCrossPackageRef,
  lookupCallable,
  type AreaEnv,
  type CallableEntry,
  type ProgramEnv,
} from '../env.ts';
import { checkExpr, checkOutcome, checkPattern, makeBaseContext, narrowCondition, synthExpr } from '../expr.ts';
import { callableEntitiesAllowedInArea } from './cross-area.ts';
import { withTypeParams } from './generics.ts';
import { canonicalTargetId } from '../target.ts';
import { topoSortDag } from './topo.ts';

function localCallableName(qname: QualifiedName, area: AreaEnv): string | null {
  const segs = qname.segments;
  if (segs.length === 1) return segs[0]!.name;
  if (segs.length === 2 && segs[0]!.name === area.areaName) return segs[1]!.name;
  return null;
}

function recordCallInExpr(node: Expr, out: Set<string>, area: AreaEnv, allowedKinds: ReadonlySet<CallableEntry['kind']>): void {
  if (node.kind !== 'call' || node.callee.kind !== 'ref') return;
  const name = localCallableName(node.callee.name, area);
  if (name === null) return;
  const c = area.callables.get(name);
  if (c !== undefined && allowedKinds.has(c.kind)) out.add(name);
}

function collectExprCalls(expr: Expr, out: Set<string>, area: AreaEnv, kinds: ReadonlySet<CallableEntry['kind']>): void {
  visitExpr(expr, node => recordCallInExpr(node, out, area, kinds));
}

function collectOutcomeCalls(outcome: Outcome, out: Set<string>, area: AreaEnv, kinds: ReadonlySet<CallableEntry['kind']>): void {
  visitOutcome(outcome, node => recordCallInExpr(node, out, area, kinds));
}

function collectEffectCalls(effects: readonly EffectStmt[], out: Set<string>, area: AreaEnv): void {
  for (const eff of effects) {
    if (eff.kind === 'effect_call') {
      const name = localCallableName(eff.target, area);
      if (name !== null && area.callables.get(name)?.kind === 'effect') out.add(name);
    } else if (eff.kind === 'if') {
      collectEffectCalls(eff.thenEffects, out, area);
      if (eff.elseEffects !== undefined) collectEffectCalls(eff.elseEffects, out, area);
    } else if (eff.kind === 'for_each') {
      collectEffectCalls(eff.effects, out, area);
    } else if (eff.kind === 'for_each_in') {
      collectExprCalls(eff.iter, new Set(), area, new Set());
      collectEffectCalls(eff.effects, out, area);
    }
  }
}

function topoSortCallables(
  names: readonly string[],
  edges: ReadonlyMap<string, ReadonlySet<string>>,
  kindLabel: string,
  area: AreaEnv,
  diags: Diagnostic[],
): string[] {
  return topoSortDag(
    names,
    name => edges.get(name) ?? [],
    (cycle, name) => {
      const entry = area.callables.get(name);
      if (entry !== undefined) {
        addDiag(diags, 'E210', fileForSpan(area, entry.span), entry.span, `Recursive ${kindLabel} call cycle: ${cycle.join(' -> ')}.`, {
          area: area.areaName,
        });
      }
    },
  );
}

export function checkAreaRulesAndPurity(area: AreaEnv, program: ProgramEnv, diags: Diagnostic[]): void {
  const ruleNames: string[] = [];
  const ruleEdges = new Map<string, Set<string>>();
  const ruleKinds = new Set<CallableEntry['kind']>(['rule', 'grid']);
  const checkNames: string[] = [],
    checkEdges = new Map<string, Set<string>>();
  const effectNames: string[] = [],
    effectEdges = new Map<string, Set<string>>();
  const queryNames: string[] = [],
    queryEdges = new Map<string, Set<string>>();
  const queryKinds = new Set<CallableEntry['kind']>(['query']);

  for (const [name, c] of area.callables) {
    if (c.kind === 'rule' || c.kind === 'grid') {
      ruleNames.push(name);
      const deps = new Set<string>();
      if (c.kind === 'rule') {
        if (c.decl.body.kind === 'expr') collectExprCalls(c.decl.body.expr, deps, area, ruleKinds);
        else {
          for (const sk of c.decl.body.skips) collectExprCalls(sk.condition, deps, area, ruleKinds);
          for (const wh of c.decl.body.whens) {
            collectExprCalls(wh.condition, deps, area, ruleKinds);
            collectOutcomeCalls(wh.outcome, deps, area, ruleKinds);
          }
          if (c.decl.body.otherwise !== undefined) collectOutcomeCalls(c.decl.body.otherwise, deps, area, ruleKinds);
        }
      } else {
        for (const sk of c.decl.skips) collectExprCalls(sk.condition, deps, area, ruleKinds);
        for (const row of c.decl.rows) collectOutcomeCalls(row.outcome, deps, area, ruleKinds);
      }
      ruleEdges.set(name, deps);
    } else if (c.kind === 'check') {
      checkNames.push(name);
      const deps = new Set<string>();
      for (const pe of c.decl.preEffects) {
        if (pe.kind === 'check_call') {
          const target = localCallableName(pe.target, area);
          if (target !== null && area.callables.get(target)?.kind === 'check') deps.add(target);
        }
      }
      checkEdges.set(name, deps);
    } else if (c.kind === 'effect') {
      effectNames.push(name);
      const deps = new Set<string>();
      collectEffectCalls(c.decl.effects, deps, area);
      effectEdges.set(name, deps);
    } else if (c.kind === 'query') {
      queryNames.push(name);
      const deps = new Set<string>();
      for (const r of c.decl.requires) collectExprCalls(r, deps, area, queryKinds);
      for (const pe of c.decl.preEffects) {
        if (pe.kind === 'let') {
          if (pe.stmt.value.kind === 'CreateExpr' || pe.stmt.value.kind === 'CreateEachExpr' || pe.stmt.value.kind === 'ChooseExpr')
            continue;
          collectExprCalls(pe.stmt.value, deps, area, queryKinds);
        } else if (pe.kind === 'refuse') {
          collectExprCalls(pe.clause.condition, deps, area, queryKinds);
          collectExprCalls(pe.clause.errorExpr, deps, area, queryKinds);
        } else {
          for (const a of pe.args) collectExprCalls(a, deps, area, queryKinds);
        }
      }
      if (c.decl.returnExpr !== undefined) collectExprCalls(c.decl.returnExpr, deps, area, queryKinds);
      queryEdges.set(name, deps);
    }
  }

  const ruleOrder = topoSortCallables(ruleNames, ruleEdges, 'rule/grid', area, diags);
  const checkOrder = topoSortCallables(checkNames, checkEdges, 'check', area, diags);
  topoSortCallables(effectNames, effectEdges, 'effect', area, diags);
  topoSortCallables(queryNames, queryEdges, 'query', area, diags);

  for (const name of ruleOrder) {
    const entry = area.callables.get(name);
    if (entry === undefined || (entry.kind !== 'rule' && entry.kind !== 'grid')) continue;
    let readsState = false;
    const ctx = makeBaseContext(area, program, [], 'state_rule', {
      onStateRead: () => {
        readsState = true;
      },
    });
    for (const p of entry.params) ctx.locals.set(p.name, p.type);
    if (entry.kind === 'rule') {
      withTypeParams(area, entry.typeParams, () => {
        if (entry.decl.body.kind === 'expr') checkExpr(entry.decl.body.expr, entry.returnType, ctx);
        else {
          let curCtx = ctx;
          for (const sk of entry.decl.body.skips) {
            checkExpr(sk.condition, { kind: 'bool' }, curCtx);
            curCtx = narrowCondition(sk.condition, curCtx).elseCtx;
          }
          for (const wh of entry.decl.body.whens) {
            checkExpr(wh.condition, { kind: 'bool' }, curCtx);
            const { thenCtx, elseCtx } = narrowCondition(wh.condition, curCtx);
            checkOutcome(wh.outcome, entry.returnType, thenCtx);
            curCtx = elseCtx;
          }
          if (entry.decl.body.otherwise !== undefined) checkOutcome(entry.decl.body.otherwise, entry.returnType, curCtx);
        }
      });
      entry.purity = readsState ? 'state_reader' : 'pure';
      if (readsState && entry.typeParams !== undefined && entry.typeParams.length > 0) {
        addDiag(
          diags,
          'E212',
          fileForSpan(area, entry.decl.name.span),
          entry.decl.name.span,
          `Generic rule "${entry.name}" must be pure and cannot read mutable state or call StateReader rules.`,
          { area: area.areaName },
        );
      }
    } else {
      for (const sk of entry.decl.skips) checkExpr(sk.condition, { kind: 'bool' }, ctx);
      for (const row of entry.decl.rows) {
        for (let i = 0; i < row.patterns.length; i++)
          checkPattern(row.patterns[i]!, entry.params[i]?.type ?? { kind: 'error' as const }, ctx);
        checkOutcome(row.outcome, entry.returnType, ctx);
      }
      if (readsState) {
        entry.purity = 'state_reader';
        addDiag(
          diags,
          'E212',
          fileForSpan(area, entry.decl.name.span),
          entry.decl.name.span,
          `Grid "${entry.name}" cannot read mutable state or call StateReader rules.`,
          { area: area.areaName },
        );
      } else entry.purity = 'pure';
    }
  }

  for (const name of checkOrder) {
    const entry = area.callables.get(name);
    if (entry === undefined || entry.kind !== 'check') continue;
    let readsState = false;
    const ctx = makeBaseContext(area, program, [], 'check', {
      onStateRead: () => {
        readsState = true;
      },
    });
    for (const p of entry.params) ctx.locals.set(p.name, p.type);
    for (const pe of entry.decl.preEffects) {
      if (
        pe.kind === 'let' &&
        pe.stmt.value.kind !== 'CreateExpr' &&
        pe.stmt.value.kind !== 'CreateEachExpr' &&
        pe.stmt.value.kind !== 'ChooseExpr'
      ) {
        const lt = synthExpr(pe.stmt.value, ctx);
        ctx.locals.set(pe.stmt.name.name, lt);
      } else if (pe.kind === 'refuse') {
        checkExpr(pe.clause.condition, { kind: 'bool' }, ctx);
        checkExpr(pe.clause.errorExpr, entry.errorType, ctx);
      } else if (pe.kind === 'check_call') {
        for (const a of pe.args) synthExpr(a, ctx);
        const sub = lookupCallable(area, program, pe.target).entry;
        if (sub?.kind === 'check' && sub.purity === 'state_reader') readsState = true;
      }
    }
    entry.purity = readsState ? 'state_reader' : 'pure';
  }

  const bareBindKeys = new Set<string>();
  const bareBindNames = new Set<string>();
  if (areaObligationsForOrigin(area.origin).check_binds) {
    for (const clause of area.header.clauses) {
      if (clause.kind !== 'binds_fn' || clause.sig !== undefined) continue;
      const fnName = clause.name.name;
      const tKey = clause.forTarget !== undefined ? canonicalTargetId(clause.forTarget.name) : '*';
      const seenKey = `${fnName}::${tKey}`;
      const starKey = `${fnName}::*`;
      if (bareBindKeys.has(seenKey) || bareBindKeys.has(starKey) || (tKey === '*' && bareBindNames.has(fnName))) {
        addDiag(diags, 'E202', area.file, clause.name.span, `Duplicate "binds fn" declaration for "${fnName}".`, { area: area.areaName });
        continue;
      }
      bareBindKeys.add(seenKey);
      bareBindNames.add(fnName);
      const target = area.callables.get(fnName);
      if (target === undefined) {
        addDiag(
          diags,
          'E201',
          area.file,
          clause.name.span,
          `"binds fn ${fnName}" does not match any rule or grid in area "${area.areaName}".`,
          { area: area.areaName },
        );
      } else if (target.kind !== 'rule' && target.kind !== 'grid' && !(target.kind === 'binds_fn' && target.isExternFn === true)) {
        addDiag(
          diags,
          'E507',
          area.file,
          clause.name.span,
          `"binds fn ${fnName}" can only bind a pure rule, grid, or extern fn, not a ${target.kind}.`,
          { area: area.areaName },
        );
      } else if (target.purity === 'state_reader') {
        addDiag(diags, 'E507', area.file, clause.name.span, `"binds fn ${fnName}" cannot bind StateReader rule "${fnName}".`, {
          area: area.areaName,
        });
      } else if (target.kind === 'rule' && target.typeParams !== undefined && target.typeParams.length > 0) {
        addDiag(diags, 'E507', area.file, clause.name.span, `"binds fn ${fnName}" cannot bind generic rule "${fnName}".`, {
          area: area.areaName,
        });
      }
    }
  }

  for (const u of area.spec.uses) {
    for (const sym of u.symbols) {
      const imp = area.importedCallables.get(sym.name);
      if (imp === undefined || imp.area !== u.area.name) continue;
      const targetArea = program.areas.get(imp.area);
      if (targetArea !== undefined && isCrossPackageRef(area, targetArea)) {
        const depCallErr = checkCrossPackageCallableRef(area, targetArea, imp, `${imp.area}::${sym.name}`);
        if (depCallErr !== null) {
          addDiag(diags, depCallErr.code, fileForSpan(area, sym.span), sym.span, depCallErr.message, { area: area.areaName });
        }
        continue;
      }
      if (imp.kind === 'rule' && imp.purity === 'state_reader' && !area.readsAreas.has(imp.area)) {
        addDiag(
          diags,
          'E220',
          fileForSpan(area, sym.span),
          sym.span,
          `Cannot import StateReader rule "${sym.name}" from area "${imp.area}" without "reads ${imp.area}".`,
          { area: area.areaName },
        );
      } else if (!callableEntitiesAllowedInArea(imp, area)) {
        addDiag(
          diags,
          'E220',
          fileForSpan(area, sym.span),
          sym.span,
          `Cannot import ${imp.kind} "${sym.name}" from area "${imp.area}" because its signature references a stateful entity outside "reads".`,
          { area: area.areaName },
        );
      }
    }
  }
}
