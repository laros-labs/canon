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
            idx = cursors.get(k, 0); cursors[k] = idx + 1; h = f"{k}#{idx}"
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
    res = asyncio.run(fn(*args)) if inspect.iscoroutinefunction(fn) else fn(*args)
    return asyncio.run(res) if inspect.isawaitable(res) else res
class _AdapterProxy:
    def __init__(self, raw, fallback_name: str):
        if isinstance(raw, type): raw = raw()
        self._raw = raw; self.name = str(_get(raw, "name", default=fallback_name) or fallback_name)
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
    ceq = getattr(om, "canon_eq", lambda a, b: a == b)
    exp = {"entities": _get(next_state, "entities"), "state": _get(next_state, "state")}
    if ceq(projected, exp): return True
    p_ent, p_st = _extract_dict(_get(projected, "entities", default={})), _extract_dict(_get(projected, "state", default={}))
    e_ent, e_st = _extract_dict(exp["entities"]), _extract_dict(exp["state"])
    if set(p_ent.keys()) != set(e_ent.keys()) or set(p_st.keys()) != set(e_st.keys()): return False
    return ceq(_to_json_safe(p_ent), _to_json_safe(e_ent)) and ceq(_to_json_safe(p_st), _to_json_safe(e_st))

def _sample_action_call(om, state, rng: random.Random, payload: dict):
    sample_fn, lcg_cls = getattr(om, "sample_action_call", None), getattr(om, "_LcgRng", None)
    if callable(sample_fn) and lcg_cls is not None:
        for _ in range(32):
            try:
                cand = sample_fn(state, lcg_cls(rng.randint(1, (1 << 30) - 1)))
                if cand is not None and om.can_run_action(state, cand): return cand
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
    names = [n for n in meta.keys()] or list(act_types.keys())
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

def _exec_verified_step(om, ad: _AdapterProxy, driver, state, handles: HandleTable, call, payload: dict, codec: dict, preset_w=None, hint: str = ""):
    view, witnesses, commit = handles.begin_step(state, preset_w)
    wcall = _to_wire_call(call, payload, codec)
    actual_out = _invoke_maybe_async(ad.step, driver, wcall, view)
    try: sr = om.step_action(state, call, witnesses)
    except Exception as exc:
        if type(exc).__name__ == "SpecChooseWitnessError": raise _RunnerDiagError("E506", f"{hint}{exc}") from exc
        raise
    commit(_get(sr, "created_queue", "createdQueue"))
    aname = _get(call, "action")
    rtype = (payload.get("actionResultTypes") or {}).get(aname)
    exp_out = _get(sr, "outcome")
    if not _outcomes_equal(om, actual_out, exp_out, rtype, codec):
        raise _RunnerDiagError("E506", f"{hint}Adapter '{ad.name}' outcome mismatch on '{aname}': expected {_to_json_safe(exp_out)!r}, got {_to_json_safe(actual_out)!r}.")
    next_st = _get(sr, "next_state", "nextState")
    if callable(ad.project):
        proj = _invoke_maybe_async(ad.project, driver, handles.as_query_handles())
        if not _proj_equal(om, proj, next_st, payload):
            exp_p = _to_json_safe({"entities": _get(next_st, "entities"), "state": _get(next_st, "state")})
            raise _RunnerDiagError("E506", f"{hint}Adapter '{ad.name}' projected state mismatch after '{aname}': expected {exp_p!r}, got {_to_json_safe(proj)!r}.")
    return sr

def _replay_trace_fails(om, ad: _AdapterProxy, atom_init, trace_calls: list, payload: dict, codec: dict) -> bool:
    s0 = om.create_initial_state(atom_init) if atom_init is not None else om.create_initial_state()
    handles, driver, active, cur = HandleTable(), None, False, s0
    try:
        driver = _call_init(ad, _get(s0, "atoms"), handles.create_init_handles(s0), _get(s0, "imported"))
        handles.finalize_init(s0); active = True
        mem = om.init_law_memory(s0)
        if om.check_initial_laws(s0, mem, {"adapter": ad.name}) is not None: return False
        for c in trace_calls:
            if not om.can_run_action(cur, c): return False
            sr = _exec_verified_step(om, ad, driver, cur, handles, c, payload, codec)
            nxt = _get(sr, "next_state", "nextState"); mem = om.advance_law_memory(cur, mem, c, nxt, _get(sr, "outcome"))
            if om.check_step_laws(cur, c, nxt, _get(sr, "outcome"), mem, {"adapter": ad.name}) is not None: return True
            cur = nxt
        return False
    except _RunnerDiagError as err: return err.code == "E506"
    except Exception: return False
    finally:
        if active and callable(ad.teardown):
            try: _invoke_maybe_async(ad.teardown, driver)
            except Exception: pass

