/**
 * Single-shot Python 3.12+ AST extractor feeding Core `runTargetHygienePipeline`:
 * reuses `PY_AST_SURFACE_SCRIPT`'s canonical skeleton normalizer without duplicating it,
 * adding compound sub-block extraction and ordered upstream call-sequence profiles.
 */

import type { CloneCandidateSkeleton } from '../../core/clone-groups.ts';
import type { PipelineFunctionProfile, SubBlockCloneSkeleton } from '../../core/clone-pipeline.ts';
import type { TargetHygieneExtractResult, TargetHygieneFileView } from '../../core/hygiene-pipeline.ts';
import { runPythonJson } from './py-exec.ts';
import { PY_AST_SURFACE_SCRIPT } from './py-ast-surface.ts';

interface RawPySkel {
  readonly file: string;
  readonly name: string;
  readonly line: number;
  readonly endLine: number;
  readonly nodeCount: number;
  readonly exactKey: string;
  readonly shingles: Readonly<Record<string, number>>;
}

interface RawPySubBlock extends RawPySkel {
  readonly parentName: string;
}

interface RawPyExtractOutput {
  readonly skeletons: readonly RawPySkel[];
  readonly subBlocks: readonly RawPySubBlock[];
  readonly pipelineProfiles: readonly PipelineFunctionProfile[];
}

const PY_PIPELINE_EXTRACT_ADDON = `
_COMPOUND_BLOCKS = (ast.If, ast.For, ast.AsyncFor, ast.While, ast.With, ast.AsyncWith, ast.Match)
_SIBLING_GROUPS = {"targets", "packages", "apps", "crates", "services", "plugins", "modules"}

def _count_ast_nodes(node):
  return sum(1 for _ in ast.walk(node))

def _sibling_group_info(fp):
  parts = [p for p in norm_path(fp).split("/") if p]
  for i in range(len(parts) - 2):
    if parts[i] in _SIBLING_GROUPS:
      return "/".join(parts[:i + 1]), (i + 3 == len(parts))
  return None, False

def _is_same_dir_or_file(fp, mod_path, level):
  if level > 0:
    return level == 1 and (not mod_path or "." not in mod_path)
  if not mod_path:
    return False
  cur_dir = posixpath.dirname(norm_path(fp))
  mod_dir = mod_path.replace(".", "/")
  return mod_dir == cur_dir or mod_dir == norm_path(fp)[:-3]

def _collect_upstream_imports(fp, tree):
  from_map, mod_map = {}, {}
  for n in tree.body:
    if isinstance(n, ast.ImportFrom):
      if _is_same_dir_or_file(fp, n.module or "", n.level):
        continue
      mod_key = _resolve_imp_mod_key(fp, n.module or "", n.level)
      if not mod_key:
        continue
      for al in n.names:
        if al.name == "*":
          continue
        from_map[al.asname or al.name] = f"{mod_key}::{al.name}"
    elif isinstance(n, ast.Import):
      for al in n.names:
        if _is_same_dir_or_file(fp, al.name, 0):
          continue
        local = al.asname or al.name.split(".")[0]
        mod_map[local] = al.name if al.asname else local
  return from_map, mod_map

def _resolve_imp_mod_key(fp, mod, lvl):
  if lvl > 0:
    parts = [p for p in posixpath.dirname(norm_path(fp)).split("/") if p and p != "."]
    up = lvl - 1
    if up > len(parts):
      return ""
    base = parts[:len(parts) - up] + ([x for x in mod.split(".") if x] if mod else [])
    return "/".join(base)
  return mod.replace(".", "/") if mod else ""

def _extract_ordered_upstream_calls(fn_node, from_map, mod_map):
  calls = []
  def walk_ordered(node):
    if node is not fn_node and isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
      return
    if isinstance(node, ast.Call):
      fn = node.func
      if isinstance(fn, ast.Name) and fn.id in from_map:
        calls.append(from_map[fn.id])
      elif isinstance(fn, ast.Attribute):
        pts = _dotted_expr(fn)
        if pts and len(pts) >= 2:
          if pts[0] in mod_map:
            mod_key = "/".join([mod_map[pts[0]].replace(".", "/"), *pts[1:-1]])
            calls.append(f"{mod_key}::{pts[-1]}")
          elif pts[0] in from_map:
            calls.append(f"{from_map[pts[0]]}.{'.'.join(pts[1:])}")
    for ch in ast.iter_child_nodes(node):
      walk_ordered(ch)
  for st in fn_node.body:
    walk_ordered(st)
  return calls

def _subblock_skeleton(fp, parent_name, blk):
  cnt = _count_ast_nodes(blk)
  if cnt < 60:
    return None
  wrapper = ast.FunctionDef(
    name="_sub",
    args=ast.arguments(posonlyargs=[], args=[], vararg=None, kwonlyargs=[], kw_defaults=[], kwarg=None, defaults=[]),
    body=[blk],
    decorator_list=[],
  )
  key, _ = canonical_skeleton(wrapper)
  toks = []
  for ch in ast.walk(blk):
    toks.append(type(ch).__name__)
  sh = {}
  for i in range(max(0, len(toks) - 3)):
    g = ">".join(toks[i:i + 4])
    sh[g] = sh.get(g, 0) + 1
  ln = getattr(blk, "lineno", 1)
  return {
    "file": fp,
    "name": f"{parent_name}@{type(blk).__name__.lower()}:{ln}",
    "parentName": parent_name,
    "line": ln,
    "endLine": getattr(blk, "end_lineno", ln) or ln,
    "nodeCount": cnt,
    "exactKey": key,
    "shingles": sh,
  }

def run_extract_pipeline(pl):
  min_nodes = int(pl.get("minCloneNodes") or 50)
  skeletons, sub_blocks, profiles = [], [], []
  for f in pl.get("files", []):
    fp, txt = norm_path(f["path"]), f["content"]
    if not fp.endswith(".py"):
      continue
    try:
      tree = ast.parse(txt, filename=fp)
    except SyntaxError:
      continue
    from_map, mod_map = _collect_upstream_imports(fp, tree)
    sib_key, is_sib_root = _sibling_group_info(fp)
    top_fns = {st for st in tree.body if isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef))}
    for s in extract_skeletons(fp, txt, min_nodes):
      skeletons.append({
        "file": s["file"],
        "name": s["name"],
        "line": s["line"],
        "endLine": s["endLine"],
        "nodeCount": s["nodeCount"],
        "exactKey": s["key"],
        "shingles": s["shingles"],
      })
    for fn in ast.walk(tree):
      if not isinstance(fn, (ast.FunctionDef, ast.AsyncFunctionDef)):
        continue
      ln = getattr(fn, "lineno", 1)
      eln = getattr(fn, "end_lineno", ln) or ln
      cnt = _count_ast_nodes(fn)
      up_calls = _extract_ordered_upstream_calls(fn, from_map, mod_map) if (from_map or mod_map) else []
      profiles.append({
        "file": fp,
        "name": fn.name,
        "line": ln,
        "endLine": eln,
        "nodeCount": cnt,
        "isExportedHook": is_sib_root and (fn in top_fns) and not fn.name.startswith("_"),
        "siblingGroupKey": sib_key,
        "upstreamCalls": up_calls,
      })
      if cnt >= 250:
        def walk_blocks(node):
          if isinstance(node, _COMPOUND_BLOCKS):
            sb = _subblock_skeleton(fp, fn.name, node)
            if sb is not None:
              sub_blocks.append(sb)
          for ch in ast.iter_child_nodes(node):
            if isinstance(ch, (ast.FunctionDef, ast.AsyncFunctionDef)):
              continue
            walk_blocks(ch)
        for st in fn.body:
          walk_blocks(st)
  return {"skeletons": skeletons, "subBlocks": sub_blocks, "pipelineProfiles": profiles}

def _pipeline_main():
  pl = json.load(sys.stdin)
  print(json.dumps(run_extract_pipeline(pl)))

_pipeline_main()
`;

