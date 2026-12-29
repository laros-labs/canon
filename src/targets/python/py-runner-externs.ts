/**
 * Embedded Python live `extern fn` determinism, `bytes`/`bytearray` aliasing,
 * reordered-call purity, known-answer, and vacuous always-`err` (`G03`) probes.
 */

export const PY_RUNNER_EXTERNS_SCRIPT = String.raw`
import asyncio as _ext_asyncio
import copy as _ext_copy
import decimal as _ext_decimal
import inspect as _ext_inspect
import json as _ext_json

def _ext_maybe_await(v, is_async, qual):
    if _ext_inspect.isawaitable(v):
        if not is_async:
            if _ext_inspect.iscoroutine(v):
                v.close()
            raise RuntimeError(f"E506: Sync extern fn '{qual}' returned an awaitable/coroutine.")
        try:
            _ext_asyncio.get_running_loop()
            running = True
        except RuntimeError:
            running = False
        if running:
            import concurrent.futures as _ext_cf
            with _ext_cf.ThreadPoolExecutor(max_workers=1) as _ext_pool:
                return _ext_pool.submit(_ext_asyncio.run, v).result()
        return _ext_asyncio.run(v)
    return v

def _ext_err_msg(prefix, exc):
    s = str(exc)
    return s if s.startswith("E506:") else f"E506: {prefix}: {exc}"

def _ext_clone(v, hashable=False):
    if isinstance(v, (bytes, bytearray, memoryview)):
        return bytes(v) if hashable else bytearray(v)
    if isinstance(v, list):
        return [_ext_clone(x, False) for x in v]
    if isinstance(v, tuple):
        return tuple(_ext_clone(x, hashable) for x in v)
    if isinstance(v, set):
        return {_ext_clone(x, True) for x in v}
    if isinstance(v, frozenset):
        return frozenset(_ext_clone(x, True) for x in v)
    if isinstance(v, dict):
        return {_ext_clone(k, True): _ext_clone(val, False) for k, val in v.items()}
    return _ext_copy.deepcopy(v)

def _ext_mutate_bytes(v):
    mutated = False
    if isinstance(v, bytearray):
        if len(v) > 0:
            v[0] ^= 0xff
            mutated = True
        return mutated
    if isinstance(v, list):
        for x in v:
            if _ext_mutate_bytes(x): mutated = True
    elif isinstance(v, tuple):
        for x in v:
            if _ext_mutate_bytes(x): mutated = True
    elif isinstance(v, dict):
        for x in v.values():
            if _ext_mutate_bytes(x): mutated = True
    return mutated

def _ext_key(v):
    if isinstance(v, (bytes, bytearray, memoryview)):
        return "B:" + bytes(v).hex()
    if isinstance(v, _ext_decimal.Decimal):
        return "D:" + (format(v.normalize(), "f") if v.is_finite() else str(v))
    if isinstance(v, (set, frozenset)):
        return "S:[" + ",".join(sorted(_ext_key(x) for x in v)) + "]"
    if isinstance(v, tuple):
        return "T:[" + ",".join(_ext_key(x) for x in v) + "]"
    if isinstance(v, list):
        return "[" + ",".join(_ext_key(x) for x in v) + "]"
    if isinstance(v, dict):
        return "{" + ",".join(sorted(f"{_ext_key(k)}=>{_ext_key(val)}" for k, val in v.items())) + "}"
    if hasattr(v, "ok") and not isinstance(v, (bool, int, str)):
        if bool(getattr(v, "ok")):
            return "OK:" + _ext_key(getattr(v, "value", None))
        return "ERR:" + _ext_key(getattr(v, "error", getattr(v, "value", None)))
    return _ext_json.dumps(v, sort_keys=True, default=str)

def _ext_is_ok(v):
    if isinstance(v, dict):
        return v.get("ok") is True
    return hasattr(v, "ok") and bool(getattr(v, "ok")) is True

def _ext_is_err(v):
    if isinstance(v, dict):
        return v.get("ok") is False
    return hasattr(v, "ok") and bool(getattr(v, "ok")) is False

def _ext_sample_one(st, idx):
    if not isinstance(st, dict):
        return None
    k = st.get("kind")
    if k == "refined_alias":
        return _ext_sample_one(st.get("base"), idx)
    if k == "bool":
        return idx % 2 == 0
    if k == "int":
        return [0, 1, 2, 10][idx % 4]
    if k == "decimal":
        scale = int(st.get("scale", 0))
        q = _ext_decimal.Decimal(10) ** (-scale) if scale > 0 else _ext_decimal.Decimal(1)
        return (_ext_decimal.Decimal([0, 1, 2, 10][idx % 4])).quantize(q)
    if k == "string":
        return ["a", "b", "alpha", "beta"][idx % 4]
    if k == "bytes":
        return bytes([1, 2, 3, 4]) if idx % 2 == 0 else bytes([5, 6, 7, 8])
    if k == "refined":
        base = st.get("base")
        if base == "int":
            lo = int(st["min"]) if st.get("min") is not None else 0
            hi = int(st["max"]) if st.get("max") is not None else lo + 10
            c = lo + idx
            return c if c <= hi else lo
        if base == "string":
            samps = st.get("sample") or []
            if samps:
                return samps[idx % len(samps)]
            lo = max(0, int(st["min"])) if st.get("min") is not None else 1
            hi = int(st["max"]) if st.get("max") is not None else max(lo + 2, 4)
            ln = min(hi, max(lo, lo + (idx % 2)))
            return ("a" if idx % 2 == 0 else "b") * ln
        if base == "bytes":
            lo = max(0, int(st["min"])) if st.get("min") is not None else 0
            hi = int(st["max"]) if st.get("max") is not None else max(lo + 2, 4)
            ln = min(hi, lo + (idx % 2))
            return bytes(((idx * 3 + i + 1) & 0xff) for i in range(ln))
        return 0
    if k in ("enum", "subset"):
        mems = st.get("members") or []
        return mems[idx % len(mems)] if mems else ""
    if k == "option":
        return _ext_sample_one(st.get("elem"), idx) if idx % 2 == 0 else None
    if k == "list":
        return [_ext_sample_one(st.get("elem"), idx)]
    if k == "set":
        return frozenset([_ext_sample_one(st.get("elem"), idx), _ext_sample_one(st.get("elem"), idx + 1)])
    if k == "tuple":
        return tuple(_ext_sample_one(el, idx) for el in (st.get("elems") or []))
    if k == "record":
        return {f["name"]: _ext_sample_one(f["type"], idx) for f in (st.get("fields") or [])}
    if k == "union":
        vs = st.get("variants") or []
        if not vs:
            return None
        v = vs[idx % len(vs)]
        nf = v.get("namedFields") or []
        if nf:
            d = {"tag": v["name"]}
            for f in nf:
                d[f["name"]] = _ext_sample_one(f["type"], idx)
            return d
        args = v.get("payload") or v.get("args") or []
        if not args:
            return {"tag": v["name"]}
        if len(args) == 1:
            return {"tag": v["name"], "value": _ext_sample_one(args[0], idx)}
        return {"tag": v["name"], "values": [_ext_sample_one(a, idx) for a in args]}
    if k == "type_param":
        return ["a", 1, bytes([1, 2, 3, 4]), "b"][idx % 4]
    return None

def _ext_matches_type(val, st):
    if not isinstance(st, dict):
        return True
    k = st.get("kind")
    if k == "refined_alias":
        return _ext_matches_type(val, st.get("base"))
    if k == "bool":
        return isinstance(val, bool)
    if k == "int":
        return isinstance(val, int) and not isinstance(val, bool)
    if k == "decimal":
        return isinstance(val, _ext_decimal.Decimal)
    if k == "string":
        return isinstance(val, str)
    if k == "bytes":
        return isinstance(val, (bytes, bytearray, memoryview))
    if k == "refined":
        base = st.get("base")
        if base == "int":
            if not (isinstance(val, int) and not isinstance(val, bool)): return False
            if st.get("min") is not None and val < st["min"]: return False
            if st.get("max") is not None and val > st["max"]: return False
            return True
        if base == "string":
            if not isinstance(val, str): return False
            if st.get("min") is not None and len(val) < st["min"]: return False
            if st.get("max") is not None and len(val) > st["max"]: return False
            return True
        if base == "bytes":
            if not isinstance(val, (bytes, bytearray, memoryview)): return False
            if st.get("min") is not None and len(val) < st["min"]: return False
            if st.get("max") is not None and len(val) > st["max"]: return False
            return True
    if k in ("enum", "subset"):
        mems = st.get("members") or []
        return (not mems) or (val in mems)
    if k == "option":
        return val is None or _ext_matches_type(val, st.get("elem"))
    if k == "result":
        if _ext_is_ok(val):
            inner = val["value"] if isinstance(val, dict) and "value" in val else getattr(val, "value", None)
            return _ext_matches_type(inner, st.get("ok"))
        if _ext_is_err(val):
            inner = val["error"] if isinstance(val, dict) and "error" in val else (val["value"] if isinstance(val, dict) and "value" in val else getattr(val, "error", getattr(val, "value", None)))
            return _ext_matches_type(inner, st.get("err"))
        return False
    return True

def _ext_build_eval_ns(spec):
    ns = {"Decimal": _ext_decimal.Decimal, "len": len, "bytes": bytes, "frozenset": frozenset, "set": set, "tuple": tuple, "list": list, "dict": dict, "str": str, "int": int, "bool": bool, "abs": abs, "min": min, "max": max, "isinstance": isinstance, "all": all, "any": any, "hasattr": hasattr, "getattr": getattr}
    if spec.get("usesDecimal"):
        def _canon_dec_eq(a, b):
            da = a if isinstance(a, _ext_decimal.Decimal) else _ext_decimal.Decimal(str(a))
            db = b if isinstance(b, _ext_decimal.Decimal) else _ext_decimal.Decimal(str(b))
            return da == db
        def _canon_dec_cmp(a, b):
            da = a if isinstance(a, _ext_decimal.Decimal) else _ext_decimal.Decimal(str(a))
            db = b if isinstance(b, _ext_decimal.Decimal) else _ext_decimal.Decimal(str(b))
            return -1 if da < db else (1 if da > db else 0)
        ns["_canon_dec_eq"] = _canon_dec_eq
        ns["_canon_dec_cmp"] = _canon_dec_cmp
    for h in (spec.get("helpers") or []):
        hargs = ", ".join(p["name"] for p in (h.get("params") or []))
        hsrc = f"def {h['fnName']}({hargs}):\n    return {h['bodyExpr']}\n"
        try: exec(hsrc, ns, ns)
        except Exception: pass
    return ns

def _ext_to_guard_val(v):
    if hasattr(v, "ok") and not isinstance(v, (bool, int, str, dict)):
        ok_v = bool(getattr(v, "ok"))
        return {"ok": True, "value": getattr(v, "value", None)} if ok_v else {"ok": False, "error": getattr(v, "error", getattr(v, "value", None))}
    return v

def _ext_check_predicates(checks, env_ns, qual, label):
    for chk in (checks or []):
        try:
            ok = bool(eval(chk["cond"], env_ns, env_ns))
        except Exception as exc:
            return f"E506: {label} evaluation failed for extern fn '{qual}': {exc}"
        if not ok:
            return f"E506: {label} violated for extern fn '{qual}': {chk.get('msg', chk['cond'])}"
    return None

def _run_live_extern_probes(payload, om, bfns, sf, area, diags):
    ext_specs = payload.get("externFns") or []
    ran = 0
    for spec in ext_specs:
        name = spec["name"]
        qual = spec.get("qualifiedName") or f"{area}::{name}"
        span = spec.get("span") or payload.get("areaSpan")
        fn = bfns.get(name)
        if fn is None:
            continue
        pts = spec.get("paramTypes") or []
        rt = spec.get("returnType")
        pnames = spec.get("paramNames") or [f"arg{i}" for i in range(len(pts))]
        is_res = bool(spec.get("isResultReturn")) or (isinstance(rt, dict) and rt.get("kind") == "result")
        is_async = bool(spec.get("isAsync"))
        base_ns = _ext_build_eval_ns(spec)
        req_checks = spec.get("requiresChecks") or []
        ens_checks = spec.get("ensuresChecks") or []
        ret_checks = spec.get("returnChecks") or []
        samples = []
        seen_k = set()
        for i in range(6):
            tup = [_ext_sample_one(pt, i) for pt in pts]
            tk = _ext_key(tup)
            if tk in seen_k:
                continue
            seen_k.add(tk)
            if req_checks:
                env = dict(base_ns)
                for pn, pv in zip(pnames, tup): env[pn] = pv
                if _ext_check_predicates(req_checks, env, qual, "requires") is not None:
                    continue
            samples.append(tup)
        if not pts:
            samples = [[]]
        observed = []
        failed = False
        for s in samples:
            ran += 1
            try:
                out = _ext_maybe_await(fn(*s), is_async, qual)
            except Exception as exc:
                diags.append(_diag("E506", spec.get("specFile") or sf, span, _ext_err_msg(f"Live extern fn '{qual}' threw", exc), area))
                failed = True
                break
            if not _ext_matches_type(out, rt):
                diags.append(_diag("E506", spec.get("specFile") or sf, span, f"E506: Output refinement/shape violated for extern fn '{qual}': {out!r}", area))
                failed = True
                break
            if ret_checks or ens_checks:
                env = dict(base_ns)
                for pn, pv in zip(pnames, s): env[pn] = pv
                env["_res"] = _ext_to_guard_val(out)
                env["result"] = _ext_to_guard_val(out)
                err_msg = _ext_check_predicates(ret_checks, env, qual, "return refinement") or _ext_check_predicates(ens_checks, env, qual, "ensures")
                if err_msg is not None:
                    diags.append(_diag("E506", spec.get("specFile") or sf, span, err_msg, area))
                    failed = True
                    break
            observed.append(out)
        if failed:
            continue
        for vec in (spec.get("knownVectors") or []):
            try:
                v_args = [_eval_ir(a, {}, om.create_initial_state(), om, bfns) for a in (vec.get("args") or [])]
                v_exp = _eval_ir(vec["value"], {}, om.create_initial_state(), om, bfns)
                v_act = _ext_maybe_await(fn(*v_args), is_async, qual)
                if _ext_key(v_act) != _ext_key(v_exp):
                    diags.append(_diag("E506", spec.get("specFile") or sf, span, f"E506: Extern fn '{qual}' disagreed with known answer vector (expected {_ext_key(v_exp)}, got {_ext_key(v_act)}).", area))
                    failed = True
                    break
            except Exception as exc:
                diags.append(_diag("E506", spec.get("specFile") or sf, span, _ext_err_msg(f"Known answer vector check failed for extern fn '{qual}'", exc), area))
                failed = True
                break
        if failed:
            continue
        if samples:
            def _ext_has_bytes(v):
                if isinstance(v, (bytes, bytearray, memoryview)): return True
                if isinstance(v, (list, tuple, set, frozenset)): return any(_ext_has_bytes(x) for x in v)
                if isinstance(v, dict): return any(_ext_has_bytes(k) or _ext_has_bytes(val) for k, val in v.items())
                return False
            rep_targets = [samples[0]]
            bytes_s = next((s for s in samples[1:] if any(_ext_has_bytes(x) for x in s)), None)
            if bytes_s is not None:
                rep_targets.append(bytes_s)
            rep_failed = False
            for rt_s in rep_targets:
                ran += 1
                try:
                    c1 = _ext_clone(rt_s)
                    o1 = _ext_maybe_await(fn(*c1), is_async, qual)
                    k1 = _ext_key(o1)
                    _ext_mutate_bytes(c1)
                    o2 = _ext_maybe_await(fn(*_ext_clone(rt_s)), is_async, qual)
                    k2 = _ext_key(o2)
                    if k1 != k2:
                        diags.append(_diag("E506", spec.get("specFile") or sf, span, f"E506: Non-deterministic or aliasing extern fn '{qual}' diverged across repeated identical calls ({k1} != {k2}).", area))
                        rep_failed = True
                        break
                except Exception as exc:
                    diags.append(_diag("E506", spec.get("specFile") or sf, span, _ext_err_msg(f"Repeated-call purity probe failed for extern fn '{qual}'", exc), area))
                    rep_failed = True
                    break
            if rep_failed:
                continue
        if len(samples) >= 2:
            x, y = samples[0], samples[1]
            if _ext_key(x) != _ext_key(y):
                ran += 1
                try:
                    ax1, ay1, ax2 = _ext_key(_ext_maybe_await(fn(*_ext_clone(x)), is_async, qual)), _ext_key(_ext_maybe_await(fn(*_ext_clone(y)), is_async, qual)), _ext_key(_ext_maybe_await(fn(*_ext_clone(x)), is_async, qual))
                    by1, bx1, by2 = _ext_key(_ext_maybe_await(fn(*_ext_clone(y)), is_async, qual)), _ext_key(_ext_maybe_await(fn(*_ext_clone(x)), is_async, qual)), _ext_key(_ext_maybe_await(fn(*_ext_clone(y)), is_async, qual))
                    if ax1 != ax2 or ax1 != bx1 or ay1 != by1 or ay1 != by2:
                        diags.append(_diag("E506", spec.get("specFile") or sf, span, f"E506: Extern fn '{qual}' output depended on call order across distinct inputs.", area))
                        continue
                except Exception as exc:
                    diags.append(_diag("E506", spec.get("specFile") or sf, span, _ext_err_msg(f"Reordered-call purity probe failed for extern fn '{qual}'", exc), area))
                    continue
        if is_res and spec.get("hasPositiveExpectation") and observed:
            if (not any(_ext_is_ok(o) for o in observed)) and all(_ext_is_err(o) for o in observed):
                diags.append(_diag("E506", spec.get("specFile") or sf, span, f"E506: Vacuous always-err extern fn '{qual}' returned only err(...) across {len(observed)} sampled valid call(s).", area))
                continue
    return ran
`;
