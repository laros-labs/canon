/**
 * Embedded Python 3.12+ helpers for witness initialState/imported overlay
 * and combined binds-fn + binds-schema repro verification.
 */
export const PY_RUNNER_WITNESS_SCRIPT: string = `def _revive_row_fields(om, kind: str, row_dict: dict, type_map: dict):
    tmeta = type_map.get(kind) or {}
    ftypes = tmeta.get("fields") or {}
    src = row_dict or {}
    vals = (
        {fn: _from_wire(next((src[k] for k in (fn, f"{fn}_") if k in src), None), ft, {}, om) for fn, ft in ftypes.items() if fn in src or f"{fn}_" in src}
        if ftypes
        else dict(src)
    )
    cls_name = f"{tmeta.get('pyName') or kind}_Fields"
    cls = getattr(om, cls_name, None) or getattr(om, f"{kind}_Fields", None)
    if isinstance(cls, type) and dataclasses.is_dataclass(cls):
        d_fields = [f.name for f in dataclasses.fields(cls)]
        if len(d_fields) == len(vals) and not all(k in cls.__dataclass_fields__ for k in vals):
            return cls(**{df: v for df, v in zip(d_fields, vals.values())})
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

def _replace_field(obj, key: str, val, om=None):
    if hasattr(obj, "_fields") and isinstance(getattr(obj, "_fields"), tuple):
        merged = {**dict(obj._fields), key: val}
        return om.canon_record_make(merged) if (om is not None and hasattr(om, "canon_record_make")) else type(obj)(tuple(merged.items()))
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
        kw["next_id"] = _bump_next_ids(_get(st_obj, "next_id", "nextEntityIds", default={}), next_entities, raw_dep.get("nextEntityIds"))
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
                imp_obj = _replace_field(imp_obj, dep_name, _overlay_area_state(om, cur_dep, sub_raw, meta_by_area, dep_name), om)
        kw["imported"] = imp_obj
    return dataclasses.replace(st_obj, **kw) if dataclasses.is_dataclass(st_obj) and kw else st_obj

def _relink_diamond_imported(imp_obj, om=None):
    def _fields(obj):
        if hasattr(obj, "_fields") and isinstance(getattr(obj, "_fields"), tuple): return list(obj._fields)
        if isinstance(obj, dict): return list(obj.items())
        if dataclasses.is_dataclass(obj) and not isinstance(obj, type): return [(f.name, getattr(obj, f.name)) for f in dataclasses.fields(obj)]
        return []
    canonical, queue = {}, [imp_obj]
    for node in queue:
        for name, val in _fields(node):
            if name not in canonical and val is not None: canonical[name] = val
            if (sub := _get(val, "imported")) is not None: queue.append(sub)
    def _rewrite(node, visiting):
        cur = node
        for name, _ in _fields(node):
            target = canonical.get(name)
            if target is None: continue
            if name not in visiting and (sub := _get(target, "imported")) is not None:
                visiting.add(name); target = _replace_field(target, "imported", _rewrite(sub, visiting), om); visiting.remove(name)
                canonical[name] = target
            cur = _replace_field(cur, name, target, om)
        return cur
    return _rewrite(imp_obj, set())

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
    if not overlay: return s0
    res = _overlay_area_state(om, s0, overlay, payload.get("stateMeta") or {}, payload["areaName"])
    if isinstance(overlay.get("imported"), dict) and _get(res, "imported") is not None and dataclasses.is_dataclass(res):
        return dataclasses.replace(res, imported=_relink_diamond_imported(_get(res, "imported"), om))
    return res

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
                gk = g.get("kind")
                if gk == "state":
                    val = _eval_ir(g["value"], env, state, om, bound_fns)
                    ga = g.get("area")
                    target_st = (state.imported[ga] if isinstance(state.imported, dict) else getattr(state.imported, ga)) if ga and ga != area else state
                    target_st.state[g["field"]] = val
                    collected.append((val, g["type"]))
                    continue
                val = _eval_ir(g["value"], env, state, om, bound_fns) if gk == "assigned" else _sample_fallback(g["type"], om, random.Random(42))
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
        except _RunnerDiagError as err: ok_flag = False; diags.append(_diag(err.code, ex.get("specFile") or sf, ex_span, err.message, area))
        except Exception as exc: ok_flag = False; diags.append(_diag("E401", ex.get("specFile") or sf, ex_span, f"Example '{ex_name}' failed: {exc}", area))
        if ok_flag: resolved.append(ex_name)
    return ran, resolved

def _to_trace_json(v):
    if v is None or isinstance(v, (bool, str, float)): return v
    if isinstance(v, enum.Enum): return v.value if isinstance(v.value, (str, int, bool)) else v.name
    if isinstance(v, int): return {"$int": str(v)}
    if type(v).__name__ in ("CanonNone", "_CanonNone") or (isinstance(v, dict) and v.get("tag") == "none" and len(v) == 1): return {"tag": "none"}
    if type(v).__name__ == "CanonSome" or (isinstance(v, dict) and v.get("tag") == "some" and "value" in v): return {"tag": "some", "value": _to_trace_json(_get(v, "value"))}
    if hasattr(v, "ok") and hasattr(v, "value"): return {"ok": bool(v.ok), "value": _to_trace_json(v.value)}
    if hasattr(v, "kind") and hasattr(v, "args"):
        args = [_to_trace_json(a) for a in v.args]
        return {"kind": v.kind, **({"args": args} if len(args) > 0 else {})}
    if hasattr(v, "_fields") and isinstance(getattr(v, "_fields"), tuple): return {k: _to_trace_json(x) for k, x in v._fields}
    if hasattr(v, "fields") and isinstance(getattr(v, "fields"), dict): return {k: _to_trace_json(x) for k, x in v.fields.items()}
    if dataclasses.is_dataclass(v) and not isinstance(v, type): return {f.name: _to_trace_json(getattr(v, f.name)) for f in dataclasses.fields(v)}
    if isinstance(v, dict): return {str(k): _to_trace_json(x) for k, x in v.items()}
    if isinstance(v, (list, tuple, set, frozenset)): return [_to_trace_json(x) for x in v]
    return str(v)

def _serialize_py_pools(pools: dict | None, include_empty: bool = False) -> dict:
    out = {}
    for kind, pool in (_extract_dict(pools or {})).items():
        if isinstance(pool, dict) and (include_empty or pool):
            out[str(kind)] = {str(h): _to_trace_json(row) for h, row in pool.items()}
    return out

def _serialize_py_imported(imported) -> dict:
    out = {}
    for dep_name, dep in (_extract_dict(imported or {})).items():
        d_out = {}
        if (atoms := _get(dep, "atoms")) is not None: d_out["atoms"] = _to_trace_json(atoms)
        if (af := _serialize_py_pools(_get(dep, "atom_fields", "atomFields"))): d_out["atomFields"] = af
        if (ents := _serialize_py_pools(_get(dep, "entities"), True)): d_out["entities"] = ents
        if (st_d := _get(dep, "state")) is not None: d_out["state"] = _to_trace_json(st_d)
        if (nid := _get(dep, "next_id", "nextEntityIds")) is not None: d_out["nextEntityIds"] = _to_json_safe(nid)
        if (sub := _get(dep, "imported")) is not None: d_out["imported"] = _serialize_py_imported(sub)
        out[str(dep_name)] = d_out
    return out

def _build_py_failure_witness(om, area_name: str, s0, shrunk_steps: list, failed_qcall=None) -> dict:
    bounds = {str(k): int(v) for k, v in (_extract_dict(_get(s0, "bounds", default={}))).items()}
    try: default_s0 = om.create_initial_state(bounds) if bounds else om.create_initial_state()
    except Exception: default_s0 = None
    ceq = getattr(om, "canon_eq", lambda a, b: a == b)
    steps = []
    for call, w_dict in shrunk_steps:
        step_obj = {"action": _get(call, "action"), "args": _to_trace_json(_extract_dict(_get(call, "args", default={})))}
        if w_dict: step_obj["witnesses"] = _to_trace_json(w_dict)
        steps.append(step_obj)
    if failed_qcall is not None:
        steps.append({"kind": "query", "query": _get(failed_qcall, "query"), "args": _to_trace_json(_extract_dict(_get(failed_qcall, "args", default={})))})
    tr: dict = {"version": "0.8", "area": area_name}
    if bounds: tr["bounds"] = bounds
    af_s0 = _get(s0, "atom_fields", "atomFields")
    if af_s0 is not None and (default_s0 is None or not ceq(_to_json_safe(af_s0), _to_json_safe(_get(default_s0, "atom_fields", "atomFields")))):
        if (ser_af := _serialize_py_pools(af_s0)): tr["atomFields"] = ser_af
    imp_s0 = _get(s0, "imported")
    if imp_s0 is not None and (default_s0 is None or not ceq(_to_json_safe(imp_s0), _to_json_safe(_get(default_s0, "imported")))):
        tr["imported"] = _serialize_py_imported(imp_s0)
    ent_diff = default_s0 is None or not ceq(_to_json_safe(_get(s0, "entities")), _to_json_safe(_get(default_s0, "entities")))
    st_diff = default_s0 is None or not ceq(_to_json_safe(_get(s0, "state")), _to_json_safe(_get(default_s0, "state")))
    nids = _to_json_safe(_get(s0, "next_id", "nextEntityIds", default={}))
    nid_diff = default_s0 is None or not ceq(nids, _to_json_safe(_get(default_s0, "next_id", "nextEntityIds", default={})))
    if ent_diff or st_diff or nid_diff:
        init_st = {}
        if ent_diff: init_st["entities"] = _serialize_py_pools(_get(s0, "entities"), True)
        if (ent_diff or nid_diff) and nids: init_st["nextEntityIds"] = nids
        if st_diff: init_st["state"] = _to_trace_json(_get(s0, "state"))
        tr["initialState"] = init_st
    tr["steps"] = steps
    return tr

def _replay_trace_fails(om, ad, s0, atom_init, trace_steps: list, payload: dict, codec: dict, failed_qcall=None, target_code: str | None = None) -> bool:
    s_start = s0 if s0 is not None else (om.create_initial_state(atom_init) if atom_init is not None else om.create_initial_state())
    handles, driver, active, cur = HandleTable(), None, False, s_start
    try:
        driver = _call_init(ad, _get(s_start, "atoms"), handles.create_init_handles(s_start), _get(s_start, "imported"))
        handles.finalize_init(s_start); active = True
        mem = om.init_law_memory(s_start)
        if om.check_initial_laws(s_start, mem, {"adapter": ad.name}) is not None: return len(trace_steps) == 0 and failed_qcall is None
        for item in trace_steps:
            c, pw = item if isinstance(item, tuple) else (item, None)
            if not om.can_run_action(cur, c): return False
            sr = _exec_verified_step(om, ad, driver, cur, handles, c, payload, codec, preset_w=pw or None)
            nxt = _get(sr, "next_state", "nextState"); mem = om.advance_law_memory(cur, mem, c, nxt, _get(sr, "outcome"))
            if om.check_step_laws(cur, c, nxt, _get(sr, "outcome"), mem, {"adapter": ad.name}) is not None: return True
            cur = nxt
        if failed_qcall is not None and callable(ad.query) and om.can_run_query(cur, failed_qcall):
            qn = _get(failed_qcall, "query"); exp_q = om.run_query(cur, failed_qcall)
            act_q = _invoke_maybe_async(ad.query, driver, _to_wire_query_call(failed_qcall, payload, codec), handles.as_query_handles())
            if not _query_outcomes_equal(om, act_q, exp_q, (payload.get("queryResultTypes") or {}).get(qn), codec): return True
        return False
    except _RunnerDiagError as err: return err.code == target_code if target_code is not None else err.code in ("E506", "E509")
    except Exception: return False
    finally:
        if active and callable(ad.teardown):
            try: _invoke_maybe_async(ad.teardown, driver)
            except Exception: pass

def _shrink_adapter_steps(om, ad, s0, atom_init, trace_steps: list, payload: dict, codec: dict, failed_qcall=None, target_code: str | None = None) -> list:
    cur, changed = list(trace_steps), True
    while changed and len(cur) > (0 if failed_qcall is not None else 1):
        changed = False
        for i in range(len(cur)):
            cand = cur[:i] + cur[i + 1:]
            if _replay_trace_fails(om, ad, s0, atom_init, cand, payload, codec, failed_qcall, target_code):
                cur, changed = cand, True; break
    return cur
`;
