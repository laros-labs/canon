import { unwrapType, type SemType } from '../../../core/types.ts';
import { pySafeIdent } from './store-types.ts';

/** Python runtime helpers for recursive Key <-> EntityHandle mapping in AdapterHooks. */
export const PY_ADAPTER_HOOKS_MAP_HELPERS = `def _map_record(val: Any, field_fns: dict[str, tuple[str, Callable[[Any], Any]]]) -> Any:
    if isinstance(val, dict):
        out = dict(val)
        for raw_fn, (py_fn, fn) in field_fns.items():
            if raw_fn in out:
                out[raw_fn] = fn(out[raw_fn])
            elif py_fn in out:
                out[py_fn] = fn(out[py_fn])
        return out
    if is_dataclass(val) and not isinstance(val, type):
        patch = {py_fn: fn(getattr(val, py_fn)) for _, (py_fn, fn) in field_fns.items()}
        return _dc_replace(val, **patch)
    return val


def _map_result(val: Any, ok_fn: Callable[[Any], Any] | None, err_fn: Callable[[Any], Any] | None) -> Any:
    if isinstance(val, dict) and isinstance(val.get("ok"), bool) and "value" in val:
        fn = ok_fn if val["ok"] else err_fn
        return {"ok": val["ok"], "value": fn(val["value"]) if fn is not None else val["value"]}
    return val


def _map_union(
    val: Any,
    pos_fns: dict[str, dict[int, Callable[[Any], Any]]],
    named_fns: dict[str, dict[str, Callable[[Any], Any]]],
) -> Any:
    if isinstance(val, dict):
        tag = val.get("tag", val.get("kind"))
        nf = named_fns.get(tag)
        if nf is None:
            return val
        return {k: (nf[k](v) if k in nf else v) for k, v in val.items()}
    if hasattr(val, "kind") and hasattr(val, "args"):
        pf = pos_fns.get(val.kind)
        if pf is None:
            return val
        new_args = tuple(pf[i](a) if i in pf else a for i, a in enumerate(val.args))
        return _dc_replace(val, args=new_args) if is_dataclass(val) else type(val)(kind=val.kind, args=new_args)
    return val
`;

/** Emits a Python expression mapping local entity keys/handles recursively through `handleMapVar`. */
export function emitValueMapperExpr(
  valExpr: string,
  t: SemType,
  localAreaName: string,
  handleMapVar: string,
  seen: Set<SemType> = new Set(),
): string {
  const u = unwrapType(t);
  if (seen.has(u)) return valExpr;
  if (u.kind === 'entity') {
    if (u.area !== localAreaName) return valExpr;
    return `${handleMapVar}[${JSON.stringify(u.name)}][${valExpr}]`;
  }
  seen.add(u);
  try {
    if (u.kind === 'option') {
      const inner = emitValueMapperExpr('_x', u.elem, localAreaName, handleMapVar, seen);
      if (inner === '_x') return valExpr;
      return `(lambda _x: None if _x is None else ${inner})(${valExpr})`;
    }
    if (u.kind === 'list' || u.kind === 'set') {
      const inner = emitValueMapperExpr('_x', u.elem, localAreaName, handleMapVar, seen);
      if (inner === '_x') return valExpr;
      return `tuple((lambda _x: ${inner})(_x) for _x in (${valExpr}))`;
    }
    if (u.kind === 'tuple') {
      const mapped = u.elems.map((el, i) => emitValueMapperExpr(`_t[${i}]`, el, localAreaName, handleMapVar, seen));
      if (mapped.every((m, i) => m === `_t[${i}]`)) return valExpr;
      const body = mapped.length === 1 ? `(${mapped[0]!},)` : `(${mapped.join(', ')})`;
      return `(lambda _t: ${body})(${valExpr})`;
    }
    if (u.kind === 'map') {
      const km = emitValueMapperExpr('_k', u.key, localAreaName, handleMapVar, seen);
      const vm = emitValueMapperExpr('_v', u.value, localAreaName, handleMapVar, seen);
      if (km === '_k' && vm === '_v') return valExpr;
      return `(lambda _m: tuple((${km}, ${vm}) for _k, _v in (_m.items() if isinstance(_m, dict) else _m)))(${valExpr})`;
    }
    if (u.kind === 'record') {
      const entries: string[] = [];
      for (const [fn, ft] of u.fields.entries()) {
        const inner = emitValueMapperExpr('_x', ft, localAreaName, handleMapVar, seen);
        if (inner !== '_x') {
          entries.push(`${JSON.stringify(fn)}: (${JSON.stringify(pySafeIdent(fn))}, lambda _x: ${inner})`);
        }
      }
      if (entries.length === 0) return valExpr;
      return `_map_record(${valExpr}, {${entries.join(', ')}})`;
    }
    if (u.kind === 'result') {
      const okm = emitValueMapperExpr('_x', u.ok, localAreaName, handleMapVar, seen);
      const errm = emitValueMapperExpr('_x', u.err, localAreaName, handleMapVar, seen);
      if (okm === '_x' && errm === '_x') return valExpr;
      const okFn = okm === '_x' ? 'None' : `lambda _x: ${okm}`;
      const errFn = errm === '_x' ? 'None' : `lambda _x: ${errm}`;
      return `_map_result(${valExpr}, ${okFn}, ${errFn})`;
    }
    if (u.kind === 'union') {
      const posEntries: string[] = [];
      const namedEntries: string[] = [];
      for (const [vn, ats] of u.variants.entries()) {
        const named = u.namedVariants?.get(vn);
        if (named !== undefined) {
          const nfEntries: string[] = [];
          for (const nf of named) {
            const inner = emitValueMapperExpr('_x', nf.type, localAreaName, handleMapVar, seen);
            if (inner !== '_x') nfEntries.push(`${JSON.stringify(nf.name)}: lambda _x: ${inner}`);
          }
          if (nfEntries.length > 0) namedEntries.push(`${JSON.stringify(vn)}: {${nfEntries.join(', ')}}`);
        } else {
          const pfEntries: string[] = [];
          for (let i = 0; i < ats.length; i++) {
            const inner = emitValueMapperExpr('_x', ats[i]!, localAreaName, handleMapVar, seen);
            if (inner !== '_x') pfEntries.push(`${i}: lambda _x: ${inner}`);
          }
          if (pfEntries.length > 0) posEntries.push(`${JSON.stringify(vn)}: {${pfEntries.join(', ')}}`);
        }
      }
      if (posEntries.length === 0 && namedEntries.length === 0) return valExpr;
      return `_map_union(${valExpr}, {${posEntries.join(', ')}}, {${namedEntries.join(', ')}})`;
    }
    return valExpr;
  } finally {
    seen.delete(u);
  }
}