const PY_PIPELINE_SCRIPT = `${PY_AST_SURFACE_SCRIPT.replace(/\nmain\(\)\s*$/, '\n')}${PY_PIPELINE_EXTRACT_ADDON}`;

function toShingleMap(raw: Readonly<Record<string, number>>): ReadonlyMap<string, number> {
  return new Map<string, number>(Object.entries(raw));
}

/** Runs single-shot Python AST extraction returning Core pipeline hygiene inputs. */
export function extractPythonPipelineHygiene(
  workspaceRoot: string,
  files: readonly TargetHygieneFileView[],
  floorMinNodes: number,
  configuredPython?: string,
): TargetHygieneExtractResult<CloneCandidateSkeleton> {
  if (files.length === 0) {
    return { skeletons: [], subBlocks: [], pipelineProfiles: [] };
  }
  const res = runPythonJson<{ readonly files: readonly { readonly path: string; readonly content: string }[]; readonly minCloneNodes: number }, RawPyExtractOutput>(
    workspaceRoot,
    PY_PIPELINE_SCRIPT,
    {
      files: files.map(f => ({ path: f.normPath, content: f.content })),
      minCloneNodes: floorMinNodes,
    },
    120_000,
    configuredPython,
  );
  if (!res.ok) throw new Error(`Python AST pipeline extraction failed: ${res.error}`);
  return {
    skeletons: res.data.skeletons.map(s => ({
      file: s.file,
      name: s.name,
      line: s.line,
      endLine: s.endLine,
      nodeCount: s.nodeCount,
      exactKey: s.exactKey,
      shingles: toShingleMap(s.shingles),
    })),
    subBlocks: res.data.subBlocks.map(
      (s): SubBlockCloneSkeleton => ({
        file: s.file,
        name: s.name,
        parentName: s.parentName,
        line: s.line,
        endLine: s.endLine,
        nodeCount: s.nodeCount,
        exactKey: s.exactKey,
        shingles: toShingleMap(s.shingles),
      }),
    ),
    pipelineProfiles: res.data.pipelineProfiles,
  };
}