def _shrink_adapter_trace(om, ad: _AdapterProxy, atom_init, trace_calls: list, payload: dict, codec: dict) -> list:
    cur, changed = list(trace_calls), True
    while changed and len(cur) > 1:
        changed = False
        for i in range(len(cur)):
            cand = cur[:i] + cur[i + 1:]
            if _replay_trace_fails(om, ad, atom_init, cand, payload, codec):
                cur, changed = cand, True; break
    return [_to_json_safe(c) for c in cur]

def _run_adapter_model_tests(om, ad_cfg: dict, payload: dict, hits: dict, diags: list) -> int:
    area, sf, span, ws = payload["areaName"], payload["specFile"], payload["areaSpan"], payload["workspaceRoot"]
    codec, ver = payload["codec"], payload["verification"]
    ov = (ver.get("adapters") or {}).get(ad_cfg["name"]) or {}
    runs, max_steps, seed = int(ov.get("fc_runs", ver["fc_runs"])), int(ov.get("fc_max_steps", ver["fc_max_steps"])), int(ov.get("fc_seed", ver["fc_seed"]))
    try: ad = _AdapterProxy(_load_python_symbol(ws, sf, ad_cfg["modulePath"], ad_cfg["exportName"]), ad_cfg["name"])
    except _RunnerDiagError as err: diags.append(_diag(err.code, sf, ad_cfg["span"], err.message, area)); return 0
    rng, ran, traces = random.Random(seed), 0, (payload.get("exampleTraces") or [])
    for r in range(runs):
        ran += 1; atom_init = ad.atoms() if callable(ad.atoms) else (ad.atoms if isinstance(ad.atoms, dict) else None)
        s0 = om.create_initial_state(atom_init) if atom_init is not None else om.create_initial_state()
        handles = HandleTable(); driver = None; active = False; raw_calls = []
        try:
            driver = _call_init(ad, _get(s0, "atoms"), handles.create_init_handles(s0), _get(s0, "imported"))
            handles.finalize_init(s0); active = True
            mem = om.init_law_memory(s0)
            if (f0 := om.check_initial_laws(s0, mem, {"adapter": ad.name, "hits": hits})) is not None:
                diags.append(_diag("E506", sf, ad_cfg["span"], f"Adapter '{ad.name}' initial law '{_get(f0, 'law')}' failed: {_to_json_safe(_get(f0, 'witness'))}", area)); break
            cur, prefix = s0, (traces[r] if r < len(traces) else [])
            for step_i in range(max_steps):
                if step_i < len(prefix):
                    pcall = om.ActionCall(action=prefix[step_i]["action"], args=prefix[step_i].get("args") or {}) if hasattr(om, "ActionCall") else prefix[step_i]
                    call = pcall if om.can_run_action(cur, pcall) else _sample_action_call(om, cur, rng, payload)
                else: call = _sample_action_call(om, cur, rng, payload)
                if call is None: break
                raw_calls.append(call)
                sr = _exec_verified_step(om, ad, driver, cur, handles, call, payload, codec, hint=f"Run {r} step {step_i}: ")
                next_st = _get(sr, "next_state", "nextState")
                mem = om.advance_law_memory(cur, mem, call, next_st, _get(sr, "outcome"))
                if (lf := om.check_step_laws(cur, call, next_st, _get(sr, "outcome"), mem, {"adapter": ad.name, "hits": hits})) is not None:
                    shrunk = _shrink_adapter_trace(om, ad, atom_init, raw_calls, payload, codec)
                    diags.append(_diag("E506", sf, ad_cfg["span"], f"Adapter '{ad.name}' law '{_get(lf, 'law')}' failed at step {step_i} (witness={shrunk}): {_to_json_safe(_get(lf, 'witness'))}", area)); return ran
                cur = next_st
        except _RunnerDiagError as err:
            msg = f"{err.message} (witness={_shrink_adapter_trace(om, ad, atom_init, raw_calls, payload, codec)})" if err.code == "E506" and raw_calls else err.message
            diags.append(_diag(err.code, sf, ad_cfg["span"], msg, area)); break
        except Exception as exc:
            diags.append(_diag("E506", sf, ad_cfg["span"], f"Adapter '{ad.name}' runtime error: {exc}", area)); break
        finally:
            if active and callable(ad.teardown):
                try: _invoke_maybe_async(ad.teardown, driver)
                except Exception: pass
    return ran

