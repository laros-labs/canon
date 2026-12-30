/**
 * Stateful machine emitters: `<AreaPascal>State`, `create_initial_<area>_state`,
 * `can_run_<area>_action`, `step_<area>_action`, `check_<area>_invariants`,
 * and `run_<area>_query`.
 */

import { typeKey } from '../../../core/ir/name-tables.ts';
import type { ClosedDefaultEntry } from '../../../core/ir/plan-types.ts';
import type { IrAction, IrArea, IrQuery } from '../../../core/ir/types.ts';
import { unwrapType } from '../../../core/types.ts';
import {
  collectCreatedEntityKeys,
  collectNextSeqFields,
  emitParamRefinementCheck,
  emitPostStateBoundChecks,
  emitPostStateDanglingChecks,
  emitPostStateUniqueChecks,
} from './actions-checks.ts';
import { bindInScope, createSavedScope, emitRustEffects, emitRustPreEffects, hasEffectKind, restoreScope } from './actions-effects.ts';
import { rsAreaFileStem, rsPascalName, rsSnakeName, rsStrLit, type RsCompileContext } from './context.ts';
import { renderRustDefaultValue } from './defaults.ts';
import { emitRustExpr } from './expr.ts';
import { emitOwnedRustExpr, irExprMentionsLocal, stripOuterParens } from './expr-ownership.ts';
import { rsType } from './types-state.ts';

function withStateVar<T>(ctx: RsCompileContext, stateVar: string, fn: () => T): T {
  const scoped: RsCompileContext = { ...ctx, stateVar };
  const prevUsed = ctx.usedRuntimeHelpers;
  void prevUsed;
  return fnWithCtx(scoped, fn);
}

