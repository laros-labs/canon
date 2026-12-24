import type { IrExpr, ResolvedAccessPath } from '../ir/types.ts';
import { visitIrExpr } from '../ir/visit.ts';
import type { SemType } from '../types.ts';
import { isOrdScalarType } from './decimal-check.ts';

type EntitySem = Extract<SemType, { kind: 'entity' }>;
type RangeOp = '>' | '>=' | '<' | '<=';

type SargableClause =
  | { readonly idx: number; readonly kind: 'eq'; readonly field: string; readonly expr: IrExpr }
  | { readonly idx: number; readonly kind: 'in'; readonly field: string; readonly expr: IrExpr }
  | { readonly idx: number; readonly kind: 'range'; readonly field: string; readonly op: RangeOp; readonly expr: IrExpr };

export function unwrapParensLabels(expr: IrExpr): IrExpr {
  let cur = expr;
  while (cur.kind === 'paren' || cur.kind === 'labeled') cur = cur.kind === 'paren' ? cur.inner : cur.expr;
  return cur;
}

function splitConjuncts(expr: IrExpr | undefined, out: IrExpr[] = []): IrExpr[] {
  if (expr === undefined) return out;
  const cur = unwrapParensLabels(expr);
  if (cur.kind === 'binary' && cur.op === 'and') {
    splitConjuncts(cur.left, out);
    splitConjuncts(cur.right, out);
    return out;
  }
  if (cur.kind === 'unary' && cur.op === 'not') {
    const inner = unwrapParensLabels(cur.operand);
    if (inner.kind === 'binary' && inner.op === 'or') {
      splitConjuncts({ kind: 'unary', op: 'not', operand: inner.left, type: { kind: 'bool' }, span: inner.left.span }, out);
      splitConjuncts({ kind: 'unary', op: 'not', operand: inner.right, type: { kind: 'bool' }, span: inner.right.span }, out);
      return out;
    }
  }
  out.push(cur);
  return out;
}

function exprRefsVar(expr: IrExpr, name: string): boolean {
  let hit = false;
  visitIrExpr(expr, node => {
    if (hit) return false;
    if (node.kind === 'local' && node.name === name) {
      hit = true;
      return false;
    }
  });
  return hit;
}

function asItemField(expr: IrExpr, item: string): string | null {
  const cur = unwrapParensLabels(expr);
  return cur.kind === 'field' && cur.target.kind === 'local' && cur.target.name === item ? cur.field : null;
}

function flipRangeOp(op: RangeOp): RangeOp {
  return op === '<' ? '>' : op === '<=' ? '>=' : op === '>' ? '<' : '<=';
}

function extractSargable(clause: IrExpr, idx: number, item: string, ent: EntitySem): SargableClause | null {
  const cur = unwrapParensLabels(clause);
  if (cur.kind !== 'binary') return null;
  if (cur.op === '==') {
    const lf = asItemField(cur.left, item);
    if (lf !== null && !exprRefsVar(cur.right, item)) return { idx, kind: 'eq', field: lf, expr: cur.right };
    const rf = asItemField(cur.right, item);
    if (rf !== null && !exprRefsVar(cur.left, item)) return { idx, kind: 'eq', field: rf, expr: cur.left };
    return null;
  }
  if (cur.op === 'in') {
    const lf = asItemField(cur.left, item);
    if (lf !== null && !exprRefsVar(cur.right, item)) return { idx, kind: 'in', field: lf, expr: cur.right };
    return null;
  }
  if (cur.op === '>' || cur.op === '>=' || cur.op === '<' || cur.op === '<=') {
    const lf = asItemField(cur.left, item);
    if (lf !== null && !exprRefsVar(cur.right, item)) {
      const ft = ent.fields.get(lf)?.type;
      return ft !== undefined && isOrdScalarType(ft) ? { idx, kind: 'range', field: lf, op: cur.op, expr: cur.right } : null;
    }
    const rf = asItemField(cur.right, item);
    if (rf !== null && !exprRefsVar(cur.left, item)) {
      const ft = ent.fields.get(rf)?.type;
      return ft !== undefined && isOrdScalarType(ft) ? { idx, kind: 'range', field: rf, op: flipRangeOp(cur.op), expr: cur.left } : null;
    }
  }
  return null;
}

function conjoinResidual(conjuncts: readonly IrExpr[], consumed: ReadonlySet<number>): IrExpr | undefined {
  const rem = conjuncts.filter((_, i) => !consumed.has(i));
  if (rem.length === 0) return undefined;
  let acc = rem[0]!;
  for (let i = 1; i < rem.length; i++) {
    const right = rem[i]!;
    acc = {
      kind: 'binary',
      op: 'and',
      left: acc,
      right,
      leftType: { kind: 'bool' },
      rightType: { kind: 'bool' },
      type: { kind: 'bool' },
      span: { start: acc.span.start, end: right.span.end },
    };
  }
  return acc;
}

