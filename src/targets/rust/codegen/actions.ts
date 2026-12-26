/**
 * Stateful machine emitters: `<AreaPascal>State`, `create_initial_<area>_state`,
 * `can_run_<area>_action`, `step_<area>_action`, `check_<area>_invariants`,
 * `dispatch_<area>_action`, and `run_<area>_query`.
 */

import { typeKey } from '../../../core/ir/name-tables.ts';
import type { ClosedDefaultEntry } from '../../../core/ir/plan-types.ts';
import type { IrAction, IrArea, IrQuery } from '../../../core/ir/types.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { rsAreaFileStem, rsPascalName, rsSnakeName, rsStrLit, useRuntime, type RsCompileContext } from './context.ts';
import { emitRustExpr } from './expr.ts';
import { rsType } from './types-state.ts';

function renderDefaultValue(entry: ClosedDefaultEntry | undefined, fieldType: SemType, ctx: RsCompileContext): string | undefined {
  const u = unwrapType(fieldType);
  if (entry && entry.status === 'ok' && entry.value) {
    const v = entry.value as { readonly kind: string; readonly value?: unknown; readonly member?: string; readonly raw?: string; readonly mantissa?: bigint; readonly scale?: number };
    switch (v.kind) {
      case 'bool':
        return v.value ? 'true' : 'false';
      case 'int':
        return `${String(v.value)}${ctx.intType}`;
      case 'string':
        return `${rsStrLit(String(v.value ?? ''))}.to_string()`;
      case 'none':
        return 'None';
      case 'unit':
        return '()';
      case 'decimal':
        useRuntime(ctx, 'CanonDecimal');
        return `CanonDecimal::new(${String(v.mantissa ?? 0)}i128, ${Number(v.scale ?? 0)}u8).unwrap()`;
      case 'enum':
      case 'lattice':
        if ((u.kind === 'enum' || u.kind === 'subset' || u.kind === 'lattice') && typeof v.member === 'string') {
          const rsEnum = ctx.rsNameByKey.get(typeKey(u.area, u.name)) ?? rsPascalName(u.name);
          return `${rsEnum}::${rsPascalName(v.member)}`;
        }
        break;
      default:
        break;
    }
  }
  if ((u.kind === 'enum' || u.kind === 'subset' || u.kind === 'lattice') && u.members.length > 0) {
    const rsEnum = ctx.rsNameByKey.get(typeKey(u.area, u.name)) ?? rsPascalName(u.name);
    return `${rsEnum}::${rsPascalName(u.members[0]!)}`;
  }
  return undefined;
}