function fnWithCtx<T>(_scoped: RsCompileContext, fn: () => T): T {
  return fn();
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
  const stateFields = (irArea.stateFields ?? []).filter(sf => !(ctx.stripGhost && sf.isGhost));
  const actions: readonly IrAction[] = irArea.actions ?? [];
  const queries: readonly IrQuery[] = irArea.queries ?? [];
  const entityEntries = [...(ctx.entityTables?.entries() ?? [])];
  const atomEntries = [...(ctx.atomFieldTables?.entries() ?? [])];
  if (stateFields.length === 0 && actions.length === 0 && queries.length === 0 && entityEntries.length === 0 && atomEntries.length === 0) return;

  lines.push('#[derive(Debug, Clone, PartialEq)]');
  lines.push(`pub struct ${areaPascal}State {`);
  for (const sf of stateFields) {
    lines.push(`    pub ${rsSnakeName(sf.name)}: ${rsType(sf.type, ctx)},`);
  }
  for (const [, ent] of entityEntries) {
    lines.push(`    pub ${ent.field}: BTreeMap<String, ${ent.rowType}>,`);
  }
  for (const [, at] of atomEntries) {
    lines.push(`    pub ${at.field}: BTreeMap<String, ${at.rowType}>,`);
  }
  if (entityEntries.length > 0) {
    lines.push('    pub _seq: u64,');
  }
  lines.push('}', '');

  // Initial state constructor (Gate 7 closed defaults)
  const initFields: string[] = [];
  for (const sf of stateFields) {
    const def = stateDefaults.find(d => d.ownerKind === 'state' && d.fieldName === sf.name);
    const rendered = renderRustDefaultValue(def, sf.type, ctx);
    initFields.push(`        ${rsSnakeName(sf.name)}: ${rendered ?? 'Default::default()'},`);
  }
  for (const [, ent] of entityEntries) {
    initFields.push(`        ${ent.field}: BTreeMap::new(),`);
  }
  for (const [, at] of atomEntries) {
    initFields.push(`        ${at.field}: BTreeMap::new(),`);
  }
  if (entityEntries.length > 0) {
    initFields.push('        _seq: 0,');
  }
  lines.push(`pub fn create_initial_${stem}_state() -> ${areaPascal}State {`);
  lines.push(`    ${areaPascal}State {`);
  lines.push(...initFields);
  lines.push('    }');
  lines.push('}', '');

  // Action guards (param entity liveness + requires) and step function (omitted when no actions)
  if (actions.length > 0) {
  lines.push(`pub fn can_run_${stem}_action(_state: &${areaPascal}State, _action: &ActionInput) -> bool {`);
  if (actions.length === 0) {
    lines.push('    false');
  } else {
    lines.push('    match _action {');
    for (const act of actions) {
      const av = rsPascalName(act.name);
      const scope = createSavedScope();
      const pats = act.params.map(p => {
        const pn = rsSnakeName(p.name);
        bindInScope(ctx, scope, p.name, pn, p.type);
        return pn;
      });
      const livenessChecks: string[] = [];
      const usedParamNames = new Set<string>();
      for (const p of act.params) {
        const pn = rsSnakeName(p.name);
        const refChk = emitParamRefinementCheck(p.type, pn, ctx);
        if (refChk !== undefined) { livenessChecks.push(refChk); usedParamNames.add(pn); }
        const pu = unwrapType(p.type);
        if (pu.kind === 'entity') {
          const tbl = ctx.entityTables?.get(typeKey(pu.area, pu.name));
          if (tbl) { livenessChecks.push(`_state.${tbl.field}.contains_key(&${pn})`); usedParamNames.add(pn); }
        }
        if ((act.requires ?? []).some(g => irExprMentionsLocal(g, p.name))) usedParamNames.add(pn);
      }
      const clones = pats.filter(pn => usedParamNames.has(pn)).map(pn => `let ${pn} = ${pn}.clone();`).join(' ');
      const patUsed = act.params.map(p => {
        const pn = rsSnakeName(p.name);
        return usedParamNames.has(pn) ? pn : `${pn}: _`;
      });
      const patText = patUsed.length === 0 ? `ActionInput::${av}` : `ActionInput::${av} { ${patUsed.join(', ')} }`;
      const guards = [...livenessChecks, ...(act.requires ?? []).map(g => stripOuterParens(emitRustExpr(g, ctx)))];
      restoreScope(ctx, scope);
      const bodyPrefix = clones.length > 0 ? `${clones} ` : '';
      lines.push(`        ${patText} => { ${bodyPrefix}${guards.length > 0 ? guards.join(' && ') : 'true'} }`);
    }
    lines.push('    }');
  }
  lines.push('}', '');

  // Step action (full §6.1 preEffects, effects, rollback on refuse, disabled on empty choose)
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
      const scope = createSavedScope();
      const pats = act.params.map(p => {
        const pn = rsSnakeName(p.name);
        bindInScope(ctx, scope, p.name, pn, p.type);
        return pn;
      });
      const patUsed = act.params.map(p => {
        const pn = rsSnakeName(p.name);
        const used =
          act.preEffects.some(pe => irExprMentionsLocal(pe as unknown as Parameters<typeof irExprMentionsLocal>[0], p.name)) ||
          act.effects.some(ef => irExprMentionsLocal(ef as unknown as Parameters<typeof irExprMentionsLocal>[0], p.name)) ||
          (act.returnExpr !== undefined && irExprMentionsLocal(act.returnExpr, p.name));
        return used ? pn : `${pn}: _`;
      });
      const pat = patUsed.length === 0 ? `ActionInput::${av}` : `ActionInput::${av} { ${patUsed.join(', ')} }`;
      void pats;
      const nextSeqFields = collectNextSeqFields(act);
      const createdSnapEntities = collectCreatedEntityKeys(act.preEffects, ctx);
      const hasMut =
        act.effects.length > 0 ||
        createdSnapEntities.size > 0 ||
        nextSeqFields.size > 0;
      const hasErr = unwrapType(act.errorType).kind !== 'never';
      const stepCtx: RsCompileContext = {
        ...ctx,
        stateVar: '_state',
        stateIsRef: true,
        hasNextFallback: createdSnapEntities.size > 0,
        createdSnapEntities,
        nextSeqFields,
      };
      const needsWrittenState = hasEffectKind(act.effects, 'assign_state') || nextSeqFields.size > 0;
      lines.push(`        ${pat} => {`);
      lines.push(`            let ${hasMut ? 'mut ' : ''}_next = _state.clone();`);
      if (needsWrittenState) {
        lines.push('            let mut _written_state: BTreeSet<&\'static str> = BTreeSet::new();');
      }
      if (hasEffectKind(act.effects, 'assign_entity')) {
        lines.push('            let mut _written_ent: BTreeSet<(&\'static str, String, &\'static str)> = BTreeSet::new();');
      }
      for (const sf of nextSeqFields) {
        const sfRs = rsSnakeName(sf);
        lines.push(`            let mut _seq_${sfRs}: ${ctx.intType} = _state.${sfRs};`);
      }
      for (const entKey of createdSnapEntities) {
        const entInfo = ctx.entityTables?.get(entKey);
        if (entInfo) {
          lines.push(`            let mut _created_snap_${entInfo.field}: BTreeMap<String, ${entInfo.rowType}> = BTreeMap::new();`);
        }
      }
      emitRustPreEffects(
        lines,
        act.preEffects,
        stepCtx,
        scope,
        '            ',
        '_next',
        errExpr => `return StepOutcome::Ok { state: _state.clone(), outcome: ActionOutcome::${av}(Err(${errExpr})) };`,
        () => 'return StepOutcome::Disabled;',
      );
      emitRustEffects(lines, act.effects, stepCtx, '            ');
      for (const sf of nextSeqFields) {
        const sfRs = rsSnakeName(sf);
        lines.push(
          `            if _seq_${sfRs} != _state.${sfRs} { if !_written_state.insert(${rsStrLit(sf)}) { return StepOutcome::Disabled; } _next.${sfRs} = _seq_${sfRs}; }`,
        );
      }
      if (hasMut && entityEntries.length > 0) {
        emitPostStateBoundChecks(lines, entityEntries, ctx, '            ');
        emitPostStateUniqueChecks(lines, entityEntries, ctx, '            ');
        emitPostStateDanglingChecks(lines, stateFields, entityEntries, ctx, '            ');
      }
      const retRaw = act.returnExpr ? emitOwnedRustExpr(act.returnExpr, emitRustExpr, stepCtx) : '()';
      const retWrapped = hasErr ? `Ok(${retRaw})` : retRaw;
      lines.push(`            let _outcome = ActionOutcome::${av}(${retWrapped});`);
      lines.push('            StepOutcome::Ok { state: _next, outcome: _outcome }');
      lines.push('        }');
      restoreScope(ctx, scope);
    }
    lines.push('    }');
  }
  lines.push('}', '');
  }
  void withStateVar;

  // Invariants
  lines.push(`pub fn check_${stem}_invariants(_state: &${areaPascal}State) -> Vec<&'static str> {`);
  lines.push('    let mut _violations: Vec<&\'static str> = Vec::new();');
  for (const inv of irArea.invariants ?? []) {
    lines.push(`    if !(${stripOuterParens(emitRustExpr(inv.expr, ctx))}) { _violations.push(${rsStrLit(inv.name)}); }`);
  }
  lines.push('    _violations');
  lines.push('}', '');

  // Queries (full preEffects + returnExpr; omitted when no queries)
  if (queries.length > 0) {
  lines.push(`pub fn run_${stem}_query(_state: &${areaPascal}State, _query: QueryInput) -> QueryOutcome {`);
  if (queries.length === 0) {
    lines.push('    let _ = _state; match _query {}');
  } else {
    lines.push('    match _query {');
    for (const q of queries) {
      const qv = rsPascalName(q.name);
      const scope = createSavedScope();
      const pats = q.params.map(p => {
        const pn = rsSnakeName(p.name);
        const used =
          q.preEffects.some(pe => irExprMentionsLocal(pe as unknown as Parameters<typeof irExprMentionsLocal>[0], p.name)) ||
          (q.returnExpr !== undefined && irExprMentionsLocal(q.returnExpr, p.name));
        bindInScope(ctx, scope, p.name, pn, p.type);
        return used ? pn : `${pn}: _`;
      });
      const pat = pats.length === 0 ? `QueryInput::${qv}` : `QueryInput::${qv} { ${pats.join(', ')} }`;
      const hasErr = unwrapType(q.errorType).kind !== 'never';
      lines.push(`        ${pat} => {`);
      emitRustPreEffects(
        lines,
        q.preEffects,
        ctx,
        scope,
        '            ',
        '_state',
        errExpr => `return QueryOutcome::${qv}(Err(${errExpr}));`,
        () => `panic!(${rsStrLit(`choose domain empty in query "${q.name}"`)});`,
      );
      const retRaw = q.returnExpr ? emitOwnedRustExpr(q.returnExpr, emitRustExpr, ctx) : '()';
      const retWrapped = hasErr ? `Ok(${retRaw})` : retRaw;
      lines.push(`            QueryOutcome::${qv}(${retWrapped})`);
      lines.push('        }');
      restoreScope(ctx, scope);
    }
    lines.push('    }');
  }
  lines.push('}', '');
  }
}
