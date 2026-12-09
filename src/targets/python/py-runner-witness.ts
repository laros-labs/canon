/**
 * Embedded Python 3.12+ helpers for witness initialState/imported overlay
 * and combined binds-fn + binds-schema repro verification.
 */
export const PY_RUNNER_WITNESS_SCRIPT: string = `def _revive_row_fields(om, kind: str, row_dict: dict, type_map: dict):
    tmeta = type_map.get(kind) or {}
    ftypes = tmeta.get("fields") or {}
    vals = {fn: _from_wire(fv, ftypes.get(fn), {}, om) for fn, fv in (row_dict or {}).items()}
    cls_name = f"{tmeta.get('pyName') or kind}_Fields"
    cls = getattr(om, cls_name, None) or getattr(om, f"{kind}_Fields", None)
    if isinstance(cls, type) and dataclasses.is_dataclass(cls):
        return cls(**vals)
    return om.canon_record_make(vals) if hasattr(om, "canon_record_make") else vals

def _overlay_pools(base_pools: dict, raw_overlay: dict | None, type_map: dict, om) -> dict:
    out = {k: dict(v) for k, v in (base_pools or {}).items()}
    if not isinstance(raw_overlay, dict):
        return out
    for kind, rows in raw_overlay.items():
        if not isinstance(rows, dict):
            continue
        out[kind] = {h: _revive_row_fields(om, kind, r, type_map) for h, r in rows.items()}
    return out

def _bump_next_ids(base_next: dict, entities: dict, explicit_next: dict | None) -> dict:
    out = {**(base_next or {}), **(explicit_next or {})}
    for kind, pool in (entities or {}).items():
        min_next = int(out.get(kind, 1))
        for handle in pool.keys():
            if "#" in str(handle):
                suf = str(handle).rsplit("#", 1)[1]
                if suf.isdigit() and int(suf) >= min_next:
                    min_next = int(suf) + 1
        out[kind] = min_next
    return out

def _replace_field(obj, key: str, val):
    if dataclasses.is_dataclass(obj) and not isinstance(obj, type):
        return dataclasses.replace(obj, **{key: val})
    if isinstance(obj, dict):
        return {**obj, key: val}
    return obj

def _overlay_area_state(om, st_obj, raw_dep: dict, meta_by_area: dict, area_name: str):
    meta = meta_by_area.get(area_name) or {}
    kw = {}
    if isinstance(raw_dep.get("atoms"), dict):
        kw["atoms"] = {**dict(_get(st_obj, "atoms", default={})), **{k: tuple(v) for k, v in raw_dep["atoms"].items()}}
    if isinstance(raw_dep.get("atomFields"), dict):
        kw["atom_fields"] = _overlay_pools(_get(st_obj, "atom_fields", default={}), raw_dep["atomFields"], meta.get("atomTypes") or {}, om)
    cur_entities = _get(st_obj, "entities", default={})
    next_entities = _overlay_pools(cur_entities, raw_dep.get("entities"), meta.get("entityTypes") or {}, om) if isinstance(raw_dep.get("entities"), dict) else cur_entities
    if "entities" in raw_dep:
        kw["entities"] = next_entities
    if isinstance(raw_dep.get("entities"), dict) or isinstance(raw_dep.get("nextEntityIds"), dict):
        kw["next_id"] = _bump_next_ids(_get(st_obj, "next_id", default={}), next_entities, raw_dep.get("nextEntityIds"))
    if isinstance(raw_dep.get("state"), dict):
        st_types = meta.get("stateTypes") or {}
        merged_st = dict(_get(st_obj, "state", default={}))
        for k, v in raw_dep["state"].items():
            merged_st[k] = _from_wire(v, st_types.get(k), {}, om)
        kw["state"] = merged_st
    if isinstance(raw_dep.get("imported"), dict) and _get(st_obj, "imported") is not None:
        imp_obj = _get(st_obj, "imported")
        for dep_name, sub_raw in raw_dep["imported"].items():
            cur_dep = _get(imp_obj, dep_name)
            if cur_dep is not None and isinstance(sub_raw, dict):
                imp_obj = _replace_field(imp_obj, dep_name, _overlay_area_state(om, cur_dep, sub_raw, meta_by_area, dep_name))
        kw["imported"] = imp_obj
    return dataclasses.replace(st_obj, **kw) if dataclasses.is_dataclass(st_obj) and kw else st_obj

def _apply_witness_initial_state(om, s0, tr: dict, payload: dict):
    init = tr.get("initialState") or {}
    overlay = {
        **({"atoms": init["atoms"]} if isinstance(init.get("atoms"), dict) else {}),
        **({"atomFields": tr["atomFields"]} if isinstance(tr.get("atomFields"), dict) else {}),
        **({"entities": init["entities"]} if isinstance(init.get("entities"), dict) else {}),
        **({"state": init["state"]} if isinstance(init.get("state"), dict) else {}),
        **({"nextEntityIds": init["nextEntityIds"]} if isinstance(init.get("nextEntityIds"), dict) else {}),
        **({"imported": tr["imported"]} if isinstance(tr.get("imported"), dict) else {}),
    }
    return _overlay_area_state(om, s0, overlay, payload.get("stateMeta") or {}, payload["areaName"]) if overlay else s0

def _validate_single_schema_wire(sym, wire, sc: dict, fallback_sf: str, area: str):
    if hasattr(sym, "model_validate"): sym.model_validate(wire)
    elif isinstance(sym, type) and issubclass(sym, enum.Enum):
        if wire not in {e.value for e in sym} and not (isinstance(wire, str) and wire in sym.__members__): raise ValueError(f"{wire!r} not in Enum")
    elif dataclasses.is_dataclass(sym) and isinstance(sym, type): sym(**wire) if isinstance(wire, dict) else sym(wire)
    elif callable(sym):
        if sym(wire) is False: raise ValueError("Callable validator returned False.")
    else: raise _RunnerDiagError("E501", f"Schema '{sc['exportName']}' is not a BaseModel, Enum, dataclass, or callable.")

def _check_collected_example_schemas(om, collected: list, schemas: list, base_codec: dict, ws: str, sf: str, area: str):
    loaded = {}
    for val, sem_t in collected:
        tu = _unwrap_type(sem_t) if isinstance(sem_t, dict) else None
        tname = tu.get("name") if isinstance(tu, dict) else None
        tarea = tu.get("area") if isinstance(tu, dict) else None
        if not isinstance(tname, str): continue
        for sc in schemas:
            if sc["targetName"] != tname: continue
            if isinstance(tarea, str) and isinstance(sc.get("targetArea"), str) and tarea != sc["targetArea"]: continue
            skey = (sc.get("specFile") or sf, sc["modulePath"], sc["exportName"])
            if skey not in loaded:
                loaded[skey] = _load_python_symbol(ws, skey[0], skey[1], skey[2])
            eff = {**base_codec, **(sc.get("codec") or {})}
            wire = _to_wire(val, sem_t, eff)
            try: _validate_single_schema_wire(loaded[skey], wire, sc, sf, area)
            except _RunnerDiagError: raise
            except Exception as exc: raise _RunnerDiagError("E502", f"binds schema '{tname}' failed '{sc['exportName']}': {exc} (sample={wire!r})")

def _run_binds_repro_suite(om, payload: dict, codec: dict, area: str, sf: str, diags: list) -> tuple[int, list[str]]:
    ext_examples, schemas = payload.get("externalExamples") or [], payload.get("schemas") or []
    if not ext_examples:
        return _run_binds_schema_checks(om, schemas, codec, int(payload["verification"]["fc_seed"]), payload["workspaceRoot"], sf, area, diags), []
    bound_fns = _load_binds_fns(payload.get("bindsFns") or [], codec, om, payload["workspaceRoot"], sf, area, diags)
    ran, resolved = 0, []
    for ex in ext_examples:
        ran += 1; ex_name, ex_span, state, env, collected, ok_flag = ex["name"], ex["span"], om.create_initial_state(), {}, [], True
        try:
            for g in ex.get("givens", []):
                val = _eval_ir(g["value"], env, state, om, bound_fns) if g["kind"] == "assigned" else _sample_fallback(g["type"], om, random.Random(42))
                env[g["name"]] = val; collected.append((val, g["type"]))
            for st_item in ex.get("stmts", []):
                sk = st_item["kind"]
                if sk == "let":
                    val = _eval_ir(st_item["value"], env, state, om, bound_fns)
                    env[st_item["name"]] = val; collected.append((val, st_item.get("declaredType") or st_item["type"]))
                elif sk == "step":
                    args = [_eval_ir(a, env, state, om, bound_fns) for a in st_item["args"]]
                    pnames, is_q = st_item.get("paramNames") or [f"arg{i}" for i in range(len(args))], st_item["callableKind"] == "query"
                    arg_dict = dict(zip(pnames, args))
                    if is_q:
                        qc = om.QueryCall(query=st_item["actionName"], args=arg_dict) if hasattr(om, "QueryCall") else {"query": st_item["actionName"], "args": arg_dict}
                        if not om.can_run_query(state, qc): raise _RunnerDiagError("E402", f"Query '{st_item['actionName']}' disabled in '{ex_name}'.")
                        out_val = _get(om.run_query(state, qc), "result")
                    else:
                        ac = om.ActionCall(action=st_item["actionName"], args=arg_dict) if hasattr(om, "ActionCall") else {"action": st_item["actionName"], "args": arg_dict}
                        if not om.can_run_action(state, ac): raise _RunnerDiagError("E402", f"Action '{st_item['actionName']}' disabled in '{ex_name}'.")
                        sr = om.step_action(state, ac); state, out_val = _get(sr, "next_state", "nextState"), _get(_get(sr, "outcome"), "result")
                    if (b := st_item.get("bind")) is not None:
                        bval = out_val.value if (b["kind"] == "ok" and hasattr(out_val, "ok") and out_val.ok) else (out_val.value if (b["kind"] == "err" and hasattr(out_val, "ok") and not out_val.ok) else out_val)
                        if b["kind"] == "ok" and hasattr(out_val, "ok") and not out_val.ok: raise _RunnerDiagError("E402", f"Example '{ex_name}': expected ok, got err.")
                        if b["kind"] == "err" and (not hasattr(out_val, "ok") or out_val.ok): raise _RunnerDiagError("E401", f"Example '{ex_name}': expected err, got ok.")
                        env[b["name"]] = bval; collected.append((bval, b["type"]))
                elif sk == "expect" and _eval_ir(st_item["expr"], env, state, om, bound_fns) is not True:
                    raise _RunnerDiagError("E401", f"Example '{ex_name}' assertion failed.")
            if schemas:
                _check_collected_example_schemas(om, collected, schemas, codec, payload["workspaceRoot"], sf, area)
        except _RunnerDiagError as err: ok_flag = False; diags.append(_diag(err.code, sf, ex_span, err.message, area))
        except Exception as exc: ok_flag = False; diags.append(_diag("E401", sf, ex_span, f"Example '{ex_name}' failed: {exc}", area))
        if ok_flag: resolved.append(ex_name)
    return ran, resolved
`;
