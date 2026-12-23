import { makeDiagnostic, type Diagnostic } from '../diagnostics.ts';
import { fileForSpan, type AreaEnv, type ProgramEnv } from '../env.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import type { IrArea, IrExpr, IrOutcome, IrQuantItem } from '../ir/types.ts';
import { someSemType } from '../type-walk.ts';
import { unwrapType, type SemType } from '../types.ts';

const ORACLE_ONLY_BUILTINS: ReadonlySet<string> = new Set([
  'to_set',
  'to_list',
  'first',
  'last',
  'nth',
  'slice',
  'flatten',
  'concat',
  'contains',
  'starts_with',
  'ends_with',
  'concat_str',
  'trim',
  'lower_ascii',
  'upper_ascii',
  'entries',
]);

const SET_COMP_FOLD_BUILTINS: ReadonlySet<string> = new Set(['sum', 'min_of', 'max_of', 'join_of', 'meet_of', 'union_all']);

function containsRecValueAdt(t: SemType): boolean {
  return someSemType(t, node => (node.kind === 'union' || node.kind === 'record') && node.isRec === true, { unwrap: true });
}

function unwrapParens(expr: IrExpr): IrExpr {
  let cur = expr;
  while (cur.kind === 'paren' || cur.kind === 'labeled') {
    cur = cur.kind === 'paren' ? cur.inner : cur.expr;
  }
  return cur;
}

function isSetBackedListComp(expr: IrExpr): expr is Extract<IrExpr, { kind: 'list_comp' }> {
  return expr.kind === 'list_comp' && unwrapType(expr.iter.type).kind === 'set';
}

function getCallBuiltinName(expr: IrExpr): string | null {
  if (expr.kind === 'builtin') return expr.name;
  if (expr.kind === 'call' && expr.target.kind === 'builtin') return expr.target.name;
  return null;
}

class AlloySubsetAnalyzer {
  private readonly program: ProgramEnv;
  private readonly callableMemo = new Map<string, string | null>();
  private readonly visiting = new Set<string>();

  constructor(program: ProgramEnv) {
    this.program = program;
  }

  private firstIn(exprs: readonly (IrExpr | undefined)[], irArea: IrArea): string | null {
    for (const e of exprs) {
      if (e === undefined) continue;
      const r = this.findInExpr(e, irArea);
      if (r !== null) return r;
    }
    return null;
  }

  private findInRule(areaName: string, ruleName: string): string | null {
    const key = `rule:${areaName}::${ruleName}`;
    if (this.callableMemo.has(key)) return this.callableMemo.get(key)!;
    if (this.visiting.has(key)) return null;
    const area = this.program.areas.get(areaName);
    if (area === undefined) return null;
    const irArea = getOrLowerArea(area, this.program);
    const rule = irArea.rulesByName.get(ruleName);
    if (rule === undefined) return null;

    this.visiting.add(key);
    let reason: string | null = null;
    if (rule.body.kind === 'expr') {
      reason = this.findInExpr(rule.body.expr, irArea);
    } else {
      reason = this.firstIn(
        rule.body.skips.map(s => s.condition),
        irArea,
      );
      if (reason === null) {
        for (const br of rule.body.branches) {
          reason = this.firstIn([br.condition], irArea) ?? this.findInOutcome(br.outcome, irArea);
          if (reason !== null) break;
        }
      }
      if (reason === null && rule.body.otherwise !== undefined) {
        reason = this.findInOutcome(rule.body.otherwise, irArea);
      }
    }
    this.visiting.delete(key);
    this.callableMemo.set(key, reason);
    return reason;
  }

  private findInQuery(areaName: string, queryName: string): string | null {
    const key = `query:${areaName}::${queryName}`;
    if (this.callableMemo.has(key)) return this.callableMemo.get(key)!;
    if (this.visiting.has(key)) return null;
    const area = this.program.areas.get(areaName);
    if (area === undefined) return null;
    const irArea = getOrLowerArea(area, this.program);
    const q = irArea.queriesByName.get(queryName);
    if (q === undefined) return null;

    this.visiting.add(key);
    let reason = this.firstIn(q.requires, irArea);
    if (reason === null) {
      for (const pe of q.preEffects) {
        if (pe.kind === 'let_expr') reason = this.findInExpr(pe.value, irArea);
        else if (pe.kind === 'refuse') reason = this.firstIn([pe.condition, pe.errorExpr], irArea);
        if (reason !== null) break;
      }
    }
    if (reason === null) reason = this.firstIn([q.returnExpr], irArea);
    this.visiting.delete(key);
    this.callableMemo.set(key, reason);
    return reason;
  }