def _run_twin_adapters(om, ad_cfgs: list, payload: dict, diags: list) -> int:
    if len(ad_cfgs) < 2: return 0
    area, sf, ws, codec, ver = payload["areaName"], payload["specFile"], payload["workspaceRoot"], payload["codec"], payload["verification"]
    try: ads = [_AdapterProxy(_load_python_symbol(ws, sf, c["modulePath"], c["exportName"]), c["name"]) for c in ad_cfgs]
    except _RunnerDiagError as err: diags.append(_diag(err.code, sf, ad_cfgs[0]["span"], err.message, area)); return 0
    rng, runs, max_steps, ran = random.Random(int(ver["fc_seed"]) + 101), min(int(ver["fc_runs"]), 40), int(ver["fc_max_steps"]), 0
    base_ad = ads[0]
    for peer in ads[1:]:
        for r in range(runs):
            ran += 1; s0 = om.create_initial_state(); h1, h2 = HandleTable(), HandleTable(); d1 = d2 = None; a1 = a2 = False
            try:
                d1 = _call_init(base_ad, _get(s0, "atoms"), h1.create_init_handles(s0), _get(s0, "imported")); h1.finalize_init(s0); a1 = True
                d2 = _call_init(peer, _get(s0, "atoms"), h2.create_init_handles(s0), _get(s0, "imported")); h2.finalize_init(s0); a2 = True
                cur = s0
                for si in range(max_steps):
                    if (call := _sample_action_call(om, cur, rng, payload)) is None: break
                    sr1 = _exec_verified_step(om, base_ad, d1, cur, h1, call, payload, codec, hint=f"Twin[{base_ad.name}] step {si}: ")
                    sr2 = _exec_verified_step(om, peer, d2, cur, h2, call, payload, codec, hint=f"Twin[{peer.name}] step {si}: ")
                    if not _outcomes_equal(om, _get(sr1, "outcome"), _get(sr2, "outcome"), None, codec):
                        raise _RunnerDiagError("E506", f"Twin divergence '{base_ad.name}' vs '{peer.name}' on '{_get(call, 'action')}' at step {si}.")
                    cur = _get(sr1, "next_state", "nextState")
            except _RunnerDiagError as err: diags.append(_diag(err.code, sf, ad_cfgs[0]["span"], err.message, area)); break
            finally:
                for active, ad, drv in ((a1, base_ad, d1), (a2, peer, d2)):
                    if active and callable(ad.teardown):
                        try: _invoke_maybe_async(ad.teardown, drv)
                        except Exception: pass
    return ran

