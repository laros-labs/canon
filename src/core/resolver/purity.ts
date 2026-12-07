import type { Expr, Outcome } from '../ast.ts';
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

function collectRuleCallsInExpr(expr: Expr, out: Set<string>, area: AreaEnv): void {
  switch (expr.kind) {
    case 'int':
    case 'string':
    case 'bool':
    case 'unit':
    case 'none':
    case 'self':
    case 'unchanged_all':
    case 'state_field':
    case 'ref':
      return;
    case 'builtin':
      for (const a of expr.args) collectRuleCallsInExpr(a, out, area);
      return;
    case 'map_of':
      for (const e of expr.entries) {
        collectRuleCallsInExpr(e.key, out, area);
        collectRuleCallsInExpr(e.value, out, area);
      }
      return;
    case 'record_lit':
      for (const f of expr.fields) collectRuleCallsInExpr(f.value, out, area);
      return;
    case 'set_lit':
    case 'list_lit':
      for (const el of expr.elements) collectRuleCallsInExpr(el, out, area);
      return;
    case 'list_comp':
      collectRuleCallsInExpr(expr.expr, out, area);
      collectRuleCallsInExpr(expr.iter, out, area);
      if (expr.where !== undefined) collectRuleCallsInExpr(expr.where, out, area);
      return;
    case 'paren':
      collectRuleCallsInExpr(expr.inner, out, area);
      return;
    case 'field':
      collectRuleCallsInExpr(expr.target, out, area);
      return;
    case 'call': {
      if (expr.callee.kind === 'ref') {
        const segs = expr.callee.name.segments;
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
      collectRuleCallsInExpr(expr.callee, out, area);
      for (const a of expr.args) collectRuleCallsInExpr(a, out, area);
      return;
    }
    case 'with':
      collectRuleCallsInExpr(expr.target, out, area);
      for (const f of expr.fields) collectRuleCallsInExpr(f.value, out, area);
      return;
    case 'unary':
      collectRuleCallsInExpr(expr.operand, out, area);
      return;
    case 'labeled':
      collectRuleCallsInExpr(expr.expr, out, area);
      return;
    case 'binary':
      collectRuleCallsInExpr(expr.left, out, area);
      collectRuleCallsInExpr(expr.right, out, area);
      return;
    case 'quantified':
      collectRuleCallsInExpr(expr.iter, out, area);
      collectRuleCallsInExpr(expr.body, out, area);
      return;
    case 'if':
      collectRuleCallsInExpr(expr.cond, out, area);
      collectRuleCallsInExpr(expr.thenExpr, out, area);
      collectRuleCallsInExpr(expr.elseExpr, out, area);
      return;
    case 'let':
      collectRuleCallsInExpr(expr.value, out, area);
      collectRuleCallsInExpr(expr.body, out, area);
      return;
    case 'match':
      collectRuleCallsInExpr(expr.scrutinee, out, area);
      for (const arm of expr.arms) {
        collectRuleCallsInExpr(arm.expr, out, area);
      }
      return;
  }
}

function collectRuleCallsInOutcome(outcome: Outcome, out: Set<string>, area: AreaEnv): void {
  if (outcome.kind === 'expr') {
    collectRuleCallsInExpr(outcome.expr, out, area);
  }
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
      entry.purity = readsState ? 'state_reader' : 'pure';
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
