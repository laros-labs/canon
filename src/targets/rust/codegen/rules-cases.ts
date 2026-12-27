/**
 * Compiles Core `IrRuleBody` (`cases` / `grid` / block rules) into Rust Edition 2024.
 */

import type { ParamInfo } from '../../../core/env.ts';
import type { IrOutcome, IrRule } from '../../../core/ir/types.ts';
import { escapeRustIdent, rsSnakeName, rsStrLit, type RsCompileContext } from './context.ts';
import { emitRustExpr } from './expr.ts';
import { compileRustPat } from './patterns.ts';

function pushOutcome(lines: string[], out: IrOutcome, ctx: RsCompileContext, pad: string, ruleName: string): void {
  if (out.kind === 'hole') {
    lines.push(`${pad}panic!(${rsStrLit(`unresolved question hole in "${ruleName}"`)});`);
  } else {
    lines.push(`${pad}return ${emitRustExpr(out.expr, ctx)};`);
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
    lines.push(`    ${emitRustExpr(ir.body.expr, ctx)}`);
    return;
  }

  for (const sk of ir.body.skips) {
    lines.push(`    if ${emitRustExpr(sk.condition, ctx)} {`);
    lines.push(`        panic!(${rsStrLit(`skipped condition in "${ir.name}": ${sk.because}`)});`);
    lines.push('    }');
  }

  for (const br of ir.body.branches) {
    if (br.patterns !== undefined && br.patterns.length > 0) {
      const scrutParts: string[] = [];
      const patParts: string[] = [];
      const guards: string[] = [];
      const bindings: string[] = [];
      const unboxBindings: { readonly tmp: string; readonly name: string }[] = [];
      const rawBindingPairs: Array<{ readonly raw: string; readonly escaped: string; readonly type?: ParamInfo['type'] }> = [];
      let allWildcard = true;

      for (let i = 0; i < br.patterns.length; i++) {
        const pat = br.patterns[i]!;
        const p = params[i];
        if (!p) continue;
        if (pat.kind === 'wildcard') continue;
        allWildcard = false;
        const pName = rsSnakeName(p.name);
        const compiled = compileRustPat(pat, ctx);
        scrutParts.push(pName);
        patParts.push(compiled.pattern);
        if (compiled.guard) guards.push(compiled.guard);
        if (compiled.unboxBindings) unboxBindings.push(...compiled.unboxBindings);
        for (const b of compiled.bindings) {
          bindings.push(b);
          rawBindingPairs.push({ raw: b, escaped: escapeRustIdent(b), type: p.type });
        }
      }

      if (allWildcard) {
        if (br.condition !== undefined) {
          lines.push(`    if ${emitRustExpr(br.condition, ctx)} {`);
          pushOutcome(lines, br.outcome, ctx, '        ', ir.name);
          lines.push('    }');
        } else {
          pushOutcome(lines, br.outcome, ctx, '    ', ir.name);
        }
        continue;
      }

      const savedVars = new Map<string, string | undefined>();
      const savedTypes = new Map<string, ParamInfo['type'] | undefined>();
      for (const pair of rawBindingPairs) {
        savedVars.set(pair.raw, ctx.vars.get(pair.raw));
        ctx.vars.set(pair.raw, pair.escaped);
        if (pair.type) {
          savedTypes.set(pair.raw, ctx.varTypes.get(pair.raw));
          ctx.varTypes.set(pair.raw, pair.type);
        }
      }

      const scrut = scrutParts.length === 1 ? scrutParts[0]! : `(${scrutParts.join(', ')})`;
      const pat = patParts.length === 1 ? patParts[0]! : `(${patParts.join(', ')})`;
      const guardSuffix = guards.length > 0 ? ` if ${guards.join(' && ')}` : '';
      lines.push(`    if let ${pat} = ${scrut} {`);
      const innerPad = '        ';
      for (const ub of unboxBindings) {
        lines.push(`${innerPad}let ${ub.name} = (*${ub.tmp}).clone();`);
      }
      if (guardSuffix.length > 0 && br.condition !== undefined) {
        lines.push(`${innerPad}if (${guards.join(' && ')}) && (${emitRustExpr(br.condition, ctx)}) {`);
        pushOutcome(lines, br.outcome, ctx, '            ', ir.name);
        lines.push(`${innerPad}}`);
      } else if (guardSuffix.length > 0) {
        lines.push(`${innerPad}if ${guards.join(' && ')} {`);
        pushOutcome(lines, br.outcome, ctx, '            ', ir.name);
        lines.push(`${innerPad}}`);
      } else if (br.condition !== undefined) {
        lines.push(`${innerPad}if ${emitRustExpr(br.condition, ctx)} {`);
        pushOutcome(lines, br.outcome, ctx, '            ', ir.name);
        lines.push(`${innerPad}}`);
      } else {
        pushOutcome(lines, br.outcome, ctx, innerPad, ir.name);
      }
      lines.push('    }');

      for (const [k, v] of savedVars) {
        if (v === undefined) ctx.vars.delete(k);
        else ctx.vars.set(k, v);
      }
      for (const [k, v] of savedTypes) {
        if (v === undefined) ctx.varTypes.delete(k);
        else ctx.varTypes.set(k, v);
      }
      void bindings;
    } else if (br.condition !== undefined) {
      lines.push(`    if ${emitRustExpr(br.condition, ctx)} {`);
      pushOutcome(lines, br.outcome, ctx, '        ', ir.name);
      lines.push('    }');
    } else {
      pushOutcome(lines, br.outcome, ctx, '    ', ir.name);
    }
  }

  if (ir.body.otherwise !== undefined) {
    pushOutcome(lines, ir.body.otherwise, ctx, '    ', ir.name);
  } else {
    lines.push(`    unreachable!(${rsStrLit(`exhaustive Canon decision grid "${ir.name}"`)});`);
  }
}
