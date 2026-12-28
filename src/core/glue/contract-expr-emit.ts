/**
 * Pure contract predicate emitter shared across TypeScript, Python, and Rust `extern fn`
 * (and Slice C `port` `op`) runtime guards (`E506`).
 *
 * Pure module: zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { Expr } from '../ast.ts';
import type { SemType } from '../types.ts';
import { pyDeepCopyBytesExpr, rsDeepCopyBytesExpr, tsDeepCopyBytesExpr } from './bytes-copy.ts';
import type { ContractSpecPlan } from './contracts.ts';

export type ContractTargetDialect = 'ts' | 'python' | 'rust';

/** Compiles a contract predicate AST expression to target guard syntax, or `null` if unsupported. */
export function emitContractPredicateExpr(
  expr: Expr,
  dialect: ContractTargetDialect,
  resultVar?: string,
  binderName?: string,
): string | null {
  const rec = (e: Expr): string | null => emitContractPredicateExpr(e, dialect, resultVar, binderName);
  switch (expr.kind) {
    case 'bool':
      return dialect === 'python' ? (expr.value ? 'True' : 'False') : String(expr.value);
    case 'int':
      return dialect === 'ts' ? `${expr.value}n` : expr.value;
    case 'string':
      return JSON.stringify(expr.value);
    case 'decimal':
      return dialect === 'python' ? `Decimal(${JSON.stringify(expr.raw)})` : JSON.stringify(expr.raw);
    case 'paren': {
      const inner = rec(expr.inner);
      return inner !== null ? `(${inner})` : null;
    }
    case 'ref': {
      const nm = expr.name.segments[expr.name.segments.length - 1]?.name ?? '';
      if (resultVar !== undefined && (nm === binderName || nm === 'result')) return resultVar;
      return nm;
    }
    case 'field': {
      const tgt = rec(expr.target);
      if (tgt === null) return null;
      if (dialect === 'python') return `${tgt}[${JSON.stringify(expr.field.name)}]`;
      return `${tgt}.${expr.field.name}`;
    }
    case 'unary': {
      const op = rec(expr.operand);
      if (op === null) return null;
      if (expr.op === 'not') return dialect === 'python' ? `(not (${op}))` : `(!(${op}))`;
      return `(-(${op}))`;
    }
    case 'binary': {
      const l = rec(expr.left);
      const r = rec(expr.right);
      if (l === null || r === null) return null;
      if (expr.op === 'and') return `(${l} ${dialect === 'python' ? 'and' : '&&'} ${r})`;
      if (expr.op === 'or') return `(${l} ${dialect === 'python' ? 'or' : '||'} ${r})`;
      if (expr.op === 'implies') return `((${dialect === 'python' ? 'not ' : '!'}(${l})) ${dialect === 'python' ? 'or' : '||'} (${r}))`;
      if (expr.op === '==') return dialect === 'ts' ? `_canonEq(${l}, ${r})` : `(${l} == ${r})`;
      if (expr.op === '!=') return dialect === 'ts' ? `(!_canonEq(${l}, ${r}))` : `(${l} != ${r})`;
      if (expr.op === '<' || expr.op === '<=' || expr.op === '>' || expr.op === '>=') {
        return `(${l} ${expr.op} ${r})`;
      }
      if (expr.op === '+' || expr.op === '-' || expr.op === '*') {
        return `(${l} ${expr.op} ${r})`;
      }
      if (expr.op === 'div') {
        return dialect === 'python' ? `(${l} // ${r})` : `(${l} / ${r})`;
      }
      if (expr.op === 'mod') {
        return `(${l} % ${r})`;
      }
      return null;
    }
    case 'tuple_proj': {
      const tgt = rec(expr.target);
      if (tgt === null) return null;
      return dialect === 'rust' ? `${tgt}.${expr.index}` : `${tgt}[${expr.index}]`;
    }
    case 'builtin': {
      const args = expr.args.map(rec);
      if (args.some(a => a === null)) return null;
      const a0 = args[0]!;
      const a1 = args[1];
      if (expr.name === 'len' || expr.name === 'byte_len') {
        if (dialect === 'ts') return `BigInt(${a0}.length)`;
        if (dialect === 'python') return `len(${a0})`;
        return `(${a0}.len() as i64)`;
      }
      if (expr.name === 'is_empty') {
        return dialect === 'ts' ? `(${a0}.length === 0)` : dialect === 'python' ? `(len(${a0}) == 0)` : `${a0}.is_empty()`;
      }
      if (expr.name === 'trim') {
        return dialect === 'ts' ? `${a0}.trim()` : dialect === 'python' ? `${a0}.strip()` : `${a0}.trim()`;
      }
      if (expr.name === 'lower') {
        return dialect === 'ts' ? `${a0}.toLowerCase()` : dialect === 'python' ? `${a0}.lower()` : `${a0}.to_lowercase()`;
      }
      if (expr.name === 'upper') {
        return dialect === 'ts' ? `${a0}.toUpperCase()` : dialect === 'python' ? `${a0}.upper()` : `${a0}.to_uppercase()`;
      }
      if (expr.name === 'abs') {
        return dialect === 'ts' ? `(${a0} < 0n ? -${a0} : ${a0})` : dialect === 'python' ? `abs(${a0})` : `(${a0}).abs()`;
      }
      if (expr.name === 'min' && a1 !== undefined) {
        return dialect === 'ts' ? `(${a0} <= ${a1} ? ${a0} : ${a1})` : dialect === 'python' ? `min(${a0}, ${a1})` : `(${a0}).min(${a1})`;
      }
      if (expr.name === 'max' && a1 !== undefined) {
        return dialect === 'ts' ? `(${a0} >= ${a1} ? ${a0} : ${a1})` : dialect === 'python' ? `max(${a0}, ${a1})` : `(${a0}).max(${a1})`;
      }
      if (expr.name === 'is_ok') {
        return dialect === 'ts' ? `(${a0}.ok === true)` : dialect === 'python' ? `(${a0}.get("ok") is True)` : `${a0}.is_ok()`;
      }
      if (expr.name === 'is_err') {
        return dialect === 'ts' ? `(${a0}.ok === false)` : dialect === 'python' ? `(${a0}.get("ok") is False)` : `${a0}.is_err()`;
      }
      return null;
    }
    default:
      return null;
  }
}

