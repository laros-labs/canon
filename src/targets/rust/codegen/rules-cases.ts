/**
 * Compiles Core `IrRuleBody` (`cases` / `grid` / block rules) into idiomatic
 * Rust Edition 2024 exhaustive `match` expressions (with `if / else if` fallback
 * only for pure predicate-only `by priority` rules with no structural columns).
 */

import type { ParamInfo } from '../../../core/env.ts';
import type { IrCaseBranch, IrExpr, IrOutcome, IrPat, IrRule, IrSkip } from '../../../core/ir/types.ts';
import { unwrapType } from '../../../core/types.ts';
import { rsLookupVariantName, rsPascalName, rsSnakeName, rsStrLit, type RsCompileContext } from './context.ts';
import { emitRustExpr } from './expr.ts';
import { emitOwnedRustExpr, irExprMentionsLocal, stripOuterParens, unwrapParensLabels } from './expr-ownership.ts';
import { compileRustPatAlts, type CompiledRustPat } from './patterns.ts';
import { isCopyRsType } from './types-traits.ts';

function renderOutcomeExpr(out: IrOutcome, ctx: RsCompileContext, ruleName: string): string {
  if (out.kind === 'hole') {
    return `panic!(${rsStrLit(`unresolved question hole in "${ruleName}"`)})`;
  }
  return stripOuterParens(emitOwnedRustExpr(out.expr, emitRustExpr, ctx));
}

function pushReturnOutcome(lines: string[], out: IrOutcome, ctx: RsCompileContext, pad: string, ruleName: string): void {
  if (out.kind === 'hole') {
    lines.push(`${pad}panic!(${rsStrLit(`unresolved question hole in "${ruleName}"`)});`);
  } else {
    lines.push(`${pad}return ${emitOwnedRustExpr(out.expr, emitRustExpr, ctx)};`);
  }
}

function cartesianCombos(groups: readonly (readonly CompiledRustPat[])[]): CompiledRustPat[][] {
  const out: CompiledRustPat[][] = [];
  const walk = (idx: number, acc: CompiledRustPat[]): void => {
    if (idx === groups.length) {
      out.push([...acc]);
      return;
    }
    for (const item of groups[idx]!) {
      acc.push(item);
      walk(idx + 1, acc);
      acc.pop();
    }
  };
  walk(0, []);
  return out;
}

function patAny(pat: IrPat, pred: (p: IrPat) => boolean): boolean {
  if (pred(pat)) return true;
  switch (pat.kind) {
    case 'some':
    case 'ok':
    case 'err':
    case 'paren':
      return patAny(pat.inner, pred);
    case 'tuple':
      return pat.elements.some(el => patAny(el, pred));
    case 'variant':
      return pat.args.some(a => patAny(a, pred));
    case 'record':
      return pat.fieldPats.some(fp => patAny(fp.pattern, pred));
    case 'any_of':
      return pat.items.some(it => patAny(it, pred));
    default:
      return false;
  }
}

const patHasBinders = (pat: IrPat): boolean => patAny(pat, p => p.kind === 'binder');
const patNeedsFallback = (pat: IrPat): boolean =>
  patAny(pat, p => p.kind === 'set' || (p.kind === 'binder' && p.subset !== undefined));

/**
 * Attempts to convert a `skip when` condition into structural match-arm patterns
 * over `activeCols` (e.g. `tier == Tier::Free && region == Region::EU` or
 * `tier in Sub`), so `rustc` proves exhaustiveness without `_ => unreachable!()`.
 */
