/**
 * Embedded Python 3.12+ external-example runner, dynamic law caller, and progress reporter
 * concatenated immediately after `PY_RUNNER_CORE_SCRIPT`.
 */
export const PY_RUNNER_HELPERS_SCRIPT: string = `def _run_external_examples(oracle_mod, ext_examples: list, bound_fns: dict, area: str, spec_file: str, diags: list) -> tuple[int, list[str]]:
    ran, resolved = 0, []
    for ex in ext_examples:
        ran += 1; ex_name, ex_span, state, env, ok_flag = ex["name"], ex["span"], oracle_mod.create_initial_state(), {}, True
        try:
            for g in ex.get("givens", []):
                gk = g.get("kind")
                if gk == "assigned":
                    env[g["name"]] = _eval_ir(g["value"], env, state, oracle_mod, bound_fns)
                elif gk == "state":
                    sv = _eval_ir(g["value"], env, state, oracle_mod, bound_fns)
                    ga = g.get("area")
                    target_st = (state.imported[ga] if isinstance(state.imported, dict) else getattr(state.imported, ga)) if ga and ga != area else state
                    target_st.state[g["field"]] = sv
                elif gk == "create":
                    en = g["entityName"]; et = g["entityType"]; ea = g.get("entityArea")
                    target_st = (state.imported[ea] if isinstance(state.imported, dict) else getattr(state.imported, ea)) if ea and ea != area else state
                    pool = target_st.entities[en]; nid = target_st.next_id.get(en, 1); target_st.next_id[en] = nid + 1; h = f"{en}#{nid}"
                    finit = {fi["name"]: fi["value"] for fi in g.get("fields", [])}; row = {}
                    for fn, ft in (et.get("fields") or {}).items(): row[fn] = _eval_ir(finit[fn], env, state, oracle_mod, bound_fns) if fn in finit else _sample_fallback(ft, oracle_mod, random.Random(42))
                    fcls = getattr(oracle_mod, f"{en}_Fields", None)
                    pool[h] = fcls(**row) if fcls is not None else oracle_mod.canon_record_make(row); env[g["name"]] = h
                else:
                    env[g["name"]] = _sample_fallback(g["type"], oracle_mod, random.Random(42))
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
        except _RunnerDiagError as err: ok_flag = False; diags.append(_diag(err.code, ex.get("specFile") or spec_file, ex_span, err.message, area))
        except Exception as exc: ok_flag = False; diags.append(_diag("E401", ex.get("specFile") or spec_file, ex_span, f"Example '{ex_name}' failed: {exc}", area))
        if ok_flag: resolved.append(ex_name)
    return ran, resolved
def _call_law_fn(fn, *args, opts: dict):
    params = list(inspect.signature(fn).parameters.values())
    if any(p.name == "options" for p in params): return fn(*args, options=opts)
    return fn(*args, **opts) if any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params) else (fn(*args, opts) if len(params) > len(args) else fn(*args))
class _AdapterProgress:
    def __init__(self, area: str, ad_name: str, total: int, enabled: bool):
        self.area, self.ad_name, self.total, self.enabled, self.header, self.start_ms, self.last_ms = area, ad_name, total, enabled and total > 0, False, 0.0, time.monotonic() * 1000.0
        try: self.min_ms = max(0.0, float(os.environ.get("CANON_PROGRESS_MIN_MS") or "1000"))
        except ValueError: self.min_ms = 1000.0
    def start(self): self.start_ms = time.monotonic() * 1000.0
    def done(self, idx: int, failed: bool):
        if not self.enabled: return
        now_ms = time.monotonic() * 1000.0; dur_ms = now_ms - self.start_ms
        if dur_ms >= self.min_ms or (now_ms - self.last_ms) >= 2000.0:
            if not self.header: self.header = True; sys.stderr.write(f"{self.area} / {self.ad_name}\\n")
            self.last_ms = now_ms; dur = f"{round(dur_ms / 1000)}s" if dur_ms >= 1000 else f"{max(1, round(dur_ms))}ms"
            sys.stderr.write(f"  [{idx}/{self.total}] {'fail' if failed else 'ok'} ({dur})\\n"); sys.stderr.flush()
`;
