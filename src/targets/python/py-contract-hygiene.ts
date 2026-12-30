/**
 * Pillar 5 Python contract hygiene:
 * - `W518` / `E518` (`[codegen.python] unused_pub`): unreferenced generated `pub` types, companion constants, and rules.
 * - `W525` (`generated_type_clones`): handwritten `Enum`/`IntEnum`/`StrEnum`, `Literal[...]`, `@dataclass`, `TypedDict`, or `BaseModel` duplicating generated Canon contracts.
 * - `W526` (`generated_member_clones`): handwritten tuples/lists/sets, literal `dict` tables, or `match`/`if-elif` literal tables duplicating generated Canon contracts.
 */

import {
  extractRawCodecOpts,
  mergeCodecOptions,
  parseAstCodecOpts,
  resolveWireMemberName,
  type CodecOptions,
} from '../../core/config-codec.ts';
import { DEFAULT_PY_PYDANTIC_FILE_SUFFIX } from '../../core/config-codegen.ts';
import { resolvePresetUnusedPubMode } from '../../core/config-hygiene.ts';
import { makeDiagnostic, makeSpan, type Diagnostic } from '../../core/diagnostics.ts';
import { isExternalArea } from '../../core/env.ts';
import { attachContractRatchetKey } from '../../core/hygiene-ratchet.ts';
import { matchesFolderPrefix, matchesGlobPattern, toPosixPath } from '../../core/paths.ts';
import { collectTransitiveViewTypeKeys, getViewProjectionSymbols } from '../../core/pub-inventory.ts';
import { clauseMatchesTarget, type TargetAnalysisContext } from '../../core/target.ts';
import { unwrapType } from '../../core/types.ts';
import { pyModuleName } from './codegen/context.ts';
import { resolvePythonTargetConfig, runPythonJson } from './py-exec.ts';

const PY_GEN_MOD_RE = /(?:_canon|_pydantic_canon|_store_canon|_adapter_canon|_contract|_oracle_gen)$/;

function normId(raw: string): string {
  return raw.toLowerCase().replace(/[_-]/g, '');
}

function toScreamingSnake(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9_]/g, '_')
    .toUpperCase();
}

interface CatalogType {
  readonly area: string;
  readonly name: string;
  readonly typeKey: string;
  readonly kind: 'enum' | 'subset' | 'lattice' | 'record' | 'union';
  readonly isPub: boolean;
  readonly file: string;
  readonly line: number;
  readonly col: number;
  readonly members: readonly string[];
  readonly memberConstName?: string;
  readonly aliasSymbols?: readonly string[];
  readonly fields: readonly string[];
  readonly deps: readonly string[];
  readonly moduleStems: readonly string[];
}

interface CatalogRule {
  readonly area: string;
  readonly name: string;
  readonly isPub: boolean;
  readonly file: string;
  readonly line: number;
  readonly col: number;
  readonly depTypeKeys: readonly string[];
  readonly moduleStems: readonly string[];
}

interface PyExtractedContractFile {
  readonly path: string;
  readonly imports: readonly {
    readonly module: string;
    readonly name: string;
    readonly isWildcard: boolean;
  }[];
  readonly modAttrRefs: readonly { readonly module: string; readonly attr: string }[];
  readonly typeCandidates: readonly {
    readonly name: string;
    readonly kind: string;
    readonly line: number;
    readonly col: number;
    readonly members: readonly string[];
    readonly fields: readonly string[];
  }[];
  readonly memberCandidates: readonly {
    readonly name: string;
    readonly kind: string;
    readonly line: number;
    readonly col: number;
    readonly members: readonly string[];
  }[];
}

