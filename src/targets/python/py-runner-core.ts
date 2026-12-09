/**
 * Embedded Python 3.12+ core helpers for Canon verification:
 * symbol loading, codec marshaling, schema checks, external examples, and laws.
 */
export const PY_RUNNER_CORE_SCRIPT: string = `import sys, json, os, inspect, asyncio, importlib, importlib.util, importlib.machinery, dataclasses, enum, re, random
from pathlib import Path
try: import hypothesis; from hypothesis import strategies as st
except ImportError: hypothesis = st = None
class _RunnerDiagError(Exception):
    def __init__(self, code: str, message: str, hint: str | None = None, law: str | None = None):
        super().__init__(message); self.code, self.message, self.hint, self.law = code, message, hint, law
class _WireTypeError(ValueError): pass
def _diag(code: str, file: str, span: dict, message: str, area: str | None = None, hint: str | None = None) -> dict:
    d = {"code": code, "severity": "warning" if code.startswith("W") else "error", "file": file, "span": span, "message": message}
    if area is not None: d["area"] = area
    if hint is not None: d["hint"] = hint
    return d
def _revive_json(v):
    if isinstance(v, list): return [_revive_json(x) for x in v]
    return (int(v["$int"]) if len(v) == 1 and isinstance(v.get("$int"), str) else {k: _revive_json(x) for k, x in v.items()}) if isinstance(v, dict) else v
def _get(obj, *names, default=None):
    for n in names:
        if isinstance(obj, dict) and n in obj: return obj[n]
        if hasattr(obj, n): return getattr(obj, n)
    return default

def _is_none(v) -> bool:
    return v is None or type(v).__name__ in ("CanonNone", "_CanonNone") or (isinstance(v, dict) and v.get("tag") == "none" and len(v) == 1)
def _is_some(v) -> bool:
    return type(v).__name__ == "CanonSome" or (isinstance(v, dict) and v.get("tag") == "some" and "value" in v)
def _to_json_safe(v):
    if v is None or isinstance(v, (bool, int, float, str)): return v
    if isinstance(v, enum.Enum): return v.value if isinstance(v.value, (str, int, bool)) else v.name
    if _is_none(v): return None
    if _is_some(v): return {"tag": "some", "value": _to_json_safe(_get(v, "value"))}
    if hasattr(v, "ok") and hasattr(v, "value"): return {"ok": bool(v.ok), "value": _to_json_safe(v.value)}
    if hasattr(v, "kind") and hasattr(v, "args"): return {"kind": v.kind, "args": [_to_json_safe(a) for a in v.args]}
    if hasattr(v, "_fields") and isinstance(getattr(v, "_fields"), tuple): return {k: _to_json_safe(x) for k, x in v._fields}
    if hasattr(v, "fields") and isinstance(getattr(v, "fields"), dict): return {k: _to_json_safe(x) for k, x in v.fields.items()}
    if dataclasses.is_dataclass(v) and not isinstance(v, type): return {f.name: _to_json_safe(getattr(v, f.name)) for f in dataclasses.fields(v)}
    if isinstance(v, dict): return {str(k): _to_json_safe(x) for k, x in v.items()}
    return [_to_json_safe(x) for x in v] if isinstance(v, (list, tuple, set, frozenset)) else str(v)
def _unwrap_type(t):
    while isinstance(t, dict) and t.get("kind") == "refined_alias" and "base" in t: t = t["base"]
    return t
def _is_record_like(val) -> bool:
    return isinstance(val, dict) or hasattr(val, "model_dump") or hasattr(val, "_fields") or (hasattr(val, "fields") and isinstance(getattr(val, "fields"), dict)) or (dataclasses.is_dataclass(val) and not isinstance(val, type))
def _extract_dict(val) -> dict:
    if isinstance(val, dict): return val
    if hasattr(val, "model_dump"): return val.model_dump()
    if hasattr(val, "_fields") and isinstance(getattr(val, "_fields"), tuple): return dict(val._fields)
    if hasattr(val, "fields") and isinstance(getattr(val, "fields"), dict): return val.fields
    if dataclasses.is_dataclass(val) and not isinstance(val, type): return {f.name: getattr(val, f.name) for f in dataclasses.fields(val)}
    return dict(vars(val)) if hasattr(val, "__dict__") else {}
_MOD_CACHE: dict[str, tuple[tuple[int, int], object]] = {}
_FRESH_ROOTS: tuple[str, ...] = ()
_FRESH_HOOKED = False
_ORIG_SOURCE_GET_CODE = importlib.machinery.SourceFileLoader.get_code
_RUNNER_LOOP: asyncio.AbstractEventLoop | None = None
def _get_runner_loop() -> asyncio.AbstractEventLoop:
    global _RUNNER_LOOP
    if _RUNNER_LOOP is None or _RUNNER_LOOP.is_closed():
        _RUNNER_LOOP = asyncio.new_event_loop(); asyncio.set_event_loop(_RUNNER_LOOP)
    return _RUNNER_LOOP
def _close_runner_loop() -> None:
    global _RUNNER_LOOP
    if _RUNNER_LOOP is not None and not _RUNNER_LOOP.is_closed(): _RUNNER_LOOP.close()
    _RUNNER_LOOP = None
def _invoke_maybe_async(fn, *args):
    res = fn(*args)
    return _get_runner_loop().run_until_complete(res) if inspect.iscoroutine(res) or inspect.isawaitable(res) else res
def _is_under_fresh_roots(path_str: str | None) -> bool:
    if not path_str or not _FRESH_ROOTS: return False
    rp = os.path.realpath(path_str)
    return any(rp == rt or rp.startswith(rt + os.sep) for rt in _FRESH_ROOTS)
def _install_fresh_source_loader(*roots: str) -> None:
    global _FRESH_ROOTS, _FRESH_HOOKED
    sys.dont_write_bytecode = True; importlib.invalidate_caches(); _MOD_CACHE.clear()
    _FRESH_ROOTS = tuple(dict.fromkeys(os.path.realpath(r) for r in roots if r))
    if not _FRESH_HOOKED and _FRESH_ROOTS:
        _FRESH_HOOKED = True
        def _fresh_get_code(self, fullname):
            if _is_under_fresh_roots(getattr(self, "path", None)):
                return self.source_to_code(self.get_data(self.path), self.path)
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
            mod = cached[1] if cached is not None and cached[0] == sig else None
            if mod is None:
                mname = "_canon_ext_" + re.sub(r"[^A-Za-z0-9_]", "_", resolved.stem) + "_" + str(abs(hash(key)) % 1000000)
                sp = importlib.util.spec_from_file_location(mname, key)
                if sp is None or sp.loader is None: raise _RunnerDiagError("E501", f"Cannot load spec for '{resolved}'.")
                mod = importlib.util.module_from_spec(sp); sys.modules[mname] = mod; sp.loader.exec_module(mod); _MOD_CACHE[key] = (sig, mod)
        else:
            mod = importlib.import_module(module_path)
            if _is_under_fresh_roots(getattr(mod, "__file__", None)): mod = importlib.reload(mod)
    except _RunnerDiagError: raise
    except Exception as exc: raise _RunnerDiagError("E501", f"Failed to import '{module_path}': {exc}") from exc
    if not hasattr(mod, export_name): raise _RunnerDiagError("E501", f"Module '{module_path}' does not export '{export_name}'.")
    return getattr(mod, export_name)
def _wire_field(name: str, codec: dict) -> str:
    for mk in ("rename", "fields"):
        if name in (codec.get(mk) or {}): return codec[mk][name]
    fc = codec.get("field_case", "preserve")
    if fc == "camel": return re.sub(r"(?!^)_+([A-Za-z0-9])", lambda m: m.group(1).upper(), name)
    if fc == "snake": return re.sub(r"([a-z0-9])([A-Z])", lambda m: m.group(1) + "_" + m.group(2).lower(), name).lower()
    return name
def _to_wire(val, sem_type, codec: dict):
    if _is_none(val): return None
    if _is_some(val): return _to_wire(_get(val, "value"), sem_type.get("elem") if isinstance(sem_type, dict) else None, codec)
    if isinstance(val, enum.Enum): return (codec.get("enum_variants") or {}).get(s := (val.value if isinstance(val.value, str) else val.name), s)
    if hasattr(val, "model_dump"): return _to_json_safe(val.model_dump())
    t = _unwrap_type(sem_type) if isinstance(sem_type, dict) else None
    k = t.get("kind") if isinstance(t, dict) else None
    if k == "option": return _to_wire(val, t.get("elem"), codec)
    if k == "result": ok_v = bool(_get(val, "ok", default=True)); return {"ok": ok_v, "value": _to_wire(_get(val, "value", default=val), t["ok"] if ok_v else t["err"], codec)}
    if k in ("enum", "subset", "lattice"): return (codec.get("enum_variants") or {}).get(str(val), str(val))
    if k == "record":
        raw, out, fo = _extract_dict(val), {}, codec.get("field_options") or {}
        for fn, ft in (t.get("fields") or {}).items():
            wf, fv = _wire_field(fn, codec), raw.get(fn, raw.get(_wire_field(fn, codec)))
            ft_u = _unwrap_type(ft) if isinstance(ft, dict) else None
            if isinstance(ft_u, dict) and ft_u.get("kind") == "option" and _is_none(fv) and fo.get(fn, fo.get(wf, codec.get("option", "null"))) in ("omit", "undefined"): continue
            out[wf] = _to_wire(fv, ft, codec)
        return out
    if k == "union":
        tag, args = _get(val, "tag", "kind"), _get(val, "args", default=())
        ats, vc = (t.get("variants") or {}).get(tag, []), (codec.get("variants") or {}).get(tag)
        if vc:
            out = {vc["tag_field"]: vc["tag"]}
            if vc.get("fields"):
                for fn, a, at in zip(vc["fields"], args, ats): out[_wire_field(fn, codec)] = _to_wire(a, at, codec)
            elif len(args) > 0: out["args"] = [_to_wire(a, at, codec) for a, at in zip(args, ats)]
            return out
        return {"kind": tag, **({"args": [_to_wire(a, at, codec) for a, at in zip(args, ats)]} if len(args) > 0 else {})}
    if k in ("list", "set"): return [_to_wire(x, t.get("elem"), codec) for x in (val or ())]
    if k == "tuple": return [_to_wire(x, et, codec) for x, et in zip(val or (), t.get("elems") or [])]
    if k == "map":
        items = list(val.items()) if isinstance(val, dict) else list(val or ())
        try: return {_to_wire(ki, t.get("key"), codec): _to_wire(vi, t.get("value"), codec) for ki, vi in items}
        except TypeError: return [[_to_wire(ki, t.get("key"), codec), _to_wire(vi, t.get("value"), codec)] for ki, vi in items]
    if k in ("int", "timestamp", "duration") or (k == "refined" and t.get("base") == "int"): return int(val)
    if k == "bool": return bool(val)
    if k in ("string", "opaque", "atom", "entity") or (k == "refined" and t.get("base") == "string"): return str(val)
    if dataclasses.is_dataclass(val) and not isinstance(val, type): return {f.name: _to_wire(getattr(val, f.name), None, codec) for f in dataclasses.fields(val)}
    if isinstance(val, (list, tuple, set, frozenset)): return [_to_wire(x, None, codec) for x in val]
    return {dk: _to_wire(dv, None, codec) for dk, dv in val.items()} if isinstance(val, dict) else val
_WIRE_HANDLE_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*#[0-9]+$")
def _check_str_wire(val, k: str, t: dict, codec: dict) -> str:
    if k == "opaque" and codec.get("wire") == "bytes" and isinstance(val, (bytes, bytearray)): s = bytes(val).decode("utf-8")
    elif isinstance(val, enum.Enum) and isinstance(val.value, str): s = val.value
    elif isinstance(val, str): s = val
    else: raise _WireTypeError(f"Expected str for '{k}', got {type(val).__name__} ({val!r})")
    if k in ("atom", "entity") and not _WIRE_HANDLE_RE.match(s): raise _WireTypeError(f"Invalid handle {s!r} for '{k}'")
    if k == "refined":
        lo, hi, al = int(t["min"]), int(t["max"]), t.get("alphabet")
        if not (lo <= len(s) <= hi): raise _WireTypeError(f"String length {len(s)} out of [{lo}, {hi}]")
        pats = {"digits": r"[0-9]*", "hex": r"[0-9a-fA-F]*", "ascii_printable": r"[\x20-\x7e]*"}
        if al in pats and re.fullmatch(pats[al], s) is None: raise _WireTypeError(f"String {s!r} violates alphabet '{al}'")
    return s
def _from_wire(val, sem_type, codec: dict, oracle_mod):
    wfs, t = [], sem_type if isinstance(sem_type, dict) else None
    while isinstance(t, dict) and t.get("kind") == "refined_alias" and "base" in t:
        pn = t.get("pyName") or ""
        if oracle_mod and pn and callable(wf := getattr(oracle_mod, f"wf_{pn}", None)): wfs.append((t.get("name", pn), wf))
        t = t["base"]
    if not isinstance(t, dict): return val
    k = t.get("kind")
    if k == "any_result": return val
    if k == "unit":
        if val is not None: raise _WireTypeError(f"Expected None for Unit, got {val!r}")
        res = None
    elif k == "bool":
        if not isinstance(val, bool): raise _WireTypeError(f"Expected bool, got {val!r}")
        res = val
    elif k in ("int", "timestamp", "duration") or (k == "refined" and t.get("base") == "int"):
        if isinstance(val, bool) or not isinstance(val, int): raise _WireTypeError(f"Expected int for '{k}', got {type(val).__name__} ({val!r})")
        if k == "refined" and not (int(t["min"]) <= val <= int(t["max"])): raise _WireTypeError(f"Int {val} out of bounds [{t['min']}, {t['max']}]")
        res = val
    elif k in ("string", "opaque", "atom", "entity") or (k == "refined" and t.get("base") == "string"): res = _check_str_wire(val, k, t, codec)
    elif k in ("enum", "subset", "lattice"):
        if isinstance(val, enum.Enum): raw = val.value if isinstance(val.value, str) else val.name
        elif isinstance(val, str): raw = val
        else: raise _WireTypeError(f"Expected enum str/Enum, got {val!r}")
        cs = {v: ke for ke, v in (codec.get("enum_variants") or {}).items()}.get(raw, raw)
        mems = t.get("members") or ()
        if mems and cs not in mems: raise _WireTypeError(f"Unknown member {raw!r} for '{t.get('name', k)}'")
        cls = getattr(oracle_mod, t.get("pyName", ""), None) if oracle_mod else None
        res = cls(cs) if isinstance(cls, type) and issubclass(cls, enum.Enum) and cs in {e.value for e in cls} else cs
    elif k == "option":
        boxed = bool(t.get("boxed"))
        if _is_none(val): res = getattr(oracle_mod, "CANON_NONE", None) if boxed else None
        else:
            inner = _from_wire(_get(val, "value") if _is_some(val) else val, t.get("elem"), codec, oracle_mod)
            res = oracle_mod.canon_some(inner) if (boxed and oracle_mod and hasattr(oracle_mod, "canon_some")) else inner
    elif k == "result":
        if hasattr(val, "ok") and isinstance(val.ok, bool) and hasattr(val, "value"): ok_v, inner = val.ok, val.value
        elif isinstance(val, dict) and isinstance(val.get("ok"), bool) and "value" in val: ok_v, inner = val["ok"], val["value"]
        else: raise _WireTypeError(f"Expected Result {{ok, value}}, got {val!r}")
        conv = _from_wire(inner, t["ok"] if ok_v else t["err"], codec, oracle_mod)
        res = (oracle_mod.ok(conv) if ok_v else oracle_mod.err(conv)) if (oracle_mod and hasattr(oracle_mod, "ok")) else {"ok": ok_v, "value": conv}
    elif k in ("list", "set"):
        exp_t = (list, tuple) if k == "list" else (list, tuple, set, frozenset)
        if not isinstance(val, exp_t): raise _WireTypeError(f"Expected {k} collection, got {val!r}")
        items = tuple(_from_wire(x, t.get("elem"), codec, oracle_mod) for x in val)
        if k == "list" and (lb := t.get("lenBounds")) is not None and not (int(lb["min"]) <= len(items) <= int(lb["max"])):
            raise _WireTypeError(f"List len {len(items)} out of bounds")
        res = oracle_mod.canon_sort(items) if (k == "set" and oracle_mod and hasattr(oracle_mod, "canon_sort")) else items
    elif k == "tuple":
        els = t.get("elems") or []
        if not isinstance(val, (list, tuple)) or len(val) != len(els): raise _WireTypeError(f"Expected tuple of len {len(els)}, got {val!r}")
        res = tuple(_from_wire(x, et, codec, oracle_mod) for x, et in zip(val, els))
    elif k == "map":
        if isinstance(val, dict): rp = val.items()
        elif isinstance(val, (list, tuple)) and all(isinstance(p, (list, tuple)) and len(p) == 2 for p in val): rp = val
        else: raise _WireTypeError(f"Expected dict or pairs for map, got {val!r}")
        pairs = tuple((_from_wire(ki, t["key"], codec, oracle_mod), _from_wire(vi, t["value"], codec, oracle_mod)) for ki, vi in rp)
        res = oracle_mod.canon_sort_entries(pairs) if (oracle_mod and hasattr(oracle_mod, "canon_sort_entries")) else pairs
    elif k == "record":
        if not _is_record_like(val): raise _WireTypeError(f"Expected record/dict, got {val!r}")
        raw, fout = _extract_dict(val), {}
        for fn, ft in (t.get("fields") or {}).items():
            wf, ftu = _wire_field(fn, codec), _unwrap_type(ft)
            if fn in raw: fv = raw[fn]
            elif wf in raw: fv = raw[wf]
            elif isinstance(ftu, dict) and ftu.get("kind") == "option": fv = None
            else: raise _WireTypeError(f"Missing required field '{fn}' in record {raw!r}")
            fout[fn] = _from_wire(fv, ft, codec, oracle_mod)
        cls = getattr(oracle_mod, t.get("pyName", ""), None) if oracle_mod else None
        res = cls(**fout) if isinstance(cls, type) and dataclasses.is_dataclass(cls) else (oracle_mod.canon_record_make(fout) if (oracle_mod and hasattr(oracle_mod, "canon_record_make")) else fout)
    elif k == "union":
        if not hasattr(val, "tag") and not hasattr(val, "kind") and not isinstance(val, dict): raise _WireTypeError(f"Expected union variant, got {val!r}")
        raw = _extract_dict(val) if not (hasattr(val, "tag") or hasattr(val, "kind")) else val; tag, args = _get(raw, "tag", "kind"), _get(raw, "args")
        if tag is None and isinstance(raw, dict):
            for vn, vc in (codec.get("variants") or {}).items():
                if raw.get(vc["tag_field"]) == vc["tag"]:
                    tag, fns = vn, vc.get("fields") or []; args = [raw.get(_wire_field(fn, codec), raw.get(fn)) for fn in fns] if fns else raw.get("args", ()); break
        vs = t.get("variants") or {}
        if tag not in vs: raise _WireTypeError(f"Unknown union variant {tag!r}")
        ats, al = vs[tag], list(args or ())
        if len(al) != len(ats): raise _WireTypeError(f"Variant '{tag}' expected {len(ats)} arg(s), got {len(al)}")
        conv = tuple(_from_wire(a, at, codec, oracle_mod) for a, at in zip(al, ats))
        res = oracle_mod.CanonVariant(tag, conv) if (oracle_mod and hasattr(oracle_mod, "CanonVariant")) else {"kind": tag, "args": conv}
    else: res = val
    for wn, wf in wfs:
        if not wf(res): raise _WireTypeError(f"Value {res!r} failed refinement '{wn}'")
    return res
def _sample_fallback(sem_type, oracle_mod, rng: random.Random, depth=0):
    if depth > 4 or not isinstance(sem_type, dict): return None
    if sem_type.get("kind") == "refined_alias":
        wf = getattr(oracle_mod, f"wf_{sem_type.get('pyName') or sem_type.get('name', '')}", None) if oracle_mod else None
        for _ in range(64):
            cand = _sample_fallback(sem_type.get("base"), oracle_mod, rng, depth)
            if not callable(wf) or wf(cand): return cand
        raise _WireTypeError(f"Could not sample refined_alias '{sem_type.get('name')}'")
    t = _unwrap_type(sem_type); k = t.get("kind")
    if k == "bool": return rng.choice([True, False])
    if k in ("int", "duration", "timestamp"): return rng.randint(0 if k == "timestamp" else -100, 10000 if k == "timestamp" else 100)
    if k in ("string", "opaque"): return f"{t.get('name', 'Opaque')}#{rng.randint(1, 8)}" if k == "opaque" else "".join(rng.choices("abc012 ", k=rng.randint(0, 8)))
    if k == "refined":
        if t.get("base") == "int": return rng.randint(int(t["min"]), int(t["max"]))
        al = {"digits": "0123456789", "hex": "0123456789abcdef"}.get(t.get("alphabet"), "abcxyz01")
        return "".join(rng.choices(al, k=rng.randint(max(0, int(t["min"])), min(24, max(0, int(t["max"]))))))
    if k in ("enum", "subset", "lattice"): ms = t.get("members") or []; return _from_wire(rng.choice(ms), t, {}, oracle_mod) if ms else None
    if k == "option": return _from_wire(None if rng.random() < 0.25 else _sample_fallback(t.get("elem"), oracle_mod, rng, depth + 1), t, {}, oracle_mod)
    if k == "result": b = rng.random() < 0.5; v = _sample_fallback(t["ok"] if b else t["err"], oracle_mod, rng, depth + 1); return oracle_mod.ok(v) if b else oracle_mod.err(v)
    if k in ("list", "set"): return tuple(_sample_fallback(t["elem"], oracle_mod, rng, depth + 1) for _ in range(rng.randint(0, 3)))
    if k == "tuple": return tuple(_sample_fallback(e, oracle_mod, rng, depth + 1) for e in (t.get("elems") or []))
    if k == "record": return _from_wire({fn: _sample_fallback(ft, oracle_mod, rng, depth + 1) for fn, ft in (t.get("fields") or {}).items()}, t, {}, oracle_mod)
    if k == "union":
        vs = list((t.get("variants") or {}).items()); vn, ats = rng.choice(vs) if vs else (None, [])
        return oracle_mod.CanonVariant(vn, tuple(_sample_fallback(at, oracle_mod, rng, depth + 1) for at in ats)) if vn else None
    return None
def _run_binds_schema_checks(oracle_mod, schemas: list, base_codec: dict, seed: int, ws: str, spec_file: str, area: str, diags: list) -> int:
    ran, rng, arbs = 0, random.Random(seed), (getattr(oracle_mod, "arbitraries", None) or {})
    for sc in schemas:
        try: sym = _load_python_symbol(ws, spec_file, sc["modulePath"], sc["exportName"])
        except _RunnerDiagError as err: diags.append(_diag(err.code, spec_file, sc["span"], err.message, area)); continue
        eff, strat, samples = {**base_codec, **(sc.get("codec") or {})}, (arbs.get(sc["targetName"]) or arbs.get(sc["targetPyName"]) if isinstance(arbs, dict) else None), None
        descs, sv_fn, lcg_cls = getattr(oracle_mod, "_NAMED_TYPE_DESCS", {}), getattr(oracle_mod, "sample_value", None), getattr(oracle_mod, "_LcgRng", None)
        tkey = sc["targetName"] if (isinstance(descs, dict) and sc["targetName"] in descs) else (sc.get("targetPyName") if (isinstance(descs, dict) and sc.get("targetPyName") in descs) else None)
        if tkey is not None and callable(sv_fn) and lcg_cls is not None:
            try:
                lcg = lcg_cls(seed); s0 = oracle_mod.sample_initial_state(lcg) if hasattr(oracle_mod, "sample_initial_state") else None
                samples = [sv_fn(tkey, lcg, s0) for _ in range(20)]
            except Exception: samples = None
        if samples is None and callable(strat) and st is not None:
            try:
                if hasattr(so := strat(), "example"): samples = [so.example() for _ in range(20)]
            except Exception: samples = None
        if samples is None:
            samples = []
            for _ in range(20):
                try: samples.append(_sample_fallback(sc["semType"], oracle_mod, rng))
                except Exception: pass
        for smp in samples:
            ran += 1; wire = _to_wire(smp, sc["semType"], eff)
            try:
                if hasattr(sym, "model_validate"): sym.model_validate(wire)
                elif isinstance(sym, type) and issubclass(sym, enum.Enum):
                    if wire not in {e.value for e in sym} and not (isinstance(wire, str) and wire in sym.__members__): raise ValueError(f"{wire!r} not in Enum")
                elif dataclasses.is_dataclass(sym) and isinstance(sym, type): sym(**wire) if isinstance(wire, dict) else sym(wire)
                elif callable(sym):
                    if sym(wire) is False: raise ValueError("Callable validator returned False.")
                else: raise _RunnerDiagError("E501", f"Schema '{sc['exportName']}' is not a BaseModel, Enum, dataclass, or callable.")
            except _RunnerDiagError as err: diags.append(_diag(err.code, spec_file, sc["span"], err.message, area)); break
            except Exception as exc: diags.append(_diag("E502", spec_file, sc["span"], f"binds schema '{sc['targetName']}' failed '{sc['exportName']}': {exc} (sample={wire!r})", area)); break
    return ran
def _make_schema_pred(sym, rt: dict):
    if hasattr(sym, "model_validate") and not callable(sym) or (isinstance(sym, type) and hasattr(sym, "model_validate")):
        def _mv(v):
            try: sym.model_validate(v); return True
            except Exception: return False
        return _mv
    if isinstance(sym, type) and issubclass(sym, enum.Enum): return lambda v: v in {e.value for e in sym} or (isinstance(v, str) and v in sym.__members__)
    if dataclasses.is_dataclass(sym) and isinstance(sym, type):
        def _dc(v):
            try: sym(**v) if isinstance(v, dict) else sym(v); return True
            except Exception: return False
        return _dc
    return sym
def _load_binds_fns(binds_fns: list, base_codec: dict, oracle_mod, ws: str, spec_file: str, area: str, diags: list) -> dict:
    bound: dict[str, object] = {}
    for bf in binds_fns:
        try:
            sym = _load_python_symbol(ws, spec_file, bf["modulePath"], bf["exportName"])
            fn = _make_schema_pred(sym, bf["returnType"]) if len(bf["paramTypes"]) == 1 and _unwrap_type(bf["returnType"]).get("kind") == "bool" and (hasattr(sym, "model_validate") or isinstance(sym, type)) else sym
            if not callable(fn): raise _RunnerDiagError("E501", f"binds fn '{bf['name']}' target '{bf['exportName']}' is not callable.")
        except _RunnerDiagError as err: diags.append(_diag(err.code, spec_file, bf["span"], err.message, area)); continue
        eff = {**base_codec, **(bf.get("codec") or {})}
        def _wrap(raw_fn, pts, rt, cdc, fn_nm):
            def _fn(*args):
                res = _invoke_maybe_async(raw_fn, *[_to_wire(a, pt, cdc) for a, pt in zip(args, pts)])
                try: return _from_wire(res, rt, cdc, oracle_mod)
                except _WireTypeError as err: raise _RunnerDiagError("E502", f"binds fn '{fn_nm}' returned invalid wire value {res!r}: {err}") from err
            return _fn
        bound[bf["name"]] = _wrap(fn, bf["paramTypes"], bf["returnType"], eff, bf["name"])
    if callable(setter := getattr(oracle_mod, "set_external_binds_fns", None)): setter(bound)
    return bound
`;
