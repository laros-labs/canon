/**
 * Shared pure pattern-condition lowering for contract predicates (`ensures`) and
 * extern-aware rules across TypeScript, Python, and Rust.
 *
 * Pure module: zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { Expr, MatchArm, Pattern } from '../ast.ts';
import type { AreaEnv } from '../env.ts';
import type { SemType } from '../types.ts';
import { unwrapRefinedAlias } from './extern-types.ts';

export type ContractMatchDialect = 'ts' | 'python' | 'rust';

export type EnumMemberResolver = (enumName: string, member: string) => string;

export interface PatternCondResult {
  readonly cond: string;
  readonly bindings: readonly [string, string][];
  readonly boundTypes?: readonly [string, SemType][];
}

const SIMPLE_SCRUT_RE = /^[A-Za-z_$][A-Za-z0-9_$.[\]"']*$/;

/**
 * Lowers a `match` expression inside a contract predicate (`ensures` / `requires`) using
 * direct ternary narrowing and bound-expression substitution so TS `--strict` narrows
 * discriminated unions (`Result<T, E>`, `Option<T>`) with zero implicit `any` parameters.
 */
export function emitContractMatchExpr(params: {
  readonly scrutinee: Expr;
  readonly arms: readonly MatchArm[];
  readonly dialect: ContractMatchDialect;
  readonly scrutType?: SemType;
  readonly resultErrKey?: 'value' | 'error';
  readonly area?: AreaEnv;
  readonly resolveEnumMember?: EnumMemberResolver;
  readonly emitExpr: (expr: Expr, extraBindings?: ReadonlyMap<string, string>, extraTypes?: ReadonlyMap<string, SemType>) => string | null;
}): string | null {
  const { scrutinee, arms, dialect, scrutType, resultErrKey, area, resolveEnumMember, emitExpr } = params;
  if (dialect === 'rust' || arms.length === 0) return null;
  const scrut = emitExpr(scrutinee);
  if (scrut === null) return null;
  const isSimple = dialect === 'ts' ? SIMPLE_SCRUT_RE.test(scrut) : /^[A-Za-z_][A-Za-z0-9_.[\]"']*$/.test(scrut);
  if (!isSimple) return null;

  let chain: string | null = null;
  for (let i = arms.length - 1; i >= 0; i--) {
    const arm = arms[i]!;
    const pRes = emitPatternCond(arm.pattern, scrut, dialect, {
      ...(resultErrKey !== undefined ? { resultErrKey } : {}),
      ...(scrutType !== undefined ? { scrutType } : {}),
      ...(area !== undefined ? { area } : {}),
      ...(resolveEnumMember !== undefined ? { resolveEnumMember } : {}),
    });
    if (pRes === null) return null;
    const extraBindings = pRes.bindings.length > 0 ? new Map<string, string>(pRes.bindings) : undefined;
    const extraTypes = pRes.boundTypes !== undefined && pRes.boundTypes.length > 0 ? new Map<string, SemType>(pRes.boundTypes) : undefined;
    const armBody = emitExpr(arm.expr, extraBindings, extraTypes);
    if (armBody === null) return null;
    if (chain === null && (arm.pattern.kind === 'wildcard' || arm.pattern.kind === 'binder')) {
      chain = armBody;
    } else {
      const fallback: string = chain ?? (dialect === 'python' ? 'False' : 'false');
      chain = dialect === 'ts' ? `((${pRes.cond}) ? (${armBody}) : (${fallback}))` : `((${armBody}) if (${pRes.cond}) else (${fallback}))`;
    }
  }
  return chain;
}

function toPascal(snake: string): string {
  return snake
    .split('_')
    .filter(s => s.length > 0)
    .map(s => s[0]!.toUpperCase() + s.slice(1))
    .join('');
}

/**
 * Emits a target guard condition and variable bindings for `pat` matching `target`.
 * `resultErrKey` defaults to `'error'` for port compatibility; extern modules pass `'value'`
 * to match `CanonResult<T, E>`.
 */
export function emitPatternCond(
  pat: Pattern,
  target: string,
  dialect: ContractMatchDialect,
  options?: {
    readonly resultErrKey?: 'value' | 'error';
    readonly scrutType?: SemType;
    readonly area?: AreaEnv;
    readonly resolveEnumMember?: EnumMemberResolver;
  },
): PatternCondResult | null {
  const errKey = options?.resultErrKey ?? 'error';
  const scrutU = options?.scrutType !== undefined ? unwrapRefinedAlias(options.scrutType) : undefined;
  const fwd = {
    ...(options?.resultErrKey !== undefined ? { resultErrKey: options.resultErrKey } : {}),
    ...(options?.area !== undefined ? { area: options.area } : {}),
    ...(options?.resolveEnumMember !== undefined ? { resolveEnumMember: options.resolveEnumMember } : {}),
  };
  const resolveMember = (member: string): string => {
    if (options?.resolveEnumMember === undefined) return member;
    const enumName =
      scrutU?.kind === 'enum' || scrutU?.kind === 'lattice'
        ? scrutU.name
        : scrutU?.kind === 'subset'
          ? scrutU.parentEnum.name
          : options.area?.constructors.get(member)?.find(c => c.kind === 'enum_member')?.enumName;
    return enumName !== undefined ? options.resolveEnumMember(enumName, member) : member;
  };
  switch (pat.kind) {
    case 'wildcard':
      return { cond: dialect === 'python' ? 'True' : 'true', bindings: [], boundTypes: [] };
    case 'binder':
      return {
        cond: dialect === 'python' ? 'True' : 'true',
        bindings: [[pat.name.name, target]],
        boundTypes: scrutU !== undefined ? [[pat.name.name, scrutU]] : [],
      };
    case 'bool': {
      const lit = dialect === 'python' ? (pat.value ? 'True' : 'False') : String(pat.value);
      const eqOp = dialect === 'ts' ? '===' : '==';
      return { cond: `(${target} ${eqOp} ${lit})`, bindings: [], boundTypes: [] };
    }
    case 'none':
      if (dialect === 'ts') return { cond: `(${target} === null || ${target} === undefined)`, bindings: [], boundTypes: [] };
      if (dialect === 'python') return { cond: `(${target} is None)`, bindings: [], boundTypes: [] };
      return null;
    case 'some': {
      const elemType = scrutU?.kind === 'option' ? scrutU.elem : undefined;
      const sub = emitPatternCond(pat.inner, target, dialect, { ...fwd, ...(elemType !== undefined ? { scrutType: elemType } : {}) });
      if (sub === null) return null;
      if (dialect === 'ts') {
        return {
          cond: `(${target} !== null && ${target} !== undefined && ${sub.cond})`,
          bindings: sub.bindings,
          ...(sub.boundTypes !== undefined ? { boundTypes: sub.boundTypes } : {}),
        };
      }
      if (dialect === 'python') {
        return {
          cond: `(${target} is not None and ${sub.cond})`,
          bindings: sub.bindings,
          ...(sub.boundTypes !== undefined ? { boundTypes: sub.boundTypes } : {}),
        };
      }
      return null;
    }
    case 'ok': {
      const okType = scrutU?.kind === 'result' ? scrutU.ok : undefined;
      const innerTarget = dialect === 'python' ? `${target}["value"]` : `${target}.value`;
      const sub = emitPatternCond(pat.inner, innerTarget, dialect, { ...fwd, ...(okType !== undefined ? { scrutType: okType } : {}) });
      if (sub === null) return null;
      if (dialect === 'ts') {
        return {
          cond: `(${target}.ok === true && ${sub.cond})`,
          bindings: sub.bindings,
          ...(sub.boundTypes !== undefined ? { boundTypes: sub.boundTypes } : {}),
        };
      }
      if (dialect === 'python') {
        return {
          cond: `(${target}.get("ok") is True and ${sub.cond})`,
          bindings: sub.bindings,
          ...(sub.boundTypes !== undefined ? { boundTypes: sub.boundTypes } : {}),
        };
      }
      return null;
    }
    case 'err': {
      const errType = scrutU?.kind === 'result' ? scrutU.err : undefined;
      const innerTarget = dialect === 'python' ? `${target}["error"]` : `${target}.${errKey}`;
      const sub = emitPatternCond(pat.inner, innerTarget, dialect, { ...fwd, ...(errType !== undefined ? { scrutType: errType } : {}) });
      if (sub === null) return null;
      if (dialect === 'ts') {
        return {
          cond: `(${target}.ok === false && ${sub.cond})`,
          bindings: sub.bindings,
          ...(sub.boundTypes !== undefined ? { boundTypes: sub.boundTypes } : {}),
        };
      }
      if (dialect === 'python') {
        return {
          cond: `(${target}.get("ok") is False and ${sub.cond})`,
          bindings: sub.bindings,
          ...(sub.boundTypes !== undefined ? { boundTypes: sub.boundTypes } : {}),
        };
      }
      return null;
    }
    case 'set': {
      const eqOp = dialect === 'ts' ? '===' : '==';
      const orOp = dialect === 'python' ? ' or ' : ' || ';
      const parts = pat.items.map(it => `(${target} ${eqOp} ${JSON.stringify(resolveMember(it.name))})`);
      return parts.length > 0 ? { cond: `(${parts.join(orOp)})`, bindings: [], boundTypes: [] } : null;
    }
    case 'any_of': {
      const orOp = dialect === 'python' ? ' or ' : ' || ';
      const parts: string[] = [];
      for (const it of pat.items) {
        const sub = emitPatternCond(it, target, dialect, options);
        if (sub === null || sub.bindings.length > 0) return null;
        parts.push(sub.cond);
      }
      return parts.length > 0 ? { cond: `(${parts.join(orOp)})`, bindings: [], boundTypes: [] } : null;
    }
    case 'paren':
      return emitPatternCond(pat.inner, target, dialect, options);
    case 'variant': {
      const rawName = pat.name.segments[pat.name.segments.length - 1]!.name;
      if (pat.args.length === 0) {
        if (dialect === 'rust')
          return { cond: `matches!(${target}, ${toPascal(rawName)} | _::${toPascal(rawName)})`, bindings: [], boundTypes: [] };
        return {
          cond: `(${target} ${dialect === 'ts' ? '===' : '=='} ${JSON.stringify(resolveMember(rawName))})`,
          bindings: [],
          boundTypes: [],
        };
      }
      return null;
    }
    default:
      return null;
  }
}