const PY_CONTRACT_HYGIENE_SCRIPT = String.raw`import ast, json, re, sys

def norm_path(p): return re.sub(r"/+", "/", re.sub(r"^(?:\./)+", "", p.replace("\\", "/")))

def const_str(n):
  if isinstance(n, ast.Constant) and isinstance(n.value, (str, int)) and not isinstance(n.value, bool):
    return str(n.value)
  return None

def extract_literal_items(expr):
  if not isinstance(expr, ast.Subscript): return None
  sl = expr.slice
  elts = sl.elts if isinstance(sl, ast.Tuple) else [sl]
  out = []
  for e in elts:
    s = const_str(e)
    if s is None: return None
    out.append(s)
  return out if len(out) >= 2 else None

def is_literal_ref(expr):
  if isinstance(expr, ast.Name) and expr.id == "Literal": return True
  if isinstance(expr, ast.Attribute) and expr.attr == "Literal": return True
  return False

def base_names(cls):
  out = []
  for b in cls.bases:
    if isinstance(b, ast.Name): out.append(b.id)
    elif isinstance(b, ast.Attribute): out.append(b.attr)
  return out

def has_dataclass_dec(cls):
  for d in cls.decorator_list:
    if isinstance(d, ast.Name) and d.id == "dataclass": return True
    if isinstance(d, ast.Attribute) and d.attr == "dataclass": return True
    if isinstance(d, ast.Call):
      fn = d.func
      if isinstance(fn, ast.Name) and fn.id == "dataclass": return True
      if isinstance(fn, ast.Attribute) and fn.attr == "dataclass": return True
  return False

def scan_file(fp, txt):
  try: tree = ast.parse(txt, filename=fp)
  except SyntaxError: return None
  imports, mod_aliases, attr_refs = [], {}, []
  for n in ast.walk(tree):
    if isinstance(n, ast.ImportFrom):
      mod = n.module or ""
      for al in n.names:
        if al.name == "*":
          imports.append({"module": mod, "name": "*", "isWildcard": True})
        else:
          full_sub = f"{mod}.{al.name}" if mod else al.name
          mod_aliases[al.asname or al.name] = full_sub
          imports.append({"module": mod, "name": al.name, "isWildcard": False})
    elif isinstance(n, ast.Import):
      for al in n.names:
        if al.asname:
          mod_aliases[al.asname] = al.name
        else:
          mod_aliases[al.name] = al.name
          mod_aliases[al.name.split(".")[0]] = al.name
        imports.append({"module": al.name, "name": "*", "isWildcard": False})
  def dotted_chain(expr):
    parts, cur = [], expr
    while isinstance(cur, ast.Attribute):
      parts.append(cur.attr); cur = cur.value
    return (parts + [cur.id])[::-1] if isinstance(cur, ast.Name) else None
  for n in ast.walk(tree):
    if isinstance(n, ast.Attribute):
      chain = dotted_chain(n)
      if chain and len(chain) >= 2:
        prefix = ".".join(chain[:-1])
        if prefix in mod_aliases:
          attr_refs.append({"module": mod_aliases[prefix], "attr": chain[-1]})
        elif chain[0] in mod_aliases and len(chain) == 2:
          attr_refs.append({"module": mod_aliases[chain[0]], "attr": chain[1]})

  type_cands, mem_cands = [], []
  for st in tree.body:
    if isinstance(st, ast.ClassDef):
      bases = base_names(st)
      is_enum = any(b in ("Enum", "IntEnum", "StrEnum") for b in bases)
      is_rec = has_dataclass_dec(st) or any(b in ("BaseModel", "TypedDict") for b in bases)
      if is_enum:
        mems = []
        for b in st.body:
          if isinstance(b, ast.Assign) and len(b.targets) == 1 and isinstance(b.targets[0], ast.Name):
            v = const_str(b.value)
            if v is not None: mems.append(v)
        if len(mems) >= 2:
          type_cands.append({"name": st.name, "kind": "enum", "line": st.lineno, "col": st.col_offset + 1, "members": mems, "fields": []})
      elif is_rec:
        flds = []
        for b in st.body:
          if isinstance(b, ast.AnnAssign) and isinstance(b.target, ast.Name) and not b.target.id.startswith("_"):
            flds.append(b.target.id)
        if len(flds) >= 3:
          kind = "dataclass" if has_dataclass_dec(st) else ("typed_dict" if "TypedDict" in bases else "base_model")
          type_cands.append({"name": st.name, "kind": kind, "line": st.lineno, "col": st.col_offset + 1, "members": [], "fields": flds})
    elif isinstance(st, ast.Assign) and len(st.targets) == 1 and isinstance(st.targets[0], ast.Name):
      nm = st.targets[0].id
      if isinstance(st.value, ast.Subscript) and is_literal_ref(st.value.value):
        items = extract_literal_items(st.value)
        if items: type_cands.append({"name": nm, "kind": "literal", "line": st.lineno, "col": st.col_offset + 1, "members": items, "fields": []})
      elif isinstance(st.value, (ast.Tuple, ast.List, ast.Set)):
        items = [const_str(e) for e in st.value.elts]
        if len(items) >= 2 and all(x is not None for x in items):
          mem_cands.append({"name": nm, "kind": "seq", "line": st.lineno, "col": st.col_offset + 1, "members": items})
      elif isinstance(st.value, ast.Dict) and len(st.value.keys) >= 2:
        keys = [const_str(k) for k in st.value.keys]
        if all(x is not None for x in keys):
          mem_cands.append({"name": nm, "kind": "dict", "line": st.lineno, "col": st.col_offset + 1, "members": keys})
    elif isinstance(st, ast.AnnAssign) and isinstance(st.target, ast.Name) and st.value is not None:
      nm = st.target.id
      if isinstance(st.value, ast.Subscript) and is_literal_ref(st.value.value):
        items = extract_literal_items(st.value)
        if items: type_cands.append({"name": nm, "kind": "literal", "line": st.lineno, "col": st.col_offset + 1, "members": items, "fields": []})
      elif isinstance(st.value, (ast.Tuple, ast.List, ast.Set)):
        items = [const_str(e) for e in st.value.elts]
        if len(items) >= 2 and all(x is not None for x in items):
          mem_cands.append({"name": nm, "kind": "seq", "line": st.lineno, "col": st.col_offset + 1, "members": items})
      elif isinstance(st.value, ast.Dict) and len(st.value.keys) >= 2:
        keys = [const_str(k) for k in st.value.keys]
        if all(x is not None for x in keys):
          mem_cands.append({"name": nm, "kind": "dict", "line": st.lineno, "col": st.col_offset + 1, "members": keys})
    elif hasattr(ast, "TypeAlias") and isinstance(st, ast.TypeAlias) and isinstance(st.value, ast.Subscript) and is_literal_ref(st.value.value):
      items = extract_literal_items(st.value)
      if items: type_cands.append({"name": st.name.id, "kind": "literal", "line": st.lineno, "col": st.col_offset + 1, "members": items, "fields": []})

  match_cls = getattr(ast, "Match", None)
  match_val = getattr(ast, "MatchValue", None)
  match_or = getattr(ast, "MatchOr", None)
  def pat_consts(pat):
    if match_val is not None and isinstance(pat, match_val):
      v = const_str(pat.value)
      return [v] if v is not None else []
    if match_or is not None and isinstance(pat, match_or):
      out = []
      for subp in pat.patterns: out.extend(pat_consts(subp))
      return out
    return []
  def shallow_body_walk(fn_node):
    stack = list(fn_node.body)
    while stack:
      cur = stack.pop()
      yield cur
      if isinstance(cur, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)): continue
      stack.extend(ast.iter_child_nodes(cur))
  for n in ast.walk(tree):
    if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)):
      # Detect match/case literal tables (shallow: avoid double-visiting nested defs)
      for b in shallow_body_walk(n):
        if match_cls is not None and isinstance(b, match_cls):
          mems = []
          for c in b.cases:
            mems.extend(pat_consts(c.pattern))
          if len(mems) >= 2:
            mem_cands.append({"name": n.name, "kind": "match", "line": b.lineno, "col": b.col_offset + 1, "members": mems})
      # Detect top-level if/elif literal chains inside function
      for st in n.body:
        if isinstance(st, ast.If):
          mems, cur, target_dump = [], st, None
          while isinstance(cur, ast.If):
            t = cur.test
            if isinstance(t, ast.Compare) and len(t.ops) == 1 and isinstance(t.ops[0], ast.Eq) and len(t.comparators) == 1:
              v = const_str(t.comparators[0])
              if v is not None:
                td = ast.dump(t.left)
                if target_dump is None: target_dump = td
                if td == target_dump: mems.append(v)
            cur = cur.orelse[0] if (len(cur.orelse) == 1 and isinstance(cur.orelse[0], ast.If)) else None
          if len(mems) >= 3:
            mem_cands.append({"name": n.name, "kind": "if_elif", "line": st.lineno, "col": st.col_offset + 1, "members": mems})
  return {"path": norm_path(fp), "imports": imports, "modAttrRefs": attr_refs, "typeCandidates": type_cands, "memberCandidates": mem_cands}

def main():
  pl = json.load(sys.stdin)
  files = []
  for f in pl.get("files", []):
    res = scan_file(f["path"], f["content"])
    if res is not None: files.append(res)
  print(json.dumps({"files": files}))

main()
`;

