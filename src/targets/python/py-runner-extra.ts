/**
 * Embedded Python 3.12+ script for external examples, pure/any/unbound-reachable laws,
 * custom-state witness replay, 2-way concurrency linearizability, and runner entrypoint.
 */
export const PY_RUNNER_EXTRA_SCRIPT: string = `import threading, concurrent.futures

def _canon_div(a: int, b: int) -> int: q = abs(a) // abs(b); return -q if (a < 0) ^ (b < 0) else q
def _eval_ir(e: dict, env: dict, st_obj, om, bfns: dict):
    k = e["kind"]
    if k == "unit": return None
    if k in ("bool", "string"): return e["value"]
    if k == "int": return int(e["value"]["$int"]) if isinstance(e.get("value"), dict) else int(e["raw"])
    if k == "none": return _from_wire(None, e.get("type"), {}, om)
    if k in ("local", "self"): return env[e["name"]] if k == "local" else env.get("self")
    if k in ("labeled", "paren"): return _eval_ir(e.get("expr") or e.get("inner"), env, st_obj, om, bfns)
    if k == "state_field": return _get(st_obj.state, e["field"])
    if k == "tuple_proj": return _eval_ir(e["target"], env, st_obj, om, bfns)[e["index"]]
    if k == "field":
        t, fn, tk = _eval_ir(e["target"], env, st_obj, om, bfns), e["field"], e.get("targetKind")
        if tk == "atom": return _get(_get(st_obj, "atom_fields", "atomFields", default={}).get(e.get("targetName"), {}).get(t, {}), fn)
        return _get(_get(st_obj.entities, e.get("targetName"), default={}).get(t, {}), fn) if tk == "entity" else _get(_extract_dict(t), fn)
    if k == "record_lit": return _from_wire({f["name"]: _eval_ir(f["value"], env, st_obj, om, bfns) for f in e["fields"]}, e["type"], {}, om)
    if k == "record_update": return _from_wire({**_extract_dict(_eval_ir(e["target"], env, st_obj, om, bfns)), **{f["name"]: _eval_ir(f["value"], env, st_obj, om, bfns) for f in e["fields"]}}, e["type"], {}, om)
    if k in ("list_lit", "tuple_lit", "set_lit"):
        xs = tuple(_eval_ir(x, env, st_obj, om, bfns) for x in e["elements"]); return om.canon_sort(xs) if (k == "set_lit" and hasattr(om, "canon_sort")) else xs
    if k == "unary": v = _eval_ir(e["operand"], env, st_obj, om, bfns); return (not v) if e["op"] == "not" else (-v)
    if k == "if": return _eval_ir(e["thenExpr"] if _eval_ir(e["cond"], env, st_obj, om, bfns) else e["elseExpr"], env, st_obj, om, bfns)
    if k == "let": return _eval_ir(e["body"], {**env, e["name"]: _eval_ir(e["value"], env, st_obj, om, bfns)}, st_obj, om, bfns)
    if k == "binary":
        op = e["op"]
        if op in ("and", "or", "implies"):
            lv = bool(_eval_ir(e["left"], env, st_obj, om, bfns))
            if op == "and": return lv and bool(_eval_ir(e["right"], env, st_obj, om, bfns))
            return (lv or bool(_eval_ir(e["right"], env, st_obj, om, bfns))) if op == "or" else ((not lv) or bool(_eval_ir(e["right"], env, st_obj, om, bfns)))
        l, r, ceq = _eval_ir(e["left"], env, st_obj, om, bfns), _eval_ir(e["right"], env, st_obj, om, bfns), getattr(om, "canon_eq", lambda a, b: a == b)
        ops = {"==": lambda: bool(ceq(l, r)), "!=": lambda: not bool(ceq(l, r)), "<": lambda: l < r, "<=": lambda: l <= r, ">": lambda: l > r, ">=": lambda: l >= r,
               "+": lambda: l + r, "-": lambda: l - r, "*": lambda: l * r, "/": lambda: _canon_div(l, r), "%": lambda: l - _canon_div(l, r) * r,
               "in": lambda: any(ceq(l, x) for x in r), "not_in": lambda: not any(ceq(l, x) for x in r)}
        if op in ops: return ops[op]()
    if k == "ctor_ref": return om.CanonVariant(e["memberOrVariant"], ()) if e["ctorKind"] == "union_nullary" else _from_wire(e["memberOrVariant"], e["type"], {}, om)
    if k in ("builtin", "call"):
        bn, tk = (e["name"], "builtin") if k == "builtin" else (e["target"]["name"], e["target"]["kind"])
        args = [_eval_ir(a, env, st_obj, om, bfns) for a in e["args"]]
        if tk == "binds_fn":
            if bn not in bfns: raise _RunnerDiagError("E401", f"External binds fn '{bn}' is not bound.")
            return bfns[bn](*args)
        if tk == "union_variant": return om.CanonVariant(bn, tuple(args))
        if tk in ("rule", "grid", "query"):
            internal_fn = getattr(om, f"fn_{tk}_{bn}", None) or getattr(om, f"rule_{bn}", None) or getattr(om, f"fn_{bn}", None)
            if internal_fn is not None:
                return internal_fn(om.EvalCtx(state=st_obj) if hasattr(om, "EvalCtx") else st_obj, *args) if (e["target"].get("isStateReader") or tk == "query") else internal_fn(*args)
            exp_fn = getattr(om, bn, None)
            if exp_fn is None: raise _RunnerDiagError("E401", f"Callable '{bn}' not found on oracle.")
            return exp_fn(st_obj, *args) if (e["target"].get("isStateReader") or tk == "query") else exp_fn(*args)
        bmap = {"ok": lambda: om.ok(args[0]), "err": lambda: om.err(args[0]), "is_ok": lambda: bool(getattr(args[0], "ok", True)),
                "is_err": lambda: not bool(getattr(args[0], "ok", True)), "len": lambda: len(args[0]), "size": lambda: len(args[0]), "count": lambda: len(args[0]),
                "is_empty": lambda: len(args[0]) == 0, "concat": lambda: tuple(args[0]) + tuple(args[1]), "concat_str": lambda: str(args[0]) + str(args[1]),
                "trim": lambda: str(args[0]).strip(), "lower_ascii": lambda: str(args[0]).lower(), "upper_ascii": lambda: str(args[0]).upper(),
                "contains": lambda: args[1] in args[0], "timestamp_of": lambda: int(args[0]), "duration_of": lambda: int(args[0]), "ticks_of": lambda: int(args[0]),
                "unwrap_or": lambda: args[1] if _is_none(args[0]) else (_get(args[0], "value") if _is_some(args[0]) else args[0]),
                "some": lambda: om.canon_some(args[0]) if (isinstance(e.get("type"), dict) and e["type"].get("boxed") and hasattr(om, "canon_some")) else args[0]}
        if bn in bmap: return bmap[bn]()
    raise _RunnerDiagError("E401", f"Unsupported expression '{k}' in external example.")

def _run_external_examples(oracle_mod, ext_examples: list, bound_fns: dict, area: str, spec_file: str, diags: list) -> tuple[int, list[str]]:
    ran, resolved = 0, []
    for ex in ext_examples:
        ran += 1; ex_name, ex_span, state, env, ok_flag = ex["name"], ex["span"], oracle_mod.create_initial_state(), {}, True
        try:
            for g in ex.get("givens", []): env[g["name"]] = _eval_ir(g["value"], env, state, oracle_mod, bound_fns) if g["kind"] == "assigned" else _sample_fallback(g["type"], oracle_mod, random.Random(42))
            for st_item in ex.get("stmts", []):
                sk = st_item["kind"]
                if sk == "let": env[st_item["name"]] = _eval_ir(st_item["value"], env, state, oracle_mod, bound_fns)
                elif sk == "step":
                    args = [_eval_ir(a, env, state, oracle_mod, bound_fns) for a in st_item["args"]]
                    pnames, is_q = st_item.get("paramNames") or [f"arg{i}" for i in range(len(args))], st_item["callableKind"] == "query"
                    arg_dict = dict(zip(pnames, args))
                    if is_q:
                        call = oracle_mod.QueryCall(query=st_item["actionName"], args=arg_dict) if hasattr(oracle_mod, "QueryCall") else {"query": st_item["actionName"], "args": arg_dict}
                        if not oracle_mod.can_run_query(state, call): raise _RunnerDiagError("E402", f"Query '{st_item['actionName']}' disabled in '{ex_name}'.")
                        out_val = _get(oracle_mod.run_query(state, call), "result")
                    else:
                        call = oracle_mod.ActionCall(action=st_item["actionName"], args=arg_dict) if hasattr(oracle_mod, "ActionCall") else {"action": st_item["actionName"], "args": arg_dict}
                        if not oracle_mod.can_run_action(state, call): raise _RunnerDiagError("E402", f"Action '{st_item['actionName']}' disabled in '{ex_name}'.")
                        sr = oracle_mod.step_action(state, call); state, out_val = _get(sr, "next_state", "nextState"), _get(_get(sr, "outcome"), "result")
                    if (b := st_item.get("bind")) is not None:
                        if b["kind"] == "plain": env[b["name"]] = out_val
                        elif b["kind"] == "ok":
                            if hasattr(out_val, "ok") and not out_val.ok: raise _RunnerDiagError("E402", f"Example '{ex_name}': expected ok, got err.")
                            env[b["name"]] = out_val.value if hasattr(out_val, "ok") else out_val
                        else:
                            if not hasattr(out_val, "ok") or out_val.ok: raise _RunnerDiagError("E401", f"Example '{ex_name}': expected err, got ok.")
                            env[b["name"]] = out_val.value
                elif sk == "expect" and _eval_ir(st_item["expr"], env, state, oracle_mod, bound_fns) is not True:
                    raise _RunnerDiagError("E401", f"Example '{ex_name}' assertion failed.")
        except _RunnerDiagError as err: ok_flag = False; diags.append(_diag(err.code, spec_file, ex_span, err.message, area))
        except Exception as exc: ok_flag = False; diags.append(_diag("E401", spec_file, ex_span, f"Example '{ex_name}' failed: {exc}", area))
        if ok_flag: resolved.append(ex_name)
    return ran, resolved

def _call_law_fn(fn, *args, opts: dict):
    params = list(inspect.signature(fn).parameters.values())
    if any(p.name == "options" for p in params): return fn(*args, options=opts)
    return fn(*args, **opts) if any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params) else (fn(*args, opts) if len(params) > len(args) else fn(*args))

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

def _run_laws(om, payload: dict, hits: dict, diags: list) -> tuple[int, list]:
    area, sf, span, ver = payload["areaName"], payload["specFile"], payload["areaSpan"], payload["verification"]
    fc_runs, max_steps, seed, l_spans = int(ver["fc_runs"]), int(ver["fc_max_steps"]), int(ver["fc_seed"]), (payload.get("lawSpans") or {})
    ran, opts = 0, {"seed": seed, "num_runs": fc_runs, "hits": hits}
    if callable(pure_fn := getattr(om, "check_pure_laws", None)):
        ran += 1
        if (fail := _call_law_fn(pure_fn, opts=opts)) is not None:
            ln = _get(fail, "law", default="pure")
            diags.append(_diag("E506", sf, l_spans.get(ln, span), f"Pure law '{ln}' failed: {_to_json_safe(_get(fail, 'witness', default={}))}", area))
    any_states = _collect_reachable_states(om, payload, fc_runs, max_steps, seed)
    if callable(any_fn := getattr(om, "check_any_laws", None)):
        ran += 1
        if (fail := _call_law_fn(any_fn, any_states, opts=opts)) is not None:
            ln = _get(fail, "law", default="any")
            diags.append(_diag("E506", sf, l_spans.get(ln, span), f"Any-state law '{ln}' failed: {_to_json_safe(_get(fail, 'witness', default={}))}", area))
    for cl in (getattr(om, "CONDITIONAL_LAWS", ()) or ()):
        if _get(cl, "mode") in ("pure", "any") and not (_get(cl, "adapters") or []) and hits.get(_get(cl, "name"), 0) == 0:
            ln = _get(cl, "name"); diags.append(_diag("W406", sf, l_spans.get(ln, span), f"Conditional law '{ln}' ({_get(cl, 'mode')}) had 0 antecedent hits across {fc_runs} runs.", area))
    return ran, any_states

def _oracle_trace_fails(om, s0, calls: list) -> bool:
    cur, mem = s0, om.init_law_memory(s0)
    if om.check_initial_laws(cur, mem, {}) is not None: return True
    for c in calls:
        if not om.can_run_action(cur, c): return False
        sr = om.step_action(cur, c); nxt = _get(sr, "next_state", "nextState"); mem = om.advance_law_memory(cur, mem, c, nxt, _get(sr, "outcome"))
        if om.check_step_laws(cur, c, nxt, _get(sr, "outcome"), mem, {}) is not None: return True
        cur = nxt
    return False

def _run_unbound_reachable_laws(om, payload: dict, hits: dict, diags: list) -> int:
    if (payload.get("adapters") or []) or not payload.get("hasUnboundReachableLaws"): return 0
    area, sf, span, ver = payload["areaName"], payload["specFile"], payload["areaSpan"], payload["verification"]
    runs, max_steps, seed, l_spans = max(1, int(ver["fc_runs"])), max(1, int(ver["fc_max_steps"])), int(ver["fc_seed"]), (payload.get("lawSpans") or {})
    rng, ran, traces, lcg = random.Random(seed), 0, (payload.get("exampleTraces") or []), getattr(om, "_LcgRng", None)
    for r in range(runs):
        ran += 1
        s0 = om.create_initial_state() if r == 0 else (om.sample_valid_world(lcg(seed + r * 97)) if callable(getattr(om, "sample_valid_world", None)) and lcg else om.create_initial_state())
        mem, cur, raw_calls = om.init_law_memory(s0), s0, []
        if (f0 := om.check_initial_laws(s0, mem, {"hits": hits})) is not None:
            ln = _get(f0, "law")
            diags.append(_diag("E506", sf, l_spans.get(ln, span), f"Reachable initial law '{ln}' failed: {_to_json_safe(_get(f0, 'witness'))}", area)); return ran
        prefix = traces[r] if r < len(traces) else []
        for si in range(max_steps):
            call = (om.ActionCall(action=prefix[si]["action"], args=prefix[si].get("args") or {}) if hasattr(om, "ActionCall") else prefix[si]) if si < len(prefix) else None
            if call is None or not om.can_run_action(cur, call): call = _sample_action_call(om, cur, rng, payload, True)
            if call is None: break
            raw_calls.append(call)
            try: sr = om.step_action(cur, call)
            except Exception as exc:
                if type(exc).__name__ == "SpecExecutionAbortError": continue
                diags.append(_diag("E506", sf, span, f"Oracle action '{_get(call, 'action')}' aborted: {exc}", area)); return ran
            nxt = _get(sr, "next_state", "nextState"); mem = om.advance_law_memory(cur, mem, call, nxt, _get(sr, "outcome"))
            if (lf := om.check_step_laws(cur, call, nxt, _get(sr, "outcome"), mem, {"hits": hits})) is not None:
                cur_tr, ch = list(raw_calls), True
                while ch and len(cur_tr) > 1:
                    ch = False
                    for i in range(len(cur_tr)):
                        cand = cur_tr[:i] + cur_tr[i + 1:]
                        if _oracle_trace_fails(om, s0, cand): cur_tr, ch = cand, True; break
                ln = _get(lf, "law")
                diags.append(_diag("E506", sf, l_spans.get(ln, span), f"Reachable law '{ln}' failed at step {si} (trace={_to_json_safe(cur_tr)}): {_to_json_safe(_get(lf, 'witness'))}", area)); return ran
            cur = nxt
    for cl in (getattr(om, "CONDITIONAL_LAWS", ()) or ()):
        if _get(cl, "mode") == "reachable" and not (_get(cl, "adapters") or []) and hits.get(_get(cl, "name"), 0) == 0:
            ln = _get(cl, "name"); diags.append(_diag("W406", sf, l_spans.get(ln, span), f"Conditional law '{ln}' (reachable) had 0 hits across {runs} oracle runs.", area))
    return ran

def _run_adapter_any_laws(om, ad_cfgs: list, any_states: list, payload: dict, hits: dict, diags: list) -> int:
    any_meta = payload.get("anyLawsMeta") or []
    if not ad_cfgs or not any_meta or not callable(getattr(om, "check_any_laws", None)): return 0
    area, sf, ws, codec, l_spans = payload["areaName"], payload["specFile"], payload["workspaceRoot"], payload["codec"], (payload.get("lawSpans") or {})
    ran = 0
    for ad_cfg in ad_cfgs:
        ad_name = ad_cfg["name"]
        matching = [l for l in any_meta if not l["adapters"] or ad_name in l["adapters"]]
        if not matching: continue
        try: ad = _AdapterProxy(_load_python_symbol(ws, sf, ad_cfg["modulePath"], ad_cfg["exportName"]), ad_name)
        except _RunnerDiagError: continue
        if not callable(ad.hydrate) or not callable(ad.project):
            for l in matching:
                if ad_name in l["adapters"]: diags.append(_diag("E510", sf, l_spans.get(l["name"], ad_cfg["span"]), f"Law '{l['name']}' targets adapter '{ad.name}', which is missing hydrate() or project().", area))
            continue
        proj_states = []
        try:
            for st_obj in any_states[:min(len(any_states), 12)]:
                ran += 1; handles, driver, active = HandleTable(), None, False
                try:
                    driver = _invoke_maybe_async(ad.hydrate, st_obj, handles.create_init_handles(st_obj)); handles.finalize_hydrate(st_obj); active = True
                    proj = _invoke_maybe_async(ad.project, driver, handles.as_query_handles())
                    if not _proj_equal(om, proj, st_obj, payload, codec):
                        raise _RunnerDiagError("E506", f"Adapter '{ad.name}' hydrate/project round-trip mismatch.")
                    proj_states.append(st_obj)
                finally:
                    if active and callable(ad.teardown):
                        try: _invoke_maybe_async(ad.teardown, driver)
                        except Exception: pass
            if (fail := om.check_any_laws(proj_states, {"adapter": ad.name, "hits": hits})) is not None:
                ln = _get(fail, "law", default="any")
                diags.append(_diag("E506", sf, l_spans.get(ln, ad_cfg["span"]), f"Any-state law '{ln}' failed on adapter '{ad.name}': {_to_json_safe(_get(fail, 'witness', default={}))}", area))
        except _RunnerDiagError as err: diags.append(_diag(err.code, sf, ad_cfg["span"], err.message, area))
        except Exception as exc: diags.append(_diag("E506", sf, ad_cfg["span"], f"Adapter '{ad.name}' any-law error: {exc}", area))
    return ran

def _try_linear_order(om, ad: _AdapterProxy, driver, base_h: HandleTable, pre_s, c1, o1, v1, oq1, c2, o2, v2, oq2, payload: dict, codec: dict) -> bool:
    rt = payload.get("actionResultTypes") or {}
    try: sa = om.step_action(pre_s, c1, v1)
    except Exception: return False
    cqa = tuple(_get(sa, "created_queue", "createdQueue") or ())
    if len(oq1) != len(cqa) or any(obs[0] != _parse_handle_kind(qh) for obs, qh in zip(oq1, cqa)): return False
    if not _outcomes_equal(om, o1, _get(sa, "outcome"), rt.get(_get(c1, "action")), codec): return False
    nxt_a = _get(sa, "next_state", "nextState")
    if not om.can_run_action(nxt_a, c2): return False
    try: sb = om.step_action(nxt_a, c2, v2)
    except Exception: return False
    cqb = tuple(_get(sb, "created_queue", "createdQueue") or ())
    if len(oq2) != len(cqb) or any(obs[0] != _parse_handle_kind(qh) for obs, qh in zip(oq2, cqb)): return False
    if not _outcomes_equal(om, o2, _get(sb, "outcome"), rt.get(_get(c2, "action")), codec): return False
    tbl = base_h.clone()
    try:
        for i, qh in enumerate(cqa): tbl.bind(qh, oq1[i][2])
        for i, qh in enumerate(cqb): tbl.bind(qh, oq2[i][2])
    except _RunnerDiagError: return False
    proj = _invoke_maybe_async(ad.project, driver, tbl.as_query_handles())
    return _proj_equal(om, proj, _get(sb, "next_state", "nextState"), payload, codec)

def _run_concurrency_tests(om, ad_cfgs: list, payload: dict, diags: list) -> int:
    if not payload.get("concurrency") or not ad_cfgs: return 0
    area, sf, ws, codec, ver = payload["areaName"], payload["specFile"], payload["workspaceRoot"], payload["codec"], payload["verification"]
    runs, max_steps, seed = min(int(ver["fc_runs"]), 20), min(int(ver["fc_max_steps"]), 6), int(ver["fc_seed"]) + 59
    rng, ran = random.Random(seed), 0
    for ad_cfg in ad_cfgs:
        try: ad = _AdapterProxy(_load_python_symbol(ws, sf, ad_cfg["modulePath"], ad_cfg["exportName"]), ad_cfg["name"])
        except _RunnerDiagError as err: diags.append(_diag(err.code, sf, ad_cfg["span"], err.message, area)); continue
        if not callable(ad.hydrate) or not callable(ad.project):
            diags.append(_diag("E510", sf, ad_cfg["span"], f"Adapter '{ad.name}' requires both hydrate() and project() for --concurrency verification.", area)); continue
        pre_states, pairs = _collect_reachable_states(om, payload, max(4, min(runs, 10)), max_steps, seed, ad.supports_env), []
        for ps in pre_states:
            cands = [c for _ in range(12) if (c := _sample_action_call(om, ps, rng, payload, ad.supports_env)) is not None]
            for i in range(min(len(cands), 4)):
                c1, c2 = cands[i], cands[(i + 1) % len(cands)]
                for a, b in ((c1, c2), (c1, c1)):
                    try:
                        if om.can_run_action(ps, a) and om.can_run_action(_get(om.step_action(ps, a), "next_state", "nextState"), b) and om.can_run_action(ps, b) and om.can_run_action(_get(om.step_action(ps, b), "next_state", "nextState"), a):
                            pairs.append((ps, a, b))
                    except Exception: pass
        is_async = inspect.iscoroutinefunction(ad.step)
        for idx in range(min(len(pairs), runs)):
            pre_s, c1, c2 = pairs[idx % len(pairs)]; ran += 1; base_h, driver, active = HandleTable(), None, False
            try:
                driver = _invoke_maybe_async(ad.hydrate, pre_s, base_h.create_init_handles(pre_s)); base_h.finalize_hydrate(pre_s); active = True
                v1, w1, _, oq1 = base_h.begin_step(pre_s, None, True); v2, w2, _, oq2 = base_h.begin_step(pre_s, None, True)
                wc1, wc2 = _to_wire_call(c1, payload, codec), _to_wire_call(c2, payload, codec)
                if is_async:
                    async def _both(): return await asyncio.gather(ad.step(driver, wc1, v1), ad.step(driver, wc2, v2))
                    o1, o2 = _get_runner_loop().run_until_complete(_both())
                else:
                    bar = threading.Barrier(2)
                    def _sync_step(wc, vw): bar.wait(timeout=5); return ad.step(driver, wc, vw)
                    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as ex:
                        f1, f2 = ex.submit(_sync_step, wc1, v1), ex.submit(_sync_step, wc2, v2)
                        o1, o2 = f1.result(), f2.result()
                if not (_try_linear_order(om, ad, driver, base_h, pre_s, c1, o1, w1, oq1, c2, o2, w2, oq2, payload, codec) or _try_linear_order(om, ad, driver, base_h, pre_s, c2, o2, w2, oq2, c1, o1, w1, oq1, payload, codec)):
                    raise _RunnerDiagError("E506", f"Concurrent execution of ({_get(c1, 'action')}, {_get(c2, 'action')}) on adapter '{ad.name}' is not linearizable against either sequential order.")
            except _RunnerDiagError as err: diags.append(_diag(err.code, sf, ad_cfg["span"], err.message, area)); break
            except Exception as exc: diags.append(_diag("E506", sf, ad_cfg["span"], f"Concurrency error on adapter '{ad.name}': {exc}", area)); break
            finally:
                if active and callable(ad.teardown):
                    try: _invoke_maybe_async(ad.teardown, driver)
                    except Exception: pass
    return ran

def main():
    payload = json.loads(sys.stdin.read())
    for p in (payload["outGenDir"], payload["workspaceRoot"]):
        if p and p not in sys.path: sys.path.insert(0, p)
    diags, crashes, tests_run, resolved_w411, hits = [], [], 0, [], {}
    try:
        _install_fresh_source_loader(payload["outGenDir"], payload["workspaceRoot"])
        om = importlib.import_module(payload["oracleModuleName"])
        if _is_under_fresh_roots(getattr(om, "__file__", None)): om = importlib.reload(om)
        area, sf, ver, ad_cfgs = payload["areaName"], payload["specFile"], payload["verification"], (payload.get("adapters") or [])
        if payload.get("onlyWitnesses"):
            tests_run += _replay_witnesses(om, payload.get("witnesses") or [], ad_cfgs, payload, diags)
        elif (only_ex := payload.get("onlyExampleName")):
            bound_fns = _load_binds_fns(payload.get("bindsFns") or [], payload["codec"], om, payload["workspaceRoot"], sf, area, diags)
            exs = [ex for ex in (payload.get("externalExamples") or []) if ex["name"] == only_ex]
            ex_ran, resolved_w411 = _run_external_examples(om, exs, bound_fns, area, sf, diags)
            tests_run += ex_ran + _run_schema_repro_samples(payload.get("schemaReproSamples") or [], payload["workspaceRoot"], sf, area, diags)
        else:
            tests_run += _run_binds_schema_checks(om, payload.get("schemas") or [], payload["codec"], int(ver["fc_seed"]), payload["workspaceRoot"], sf, area, diags)
            bound_fns = _load_binds_fns(payload.get("bindsFns") or [], payload["codec"], om, payload["workspaceRoot"], sf, area, diags)
            ex_ran, resolved_w411 = _run_external_examples(om, payload.get("externalExamples") or [], bound_fns, area, sf, diags)
            tests_run += ex_ran
            law_ran, any_states = _run_laws(om, payload, hits, diags); tests_run += law_ran
            tests_run += _run_unbound_reachable_laws(om, payload, hits, diags)
            tests_run += _replay_witnesses(om, payload.get("witnesses") or [], ad_cfgs, payload, diags)
            for ad_cfg in ad_cfgs: tests_run += _run_adapter_model_tests(om, ad_cfg, payload, diags)
            tests_run += _run_adapter_any_laws(om, ad_cfgs, any_states, payload, hits, diags)
            tests_run += _run_concurrency_tests(om, ad_cfgs, payload, diags)
            tests_run += _run_twin_adapters(om, ad_cfgs, payload, diags)
    except Exception as exc: crashes.append(f"{type(exc).__name__}: {exc}")
    finally: _close_runner_loop()
    sys.stdout.write(json.dumps({"diagnostics": diags, "crashes": crashes, "testsRun": tests_run, "resolvedW411Examples": resolved_w411}))

if __name__ == "__main__":
    main()
`;