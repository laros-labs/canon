/**
 * Self-contained Python 3.12 AST analyzer script for hygiene line budgets (`W514`),
 * alpha-renamed AST skeleton clone detection (`W515`/`E709`), reuse discovery,
 * and structural Python code-surface diffs.
 */
export const PY_AST_SURFACE_SCRIPT: string = String.raw`import ast, json, posixpath, re, sys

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
def is_test_or_gen(fp, test_pats, gen_dirs):
  cf = norm_path(fp)
  glist = [gen_dirs] if isinstance(gen_dirs, str) else list(gen_dirs or [])
  for g in glist:
    gd = norm_path(g).rstrip("/")
    if gd and gd != "." and (cf == gd or cf.startswith(gd + "/")): return True
  return any(matches_glob(cf, p) for p in test_pats)
def count_lines(txt):
  if not txt: return 0
  t = txt[:-2] if txt.endswith("\r\n") else (txt[:-1] if txt.endswith("\n") else txt)
  return 1 if not t else t.count("\n") + 1
def allow_pair(a_f, a_n, b_f, b_n, allow):
  if not allow: return False
  qa, qb = f"{a_f}::{a_n}", f"{b_f}::{b_n}"
  return any(k in allow for k in (f"{a_n}|{b_n}", f"{b_n}|{a_n}", f"{qa}|{qb}", f"{qb}|{qa}", a_n, b_n, qa, qb))

def collect_local_names(fn_node):
  locals_set = {a.arg for a in list(fn_node.args.posonlyargs) + list(fn_node.args.args) + list(fn_node.args.kwonlyargs) + ([fn_node.args.vararg] if fn_node.args.vararg else []) + ([fn_node.args.kwarg] if fn_node.args.kwarg else [])}
  def walk_locals(n):
    if n is not fn_node and isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
      locals_set.add(n.name); return
    if isinstance(n, ast.Name) and isinstance(n.ctx, (ast.Store, ast.Del)): locals_set.add(n.id)
    elif isinstance(n, ast.ExceptHandler) and n.name: locals_set.add(n.name)
    elif getattr(ast, "MatchAs", None) is not None and isinstance(n, ast.MatchAs) and n.name: locals_set.add(n.name)
    for ch in ast.iter_child_nodes(n): walk_locals(ch)
  for st in fn_node.body: walk_locals(st)
  return locals_set

def canonical_skeleton(fn_node):
  locals_set, rename_map, counter, nodes = collect_local_names(fn_node), {}, [0], [0]
  def alpha(name):
    if name not in locals_set: return name
    if name not in rename_map: rename_map[name] = "$" + str(counter[0]); counter[0] += 1
    return rename_map[name]
  def ser(n):
    nodes[0] += 1
    if n is not fn_node and isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)): return ("FN_CHILD",)
    if isinstance(n, ast.arg): return ("arg", alpha(n.arg))
    if isinstance(n, ast.Name): return ("Name", alpha(n.id), type(n.ctx).__name__)
    if isinstance(n, ast.Constant): return ("Const", type(n.value).__name__, repr(n.value))
    if isinstance(n, ast.Attribute): return ("Attr", ser(n.value), n.attr, type(n.ctx).__name__)
    parts = [type(n).__name__]
    for f, v in ast.iter_fields(n):
      if f in ("name", "decorator_list", "returns", "annotation", "type_comment", "type_params"): continue
      if isinstance(v, ast.AST): parts.append((f, ser(v)))
      elif isinstance(v, list): parts.append((f, tuple(ser(x) if isinstance(x, ast.AST) else x for x in v)))
      else: parts.append((f, v))
    return tuple(parts)
  args_s = tuple(alpha(a.arg) for a in list(fn_node.args.posonlyargs) + list(fn_node.args.args) + list(fn_node.args.kwonlyargs))
  body_s = tuple(ser(st) for st in fn_node.body)
  return repr((type(fn_node).__name__, args_s, body_s)), nodes[0]

def extract_skeletons(fp, txt, min_nodes):
  try: tree = ast.parse(txt, filename=fp)
  except SyntaxError: return []
  out = []
  def sk_tokens(n):
    toks = [type(n).__name__]
    for ch in ast.iter_child_nodes(n):
      if ch is not n and isinstance(ch, (ast.FunctionDef, ast.AsyncFunctionDef)): toks.append("FN_CHILD")
      else: toks.extend(sk_tokens(ch))
    return toks
  for n in ast.walk(tree):
    if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)):
      key, cnt = canonical_skeleton(n)
      if cnt >= min_nodes:
        ln = getattr(n, "lineno", 1)
        toks = sk_tokens(n); sh = {}
        for i in range(max(0, len(toks) - 3)):
          g = ">".join(toks[i:i + 4]); sh[g] = sh.get(g, 0) + 1
        out.append({"file": fp, "name": n.name, "line": ln, "endLine": getattr(n, "end_lineno", ln) or ln, "nodeCount": cnt, "key": key, "shingles": sh})
  return out
def jaccard(a, b):
  inter = sum(min(c, b.get(g, 0)) for g, c in a.items())
  uni = sum(max(c, b.get(g, 0)) for g, c in a.items()) + sum(c for g, c in b.items() if g not in a)
  return 0.0 if uni == 0 else inter / uni
def find_near_clones(skels, allow, min_sim=0.85, min_ratio=0.75):
  posts, out, seen = {}, [], set()
  for i, s in enumerate(skels):
    for g in s["shingles"]: posts.setdefault(g, []).append(i)
  for i, a in enumerate(skels):
    cands = {}
    for g in a["shingles"]:
      lst = posts.get(g, [])[:64]
      for j in lst:
        if j > i: cands[j] = cands.get(j, 0) + 1
    for j, sh_n in cands.items():
      b = skels[j]
      if sh_n < 2 or a["key"] == b["key"]: continue
      if min(a["nodeCount"], b["nodeCount"]) / max(a["nodeCount"], b["nodeCount"]) < min_ratio: continue
      if a["file"] == b["file"] and not (a["endLine"] < b["line"] or b["endLine"] < a["line"]): continue
      if allow_pair(a["file"], a["name"], b["file"], b["name"], allow) or (i, j) in seen: continue
      seen.add((i, j)); sim = jaccard(a["shingles"], b["shingles"])
      if sim >= min_sim: out.append((sim, a, b))
  out.sort(key=lambda x: (-x[0], -(x[1]["nodeCount"] + x[2]["nodeCount"]), x[1]["file"], x[1]["line"]))
  return out[:200]

def extract_typed_fns(fp, txt, domain_set):
  try: tree = ast.parse(txt, filename=fp)
  except SyntaxError: return []
  out = []
  for st in tree.body:
    if not isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef)) or st.name.startswith("_"): continue
    params, matched, seen_t = [], [], set()
    def scan_ann(expr):
      if expr is None: return
      for sub in ast.walk(expr):
        nm = sub.id if isinstance(sub, ast.Name) else (sub.attr if isinstance(sub, ast.Attribute) else None)
        if nm and nm in domain_set and nm not in seen_t: seen_t.add(nm); matched.append(nm)
    for a in list(st.args.posonlyargs) + list(st.args.args) + list(st.args.kwonlyargs):
      scan_ann(a.annotation)
      params.append(f"{a.arg}: {ast.unparse(a.annotation)}" if a.annotation is not None else a.arg)
    scan_ann(st.returns)
    if matched:
      ret_s = f" -> {ast.unparse(st.returns)}" if st.returns is not None else ""
      mod_dots = fp[:-3].replace("/", ".")
      if mod_dots.endswith(".__init__"): mod_dots = mod_dots[:-9]
      out.append({"file": fp, "exportName": st.name, "signature": f"{st.name}({', '.join(params)}){ret_s}", "matchedTypes": matched, "importHint": f"from {mod_dots} import {st.name}"})
  return out

def _dotted_expr(expr):
  parts = []
  while isinstance(expr, ast.Attribute): parts.append(expr.attr); expr = expr.value
  return (parts.append(expr.id) or parts[::-1]) if isinstance(expr, ast.Name) else None

def _mod_variants(raw):
  c = norm_path(raw)
  if c.endswith(".py"): c = c[:-3]
  if c.endswith("/__init__"): c = c[:-9]
  dot = c.replace("/", ".").strip(".")
  out = {dot} if dot else set()
  if dot.startswith("src."): out.add(dot[4:])
  return out

def _imp_mod_variants(fp, mod, lvl):
  if lvl > 0:
    parts = [p for p in posixpath.dirname(norm_path(fp)).split("/") if p and p != "."]
    up = lvl - 1
    if up > len(parts): return set()
    base = parts[:len(parts) - up] + ([x for x in mod.split(".") if x] if mod else [])
    return _mod_variants("/".join(base))
  return _mod_variants(mod or "")

def check_must_reuse(changed_files, refs, test_pats, gen_dirs):
  if not refs: return []
  sat = set()
  for cf in changed_files:
    fp, txt = norm_path(cf["path"]), cf.get("headContent")
    if not fp.endswith(".py") or txt is None or is_test_or_gen(fp, test_pats, gen_dirs): continue
    try: tree = ast.parse(txt, filename=fp)
    except SyntaxError: continue
    from_binds, mod_binds = {}, {}
    for n in ast.walk(tree):
      if isinstance(n, ast.ImportFrom):
        for al in n.names:
          if al.name == "*": continue
          from_binds[al.asname or al.name] = (al.name, n.module or "", n.level)
      elif isinstance(n, ast.Import):
        for al in n.names:
          loc = al.asname or al.name.split(".")[0]
          mod_binds[loc] = al.name if al.asname else loc
    called = []
    for n in ast.walk(tree):
      if not isinstance(n, ast.Call): continue
      if isinstance(n.func, ast.Name) and n.func.id in from_binds:
        orig, imp_m, imp_l = from_binds[n.func.id]
        called.append((orig, _imp_mod_variants(fp, imp_m, imp_l)))
      elif isinstance(n.func, ast.Attribute):
        pts = _dotted_expr(n.func)
        if not pts or len(pts) < 2: continue
        if pts[0] in mod_binds:
          full_m = ".".join([mod_binds[pts[0]], *pts[1:-1]])
          called.append((pts[-1], _imp_mod_variants(fp, full_m, 0)))
        elif pts[0] in from_binds:
          orig, imp_m, imp_l = from_binds[pts[0]]
          full_m = ".".join([p for p in [imp_m, orig, *pts[1:-1]] if p])
          called.append((pts[-1], _imp_mod_variants(fp, full_m, imp_l)))
    for r in refs:
      names = {x for x in (r.get("symbol"), r.get("exportName")) if x}
      mp = r.get("modulePath")
      req_mods = _mod_variants(mp) if mp else None
      if any(cn in names and (req_mods is None or bool(cmods & req_mods)) for cn, cmods in called):
        sat.add(f'{r["area"]}::{r["symbol"]}')
  return sorted(sat)

def extract_surface(fp, txt):
  exps, types, tables = set(), set(), set()
  try: tree = ast.parse(txt, filename=fp)
  except SyntaxError: return exps, types, tables
  for st in tree.body:
    if isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef)) and not st.name.startswith("_"): exps.add(st.name)
    elif isinstance(st, ast.ClassDef) and not st.name.startswith("_"):
      types.add(st.name)
      for b in st.body:
        if isinstance(b, ast.Assign) and any(isinstance(t, ast.Name) and t.id == "__tablename__" for t in b.targets) and isinstance(b.value, ast.Constant) and isinstance(b.value.value, str):
          tables.add(b.value.value)
        elif isinstance(b, ast.AnnAssign) and isinstance(b.target, ast.Name) and b.target.id == "__tablename__" and isinstance(b.value, ast.Constant) and isinstance(b.value.value, str):
          tables.add(b.value.value)
    elif isinstance(st, ast.AnnAssign) and isinstance(st.target, ast.Name) and not st.target.id.startswith("_"): exps.add(st.target.id)
    elif isinstance(st, ast.Assign):
      for t in st.targets:
        if isinstance(t, ast.Name) and not t.id.startswith("_"): exps.add(t.id)
    elif hasattr(ast, "TypeAlias") and isinstance(st, ast.TypeAlias) and not st.name.id.startswith("_"): types.add(st.name.id)
  for n in ast.walk(tree):
    if isinstance(n, ast.Constant) and isinstance(n.value, str):
      for m in re.finditer(r'CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["\x60]?([A-Za-z_][A-Za-z0-9_.]*)["\x60]?', n.value, re.IGNORECASE):
        tables.add(m.group(1))
  return exps, types, tables

def max_nesting(node, depth=0):
  best = depth
  is_ctrl = isinstance(node, (ast.If, ast.For, ast.AsyncFor, ast.While, ast.With, ast.AsyncWith, ast.Try, ast.Match))
  nd = depth + (1 if is_ctrl else 0)
  if nd > best: best = nd
  for ch in ast.iter_child_nodes(node):
    if isinstance(ch, (ast.FunctionDef, ast.AsyncFunctionDef)): continue
    sub = max_nesting(ch, nd)
    if sub > best: best = sub
  return best

def collect_smells(fp, txt):
  out = []
  for i, line in enumerate(txt.splitlines(), 1):
    if "# type: ignore" in line: out.append(f"{fp}:{i}: contains # type: ignore")
  try: tree = ast.parse(txt, filename=fp)
  except SyntaxError: return out
  for n in ast.walk(tree):
    if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)):
      ln, eln = n.lineno, getattr(n, "end_lineno", n.lineno) or n.lineno
      if eln - ln + 1 > 80: out.append(f'{fp}:{ln}: function "{n.name}" is {eln - ln + 1} lines (> 80)')
      dp = max_nesting(n)
      if dp >= 5: out.append(f'{fp}:{ln}: function "{n.name}" has nesting depth {dp} (>= 5)')
    elif isinstance(n, ast.ExceptHandler) and len(n.body) == 1 and isinstance(n.body[0], ast.Pass):
      out.append(f"{fp}:{n.lineno}: empty except block")
  return out

def smell_sig(fp, w):
  pref = fp + ":"
  if w.startswith(pref):
    rest = w[len(pref):]
    idx = rest.find(": ")
    if idx != -1: return f"{fp}::{rest[idx + 2:]}"
  return f"{fp}::{w}"

def run_hygiene_reuse(pl):
  diags, test_pats = [], pl.get("testPatterns", [])
  gen_dir = pl.get("genDirs") or ([pl["genDir"]] if pl.get("genDir") else [])
  allow, adapter_set = set(pl.get("cloneAllowlist", [])), {norm_path(p) for p in pl.get("adapterFiles", [])}
  files = {norm_path(f["path"]): f["content"] for f in pl.get("files", [])}
  changed = pl.get("changedFiles", [])
  for cf in changed:
    if cf.get("headContent") is not None: files[norm_path(cf["path"])] = cf["headContent"]
  if pl.get("runLineBudgets"):
    max_code, max_test, max_ad = pl.get("maxCodeLines"), pl.get("maxTestLines"), pl.get("maxAdapterLines")
    for fp, txt in sorted(files.items()):
      is_ad, is_t = fp in adapter_set, any(matches_glob(fp, p) for p in test_pats)
      lim = max_ad if (is_ad and max_ad is not None) else (max_test if is_t else max_code)
      if lim is not None:
        cnt = count_lines(txt)
        if cnt > lim:
          lbl = "Adapter" if (is_ad and max_ad is not None) else ("Test" if is_t else "Source")
          diags.append({"code": "W514", "severity": "warning", "file": fp, "line": lim + 1, "col": 1, "endLine": cnt, "endCol": 1, "message": f'{lbl} file "{fp}" has {cnt} lines (limit {lim}).'})
  run_reuse = bool(pl.get("runReuse"))
  min_nodes = pl.get("minCloneNodes") or (20 if run_reuse else None)
  if min_nodes is not None:
    skels = [s for fp, txt in sorted(files.items()) if fp.endswith(".py") and (fp in adapter_set or not is_test_or_gen(fp, test_pats, gen_dir)) for s in extract_skeletons(fp, txt, min_nodes)]
    buckets = {}
    for s in skels: buckets.setdefault(s["key"], []).append(s)
    if not run_reuse:
      groups, has_allow = [], bool(allow)
      for b in buckets.values():
        if len(b) < 2: continue
        b.sort(key=lambda s: (s["file"], s["line"]))
        local_groups = []
        for cand in b:
          placed = False
          for grp in local_groups:
            anc = grp[0]
            overlap = anc["file"] == cand["file"] and not (anc["endLine"] < cand["line"] or cand["endLine"] < anc["line"])
            if not overlap and not allow_pair(anc["file"], anc["name"], cand["file"], cand["name"], allow):
              if has_allow and placed and len(grp) > 1: continue
              grp.append(cand)
              placed = True
              if not has_allow: break
          if not placed and has_allow:
            for grp in local_groups:
              peer = next((m for m in grp[1:] if not (m["file"] == cand["file"] and not (m["endLine"] < cand["line"] or cand["endLine"] < m["line"])) and not allow_pair(m["file"], m["name"], cand["file"], cand["name"], allow)), None)
              if peer is not None:
                local_groups.append([peer, cand])
                placed = True
                break
          if not placed: local_groups.append([cand])
        for grp in local_groups:
          if len(grp) >= 2: groups.append(grp)
      groups.sort(key=lambda g: (-g[0]["nodeCount"], -len(g), g[0]["file"], g[0]["line"]))
      for grp in groups:
        a = grp[0]
        peers = ", ".join(f'"{m["name"]}" in "{m["file"]}:{m["line"]}"' for m in grp[1:4])
        if len(grp) == 2:
          msg = f'Duplicate AST skeleton ({a["nodeCount"]} nodes): "{a["name"]}" in "{a["file"]}:{a["line"]}" matches {peers}.'
        else:
          more = f', and {len(grp) - 4} more' if len(grp) > 4 else ''
          msg = f'Duplicate AST skeleton ({a["nodeCount"]} nodes, {len(grp)} occurrences): "{a["name"]}" in "{a["file"]}:{a["line"]}" matches {peers}{more}.'
        diags.append({"code": "W515", "severity": "warning", "file": a["file"], "line": a["line"], "col": 1, "endLine": a["endLine"], "endCol": 1, "message": msg, "cloneMembers": [f"{m['file']}::{m['name']}" for m in grp]})
      near_thresh = pl.get("nearCloneThreshold")
      if near_thresh is not None:
        for sim, a, b in find_near_clones(skels, allow, near_thresh):
          diags.append({"code": "W515", "severity": "warning", "file": a["file"], "line": a["line"], "col": 1, "endLine": a["endLine"], "endCol": 1, "message": f'Near-duplicate AST skeleton ({round(sim * 100)}% similar, {a["nodeCount"]}/{b["nodeCount"]} nodes): "{a["name"]}" in "{a["file"]}:{a["line"]}" resembles "{b["name"]}" in "{b["file"]}:{b["line"]}".', "cloneMembers": [f"{a['file']}::{a['name']}", f"{b['file']}::{b['name']}"]})
    else:
      code = "E709" if pl.get("forbidReimplementation") else "W515"
      sev = "error" if pl.get("forbidReimplementation") else "warning"
      for cf in changed:
        fp, hc = norm_path(cf["path"]), cf.get("headContent")
        if not fp.endswith(".py") or hc is None or is_test_or_gen(fp, test_pats, gen_dir): continue
        bc = cf.get("baseContent") or ""
        base_keys = {(s["name"], s["key"]) for s in extract_skeletons(fp, bc, min_nodes)} if bc else set()
        for cand in extract_skeletons(fp, hc, min_nodes):
          if (cand["name"], cand["key"]) in base_keys: continue
          matched_ex = next((ex for ex in buckets.get(cand["key"], []) if not (ex["file"] == cand["file"] and ex["name"] == cand["name"]) and not allow_pair(cand["file"], cand["name"], ex["file"], ex["name"], allow)), None)
          if matched_ex is None:
            matched_ex = next((ex for ex in skels if ex["nodeCount"] >= min_nodes and min(cand["nodeCount"], ex["nodeCount"]) / max(cand["nodeCount"], ex["nodeCount"]) >= 0.75 and not (ex["file"] == cand["file"] and ex["name"] == cand["name"]) and not allow_pair(cand["file"], cand["name"], ex["file"], ex["name"], allow) and jaccard(cand["shingles"], ex["shingles"]) >= 0.85), None)
          if matched_ex is not None:
            diags.append({"code": code, "severity": sev, "file": fp, "line": cand["line"], "col": 1, "endLine": cand["endLine"], "endCol": 1, "message": f'Function "{cand["name"]}" duplicates existing function "{matched_ex["name"]}" in "{matched_ex["file"]}:{matched_ex["line"]}".'})
  if not run_reuse:
    return {"diagnostics": diags, "satisfiedMustReuseKeys": [], "suggestions": []}
  dom_set = set(pl.get("domainTypeNames", []))
  sugs = [s for fp, txt in sorted(files.items()) if fp.endswith(".py") and not is_test_or_gen(fp, test_pats, gen_dir) for s in extract_typed_fns(fp, txt, dom_set)]
  sat = check_must_reuse(changed, pl.get("mustReuseRefs", []), test_pats, gen_dir)
  return {"diagnostics": diags, "satisfiedMustReuseKeys": sat, "suggestions": sugs}

def run_code_surface(pl):
  new_exp, new_types, new_tables, warnings = [], [], [], []
  test_pats = pl.get("testPatterns", [])
  gen_dir = pl.get("genDirs") or ([pl["genDir"]] if pl.get("genDir") else [])
  allow, min_nodes = set(pl.get("cloneAllowlist", [])), pl.get("minCloneNodes") or 25
  changed_queries, corpus_files = [], {norm_path(f["path"]): f["content"] for f in pl.get("workspaceFiles", []) if norm_path(f["path"]).endswith(".py")}
  for cf in pl.get("changedFiles", []):
    fp, prev_fp, hc = norm_path(cf["path"]), norm_path(cf.get("previousPath") or cf["path"]), cf.get("headContent")
    if not fp.endswith(".py") or hc is None: continue
    corpus_files[fp] = hc
    bc = cf.get("baseContent") or ""
    be, bt, btbl = extract_surface(prev_fp, bc) if bc else (set(), set(), set())
    he, ht, htbl = extract_surface(fp, hc)
    new_exp.extend(f"{fp}::{x}" for x in he - be)
    new_types.extend(f"{fp}::{x}" for x in ht - bt)
    new_tables.extend(f"{fp}::{x}" for x in htbl - btbl)
    base_cnt = {}
    if bc:
      for w in collect_smells(prev_fp, bc): base_cnt[smell_sig(prev_fp, w)] = base_cnt.get(smell_sig(prev_fp, w), 0) + 1
    for w in collect_smells(fp, hc):
      sg = smell_sig(fp, w)
      if base_cnt.get(sg, 0) > 0: base_cnt[sg] -= 1
      else: warnings.append(w)
    if not is_test_or_gen(fp, test_pats, gen_dir):
      bkeys = {(s["name"], s["key"]) for s in extract_skeletons(prev_fp, bc, min_nodes)} if bc else set()
      changed_queries.extend(s for s in extract_skeletons(fp, hc, min_nodes) if (s["name"], s["key"]) not in bkeys)
  if changed_queries:
    buckets = {}
    for fp, txt in sorted(corpus_files.items()):
      if not is_test_or_gen(fp, test_pats, gen_dir):
        for s in extract_skeletons(fp, txt, min_nodes): buckets.setdefault(s["key"], []).append(s)
    for cq in changed_queries:
      for ex in buckets.get(cq["key"], []):
        if (ex["file"] == cq["file"] and ex["name"] == cq["name"]) or allow_pair(cq["file"], cq["name"], ex["file"], ex["name"], allow): continue
        warnings.append(f'{cq["file"]}:{cq["line"]}: function "{cq["name"]}" is 100% AST-similar to {ex["file"]}:{ex["line"]} "{ex["name"]}"'); break
  return {"newExports": sorted(new_exp), "newTypes": sorted(new_types), "newTables": sorted(new_tables), "warnings": warnings}

def main():
  pl = json.load(sys.stdin)
  print(json.dumps(run_code_surface(pl) if pl.get("mode") == "code_surface" else run_hygiene_reuse(pl)))

main()
`;
