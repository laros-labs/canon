/**
 * Thin filesystem scanner for workspace toolchain manifests and CLI doc-routing policy wiring.
 *
 * Keeps `src/core/doc-routing.ts` 100% pure while consuming the generated
 * `canon_cli_workspace` routing rules and enums.
 */

import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { join as pathJoin } from 'node:path';
import {
  buildWorkspaceToolchainSnapshot,
  toPosixPath,
  type CoreDocOutRoot,
  type DetectedToolchain,
  type DocRoutingPolicy,
  type MarkdownLangTarget,
  type MarkdownLayout,
  type WorkspaceToolchainSnapshot,
} from '../core/index.ts';
import { resolveAreaDocLang, selectAreaDocOutSource } from './canon_cli_workspace.rules.canon.ts';
import type {
  DocLangChoice,
  DocOutRootSource,
  DocRoutingLayout,
  PackageToolchainKind,
} from './canon_cli_workspace.types.canon.ts';

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'target', '.venv', '.canon', '__pycache__']);
const TOOLCHAIN_FILES = new Set(['package.json', 'tsconfig.json', 'jsconfig.json', 'Cargo.toml', 'pyproject.toml']);

const LANG_TO_ENUM: Readonly<Record<MarkdownLangTarget, DocLangChoice>> = Object.freeze({
  ts: 'lang_choice_ts',
  js: 'lang_choice_js',
  python: 'lang_choice_python',
  rust: 'lang_choice_rust',
});

const ENUM_TO_LANG: Readonly<Record<DocLangChoice, MarkdownLangTarget>> = Object.freeze({
  lang_choice_ts: 'ts',
  lang_choice_js: 'js',
  lang_choice_python: 'python',
  lang_choice_rust: 'rust',
});

const TOOLCHAIN_TO_ENUM: Readonly<Record<DetectedToolchain, PackageToolchainKind>> = Object.freeze({
  none: 'pkg_tool_none',
  cargo: 'pkg_tool_cargo_rust',
  pyproject: 'pkg_tool_pyproject_python',
  tsconfig: 'pkg_tool_tsconfig_ts',
  js_package: 'pkg_tool_js_package',
});

const ENUM_TO_OUT_ROOT: Readonly<Record<DocOutRootSource, CoreDocOutRoot>> = Object.freeze({
  out_src_cli_flag: 'cli_flag',
  out_src_explicit_area_map: 'explicit_area_map',
  out_src_owning_package: 'owning_package',
  out_src_single_owns_code: 'single_owns_code',
  out_src_manifest_out_dir: 'manifest_out_dir',
  out_src_gen_dir: 'gen_dir',
});

const LAYOUT_TO_ENUM: Readonly<Record<MarkdownLayout, DocRoutingLayout>> = Object.freeze({
  repo: 'doc_layout_repo',
  package: 'doc_layout_package',
});

/**
 * Scans `workspaceRoot` and its subdirectories (skipping `node_modules`, `.git`, `dist`,
 * `target`, `.venv`) for polyglot toolchain manifests: `package.json`, `tsconfig.json`,
 * `jsconfig.json`, `Cargo.toml`, and `pyproject.toml`.
 */
export function collectWorkspaceToolchainFiles(workspaceRoot: string): readonly string[] {
  if (!workspaceRoot || !existsSync(workspaceRoot)) return [];
  const found: string[] = [];
  const visitedRealDirs = new Set<string>();

  const walk = (relDir: string): void => {
    const absDir = relDir.length > 0 ? pathJoin(workspaceRoot, relDir) : workspaceRoot;
    let realKey = absDir;
    try {
      realKey = realpathSync(absDir);
    } catch {
      return;
    }
    if (visitedRealDirs.has(realKey)) return;
    visitedRealDirs.add(realKey);

    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(relDir.length > 0 ? `${relDir}/${entry.name}` : entry.name);
      } else if (entry.isFile() && TOOLCHAIN_FILES.has(entry.name)) {
        const rel = relDir.length > 0 ? `${relDir}/${entry.name}` : entry.name;
        found.push(toPosixPath(rel));
      }
    }
  };

  walk('');
  return found.sort();
}

/** Collects and normalizes a workspace toolchain snapshot from disk. */
export function collectWorkspaceToolchainSnapshot(workspaceRoot: string): WorkspaceToolchainSnapshot {
  return buildWorkspaceToolchainSnapshot(collectWorkspaceToolchainFiles(workspaceRoot));
}

const rawDocRoutingPolicy: DocRoutingPolicy<DocOutRootSource> = {
  resolveLang: (explicitLang, codegenOwnerLang, pkgToolchain, projectDefault) => {
    const chosen = resolveAreaDocLang(
      explicitLang !== undefined ? LANG_TO_ENUM[explicitLang] : null,
      codegenOwnerLang !== undefined ? LANG_TO_ENUM[codegenOwnerLang] : null,
      TOOLCHAIN_TO_ENUM[pkgToolchain],
      LANG_TO_ENUM[projectDefault],
    );
    return ENUM_TO_LANG[chosen];
  },
  selectOutSource: (usedCliOutDir, hasExplicitAreaMap, layout, autoAreas, hasOwningPkg, hasSingleOwnsDir, hasManifestOutDir) => {
    const source = selectAreaDocOutSource(
      usedCliOutDir,
      hasExplicitAreaMap,
      LAYOUT_TO_ENUM[layout],
      autoAreas,
      hasOwningPkg,
      hasSingleOwnsDir,
      hasManifestOutDir,
    );
    return { kind: ENUM_TO_OUT_ROOT[source], source };
  },
};

/** Spec-backed {@link DocRoutingPolicy} wired to `canon_cli_workspace` generated grids. */
export const CLI_DOC_ROUTING_POLICY: DocRoutingPolicy<DocOutRootSource> = Object.freeze(rawDocRoutingPolicy);