  private findInOutcome(outcome: IrOutcome, irArea: IrArea): string | null {
    return outcome.kind === 'expr' ? this.findInExpr(outcome.expr, irArea) : null;
  }

  private findInListCompParts(comp: Extract<IrExpr, { kind: 'list_comp' }>, irArea: IrArea): string | null {
    return this.firstIn([comp.expr, comp.iter, comp.where], irArea);
  }

  findInQuantifiers(quants: readonly IrQuantItem[], irArea: IrArea): string | null {
    for (const q of quants) {
      if (q.kind === 'vars') {
        if (containsRecValueAdt(q.varType)) return 'recursive "rec" value ADT in quantifier binder';
        const r = this.firstIn([q.permExpr], irArea);
        if (r !== null) return r;
      }
    }
    return null;
  }

  findInExpr(expr: IrExpr, irArea: IrArea): string | null {
    if (containsRecValueAdt(expr.type)) return 'recursive "rec" value ADT';
    const builtinName = getCallBuiltinName(expr);
    if (builtinName !== null) {
      const args = (expr as Extract<IrExpr, { kind: 'builtin' | 'call' }>).args;
      if (ORACLE_ONLY_BUILTINS.has(builtinName)) return `Oracle-only built-in "${builtinName}()"`;
      if (builtinName === 'len') {
        const arg0 = args[0] !== undefined ? unwrapParens(args[0]) : undefined;
        if (arg0 === undefined || !isSetBackedListComp(arg0)) {
          return 'Oracle-only built-in "len()" (only len([e for x in set_expr where ...]) is Alloy-supported)';
        }
        return this.findInListCompParts(arg0, irArea);
      }
      if (SET_COMP_FOLD_BUILTINS.has(builtinName)) {
        const arg0 = args[0] !== undefined ? unwrapParens(args[0]) : undefined;
        if (arg0 !== undefined && isSetBackedListComp(arg0)) {
          return this.findInListCompParts(arg0, irArea) ?? this.firstIn(args.slice(1), irArea);
        }
      }
      return this.firstIn(args, irArea);
    }

    switch (expr.kind) {
      case 'unit':
      case 'bool':
      case 'int':
      case 'string':
      case 'none':
      case 'local':
      case 'self':
      case 'state_field':
      case 'unchanged_all':
      case 'ctor_ref':
      case 'type_ref':
      case 'unresolved':
      case 'hole':
        return null;
      case 'labeled':
        return this.findInExpr(expr.expr, irArea);
      case 'paren':
        return this.findInExpr(expr.inner, irArea);
      case 'field':
      case 'tuple_proj':
        return this.findInExpr(expr.target, irArea);
      case 'record_lit':
        return this.firstIn(
          expr.fields.map(f => f.value),
          irArea,
        );
      case 'record_update':
        return this.firstIn([expr.target, ...expr.fields.map(f => f.value)], irArea);
      case 'list_lit':
        return 'Oracle-only List literal';
      case 'list_comp':
        return 'Oracle-only List comprehension';
      case 'set_lit':
      case 'tuple_lit':
        return this.firstIn(expr.elements, irArea);
      case 'map_of':
        if (expr.comp !== undefined) {
          if (unwrapType(expr.comp.iter.type).kind !== 'set') {
            return 'Oracle-only List-backed Map comprehension';
          }
          return this.firstIn([expr.comp.key, expr.comp.value, expr.comp.iter, expr.comp.where], irArea);
        }
        return this.firstIn(
          expr.entries.flatMap(e => [e.key, e.value]),
          irArea,
        );
      case 'set_comp':
        return this.firstIn([expr.expr, expr.iter, expr.where], irArea);
      case 'closure':
        return this.firstIn([expr.roots, expr.step], irArea);
      case 'terminal':
        return this.firstIn([expr.start, expr.step], irArea);
      case 'join_over':
        return this.firstIn([expr.iter, expr.body], irArea);
      case 'quantified':
        if (containsRecValueAdt(expr.itemType)) return 'recursive "rec" value ADT in quantifier binder';
        return this.firstIn([expr.iter, expr.body], irArea);
      case 'unary':
        return this.findInExpr(expr.operand, irArea);
      case 'binary':
        return this.firstIn([expr.left, expr.right], irArea);
      case 'if':
        return this.firstIn([expr.cond, expr.thenExpr, expr.elseExpr], irArea);
      case 'let':
        if (expr.declaredType !== undefined && containsRecValueAdt(expr.declaredType)) {
          return 'recursive "rec" value ADT in let binding';
        }
        return this.firstIn([expr.value, expr.body], irArea);
      case 'match':
        return this.firstIn([expr.scrutinee, ...expr.arms.map(a => a.expr)], irArea);
      case 'builtin':
        return this.firstIn(expr.args, irArea);
      case 'decimal':
        return null;
      case 'combinator': {
        const parts: IrExpr[] = [expr.list];
        if (expr.init !== undefined) parts.push(expr.init);
        if (expr.sortKeys !== undefined) {
          for (const sk of expr.sortKeys) parts.push(sk.expr);
        } else {
          parts.push(expr.body);
        }
        return this.firstIn(parts, irArea);
      }
      case 'call': {
        const argErr = this.firstIn(expr.args, irArea);
        if (argErr !== null) return argErr;
        if (expr.target.kind === 'binds_fn') return `external binds fn "${expr.target.name}"`;
        if (expr.target.kind === 'rule' || expr.target.kind === 'grid') {
          return this.findInRule(expr.target.area ?? irArea.areaName, expr.target.name);
        }
        if (expr.target.kind === 'query') {
          return this.findInQuery(expr.target.area ?? irArea.areaName, expr.target.name);
        }
        return null;
      }
      default: {
        const _ex: never = expr;
        void _ex;
        return null;
      }
    }
  }
}

