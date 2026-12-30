/**
 * Pure rule, Maranget grid, and query function emitters for Rust Edition 2024.
 */

import { callableKey } from '../../../core/ir/name-tables.ts';
import type { IrQuery, IrRule } from '../../../core/ir/types.ts';
import type { QueryToEmit, RuleToEmit } from '../../../core/ir/name-tables.ts';
import { unwrapType } from '../../../core/types.ts';
import { createSavedScope, emitRustPreEffects, restoreScope } from './actions-effects.ts';
import { escapeRustIdent, rsSnakeName, rsStrLit, rsVis, type RsCompileContext } from './context.ts';
import { emitRustExpr } from './expr.ts';
import { emitOwnedRustExpr } from './expr-ownership.ts';
import { emitRustRuleBody } from './rules-cases.ts';
import { rsType } from './types-state.ts';

function emitParamList(
  params: readonly { readonly name: string; readonly type: IrRule['params'][number]['type'] }[],
  ctx: RsCompileContext,
  includeState: boolean,
  areaPascal: string,
): {
  readonly sig: string;
  readonly savedVars: Map<string, string | undefined>;
  readonly savedTypes: Map<string, IrRule['params'][number]['type'] | undefined>;
} {
  const parts: string[] = [];
  if (includeState) parts.push(`_state: &${areaPascal}State`);
  const savedVars = new Map<string, string | undefined>();
  const savedTypes = new Map<string, IrRule['params'][number]['type'] | undefined>();
  for (const p of params) {
    const rName = rsSnakeName(p.name);
    savedVars.set(p.name, ctx.vars.get(p.name));
    savedTypes.set(p.name, ctx.varTypes.get(p.name));
    ctx.vars.set(p.name, rName);
    ctx.varTypes.set(p.name, p.type);
    parts.push(`${rName}: ${rsType(p.type, ctx)}`);
  }
  return { sig: parts.join(', '), savedVars, savedTypes };
}

function restoreVars(
  ctx: RsCompileContext,
  savedVars: Map<string, string | undefined>,
  savedTypes: Map<string, IrRule['params'][number]['type'] | undefined>,
): void {
  for (const [k, v] of savedVars) {
    if (v === undefined) ctx.vars.delete(k);
    else ctx.vars.set(k, v);
  }
  for (const [k, v] of savedTypes) {
    if (v === undefined) ctx.varTypes.delete(k);
    else ctx.varTypes.set(k, v);
  }
}

/** Emits all pure rules and grids for the area. */
export function emitRustRules(
  lines: string[],
  rules: readonly RuleToEmit[],
  ctx: RsCompileContext,
  areaPascal: string,
  skipRuleKeys?: ReadonlySet<string>,
): void {
  for (const r of rules) {
    const ir = r.irRule;
    if (skipRuleKeys?.has(callableKey(ir.area, ir.name))) continue;
    const isPub = r.exportedName !== null;
    const fnName = escapeRustIdent(r.fnName);
    const bodyLines: string[] = [];
    const savedVars = new Map<string, string | undefined>();
    const savedTypes = new Map<string, IrRule['params'][number]['type'] | undefined>();
    for (const p of ir.params) {
      const rName = rsSnakeName(p.name);
      savedVars.set(p.name, ctx.vars.get(p.name));
      savedTypes.set(p.name, ctx.varTypes.get(p.name));
      ctx.vars.set(p.name, rName);
      ctx.varTypes.set(p.name, p.type);
    }
    emitRustRuleBody(bodyLines, ir, ir.params, ctx);
    restoreVars(ctx, savedVars, savedTypes);
    const needsState = ir.purity === 'state_reader' || bodyLines.some(l => l.includes('_state.'));
    const { sig, savedVars: sv2, savedTypes: st2 } = emitParamList(ir.params, ctx, needsState, areaPascal);
    restoreVars(ctx, sv2, st2);
    const retTy = rsType(ir.returnType, ctx);
    lines.push(`${rsVis(ctx, isPub)}fn ${fnName}(${sig}) -> ${retTy} {`);
    lines.push(...bodyLines);
    lines.push('}', '');
  }
}

/** Emits all read-only queries for the area. */
export function emitRustQueries(
  lines: string[],
  queries: readonly QueryToEmit[],
  ctx: RsCompileContext,
  areaPascal: string,
  skipQueryKeys?: ReadonlySet<string>,
): void {
  for (const q of queries) {
    const ir: IrQuery = q.irQuery;
    if (skipQueryKeys?.has(callableKey(ir.area, ir.name))) continue;
    const isPub = q.exportedName !== null;
    const fnName = escapeRustIdent(q.fnName);
    const { sig, savedVars, savedTypes } = emitParamList(ir.params, ctx, true, areaPascal);
    const hasErr = unwrapType(ir.errorType).kind !== 'never';
    const baseRet = rsType(ir.returnType, ctx);
    const retTy = hasErr ? `Result<${baseRet}, ${rsType(ir.errorType, ctx)}>` : baseRet;
    const qCtx: RsCompileContext = { ...ctx, stateVar: '_state', stateIsRef: true };
    const scope = createSavedScope();
    lines.push(`${rsVis(ctx, isPub)}fn ${fnName}(${sig}) -> ${retTy} {`);
    emitRustPreEffects(
      lines,
      ir.preEffects,
      qCtx,
      scope,
      '    ',
      '_state',
      errExpr => `return Err(${errExpr});`,
      () => `panic!(${rsStrLit(`choose domain empty in query "${ir.name}"`)});`,
    );
    const body = ir.returnExpr ? emitOwnedRustExpr(ir.returnExpr, emitRustExpr, qCtx) : '()';
    restoreScope(ctx, scope);
    restoreVars(ctx, savedVars, savedTypes);
    lines.push(`    ${hasErr ? `Ok(${body})` : body}`);
    lines.push('}', '');
  }
}
