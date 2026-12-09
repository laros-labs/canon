/**
 * Embedded Python 3.12+ core helpers for Canon verification:
 * symbol loading, codec marshaling, schema checks, external examples, and laws.
 */
export const PY_RUNNER_CORE_SCRIPT: string = `import sys, json, os, inspect, asyncio, importlib, importlib.util, dataclasses, enum, re, random; sys.dont_write_bytecode = True
from pathlib import Path
try: import hypothesis; from hypothesis import strategies as st
except ImportError: hypothesis = st = None
class _RunnerDiagError(Exception):
    def __init__(self, code: str, message: str, hint: str | None = None):
        super().__init__(message); self.code, self.message, self.hint = code, message, hint
class _WireDecodeError(ValueError): pass
def _diag(code: str, file: str, span: dict, message: str, area: str | None = None, hint: str | None = None) -> dict:
    d = {"code": code, "severity": "warning" if code.startswith("W") else "error", "file": file, "span": span, "message": message}
    if area is not None: d["area"] = area
    if hint is not None: d["hint"] = hint
    return d
def _revive_json(v):
    if isinstance(v, list): return [_revive_json(x) for x in v]
    if isinstance(v, dict) and len(v) == 1 and isinstance(v.get("$int"), str): return int(v["$int"])
    if isinstance(v, dict) and len(v) == 1 and isinstance(v.get("$map"), list):
        ps = [[_revive_json(k), _revive_json(x)] for k, x in v["$map"]]
        try: return {k: x for k, x in ps}
        except TypeError: return ps
    return {k: _revive_json(x) for k, x in v.items()} if isinstance(v, dict) else v
def _get(obj, *names, default=None):
    for n in names:
        if isinstance(obj, dict) and n in obj: return obj[n]
        if hasattr(obj, n): return getattr(obj, n)
    return default
def _is_none(v) -> bool: return v is None or type(v).__name__ in ("CanonNone", "_CanonNone") or (isinstance(v, dict) and v.get("tag") == "none" and len(v) == 1)
def _is_some(v) -> bool: return type(v).__name__ == "CanonSome" or (isinstance(v, dict) and v.get("tag") == "some" and "value" in v)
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
def _extract_dict(val) -> dict:
    if isinstance(val, dict): return val
    if hasattr(val, "model_dump"): return val.model_dump()
    if hasattr(val, "_fields") and isinstance(getattr(val, "_fields"), tuple): return dict(val._fields)
    if hasattr(val, "fields") and isinstance(getattr(val, "fields"), dict): return val.fields
    if dataclasses.is_dataclass(val) and not isinstance(val, type): return {f.name: getattr(val, f.name) for f in dataclasses.fields(val)}
    return dict(vars(val)) if hasattr(val, "__dict__") else {}
_MOD_CACHE: dict[str, object] = {}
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
            key = str(resolved); mod = _MOD_CACHE.get(key)
            if mod is None:
                mname = "_canon_ext_" + re.sub(r"[^A-Za-z0-9_]", "_", resolved.stem) + "_" + str(abs(hash(key)) % 1000000)
                sp = importlib.util.spec_from_file_location(mname, key)
                if sp is None or sp.loader is None: raise _RunnerDiagError("E501", f"Cannot load spec for '{resolved}'.")
                mod = importlib.util.module_from_spec(sp); sys.modules[mname] = mod; sp.loader.exec_module(mod); _MOD_CACHE[key] = mod
        else: mod = importlib.import_module(module_path)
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
    if k == "timestamp" and isinstance(val, int) and not isinstance(val, (bool, enum.Enum)):
        if codec.get("wire") == "string": return str(val)
        if codec.get("wire") == "bytes": return str(val).encode("utf-8")
    if k == "opaque" and codec.get("wire") == "bytes" and isinstance(val, str): return val.encode("utf-8")
    if k in ("int", "timestamp", "duration", "bool", "string", "opaque", "atom", "entity") or k == "refined": return val
    if dataclasses.is_dataclass(val) and not isinstance(val, type): return {f.name: _to_wire(getattr(val, f.name), None, codec) for f in dataclasses.fields(val)}
    if isinstance(val, (list, tuple, set, frozenset)): return [_to_wire(x, None, codec) for x in val]
    return {dk: _to_wire(dv, None, codec) for dk, dv in val.items()} if isinstance(val, dict) else val
def _is_strict_int(val) -> bool: return isinstance(val, int) and not isinstance(val, (bool, enum.Enum))
def _from_wire(val, sem_type, codec: dict, oracle_mod):
    t = _unwrap_type(sem_type) if isinstance(sem_type, dict) else None
    if not isinstance(t, dict): return val
    k = t.get("kind")
    if k == "unit":
        if val is not None: raise _WireDecodeError(f"Expected None for Unit, got {type(val).__name__}.")
        return None
    if k == "bool":
        if not isinstance(val, bool): raise _WireDecodeError(f"Expected bool for Bool, got {type(val).__name__}.")
        return val
    if k in ("int", "timestamp", "duration") or (k == "refined" and t.get("base") == "int"):
        if k == "timestamp" and codec.get("wire") == "string":
            if isinstance(val, str) and re.fullmatch(r"-?[0-9]+", val): return int(val)
            raise _WireDecodeError(f"Expected integer string for Timestamp, got {val!r}.")
        if k == "timestamp" and codec.get("wire") == "bytes":
            if isinstance(val, (bytes, bytearray)):
                try:
                    s = bytes(val).decode("utf-8")
                    if re.fullmatch(r"-?[0-9]+", s): return int(s)
                except UnicodeDecodeError: pass
            raise _WireDecodeError(f"Expected integer UTF-8 bytes for Timestamp, got {type(val).__name__}.")
        if not _is_strict_int(val): raise _WireDecodeError(f"Expected int for {k}, got {type(val).__name__}.")
        return val
    if k in ("string", "opaque", "atom", "entity") or (k == "refined" and t.get("base") == "string"):
        if k == "opaque" and codec.get("wire") == "bytes" and isinstance(val, (bytes, bytearray)):
            try: return bytes(val).decode("utf-8")
            except UnicodeDecodeError as exc: raise _WireDecodeError("Invalid UTF-8 bytes for Opaque.") from exc
        if isinstance(val, enum.Enum) and isinstance(val.value, str): return val.value
        if isinstance(val, str): return val
        raise _WireDecodeError(f"Expected str for {k}, got {type(val).__name__}.")
    if k in ("enum", "subset", "lattice"):
        if isinstance(val, enum.Enum): raw = val.value if isinstance(val.value, str) else val.name
        elif isinstance(val, str): raw = val
        else: raise _WireDecodeError(f"Expected str or Enum for {k}, got {type(val).__name__}.")
        cs = {v: ke for ke, v in (codec.get("enum_variants") or {}).items()}.get(raw, raw)
        cls = getattr(oracle_mod, t.get("pyName", ""), None) if oracle_mod else None
        if isinstance(cls, type) and issubclass(cls, enum.Enum):
            try: return cls(cs)
            except Exception: return cls[cs] if cs in cls.__members__ else cs
        return cs
    if k == "option":
        boxed = bool(t.get("boxed"))
        if _is_none(val): return getattr(oracle_mod, "CANON_NONE", None) if boxed else None
        inner = _from_wire(_get(val, "value") if _is_some(val) else val, t.get("elem"), codec, oracle_mod)
        return oracle_mod.canon_some(inner) if (boxed and oracle_mod and hasattr(oracle_mod, "canon_some")) else inner
    if k == "result":
        if hasattr(val, "ok"): ok_v, inner = val.ok, getattr(val, "value", None)
        elif isinstance(val, dict) and "ok" in val: ok_v, inner = val["ok"], val.get("value")
        else: ok_v, inner = True, val
        if not isinstance(ok_v, bool): raise _WireDecodeError(f"Expected bool for Result.ok, got {type(ok_v).__name__}.")
        conv = _from_wire(inner, t["ok"] if ok_v else t["err"], codec, oracle_mod)
        return (oracle_mod.ok(conv) if ok_v else oracle_mod.err(conv)) if (oracle_mod and hasattr(oracle_mod, "ok")) else {"ok": ok_v, "value": conv}
    if k in ("list", "set"):
        if not isinstance(val, (list, tuple, set, frozenset)): raise _WireDecodeError(f"Expected collection for {k}, got {type(val).__name__}.")
        items = tuple(_from_wire(x, t.get("elem"), codec, oracle_mod) for x in val)
        return oracle_mod.canon_sort(items) if (k == "set" and oracle_mod and hasattr(oracle_mod, "canon_sort")) else items
    if k == "tuple":
        elems = t.get("elems") or []
        if not isinstance(val, (list, tuple)) or len(val) != len(elems): raise _WireDecodeError(f"Expected {len(elems)}-tuple, got {type(val).__name__}.")
        return tuple(_from_wire(x, et, codec, oracle_mod) for x, et in zip(val, elems))
    if k == "map":
        if isinstance(val, dict): raw_pairs = val.items()
        elif isinstance(val, (list, tuple)) and all(isinstance(p, (list, tuple)) and len(p) == 2 for p in val): raw_pairs = val
        else: raise _WireDecodeError(f"Expected dict or pair sequence for map, got {type(val).__name__}.")
        pairs = tuple((_from_wire(ki, t["key"], codec, oracle_mod), _from_wire(vi, t["value"], codec, oracle_mod)) for ki, vi in raw_pairs)
        return oracle_mod.canon_sort_entries(pairs) if (oracle_mod and hasattr(oracle_mod, "canon_sort_entries")) else pairs
    if k == "record":
        if val is None or isinstance(val, (bool, int, float, str, bytes, bytearray, list, tuple, set, frozenset)):
            raise _WireDecodeError(f"Expected record/dict, got {type(val).__name__}.")
        raw = _extract_dict(val); fout = {fn: _from_wire(raw.get(fn, raw.get(_wire_field(fn, codec))), ft, codec, oracle_mod) for fn, ft in (t.get("fields") or {}).items()}
        cls = getattr(oracle_mod, t.get("pyName", ""), None) if oracle_mod else None
        if isinstance(cls, type) and dataclasses.is_dataclass(cls): return cls(**fout)
        return oracle_mod.canon_record_make(fout) if (oracle_mod and hasattr(oracle_mod, "canon_record_make")) else fout
    if k == "union":
        raw = _extract_dict(val) if not hasattr(val, "tag") else val; tag, args = _get(raw, "tag", "kind"), _get(raw, "args")
        if tag is None and isinstance(raw, dict):
            for vn, vc in (codec.get("variants") or {}).items():
                if raw.get(vc["tag_field"]) == vc["tag"]:
                    tag, fns = vn, vc.get("fields") or []; args = [raw.get(_wire_field(fn, codec), raw.get(fn)) for fn in fns] if fns else raw.get("args", ()); break
        variants = t.get("variants") or {}
        if not isinstance(tag, str) or tag not in variants: raise _WireDecodeError(f"Invalid union variant {tag!r}.")
        exp_args = variants[tag]
        if args is None and len(exp_args) == 0: args = ()
        if not isinstance(args, (list, tuple)) or len(args) != len(exp_args):
            raise _WireDecodeError(f"Union variant '{tag}' expects {len(exp_args)} arg(s), got {args!r}.")
        conv = tuple(_from_wire(a, at, codec, oracle_mod) for a, at in zip(args, exp_args))
        return oracle_mod.CanonVariant(tag, conv) if (oracle_mod and hasattr(oracle_mod, "CanonVariant")) else {"kind": tag, "args": conv}
    return val
def _sample_fallback(sem_type, oracle_mod, rng: random.Random, depth=0):
    if depth > 4 or not isinstance(sem_type, dict): return None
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
    if k == "map": ps = tuple((_sample_fallback(t["key"], oracle_mod, rng, depth + 1), _sample_fallback(t["value"], oracle_mod, rng, depth + 1)) for _ in range(rng.randint(0, 3))); return oracle_mod.canon_sort_entries(ps) if hasattr(oracle_mod, "canon_sort_entries") else ps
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
        eff, cw, strat = {**base_codec, **(sc.get("codec") or {})}, sc.get("customWireSamples"), (arbs.get(sc["targetName"]) or arbs.get(sc["targetPyName"]) if isinstance(arbs, dict) else None)
        samples = list(cw) if cw is not None else None
        if samples is None and callable(strat) and st is not None:
            try: samples = [so.example() for _ in range(20)] if hasattr(so := strat(), "example") else None
            except Exception: samples = None
        if samples is None: samples = [_sample_fallback(sc["semType"], oracle_mod, rng) for _ in range(20)]
        for smp in samples:
            ran += 1; wire = _revive_json(smp) if cw is not None else _to_wire(smp, sc["semType"], eff)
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
def _load_binds_fns(binds_fns: list, base_codec: dict, oracle_mod, ws: str, spec_file: str, area: str, diags: list) -> dict:
    bound: dict[str, object] = {}
    for bf in binds_fns:
        try:
            fn = _load_python_symbol(ws, spec_file, bf["modulePath"], bf["exportName"])
            if not callable(fn): raise _RunnerDiagError("E501", f"binds fn '{bf['name']}' target '{bf['exportName']}' is not callable.")
        except _RunnerDiagError as err: diags.append(_diag(err.code, spec_file, bf["span"], err.message, area)); continue
        eff = {**base_codec, **(bf.get("codec") or {})}
        def _wrap(raw_fn, pts, rt, cdc):
            def _fn(*args):
                wa = [_to_wire(a, pt, cdc) for a, pt in zip(args, pts)]
                res = asyncio.run(raw_fn(*wa)) if inspect.iscoroutinefunction(raw_fn) else raw_fn(*wa)
                return _from_wire(asyncio.run(res) if inspect.isawaitable(res) else res, rt, cdc, oracle_mod)
            return _fn
        bound[bf["name"]] = _wrap(fn, bf["paramTypes"], bf["returnType"], eff)
    if callable(setter := getattr(oracle_mod, "set_external_binds_fns", None)): setter(bound)
    return bound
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
def _run_laws(oracle_mod, area: str, spec_file: str, area_span: dict, fc_runs: int, seed: int, has_ext: bool, hits: dict, diags: list) -> int:
    ran, opts = 0, {"seed": seed, "num_runs": fc_runs, "hits": hits}
    if callable(pure_fn := getattr(oracle_mod, "check_pure_laws", None)):
        ran += 1
        try:
            if (fail := _call_law_fn(pure_fn, opts=opts)) is not None:
                diags.append(_diag("E403", spec_file, area_span, f"Pure law '{_get(fail, 'law', default='pure')}' failed: {_to_json_safe(_get(fail, 'witness', default={}))}", area))
        except _WireDecodeError as exc: diags.append(_diag("E403", spec_file, area_span, f"Pure law wire decode error: {exc}", area))
    if callable(any_fn := getattr(oracle_mod, "check_any_laws", None)):
        states, arb_w = [oracle_mod.create_initial_state()], getattr(oracle_mod, "arb_valid_world", None)
        if callable(arb_w) and hypothesis is not None and st is not None:
            try:
                @hypothesis.settings(max_examples=min(fc_runs, 16), database=None, deadline=None)
                @hypothesis.seed(seed)
                @hypothesis.given(w=arb_w())
                def _col(w): states.append(w)
                _col()
            except Exception: pass
        ran += 1
        try:
            if (fail := _call_law_fn(any_fn, states, opts=opts)) is not None:
                diags.append(_diag("E403", spec_file, area_span, f"Any-state law '{_get(fail, 'law', default='any')}' failed: {_to_json_safe(_get(fail, 'witness', default={}))}", area))
        except _WireDecodeError as exc: diags.append(_diag("E403", spec_file, area_span, f"Any-state law wire decode error: {exc}", area))
    for cl in (getattr(oracle_mod, "CONDITIONAL_LAWS", ()) or ()):
        if _get(cl, "mode") in ("pure", "any") and hits.get(_get(cl, "name"), 0) == 0:
            diags.append(_diag("W406", spec_file, area_span, f"Conditional law '{_get(cl, 'name')}' ({_get(cl, 'mode')}) was never satisfied (vacuous across {fc_runs} runs).", area))
    return ran
`;
