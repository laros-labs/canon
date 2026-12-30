/**
 * Rule resolution/inlining, state snapshot structs, and exact `i128` scaled
 * `CanonDecimal` helpers for Rust Edition 2024 workflow codegen (`workflow-emit.ts`).
 */

import {
  resolveWorkflowRulePlan,
  unwrapType,
  type AreaEnv,
  type IrRule,
  type ProgramEnv,
  type SemType,
  type WorkflowDepsPlan,
  type WorkflowStateFieldRef,
} from '../../../core/emitter-sdk.ts';
import { escapeRustIdent, rsPascalName, rsSnakeName } from './context.ts';
import { emitRsWfExpr, emitRsWfPat, type RustWfCtx, type RustWfRuleCallTarget } from './workflow-expr.ts';

export interface RustWorkflowRuleResolveOptions {
  readonly area?: AreaEnv;
  readonly program?: ProgramEnv;
  readonly importTypesFrom?: string;
}

export interface ResolvedRustWorkflowRules {
  readonly ruleCalls: Map<string, RustWfRuleCallTarget>;
  readonly inlineRules: {
    readonly irRule: IrRule;
    readonly ident: string;
    readonly stateFields: Map<string, WorkflowStateFieldRef>;
    readonly needsState: boolean;
  }[];
  readonly stateByRuleKey: Map<string, Map<string, WorkflowStateFieldRef>>;
}

export const RS_WF_CANON_DECIMAL_LINES: readonly string[] = [
  '#[derive(Debug, Clone, Copy, Hash)]',
  'pub struct CanonDecimal { pub mantissa: i128, pub scale: u8 }',
  '#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]',
  'pub enum CanonRoundingMode { HalfEven, HalfUp, HalfDown, Floor, Ceil, Trunc }',
  'fn _wf_pow10(n: u8) -> i128 { let mut r: i128 = 1; for _ in 0..n { r = r.checked_mul(10).expect("decimal scale overflow"); } r }',
  'impl CanonDecimal {',
  '    fn cmp_dec(&self, other: &Self) -> std::cmp::Ordering {',
  '        let s = self.scale.max(other.scale);',
  '        let a = self.mantissa.checked_mul(_wf_pow10(s - self.scale)).expect("decimal cmp overflow");',
  '        let b = other.mantissa.checked_mul(_wf_pow10(s - other.scale)).expect("decimal cmp overflow");',
  '        a.cmp(&b)',
  '    }',
  '    pub fn add_dec(self, rhs: Self, _precision: u8, target_scale: u8) -> Result<Self, &\'static str> {',
  '        let s = self.scale.max(rhs.scale).max(target_scale);',
  '        let a = self.mantissa.checked_mul(_wf_pow10(s - self.scale)).ok_or("decimal align overflow")?;',
  '        let b = rhs.mantissa.checked_mul(_wf_pow10(s - rhs.scale)).ok_or("decimal align overflow")?;',
  '        let sum = a.checked_add(b).ok_or("decimal add overflow")?;',
  '        let m = if s > target_scale { let d = _wf_pow10(s - target_scale); if sum % d != 0 { return Err("non-exact decimal add scale"); } sum / d } else { sum };',
  '        Ok(Self { mantissa: if m == 0 { 0 } else { m }, scale: target_scale })',
  '    }',
  '    pub fn sub_dec(self, rhs: Self, precision: u8, target_scale: u8) -> Result<Self, &\'static str> {',
  '        self.add_dec(Self { mantissa: -rhs.mantissa, scale: rhs.scale }, precision, target_scale)',
  '    }',
  '    pub fn mul_dec(self, rhs: Self, _precision: u8, target_scale: u8, _mode: CanonRoundingMode) -> Result<Self, &\'static str> {',
  '        let prod = self.mantissa.checked_mul(rhs.mantissa).ok_or("decimal mul overflow")?;',
  '        let ps = (self.scale as u32) + (rhs.scale as u32);',
  '        let ts = target_scale as u32;',
  '        let m = if ps > ts { prod / _wf_pow10((ps - ts) as u8) } else if ps < ts { prod.checked_mul(_wf_pow10((ts - ps) as u8)).ok_or("decimal mul scale overflow")? } else { prod };',
  '        Ok(Self { mantissa: if m == 0 { 0 } else { m }, scale: target_scale })',
  '    }',
  '}',
  'impl PartialEq for CanonDecimal { fn eq(&self, other: &Self) -> bool { self.cmp_dec(other) == std::cmp::Ordering::Equal } }',
  'impl Eq for CanonDecimal {}',
  'impl PartialOrd for CanonDecimal { fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> { Some(self.cmp_dec(other)) } }',
  'impl Ord for CanonDecimal { fn cmp(&self, other: &Self) -> std::cmp::Ordering { self.cmp_dec(other) } }',
  'impl fmt::Display for CanonDecimal {',
  '    fn fmt(&self, f: &mut fmt::Formatter<\'_>) -> fmt::Result {',
  '        if self.scale == 0 { return write!(f, "{}", self.mantissa); }',
  '        let neg = self.mantissa < 0;',
  '        let digits = self.mantissa.unsigned_abs().to_string();',
  '        let sc = self.scale as usize;',
  '        if neg { write!(f, "-")?; }',
  '        if digits.len() <= sc { write!(f, "0.{}{}", "0".repeat(sc - digits.len()), digits) }',
  '        else { let sp = digits.len() - sc; write!(f, "{}.{}", &digits[..sp], &digits[sp..]) }',
  '    }',
  '}',
  '',
];

