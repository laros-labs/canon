import { PY_AST_CODE_HYGIENE_CHECKS_SRC } from './py-ast-code-hygiene-checks.ts';

/**
 * Self-contained single-shot Python 3.12+ AST batch extractor for Semantic Code
 * Hygiene Pillars 1 (`W534`), 2 (`W535`), 3 (`W536`), and 6 (`W537`).
 *
 * Returns JSON straight into `src/targets/python/py-code-hygiene.ts`, which feeds
 * the pure Core classifiers from `src/core/code-hygiene/*`.
 */
const PY_AST_CODE_HYGIENE_CORE_SRC: string = String.raw`import ast, io, json, posixpath, re, sys, tokenize

def norm_path(p): return re.sub(r"/+", "/", re.sub(r"^(?:\./)+", "", p.replace("\\", "/")))

GEN_MOD_RE = re.compile(r"(?:_canon|_rules_canon|_pydantic_canon|_store_canon|_adapter_canon|_contract|_oracle_gen|_oracle_canon)$")
ORACLE_MOD_RE = re.compile(r"(?:_oracle_gen|_oracle_canon|\.oracle\.canon)$")
IMPURE_STMTS = (ast.For, ast.AsyncFor, ast.While, ast.With, ast.AsyncWith, ast.Try, ast.Raise, ast.Global, ast.Nonlocal, ast.Delete, ast.Assert)
TRIVIAL_ASSERT_FNS = {"assertIsNotNone", "assertTrue", "assertIsInstance"}
MOCK_ATTRS = {"patch", "setattr", "MagicMock", "Mock"}

def is_gen_mod(mod):
  if not mod: return False
  return bool(GEN_MOD_RE.search(mod.rsplit(".", 1)[-1]))

def is_oracle_mod(mod):
  if not mod: return False
  return bool(ORACLE_MOD_RE.search(mod.rsplit(".", 1)[-1]) or ORACLE_MOD_RE.search(mod))

def _ann_names(expr):
  if expr is None: return []
  out = []
  for sub in ast.walk(expr):
    if isinstance(sub, ast.Name): out.append(sub.id)
    elif isinstance(sub, ast.Attribute): out.append(sub.attr)
    elif isinstance(sub, ast.Constant) and isinstance(sub.value, str):
      out.extend(re.findall(r"[A-Za-z_][A-Za-z0-9_]*", sub.value))
  return out

def _dotted_name(expr):
  parts = []
  cur = expr
  while isinstance(cur, ast.Attribute):
    parts.append(cur.attr)
    cur = cur.value
  if isinstance(cur, ast.Name):
    parts.append(cur.id)
    return ".".join(reversed(parts))
  return None

def _is_bool(n, v): return isinstance(n, ast.Constant) and type(n.value) is bool and n.value is v

# ---- Pillar 1: Lift pure Python def bodies to CodeExprAst JSON ----
def _lift_expr(n, env):
  if n is None: return None
  if isinstance(n, ast.Constant):
    if n.value is None: return {"kind": "null"}
    if type(n.value) is bool: return {"kind": "bool", "value": n.value}
    if type(n.value) is int: return {"kind": "int", "value": str(n.value)}
    if isinstance(n.value, str): return {"kind": "str", "value": n.value}
    return None
  if isinstance(n, ast.Name):
    if n.id in env: return env[n.id]
    return {"kind": "var", "name": n.id}
  if isinstance(n, ast.Attribute):
    t = _lift_expr(n.value, env)
    return {"kind": "field", "target": t, "name": n.attr} if t is not None else None
  if isinstance(n, ast.Subscript):
    t = _lift_expr(n.value, env)
    idx = _lift_expr(n.slice, env)
    return {"kind": "index", "target": t, "index": idx} if (t is not None and idx is not None) else None
  if isinstance(n, ast.UnaryOp):
    op_m = {ast.Not: "not", ast.USub: "-"}
    op = op_m.get(type(n.op))
    val = _lift_expr(n.operand, env)
    return {"kind": "unary", "op": op, "operand": val} if (op and val is not None) else None
  if isinstance(n, ast.BinOp):
    if isinstance(n.op, ast.Add) and any(isinstance(x, ast.JoinedStr) or (isinstance(x, ast.Constant) and isinstance(x.value, (str, bytes))) for x in (n.left, n.right)):
      return None
    op_m = {ast.Add: "+", ast.Sub: "-", ast.Mult: "*"}
    op = op_m.get(type(n.op))
    l, r = _lift_expr(n.left, env), _lift_expr(n.right, env)
    if op == "+" and any(x is not None and x.get("kind") == "str" for x in (l, r)): return None
    return {"kind": "binary", "op": op, "left": l, "right": r} if (op and l is not None and r is not None) else None
  if isinstance(n, ast.BoolOp):
    op = "and" if isinstance(n.op, ast.And) else ("or" if isinstance(n.op, ast.Or) else None)
    if op is None or not n.values: return None
    acc = _lift_expr(n.values[0], env)
    if acc is None: return None
    for v in n.values[1:]:
      rv = _lift_expr(v, env)
      if rv is None: return None
      acc = {"kind": "binary", "op": op, "left": acc, "right": rv}
    return acc
  if isinstance(n, ast.IfExp):
    c, th, el = _lift_expr(n.test, env), _lift_expr(n.body, env), _lift_expr(n.orelse, env)
    return {"kind": "if_expr", "cond": c, "thenExpr": th, "elseExpr": el} if (c and th and el) else None
  if isinstance(n, ast.Compare):
    parts = []
    left_n = n.left
    for op, right_n in zip(n.ops, n.comparators):
      l = _lift_expr(left_n, env)
      if l is None: return None
      if isinstance(op, (ast.In, ast.NotIn)):
        if isinstance(right_n, (ast.Tuple, ast.List, ast.Set)):
          items = [_lift_expr(e, env) for e in right_n.elts]
          if all(it is not None for it in items):
            parts.append({"kind": "in_list", "negated": isinstance(op, ast.NotIn), "target": l, "items": items})
          else:
            return None
        else:
          return None
      else:
        r = _lift_expr(right_n, env)
        if r is None: return None
        cmp_m = {ast.Eq: "==", ast.Is: "==", ast.NotEq: "!=", ast.IsNot: "!=", ast.Lt: "<", ast.LtE: "<=", ast.Gt: ">", ast.GtE: ">="}
        cop = cmp_m.get(type(op))
        if cop is None: return None
        if isinstance(op, ast.Gt) and r == {"kind": "int", "value": "0"} and isinstance(left_n, ast.Call) and isinstance(left_n.func, ast.Name) and left_n.func.id == "len" and len(left_n.args) == 1:
          q = _lift_comp_quant(left_n.args[0], env)
          if q is not None:
            parts.append(q); left_n = right_n; continue
        parts.append({"kind": "binary", "op": cop, "left": l, "right": r})
      left_n = right_n
    if not parts: return None
    acc = parts[0]
    for p in parts[1:]:
      acc = {"kind": "binary", "op": "and", "left": acc, "right": p}
    return acc
  if isinstance(n, ast.Call):
    if isinstance(n.func, ast.Name) and n.func.id in ("any", "all") and len(n.args) == 1:
      a0 = n.args[0]
      if isinstance(a0, (ast.GeneratorExp, ast.ListComp)) and len(a0.generators) == 1:
        g = a0.generators[0]
        if isinstance(g.target, ast.Name):
          lst = _lift_expr(g.iter, env)
          inner_env = dict(env)
          inner_env[g.target.id] = {"kind": "var", "name": g.target.id}
          pred = _lift_expr(a0.elt, inner_env)
          if lst is not None and pred is not None:
            for iff in g.ifs:
              ip = _lift_expr(iff, inner_env)
              if ip is None: return None
              pred = {"kind": "binary", "op": "and", "left": ip, "right": pred}
            return {"kind": "list_quant", "op": n.func.id, "list": lst, "item": g.target.id, "predicate": pred}
    fn_nm = _dotted_name(n.func)
    if fn_nm and not n.keywords:
      args = [_lift_expr(a, env) for a in n.args]
      if all(a is not None for a in args):
        return {"kind": "call", "name": fn_nm, "args": args}
  return None

def _lift_comp_quant(arg, env):
  if isinstance(arg, ast.Call) and isinstance(arg.func, ast.Name) and arg.func.id == "list" and len(arg.args) == 1:
    arg = arg.args[0]
  if isinstance(arg, (ast.ListComp, ast.GeneratorExp)) and len(arg.generators) == 1 and len(arg.generators[0].ifs) >= 1:
    g = arg.generators[0]
    if isinstance(g.target, ast.Name):
      lst = _lift_expr(g.iter, env)
      inner_env = dict(env)
      inner_env[g.target.id] = {"kind": "var", "name": g.target.id}
      pred = _lift_expr(g.ifs[0], inner_env)
      if lst is not None and pred is not None:
        for iff in g.ifs[1:]:
          ip = _lift_expr(iff, inner_env)
          if ip is None: return None
          pred = {"kind": "binary", "op": "and", "left": pred, "right": ip}
        return {"kind": "list_quant", "op": "any", "list": lst, "item": g.target.id, "predicate": pred}
  return None

def _lift_match_pattern_vals(pat, env):
  mv = getattr(ast, "MatchValue", None)
  mo = getattr(ast, "MatchOr", None)
  ms = getattr(ast, "MatchSingleton", None)
  if mv is not None and isinstance(pat, mv):
    v = _lift_expr(pat.value, env)
    return [v] if v is not None else None
  if ms is not None and isinstance(pat, ms):
    if pat.value is None: return [{"kind": "null"}]
    if type(pat.value) is bool: return [{"kind": "bool", "value": pat.value}]
  if mo is not None and isinstance(pat, mo):
    out = []
    for p in pat.patterns:
      vs = _lift_match_pattern_vals(p, env)
      if vs is None: return None
      out.extend(vs)
    return out
  return None

def _lift_stmts(stmts, env):
  if not stmts: return None
  local_env = dict(env)
  match_cls = getattr(ast, "Match", None)
  match_as = getattr(ast, "MatchAs", None)
  for i, st in enumerate(stmts):
    if isinstance(st, ast.Expr) and isinstance(st.value, ast.Constant) and isinstance(st.value.value, str):
      continue
    if isinstance(st, ast.Assign) and len(st.targets) == 1 and isinstance(st.targets[0], ast.Name):
      val = _lift_expr(st.value, local_env)
      if val is None: return None
      local_env[st.targets[0].id] = val
      continue
    if isinstance(st, ast.AnnAssign) and isinstance(st.target, ast.Name) and st.value is not None:
      val = _lift_expr(st.value, local_env)
      if val is None: return None
      local_env[st.target.id] = val
      continue
    if isinstance(st, ast.Return) and st.value is not None:
      return _lift_expr(st.value, local_env)
    if isinstance(st, ast.If):
      c = _lift_expr(st.test, local_env)
      th = _lift_stmts(st.body, local_env)
      if c is None or th is None: return None
      if st.orelse:
        el = _lift_stmts(st.orelse, local_env)
      else:
        el = _lift_stmts(stmts[i + 1:], local_env)
      if el is None: return None
      return {"kind": "if_expr", "cond": c, "thenExpr": th, "elseExpr": el}
    if match_cls is not None and isinstance(st, match_cls):
      scrut = _lift_expr(st.subject, local_env)
      if scrut is None: return None
      cases, default_expr = [], None
      for mc in st.cases:
        if mc.guard is not None: return None
        body_e = _lift_stmts(mc.body, local_env)
        if body_e is None: return None
        if match_as is not None and isinstance(mc.pattern, match_as) and mc.pattern.pattern is None:
          default_expr = body_e
        else:
          vals = _lift_match_pattern_vals(mc.pattern, local_env)
          if vals is None: return None
          cases.append({"values": vals, "body": body_e})
      if not cases: return default_expr
      res = {"kind": "switch_expr", "scrutinee": scrut, "cases": cases}
      if default_expr is not None: res["defaultExpr"] = default_expr
      return res
    if isinstance(st, IMPURE_STMTS):
      return None
    return None
  return None

def extract_pure_fns(fp, tree):
  out = []
  def visit_fn(fn_node, qual):
    if isinstance(fn_node, ast.AsyncFunctionDef): return
    if any(isinstance(b, (ast.Yield, ast.YieldFrom, ast.Await)) for b in ast.walk(fn_node)): return
    params = [a.arg for a in list(fn_node.args.posonlyargs) + list(fn_node.args.args) + list(fn_node.args.kwonlyargs)]
    if params and params[0] in ("self", "cls"): params = params[1:]
    body = _lift_stmts(fn_node.body, {})
    if body is None: return
    doms = set()
    for a in list(fn_node.args.posonlyargs) + list(fn_node.args.args) + list(fn_node.args.kwonlyargs):
      doms.update(_ann_names(a.annotation))
    doms.update(_ann_names(fn_node.returns))
    ln = fn_node.lineno
    out.append({"file": fp, "name": qual, "line": ln, "endLine": getattr(fn_node, "end_lineno", ln) or ln, "paramNames": params, "body": body, "referencedDomainTypes": sorted(doms)})
  for st in tree.body:
    if isinstance(st, ast.FunctionDef): visit_fn(st, st.name)
    elif isinstance(st, ast.ClassDef):
      for b in st.body:
        if isinstance(b, ast.FunctionDef): visit_fn(b, f"{st.name}.{b.name}")
  return out
`;

