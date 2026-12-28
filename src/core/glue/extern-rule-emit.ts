/**
 * Pure shared planner & emitter for generated app rules that transitively depend on `extern fn`s.
 * Injects `<Area>Externs` parameter and routes every extern call through the guarded wrapper
 * (`createGuarded<Area>Externs` / `create_guarded_<area>_externs` / `Guarded<Area>Externs`).
 *
 * Pure module: zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { Expr, RuleDecl } from '../ast.ts';
import type { AreaEnv, ProgramEnv } from '../env.ts';
import { getAreaRequiredExterns } from '../checker/extern-check.ts';
import { emitContractPredicateExpr, type ContractTargetDialect } from './contract-expr-emit.ts';
import { formatExternTargetType, type ContractSpecPlan, type ExternTypeTable } from './contracts.ts';

export interface ExternDependentRule {
  readonly decl: RuleDecl;
  readonly name: string;
  readonly params: readonly { readonly name: string; readonly type: import('../types.ts').SemType }[];
  readonly returnType: import('../types.ts').SemType;
  readonly requiredExterns: readonly string[];
}

/** Collects rules in `area` whose transitive dependencies include at least one `extern fn`. */
export function collectExternDependentRules(
  area: AreaEnv,
  program: ProgramEnv,
  plans: readonly ContractSpecPlan[],
): readonly ExternDependentRule[] {
  const reqMap = getAreaRequiredExterns(area);
  const localExternNames = new Set(plans.map(p => p.ownerName));
  const out: ExternDependentRule[] = [];
  for (const decl of area.spec.decls) {
    if (decl.kind !== 'RuleDecl') continue;
    const reqs = reqMap.get(decl.name.name);
    if (reqs === undefined || reqs.length === 0) continue;
    // Only emit rules whose externs belong to this area's Externs interface
    const localReqs = reqs.filter(k => k.startsWith(`${area.areaName}::`) && localExternNames.has(k.slice(area.areaName.length + 2)));
    if (localReqs.length === 0) continue;
    const entry = area.callables.get(decl.name.name);
    if (entry === undefined || entry.kind !== 'rule') continue;
    if (decl.body.kind !== 'expr') continue;
    out.push({
      decl,
      name: decl.name.name,
      params: entry.params.map(p => ({ name: p.name, type: p.type })),
      returnType: entry.returnType,
      requiredExterns: localReqs,
    });
  }
  void program;
  return out;
}

function toPascal(snake: string): string {
  return snake.split('_').filter(s => s.length > 0).map(s => s[0]!.toUpperCase() + s.slice(1)).join('');
}

function toCamel(snake: string): string {
  const p = toPascal(snake);
  return p.length > 0 ? p[0]!.toLowerCase() + p.slice(1) : p;
}

/** Lowers a rule body expression with extern calls dispatched via `_g` and helper calls forwarding `_g`. */
export function emitExternAwareRuleExpr(
  expr: Expr,
  dialect: ContractTargetDialect,
  externNames: ReadonlySet<string>,
  helperRuleNames: ReadonlySet<string>,
): string | null {
  const rec = (e: Expr): string | null => emitExternAwareRuleExpr(e, dialect, externNames, helperRuleNames);
  if (expr.kind === 'if') {
    const c = rec(expr.cond);
    const t = rec(expr.thenExpr);
    const el = rec(expr.elseExpr);
    if (c === null || t === null || el === null) return null;
    if (dialect === 'ts') return `((${c}) ? (${t}) : (${el}))`;
    if (dialect === 'python') return `((${t}) if (${c}) else (${el}))`;
    return `if ${c} { ${t} } else { ${el} }`;
  }
  if (expr.kind === 'binary') {
    const l = rec(expr.left);
    const r = rec(expr.right);
    if (l === null || r === null) return null;
    if (expr.op === 'and') return `(${l} ${dialect === 'python' ? 'and' : '&&'} ${r})`;
    if (expr.op === 'or') return `(${l} ${dialect === 'python' ? 'or' : '||'} ${r})`;
    if (expr.op === '==') return dialect === 'ts' ? `_canonEq(${l}, ${r})` : `(${l} == ${r})`;
    if (expr.op === '!=') return dialect === 'ts' ? `(!_canonEq(${l}, ${r}))` : `(${l} != ${r})`;
    if (expr.op === 'div') return dialect === 'python' ? `(${l} // ${r})` : `(${l} / ${r})`;
    if (expr.op === '+' || expr.op === '-' || expr.op === '*' || expr.op === 'mod' || expr.op === '<' || expr.op === '<=' || expr.op === '>' || expr.op === '>=') {
      const op = expr.op === 'mod' ? '%' : expr.op;
      return `(${l} ${op} ${r})`;
    }
    return null;
  }
  if (expr.kind === 'unary') {
    const op = rec(expr.operand);
    if (op === null) return null;
    if (expr.op === 'not') return dialect === 'python' ? `(not (${op}))` : `(!(${op}))`;
    return `(-(${op}))`;
  }
  if (expr.kind === 'call' && expr.callee.kind === 'ref') {
    const segs = expr.callee.name.segments;
    const rawName = segs[segs.length - 1]!.name;
    const args = expr.args.map(rec);
    if (args.some(a => a === null)) return null;
    if (externNames.has(rawName)) {
      const fnId = dialect === 'ts' ? toCamel(rawName) : rawName;
      return dialect === 'rust' ? `_g.${fnId}(${args.join(', ')})?` : `_g.${fnId}(${args.join(', ')})`;
    }
    if (helperRuleNames.has(rawName)) {
      const fnId = dialect === 'ts' ? toCamel(rawName) : rawName;
      const withExt = [...args, '_g'];
      return dialect === 'rust' ? `${fnId}(${withExt.join(', ')})?` : `${fnId}(${withExt.join(', ')})`;
    }
    return null;
  }
  if (expr.kind === 'paren') {
    const inner = rec(expr.inner);
    return inner !== null ? `(${inner})` : null;
  }
  return emitContractPredicateExpr(expr, dialect);
}

