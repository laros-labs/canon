/**
 * Embedded Python 3.12+ 2-way concurrency linearizability checker
 * (supporting async asyncio.gather and threaded Barrier interleavings).
 */
export const PY_RUNNER_CONCURRENCY_SCRIPT: string = `def _try_linear_order(om, ad: _AdapterProxy, driver, base_h: HandleTable, pre_s, c1, o1, v1, oq1, c2, o2, v2, oq2, payload: dict, codec: dict) -> bool:
    rt = payload.get("actionResultTypes") or {}
    if not om.can_run_action(pre_s, c1): return False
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

def _is_pair_linear_feasible(om, ps, a, b) -> bool:
    def _one(x, y):
        try: return om.can_run_action(ps, x) and om.can_run_action(_get(om.step_action(ps, x), "next_state", "nextState"), y)
        except Exception: return False
    return _one(a, b) or _one(b, a)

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
            cands = []
            for _ in range(16):
                if (c := _sample_action_call(om, ps, rng, payload, ad.supports_env)) is not None and not any(getattr(om, "canon_eq", lambda x, y: x == y)(c, x) for x in cands):
                    cands.append(c)
            for i in range(min(len(cands), 6)):
                for j in range(i, min(len(cands), 6)):
                    if _is_pair_linear_feasible(om, ps, cands[i], cands[j]):
                        pairs.append((ps, cands[i], cands[j]))
        is_async = inspect.iscoroutinefunction(ad.step)
        for idx in range(min(len(pairs), runs) if pairs else 0):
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
                    raise _RunnerDiagError("E506", f"Concurrent execution of ({_get(c1, 'action')}, {_get(c2, 'action')}) on adapter '{ad.name}' is not linearizable against any legal sequential order.")
            except _RunnerDiagError as err: diags.append(_diag(err.code, sf, ad_cfg["span"], err.message, area)); break
            except Exception as exc: diags.append(_diag("E506", sf, ad_cfg["span"], f"Concurrency error on adapter '{ad.name}': {exc}", area)); break
            finally:
                if active and callable(ad.teardown):
                    try: _invoke_maybe_async(ad.teardown, driver)
                    except Exception: pass
    return ran
`;
