import { unwrapType, type SemType } from '../../../core/types.ts';
import { tupleLit } from './store-commands-expr.ts';
import { pySafeIdent, type StoreAreaMeta } from './store-types.ts';

/** Python runtime helpers for InMemoryStoreTx unique hashing and dangling FK validation. */
export const PY_INMEM_CONSTRAINT_HELPERS = `def _inmem_sem_key(val: Any) -> tuple[Any, ...]:
    if val is None:
        return (0,)
    if isinstance(val, bool):
        return (1, int(val))
    if isinstance(val, int):
        return (2, val)
    if isinstance(val, Decimal):
        return (3, val)
    if isinstance(val, str):
        return (6, val)
    if isinstance(val, (tuple, list)):
        return (13, tuple(_inmem_sem_key(x) for x in val))
    if isinstance(val, dict):
        return (15, tuple(sorted((_inmem_sem_key(k), _inmem_sem_key(v)) for k, v in val.items())))
    if hasattr(val, "kind") and hasattr(val, "args"):
        return (16, val.kind, tuple(_inmem_sem_key(a) for a in val.args))
    if hasattr(val, "start") and hasattr(val, "end") and hasattr(val, "__dataclass_fields__"):
        return (17, _inmem_sem_key(val.start), _inmem_sem_key(val.end))
    if hasattr(val, "__dataclass_fields__"):
        return (18, type(val).__name__, tuple((fn, _inmem_sem_key(getattr(val, fn))) for fn in sorted(val.__dataclass_fields__)))
    return (19, type(val).__name__, str(val))


def _assert_no_dangling_fk(val: Any, shape: Any, tables: dict[str, dict[Any, Any]], path: str) -> None:
    if val is None:
        return
    tag = shape[0]
    if tag == "E":
        ent_name = shape[1]
        if val not in tables.get(ent_name, {}):
            raise SpecDanglingReferenceError(f"Dangling {ent_name} reference {val!r} at {path}")
        return
    if tag == "O":
        _assert_no_dangling_fk(val, shape[1], tables, path)
        return
    if tag == "S":
        for item in val:
            _assert_no_dangling_fk(item, shape[1], tables, path)
        return
    if tag == "T":
        for idx, sub in shape[1]:
            _assert_no_dangling_fk(val[idx], sub, tables, path)
        return
    if tag == "M":
        k_sh, v_sh = shape[1], shape[2]
        for ek, ev in val:
            if k_sh is not None:
                _assert_no_dangling_fk(ek, k_sh, tables, path)
            if v_sh is not None:
                _assert_no_dangling_fk(ev, v_sh, tables, path)
        return
    if tag == "F":
        is_d = isinstance(val, dict)
        for py_fn, raw_fn, sub in shape[1]:
            fv = val.get(raw_fn) if is_d else getattr(val, py_fn, None)
            _assert_no_dangling_fk(fv, sub, tables, path)
        return
    if tag == "R":
        if isinstance(val, dict) and isinstance(val.get("ok"), bool) and "value" in val:
            sub = shape[1] if val["ok"] else shape[2]
            if sub is not None:
                _assert_no_dangling_fk(val["value"], sub, tables, path)
        return
    if tag == "U":
        pos_map, named_map = shape[1], shape[2]
        if isinstance(val, dict):
            vtag = val.get("tag", val.get("kind"))
            nf = named_map.get(vtag)
            if nf is not None:
                for fn, sub in nf:
                    _assert_no_dangling_fk(val.get(fn), sub, tables, path)
        elif hasattr(val, "kind") and hasattr(val, "args"):
            pf = pos_map.get(val.kind)
            if pf is not None:
                for idx, sub in pf:
                    _assert_no_dangling_fk(val.args[idx], sub, tables, path)
`;

