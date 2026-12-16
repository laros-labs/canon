import type { Expr } from '../ast.ts';
import { resolveConstructor } from '../env.ts';
import { unwrapType, type SemType } from '../types.ts';
import {
  cloneContext,
  type CheckContext,
  type NarrowingMap,
} from './context.ts';
import { pathKeyForExpr, tryResolveSubsetOrEnumRef } from './helpers.ts';

function isNoneLiteralRef(e: Expr): boolean {
  return (e.kind === 'none') || (e.kind === 'ref' && e.name.segments.length === 1 && e.name.segments[0]!.name === 'none');
}

/** Extracts simple local variable names asserted `x != none` (or `none != x`) under conjunctions in `cond`. */
export function extractNonNoneVarNames(cond: Expr): readonly string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  const add = (n: string): void => {
    if (!seen.has(n)) {
      seen.add(n);
      names.push(n);
    }
  };
  const walk = (e: Expr): void => {
    if (e.kind === 'paren') { walk(e.inner); return; }
    if (e.kind === 'binary' && e.op === 'and') { walk(e.left); walk(e.right); return; }
    if (e.kind === 'binary' && e.op === '!=') {
      if (e.left.kind === 'ref' && e.left.name.segments.length === 1 && isNoneLiteralRef(e.right)) {
        add(e.left.name.segments[0]!.name);
      } else if (e.right.kind === 'ref' && e.right.name.segments.length === 1 && isNoneLiteralRef(e.left)) {
        add(e.right.name.segments[0]!.name);
      }
    }
  };
  walk(cond);
  return names;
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
