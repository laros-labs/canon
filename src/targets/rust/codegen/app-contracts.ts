/**
 * Emits action/query contract enums (`ActionInput`, `ActionOutcome`, `QueryInput`,
 * `QueryOutcome`, `StepOutcome`) and their `WireValue` decoders.
 */

import type { IrAction, IrQuery } from '../../../core/ir/types.ts';
import { rsPascalName, rsSnakeName, rsStrLit, useRuntime, type RsCompileContext } from './context.ts';
import { rsType } from './types-state.ts';

/** Emits the standard contract enums for an area. */
export function emitRustAppContracts(
  lines: string[],
  actions: readonly IrAction[],
  queries: readonly IrQuery[],
  ctx: RsCompileContext,
): void {
  useRuntime(ctx, 'DecodeError', 'DecodeResult', 'WireValue');

  lines.push('#[derive(Debug, Clone, PartialEq)]');
  lines.push('pub enum StepOutcome<S, O> {');
  lines.push('    Ok { state: S, outcome: O },');
  lines.push('    Disabled,');
  lines.push('}', '');

  lines.push('#[derive(Debug, Clone, PartialEq)]');
  lines.push('pub enum ActionInput {');
  for (const act of actions) {
    const v = rsPascalName(act.name);
    if (act.params.length === 0) {
      lines.push(`    ${v},`);
    } else {
      lines.push(`    ${v} { ${act.params.map(p => `${rsSnakeName(p.name)}: ${rsType(p.type, ctx)}`).join(', ')} },`);
    }
  }
  lines.push('}', '');

  lines.push('#[derive(Debug, Clone, PartialEq)]');
  lines.push('pub enum ActionOutcome {');
  for (const act of actions) {
    lines.push(`    ${rsPascalName(act.name)}(()),`);
  }
  lines.push('}', '');

  lines.push('#[derive(Debug, Clone, PartialEq)]');
  lines.push('pub enum QueryInput {');
  for (const q of queries) {
    const v = rsPascalName(q.name);
    if (q.params.length === 0) {
      lines.push(`    ${v},`);
    } else {
      lines.push(`    ${v} { ${q.params.map(p => `${rsSnakeName(p.name)}: ${rsType(p.type, ctx)}`).join(', ')} },`);
    }
  }
  lines.push('}', '');

  lines.push('#[derive(Debug, Clone, PartialEq)]');
  lines.push('pub enum QueryOutcome {');
  for (const q of queries) {
    lines.push(`    ${rsPascalName(q.name)}(()),`);
  }
  lines.push('}', '');

  lines.push('pub fn decode_action_input(_w: &WireValue) -> DecodeResult<ActionInput> {');
  lines.push(`    Err(DecodeError::new("$", "unsupported_action", ${rsStrLit('use typed action decoder')}))`);
  lines.push('}', '');

  lines.push('pub fn decode_query_input(_w: &WireValue) -> DecodeResult<QueryInput> {');
  lines.push(`    Err(DecodeError::new("$", "unsupported_query", ${rsStrLit('use typed query decoder')}))`);
  lines.push('}', '');
}
