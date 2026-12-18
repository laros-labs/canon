/**
 * Embedded Python 3.12+ 2-way concurrency linearizability verifier (`--concurrency`),
 * concatenated after `PY_RUNNER_CORE_SCRIPT`, `PY_RUNNER_ADAPTER_SCRIPT`, and
 * `PY_RUNNER_CONCURRENCY_HELPERS_SCRIPT`.
 */
export const PY_RUNNER_CONCURRENCY_SCRIPT: string = `class _SwitchToAsyncMode(Exception):
    pass

def _try_linear_order_core(om, base_handles: HandleTable, pre_state, first_call, first_out, first_branch: dict, second_call, second_out, second_branch: dict, payload: dict, codec: dict):
    res_types = payload.get("actionResultTypes") or {}
    try:
        step_a = om.step_action(pre_state, first_call, first_branch["witnesses"] or None)
    except Exception as exc:
        if _is_abort_err(exc):
            return None
        raise
    cq_a = _get(step_a, "created_queue", "createdQueue") or ()
    if not _verify_created_handles_order(first_branch["observed"], cq_a):
        return None
    remap_a = _build_handle_remap(first_branch["observed"], cq_a)
    res_t_a = res_types.get(_get(first_call, "action"))
    first_out_remapped = _remap_outcome(first_out, res_t_a, remap_a, codec)
    if not _outcomes_equal(om, first_out_remapped, _get(step_a, "outcome"), res_t_a, codec):
        return None
    next_a = _get(step_a, "next_state", "nextState")
    if not om.can_run_action(next_a, second_call):
        return None

    try:
        step_b = om.step_action(next_a, second_call, second_branch["witnesses"] or None)
    except Exception as exc:
        if _is_abort_err(exc):
            return None
        raise
    cq_b = _get(step_b, "created_queue", "createdQueue") or ()
    if not _verify_created_handles_order(second_branch["observed"], cq_b):
        return None
    remap_b = _build_handle_remap(second_branch["observed"], cq_b)
    res_t_b = res_types.get(_get(second_call, "action"))
    second_out_remapped = _remap_outcome(second_out, res_t_b, remap_b, codec)
    if not _outcomes_equal(om, second_out_remapped, _get(step_b, "outcome"), res_t_b, codec):
        return None

    table = base_handles.clone()
    try:
        for i, h in enumerate(cq_a):
            table.bind(h, first_branch["observed"][i][2])
        for i, h in enumerate(cq_b):
            table.bind(h, second_branch["observed"][i][2])
    except _RunnerDiagError:
        return None

    return (table, _get(step_b, "next_state", "nextState"))

def _non_linearizable_err(ad: _AdapterProxy, c1, out1, c2, out2) -> _RunnerDiagError:
    return _RunnerDiagError(
        "E506",
        f"Concurrent execution of ({_get(c1, 'action')}, {_get(c2, 'action')}) on adapter '{ad.name}' is not linearizable against either sequential order.",
        hint=f"Call 1: {_to_json_safe(c1)!r} -> {_to_json_safe(out1)!r}; Call 2: {_to_json_safe(c2)!r} -> {_to_json_safe(out2)!r}",
    )

async def _run_single_concurrent_trial_async(om, ad: _AdapterProxy, trial: tuple, payload: dict, codec: dict, schedule) -> None:
    pre_state, c1, c2 = trial
    base_handles = HandleTable()
    driver, active = None, False
    try:
        driver = await _maybe_await(ad.hydrate(pre_state, base_handles.create_init_handles(pre_state)))
        base_handles.finalize_hydrate(pre_state)
        active = True
        b1 = _make_branch_handles(base_handles, pre_state)
        b2 = _make_branch_handles(base_handles, pre_state)
        wc1 = _to_wire_call(c1, payload, codec)
        wc2 = _to_wire_call(c2, payload, codec)
        if schedule is not None:
            first_idx, d1, d2 = schedule
            async def _exec(wc, br, delay):
                for _ in range(delay):
                    await asyncio.sleep(0)
                return await _maybe_await(ad.step(driver, wc, br["handles"]))
            if first_idx == 0:
                t1 = asyncio.create_task(_exec(wc1, b1, d1))
                t2 = asyncio.create_task(_exec(wc2, b2, d2))
            else:
                t2 = asyncio.create_task(_exec(wc2, b2, d2))
                t1 = asyncio.create_task(_exec(wc1, b1, d1))
            out1, out2 = await asyncio.gather(t1, t2, return_exceptions=True)
        else:
            out1, out2 = await asyncio.gather(
                _maybe_await(ad.step(driver, wc1, b1["handles"])),
                _maybe_await(ad.step(driver, wc2, b2["handles"])),
                return_exceptions=True,
            )
        for res in (out1, out2):
            if isinstance(res, BaseException):
                raise res
        for ca, oa, ba, cb, ob, bb in ((c1, out1, b1, c2, out2, b2), (c2, out2, b2, c1, out1, b1)):
            lin = _try_linear_order_core(om, base_handles, pre_state, ca, oa, ba, cb, ob, bb, payload, codec)
            if lin is not None:
                table, exp_next = lin
                proj = await _maybe_await(ad.project(driver, table.as_query_handles()))
                if _proj_equal(om, proj, exp_next, payload):
                    return
        raise _non_linearizable_err(ad, c1, out1, c2, out2)
    finally:
        if active and callable(ad.teardown):
            try:
                await _maybe_await(ad.teardown(driver))
            except Exception:
                pass

def _run_async_batch(om, ad: _AdapterProxy, trial_plan: list, payload: dict, codec: dict) -> int:
    ran = 0
    async def _batch():
        nonlocal ran
        for trial, schedule in trial_plan:
            ran += 1
            await _run_single_concurrent_trial_async(om, ad, trial, payload, codec, schedule)
    _get_runner_loop().run_until_complete(_batch())
    return ran

def _run_single_concurrent_trial_sync(om, ad: _AdapterProxy, trial: tuple, payload: dict, codec: dict, schedule) -> None:
    pre_state, c1, c2 = trial
    base_handles = HandleTable()
    driver, active = None, False
    try:
        driver = ad.hydrate(pre_state, base_handles.create_init_handles(pre_state))
        if inspect.isawaitable(driver):
            _close_if_coro(driver)
            raise _SwitchToAsyncMode()
        base_handles.finalize_hydrate(pre_state)
        active = True
        b1 = _make_branch_handles(base_handles, pre_state)
        b2 = _make_branch_handles(base_handles, pre_state)
        wc1 = _to_wire_call(c1, payload, codec)
        wc2 = _to_wire_call(c2, payload, codec)
        barrier = threading.Barrier(2, timeout=5.0)
        d1, d2 = (schedule[1], schedule[2]) if schedule is not None else (0, 0)
        def _worker(wc, br, delay):
            barrier.wait()
            for _ in range(delay):
                time.sleep(0)
            res = ad.step(driver, wc, br["handles"])
            if inspect.isawaitable(res):
                _close_if_coro(res)
                return ("switch", None)
            return ("ok", res)
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            if schedule is not None and schedule[0] == 1:
                f2 = pool.submit(_worker, wc2, b2, d2)
                f1 = pool.submit(_worker, wc1, b1, d1)
            else:
                f1 = pool.submit(_worker, wc1, b1, d1)
                f2 = pool.submit(_worker, wc2, b2, d2)
            err = None
            k1 = k2 = "ok"
            out1 = out2 = None
            for idx, fut in ((1, f1), (2, f2)):
                try:
                    k, val = fut.result()
                    if idx == 1:
                        k1, out1 = k, val
                    else:
                        k2, out2 = k, val
                except BaseException as exc:
                    if err is None:
                        err = exc
        if err is not None:
            raise err
        if k1 == "switch" or k2 == "switch":
            raise _SwitchToAsyncMode()
        for ca, oa, ba, cb, ob, bb in ((c1, out1, b1, c2, out2, b2), (c2, out2, b2, c1, out1, b1)):
            lin = _try_linear_order_core(om, base_handles, pre_state, ca, oa, ba, cb, ob, bb, payload, codec)
            if lin is not None:
                table, exp_next = lin
                proj = ad.project(driver, table.as_query_handles())
                if inspect.isawaitable(proj):
                    _close_if_coro(proj)
                    raise _SwitchToAsyncMode()
                if _proj_equal(om, proj, exp_next, payload):
                    return
        raise _non_linearizable_err(ad, c1, out1, c2, out2)
    finally:
        if active and callable(ad.teardown):
            try:
                td = ad.teardown(driver)
                if inspect.isawaitable(td):
                    _get_runner_loop().run_until_complete(_maybe_await(td))
            except Exception:
                pass

def _run_adapter_concurrency_tests(om, ad_cfg: dict, payload: dict, diags: list) -> int:
    area, sf, codec, ver = payload["areaName"], payload["specFile"], payload["codec"], payload["verification"]
    try:
        ad = _AdapterProxy(_load_python_symbol(payload["workspaceRoot"], ad_cfg.get("specFile") or sf, ad_cfg["modulePath"], ad_cfg["exportName"]), ad_cfg["name"])
    except _RunnerDiagError as err:
        diags.append(_diag(err.code, sf, ad_cfg["span"], err.message, area, err.hint))
        return 0
    if not callable(ad.hydrate) or not callable(ad.project):
        diags.append(_diag("E510", sf, ad_cfg["span"], f"Adapter '{ad.name}' requires both hydrate() and project() for --concurrency verification.", area))
        return 0

    ov = (ver.get("adapters") or {}).get(ad.name) or (ver.get("adapters") or {}).get(ad_cfg["name"]) or {}
    area_ov = (ver.get("areas") or {}).get(area) or {}
    cli_runs = ver.get("cli_runs")
    cli_seed = ver.get("cli_seed")
    default_conc = int(area_ov["fc_runs"]) if "fc_runs" in area_ov else min(int(ver["fc_runs"]), 25)
    scheduler_runs = int(cli_runs) if cli_runs is not None else int(ov.get("fc_runs", default_conc))
    seed = int(cli_seed if cli_seed is not None else ov.get("fc_seed", ver["fc_seed"]))
    trial_seed = seed + 59
    unscheduled_trials = int(ov.get("concurrency_trials", 1))
    max_steps = int(ov.get("fc_max_steps", min(int(ver["fc_max_steps"]), 5)))
    allow_env = _adapter_supports_env(ad)

    trial_pool = _build_concurrency_trials(om, ad, allow_env, max(4, min(12, scheduler_runs)), max_steps, trial_seed, payload)
    if not trial_pool:
        diags.append(_diag(
            "W406",
            sf,
            ad_cfg["span"],
            f"Concurrency verification for adapter '{ad.name}' exercised 0 trials: no sequentially feasible 2-way action pair was found.",
            area,
            "Actions gated by 'requires' that disable follow-up calls cannot form a linearizable 2-way pair; use 'refuse' or conditional branches for contended states.",
        ))
        return 0

    rng = random.Random(seed)
    trial_plan = [
        (trial_pool[rng.randrange(len(trial_pool))], (rng.randint(0, 1), rng.randint(0, 2), rng.randint(0, 2)))
        for _ in range(scheduler_runs)
    ]
    repeat_pool = trial_pool[:min(len(trial_pool), 6)]
    for _ in range(unscheduled_trials):
        for tr in repeat_pool:
            trial_plan.append((tr, None))

    tests_run = 0
    try:
        if _adapter_is_async(ad):
            tests_run = _run_async_batch(om, ad, trial_plan, payload, codec)
        else:
            try:
                for trial, sched in trial_plan:
                    tests_run += 1
                    _run_single_concurrent_trial_sync(om, ad, trial, payload, codec, sched)
            except _SwitchToAsyncMode:
                tests_run = _run_async_batch(om, ad, trial_plan, payload, codec)
    except _RunnerDiagError as err:
        diags.append(_diag(err.code, sf, ad_cfg["span"], err.message, area, err.hint))
    except Exception as exc:
        diags.append(_diag("E506", sf, ad_cfg["span"], f"Concurrent trial on adapter '{ad.name}' crashed: {exc}", area))
    return tests_run

if __name__ == "__main__":
    main()
`;
