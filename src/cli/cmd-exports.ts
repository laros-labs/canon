import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { checkProgram, parse, toPosixPath, type CanonConfig } from '../core/index.ts';
import type { ExportCatalogEntry } from '../targets/ts/export-catalog.ts';
import { formatCliUsageError, hasHelpFlag, parseCliWithNodeUtil, readFiles, subcommandUsage } from './args.ts';
import { loadWorkspaceDependencies } from './dependencies.ts';
import { EXPORTS_CLI_OPTIONS } from './option-schemas.ts';
import { discoverCanonFiles, resolveCliWorkspaceConfig } from './workspace.ts';
import { maybeDispatchWorkspaceCommand } from './workspace-dispatch.ts';

const EXPORT_WALK_SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  '.canon',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.hypothesis',
  '.mypy_cache',
  '.ruff_cache',
  'target',
]);

const PY_EXPORT_SCRIPT = `
import ast, json, os, sys

base_root = os.path.abspath(sys.argv[1])
entries = []

def squash(text):
    return " ".join((text or "").split()).strip()

def fmt_args(args):
    try:
        return ast.unparse(args)
    except Exception:
        names = [a.arg for a in getattr(args, "args", [])]
        return ", ".join(names)

def fmt_node(node):
    if node is None:
        return ""
    try:
        return ast.unparse(node)
    except Exception:
        return ""

for path in sys.argv[2:]:
    try:
        with open(path, "r", encoding="utf-8") as fh:
            src = fh.read()
        tree = ast.parse(src, filename=path)
    except Exception:
        continue
    rel = os.path.relpath(os.path.abspath(path), base_root).replace("\\\\", "/")
    all_names = None
    for stmt in tree.body:
        if isinstance(stmt, ast.Assign):
            for tgt in stmt.targets:
                if isinstance(tgt, ast.Name) and tgt.id == "__all__" and isinstance(stmt.value, (ast.List, ast.Tuple)):
                    vals = [elt.value for elt in stmt.value.elts if isinstance(elt, ast.Constant) and isinstance(elt.value, str)]
                    all_names = set(vals)
    for stmt in tree.body:
        if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
            name = stmt.name
            if all_names is not None:
                if name not in all_names:
                    continue
            elif name.startswith("_"):
                continue
            prefix = "async def" if isinstance(stmt, ast.AsyncFunctionDef) else "def"
            ret = f" -> {fmt_node(stmt.returns)}" if stmt.returns is not None else ""
            sig = f"{prefix} {name}({fmt_args(stmt.args)}){ret}"
            doc = squash((ast.get_docstring(stmt) or "").splitlines()[0] if ast.get_docstring(stmt) else "")
            entries.append({"file": rel, "name": name, "signature": sig, "doc": doc})
        elif isinstance(stmt, ast.ClassDef):
            name = stmt.name
            if all_names is not None:
                if name not in all_names:
                    continue
            elif name.startswith("_"):
                continue
            bases = [fmt_node(b) for b in stmt.bases if fmt_node(b)]
            base_str = f"({', '.join(bases)})" if bases else ""
            sig = f"class {name}{base_str}"
            doc = squash((ast.get_docstring(stmt) or "").splitlines()[0] if ast.get_docstring(stmt) else "")
            entries.append({"file": rel, "name": name, "signature": sig, "doc": doc})

sys.stdout.write(json.dumps(entries))
`;

function collectPythonExportCatalog(
  pyFiles: readonly string[],
  baseRoot: string,
): { readonly ok: true; readonly entries: readonly ExportCatalogEntry[] } | { readonly ok: false; readonly error: string } {
  if (pyFiles.length === 0) return { ok: true, entries: [] };
  const sorted = [...pyFiles].sort();
  let proc = spawnSync('python3', ['-c', PY_EXPORT_SCRIPT, baseRoot, ...sorted], { encoding: 'utf8' });
  if (proc.error && (proc.error as NodeJS.ErrnoException).code === 'ENOENT') {
    proc = spawnSync('python', ['-c', PY_EXPORT_SCRIPT, baseRoot, ...sorted], { encoding: 'utf8' });
  }
  if (proc.error) {
    return { ok: false, error: `requires Python 3 ("python3" or "python") to inspect .py files: ${proc.error.message}` };
  }
  if (proc.status !== 0) {
    return { ok: false, error: `failed to inspect Python exports: ${(proc.stderr || '').trim() || `exit ${proc.status}`}` };
  }
  try {
    const parsed = JSON.parse(proc.stdout || '[]') as ExportCatalogEntry[];
    return { ok: true, entries: Array.isArray(parsed) ? parsed : [] };
  } catch (err) {
    return { ok: false, error: `invalid Python export catalog output: ${err instanceof Error ? err.message : String(err)}` };
  }
}