function tryLowerSkipToPatterns(
  sk: IrSkip,
  activeCols: readonly number[],
  params: readonly ParamInfo[],
  ctx: RsCompileContext,
): readonly string[] | undefined {
  const paramCol = new Map<string, number>();
  for (let ai = 0; ai < activeCols.length; ai++) {
    const p = params[activeCols[ai]!];
    if (p) paramCol.set(p.name, ai);
  }
  const slotPats = new Array<string | undefined>(activeCols.length).fill(undefined);

  const conjuncts: IrExpr[] = [];
  const collectAnd = (e: IrExpr): void => {
    const u = unwrapParensLabels(e);
    if (u.kind === 'binary' && u.op === 'and') {
      collectAnd(u.left);
      collectAnd(u.right);
    } else {
      conjuncts.push(u);
    }
  };
  collectAnd(sk.condition);
  if (conjuncts.length === 0) return undefined;

  for (const c of conjuncts) {
    if (c.kind !== 'binary') return undefined;
    if (c.op === '==') {
      const lhs = unwrapParensLabels(c.left);
      const rhs = unwrapParensLabels(c.right);
      const checkPair = (varNode: IrExpr, litNode: IrExpr): { col: number; pat: string } | undefined => {
        if (varNode.kind !== 'local') return undefined;
        const col = paramCol.get(varNode.name);
        if (col === undefined) return undefined;
        if (litNode.kind === 'bool') return { col, pat: litNode.value ? 'true' : 'false' };
        if (litNode.kind === 'ctor_ref') {
          const ty = unwrapType(litNode.type);
          const area = ty.kind === 'subset' ? ty.parentEnum.area : ty.kind === 'enum' || ty.kind === 'lattice' || ty.kind === 'union' ? ty.area : ctx.areaName;
          const tName =
            ty.kind === 'subset'
              ? ty.parentEnum.name
              : litNode.typeName || (ty.kind === 'enum' || ty.kind === 'lattice' || ty.kind === 'union' ? ty.name : '');
          const rsEnum = ctx.rsNameByKey.get(`${area}::${tName}`) ?? rsPascalName(tName);
          return { col, pat: `${rsEnum}::${rsLookupVariantName(ctx, area, tName, litNode.memberOrVariant)}` };
        }
        return undefined;
      };
      const matched = checkPair(lhs, rhs) ?? checkPair(rhs, lhs);
      if (!matched || slotPats[matched.col] !== undefined) return undefined;
      slotPats[matched.col] = matched.pat;
    } else if (c.op === 'in') {
      const lhs = unwrapParensLabels(c.left);
      const rhs = unwrapParensLabels(c.right);
      if (lhs.kind !== 'local') return undefined;
      const col = paramCol.get(lhs.name);
      if (col === undefined || slotPats[col] !== undefined) return undefined;
      const rt = unwrapType(rhs.type);
      if (rhs.kind === 'type_ref' && rt.kind === 'subset' && rt.members.length > 0) {
        const pEnum = ctx.rsNameByKey.get(`${rt.parentEnum.area}::${rt.parentEnum.name}`) ?? rsPascalName(rt.parentEnum.name);
        slotPats[col] = rt.members.map(m => `${pEnum}::${rsLookupVariantName(ctx, rt.parentEnum.area, rt.parentEnum.name, m)}`).join(' | ');
      } else {
        return undefined;
      }
    } else {
      return undefined;
    }
  }

  return slotPats.map(p => p ?? '_');
}

function emitPredicateChain(
  lines: string[],
  branches: readonly IrCaseBranch[],
  otherwise: IrOutcome | undefined,
  ctx: RsCompileContext,
  ruleName: string,
): void {
  let first = true;
  for (const br of branches) {
    if (br.condition !== undefined) {
      lines.push(`    ${first ? 'if' : 'else if'} ${stripOuterParens(emitRustExpr(br.condition, ctx))} {`);
      lines.push(`        ${renderOutcomeExpr(br.outcome, ctx, ruleName)}`);
      lines.push('    }');
      first = false;
    } else if (first) {
      lines.push(`    ${renderOutcomeExpr(br.outcome, ctx, ruleName)}`);
      return;
    } else {
      lines.push('    else {');
      lines.push(`        ${renderOutcomeExpr(br.outcome, ctx, ruleName)}`);
      lines.push('    }');
      return;
    }
  }
  if (otherwise !== undefined) {
    lines.push(first ? `    ${renderOutcomeExpr(otherwise, ctx, ruleName)}` : '    else {');
    if (!first) {
      lines.push(`        ${renderOutcomeExpr(otherwise, ctx, ruleName)}`);
      lines.push('    }');
    }
  } else if (!first) {
    lines.push('    else {');
    lines.push(`        unreachable!(${rsStrLit(`exhaustive Canon rule "${ruleName}"`)});`);
    lines.push('    }');
  } else {
    lines.push(`    unreachable!(${rsStrLit(`exhaustive Canon rule "${ruleName}"`)});`);
  }
}

