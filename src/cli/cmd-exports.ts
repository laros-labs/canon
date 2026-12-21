import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { checkProgram, parse } from '../core/index.ts';
import { formatCliUsageError, hasHelpFlag, parseCliWithNodeUtil, readFiles, subcommandUsage } from './args.ts';
import { discoverCanonFiles, resolveCliWorkspaceConfig } from './workspace.ts';

function resolveAreaEntryFiles(
  workspaceRoot: string,
  specsDir: string,
  codeAreas: Readonly<Record<string, readonly string[]>>,
  areaNames: readonly string[],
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
  const checked = checkProgram(parsedSpecs, { draft: true, skipRuntimeChecks: true });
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
          for (const entry of readdirSync(abs, { withFileTypes: true })) {
            if (entry.isFile() && /\.(?:ts|tsx|mts|cts)$/.test(entry.name) && !/\.d\.ts$/.test(entry.name)) {
              files.push(join(abs, entry.name));
            }
          }
        }
      }
    }
  }
  return { ok: true, files: [...new Set(files)].sort() };
}

/** Runs `canon exports` to print exported signatures and JSDoc summaries for files or areas. */
export async function runExports(args: readonly string[]): Promise<number> {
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
  const parsed = parseCliWithNodeUtil('exports', cfgRes.restArgs, {
    file: { type: 'string', multiple: true },
    area: { type: 'string', multiple: true },
    json: { type: 'boolean' },
  });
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
    const areaRes = resolveAreaEntryFiles(cfgRes.workspaceRoot, cfgRes.config.project.specs_dir, cfgRes.config.code_areas, areaNames);
    if (!areaRes.ok) {
      console.error(`canon exports: ${areaRes.error}`);
      return 2;
    }
    targetFiles.push(...areaRes.files);
  }

  let collectExportCatalog: typeof import('../targets/ts/export-catalog.ts').collectExportCatalog;
  try {
    const mod = await import('../targets/ts/export-catalog.ts');
    collectExportCatalog = mod.collectExportCatalog;
  } catch {
    console.error('canon exports: requires "typescript" to be installed.');
    return 2;
  }

  const baseRoot = cfgRes.hasConfigFile ? cfgRes.workspaceRoot : cwd;
  const entries = collectExportCatalog(targetFiles, baseRoot);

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