function groupBy<T>(items: Iterable<T>, keyFn: (item: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const item of items) {
    const k = keyFn(item);
    const list = out.get(k) ?? [];
    list.push(item);
    out.set(k, list);
  }
  return out;
}

function ruleAliasIdent(area: string, name: string): string {
  return escapeRustIdent(`_wf_rule_${rsSnakeName(area)}_${rsSnakeName(name)}`);
}

/** Resolves all workflow rule calls (local and cross-area) to uniquely named inlined Rust helpers. */
export function resolveRustWorkflowRules(
  areaName: string,
  allDeps: readonly WorkflowDepsPlan[],
  options: RustWorkflowRuleResolveOptions,
): ResolvedRustWorkflowRules {
  const plan = resolveWorkflowRulePlan(areaName, allDeps, {
    ...(options.area !== undefined ? { area: options.area } : {}),
    ...(options.program !== undefined ? { program: options.program } : {}),
    targetLabel: 'Rust workflow codegen',
    formatAliasIdent: ruleAliasIdent,
    formatExportName: name => name,
    throwOnMissing: true,
  });
  return { ruleCalls: plan.ruleCalls, inlineRules: plan.inlineRules, stateByRuleKey: plan.stateByRuleKey };
}

export function buildRsStateFieldExprMap(
  stateFields: ReadonlyMap<string, WorkflowStateFieldRef>,
  root = '_wf_state',
): Map<string, string> {
  const out = new Map<string, string>();
  for (const f of stateFields.values()) {
    out.set(f.key, `${root}.${escapeRustIdent(rsSnakeName(f.area))}.${escapeRustIdent(rsSnakeName(f.field))}`);
  }
  return out;
}

/** Emits `<Prefix><Area>State` and `<Prefix>StateSnapshot` structs for workflow/rule state reads. */
export function emitRsStateSnapshotStructs(
  prefix: string,
  stateFields: ReadonlyMap<string, WorkflowStateFieldRef>,
  rsType: (t: SemType) => string,
): { readonly structName: string; readonly lines: string[] } {
  const lines: string[] = [];
  const snapFields: string[] = [];
  for (const [area, items] of groupBy(stateFields.values(), f => f.area)) {
    const areaStruct = `${prefix}${rsPascalName(area)}State`;
    lines.push('#[derive(Debug, Clone, PartialEq, Eq)]', `pub struct ${areaStruct} {`);
    for (const f of items) {
      lines.push(`    pub ${escapeRustIdent(rsSnakeName(f.field))}: ${rsType(f.type)},`);
    }
    lines.push('}', '');
    snapFields.push(`    pub ${escapeRustIdent(rsSnakeName(area))}: ${areaStruct},`);
  }
  const structName = `${prefix}StateSnapshot`;
  lines.push('#[derive(Debug, Clone, PartialEq, Eq)]', `pub struct ${structName} {`, ...snapFields, '}', '');
  return { structName, lines };
}

