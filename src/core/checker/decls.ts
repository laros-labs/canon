import type { AssumeDecl, EntityDecl, InvariantDecl, RecordDecl, RuleDecl, StateDecl, TypeDecl } from '../ast.ts';
import { diag, makeBaseContext, checkExpr, checkOutcome, narrowCondition } from '../expr.ts';
import type { Diagnostic } from '../diagnostics.ts';
import type { AreaEnv, ProgramEnv } from '../env.ts';
import { refinementSamplingDiagnostic } from '../canon_core.rules.canon.ts';
import { isDirectLinearIntBoundsPredicate } from '../ir/canonical.ts';
import { irExprHasDependency } from '../ir/dependencies.ts';
import { createProgramMonoState, drainMonoRules, getOrLowerArea } from '../ir/lower.ts';
import { lowerExpr } from '../ir/lower-expr.ts';
import type { IrRule } from '../ir/types.ts';
import { withTypeParams } from '../resolver/generics.ts';
import { unwrapType } from '../types.ts';
import type { OnMatchExpr } from './shared.ts';

export function checkRecordWhere(
  decl: RecordDecl,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  onMatchExpr: OnMatchExpr,
): void {
  if (decl.where === undefined) return;
  const entry = area.types.get(decl.name.name);
  if (entry === undefined) return;
  const selfType = unwrapType(entry.semType);
  const startIdx = diags.length;
  const ctx = makeBaseContext(area, program, diags, 'refinement', { selfType, onMatchExpr });
  withTypeParams(area, entry.typeParams, () => {
    checkExpr(decl.where!, { kind: 'bool' }, ctx);
  });
  for (let i = startIdx; i < diags.length; i++) {
    const d = diags[i]!;
    if (d.code === 'E201') {
      diags[i] = { ...d, code: 'E314', message: `Record "${decl.name.name}" where clause: ${d.message}` };
    }
  }
}

export function checkTypeAliasWhere(
  decl: TypeDecl,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  onMatchExpr: OnMatchExpr,
): void {
  if (decl.def.kind !== 'alias' || decl.def.where === undefined) return;
  const entry = area.types.get(decl.name.name);
  if (entry === undefined) return;
  const selfType = unwrapType(entry.semType);
  const ctx = makeBaseContext(area, program, diags, 'refinement', { selfType, onMatchExpr });

  withTypeParams(area, entry.typeParams, () => {
    if (decl.def.kind === 'alias' && decl.def.where !== undefined) {
      checkExpr(decl.def.where, { kind: 'bool' }, ctx);
    }
  });

  const baseIsInt =
    selfType.kind === 'int' ||
    selfType.kind === 'timestamp' ||
    selfType.kind === 'duration' ||
    (selfType.kind === 'refined' && selfType.base === 'int');
  if (refinementSamplingDiagnostic(baseIsInt, isDirectLinearIntBoundsPredicate(decl.def.where)) === 'W309') {
    diag(
      ctx,
      'W309',
      decl.def.where.span,
      `Refinement predicate on "${decl.name.name}" falls back to filter sampling and may starve fast-check.`,
      'warning',
    );
  }
}

function checkClosedDefaultExpr(
  defaultValue: NonNullable<EntityDecl['fields'][number]['defaultValue']>,
  type: ReturnType<typeof unwrapType>,
  ctx: ReturnType<typeof makeBaseContext>,
  ownerIr: ReturnType<typeof getOrLowerArea>,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  label: string,
): void {
  const startIdx = diags.length;
  checkExpr(defaultValue, type, ctx);
  let hasError = false;
  for (let i = startIdx; i < diags.length; i++) {
    const d = diags[i]!;
    if (d.code === 'E212' && d.message.startsWith('State initializers ')) {
      diags[i] = { ...d, message: `${label} ${d.message.slice('State initializers '.length)}` };
    }
    if (d.severity === 'error') hasError = true;
  }
  if (hasError) return;
  const monoState = createProgramMonoState();
  const ir = lowerExpr(defaultValue, { area, program, vars: new Map(), monoState }, type);
  drainMonoRules(monoState, program);
  const extraRulesByArea = new Map<string, Map<string, IrRule>>();
  for (const [an, rs] of monoState.monoRulesByArea) {
    extraRulesByArea.set(an, new Map(rs.map(r => [r.name, r])));
  }
  const isCtxBuiltin = (n: string): boolean => ['instances', 'live', 'at', 'next', 'once', 'historically', 'unchanged'].includes(n);
  if (
    irExprHasDependency(
      ir,
      ownerIr,
      program,
      node =>
        node.kind === 'state_field' ||
        node.kind === 'unchanged_all' ||
        (node.kind === 'field' && (node.targetKind === 'entity' || node.targetKind === 'atom')) ||
        (node.kind === 'builtin' && isCtxBuiltin(node.name)) ||
        (node.kind === 'call' &&
          (node.target.kind === 'binds_fn' ||
            node.target.kind === 'query' ||
            (node.target.kind === 'builtin' && isCtxBuiltin(node.target.name)))),
      new Set(),
      extraRulesByArea,
    )
  ) {
    diag(ctx, 'E212', defaultValue.span, `${label} must be closed and cannot depend on runtime context.`);
  }
}