/** Emits target-specific rule wrappers with injected `<Area>Externs` parameter. */
export function emitExternAwareRuleLines(params: {
  readonly areaName: string;
  readonly rules: readonly ExternDependentRule[];
  readonly plans: readonly ContractSpecPlan[];
  readonly dialect: ContractTargetDialect;
  readonly typeTable: ExternTypeTable;
}): readonly string[] {
  const { areaName, rules, plans, dialect, typeTable } = params;
  if (rules.length === 0) return [];
  const externNames = new Set(plans.map(p => p.ownerName));
  const helperNames = new Set(rules.map(r => r.name));
  const iface = `${toPascal(areaName)}Externs`;
  const lines: string[] = [];

  for (const r of rules) {
    if (r.decl.body.kind !== 'expr') continue;
    const body = emitExternAwareRuleExpr(r.decl.body.expr, dialect, externNames, helperNames);
    if (body === null) continue;
    const ret = formatExternTargetType(r.returnType, typeTable);
    if (dialect === 'ts') {
      const ps = r.params.map(p => `${p.name}: ${formatExternTargetType(p.type, typeTable)}`);
      ps.push(`externs: ${iface}`);
      lines.push(`export function ${toCamel(r.name)}(${ps.join(', ')}): ${ret} {`);
      lines.push(`  const _g = createGuarded${iface}(externs);`);
      lines.push(`  return ${body};`);
      lines.push('}', '');
    } else if (dialect === 'python') {
      const ps = r.params.map(p => `${p.name}: ${formatExternTargetType(p.type, typeTable)}`);
      ps.push(`externs: ${iface}`);
      lines.push(`def ${r.name}(${ps.join(', ')}) -> ${ret}:`);
      lines.push(`    _g = create_guarded_${areaName}_externs(externs)`);
      lines.push(`    return ${body}`);
      lines.push('');
    } else {
      const ps = r.params.map(p => `${p.name}: ${formatExternTargetType(p.type, typeTable)}`);
      lines.push(`fn _${r.name}_impl<T: ${iface}>(${[...ps, `_g: &Guarded${iface}<T>`].join(', ')}) -> Result<${ret}, CanonExternContractError> {`);
      const implBody = emitExternAwareRuleExpr(r.decl.body.expr, dialect, externNames, helperNames);
      const patchedImpl = implBody !== null ? implBody.replace(/\b([a-z_][a-z0-9_]*)\(([^)]*), _g\)\?/g, (m, fn: string, a: string) => helperNames.has(fn) ? `_${fn}_impl(${a}, _g)?` : m) : body;
      lines.push(`    Ok(${patchedImpl})`);
      lines.push('}');
      lines.push(`pub fn ${r.name}<T: ${iface}>(${[...ps, `externs: T`].join(', ')}) -> Result<${ret}, CanonExternContractError> {`);
      lines.push(`    let _g = Guarded${iface}::new(externs);`);
      lines.push(`    _${r.name}_impl(${[...r.params.map(p => p.name), '&_g'].join(', ')})`);
      lines.push('}', '');
    }
  }
  return lines;
}
