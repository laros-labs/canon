import type {
  Expr,
  FieldInit,
  IdentNode,
  Outcome,
  Pattern,
  QualifiedName,
} from './ast.ts';
import type { Diagnostic, DiagnosticCode, Span } from './diagnostics.ts';
import {
  addDiag,
  checkAreaImportAllowed,
  ctorType,
  extractConstInt,
  lookupCallable,
  lookupType,
  resolveConstructor,
  resolveNamedTypeRef,
  resolveTypeExpr,
  type AreaEnv,
  type CallableEntry,
  type ProgramEnv,
} from './env.ts';
import {
  BUILTIN_FUNCTION_NAMES,
  containsEntityType,
  containsNeverType,
  formatSemType,
  isSubtype,
  lub,
  unwrapType,
  type SemType,
  type StringAlphabet,
} from './types.ts';

export type NarrowingMap = Map<string, SemType>;

export type CheckContext = {
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
  readonly diags: Diagnostic[];
  readonly locals: Map<string, SemType>;
  readonly narrowedPaths: NarrowingMap;
  readonly seenLabels: Set<string>;
  readonly mode:
    | 'pure_rule'
    | 'state_rule'
    | 'state_init'
    | 'refinement'
    | 'grid'
    | 'action_pre'
    | 'action_effect'
    | 'invariant'
    | 'assume'
    | 'law_pure'
    | 'law_any'
    | 'law_reachable'
    | 'sweep'
    | 'example';
  readonly hasStepQuantifier: boolean;
  readonly hasExplicitStateParam: boolean;
  readonly inAtState: boolean;
  readonly inNext: boolean;
  readonly selfType?: SemType;
  readonly onStateRead?: () => void;
  readonly onMatchExpr?: (
    expr: Extract<Expr, { kind: 'match' }>,
    scrutineeType: SemType,
  ) => void;
};

export function makeBaseContext(
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  mode: CheckContext['mode'],
  options?: {
    readonly selfType?: SemType;
    readonly onStateRead?: () => void;
    readonly onMatchExpr?: (
      expr: Extract<Expr, { kind: 'match' }>,
      scrutineeType: SemType,
    ) => void;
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
    ...(options?.onStateRead !== undefined ? { onStateRead: options.onStateRead } : {}),
    ...(options?.onMatchExpr !== undefined ? { onMatchExpr: options.onMatchExpr } : {}),
  };
}

export function cloneContext(
  ctx: CheckContext,
  overrides?: Partial<Omit<CheckContext, 'area' | 'program' | 'diags' | 'seenLabels'>>,
): CheckContext {
  const selfType = overrides?.selfType ?? ctx.selfType;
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
    ...(selfType !== undefined ? { selfType } : {}),
    ...(onStateRead !== undefined ? { onStateRead } : {}),
    ...(onMatchExpr !== undefined ? { onMatchExpr } : {}),
  };
}

export function diag(
  ctx: CheckContext,
  code: DiagnosticCode,
  span: Span,
  message: string,
  severity: 'error' | 'warning' = 'error',
): void {
  addDiag(ctx.diags, code, ctx.area.file, span, message, {
    severity,
    area: ctx.area.areaName,
  });
}

export function checkBuiltinShadowing(
  ctx: CheckContext,
  name: IdentNode,
  kindLabel: string,
): void {
  const n = name.name;
  if (n === '__error__') return;
  if (BUILTIN_FUNCTION_NAMES.has(n)) {
    diag(
      ctx,
      'E203',
      name.span,
      `${kindLabel} "${n}" shadows built-in function "${n}".`,
    );
  }
}

export function bindLocal(
  ctx: CheckContext,
  name: IdentNode,
  type: SemType,
  kindLabel: string,
): void {
  if (name.name === '__error__') return;
  checkBuiltinShadowing(ctx, name, kindLabel);
  if (ctx.locals.has(name.name)) {
    diag(
      ctx,
      'E202',
      name.span,
      `Duplicate local binding "${name.name}" in the same scope.`,
    );
  }
  ctx.locals.set(name.name, type);
}

export function qnameText(q: QualifiedName): string {
  return q.segments.map((s) => s.name).join('::');
}

function matchesAlphabet(value: string, alphabet: StringAlphabet): boolean {
  switch (alphabet) {
    case 'digits':
      return /^[0-9]*$/.test(value);
    case 'hex':
      return /^[0-9a-fA-F]*$/.test(value);
    case 'ascii_printable':
      return /^[\x20-\x7e]*$/.test(value);
    case 'utf8':
      return true;
  }
}

function isEmptyOrAmbiguousExpr(expr: Expr, ctx: CheckContext): boolean {
  if (expr.kind === 'paren') return isEmptyOrAmbiguousExpr(expr.inner, ctx);
  if (expr.kind === 'none') return true;
  if (expr.kind === 'set_lit' && expr.elements.length === 0) return true;
  if (expr.kind === 'list_lit' && expr.elements.length === 0) return true;
  if (expr.kind === 'builtin' && expr.name === 'map_empty') return true;
  if (expr.kind === 'map_of' && expr.entries.length === 0) return true;
  if (
    expr.kind === 'ref' &&
    (expr.name.segments.length > 1 || !ctx.locals.has(expr.name.segments[0]!.name))
  ) {
    const ctor = resolveConstructor(ctx.area, ctx.program, expr.name);
    return ctor.ambiguous === true;
  }
  return false;
}

function recordLabel(label: IdentNode, ctx: CheckContext): void {
  if (ctx.seenLabels.has(label.name)) {
    diag(
      ctx,
      'E202',
      label.span,
      `Duplicate label "@${label.name}" within the same declaration.`,
    );
    return;
  }
  ctx.seenLabels.add(label.name);
}

export function checkExpr(
  expr: Expr,
  expected: SemType,
  ctx: CheckContext,
): SemType {
  if (expected.kind === 'error') {
    return synthExpr(expr, ctx);
  }

  // Handle `refined_alias` target: literals and constructors check against underlying base;
  // general expressions must satisfy isSubtype(inferred, expected).
  const effExpected = unwrapType(expected);

  if (effExpected.kind === 'refined') {
    if (effExpected.base === 'int') {
      const val = extractConstInt(expr);
      if (val !== null) {
        if (val < effExpected.min || val > effExpected.max) {
          diag(
            ctx,
            'E205',
            expr.span,
            `Integer literal ${val} is outside expected bounds ${effExpected.min}..${effExpected.max}.`,
          );
          return { kind: 'error' };
        }
        return expected;
      }
    } else if (effExpected.base === 'string' && expr.kind === 'string') {
      const len = [...expr.value].length;
      if (len < effExpected.min || len > effExpected.max) {
        diag(
          ctx,
          'E205',
          expr.span,
          `String literal length ${len} is outside expected bounds ${effExpected.min}..${effExpected.max}.`,
        );
        return { kind: 'error' };
      }
      if (
        effExpected.alphabet !== undefined &&
        !matchesAlphabet(expr.value, effExpected.alphabet)
      ) {
        diag(
          ctx,
          'E205',
          expr.span,
          `String literal does not conform to alphabet "${effExpected.alphabet}".`,
        );
        return { kind: 'error' };
      }
      return expected;
    }
  }

  switch (expr.kind) {
    case 'paren':
      return checkExpr(expr.inner, expected, ctx);

    case 'labeled':
      recordLabel(expr.label, ctx);
      return checkExpr(expr.expr, expected, ctx);

    case 'int':
    case 'string':
    case 'bool':
    case 'unit': {
      if (expected.kind === 'refined_alias') {
        const inferred = synthExpr(expr, ctx);
        if (inferred.kind !== 'error' && isSubtype(inferred, effExpected)) {
          return expected;
        }
        diag(
          ctx,
          'E205',
          expr.span,
          `Expected ${formatSemType(expected)}, got ${formatSemType(inferred)}.`,
        );
        return { kind: 'error' };
      }
      break;
    }

    case 'none': {
      if (effExpected.kind === 'option') return expected;
      diag(
        ctx,
        'E205',
        expr.span,
        `Expected ${formatSemType(expected)}, got "none" (Option value).`,
      );
      return { kind: 'error' };
    }

    case 'set_lit': {
      if (effExpected.kind === 'set') {
        for (const el of expr.elements) {
          checkExpr(el, effExpected.elem, ctx);
        }
        return expected;
      }
      break;
    }

    case 'list_lit': {
      if (effExpected.kind === 'list') {
        if (effExpected.lenBounds !== undefined) {
          if (
            expr.elements.length < effExpected.lenBounds.min ||
            expr.elements.length > effExpected.lenBounds.max
          ) {
            diag(
              ctx,
              'E205',
              expr.span,
              `List literal length ${expr.elements.length} is outside expected bounds ${effExpected.lenBounds.min}..${effExpected.lenBounds.max}.`,
            );
          }
        }
        for (const el of expr.elements) {
          checkExpr(el, effExpected.elem, ctx);
        }
        return expected;
      }
      break;
    }

    case 'map_of': {
      if (effExpected.kind === 'map') {
        for (const e of expr.entries) {
          checkExpr(e.key, effExpected.key, ctx);
          checkExpr(e.value, effExpected.value, ctx);
        }
        return expected;
      }
      break;
    }

    case 'builtin': {
      if (expr.name === 'some' && effExpected.kind === 'option' && expr.args.length === 1) {
        checkExpr(expr.args[0]!, effExpected.elem, ctx);
        return expected;
      }
      if (expr.name === 'ok' && effExpected.kind === 'result' && expr.args.length === 1) {
        checkExpr(expr.args[0]!, effExpected.ok, ctx);
        return expected;
      }
      if (expr.name === 'err' && effExpected.kind === 'result' && expr.args.length === 1) {
        checkExpr(expr.args[0]!, effExpected.err, ctx);
        return expected;
      }
      if (expr.name === 'map_empty' && effExpected.kind === 'map' && expr.args.length === 0) {
        return expected;
      }
      break;
    }

    case 'record_lit': {
      if (expr.typeRef === undefined && effExpected.kind === 'record') {
        checkRecordFields(expr.fields, effExpected.fields, expected, expr.span, ctx);
        return expected;
      }
      break;
    }

    case 'ref': {
      if (expr.name.segments.length === 1 && ctx.locals.has(expr.name.segments[0]!.name)) {
        break;
      }
      const ctor = resolveConstructor(ctx.area, ctx.program, expr.name, effExpected);
      if (ctor.entry !== undefined) {
        if (ctor.entry.kind === 'union_variant' && ctor.entry.argTypes.length > 0) {
          diag(
            ctx,
            'E205',
            expr.span,
            `Variant "${ctor.entry.name}" expects ${ctor.entry.argTypes.length} argument(s).`,
          );
          return { kind: 'error' };
        }
        const cType = ctorType(ctor.entry);
        if (
          ctor.entry.kind === 'enum_member' &&
          effExpected.kind === 'subset' &&
          effExpected.parentEnum.area === ctor.entry.area &&
          effExpected.parentEnum.name === ctor.entry.enumName
        ) {
          if (!effExpected.members.includes(ctor.entry.name)) {
            diag(
              ctx,
              'E205',
              expr.span,
              `Enum member "${ctor.entry.name}" is not in subset ${formatSemType(effExpected)}.`,
            );
            return { kind: 'error' };
          }
          return expected;
        }
        if (isSubtype(cType, effExpected)) {
          return expected;
        }
        diag(
          ctx,
          'E205',
          expr.span,
          `Expected ${formatSemType(expected)}, got ${formatSemType(cType)}.`,
        );
        return { kind: 'error' };
      }
      if (ctor.code === 'E504') {
        diag(ctx, 'E504', expr.span, ctor.error!);
        return { kind: 'error' };
      }
      if (ctor.ambiguous) {
        diag(ctx, 'E204', expr.span, ctor.error!);
        return { kind: 'error' };
      }
      break;
    }

    case 'if': {
      checkExpr(expr.cond, { kind: 'bool' }, ctx);
      const { thenCtx, elseCtx } = narrowCondition(expr.cond, ctx);
      checkExpr(expr.thenExpr, expected, thenCtx);
      checkExpr(expr.elseExpr, expected, elseCtx);
      return expected;
    }

    case 'let': {
      const valT = checkLetBinding(expr, ctx);
      const bodyCtx = cloneContext(ctx);
      bindLocal(bodyCtx, expr.name, valT, 'Local variable');
      return checkExpr(expr.body, expected, bodyCtx);
    }

    case 'match':
      return checkMatchExpr(expr, expected, ctx);

    default:
      break;
  }

  const inferred = synthExpr(expr, ctx, effExpected);
  if (inferred.kind === 'error') {
    return expected;
  }
  if (!isSubtype(inferred, expected)) {
    diag(
      ctx,
      'E205',
      expr.span,
      `Expected ${formatSemType(expected)}, got ${formatSemType(inferred)}.`,
    );
    return { kind: 'error' };
  }
  return expected;
}