function buildCatalog(ctx: TargetAnalysisContext): {
  readonly types: readonly CatalogType[];
  readonly rules: readonly CatalogRule[];
} {
  const types: CatalogType[] = [];
  const rules: CatalogRule[] = [];
  const manifestCodec: CodecOptions = ctx.config.codec;
  const appSuffix = (ctx.config.codegen.python?.file_suffix ?? '_contract.py').replace(/\.py$/, '');
  const pydanticSuffix = (ctx.config.codegen.python?.validator_file_suffix ?? DEFAULT_PY_PYDANTIC_FILE_SUFFIX).replace(/\.py$/, '');

  for (const area of ctx.program.areaOrder) {
    if (isExternalArea(area)) continue;
    const areaCodec = parseAstCodecOpts(extractRawCodecOpts(area.header.clauses.find(c => c.kind === 'codec')));
    const stem = pyModuleName(area.areaName);
    const baseStem = stem.replace(/_oracle_gen$/, '');
    const moduleStems = [stem, `${baseStem}_canon`, `${baseStem}_contract`, `${baseStem}${appSuffix}`, `${baseStem}${pydanticSuffix}`];

    const pubTypes = new Set<string>();
    const pubRules = new Set<string>();
    for (const d of area.spec.decls) {
      if ('isPub' in d && d.isPub === true) {
        if (d.kind === 'TypeDecl' || d.kind === 'RecordDecl' || d.kind === 'EnumDecl' || d.kind === 'LatticeDecl' || d.kind === 'ViewDecl') {
          pubTypes.add(d.name.name);
        } else if (d.kind === 'RuleDecl' || d.kind === 'GridDecl') {
          pubRules.add(d.name.name);
        }
      }
    }

    for (const td of area.types.values()) {
      const u = unwrapType(td.semType);
      const sc = area.header.clauses.find(
        c => c.kind === 'binds_schema' && c.target.name.name === td.name && clauseMatchesTarget(c.forTarget?.name, 'python'),
      );
      const merged = mergeCodecOptions(manifestCodec, areaCodec, parseAstCodecOpts(extractRawCodecOpts(sc)));
      const typeKey = `${area.areaName}::${td.name}`;
      const deps: string[] = [];
      const collectDeps = (t: ReturnType<typeof unwrapType>) => {
        if (t.kind === 'record') {
          for (const ft of t.fields.values()) {
            const fu = unwrapType(ft);
            if ('name' in fu && fu.name && 'area' in fu && fu.area) deps.push(`${fu.area}::${fu.name}`);
            else collectDeps(fu);
          }
        } else if (t.kind === 'subset') {
          deps.push(`${t.parentEnum.area}::${t.parentEnum.name}`);
        } else if (t.kind === 'option' || t.kind === 'list' || t.kind === 'set') {
          collectDeps(unwrapType(t.elem));
        }
      };
      collectDeps(u);
      const isView = td.decl.kind === 'ViewDecl';
      if (isView) for (const tk of collectTransitiveViewTypeKeys(area, ctx.program, td.name)) if (tk !== typeKey) deps.push(tk);
      const base = {
        area: area.areaName,
        name: td.name,
        typeKey,
        isPub: pubTypes.has(td.name),
        file: toPosixPath(area.file),
        line: td.decl.span.start.line,
        col: td.decl.span.start.col,
        deps,
        moduleStems,
        ...(isView ? { aliasSymbols: getViewProjectionSymbols(td.name) } : {}),
      };
      if (u.kind === 'enum' || u.kind === 'lattice') {
        types.push({
          ...base,
          kind: u.kind,
          members: u.members.map(m => resolveWireMemberName(m, merged)),
          memberConstName: `${toScreamingSnake(td.name)}_MEMBERS`,
          fields: [],
        });
      } else if (u.kind === 'subset') {
        types.push({
          ...base,
          kind: 'subset',
          members: u.members.map(m => resolveWireMemberName(m, merged)),
          memberConstName: `${toScreamingSnake(td.name)}_MEMBERS`,
          fields: [],
        });
      } else if (u.kind === 'record') {
        types.push({
          ...base,
          kind: 'record',
          members: [],
          fields: [...u.fields.keys()],
        });
      } else if (u.kind === 'union') {
        types.push({
          ...base,
          kind: 'union',
          members: [...u.variants.keys()].map(tag => resolveWireMemberName(tag, merged)),
          fields: [],
        });
      }
    }

    for (const [rName, callable] of area.callables.entries()) {
      if (!('decl' in callable) || !pubRules.has(rName)) continue;
      const depTypeKeys: string[] = [];
      if ('params' in callable) {
        for (const p of callable.params) {
          const pu = unwrapType(p.type);
          if ('name' in pu && pu.name && 'area' in pu && pu.area) depTypeKeys.push(`${pu.area}::${pu.name}`);
        }
      }
      rules.push({
        area: area.areaName,
        name: rName,
        isPub: true,
        file: toPosixPath(area.file),
        line: callable.decl.span.start.line,
        col: callable.decl.span.start.col,
        depTypeKeys,
        moduleStems,
      });
    }
  }
  return { types, rules };
}

