/**
 * Self-contained Python 3.12 AST helper snippet for verifying Canon `binds fn`,
 * `binds adapter`, and `binds schema` contracts (`E501`, `E502`, `E510`, `W503`).
 * Concatenated into `PY_AST_BOUNDARIES_SCRIPT` so boundary and bind checks run in one pass.
 */
export const PY_AST_BINDS_PY: string = String.raw`
def extract_lit_strs(expr):
  if isinstance(expr, ast.Subscript):
    base = expr.value
    bid = base.id if isinstance(base, ast.Name) else (base.attr if isinstance(base, ast.Attribute) else "")
    if bid == "Annotated" and isinstance(expr.slice, ast.Tuple) and expr.slice.elts:
      return extract_lit_strs(expr.slice.elts[0])
    if bid == "Literal":
      elts = expr.slice.elts if isinstance(expr.slice, ast.Tuple) else [expr.slice]
      return [el.value for el in elts if isinstance(el, ast.Constant) and isinstance(el.value, str)]
  return []

def check_fn_args(args_node, expected_count):
  if any(d is None for d in args_node.kw_defaults):
    return False
  pos = list(args_node.posonlyargs) + list(args_node.args)
  if pos and pos[0].arg in ("self", "cls"):
    pos = pos[1:]
  req = max(0, len(pos) - len(args_node.defaults))
  mx = len(pos)
  return req <= expected_count and (args_node.vararg is not None or expected_count <= mx)

def _decorator_name(dec):
  fn = dec.func if isinstance(dec, ast.Call) else dec
  if isinstance(fn, ast.Name): return fn.id
  if isinstance(fn, ast.Attribute): return fn.attr
  return ""

def _is_pydantic_or_dataclass(cls_node):
  for dec in cls_node.decorator_list:
    if _decorator_name(dec) == "dataclass": return True
  for b in cls_node.bases:
    bn = b.id if isinstance(b, ast.Name) else (b.attr if isinstance(b, ast.Attribute) else "")
    if bn in ("BaseModel", "NamedTuple", "TypedDict"): return True
  return False

def _unwrap_annotated(expr):
  disc = None
  while isinstance(expr, ast.Subscript):
    base = expr.value
    bid = base.id if isinstance(base, ast.Name) else (base.attr if isinstance(base, ast.Attribute) else "")
    if bid == "Annotated" and isinstance(expr.slice, ast.Tuple) and expr.slice.elts:
      for meta in expr.slice.elts[1:]:
        if isinstance(meta, ast.Call):
          for kw in meta.keywords:
            if kw.arg == "discriminator" and isinstance(kw.value, ast.Constant) and isinstance(kw.value.value, str):
              disc = kw.value.value
      expr = expr.slice.elts[0]
    else:
      break
  return expr, disc

def _extract_union_arms(expr):
  if isinstance(expr, ast.BinOp) and isinstance(expr.op, ast.BitOr):
    return _extract_union_arms(expr.left) + _extract_union_arms(expr.right)
  if isinstance(expr, ast.Subscript):
    base = expr.value
    bid = base.id if isinstance(base, ast.Name) else (base.attr if isinstance(base, ast.Attribute) else "")
    if bid == "Union":
      return list(expr.slice.elts) if isinstance(expr.slice, ast.Tuple) else [expr.slice]
  return None

def _is_primitive_val(val):
  return isinstance(val, (ast.Constant, ast.List, ast.Dict, ast.Set, ast.Tuple))

def check_binds(areas, resolve_cands, resolve_imp, get_ast, emit):
  def resolve_bind_file(mod_path, spec_file):
    mp, cands = mod_path.replace("\\", "/"), []
    if mp.startswith("./") or mp.startswith("../") or mp.endswith(".py"):
      rd = posixpath.dirname(norm_path(spec_file))
      jn = norm_path(posixpath.normpath(posixpath.join(rd, mp) if rd else mp))
      for base in ([jn] if not jn.startswith("../") else []) + [norm_path(mp)]:
        cands.extend([base] if base.endswith(".py") else [f"{base}.py", f"{base}/__init__.py"])
    else:
      p = mp.replace(".", "/") if "/" not in mp else norm_path(mp)
      cands.extend([f"{p}.py", f"{p}/__init__.py", f"src/{p}.py", f"src/{p}/__init__.py"])
    return resolve_cands(cands)

  def find_export(mod_file, exp_name, visited):
    if mod_file in visited: return None, None, False
    visited.add(mod_file); tree = get_ast(mod_file)
    if tree is None: return None, None, False
    reexp = []
    for s in tree.body:
      if isinstance(s, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and s.name == exp_name:
        return s, mod_file, True
      if isinstance(s, ast.AnnAssign) and isinstance(s.target, ast.Name) and s.target.id == exp_name:
        return s, mod_file, True
      if isinstance(s, ast.Assign) and any(isinstance(t, ast.Name) and t.id == exp_name for t in s.targets):
        return s, mod_file, True
      if hasattr(ast, "TypeAlias") and isinstance(s, ast.TypeAlias) and s.name.id == exp_name:
        return s, mod_file, True
      if isinstance(s, ast.ImportFrom):
        reexp.extend((s.module, s.level, al.name) for al in s.names if (al.asname or al.name) == exp_name)
    for mod, lvl, orig in reexp:
      sub = resolve_imp(mod_file, mod, lvl, orig)
      if sub:
        n, df, ok = find_export(sub, orig, visited)
        if ok: return n, df, True
      elif lvl == 0 and mod:
        return None, None, True
    return None, None, False

  def resolve_expr_to_node(cur_file, expr, visited):
    if cur_file is None or expr is None: return None, None
    if isinstance(expr, ast.Subscript):
      return resolve_expr_to_node(cur_file, expr.value, visited)
    if isinstance(expr, ast.Name):
      key = (cur_file, expr.id)
      if key in visited: return None, None
      visited.add(key)
      n, df, ok = find_export(cur_file, expr.id, set())
      return (n, df) if ok and n is not None else (None, None)
    if isinstance(expr, ast.Attribute):
      pts = dotted_callee(expr)
      if pts and len(pts) >= 2:
        tree = get_ast(cur_file)
        if tree is None: return None, None
        root_name, target_attr = pts[0], pts[-1]
        for s in tree.body:
          if isinstance(s, ast.Import):
            for al in s.names:
              if (al.asname or al.name.split(".")[0]) == root_name:
                mod = ".".join([al.name if al.asname else root_name, *pts[1:-1]])
                sub = resolve_imp(cur_file, mod, 0, target_attr)
                if sub:
                  n, df, ok = find_export(sub, target_attr, set())
                  if ok and n is not None: return n, df
          elif isinstance(s, ast.ImportFrom):
            for al in s.names:
              if (al.asname or al.name) == root_name:
                mod = ".".join([p for p in [s.module, al.name, *pts[1:-1]] if p])
                sub = resolve_imp(cur_file, mod, s.level, target_attr)
                if sub:
                  n, df, ok = find_export(sub, target_attr, set())
                  if ok and n is not None: return n, df
    return None, None

  def collect_class_hierarchy(cls_node, cls_file, visited=None):
    if visited is None: visited = set()
    key = (cls_file, cls_node.name)
    if key in visited: return []
    visited.add(key)
    out = [(cls_node, cls_file)]
    for base in cls_node.bases:
      bn, bf = resolve_expr_to_node(cls_file, base, set())
      if isinstance(bn, ast.ClassDef) and bf is not None:
        out.extend(collect_class_hierarchy(bn, bf, visited))
    return out

  def collect_class_members(cls_node, cls_file):
    mems = set()
    for c, _ in collect_class_hierarchy(cls_node, cls_file):
      for st in c.body:
        if isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef)): mems.add(st.name)
        elif isinstance(st, ast.Assign):
          for t in st.targets:
            if isinstance(t, ast.Name): mems.add(t.id)
        elif isinstance(st, ast.AnnAssign) and isinstance(st.target, ast.Name):
          mems.add(st.target.id)
    return mems

  def collect_class_fields(cls_node, cls_file, exp):
    fields = {}
    for c, _ in reversed(collect_class_hierarchy(cls_node, cls_file)):
      for st in c.body:
        if isinstance(st, ast.AnnAssign) and isinstance(st.target, ast.Name) and not st.target.id.startswith("_") and st.target.id != "model_config":
          if isinstance(st.annotation, ast.Subscript):
            av = st.annotation.value
            if (isinstance(av, ast.Name) and av.id == "ClassVar") or (isinstance(av, ast.Attribute) and av.attr == "ClassVar"):
              continue
          al_n = next((kw.value.value for kw in st.value.keywords if kw.arg == "alias" and isinstance(kw.value, ast.Constant) and isinstance(kw.value.value, str)), None) if isinstance(st.value, ast.Call) else None
          fields[st.target.id] = al_n if (al_n and al_n in exp) else st.target.id
    return list(fields.values())

  def find_class_ctor(cls_node, cls_file):
    for c, _ in collect_class_hierarchy(cls_node, cls_file):
      for target_nm in ("__init__", "__new__"):
        for st in c.body:
          if isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef)) and st.name == target_nm:
            return st
    return None

  def check_validators_w503(cls_node, cls_file, is_refined, refined_fields, sf, ln, cl, an, schema_name):
    if is_refined: return
    rset = set(refined_fields)
    for c, _ in collect_class_hierarchy(cls_node, cls_file):
      for st in c.body:
        if not isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef)): continue
        for dec in st.decorator_list:
          dn = _decorator_name(dec)
          if dn == "model_validator":
            emit("W503", sf, ln, cl, ln, cl, f'Pydantic schema for "{an}::{schema_name}" attaches @model_validator not modeled in Canon.', area=an, severity="warning")
            return
          if dn == "field_validator":
            vfields = [a.value for a in dec.args if isinstance(a, ast.Constant) and isinstance(a.value, str)] if isinstance(dec, ast.Call) else []
            if not vfields or any(f not in rset for f in vfields):
              emit("W503", sf, ln, cl, ln, cl, f'Pydantic schema for "{an}::{schema_name}" attaches @field_validator not modeled in Canon.', area=an, severity="warning")
              return

  def extract_variant_tags(cls_node, cls_file, disc_name):
    tags = []
    for c, _ in collect_class_hierarchy(cls_node, cls_file):
      for st in c.body:
        if isinstance(st, ast.AnnAssign) and isinstance(st.target, ast.Name):
          fn = st.target.id
          lits = extract_lit_strs(st.annotation)
          if lits and (disc_name is None or fn == disc_name):
            tags.extend(lits)
          elif disc_name and fn == disc_name and isinstance(st.value, ast.Constant) and isinstance(st.value.value, str):
            tags.append(st.value.value)
        elif disc_name and isinstance(st, ast.Assign):
          for t in st.targets:
            if isinstance(t, ast.Name) and t.id == disc_name and isinstance(st.value, ast.Constant) and isinstance(st.value.value, str):
              tags.append(st.value.value)
    return tags

  def check_union_expr(expr, expr_file, exp_raw, exp_wire, sf, ln, cl, an, en, bname):
    if expr is None or _is_primitive_val(expr):
      emit("E502", sf, ln, cl, ln, cl, f'Python schema "{en}" for "{an}::{bname}" is not a valid union schema.', area=an); return
    if isinstance(expr, ast.Call):
      fn_nm = expr.func.id if isinstance(expr.func, ast.Name) else (expr.func.attr if isinstance(expr.func, ast.Attribute) else "")
      if fn_nm == "TypeAdapter" and expr.args:
        check_union_expr(expr.args[0], expr_file, exp_raw, exp_wire, sf, ln, cl, an, en, bname); return
      emit("E502", sf, ln, cl, ln, cl, f'Python schema "{en}" for "{an}::{bname}" is not a valid union schema.', area=an); return
    inner, disc = _unwrap_annotated(expr)
    arms = _extract_union_arms(inner)
    if arms is None:
      rn, rf = resolve_expr_to_node(expr_file, inner, set())
      if isinstance(rn, (ast.Assign, ast.AnnAssign)) or (hasattr(ast, "TypeAlias") and isinstance(rn, ast.TypeAlias)):
        check_union_expr(getattr(rn, "value", None), rf, exp_raw, exp_wire, sf, ln, cl, an, en, bname); return
      emit("E502", sf, ln, cl, ln, cl, f'Python schema "{en}" for "{an}::{bname}" is not a valid union schema.', area=an); return
    if not arms:
      emit("E502", sf, ln, cl, ln, cl, f'Python schema "{en}" for "{an}::{bname}" has no union variants.', area=an); return
    tags = []
    for arm in arms:
      a_inner, _ = _unwrap_annotated(arm)
      if _is_primitive_val(a_inner):
        emit("E502", sf, ln, cl, ln, cl, f'Python schema "{en}" for "{an}::{bname}" has invalid non-class union variant.', area=an); return
      vn, vf = resolve_expr_to_node(expr_file, a_inner, set())
      if isinstance(vn, ast.ClassDef) and vf is not None:
        vtags = extract_variant_tags(vn, vf, disc)
        if vtags: tags.extend(vtags)
      else:
        lits = extract_lit_strs(a_inner)
        if lits: tags.extend(lits)
    if tags and set(tags) != set(exp_wire) and set(tags) != set(exp_raw):
      miss = [x for x in exp_wire if x not in tags]
      extra = [x for x in tags if x not in exp_wire]
      emit("E502", sf, ln, cl, ln, cl, f'Python schema "{en}" for "{an}::{bname}" mismatches Canon union variants (missing: {", ".join(miss)}; extra: {", ".join(extra)}).', area=an)

  for a in areas:
    an, sf = a["areaName"], norm_path(a["file"])
    for kind_k, lbl in (("bindsFns", "function"), ("bindsAdapters", "adapter"), ("bindsSchemas", "schema")):
      for b in a.get(kind_k, []):
        ln, cl, mp, en = b["line"], b["col"], b["modulePath"], b["exportName"]
        mf = resolve_bind_file(mp, sf)
        if not mf: emit("E501", sf, ln, cl, ln, cl, f'Bound {lbl} module "{mp}" not found for "{b["name"]}".', area=an); continue
        node, def_file, found = find_export(mf, en, set())
        if not found: emit("E501", sf, ln, cl, ln, cl, f'Bound export "{en}" not found in "{mp}".', area=an); continue
        if kind_k == "bindsFns":
          val = getattr(node, "value", None) if isinstance(node, (ast.Assign, ast.AnnAssign)) else None
          if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            if not check_fn_args(node.args, b["paramCount"]):
              emit("E502", sf, ln, cl, ln, cl, f'Bound function "{en}" arity mismatches Canon "{b["name"]}" ({b["paramCount"]} params).', area=an)
          elif isinstance(node, ast.ClassDef):
            ctor = find_class_ctor(node, def_file)
            if ctor is not None:
              if not check_fn_args(ctor.args, b["paramCount"]):
                emit("E502", sf, ln, cl, ln, cl, f'Bound callable class "{en}" constructor arity mismatches Canon "{b["name"]}" ({b["paramCount"]} params).', area=an)
            elif not _is_pydantic_or_dataclass(node) and b["paramCount"] != 0:
              emit("E502", sf, ln, cl, ln, cl, f'Bound callable class "{en}" arity mismatches Canon "{b["name"]}" ({b["paramCount"]} params).', area=an)
          elif isinstance(val, ast.Lambda):
            if not check_fn_args(val.args, b["paramCount"]):
              emit("E502", sf, ln, cl, ln, cl, f'Bound function "{en}" arity mismatches Canon "{b["name"]}" ({b["paramCount"]} params).', area=an)
          elif _is_primitive_val(val):
            emit("E502", sf, ln, cl, ln, cl, f'Bound export "{en}" for "binds fn {b["name"]}" is not callable.', area=an)
        elif kind_k == "bindsAdapters":
          mems = None
          if isinstance(node, ast.ClassDef):
            mems = collect_class_members(node, def_file)
          elif isinstance(node, (ast.Assign, ast.AnnAssign)):
            val = getattr(node, "value", None)
            if isinstance(val, ast.Dict):
              mems = {k.value for k in val.keys if isinstance(k, ast.Constant) and isinstance(k.value, str)}
            elif isinstance(val, ast.Call):
              cn, cf = resolve_expr_to_node(def_file, val.func, set())
              if isinstance(cn, ast.ClassDef) and cf is not None:
                mems = collect_class_members(cn, cf)
            elif isinstance(val, (ast.Name, ast.Attribute)):
              cn, cf = resolve_expr_to_node(def_file, val, set())
              if isinstance(cn, ast.ClassDef) and cf is not None:
                mems = collect_class_members(cn, cf)
            elif _is_primitive_val(val):
              emit("E502", sf, ln, cl, ln, cl, f'Bound export "{en}" for "binds adapter {b["name"]}" is not a valid adapter.', area=an)
          if mems is not None:
            for req_m in ("init", "step"):
              if req_m not in mems:
                emit("E502", sf, ln, cl, ln, cl, f'Bound adapter "{en}" for "{b["name"]}" is missing required method "{req_m}".', area=an)
            for req, cap in (("needsProject", "project"), ("needsHydrate", "hydrate")):
              if b.get(req) and cap not in mems:
                emit("E510", sf, ln, cl, ln, cl, f'Bound adapter "{en}" for "{b["name"]}" is missing required method "{cap}".', area=an)
        elif node is not None:
          sk, exp_raw = b.get("kind", ""), b.get("expectedNames", [])
          fc, rmap, vmap = b.get("codecFieldCase", "preserve"), b.get("codecRename", {}), b.get("codecVariants", {})
          is_ref, ref_fields = bool(b.get("isRefined")), b.get("refinedFields", [])
          if isinstance(node, ast.ClassDef):
            check_validators_w503(node, def_file, is_ref, ref_fields, sf, ln, cl, an, b["name"])
          if sk in ("enum", "lattice", "subset"):
            exp = [vmap.get(m, m) for m in exp_raw]
            if isinstance(node, ast.ClassDef):
              av, anms = [], []
              for c, _ in reversed(collect_class_hierarchy(node, def_file)):
                for st in c.body:
                  nm = st.targets[0].id if (isinstance(st, ast.Assign) and len(st.targets) == 1 and isinstance(st.targets[0], ast.Name)) else (st.target.id if isinstance(st, ast.AnnAssign) and isinstance(st.target, ast.Name) else None)
                  if nm and not nm.startswith("_"):
                    anms.append(nm)
                    if isinstance(st.value, ast.Constant) and isinstance(st.value.value, str): av.append(st.value.value)
              if anms and not ((len(av) == len(anms) and set(av) == set(exp)) or set(anms) == set(exp)):
                emit("E502", sf, ln, cl, ln, cl, f'Python schema "{en}" for "{an}::{b["name"]}" mismatches Canon {sk} members.', area=an)
            else:
              val = getattr(node, "value", None)
              lits = extract_lit_strs(val)
              if _is_primitive_val(val):
                emit("E502", sf, ln, cl, ln, cl, f'Python schema "{en}" for "{an}::{b["name"]}" is not a valid {sk} schema.', area=an)
              elif lits and set(lits) != set(exp):
                emit("E502", sf, ln, cl, ln, cl, f'Python schema "{en}" for "{an}::{b["name"]}" mismatches Canon {sk} members.', area=an)
          elif sk == "record":
            exp = [rmap[f] if f in rmap else (re.sub(r"(?!^)_+([a-zA-Z0-9])", lambda m: m.group(1).upper(), f) if fc == "camel" else f) for f in exp_raw]
            act = None
            if isinstance(node, ast.ClassDef):
              act = collect_class_fields(node, def_file, exp)
            elif isinstance(node, ast.Assign) and isinstance(node.value, ast.Call) and len(node.value.args) >= 2 and isinstance(node.value.args[1], ast.Dict):
              act = [k.value for k in node.value.args[1].keys if isinstance(k, ast.Constant) and isinstance(k.value, str)]
            elif isinstance(node, (ast.Assign, ast.AnnAssign)) and _is_primitive_val(getattr(node, "value", None)):
              emit("E502", sf, ln, cl, ln, cl, f'Python schema "{en}" for "{an}::{b["name"]}" is not a valid record schema.', area=an)
            if act is not None and set(act) != set(exp):
              miss, extra = [x for x in exp if x not in act], [x for x in act if x not in exp]
              emit("E502", sf, ln, cl, ln, cl, f'Python schema "{en}" for "{an}::{b["name"]}" mismatches Canon record fields (missing: {", ".join(miss)}; extra: {", ".join(extra)}).', area=an)
          elif sk == "union":
            exp_wire = [vmap.get(m, m) for m in exp_raw]
            if isinstance(node, ast.ClassDef):
              root_inner = next((b_ex.slice for b_ex in node.bases if isinstance(b_ex, ast.Subscript) and ((isinstance(b_ex.value, ast.Name) and b_ex.value.id == "RootModel") or (isinstance(b_ex.value, ast.Attribute) and b_ex.value.attr == "RootModel"))), None)
              if root_inner is not None:
                check_union_expr(root_inner, def_file, exp_raw, exp_wire, sf, ln, cl, an, en, b["name"])
              else:
                emit("E502", sf, ln, cl, ln, cl, f'Python schema "{en}" for "{an}::{b["name"]}" is not a valid union schema.', area=an)
            else:
              check_union_expr(getattr(node, "value", None), def_file, exp_raw, exp_wire, sf, ln, cl, an, en, b["name"])
`;