/** Emits the body of an `IrRule` (both `expr` and `cases` decision grids). */
export function emitRustRuleBody(
  lines: string[],
  ir: IrRule,
  params: readonly ParamInfo[],
  ctx: RsCompileContext,
): void {
  if (ir.body.kind === 'expr') {
    lines.push(`    ${stripOuterParens(emitOwnedRustExpr(ir.body.expr, emitRustExpr, ctx))}`);
    return;
  }

  const { skips, branches, otherwise } = ir.body;
  const hasAnyPatterns = branches.some(br => br.patterns !== undefined && br.patterns.length > 0);
  const activeCols: number[] = [];
  if (hasAnyPatterns) {
    const maxLen = Math.max(...branches.map(br => br.patterns?.length ?? 0));
    for (let i = 0; i < maxLen; i++) {
      if (!params[i]) continue;
      if (branches.some(br => br.patterns?.[i] !== undefined && br.patterns[i]!.kind !== 'wildcard')) {
        activeCols.push(i);
      }
    }
  }

  // Fallback to clean `if / else if / else` for pure predicate-only rules with no structural columns.
  if (!hasAnyPatterns || activeCols.length === 0) {
    for (const sk of skips) {
      lines.push(`    if ${stripOuterParens(emitRustExpr(sk.condition, ctx))} {`);
      lines.push(`        panic!(${rsStrLit(`skipped condition in "${ir.name}": ${sk.because}`)});`);
      lines.push('    }');
    }
    emitPredicateChain(lines, branches, otherwise, ctx, ir.name);
    return;
  }

  const structuralSkipArms: string[] = [];
  let hasGuardSkip = false;
  for (const sk of skips) {
    const pats = tryLowerSkipToPatterns(sk, activeCols, params, ctx);
    if (pats !== undefined) {
      const patStr = pats.length === 1 ? pats[0]! : `(${pats.join(', ')})`;
      structuralSkipArms.push(`        ${patStr} => panic!(${rsStrLit(`skipped condition in "${ir.name}": ${sk.because}`)}),`);
    } else {
      hasGuardSkip = true;
      lines.push(`    if ${stripOuterParens(emitRustExpr(sk.condition, ctx))} {`);
      lines.push(`        panic!(${rsStrLit(`skipped condition in "${ir.name}": ${sk.because}`)});`);
      lines.push('    }');
    }
  }

  const colHasBinders = activeCols.map(ci =>
    branches.some(br => br.patterns?.[ci] !== undefined && patHasBinders(br.patterns[ci]!)),
  );
  const scrutParts = activeCols.map((ci, ai) => {
    const p = params[ci]!;
    const rName = ctx.vars.get(p.name) ?? rsSnakeName(p.name);
    const isCopy = isCopyRsType(p.type, ctx);
    if (isCopy) return rName;
    if (colHasBinders[ai]) return `${rName}.clone()`;
    return rName;
  });
  const scrut = scrutParts.length === 1 ? scrutParts[0]! : `(${scrutParts.join(', ')})`;

  const armLines: string[] = [];
  let needsFallback = false;
  let hasCatchallArm = false;

  for (const br of branches) {
    if (!br.patterns || br.patterns.length === 0) {
      const patStr = activeCols.length === 1 ? '_' : `(${activeCols.map(() => '_').join(', ')})`;
      if (br.condition !== undefined) {
        needsFallback = true;
        armLines.push(`        ${patStr} if ${stripOuterParens(emitRustExpr(br.condition, ctx))} => ${renderOutcomeExpr(br.outcome, ctx, ir.name)},`);
      } else {
        hasCatchallArm = true;
        armLines.push(`        ${patStr} => ${renderOutcomeExpr(br.outcome, ctx, ir.name)},`);
      }
      continue;
    }

    const isBinderUsed = (rawName: string): boolean =>
      irExprMentionsLocal(br.condition, rawName) ||
      (br.outcome.kind === 'expr' && irExprMentionsLocal(br.outcome.expr, rawName));

    const patAltGroups = activeCols.map(ci => {
      const pat = br.patterns![ci];
      if (!pat) return [{ pattern: '_', bindings: [], rawBindings: [], irrefutable: true }];
      if (patNeedsFallback(pat)) needsFallback = true;
      return compileRustPatAlts(pat, ctx, isBinderUsed);
    });

    for (const combo of cartesianCombos(patAltGroups)) {
      const patParts: string[] = [];
      const guards: string[] = [];
      const unboxBindings: { readonly tmp: string; readonly name: string }[] = [];
      const rawBindingPairs: Array<{ readonly raw: string; readonly escaped: string; readonly type?: ParamInfo['type'] }> = [];

      for (let ai = 0; ai < combo.length; ai++) {
        const compiled = combo[ai]!;
        const p = params[activeCols[ai]!]!;
        patParts.push(compiled.pattern);
        if (compiled.guard) guards.push(compiled.guard);
        if (compiled.unboxBindings) unboxBindings.push(...compiled.unboxBindings);
        for (let bi = 0; bi < compiled.bindings.length; bi++) {
          const rustB = compiled.bindings[bi]!;
          const rawB = compiled.rawBindings?.[bi] ?? (rustB.startsWith('r#') ? rustB.slice(2) : rustB);
          rawBindingPairs.push({ raw: rawB, escaped: rustB, type: p.type });
        }
      }

      const savedVars = new Map<string, string | undefined>();
      const savedTypes = new Map<string, ParamInfo['type'] | undefined>();
      const savedBorrowed = ctx.borrowedParams ? new Map(ctx.borrowedParams) : undefined;
      for (const pair of rawBindingPairs) {
        savedVars.set(pair.raw, ctx.vars.get(pair.raw));
        ctx.vars.set(pair.raw, pair.escaped);
        if (ctx.borrowedParams) (ctx.borrowedParams as Map<string, 'str' | 'slice' | 'bytes_slice' | 'ref'>).delete(pair.escaped);
        if (pair.type) {
          savedTypes.set(pair.raw, ctx.varTypes.get(pair.raw));
          ctx.varTypes.set(pair.raw, pair.type);
        }
      }

      const allGuards = [...guards];
      if (br.condition !== undefined) {
        allGuards.push(stripOuterParens(emitRustExpr(br.condition, ctx)));
        needsFallback = true;
      }

      const outcomeCode = renderOutcomeExpr(br.outcome, ctx, ir.name);
      const unboxStmts = unboxBindings.map(u => `let ${u.name} = (*${u.tmp}).clone();`).join(' ');
      const patStr = patParts.length === 1 ? patParts[0]! : `(${patParts.join(', ')})`;
      const guardStr = allGuards.length > 0 ? ` if ${allGuards.join(' && ')}` : '';
      const rhs = unboxStmts.length > 0 ? `{ ${unboxStmts} ${outcomeCode} }` : outcomeCode;
      armLines.push(`        ${patStr}${guardStr} => ${rhs},`);

      if (allGuards.length === 0 && combo.every(c => c.irrefutable === true) && patParts.every(pt => pt === '_')) {
        hasCatchallArm = true;
      }

      for (const [k, v] of savedVars) {
        if (v === undefined) ctx.vars.delete(k);
        else ctx.vars.set(k, v);
      }
      for (const [k, v] of savedTypes) {
        if (v === undefined) ctx.varTypes.delete(k);
        else ctx.varTypes.set(k, v);
      }
      if (savedBorrowed && ctx.borrowedParams) {
        const bm = ctx.borrowedParams as Map<string, 'str' | 'slice' | 'bytes_slice' | 'ref'>;
        bm.clear();
        for (const [k, v] of savedBorrowed) bm.set(k, v);
      }
    }
  }

  lines.push(`    match ${scrut} {`);
  lines.push(...structuralSkipArms);
  lines.push(...armLines);
  if (!hasCatchallArm) {
    const wildPat = activeCols.length === 1 ? '_' : `(${activeCols.map(() => '_').join(', ')})`;
    if (otherwise !== undefined) {
      lines.push(`        ${wildPat} => ${renderOutcomeExpr(otherwise, ctx, ir.name)},`);
    } else if (needsFallback) {
      lines.push(`        ${wildPat} => unreachable!(${rsStrLit(`exhaustive Canon decision grid "${ir.name}"`)}),`);
    } else if (hasGuardSkip) {
      lines.push('        #[allow(unreachable_patterns)]');
      lines.push(`        ${wildPat} => unreachable!(${rsStrLit(`exhaustive Canon decision grid "${ir.name}"`)}),`);
    }
  }
  lines.push('    }');
  void pushReturnOutcome;
}