function isGeneratedModule(mod: string): boolean {
  const leaf = mod.split('.').pop() ?? mod;
  return PY_GEN_MOD_RE.test(leaf);
}

function sameNormSet(a: readonly string[], b: readonly string[], minLen: number): boolean {
  if (a.length < minLen || b.length < minLen) return false;
  const sa = new Set(a.map(normId));
  const sb = new Set(b.map(normId));
  if (sa.size !== sb.size) return false;
  for (const x of sa) if (!sb.has(x)) return false;
  return true;
}

function isAllowlisted(allow: ReadonlySet<string>, file: string, name: string, typeKey: string): boolean {
  return allow.has(name) || allow.has(`${file}::${name}`) || allow.has(typeKey) || allow.has(`${file}::${name}|${typeKey}`);
}

/**
 * Runs Pillar 5 Python contract hygiene (`W518`/`E518` `unused_pub`, `W525`, `W526`)
 * in a single batched Python `ast` pass.
 */
export function analyzePythonContractHygiene(
  ctx: TargetAnalysisContext,
  nonGenFiles: readonly { readonly path: string; readonly content: string }[],
): readonly Diagnostic[] {
  const pyCfg = ctx.config.codegen.python;
  const unusedPubMode = resolvePresetUnusedPubMode(ctx.config.hygiene, pyCfg !== undefined, pyCfg?.unused_pub);
  const typeCloneMode = ctx.config.hygiene.generated_type_clones ?? 'warn';
  const memberCloneMode = ctx.config.hygiene.generated_member_clones ?? 'warn';
  if (unusedPubMode === 'off' && typeCloneMode === 'off' && memberCloneMode === 'off') return [];

  const pyFiles = nonGenFiles.filter(f => toPosixPath(f.path).endsWith('.py'));
  if (pyFiles.length === 0 && unusedPubMode === 'off') return [];

  const { types, rules } = buildCatalog(ctx);
  if (types.length === 0 && rules.length === 0) return [];

  const pyBin = resolvePythonTargetConfig(ctx.config).python;
  const extracted =
    pyFiles.length > 0
      ? runPythonJson<{ files: readonly { path: string; content: string }[] }, { files: readonly PyExtractedContractFile[] }>(
          ctx.workspaceRoot,
          PY_CONTRACT_HYGIENE_SCRIPT,
          { files: pyFiles.map(f => ({ path: toPosixPath(f.path), content: f.content })) },
          120_000,
          pyBin,
        )
      : { ok: true as const, data: { files: [] as readonly PyExtractedContractFile[] } };
  if (!extracted.ok) return [];

  const diags: Diagnostic[] = [];
  const testPatterns = ctx.config.hygiene.test_patterns;
  const callerRoots = pyCfg?.caller_roots !== undefined && pyCfg.caller_roots.length > 0 ? pyCfg.caller_roots : ['src'];
  const ignoredAreas = new Set(pyCfg?.unused_pub_ignore_areas ?? []);
  const allowSet = new Set(ctx.config.hygiene.contract_allowlist ?? []);

  // 1. Collect referenced symbols from generated modules across caller_roots
  const importedByStem = new Map<string, Set<string>>();
  const wildcardStems = new Set<string>();
  const fileImportsGenSymbol = new Map<string, Set<string>>();
  for (const f of extracted.data.files) {
    const isTest = testPatterns.some(pat => matchesGlobPattern(f.path, pat));
    const inCallerRoot = callerRoots.some(r => matchesFolderPrefix(f.path, r));
    const fileSet = new Set<string>();
    for (const imp of f.imports) {
      if (!isGeneratedModule(imp.module)) continue;
      const leaf = imp.module.split('.').pop() ?? imp.module;
      if (imp.name !== '*') fileSet.add(imp.name);
      if (!isTest && inCallerRoot) {
        if (imp.isWildcard) wildcardStems.add(leaf);
        else if (imp.name !== '*') {
          const s = importedByStem.get(leaf) ?? new Set<string>();
          s.add(imp.name);
          importedByStem.set(leaf, s);
        }
      }
    }
    for (const ref of f.modAttrRefs) {
      if (!isGeneratedModule(ref.module)) continue;
      const leaf = ref.module.split('.').pop() ?? ref.module;
      fileSet.add(ref.attr);
      if (!isTest && inCallerRoot) {
        const s = importedByStem.get(leaf) ?? new Set<string>();
        s.add(ref.attr);
        importedByStem.set(leaf, s);
      }
    }
    fileImportsGenSymbol.set(f.path, fileSet);
  }

  // 2. unused_pub (W518 / E518)
  if (unusedPubMode !== 'off') {
    const code = unusedPubMode === 'error' ? 'E518' : 'W518';
    const severity = unusedPubMode === 'error' ? 'error' : 'warning';
    const reachableTypes = new Set<string>();
    const byTypeKey = new Map<string, CatalogType>();
    for (const t of types) byTypeKey.set(t.typeKey, t);

    const isRef = (stems: readonly string[], name: string) =>
      stems.some(st => wildcardStems.has(st) || importedByStem.get(st)?.has(name) === true);

    const markReachable = (tk: string) => {
      if (reachableTypes.has(tk)) return;
      reachableTypes.add(tk);
      const entry = byTypeKey.get(tk);
      if (entry !== undefined) for (const dep of entry.deps) markReachable(dep);
    };

    for (const r of rules) {
      if (isRef(r.moduleStems, r.name)) {
        for (const dep of r.depTypeKeys) markReachable(dep);
      } else if (!ignoredAreas.has(r.area)) {
        diags.push(
          makeDiagnostic(
            code,
            r.file,
            makeSpan({ line: r.line, col: r.col, offset: 0 }, { line: r.line, col: r.col + r.name.length, offset: 0 }),
            `Unused generated Python pub rule "${r.area}::${r.name}": no caller under [${callerRoots.join(', ')}] imports it.`,
            { severity, area: r.area, hint: `Import "${r.name}" from the generated Python module or add "${r.area}" to unused_pub_ignore_areas.` },
          ),
        );
      }
    }
    for (const t of types) {
      if (
        isRef(t.moduleStems, t.name) ||
        (t.memberConstName !== undefined && isRef(t.moduleStems, t.memberConstName)) ||
        t.aliasSymbols?.some(s => isRef(t.moduleStems, s)) === true
      ) {
        markReachable(t.typeKey);
      }
    }
    for (const t of types) {
      if (!t.isPub || ignoredAreas.has(t.area) || reachableTypes.has(t.typeKey)) continue;
      diags.push(
        makeDiagnostic(
          code,
          t.file,
          makeSpan({ line: t.line, col: t.col, offset: 0 }, { line: t.line, col: t.col + t.name.length, offset: 0 }),
          `Unused generated Python pub type "${t.area}::${t.name}": no caller under [${callerRoots.join(', ')}] imports it.`,
          { severity, area: t.area, hint: `Import "${t.name}" from the generated Python module or add "${t.area}" to unused_pub_ignore_areas.` },
        ),
      );
    }
  }

  // 3. W525 / W526 handwritten contract clones
  for (const f of extracted.data.files) {
    if (testPatterns.some(pat => matchesGlobPattern(f.path, pat))) continue;
    const importedHere = fileImportsGenSymbol.get(f.path) ?? new Set<string>();

    if (typeCloneMode !== 'off') {
      const sev = typeCloneMode === 'error' ? 'error' : 'warning';
      for (const cand of f.typeCandidates) {
        const hit = types.find(t =>
          cand.kind === 'enum' || cand.kind === 'literal'
            ? (t.kind === 'enum' || t.kind === 'subset' || t.kind === 'lattice' || t.kind === 'union') && sameNormSet(cand.members, t.members, 2)
            : t.kind === 'record' && sameNormSet(cand.fields, t.fields, 3),
        );
        if (hit === undefined) continue;
        if (importedHere.has(hit.name) || isAllowlisted(allowSet, f.path, cand.name, hit.typeKey)) continue;
        const diag = makeDiagnostic(
          'W525',
          f.path,
          makeSpan({ line: cand.line, col: cand.col, offset: 0 }, { line: cand.line, col: cand.col + cand.name.length, offset: 0 }),
          `Handwritten Python ${cand.kind} "${cand.name}" duplicates generated Canon contract "${hit.area}::${hit.name}".`,
          { severity: sev, area: hit.area, hint: `Import "${hit.name}" from the generated Canon Python module instead of redefining it.` },
        );
        diags.push(attachContractRatchetKey(diag, `W525|${f.path}|${cand.name}|${hit.typeKey}`));
      }
    }

    if (memberCloneMode !== 'off') {
      const sev = memberCloneMode === 'error' ? 'error' : 'warning';
      for (const cand of f.memberCandidates) {
        const hit = types.find(
          t => (t.kind === 'enum' || t.kind === 'subset' || t.kind === 'lattice' || t.kind === 'union') && sameNormSet(cand.members, t.members, 2),
        );
        if (hit === undefined) continue;
        const importsTypeOrConst =
          importedHere.has(hit.name) || (hit.memberConstName !== undefined && importedHere.has(hit.memberConstName));
        if (importsTypeOrConst || isAllowlisted(allowSet, f.path, cand.name, hit.typeKey)) continue;
        const diag = makeDiagnostic(
          'W526',
          f.path,
          makeSpan({ line: cand.line, col: cand.col, offset: 0 }, { line: cand.line, col: cand.col + cand.name.length, offset: 0 }),
          `Handwritten Python ${cand.kind} "${cand.name}" duplicates members of generated Canon contract "${hit.area}::${hit.name}".`,
          { severity: sev, area: hit.area, hint: `Import "${hit.memberConstName ?? hit.name}" from the generated Canon Python module instead of duplicating literal members.` },
        );
        diags.push(attachContractRatchetKey(diag, `W526|${f.path}|${cand.name}|${hit.typeKey}`));
      }
    }
  }

  return diags;
}