/** Emits the `<AreaPascal>State` struct and lifecycle functions when the area is stateful. */
export function emitRustStateAndActions(
  lines: string[],
  irArea: IrArea,
  ctx: RsCompileContext,
  stateDefaults: readonly ClosedDefaultEntry[],
): void {
  const areaPascal = rsPascalName(ctx.areaName).replace(/^r#/, '');
  const stem = rsAreaFileStem(ctx.areaName);
  const stateFields = irArea.stateFields ?? [];
  const actions: readonly IrAction[] = irArea.actions ?? [];
  const queries: readonly IrQuery[] = irArea.queries ?? [];
  const entityEntries = [...(ctx.entityTables?.entries() ?? [])];
  if (stateFields.length === 0 && actions.length === 0 && queries.length === 0 && entityEntries.length === 0) return;

  lines.push('#[derive(Debug, Clone, PartialEq)]');
  lines.push(`pub struct ${areaPascal}State {`);
  for (const sf of stateFields) {
    lines.push(`    pub ${rsSnakeName(sf.name)}: ${rsType(sf.type, ctx)},`);
  }
  for (const [, ent] of entityEntries) {
    lines.push(`    pub ${ent.field}: BTreeMap<String, ${ent.rowType}>,`);
  }
  lines.push('}', '');

  // Initial state constructor
  const initFields: string[] = [];
  for (const sf of stateFields) {
    const def = stateDefaults.find(d => d.ownerKind === 'state' && d.fieldName === sf.name);
    const rendered = renderDefaultValue(def, sf.type, ctx);
    initFields.push(`        ${rsSnakeName(sf.name)}: ${rendered ?? 'Default::default()'},`);
  }
  for (const [, ent] of entityEntries) {
    initFields.push(`        ${ent.field}: BTreeMap::new(),`);
  }
  lines.push(`pub fn create_initial_${stem}_state() -> ${areaPascal}State {`);
  lines.push(`    ${areaPascal}State {`);
  lines.push(...initFields);
  lines.push('    }');
  lines.push('}', '');

  // Action guards
  lines.push(`pub fn can_run_${stem}_action(_state: &${areaPascal}State, _action: &ActionInput) -> bool {`);
  if (actions.length === 0) {
    lines.push('    false');
  } else {
    lines.push('    match _action {');
    for (const act of actions) {
      const av = rsPascalName(act.name);
      const saved = new Map<string, string | undefined>();
      const pats = act.params.map(p => {
        const pn = rsSnakeName(p.name);
        saved.set(p.name, ctx.vars.get(p.name));
        ctx.vars.set(p.name, pn);
        return pn;
      });
      const pat = pats.length === 0 ? `ActionInput::${av}` : `ActionInput::${av} { ${pats.join(', ')} }`;
      const clones = pats.map(pn => `let ${pn} = ${pn}.clone();`).join(' ');
      const guards = (act.requires ?? []).map(g => emitRustExpr(g, ctx));
      for (const [k, v] of saved) {
        if (v === undefined) ctx.vars.delete(k);
        else ctx.vars.set(k, v);
      }
      lines.push(`        ${pat} => { ${clones} ${guards.length > 0 ? guards.join(' && ') : 'true'} }`);
    }
    lines.push('    }');
  }
  lines.push('}', '');

  // Step action
  lines.push(`pub fn step_${stem}_action(_state: &${areaPascal}State, _action: ActionInput) -> StepOutcome<${areaPascal}State, ActionOutcome> {`);
  lines.push(`    if !can_run_${stem}_action(_state, &_action) {`);
  lines.push('        return StepOutcome::Disabled;');
  lines.push('    }');
  if (actions.length === 0) {
    lines.push('    StepOutcome::Disabled');
  } else {
    lines.push('    match _action {');
    for (const act of actions) {
      const av = rsPascalName(act.name);
      const pat =
        act.params.length === 0
          ? `ActionInput::${av}`
          : `ActionInput::${av} { ${act.params.map(p => rsSnakeName(p.name)).join(', ')} }`;
      lines.push(`        ${pat} => StepOutcome::Ok { state: _state.clone(), outcome: ActionOutcome::${av}(()) },`);
    }
    lines.push('    }');
  }
  lines.push('}', '');

  // Invariants
  lines.push(`pub fn check_${stem}_invariants(_state: &${areaPascal}State) -> Vec<&'static str> {`);
  lines.push('    let mut _violations: Vec<&\'static str> = Vec::new();');
  for (const inv of irArea.invariants ?? []) {
    lines.push(`    if !(${emitRustExpr(inv.expr, ctx)}) { _violations.push(${rsStrLit(inv.name)}); }`);
  }
  lines.push('    _violations');
  lines.push('}', '');

  // Queries
  lines.push(`pub fn run_${stem}_query(_state: &${areaPascal}State, _query: QueryInput) -> QueryOutcome {`);
  if (queries.length === 0) {
    lines.push('    let _ = _state; match _query {}');
  } else {
    lines.push('    match _query {');
    for (const q of queries) {
      const qv = rsPascalName(q.name);
      const pat =
        q.params.length === 0
          ? `QueryInput::${qv}`
          : `QueryInput::${qv} { ${q.params.map(p => rsSnakeName(p.name)).join(', ')} }`;
      lines.push(`        ${pat} => QueryOutcome::${qv}(()),`);
    }
    lines.push('    }');
  }
  lines.push('}', '');
}
