/**
 * Self-contained Python 3.12 AST analyzer script for Canon boundaries, imports,
 * banned calls, foreign enum branching, and `binds` endpoint verification.
 */
export const PY_AST_BOUNDARIES_SCRIPT: string = String.raw`import ast, fnmatch, json, posixpath, re, sys
from pathlib import Path

def norm_path(p): return re.sub(r"/+", "/", re.sub(r"^(?:\./)+", "", p.replace("\\", "/")))
def glob_to_re(glob):
  c, i, out = norm_path(glob), 0, ["^"]
  while i < len(c):
    if c[i:i + 2] == "**":
      if c[i + 2:i + 3] == "/": out.append("(?:.*/)?"); i += 3
      else: out.append(".*"); i += 2
    elif c[i] in ("*", "?"): out.append("[^/]*" if c[i] == "*" else "[^/]"); i += 1
    else: out.append(re.escape(c[i])); i += 1
  return re.compile("".join(out) + "$")
def matches_glob(fp, pat):
  n, c = norm_path(fp), norm_path(pat)
  if not c: return False
  if "*" not in c and "?" not in c:
    if c.endswith("/"): d = c.rstrip("/"); return n.startswith(d + "/") or ("/" + d + "/") in n
    if "/" not in c: return c in n
  r = glob_to_re(c)
  return bool(r.match(n) or ("/" not in c and r.match(n.rsplit("/", 1)[-1])))
def matches_folder(fp, folder):
  cf, cd = norm_path(fp), norm_path(folder).rstrip("/")
  return True if cd in ("", ".") else (cf == cd or cf.startswith(cd + "/"))
def matches_owned(fp, pat):
  c = norm_path(pat).rstrip("/")
  return True if c in ("", ".") else (matches_glob(fp, c) if ("*" in c or "?" in c) else matches_folder(fp, c))
def owned_spec(raw):
  ig, nr = ("*" in raw or "?" in raw), norm_path(raw).rstrip("/")
  p = norm_path(raw) if ig else ((nr + "/") if raw.strip().endswith("/") and nr not in ("", ".") else nr)
  return len(p.replace("*", "").replace("?", "")) * 4 + (2 if (not ig and not p.endswith("/") and "." in p.rsplit("/", 1)[-1]) else (1 if ig else 0))
def matches_pkg(spec, pat):
  return bool(re.match("^" + re.escape(pat).replace(r"\*", ".*") + "$", spec)) if "*" in pat else (spec == pat or spec.startswith(pat + ".") or spec.startswith(pat + "/"))
def nspan(node):
  ln, cl = getattr(node, "lineno", 1), getattr(node, "col_offset", 0) + 1
  return ln, cl, getattr(node, "end_lineno", ln) or ln, (getattr(node, "end_col_offset", cl - 1) or (cl - 1)) + 1
def target_names(t, out):
  if isinstance(t, ast.Name): out.add(t.id)
  elif isinstance(t, (ast.Tuple, ast.List)):
    for e in t.elts: target_names(e, out)
  elif isinstance(t, ast.Starred): target_names(t.value, out)
def collect_bindings(stmts, shadowed, aliases):
  for s in stmts:
    if isinstance(s, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)): shadowed.add(s.name); continue
    elif isinstance(s, ast.Import):
      for al in s.names: loc = al.asname or al.name.split(".")[0]; aliases[loc] = al.name if al.asname else loc; shadowed.discard(loc)
    elif isinstance(s, ast.ImportFrom):
      for al in s.names:
        if al.name == "*": continue
        loc = al.asname or al.name
        if s.level == 0 and s.module: aliases[loc] = f"{s.module}.{al.name}"; shadowed.discard(loc)
        else: shadowed.add(loc)
    elif isinstance(s, ast.Assign):
      for t in s.targets: target_names(t, shadowed)
    elif isinstance(s, (ast.AnnAssign, ast.AugAssign, ast.For, ast.AsyncFor)): target_names(s.target, shadowed)
    elif isinstance(s, (ast.With, ast.AsyncWith)):
      for item in s.items:
        if item.optional_vars is not None: target_names(item.optional_vars, shadowed)
    elif isinstance(s, ast.Try):
      for h in s.handlers:
        if h.name: shadowed.add(h.name)
    for attr in ("body", "orelse", "finalbody"):
      if isinstance(getattr(s, attr, None), list): collect_bindings(getattr(s, attr), shadowed, aliases)
    if isinstance(s, ast.Match):
      for c in s.cases: collect_bindings(c.body, shadowed, aliases)
  for n in shadowed: aliases.pop(n, None)
def dotted_callee(expr):
  parts = []
  while isinstance(expr, ast.Attribute): parts.append(expr.attr); expr = expr.value
  return (parts.append(expr.id) or parts[::-1]) if isinstance(expr, ast.Name) else None
def extract_pat_vals(pat, sv, av):
  if isinstance(pat, ast.MatchValue):
    v = pat.value
    if isinstance(v, ast.Constant) and isinstance(v.value, str): sv.add(v.value)
    elif isinstance(v, ast.Attribute) and isinstance(v.value, ast.Name): av.append((v.value.id, v.attr))
  elif isinstance(pat, ast.MatchOr):
    for p in pat.patterns: extract_pat_vals(p, sv, av)
  elif isinstance(pat, ast.MatchAs) and pat.pattern is not None: extract_pat_vals(pat.pattern, sv, av)
def extract_cmp_vals(expr, sv, av):
  if isinstance(expr, ast.BoolOp) and isinstance(expr.op, ast.Or):
    for v in expr.values: extract_cmp_vals(v, sv, av)
  elif isinstance(expr, ast.Compare) and len(expr.ops) == 1 and isinstance(expr.ops[0], (ast.Eq, ast.Is, ast.In)):
    items = [expr.left, *expr.comparators]
    if isinstance(expr.ops[0], ast.In):
      for s in list(items):
        if isinstance(s, (ast.Tuple, ast.List, ast.Set)): items.extend(s.elts)
    for side in items:
      if isinstance(side, ast.Constant) and isinstance(side.value, str): sv.add(side.value)
      elif isinstance(side, ast.Attribute) and isinstance(side.value, ast.Name): av.append((side.value.id, side.attr))
def covers_enum(owned_name, members, sv, av):
  if not members: return False
  ms, ml, matched, enum_hit = set(members), {m.lower(): m for m in members}, set(sv & set(members)), False
  for cid, attr in av:
    if attr in ms: matched.add(attr); enum_hit = enum_hit or cid == owned_name
    elif cid == owned_name and attr.lower() in ml: matched.add(ml[attr.lower()]); enum_hit = True
  return matched == ms and (len(ms) >= 2 or enum_hit)
def extract_lit_strs(expr):
  if isinstance(expr, ast.Subscript) and isinstance(expr.value, ast.Name):
    if expr.value.id == "Annotated" and isinstance(expr.slice, ast.Tuple) and expr.slice.elts: return extract_lit_strs(expr.slice.elts[0])
    if expr.value.id == "Literal":
      elts = expr.slice.elts if isinstance(expr.slice, ast.Tuple) else [expr.slice]
      return [el.value for el in elts if isinstance(el, ast.Constant) and isinstance(el.value, str)]
  return []
def check_fn_args(args_node, expected_count):
  pos = list(args_node.posonlyargs) + list(args_node.args)
  if pos and pos[0].arg in ("self", "cls"): pos = pos[1:]
  req, mx = max(0, len(pos) - len(args_node.defaults)), len(pos) + len(args_node.kwonlyargs)
  return req <= expected_count and (args_node.vararg is not None or expected_count <= mx)

def main():
  pl = json.load(sys.stdin)
  ws_root = Path(pl.get("workspaceRoot") or ".").resolve()
  files = {norm_path(f["path"]): f["content"] for f in pl.get("files", [])}
  areas, code_areas, bounds = pl.get("areas", []), pl.get("codeAreas", {}), pl.get("boundaries", {})
  sibs, only_in, banned_rules = bounds.get("siblingsIsolated", []), bounds.get("onlyIn", []), bounds.get("bannedCalls", [])
  no_cycles, nc_rule = bool(bounds.get("noCycles")), bounds.get("noCyclesRule")
  skip_import_bounds = bool(pl.get("skipImportBoundaries"))
  barrel, barrel_rules, test_pats = bounds.get("barrel"), bounds.get("barrelRules") or [], bounds.get("testPatterns", [])
  if not barrel_rules and barrel: barrel_rules = [{"file": barrel, "folders": [], "except": []}]
  m_scope = lambda p, pats: any(matches_owned(p, x) or matches_glob(p, x) for x in pats)
  in_nc = lambda fp: bool(nc_rule is not None or no_cycles) and ((not (nc_rule or {}).get("folders")) or m_scope(fp, nc_rule["folders"])) and not m_scope(fp, (nc_rule or {}).get("except", []))
  barrel_rule_dirs = [(r, {posixpath.dirname(fp) for fp in files if posixpath.basename(fp) == r["file"] and posixpath.dirname(fp) not in ("", ".") and (not r.get("folders") or m_scope(posixpath.dirname(fp), r["folders"]) or m_scope(posixpath.dirname(fp) + "/", r["folders"]))}) for r in barrel_rules]
  enum_allow, allow_imps = bounds.get("enumBranchAllow") or [], bounds.get("allowImports") or []
  cycle_adj = {}
  diags, seen, ast_cache = [], set(), {}
  def emit(code, fp, ln, cl, eln, ecl, msg, area=None):
    k = (code, fp, ln, cl, msg)
    if k in seen: return
    seen.add(k)
    d = {"code": code, "severity": "error", "file": fp, "line": max(1, ln), "col": max(1, cl), "endLine": max(1, eln), "endCol": max(1, ecl), "message": msg}
    if area: d["area"] = area
    diags.append(d)
  def read_ws(rel):
    rel = norm_path(rel)
    if rel in files: return rel, files[rel]
    try:
      cand = (ws_root / rel).resolve()
      if cand.is_relative_to(ws_root) and cand.is_file(): return rel, cand.read_text(encoding="utf-8")
    except OSError: pass
    return None, None
  def get_ast(rel):
    if rel not in ast_cache:
      _, txt = read_ws(rel)
      try: ast_cache[rel] = ast.parse(txt, filename=rel) if txt is not None else None
      except SyntaxError: ast_cache[rel] = None
    return ast_cache[rel]
  entries, canon_areas, allowed_map, area_prefixes = [], set(), {}, {}
  for a in areas:
    an = a["areaName"]; canon_areas.add(an)
    pats = list(dict.fromkeys([*a.get("ownsCodePatterns", []), *a.get("codeFolders", []), *code_areas.get(an, [])]))
    area_prefixes[an] = pats; allowed_map[an] = {an, *a.get("importsAreas", []), *a.get("importsCodeAreas", [])}
    for p in pats: entries.append((owned_spec(p), p, an))
  for an, pats in code_areas.items():
    if an not in canon_areas:
      for p in pats: entries.append((owned_spec(p), p, an))
  entries.sort(key=lambda x: x[0], reverse=True)
  def owner_of(fp):
    cf = norm_path(fp)
    return next((an for _, pat, an in entries if matches_owned(cf, pat)), None)
  def resolve_cands(cands):
    return next((rp for c in cands for rp, _ in (read_ws(c),) if rp is not None), None)
  def resolve_imp(from_file, mod, level, sub=None):
    if level > 0:
      parts, up = Path(from_file).parent.parts, level - 1
      if up > len(parts): return None
      base = parts[:len(parts) - up] + (tuple(mod.split(".")) if mod else ())
      cands = ([f"{'/'.join(base + (sub,))}.py", f"{'/'.join(base + (sub,))}/__init__.py"] if sub and sub != "*" else [])
      if mod: cands.extend([f"{'/'.join(base)}.py", f"{'/'.join(base)}/__init__.py"])
      elif base: cands.append("/".join(base) + "/__init__.py")
      return resolve_cands(cands)
    if not mod: return None
    cands = ([f"{sp}.py", f"{sp}/__init__.py", f"src/{sp}.py", f"src/{sp}/__init__.py"] for sp in (f"{mod}.{sub}".replace(".", "/"),) if sub and sub != "*")
    flat = [x for g in cands for x in g]
    mp = mod.replace(".", "/")
    flat.extend([f"{mp}.py", f"{mp}/__init__.py", f"src/{mp}.py", f"src/{mp}/__init__.py"])
    return resolve_cands(flat)
  def check_imp(fp, imp_area, spec, res, node, type_only=False):
    ln, cl, eln, ecl = nspan(node)
    matched = [r for r in only_in if any(matches_pkg(spec, p) for p in r.get("packages", []))]
    if matched and not any(matches_owned(fp, f) for r in matched for f in r.get("folders", [])):
      fl = list(dict.fromkeys(f for r in matched for f in r.get("folders", [])))
      emit("E512", fp, ln, cl, eln, ecl, f'Package "{spec}" is restricted to [{", ".join(fl)}] and cannot be imported in "{fp}".')
    for ar in allow_imps:
      if m_scope(fp, ar.get("folders", [])) and not m_scope(fp, ar.get("except", [])):
        loc_ok = bool(res) and (not ar.get("local_only") or m_scope(res, ar.get("folders", [])))
        pkg_ok = (not res) and any(matches_pkg(spec, p) for p in ar.get("allow_packages", []))
        if not loc_ok and not pkg_ok: emit("E522", fp, ln, cl, eln, ecl, f'Import "{spec}" in "{fp}" violates [boundaries].allow_imports.')
    if not res: return
    for raw_root in sibs:
      rt = norm_path(raw_root).rstrip("/")
      if rt and rt != "." and fp.startswith(rt + "/") and res.startswith(rt + "/"):
        ir, tr = fp[len(rt) + 1:], res[len(rt) + 1:]
        if "/" in ir and "/" in tr and ir.split("/", 1)[0] != tr.split("/", 1)[0]:
          emit("E511", fp, ln, cl, eln, ecl, f'Sibling boundary violation under "{rt}/": "{ir.split("/", 1)[0]}" cannot import from sibling "{tr.split("/", 1)[0]}".')
    if imp_area in canon_areas:
      ta = owner_of(res)
      if ta and ta != imp_area and ta not in allowed_map.get(imp_area, set()):
        emit("E504", fp, ln, cl, eln, ecl, f'Unauthorized cross-area import: "{imp_area}" ("{fp}") cannot import from "{ta}" ("{spec}").', area=imp_area)
    if (no_cycles or nc_rule is not None) and not type_only and res != fp and in_nc(fp) and in_nc(res):
      cycle_adj.setdefault(fp, []).append((res, ln, cl, eln, ecl))
    if barrel_rule_dirs and res != fp and not any(matches_glob(fp, tp) for tp in test_pats):
      parts = posixpath.dirname(res).split("/")
      dirs = ["/".join(parts[:i]) for i in range(1, len(parts) + 1) if "/".join(parts[:i]) not in ("", ".")]
      for br, bdirs in barrel_rule_dirs:
        if not bdirs or m_scope(fp, br.get("except", [])): continue
        for d in dirs:
          if d in bdirs and not fp.startswith(d + "/") and res != f"{d}/{br['file']}":
            emit("E517", fp, ln, cl, eln, ecl, f'Import "{res}" bypasses barrel "{d}/{br["file"]}" from "{fp}".'); break
  def arg_names(a):
    return [x.arg for x in list(a.posonlyargs) + list(a.args) + list(a.kwonlyargs) + ([a.vararg] if a.vararg else []) + ([a.kwarg] if a.kwarg else [])]
  def scan_banned(node, fp, sh, al, pats):
    if isinstance(node, ast.Call):
      pts = dotted_callee(node.func)
      if pts and pts[0] not in sh:
        dot = ".".join([al.get(pts[0], pts[0]), *pts[1:]])
        m = next((p for p in pats if (fnmatch.fnmatchcase(dot, p) if ("*" in p or "?" in p) else dot == p)), None)
        if m: emit("E513", fp, *nspan(node), f'Banned call "{m}" in "{fp}" violates [boundaries].banned_calls.')
    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
      if not isinstance(node, ast.Lambda):
        for x in list(node.decorator_list) + list(node.args.defaults) + [d for d in node.args.kw_defaults if d is not None]: scan_banned(x, fp, sh, al, pats)
      anms = arg_names(node.args)
      ns, na = set(sh) | set(anms), {k: v for k, v in al.items() if k not in anms}
      if isinstance(node, ast.Lambda): scan_banned(node.body, fp, ns, na, pats)
      else:
        collect_bindings(node.body, ns, na)
        for st in node.body: scan_banned(st, fp, ns, na, pats)
      return
    if isinstance(node, ast.ClassDef):
      for x in list(node.decorator_list) + list(node.bases): scan_banned(x, fp, sh, al, pats)
      ns, na = set(sh), dict(al); collect_bindings(node.body, ns, na)
      for st in node.body: scan_banned(st, fp, ns, na, pats)
      return
    if isinstance(node, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
      ns, na = set(sh), dict(al)
      for gen in node.generators:
        scan_banned(gen.iter, fp, ns, na, pats); target_names(gen.target, ns)
        for n in ns: na.pop(n, None)
        for cond in gen.ifs: scan_banned(cond, fp, ns, na, pats)
      for ch in ([node.key, node.value] if isinstance(node, ast.DictComp) else [node.elt]): scan_banned(ch, fp, ns, na, pats)
      return
    for ch in ast.iter_child_nodes(node): scan_banned(ch, fp, sh, al, pats)
  def is_type_checking_guard(test):
    if isinstance(test, ast.Name): return test.id == "TYPE_CHECKING"
    if isinstance(test, ast.Attribute): return test.attr == "TYPE_CHECKING"
    if isinstance(test, ast.BoolOp) and isinstance(test.op, ast.And): return any(is_type_checking_guard(v) for v in test.values)
    return False
  def walk_imports(node, fp, imp_area, in_tc=False):
    if isinstance(node, ast.Import):
      for al in node.names: check_imp(fp, imp_area, al.name, resolve_imp(fp, al.name, 0), node, in_tc)
      return
    if isinstance(node, ast.ImportFrom):
      spec = node.module or ("." * node.level)
      for al in node.names: check_imp(fp, imp_area, spec, resolve_imp(fp, node.module, node.level, al.name), node, in_tc)
      return
    if isinstance(node, ast.If):
      tc = in_tc or is_type_checking_guard(node.test)
      for st in node.body: walk_imports(st, fp, imp_area, tc)
      for st in node.orelse: walk_imports(st, fp, imp_area, in_tc)
      return
    for ch in ast.iter_child_nodes(node): walk_imports(ch, fp, imp_area, in_tc)
  owned_enums = [(a["areaName"], oe["name"], oe["members"], area_prefixes.get(a["areaName"], [])) for a in areas for oe in a.get("ownsEnums", []) if oe.get("members")]
  if not skip_import_bounds:
    for fp in sorted(files):
      if not fp.endswith(".py"): continue
      tree = get_ast(fp)
      if tree is None: continue
      imp_area = owner_of(fp)
      walk_imports(tree, fp, imp_area)
      act_banned = {p for r in banned_rules if any(matches_folder(fp, f) for f in r.get("folders", [])) for p in r.get("patterns", [])}
      if act_banned:
        ms, ma = set(), {}; collect_bindings(tree.body, ms, ma)
        for st in tree.body: scan_banned(st, fp, ms, ma, act_banned)
      for oa, en, mems, apats in owned_enums:
        if (imp_area == oa) or (imp_area is None and apats and any(matches_owned(fp, p) for p in apats)): continue
        if any((r.get("enum") == en and (not r.get("area") or r["area"] == oa) and m_scope(fp, r.get("folders", [])) and not m_scope(fp, r.get("except", []))) for r in enum_allow): continue
        chained = set()
        for node in ast.walk(tree):
          if isinstance(node, ast.Match):
            sv, av = set(), []; [extract_pat_vals(c.pattern, sv, av) for c in node.cases]
            if covers_enum(en, mems, sv, av): emit("E505", fp, *nspan(node), f'Foreign branching on owned enum "{oa}::{en}" outside area "{oa}".', area=oa)
          elif isinstance(node, ast.If) and id(node) not in chained:
            sv, av, cur = set(), [], node
            while isinstance(cur, ast.If):
              chained.add(id(cur)); extract_cmp_vals(cur.test, sv, av)
              cur = cur.orelse[0] if len(cur.orelse) == 1 and isinstance(cur.orelse[0], ast.If) else None
            if covers_enum(en, mems, sv, av): emit("E505", fp, *nspan(node), f'Foreign branching on owned enum "{oa}::{en}" outside area "{oa}".', area=oa)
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
    if mod_file in visited: return None, False
    visited.add(mod_file); tree = get_ast(mod_file)
    if tree is None: return None, False
    reexp = []
    for s in tree.body:
      if isinstance(s, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and s.name == exp_name: return s, True
      if isinstance(s, ast.AnnAssign) and isinstance(s.target, ast.Name) and s.target.id == exp_name: return s, True
      if isinstance(s, ast.Assign) and any(isinstance(t, ast.Name) and t.id == exp_name for t in s.targets): return s, True
      if hasattr(ast, "TypeAlias") and isinstance(s, ast.TypeAlias) and s.name.id == exp_name: return s, True
      if isinstance(s, ast.ImportFrom): reexp.extend((s.module, s.level, al.name) for al in s.names if (al.asname or al.name) == exp_name)
    for mod, lvl, orig in reexp:
      sub = resolve_imp(mod_file, mod, lvl, orig)
      if sub:
        n, ok = find_export(sub, orig, visited)
        if ok: return n, True
      elif lvl == 0 and mod: return None, True
    return None, False
  for a in areas:
    an, sf = a["areaName"], norm_path(a["file"])
    for kind_k, lbl in (("bindsFns", "function"), ("bindsAdapters", "adapter"), ("bindsSchemas", "schema")):
      for b in a.get(kind_k, []):
        ln, cl, mp, en = b["line"], b["col"], b["modulePath"], b["exportName"]
        mf = resolve_bind_file(mp, sf)
        if not mf: emit("E501", sf, ln, cl, ln, cl, f'Bound {lbl} module "{mp}" not found for "{b["name"]}".', area=an); continue
        node, found = find_export(mf, en, set())
        if not found: emit("E501", sf, ln, cl, ln, cl, f'Bound export "{en}" not found in "{mp}".', area=an); continue
        if kind_k == "bindsFns":
          val = getattr(node, "value", None) if isinstance(node, (ast.Assign, ast.AnnAssign)) else None
          if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and not check_fn_args(node.args, b["paramCount"]):
            emit("E502", sf, ln, cl, ln, cl, f'Bound function "{en}" arity mismatches Canon "{b["name"]}" ({b["paramCount"]} params).', area=an)
          elif isinstance(val, ast.Lambda) and not check_fn_args(val.args, b["paramCount"]):
            emit("E502", sf, ln, cl, ln, cl, f'Bound function "{en}" arity mismatches Canon "{b["name"]}" ({b["paramCount"]} params).', area=an)
          elif isinstance(val, (ast.Constant, ast.List, ast.Dict, ast.Set, ast.Tuple)):
            emit("E502", sf, ln, cl, ln, cl, f'Bound export "{en}" for "binds fn {b["name"]}" is not callable.', area=an)
        elif kind_k == "bindsAdapters":
          mems = None
          if isinstance(node, ast.ClassDef):
            mems = {st.name for st in node.body if isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef))} | {t.id for st in node.body if isinstance(st, ast.Assign) for t in st.targets if isinstance(t, ast.Name)} | {st.target.id for st in node.body if isinstance(st, ast.AnnAssign) and isinstance(st.target, ast.Name)}
          elif isinstance(node, (ast.Assign, ast.AnnAssign)) and isinstance(getattr(node, "value", None), ast.Dict):
            mems = {k.value for k in node.value.keys if isinstance(k, ast.Constant) and isinstance(k.value, str)}
          if mems is not None:
            for req, cap in (("needsProject", "project"), ("needsHydrate", "hydrate")):
              if b.get(req) and cap not in mems: emit("E510", sf, ln, cl, ln, cl, f'Bound adapter "{en}" for "{b["name"]}" is missing required method "{cap}".', area=an)
        elif node is not None:
          sk, exp_raw = b.get("kind", ""), b.get("expectedNames", [])
          fc, rmap, vmap = b.get("codecFieldCase", "preserve"), b.get("codecRename", {}), b.get("codecVariants", {})
          if sk in ("enum", "lattice", "subset"):
            exp = [vmap.get(m, m) for m in exp_raw]
            if isinstance(node, ast.ClassDef):
              av, anms = [], []
              for st in node.body:
                nm = st.targets[0].id if (isinstance(st, ast.Assign) and len(st.targets) == 1 and isinstance(st.targets[0], ast.Name)) else (st.target.id if isinstance(st, ast.AnnAssign) and isinstance(st.target, ast.Name) else None)
                if nm and not nm.startswith("_"):
                  anms.append(nm)
                  if isinstance(st.value, ast.Constant) and isinstance(st.value.value, str): av.append(st.value.value)
              if anms and not ((len(av) == len(anms) and set(av) == set(exp)) or set(anms) == set(exp)):
                emit("E502", sf, ln, cl, ln, cl, f'Python schema "{en}" for "{an}::{b["name"]}" mismatches Canon {sk} members.', area=an)
            else:
              lits = extract_lit_strs(getattr(node, "value", None))
              if lits and set(lits) != set(exp): emit("E502", sf, ln, cl, ln, cl, f'Python schema "{en}" for "{an}::{b["name"]}" mismatches Canon {sk} members.', area=an)
          elif sk == "record":
            exp = [rmap[f] if f in rmap else (re.sub(r"(?!^)_+([a-zA-Z0-9])", lambda m: m.group(1).upper(), f) if fc == "camel" else f) for f in exp_raw]
            act = None
            if isinstance(node, ast.ClassDef):
              act = []
              for st in node.body:
                if isinstance(st, ast.AnnAssign) and isinstance(st.target, ast.Name) and not st.target.id.startswith("_") and st.target.id != "model_config":
                  if isinstance(st.annotation, ast.Subscript) and isinstance(st.annotation.value, ast.Name) and st.annotation.value.id == "ClassVar": continue
                  al_n = next((kw.value.value for kw in st.value.keywords if kw.arg == "alias" and isinstance(kw.value, ast.Constant) and isinstance(kw.value.value, str)), None) if isinstance(st.value, ast.Call) else None
                  act.append(al_n if (al_n and al_n in exp) else st.target.id)
            elif isinstance(node, ast.Assign) and isinstance(node.value, ast.Call) and len(node.value.args) >= 2 and isinstance(node.value.args[1], ast.Dict):
              act = [k.value for k in node.value.args[1].keys if isinstance(k, ast.Constant) and isinstance(k.value, str)]
            if act is not None and set(act) != set(exp):
              miss, extra = [x for x in exp if x not in act], [x for x in act if x not in exp]
              emit("E502", sf, ln, cl, ln, cl, f'Python schema "{en}" for "{an}::{b["name"]}" mismatches Canon record fields (missing: {", ".join(miss)}; extra: {", ".join(extra)}).', area=an)

  if not skip_import_bounds and (no_cycles or nc_rule is not None):
    st, rep, stk = {}, set(), []
    def dfs(u):
      cur = st.get(u, 0)
      if cur == 2: return
      if cur == 1:
        if u not in rep:
          rep.add(u); cyc = [*stk[stk.index(u):], u]
          nxt = cyc[1] if len(cyc) > 1 else u
          edge = next((e for e in cycle_adj.get(u, []) if e[0] == nxt), None) or (cycle_adj.get(u) or [(u, 1, 1, 1, 1)])[0]
          emit("E516", u, edge[1], edge[2], edge[3], edge[4], f'Circular import detected: {" -> ".join(cyc)}.')
        return
      st[u] = 1; stk.append(u)
      for tgt, *_ in cycle_adj.get(u, []): dfs(tgt)
      stk.pop(); st[u] = 2
    for fp in sorted(files):
      if fp.endswith(".py") and in_nc(fp): dfs(fp)

  print(json.dumps({"diagnostics": diags}))

main()
`;
