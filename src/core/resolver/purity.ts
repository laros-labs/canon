import type { Expr, Outcome } from '../ast.ts';
import { visitExpr, visitOutcome } from '../ast-visit.ts';
import type { Diagnostic } from '../diagnostics.ts';
import { addDiag, type AreaEnv, type ProgramEnv } from '../env.ts';
import {
  checkExpr,
  checkOutcome,
  checkPattern,
  makeBaseContext,
  narrowCondition,
} from '../expr.ts';
import { callableContainsEntityType } from './cross-area.ts';
import { withTypeParams } from './generics.ts';

function recordRuleCall(node: Expr, out: Set<string>, area: AreaEnv): void {
  if (node.kind === 'call' && node.callee.kind === 'ref') {
    const segs = node.callee.name.segments;
    const name =
      segs.length === 1
        ? segs[0]!.name
        : segs.length === 2 && segs[0]!.name === area.areaName
          ? segs[1]!.name
          : null;
    if (name !== null) {
      const c = area.callables.get(name);
      if (c !== undefined && (c.kind === 'rule' || c.kind === 'grid')) {
        out.add(name);
      }
    }
  }
}

function collectRuleCallsInExpr(expr: Expr, out: Set<string>, area: AreaEnv): void {
  visitExpr(expr, (node) => {
    recordRuleCall(node, out, area);
  });
}

function collectRuleCallsInOutcome(outcome: Outcome, out: Set<string>, area: AreaEnv): void {
  visitOutcome(outcome, (node) => {
    recordRuleCall(node, out, area);
  });
}

