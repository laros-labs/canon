import { PY_AST_BINDS_PY } from './py-ast-binds.ts';

/**
 * Self-contained Python 3.12 AST analyzer script for Canon boundaries, imports,
 * banned calls, foreign enum branching, and `binds` endpoint verification.
 */
export const PY_AST_BOUNDARIES_SCRIPT: string =
  String.raw`import ast, fnmatch, json, posixpath, re, sys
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
def _match_pat(expr, sh, al, pats):
  pts = dotted_callee(expr)
  if pts and pts[0] not in sh:
    dot = ".".join([al.get(pts[0], pts[0]), *pts[1:]])
    return next((p for p in pats if (fnmatch.fnmatchcase(dot, p) if ("*" in p or "?" in p) else dot == p)), None), dot
  return None, ""
` +
  PY_AST_BINDS_PY +
  String.raw`
TEST_FW_IMPORTS = {"pytest", "unittest", "hypothesis", "nose", "nose2"}
TEST_FILE_RE = re.compile(r"^(?:test_.*\.py|.*_test\.py|conftest\.py)$", re.IGNORECASE)
DYN_IMPORT_PATS = {"__import__", "importlib.import_module", "importlib.util.spec_from_file_location"}

def main():
  pl = json.load(sys.stdin)
  ws_root = Path(pl.get("workspaceRoot") or ".").resolve()
  files = {norm_path(f["path"]): f["content"] for f in pl.get("files", [])}
  areas, code_areas, bounds = pl.get("areas", []), pl.get("codeAreas", {}), pl.get("boundaries", {})
  sibs, only_in, banned_rules = bounds.get("siblingsIsolated", []), bounds.get("onlyIn", []), bounds.get("bannedCalls", [])
  shared_set = set(bounds.get("sharedAreas") or [])
  req_owned = bounds.get("requireOwned") or []
  test_strict = bool(bounds.get("testLocationStrict"))
  forbid_imps = bounds.get("forbidImports") or []
  exempt_gen = {norm_path(p) for p in bounds.get("exemptGenFiles") or []}
  no_cycles, nc_rule = bool(bounds.get("noCycles")), bounds.get("noCyclesRule")
  skip_import_bounds = bool(pl.get("skipImportBoundaries"))
  barrel, barrel_rules, test_pats = bounds.get("barrel"), bounds.get("barrelRules") or [], bounds.get("testPatterns", [])
  if not barrel_rules and barrel: barrel_rules = [{"file": barrel, "folders": [], "except": []}]
  m_scope = lambda p, pats: any(matches_owned(p, x) or matches_glob(p, x) for x in pats)
  in_nc = lambda fp: bool(nc_rule is not None or no_cycles) and ((not (nc_rule or {}).get("folders")) or m_scope(fp, nc_rule["folders"])) and not m_scope(fp, (nc_rule or {}).get("except", []))
  barrel_rule_dirs = [(r, {posixpath.dirname(fp) for fp in files if posixpath.basename(fp) == r["file"] and posixpath.dirname(fp) not in ("", ".") and (not r.get("folders") or m_scope(posixpath.dirname(fp), r["folders"]) or m_scope(posixpath.dirname(fp) + "/", r["folders"]))}) for r in barrel_rules]
  enum_allow, allow_imps = bounds.get("enumBranchAllow") or [], bounds.get("allowImports") or []
  cycle_adj, diags, seen, ast_cache = {}, [], set(), {}
  def emit(code, fp, ln, cl, eln, ecl, msg, area=None, severity="error"):
    k = (code, fp, ln, cl, msg)
    if k in seen: return
    seen.add(k)
    d = {"code": code, "severity": severity, "file": fp, "line": max(1, ln), "col": max(1, cl), "endLine": max(1, eln), "endCol": max(1, ecl), "message": msg}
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
  glue_pats = [p for a in areas for p in a.get("ownsGluePatterns", [])]
  entries, canon_areas, allowed_map, area_prefixes = [], set(), {}, {}
  for a in areas:
    an = a["areaName"]; canon_areas.add(an)
    pats = list(dict.fromkeys([*a.get("ownsCodePatterns", []), *a.get("codeFolders", []), *code_areas.get(an, [])]))
    area_prefixes[an] = pats
    allowed = {an, *a.get("importsAreas", []), *a.get("importsCodeAreas", [])}
    if an not in shared_set: allowed.update(shared_set)
    allowed_map[an] = allowed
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
  def fallback_rel(from_file, mod, level):
    if level <= 0: return None
    parts, up = Path(from_file).parent.parts, level - 1
    if up > len(parts): return None
    base = parts[:len(parts) - up] + (tuple(mod.split(".")) if mod else ())
    return "/".join(base) if base else None
  def check_imp(fp, imp_area, spec, res, node, type_only=False, in_test=False, rel_fb=None):
    ln, cl, eln, ecl = nspan(node)
    if test_strict and not in_test and spec.split(".")[0] in TEST_FW_IMPORTS:
      emit("E521", fp, ln, cl, eln, ecl, f'Test framework import "{spec}" in "{fp}" is forbidden outside [hygiene].test_patterns.')
    matched = [r for r in only_in if any(matches_pkg(spec, p) for p in r.get("packages", []))]
    if matched and not any(
      any(matches_owned(fp, f) for f in r.get("folders", [])) and not any(matches_owned(fp, ex) for ex in r.get("except", []))
      for r in matched
    ):
      fl = list(dict.fromkeys(f for r in matched for f in r.get("folders", [])))
      emit("E512", fp, ln, cl, eln, ecl, f'Package "{spec}" is restricted to [{", ".join(fl)}] and cannot be imported in "{fp}".')
    tgt_path = res or rel_fb
    for fr in forbid_imps:
      if any(matches_owned(fp, f) for f in fr.get("folders", [])) and not any(matches_owned(fp, ex) for ex in fr.get("except", [])):
        pkg_hit = any(matches_pkg(spec, p) for p in fr.get("packages", []))
        tgt_hit = bool(tgt_path) and any(matches_owned(tgt_path, t) for t in fr.get("targets", []))
        if pkg_hit or tgt_hit:
          emit("E522", fp, ln, cl, eln, ecl, f'Forbidden import "{spec}" in "{fp}" violates [boundaries].forbid_imports.')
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
    if barrel_rule_dirs and res != fp and not in_test:
      parts = posixpath.dirname(res).split("/")
      dirs = ["/".join(parts[:i]) for i in range(1, len(parts) + 1) if "/".join(parts[:i]) not in ("", ".")]
      for br, bdirs in barrel_rule_dirs:
        if not bdirs or m_scope(fp, br.get("except", [])): continue
        for d in dirs:
          if d in bdirs and not fp.startswith(d + "/") and res != f"{d}/{br['file']}":
            emit("E517", fp, ln, cl, eln, ecl, f'Import "{res}" bypasses barrel "{d}/{br["file"]}" from "{fp}".'); break
  def arg_names(a):
    return [x.arg for x in list(a.posonlyargs) + list(a.args) + list(a.kwonlyargs) + ([a.vararg] if a.vararg else []) + ([a.kwarg] if a.kwarg else [])]
  def scan_calls(node, fp, sh, al, pats, dyn_forbid):
    if isinstance(node, ast.Call):
      m, dot = _match_pat(node.func, sh, al, pats) if pats else (None, "")
      if m: emit("E513", fp, *nspan(node), f'Banned call "{m}" in "{fp}" violates [boundaries].banned_calls.')
      if dyn_forbid:
        dm, ddot = _match_pat(node.func, sh, al, DYN_IMPORT_PATS)
        if dm: emit("E522", fp, *nspan(node), f'Dynamic import "{ddot}()" in "{fp}" violates [boundaries].allow_imports.')
      if not m and dotted_callee(node.func) is None:
        scan_calls(node.func, fp, sh, al, pats, dyn_forbid)
      for a_ex in node.args: scan_calls(a_ex, fp, sh, al, pats, dyn_forbid)
      for kw in node.keywords: scan_calls(kw.value, fp, sh, al, pats, dyn_forbid)
      return
    if pats and isinstance(node, (ast.Attribute, ast.Name)) and isinstance(node.ctx, ast.Load):
      m, _ = _match_pat(node, sh, al, pats)
      if m:
        emit("E513", fp, *nspan(node), f'Banned call reference "{m}" in "{fp}" violates [boundaries].banned_calls.')
        return
      if isinstance(node, ast.Attribute):
        scan_calls(node.value, fp, sh, al, pats, dyn_forbid)
      return
    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
      if not isinstance(node, ast.Lambda):
        for x in list(node.decorator_list) + list(node.args.defaults) + [d for d in node.args.kw_defaults if d is not None]: scan_calls(x, fp, sh, al, pats, dyn_forbid)
      anms = arg_names(node.args)
      ns, na = set(sh) | set(anms), {k: v for k, v in al.items() if k not in anms}
      if isinstance(node, ast.Lambda): scan_calls(node.body, fp, ns, na, pats, dyn_forbid)
      else:
        collect_bindings(node.body, ns, na)
        for st in node.body: scan_calls(st, fp, ns, na, pats, dyn_forbid)
      return
    if isinstance(node, ast.ClassDef):
      for x in list(node.decorator_list) + list(node.bases): scan_calls(x, fp, sh, al, pats, dyn_forbid)
      ns, na = set(sh), dict(al); collect_bindings(node.body, ns, na)
      for st in node.body: scan_calls(st, fp, ns, na, pats, dyn_forbid)
      return
    if isinstance(node, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
      ns, na = set(sh), dict(al)
      for gen in node.generators:
        scan_calls(gen.iter, fp, ns, na, pats, dyn_forbid); target_names(gen.target, ns)
        for n in ns: na.pop(n, None)
        for cond in gen.ifs: scan_calls(cond, fp, ns, na, pats, dyn_forbid)
      for ch in ([node.key, node.value] if isinstance(node, ast.DictComp) else [node.elt]): scan_calls(ch, fp, ns, na, pats, dyn_forbid)
      return
    for ch in ast.iter_child_nodes(node): scan_calls(ch, fp, sh, al, pats, dyn_forbid)
  def is_type_checking_guard(test):
    if isinstance(test, ast.Name): return test.id == "TYPE_CHECKING"
    if isinstance(test, ast.Attribute): return test.attr == "TYPE_CHECKING"
    if isinstance(test, ast.BoolOp) and isinstance(test.op, ast.And): return any(is_type_checking_guard(v) for v in test.values)
    return False
  def walk_imports(node, fp, imp_area, in_test, in_tc=False):
    if isinstance(node, ast.Import):
      for al in node.names: check_imp(fp, imp_area, al.name, resolve_imp(fp, al.name, 0), node, in_tc, in_test)
      return
    if isinstance(node, ast.ImportFrom):
      spec = node.module or ("." * node.level)
      fb = fallback_rel(fp, node.module, node.level)
      for al in node.names: check_imp(fp, imp_area, spec, resolve_imp(fp, node.module, node.level, al.name), node, in_tc, in_test, fb)
      return
    if isinstance(node, ast.If):
      tc = in_tc or is_type_checking_guard(node.test)
      for st in node.body: walk_imports(st, fp, imp_area, in_test, tc)
      for st in node.orelse: walk_imports(st, fp, imp_area, in_test, in_tc)
      return
    for ch in ast.iter_child_nodes(node): walk_imports(ch, fp, imp_area, in_test, in_tc)
  owned_enums = [(a["areaName"], oe["name"], oe["members"], area_prefixes.get(a["areaName"], [])) for a in areas for oe in a.get("ownsEnums", []) if oe.get("members")]
  if not skip_import_bounds:
    for fp in sorted(files):
      if not fp.endswith(".py"): continue
      in_test = any(matches_glob(fp, tp) for tp in test_pats)
      imp_area = owner_of(fp)
      if req_owned and any(matches_owned(fp, p) for p in req_owned) and not in_test and fp not in exempt_gen and imp_area is None and not any(matches_owned(fp, p) for p in glue_pats):
        emit("E519", fp, 1, 1, 1, 1, f'File "{fp}" matches [boundaries].require_owned but is not claimed by any area (owns code / [code_areas]).')
      if test_strict and not in_test and TEST_FILE_RE.match(posixpath.basename(fp)):
        emit("E521", fp, 1, 1, 1, 1, f'Test file "{fp}" must reside inside [hygiene].test_patterns (test_location_strict).')
      tree = get_ast(fp)
      if tree is None: continue
      walk_imports(tree, fp, imp_area, in_test)
      act_banned = {
        p for r in banned_rules
        if any(matches_owned(fp, f) for f in r.get("folders", []))
        and not any(matches_owned(fp, ex) for ex in r.get("except", []))
        for p in r.get("patterns", [])
      }
      dyn_forbid = any(
        m_scope(fp, ar.get("folders", [])) and not m_scope(fp, ar.get("except", [])) and ar.get("allow_dynamic", True) is False
        for ar in allow_imps
      )
      ms, ma = set(), {}; collect_bindings(tree.body, ms, ma)
      if act_banned or dyn_forbid:
        for st in tree.body: scan_calls(st, fp, ms, ma, act_banned, dyn_forbid)
      for oa, en, mems, apats in owned_enums:
        if (imp_area == oa) or (imp_area is None and apats and any(matches_owned(fp, p) for p in apats)): continue
        if any((r.get("enum") == en and (not r.get("area") or r["area"] == oa) and m_scope(fp, r.get("folders", [])) and not m_scope(fp, r.get("except", []))) for r in enum_allow): continue
        ms_set, ml_map = set(mems), {m.lower(): m for m in mems}
        chained = set()
        for node in ast.walk(tree):
          if isinstance(node, ast.Attribute) and (node.attr in ms_set or node.attr.lower() in ml_map):
            val = node.value
            ref_enum = (isinstance(val, ast.Name) and (val.id == en or ma.get(val.id, "").split(".")[-1] == en)) or (isinstance(val, ast.Attribute) and val.attr == en)
            if ref_enum:
              emit("E505", fp, *nspan(node), f'Foreign branching on owned enum "{oa}::{en}" ({node.attr}) outside area "{oa}".', area=oa)
          elif isinstance(node, ast.Match):
            sv, av = set(), []; [extract_pat_vals(c.pattern, sv, av) for c in node.cases]
            if sv and covers_enum(en, mems, sv, av): emit("E505", fp, *nspan(node), f'Foreign branching on owned enum "{oa}::{en}" outside area "{oa}".', area=oa)
          elif isinstance(node, ast.If) and id(node) not in chained:
            sv, av, cur = set(), [], node
            while isinstance(cur, ast.If):
              chained.add(id(cur)); extract_cmp_vals(cur.test, sv, av)
              cur = cur.orelse[0] if len(cur.orelse) == 1 and isinstance(cur.orelse[0], ast.If) else None
            if sv and covers_enum(en, mems, sv, av): emit("E505", fp, *nspan(node), f'Foreign branching on owned enum "{oa}::{en}" outside area "{oa}".', area=oa)
  check_binds(areas, resolve_cands, resolve_imp, get_ast, emit)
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
