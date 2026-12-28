/**
 * Workspace-aware import & entrypoint resolution for TypeScript Pillar 3 (`W536`).
 *
 * Resolves relative imports, Node `#subpath` `imports`, workspace package
 * `exports`/`main`/`module`/`types`, `package.json` `scripts` entrypoints,
 * `<script src="...">` HTML entrypoints, and framework/CLI conventions
 * (AdonisJS, Vite, Playwright, Vitest, Knip, `bin/*`, `tooling/*`).
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join as pathJoin } from 'node:path';
import ts from 'typescript';
import { toPosixPath } from '../../core/paths.ts';
import type { TargetAnalysisContext } from '../../core/target.ts';
import { collectDiskPackageJsonFiles } from './workspace-pkg-files.ts';

const PREFERRED_CONDITIONS = ['bun', 'import', 'module', 'default', 'types', 'require'] as const;
const SCRIPT_PATH_RE = /(?:^|[\s'"])((?:\.\.?\/|[A-Za-z0-9_.-]+\/)[A-Za-z0-9_./-]*\.(?:[mc]?[jt]sx?))(?=$|[\s'"])/g;
const HTML_SCRIPT_SRC_RE = /<script\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/gi;

/** Collects all heritage base names (`extends` + `implements`) and `extends`-only names for a TS class declaration. */
export function extractClassHeritage(
  stmt: ts.ClassDeclaration,
  sf: ts.SourceFile,
): { readonly baseNames: readonly string[]; readonly extendsBaseNames: readonly string[] } {
  const baseNames: string[] = [];
  const extendsBaseNames: string[] = [];
  for (const hc of stmt.heritageClauses ?? []) {
    const isExt = hc.token === ts.SyntaxKind.ExtendsKeyword;
    for (const t of hc.types) {
      const name = t.expression.getText(sf);
      baseNames.push(name);
      if (isExt) extendsBaseNames.push(name);
    }
  }
  return { baseNames, extendsBaseNames };
}

