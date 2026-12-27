import type { Expr, IdentNode, Pattern, QualifiedName } from '../ast.ts';
import type { Diagnostic, DiagnosticCode, Span } from '../diagnostics.ts';
import { addDiag, fileForSpan, resolveTypeExpr, type AreaEnv, type ProgramEnv } from '../env.ts';
import { BUILTIN_FUNCTION_NAMES, type SemType } from '../types.ts';

export type NarrowingMap = Map<string, SemType>;

export type CheckMode =
  | 'pure_rule'
  | 'state_rule'
  | 'state_init'
  | 'refinement'
  | 'grid'
  | 'action_pre'
  | 'action_effect'
  | 'action_return'
  | 'query'
  | 'check'
  | 'effect'
  | 'invariant'
  | 'assume'
  | 'law_pure'
  | 'law_any'
  | 'law_reachable'
  | 'sweep'
  | 'example';

export type CheckContext = {
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
  readonly diags: Diagnostic[];
  readonly locals: Map<string, SemType>;
  readonly narrowedPaths: NarrowingMap;
  readonly nonNoneOptionVars?: ReadonlySet<string>;
  readonly seenLabels: Set<string>;
  readonly mode: CheckMode;
  readonly hasStepQuantifier: boolean;
  readonly hasExplicitStateParam: boolean;
  readonly inAtState: boolean;
  readonly inNext: boolean;
  readonly enforceToListOrd?: boolean;
  readonly inCombinatorLambda?: boolean;
  readonly inViewCompute?: boolean;
  readonly selfType?: SemType;
  readonly onStateRead?: () => void;
  readonly onMatchExpr?: (expr: Extract<Expr, { kind: 'match' }>, scrutineeType: SemType) => void;
};

/** Callbacks injected from the expr facade to avoid circular module imports. */
export type SynthOps = {
  readonly synthExpr: (expr: Expr, ctx: CheckContext, expectedHint?: SemType) => SemType;
  readonly checkExpr: (expr: Expr, expected: SemType, ctx: CheckContext) => SemType;
  readonly checkPattern: (pat: Pattern, rawScrutineeType: SemType, ctx: CheckContext) => Map<string, SemType>;
};

export function makeBaseContext(
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  mode: CheckMode,
  options?: {
    readonly selfType?: SemType;
    readonly enforceToListOrd?: boolean;
    readonly onStateRead?: () => void;
    readonly onMatchExpr?: (expr: Extract<Expr, { kind: 'match' }>, scrutineeType: SemType) => void;
  },
): CheckContext {
  return {
    area,
    program,
    diags,
    locals: new Map(),
    narrowedPaths: new Map(),
    seenLabels: new Set(),
    mode,
    hasStepQuantifier: false,
    hasExplicitStateParam: false,
    inAtState: false,
    inNext: false,
    ...(options?.selfType !== undefined ? { selfType: options.selfType } : {}),
    ...(options?.enforceToListOrd !== undefined ? { enforceToListOrd: options.enforceToListOrd } : {}),
    ...(options?.onStateRead !== undefined ? { onStateRead: options.onStateRead } : {}),
    ...(options?.onMatchExpr !== undefined ? { onMatchExpr: options.onMatchExpr } : {}),
  };
}

export function cloneContext(
  ctx: CheckContext,
  overrides?: Partial<Omit<CheckContext, 'area' | 'program' | 'diags' | 'seenLabels'>>,
): CheckContext {
  const selfType = overrides?.selfType ?? ctx.selfType;
  const enforceToListOrd = overrides?.enforceToListOrd ?? ctx.enforceToListOrd;
  const inCombinatorLambda = overrides?.inCombinatorLambda ?? ctx.inCombinatorLambda;
  const nonNoneOptionVars =
    overrides !== undefined && 'nonNoneOptionVars' in overrides ? overrides.nonNoneOptionVars : ctx.nonNoneOptionVars;
  const onStateRead = overrides?.onStateRead ?? ctx.onStateRead;
  const onMatchExpr = overrides?.onMatchExpr ?? ctx.onMatchExpr;
  return {
    area: ctx.area,
    program: ctx.program,
    diags: ctx.diags,
    locals: overrides?.locals ?? new Map(ctx.locals),
    narrowedPaths: overrides?.narrowedPaths ?? new Map(ctx.narrowedPaths),
    seenLabels: ctx.seenLabels,
    mode: overrides?.mode ?? ctx.mode,
    hasStepQuantifier: overrides?.hasStepQuantifier ?? ctx.hasStepQuantifier,
    hasExplicitStateParam: overrides?.hasExplicitStateParam ?? ctx.hasExplicitStateParam,
    inAtState: overrides?.inAtState ?? ctx.inAtState,
    inNext: overrides?.inNext ?? ctx.inNext,
    ...(nonNoneOptionVars !== undefined ? { nonNoneOptionVars } : {}),
    ...(selfType !== undefined ? { selfType } : {}),
    ...(enforceToListOrd !== undefined ? { enforceToListOrd } : {}),
    ...(inCombinatorLambda !== undefined ? { inCombinatorLambda } : {}),
    ...(onStateRead !== undefined ? { onStateRead } : {}),
    ...(onMatchExpr !== undefined ? { onMatchExpr } : {}),
  };
}

