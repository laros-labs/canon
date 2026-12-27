/**
 * Python 3.12+ AST extractor helpers for Semantic Code Hygiene Pillars 2 (`W535`),
 * 3 (`W536`), and 6 (`W537`). Composed into `PY_AST_CODE_HYGIENE_SCRIPT`.
 */
export const PY_AST_CODE_HYGIENE_CHECKS_SRC: string = String.raw`
# ---- Pillar 2: Honesty (oracle echoes, passthroughs, casts, hollow hooks, type ignores, raw json.loads) ----
PY_BUILTIN_TYPES = {"dict", "list", "set", "tuple", "str", "int", "float", "bool", "bytes", "object", "Any"}
PY_FRAMEWORK_DECORATOR_ATTRS = {"get", "post", "put", "delete", "patch", "head", "options", "route", "websocket", "command", "group", "fixture", "task", "shared_task", "middleware", "exception_handler", "on_event", "property", "callback"}
PY_VALIDATOR_NAMES = {"model_validate", "model_validate_json", "validate_python", "validate_json", "parse_obj"}
PY_BUILTIN_FNS = {
  "abs", "all", "any", "bool", "bytes", "chr", "complex", "dict", "divmod", "enumerate", "filter", "float",
  "frozenset", "getattr", "hasattr", "hash", "hex", "id", "int", "isinstance", "issubclass", "iter", "len",
  "list", "map", "max", "min", "next", "object", "oct", "ord", "pow", "print", "range", "repr", "reversed",
  "round", "set", "setattr", "slice", "sorted", "str", "sum", "super", "tuple", "type", "zip",
}

def _dotted_full(expr):
  parts, cur = [], expr
  while isinstance(cur, ast.Attribute):
    parts.append(cur.attr); cur = cur.value
  if isinstance(cur, ast.Name):
    parts.append(cur.id); return ".".join(reversed(parts))
  return None

def _is_comment_type_ignore(txt):
  hits = []
  try:
    for tok in tokenize.generate_tokens(io.StringIO(txt).readline):
      if tok.type == tokenize.COMMENT and "# type: ignore" in tok.string:
        hits.append((tok.start[0], tok.start[1] + tok.string.index("# type: ignore") + 1))
  except tokenize.TokenError:
    for idx, line in enumerate(txt.splitlines(), 1):
      if "# type: ignore" in line:
        hits.append((idx, line.index("# type: ignore") + 1))
  return hits

def _is_abstract_or_protocol_method(fn_node, in_protocol):
  if in_protocol: return True
  for dec in fn_node.decorator_list:
    nm = dec.id if isinstance(dec, ast.Name) else (dec.attr if isinstance(dec, ast.Attribute) else None)
    if nm == "abstractmethod": return True
  body = [st for st in fn_node.body if not (isinstance(st, ast.Expr) and isinstance(st.value, ast.Constant) and isinstance(st.value.value, str))]
  if not body: return True
  if len(body) == 1:
    st = body[0]
    if isinstance(st, ast.Expr) and isinstance(st.value, ast.Constant) and st.value.value is Ellipsis: return True
    if isinstance(st, ast.Raise) and isinstance(st.exc, (ast.Name, ast.Call)):
      en = st.exc.id if isinstance(st.exc, ast.Name) else (st.exc.func.id if isinstance(st.exc.func, ast.Name) else None)
      if en == "NotImplementedError": return True
  return False

def _shallow_walk(node):
  # Walks AST in source order inside a function without descending into nested defs/classes
  stack = list(reversed(list(ast.iter_child_nodes(node))))
  while stack:
    cur = stack.pop()
    yield cur
    if isinstance(cur, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)): continue
    stack.extend(reversed(list(ast.iter_child_nodes(cur))))

def _is_json_loads_call(call, jl_aliases, jm_aliases):
  if not isinstance(call, ast.Call): return False
  if isinstance(call.func, ast.Name) and call.func.id in jl_aliases: return True
  if isinstance(call.func, ast.Attribute) and call.func.attr == "loads" and isinstance(call.func.value, ast.Name) and call.func.value.id in jm_aliases: return True
  return False

def _is_passthrough_to_gen(fn_node, gen_fn_locals, gen_mod_locals):
  body = [st for st in fn_node.body if not (isinstance(st, ast.Expr) and isinstance(st.value, ast.Constant) and isinstance(st.value.value, str))]
  if len(body) != 1 or not isinstance(body[0], ast.Return) or body[0].value is None: return False
  val = body[0].value
  if isinstance(val, ast.BoolOp) and isinstance(val.op, ast.Or) and len(val.values) == 2 and isinstance(val.values[1], ast.Constant) and val.values[1].value is None:
    val = val.values[0]
  if not isinstance(val, ast.Call): return False
  if isinstance(val.func, ast.Name) and val.func.id in gen_fn_locals: return True
  if isinstance(val.func, ast.Attribute) and isinstance(val.func.value, ast.Name) and val.func.value.id in gen_mod_locals: return True
  return False

PY_CONST_CTORS = {"Decimal", "UUID", "date", "datetime", "Path", "frozenset", "bytes"}
PY_GEN_MOD_LEAF_RE = re.compile(r"(?:_canon|_rules_canon|_pydantic_canon|_store_canon|_adapter_canon|_contract|_oracle_gen|_oracle_canon)$")
PY_ORACLE_MOD_LEAF_RE = re.compile(r"(?:_oracle_gen|_oracle_canon)$")

def extract_honesty(fp, txt, tree, domain_set):
  eff_domains = domain_set - PY_BUILTIN_TYPES
  imports_oracle, imports_gen_rules = False, False
  gen_fn_locals, gen_mod_locals = set(), set()
  json_loads_aliases, json_mod_aliases, cast_aliases, typing_mod_aliases = set(), set(), set(), set()
  for n in ast.walk(tree):
    if isinstance(n, ast.ImportFrom):
      mod = n.module or ""
      if is_oracle_mod(mod): imports_oracle = True
      if is_gen_mod(mod):
        if mod.endswith(("_canon", "_rules_canon", "_contract")): imports_gen_rules = True
        for al in n.names:
          loc = al.asname or al.name
          if (al.name.startswith(("step_", "can_run_")) and al.name.endswith("_action")) or al.name in ("can_run_action", "step_action", "can_run_query", "check_initial_laws", "check_step_laws", "check_pure_laws", "check_any_laws"):
            imports_oracle = True
          elif not (mod.endswith("_pydantic_canon") and al.name[:1].isupper()):
            imports_gen_rules = True
            if al.name != "*": gen_fn_locals.add(loc)
      else:
        for al in n.names:
          loc = al.asname or al.name
          if PY_ORACLE_MOD_LEAF_RE.search(al.name):
            imports_oracle = True; gen_mod_locals.add(loc)
          elif PY_GEN_MOD_LEAF_RE.search(al.name):
            imports_gen_rules = True; gen_mod_locals.add(loc)
      if mod in ("json", "orjson", "ujson"):
        for al in n.names:
          if al.name == "loads": json_loads_aliases.add(al.asname or al.name)
      if mod == "typing":
        for al in n.names:
          if al.name == "cast": cast_aliases.add(al.asname or al.name)
    elif isinstance(n, ast.Import):
      for al in n.names:
        loc = al.asname or al.name.split(".")[0]
        if is_oracle_mod(al.name): imports_oracle = True
        if is_gen_mod(al.name): imports_gen_rules = True; gen_mod_locals.add(loc)
        if al.name in ("json", "orjson", "ujson"): json_mod_aliases.add(loc)
        if al.name == "typing": typing_mod_aliases.add(loc)

  hollow, passthrough_fns, raw_loads, cast_bypasses = [], [], [], []
  def is_cast_call(call):
    if not isinstance(call, ast.Call) or len(call.args) < 2: return False
    if isinstance(call.func, ast.Name) and call.func.id in cast_aliases: return True
    if isinstance(call.func, ast.Attribute) and call.func.attr == "cast" and isinstance(call.func.value, ast.Name) and call.func.value.id in typing_mod_aliases: return True
    return False

  def scan_fn(fn_node, qual, in_protocol):
    if _is_passthrough_to_gen(fn_node, gen_fn_locals, gen_mod_locals):
      passthrough_fns.append({"name": qual, "line": fn_node.lineno})
    all_params = list(fn_node.args.posonlyargs) + list(fn_node.args.args) + list(fn_node.args.kwonlyargs)
    pnames = [a.arg for a in all_params]
    if "driver" in pnames and not _is_abstract_or_protocol_method(fn_node, in_protocol):
      used = any(isinstance(sub, ast.Name) and sub.id == "driver" and isinstance(sub.ctx, ast.Load) for sub in _shallow_walk(fn_node))
      if not used:
        hollow.append({"kind": "unused_driver", "line": fn_node.lineno, "col": fn_node.col_offset + 1, "name": qual})
    # Track annotated parameter/local domain types for cast erasure detection and single-hop json.loads locals
    var_doms, json_locals = {}, set()
    for a in all_params:
      ds = set(_ann_names(a.annotation)) & eff_domains
      if ds: var_doms[a.arg] = ds
    ret_doms = set(_ann_names(fn_node.returns)) & eff_domains
    for sub in _shallow_walk(fn_node):
      if isinstance(sub, ast.Assign) and len(sub.targets) == 1 and isinstance(sub.targets[0], ast.Name):
        if _is_json_loads_call(sub.value, json_loads_aliases, json_mod_aliases):
          json_locals.add(sub.targets[0].id)
      elif isinstance(sub, ast.ExceptHandler):
        if len(sub.body) == 1 and (isinstance(sub.body[0], ast.Pass) or (isinstance(sub.body[0].value, ast.Constant) and sub.body[0].value.value is Ellipsis if isinstance(sub.body[0], ast.Expr) else False)):
          hollow.append({"kind": "except_pass", "line": sub.lineno, "col": sub.col_offset + 1, "name": "except"})
      elif isinstance(sub, ast.AnnAssign) and isinstance(sub.target, ast.Name):
        ad = set(_ann_names(sub.annotation)) & eff_domains
        if ad:
          var_doms[sub.target.id] = ad
          if sub.value is not None and _is_json_loads_call(sub.value, json_loads_aliases, json_mod_aliases):
            raw_loads.append({"line": sub.lineno, "col": sub.col_offset + 1, "name": sub.target.id})
        elif sub.value is not None and _is_json_loads_call(sub.value, json_loads_aliases, json_mod_aliases):
          json_locals.add(sub.target.id)
      elif isinstance(sub, ast.Return) and sub.value is not None and ret_doms:
        if _is_json_loads_call(sub.value, json_loads_aliases, json_mod_aliases) or (isinstance(sub.value, ast.Name) and sub.value.id in json_locals):
          raw_loads.append({"line": sub.lineno, "col": sub.col_offset + 1, "name": qual})
      elif isinstance(sub, ast.Call) and is_cast_call(sub) and eff_domains:
        tgt_doms = set(_ann_names(sub.args[0])) & eff_domains
        src = sub.args[1]
        src_is_dom = isinstance(src, ast.Name) and src.id in var_doms
        src_is_loads = _is_json_loads_call(src, json_loads_aliases, json_mod_aliases)
        if src_is_dom or (tgt_doms and src_is_loads) or tgt_doms:
          cast_bypasses.append({"line": sub.lineno, "col": sub.col_offset + 1, "name": qual})

  for st in tree.body:
    if isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef)):
      scan_fn(st, st.name, False)
    elif isinstance(st, ast.ClassDef):
      in_proto = any(b in ("Protocol", "ABC") for b in _base_names(st))
      for b in st.body:
        if isinstance(b, (ast.FunctionDef, ast.AsyncFunctionDef)):
          scan_fn(b, f"{st.name}.{b.name}", in_proto)
    elif isinstance(st, ast.AnnAssign) and isinstance(st.target, ast.Name) and st.value is not None:
      if eff_domains and (set(_ann_names(st.annotation)) & eff_domains):
        if _is_json_loads_call(st.value, json_loads_aliases, json_mod_aliases):
          raw_loads.append({"line": st.lineno, "col": st.col_offset + 1, "name": st.target.id})

  lines = txt.splitlines()
  type_ignores = []
  for ln, col in _is_comment_type_ignore(txt):
    line_s = lines[ln - 1] if 1 <= ln <= len(lines) else ""
    if eff_domains and (any(re.search(rf"\b{re.escape(dt)}\b", line_s) for dt in eff_domains) or "model_validate" in line_s):
      type_ignores.append({"line": ln, "col": col, "snippet": line_s.strip()[:120]})

  return {
    "importsOracle": imports_oracle, "importsGenRules": imports_gen_rules,
    "passthroughFns": passthrough_fns, "hollowHandlers": hollow,
    "typeIgnores": type_ignores, "rawJsonLoads": raw_loads, "castBypasses": cast_bypasses,
  }

# ---- Pillar 3: Exports, imports, internal uses, framework decorators, and record shapes ----
def _has_dataclass(cls):
  for d in cls.decorator_list:
    fn = d.func if isinstance(d, ast.Call) else d
    if (isinstance(fn, ast.Name) and fn.id == "dataclass") or (isinstance(fn, ast.Attribute) and fn.attr == "dataclass"):
      return True
  return False

def _is_framework_decorated(node):
  for d in getattr(node, "decorator_list", []):
    fn = d.func if isinstance(d, ast.Call) else d
    if isinstance(fn, ast.Attribute) and fn.attr in PY_FRAMEWORK_DECORATOR_ATTRS: return True
    if isinstance(fn, ast.Name) and fn.id in ("fixture", "staticmethod", "classmethod"): return True
  return False

def _is_meta_value(node):
  val = getattr(node, "value", None)
  if isinstance(val, ast.Call):
    dt = _dotted_full(val.func) or ""
    if dt in ("logging.getLogger", "getLogger", "TypeVar", "ParamSpec", "TypeVarTuple", "NewType", "NamedTuple"): return True
  return False

def _base_names(cls):
  return [b.id if isinstance(b, ast.Name) else b.attr for b in cls.bases if isinstance(b, (ast.Name, ast.Attribute))]

def _extract_dunder_all(tree):
  for st in tree.body:
    if isinstance(st, ast.Assign) and len(st.targets) == 1 and isinstance(st.targets[0], ast.Name) and st.targets[0].id == "__all__":
      if isinstance(st.value, (ast.List, ast.Tuple)):
        return [e.value for e in st.value.elts if isinstance(e, ast.Constant) and isinstance(e.value, str)]
  return None

def extract_exports_and_records(fp, tree):
  dunder_all = _extract_dunder_all(tree)
  dall_set = set(dunder_all) if dunder_all is not None else None
  exports, records, imports = [], [], []
  def_nodes = {}
  for st in tree.body:
    if isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
      def_nodes[st.name] = st
    elif isinstance(st, ast.Assign):
      for t in st.targets:
        if isinstance(t, ast.Name): def_nodes[t.id] = st
    elif isinstance(st, ast.AnnAssign) and isinstance(st.target, ast.Name):
      def_nodes[st.target.id] = st
  # Collect intra-module symbol loads outside their own top-level statement
  intra_used = set()
  for st in tree.body:
    own = set()
    if isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)): own.add(st.name)
    elif isinstance(st, ast.Assign): own.update(t.id for t in st.targets if isinstance(t, ast.Name))
    elif isinstance(st, ast.AnnAssign) and isinstance(st.target, ast.Name): own.add(st.target.id)
    for sub in ast.walk(st):
      if isinstance(sub, ast.Name) and isinstance(sub.ctx, ast.Load):
        if sub.id not in own or isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef)):
          if sub.id not in own: intra_used.add(sub.id)
  for st in tree.body:
    if isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef)):
      if not st.name.startswith("_") and (dall_set is None or st.name in dall_set):
        exports.append({"name": st.name, "kind": "function", "line": st.lineno, "endLine": getattr(st, "end_lineno", st.lineno) or st.lineno, "inDunderAll": dall_set is not None and st.name in dall_set, "usedInternally": st.name in intra_used, "isEntrypointDecorated": _is_framework_decorated(st), "isMetaValue": False})
    elif isinstance(st, ast.ClassDef):
      bases = _base_names(st)
      if not st.name.startswith("_") and (dall_set is None or st.name in dall_set):
        exports.append({"name": st.name, "kind": "class", "line": st.lineno, "endLine": getattr(st, "end_lineno", st.lineno) or st.lineno, "inDunderAll": dall_set is not None and st.name in dall_set, "usedInternally": st.name in intra_used, "isEntrypointDecorated": _is_framework_decorated(st), "isMetaValue": False})
      rkind = "dataclass" if _has_dataclass(st) else ("model" if "BaseModel" in bases else ("type" if "TypedDict" in bases else None))
      if rkind is not None:
        fields = {b.target.id: (ast.unparse(b.annotation) if b.annotation is not None else "Any") for b in st.body if isinstance(b, ast.AnnAssign) and isinstance(b.target, ast.Name) and not b.target.id.startswith("_")}
        if fields:
          records.append({"file": fp, "name": st.name, "line": st.lineno, "endLine": getattr(st, "end_lineno", st.lineno) or st.lineno, "kind": rkind, "fields": fields, "baseNames": bases})
    elif isinstance(st, ast.Assign) and dall_set is None:
      for t in st.targets:
        if isinstance(t, ast.Name) and not t.id.startswith("_"):
          is_meta = _is_meta_value(st) or (t.id.isupper() and len(t.id) >= 2)
          exports.append({"name": t.id, "kind": "value", "line": st.lineno, "endLine": getattr(st, "end_lineno", st.lineno) or st.lineno, "inDunderAll": False, "usedInternally": t.id in intra_used, "isEntrypointDecorated": False, "isMetaValue": is_meta})
    elif isinstance(st, ast.AnnAssign) and isinstance(st.target, ast.Name) and not st.target.id.startswith("_") and dall_set is None:
      is_meta = _is_meta_value(st) or (st.target.id.isupper() and len(st.target.id) >= 2)
      exports.append({"name": st.target.id, "kind": "value", "line": st.lineno, "endLine": getattr(st, "end_lineno", st.lineno) or st.lineno, "inDunderAll": False, "usedInternally": st.target.id in intra_used, "isEntrypointDecorated": False, "isMetaValue": is_meta})
  for n in ast.walk(tree):
    if isinstance(n, ast.ImportFrom):
      imports.append({"module": n.module or "", "level": n.level, "names": [al.name for al in n.names]})
    elif isinstance(n, ast.Import):
      for al in n.names:
        imports.append({"module": al.name, "level": 0, "names": ["*"]})
  return exports, records, imports, dunder_all or []

# ---- Pillar 6: Test hygiene ----
def _literal_erased_skel(fn_node):
  count = [0]
  def ser(n):
    count[0] += 1
    if isinstance(n, ast.Constant): return "C"
    if isinstance(n, ast.Call):
      callee = _dotted_full(n.func) or "expr"
      return ("CALL", callee, tuple(ser(a) for a in n.args), tuple((kw.arg, ser(kw.value)) for kw in n.keywords))
    if isinstance(n, ast.Name): return f"N:{type(n.ctx).__name__}"
    if isinstance(n, ast.Attribute): return ("A", ser(n.value), n.attr)
    parts = [type(n).__name__]
    for f, v in ast.iter_fields(n):
      if f in ("name", "decorator_list", "returns", "annotation"): continue
      if isinstance(v, ast.AST): parts.append(ser(v))
      elif isinstance(v, list): parts.append(tuple(ser(x) for x in v if isinstance(x, ast.AST)))
    return tuple(parts)
  return repr(tuple(ser(st) for st in fn_node.body)), count[0]

def _is_trivial_assert_expr(test):
  if _is_bool(test, True): return True
  if isinstance(test, ast.Compare) and len(test.ops) == 1 and isinstance(test.ops[0], ast.IsNot) and isinstance(test.comparators[0], ast.Constant) and test.comparators[0].value is None:
    return True
  return isinstance(test, ast.Name)

def _is_const_arg(a, bound_set=None):
  if isinstance(a, ast.Constant): return True
  if isinstance(a, ast.UnaryOp) and isinstance(a.op, (ast.USub, ast.Not)) and isinstance(a.operand, ast.Constant): return True
  if isinstance(a, (ast.Tuple, ast.List, ast.Set)): return all(_is_const_arg(e, bound_set) for e in a.elts)
  if isinstance(a, ast.Dict): return all(_is_const_arg(k, bound_set) and _is_const_arg(v, bound_set) for k, v in zip(a.keys, a.values) if k is not None)
  # Allow non-bound constant constructors like Decimal("2")
  if isinstance(a, ast.Call) and isinstance(a.func, ast.Name):
    if bound_set is not None and a.func.id in bound_set: return False
    if a.func.id in ("Decimal", "UUID", "date", "datetime", "Path", "frozenset", "bytes"):
      return all(_is_const_arg(x, bound_set) for x in a.args) and all(_is_const_arg(kw.value, bound_set) for kw in a.keywords)
  return False

def _count_direct_asserts(fn_node):
  ac, tc, callees = 0, 0, []
  for sub in ast.walk(fn_node):
    if isinstance(sub, ast.Assert):
      ac += 1
      if _is_trivial_assert_expr(sub.test): tc += 1
    elif isinstance(sub, ast.Call):
      if isinstance(sub.func, ast.Attribute) and sub.func.attr.startswith("assert"):
        ac += 1
        if sub.func.attr in TRIVIAL_ASSERT_FNS: tc += 1
        elif sub.func.attr == "assertEqual" and len(sub.args) == 2 and _is_bool(sub.args[0], True) and _is_bool(sub.args[1], True): tc += 1
      elif isinstance(sub.func, ast.Attribute) and sub.func.attr == "raises":
        ac += 1
      elif isinstance(sub.func, ast.Name) and sub.func.id == "raises":
        ac += 1
      elif isinstance(sub.func, ast.Name): callees.append(sub.func.id)
      elif isinstance(sub.func, ast.Attribute) and isinstance(sub.func.value, ast.Name) and sub.func.value.id == "self": callees.append(sub.func.attr)
  return ac, tc, callees

def _patch_target_matches(arg_s, imported_sut):
  clean = arg_s.strip().strip("'\"")
  segs = clean.split(".")
  return any(nm in segs or clean == nm for nm in imported_sut)

def extract_tests(fp, tree):
  imported_sut, import_aliases = set(), {}
  for n in ast.walk(tree):
    if isinstance(n, ast.ImportFrom) and n.module:
      if not n.module.startswith(("pytest", "unittest", "mock", "typing", "dataclasses", "json", "decimal")):
        for al in n.names:
          if al.name != "*":
            imported_sut.add(al.name)
            import_aliases[al.asname or al.name] = al.name
        imported_sut.add(n.module.rsplit(".", 1)[-1])
  helpers = {}
  for st in tree.body:
    if isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef)) and not st.name.startswith("test_"):
      helpers[st.name] = _count_direct_asserts(st)
    elif isinstance(st, ast.ClassDef) and st.name.startswith("Test"):
      for b in st.body:
        if isinstance(b, (ast.FunctionDef, ast.AsyncFunctionDef)) and not b.name.startswith("test_"):
          helpers[b.name] = _count_direct_asserts(b)
  tests, fn_list = [], []
  for st in tree.body:
    if isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef)) and st.name.startswith("test_"):
      fn_list.append((st, st.name))
    elif isinstance(st, ast.ClassDef) and st.name.startswith("Test"):
      for b in st.body:
        if isinstance(b, (ast.FunctionDef, ast.AsyncFunctionDef)) and b.name.startswith("test_"):
          fn_list.append((b, f"{st.name}.{b.name}"))
  for fn, qual in fn_list:
    assert_cnt, trivial_cnt, direct_callees = _count_direct_asserts(fn)
    seen_h, frontier = set(), [c for c in direct_callees if c in helpers]
    for _hop in range(2):
      next_f = []
      for hname in frontier:
        if hname in seen_h: continue
        seen_h.add(hname)
        hac, htc, hcal = helpers[hname]
        assert_cnt += hac; trivial_cnt += htc
        next_f.extend(c for c in hcal if c in helpers and c not in seen_h)
      frontier = next_f
    mocks_sut, called_fns, const_assert_fns = False, [], []
    all_const_calls = True
    is_small_pure = len(fn.body) <= 15 and not any(isinstance(sub, (ast.For, ast.AsyncFor, ast.While, ast.Await)) for sub in ast.walk(fn))
    has_loop_or_param = not is_small_pure
    for dec in fn.decorator_list:
      ds = ast.unparse(dec)
      if "parametrize" in ds or "given" in ds: has_loop_or_param = True
      if ("@patch" in ds or "patch(" in ds) and any(re.search(rf"(?:^|['\".]){re.escape(nm)}(?:['\".)]|$)", ds) for nm in imported_sut): mocks_sut = True
    for sub in ast.walk(fn):
      if isinstance(sub, ast.Assert) and isinstance(sub.test, ast.Compare) and len(sub.test.ops) == 1 and isinstance(sub.test.ops[0], ast.Eq):
        l, r = sub.test.left, sub.test.comparators[0]
        for call_side, val_side in ((l, r), (r, l)):
          if isinstance(call_side, ast.Call) and isinstance(call_side.func, ast.Name):
            cname = import_aliases.get(call_side.func.id, call_side.func.id)
            if (call_side.args or call_side.keywords) and all(_is_const_arg(a, imported_sut) for a in call_side.args) and all(_is_const_arg(kw.value, imported_sut) for kw in call_side.keywords) and _is_const_arg(val_side, imported_sut):
              const_assert_fns.append(cname)
      elif isinstance(sub, ast.Call):
        if isinstance(sub.func, ast.Attribute) and sub.func.attr in MOCK_ATTRS and sub.args:
          if _patch_target_matches(ast.unparse(sub.args[0]), imported_sut): mocks_sut = True
        elif isinstance(sub.func, ast.Name) and sub.func.id == "patch" and sub.args:
          if _patch_target_matches(ast.unparse(sub.args[0]), imported_sut): mocks_sut = True
        if isinstance(sub.func, ast.Name) and sub.func.id not in PY_BUILTIN_FNS and sub.func.id not in PY_CONST_CTORS and not sub.func.id.startswith("assert"):
          canon_nm = import_aliases.get(sub.func.id, sub.func.id)
          called_fns.append(canon_nm)
          if not all(_is_const_arg(a, imported_sut) for a in sub.args) or not all(_is_const_arg(kw.value, imported_sut) for kw in sub.keywords):
            all_const_calls = False
    skel_key, node_cnt = _literal_erased_skel(fn)
    ln = fn.lineno
    tests.append({
      "file": fp, "name": qual, "line": ln, "endLine": getattr(fn, "end_lineno", ln) or ln,
      "assertionCount": assert_cnt,
      "onlyTrivialAssertions": assert_cnt > 0 and trivial_cnt == assert_cnt,
      "mocksSubjectUnderTest": mocks_sut,
      "calledFns": sorted(set(called_fns)),
      "constAssertFns": sorted(set(const_assert_fns)),
      "allConstArgs": (not has_loop_or_param) and all_const_calls,
      "normalizedSkeletonKey": skel_key,
      "nodeCount": node_cnt,
    })
  return tests
`;