function checkLetBinding(
  expr: Extract<Expr, { kind: 'let' }>,
  ctx: CheckContext,
): SemType {
  if (expr.type !== undefined) {
    const annT = resolveTypeExpr(ctx.area, ctx.program, expr.type, ctx.diags);
    checkExpr(expr.value, annT, ctx);
    return annT;
  }
  const valT = synthExpr(expr.value, ctx);
  if (valT.kind !== 'error' && containsNeverType(valT)) {
    diag(
      ctx,
      'E208',
      expr.value.span,
      `Cannot infer complete type for "${expr.name.name}" (${formatSemType(valT)}); add a type annotation.`,
    );
    return { kind: 'error' };
  }
  return valT;
}

function checkMatchExpr(
  expr: Extract<Expr, { kind: 'match' }>,
  expected: SemType | undefined,
  ctx: CheckContext,
): SemType {
  const scrT = synthExpr(expr.scrutinee, ctx);
  if (scrT.kind !== 'error') {
    ctx.onMatchExpr?.(expr, scrT);
  }
  let resultType: SemType = expected ?? { kind: 'never' };

  for (const arm of expr.arms) {
    const armCtx = cloneContext(ctx);
    const bindings = checkPattern(arm.pattern, scrT, armCtx);
    for (const [bName, bType] of bindings) {
      if (ctx.locals.has(bName)) {
        diag(
          armCtx,
          'E202',
          arm.pattern.span,
          `Match binder "${bName}" shadows an existing local binding.`,
        );
      }
      for (const pk of [...armCtx.narrowedPaths.keys()]) {
        if (pk === `v:${bName}` || pk.startsWith(`v:${bName}.`)) {
          armCtx.narrowedPaths.delete(pk);
        }
      }
      armCtx.locals.set(bName, bType);
    }

    if (expected !== undefined && expected.kind !== 'error') {
      checkExpr(arm.expr, expected, armCtx);
    } else {
      const armT = synthExpr(arm.expr, armCtx);
      const joined = lub(resultType, armT);
      if (joined === null) {
        diag(
          armCtx,
          'E205',
          arm.expr.span,
          `Incompatible match arm type: expected ${formatSemType(resultType)}, got ${formatSemType(armT)}.`,
        );
        resultType = { kind: 'error' };
      } else {
        resultType = joined;
      }
    }
  }
  return resultType;
}

export function checkRecordFields(
  inits: readonly FieldInit[],
  schemaFields: ReadonlyMap<string, SemType>,
  ownerType: SemType,
  span: Span,
  ctx: CheckContext,
): void {
  const seen = new Set<string>();
  for (const f of inits) {
    const fName = f.name.name;
    if (seen.has(fName)) {
      diag(
        ctx,
        'E221',
        f.name.span,
        `Duplicate field "${fName}" in ${formatSemType(ownerType)} literal.`,
      );
      continue;
    }
    seen.add(fName);
    const expectedFieldT = schemaFields.get(fName);
    if (expectedFieldT === undefined) {
      diag(
        ctx,
        'E221',
        f.name.span,
        `Unknown field "${fName}" on ${formatSemType(ownerType)}.`,
      );
      synthExpr(f.value, ctx);
    } else {
      checkExpr(f.value, expectedFieldT, ctx);
    }
  }
  for (const reqName of schemaFields.keys()) {
    if (!seen.has(reqName)) {
      diag(
        ctx,
        'E221',
        span,
        `Missing field "${reqName}" in ${formatSemType(ownerType)} literal.`,
      );
    }
  }
}

export function checkStateAccessAllowed(
  span: Span,
  ctx: CheckContext,
  subject = 'mutable state',
): void {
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
    diag(
      ctx,
      'E218',
      span,
      'Hyperproperty law with explicit "state" parameters must qualify state reads via at(s, ...).',
    );
  }
}

