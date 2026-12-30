/**
 * Pure Core monorepo/workspace documentation routing and toolchain inference planner.
 *
 * Reuses `deriveAutoCodegenAreas` and `findOwningWorkspacePackage` without any host
 * filesystem, CLI, or target imports. Zero `node:*`, `bun:*`, or `typescript` imports.
 */

import { deriveAutoCodegenAreas } from './codegen-auto.ts';
import {
  DEFAULT_MARKDOWN_PACKAGE_DOCS_DIR,
  type CodegenConfig,
  type MarkdownAudience,
  type MarkdownLangTarget,
  type MarkdownLayout,
} from './config-codegen.ts';
import { findOwningWorkspacePackage, type WorkspacePackageInfo } from './config-boundaries-ergonomics.ts';
import type { AreaEnv, ProgramEnv } from './env.ts';
import { toPosixPath } from './paths.ts';
import { canonicalTargetId } from './target.ts';

export type DetectedToolchain = 'none' | 'cargo' | 'pyproject' | 'tsconfig' | 'js_package';
export type CoreDocOutRoot =
  | 'cli_flag'
  | 'explicit_area_map'
  | 'owning_package'
  | 'single_owns_code'
  | 'manifest_out_dir'
  | 'gen_dir';

export interface DocRoutingPolicy<TSource extends string = string> {
  readonly resolveLang: (
    explicitLang: MarkdownLangTarget | undefined,
    codegenOwnerLang: MarkdownLangTarget | undefined,
    pkgToolchain: DetectedToolchain,
    projectDefault: MarkdownLangTarget,
  ) => MarkdownLangTarget;
  readonly selectOutSource: (
    usedCliOutDir: boolean,
    hasExplicitAreaMap: boolean,
    layout: MarkdownLayout,
    autoAreas: boolean,
    hasOwningPkg: boolean,
    hasSingleOwnsDir: boolean,
    hasManifestOutDir: boolean,
  ) => { readonly kind: CoreDocOutRoot; readonly source: TSource };
}

export interface WorkspaceToolchainSnapshot {
  readonly files: readonly string[];
  readonly packages: readonly WorkspacePackageInfo[];
  readonly toolchainByDir: ReadonlyMap<string, DetectedToolchain>;
}

export interface DocRoutingContext<TSource extends string = string> {
  readonly codegen?: CodegenConfig;
  readonly projectDefaultTarget?: string;
  readonly genDir?: string;
  readonly usedCliOutDir?: boolean;
  readonly cliOutDir?: string;
  readonly toolchain?: WorkspaceToolchainSnapshot;
  readonly policy?: DocRoutingPolicy<TSource>;
}

export interface AreaDocPlan<TSource extends string = string> {
  readonly devPath?: string;
  readonly userPath?: string;
  readonly targetLang: MarkdownLangTarget;
  readonly owningPackageDir?: string;
  readonly devSource: TSource;
  readonly userSource: TSource;
}

const TOOLCHAIN_MANIFEST_NAMES = new Set([
  'package.json',
  'tsconfig.json',
  'jsconfig.json',
  'Cargo.toml',
  'pyproject.toml',
]);