export function checkEntityDefaults(
  decl: EntityDecl,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  onMatchExpr: OnMatchExpr,
): void {
  const entity = area.types.get(decl.name.name)?.semType;
  if (entity?.kind !== 'entity') return;
  const ctx = makeBaseContext(area, program, diags, 'state_init', { onMatchExpr });
  const ownerIr = getOrLowerArea(area, program);
  for (const f of decl.fields) {
    if (f.defaultValue === undefined) continue;
    const type = entity.fields.get(f.name.name)?.type ?? { kind: 'error' };
    checkClosedDefaultExpr(f.defaultValue, type, ctx, ownerIr, area, program, diags, 'Entity defaults');
  }
}

export function checkUnionVariantDefaults(
  decl: TypeDecl,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  onMatchExpr: OnMatchExpr,
): void {
  if (decl.def.kind !== 'union') return;
  const entry = area.types.get(decl.name.name);
  if (entry === undefined || entry.semType.kind !== 'union') return;
  const ctx = makeBaseContext(area, program, diags, 'state_init', { onMatchExpr });
  const ownerIr = getOrLowerArea(area, program);
  withTypeParams(area, entry.typeParams, () => {
    for (const v of decl.def.kind === 'union' ? decl.def.variants : []) {
      if (v.namedFields === undefined) continue;
      const nFields = entry.semType.kind === 'union' ? entry.semType.namedVariants?.get(v.name.name) : undefined;
      if (nFields === undefined) continue;
      const fMap = new Map(nFields.map(nf => [nf.name, nf.type] as const));
      for (const nf of v.namedFields) {
        if (nf.defaultValue === undefined) continue;
        checkClosedDefaultExpr(
          nf.defaultValue,
          fMap.get(nf.name.name) ?? { kind: 'error' },
          ctx,
          ownerIr,
          area,
          program,
          diags,
          'Variant field defaults',
        );
      }
    }
  });
}

export function checkStateDecl(decl: StateDecl, area: AreaEnv, program: ProgramEnv, diags: Diagnostic[], onMatchExpr: OnMatchExpr): void {
  const ctx = makeBaseContext(area, program, diags, 'state_init', { onMatchExpr });
  for (const f of decl.fields) {
    const sf = area.stateFields.get(f.name.name);
    const expected = sf?.type ?? { kind: 'error' as const };
    checkExpr(f.init, expected, ctx);
  }
}

export function checkRuleDecl(decl: RuleDecl, area: AreaEnv, program: ProgramEnv, diags: Diagnostic[], onMatchExpr: OnMatchExpr): void {
  const entry = area.callables.get(decl.name.name);
  if (entry === undefined || entry.kind !== 'rule') return;
  const ctx = makeBaseContext(area, program, diags, entry.purity === 'state_reader' ? 'state_rule' : 'pure_rule', {
    enforceToListOrd: decl.isPub === true && decl.isGhost !== true,
    onMatchExpr,
  });
  for (const p of entry.params) {
    ctx.locals.set(p.name, p.type);
  }

  withTypeParams(area, entry.typeParams, () => {
    if (decl.body.kind === 'expr') {
      checkExpr(decl.body.expr, entry.returnType, ctx);
      return;
    }

    let curCtx = ctx;
    for (const sk of decl.body.skips) {
      checkExpr(sk.condition, { kind: 'bool' }, curCtx);
      curCtx = narrowCondition(sk.condition, curCtx).elseCtx;
    }
    for (const wh of decl.body.whens) {
      checkExpr(wh.condition, { kind: 'bool' }, curCtx);
      const { thenCtx, elseCtx } = narrowCondition(wh.condition, curCtx);
      checkOutcome(wh.outcome, entry.returnType, thenCtx);
      curCtx = elseCtx;
    }
    if (decl.body.otherwise !== undefined) {
      checkOutcome(decl.body.otherwise, entry.returnType, curCtx);
    }
  });
}

function checkBoolDecl(
  decl: AssumeDecl | InvariantDecl,
  mode: 'assume' | 'invariant',
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  onMatchExpr: OnMatchExpr,
): void {
  const ctx = makeBaseContext(area, program, diags, mode, { onMatchExpr });
  checkExpr(decl.expr, { kind: 'bool' }, ctx);
}

export function checkAssumeDecl(decl: AssumeDecl, area: AreaEnv, program: ProgramEnv, diags: Diagnostic[], onMatchExpr: OnMatchExpr): void {
  checkBoolDecl(decl, 'assume', area, program, diags, onMatchExpr);
}

export function checkInvariantDecl(
  decl: InvariantDecl,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  onMatchExpr: OnMatchExpr,
): void {
  checkBoolDecl(decl, 'invariant', area, program, diags, onMatchExpr);
}