const PY_AST_CODE_HYGIENE_MAIN_SRC: string = String.raw`
def main():
  pl = json.load(sys.stdin)
  doms = set(pl.get("domainTypes", []))
  run_p = pl.get("run", {})
  out = {"files": [], "fns": [], "records": [], "tests": []}
  for f in pl.get("files", []):
    fp, txt = norm_path(f["path"]), f["content"]
    is_test = bool(f.get("isTest"))
    try: tree = ast.parse(txt, filename=fp)
    except SyntaxError: continue
    entry = {"path": fp, "isTest": is_test, "exports": [], "imports": [], "dunderAll": [], "honesty": None}
    if run_p.get("policy") and not is_test:
      out["fns"].extend(extract_pure_fns(fp, tree))
    if run_p.get("honesty"):
      entry["honesty"] = extract_honesty(fp, txt, tree, doms)
    if run_p.get("islands"):
      exps, recs, imps, dall = extract_exports_and_records(fp, tree)
      entry["exports"] = exps
      entry["imports"] = imps
      entry["dunderAll"] = dall
      if not is_test: out["records"].extend(recs)
    if run_p.get("tests") and is_test:
      out["tests"].extend(extract_tests(fp, tree))
    out["files"].append(entry)
  print(json.dumps(out))

main()
`;

export const PY_AST_CODE_HYGIENE_SCRIPT: string = `${PY_AST_CODE_HYGIENE_CORE_SRC}\n${PY_AST_CODE_HYGIENE_CHECKS_SRC}\n${PY_AST_CODE_HYGIENE_MAIN_SRC}`;
