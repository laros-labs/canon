export { buildPythonAreaCoverageReport, type PyCoverageBuildResult, type PyCoverageReportOptions } from './py-witness-out.ts';

/**
 * Embedded Python 3.12+ helpers for persistent asyncio loop, fresh source loading,
 * live query probing, unbound [reachable] laws, and hydrated [any] step/query laws.
 */
export const PY_RUNNER_EXTRA_SCRIPT: string = `_RUNNER_LOOP = None
def _get_runner_loop():
    global _RUNNER_LOOP
    if _RUNNER_LOOP is None or _RUNNER_LOOP.is_closed():
        _RUNNER_LOOP = asyncio.new_event_loop()
    return _RUNNER_LOOP
def _close_runner_loop():
    global _RUNNER_LOOP
    if _RUNNER_LOOP is not None and not _RUNNER_LOOP.is_closed():
        try: _RUNNER_LOOP.close()
        except Exception: pass
    _RUNNER_LOOP = None

_ORIG_SOURCE_GET_CODE = None
_FRESH_SOURCE_ROOTS: tuple[str, ...] = ()
def _is_under_fresh_roots(path_str: str | None) -> bool:
    if not path_str or not _FRESH_SOURCE_ROOTS: return False
    rp = str(Path(path_str).resolve())
    return any(rp == r or rp.startswith(r + os.sep) for r in _FRESH_SOURCE_ROOTS)
def _install_fresh_source_loader(gen_dir: str, ws_root: str) -> None:
    global _ORIG_SOURCE_GET_CODE, _FRESH_SOURCE_ROOTS
    import importlib.machinery
    roots = tuple(str(Path(p).resolve()) for p in (gen_dir, ws_root) if p)
    _FRESH_SOURCE_ROOTS = roots
    importlib.invalidate_caches()
    if _ORIG_SOURCE_GET_CODE is None:
        _ORIG_SOURCE_GET_CODE = importlib.machinery.SourceFileLoader.get_code
        def _fresh_get_code(self, fullname):
            if _is_under_fresh_roots(getattr(self, "path", None)):
                try: return compile(self.get_data(self.path), self.path, "exec", dont_inherit=True)
                except Exception: pass
            return _ORIG_SOURCE_GET_CODE(self, fullname)
        importlib.machinery.SourceFileLoader.get_code = _fresh_get_code

def _load_python_symbol(workspace_root: str, spec_file: str, module_path: str, export_name: str):
    ws = str(Path(workspace_root).resolve()); sdir = str(Path(spec_file).resolve().parent) if spec_file else ws
    for p in (sdir, ws):
        if p and p not in sys.path: sys.path.insert(0, p)
    is_file = module_path.startswith(("./", "../", "/")) or module_path.endswith(".py") or "/" in module_path
    try:
        if is_file:
            bases = [Path("/")] if module_path.startswith("/") else [Path(sdir), Path(ws)]
            resolved = next((tp for bd in bases for cand in [(bd / module_path).resolve()] for tp in (cand, cand.with_suffix(".py"), cand / "__init__.py") if tp.is_file()), None)
            if resolved is None: raise _RunnerDiagError("E501", f"Cannot locate Python module '{module_path}' from '{spec_file}'.")
            key, st_res = str(resolved), os.stat(resolved); sig = (st_res.st_mtime_ns, st_res.st_size)
            cached = _MOD_CACHE.get(key)
            mod = cached[1] if isinstance(cached, tuple) and len(cached) == 2 and cached[0] == sig else None
            if mod is None:
                mname = "_canon_ext_" + re.sub(r"[^A-Za-z0-9_]", "_", resolved.stem) + "_" + str(abs(hash(key)) % 1000000)
                sp = importlib.util.spec_from_file_location(mname, key)
                if sp is None or sp.loader is None: raise _RunnerDiagError("E501", f"Cannot load spec for '{resolved}'.")
                mod = importlib.util.module_from_spec(sp); sys.modules[mname] = mod; sp.loader.exec_module(mod); _MOD_CACHE[key] = (sig, mod)
        else:
            mod = importlib.import_module(module_path)
    except _RunnerDiagError: raise
    except Exception as exc: raise _RunnerDiagError("E501", f"Failed to import '{module_path}': {exc}") from exc
    if not hasattr(mod, export_name): raise _RunnerDiagError("E501", f"Module '{module_path}' does not export '{export_name}'.")
    return getattr(mod, export_name)

def _is_record_like(val) -> bool:
    return isinstance(val, dict) or (not isinstance(val, (type, list, tuple, set, frozenset, str, bytes, int, float, bool)) and val is not None and (dataclasses.is_dataclass(val) or hasattr(val, "model_dump") or hasattr(val, "__dict__") or hasattr(val, "_fields")))

def _collect_reachable_states(om, payload: dict, runs: int, max_steps: int, seed: int, allow_env: bool = True) -> list:
    rng, states = random.Random(seed), []
    svw, lcg = getattr(om, "sample_valid_world", None), getattr(om, "_LcgRng", None)
    try: states.append(om.create_initial_state())
    except Exception: pass
    if callable(svw) and lcg is not None:
        for i in range(max(4, min(runs, 16))):
            try: states.append(svw(lcg(seed + 1 + i * 97)))
            except Exception: pass
    for r in range(min(max(2, runs), 12)):
        try: cur = om.sample_initial_state(lcg(seed + r * 31)) if callable(getattr(om, "sample_initial_state", None)) and lcg else om.create_initial_state()
        except Exception: continue
        states.append(cur)
        for _ in range(min(max_steps, 6)):
            call = _sample_action_call(om, cur, rng, payload, allow_env)
            if call is None: break
            try: cur = _get(om.step_action(cur, call), "next_state", "nextState"); states.append(cur)
            except Exception: break
    return states

def _run_laws(om, payload: dict, hits: dict, diags: list, stats: dict | None = None, cov: dict | None = None, vacuous_laws: list | None = None) -> tuple[int, list]:
    area, sf, span, ver = payload["areaName"], payload["specFile"], payload["areaSpan"], payload["verification"]
    fc_runs, max_steps, seed, l_spans, l_files = int(ver["fc_runs"]), int(ver["fc_max_steps"]), int(ver["fc_seed"]), (payload.get("lawSpans") or {}), (payload.get("lawFiles") or {})
    ran, opts, pure_fail_law, pure_aborted, any_fail_law, any_aborted = 0, {"seed": seed, "num_runs": fc_runs, "hits": hits, "cov": cov}, None, False, None, False
    if callable(pure_fn := getattr(om, "check_pure_laws", None)):
        ran += 1
        try:
            if (fail := _call_law_fn(pure_fn, opts=opts)) is not None:
                pure_fail_law = _get(fail, "law", default="pure")
                diags.append(_diag("E506", l_files.get(pure_fail_law, sf), l_spans.get(pure_fail_law, span), f"Pure law '{pure_fail_law}' failed: {_to_json_safe(_get(fail, 'witness', default={}))}", area))
        except _WireDecodeError as exc: pure_aborted = True; diags.append(_diag("E403", sf, span, f"Pure law wire decode error: {exc}", area))
    any_states = _collect_reachable_states(om, payload, fc_runs, max_steps, seed)
    if stats is not None: stats["states_evaluated"] = stats.get("states_evaluated", 0) + len(any_states)
    any_meta = payload.get("anyLawsMeta") or []
    oracle_only_laws = [l["name"] for l in any_meta if not l.get("adapters")]
    if callable(any_fn := getattr(om, "check_any_laws", None)) and oracle_only_laws:
        ran += 1
        try:
            if (fail := _call_law_fn(any_fn, any_states, opts={**opts, "only_laws": oracle_only_laws})) is not None:
                any_fail_law = _get(fail, "law", default="any")
                diags.append(_diag("E506", l_files.get(any_fail_law, sf), l_spans.get(any_fail_law, span), f"Any-state law '{any_fail_law}' failed: {_to_json_safe(_get(fail, 'witness', default={}))}", area))
        except _WireDecodeError as exc: any_aborted = True; diags.append(_diag("E403", sf, span, f"Any-state law wire decode error: {exc}", area))
    pure_order = payload.get("pureLawsOrder") or [_get(cl, "name") for cl in (getattr(om, "CONDITIONAL_LAWS", ()) or ()) if _get(cl, "mode") == "pure"]
    pure_skip = set(pure_order) if pure_aborted else (set(pure_order[pure_order.index(pure_fail_law):]) if pure_fail_law in pure_order else (set(pure_order) if pure_fail_law else set()))
    any_skip = set(oracle_only_laws) if any_aborted else (set(oracle_only_laws[oracle_only_laws.index(any_fail_law):]) if any_fail_law in oracle_only_laws else (set(oracle_only_laws) if any_fail_law else set()))
    for cl in (getattr(om, "CONDITIONAL_LAWS", ()) or ()):
        mode, ln = _get(cl, "mode"), _get(cl, "name")
        if ((mode == "pure" and ln not in pure_skip) or (mode == "any" and not (_get(cl, "adapters") or []) and ln not in any_skip)) and hits.get(ln, 0) == 0:
            if vacuous_laws is not None: vacuous_laws.append({"law": ln, "runs": fc_runs, "obs": cov.get(ln) if cov is not None else None})
            else: diags.append(_diag("W406", l_files.get(ln, sf), l_spans.get(ln, span), f"Conditional law '{ln}' ({mode}) had 0 antecedent hits across {fc_runs} runs.", area))
    return ran, any_states

def _oracle_trace_fails(om, s0, calls: list) -> bool:
    cur, mem = s0, om.init_law_memory(s0)
    if om.check_initial_laws(cur, mem, {}) is not None: return True
    for c in calls:
        if not om.can_run_action(cur, c): return False
        try: sr = om.step_action(cur, c)
        except Exception as exc:
            if type(exc).__name__ == "SpecExecutionAbortError": return False
            raise
        nxt = _get(sr, "next_state", "nextState"); mem = om.advance_law_memory(cur, mem, c, nxt, _get(sr, "outcome"))
        if om.check_step_laws(cur, c, nxt, _get(sr, "outcome"), mem, {}) is not None: return True
        cur = nxt
    return False

def _run_unbound_reachable_laws(om, payload: dict, hits: dict, diags: list, cov: dict | None = None, vacuous_laws: list | None = None) -> int:
    if (payload.get("adapters") or []) or not payload.get("hasUnboundReachableLaws"): return 0
    area, sf, span, ver = payload["areaName"], payload["specFile"], payload["areaSpan"], payload["verification"]
    runs, max_steps, seed, l_spans, l_files = max(1, int(ver["fc_runs"])), max(1, int(ver["fc_max_steps"])), int(ver["fc_seed"]), (payload.get("lawSpans") or {}), (payload.get("lawFiles") or {})
    rng, ran, traces, lcg = random.Random(seed), 0, (payload.get("exampleTraces") or []), getattr(om, "_LcgRng", None)
    for r in range(runs):
        ran += 1
        s0 = om.sample_initial_state(lcg(seed + r * 97)) if (callable(getattr(om, "sample_initial_state", None)) and lcg) else om.create_initial_state()
        mem, cur, raw_calls = om.init_law_memory(s0), s0, []
        if (f0 := om.check_initial_laws(s0, mem, {"hits": hits, "cov": cov})) is not None:
            ln = _get(f0, "law")
            diags.append(_diag("E506", l_files.get(ln, sf), l_spans.get(ln, span), f"Reachable initial law '{ln}' failed: {_to_json_safe(_get(f0, 'witness'))}", area)); return ran
        prefix = traces[r] if r < len(traces) else []
        for si in range(max_steps):
            call = _decode_example_call(om, prefix[si], payload) if si < len(prefix) else None
            if call is None or not om.can_run_action(cur, call): call = _sample_action_call(om, cur, rng, payload, True)
            if call is None: break
            try: sr = om.step_action(cur, call)
            except Exception as exc:
                if type(exc).__name__ == "SpecExecutionAbortError": continue
                diags.append(_diag("E506", sf, span, f"Oracle action '{_get(call, 'action')}' aborted: {exc}", area)); return ran
            raw_calls.append(call)
            nxt = _get(sr, "next_state", "nextState"); mem = om.advance_law_memory(cur, mem, call, nxt, _get(sr, "outcome"))
            if (lf := om.check_step_laws(cur, call, nxt, _get(sr, "outcome"), mem, {"hits": hits, "cov": cov})) is not None:
                cur_tr, ch = list(raw_calls), True
                while ch and len(cur_tr) > 1:
                    ch = False
                    for i in range(len(cur_tr)):
                        cand = cur_tr[:i] + cur_tr[i + 1:]
                        if _oracle_trace_fails(om, s0, cand): cur_tr, ch = cand, True; break
                ln = _get(lf, "law")
                diags.append(_diag("E506", l_files.get(ln, sf), l_spans.get(ln, span), f"Reachable law '{ln}' failed at step {si} (trace={_to_json_safe(cur_tr)}): {_to_json_safe(_get(lf, 'witness'))}", area)); return ran
            cur = nxt
    for ht in (payload.get("hydrateTraces") or []):
        ran += 1
        tr = _revive_json(ht.get("initialTrace") or {})
        s0 = _apply_witness_initial_state(om, om.create_initial_state(tr.get("bounds")), tr, payload)
        mem, cur, raw_calls = om.init_law_memory(s0), s0, []
        if (f0 := om.check_initial_laws(s0, mem, {"hits": hits, "cov": cov})) is not None:
            ln = _get(f0, "law")
            diags.append(_diag("E506", l_files.get(ln, sf), l_spans.get(ln, span), f"Reachable initial law '{ln}' failed: {_to_json_safe(_get(f0, 'witness'))}", area)); return ran
        for si, raw_st in enumerate(ht.get("steps") or []):
            call = _decode_example_call(om, raw_st, payload)
            if call is None or not om.can_run_action(cur, call): break
            try: sr = om.step_action(cur, call)
            except Exception as exc:
                if type(exc).__name__ == "SpecExecutionAbortError": break
                diags.append(_diag("E506", sf, span, f"Oracle action '{_get(call, 'action')}' aborted: {exc}", area)); return ran
            raw_calls.append(call)
            nxt = _get(sr, "next_state", "nextState"); mem = om.advance_law_memory(cur, mem, call, nxt, _get(sr, "outcome"))
            if (lf := om.check_step_laws(cur, call, nxt, _get(sr, "outcome"), mem, {"hits": hits, "cov": cov})) is not None:
                ln = _get(lf, "law")
                diags.append(_diag("E506", l_files.get(ln, sf), l_spans.get(ln, span), f"Reachable law '{ln}' failed at hydrate step {si} (trace={_to_json_safe(raw_calls)}): {_to_json_safe(_get(lf, 'witness'))}", area)); return ran
            cur = nxt
    for cl in (getattr(om, "CONDITIONAL_LAWS", ()) or ()):
        if _get(cl, "mode") == "reachable" and not (_get(cl, "adapters") or []) and hits.get(_get(cl, "name"), 0) == 0:
            ln = _get(cl, "name")
            if vacuous_laws is not None: vacuous_laws.append({"law": ln, "runs": runs, "obs": cov.get(ln) if cov is not None else None})
            else: diags.append(_diag("W406", l_files.get(ln, sf), l_spans.get(ln, span), f"Conditional law '{ln}' (reachable) had 0 hits across {runs} oracle runs.", area))
    return ran

def _query_outcomes_equal(om, actual, expected, res_type, codec: dict) -> bool:
    exp_q, exp_res = _get(expected, "query"), _get(expected, "result", default=expected)
    act_q = _get(actual, "query")
    if exp_q is not None and act_q is not None and act_q != exp_q: return False
    act_res = actual["result"] if (isinstance(actual, dict) and "result" in actual) else (actual.result if hasattr(actual, "result") else actual)
    try: conv = _from_wire(act_res, res_type, codec, om) if res_type is not None else act_res
    except (_WireDecodeError, TypeError, ValueError): return False
    return bool(getattr(om, "canon_eq", lambda a, b: a == b)(conv, exp_res))

def _proj_to_oracle_state(om, base_st, projected, payload: dict, codec: dict):
    meta = (payload.get("stateMeta") or {}).get(payload["areaName"]) or {}
    st_types, ent_meta = (meta.get("stateTypes") or {}), (meta.get("entityTypes") or {})
    p_st = {k: (_from_wire(v, st_types.get(k), codec, om) if k in st_types else v) for k, v in _extract_dict(_get(projected, "state", default={})).items()}
    p_ent = {ek: {h: _revive_row_fields(om, ek, _extract_dict(row), ent_meta) for h, row in _extract_dict(pool).items()} for ek, pool in _extract_dict(_get(projected, "entities", default={})).items()}
    return dataclasses.replace(base_st, state=p_st, entities=p_ent) if dataclasses.is_dataclass(base_st) else om.AreaOracleState(atoms=_get(base_st, "atoms"), atom_fields=_get(base_st, "atom_fields"), entities=p_ent, next_id=_get(base_st, "next_id"), state=p_st, imported=_get(base_st, "imported"), bounds=_get(base_st, "bounds"))

def _sample_query_call(om, state, rng: random.Random, payload: dict, probed_queries: set | None = None):
    q_types = payload.get("queryArgTypes") or {}
    if probed_queries is not None and q_types:
        pending = sorted(qn for qn in q_types.keys() if qn not in probed_queries)
        for qn in pending:
            pts = q_types.get(qn) or []
            for _ in range(8):
                args = {pn: _sample_fallback(pt, om, rng, 0, state) for pn, pt in pts}
                if any(args.get(pn) is None and _unwrap_type(pt).get("kind") in ("entity", "atom", "interval") for pn, pt in pts): continue
                cand = om.QueryCall(query=qn, args=args) if hasattr(om, "QueryCall") else {"query": qn, "args": args}
                try:
                    if hasattr(om, "can_run_query") and om.can_run_query(state, cand): return cand
                except Exception: pass
    if callable(sfn := getattr(om, "sample_query_call", None)) and (lcg_cls := getattr(om, "_LcgRng", None)) is not None:
        for _ in range(8):
            try:
                cand = sfn(state, lcg_cls(rng.randint(1, (1 << 30) - 1)))
                if cand is not None and om.can_run_query(state, cand): return cand
            except Exception: pass
    qnames = list(q_types.keys()); rng.shuffle(qnames)
    for qn in qnames:
        pts = q_types.get(qn) or []
        for _ in range(8):
            args = {pn: _sample_fallback(pt, om, rng, 0, state) for pn, pt in pts}
            if any(args.get(pn) is None and _unwrap_type(pt).get("kind") in ("entity", "atom", "interval") for pn, pt in pts): continue
            cand = om.QueryCall(query=qn, args=args) if hasattr(om, "QueryCall") else {"query": qn, "args": args}
            try:
                if hasattr(om, "can_run_query") and om.can_run_query(state, cand): return cand
            except Exception: pass
    return None

def _to_wire_query_call(qcall, payload: dict, codec: dict) -> dict:
    qn, raw_args = _get(qcall, "query"), _extract_dict(_get(qcall, "args", default={}))
    pts = dict((payload.get("queryArgTypes") or {}).get(qn) or [])
    return {"query": qn, "args": {k: _to_wire(v, pts.get(k), codec) for k, v in raw_args.items()}}

def _exec_exact_live_query(om, ad: _AdapterProxy, driver, cur, handles: HandleTable, qcall, payload: dict, codec: dict, hint: str = "", stats: dict | None = None, probed_queries: set | None = None) -> bool:
    if not callable(ad.query) or qcall is None: return False
    if hasattr(om, "can_run_query") and not om.can_run_query(cur, qcall): return False
    qn = _get(qcall, "query")
    exp_q = om.run_query(cur, qcall)
    actual_q = None
    try:
        actual_q = _invoke_maybe_async(ad.query, driver, _to_wire_query_call(qcall, payload, codec), handles.as_query_handles())
    except _RunnerDiagError as qerr:
        if getattr(qerr, "qcall", None) is None: qerr.qcall = qcall
        raise
    if stats is not None: stats["queries_run"] = stats.get("queries_run", 0) + 1
    if probed_queries is not None: probed_queries.add(qn)
    q_res_type = (payload.get("queryResultTypes") or {}).get(qn)
    if not _query_outcomes_equal(om, actual_q, exp_q, q_res_type, codec):
        raise _RunnerDiagError("E506", f"{hint}Adapter '{ad.name}' query '{qn}' mismatch: expected {_to_json_safe(exp_q)}, got {_to_json_safe(actual_q)}.", qcall=qcall)
    return True

def _probe_live_query(om, ad: _AdapterProxy, driver, cur, handles: HandleTable, rng: random.Random, payload: dict, codec: dict, hint: str = "", stats: dict | None = None, probed_queries: set | None = None) -> bool:
    if not callable(ad.query) or not (payload.get("queryArgTypes") or {}): return False
    qcall = _sample_query_call(om, cur, rng, payload, probed_queries)
    return _exec_exact_live_query(om, ad, driver, cur, handles, qcall, payload, codec, hint=hint, stats=stats, probed_queries=probed_queries)

def _ad_runs_seed(ver: dict, area: str, ad_name: str, spec_name: str):
    ads = ver.get("adapters") or {}
    ov = ads.get(ad_name) or ads.get(spec_name) or {}
    ar = (ver.get("areas") or {}).get(area) or {}
    r = int(ver["cli_runs"]) if ver.get("cli_runs") is not None else int(ov.get("fc_runs", ar.get("fc_runs", ver["fc_runs"])))
    s = int(ver["cli_seed"]) if ver.get("cli_seed") is not None else int(ov.get("fc_seed", ver["fc_seed"]))
    return max(1, r), s, ov

def _run_adapter_any_laws(om, ad_cfgs: list, any_states: list, payload: dict, diags: list, stats: dict | None = None, vacuous_laws: list | None = None, law_hits: list | None = None) -> int:
    any_meta = payload.get("anyLawsMeta") or []
    if not ad_cfgs or not any_meta or not callable(getattr(om, "check_any_laws", None)): return 0
    area, sf, ws, codec, ver, l_spans, l_files = payload["areaName"], payload["specFile"], payload["workspaceRoot"], payload["codec"], payload["verification"], (payload.get("lawSpans") or {}), (payload.get("lawFiles") or {})
    q_rt, cond_names, ran = (payload.get("queryResultTypes") or {}), {_get(cl, "name") for cl in (getattr(om, "CONDITIONAL_LAWS", ()) or ()) if _get(cl, "mode") == "any"}, 0
    for ad_cfg in ad_cfgs:
        try: ad = _AdapterProxy(_load_python_symbol(ws, ad_cfg.get("specFile") or sf, ad_cfg["modulePath"], ad_cfg["exportName"]), ad_cfg["name"])
        except _RunnerDiagError: continue
        matching = [l for l in any_meta if not l["adapters"] or ad_cfg["name"] in l["adapters"] or ad.name in l["adapters"]]
        if not matching: continue
        fc_runs, seed, _ov = _ad_runs_seed(ver, area, ad.name, ad_cfg["name"])
        ad_hits, ad_cov, non_step_fail_law, non_step_aborted, runnable_non_step, runnable_step, failed_step = {}, {}, None, False, [], [], set()
        non_step, step_laws = [l for l in matching if not l.get("hasStepQuantifier")], [l for l in matching if l.get("hasStepQuantifier")]
        if non_step:
            if not callable(ad.hydrate) or not callable(ad.project):
                for l in non_step:
                    if ad_cfg["name"] in l["adapters"] or ad.name in l["adapters"]: diags.append(_diag("E510", l_files.get(l["name"], sf), l_spans.get(l["name"], ad_cfg["span"]), f"Law '{l['name']}' targets adapter '{ad.name}', which is missing hydrate() or project().", area))
            else:
                runnable_non_step.extend(l["name"] for l in non_step)
                proj_states = []
                try:
                    for st_obj in any_states[:min(len(any_states), max(1, min(fc_runs, 12)))]:
                        ran += 1; handles, driver, active = HandleTable(), None, False
                        try:
                            driver = _invoke_maybe_async(ad.hydrate, st_obj, handles.create_init_handles(st_obj)); handles.finalize_hydrate(st_obj); active = True
                            proj = _invoke_maybe_async(ad.project, driver, handles.as_query_handles())
                            if not _proj_equal(om, proj, st_obj, payload):
                                raise _RunnerDiagError("E506", f"Adapter '{ad.name}' hydrate/project round-trip mismatch.")
                            proj_states.append(_proj_to_oracle_state(om, st_obj, proj, payload, codec))
                        finally:
                            if active and callable(ad.teardown):
                                try: _invoke_maybe_async(ad.teardown, driver)
                                except Exception: pass
                    if (fail := om.check_any_laws(proj_states, {"adapter": ad.name, "hits": ad_hits, "cov": ad_cov, "num_runs": fc_runs, "seed": seed, "only_laws": [l["name"] for l in non_step]})) is not None:
                        non_step_fail_law = _get(fail, "law", default="any")
                        diags.append(_diag("E506", l_files.get(non_step_fail_law, sf), l_spans.get(non_step_fail_law, ad_cfg["span"]), f"Any-state law '{non_step_fail_law}' failed on adapter '{ad.name}': {_to_json_safe(_get(fail, 'witness', default={}))}", area))
                except _RunnerDiagError as err: non_step_aborted = True; diags.append(_diag(err.code, l_files.get(err.law or "", sf), l_spans.get(err.law or "", ad_cfg["span"]), err.message, area))
                except Exception as exc: non_step_aborted = True; diags.append(_diag("E506", sf, ad_cfg["span"], f"Adapter '{ad.name}' any-law error: {exc}", area))
        for law in step_laws:
            lname, needs_p, has_q = law["name"], bool(law.get("needsProject", True)), bool(law.get("hasQueryStep", False))
            lsf = l_files.get(lname, sf)
            if not callable(ad.hydrate) or (needs_p and not callable(ad.project)) or (has_q and not callable(ad.query)):
                if ad_cfg["name"] in law["adapters"] or ad.name in law["adapters"]:
                    miss = [m for cond, m in ((not callable(ad.hydrate), "hydrate()"), (needs_p and not callable(ad.project), "project()"), (has_q and not callable(ad.query), "query()")) if cond]
                    diags.append(_diag("E510", lsf, l_spans.get(lname, ad_cfg["span"]), f"Step law '{lname}' targets adapter '{ad.name}', which lacks required {', '.join(miss)}.", area))
                continue
            runnable_step.append(lname)
            step_states = any_states[:max(2, min(len(any_states), min(fc_runs, 6)))]
            def _make_execs(cur_ln: str, chk_p: bool):
                def _step_exec(pre_st, call, law_nm):
                    nonlocal ran
                    ran += 1; h_tbl, drv, active = HandleTable(), None, False
                    try:
                        drv = _invoke_maybe_async(ad.hydrate, pre_st, h_tbl.create_init_handles(pre_st)); h_tbl.finalize_hydrate(pre_st); active = True
                        return _exec_verified_step(om, ad, drv, pre_st, h_tbl, call, payload, codec, hint=f"Law '{law_nm}': ", check_proj=chk_p, stats=stats)
                    except _RunnerDiagError as err:
                        if err.law is None: err.law = law_nm or cur_ln
                        raise
                    finally:
                        if active and callable(ad.teardown):
                            try: _invoke_maybe_async(ad.teardown, drv)
                            except Exception: pass
                def _query_exec(st_obj, qname, qargs, law_nm):
                    nonlocal ran
                    qc = om.QueryCall(query=qname, args=qargs) if hasattr(om, "QueryCall") else {"query": qname, "args": qargs}
                    if not om.can_run_query(st_obj, qc): raise ValueError("Query disabled")
                    ran += 1; exp_q = om.run_query(st_obj, qc); h_tbl, drv, active = HandleTable(), None, False
                    try:
                        drv = _invoke_maybe_async(ad.hydrate, st_obj, h_tbl.create_init_handles(st_obj)); h_tbl.finalize_hydrate(st_obj); active = True
                        act_q = _invoke_maybe_async(ad.query, drv, _to_wire_query_call(qc, payload, codec), h_tbl.as_query_handles())
                        if stats is not None: stats["queries_run"] = stats.get("queries_run", 0) + 1
                        if not _query_outcomes_equal(om, act_q, exp_q, q_rt.get(qname), codec):
                            raise _RunnerDiagError("E506", f"Law '{law_nm}': Adapter '{ad.name}' query '{qname}' mismatch: expected {_to_json_safe(exp_q)}, got {_to_json_safe(act_q)}.", law=law_nm or cur_ln)
                        return _get(exp_q, "result")
                    except _RunnerDiagError as err:
                        if err.law is None: err.law = law_nm or cur_ln
                        raise
                    finally:
                        if active and callable(ad.teardown):
                            try: _invoke_maybe_async(ad.teardown, drv)
                            except Exception: pass
                return _step_exec, _query_exec
            se, qe = _make_execs(lname, needs_p)
            try:
                if (fail := om.check_any_laws(step_states, {"adapter": ad.name, "hits": ad_hits, "cov": ad_cov, "num_runs": fc_runs, "seed": seed, "only_laws": [lname], "step_executor": se, "query_executor": qe})) is not None:
                    failed_step.add(lname); ln = _get(fail, "law", default=lname)
                    diags.append(_diag("E506", l_files.get(ln, lsf), l_spans.get(ln, ad_cfg["span"]), f"Step law '{ln}' failed on adapter '{ad.name}': {_to_json_safe(_get(fail, 'witness', default={}))}", area))
            except _RunnerDiagError as err: failed_step.add(lname); diags.append(_diag(err.code, l_files.get(err.law or lname, lsf), l_spans.get(err.law or lname, ad_cfg["span"]), err.message, area))
            except Exception as exc: failed_step.add(lname); diags.append(_diag("E506", lsf, l_spans.get(lname, ad_cfg["span"]), f"Adapter '{ad.name}' step-law '{lname}' error: {exc}", area))
        if vacuous_laws is not None or law_hits is not None:
            non_step_skip = set(runnable_non_step) if non_step_aborted else (set(runnable_non_step[runnable_non_step.index(non_step_fail_law):]) if non_step_fail_law in runnable_non_step else (set(runnable_non_step) if non_step_fail_law else set()))
            for ln in [s for s in runnable_non_step if s not in non_step_skip] + [s for s in runnable_step if s not in failed_step]:
                if ln not in cond_names: continue
                cnt = int(ad_hits.get(ln, 0))
                if cnt > 0 and law_hits is not None:
                    law_hits.append({"law": ln, "context": "adapter_observed", "adapter": ad_cfg["name"], "hits": cnt, "runs": fc_runs})
                elif cnt == 0 and vacuous_laws is not None:
                    vacuous_laws.append({"law": ln, "runs": fc_runs, "adapter": ad.name, "obs": ad_cov.get(ln)})
    return ran

def _run_twin_adapters(om, ad_cfgs: list, payload: dict, diags: list) -> int:
    if len(ad_cfgs) < 2: return 0
    area, sf, ws, codec, ver = payload["areaName"], payload["specFile"], payload["workspaceRoot"], payload["codec"], payload["verification"]
    try: ads = [_AdapterProxy(_load_python_symbol(ws, c.get("specFile") or sf, c["modulePath"], c["exportName"]), c["name"]) for c in ad_cfgs]
    except _RunnerDiagError as err: diags.append(_diag(err.code, sf, ad_cfgs[0]["span"], err.message, area)); return 0
    r0, s0_seed, _ = _ad_runs_seed(ver, area, ads[0].name, ad_cfgs[0]["name"])
    max_steps, ran = int(ver["fc_max_steps"]), 0
    base_ad = ads[0]
    for peer_cfg, peer in zip(ad_cfgs[1:], ads[1:]):
        r1, _s1, _ = _ad_runs_seed(ver, area, peer.name, peer_cfg["name"])
        rng, runs = random.Random(s0_seed + 101), min(r0, r1)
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
`;
