/**
 * Embedded Python 3.12+ core helpers for Canon verification:
 * symbol loading, codec marshaling, schema checks, external examples, and laws.
 */
export const PY_RUNNER_CORE_SCRIPT: string = `import sys, json, os, time, inspect, asyncio, concurrent.futures, importlib, importlib.util, dataclasses, enum, re, random; sys.dont_write_bytecode = True
from decimal import Decimal as _PyDecimal, InvalidOperation as _PyDecErr
from pathlib import Path
try: import hypothesis; from hypothesis import strategies as st
except ImportError: hypothesis = st = None
class _RunnerDiagError(Exception):
    def __init__(self, code: str, message: str, hint: str | None = None, law: str | None = None, qcall=None):
        super().__init__(message); self.code, self.message, self.hint, self.law, self.qcall = code, message, hint, law, qcall
class _WireDecodeError(ValueError): pass
def _diag(code: str, file: str, span: dict, message: str, area: str | None = None, hint: str | None = None) -> dict:
    d = {"code": code, "severity": "warning" if code.startswith("W") else "error", "file": file, "span": span, "message": message}
    if area is not None: d["area"] = area
    if hint is not None: d["hint"] = hint
    return d
def _revive_json(v):
    if isinstance(v, list): return [_revive_json(x) for x in v]
    if isinstance(v, dict) and len(v) == 1 and isinstance(v.get("$int"), str): return int(v["$int"])
    if isinstance(v, dict) and len(v) == 1 and isinstance(v.get("$bytes"), str): return bytes.fromhex(v["$bytes"])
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
    if isinstance(v, (bytes, bytearray)): return bytes(v).hex()
    if isinstance(v, _PyDecimal): return str(v)
    if isinstance(v, enum.Enum): return v.value if isinstance(v.value, (str, int, bool)) else v.name
    if _is_none(v): return None
    if _is_some(v): return {"tag": "some", "value": _to_json_safe(_get(v, "value"))}
    if hasattr(v, "ok") and hasattr(v, "value"): return {"ok": bool(v.ok), "value": _to_json_safe(v.value)}
    if hasattr(v, "start") and hasattr(v, "end") and not isinstance(v, dict): return {"start": _to_json_safe(v.start), "end": _to_json_safe(v.end)}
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
    if isinstance(val, enum.IntEnum): return int(val)
    if isinstance(val, enum.Enum): return (codec.get("enum_variants") or {}).get(s := (val.value if isinstance(val.value, str) else val.name), s)
    if hasattr(val, "model_dump"): return _to_json_safe(val.model_dump())
    t = _unwrap_type(sem_type) if isinstance(sem_type, dict) else None
    k = t.get("kind") if isinstance(t, dict) else None
    if k == "option": return _to_wire(val, t.get("elem"), codec)
    if k == "result": ok_v = bool(_get(val, "ok", default=True)); return {"ok": ok_v, "value": _to_wire(_get(val, "value", default=val), t["ok"] if ok_v else t["err"], codec)}
    if k in ("enum", "subset", "lattice"):
        iv = t.get("intValues")
        if isinstance(iv, dict):
            if isinstance(val, int) and not isinstance(val, bool): return int(val)
            return iv.get(str(val), val)
        return (codec.get("enum_variants") or {}).get(str(val), str(val))
    if k == "record":
        raw, out, fo = _extract_dict(val), {}, codec.get("field_options") or {}
        for fn, ft in (t.get("fields") or {}).items():
            wf = _wire_field(fn, codec)
            fv = next((raw[k] for k in (fn, wf, f"{fn}_") if k in raw), None)
            ft_u = _unwrap_type(ft) if isinstance(ft, dict) else None
            if isinstance(ft_u, dict) and ft_u.get("kind") == "option" and _is_none(fv) and fo.get(fn, fo.get(wf, codec.get("option", "null"))) in ("omit", "undefined"): continue
            out[wf] = _to_wire(fv, ft, codec)
        return out
    if k == "decimal":
        sc = int(t.get("scale", 0))
        if isinstance(val, _PyDecimal): return f"{val:.{sc}f}" if sc > 0 else f"{val:.0f}"
        if isinstance(val, dict) and "mantissa" in val and "scale" in val:
            d = _PyDecimal(int(val["mantissa"])) / (_PyDecimal(10) ** int(val["scale"]))
            return f"{d:.{sc}f}" if sc > 0 else f"{d:.0f}"
        return str(val)
    if k == "interval":
        return {"start": _to_wire(_get(val, "start"), t.get("elem"), codec), "end": _to_wire(_get(val, "end"), t.get("elem"), codec)}
    if k == "union":
        tag, args = _get(val, "tag", "kind"), _get(val, "args", default=())
        nvs = (t.get("namedVariants") or {}).get(tag)
        ats, vc = (t.get("variants") or {}).get(tag, []), (codec.get("variants") or {}).get(tag)
        if nvs is not None:
            out = {(vc["tag_field"] if vc else "kind"): (vc["tag"] if vc else tag)}
            fo = codec.get("field_options") or {}
            for i, nf in enumerate(nvs):
                fn, ft = nf["name"], nf["type"]
                wf = (vc["fields"][i] if vc and vc.get("fields") and i < len(vc["fields"]) else _wire_field(fn, codec))
                fv = args[i] if (isinstance(args, (list, tuple)) and i < len(args)) else _get(val, fn)
                ft_u = _unwrap_type(ft) if isinstance(ft, dict) else None
                if isinstance(ft_u, dict) and ft_u.get("kind") == "option" and not ft_u.get("boxed") and _is_none(fv) and fo.get(fn, fo.get(wf, codec.get("option", "null"))) in ("omit", "undefined"): continue
                out[wf] = _to_wire(fv, ft, codec)
            return out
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
    if k == "bytes":
        if isinstance(val, (bytes, bytearray)): return bytes(val)
        raise _WireDecodeError(f"Expected bytes for Bytes, got {type(val).__name__}.")
    if k in ("string", "opaque", "atom", "entity") or (k == "refined" and t.get("base") == "string"):
        if k == "opaque" and codec.get("wire") == "bytes" and isinstance(val, (bytes, bytearray)):
            try: return bytes(val).decode("utf-8")
            except UnicodeDecodeError as exc: raise _WireDecodeError("Invalid UTF-8 bytes for Opaque.") from exc
        if isinstance(val, enum.Enum) and isinstance(val.value, str): return val.value
        if isinstance(val, str): return val
        raise _WireDecodeError(f"Expected str for {k}, got {type(val).__name__}.")
    if k in ("enum", "subset", "lattice"):
        iv = t.get("intValues")
        if isinstance(iv, dict):
            if isinstance(val, enum.IntEnum): raw_int = int(val)
            elif isinstance(val, int) and not isinstance(val, bool): raw_int = int(val)
            else: raise _WireDecodeError(f"Expected int or IntEnum for {k}, got {type(val).__name__}.")
            if raw_int not in iv.values(): raise _WireDecodeError(f"Invalid {k} integer member: {raw_int!r}.")
            cls = getattr(oracle_mod, t.get("pyName", ""), None) if oracle_mod else None
            if isinstance(cls, type) and issubclass(cls, enum.IntEnum):
                try: return cls(raw_int)
                except Exception: return raw_int
            return raw_int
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
    if k == "decimal":
        prec, sc = int(t.get("precision", 38)), int(t.get("scale", 0))
        if isinstance(val, _PyDecimal):
            if not val.is_finite(): raise _WireDecodeError(f"Non-finite Decimal: {val!r}")
            s_val = f"{val:f}"
        elif isinstance(val, str):
            if not re.fullmatch(r"-?[0-9]+(?:\\.[0-9]+)?", val): raise _WireDecodeError(f"Invalid decimal literal: {val!r}")
            s_val = val
        elif isinstance(val, dict) and "mantissa" in val and "scale" in val:
            m_i, s_i = int(val["mantissa"]), int(val["scale"])
            if s_i != sc: raise _WireDecodeError(f"Decimal scale mismatch: expected {sc}, got {s_i}.")
            if abs(m_i) >= 10 ** prec: raise _WireDecodeError(f"Decimal exceeds precision {prec}.")
            return oracle_mod._canon_dec_from_mantissa(m_i, s_i) if (oracle_mod and hasattr(oracle_mod, "_canon_dec_from_mantissa")) else (_PyDecimal(m_i) / (_PyDecimal(10) ** s_i))
        else: raise _WireDecodeError(f"Expected decimal str or Decimal, got {type(val).__name__}.")
        parts = s_val.lstrip("-").split(".")
        frac_len = len(parts[1]) if len(parts) == 2 else 0
        if frac_len != sc: raise _WireDecodeError(f"Expected decimal scale {sc}, got {frac_len} in {val!r}.")
        mant = int(parts[0] + (parts[1] if len(parts) == 2 else ""))
        if mant >= 10 ** prec: raise _WireDecodeError(f"Decimal {val!r} exceeds precision {prec}.")
        if s_val.startswith("-"): mant = -mant
        return oracle_mod._canon_dec_from_mantissa(mant, sc) if (oracle_mod and hasattr(oracle_mod, "_canon_dec_from_mantissa")) else _PyDecimal(s_val)
    if k == "interval":
        if isinstance(val, dict):
            if "start" not in val or "end" not in val: raise _WireDecodeError("Interval requires 'start' and 'end'.")
            s_raw, e_raw = val["start"], val["end"]
        elif hasattr(val, "start") and hasattr(val, "end"): s_raw, e_raw = val.start, val.end
        else: raise _WireDecodeError(f"Expected Interval object, got {type(val).__name__}.")
        sv, ev = _from_wire(s_raw, t.get("elem"), codec, oracle_mod), _from_wire(e_raw, t.get("elem"), codec, oracle_mod)
        cmp_fn = getattr(oracle_mod, "canon_compare", None)
        if callable(cmp_fn) and cmp_fn(sv, ev) > 0: raise _WireDecodeError(f"Invalid Interval: start {sv!r} > end {ev!r}.")
        return oracle_mod.interval_of(sv, ev) if (oracle_mod and hasattr(oracle_mod, "interval_of")) else {"start": sv, "end": ev}
    if k == "map":
        if isinstance(val, dict): raw_pairs = list(val.items())
        elif isinstance(val, (list, tuple)) and all(isinstance(p, (list, tuple)) and len(p) == 2 for p in val): raw_pairs = list(val)
        else: raise _WireDecodeError(f"Expected dict or pair sequence for map, got {type(val).__name__}.")
        pairs = tuple((_from_wire(ki, t["key"], codec, oracle_mod), _from_wire(vi, t["value"], codec, oracle_mod)) for ki, vi in raw_pairs)
        ceq = getattr(oracle_mod, "canon_eq", lambda a, b: a == b)
        seen_keys = []
        for ki, _ in pairs:
            if any(ceq(sk, ki) for sk in seen_keys): raise _WireDecodeError(f"Duplicate semantic Map key: {ki!r}.")
            seen_keys.append(ki)
        return oracle_mod.canon_sort_entries(pairs) if (oracle_mod and hasattr(oracle_mod, "canon_sort_entries")) else pairs
    if k == "record":
        if val is None or isinstance(val, (bool, int, float, str, bytes, bytearray, list, tuple, set, frozenset)):
            raise _WireDecodeError(f"Expected record/dict, got {type(val).__name__}.")
        raw = _extract_dict(val); fout = {fn: _from_wire(next((raw[k] for k in (fn, _wire_field(fn, codec), f"{fn}_") if k in raw), None), ft, codec, oracle_mod) for fn, ft in (t.get("fields") or {}).items()}
        cls = getattr(oracle_mod, t.get("pyName", ""), None) if oracle_mod else None
        if isinstance(cls, type) and dataclasses.is_dataclass(cls):
            d_fields = [f.name for f in dataclasses.fields(cls)]
            if len(d_fields) == len(fout) and not all(k in cls.__dataclass_fields__ for k in fout):
                return cls(**{df: v for df, v in zip(d_fields, fout.values())})
            return cls(**fout)
        return oracle_mod.canon_record_make(fout) if (oracle_mod and hasattr(oracle_mod, "canon_record_make")) else fout
    if k == "union":
        raw = _extract_dict(val) if not hasattr(val, "tag") else val
        tag, args = _get(raw, "tag", "kind"), _get(raw, "args")
        vc_matched = None
        if tag is None and isinstance(raw, dict):
            for vn, vc in (codec.get("variants") or {}).items():
                if raw.get(vc["tag_field"]) == vc["tag"]:
                    tag, vc_matched = vn, vc; break
        variants = t.get("variants") or {}
        if not isinstance(tag, str) or tag not in variants: raise _WireDecodeError(f"Invalid union variant {tag!r}.")
        nvs = (t.get("namedVariants") or {}).get(tag)
        if nvs is not None and not isinstance(args, (list, tuple)):
            rdict = raw if isinstance(raw, dict) else _extract_dict(raw)
            vc_use = vc_matched or (codec.get("variants") or {}).get(tag)
            conv_list = []
            for i, nf in enumerate(nvs):
                fn, ft = nf["name"], nf["type"]
                wf = (vc_use["fields"][i] if vc_use and vc_use.get("fields") and i < len(vc_use["fields"]) else _wire_field(fn, codec))
                ft_u = _unwrap_type(ft) if isinstance(ft, dict) else None
                present = any(ck in rdict for ck in (wf, fn, f"{fn}_"))
                if not present and not (isinstance(ft_u, dict) and ft_u.get("kind") == "option"):
                    raise _WireDecodeError(f"Missing required field '{wf}' in union variant '{tag}'.")
                fv = next((rdict[ck] for ck in (wf, fn, f"{fn}_") if ck in rdict), None)
                conv_list.append(_from_wire(fv, ft, codec, oracle_mod))
            conv = tuple(conv_list)
            return oracle_mod.CanonVariant(tag, conv) if (oracle_mod and hasattr(oracle_mod, "CanonVariant")) else {"kind": tag, "args": conv}
        if vc_matched is not None:
            fns = vc_matched.get("fields") or []
            if fns and isinstance(raw, dict): args = [raw.get(_wire_field(fn, codec), raw.get(fn)) for fn in fns]
            elif args is None: args = ()
        exp_args = variants[tag]
        if args is None and len(exp_args) == 0: args = ()
        if not isinstance(args, (list, tuple)) or len(args) != len(exp_args):
            raise _WireDecodeError(f"Union variant '{tag}' expects {len(exp_args)} arg(s), got {args!r}.")
        conv = tuple(_from_wire(a, at, codec, oracle_mod) for a, at in zip(args, exp_args))
        return oracle_mod.CanonVariant(tag, conv) if (oracle_mod and hasattr(oracle_mod, "CanonVariant")) else {"kind": tag, "args": conv}
    return val
def _sample_fallback(sem_type, oracle_mod, rng: random.Random, depth=0, state=None):
    if depth > 4 or not isinstance(sem_type, dict): return None
    if sem_type.get("kind") == "refined_alias":
        wf = getattr(oracle_mod, f"wf_{sem_type.get('pyName') or sem_type.get('name', '')}", None) if oracle_mod else None
        for _ in range(64):
            cand = _sample_fallback(sem_type.get("base"), oracle_mod, rng, depth, state)
            if not callable(wf) or wf(cand): return cand
        raise _WireDecodeError(f"Could not sample refined_alias '{sem_type.get('name')}'")
    t = _unwrap_type(sem_type); k = t.get("kind")
    if k == "bool": return rng.choice([True, False])
    if k in ("int", "duration", "timestamp"): return rng.randint(0 if k == "timestamp" else -100, 10000 if k == "timestamp" else 100)
    if k == "decimal":
        prec, sc = int(t.get("precision", 18)), int(t.get("scale", 0))
        hi = min(10 ** max(0, prec) - 1, 10000)
        mant = rng.randint(-hi, hi)
        return oracle_mod._canon_dec_from_mantissa(mant, sc) if (oracle_mod and hasattr(oracle_mod, "_canon_dec_from_mantissa")) else (_PyDecimal(mant) / (_PyDecimal(10) ** sc))
    if k == "bytes":
        lo = max(0, int(t.get("min", 0))) if t.get("min") is not None else 0
        hi = min(16, max(lo, int(t.get("max", 8)))) if t.get("max") is not None else max(lo, 8)
        return bytes(rng.getrandbits(8) for _ in range(rng.randint(lo, hi)))
    if k == "interval":
        et = t.get("elem")
        sv = _sample_fallback(et, oracle_mod, rng, depth + 1, state)
        ev = _sample_fallback(et, oracle_mod, rng, depth + 1, state)
        if sv is None or ev is None: return None
        cmp_fn = getattr(oracle_mod, "canon_compare", None)
        if callable(cmp_fn):
            if cmp_fn(sv, ev) > 0: sv, ev = ev, sv
        else:
            try:
                if sv > ev: sv, ev = ev, sv
            except TypeError: pass
        return oracle_mod.interval_of(sv, ev) if (oracle_mod and hasattr(oracle_mod, "interval_of")) else {"start": sv, "end": ev}
    if k == "entity":
        if state is None: return None
        ek = t.get("name") or ""
        pool = _extract_dict(_get(state, "entities", default={})).get(ek)
        if not isinstance(pool, dict) or not pool:
            for dep in _extract_dict(_get(state, "imported", default={})).values():
                dp = _extract_dict(_get(dep, "entities", default={})).get(ek)
                if isinstance(dp, dict) and dp: pool = dp; break
        return rng.choice(list(pool.keys())) if (isinstance(pool, dict) and pool) else None
    if k == "atom":
        if state is None: return None
        ak = t.get("name") or ""
        pool = _extract_dict(_get(state, "atoms", default={})).get(ak)
        if not pool:
            for dep in _extract_dict(_get(state, "imported", default={})).values():
                dp = _extract_dict(_get(dep, "atoms", default={})).get(ak)
                if dp: pool = dp; break
        return rng.choice(list(pool)) if pool else None
    if k in ("string", "opaque"): return f"{t.get('name', 'Opaque')}#{rng.randint(1, 8)}" if k == "opaque" else "".join(rng.choices("abc012 ", k=rng.randint(0, 8)))
    if k == "refined":
        if t.get("base") == "int": return rng.randint(int(t["min"]), int(t["max"]))
        if t.get("pool"): return rng.choice(t["pool"])
        al = {"digits": "0123456789", "hex": "0123456789abcdef"}.get(t.get("alphabet"), "abcxyz01")
        return "".join(rng.choices(al, k=rng.randint(max(0, int(t["min"])), min(24, max(0, int(t["max"]))))))
    if k in ("enum", "subset", "lattice"): ms = t.get("members") or []; return _from_wire(rng.choice(ms), t, {}, oracle_mod) if ms else None
    if k == "option": return _from_wire(None if rng.random() < 0.25 else _sample_fallback(t.get("elem"), oracle_mod, rng, depth + 1, state), t, {}, oracle_mod)
    if k == "result": b = rng.random() < 0.5; v = _sample_fallback(t["ok"] if b else t["err"], oracle_mod, rng, depth + 1, state); return oracle_mod.ok(v) if b else oracle_mod.err(v)
    if k in ("list", "set"): return tuple(_sample_fallback(t["elem"], oracle_mod, rng, depth + 1, state) for _ in range(rng.randint(0, 3)))
    if k == "tuple": return tuple(_sample_fallback(e, oracle_mod, rng, depth + 1, state) for e in (t.get("elems") or []))
    if k == "map": ps = tuple((_sample_fallback(t["key"], oracle_mod, rng, depth + 1, state), _sample_fallback(t["value"], oracle_mod, rng, depth + 1, state)) for _ in range(rng.randint(0, 3))); return oracle_mod.canon_sort_entries(ps) if hasattr(oracle_mod, "canon_sort_entries") else ps
    if k == "record": return _from_wire({fn: _sample_fallback(ft, oracle_mod, rng, depth + 1, state) for fn, ft in (t.get("fields") or {}).items()}, t, {}, oracle_mod)
    if k == "union":
        vs = list((t.get("variants") or {}).items()); vn, ats = rng.choice(vs) if vs else (None, [])
        return oracle_mod.CanonVariant(vn, tuple(_sample_fallback(at, oracle_mod, rng, depth + 1, state) for at in ats)) if vn else None
    return None
def _run_binds_schema_checks(oracle_mod, schemas: list, base_codec: dict, seed: int, ws: str, spec_file: str, area: str, diags: list) -> int:
    ran, rng, arbs = 0, random.Random(seed), (getattr(oracle_mod, "arbitraries", None) or {})
    for sc in schemas:
        try: sym = _load_python_symbol(ws, spec_file, sc["modulePath"], sc["exportName"])
        except _RunnerDiagError as err: diags.append(_diag(err.code, spec_file, sc["span"], err.message, area)); continue
        eff, cw, strat = {**base_codec, **(sc.get("codec") or {})}, sc.get("customWireSamples"), (arbs.get(sc["targetName"]) or arbs.get(sc["targetPyName"]) if isinstance(arbs, dict) else None)
        samples = list(cw) if cw is not None else None
        descs, sv_fn, lcg_cls = getattr(oracle_mod, "_NAMED_TYPE_DESCS", {}), getattr(oracle_mod, "sample_value", None), getattr(oracle_mod, "_LcgRng", None)
        tkey = sc["targetName"] if (isinstance(descs, dict) and sc["targetName"] in descs) else (sc.get("targetPyName") if (isinstance(descs, dict) and sc.get("targetPyName") in descs) else None)
        if samples is None and tkey is not None and callable(sv_fn) and lcg_cls is not None:
            try:
                lcg = lcg_cls(seed); s0 = oracle_mod.sample_initial_state(lcg) if hasattr(oracle_mod, "sample_initial_state") else None
                samples = [sv_fn(tkey, lcg, s0) for _ in range(20)]
            except Exception: samples = None
        if samples is None and callable(strat) and st is not None:
            try: samples = [so.example() for _ in range(20)] if hasattr(so := strat(), "example") else None
            except Exception: samples = None
        if samples is None:
            samples = []
            for _ in range(20):
                try: samples.append(_sample_fallback(sc["semType"], oracle_mod, rng))
                except Exception: pass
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
def _apply_wire_to_canon(val, node, codec=None):
    if not node or node.get("kind") == "identity" or val is None: return val
    k = node["kind"]
    if k == "enum_map":
        bij = node["bijection"]
        if bij.get("hasOverlap"): return val
        raw = (val.value if isinstance(val.value, str) else val.name) if isinstance(val, enum.Enum) else val
        return bij["wireToCanon"].get(raw, raw) if isinstance(raw, str) else val
    if k == "option":
        if isinstance(val, dict) and val.get("tag") == "none": return None
        if isinstance(val, dict) and val.get("tag") == "some": return {**val, "value": _apply_wire_to_canon(val["value"], node["elem"], codec)}
        return _apply_wire_to_canon(val, node["elem"], codec)
    if k == "result":
        if isinstance(val, dict) and "ok" in val:
            fk = "value" if "value" in val else ("error" if "error" in val else None)
            if fk is not None: return {**val, fk: _apply_wire_to_canon(val[fk], node["ok"] if val["ok"] else node["err"], codec)}
        elif hasattr(val, "ok") and not isinstance(val, (bool, int, str, bytes, list, tuple, set, dict)):
            ok_v = bool(getattr(val, "ok"))
            pay = _apply_wire_to_canon(getattr(val, "value", None), node["ok"] if ok_v else node["err"], codec)
            return {"ok": ok_v, "value": pay}
        return val
    if k in ("list", "set") and isinstance(val, (list, tuple, set, frozenset)):
        mapped = [_apply_wire_to_canon(x, node["elem"], codec) for x in val]
        return type(val)(mapped)
    if k == "tuple" and isinstance(val, (list, tuple)):
        return type(val)(_apply_wire_to_canon(x, nt, codec) for x, nt in zip(val, node["elems"]))
    if k == "map":
        if isinstance(val, dict): return {_apply_wire_to_canon(mk, node["key"], codec): _apply_wire_to_canon(mv, node["value"], codec) for mk, mv in val.items()}
        if isinstance(val, (list, tuple)): return type(val)((_apply_wire_to_canon(p[0], node["key"], codec), _apply_wire_to_canon(p[1], node["value"], codec)) for p in val)
        return val
    if k == "record":
        raw_d = val if isinstance(val, dict) else (_extract_dict(val) if ((dataclasses.is_dataclass(val) and not isinstance(val, type)) or hasattr(val, "model_dump")) else None)
        if isinstance(raw_d, dict):
            out = dict(raw_d)
            for fn, fnode in (node.get("fields") or {}).items():
                wk = _wire_field(fn, codec) if isinstance(codec, dict) else fn
                if wk in out: out[wk] = _apply_wire_to_canon(out[wk], fnode, codec)
                elif fn in out: out[fn] = _apply_wire_to_canon(out[fn], fnode, codec)
            return out
    return val
def _collect_overlap_enum_keys(node, out: set):
    if not node: return
    k = node.get("kind")
    if k == "enum_map":
        bij = node["bijection"]
        if bij.get("hasOverlap"): out.update(bij["canonToWire"].keys())
    elif k in ("option", "list", "set"): _collect_overlap_enum_keys(node.get("elem"), out)
    elif k == "result": _collect_overlap_enum_keys(node.get("ok"), out); _collect_overlap_enum_keys(node.get("err"), out)
    elif k == "tuple":
        for el in node.get("elems") or (): _collect_overlap_enum_keys(el, out)
    elif k == "map": _collect_overlap_enum_keys(node.get("key"), out); _collect_overlap_enum_keys(node.get("value"), out)
    elif k == "record":
        for fv in (node.get("fields") or {}).values(): _collect_overlap_enum_keys(fv, out)
def _load_binds_fns(binds_fns: list, base_codec: dict, oracle_mod, ws: str, spec_file: str, area: str, diags: list) -> dict:
    bound: dict[str, object] = {}
    for bf in binds_fns:
        try:
            fn = _load_python_symbol(ws, spec_file, bf["modulePath"], bf["exportName"])
            if not callable(fn): raise _RunnerDiagError("E501", f"binds fn '{bf['name']}' target '{bf['exportName']}' is not callable.")
        except _RunnerDiagError as err: diags.append(_diag(err.code, spec_file, bf["span"], err.message, area)); continue
        eff = {**base_codec, **(bf.get("codec") or {})}
        wcp = bf.get("wireCodecPlan")
        ret_tr = wcp.get("returnTransform") if wcp else None
        if wcp and wcp.get("hasAnyOverlap") and isinstance(eff.get("enum_variants"), dict):
            ov_keys: set = set()
            for p_info in wcp.get("params") or ():
                _collect_overlap_enum_keys(p_info.get("transform"), ov_keys)
            _collect_overlap_enum_keys(ret_tr, ov_keys)
            if ov_keys:
                eff = {**eff, "enum_variants": {ke: va for ke, va in eff["enum_variants"].items() if ke not in ov_keys}}
        def _wrap(raw_fn, pts, rt, cdc, rtr):
            def _fn(*args):
                wa = [_to_wire(a, pt, cdc) for a, pt in zip(args, pts)]
                raw_ret = _invoke_maybe_async(raw_fn, *wa)
                return _from_wire(_apply_wire_to_canon(raw_ret, rtr, cdc) if rtr else raw_ret, rt, cdc, oracle_mod)
            return _fn
        bound[bf["name"]] = _wrap(fn, bf["paramTypes"], bf["returnType"], eff, ret_tr)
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
                "int_to_str": lambda: str(args[0]), "join_str": lambda: str(args[1]).join(args[0]),
                "slice_str": lambda: (lambda _s, _st, _en: (lambda _lo: _s[_lo:max(_lo, min(_en, len(_s)))])(max(0, min(_st, len(_s)))))(str(args[0]), int(args[1]), int(args[2])),
                "index_of_str": lambda: (lambda _s, _sub, _f=0: (lambda _st: None if _st > len(_s) else (_st if _sub == "" else (lambda _i: None if _i < 0 else _i)(_s.find(_sub, _st))))(max(0, _f)))(str(args[0]), str(args[1]), int(args[2]) if len(args) > 2 else 0),
                "trim": lambda: str(args[0]).strip(), "lower_ascii": lambda: str(args[0]).lower(), "upper_ascii": lambda: str(args[0]).upper(),
                "contains": lambda: args[1] in args[0], "timestamp_of": lambda: int(args[0]), "duration_of": lambda: int(args[0]), "ticks_of": lambda: int(args[0]),
                "unwrap_or": lambda: args[1] if _is_none(args[0]) else (_get(args[0], "value") if _is_some(args[0]) else args[0]),
                "__unwrap_some": lambda: _get(args[0], "value") if _is_some(args[0]) else args[0],
                "some": lambda: om.canon_some(args[0]) if (isinstance(e.get("type"), dict) and e["type"].get("boxed") and hasattr(om, "canon_some")) else args[0]}
        if bn in bmap: return bmap[bn]()
    raise _RunnerDiagError("E401", f"Unsupported expression '{k}' in external example.")
`;