/** Collects class/variable identifiers registered via `customElements.define(tag, Name)` (incl. `window.`/`globalThis.`/`self.`). */
export function collectCustomElementClassNames(sf: ts.SourceFile): ReadonlySet<string> {
  const names = new Set<string>();
  const walk = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'define') {
      const target = n.expression.expression;
      const isCustomElReg =
        (ts.isIdentifier(target) && target.text === 'customElements') ||
        (ts.isPropertyAccessExpression(target) &&
          target.name.text === 'customElements' &&
          ts.isIdentifier(target.expression) &&
          (target.expression.text === 'window' || target.expression.text === 'globalThis' || target.expression.text === 'self'));
      if (isCustomElReg && n.arguments.length >= 2) {
        const clsArg = n.arguments[1]!;
        if (ts.isIdentifier(clsArg)) names.add(clsArg.text);
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(sf);
  return names;
}

/** Returns true if a class declaration carries a `@customElement` decorator or is registered in `customElNames`. */
export function hasCustomElementDecoratorOrReg(stmt: ts.ClassDeclaration, customElNames: ReadonlySet<string>): boolean {
  if (stmt.name !== undefined && customElNames.has(stmt.name.text)) return true;
  if (ts.canHaveDecorators(stmt)) {
    for (const dec of ts.getDecorators(stmt) ?? []) {
      const expr = ts.isCallExpression(dec.expression) ? dec.expression.expression : dec.expression;
      if (ts.isIdentifier(expr) && expr.text === 'customElement') return true;
      if (ts.isPropertyAccessExpression(expr) && expr.name.text === 'customElement') return true;
    }
  }
  return false;
}

export interface WorkspacePkgMeta {
  readonly pkgDir: string;
  readonly pkgFile: string;
  readonly name?: string;
  readonly imports?: Readonly<Record<string, unknown>>;
  readonly exports?: unknown;
  readonly main?: unknown;
  readonly module?: unknown;
  readonly types?: unknown;
  readonly typings?: unknown;
  readonly bin?: unknown;
  readonly scripts?: Readonly<Record<string, unknown>>;
}

export interface WorkspaceImportResolver {
  readonly pkgs: readonly WorkspacePkgMeta[];
  readonly resolve: (fromFile: string, spec: string) => string | null;
}

function normalizeRel(fromDir: string, rel: string): string {
  const joined = fromDir.length > 0 ? `${fromDir}/${rel}` : rel;
  const parts: string[] = [];
  for (const seg of toPosixPath(joined).split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (parts.length > 0) parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return parts.join('/');
}

function resolveCandidateFile(base: string, knownFiles: ReadonlySet<string>): string | null {
  const candidates = [
    base,
    base.replace(/\.[mc]?js$/, '.ts'),
    base.replace(/\.[mc]?js$/, '.tsx'),
    base.replace(/\.[mc]?js$/, '.mts'),
    base.replace(/\.[mc]?js$/, '.cts'),
    base.replace(/\.d\.[mc]?ts$/, '.ts'),
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mts`,
    `${base}.cts`,
    `${base}/index.ts`,
    `${base}/index.tsx`,
  ];
  if (base.includes('/dist/') || base.startsWith('dist/')) {
    const srcBase = base.startsWith('dist/') ? `src/${base.slice(5)}` : base.replace('/dist/', '/src/');
    candidates.push(
      srcBase.replace(/\.d\.[mc]?ts$/, '.ts').replace(/\.[mc]?js$/, '.ts'),
      srcBase.replace(/\.[mc]?js$/, '.tsx'),
      `${srcBase}.ts`,
      `${srcBase}/index.ts`,
    );
  }
  for (const c of candidates) {
    if (knownFiles.has(c)) return c;
  }
  return null;
}

function pickConditionTargets(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) pickConditionTargets(item, out);
    return;
  }
  if (value !== null && typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    const seen = new Set<string>();
    for (const cond of PREFERRED_CONDITIONS) {
      if (Object.hasOwn(rec, cond)) {
        seen.add(cond);
        pickConditionTargets(rec[cond], out);
      }
    }
    for (const [k, v] of Object.entries(rec)) {
      if (!seen.has(k)) pickConditionTargets(v, out);
    }
  }
}

function matchPatternMap(map: Readonly<Record<string, unknown>>, key: string): string[] {
  if (Object.hasOwn(map, key)) {
    const targets: string[] = [];
    pickConditionTargets(map[key], targets);
    return targets;
  }
  const matches: Array<{ readonly prefixLen: number; readonly targets: string[] }> = [];
  for (const [pat, val] of Object.entries(map)) {
    const star = pat.indexOf('*');
    if (star === -1) continue;
    const prefix = pat.slice(0, star);
    const suffix = pat.slice(star + 1);
    if (!key.startsWith(prefix) || !key.endsWith(suffix) || key.length < prefix.length + suffix.length) continue;
    const matched = key.slice(prefix.length, key.length - suffix.length);
    const rawTargets: string[] = [];
    pickConditionTargets(val, rawTargets);
    matches.push({ prefixLen: prefix.length, targets: rawTargets.map(t => t.replaceAll('*', matched)) });
  }
  matches.sort((a, b) => b.prefixLen - a.prefixLen);
  return matches.flatMap(m => m.targets);
}

function splitPackageSpecifier(spec: string): { readonly pkgName: string; readonly subpath: string } | null {
  if (!spec || spec.startsWith('.') || spec.startsWith('#') || spec.startsWith('/') || spec.startsWith('node:')) return null;
  if (spec.startsWith('@')) {
    const first = spec.indexOf('/');
    if (first === -1) return null;
    const second = spec.indexOf('/', first + 1);
    if (second === -1) return { pkgName: spec, subpath: '.' };
    return { pkgName: spec.slice(0, second), subpath: `.${spec.slice(second)}` };
  }
  const slash = spec.indexOf('/');
  if (slash === -1) return { pkgName: spec, subpath: '.' };
  return { pkgName: spec.slice(0, slash), subpath: `.${spec.slice(slash)}` };
}

/** Loads all `package.json` manifests from `ctx.files` and disk under `ctx.workspaceRoot`. */
export function loadWorkspacePackages(ctx: TargetAnalysisContext): readonly WorkspacePkgMeta[] {
  const pkgContents = new Map<string, string>();
  for (const file of ctx.files) {
    const norm = toPosixPath(file.path);
    if (norm === 'package.json' || norm.endsWith('/package.json')) pkgContents.set(norm, file.content);
  }
  for (const [norm, content] of collectDiskPackageJsonFiles(ctx.workspaceRoot)) {
    if (!pkgContents.has(norm)) pkgContents.set(norm, content);
  }
  const pkgs: WorkspacePkgMeta[] = [];
  for (const [pkgFile, content] of pkgContents) {
    const pkgDir = pkgFile.includes('/') ? pkgFile.slice(0, pkgFile.lastIndexOf('/')) : '';
    try {
      const p = JSON.parse(content) as Record<string, unknown>;
      pkgs.push({
        pkgDir,
        pkgFile,
        ...(typeof p.name === 'string' ? { name: p.name } : {}),
        ...(p.imports !== null && typeof p.imports === 'object' && !Array.isArray(p.imports)
          ? { imports: p.imports as Record<string, unknown> }
          : {}),
        exports: p.exports,
        main: p.main,
        module: p.module,
        types: p.types,
        typings: p.typings,
        bin: p.bin,
        ...(p.scripts !== null && typeof p.scripts === 'object' && !Array.isArray(p.scripts)
          ? { scripts: p.scripts as Record<string, unknown> }
          : {}),
      });
    } catch {
      // Ignore malformed package.json
    }
  }
  return pkgs;
}

/** Builds a resolver handling relative paths, `#subpath` `imports`, and workspace package `exports`. */
export function createWorkspaceImportResolver(pkgs: readonly WorkspacePkgMeta[], knownFiles: ReadonlySet<string>): WorkspaceImportResolver {
  const byDir = new Map<string, WorkspacePkgMeta>();
  const byName = new Map<string, WorkspacePkgMeta[]>();
  for (const pkg of pkgs) {
    byDir.set(pkg.pkgDir, pkg);
    if (pkg.name !== undefined) {
      const list = byName.get(pkg.name) ?? [];
      list.push(pkg);
      byName.set(pkg.name, list);
    }
  }

  const resolveFromPkg = (pkg: WorkspacePkgMeta, rawTarget: string): string | null => {
    const rel = rawTarget.startsWith('./') || rawTarget.startsWith('../') ? rawTarget : `./${rawTarget}`;
    return resolveCandidateFile(normalizeRel(pkg.pkgDir, rel), knownFiles);
  };

  const resolve = (fromFile: string, spec: string): string | null => {
    const fromDir = fromFile.includes('/') ? fromFile.slice(0, fromFile.lastIndexOf('/')) : '';
    if (spec.startsWith('./') || spec.startsWith('../')) {
      return resolveCandidateFile(normalizeRel(fromDir, spec), knownFiles);
    }
    if (spec.startsWith('#')) {
      let cur = fromDir;
      while (true) {
        const pkg = byDir.get(cur);
        if (pkg?.imports !== undefined) {
          for (const target of matchPatternMap(pkg.imports, spec)) {
            const hit = resolveFromPkg(pkg, target);
            if (hit !== null) return hit;
          }
        }
        if (cur === '') break;
        const slash = cur.lastIndexOf('/');
        cur = slash === -1 ? '' : cur.slice(0, slash);
      }
      return null;
    }
    const split = splitPackageSpecifier(spec);
    if (split === null) return null;
    const owners = byName.get(split.pkgName);
    if (owners === undefined) return null;
    for (const owner of owners) {
      const exp = owner.exports;
      if (typeof exp === 'string' && split.subpath === '.') {
        const hit = resolveFromPkg(owner, exp);
        if (hit !== null) return hit;
      } else if (exp !== null && typeof exp === 'object' && !Array.isArray(exp)) {
        const rec = exp as Record<string, unknown>;
        const hasSubpathKeys = Object.keys(rec).some(k => k.startsWith('.'));
        if (hasSubpathKeys) {
          for (const target of matchPatternMap(rec, split.subpath)) {
            const hit = resolveFromPkg(owner, target);
            if (hit !== null) return hit;
          }
        } else if (split.subpath === '.') {
          const targets: string[] = [];
          pickConditionTargets(rec, targets);
          for (const target of targets) {
            const hit = resolveFromPkg(owner, target);
            if (hit !== null) return hit;
          }
        }
      }
      if (split.subpath === '.') {
        const fallbackTargets: string[] = [];
        for (const field of [owner.module, owner.main, owner.types, owner.typings]) {
          pickConditionTargets(field, fallbackTargets);
        }
        for (const target of fallbackTargets) {
          const hit = resolveFromPkg(owner, target);
          if (hit !== null) return hit;
        }
      } else {
        const direct = resolveFromPkg(owner, split.subpath);
        if (direct !== null) return direct;
      }
    }
    return null;
  };

  return { pkgs, resolve };
}

/** Extracts relative script entrypoints referenced inside `package.json` `"scripts"`. */
export function collectScriptEntrypoints(pkgs: readonly WorkspacePkgMeta[], knownFiles: ReadonlySet<string>): readonly string[] {
  const out: string[] = [];
  for (const pkg of pkgs) {
    if (pkg.scripts === undefined) continue;
    for (const cmd of Object.values(pkg.scripts)) {
      if (typeof cmd !== 'string') continue;
      SCRIPT_PATH_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = SCRIPT_PATH_RE.exec(cmd)) !== null) {
        const hit = resolveCandidateFile(normalizeRel(pkg.pkgDir, m[1]!), knownFiles);
        if (hit !== null) out.push(hit);
      }
    }
  }
  return out;
}

/** Extracts `<script src="...">` entrypoints from HTML files in `ctx.files` and readable disk `index.html`s. */
export function collectHtmlScriptEntrypoints(ctx: TargetAnalysisContext, knownFiles: ReadonlySet<string>): readonly string[] {
  const htmlFiles = new Map<string, string>();
  for (const file of ctx.files) {
    const norm = toPosixPath(file.path);
    if (norm.toLowerCase().endsWith('.html')) htmlFiles.set(norm, file.content);
  }
  if (ctx.workspaceRoot && existsSync(ctx.workspaceRoot)) {
    const tryHtml = (rel: string): void => {
      if (htmlFiles.has(rel)) return;
      const abs = pathJoin(ctx.workspaceRoot, rel);
      if (!existsSync(abs)) return;
      try {
        htmlFiles.set(rel, readFileSync(abs, 'utf8'));
      } catch {
        // Ignore unreadable HTML file
      }
    };
    tryHtml('index.html');
    for (const parent of ['shells', 'apps']) {
      const parentAbs = pathJoin(ctx.workspaceRoot, parent);
      if (!existsSync(parentAbs)) continue;
      try {
        for (const ent of readdirSync(parentAbs, { withFileTypes: true })) {
          if (ent.isDirectory()) tryHtml(`${parent}/${ent.name}/index.html`);
        }
      } catch {
        // Ignore unreadable directory
      }
    }
  }
  const out: string[] = [];
  for (const [htmlPath, content] of htmlFiles) {
    const htmlDir = htmlPath.includes('/') ? htmlPath.slice(0, htmlPath.lastIndexOf('/')) : '';
    HTML_SCRIPT_SRC_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = HTML_SCRIPT_SRC_RE.exec(content)) !== null) {
      const src = (m[1] ?? m[2] ?? m[3] ?? '').split(/[?#]/)[0]!;
      if (!src || /^(?:https?:|data:|\/\/)/.test(src)) continue;
      const rel = src.startsWith('/') ? src.slice(1) : src;
      const hit = resolveCandidateFile(normalizeRel(src.startsWith('/') ? htmlDir : htmlDir, rel), knownFiles);
      if (hit !== null) out.push(hit);
    }
  }
  return out;
}

/** Collects directory prefixes for sub-packages that contain an `adonisrc.ts`. */
export function collectAdonisPackageDirs(knownFiles: ReadonlySet<string>): ReadonlySet<string> {
  const dirs = new Set<string>();
  for (const f of knownFiles) {
    if (/(?:^|\/)adonisrc\.ts$/.test(f)) {
      dirs.add(f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '');
    }
  }
  return dirs;
}

/** Returns `true` when `normPath` matches framework/CLI/AdonisJS entrypoint conventions. */
export function isFrameworkEntrypoint(normPath: string, adonisDirs: ReadonlySet<string>): boolean {
  if (/(?:^|\/)adonisrc\.ts$/.test(normPath)) return true;
  if (/(?:^|\/)(?:vite|playwright|vitest|knip)\.config\.[mc]?[jt]s$/.test(normPath)) return true;
  if (/(?:^|\/)bin\/[^/]+\.[mc]?[jt]s$/.test(normPath)) return true;
  if (/(?:^|\/)tooling\/(?:[^/]+|hooks\/[^/]+)\.[mc]?[jt]s$/.test(normPath)) return true;
  for (const dir of adonisDirs) {
    const rel = dir === '' ? normPath : normPath.startsWith(`${dir}/`) ? normPath.slice(dir.length + 1) : null;
    if (rel !== null && /^(?:start|config|commands|database\/migrations)\/.+\.ts$/.test(rel)) return true;
  }
  return false;
}