export function diag(ctx: CheckContext, code: DiagnosticCode, span: Span, message: string, severity: 'error' | 'warning' = 'error'): void {
  addDiag(ctx.diags, code, fileForSpan(ctx.area, span), span, message, { severity, area: ctx.area.areaName });
}

export function checkBuiltinShadowing(ctx: CheckContext, name: IdentNode, kindLabel: string): void {
  const n = name.name;
  if (n === '__error__') return;
  if (BUILTIN_FUNCTION_NAMES.has(n)) {
    diag(ctx, 'E203', name.span, `${kindLabel} "${n}" shadows built-in function "${n}".`);
  }
}

export function bindLocal(ctx: CheckContext, name: IdentNode, type: SemType, kindLabel: string): void {
  if (name.name === '__error__') return;
  checkBuiltinShadowing(ctx, name, kindLabel);
  if (ctx.locals.has(name.name)) {
    diag(ctx, 'E202', name.span, `Duplicate local binding "${name.name}" in the same scope.`);
  }
  if (ctx.nonNoneOptionVars?.has(name.name)) {
    const nextNonNone = new Set(ctx.nonNoneOptionVars);
    nextNonNone.delete(name.name);
    (ctx as { nonNoneOptionVars?: ReadonlySet<string> }).nonNoneOptionVars = nextNonNone;
  }
  ctx.locals.set(name.name, type);
}

export function qnameText(q: QualifiedName): string {
  return q.segments.map(s => s.name).join('::');
}

export function recordLabel(label: IdentNode, ctx: CheckContext): void {
  if (ctx.seenLabels.has(label.name)) {
    diag(ctx, 'E202', label.span, `Duplicate label "@${label.name}" within the same declaration.`);
    return;
  }
  ctx.seenLabels.add(label.name);
}

export function checkStateAccessAllowed(span: Span, ctx: CheckContext, subject = 'mutable state'): void {
  ctx.onStateRead?.();
  if (ctx.mode === 'grid') {
    diag(ctx, 'E212', span, `Grids must be pure and cannot access ${subject}.`);
  } else if (ctx.mode === 'state_init') {
    diag(ctx, 'E212', span, `State initializers must be pure and cannot reference ${subject}.`);
  } else if (ctx.mode === 'refinement') {
    diag(ctx, 'E212', span, `Type refinement "where" predicates must be pure and cannot reference ${subject}.`);
  } else if (ctx.mode === 'law_pure') {
    diag(ctx, 'E212', span, `Pure law [pure] cannot reference ${subject}.`);
  } else if (ctx.mode === 'assume') {
    diag(ctx, 'E408', span, `"assume" cannot reference ${subject}.`);
  } else if (ctx.mode === 'law_any' && ctx.hasExplicitStateParam && !ctx.inAtState) {
    diag(ctx, 'E218', span, 'Hyperproperty law with explicit "state" parameters must qualify state reads via at(s, ...).');
  }
}

export function clearStateNarrowings(
  ctx: CheckContext,
  overrides?: Partial<Omit<CheckContext, 'area' | 'program' | 'diags' | 'seenLabels'>>,
): CheckContext {
  const innerCtx = cloneContext(ctx, overrides);
  for (const pk of [...innerCtx.narrowedPaths.keys()]) {
    if (pk.startsWith('state.') || pk.includes('.')) {
      innerCtx.narrowedPaths.delete(pk);
    }
  }
  return innerCtx;
}

export function checkAssumeAtomArea(atomT: Extract<SemType, { kind: 'atom' }>, span: Span, ctx: CheckContext): void {
  if (atomT.area !== ctx.area.areaName) {
    diag(
      ctx,
      'E225',
      span,
      `"assume" cannot constrain foreign atom "${atomT.area}::${atomT.name}"; constraints belong in area "${atomT.area}".`,
    );
  }
}

export function resolveNamedTypeRefForExpr(
  ctx: CheckContext,
  ref: { readonly area?: IdentNode; readonly name: IdentNode; readonly span: Span },
): SemType {
  return resolveTypeExpr(ctx.area, ctx.program, { kind: 'named', ref, typeArgs: [], optional: false, span: ref.span }, ctx.diags);
}