function collectRecursiveExportFiles(rootDir: string, out: string[]): void {
  const walk = (absDir: string): void => {
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (EXPORT_WALK_SKIP_DIRS.has(entry.name) || entry.name.startsWith('.tmp-')) continue;
        const abs = join(absDir, entry.name);
        if (existsSync(join(abs, 'canon.toml'))) continue;
        walk(abs);
      } else if (entry.isFile()) {
        if (
          (/\.(?:ts|tsx|mts|cts)$/.test(entry.name) && !/\.d\.ts$/.test(entry.name)) ||
          entry.name.endsWith('.py') ||
          entry.name.endsWith('.rs')
        ) {
          out.push(join(absDir, entry.name));
        }
      }
    }
  };
  walk(rootDir);
}

function resolveAreaEntryFiles(
  workspaceRoot: string,
  specsDir: string,
  codeAreas: Readonly<Record<string, readonly string[]>>,
  areaNames: readonly string[],
  config?: CanonConfig,
): { ok: true; files: string[] } | { ok: false; error: string } {
  const specFiles = discoverCanonFiles(workspaceRoot, specsDir);
  const diskPaths = new Map(specFiles.map(f => [f, resolve(workspaceRoot, f)]));
  const { contents, ok } = readFiles(specFiles, workspaceRoot, diskPaths);
  if (!ok) return { ok: false, error: 'Failed to read spec files.' };
  const parsedSpecs = [];
  for (const f of specFiles) {
    const res = parse(contents.get(f)!, f);
    if (res.ast !== null) parsedSpecs.push({ file: f, ast: res.ast });
  }
  const depRes = config !== undefined ? loadWorkspaceDependencies(config, workspaceRoot) : undefined;
  if (depRes !== undefined && !depRes.ok) return { ok: false, error: depRes.error };
  if (depRes !== undefined && depRes.ok) {
    const seen = new Set(parsedSpecs.map(s => s.file));
    for (const s of depRes.checkedSpecs) {
      if (!seen.has(s.file)) parsedSpecs.push(s);
    }
  }
  const checked = checkProgram(parsedSpecs, {
    draft: true,
    skipRuntimeChecks: true,
    ...(depRes?.ok && depRes.originByFile.size > 0 ? { originByFile: depRes.originByFile } : {}),
  });
  const files: string[] = [];

  for (const name of areaNames) {
    const area = checked.program.areas.get(name);
    const extra = codeAreas[name] ?? [];
    if (area === undefined && extra.length === 0) {
      return { ok: false, error: `Unknown area "${name}".` };
    }
    const rawFolders: string[] = [...extra];
    if (area !== undefined) {
      for (const c of area.header.clauses) {
        if (c.kind === 'owns_code') for (const p of c.paths) rawFolders.push(p.value);
      }
    }
    for (const raw of rawFolders) {
      const clean = raw.replace(/\*.*$/, '').replace(/\/+$/, '');
      if (clean.length === 0) continue;
      const abs = resolve(workspaceRoot, clean);
      if (!existsSync(abs)) continue;
      const st = statSync(abs);
      if (st.isFile()) {
        files.push(abs);
      } else if (st.isDirectory()) {
        const barrel = join(abs, 'index.ts');
        if (existsSync(barrel)) {
          files.push(barrel);
        } else {
          collectRecursiveExportFiles(abs, files);
        }
      }
    }
  }
  return { ok: true, files: [...new Set(files)].sort() };
}

/** Runs `canon exports` to print exported signatures and JSDoc/docstring summaries for TS or Python files/areas. */
export async function runExports(args: readonly string[]): Promise<number> {
  const wsExit = await maybeDispatchWorkspaceCommand('exports', args, runExportsSingle);
  return wsExit !== null ? wsExit : runExportsSingle(args);
}