/** Matches a predicate against an entity's key/unique/index declarations using deterministic tie-breaking. */
export function resolveAccessPathForPredicate(ent: EntitySem, item: string, predicate?: IrExpr): ResolvedAccessPath | null {
  const conjuncts = splitConjuncts(predicate);
  const sargables: SargableClause[] = [];
  for (let i = 0; i < conjuncts.length; i++) {
    const s = extractSargable(conjuncts[i]!, i, item, ent);
    if (s !== null) sargables.push(s);
  }
  if (sargables.length === 0) return null;

  type Cand = { rank: number; name: string; isUnique: boolean; fields: readonly string[]; order: number };
  const cands: Cand[] = [];
  let order = 0;
  if (ent.keyField !== undefined) cands.push({ rank: 3, name: ent.keyField, isUnique: true, fields: [ent.keyField], order: order++ });
  for (const idx of ent.indexes ?? []) {
    cands.push({
      rank: idx.kind === 'unique' ? 2 : 1,
      name: idx.name,
      isUnique: idx.kind === 'unique',
      fields: idx.fields,
      order: order++,
    });
  }

  let best: {
    cand: Cand;
    eqPrefix: { field: string; expr: IrExpr }[];
    inField?: { field: string; expr: IrExpr };
    rangeField?: { field: string; lower?: { op: '>' | '>='; expr: IrExpr }; upper?: { op: '<' | '<='; expr: IrExpr } };
    consumed: Set<number>;
  } | null = null;

  for (const cand of cands) {
    const eqPrefix: { field: string; expr: IrExpr }[] = [];
    let inField: { field: string; expr: IrExpr } | undefined;
    let rangeField: { field: string; lower?: { op: '>' | '>='; expr: IrExpr }; upper?: { op: '<' | '<='; expr: IrExpr } } | undefined;
    const consumed = new Set<number>();
    let usedIn = false;

    for (const f of cand.fields) {
      const eq = sargables.find(s => s.kind === 'eq' && s.field === f);
      if (eq !== undefined && eq.kind === 'eq') {
        eqPrefix.push({ field: f, expr: eq.expr });
        consumed.add(eq.idx);
        continue;
      }
      if (!usedIn) {
        const inn = sargables.find(s => s.kind === 'in' && s.field === f);
        if (inn !== undefined && inn.kind === 'in') {
          inField = { field: f, expr: inn.expr };
          usedIn = true;
          consumed.add(inn.idx);
        }
      }
      if (inField === undefined) {
        const lower = sargables.find(s => s.kind === 'range' && s.field === f && (s.op === '>' || s.op === '>='));
        const upper = sargables.find(s => s.kind === 'range' && s.field === f && (s.op === '<' || s.op === '<='));
        if (lower !== undefined || upper !== undefined) {
          rangeField = {
            field: f,
            ...(lower?.kind === 'range' ? { lower: { op: lower.op as '>' | '>=', expr: lower.expr } } : {}),
            ...(upper?.kind === 'range' ? { upper: { op: upper.op as '<' | '<=', expr: upper.expr } } : {}),
          };
          if (lower !== undefined) consumed.add(lower.idx);
          if (upper !== undefined) consumed.add(upper.idx);
        }
      }
      break;
    }

    if (consumed.size === 0) continue;
    if (
      best === null ||
      cand.rank > best.cand.rank ||
      (cand.rank === best.cand.rank && eqPrefix.length > best.eqPrefix.length) ||
      (cand.rank === best.cand.rank && eqPrefix.length === best.eqPrefix.length && cand.order < best.cand.order)
    ) {
      best = { cand, eqPrefix, inField, rangeField, consumed };
    }
  }

  if (best === null) return null;
  const residualFilter = conjoinResidual(conjuncts, best.consumed);
  if (best.cand.rank === 3 && best.eqPrefix.length === 1 && best.inField === undefined && best.rangeField === undefined) {
    return {
      kind: 'by_key',
      area: ent.area,
      entity: ent.name,
      keyExpr: best.eqPrefix[0]!.expr,
      ...(residualFilter !== undefined ? { residualFilter } : {}),
    };
  }
  if (best.cand.rank === 3 && best.inField !== undefined && best.eqPrefix.length === 0 && best.rangeField === undefined) {
    return {
      kind: 'by_keys',
      area: ent.area,
      entity: ent.name,
      keysExpr: best.inField.expr,
      ...(residualFilter !== undefined ? { residualFilter } : {}),
    };
  }
  return {
    kind: 'by_index',
    area: ent.area,
    entity: ent.name,
    indexName: best.cand.name,
    isUnique: best.cand.isUnique,
    eqPrefix: best.eqPrefix,
    ...(best.inField !== undefined ? { inField: best.inField } : {}),
    ...(best.rangeField !== undefined ? { rangeField: best.rangeField } : {}),
    ...(residualFilter !== undefined ? { residualFilter } : {}),
  };
}
