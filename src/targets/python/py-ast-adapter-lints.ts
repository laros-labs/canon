/**
 * Python stdlib `ast` extractor script for thin-adapter honesty lints:
 * - `W421`: adapter helper functions (local + relative-imported sibling `.py` modules)
 *   with `bool`, `Literal[...]`, `Enum`, or Canon spec enum params and call-site literals.
 * - `W422`: adapter hook methods (`step` split per `if`/`elif`/`match` action branch,
 *   plus `hydrate`, `init`, `query`, `project`, and `actions` functions).
 */

export const PY_AST_ADAPTER_LINTS_SCRIPT = `
import ast, json, os, posixpath

def _join_rel_py(from_path, module, level):
    parts = from_path.replace("\\\\", "/").split("/")[:-1]
    up = max(0, int(level or 0) - 1)
    if up > 0:
        parts = parts[:-up] if up <= len(parts) else []
    if module:
        parts.extend(module.split("."))
    base = "/".join([p for p in parts if p])
    return [f"{base}.py", f"{base}/__init__.py"] if base else []

def _is_bool_or_union_ann(ann, default_node, enum_names, local_aliases, ws_aliases, seen=None):
    if seen is None:
        seen = set()
    if ann is None:
        return "boolean" if isinstance(default_node, ast.Constant) and isinstance(default_node.value, bool) else None
    if isinstance(ann, ast.Constant) and ann.value is None:
        return None
    if isinstance(ann, ast.Name):
        if ann.id == "bool":
            return "boolean"
        if ann.id in enum_names:
            return "union"
        if ann.id not in seen:
            alias = local_aliases.get(ann.id) or ws_aliases.get(ann.id)
            if alias is not None:
                seen.add(ann.id)
                return _is_bool_or_union_ann(alias, None, enum_names, local_aliases, ws_aliases, seen)
    if isinstance(ann, ast.Subscript):
        base = ann.value.id if isinstance(ann.value, ast.Name) else (ann.value.attr if isinstance(ann.value, ast.Attribute) else "")
        if base == "Literal":
            return "union"
        if base == "Optional":
            return _is_bool_or_union_ann(ann.slice, None, enum_names, local_aliases, ws_aliases, seen)
    if isinstance(ann, ast.BinOp) and isinstance(ann.op, ast.BitOr):
        l_is_none = isinstance(ann.left, ast.Constant) and ann.left.value is None
        r_is_none = isinstance(ann.right, ast.Constant) and ann.right.value is None
        if l_is_none:
            return _is_bool_or_union_ann(ann.right, None, enum_names, local_aliases, ws_aliases, seen)
        if r_is_none:
            return _is_bool_or_union_ann(ann.left, None, enum_names, local_aliases, ws_aliases, seen)
        l = _is_bool_or_union_ann(ann.left, None, enum_names, local_aliases, ws_aliases, seen)
        r = _is_bool_or_union_ann(ann.right, None, enum_names, local_aliases, ws_aliases, seen)
        return l if (l is not None and r is not None and l == r) else None
    return None

def _canonical_lit(node, enum_names):
    if isinstance(node, ast.Constant):
        if isinstance(node.value, bool):
            return "true" if node.value else "false"
        if node.value is None:
            return "null"
        if isinstance(node.value, str):
            return json.dumps(node.value)
        if isinstance(node.value, (int, float)):
            return str(node.value)
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.USub) and isinstance(node.operand, ast.Constant) and isinstance(node.operand.value, (int, float)):
        return f"-{node.operand.value}"
    if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name) and node.value.id in enum_names:
        return f"{node.value.id}.{node.attr}"
    return None

def _measure_nodes(nodes):
    complexity = 1
    max_depth = 0
    def visit(n, depth, is_elif=False):
        nonlocal complexity, max_depth
        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
            return
        nd = depth
        if isinstance(n, ast.If):
            complexity += 1
            nd = depth if is_elif else depth + 1
            if nd > max_depth: max_depth = nd
            visit(n.test, nd, False)
            for s in n.body:
                visit(s, nd, False)
            if len(n.orelse) == 1 and isinstance(n.orelse[0], ast.If):
                visit(n.orelse[0], nd, True)
            else:
                for s in n.orelse:
                    visit(s, nd, False)
            return
        if isinstance(n, (ast.IfExp, ast.For, ast.AsyncFor, ast.While, ast.ExceptHandler)):
            complexity += 1
            nd = depth + 1
            if nd > max_depth: max_depth = nd
        elif isinstance(n, ast.BoolOp):
            complexity += max(1, len(n.values) - 1)
        elif hasattr(ast, "Match") and isinstance(n, ast.Match):
            nd = depth + 1
            if nd > max_depth: max_depth = nd
            for case in n.cases:
                complexity += 1
                for s in case.body:
                    visit(s, nd, False)
            return
        for c in ast.iter_child_nodes(n):
            visit(c, nd, False)
    for n in nodes:
        visit(n, 0, False)
    return complexity, max_depth

def _action_test_name(test):
    if isinstance(test, ast.Compare) and len(test.ops) == 1 and isinstance(test.ops[0], ast.Eq) and len(test.comparators) == 1:
        comp = test.comparators[0]
        if isinstance(comp, ast.Constant) and isinstance(comp.value, str):
            left = test.left
            if (isinstance(left, ast.Attribute) and left.attr == "action") or (isinstance(left, ast.Call) and isinstance(left.func, ast.Attribute) and left.func.attr == "get"):
                return comp.value
    return None

def _extract_fn_params(fn, enum_names, local_aliases, ws_aliases):
    args = fn.args.args
    defaults = [None] * (len(args) - len(fn.args.defaults)) + list(fn.args.defaults)
    tracked = []
    for idx, (a, df) in enumerate(zip(args, defaults)):
        if a.arg in ("self", "cls"):
            continue
        kind = _is_bool_or_union_ann(a.annotation, df, enum_names, local_aliases, ws_aliases)
        if kind is not None:
            tracked.append({"index": idx, "name": a.arg, "kind": kind})
    return tracked

def _run():
    payload = json.loads(input_json)
    files = payload["files"]
    adapter_paths = set(payload["adapterPaths"])
    enum_names = set(payload.get("specEnumNames") or [])
    by_norm = {}
    trees = {}
    ws_aliases = {}
    for f in files:
        p = f["path"].replace("\\\\", "/")
        by_norm[p] = f["content"]
        try:
            t = ast.parse(f["content"], filename=p)
        except SyntaxError:
            continue
        trees[p] = t
        for node in t.body:
            if isinstance(node, ast.ClassDef):
                for b in node.bases:
                    bn = b.id if isinstance(b, ast.Name) else (b.attr if isinstance(b, ast.Attribute) else "")
                    if bn in ("Enum", "IntEnum", "StrEnum"):
                        enum_names.add(node.name)
            elif isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
                ws_aliases[node.targets[0].id] = node.value
            elif isinstance(node, ast.TypeAlias) and isinstance(node.name, ast.Name):
                ws_aliases[node.name.id] = node.value

    helpers_out = []
    hooks_out = []
    for p, t in trees.items():
        if p not in adapter_paths and not p.endswith("_adapter.py"):
            continue
        local_aliases = {}
        for node in t.body:
            if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
                local_aliases[node.targets[0].id] = node.value
            elif isinstance(node, ast.TypeAlias) and isinstance(node.name, ast.Name):
                local_aliases[node.name.id] = node.value

        h_recs = []
        by_bare = {}
        by_ns = {}
        for node in t.body:
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                params = _extract_fn_params(node, enum_names, local_aliases, ws_aliases)
                if params:
                    rec = {"name": node.name, "file": p, "line": node.lineno, "isImported": False, "params": params, "calls": []}
                    h_recs.append(rec)
                    by_bare[node.name] = rec
            elif isinstance(node, ast.ImportFrom) and node.level > 0:
                cands = _join_rel_py(p, node.module, node.level)
                hit = next((c for c in cands if c in trees), None)
                if hit is None:
                    continue
                target_t = trees[hit]
                t_fns = {n.name: n for n in target_t.body if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))}
                for alias in node.names:
                    tf = t_fns.get(alias.name)
                    if tf is None:
                        continue
                    params = _extract_fn_params(tf, enum_names, {}, ws_aliases)
                    if params:
                        local_name = alias.asname or alias.name
                        rec = {"name": alias.name, "file": p, "line": node.lineno, "isImported": True, "params": params, "calls": []}
                        h_recs.append(rec)
                        by_bare[local_name] = rec
            elif isinstance(node, ast.Import):
                for alias in node.names:
                    mod_path = alias.name.replace(".", "/")
                    hit = next((c for c in (f"{mod_path}.py", f"{mod_path}/__init__.py") if c in trees), None)
                    if hit is None:
                        continue
                    target_t = trees[hit]
                    ns_name = alias.asname or alias.name.split(".")[-1]
                    for tn in target_t.body:
                        if isinstance(tn, (ast.FunctionDef, ast.AsyncFunctionDef)):
                            params = _extract_fn_params(tn, enum_names, {}, ws_aliases)
                            if params:
                                rec = {"name": f"{ns_name}.{tn.name}", "file": p, "line": node.lineno, "isImported": True, "params": params, "calls": []}
                                h_recs.append(rec)
                                by_ns[f"{ns_name}.{tn.name}"] = rec
            elif isinstance(node, ast.ImportFrom) and node.module:
                mod_path = node.module.replace(".", "/")
                hit = next((c for c in (f"{mod_path}.py", f"{mod_path}/__init__.py") if c in trees), None)
                if hit is not None:
                    target_t = trees[hit]
                    t_fns = {n.name: n for n in target_t.body if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))}
                    for alias in node.names:
                        tf = t_fns.get(alias.name)
                        if tf is None: continue
                        params = _extract_fn_params(tf, enum_names, {}, ws_aliases)
                        if params:
                            local_name = alias.asname or alias.name
                            rec = {"name": alias.name, "file": p, "line": node.lineno, "isImported": True, "params": params, "calls": []}
                            h_recs.append(rec)
                            by_bare[local_name] = rec

        for node in ast.walk(t):
            if isinstance(node, ast.Call):
                rec = None
                if isinstance(node.func, ast.Name):
                    rec = by_bare.get(node.func.id)
                elif isinstance(node.func, ast.Attribute) and isinstance(node.func.value, ast.Name):
                    rec = by_ns.get(f"{node.func.value.id}.{node.func.attr}")
                if rec is not None:
                    arg_lits = {}
                    kw_map = {kw.arg: kw.value for kw in node.keywords if kw.arg is not None}
                    for prm in rec["params"]:
                        idx = prm["index"]
                        pname = prm["name"]
                        if pname in kw_map:
                            arg_lits[str(idx)] = _canonical_lit(kw_map[pname], enum_names)
                        elif idx < len(node.args):
                            arg_lits[str(idx)] = _canonical_lit(node.args[idx], enum_names)
                        else:
                            arg_lits[str(idx)] = None
                    rec["calls"].append({"helperName": rec["name"], "line": node.lineno, "argLiterals": arg_lits})

        for r in h_recs:
            line = r["calls"][0]["line"] if r["isImported"] and r["calls"] else r["line"]
            helpers_out.append({"name": r["name"], "file": r["file"], "line": line, "params": r["params"], "calls": r["calls"]})

        # Hook complexity (W422): inspect adapter class/module step, hydrate, init, query, project
        hook_nodes = []
        for node in t.body:
            if isinstance(node, ast.ClassDef):
                for item in node.body:
                    if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
                        hook_nodes.append(item)
            elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                hook_nodes.append(node)
        for hn in hook_nodes:
            if hn.name == "step":
                split_found = False
                for stmt in hn.body:
                    if isinstance(stmt, ast.If):
                        cur = stmt
                        branches = []
                        while isinstance(cur, ast.If):
                            aname = _action_test_name(cur.test)
                            if aname is not None:
                                branches.append((aname, cur.lineno, cur.body))
                            if len(cur.orelse) == 1 and isinstance(cur.orelse[0], ast.If):
                                cur = cur.orelse[0]
                            else:
                                break
                        if branches:
                            split_found = True
                            for aname, bline, bbody in branches:
                                cc, bd = _measure_nodes(bbody)
                                hooks_out.append({"actionName": f"step:{aname}", "file": p, "line": bline, "cyclomaticComplexity": cc, "branchDepth": bd})
                    elif hasattr(ast, "Match") and isinstance(stmt, ast.Match):
                        split_found = True
                        for case in stmt.cases:
                            pat_label = ast.unparse(case.pattern) if hasattr(ast, "unparse") else "case"
                            cc, bd = _measure_nodes(case.body)
                            hooks_out.append({"actionName": f"step:{pat_label}", "file": p, "line": case.pattern.lineno, "cyclomaticComplexity": cc, "branchDepth": bd})
                if not split_found:
                    cc, bd = _measure_nodes(hn.body)
                    hooks_out.append({"actionName": "step", "file": p, "line": hn.lineno, "cyclomaticComplexity": cc, "branchDepth": bd})
            elif hn.name in ("init", "hydrate", "query", "project"):
                cc, bd = _measure_nodes(hn.body)
                hooks_out.append({"actionName": hn.name, "file": p, "line": hn.lineno, "cyclomaticComplexity": cc, "branchDepth": bd})

    print(json.dumps({"helpers": helpers_out, "hooks": hooks_out}))

_run()
`;
