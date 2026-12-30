/**
 * Embedded Python 3.12+ adapter, witness replay, and model-testing harness
 * concatenated after `PY_RUNNER_CORE_SCRIPT`.
 */
export const PY_RUNNER_ADAPTER_SCRIPT: string = `_HANDLE_RE = re.compile(r"^([A-Za-z_][A-Za-z0-9_]*)#([0-9]+)$")

def _parse_handle_kind(h: str) -> str:
    m = _HANDLE_RE.match(h) if isinstance(h, str) else None
    if m is None: raise _RunnerDiagError("E509", f"Malformed EntityHandle '{h}'; expected '<Kind>#<n>'.")
    return m.group(1)
def _rk(kind: str, real_id): return (kind, real_id if isinstance(real_id, (str, int, float, bool, tuple)) else str(real_id))
def _collect_atoms(sec) -> list[str]:
    return [h for lst in _extract_dict(sec).values() if isinstance(lst, (list, tuple)) for h in lst if isinstance(h, str)]
def _collect_entities(sec) -> list[str]:
    return [k for pool in _extract_dict(sec).values() if isinstance(pool, dict) for k in pool.keys() if isinstance(k, str)]
def _collect_state_handles(st_obj, key: str, fn) -> list[str]:
    out = fn(_get(st_obj, key))
    for dep in _extract_dict(_get(st_obj, "imported", default={})).values(): out.extend(fn(_get(dep, key)))
    return out
class _HandleView:
    def __init__(self, to_real_fn, to_spec_fn, bind_fn=None, created_fn=None, chose_fn=None):
        self.to_real = self.toReal = to_real_fn; self.to_spec = self.toSpec = to_spec_fn
        if bind_fn is not None: self.bind = bind_fn
        if created_fn is not None: self.created = created_fn
        if chose_fn is not None: self.chose = chose_fn
class HandleTable:
    def __init__(self):
        self._s2r: dict[str, object] = {}; self._r2s: dict[tuple, str] = {}; self._cursors: dict[str, int] = {}; self._witnesses: dict[str, object] = {}
    def clone(self):
        cp = HandleTable()
        cp._s2r, cp._r2s, cp._cursors, cp._witnesses = dict(self._s2r), dict(self._r2s), dict(self._cursors), dict(self._witnesses)
        return cp
    def bind(self, handle: str, real_id):
        kind = _parse_handle_kind(handle)
        if real_id is None or real_id == "": raise _RunnerDiagError("E509", f"Cannot bind '{handle}' to empty real ID.")
        if handle in self._s2r:
            if self._s2r[handle] != real_id: raise _RunnerDiagError("E509", f"Handle '{handle}' already bound to {self._s2r[handle]!r}, cannot rebind to {real_id!r}.")
            return
        rk = _rk(kind, real_id)
        if rk in self._r2s and self._r2s[rk] != handle:
            raise _RunnerDiagError("E509", f"Real ID {real_id!r} of kind '{kind}' already bound to '{self._r2s[rk]}'.")
        self._s2r[handle], self._r2s[rk] = real_id, handle
    def created(self, kind: str, real_id) -> str:
        idx = self._cursors.get(kind, 1); self._cursors[kind] = idx + 1; h = f"{kind}#{idx}"; self.bind(h, real_id); return h
    def chose(self, name: str, val):
        self._witnesses[name] = val; return val
    def to_real(self, spec_handle: str):
        if spec_handle not in self._s2r: raise _RunnerDiagError("E509", f"Unmapped handle '{spec_handle}'.")
        return self._s2r[spec_handle]
    def to_spec(self, kind: str, real_id) -> str | None: return self._r2s.get(_rk(kind, real_id))
    def create_init_handles(self, st_obj):
        known = set(_collect_state_handles(st_obj, "atoms", _collect_atoms))
        def _tr(h: str):
            if h in self._s2r: return self._s2r[h]
            if h in known: self.bind(h, h); return h
            raise _RunnerDiagError("E509", f"Unmapped handle '{h}' during adapter initialization.")
        return _HandleView(_tr, self.to_spec, bind_fn=self.bind)
    def finalize_init(self, st_obj):
        for ah in _collect_state_handles(st_obj, "atoms", _collect_atoms):
            if ah not in self._s2r: self.bind(ah, ah)
        suf = 1
        for dep in _extract_dict(_get(st_obj, "imported", default={})).values():
            for eh in _collect_entities(_get(dep, "entities")):
                if eh in self._s2r: continue
                k, rid = _parse_handle_kind(eh), eh
                while _rk(k, rid) in self._r2s: rid = f"{eh}__auto_{suf}"; suf += 1
                self.bind(eh, rid)
    def finalize_hydrate(self, st_obj):
        self.finalize_init(st_obj)
        for eh in _collect_entities(_get(st_obj, "entities")):
            if eh not in self._s2r: raise _RunnerDiagError("E509", f"Live entity '{eh}' was not bound during hydrate().")
    def begin_step(self, st_obj, preset_witnesses=None):
        cursors = {k: int(v) for k, v in _extract_dict(_get(st_obj, "next_id", "next_entity_ids", "nextEntityIds", default={})).items()}
        observed, witnesses, ls2r, lr2s = [], dict(preset_witnesses or {}), {}, {}
        def _tr(h: str): return ls2r[h] if h in ls2r else self.to_real(h)
        def _ts(k: str, rid): return lr2s.get(_rk(k, rid)) or self.to_spec(k, rid)
        def _created(k: str, rid) -> str:
            if rid is None or rid == "": raise _RunnerDiagError("E509", f"created('{k}', ...) requires non-empty real ID.")
            rk = _rk(k, rid)
            if (ex := lr2s.get(rk) or self._r2s.get(rk)) is not None:
                raise _RunnerDiagError("E509", f"Real ID {rid!r} of kind '{k}' already bound to '{ex}'.")
            idx = cursors.get(k, 1); cursors[k] = idx + 1; h = f"{k}#{idx}"
            ls2r[h], lr2s[rk] = rid, h; observed.append((k, h, rid)); return h
        def _chose(name: str, val): witnesses[name] = val; return val
        def _verify_and_commit(created_q):
            obs_h, cq = [c[1] for c in observed], list(created_q or ())
            if len(obs_h) != len(cq) or any(a != b for a, b in zip(obs_h, cq)):
                raise _RunnerDiagError("E509", f"Created handle mismatch: adapter {obs_h}, oracle {cq}.")
            for _, h, rid in observed: self.bind(h, rid)
        return _HandleView(_tr, _ts, created_fn=_created, chose_fn=_chose), witnesses, _verify_and_commit
    def as_query_handles(self): return _HandleView(self.to_real, self.to_spec)
def _invoke_maybe_async(fn, *args):
    res = fn(*args)
    if not (inspect.iscoroutinefunction(fn) or inspect.isawaitable(res)): return res
    loop = _get_runner_loop()
    if not loop.is_running(): return loop.run_until_complete(res)
    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool: return pool.submit(asyncio.run, res).result()
class _AdapterProxy:
    def __init__(self, raw, fallback_name: str):
        if isinstance(raw, type): raw = raw()
        self._raw = raw; self.name = str(_get(raw, "name", default=fallback_name) or fallback_name)
        self.supports_env = bool(_get(raw, "supports_env_actions", "supportsEnvActions", default=False))
        for m in ("init", "step", "query", "project", "hydrate", "teardown", "atoms"):
            setattr(self, m, raw.get(m) if isinstance(raw, dict) else getattr(raw, m, None))
        if not callable(self.init) or not callable(self.step):
            raise _RunnerDiagError("E501", f"Adapter '{self.name}' must provide callable 'init' and 'step'.")

def _call_init(ad: _AdapterProxy, atoms, handles, imported):
    sig = inspect.signature(ad.init)
    pos = [p for p in sig.parameters.values() if p.kind in (inspect.Parameter.POSITIONAL_ONLY, inspect.Parameter.POSITIONAL_OR_KEYWORD)]
    if any(p.kind == inspect.Parameter.VAR_POSITIONAL for p in sig.parameters.values()) or len(pos) >= 3:
        return _invoke_maybe_async(ad.init, atoms, handles, imported)
    return _invoke_maybe_async(ad.init, atoms, handles)

def _outcomes_equal(om, actual, expected, res_type, codec: dict) -> bool:
    ceq = getattr(om, "canon_eq", lambda a, b: a == b)
    if ceq(actual, expected): return True
    exp_act, exp_res = _get(expected, "action"), _get(expected, "result", default=expected)
    act_act = _get(actual, "action")
    act_res = _get(actual, "result") if (isinstance(actual, dict) and "result" in actual) or hasattr(actual, "result") else actual
    if exp_act is not None and act_act is not None and act_act != exp_act: return False
    try: conv = _from_wire(act_res, res_type, codec, om) if res_type is not None else act_res
    except _WireDecodeError: return False
    if ceq(conv, exp_res): return True
    return ceq(_to_wire(conv, res_type, codec), _to_wire(exp_res, res_type, codec))

def _proj_equal(om, projected, next_state, payload: dict) -> bool:
    if not _is_record_like(projected): return False
    ceq = getattr(om, "canon_eq", lambda a, b: a == b)
    exp = {"entities": _get(next_state, "entities"), "state": _get(next_state, "state")}
    if ceq(projected, exp): return True
    p_ent, p_st = _extract_dict(_get(projected, "entities", default={})), _extract_dict(_get(projected, "state", default={}))
    e_ent, e_st = _extract_dict(exp["entities"]), _extract_dict(exp["state"])
    if set(p_ent.keys()) != set(e_ent.keys()) or set(p_st.keys()) != set(e_st.keys()): return False
    return ceq(_to_json_safe(p_ent), _to_json_safe(e_ent)) and ceq(_to_json_safe(p_st), _to_json_safe(e_st))

def _sample_action_call(om, state, rng: random.Random, payload: dict, allow_env: bool = True):
    sample_fn, lcg_cls = getattr(om, "sample_action_call", None), getattr(om, "_LcgRng", None)
    if callable(sample_fn) and lcg_cls is not None:
        for _ in range(32):
            try:
                cand = sample_fn(state, lcg_cls(rng.randint(1, (1 << 30) - 1)), allow_env=allow_env)
                if cand is not None and om.can_run_action(state, cand): return cand
            except TypeError:
                try:
                    cand = sample_fn(state, lcg_cls(rng.randint(1, (1 << 30) - 1)))
                    if cand is not None and om.can_run_action(state, cand): return cand
                except Exception: pass
            except Exception: pass
    arb_fn = getattr(om, "arb_action_call", None) or getattr(om, "arbActionCall", None)
    if callable(arb_fn):
        for _ in range(24):
            try:
                cand = arb_fn(state)
                if hasattr(cand, "example") and st is not None: cand = cand.example()
                if om.can_run_action(state, cand): return cand
            except Exception: pass
    meta = getattr(om, "ACTION_META", {}) or {}
    act_types = payload.get("actionArgTypes") or {}
    names = sorted(n for n in (list(meta.keys()) or list(act_types.keys())) if allow_env or not (meta.get(n) or {}).get("is_env", False))
    rng.shuffle(names)
    for nm in names:
        pts = act_types.get(nm) or []
        for _ in range(12):
            args = {pn: _sample_fallback(pt, om, rng) for pn, pt in pts}
            cand = om.ActionCall(action=nm, args=args) if hasattr(om, "ActionCall") else {"action": nm, "args": args}
            try:
                if om.can_run_action(state, cand): return cand
            except Exception: pass
    return None

def _to_wire_call(call, payload: dict, codec: dict) -> dict:
    aname = _get(call, "action")
    raw_args = _extract_dict(_get(call, "args", default={}))
    pts = dict((payload.get("actionArgTypes") or {}).get(aname) or [])
    return {"action": aname, "args": {k: _to_wire(v, pts.get(k), codec) for k, v in raw_args.items()}}

def _exec_verified_step(om, ad: _AdapterProxy, driver, state, handles: HandleTable, call, payload: dict, codec: dict, preset_w=None, hint: str = "", check_proj: bool = True, stats: dict | None = None, out_witnesses: dict | None = None):
    view, witnesses, commit = handles.begin_step(state, preset_w)
    wcall = _to_wire_call(call, payload, codec)
    try:
        actual_out = _invoke_maybe_async(ad.step, driver, wcall, view)
    finally:
        if out_witnesses is not None: out_witnesses.update(witnesses)
    if stats is not None: stats["actions_run"] = stats.get("actions_run", 0) + 1
    try: sr = om.step_action(state, call, witnesses)
    except Exception as exc:
        if type(exc).__name__ == "SpecChooseWitnessError": raise _RunnerDiagError("E506", f"{hint}{exc}") from exc
        raise
    aname = _get(call, "action")
    rtype = (payload.get("actionResultTypes") or {}).get(aname)
    exp_out = _get(sr, "outcome")
    if not _outcomes_equal(om, actual_out, exp_out, rtype, codec):
        raise _RunnerDiagError("E506", f"{hint}Adapter '{ad.name}' outcome mismatch on '{aname}': expected {_to_json_safe(exp_out)!r}, got {_to_json_safe(actual_out)!r}.")
    commit(_get(sr, "created_queue", "createdQueue"))
    next_st = _get(sr, "next_state", "nextState")
    if check_proj and callable(ad.project):
        proj = _invoke_maybe_async(ad.project, driver, handles.as_query_handles())
        if not _proj_equal(om, proj, next_st, payload):
            exp_p = _to_json_safe({"entities": _get(next_st, "entities"), "state": _get(next_st, "state")})
            raise _RunnerDiagError("E506", f"{hint}Adapter '{ad.name}' projected state mismatch after '{aname}': expected {exp_p!r}, got {_to_json_safe(proj)!r}.")
    return sr

def _decode_example_call(om, raw_step: dict, payload: dict):
    an = raw_step.get("action") or ""
    a_ptypes = dict((payload.get("actionArgTypes") or {}).get(an) or [])
    try: a_args = _decode_witness_map(_revive_json(raw_step.get("args") or {}), a_ptypes, om)
    except _RunnerDiagError: return None
    return om.ActionCall(action=an, args=a_args) if hasattr(om, "ActionCall") else {"action": an, "args": a_args}

def _decode_example_query_call(om, raw_step: dict, payload: dict):
    qn = raw_step.get("query") or ""
    q_ptypes = dict((payload.get("queryArgTypes") or {}).get(qn) or [])
    try: q_args = _decode_witness_map(_revive_json(raw_step.get("args") or {}), q_ptypes, om)
    except _RunnerDiagError: return None
    return om.QueryCall(query=qn, args=q_args) if hasattr(om, "QueryCall") else {"query": qn, "args": q_args}

def _run_adapter_model_tests(om, ad_cfg: dict, payload: dict, hits: dict, diags: list, stats: dict | None = None, failed_witnesses: list | None = None, cov: dict | None = None) -> int:
    area, sf, span, ws = payload["areaName"], payload["specFile"], payload["areaSpan"], payload["workspaceRoot"]
    codec, ver = payload["codec"], payload["verification"]
    try: ad = _AdapterProxy(_load_python_symbol(ws, ad_cfg.get("specFile") or sf, ad_cfg["modulePath"], ad_cfg["exportName"]), ad_cfg["name"])
    except _RunnerDiagError as err: diags.append(_diag(err.code, sf, ad_cfg["span"], err.message, area)); return 0
    runs, seed, ov = _ad_runs_seed(ver, area, ad.name, ad_cfg["name"])
    max_steps = int(ov.get("fc_max_steps", ver["fc_max_steps"]))
    prog = _AdapterProgress(area, ad.name, runs, bool(ver.get("progress")))
    has_runnable = any(ad.supports_env or not (m or {}).get("is_env", False) for m in (getattr(om, "ACTION_META", {}) or {}).values())
    rng, ran, traces, probed_queries = random.Random(seed), 0, (payload.get("exampleTraces") or []), set()
    query_plans = payload.get("queryReplayPlans") or []
    qreplay_failed = False
    if callable(ad.query) and query_plans and not any(d.get("severity") == "error" for d in diags):
        meta = getattr(om, "ACTION_META", {}) or {}
        for qi, qp in enumerate(query_plans):
            is_hyd = bool(qp.get("hasCustomSetup"))
            if is_hyd and not callable(ad.hydrate): continue
            q_steps = qp.get("steps") or []
            if any(st.get("kind") == "action" and not ad.supports_env and (meta.get(st.get("action") or "") or {}).get("is_env", False) for st in q_steps): continue
            ran += 1; prog.start(); run_failed = False
            handles, driver, active, raw_steps = HandleTable(), None, False, []
            try:
                if is_hyd:
                    tr = _revive_json(qp.get("initialTrace") or {})
                    s0 = _apply_witness_initial_state(om, om.create_initial_state(tr.get("bounds")), tr, payload)
                    driver = _invoke_maybe_async(ad.hydrate, s0, handles.create_init_handles(s0))
                    handles.finalize_hydrate(s0); active = True
                else:
                    atom_init = ad.atoms() if callable(ad.atoms) else (ad.atoms if isinstance(ad.atoms, dict) else None)
                    s0 = om.create_initial_state(atom_init) if atom_init is not None else om.create_initial_state()
                    driver = _call_init(ad, _get(s0, "atoms"), handles.create_init_handles(s0), _get(s0, "imported"))
                    handles.finalize_init(s0); active = True
                mem = om.init_law_memory(s0)
                if (f0 := om.check_initial_laws(s0, mem, {"adapter": ad.name, "hits": hits, "cov": cov})) is not None:
                    run_failed = True; qreplay_failed = True; lname = _get(f0, "law")
                    if failed_witnesses is not None:
                        failed_witnesses.append({"adapter": ad.name, "diagIndex": len(diags), "trace": _build_py_failure_witness(om, area, s0, [])})
                    diags.append(_diag("E506", (payload.get("lawFiles") or {}).get(lname) or sf, (payload.get("lawSpans") or {}).get(lname) or ad_cfg["span"], f"Adapter '{ad.name}' initial law '{lname}' failed: {_to_json_safe(_get(f0, 'witness'))}", area)); break
                cur = s0
                for si, raw_st in enumerate(q_steps):
                    if raw_st.get("kind") == "action":
                        call = _decode_example_call(om, raw_st, payload)
                        if call is None or not om.can_run_action(cur, call): break
                        step_w = {}; raw_steps.append((call, step_w))
                        sr = _exec_verified_step(om, ad, driver, cur, handles, call, payload, codec, hint=f"Query example {qi} step {si}: ", stats=stats, out_witnesses=step_w)
                        next_st = _get(sr, "next_state", "nextState")
                        mem = om.advance_law_memory(cur, mem, call, next_st, _get(sr, "outcome"))
                        if (lf := om.check_step_laws(cur, call, next_st, _get(sr, "outcome"), mem, {"adapter": ad.name, "hits": hits, "cov": cov})) is not None:
                            run_failed = True; qreplay_failed = True; lname = _get(lf, "law")
                            if failed_witnesses is not None:
                                failed_witnesses.append({"adapter": ad.name, "diagIndex": len(diags), "trace": _build_py_failure_witness(om, area, s0, raw_steps)})
                            diags.append(_diag("E506", (payload.get("lawFiles") or {}).get(lname) or sf, (payload.get("lawSpans") or {}).get(lname) or ad_cfg["span"], f"Adapter '{ad.name}' law '{lname}' failed in query example '{qp.get('exampleName')}': {_to_json_safe(_get(lf, 'witness'))}", area)); return ran
                        cur = next_st
                    elif raw_st.get("kind") == "query":
                        qcall = _decode_example_query_call(om, raw_st, payload)
                        _exec_exact_live_query(om, ad, driver, cur, handles, qcall, payload, codec, hint=f"Query example '{qp.get('exampleName')}': ", stats=stats, probed_queries=probed_queries)
            except _RunnerDiagError as err:
                run_failed = True; qreplay_failed = True
                if err.code in ("E506", "E509") and failed_witnesses is not None:
                    failed_witnesses.append({"adapter": ad.name, "diagIndex": len(diags), "trace": _build_py_failure_witness(om, area, s0, raw_steps, getattr(err, "qcall", None))})
                diags.append(_diag(err.code, sf, ad_cfg["span"], err.message, area)); break
            except Exception as exc:
                run_failed = True; qreplay_failed = True
                diags.append(_diag("E506", sf, ad_cfg["span"], f"Adapter '{ad.name}' query replay error: {exc}", area)); break
            finally:
                if active and callable(ad.teardown):
                    try: _invoke_maybe_async(ad.teardown, driver)
                    except Exception: pass
                prog.done(ran, run_failed)
    if qreplay_failed:
        return ran
    for r in range(runs):
        ran += 1; prog.start(); run_failed = False
        atom_init = ad.atoms() if callable(ad.atoms) else (ad.atoms if isinstance(ad.atoms, dict) else None)
        s0 = om.sample_initial_state(om._LcgRng(seed + r * 31)) if (atom_init is None and callable(getattr(om, "sample_initial_state", None)) and hasattr(om, "_LcgRng")) else (om.create_initial_state(atom_init) if atom_init is not None else om.create_initial_state())
        handles, driver, active, raw_steps = HandleTable(), None, False, []
        run_failed = False
        try:
            driver = _call_init(ad, _get(s0, "atoms"), handles.create_init_handles(s0), _get(s0, "imported"))
            handles.finalize_init(s0); active = True
            mem = om.init_law_memory(s0)
            if (f0 := om.check_initial_laws(s0, mem, {"adapter": ad.name, "hits": hits, "cov": cov})) is not None:
                run_failed = True
                lname = _get(f0, "law")
                if failed_witnesses is not None:
                    failed_witnesses.append({"adapter": ad.name, "diagIndex": len(diags), "trace": _build_py_failure_witness(om, area, s0, [])})
                diags.append(_diag("E506", (payload.get("lawFiles") or {}).get(lname) or sf, (payload.get("lawSpans") or {}).get(lname) or ad_cfg["span"], f"Adapter '{ad.name}' initial law '{lname}' failed: {_to_json_safe(_get(f0, 'witness'))}", area)); break
            for _qp in range(1 if has_runnable else max(1, min(max_steps, 4))):
                _probe_live_query(om, ad, driver, s0, handles, rng, payload, codec, hint=f"Run {r} init: ", stats=stats, probed_queries=probed_queries)
            cur, prefix = s0, (traces[r] if r < len(traces) else [])
            for step_i in range(max_steps):
                if not has_runnable: break
                if step_i < len(prefix):
                    pcall = _decode_example_call(om, prefix[step_i], payload)
                    call = pcall if (pcall is not None and om.can_run_action(cur, pcall)) else _sample_action_call(om, cur, rng, payload, ad.supports_env)
                else: call = _sample_action_call(om, cur, rng, payload, ad.supports_env)
                if call is None: break
                step_w = {}
                raw_steps.append((call, step_w))
                sr = _exec_verified_step(om, ad, driver, cur, handles, call, payload, codec, hint=f"Run {r} step {step_i}: ", stats=stats, out_witnesses=step_w)
                next_st = _get(sr, "next_state", "nextState")
                mem = om.advance_law_memory(cur, mem, call, next_st, _get(sr, "outcome"))
                if (lf := om.check_step_laws(cur, call, next_st, _get(sr, "outcome"), mem, {"adapter": ad.name, "hits": hits, "cov": cov})) is not None:
                    run_failed = True
                    lname = _get(lf, "law")
                    shrunk = _shrink_adapter_steps(om, ad, s0, atom_init, raw_steps, payload, codec, target_code="E506")
                    if failed_witnesses is not None:
                        failed_witnesses.append({"adapter": ad.name, "diagIndex": len(diags), "trace": _build_py_failure_witness(om, area, s0, shrunk)})
                    diags.append(_diag("E506", (payload.get("lawFiles") or {}).get(lname) or sf, (payload.get("lawSpans") or {}).get(lname) or ad_cfg["span"], f"Adapter '{ad.name}' law '{lname}' failed at step {step_i} (witness={[_to_json_safe(c) for c, _ in shrunk]}): {_to_json_safe(_get(lf, 'witness'))}", area)); return ran
                cur = next_st
                _probe_live_query(om, ad, driver, cur, handles, rng, payload, codec, hint=f"Run {r} step {step_i}: ", stats=stats, probed_queries=probed_queries)
        except _RunnerDiagError as err:
            run_failed = True
            qc = getattr(err, "qcall", None)
            shrunk = _shrink_adapter_steps(om, ad, s0, atom_init, raw_steps, payload, codec, qc, target_code=err.code) if err.code in ("E506", "E509") and (raw_steps or qc is not None) else raw_steps
            if err.code in ("E506", "E509") and failed_witnesses is not None:
                failed_witnesses.append({"adapter": ad.name, "diagIndex": len(diags), "trace": _build_py_failure_witness(om, area, s0, shrunk, qc)})
            msg = f"{err.message} (witness={[_to_json_safe(c) for c, _ in shrunk]})" if err.code == "E506" and raw_steps else err.message
            diags.append(_diag(err.code, sf, ad_cfg["span"], msg, area)); break
        except Exception as exc:
            run_failed = True
            diags.append(_diag("E506", sf, ad_cfg["span"], f"Adapter '{ad.name}' runtime error: {exc}", area)); break
        finally:
            if active and callable(ad.teardown):
                try: _invoke_maybe_async(ad.teardown, driver)
                except Exception: pass
            prog.done(ran, run_failed)
    hydrate_traces = payload.get("hydrateTraces") or []
    if callable(ad.hydrate) and hydrate_traces and not any(d.get("severity") == "error" for d in diags):
        for hi, ht in enumerate(hydrate_traces):
            ran += 1; prog.start(); run_failed = False
            tr = _revive_json(ht.get("initialTrace") or {})
            s0 = _apply_witness_initial_state(om, om.create_initial_state(tr.get("bounds")), tr, payload)
            handles, driver, active, raw_steps = HandleTable(), None, False, []
            try:
                driver = _invoke_maybe_async(ad.hydrate, s0, handles.create_init_handles(s0))
                handles.finalize_hydrate(s0); active = True
                mem = om.init_law_memory(s0)
                if (f0 := om.check_initial_laws(s0, mem, {"adapter": ad.name, "hits": hits, "cov": cov})) is not None:
                    run_failed = True; lname = _get(f0, "law")
                    if failed_witnesses is not None:
                        failed_witnesses.append({"adapter": ad.name, "diagIndex": len(diags), "trace": _build_py_failure_witness(om, area, s0, [])})
                    diags.append(_diag("E506", (payload.get("lawFiles") or {}).get(lname) or sf, (payload.get("lawSpans") or {}).get(lname) or ad_cfg["span"], f"Adapter '{ad.name}' initial law '{lname}' failed: {_to_json_safe(_get(f0, 'witness'))}", area)); break
                cur = s0
                for si, raw_st in enumerate(ht.get("steps") or []):
                    call = _decode_example_call(om, raw_st, payload)
                    if call is None or not om.can_run_action(cur, call): break
                    step_w = {}
                    raw_steps.append((call, step_w))
                    sr = _exec_verified_step(om, ad, driver, cur, handles, call, payload, codec, hint=f"Hydrate {hi} step {si}: ", stats=stats, out_witnesses=step_w)
                    next_st = _get(sr, "next_state", "nextState")
                    mem = om.advance_law_memory(cur, mem, call, next_st, _get(sr, "outcome"))
                    if (lf := om.check_step_laws(cur, call, next_st, _get(sr, "outcome"), mem, {"adapter": ad.name, "hits": hits, "cov": cov})) is not None:
                        run_failed = True; lname = _get(lf, "law")
                        if failed_witnesses is not None:
                            failed_witnesses.append({"adapter": ad.name, "diagIndex": len(diags), "trace": _build_py_failure_witness(om, area, s0, raw_steps)})
                        diags.append(_diag("E506", (payload.get("lawFiles") or {}).get(lname) or sf, (payload.get("lawSpans") or {}).get(lname) or ad_cfg["span"], f"Adapter '{ad.name}' law '{lname}' failed at hydrate step {si}: {_to_json_safe(_get(lf, 'witness'))}", area)); return ran
                    cur = next_st
            except _RunnerDiagError as err:
                run_failed = True
                if err.code in ("E506", "E509") and failed_witnesses is not None:
                    failed_witnesses.append({"adapter": ad.name, "diagIndex": len(diags), "trace": _build_py_failure_witness(om, area, s0, raw_steps, getattr(err, "qcall", None))})
                diags.append(_diag(err.code, sf, ad_cfg["span"], err.message, area)); break
            except Exception as exc:
                run_failed = True
                diags.append(_diag("E506", sf, ad_cfg["span"], f"Adapter '{ad.name}' hydrate runtime error: {exc}", area)); break
            finally:
                if active and callable(ad.teardown):
                    try: _invoke_maybe_async(ad.teardown, driver)
                    except Exception: pass
                prog.done(ran, run_failed)
    return ran

def _decode_witness_map(raw_dict, type_map: dict, om) -> dict:
    out = {}
    for k, v in (raw_dict or {}).items():
        sem_t = type_map.get(k)
        try: out[k] = _from_wire(v, sem_t, {}, om) if sem_t is not None else v
        except _WireDecodeError as exc: raise _RunnerDiagError("E506", f"Invalid witness value for '{k}': {exc}") from exc
    return out

def _replay_witnesses(om, witnesses: list, ad_cfgs: list, payload: dict, diags: list, stats: dict | None = None) -> int:
    area, sf, span, ws, codec = payload["areaName"], payload["specFile"], payload["areaSpan"], payload["workspaceRoot"], payload["codec"]
    ads = []
    for c in ad_cfgs:
        try: ads.append(_AdapterProxy(_load_python_symbol(ws, c.get("specFile") or sf, c["modulePath"], c["exportName"]), c["name"]))
        except _RunnerDiagError as err: diags.append(_diag(err.code, sf, c["span"], err.message, area))
    ran = 0
    for wf in witnesses:
        tr, wpath = _revive_json(wf["trace"]), wf["path"]
        targets = ads if ads else [None]
        for ad in targets:
            ran += 1; s0 = _apply_witness_initial_state(om, om.create_initial_state(tr.get("bounds")), tr, payload)
            handles, driver, active = HandleTable(), None, False
            try:
                if ad is not None:
                    live_cnt = sum(len(p) for p in _extract_dict(_get(s0, "entities", default={})).values() if isinstance(p, dict))
                    needs_hyd = bool(tr.get("initialState") or tr.get("atomFields") or live_cnt > 0)
                    has_imp = bool(tr.get("imported"))
                    if needs_hyd:
                        if not callable(ad.hydrate): raise _RunnerDiagError("E510", f"Adapter '{ad.name}' cannot replay non-empty witness '{wpath}' without hydrate().")
                        driver = _invoke_maybe_async(ad.hydrate, s0, handles.create_init_handles(s0)); handles.finalize_hydrate(s0)
                    elif has_imp and callable(ad.hydrate):
                        driver = _invoke_maybe_async(ad.hydrate, s0, handles.create_init_handles(s0)); handles.finalize_hydrate(s0)
                    else:
                        driver = _call_init(ad, _get(s0, "atoms"), handles.create_init_handles(s0), _get(s0, "imported")); handles.finalize_init(s0)
                    active = True
                cur, mem = s0, om.init_law_memory(s0)
                obs_fail = _get(om.check_initial_laws(cur, mem, {"adapter": ad.name} if ad else None), "law")
                if obs_fail is not None and tr.get("expectLawFailure") is None:
                    raise _RunnerDiagError("E506", f"Witness '{wpath}' violated initial law '{obs_fail}'.")
                for i, stp in enumerate(tr.get("steps") or []):
                    if stp.get("kind") == "query" or stp.get("query") is not None:
                        qn = stp.get("query") or stp.get("action") or ""
                        q_ptypes = dict((payload.get("queryArgTypes") or {}).get(qn) or [])
                        q_args = _decode_witness_map(stp.get("args"), q_ptypes, om)
                        qc = om.QueryCall(query=qn, args=q_args) if hasattr(om, "QueryCall") else {"query": qn, "args": q_args}
                        if not hasattr(om, "can_run_query") or not om.can_run_query(cur, qc): raise _RunnerDiagError("E506", f"Witness '{wpath}' step {i}: query '{qn}' disabled.")
                        qo = om.run_query(cur, qc)
                        if stp.get("expectedOutcome") is not None and not _query_outcomes_equal(om, stp["expectedOutcome"], qo, (payload.get("queryResultTypes") or {}).get(qn), {}):
                            raise _RunnerDiagError("E506", f"Witness '{wpath}' step {i}: query outcome mismatch.")
                        if ad is not None:
                            if not callable(ad.query): raise _RunnerDiagError("E510", f"Witness '{wpath}' step {i}: adapter '{ad.name}' does not implement query() required for query '{qn}'.")
                            aqo = _invoke_maybe_async(ad.query, driver, _to_wire_query_call(qc, payload, codec), handles.as_query_handles())
                            if stats is not None: stats["queries_run"] = stats.get("queries_run", 0) + 1
                            if not _query_outcomes_equal(om, aqo, qo, (payload.get("queryResultTypes") or {}).get(qn), codec):
                                raise _RunnerDiagError("E506", f"Witness '{wpath}' step {i}: adapter query '{qn}' diverged: expected {_to_json_safe(qo)}, got {_to_json_safe(aqo)}.")
                        continue
                    an = stp.get("action") or ""
                    a_ptypes = dict((payload.get("actionArgTypes") or {}).get(an) or [])
                    a_args = _decode_witness_map(stp.get("args"), a_ptypes, om)
                    w_types = (payload.get("actionWitnessTypes") or {}).get(an) or {}
                    step_w = _decode_witness_map(stp.get("witnesses"), w_types, om) if isinstance(stp.get("witnesses"), dict) else None
                    call = om.ActionCall(action=an, args=a_args) if hasattr(om, "ActionCall") else {"action": an, "args": a_args}
                    if not om.can_run_action(cur, call): raise _RunnerDiagError("E506", f"Witness '{wpath}' step {i}: action '{an}' disabled.")
                    sr = _exec_verified_step(om, ad, driver, cur, handles, call, payload, codec, step_w, f"Witness '{wpath}' step {i}: ", stats=stats) if ad else om.step_action(cur, call, step_w)
                    if stp.get("expectedOutcome") is not None and not _outcomes_equal(om, stp["expectedOutcome"], _get(sr, "outcome"), (payload.get("actionResultTypes") or {}).get(an), {}):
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

def main():
    payload = json.loads(sys.stdin.read())
    for p in (payload["outGenDir"], payload["workspaceRoot"]):
        if p and p not in sys.path: sys.path.insert(0, p)
    diags, crashes, tests_run, resolved_w411, hits, cov, vacuous_laws, law_hits, failed_witnesses = [], [], 0, [], {}, {}, [], [], []
    stats = {"actions_run": 0, "queries_run": 0, "states_evaluated": 0, "concurrency_trials": 0}
    cov_line_counts = {}
    cov_called_fns = {}
    collect_code_cov = bool(payload.get("collectCodeCoverage"))
    prev_trace = None
    ws_root_abs = os.path.abspath(payload["workspaceRoot"]) if payload.get("workspaceRoot") else ""
    gen_dir_abs = os.path.abspath(payload["outGenDir"]) if payload.get("outGenDir") else ""
    if collect_code_cov and ws_root_abs:
        def _canon_py_tracer(frame, event, arg):
            if event == "line" or event == "call":
                fn = os.path.abspath(frame.f_code.co_filename)
                if fn.startswith(ws_root_abs + os.sep) and (not gen_dir_abs or not fn.startswith(gen_dir_abs + os.sep)) and "site-packages" not in fn:
                    rel = os.path.relpath(fn, ws_root_abs).replace("\\\\", "/")
                    if event == "line":
                        bucket = cov_line_counts.setdefault(rel, {})
                        ln = str(frame.f_lineno)
                        bucket[ln] = bucket.get(ln, 0) + 1
                    else:
                        cset = cov_called_fns.setdefault(rel, set())
                        co_name = frame.f_code.co_name
                        if co_name and not co_name.startswith("<"):
                            cset.add((co_name, int(frame.f_code.co_firstlineno)))
            return _canon_py_tracer
        prev_trace = sys.gettrace()
        sys.settrace(_canon_py_tracer)
    try:
        _install_fresh_source_loader(payload["outGenDir"], payload["workspaceRoot"])
        om = importlib.import_module(payload["oracleModuleName"])
        area, sf, span, ver, codec, repro_mode = payload["areaName"], payload["specFile"], payload["areaSpan"], payload["verification"], payload["codec"], payload.get("reproMode")
        ad_cfgs = payload.get("adapters") or []
        if repro_mode == "binds-example-only":
            ran_b, resolved_w411 = _run_binds_repro_suite(om, payload, codec, area, sf, diags)
            tests_run += ran_b
        elif repro_mode != "witness-only":
            tests_run += _run_binds_schema_checks(om, payload.get("schemas") or [], codec, int(ver["fc_seed"]), payload["workspaceRoot"], sf, area, diags)
            bound_fns = _load_binds_fns(payload.get("bindsFns") or [], codec, om, payload["workspaceRoot"], sf, area, diags)
            tests_run += _run_live_extern_probes(payload, om, bound_fns, sf, area, diags)
            ex_ran, resolved_w411 = _run_external_examples(om, payload.get("externalExamples") or [], bound_fns, area, sf, diags)
            tests_run += ex_ran
        any_states = []
        if repro_mode not in ("witness-only", "binds-example-only"):
            law_ran, any_states = _run_laws(om, payload, hits, diags, stats, cov, vacuous_laws); tests_run += law_ran
            tests_run += _run_unbound_reachable_laws(om, payload, hits, diags, cov, vacuous_laws)
            fc_runs_val = max(1, int(ver["fc_runs"]))
            law_hits.extend({"law": _get(cl, "name"), "context": "model_only", "hits": int(hits[_get(cl, "name")]), "runs": fc_runs_val} for cl in (getattr(om, "CONDITIONAL_LAWS", ()) or ()) if not (_get(cl, "adapters") or []) and hits.get(_get(cl, "name"), 0) > 0)
        if repro_mode != "binds-example-only":
            tests_run += _replay_witnesses(om, payload.get("witnesses") or [], ad_cfgs, payload, diags, stats)
        if repro_mode not in ("witness-only", "binds-example-only"):
            for ad_cfg in ad_cfgs:
                ad_hits, ad_cov, db = {}, {}, len(diags)
                ad_ran = _run_adapter_model_tests(om, ad_cfg, payload, ad_hits, diags, stats, failed_witnesses, ad_cov)
                tests_run += ad_ran
                if ad_ran > 0 and len(diags) == db:
                    vacuous_laws.extend({"law": _get(cl, "name"), "runs": ad_ran, "adapter": ad_cfg["name"], "obs": ad_cov.get(_get(cl, "name"))} for cl in (getattr(om, "CONDITIONAL_LAWS", ()) or ()) if _get(cl, "mode") == "reachable" and (not (_get(cl, "adapters") or []) or ad_cfg["name"] in _get(cl, "adapters")) and ad_hits.get(_get(cl, "name"), 0) == 0)
                if ad_ran > 0:
                    law_hits.extend({"law": _get(cl, "name"), "context": "adapter_observed", "adapter": ad_cfg["name"], "hits": int(ad_hits[_get(cl, "name")]), "runs": ad_ran} for cl in (getattr(om, "CONDITIONAL_LAWS", ()) or ()) if _get(cl, "mode") == "reachable" and (not (_get(cl, "adapters") or []) or ad_cfg["name"] in _get(cl, "adapters")) and ad_hits.get(_get(cl, "name"), 0) > 0)
            tests_run += _run_adapter_any_laws(om, ad_cfgs, any_states, payload, diags, stats, vacuous_laws, law_hits)
            if ver.get("concurrency"):
                for ad_cfg in ad_cfgs: ct = _run_adapter_concurrency_tests(om, ad_cfg, payload, diags); tests_run += ct; stats["concurrency_trials"] += ct
            tests_run += _run_twin_adapters(om, ad_cfgs, payload, diags)
    except Exception as exc: crashes.append(f"{type(exc).__name__}: {exc}")
    finally:
        if collect_code_cov and ws_root_abs:
            sys.settrace(prev_trace)
        _close_runner_loop()
    code_cov_files = [{"file": f, "lineHits": {int(k): v for k, v in hits_map.items()}, "calledFunctions": [{"name": nm, "line": ln} for nm, ln in sorted(cov_called_fns.get(f, set()))]} for f, hits_map in sorted(cov_line_counts.items())]
    sys.stdout.write(json.dumps({"diagnostics": diags, "crashes": crashes, "testsRun": tests_run, "resolvedW411Examples": resolved_w411, "actionsRun": stats["actions_run"], "queriesRun": stats["queries_run"], "statesEvaluated": stats["states_evaluated"], "concurrencyTrials": stats["concurrency_trials"], "failedWitnesses": failed_witnesses, "vacuousLaws": vacuous_laws, "lawHits": law_hits, "codeCoverageFiles": code_cov_files}))
`;