function clearStateNarrowings(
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

function pathKeyForExpr(expr: Expr): string | null {
  if (expr.kind === 'paren') return pathKeyForExpr(expr.inner);
  if (expr.kind === 'ref' && expr.name.segments.length === 1) {
    return `v:${expr.name.segments[0]!.name}`;
  }
  if (expr.kind === 'field') {
    const inner = pathKeyForExpr(expr.target);
    if (inner !== null) return `${inner}.${expr.field.name}`;
  }
  if (expr.kind === 'state_field') {
    return `state.${expr.field.name}`;
  }
  return null;
}

function inferCollectionElemFromItems(
  elements: readonly Expr[],
  ctx: CheckContext,
  expectedHint?: SemType,
): SemType | undefined {
  const hintUnwrapped = expectedHint !== undefined ? unwrapType(expectedHint) : undefined;
  if (
    hintUnwrapped !== undefined &&
    (hintUnwrapped.kind === 'set' || hintUnwrapped.kind === 'list')
  ) {
    return hintUnwrapped.elem;
  }
  let candidate: SemType | undefined;
  for (const el of elements) {
    if (isEmptyOrAmbiguousExpr(el, ctx)) continue;
    const t = synthUnambiguousProbe(el, ctx);
    if (t !== null && t.kind !== 'error' && t.kind !== 'never') {
      candidate = candidate === undefined ? t : lub(candidate, t) ?? candidate;
    }
  }
  return candidate;
}

function synthUnambiguousProbe(expr: Expr, ctx: CheckContext): SemType | null {
  if (expr.kind === 'paren') return synthUnambiguousProbe(expr.inner, ctx);
  if (expr.kind === 'int') return { kind: 'int' };
  if (expr.kind === 'string') return { kind: 'string' };
  if (expr.kind === 'bool') return { kind: 'bool' };
  if (expr.kind === 'unit') return { kind: 'unit' };
  if (expr.kind === 'ref') {
    if (expr.name.segments.length === 1 && ctx.locals.has(expr.name.segments[0]!.name)) {
      return ctx.locals.get(expr.name.segments[0]!.name)!;
    }
    const c = resolveConstructor(ctx.area, ctx.program, expr.name);
    return c.entry !== undefined ? ctorType(c.entry) : null;
  }
  if (expr.kind === 'record_lit' && expr.typeRef !== undefined) {
    return resolveNamedTypeRef(ctx.area, ctx.program, expr.typeRef, []);
  }
  return null;
}

export function synthExpr(
  expr: Expr,
  ctx: CheckContext,
  expectedHint?: SemType,
): SemType {
  switch (expr.kind) {
    case 'int':
      return { kind: 'int' };
    case 'string':
      return { kind: 'string' };
    case 'bool':
      return { kind: 'bool' };
    case 'unit':
      return { kind: 'unit' };
    case 'none':
      return { kind: 'option', elem: { kind: 'never' } };
    case 'self': {
      if (ctx.selfType !== undefined) {
        return ctx.selfType;
      }
      diag(ctx, 'E201', expr.span, '"self" is only valid inside "where" type refinements.');
      return { kind: 'error' };
    }
    case 'unchanged_all': {
      ctx.onStateRead?.();
      if (ctx.mode !== 'law_reachable' || !ctx.hasStepQuantifier) {
        diag(
          ctx,
          'E213',
          expr.span,
          '"unchanged_all" is only valid inside a [reachable] step law.',
        );
      }
      return { kind: 'bool' };
    }
    case 'state_field': {
      checkStateAccessAllowed(expr.span, ctx, `state.${expr.field.name}`);
      const sf = ctx.area.stateFields.get(expr.field.name);
      if (sf === undefined) {
        diag(
          ctx,
          'E201',
          expr.field.span,
          `Unknown state field "${expr.field.name}" in area "${ctx.area.areaName}".`,
        );
        return { kind: 'error' };
      }
      const pk = pathKeyForExpr(expr);
      return (pk !== null ? ctx.narrowedPaths.get(pk) : undefined) ?? sf.type;
    }

    case 'ref': {
      const pk = pathKeyForExpr(expr);
      if (pk !== null) {
        const narrowed = ctx.narrowedPaths.get(pk);
        if (narrowed !== undefined) return narrowed;
      }
      if (expr.name.segments.length === 1) {
        const name = expr.name.segments[0]!.name;
        const localT = ctx.locals.get(name);
        if (localT !== undefined) {
          const u = unwrapType(localT);
          if (ctx.mode === 'assume' && u.kind === 'atom') {
            checkAssumeAtomArea(u, expr.span, ctx);
          }
          return localT;
        }
      }
      const ctor = resolveConstructor(ctx.area, ctx.program, expr.name, expectedHint);
      if (ctor.entry !== undefined) {
        if (ctor.entry.kind === 'union_variant' && ctor.entry.argTypes.length > 0) {
          diag(
            ctx,
            'E205',
            expr.span,
            `Union variant "${ctor.entry.name}" expects ${ctor.entry.argTypes.length} argument(s).`,
          );
          return { kind: 'error' };
        }
        return ctorType(ctor.entry);
      }
      if (ctor.code === 'E504') {
        diag(ctx, 'E504', expr.span, ctor.error!);
        return { kind: 'error' };
      }
      if (ctor.ambiguous) {
        diag(ctx, 'E204', expr.span, ctor.error!);
        return { kind: 'error' };
      }
      diag(
        ctx,
        'E201',
        expr.span,
        ctor.error ?? `Unresolved identifier "${qnameText(expr.name)}".`,
      );
      return { kind: 'error' };
    }

    case 'paren':
      return synthExpr(expr.inner, ctx, expectedHint);

    case 'labeled': {
      recordLabel(expr.label, ctx);
      return synthExpr(expr.expr, ctx, expectedHint);
    }

    case 'builtin':
      return checkBuiltinOrCall(expr.name, expr.args, expr.span, ctx, expectedHint);

    case 'call': {
      if (expr.callee.kind !== 'ref') {
        diag(
          ctx,
          'E205',
          expr.callee.span,
          'Call target must be a named function or variant constructor.',
        );
        for (const a of expr.args) synthExpr(a, ctx);
        return { kind: 'error' };
      }
      const qname = expr.callee.name;
      const segs = qname.segments;
      if (
        segs.length === 1 &&
        BUILTIN_FUNCTION_NAMES.has(segs[0]!.name) &&
        !ctx.area.callables.has(segs[0]!.name) &&
        !ctx.area.importedCallables.has(segs[0]!.name)
      ) {
        return checkBuiltinOrCall(segs[0]!.name, expr.args, expr.span, ctx, expectedHint);
      }
      const callLookup = lookupCallable(ctx.area, ctx.program, qname);
      if (callLookup.entry !== undefined) {
        return checkCallableInvocation(callLookup.entry, expr.args, expr.span, ctx);
      }
      if (callLookup.code === 'E504') {
        diag(ctx, 'E504', expr.callee.span, callLookup.error!);
        for (const a of expr.args) synthExpr(a, ctx);
        return { kind: 'error' };
      }
      const ctor = resolveConstructor(ctx.area, ctx.program, qname, expectedHint);
      if (ctor.entry !== undefined) {
        if (ctor.entry.kind !== 'union_variant') {
          diag(
            ctx,
            'E205',
            expr.span,
            `"${qnameText(qname)}" is not a function or parameterized variant constructor.`,
          );
          for (const a of expr.args) synthExpr(a, ctx);
          return { kind: 'error' };
        }
        if (expr.args.length !== ctor.entry.argTypes.length) {
          diag(
            ctx,
            'E205',
            expr.span,
            `Variant "${ctor.entry.name}" expects ${ctor.entry.argTypes.length} argument(s), got ${expr.args.length}.`,
          );
        }
        for (let i = 0; i < expr.args.length; i++) {
          const argT = ctor.entry.argTypes[i];
          if (argT !== undefined) {
            checkExpr(expr.args[i]!, argT, ctx);
          } else {
            synthExpr(expr.args[i]!, ctx);
          }
        }
        return ctor.entry.unionType;
      }
      if (ctor.code === 'E504') {
        diag(ctx, 'E504', expr.callee.span, ctor.error!);
      } else if (ctor.ambiguous) {
        diag(ctx, 'E204', expr.callee.span, ctor.error!);
      } else {
        diag(
          ctx,
          'E201',
          expr.callee.span,
          callLookup.error ?? `Unknown function or variant "${qnameText(qname)}".`,
        );
      }
      for (const a of expr.args) synthExpr(a, ctx);
      return { kind: 'error' };
    }

    case 'field': {
      const pk = pathKeyForExpr(expr);
      const rawTgtT = synthExpr(expr.target, ctx);
      if (rawTgtT.kind === 'error') return { kind: 'error' };
      const tgtT = unwrapType(rawTgtT);
      const fName = expr.field.name;
      if (tgtT.kind === 'atom' && ctx.mode === 'assume') {
        checkAssumeAtomArea(tgtT, expr.span, ctx);
      }
      if (tgtT.kind === 'record' || tgtT.kind === 'atom') {
        const fT = tgtT.fields.get(fName);
        if (fT === undefined) {
          diag(
            ctx,
            'E201',
            expr.field.span,
            `Unknown field "${fName}" on ${formatSemType(rawTgtT)}.`,
          );
          return { kind: 'error' };
        }
        return (pk !== null ? ctx.narrowedPaths.get(pk) : undefined) ?? fT;
      }
      if (tgtT.kind === 'entity') {
        const fInfo = tgtT.fields.get(fName);
        if (fInfo === undefined) {
          diag(
            ctx,
            'E201',
            expr.field.span,
            `Unknown field "${fName}" on entity "${tgtT.name}".`,
          );
          return { kind: 'error' };
        }
        if (fInfo.mutability === 'var' || ctx.mode === 'assume') {
          checkStateAccessAllowed(expr.span, ctx, `entity "${tgtT.name}"`);
        }
        return (pk !== null ? ctx.narrowedPaths.get(pk) : undefined) ?? fInfo.type;
      }
      diag(
        ctx,
        'E205',
        expr.field.span,
        `Cannot access field "${fName}" on non-record type ${formatSemType(rawTgtT)}.`,
      );
      return { kind: 'error' };
    }

    case 'record_lit': {
      if (expr.typeRef !== undefined) {
        const rawRefT = resolveNamedTypeRefForExpr(ctx, expr.typeRef);
        if (rawRefT.kind === 'error') {
          for (const f of expr.fields) synthExpr(f.value, ctx);
          return { kind: 'error' };
        }
        const refT = unwrapType(rawRefT);
        if (refT.kind === 'entity') {
          diag(
            ctx,
            'E205',
            expr.span,
            `Entity "${refT.name}" must be instantiated with "create ${refT.name} { ... }".`,
          );
          for (const f of expr.fields) synthExpr(f.value, ctx);
          return { kind: 'error' };
        }
        if (refT.kind === 'atom') {
          diag(
            ctx,
            'E205',
            expr.span,
            `Atom "${refT.name}" cannot be constructed as a record literal; atoms are initialized only in "given" declarations.`,
          );
          for (const f of expr.fields) synthExpr(f.value, ctx);
          return { kind: 'error' };
        }
        if (refT.kind !== 'record') {
          diag(
            ctx,
            'E205',
            expr.typeRef.span,
            `Expected record type, got ${formatSemType(rawRefT)}.`,
          );
          for (const f of expr.fields) synthExpr(f.value, ctx);
          return { kind: 'error' };
        }
        checkRecordFields(expr.fields, refT.fields, rawRefT, expr.span, ctx);
        return rawRefT;
      }

      const fields = new Map<string, SemType>();
      for (const f of expr.fields) {
        if (fields.has(f.name.name)) {
          diag(
            ctx,
            'E221',
            f.name.span,
            `Duplicate field "${f.name.name}" in anonymous record literal.`,
          );
          continue;
        }
        fields.set(f.name.name, synthExpr(f.value, ctx));
      }
      return { kind: 'record', fields };
    }

    case 'with': {
      const rawTgtT = synthExpr(expr.target, ctx);
      if (rawTgtT.kind === 'error') {
        for (const f of expr.fields) synthExpr(f.value, ctx);
        return { kind: 'error' };
      }
      const tgtT = unwrapType(rawTgtT);
      if (tgtT.kind !== 'record') {
        diag(
          ctx,
          'E205',
          expr.target.span,
          `"with" update requires a record value, got ${formatSemType(rawTgtT)}.`,
        );
        for (const f of expr.fields) synthExpr(f.value, ctx);
        return { kind: 'error' };
      }
      const seen = new Set<string>();
      for (const f of expr.fields) {
        if (seen.has(f.name.name)) {
          diag(ctx, 'E221', f.name.span, `Duplicate field "${f.name.name}" in "with" update.`);
          continue;
        }
        seen.add(f.name.name);
        const fT = tgtT.fields.get(f.name.name);
        if (fT === undefined) {
          diag(
            ctx,
            'E221',
            f.name.span,
            `Unknown field "${f.name.name}" on ${formatSemType(rawTgtT)}.`,
          );
          synthExpr(f.value, ctx);
        } else {
          checkExpr(f.value, fT, ctx);
        }
      }
      return rawTgtT.kind === 'refined_alias' ? tgtT : rawTgtT;
    }

    case 'set_lit': {
      const probeElem = inferCollectionElemFromItems(expr.elements, ctx, expectedHint);
      let elemT: SemType = { kind: 'never' };
      for (const el of expr.elements) {
        const t = synthExpr(el, ctx, probeElem);
        const j = lub(elemT, t);
        if (j === null) {
          diag(
            ctx,
            'E205',
            el.span,
            `Set elements have incompatible types: ${formatSemType(elemT)} and ${formatSemType(t)}.`,
          );
          elemT = { kind: 'error' };
        } else {
          elemT = j;
        }
      }
      return { kind: 'set', elem: elemT };
    }

    case 'list_lit': {
      const probeElem = inferCollectionElemFromItems(expr.elements, ctx, expectedHint);
      let elemT: SemType = { kind: 'never' };
      for (const el of expr.elements) {
        const t = synthExpr(el, ctx, probeElem);
        const j = lub(elemT, t);
        if (j === null) {
          diag(
            ctx,
            'E205',
            el.span,
            `List elements have incompatible types: ${formatSemType(elemT)} and ${formatSemType(t)}.`,
          );
          elemT = { kind: 'error' };
        } else {
          elemT = j;
        }
      }
      return { kind: 'list', elem: elemT };
    }

    case 'map_of': {
      let kT: SemType = { kind: 'never' };
      let vT: SemType = { kind: 'never' };
      for (const e of expr.entries) {
        const ek = synthExpr(e.key, ctx);
        const ev = synthExpr(e.value, ctx);
        const jk = lub(kT, ek);
        const jv = lub(vT, ev);
        if (jk === null) {
          diag(
            ctx,
            'E205',
            e.key.span,
            `Incompatible map key types: ${formatSemType(kT)} and ${formatSemType(ek)}.`,
          );
          kT = { kind: 'error' };
        } else {
          kT = jk;
        }
        if (jv === null) {
          diag(
            ctx,
            'E205',
            e.value.span,
            `Incompatible map value types: ${formatSemType(vT)} and ${formatSemType(ev)}.`,
          );
          vT = { kind: 'error' };
        } else {
          vT = jv;
        }
      }
      return { kind: 'map', key: kT, value: vT };
    }

    case 'list_comp': {
      const srcT = unwrapType(synthExpr(expr.iter, ctx));
      let itemT: SemType = { kind: 'error' };
      if (srcT.kind === 'list' || srcT.kind === 'set') {
        itemT = srcT.elem;
      } else if (srcT.kind !== 'error') {
        diag(
          ctx,
          'E205',
          expr.iter.span,
          `List comprehension source must be a List or Set, got ${formatSemType(srcT)}.`,
        );
      }
      const compCtx = cloneContext(ctx);
      bindLocal(compCtx, expr.item, itemT, 'Comprehension variable');
      let bodyCtx = compCtx;
      if (expr.where !== undefined) {
        checkExpr(expr.where, { kind: 'bool' }, compCtx);
        bodyCtx = narrowCondition(expr.where, compCtx).thenCtx;
      }
      const elemT = synthExpr(expr.expr, bodyCtx);
      return { kind: 'list', elem: elemT };
    }

    case 'unary': {
      if (expr.op === 'not') {
        checkExpr(expr.operand, { kind: 'bool' }, ctx);
        return { kind: 'bool' };
      }
      const opT = unwrapType(synthExpr(expr.operand, ctx));
      if (opT.kind !== 'error' && opT.kind !== 'int' && !(opT.kind === 'refined' && opT.base === 'int')) {
        diag(
          ctx,
          'E205',
          expr.operand.span,
          `Unary "-" requires Int, got ${formatSemType(opT)}.`,
        );
        return { kind: 'error' };
      }
      return { kind: 'int' };
    }

    case 'binary':
      return synthBinaryExpr(expr, ctx);

    case 'quantified': {
      const iterT = unwrapType(synthExpr(expr.iter, ctx));
      let domT: SemType = { kind: 'error' };
      if (iterT.kind === 'set' || iterT.kind === 'list') {
        domT = iterT.elem;
      } else if (iterT.kind !== 'error') {
        diag(
          ctx,
          'E205',
          expr.iter.span,
          `Quantifier domain must be a Set or List, got ${formatSemType(iterT)}.`,
        );
      }
      const qCtx = cloneContext(ctx);
      bindLocal(qCtx, expr.item, domT, 'Quantified variable');
      checkExpr(expr.body, { kind: 'bool' }, qCtx);
      return { kind: 'bool' };
    }

    case 'if': {
      checkExpr(expr.cond, { kind: 'bool' }, ctx);
      const { thenCtx, elseCtx } = narrowCondition(expr.cond, ctx);
      const t1 = synthExpr(expr.thenExpr, thenCtx, expectedHint);
      const t2 = synthExpr(
        expr.elseExpr,
        elseCtx,
        expectedHint ??
          (t1.kind !== 'error' && t1.kind !== 'never' && !containsNeverType(t1) ? t1 : undefined),
      );
      const joined = lub(t1, t2);
      if (joined === null) {
        diag(
          ctx,
          'E205',
          expr.span,
          `Incompatible "if" branch types: ${formatSemType(t1)} and ${formatSemType(t2)}.`,
        );
        return { kind: 'error' };
      }
      return joined;
    }

    case 'let': {
      const valT = checkLetBinding(expr, ctx);
      const bodyCtx = cloneContext(ctx);
      bindLocal(bodyCtx, expr.name, valT, 'Local variable');
      return synthExpr(expr.body, bodyCtx, expectedHint);
    }

    case 'match':
      return checkMatchExpr(expr, expectedHint, ctx);
  }
}

function checkAssumeAtomArea(
  atomT: Extract<SemType, { kind: 'atom' }>,
  span: Span,
  ctx: CheckContext,
): void {
  if (atomT.area !== ctx.area.areaName) {
    diag(
      ctx,
      'E225',
      span,
      `"assume" cannot constrain foreign atom "${atomT.area}::${atomT.name}"; constraints belong in area "${atomT.area}".`,
    );
  }
}

function checkBuiltinOrCall(
  name: string,
  args: readonly Expr[],
  span: Span,
  ctx: CheckContext,
  expectedHint?: SemType,
): SemType {
  const requireArity = (n: number): boolean => {
    if (args.length !== n) {
      diag(ctx, 'E205', span, `"${name}" expects ${n} argument(s), got ${args.length}.`);
      for (const a of args) synthExpr(a, ctx);
      return false;
    }
    return true;
  };

  const hintUnwrapped = expectedHint !== undefined ? unwrapType(expectedHint) : undefined;

  switch (name) {
    case 'some': {
      if (!requireArity(1)) return { kind: 'error' };
      const elemHint = hintUnwrapped?.kind === 'option' ? hintUnwrapped.elem : undefined;
      const t = elemHint !== undefined ? checkExpr(args[0]!, elemHint, ctx) : synthExpr(args[0]!, ctx);
      return { kind: 'option', elem: t };
    }
    case 'ok': {
      if (!requireArity(1)) return { kind: 'error' };
      const okHint = hintUnwrapped?.kind === 'result' ? hintUnwrapped.ok : undefined;
      const t = okHint !== undefined ? checkExpr(args[0]!, okHint, ctx) : synthExpr(args[0]!, ctx);
      return { kind: 'result', ok: t, err: { kind: 'never' } };
    }
    case 'err': {
      if (!requireArity(1)) return { kind: 'error' };
      const errHint = hintUnwrapped?.kind === 'result' ? hintUnwrapped.err : undefined;
      const t = errHint !== undefined ? checkExpr(args[0]!, errHint, ctx) : synthExpr(args[0]!, ctx);
      return { kind: 'result', ok: { kind: 'never' }, err: t };
    }
    case 'is_ok':
    case 'is_err': {
      if (!requireArity(1)) return { kind: 'bool' };
      const t = unwrapType(synthExpr(args[0]!, ctx));
      if (t.kind !== 'error' && t.kind !== 'result' && t.kind !== 'any_result') {
        diag(
          ctx,
          'E205',
          args[0]!.span,
          `"${name}" expects a Result value, got ${formatSemType(t)}.`,
        );
      }
      return { kind: 'bool' };
    }
    case 'bottom':
    case 'top': {
      if (!requireArity(1)) return { kind: 'error' };
      const arg = args[0]!;
      if (arg.kind !== 'ref') {
        diag(ctx, 'E205', arg.span, `"${name}" expects a lattice type name.`);
        synthExpr(arg, ctx);
        return { kind: 'error' };
      }
      const ref =
        arg.name.segments.length === 2
          ? { area: arg.name.segments[0]!, name: arg.name.segments[1]!, span: arg.name.span }
          : arg.name.segments.length === 1
            ? { name: arg.name.segments[0]!, span: arg.name.span }
            : null;
      if (ref === null) {
        diag(ctx, 'E201', arg.span, `Invalid lattice type reference "${qnameText(arg.name)}".`);
        return { kind: 'error' };
      }
      const lt = resolveNamedTypeRef(ctx.area, ctx.program, ref, ctx.diags);
      if (lt.kind !== 'error' && unwrapType(lt).kind !== 'lattice') {
        diag(ctx, 'E205', arg.span, `"${name}" requires a lattice type, got ${formatSemType(lt)}.`);
        return { kind: 'error' };
      }
      return lt;
    }
    case 'min':
    case 'max': {
      if (!requireArity(2)) return { kind: 'error' };
      const t1 = synthExpr(args[0]!, ctx);
      const t2 = synthExpr(args[1]!, ctx, unwrapType(t1).kind === 'lattice' ? t1 : undefined);
      const joined = lub(t1, t2);
      if (joined === null) {
        diag(
          ctx,
          'E205',
          span,
          `Incompatible operands to "${name}": ${formatSemType(t1)} and ${formatSemType(t2)}.`,
        );
        return { kind: 'error' };
      }
      const ju = unwrapType(joined);
      if (
        ju.kind !== 'error' &&
        ju.kind !== 'int' &&
        !(ju.kind === 'refined' && ju.base === 'int') &&
        ju.kind !== 'lattice'
      ) {
        diag(
          ctx,
          'E205',
          span,
          `"${name}" requires Int or lattice values, got ${formatSemType(joined)}.`,
        );
        return { kind: 'error' };
      }
      return ju.kind === 'refined' ? { kind: 'int' } : joined;
    }
    case 'min_of':
    case 'max_of': {
      if (!requireArity(2)) return { kind: 'error' };
      const colT = unwrapType(synthExpr(args[0]!, ctx));
      let elemHint: SemType | undefined;
      if (colT.kind === 'set' || colT.kind === 'list') {
        elemHint = colT.elem;
      } else if (colT.kind !== 'error') {
        diag(
          ctx,
          'E205',
          args[0]!.span,
          `"${name}" first argument must be Set or List, got ${formatSemType(colT)}.`,
        );
      }
      const defT =
        elemHint !== undefined && elemHint.kind !== 'never' && elemHint.kind !== 'error'
          ? checkExpr(args[1]!, elemHint, ctx)
          : synthExpr(args[1]!, ctx);
      const targetT =
        elemHint !== undefined && elemHint.kind !== 'never'
          ? lub(elemHint, defT) ?? { kind: 'error' as const }
          : defT;
      const tu = unwrapType(targetT);
      if (
        tu.kind !== 'error' &&
        tu.kind !== 'never' &&
        tu.kind !== 'int' &&
        !(tu.kind === 'refined' && tu.base === 'int') &&
        tu.kind !== 'lattice'
      ) {
        diag(
          ctx,
          'E205',
          span,
          `"${name}" element type must be Int or lattice, got ${formatSemType(targetT)}.`,
        );
        return { kind: 'error' };
      }
      return tu.kind === 'refined' ? { kind: 'int' } : targetT;
    }
    case 'size':
    case 'is_empty': {
      const retT: SemType = name === 'size' ? { kind: 'int' } : { kind: 'bool' };
      if (!requireArity(1)) return retT;
      const t = unwrapType(synthExpr(args[0]!, ctx));
      if (t.kind !== 'error' && t.kind !== 'set' && t.kind !== 'map') {
        diag(
          ctx,
          'E205',
          args[0]!.span,
          `"${name}" expects Set or Map, got ${formatSemType(t)}.`,
        );
      }
      return retT;
    }
    case 'len': {
      if (!requireArity(1)) return { kind: 'int' };
      const t = unwrapType(synthExpr(args[0]!, ctx));
      if (
        t.kind !== 'error' &&
        t.kind !== 'string' &&
        !(t.kind === 'refined' && t.base === 'string') &&
        t.kind !== 'list'
      ) {
        diag(
          ctx,
          'E205',
          args[0]!.span,
          `"len" expects String or List, got ${formatSemType(t)}.`,
        );
      }
      return { kind: 'int' };
    }
    case 'contains': {
      if (!requireArity(2)) return { kind: 'bool' };
      checkExpr(args[0]!, { kind: 'string' }, ctx);
      checkExpr(args[1]!, { kind: 'string' }, ctx);
      return { kind: 'bool' };
    }
    case 'concat': {
      if (!requireArity(2)) return { kind: 'error' };
      const l1 = unwrapType(synthExpr(args[0]!, ctx));
      const l2 = unwrapType(
        synthExpr(args[1]!, ctx, l1.kind === 'list' && l1.elem.kind !== 'never' ? l1 : undefined),
      );
      if (l1.kind === 'error' || l2.kind === 'error') return { kind: 'error' };
      if (l1.kind !== 'list' || l2.kind !== 'list') {
        diag(
          ctx,
          'E205',
          span,
          `"concat" expects two Lists, got ${formatSemType(l1)} and ${formatSemType(l2)}.`,
        );
        return { kind: 'error' };
      }
      const elemJ = lub(l1.elem, l2.elem);
      if (elemJ === null) {
        diag(
          ctx,
          'E205',
          span,
          `Incompatible List types in "concat": ${formatSemType(l1)} and ${formatSemType(l2)}.`,
        );
        return { kind: 'error' };
      }
      return { kind: 'list', elem: elemJ };
    }
    case 'get': {
      if (!requireArity(2)) return { kind: 'error' };
      const mT = unwrapType(synthExpr(args[0]!, ctx));
      if (mT.kind !== 'map') {
        if (mT.kind !== 'error') {
          diag(ctx, 'E205', args[0]!.span, `"get" expects a Map, got ${formatSemType(mT)}.`);
        }
        synthExpr(args[1]!, ctx);
        return { kind: 'error' };
      }
      checkExpr(args[1]!, mT.key, ctx);
      return { kind: 'option', elem: mT.value };
    }
    case 'put': {
      if (!requireArity(3)) return { kind: 'error' };
      const mT = unwrapType(synthExpr(args[0]!, ctx));
      if (mT.kind !== 'map') {
        if (mT.kind !== 'error') {
          diag(ctx, 'E205', args[0]!.span, `"put" expects a Map, got ${formatSemType(mT)}.`);
        }
        synthExpr(args[1]!, ctx);
        synthExpr(args[2]!, ctx);
        return { kind: 'error' };
      }
      checkExpr(args[1]!, mT.key, ctx);
      checkExpr(args[2]!, mT.value, ctx);
      return mT;
    }
    case 'remove': {
      if (!requireArity(2)) return { kind: 'error' };
      const mT = unwrapType(synthExpr(args[0]!, ctx));
      if (mT.kind !== 'map') {
        if (mT.kind !== 'error') {
          diag(ctx, 'E205', args[0]!.span, `"remove" expects a Map, got ${formatSemType(mT)}.`);
        }
        synthExpr(args[1]!, ctx);
        return { kind: 'error' };
      }
      checkExpr(args[1]!, mT.key, ctx);
      return mT;
    }
    case 'keys': {
      if (!requireArity(1)) return { kind: 'error' };
      const t = unwrapType(synthExpr(args[0]!, ctx));
      if (t.kind === 'map') return { kind: 'set', elem: t.key };
      if (t.kind !== 'error') {
        diag(ctx, 'E205', args[0]!.span, `"keys" expects a Map, got ${formatSemType(t)}.`);
      }
      return { kind: 'error' };
    }
    case 'unwrap_or': {
      if (!requireArity(2)) return { kind: 'error' };
      const optT = unwrapType(synthExpr(args[0]!, ctx));
      if (optT.kind !== 'option') {
        if (optT.kind !== 'error') {
          diag(
            ctx,
            'E205',
            args[0]!.span,
            `"unwrap_or" expects Option<T>, got ${formatSemType(optT)}.`,
          );
        }
        synthExpr(args[1]!, ctx);
        return { kind: 'error' };
      }
      if (optT.elem.kind === 'never') {
        return synthExpr(args[1]!, ctx, expectedHint);
      }
      const fbT = synthExpr(args[1]!, ctx, optT.elem);
      const joined = lub(optT.elem, fbT);
      if (joined === null) {
        diag(
          ctx,
          'E205',
          span,
          `Fallback type ${formatSemType(fbT)} is incompatible with ${formatSemType(optT)}.`,
        );
        return { kind: 'error' };
      }
      return joined;
    }
    case 'map_empty': {
      if (!requireArity(0)) return { kind: 'error' };
      return hintUnwrapped?.kind === 'map'
        ? expectedHint!
        : { kind: 'map', key: { kind: 'never' }, value: { kind: 'never' } };
    }
    case 'instances': {
      if (!requireArity(1)) return { kind: 'error' };
      const arg = args[0]!;
      if (arg.kind !== 'ref') {
        diag(ctx, 'E205', arg.span, '"instances(X)" requires an atom or entity type name.');
        synthExpr(arg, ctx);
        return { kind: 'error' };
      }
      const ref =
        arg.name.segments.length === 2
          ? { area: arg.name.segments[0]!, name: arg.name.segments[1]!, span: arg.name.span }
          : arg.name.segments.length === 1
            ? { name: arg.name.segments[0]!, span: arg.name.span }
            : null;
      if (ref === null) {
        diag(
          ctx,
          'E201',
          arg.span,
          `Invalid type reference "${qnameText(arg.name)}" in instances(...).`,
        );
        return { kind: 'error' };
      }
      const t = resolveNamedTypeRef(ctx.area, ctx.program, ref, ctx.diags);
      if (t.kind === 'error') return { kind: 'error' };
      const tu = unwrapType(t);
      if (tu.kind !== 'atom' && tu.kind !== 'entity') {
        diag(
          ctx,
          'E205',
          arg.span,
          `"instances(X)" requires an atom or entity type, got ${formatSemType(t)}.`,
        );
        return { kind: 'error' };
      }
      if (tu.kind === 'entity') {
        checkStateAccessAllowed(span, ctx, `instances(${tu.name})`);
      } else if (ctx.mode === 'assume') {
        checkAssumeAtomArea(tu, arg.span, ctx);
      }
      return { kind: 'set', elem: t };
    }
    case 'live': {
      if (!requireArity(1)) return { kind: 'bool' };
      checkStateAccessAllowed(span, ctx, 'live(...)');
      const t = unwrapType(synthExpr(args[0]!, ctx));
      if (t.kind !== 'error' && t.kind !== 'entity') {
        diag(
          ctx,
          'E205',
          args[0]!.span,
          `"live(...)" expects an entity value, got ${formatSemType(t)}.`,
        );
      }
      return { kind: 'bool' };
    }
    case 'at': {
      if (!requireArity(2)) return { kind: 'error' };
      if (ctx.inAtState) {
        diag(ctx, 'E218', span, 'Nested "at(s, ...)" calls are not allowed.');
      }
      const sType = synthExpr(args[0]!, ctx);
      if (sType.kind !== 'error' && sType.kind !== 'state') {
        diag(
          ctx,
          'E218',
          args[0]!.span,
          `First argument to "at(s, ...)" must have type "state", got ${formatSemType(sType)}.`,
        );
      }
      const innerCtx = cloneContext(ctx, { inAtState: true });
      return expectedHint !== undefined
        ? checkExpr(args[1]!, expectedHint, innerCtx)
        : synthExpr(args[1]!, innerCtx);
    }
    case 'next': {
      if (!requireArity(1)) return { kind: 'error' };
      ctx.onStateRead?.();
      if (ctx.inNext) {
        diag(ctx, 'E213', span, 'Nested "next(...)" calls are not allowed.');
      }
      const allowedNext =
        ctx.hasStepQuantifier &&
        (ctx.mode === 'law_reachable' || ctx.mode === 'law_any');
      if (!allowedNext) {
        diag(
          ctx,
          'E213',
          span,
          '"next(...)" is only valid inside a step law.',
        );
      } else if (ctx.mode === 'law_any' && ctx.hasExplicitStateParam && !ctx.inAtState) {
        diag(
          ctx,
          'E218',
          span,
          'Hyperproperty [any] step law must qualify "next(...)" inside at(s, ...).',
        );
      }
      const innerCtx = clearStateNarrowings(ctx, { inNext: true });
      return expectedHint !== undefined
        ? checkExpr(args[0]!, expectedHint, innerCtx)
        : synthExpr(args[0]!, innerCtx);
    }
    case 'once':
    case 'historically': {
      if (!requireArity(1)) return { kind: 'bool' };
      ctx.onStateRead?.();
      if (ctx.mode !== 'law_reachable') {
        diag(
          ctx,
          'E213',
          span,
          `Temporal operator "${name}" is only valid in [reachable] laws.`,
        );
      } else {
        const free = findFreeOuterLocal(args[0]!, ctx.locals, new Set());
        if (free !== null) {
          diag(
            ctx,
            'E213',
            free.span,
            `Temporal operator "${name}" must be a closed state formula (cannot reference outer quantified variable "${free.name}"; move quantification inside "${name}(...)" instead).`,
          );
        }
      }
      const innerCtx = clearStateNarrowings(ctx);
      checkExpr(args[0]!, { kind: 'bool' }, innerCtx);
      return { kind: 'bool' };
    }
    case 'unchanged': {
      if (args.length === 0) {
        diag(
          ctx,
          'E205',
          span,
          '"unchanged(...)" requires at least one entity or state field target.',
        );
        return { kind: 'bool' };
      }
      ctx.onStateRead?.();
      if (ctx.mode !== 'law_reachable' || !ctx.hasStepQuantifier) {
        diag(
          ctx,
          'E213',
          span,
          '"unchanged(...)" is only valid inside a [reachable] step law.',
        );
      }
      for (const a of args) {
        if (a.kind === 'state_field') {
          synthExpr(a, ctx);
        } else if (a.kind === 'ref' && a.name.segments.length <= 2) {
          const tEntry =
            a.name.segments.length === 1
              ? lookupType(ctx.area, a.name.segments[0]!.name)
              : undefined;
          if (tEntry !== undefined && unwrapType(tEntry.semType).kind === 'entity') continue;
          const t = unwrapType(synthExpr(a, ctx));
          if (t.kind !== 'error' && t.kind !== 'entity') {
            diag(
              ctx,
              'E205',
              a.span,
              `"unchanged" target must be an entity, entity type, or state field, got ${formatSemType(t)}.`,
            );
          }
        } else {
          const t = unwrapType(synthExpr(a, ctx));
          if (t.kind !== 'error' && t.kind !== 'entity') {
            diag(
              ctx,
              'E205',
              a.span,
              `"unchanged" target must be an entity or state field, got ${formatSemType(t)}.`,
            );
          }
        }
      }
      return { kind: 'bool' };
    }
    default:
      diag(ctx, 'E201', span, `Unknown built-in function "${name}".`);
      for (const a of args) synthExpr(a, ctx);
      return { kind: 'error' };
  }
}

function checkCallableInvocation(
  entry: CallableEntry,
  args: readonly Expr[],
  span: Span,
  ctx: CheckContext,
): SemType {
  if (entry.kind === 'action') {
    diag(
      ctx,
      'E214',
      span,
      `Action "${entry.name}" cannot be called inside an expression; use a "step" statement.`,
    );
    for (const a of args) synthExpr(a, ctx);
    return { kind: 'error' };
  }
  if (entry.kind === 'binds_fn' && entry.area !== ctx.area.areaName) {
    diag(
      ctx,
      'E220',
      span,
      `Cannot call external binding "${entry.area}::${entry.name}" across area boundary.`,
    );
  }
  if (entry.kind === 'binds_fn' && entry.external) {
    const allowedExternal =
      ctx.mode === 'sweep' || ctx.mode === 'law_pure' || ctx.mode === 'example';
    if (!allowedExternal) {
      diag(
        ctx,
        'E219',
        span,
        `External function "${entry.name}" cannot be called inside the TS oracle (${ctx.mode}); external binds fn calls are allowed only in sweep, [pure] law, and example.`,
      );
    }
  }
  if (
    entry.area !== ctx.area.areaName &&
    (entry.kind === 'rule' || entry.kind === 'grid' || entry.kind === 'binds_fn') &&
    (containsEntityType(entry.returnType) || entry.params.some((p) => containsEntityType(p.type)))
  ) {
    diag(
      ctx,
      'E220',
      span,
      `Cannot call ${entry.kind === 'binds_fn' ? 'external binding' : entry.kind} "${entry.area}::${entry.name}" across area boundary because its signature references a stateful entity.`,
    );
  }
  if (entry.kind === 'rule' && entry.purity === 'state_reader') {
    if (entry.area !== ctx.area.areaName) {
      diag(
        ctx,
        'E220',
        span,
        `Cannot call StateReader rule "${entry.area}::${entry.name}" across area boundary.`,
      );
    }
    checkStateAccessAllowed(span, ctx, `StateReader rule "${entry.name}"`);
  }

  if (args.length !== entry.params.length) {
    diag(
      ctx,
      'E205',
      span,
      `"${entry.name}" expects ${entry.params.length} argument(s), got ${args.length}.`,
    );
  }
  for (let i = 0; i < args.length; i++) {
    const param = entry.params[i];
    if (param !== undefined) {
      checkExpr(args[i]!, param.type, ctx);
    } else {
      synthExpr(args[i]!, ctx);
    }
  }
  return entry.returnType;
}

function synthBinaryExpr(
  expr: Extract<Expr, { kind: 'binary' }>,
  ctx: CheckContext,
): SemType {
  switch (expr.op) {
    case 'and': {
      checkExpr(expr.left, { kind: 'bool' }, ctx);
      const narrowed = narrowCondition(expr.left, ctx).thenCtx;
      checkExpr(expr.right, { kind: 'bool' }, narrowed);
      return { kind: 'bool' };
    }
    case 'or': {
      checkExpr(expr.left, { kind: 'bool' }, ctx);
      checkExpr(expr.right, { kind: 'bool' }, ctx);
      return { kind: 'bool' };
    }
    case 'implies': {
      checkExpr(expr.left, { kind: 'bool' }, ctx);
      const narrowed = narrowCondition(expr.left, ctx).thenCtx;
      checkExpr(expr.right, { kind: 'bool' }, narrowed);
      return { kind: 'bool' };
    }

    case '==':
    case '!=': {
      const leftUnknown = isEmptyOrAmbiguousExpr(expr.left, ctx);
      const rightUnknown = isEmptyOrAmbiguousExpr(expr.right, ctx);
      let lt: SemType;
      let rt: SemType;
      if (leftUnknown && !rightUnknown) {
        rt = synthExpr(expr.right, ctx);
        const hint =
          rt.kind !== 'error' && rt.kind !== 'never' && !containsNeverType(rt) ? rt : undefined;
        lt = synthExpr(expr.left, ctx, hint);
      } else {
        lt = synthExpr(expr.left, ctx);
        const hint =
          lt.kind !== 'error' && lt.kind !== 'never' && !containsNeverType(lt) ? lt : undefined;
        rt = synthExpr(expr.right, ctx, hint);
      }
      if (lt.kind === 'error' || rt.kind === 'error') return { kind: 'bool' };
      const ult = unwrapType(lt);
      const urt = unwrapType(rt);
      const anyResultCompat =
        (ult.kind === 'any_result' && urt.kind === 'result') ||
        (urt.kind === 'any_result' && ult.kind === 'result');
      if (!anyResultCompat && lub(lt, rt) === null) {
        diag(
          ctx,
          'E205',
          expr.span,
          `Cannot compare incompatible types ${formatSemType(lt)} and ${formatSemType(rt)}.`,
        );
      }
      return { kind: 'bool' };
    }

    case '<':
    case '<=':
    case '>':
    case '>=': {
      const lt = unwrapType(synthExpr(expr.left, ctx));
      const rt = unwrapType(
        synthExpr(
          expr.right,
          ctx,
          lt.kind === 'lattice' || (lt.kind === 'set' && lt.elem.kind !== 'never') ? lt : undefined,
        ),
      );
      if (lt.kind === 'error' || rt.kind === 'error') return { kind: 'bool' };
      const lIsInt = lt.kind === 'int' || (lt.kind === 'refined' && lt.base === 'int');
      const rIsInt = rt.kind === 'int' || (rt.kind === 'refined' && rt.base === 'int');
      if (lIsInt && rIsInt) return { kind: 'bool' };
      if (lt.kind === 'lattice' && rt.kind === 'lattice' && lt.area === rt.area && lt.name === rt.name) {
        return { kind: 'bool' };
      }
      if (lt.kind === 'set' && rt.kind === 'set' && lub(lt, rt) !== null) {
        return { kind: 'bool' };
      }
      diag(
        ctx,
        'E205',
        expr.span,
        `Operator "${expr.op}" requires Int, same-type lattice, or compatible Set operands, got ${formatSemType(lt)} and ${formatSemType(rt)}.`,
      );
      return { kind: 'bool' };
    }

    case '+':
    case '-':
    case '*':
    case 'div':
    case 'mod': {
      const lt = unwrapType(synthExpr(expr.left, ctx));
      const rt = unwrapType(synthExpr(expr.right, ctx));
      const lIsInt = lt.kind === 'error' || lt.kind === 'int' || (lt.kind === 'refined' && lt.base === 'int');
      const rIsInt = rt.kind === 'error' || rt.kind === 'int' || (rt.kind === 'refined' && rt.base === 'int');
      if (!lIsInt) {
        diag(
          ctx,
          'E205',
          expr.left.span,
          `Arithmetic operator "${expr.op}" requires Int, got ${formatSemType(lt)}.`,
        );
      }
      if (!rIsInt) {
        diag(
          ctx,
          'E205',
          expr.right.span,
          `Arithmetic operator "${expr.op}" requires Int, got ${formatSemType(rt)}.`,
        );
      }
      return { kind: 'int' };
    }

    case '..': {
      checkExpr(expr.left, { kind: 'int' }, ctx);
      checkExpr(expr.right, { kind: 'int' }, ctx);
      diag(
        ctx,
        'E205',
        expr.span,
        'Range ".." is only valid inside type bounds "(...)".',
      );
      return { kind: 'error' };
    }

    case 'in':
    case 'not in': {
      if (expr.right.kind === 'ref' && expr.right.name.segments.length <= 2) {
        const subRes = tryResolveSubsetOrEnumRef(ctx, expr.right.name);
        if (subRes.errorCode !== undefined) {
          diag(ctx, subRes.errorCode, expr.right.span, subRes.error!);
          synthExpr(expr.left, ctx);
          return { kind: 'bool' };
        }
        if (subRes.type !== undefined) {
          const lt = synthExpr(expr.left, ctx, subRes.type);
          if (lt.kind !== 'error' && !shareParentEnum(lt, subRes.type)) {
            diag(
              ctx,
              'E205',
              expr.span,
              `Left operand of "${expr.op} ${formatSemType(subRes.type)}" must share its parent enum, got ${formatSemType(lt)}.`,
            );
          }
          return { kind: 'bool' };
        }
      }
      const rt = unwrapType(synthExpr(expr.right, ctx));
      const elemHint =
        rt.kind === 'set' || rt.kind === 'list'
          ? rt.elem
          : rt.kind === 'map'
            ? rt.key
            : undefined;
      const lt = synthExpr(
        expr.left,
        ctx,
        elemHint !== undefined && elemHint.kind !== 'never' && elemHint.kind !== 'error'
          ? elemHint
          : undefined,
      );
      if (rt.kind === 'error' || lt.kind === 'error') return { kind: 'bool' };
      if (rt.kind === 'set' || rt.kind === 'list') {
        if (rt.elem.kind !== 'never' && !isSubtype(lt, rt.elem) && lub(lt, rt.elem) === null) {
          diag(
            ctx,
            'E205',
            expr.left.span,
            `Element type ${formatSemType(lt)} is incompatible with ${formatSemType(rt)}.`,
          );
        }
      } else if (rt.kind === 'map') {
        if (rt.key.kind !== 'never' && !isSubtype(lt, rt.key) && lub(lt, rt.key) === null) {
          diag(
            ctx,
            'E205',
            expr.left.span,
            `Key type ${formatSemType(lt)} is incompatible with ${formatSemType(rt)}.`,
          );
        }
      } else {
        diag(
          ctx,
          'E205',
          expr.right.span,
          `Right side of "${expr.op}" must be a Set, List, Map, or subset type, got ${formatSemType(rt)}.`,
        );
      }
      return { kind: 'bool' };
    }

    case 'union':
    case 'inter':
    case 'diff': {
      const leftUnknown = isEmptyOrAmbiguousExpr(expr.left, ctx);
      const rightUnknown = isEmptyOrAmbiguousExpr(expr.right, ctx);
      let lt: SemType;
      let rt: SemType;
      if (leftUnknown && !rightUnknown) {
        rt = unwrapType(synthExpr(expr.right, ctx));
        lt = unwrapType(
          synthExpr(expr.left, ctx, rt.kind === 'set' && rt.elem.kind !== 'never' ? rt : undefined),
        );
      } else {
        lt = unwrapType(synthExpr(expr.left, ctx));
        rt = unwrapType(
          synthExpr(expr.right, ctx, lt.kind === 'set' && lt.elem.kind !== 'never' ? lt : undefined),
        );
      }
      if (lt.kind === 'error' || rt.kind === 'error') return { kind: 'error' };
      if (lt.kind !== 'set') {
        diag(
          ctx,
          'E205',
          expr.left.span,
          `Set operator "${expr.op}" requires Set, got ${formatSemType(lt)}.`,
        );
        return { kind: 'error' };
      }
      if (rt.kind !== 'set') {
        diag(
          ctx,
          'E205',
          expr.right.span,
          `Set operator "${expr.op}" requires Set, got ${formatSemType(rt)}.`,
        );
        return { kind: 'error' };
      }
      const joined = lub(lt, rt);
      if (joined === null) {
        diag(
          ctx,
          'E205',
          expr.span,
          `Incompatible Set types for "${expr.op}": ${formatSemType(lt)} and ${formatSemType(rt)}.`,
        );
        return { kind: 'error' };
      }
      return joined;
    }
  }
}

function tryResolveSubsetOrEnumRef(
  ctx: CheckContext,
  qname: QualifiedName,
): { readonly type?: SemType; readonly errorCode?: DiagnosticCode; readonly error?: string } {
  const segs = qname.segments;
  if (segs.length === 1) {
    if (ctx.locals.has(segs[0]!.name)) return {};
    const t = ctx.area.types.get(segs[0]!.name) ?? ctx.area.importedTypes.get(segs[0]!.name);
    if (t !== undefined && (t.semType.kind === 'subset' || t.semType.kind === 'enum')) {
      return { type: t.semType };
    }
    return {};
  }
  if (segs.length === 2) {
    const areaName = segs[0]!.name;
    const importErr = checkAreaImportAllowed(ctx.area, areaName);
    if (importErr !== null) {
      return { errorCode: 'E504', error: importErr };
    }
    const a = ctx.program.areas.get(areaName);
    const t = a?.types.get(segs[1]!.name);
    if (t !== undefined && (t.semType.kind === 'subset' || t.semType.kind === 'enum')) {
      return { type: t.semType };
    }
  }
  return {};
}

function shareParentEnum(a: SemType, b: SemType): boolean {
  const ua = unwrapType(a);
  const ub = unwrapType(b);
  const aParent =
    ua.kind === 'enum'
      ? `${ua.area}::${ua.name}`
      : ua.kind === 'subset'
        ? `${ua.parentEnum.area}::${ua.parentEnum.name}`
        : null;
  const bParent =
    ub.kind === 'enum'
      ? `${ub.area}::${ub.name}`
      : ub.kind === 'subset'
        ? `${ub.parentEnum.area}::${ub.parentEnum.name}`
        : null;
  return aParent !== null && aParent === bParent;
}

function findPartitionComplement(
  ctx: CheckContext,
  sub: Extract<SemType, { kind: 'subset' }>,
): Extract<SemType, { kind: 'subset' }> | null {
  const key = `${sub.parentEnum.area}::${sub.parentEnum.name}`;
  const ownerArea = ctx.program.areas.get(sub.parentEnum.area) ?? ctx.area;
  const parts = ownerArea.partitionsByEnum.get(key) ?? [];
  for (const arms of parts) {
    if (arms.length === 2 && !sub.isInline) {
      if (arms[0]!.name === sub.name) {
        const entry = ownerArea.types.get(arms[1]!.name);
        if (entry?.semType.kind === 'subset') return entry.semType;
      }
      if (arms[1]!.name === sub.name) {
        const entry = ownerArea.types.get(arms[0]!.name);
        if (entry?.semType.kind === 'subset') return entry.semType;
      }
    }
  }
  return null;
}

export function narrowCondition(
  cond: Expr,
  ctx: CheckContext,
): { readonly thenCtx: CheckContext; readonly elseCtx: CheckContext } {
  const thenFacts = new Map(ctx.narrowedPaths);
  const elseFacts = new Map(ctx.narrowedPaths);

  const collect = (e: Expr, targetThen: NarrowingMap, targetElse: NarrowingMap) => {
    if (e.kind === 'paren') {
      collect(e.inner, targetThen, targetElse);
      return;
    }
    if (e.kind === 'unary' && e.op === 'not') {
      collect(e.operand, targetElse, targetThen);
      return;
    }
    if (e.kind === 'binary' && e.op === 'and') {
      collect(e.left, targetThen, new Map());
      collect(e.right, targetThen, new Map());
      return;
    }
    if (e.kind === 'binary' && (e.op === 'in' || e.op === 'not in') && e.right.kind === 'ref') {
      const pk = pathKeyForExpr(e.left);
      const subRes = tryResolveSubsetOrEnumRef(ctx, e.right.name);
      const subT = subRes.type;
      if (pk !== null && subT !== undefined && subT.kind === 'subset') {
        const inTarget = e.op === 'in' ? targetThen : targetElse;
        const outTarget = e.op === 'in' ? targetElse : targetThen;
        inTarget.set(pk, subT);
        const namedComp = findPartitionComplement(ctx, subT);
        if (namedComp !== null) {
          outTarget.set(pk, namedComp);
        } else {
          const curT = outTarget.get(pk) ?? synthTypeOfPathNoDiag(e.left, ctx);
          if (curT !== null) {
            const rem = subtractSubsetMembers(curT, subT);
            if (rem !== null) outTarget.set(pk, rem);
          }
        }
      }
      return;
    }
    if (e.kind === 'binary' && (e.op === '==' || e.op === '!=')) {
      const pk = pathKeyForExpr(e.left);
      if (
        pk !== null &&
        e.right.kind === 'ref' &&
        !(e.right.name.segments.length === 1 && ctx.locals.has(e.right.name.segments[0]!.name))
      ) {
        const curT = synthTypeOfPathNoDiag(e.left, ctx);
        if (curT !== null && (curT.kind === 'enum' || curT.kind === 'subset')) {
          const ctor = resolveConstructor(ctx.area, ctx.program, e.right.name, curT);
          if (ctor.entry?.kind === 'enum_member') {
            const singleSub: Extract<SemType, { kind: 'subset' }> = {
              kind: 'subset',
              area: ctor.entry.area,
              name: `(${ctor.entry.name})`,
              parentEnum: { area: ctor.entry.area, name: ctor.entry.enumName },
              members: [ctor.entry.name],
              isInline: true,
            };
            const eqTarget = e.op === '==' ? targetThen : targetElse;
            const neqTarget = e.op === '==' ? targetElse : targetThen;
            eqTarget.set(pk, singleSub);
            const rem = subtractSubsetMembers(curT, singleSub);
            if (rem !== null) neqTarget.set(pk, rem);
          }
        }
      }
    }
  };

  collect(cond, thenFacts, elseFacts);
  return {
    thenCtx: cloneContext(ctx, { narrowedPaths: thenFacts }),
    elseCtx: cloneContext(ctx, { narrowedPaths: elseFacts }),
  };
}

function synthTypeOfPathNoDiag(expr: Expr, ctx: CheckContext): SemType | null {
  if (expr.kind === 'ref' && expr.name.segments.length === 1) {
    return (
      ctx.narrowedPaths.get(`v:${expr.name.segments[0]!.name}`) ??
      ctx.locals.get(expr.name.segments[0]!.name) ??
      null
    );
  }
  if (expr.kind === 'state_field') {
    const pk = pathKeyForExpr(expr);
    return (
      (pk !== null ? ctx.narrowedPaths.get(pk) : undefined) ??
      ctx.area.stateFields.get(expr.field.name)?.type ??
      null
    );
  }
  if (expr.kind === 'field') {
    const pk = pathKeyForExpr(expr);
    if (pk !== null && ctx.narrowedPaths.has(pk)) return ctx.narrowedPaths.get(pk)!;
    const base = synthTypeOfPathNoDiag(expr.target, ctx);
    if (base === null) return null;
    const ub = unwrapType(base);
    if (ub.kind === 'entity') return ub.fields.get(expr.field.name)?.type ?? null;
    if (ub.kind === 'record' || ub.kind === 'atom') return ub.fields.get(expr.field.name) ?? null;
  }
  return null;
}

function subtractSubsetMembers(
  cur: SemType,
  removed: Extract<SemType, { kind: 'subset' }>,
): SemType | null {
  const removedSet = new Set(removed.members);
  if (cur.kind === 'enum' && cur.area === removed.parentEnum.area && cur.name === removed.parentEnum.name) {
    const left = cur.members.filter((m) => !removedSet.has(m));
    if (left.length === 0) return null;
    return {
      kind: 'subset',
      area: cur.area,
      name: `(${left.join(', ')})`,
      parentEnum: { area: cur.area, name: cur.name },
      members: left,
      parentMembers: cur.members,
      isInline: true,
    };
  }
  if (
    cur.kind === 'subset' &&
    cur.parentEnum.area === removed.parentEnum.area &&
    cur.parentEnum.name === removed.parentEnum.name
  ) {
    const left = cur.members.filter((m) => !removedSet.has(m));
    if (left.length === 0) return null;
    return {
      kind: 'subset',
      area: cur.area,
      name: `(${left.join(', ')})`,
      parentEnum: cur.parentEnum,
      members: left,
      ...(cur.parentMembers !== undefined ? { parentMembers: cur.parentMembers } : {}),
      isInline: true,
    };
  }
  return null;
}

export function resolveNamedTypeRefForExpr(
  ctx: CheckContext,
  ref: { readonly area?: IdentNode; readonly name: IdentNode; readonly span: Span },
): SemType {
  return resolveTypeExpr(
    ctx.area,
    ctx.program,
    { kind: 'named', ref, typeArgs: [], optional: false, span: ref.span },
    ctx.diags,
  );
}

export function checkPattern(
  pat: Pattern,
  rawScrutineeType: SemType,
  ctx: CheckContext,
): Map<string, SemType> {
  const scrutineeType = unwrapType(rawScrutineeType);
  if (pat.kind === 'any_of') {
    if (pat.items.length === 0) return new Map();
    const firstMap = checkPattern(pat.items[0]!, rawScrutineeType, ctx);
    for (let i = 1; i < pat.items.length; i++) {
      const nextMap = checkPattern(pat.items[i]!, rawScrutineeType, ctx);
      if (nextMap.size !== firstMap.size) {
        diag(
          ctx,
          'E224',
          pat.items[i]!.span,
          'Disjunction pattern branches must bind the exact same variable names and types.',
        );
        continue;
      }
      for (const [k, ft] of firstMap) {
        const nt = nextMap.get(k);
        if (nt === undefined) {
          diag(
            ctx,
            'E224',
            pat.items[i]!.span,
            `Disjunction pattern branch omits variable "${k}".`,
          );
        } else if (lub(ft, nt) === null) {
          diag(
            ctx,
            'E224',
            pat.items[i]!.span,
            `Disjunction pattern binds "${k}" with incompatible types: ${formatSemType(ft)} vs ${formatSemType(nt)}.`,
          );
        } else {
          const joined = lub(ft, nt);
          if (joined !== null) firstMap.set(k, joined);
        }
      }
    }
    return firstMap;
  }

  const out = new Map<string, SemType>();
  switch (pat.kind) {
    case 'wildcard':
      return out;

    case 'paren':
      return checkPattern(pat.inner, rawScrutineeType, ctx);

    case 'in_subset': {
      const subT = resolveNamedTypeRefForExpr(ctx, pat.subset);
      if (subT.kind === 'error') return out;
      if (subT.kind !== 'subset') {
        diag(
          ctx,
          'E205',
          pat.subset.span,
          `"in ${pat.subset.name.name}" pattern requires a subset type, got ${formatSemType(subT)}.`,
        );
        return out;
      }
      if (scrutineeType.kind !== 'error' && !shareParentEnum(scrutineeType, subT)) {
        diag(
          ctx,
          'E205',
          pat.span,
          `Subset pattern "in ${subT.name}" cannot match ${formatSemType(rawScrutineeType)}.`,
        );
      }
      return out;
    }

    case 'bool': {
      if (scrutineeType.kind !== 'error' && scrutineeType.kind !== 'bool') {
        diag(
          ctx,
          'E205',
          pat.span,
          `Boolean pattern cannot match ${formatSemType(rawScrutineeType)}.`,
        );
      }
      return out;
    }

    case 'none': {
      if (scrutineeType.kind !== 'error' && scrutineeType.kind !== 'option') {
        diag(
          ctx,
          'E205',
          pat.span,
          `"none" pattern cannot match ${formatSemType(rawScrutineeType)}.`,
        );
      }
      return out;
    }

    case 'some': {
      if (scrutineeType.kind !== 'error' && scrutineeType.kind !== 'option') {
        diag(
          ctx,
          'E205',
          pat.span,
          `"some(...)" pattern cannot match ${formatSemType(rawScrutineeType)}.`,
        );
        return checkPattern(pat.inner, { kind: 'error' }, ctx);
      }
      return checkPattern(
        pat.inner,
        scrutineeType.kind === 'option' ? scrutineeType.elem : { kind: 'error' },
        ctx,
      );
    }

    case 'ok': {
      if (scrutineeType.kind !== 'error' && scrutineeType.kind !== 'result') {
        diag(
          ctx,
          'E205',
          pat.span,
          `"ok(...)" pattern cannot match ${formatSemType(rawScrutineeType)}.`,
        );
        return checkPattern(pat.inner, { kind: 'error' }, ctx);
      }
      return checkPattern(
        pat.inner,
        scrutineeType.kind === 'result' ? scrutineeType.ok : { kind: 'error' },
        ctx,
      );
    }

    case 'err': {
      if (scrutineeType.kind !== 'error' && scrutineeType.kind !== 'result') {
        diag(
          ctx,
          'E205',
          pat.span,
          `"err(...)" pattern cannot match ${formatSemType(rawScrutineeType)}.`,
        );
        return checkPattern(pat.inner, { kind: 'error' }, ctx);
      }
      return checkPattern(
        pat.inner,
        scrutineeType.kind === 'result' ? scrutineeType.err : { kind: 'error' },
        ctx,
      );
    }

    case 'binder': {
      let bindT = rawScrutineeType;
      if (pat.subset !== undefined) {
        const subT = resolveNamedTypeRefForExpr(ctx, pat.subset);
        if (subT.kind !== 'error') {
          if (subT.kind !== 'subset' && subT.kind !== 'enum') {
            diag(
              ctx,
              'E205',
              pat.subset.span,
              `"let ${pat.name.name} in ..." requires an enum subset, got ${formatSemType(subT)}.`,
            );
          } else if (scrutineeType.kind !== 'error' && !shareParentEnum(scrutineeType, subT)) {
            diag(
              ctx,
              'E205',
              pat.span,
              `Pattern subset ${formatSemType(subT)} does not match ${formatSemType(rawScrutineeType)}.`,
            );
          } else {
            bindT = subT;
          }
        }
      }
      checkBuiltinShadowing(ctx, pat.name, 'Pattern variable');
      out.set(pat.name.name, bindT);
      return out;
    }

    case 'set': {
      if (scrutineeType.kind !== 'error' && scrutineeType.kind !== 'set') {
        diag(
          ctx,
          'E205',
          pat.span,
          `Set pattern cannot match ${formatSemType(rawScrutineeType)}.`,
        );
        return out;
      }
      const elemT = scrutineeType.kind === 'set' ? scrutineeType.elem : { kind: 'error' as const };
      for (const item of pat.items) {
        const c = resolveConstructor(
          ctx.area,
          ctx.program,
          { segments: [item], span: item.span },
          elemT,
        );
        if (c.entry === undefined) {
          diag(
            ctx,
            c.code ?? (c.ambiguous ? 'E204' : 'E201'),
            item.span,
            c.error ?? `Unknown set pattern member "${item.name}".`,
          );
        } else if (elemT.kind !== 'error' && !isSubtype(ctorType(c.entry), elemT)) {
          diag(
            ctx,
            'E205',
            item.span,
            `Set pattern member "${item.name}" has type ${formatSemType(ctorType(c.entry))}, expected ${formatSemType(elemT)}.`,
          );
        }
      }
      return out;
    }

    case 'record': {
      const recRaw = resolveNamedTypeRefForExpr(ctx, pat.typeRef);
      if (recRaw.kind === 'error') return out;
      const recT = unwrapType(recRaw);
      if (recT.kind !== 'record' && recT.kind !== 'atom') {
        diag(
          ctx,
          'E205',
          pat.typeRef.span,
          `Record pattern expects a record or atom type, got ${formatSemType(recRaw)}.`,
        );
        return out;
      }
      if (scrutineeType.kind !== 'error' && !isSubtype(recRaw, rawScrutineeType)) {
        diag(
          ctx,
          'E205',
          pat.span,
          `Record pattern ${formatSemType(recRaw)} cannot match ${formatSemType(rawScrutineeType)}.`,
        );
      }
      const seenFields = new Set<string>();
      for (const f of pat.fields) {
        if (seenFields.has(f.name.name)) {
          diag(ctx, 'E221', f.name.span, `Duplicate field "${f.name.name}" in record pattern.`);
          continue;
        }
        seenFields.add(f.name.name);
        const fT = recT.fields.get(f.name.name);
        if (fT === undefined) {
          diag(
            ctx,
            'E221',
            f.name.span,
            `Unknown field "${f.name.name}" on ${formatSemType(recRaw)}.`,
          );
        } else {
          const subMap = checkPattern(f.pattern, fT, ctx);
          for (const [k, v] of subMap) {
            if (out.has(k)) {
              diag(ctx, 'E202', f.span, `Duplicate pattern variable binding "${k}".`);
            } else {
              out.set(k, v);
            }
          }
        }
      }
      return out;
    }

    case 'variant': {
      const ctor = resolveConstructor(ctx.area, ctx.program, pat.name, scrutineeType);
      if (ctor.entry === undefined) {
        diag(
          ctx,
          ctor.code ?? (ctor.ambiguous ? 'E204' : 'E201'),
          pat.name.span,
          ctor.error ?? `Unknown pattern constructor "${qnameText(pat.name)}".`,
        );
        return out;
      }
      const c = ctor.entry;
      if (c.kind === 'enum_member' || c.kind === 'lattice_rung') {
        if (pat.args.length > 0) {
          diag(
            ctx,
            'E205',
            pat.span,
            `Enum/lattice member "${c.name}" does not accept payload patterns.`,
          );
        }
        if (scrutineeType.kind !== 'error') {
          if (
            c.kind === 'enum_member' &&
            scrutineeType.kind === 'subset' &&
            scrutineeType.parentEnum.area === c.area &&
            scrutineeType.parentEnum.name === c.enumName
          ) {
            if (!scrutineeType.members.includes(c.name)) {
              diag(
                ctx,
                'E205',
                pat.span,
                `Enum member "${c.name}" is outside subset ${formatSemType(scrutineeType)}.`,
              );
            }
          } else if (!isSubtype(c.type, scrutineeType)) {
            diag(
              ctx,
              'E205',
              pat.span,
              `Pattern "${c.name}" (${formatSemType(c.type)}) cannot match ${formatSemType(rawScrutineeType)}.`,
            );
          }
        }
        return out;
      }

      if (scrutineeType.kind !== 'error' && !isSubtype(c.unionType, scrutineeType)) {
        diag(
          ctx,
          'E205',
          pat.span,
          `Variant "${c.name}" (${formatSemType(c.unionType)}) cannot match ${formatSemType(rawScrutineeType)}.`,
        );
      }
      if (pat.args.length !== c.argTypes.length) {
        diag(
          ctx,
          'E205',
          pat.span,
          `Variant "${c.name}" expects ${c.argTypes.length} argument pattern(s), got ${pat.args.length}.`,
        );
      }
      for (let i = 0; i < pat.args.length; i++) {
        const argT = c.argTypes[i] ?? { kind: 'error' };
        const subMap = checkPattern(pat.args[i]!, argT, ctx);
        for (const [k, v] of subMap) {
          if (out.has(k)) {
            diag(ctx, 'E202', pat.args[i]!.span, `Duplicate pattern variable binding "${k}".`);
          } else {
            out.set(k, v);
          }
        }
      }
      return out;
    }
  }
}

export function checkOutcome(
  outcome: Outcome,
  expected: SemType,
  ctx: CheckContext,
): void {
  if (outcome.kind === 'hole') {
    diag(
      ctx,
      'E305',
      outcome.span,
      outcome.question !== undefined
        ? `Open question: ${outcome.question.value}`
        : 'Open question hole "?" requires resolution before verification.',
    );
    return;
  }
  checkExpr(outcome.expr, expected, ctx);
}

function collectPatternBinders(pat: Pattern, out: Set<string>): void {
  if (pat.kind === 'any_of') {
    if (pat.items[0] !== undefined) collectPatternBinders(pat.items[0], out);
    return;
  }
  switch (pat.kind) {
    case 'paren':
    case 'some':
    case 'ok':
    case 'err':
      collectPatternBinders(pat.inner, out);
      return;
    case 'binder':
      out.add(pat.name.name);
      return;
    case 'record':
      for (const fp of pat.fields) collectPatternBinders(fp.pattern, out);
      return;
    case 'variant':
      for (const a of pat.args) collectPatternBinders(a, out);
      return;
    default:
      return;
  }
}

function findFreeOuterLocal(
  expr: Expr,
  outerLocals: ReadonlyMap<string, SemType>,
  shadowed: ReadonlySet<string>,
): { readonly name: string; readonly span: Span } | null {
  switch (expr.kind) {
    case 'ref':
      if (expr.name.segments.length === 1) {
        const name = expr.name.segments[0]!.name;
        if (!shadowed.has(name) && outerLocals.has(name)) {
          return { name, span: expr.span };
        }
      }
      return null;
    case 'paren':
    case 'labeled':
      return findFreeOuterLocal(expr.kind === 'paren' ? expr.inner : expr.expr, outerLocals, shadowed);
    case 'unary':
      return findFreeOuterLocal(expr.operand, outerLocals, shadowed);
    case 'binary':
      return (
        findFreeOuterLocal(expr.left, outerLocals, shadowed) ??
        findFreeOuterLocal(expr.right, outerLocals, shadowed)
      );
    case 'field':
      return findFreeOuterLocal(expr.target, outerLocals, shadowed);
    case 'with': {
      const t = findFreeOuterLocal(expr.target, outerLocals, shadowed);
      if (t !== null) return t;
      for (const f of expr.fields) {
        const fh = findFreeOuterLocal(f.value, outerLocals, shadowed);
        if (fh !== null) return fh;
      }
      return null;
    }
    case 'record_lit':
      for (const f of expr.fields) {
        const fh = findFreeOuterLocal(f.value, outerLocals, shadowed);
        if (fh !== null) return fh;
      }
      return null;
    case 'set_lit':
    case 'list_lit':
      for (const el of expr.elements) {
        const eh = findFreeOuterLocal(el, outerLocals, shadowed);
        if (eh !== null) return eh;
      }
      return null;
    case 'map_of':
      for (const e of expr.entries) {
        const kh = findFreeOuterLocal(e.key, outerLocals, shadowed);
        if (kh !== null) return kh;
        const vh = findFreeOuterLocal(e.value, outerLocals, shadowed);
        if (vh !== null) return vh;
      }
      return null;
    case 'list_comp': {
      const ih = findFreeOuterLocal(expr.iter, outerLocals, shadowed);
      if (ih !== null) return ih;
      const innerShadow = new Set(shadowed);
      innerShadow.add(expr.item.name);
      if (expr.where !== undefined) {
        const wh = findFreeOuterLocal(expr.where, outerLocals, innerShadow);
        if (wh !== null) return wh;
      }
      return findFreeOuterLocal(expr.expr, outerLocals, innerShadow);
    }
    case 'quantified': {
      const ih = findFreeOuterLocal(expr.iter, outerLocals, shadowed);
      if (ih !== null) return ih;
      const innerShadow = new Set(shadowed);
      innerShadow.add(expr.item.name);
      return findFreeOuterLocal(expr.body, outerLocals, innerShadow);
    }
    case 'if':
      return (
        findFreeOuterLocal(expr.cond, outerLocals, shadowed) ??
        findFreeOuterLocal(expr.thenExpr, outerLocals, shadowed) ??
        findFreeOuterLocal(expr.elseExpr, outerLocals, shadowed)
      );
    case 'let': {
      const vh = findFreeOuterLocal(expr.value, outerLocals, shadowed);
      if (vh !== null) return vh;
      const innerShadow = new Set(shadowed);
      innerShadow.add(expr.name.name);
      return findFreeOuterLocal(expr.body, outerLocals, innerShadow);
    }
    case 'match': {
      const sh = findFreeOuterLocal(expr.scrutinee, outerLocals, shadowed);
      if (sh !== null) return sh;
      for (const arm of expr.arms) {
        const innerShadow = new Set(shadowed);
        collectPatternBinders(arm.pattern, innerShadow);
        const ah = findFreeOuterLocal(arm.expr, outerLocals, innerShadow);
        if (ah !== null) return ah;
      }
      return null;
    }
    case 'builtin':
    case 'call':
      for (const a of expr.args) {
        const ah = findFreeOuterLocal(a, outerLocals, shadowed);
        if (ah !== null) return ah;
      }
      return null;
    default:
      return null;
  }
}