function fkShapePy(t: SemType, localArea: string, seen: Set<SemType> = new Set()): string | null {
  const u = unwrapType(t);
  if (seen.has(u)) return null;
  if (u.kind === 'entity') {
    return u.area === localArea ? `("E", ${JSON.stringify(u.name)})` : null;
  }
  seen.add(u);
  try {
    if (u.kind === 'option') {
      const sub = fkShapePy(u.elem, localArea, seen);
      return sub === null ? null : `("O", ${sub})`;
    }
    if (u.kind === 'list' || u.kind === 'set') {
      const sub = fkShapePy(u.elem, localArea, seen);
      return sub === null ? null : `("S", ${sub})`;
    }
    if (u.kind === 'tuple') {
      const parts = u.elems
        .map((el, i) => [i, fkShapePy(el, localArea, seen)] as const)
        .filter((x): x is readonly [number, string] => x[1] !== null);
      return parts.length === 0 ? null : `("T", ${tupleLit(parts.map(([i, s]) => `(${i}, ${s})`))})`;
    }
    if (u.kind === 'map') {
      const ks = fkShapePy(u.key, localArea, seen);
      const vs = fkShapePy(u.value, localArea, seen);
      return ks === null && vs === null ? null : `("M", ${ks ?? 'None'}, ${vs ?? 'None'})`;
    }
    if (u.kind === 'record') {
      const fields = [...u.fields.entries()]
        .map(([fn, ft]) => [pySafeIdent(fn), fn, fkShapePy(ft, localArea, seen)] as const)
        .filter((x): x is readonly [string, string, string] => x[2] !== null);
      return fields.length === 0
        ? null
        : `("F", ${tupleLit(fields.map(([pfn, rfn, s]) => `(${JSON.stringify(pfn)}, ${JSON.stringify(rfn)}, ${s})`))})`;
    }
    if (u.kind === 'result') {
      const oks = fkShapePy(u.ok, localArea, seen);
      const errs = fkShapePy(u.err, localArea, seen);
      return oks === null && errs === null ? null : `("R", ${oks ?? 'None'}, ${errs ?? 'None'})`;
    }
    if (u.kind === 'union') {
      const posEntries: string[] = [];
      const namedEntries: string[] = [];
      for (const [vn, ats] of u.variants.entries()) {
        const named = u.namedVariants?.get(vn);
        if (named !== undefined) {
          const nps = named
            .map(nf => [nf.name, fkShapePy(nf.type, localArea, seen)] as const)
            .filter((x): x is readonly [string, string] => x[1] !== null);
          if (nps.length > 0) {
            namedEntries.push(`${JSON.stringify(vn)}: ${tupleLit(nps.map(([fn, s]) => `(${JSON.stringify(fn)}, ${s})`))}`);
          }
        } else {
          const pps = ats
            .map((at, i) => [i, fkShapePy(at, localArea, seen)] as const)
            .filter((x): x is readonly [number, string] => x[1] !== null);
          if (pps.length > 0) {
            posEntries.push(`${JSON.stringify(vn)}: ${tupleLit(pps.map(([i, s]) => `(${i}, ${s})`))}`);
          }
        }
      }
      return posEntries.length === 0 && namedEntries.length === 0
        ? null
        : `("U", {${posEntries.join(', ')}}, {${namedEntries.join(', ')}})`;
    }
    return null;
  } finally {
    seen.delete(u);
  }
}

/** Builds post-state `acyclic` + `max_hops` and post-`destroy` dangling FK checks for `apply_mutation_batch`. */
export function buildPostStateConstraintLinesPy(meta: StoreAreaMeta): readonly string[] {
  const localArea = meta.area.areaName;
  const out: string[] = [];

  // 1. Acyclic cycle & max_hops validation for every local entity declaring acyclic fields
  for (const ent of meta.localEntities) {
    if (ent.acyclics.length === 0) continue;
    const eLit = JSON.stringify(ent.name);
    for (const ac of ent.acyclics) {
      const fPy = pySafeIdent(ac.field);
      out.push(
        `        _ac_tbl = next_tables[${eLit}]`,
        `        for _start_k, _start_row in _ac_tbl.items():`,
        `            _visited = {_start_k}`,
        `            _cur = _start_row.${fPy}`,
        `            _hops = 0`,
        `            while _cur is not None:`,
        `                _hops += 1`,
        `                if _cur in _visited:`,
        `                    raise SpecAcyclicConstraintError(f"Cycle detected on acyclic field '${ent.name}.${ac.field}' starting at {_start_k!r}")`,
        `                if _hops > ${ac.maxHops}:`,
        `                    raise SpecAcyclicConstraintError(f"Acyclic chain on '${ent.name}.${ac.field}' starting at {_start_k!r} exceeds max_hops (${ac.maxHops})")`,
        `                if _cur not in _ac_tbl:`,
        `                    raise SpecDanglingReferenceError(f"Dangling acyclic reference {_cur!r} in '${ent.name}.${ac.field}' on {_start_k!r}")`,
        `                _visited.add(_cur)`,
        `                _cur = _ac_tbl[_cur].${fPy}`,
      );
    }
  }

  // 2. Post-destroy referential integrity checks across next_state and surviving entities
  if (meta.localEntities.length === 0) return out;
  const fkChecks: string[] = [];
  for (const sf of meta.nonGhostStateFields) {
    const sh = fkShapePy(sf.field.type, localArea);
    if (sh !== null) {
      fkChecks.push(
        `            _assert_no_dangling_fk(next_state.${sf.pyName}, ${sh}, next_tables, ${JSON.stringify(`state.${sf.name}`)})`,
      );
    }
  }
  for (const ent of meta.localEntities) {
    const eLit = JSON.stringify(ent.name);
    const fieldShapes = ent.nonGhostFields
      .map(f => [f, fkShapePy(f.field.type, localArea)] as const)
      .filter((x): x is readonly [(typeof ent.nonGhostFields)[number], string] => x[1] !== null);
    if (fieldShapes.length > 0) {
      fkChecks.push(`            for _row in next_tables[${eLit}].values():`);
      for (const [f, sh] of fieldShapes) {
        fkChecks.push(
          `                _assert_no_dangling_fk(_row.${f.pyName}, ${sh}, next_tables, ${JSON.stringify(`${ent.name}.${f.name}`)})`,
        );
      }
    }
  }
  if (fkChecks.length > 0) {
    const delCond = meta.localEntities.map(e => `len(batch.delete_${e.snakeName}) > 0`).join(' or ');
    out.push(`        if ${delCond}:`, ...fkChecks);
  }
  return out;
}
