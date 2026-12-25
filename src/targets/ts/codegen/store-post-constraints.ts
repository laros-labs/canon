/**
 * Post-state `acyclic` + `max_hops` and referential integrity (dangling FK)
 * emitters for `ts-store` InMemoryStore, plus shared index-filter emission for
 * `InMemoryStore` and `SimultaneousBatchBuilder` post-state `next(...)` views.
 */

import type { EnumOrderDescriptor } from '../../../core/ir/plan-types.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { enumOrderCmpFnExpr, lookupEnumOrder } from '../shared/emit-value.ts';
import { sanitizeIdent } from './names.ts';
import { storeEntityRowType, type StoreAreaPlan, type StoreEntityPlan } from './store-types.ts';

/** Emits index-query filtering + canonical key sorting over `rowsExpr` for `InMemoryStore` and `SimultaneousBatchBuilder`. */
export function emitStoreIndexFilterLines(
  lines: string[],
  e: StoreEntityPlan,
  fields: readonly string[],
  enumOrders: ReadonlyMap<string, EnumOrderDescriptor>,
  rowsExpr: string,
  pad: string,
): void {
  lines.push(`${pad}const out: ${storeEntityRowType(e)}[] = [];`);
  lines.push(`${pad}const p = Number(query.prefix);`);
  lines.push(`${pad}for (const row of ${rowsExpr}) {`);
  lines.push(`${pad}  let ok = true;`);
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i]!;
    const prop = JSON.stringify(f);
    const fSem = e.sem.fields.get(f)?.type;
    const rangeCmpArg =
      fSem !== undefined && lookupEnumOrder(fSem, enumOrders) !== undefined ? `, ${enumOrderCmpFnExpr(fSem, enumOrders)}` : '';
    lines.push(`${pad}  if (ok && p > ${i + 1}) {`);
    lines.push(`${pad}    const qv = (${prop} in query ? (query as { readonly ${f}?: unknown }).${f} : undefined);`);
    lines.push(`${pad}    if (!storeValuesEqual(row.${f}, qv)) ok = false;`);
    lines.push(`${pad}  }`);
    lines.push(`${pad}  if (ok && p === ${i + 1}) {`);
    lines.push(`${pad}    const rv = row.${f};`);
    lines.push(`${pad}    if ("in" in query && query.in !== undefined) {`);
    lines.push(`${pad}      if (!query.in.some(a => storeValuesEqual(rv, a))) ok = false;`);
    lines.push(`${pad}    } else if ("range" in query && query.range !== undefined) {`);
    lines.push(`${pad}      if (!matchesRangeBound(rv, query.range as RangeBound<unknown>${rangeCmpArg})) ok = false;`);
    lines.push(`${pad}    } else if (${prop} in query) {`);
    lines.push(`${pad}      const qv = (query as { readonly ${f}?: unknown }).${f};`);
    lines.push(`${pad}      if (!storeValuesEqual(rv, qv)) ok = false;`);
    lines.push(`${pad}    }`);
    lines.push(`${pad}  }`);
  }
  lines.push(`${pad}  if (ok) out.push(row);`);
  lines.push(`${pad}}`);
  lines.push(`${pad}out.sort((a, b) => compareStoreValues(a.${e.keyField}, b.${e.keyField}));`);
  lines.push(`${pad}return out;`);
}

export function hasLocalEntityRef(t: SemType, localArea: string, seen = new Set<SemType>()): boolean {
  const u = unwrapType(t);
  if (seen.has(u)) return false;
  seen.add(u);
  switch (u.kind) {
    case 'entity':
      return u.area === localArea;
    case 'option':
    case 'list':
    case 'set':
    case 'interval':
      return hasLocalEntityRef(u.elem, localArea, seen);
    case 'result':
      return hasLocalEntityRef(u.ok, localArea, seen) || hasLocalEntityRef(u.err, localArea, seen);
    case 'map':
      return hasLocalEntityRef(u.key, localArea, seen) || hasLocalEntityRef(u.value, localArea, seen);
    case 'tuple':
      return u.elems.some(el => hasLocalEntityRef(el, localArea, seen));
    case 'record':
      return [...u.fields.values()].some(ft => hasLocalEntityRef(ft, localArea, seen));
    case 'union':
      for (const [vn, argTs] of u.variants) {
        const list = u.namedVariants?.get(vn)?.map(f => f.type) ?? argTs;
        if (list.some(ft => hasLocalEntityRef(ft, localArea, seen))) return true;
      }
      return false;
    default:
      return false;
  }
}