/**
 * Statically checks Alloy-subset eligibility for `area` (`E404` for core state `rec` fields,
 * invariants, and `[inductive]` laws; `W413` for non-`[inductive]` stateful laws; skips `[pure]` laws).
 */
export function checkAreaAlloySubset(
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  analyzer = new AlloySubsetAnalyzer(program),
): void {
  for (const [fieldName, fieldInfo] of area.stateFields) {
    if (containsRecValueAdt(fieldInfo.type)) {
      diags.push(
        makeDiagnostic(
          'E404',
          fileForSpan(area, fieldInfo.span),
          fieldInfo.span,
          `State field "${fieldName}" uses a recursive "rec" value ADT, which cannot be encoded in Alloy; use entity/atom links instead.`,
          { area: area.areaName },
        ),
      );
    }
  }

  for (const decl of area.spec.decls) {
    if (decl.kind !== 'EntityDecl' && decl.kind !== 'AtomDecl') continue;
    const sem = area.types.get(decl.name.name)?.semType;
    if (sem === undefined) continue;
    const entries =
      sem.kind === 'entity'
        ? [...sem.fields.entries()].map(([k, v]) => [k, v.type] as const)
        : sem.kind === 'atom'
          ? [...sem.fields.entries()]
          : [];
    for (const [fName, fType] of entries) {
      if (!containsRecValueAdt(fType)) continue;
      const astField = decl.fields.find(f => f.name.name === fName);
      const diagSpan = astField?.span ?? decl.span;
      diags.push(
        makeDiagnostic(
          'E404',
          fileForSpan(area, diagSpan),
          diagSpan,
          `${sem.kind === 'entity' ? 'Entity' : 'Atom'} "${decl.name.name}" field "${fName}" uses a recursive "rec" value ADT, which cannot be encoded in Alloy.`,
          { area: area.areaName },
        ),
      );
    }
  }

  const irArea = getOrLowerArea(area, program);
  for (const inv of irArea.invariants) {
    const reason = analyzer.findInExpr(inv.expr, irArea);
    if (reason !== null) {
      diags.push(
        makeDiagnostic(
          'E404',
          fileForSpan(area, inv.span),
          inv.span,
          `Invariant "${inv.name}" uses ${reason}, which cannot be encoded in Alloy.`,
          { area: area.areaName },
        ),
      );
    }
  }
  for (const law of irArea.laws) {
    if (law.mode === 'pure') continue;
    const reason =
      analyzer.findInQuantifiers(law.quantifiers, irArea) ??
      (law.where !== undefined ? analyzer.findInExpr(law.where, irArea) : null) ??
      analyzer.findInExpr(law.body, irArea);
    if (reason === null) continue;
    diags.push(
      makeDiagnostic(
        law.inductive ? 'E404' : 'W413',
        fileForSpan(area, law.span),
        law.span,
        law.inductive
          ? `[inductive] law "${law.name}" uses ${reason}, which cannot be encoded in Alloy.`
          : `Law "${law.name}" uses ${reason} and will be sliced out of Alloy and verified via fast-check.`,
        { severity: law.inductive ? 'error' : 'warning', area: area.areaName },
      ),
    );
  }
}
