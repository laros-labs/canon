/**
 * Embedded Python 3.12+ concurrency helpers: async/sync detection, isolated branch handles,
 * type-directed handle remapping, reachable state sampling, and round-robin trial building.
 */
export const PY_RUNNER_CONCURRENCY_HELPERS_SCRIPT: string = `import threading, time, concurrent.futures

def _is_async_fn(fn) -> bool:
    if not callable(fn):
        return False
    return inspect.iscoroutinefunction(fn) or inspect.iscoroutinefunction(getattr(fn, "__call__", None))

def _adapter_is_async(ad: _AdapterProxy) -> bool:
    return any(_is_async_fn(fn) for fn in (ad.hydrate, ad.step, ad.project, ad.teardown))

def _adapter_supports_env(ad: _AdapterProxy) -> bool:
    return bool(_get(ad._raw, "supports_env_actions", "supportsEnvActions", default=False))

def _is_abort_err(exc: Exception) -> bool:
    return type(exc).__name__ in ("SpecExecutionAbortError", "SpecChooseWitnessError")

async def _maybe_await(val):
    return (await val) if inspect.isawaitable(val) else val

def _close_if_coro(val) -> None:
    if inspect.iscoroutine(val):
        try:
            val.close()
        except Exception:
            pass

def _make_branch_handles(base_handles: HandleTable, pre_state) -> dict:
    cursors = {k: int(v) for k, v in _extract_dict(_get(pre_state, "next_id", "next_entity_ids", "nextEntityIds", default={})).items()}
    ls2r: dict[str, object] = {}
    lr2s: dict[tuple, str] = {}
    observed: list[tuple[str, str, object]] = []
    witnesses: dict[str, object] = {}

    def _tr(h: str):
        return ls2r[h] if h in ls2r else base_handles.to_real(h)

    def _ts(kind: str, real_id) -> str | None:
        return lr2s.get(_rk(kind, real_id)) or base_handles.to_spec(kind, real_id)

    def _created(kind: str, real_id) -> str:
        if real_id is None or real_id == "":
            raise _RunnerDiagError("E509", f"handles.created('{kind}', ...) requires a non-empty real ID.")
        rk = _rk(kind, real_id)
        existing = lr2s.get(rk) or base_handles.to_spec(kind, real_id)
        if existing is not None:
            raise _RunnerDiagError("E509", f"Real ID {real_id!r} of kind '{kind}' is already bound to '{existing}'.")
        idx = cursors.get(kind, 0)
        cursors[kind] = idx + 1
        handle = f"{kind}#{idx}"
        ls2r[handle] = real_id
        lr2s[rk] = handle
        observed.append((kind, handle, real_id))
        return handle

    def _chose(var_name: str, real_value):
        witnesses[var_name] = real_value
        return real_value

    return {
        "handles": _HandleView(_tr, _ts, created_fn=_created, chose_fn=_chose),
        "observed": observed,
        "witnesses": witnesses,
    }

def _verify_created_handles_order(observed: list, created_queue) -> bool:
    cq = list(created_queue or ())
    if len(observed) != len(cq):
        return False
    for i, ch in enumerate(cq):
        if observed[i][0] != _parse_handle_kind(ch):
            return False
    return True

def _build_handle_remap(observed: list, created_queue) -> dict[str, str]:
    remap: dict[str, str] = {}
    for (_, obs_h, _), cq_h in zip(observed, created_queue or ()):
        if obs_h != cq_h:
            remap[obs_h] = cq_h
    return remap

def _remap_typed_value(val, sem_type, remap: dict[str, str], codec: dict):
    if not remap or not isinstance(sem_type, dict):
        return val
    t = _unwrap_type(sem_type)
    k = t.get("kind")
    if k == "entity":
        return remap.get(val, val) if isinstance(val, str) else val
    if k == "option":
        if _is_none(val):
            return val
        elem_t = t.get("elem")
        if _is_some(val):
            rem = _remap_typed_value(_get(val, "value"), elem_t, remap, codec)
            if dataclasses.is_dataclass(val) and not isinstance(val, type):
                return dataclasses.replace(val, value=rem)
            if isinstance(val, dict):
                return {**val, "value": rem}
        return _remap_typed_value(val, elem_t, remap, codec)
    if k == "result":
        if dataclasses.is_dataclass(val) and not isinstance(val, type) and hasattr(val, "ok") and hasattr(val, "value"):
            sub_t = t.get("ok") if val.ok else t.get("err")
            return dataclasses.replace(val, value=_remap_typed_value(val.value, sub_t, remap, codec))
        if isinstance(val, dict) and "ok" in val:
            sub_t = t.get("ok") if val["ok"] else t.get("err")
            return {**val, "value": _remap_typed_value(val.get("value"), sub_t, remap, codec)}
        return _remap_typed_value(val, t.get("ok"), remap, codec)
    if k in ("list", "set"):
        elem_t = t.get("elem")
        if isinstance(val, list):
            return [_remap_typed_value(x, elem_t, remap, codec) for x in val]
        if isinstance(val, tuple):
            return tuple(_remap_typed_value(x, elem_t, remap, codec) for x in val)
        if isinstance(val, set):
            return {_remap_typed_value(x, elem_t, remap, codec) for x in val}
        if isinstance(val, frozenset):
            return frozenset(_remap_typed_value(x, elem_t, remap, codec) for x in val)
        return val
    if k == "tuple":
        elems = t.get("elems") or ()
        if isinstance(val, list):
            return [_remap_typed_value(x, elems[i] if i < len(elems) else None, remap, codec) for i, x in enumerate(val)]
        if isinstance(val, tuple):
            return tuple(_remap_typed_value(x, elems[i] if i < len(elems) else None, remap, codec) for i, x in enumerate(val))
        return val
    if k == "map":
        kt, vt = t.get("key"), t.get("value")
        if isinstance(val, dict):
            return {_remap_typed_value(dk, kt, remap, codec): _remap_typed_value(dv, vt, remap, codec) for dk, dv in val.items()}
        if isinstance(val, list):
            return [(_remap_typed_value(kv[0], kt, remap, codec), _remap_typed_value(kv[1], vt, remap, codec)) if isinstance(kv, (tuple, list)) and len(kv) == 2 else kv for kv in val]
        if isinstance(val, tuple):
            return tuple((_remap_typed_value(kv[0], kt, remap, codec), _remap_typed_value(kv[1], vt, remap, codec)) if isinstance(kv, (tuple, list)) and len(kv) == 2 else kv for kv in val)
        return val
    if k == "record":
        f_types = dict(t.get("fields") or {})
        key_map = {}
        for fn, ft in f_types.items():
            key_map[fn] = ft
            key_map[_wire_field(fn, codec)] = ft
        if isinstance(val, dict):
            return {dk: _remap_typed_value(dv, key_map.get(dk), remap, codec) for dk, dv in val.items()}
        if hasattr(val, "_fields") and isinstance(getattr(val, "_fields"), tuple) and dataclasses.is_dataclass(val):
            rem_pairs = tuple((fk, _remap_typed_value(fv, key_map.get(fk), remap, codec)) for fk, fv in val._fields)
            return dataclasses.replace(val, _fields=rem_pairs)
        if dataclasses.is_dataclass(val) and not isinstance(val, type):
            updates = {f.name: _remap_typed_value(getattr(val, f.name), key_map.get(f.name), remap, codec) for f in dataclasses.fields(val) if f.name in key_map}
            return dataclasses.replace(val, **updates)
        if hasattr(val, "model_copy"):
            updates = {fk: _remap_typed_value(getattr(val, fk), key_map[fk], remap, codec) for fk in key_map if hasattr(val, fk)}
            return val.model_copy(update=updates) if updates else val
        return val
    if k == "union":
        variants = t.get("variants") or {}
        if dataclasses.is_dataclass(val) and not isinstance(val, type) and hasattr(val, "kind") and hasattr(val, "args"):
            ats = variants.get(val.kind) or ()
            rem_args = tuple(_remap_typed_value(a, ats[i] if i < len(ats) else None, remap, codec) for i, a in enumerate(val.args))
            return dataclasses.replace(val, args=rem_args)
        if isinstance(val, dict):
            tag = _get(val, "kind", "tag")
            vc = None
            if tag is None:
                for vn, vcfg in (codec.get("variants") or {}).items():
                    if val.get(vcfg["tag_field"]) == vcfg["tag"]:
                        tag, vc = vn, vcfg
                        break
            else:
                vc = (codec.get("variants") or {}).get(tag)
            ats = variants.get(tag) or ()
            if vc and vc.get("fields"):
                out = dict(val)
                for fn, at in zip(vc["fields"], ats):
                    wf = _wire_field(fn, codec)
                    if fn in out:
                        out[fn] = _remap_typed_value(out[fn], at, remap, codec)
                    if wf in out and wf != fn:
                        out[wf] = _remap_typed_value(out[wf], at, remap, codec)
                return out
            if "args" in val and isinstance(val["args"], (list, tuple)):
                rem = [_remap_typed_value(a, ats[i] if i < len(ats) else None, remap, codec) for i, a in enumerate(val["args"])]
                return {**val, "args": tuple(rem) if isinstance(val["args"], tuple) else rem}
        return val
    return val

def _remap_outcome(val, res_type, remap: dict[str, str], codec: dict):
    if not remap or res_type is None:
        return val
    if dataclasses.is_dataclass(val) and not isinstance(val, type) and hasattr(val, "action") and hasattr(val, "result"):
        return dataclasses.replace(val, result=_remap_typed_value(val.result, res_type, remap, codec))
    if isinstance(val, dict) and "result" in val:
        return {**val, "result": _remap_typed_value(val["result"], res_type, remap, codec)}
    return _remap_typed_value(val, res_type, remap, codec)

def _has_runnable_action_kind(om, allow_env: bool) -> bool:
    meta = getattr(om, "ACTION_META", {}) or {}
    return any(allow_env or not _get(m, "is_env", "isEnv", default=False) for m in meta.values())

def _is_env_call(om, call) -> bool:
    meta = getattr(om, "ACTION_META", {}) or {}
    aname = _get(call, "action")
    return bool(_get(meta.get(aname, {}), "is_env", "isEnv", default=False))

def _sample_runnable_calls(om, state, max_cands: int, rng: random.Random, payload: dict, allow_env: bool) -> list:
    out = []
    for _ in range(max_cands):
        cand = _sample_action_call(om, state, rng, payload)
        if cand is not None and (allow_env or not _is_env_call(om, cand)) and om.can_run_action(state, cand):
            out.append(cand)
    return out

def _synthesize_reachable_states(om, ad: _AdapterProxy, count: int, max_steps: int, allow_env: bool, seed: int, payload: dict) -> list:
    atom_init = ad.atoms() if callable(ad.atoms) else (ad.atoms if isinstance(ad.atoms, dict) else None)
    worlds: list = []
    sample_init = getattr(om, "sample_initial_state", None)
    lcg_cls = getattr(om, "_LcgRng", None)
    if atom_init is None and callable(sample_init) and lcg_cls is not None:
        for i in range(max(1, count)):
            try:
                w = sample_init(lcg_cls((seed + i) or 1))
                if w is not None:
                    worlds.append(w)
            except Exception:
                break
    if not worlds:
        try:
            worlds.append(om.create_initial_state(atom_init) if atom_init is not None else om.create_initial_state())
        except Exception:
            return []

    stepped: list = []
    rng = random.Random((seed + 17) or 1)
    if _has_runnable_action_kind(om, allow_env) and max_steps > 0:
        trajectories = max(len(worlds), min(count, 4))
        for i in range(trajectories):
            if len(stepped) >= count:
                break
            cur = worlds[i % len(worlds)]
            steps = rng.randint(1, max_steps)
            for _ in range(steps):
                cands = _sample_runnable_calls(om, cur, 8, rng, payload, allow_env)
                if not cands:
                    break
                try:
                    cur = _get(om.step_action(cur, cands[0]), "next_state", "nextState")
                    stepped.append(cur)
                except Exception:
                    break
    unique_worlds, seen_w = [], set()
    for w in worlds:
        wk = json.dumps(_to_json_safe(w), sort_keys=True)
        if wk not in seen_w:
            seen_w.add(wk)
            unique_worlds.append(w)
    limit = max(count, 1)
    init_quota = min(len(unique_worlds), max(1, limit // 3))
    step_quota = limit - init_quota
    out = unique_worlds[:init_quota] + stepped[:step_quota]
    if len(out) < limit:
        out.extend(unique_worlds[init_quota:init_quota + (limit - len(out))])
    return out[:limit]

def _is_pair_sequentially_feasible(om, pre_state, c1, c2) -> bool:
    def _try_one(first, second) -> bool:
        try:
            st_res = om.step_action(pre_state, first)
            return bool(om.can_run_action(_get(st_res, "next_state", "nextState"), second))
        except Exception:
            return False
    return _try_one(c1, c2) or _try_one(c2, c1)

def _call_sig(call) -> str:
    return json.dumps([_get(call, "action"), _to_json_safe(_get(call, "args", default={}))], sort_keys=True)

def _build_concurrency_trials(om, ad: _AdapterProxy, allow_env: bool, max_states: int, max_steps: int, trial_seed: int, payload: dict) -> list:
    if not _has_runnable_action_kind(om, allow_env):
        return []
    pre_states = _synthesize_reachable_states(om, ad, max_states, max_steps, allow_env, trial_seed, payload)
    per_state: list[list] = []
    for i, pre_state in enumerate(pre_states):
        rng = random.Random(trial_seed + 99 + i)
        raw_cands = _sample_runnable_calls(om, pre_state, 16, rng, payload, allow_env)
        cands, seen_calls = [], set()
        for c in raw_cands:
            sig = _call_sig(c)
            if sig not in seen_calls:
                seen_calls.add(sig)
                cands.append(c)
        if not cands:
            continue
        cands.sort(key=lambda c: -len(_extract_dict(_get(c, "args", default={}))))
        seen_pairs = set()
        bucket: list = []
        for a in range(min(len(cands), 4)):
            c1 = cands[a]
            c2 = cands[(a + 1) % len(cands)]
            for lhs, rhs in ((c1, c2), (c1, c1)):
                pk = (_call_sig(lhs), _call_sig(rhs))
                if pk not in seen_pairs and _is_pair_sequentially_feasible(om, pre_state, lhs, rhs):
                    seen_pairs.add(pk)
                    bucket.append((pre_state, lhs, rhs))
        if bucket:
            per_state.append(bucket)
    trials: list = []
    idx = 0
    while True:
        added = False
        for bucket in per_state:
            if idx < len(bucket):
                trials.append(bucket[idx])
                added = True
        if not added:
            break
        idx += 1
    return trials
`;
