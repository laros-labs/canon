/**
 * Embedded Python 3.12+ JSON witness initial-state hydration, trace replay,
 * and pre-collected example bound-schema validation.
 */
export const PY_RUNNER_WITNESS_SCRIPT: string = `def _build_witness_initial_state(om, tr: dict, payload: dict):
    s0 = om.create_initial_state(tr.get("bounds"))
    atoms, atom_fields = dict(_get(s0, "atoms", default={})), {k: dict(v) for k, v in _get(s0, "atom_fields", default={}).items()}
    entities, next_id = {k: dict(v) for k, v in _get(s0, "entities", default={}).items()}, dict(_get(s0, "next_id", default={}))
    st_dict, imported = dict(_get(s0, "state", default={})), _get(s0, "imported")
    if isinstance(tr.get("atomFields"), dict):
        af_types = payload.get("atomFieldTypes") or {}
        for ak, pool in tr["atomFields"].items():
            atom_fields[ak] = {h: _from_wire(row, af_types.get(ak), {}, om) for h, row in pool.items()}
    if isinstance(init := tr.get("initialState"), dict):
        if isinstance(init.get("state"), dict):
            sf_types = payload.get("stateFieldTypes") or {}
            for k, v in init["state"].items(): st_dict[k] = _from_wire(v, sf_types.get(k), {}, om)
        if isinstance(init.get("entities"), dict):
            ef_types = payload.get("entityFieldTypes") or {}
            for ek, pool in init["entities"].items(): entities[ek] = {h: _from_wire(row, ef_types.get(ek), {}, om) for h, row in pool.items()}
        if isinstance(init.get("nextEntityIds"), dict):
            for ek, nv in init["nextEntityIds"].items(): next_id[ek] = int(nv)
        for ek, pool in entities.items():
            nxt = next_id.get(ek, 1)
            for h in pool:
                if "#" in h and (tail := h.rsplit("#", 1)[1]).isdigit(): nxt = max(nxt, int(tail) + 1)
            next_id[ek] = nxt
    if isinstance(tr.get("imported"), dict) and imported is not None:
        imp_schemas = payload.get("importedSchemas") or {}
        imp_fields = {f.name: getattr(imported, f.name) for f in dataclasses.fields(imported)} if dataclasses.is_dataclass(imported) else {}
        for dep, raw_dep in tr["imported"].items():
            if dep not in imp_fields or not isinstance(raw_dep, dict): continue
            bd, sch = imp_fields[dep], imp_schemas.get(dep) or {}
            d_atoms = {k: tuple(v) for k, v in (raw_dep.get("atoms") or bd.atoms).items()} if "atoms" in raw_dep else bd.atoms
            d_st = dict(bd.state)
            for k, v in (raw_dep.get("state") or {}).items(): d_st[k] = _from_wire(v, (sch.get("stateFieldTypes") or {}).get(k), {}, None)
            d_ent = dict(bd.entities)
            for ek, ep in (raw_dep.get("entities") or {}).items(): d_ent[ek] = {h: _from_wire(row, (sch.get("entityFieldTypes") or {}).get(ek), {}, None) for h, row in ep.items()}
            imp_fields[dep] = dataclasses.replace(bd, atoms=d_atoms, entities=d_ent, state=d_st)
        if dataclasses.is_dataclass(imported): imported = type(imported)(**imp_fields)
    return om.AreaOracleState(atoms=atoms, atom_fields=atom_fields, entities=entities, next_id=next_id, state=st_dict, imported=imported, bounds=_get(s0, "bounds", default={}))

def _replay_witnesses(om, witnesses: list, ad_cfgs: list, payload: dict, diags: list, stats: dict | None = None) -> int:
    area, sf, span, ws, codec = payload["areaName"], payload["specFile"], payload["areaSpan"], payload["workspaceRoot"], payload["codec"]
    ads = []
    for c in ad_cfgs:
        try: ads.append(_AdapterProxy(_load_python_symbol(ws, sf, c["modulePath"], c["exportName"]), c["name"]))
        except _RunnerDiagError as err: diags.append(_diag(err.code, sf, c["span"], err.message, area))
    ran, act_t, act_rt, q_t, q_rt = 0, (payload.get("actionArgTypes") or {}), (payload.get("actionResultTypes") or {}), (payload.get("queryArgTypes") or {}), (payload.get("queryResultTypes") or {})
    for wf in witnesses:
        tr, wpath = _revive_json(wf["trace"]), wf["path"]
        targets = ads if ads else [None]
        if ads and not payload.get("onlyWitnesses"): targets = [None] + ads
        for ad in targets:
            ran += 1
            custom = bool(tr.get("initialState") or tr.get("atomFields") or tr.get("imported"))
            handles, driver, active = HandleTable(), None, False
            try:
                s0 = _build_witness_initial_state(om, tr, payload)
                if ad is not None:
                    live_cnt = sum(len(p) for p in _extract_dict(_get(s0, "entities", default={})).values() if isinstance(p, dict))
                    if custom or live_cnt > 0:
                        if not callable(ad.hydrate): raise _RunnerDiagError("E510", f"Adapter '{ad.name}' cannot replay non-empty witness '{wpath}' without hydrate().")
                        driver = _invoke_maybe_async(ad.hydrate, s0, handles.create_init_handles(s0)); handles.finalize_hydrate(s0)
                    else:
                        driver = _call_init(ad, _get(s0, "atoms"), handles.create_init_handles(s0), _get(s0, "imported")); handles.finalize_init(s0)
                    active = True
                cur, mem = s0, om.init_law_memory(s0)
                obs_fail = _get(om.check_initial_laws(cur, mem, {"adapter": ad.name} if ad else None), "law")
                if obs_fail is not None and tr.get("expectLawFailure") is None:
                    raise _RunnerDiagError("E506", f"Witness '{wpath}' violated initial law '{obs_fail}'.")
                for i, stp in enumerate(tr.get("steps") or []):
                    raw_a = stp.get("args") or {}
                    if stp.get("kind") == "query" or stp.get("query") is not None:
                        qn = stp.get("query") or stp.get("action") or ""; qpts = dict(q_t.get(qn) or [])
                        qargs = {k: _from_wire(v, qpts.get(k), {}, om) for k, v in raw_a.items()}
                        qc = om.QueryCall(query=qn, args=qargs) if hasattr(om, "QueryCall") else {"query": qn, "args": qargs}
                        if not hasattr(om, "can_run_query") or not om.can_run_query(cur, qc): raise _RunnerDiagError("E506", f"Witness '{wpath}' step {i}: query '{qn}' disabled.")
                        qo = om.run_query(cur, qc)
                        if stp.get("expectedOutcome") is not None and not _query_outcomes_equal(om, stp["expectedOutcome"], qo, q_rt.get(qn), {}):
                            raise _RunnerDiagError("E506", f"Witness '{wpath}' step {i}: query outcome mismatch.")
                        if ad is not None:
                            if not callable(ad.query): raise _RunnerDiagError("E510", f"Adapter '{ad.name}' cannot replay query '{qn}' in witness '{wpath}' step {i} without query().")
                            aqo = _invoke_maybe_async(ad.query, driver, _to_wire_query_call(qc, payload, codec), handles.as_query_handles())
                            if stats is not None: stats["queries_run"] = stats.get("queries_run", 0) + 1
                            if not _query_outcomes_equal(om, aqo, qo, q_rt.get(qn), codec): raise _RunnerDiagError("E506", f"Witness '{wpath}' step {i}: adapter query '{qn}' diverged.")
                        continue
                    an = stp.get("action") or ""; apts = dict(act_t.get(an) or [])
                    cargs = {k: _from_wire(v, apts.get(k), {}, om) for k, v in raw_a.items()}
                    call = om.ActionCall(action=an, args=cargs) if hasattr(om, "ActionCall") else {"action": an, "args": cargs}
                    if not om.can_run_action(cur, call): raise _RunnerDiagError("E506", f"Witness '{wpath}' step {i}: action '{an}' disabled.")
                    sr = _exec_verified_step(om, ad, driver, cur, handles, call, payload, codec, stp.get("witnesses"), f"Witness '{wpath}' step {i}: ", stats=stats) if ad else om.step_action(cur, call, stp.get("witnesses"))
                    if stp.get("expectedOutcome") is not None and not _outcomes_equal(om, stp["expectedOutcome"], _get(sr, "outcome"), act_rt.get(an), {}):
                        raise _RunnerDiagError("E506", f"Witness '{wpath}' step {i}: outcome mismatch.")
                    nxt = _get(sr, "next_state", "nextState"); mem = om.advance_law_memory(cur, mem, call, nxt, _get(sr, "outcome"))
                    if (sf_law := _get(om.check_step_laws(cur, call, nxt, _get(sr, "outcome"), mem, {"adapter": ad.name} if ad else None), "law")) is not None:
                        obs_fail = obs_fail or sf_law
                        if tr.get("expectLawFailure") is None: raise _RunnerDiagError("E506", f"Witness '{wpath}' step {i} violated law '{sf_law}'.")
                    cur = nxt
                if tr.get("expectLawFailure") is not None and obs_fail != tr["expectLawFailure"]:
                    raise _RunnerDiagError("E506", f"Witness '{wpath}' expected law failure '{tr['expectLawFailure']}', observed {obs_fail!r}.")
            except _RunnerDiagError as err: diags.append(_diag(err.code, sf, span, err.message, area))
            except Exception as exc: diags.append(_diag("E506", sf, span, f"Witness '{wpath}' runtime error: {exc}", area))
            finally:
                if active and ad and callable(ad.teardown):
                    try: _invoke_maybe_async(ad.teardown, driver)
                    except Exception: pass
    return ran

def _run_schema_repro_samples(samples: list, ws: str, spec_file: str, area: str, diags: list) -> int:
    ran = 0
    for item in samples:
        ran += 1
        try: sym = _load_python_symbol(ws, spec_file, item["modulePath"], item["exportName"])
        except _RunnerDiagError as err: diags.append(_diag(err.code, spec_file, item["span"], err.message, area)); continue
        wire = _revive_json(item["wireVal"])
        try:
            if hasattr(sym, "model_validate"): sym.model_validate(wire)
            elif isinstance(sym, type) and issubclass(sym, enum.Enum):
                if wire not in {e.value for e in sym} and not (isinstance(wire, str) and wire in sym.__members__): raise ValueError(f"{wire!r} not in Enum")
            elif dataclasses.is_dataclass(sym) and isinstance(sym, type): sym(**wire) if isinstance(wire, dict) else sym(wire)
            elif callable(sym):
                if sym(wire) is False: raise ValueError("Callable validator returned False.")
            else: raise _RunnerDiagError("E502", f"Schema '{item['exportName']}' is not a BaseModel, Enum, dataclass, or callable.")
        except _RunnerDiagError as err: diags.append(_diag(err.code, spec_file, item["span"], err.message, area))
        except Exception as exc: diags.append(_diag("E502", spec_file, item["span"], f"Bound schema '{item['exportName']}' for '{item['targetName']}' rejected value: {exc}", area))
    return ran
`;