function emitFkCheckStmt(valExpr: string, t: SemType, path: string, localArea: string, tmp: { n: number }): string | null {
  const u = unwrapType(t);
  if (!hasLocalEntityRef(u, localArea)) return null;
  const fresh = (pfx: string): string => `${pfx}${++tmp.n}`;
  switch (u.kind) {
    case 'entity':
      if (u.area !== localArea) return null;
      return `if (!next_${u.name}.has(storeKeyTag(${valExpr}))) throw new SpecForeignKeyConstraintError(\`Dangling foreign key reference to ${u.name} at ${path}: \${storeKeyTag(${valExpr})}\`);`;
    case 'option': {
      const v = fresh('_fko');
      if (needsBoxedOption(u.elem)) {
        const inner = emitFkCheckStmt(`${v}.value`, u.elem, `${path}?`, localArea, tmp);
        return inner !== null ? `{ const ${v} = ${valExpr}; if (${v}.tag === "some") { ${inner} } }` : null;
      }
      const inner = emitFkCheckStmt(v, u.elem, `${path}?`, localArea, tmp);
      return inner !== null ? `{ const ${v} = ${valExpr}; if (${v} !== null) { ${inner} } }` : null;
    }
    case 'result': {
      const v = fresh('_fkr');
      const okStmt = emitFkCheckStmt(`${v}.value`, u.ok, `${path}.ok`, localArea, tmp);
      const errStmt = emitFkCheckStmt(`${v}.value`, u.err, `${path}.err`, localArea, tmp);
      if (okStmt === null && errStmt === null) return null;
      return `{ const ${v} = ${valExpr}; if (${v}.ok) { ${okStmt ?? ''} } else { ${errStmt ?? ''} } }`;
    }
    case 'list':
    case 'set': {
      const el = fresh('_fke');
      const sub = emitFkCheckStmt(el, u.elem, `${path}[]`, localArea, tmp);
      return sub !== null ? `for (const ${el} of ${valExpr}) { ${sub} }` : null;
    }
    case 'map': {
      const mk = fresh('_fkk');
      const mv = fresh('_fkv');
      const kStmt = emitFkCheckStmt(mk, u.key, `${path}.key`, localArea, tmp);
      const vStmt = emitFkCheckStmt(mv, u.value, `${path}.val`, localArea, tmp);
      if (kStmt === null && vStmt === null) return null;
      return `for (const [${mk}, ${mv}] of ${valExpr}) { ${kStmt ?? ''} ${vStmt ?? ''} }`;
    }
    case 'tuple': {
      const stmts: string[] = [];
      for (let i = 0; i < u.elems.length; i++) {
        const s = emitFkCheckStmt(`(${valExpr})[${i}]`, u.elems[i]!, `${path}[${i}]`, localArea, tmp);
        if (s !== null) stmts.push(s);
      }
      return stmts.length > 0 ? stmts.join(' ') : null;
    }
    case 'record': {
      const stmts: string[] = [];
      for (const [fn, ft] of u.fields) {
        const s = emitFkCheckStmt(`(${valExpr}).${sanitizeIdent(fn)}`, ft, `${path}.${fn}`, localArea, tmp);
        if (s !== null) stmts.push(s);
      }
      return stmts.length > 0 ? stmts.join(' ') : null;
    }
    case 'union': {
      const v = fresh('_fku');
      const cases: string[] = [];
      for (const [vn, argTs] of u.variants) {
        const nf = u.namedVariants?.get(vn);
        const branchStmts: string[] = [];
        if (nf !== undefined) {
          for (const f of nf) {
            const s = emitFkCheckStmt(`${v}.${sanitizeIdent(f.name)}`, f.type, `${path}.${vn}.${f.name}`, localArea, tmp);
            if (s !== null) branchStmts.push(s);
          }
        } else {
          for (let i = 0; i < argTs.length; i++) {
            const s = emitFkCheckStmt(`${v}.args[${i}]`, argTs[i]!, `${path}.${vn}[${i}]`, localArea, tmp);
            if (s !== null) branchStmts.push(s);
          }
        }
        if (branchStmts.length > 0) cases.push(`case ${JSON.stringify(vn)}: { ${branchStmts.join(' ')} break; }`);
      }
      return cases.length > 0 ? `{ const ${v} = ${valExpr}; switch (${v}.kind) { ${cases.join(' ')} } }` : null;
    }
    default:
      return null;
  }
}

/** Emits post-state `acyclic` + `max_hops` and referential integrity checks inside `InMemoryStore.applyMutationBatch`. */
export function emitInMemoryPostConstraints(lines: string[], plan: StoreAreaPlan): void {
  const localArea = plan.area.areaName;
  const tmp = { n: 0 };

  for (const e of plan.entities) {
    for (const ac of e.acyclics) {
      lines.push(`          for (const [_startTag, _startRow] of next_${e.name}) {`);
      lines.push(`            const _vis = new Set<string>([_startTag]);`);
      lines.push(`            let _cur = _startRow.${ac.field};`);
      lines.push(`            let _hops = 0;`);
      lines.push(`            while (_cur !== null) {`);
      lines.push(`              const _nxtTag = storeKeyTag(_cur);`);
      lines.push(`              _hops += 1;`);
      lines.push(
        `              if (_vis.has(_nxtTag)) throw new SpecAcyclicConstraintError(\`Cycle detected on acyclic field "${e.name}.${ac.field}" starting at \${_startTag}\`);`,
      );
      lines.push(
        `              if (_hops > ${ac.maxHops}) throw new SpecAcyclicConstraintError(\`Acyclic chain on "${e.name}.${ac.field}" starting at \${_startTag} exceeds max_hops (${ac.maxHops})\`);`,
      );
      lines.push(`              _vis.add(_nxtTag);`);
      lines.push(`              _cur = next_${e.name}.get(_nxtTag)?.${ac.field} ?? null;`);
      lines.push(`            }`);
      lines.push(`          }`);
    }
  }

  for (const sf of plan.physicalStateFields) {
    const stmt = emitFkCheckStmt(`nextState.${sf.name}`, sf.type, `state.${sf.name}`, localArea, tmp);
    if (stmt !== null) lines.push(`          ${stmt}`);
  }

  for (const e of plan.entities) {
    const fieldStmts: string[] = [];
    for (const f of e.physicalFields) {
      const stmt = emitFkCheckStmt(`_row.${f.name}`, f.sem.type, `${e.name}.${f.name}`, localArea, tmp);
      if (stmt !== null) fieldStmts.push(stmt);
    }
    if (fieldStmts.length > 0) {
      lines.push(`          for (const _row of next_${e.name}.values()) {`);
      for (const s of fieldStmts) lines.push(`            ${s}`);
      lines.push(`          }`);
    }
  }
}
