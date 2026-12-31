/**
 * Pure rule, Maranget grid, and query function emitters for Rust Edition 2024.
 *
 * Uses idiomatic unprefixed Rust function names (via `ctx.ruleFnByKey`),
 * borrowed read-only parameters (`&str`, `&[T]`, `&[u8]`, `&T`; `Copy` by value),
 * and strictly checks `ir.purity === 'state_reader'` for `_state` injection.
 */

import { callableKey, type QueryToEmit, type RuleToEmit } from '../../../core/ir/name-tables.ts';
import type { IrQuery, IrRule } from '../../../core/ir/types.ts';
import { unwrapType } from '../../../core/types.ts';
import { createSavedScope, emitRustPreEffects, restoreScope } from './actions-effects.ts';
import { escapeRustIdent, rsSnakeName, rsStrLit, rsVis, type RsCompileContext } from './context.ts';
import { emitRustExpr } from './expr.ts';
import { emitOwnedRustExpr, irExprMentionsLocal, stripOuterParens } from './expr-ownership.ts';
import { emitRustRuleBody } from './rules-cases.ts';
import { rsType } from './types-state.ts';
import { classifyRsParamMode, rsParamType } from './types-traits.ts';

function ruleBodyMentionsParam(body: IrRule['body'], paramName: string): boolean {
  if (body.kind === 'expr') return irExprMentionsLocal(body.expr, paramName);
  if (body.skips.some(s => irExprMentionsLocal(s.condition, paramName))) return true;
  for (const br of body.branches) {
    if (irExprMentionsLocal(br.condition, paramName)) return true;
    if (br.outcome.kind === 'expr' && irExprMentionsLocal(br.outcome.expr, paramName)) return true;
    if (br.patterns?.[0] !== undefined) {
      // Positional pattern columns always scrutinize their parameter when non-wildcard.
    }
  }
  return body.otherwise?.kind === 'expr' && irExprMentionsLocal(body.otherwise.expr, paramName);
}

export function ruleParamUsed(ir: IrRule, paramIdx: number, paramName: string): boolean {
  if (ir.body.kind === 'cases') {
    for (const br of ir.body.branches) {
      const pat = br.patterns?.[paramIdx];
      if (pat !== undefined && pat.kind !== 'wildcard') return true;
    }
  }
  return ruleBodyMentionsParam(ir.body, paramName);
}