/** Emits target refinement guard checks (`min..max` on `Int` / `String` length) for `paramName`. */
export function emitRefinementGuardChecks(
  t: SemType,
  valueExpr: string,
  dialect: ContractTargetDialect,
  label: string,
): readonly { readonly cond: string; readonly msg: string }[] {
  if (t.kind === 'refined_alias') return emitRefinementGuardChecks(t.base, valueExpr, dialect, label);
  if (t.kind === 'refined') {
    const out: { cond: string; msg: string }[] = [];
    if (t.base === 'int') {
      if (Number.isFinite(t.min)) {
        const minLit = dialect === 'ts' ? `${t.min}n` : String(t.min);
        out.push({ cond: `(${valueExpr} >= ${minLit})`, msg: `E506: ${label} must be >= ${t.min}.` });
      }
      if (Number.isFinite(t.max)) {
        const maxLit = dialect === 'ts' ? `${t.max}n` : String(t.max);
        out.push({ cond: `(${valueExpr} <= ${maxLit})`, msg: `E506: ${label} must be <= ${t.max}.` });
      }
    } else if (t.base === 'string') {
      const lenExpr =
        dialect === 'ts' ? `${valueExpr}.length` : dialect === 'python' ? `len(${valueExpr})` : `${valueExpr}.chars().count()`;
      if (Number.isFinite(t.min)) {
        out.push({ cond: `(${lenExpr} >= ${t.min})`, msg: `E506: ${label} length must be >= ${t.min}.` });
      }
      if (Number.isFinite(t.max)) {
        out.push({ cond: `(${lenExpr} <= ${t.max})`, msg: `E506: ${label} length must be <= ${t.max}.` });
      }
    }
    return out;
  }
  if (t.kind === 'bytes' && t.lenBounds !== undefined) {
    const lenExpr =
      dialect === 'ts' ? `${valueExpr}.byteLength` : dialect === 'python' ? `len(${valueExpr})` : `${valueExpr}.len()`;
    return [
      { cond: `(${lenExpr} >= ${t.lenBounds.min} && ${lenExpr} <= ${t.lenBounds.max})`.replace('&&', dialect === 'python' ? 'and' : '&&'), msg: `E506: ${label} byte length out of bounds.` },
    ];
  }
  return [];
}

export interface ExternParamGuardStep {
  readonly paramName: string;
  readonly callArg: string;
  readonly snapshotExpr?: string;
  readonly checks: readonly { readonly cond: string; readonly msg: string }[];
}

/**
 * Shared target-agnostic planner for `extern fn` parameter snapshot and refinement guards.
 * Each target adapter renders the returned steps in its own statement syntax.
 */
export function buildExternParamGuardSteps(
  plan: ContractSpecPlan,
  dialect: ContractTargetDialect,
): {
  readonly steps: readonly ExternParamGuardStep[];
  readonly callArgs: readonly string[];
  readonly requiresChecks: readonly { readonly cond: string; readonly msg: string }[];
  readonly returnChecks: readonly { readonly cond: string; readonly msg: string }[];
  readonly ensuresChecks: readonly { readonly cond: string; readonly msg: string }[];
  readonly unsupportedPredicates: readonly string[];
  readonly returnSnapshotExpr?: string;
} {
  const deepCopy =
    dialect === 'ts' ? tsDeepCopyBytesExpr : dialect === 'python' ? pyDeepCopyBytesExpr : rsDeepCopyBytesExpr;
  const steps: ExternParamGuardStep[] = [];
  const callArgs: string[] = [];
  for (const p of plan.params) {
    const callArg = p.needsBytesCopy ? `_snap_${p.name}` : p.name;
    callArgs.push(callArg);
    steps.push({
      paramName: p.name,
      callArg,
      ...(p.needsBytesCopy ? { snapshotExpr: deepCopy(p.type, p.name) } : {}),
      checks: emitRefinementGuardChecks(p.type, callArg, dialect, `${plan.qualifiedName}.${p.name}`),
    });
  }
  const unsupportedPredicates: string[] = [];
  const requiresChecks = plan.requires.flatMap(req => {
    const cond = emitContractPredicateExpr(req.expr, dialect);
    if (cond === null) {
      unsupportedPredicates.push(`requires on ${plan.qualifiedName}`);
      return [];
    }
    return [{ cond, msg: `E506: requires failed on ${plan.qualifiedName}.` }];
  });
  const returnChecks = emitRefinementGuardChecks(plan.returnType, '_res', dialect, `${plan.qualifiedName}.result`);
  const ensuresChecks = plan.ensures.flatMap(ens => {
    const cond = emitContractPredicateExpr(ens.expr, dialect, '_res', ens.binder);
    if (cond === null) {
      unsupportedPredicates.push(`ensures on ${plan.qualifiedName}`);
      return [];
    }
    return [{ cond, msg: `E506: ensures failed on ${plan.qualifiedName}.` }];
  });
  return {
    steps,
    callArgs,
    requiresChecks,
    returnChecks,
    ensuresChecks,
    unsupportedPredicates,
    ...(plan.returnNeedsBytesCopy ? { returnSnapshotExpr: deepCopy(plan.returnType, '_res') } : {}),
  };
}