function normalizeRelDir(raw: string): string {
  const clean = toPosixPath(raw).trim().replace(/^\.\//, '').replace(/\/+$/, '');
  return clean === '.' ? '' : clean;
}

function joinRelPath(dir: string, leaf: string): string {
  const cleanDir = normalizeRelDir(dir);
  return cleanDir.length > 0 ? `${cleanDir}/${leaf}` : leaf;
}

function dirAndBase(relPath: string): { readonly dir: string; readonly base: string } {
  const norm = toPosixPath(relPath).trim().replace(/^\.\//, '');
  const idx = norm.lastIndexOf('/');
  if (idx < 0) return { dir: '', base: norm };
  return { dir: norm.slice(0, idx), base: norm.slice(idx + 1) };
}

function normalizeLangTarget(raw: string | undefined): MarkdownLangTarget | undefined {
  if (raw === undefined) return undefined;
  const canon = canonicalTargetId(raw);
  if (canon === 'typescript') return 'ts';
  if (canon === 'javascript') return 'js';
  if (canon === 'python') return 'python';
  if (canon === 'rust') return 'rust';
  return undefined;
}

const TOOLCHAIN_TO_LANG: Readonly<Partial<Record<DetectedToolchain, MarkdownLangTarget>>> = Object.freeze({
  cargo: 'rust',
  pyproject: 'python',
  tsconfig: 'ts',
  js_package: 'js',
});

export const DEFAULT_DOC_ROUTING_POLICY: DocRoutingPolicy<CoreDocOutRoot> = Object.freeze({
  resolveLang: (
    explicitLang: MarkdownLangTarget | undefined,
    codegenOwnerLang: MarkdownLangTarget | undefined,
    pkgToolchain: DetectedToolchain,
    projectDefault: MarkdownLangTarget,
  ): MarkdownLangTarget => explicitLang ?? codegenOwnerLang ?? TOOLCHAIN_TO_LANG[pkgToolchain] ?? projectDefault,
  selectOutSource: (
    usedCliOutDir: boolean,
    hasExplicitAreaMap: boolean,
    layout: MarkdownLayout,
    autoAreas: boolean,
    hasOwningPkg: boolean,
    hasSingleOwnsDir: boolean,
    hasManifestOutDir: boolean,
  ): { readonly kind: CoreDocOutRoot; readonly source: CoreDocOutRoot } => {
    const kind: CoreDocOutRoot = usedCliOutDir
      ? 'cli_flag'
      : hasExplicitAreaMap
        ? 'explicit_area_map'
        : layout === 'package' && hasOwningPkg
          ? 'owning_package'
          : autoAreas && hasSingleOwnsDir
            ? 'single_owns_code'
            : hasManifestOutDir
              ? 'manifest_out_dir'
              : 'gen_dir';
    return { kind, source: kind };
  },
});

/** Infers the dominant toolchain for a directory from its manifest basenames. */
export function classifyDirToolchain(basenames: ReadonlySet<string>): DetectedToolchain {
  if (basenames.has('Cargo.toml')) return 'cargo';
  if (basenames.has('pyproject.toml')) return 'pyproject';
  if (basenames.has('tsconfig.json')) return 'tsconfig';
  if (basenames.has('package.json') || basenames.has('jsconfig.json')) return 'js_package';
  return 'none';
}

/** Builds a pure toolchain snapshot from discovered relative manifest paths (no disk access). */
export function buildWorkspaceToolchainSnapshot(manifestPaths: readonly string[]): WorkspaceToolchainSnapshot {
  const byDir = new Map<string, Set<string>>();
  const normFiles: string[] = [];
  for (const raw of manifestPaths) {
    const norm = toPosixPath(raw).trim().replace(/^\.\//, '');
    const { dir, base } = dirAndBase(norm);
    if (!TOOLCHAIN_MANIFEST_NAMES.has(base)) continue;
    normFiles.push(norm);
    let set = byDir.get(dir);
    if (set === undefined) {
      set = new Set<string>();
      byDir.set(dir, set);
    }
    set.add(base);
  }
  const toolchainByDir = new Map<string, DetectedToolchain>();
  const packages: WorkspacePackageInfo[] = [];
  for (const [dir, names] of [...byDir.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const kind = classifyDirToolchain(names);
    toolchainByDir.set(dir, kind);
    // Register every package root (Cargo.toml, pyproject.toml, package.json, tsconfig/jsconfig)
    // so `findOwningWorkspacePackage` locates polyglot subpackages uniformly.
    if (kind !== 'none') {
      packages.push({ pkgName: dir.length > 0 ? dir : '<root>', dir, deps: [], devDeps: [] });
    }
  }
  return { files: normFiles.sort(), packages, toolchainByDir };
}

function resolveCodegenOwnerLang(areaName: string, codegen: CodegenConfig | undefined): MarkdownLangTarget | undefined {
  if (codegen === undefined) return undefined;
  if (codegen.ts?.areas !== undefined && Object.hasOwn(codegen.ts.areas, areaName)) return 'ts';
  if (codegen.js?.areas !== undefined && Object.hasOwn(codegen.js.areas, areaName)) return 'js';
  if (codegen.python?.areas !== undefined && Object.hasOwn(codegen.python.areas, areaName)) return 'python';
  if (codegen.rust?.areas !== undefined && Object.hasOwn(codegen.rust.areas, areaName)) return 'rust';
  return undefined;
}

function resolveOwningPackageForArea(
  area: AreaEnv,
  singleOwnsDir: string | undefined,
  snapshot: WorkspaceToolchainSnapshot | undefined,
): { readonly dir?: string; readonly toolchain: DetectedToolchain } {
  if (snapshot === undefined || snapshot.packages.length === 0) {
    return { toolchain: 'none' };
  }
  const probePaths: string[] = [];
  if (singleOwnsDir !== undefined) probePaths.push(joinRelPath(singleOwnsDir, '__probe__'));
  for (const c of area.header.clauses) {
    if (c.kind !== 'owns_code') continue;
    for (const p of c.paths) {
      const clean = normalizeRelDir(p.value);
      if (clean.length > 0) probePaths.push(joinRelPath(clean, '__probe__'));
    }
  }
  for (const probe of probePaths) {
    const found = findOwningWorkspacePackage(probe, snapshot.packages);
    if (found !== undefined && found.dir.length > 0) {
      return { dir: found.dir, toolchain: snapshot.toolchainByDir.get(found.dir) ?? 'none' };
    }
  }
  return { toolchain: snapshot.toolchainByDir.get('') ?? 'none' };
}

const OUT_DIR_RESOLVERS: Readonly<
  Record<
    CoreDocOutRoot,
    (params: {
      readonly cliOutDir: string;
      readonly explicitAreaDir?: string;
      readonly owningPackageDir?: string;
      readonly singleOwnsDir?: string;
      readonly packageDocsDir: string;
      readonly manifestOutDir?: string;
      readonly genDir: string;
    }) => string
  >
> = Object.freeze({
  cli_flag: p => normalizeRelDir(p.cliOutDir),
  explicit_area_map: p => normalizeRelDir(p.explicitAreaDir ?? ''),
  owning_package: p => joinRelPath(p.owningPackageDir ?? '', p.packageDocsDir),
  single_owns_code: p => normalizeRelDir(p.singleOwnsDir ?? ''),
  manifest_out_dir: p => normalizeRelDir(p.manifestOutDir ?? ''),
  gen_dir: p => normalizeRelDir(p.genDir),
});

/** Resolves dev/user documentation output paths and target snippet language for an area. */
export function resolveAreaDocPlan<TSource extends string = CoreDocOutRoot>(
  area: AreaEnv,
  program: ProgramEnv,
  ctx: DocRoutingContext<TSource> = {},
): AreaDocPlan<TSource> {
  const mdCfg = ctx.codegen?.markdown;
  const audience: MarkdownAudience = mdCfg?.audience ?? 'dev';
  const layout: MarkdownLayout = mdCfg?.layout ?? 'repo';
  const autoAreas = mdCfg?.auto_areas === true;
  const packageDocsDir = normalizeRelDir(mdCfg?.package_docs_dir ?? DEFAULT_MARKDOWN_PACKAGE_DOCS_DIR) || DEFAULT_MARKDOWN_PACKAGE_DOCS_DIR;
  const genDir = ctx.genDir ?? '';
  const usedCliOutDir = ctx.usedCliOutDir === true;
  const cliOutDir = ctx.cliOutDir ?? '';
  const policy = (ctx.policy ?? DEFAULT_DOC_ROUTING_POLICY) as DocRoutingPolicy<TSource>;

  const autoDerived = deriveAutoCodegenAreas(program);
  const singleOwnsDir = Object.hasOwn(autoDerived, area.areaName) ? autoDerived[area.areaName] : undefined;
  const owning = resolveOwningPackageForArea(area, singleOwnsDir, ctx.toolchain);

  const areaLangExplicit =
    mdCfg?.area_langs !== undefined && Object.hasOwn(mdCfg.area_langs, area.areaName)
      ? normalizeLangTarget(mdCfg.area_langs[area.areaName])
      : undefined;
  const globalLangExplicit =
    mdCfg?.lang !== undefined && mdCfg.lang !== 'auto' ? normalizeLangTarget(mdCfg.lang) : undefined;
  const explicitLang = areaLangExplicit ?? globalLangExplicit;
  const codegenOwnerLang = resolveCodegenOwnerLang(area.areaName, ctx.codegen);
  const projectDefault = normalizeLangTarget(ctx.projectDefaultTarget) ?? 'ts';
  const targetLang = policy.resolveLang(explicitLang, codegenOwnerLang, owning.toolchain, projectDefault);

  const hasExplicitDevArea = mdCfg?.areas !== undefined && Object.hasOwn(mdCfg.areas, area.areaName);
  const hasExplicitUserArea = mdCfg?.user_areas !== undefined && Object.hasOwn(mdCfg.user_areas, area.areaName);

  const devPick = policy.selectOutSource(
    usedCliOutDir,
    hasExplicitDevArea,
    layout,
    autoAreas,
    owning.dir !== undefined,
    singleOwnsDir !== undefined,
    mdCfg?.out_dir !== undefined,
  );
  const userPick = policy.selectOutSource(
    usedCliOutDir,
    hasExplicitUserArea,
    layout,
    autoAreas,
    owning.dir !== undefined,
    singleOwnsDir !== undefined,
    mdCfg?.user_out_dir !== undefined || mdCfg?.out_dir !== undefined,
  );

  const devRoot = OUT_DIR_RESOLVERS[devPick.kind]({
    cliOutDir,
    explicitAreaDir: hasExplicitDevArea ? mdCfg!.areas[area.areaName] : undefined,
    owningPackageDir: owning.dir,
    singleOwnsDir,
    packageDocsDir,
    manifestOutDir: mdCfg?.out_dir,
    genDir,
  });
  const userRoot = OUT_DIR_RESOLVERS[userPick.kind]({
    cliOutDir,
    explicitAreaDir: hasExplicitUserArea ? mdCfg!.user_areas[area.areaName] : undefined,
    owningPackageDir: owning.dir,
    singleOwnsDir,
    packageDocsDir,
    manifestOutDir: mdCfg?.user_out_dir ?? mdCfg?.out_dir,
    genDir,
  });

  const emitDev = audience === 'dev' || audience === 'both';
  const emitUser = audience === 'user' || audience === 'both';
  const devPath = emitDev ? joinRelPath(devRoot, `${area.areaName}.md`) : undefined;
  let userPath: string | undefined;
  if (emitUser) {
    const candidate = joinRelPath(userRoot, `${area.areaName}.md`);
    userPath = devPath !== undefined && candidate === devPath ? joinRelPath(userRoot, `${area.areaName}.user.md`) : candidate;
  }

  return {
    ...(devPath !== undefined ? { devPath } : {}),
    ...(userPath !== undefined ? { userPath } : {}),
    targetLang,
    ...(owning.dir !== undefined ? { owningPackageDir: owning.dir } : {}),
    devSource: devPick.source,
    userSource: userPick.source,
  };
}