function buildParamScope(
  params: readonly { readonly name: string; readonly type: IrRule['params'][number]['type'] }[],
  ctx: RsCompileContext,
  includeState: boolean,
  areaPascal: string,
  borrowParams: boolean,
  usedMask?: readonly boolean[],
): {
  readonly sig: string;
  readonly borrowed: Map<string, 'str' | 'slice' | 'bytes_slice' | 'ref'>;
  readonly savedVars: Map<string, string | undefined>;
  readonly savedTypes: Map<string, IrRule['params'][number]['type'] | undefined>;
} {
  const parts: string[] = [];
  if (includeState) parts.push(`_state: &${areaPascal}State`);
  const borrowed = new Map<string, 'str' | 'slice' | 'bytes_slice' | 'ref'>();
  const savedVars = new Map<string, string | undefined>();
  const savedTypes = new Map<string, IrRule['params'][number]['type'] | undefined>();
  for (let i = 0; i < params.length; i++) {
    const p = params[i]!;
    const rawSnake = rsSnakeName(p.name);
    const bare = rawSnake.startsWith('r#') ? rawSnake.slice(2) : rawSnake;
    const isUsed = usedMask === undefined || usedMask[i] !== false;
    const rName = isUsed ? rawSnake : bare.startsWith('_') ? bare : `_${bare}`;
    savedVars.set(p.name, ctx.vars.get(p.name));
    savedTypes.set(p.name, ctx.varTypes.get(p.name));
    ctx.vars.set(p.name, rName);
    ctx.varTypes.set(p.name, p.type);
    if (borrowParams) {
      const mode = classifyRsParamMode(p.type, ctx);
      if (mode !== 'val') borrowed.set(rName, mode);
      parts.push(`${rName}: ${rsParamType(p.type, ctx)}`);
    } else {
      parts.push(`${rName}: ${rsType(p.type, ctx)}`);
    }
  }
  return { sig: parts.join(', '), borrowed, savedVars, savedTypes };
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

function rsRecHelperName(fnName: string): string {
  const bare = fnName.startsWith('r#') ? fnName.slice(2) : fnName;
  return `_rec_${bare}`;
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
    const key = callableKey(ir.area, ir.name);
    if (skipRuleKeys?.has(key)) continue;
    const isPub = r.exportedName !== null;
    const fnName = ctx.ruleFnByKey.get(key) ?? escapeRustIdent(rsSnakeName(ir.name));
    const needsState = ir.purity === 'state_reader';
    const usedMask = ir.params.map((p, i) => ruleParamUsed(ir, i, p.name));
    const retTy = rsType(ir.returnType, ctx);
    if (ir.isRec === true && ir.maxDepth !== undefined) {
      const helperName = rsRecHelperName(fnName);
      const wrapScope = buildParamScope(ir.params, ctx, needsState, areaPascal, true);
      const fwdArgs: string[] = [];
      if (needsState) fwdArgs.push('_state');
      for (const p of ir.params) fwdArgs.push(ctx.vars.get(p.name) ?? rsSnakeName(p.name));
      fwdArgs.push(`${ir.maxDepth}i32`);
      restoreVars(ctx, wrapScope.savedVars, wrapScope.savedTypes);
      if (fnName.includes('__')) lines.push('#[allow(non_snake_case)]');
      lines.push(`${rsVis(ctx, isPub)}fn ${fnName}(${wrapScope.sig}) -> ${retTy} {`);
      lines.push(`    ${helperName}(${fwdArgs.join(', ')})`);
      lines.push('}', '');

      const { sig, borrowed, savedVars, savedTypes } = buildParamScope(ir.params, ctx, needsState, areaPascal, true, usedMask);
      const helperSig = sig.length > 0 ? `${sig}, __canon_rec_rem: i32` : '__canon_rec_rem: i32';
      const ruleCtx: RsCompileContext = {
        ...ctx,
        borrowedParams: borrowed,
        activeRecScc: new Set((ir.recScc ?? [ir.name]).map(m => callableKey(ir.area, m))),
        ...(needsState ? { stateVar: '_state', stateIsRef: true } : {}),
      };
      const bodyLines: string[] = [
        '    if __canon_rec_rem < 0 {',
        `        panic!(${rsStrLit(`rec rule "${ir.name}" exceeded depth ${ir.maxDepth}`)});`,
        '    }',
      ];
      emitRustRuleBody(bodyLines, ir, ir.params, ruleCtx);
      restoreVars(ctx, savedVars, savedTypes);
      if (helperName.includes('__')) lines.push('#[allow(non_snake_case)]');
      lines.push(`fn ${helperName}(${helperSig}) -> ${retTy} {`);
      lines.push(...bodyLines);
      lines.push('}', '');
      continue;
    }
    const { sig, borrowed, savedVars, savedTypes } = buildParamScope(ir.params, ctx, needsState, areaPascal, true, usedMask);
    const ruleCtx: RsCompileContext = {
      ...ctx,
      borrowedParams: borrowed,
      ...(needsState ? { stateVar: '_state', stateIsRef: true } : {}),
    };
    const bodyLines: string[] = [];
    emitRustRuleBody(bodyLines, ir, ir.params, ruleCtx);
    restoreVars(ctx, savedVars, savedTypes);
    if (fnName.includes('__')) lines.push('#[allow(non_snake_case)]');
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
    const key = callableKey(ir.area, ir.name);
    if (skipQueryKeys?.has(key)) continue;
    const isPub = q.exportedName !== null;
    const fnName = ctx.ruleFnByKey.get(key) ?? escapeRustIdent(rsSnakeName(ir.name));
    const qUsedMask = ir.params.map(
      p =>
        ir.preEffects.some(pe => irExprMentionsLocal(pe as unknown as Parameters<typeof irExprMentionsLocal>[0], p.name)) ||
        (ir.returnExpr !== undefined && irExprMentionsLocal(ir.returnExpr, p.name)),
    );
    const { sig, borrowed, savedVars, savedTypes } = buildParamScope(ir.params, ctx, true, areaPascal, true, qUsedMask);
    const hasErr = unwrapType(ir.errorType).kind !== 'never';
    const baseRet = rsType(ir.returnType, ctx);
    const retTy = hasErr ? `Result<${baseRet}, ${rsType(ir.errorType, ctx)}>` : baseRet;
    const qCtx: RsCompileContext = { ...ctx, stateVar: '_state', stateIsRef: true, borrowedParams: borrowed };
    const scope = createSavedScope();
    if (fnName.includes('__')) lines.push('#[allow(non_snake_case)]');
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
    const body = ir.returnExpr ? stripOuterParens(emitOwnedRustExpr(ir.returnExpr, emitRustExpr, qCtx)) : '()';
    restoreScope(ctx, scope);
    restoreVars(ctx, savedVars, savedTypes);
    lines.push(`    ${hasErr ? `Ok(${body})` : body}`);
    lines.push('}', '');
  }
}