def _replay_witnesses(om, witnesses: list, ad_cfgs: list, payload: dict, diags: list) -> int:
    area, sf, span, ws, codec = payload["areaName"], payload["specFile"], payload["areaSpan"], payload["workspaceRoot"], payload["codec"]
    ads = []
    for c in ad_cfgs:
        try: ads.append(_AdapterProxy(_load_python_symbol(ws, sf, c["modulePath"], c["exportName"]), c["name"]))
        except _RunnerDiagError as err: diags.append(_diag(err.code, sf, c["span"], err.message, area))
    ran = 0
    for wf in witnesses:
        tr, wpath = _revive_json(wf["trace"]), wf["path"]
        targets = ads if ads else [None]
        for ad in targets:
            ran += 1; s0 = _apply_witness_initial_state(om, om.create_initial_state(tr.get("bounds")), tr, payload)
            custom = bool(tr.get("initialState") or tr.get("atomFields") or tr.get("imported"))
            handles, driver, active = HandleTable(), None, False
            try:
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
                    if stp.get("kind") == "query" or stp.get("query") is not None:
                        qn = stp.get("query") or stp.get("action") or ""
                        qc = om.QueryCall(query=qn, args=stp.get("args") or {}) if hasattr(om, "QueryCall") else {"query": qn, "args": stp.get("args") or {}}
                        if not hasattr(om, "can_run_query") or not om.can_run_query(cur, qc): raise _RunnerDiagError("E506", f"Witness '{wpath}' step {i}: query '{qn}' disabled.")
                        qo = om.run_query(cur, qc)
                        if stp.get("expectedOutcome") is not None and not om.canon_eq(qo, stp["expectedOutcome"]):
                            raise _RunnerDiagError("E506", f"Witness '{wpath}' step {i}: query outcome mismatch.")
                        if ad is not None and callable(ad.query):
                            aqo = _invoke_maybe_async(ad.query, driver, {"query": qn, "args": stp.get("args") or {}}, handles.as_query_handles())
                            if not om.canon_eq(aqo, qo): raise _RunnerDiagError("E506", f"Witness '{wpath}' step {i}: adapter query diverged.")
                        continue
                    an = stp.get("action") or ""
                    call = om.ActionCall(action=an, args=stp.get("args") or {}) if hasattr(om, "ActionCall") else {"action": an, "args": stp.get("args") or {}}
                    if not om.can_run_action(cur, call): raise _RunnerDiagError("E506", f"Witness '{wpath}' step {i}: action '{an}' disabled.")
                    sr = _exec_verified_step(om, ad, driver, cur, handles, call, payload, codec, stp.get("witnesses"), f"Witness '{wpath}' step {i}: ") if ad else om.step_action(cur, call, stp.get("witnesses"))
                    if stp.get("expectedOutcome") is not None and not _outcomes_equal(om, _get(sr, "outcome"), stp["expectedOutcome"], None, codec):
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
    diags, crashes, tests_run, resolved_w411, hits = [], [], 0, [], {}
    try:
        om = importlib.import_module(payload["oracleModuleName"])
        area, sf, span, ver, codec, repro_mode = payload["areaName"], payload["specFile"], payload["areaSpan"], payload["verification"], payload["codec"], payload.get("reproMode")
        ad_cfgs = payload.get("adapters") or []
        if repro_mode == "binds-example-only":
            ran_b, resolved_w411 = _run_binds_repro_suite(om, payload, codec, area, sf, diags)
            tests_run += ran_b
        elif repro_mode != "witness-only":
            tests_run += _run_binds_schema_checks(om, payload.get("schemas") or [], codec, int(ver["fc_seed"]), payload["workspaceRoot"], sf, area, diags)
            bound_fns = _load_binds_fns(payload.get("bindsFns") or [], codec, om, payload["workspaceRoot"], sf, area, diags)
            ex_ran, resolved_w411 = _run_external_examples(om, payload.get("externalExamples") or [], bound_fns, area, sf, diags)
            tests_run += ex_ran
        if repro_mode not in ("witness-only", "binds-example-only"):
            tests_run += _run_laws(om, area, sf, span, int(ver["fc_runs"]), int(ver["fc_seed"]), len(payload.get("bindsFns") or []) > 0, hits, diags)
        if repro_mode != "binds-example-only":
            tests_run += _replay_witnesses(om, payload.get("witnesses") or [], ad_cfgs, payload, diags)
        if repro_mode not in ("witness-only", "binds-example-only"):
            for ad_cfg in ad_cfgs: tests_run += _run_adapter_model_tests(om, ad_cfg, payload, hits, diags)
            if ver.get("concurrency"):
                for ad_cfg in ad_cfgs: tests_run += _run_adapter_concurrency_tests(om, ad_cfg, payload, diags)
            tests_run += _run_twin_adapters(om, ad_cfgs, payload, diags)
            if ad_cfgs:
                for cl in (getattr(om, "CONDITIONAL_LAWS", ()) or ()):
                    if _get(cl, "mode") == "reachable" and hits.get(_get(cl, "name"), 0) == 0:
                        diags.append(_diag("W406", sf, span, f"Conditional law '{_get(cl, 'name')}' (reachable) was never satisfied.", area))
    except Exception as exc: crashes.append(f"{type(exc).__name__}: {exc}")
    sys.stdout.write(json.dumps({"diagnostics": diags, "crashes": crashes, "testsRun": tests_run, "resolvedW411Examples": resolved_w411}))
`;