async function runExportsSingle(args: readonly string[]): Promise<number> {
  if (hasHelpFlag(args)) {
    console.log(subcommandUsage('exports'));
    return 0;
  }
  const cwd = process.cwd();
  const cfgRes = resolveCliWorkspaceConfig(args, cwd);
  if (!cfgRes.ok) {
    console.error(formatCliUsageError('exports', cfgRes.error));
    return 2;
  }
  const parsed = parseCliWithNodeUtil('exports', cfgRes.restArgs, EXPORTS_CLI_OPTIONS);
  if (parsed === null) return 2;

  const rawFiles = Array.isArray(parsed.values.file) ? parsed.values.file.filter((v): v is string => typeof v === 'string') : [];
  const rawAreas = Array.isArray(parsed.values.area) ? parsed.values.area.filter((v): v is string => typeof v === 'string') : [];
  const areaNames = rawAreas.flatMap(a =>
    a
      .split(',')
      .map(s => s.trim())
      .filter(Boolean),
  );
  const targetFiles: string[] = rawFiles.map(f => resolve(cwd, f));

  if (targetFiles.length === 0 && areaNames.length === 0) {
    console.error(formatCliUsageError('exports', 'specify at least one --file <path> or --area <name>'));
    return 2;
  }
  for (let i = 0; i < targetFiles.length; i++) {
    const f = targetFiles[i]!;
    if (!existsSync(f)) {
      console.error(`canon exports: file not found "${f}"`);
      return 2;
    }
    if (statSync(f).isDirectory()) {
      const barrel = join(f, 'index.ts');
      if (existsSync(barrel) && statSync(barrel).isFile()) {
        targetFiles[i] = barrel;
      } else {
        console.error(`canon exports: "${f}" is a directory (pass a file or --area)`);
        return 2;
      }
    }
  }
  if (areaNames.length > 0) {
    const areaRes = resolveAreaEntryFiles(
      cfgRes.workspaceRoot,
      cfgRes.config.project.specs_dir,
      cfgRes.config.code_areas,
      areaNames,
      cfgRes.hasConfigFile ? cfgRes.config : undefined,
    );
    if (!areaRes.ok) {
      console.error(`canon exports: ${areaRes.error}`);
      return 2;
    }
    targetFiles.push(...areaRes.files);
  }

  const dedupedTargets = [...new Set(targetFiles)].sort();
  const pyFiles = dedupedTargets.filter(f => f.endsWith('.py'));
  const rsFiles = dedupedTargets.filter(f => f.endsWith('.rs'));
  const tsFiles = dedupedTargets.filter(f => !f.endsWith('.py') && !f.endsWith('.rs'));
  const baseRoot = cfgRes.hasConfigFile ? cfgRes.workspaceRoot : cwd;
  const entries: ExportCatalogEntry[] = [];

  if (tsFiles.length > 0) {
    let collectExportCatalog: typeof import('../targets/ts/export-catalog.ts').collectExportCatalog;
    try {
      const mod = await import('../targets/ts/export-catalog.ts');
      collectExportCatalog = mod.collectExportCatalog;
    } catch {
      console.error('canon exports: requires "typescript" to be installed.');
      return 2;
    }
    entries.push(...collectExportCatalog(tsFiles, baseRoot));
  }

  if (pyFiles.length > 0) {
    const pyRes = collectPythonExportCatalog(pyFiles, baseRoot);
    if (!pyRes.ok) {
      console.error(`canon exports: ${pyRes.error}`);
      return 2;
    }
    entries.push(...pyRes.entries);
  }

  if (rsFiles.length > 0) {
    const { extractRustPublicDocs } = await import('../targets/rust/surface.ts');
    for (const absPath of rsFiles) {
      const rel = toPosixPath(relative(baseRoot, absPath));
      const content = readFileSync(absPath, 'utf8');
      for (const item of extractRustPublicDocs(content, rel)) {
        const firstLine = item.doc.split(/\r?\n/)[0]?.trim() ?? '';
        entries.push({ file: rel, name: item.name, signature: item.signature, doc: firstLine });
      }
    }
  }

  if (parsed.values.json === true) {
    console.log(JSON.stringify({ entries }, null, 2));
    return 0;
  }
  let shown = '';
  for (const e of entries) {
    if (e.file !== shown) {
      console.log(e.file);
      shown = e.file;
    }
    console.log(`  ${e.signature}${e.doc.length > 0 ? ` - ${e.doc}` : ''}`);
  }
  return 0;
}
