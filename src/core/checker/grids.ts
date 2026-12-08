import type { GridDecl, Pattern } from '../ast.ts';
import type { Diagnostic } from '../diagnostics.ts';
import {
  resolveConstructor,
  resolveTypeExpr,
  type AreaEnv,
  type ProgramEnv,
} from '../env.ts';
import {
  checkExpr,
  checkOutcome,
  checkPattern,
  cloneContext,
  diag,
  makeBaseContext,
  narrowCondition,
  type CheckContext,
} from '../expr.ts';
import {
  formatSemType,
  GRID_SET_ELEM_MAX_CARDINALITY,
  GRID_SET_ELEM_MAX_CARDINALITY_V06,
  isFiniteType,
  lub,
  unwrapType,
  type SemType,
} from '../types.ts';
import type { OnMatchExpr } from './shared.ts';

function narrowGridPatternType(
  pat: Pattern,
  baseType: SemType,
  ctx: CheckContext,
): SemType | null {
  if (pat.kind === 'paren') {
    return narrowGridPatternType(pat.inner, baseType, ctx);
  }
  if (pat.kind === 'in_subset' || (pat.kind === 'binder' && pat.subset !== undefined)) {
    const ref = pat.kind === 'in_subset' ? pat.subset : pat.subset!;
    const resolved = resolveTypeExpr(
      ctx.area,
      ctx.program,
      { kind: 'named', ref, typeArgs: [], optional: false, span: ref.span },
      [],
    );
    return resolved.kind === 'subset' ? resolved : null;
  }
  if (pat.kind === 'variant') {
    const ub = unwrapType(baseType);
    const ctor = resolveConstructor(ctx.area, ctx.program, pat.name, ub);
    if (ctor.entry?.kind === 'enum_member') {
      const parentMembers =
        ub.kind === 'enum'
          ? ub.members
          : ub.kind === 'subset'
            ? ub.parentMembers
            : undefined;
      return {
        kind: 'subset',
        area: ctor.entry.area,
        name: `(${ctor.entry.name})`,
        parentEnum: { area: ctor.entry.area, name: ctor.entry.enumName },
        members: [ctor.entry.name],
        ...(parentMembers !== undefined ? { parentMembers } : {}),
        isInline: true,
      };
    }
    return null;
  }
  if (pat.kind === 'any_of' && pat.items.length > 0) {
    let acc: SemType | null = null;
    for (const item of pat.items) {
      const itemT = narrowGridPatternType(item, baseType, ctx);
      if (itemT === null) return null;
      acc = acc === null ? itemT : lub(acc, itemT);
      if (acc === null) return null;
    }
    return acc;
  }
  return null;
}

function intersectSubsetWithBase(
  base: SemType,
  narrowed: SemType,
): SemType {
  const ub = unwrapType(base);
  const un = unwrapType(narrowed);
  if (
    ub.kind === 'subset' &&
    un.kind === 'subset' &&
    ub.parentEnum.area === un.parentEnum.area &&
    ub.parentEnum.name === un.parentEnum.name
  ) {
    const allowed = new Set(ub.members);
    const inter = un.members.filter((m) => allowed.has(m));
    if (inter.length === un.members.length) return un;
    return {
      kind: 'subset',
      area: un.area,
      name: `(${inter.join(', ')})`,
      parentEnum: un.parentEnum,
      members: inter,
      ...(un.parentMembers !== undefined
        ? { parentMembers: un.parentMembers }
        : ub.parentMembers !== undefined
          ? { parentMembers: ub.parentMembers }
          : {}),
      isInline: true,
    };
  }
  if (
    ub.kind === 'subset' &&
    un.kind === 'enum' &&
    ub.parentEnum.area === un.area &&
    ub.parentEnum.name === un.name
  ) {
    return ub;
  }
  return narrowed;
}

export function checkGridDecl(
  decl: GridDecl,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  onMatchExpr: OnMatchExpr,
): void {
  const entry = area.callables.get(decl.name.name);
  if (entry === undefined || entry.kind !== 'grid') return;
  const ctx = makeBaseContext(area, program, diags, 'grid', { onMatchExpr });
  const maxSetElem =
    area.spec.version.minor >= 6 ? GRID_SET_ELEM_MAX_CARDINALITY_V06 : GRID_SET_ELEM_MAX_CARDINALITY;
  for (const p of entry.params) {
    if (p.type.kind !== 'error' && !isFiniteType(p.type, maxSetElem)) {
      diag(
        ctx,
        'E301',
        p.span,
        `Grid parameter "${p.name}" has non-finite or oversized type ${formatSemType(p.type)}.`,
      );
    }
    ctx.locals.set(p.name, p.type);
  }

  let curCtx = ctx;
  for (const sk of decl.skips) {
    checkExpr(sk.condition, { kind: 'bool' }, curCtx);
    curCtx = narrowCondition(sk.condition, curCtx).elseCtx;
  }
  for (const row of decl.rows) {
    const rowCtx = cloneContext(curCtx);
    for (let i = 0; i < row.patterns.length; i++) {
      const p = entry.params[i];
      const pType = p?.type ?? { kind: 'error' as const };
      const pat = row.patterns[i]!;
      checkPattern(pat, pType, curCtx);
      if (p !== undefined) {
        const curParamT = curCtx.narrowedPaths.get(`v:${p.name}`) ?? pType;
        const patNarrowed = narrowGridPatternType(pat, curParamT, curCtx);
        if (patNarrowed !== null) {
          const finalType = intersectSubsetWithBase(curParamT, patNarrowed);
          rowCtx.locals.set(p.name, finalType);
          rowCtx.narrowedPaths.set(`v:${p.name}`, finalType);
        }
      }
    }
    checkOutcome(row.outcome, entry.returnType, rowCtx);
  }
}