/** Returns deterministically ordered `state_field` refs passed as extra params to an inlined rule. */
export function sortedStateFields(stateFields: ReadonlyMap<string, WorkflowStateFieldRef>): readonly WorkflowStateFieldRef[] {
  return [...stateFields.values()].sort((a, b) => a.key.localeCompare(b.key));
}

function stateParamIdent(sf: WorkflowStateFieldRef): string {
  return escapeRustIdent(`_wf_sf_${rsSnakeName(sf.area)}_${rsSnakeName(sf.field)}`);
}

/** Emits a module-private Rust function for an inlined local or cross-area rule. */
export function emitInlinedRsRule(
  irRule: IrRule,
  ident: string,
  stateFields: ReadonlyMap<string, WorkflowStateFieldRef>,
  needsState: boolean,
  ctx: RustWfCtx,
  rsType: (t: SemType) => string,
): string {
  const out: string[] = [];
  const vars = new Map<string, string>();
  const varTypes = new Map<string, SemType>();
  const params = irRule.params.map(p => {
    const pn = escapeRustIdent(rsSnakeName(p.name));
    vars.set(p.name, pn);
    varTypes.set(p.name, p.type);
    return `${pn}: ${rsType(p.type)}`;
  });
  const sfMap = new Map<string, string>();
  if (needsState) {
    for (const sf of sortedStateFields(stateFields)) {
      const pName = stateParamIdent(sf);
      params.push(`${pName}: &${rsType(sf.type)}`);
      sfMap.set(sf.key, `(*${pName})`);
    }
  }
  const ruleCtx: RustWfCtx = {
    ...ctx,
    vars,
    varTypes,
    defaultArea: irRule.area,
    stateFields: sfMap,
  };
  const retTy = rsType(irRule.returnType);
  if (irRule.body.kind === 'expr') {
    out.push(`fn ${ident}(${params.join(', ')}) -> ${retTy} { ${emitRsWfExpr(irRule.body.expr, ruleCtx, true)} }`);
    return out.join('\n');
  }
  out.push(`fn ${ident}(${params.join(', ')}) -> ${retTy} {`);
  for (const br of irRule.body.branches) {
    if (br.outcome.kind !== 'expr') throw new Error(`Unsupported hole outcome in rule "${irRule.name}".`);
    if (br.patterns !== undefined && br.patterns.length > 0) {
      const subVars = new Map(vars);
      const subTypes = new Map(varTypes);
      const pats = br.patterns.slice(0, irRule.params.length).map(p => emitRsWfPat(p, ruleCtx, subVars, subTypes));
      const argTuple = irRule.params.map(p => escapeRustIdent(rsSnakeName(p.name))).join(', ');
      const patTuple = pats.length === 1 ? pats[0]! : `(${pats.join(', ')})`;
      const matArg = pats.length === 1 ? escapeRustIdent(rsSnakeName(irRule.params[0]!.name)) : `(${argTuple})`;
      const armExpr = emitRsWfExpr(br.outcome.expr, { ...ruleCtx, vars: subVars, varTypes: subTypes }, true);
      out.push(`    if let ${patTuple} = ${matArg} { return ${armExpr}; }`);
    } else if (br.condition !== undefined) {
      out.push(`    if ${emitRsWfExpr(br.condition, ruleCtx, false)} { return ${emitRsWfExpr(br.outcome.expr, ruleCtx, true)}; }`);
    }
  }
  if (irRule.body.otherwise?.kind === 'expr') {
    out.push(`    ${emitRsWfExpr(irRule.body.otherwise.expr, ruleCtx, true)}`);
  } else {
    out.push(`    panic!(${JSON.stringify(`Non-exhaustive cases in rule "${irRule.name}"`)})`);
  }
  out.push('}');
  return out.join('\n');
}

export function isDecimalSemType(t: SemType): boolean {
  return unwrapType(t).kind === 'decimal';
}