export function checkAreaRulesAndPurity(
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
): void {
  const ruleNames: string[] = [];
  const edges = new Map<string, Set<string>>();
  for (const [name, c] of area.callables) {
    if (c.kind !== 'rule' && c.kind !== 'grid') continue;
    ruleNames.push(name);
    const deps = new Set<string>();
    if (c.kind === 'rule') {
      if (c.decl.body.kind === 'expr') {
        collectRuleCallsInExpr(c.decl.body.expr, deps, area);
      } else {
        for (const sk of c.decl.body.skips) collectRuleCallsInExpr(sk.condition, deps, area);
        for (const wh of c.decl.body.whens) {
          collectRuleCallsInExpr(wh.condition, deps, area);
          collectRuleCallsInOutcome(wh.outcome, deps, area);
        }
        if (c.decl.body.otherwise !== undefined) {
          collectRuleCallsInOutcome(c.decl.body.otherwise, deps, area);
        }
      }
    } else {
      for (const sk of c.decl.skips) collectRuleCallsInExpr(sk.condition, deps, area);
      for (const row of c.decl.rows) collectRuleCallsInOutcome(row.outcome, deps, area);
    }
    edges.set(name, deps);
  }

  const state = new Map<string, 0 | 1 | 2>();
  const topoOrder: string[] = [];
  const reportedCycle = new Set<string>();

  const dfs = (name: string, stack: string[]) => {
    const st = state.get(name) ?? 0;
    if (st === 2) return;
    if (st === 1) {
      if (!reportedCycle.has(name)) {
        reportedCycle.add(name);
        const entry = area.callables.get(name);
        if (entry !== undefined) {
          const idx = stack.indexOf(name);
          const cycle = [...stack.slice(idx), name].join(' -> ');
          addDiag(
            diags,
            'E210',
            area.file,
            entry.span,
            `Recursive rule/grid call cycle: ${cycle}.`,
            { area: area.areaName },
          );
        }
      }
      return;
    }
    state.set(name, 1);
    stack.push(name);
    for (const dep of edges.get(name) ?? []) {
      dfs(dep, stack);
    }
    stack.pop();
    state.set(name, 2);
    topoOrder.push(name);
  };

  for (const name of ruleNames) {
    dfs(name, []);
  }

  // Classify each rule/grid bottom-up via the canonical `expr.ts` checker
  // so every built-in (`unwrap_or`, `get`, `put`, `remove`, `min`, etc.) and narrowing rule matches.
  for (const name of topoOrder) {
    const entry = area.callables.get(name);
    if (entry === undefined || (entry.kind !== 'rule' && entry.kind !== 'grid')) continue;
    let readsState = false;
    const silentDiags: Diagnostic[] = [];
    const ctx = makeBaseContext(area, program, silentDiags, 'state_rule', {
      onStateRead: () => {
        readsState = true;
      },
    });
    for (const p of entry.params) {
      ctx.locals.set(p.name, p.type);
    }

    if (entry.kind === 'rule') {
      withTypeParams(area, entry.typeParams, () => {
        if (entry.decl.body.kind === 'expr') {
          checkExpr(entry.decl.body.expr, entry.returnType, ctx);
        } else {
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
          if (entry.decl.body.otherwise !== undefined) {
            checkOutcome(entry.decl.body.otherwise, entry.returnType, curCtx);
          }
        }
      });
      entry.purity = readsState ? 'state_reader' : 'pure';
      if (readsState && entry.typeParams !== undefined && entry.typeParams.length > 0) {
        addDiag(
          diags,
          'E212',
          area.file,
          entry.decl.name.span,
          `Generic rule "${entry.name}" must be pure and cannot read mutable state or call StateReader rules.`,
          { area: area.areaName },
        );
      }
    } else {
      for (const sk of entry.decl.skips) {
        checkExpr(sk.condition, { kind: 'bool' }, ctx);
      }
      for (const row of entry.decl.rows) {
        for (let i = 0; i < row.patterns.length; i++) {
          const pType = entry.params[i]?.type ?? { kind: 'error' as const };
          checkPattern(row.patterns[i]!, pType, ctx);
        }
        checkOutcome(row.outcome, entry.returnType, ctx);
      }
      if (readsState) {
        entry.purity = 'state_reader';
        addDiag(
          diags,
          'E212',
          area.file,
          entry.decl.name.span,
          `Grid "${entry.name}" cannot read mutable state or call StateReader rules.`,
          { area: area.areaName },
        );
      } else {
        entry.purity = 'pure';
      }
    }
  }

  const seenBareBindFns = new Set<string>();
  for (const clause of area.header.clauses) {
    if (clause.kind !== 'binds_fn' || clause.sig !== undefined) continue;
    const fnName = clause.name.name;
    if (seenBareBindFns.has(fnName)) {
      addDiag(
        diags,
        'E202',
        area.file,
        clause.name.span,
        `Duplicate "binds fn" declaration for "${fnName}".`,
        { area: area.areaName },
      );
      continue;
    }
    seenBareBindFns.add(fnName);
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
    } else if (target.kind !== 'rule' && target.kind !== 'grid') {
      addDiag(
        diags,
        'E507',
        area.file,
        clause.name.span,
        `"binds fn ${fnName}" can only bind a pure rule or grid, not a ${target.kind}.`,
        { area: area.areaName },
      );
    } else if (target.purity === 'state_reader') {
      addDiag(
        diags,
        'E507',
        area.file,
        clause.name.span,
        `"binds fn ${fnName}" cannot bind StateReader rule "${fnName}".`,
        { area: area.areaName },
      );
    } else if (target.kind === 'rule' && target.typeParams !== undefined && target.typeParams.length > 0) {
      addDiag(
        diags,
        'E507',
        area.file,
        clause.name.span,
        `"binds fn ${fnName}" cannot bind generic rule "${fnName}".`,
        { area: area.areaName },
      );
    }
  }

  for (const u of area.spec.uses) {
    for (const sym of u.symbols) {
      const imp = area.importedCallables.get(sym.name);
      if (imp === undefined || imp.area !== u.area.name) continue;
      if (imp.kind === 'rule' && imp.purity === 'state_reader') {
        addDiag(
          diags,
          'E220',
          area.file,
          sym.span,
          `Cannot import StateReader rule "${sym.name}" from area "${imp.area}"; cross-area calls must be pure.`,
          { area: area.areaName },
        );
      } else if (callableContainsEntityType(imp)) {
        addDiag(
          diags,
          'E220',
          area.file,
          sym.span,
          `Cannot import ${imp.kind} "${sym.name}" from area "${imp.area}" because its signature references a stateful entity.`,
          { area: area.areaName },
        );
      }
    }
  }
}
