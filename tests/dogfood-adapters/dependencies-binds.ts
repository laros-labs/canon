import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type {
  DepSourceResolution,
  InheritedDepWinner,
} from '../../src/cli/canon_cli.types.canon.ts';
import { computeAreaRuntimeCacheKey } from '../../src/cli/check-cache.ts';
import { loadWorkspaceDependencies } from '../../src/cli/dependencies.ts';
import { hasDependencyLockInvalidation } from '../../src/cli/generated-lock.ts';
import { resolveMemberExtendsConfig } from '../../src/cli/workspace-members.ts';
import type {
  AreaCollisionVerdict,
  AreaOrigin,
  CrossPackageImportVerdict,
  DepCodegenLinkMode,
  DepManifestEntryKind,
  DepManifestEntryVerdict,
  DepSymbolSurface,
} from '../../src/core/canon_core.types.canon.ts';
import { parseDependenciesConfig } from '../../src/core/config-dependencies.ts';
import {
  CanonConfigError,
  DEFAULT_CANON_CONFIG,
  checkProgram,
  parse,
  parseCanonConfig,
  toPosixPath,
  type AreaEnv,
  type CanonConfig,
  type CheckedFileInput,
  type SpecOriginMeta,
} from '../../src/core/index.ts';
import type { TomlValue } from '../../src/core/toml.ts';
import { resolvePyAreaLink } from '../../src/targets/python/codegen/dep-links.ts';
import { resolveRsAreaLink } from '../../src/targets/rust/codegen/dep-links.ts';
import { getDepLinkMode } from '../../src/targets/ts/codegen/dep-external.ts';
import { createMemoProbe, withTempWorkspace } from './probe-helpers.ts';

function parseSpecInput(file: string, source: string): CheckedFileInput {
  const res = parse(source, file, { checkFileName: false });
  if (res.ast === null) {
    throw new Error(`Parse failed for ${file}: ${res.diagnostics.map(d => d.message).join('; ')}`);
  }
  return { file, ast: res.ast };
}

function makeOriginMeta(origin: AreaOrigin, depKey: string, pkgId: string): SpecOriginMeta {
  return origin === 'area_local' ? { origin: 'area_local' } : { origin, depKey, canonicalPackageId: pkgId };
}

function makeAreaEnvStub(origin: AreaOrigin, areaName: string): AreaEnv {
  return { areaName, origin } as AreaEnv;
}

const manifestCache = createMemoProbe((key: string): DepManifestEntryVerdict => {
  const [kind, knStr] = key.split('|') as [DepManifestEntryKind, string];
  const keyNonEmpty = knStr === 'true';
  const entryKey = keyNonEmpty ? 'proto' : '';
  let entryVal: TomlValue;
  switch (kind) {
    case 'dep_entry_version_str':
      entryVal = '^1.0.0';
      break;
    case 'dep_entry_package_table':
      entryVal = { package: '@laros/protocol' };
      break;
    case 'dep_entry_path_table':
      entryVal = { path: '../protocol' };
      break;
    case 'dep_entry_both_pkg_and_path':
      entryVal = { package: '@laros/protocol', path: '../protocol' };
      break;
    case 'dep_entry_empty_source':
      entryVal = { path: '   ' };
      break;
    case 'dep_entry_bad_specs_dir':
      entryVal = { path: '../protocol', specs_dir: '../escape' };
      break;
  }
  try {
    const parsed = parseDependenciesConfig({ [entryKey]: entryVal });
    const entry = parsed[entryKey];
    if (entry === undefined) return 'dep_entry_reject_missing_source';
    return entry.kind === 'package' ? 'dep_entry_ok_package' : 'dep_entry_ok_path';
  } catch (err) {
    if (!(err instanceof CanonConfigError)) throw err;
    const msg = err.message;
    if (msg.includes('not both')) return 'dep_entry_reject_ambiguous';
    if (msg.includes('specs_dir')) return 'dep_entry_reject_specs_dir';
    return 'dep_entry_reject_missing_source';
  }
});

/** Calls live `parseDependenciesConfig` on real TOML manifest table values. */
export function liveValidateDepManifestEntry(
  kind: DepManifestEntryKind,
  keyNonEmpty: boolean,
): DepManifestEntryVerdict {
  return manifestCache(`${kind}|${keyNonEmpty}`);
}

const importCache = createMemoProbe((key: string): CrossPackageImportVerdict => {
  const [consumerOrigin, providerOrigin, samePkgStr, readsStr, surface] = key.split('|') as [
    AreaOrigin,
    AreaOrigin,
    string,
    string,
    DepSymbolSurface,
  ];
  const sameDepPackage = samePkgStr === 'true';
  const isReadsClause = readsStr === 'true';

  const provSpec = `canon 0.9
area prov
pub record PubVal { x: Int }
record PrivVal { x: Int }
pub rule pub_pure(x: Int) -> Int because "Pure." = x + 1
entity Row { id: Int, v: Int }
pub record RowRef { row: Row }
action state_rd(r: Row) = set r.v = r.v + 1
`;
  let consBody: string;
  if (isReadsClause) {
    consBody = `canon 0.9\narea cons\n  reads prov\nrule ok(x: Int) -> Int because "Ok." = x\n`;
  } else {
    switch (surface) {
      case 'dep_sym_pub_value_type':
        consBody = `canon 0.9\narea cons\nuse prov::{ PubVal }\nrule f(v: PubVal) -> Int because "Use pub val." = v.x\n`;
        break;
      case 'dep_sym_pub_pure_callable':
        consBody = `canon 0.9\narea cons\nuse prov::{ pub_pure }\nrule f(x: Int) -> Int because "Use pub rule." = pub_pure(x)\n`;
        break;
      case 'dep_sym_private':
        consBody = `canon 0.9\narea cons\nuse prov::{ PrivVal }\nrule f(v: PrivVal) -> Int because "Use priv." = v.x\n`;
        break;
      case 'dep_sym_stateful_type':
        consBody = `canon 0.9\narea cons\nuse prov::{ RowRef }\nrule f(v: RowRef) -> Int because "Use stateful type." = v.row.v\n`;
        break;
      case 'dep_sym_stateful_callable':
        consBody = `canon 0.9\narea cons\nuse prov::{ state_rd }\nrule f() -> Int because "Use stateful action." = 1\n`;
        break;
    }
  }

  const provFile = '/virtual/prov.canon';
  const consFile = '/virtual/cons.canon';
  const originByFile = new Map<string, SpecOriginMeta>([
    [provFile, makeOriginMeta(providerOrigin, 'prov_pkg', '/pkgs/prov')],
    [consFile, makeOriginMeta(consumerOrigin, sameDepPackage ? 'prov_pkg' : 'cons_pkg', sameDepPackage ? '/pkgs/prov' : '/pkgs/cons')],
  ]);
  const res = checkProgram([parseSpecInput(provFile, provSpec), parseSpecInput(consFile, consBody)], { originByFile });
  const msgs = res.diagnostics.filter(d => d.severity === 'error').map(d => d.message);
  if (msgs.some(m => m.includes('cannot reference transitive dependency') || m.includes('cannot reference local area'))) {
    return 'dep_reject_transitive_not_direct';
  }
  if (msgs.some(m => m.includes('cannot declare "reads'))) return 'dep_reject_reads_clause';
  if (msgs.some(m => m.includes('private symbol'))) return 'dep_reject_private_symbol';
  if (msgs.some(m => m.includes('stateful symbol'))) return 'dep_reject_stateful_surface';
  return 'dep_import_ok';
});

/** Calls live `checkProgram` with real `originByFile` metadata for cross-package import enforcement. */
export function liveCrossPackageImportPolicy(
  consumerOrigin: AreaOrigin,
  providerOrigin: AreaOrigin,
  sameDepPackage: boolean,
  isReadsClause: boolean,
  surface: DepSymbolSurface,
): CrossPackageImportVerdict {
  return importCache(`${consumerOrigin}|${providerOrigin}|${sameDepPackage}|${isReadsClause}|${surface}`);
}

const collisionCache = createMemoProbe((key: string): AreaCollisionVerdict => {
  const [existingOrigin, incomingOrigin, samePkgStr] = key.split('|') as [AreaOrigin, AreaOrigin, string];
  const samePkg = samePkgStr === 'true';
  const spec = `canon 0.9\narea shared\npub record V { x: Int }\n`;
  const f1 = '/virtual/a/shared.canon';
  const f2 = '/virtual/b/shared.canon';
  const originByFile = new Map<string, SpecOriginMeta>([
    [f1, makeOriginMeta(existingOrigin, 'pkg_a', '/pkgs/a')],
    [f2, makeOriginMeta(incomingOrigin, samePkg ? 'pkg_a' : 'pkg_b', samePkg ? '/pkgs/a' : '/pkgs/b')],
  ]);
  const res = checkProgram([parseSpecInput(f1, spec), parseSpecInput(f2, spec)], { originByFile });
  const e202 = res.diagnostics.filter(d => d.code === 'E202').map(d => d.message);
  if (e202.length === 0) return 'area_collision_none';
  if (e202.some(m => m.includes('distinct dependency packages'))) return 'area_collision_dep_vs_dep';
  return 'area_collision_local_vs_dep';
});

/** Calls live `checkProgram` with real `originByFile` metadata for duplicate area collision checks. */
export function liveAreaOriginCollision(
  existingOrigin: AreaOrigin,
  incomingOrigin: AreaOrigin,
  sameCanonicalPackage: boolean,
): AreaCollisionVerdict {
  return collisionCache(`${existingOrigin}|${incomingOrigin}|${sameCanonicalPackage}`);
}

/** Calls live TS, Python, and Rust link-mode resolvers and verifies target agreement. */
export function liveDepCodegenLinkMode(
  origin: AreaOrigin,
  hasTargetImportMapping: boolean,
): DepCodegenLinkMode {
  const area = makeAreaEnvStub(origin, 'ext_proto');
  const program = { areas: new Map([['ext_proto', area]]) } as unknown as Parameters<typeof resolvePyAreaLink>[1];
  const imports = hasTargetImportMapping ? { ext_proto: '@laros/protocol/gen' } : undefined;
  const tsMode = getDepLinkMode(area, imports);
  const pyMode = resolvePyAreaLink('ext_proto', program, imports).mode;
  const rsMode = resolveRsAreaLink('ext_proto', program, imports).mode;
  if (tsMode !== pyMode || tsMode !== rsMode) {
    throw new Error(`Target link-mode mismatch for (${origin}, ${hasTargetImportMapping}): ts=${tsMode}, py=${pyMode}, rs=${rsMode}`);
  }
  return tsMode;
}

const resolvePkgCache = createMemoProbe((key: string): DepSourceResolution => {
  const [cycS, exS, hoS, oexS, hmS, mexS, dexS] = key.split('|');
  const inActiveStack = cycS === 'true';
  const dirExists = exS === 'true';
  const hasOverrideSpecsDir = hoS === 'true';
  const overrideDirExists = oexS === 'true';
  const hasDepManifest = hmS === 'true';
  const manifestSpecsDirExists = mexS === 'true';
  const defaultSpecsDirExists = dexS === 'true';

  return withTempWorkspace('dep-res', {}, dir => {
    const depDir = join(dir, 'dep');
    if (inActiveStack && dirExists) {
      const wsToml = `[dependencies]\nself_dep = { path = "." }\n`;
      writeFileSync(join(dir, 'canon.toml'), wsToml, 'utf8');
      const cfg = parseCanonConfig(wsToml);
      const res = loadWorkspaceDependencies(cfg, dir);
      if (!res.ok && res.error.includes('Cyclic [dependencies]')) return 'dep_res_reject_cycle';
      throw new Error(`Unexpected cycle result: ${JSON.stringify(res)}`);
    }
    const specText = `canon 0.9\narea p\npub record V { x: Int }\n`;
    if (dirExists) {
      mkdirSync(depDir, { recursive: true });
      if (hasDepManifest) {
        writeFileSync(join(depDir, 'canon.toml'), `[project]\nspecs_dir = "manifest_specs"\n`, 'utf8');
        if (manifestSpecsDirExists) {
          mkdirSync(join(depDir, 'manifest_specs'), { recursive: true });
          writeFileSync(join(depDir, 'manifest_specs', 'p.canon'), specText, 'utf8');
        }
      }
      if (overrideDirExists) {
        mkdirSync(join(depDir, 'override_specs'), { recursive: true });
        writeFileSync(join(depDir, 'override_specs', 'p.canon'), specText, 'utf8');
      }
      if (defaultSpecsDirExists) {
        mkdirSync(join(depDir, 'specs'), { recursive: true });
        writeFileSync(join(depDir, 'specs', 'p.canon'), specText, 'utf8');
      }
    }
    const depSpec = hasOverrideSpecsDir ? `{ path = "./dep", specs_dir = "override_specs" }` : `{ path = "./dep" }`;
    const cfg: CanonConfig = parseCanonConfig(`[dependencies]\np = ${depSpec}\n`);
    const res = loadWorkspaceDependencies(cfg, dir);
    if (!res.ok) {
      if (res.error.includes('Cyclic [dependencies]')) return 'dep_res_reject_cycle';
      if (res.error.includes('could not be resolved')) return 'dep_res_reject_not_found';
      if (res.error.includes('missing specs directory')) return 'dep_res_reject_missing_specs_dir';
      throw new Error(`Unexpected dep resolution error: ${res.error}`);
    }
    const file = res.files[0]?.file ?? '';
    if (file.includes('/override_specs/')) return 'dep_res_override_specs_dir';
    if (file.includes('/manifest_specs/')) return 'dep_res_manifest_specs_dir';
    if (file.includes('/specs/')) return 'dep_res_default_specs_dir';
    throw new Error(`Unexpected resolved file path: ${file}`);
  });
});

/** Creates real temp fixtures and invokes live `loadWorkspaceDependencies`. */
export function liveResolveDepPackageDir(
  inActiveStack: boolean,
  dirExists: boolean,
  hasOverrideSpecsDir: boolean,
  overrideDirExists: boolean,
  hasDepManifest: boolean,
  manifestSpecsDirExists: boolean,
  defaultSpecsDirExists: boolean,
): DepSourceResolution {
  return resolvePkgCache(
    `${inActiveStack}|${dirExists}|${hasOverrideSpecsDir}|${overrideDirExists}|${hasDepManifest}|${manifestSpecsDirExists}|${defaultSpecsDirExists}`,
  );
}

const inheritCache = createMemoProbe((key: string): InheritedDepWinner => {
  const [extS, rS, mS] = key.split('|');
  const extendsActive = extS === 'true';
  const inRoot = rS === 'true';
  const inMember = mS === 'true';
  const rootToml = `[workspace]\nmembers = ["packages/*"]\n${inRoot ? '[dependencies]\nproto = { path = "../root-proto" }\n' : ''}`;
  const memberToml = `${extendsActive ? 'extends = "//"\n' : ''}[project]\nspecs_dir = "specs"\n${inMember ? '[dependencies]\nproto = { path = "../member-proto" }\n' : ''}`;
  return withTempWorkspace(
    'dep-inh',
    { 'canon.toml': rootToml, 'packages/a/canon.toml': memberToml },
    dir => {
      const res = resolveMemberExtendsConfig(join(dir, 'packages/a/canon.toml'), memberToml);
      if (!res.ok) throw new Error(res.error);
      const src = res.config.dependencies?.proto?.source;
      if (src === '../member-proto') return 'dep_win_member';
      if (src === '../root-proto') return 'dep_win_root';
      return 'dep_win_none';
    },
  );
});

/** Calls live `resolveMemberExtendsConfig` with real root and member manifests. */
export function liveResolveInheritedDepEntry(
  extendsActive: boolean,
  inRoot: boolean,
  inMember: boolean,
): InheritedDepWinner {
  return inheritCache(`${extendsActive}|${inRoot}|${inMember}`);
}

const invCache = createMemoProbe((key: string): boolean => {
  const [scS, ccS, ucS] = key.split('|');
  const depSpecChanged = scS === 'true';
  const depManifestCodecChanged = ccS === 'true';
  const depUnrelatedFileChanged = ucS === 'true';

  return withTempWorkspace(
    'dep-inv',
    {
      'dep/canon.toml': `[project]\nspecs_dir = "specs"\n[codec]\ntemporal = "iso_string"\n`,
      'dep/specs/proto.canon': `canon 0.9\narea proto\npub record Msg { id: Int }\n`,
      'dep/README.md': `# v1\n`,
      'consumer/specs/app.canon': `canon 0.9\narea app\nuse proto::{ Msg }\nrule f(m: Msg) -> Int because "Id." = m.id\n`,
    },
    dir => {
      const consumerDir = join(dir, 'consumer');
      const cfg: CanonConfig = { ...DEFAULT_CANON_CONFIG, dependencies: parseDependenciesConfig({ proto: { path: '../dep' } }) };
      const before = loadWorkspaceDependencies(cfg, consumerDir);
      if (!before.ok) throw new Error(before.error);

      const appFile = toPosixPath(resolve(consumerDir, 'specs/app.canon'));
      const appAst = parse(
        `canon 0.9\narea app\nuse proto::{ Msg }\nrule f(m: Msg) -> Int because "Id." = m.id\n`,
        appFile,
        { checkFileName: false },
      ).ast!;
      const checked = checkProgram([...before.checkedSpecs, { file: appFile, ast: appAst }], { originByFile: before.originByFile });
      if (!checked.program) throw new Error('checkProgram failed in dep-inv probe');
      const appArea = checked.program.areas.get('app')!;
      const contents = new Map<string, string>([...before.contents, [appFile, '']]);
      const keyBefore = computeAreaRuntimeCacheKey(appArea, checked.program, contents, false, false, before.depDigestInputs);

      if (depSpecChanged) {
        writeFileSync(join(dir, 'dep/specs/proto.canon'), `canon 0.9\narea proto\npub record Msg { id: Int, tag: String }\n`, 'utf8');
      }
      if (depManifestCodecChanged) {
        writeFileSync(join(dir, 'dep/canon.toml'), `[project]\nspecs_dir = "specs"\n[codec]\ntemporal = "epoch_ms"\n`, 'utf8');
      }
      if (depUnrelatedFileChanged) {
        writeFileSync(join(dir, 'dep/README.md'), `# v2 unrelated\n`, 'utf8');
      }

      const after = loadWorkspaceDependencies(cfg, consumerDir);
      if (!after.ok) throw new Error(after.error);
      const keyAfter = computeAreaRuntimeCacheKey(appArea, checked.program, contents, false, false, after.depDigestInputs);
      const cacheChanged = keyBefore !== keyAfter;
      const lockChanged = hasDependencyLockInvalidation(before.depDigestInputs, after.depDigestInputs);
      if (cacheChanged !== lockChanged) {
        throw new Error(`Cache/lock invalidation mismatch: cacheChanged=${cacheChanged}, lockChanged=${lockChanged}`);
      }
      return cacheChanged;
    },
  );
});

/** Invokes live `loadWorkspaceDependencies`, `computeAreaRuntimeCacheKey`, and `hasDependencyLockInvalidation`. */
export function liveDepMutationInvalidation(
  depSpecChanged: boolean,
  depManifestCodecChanged: boolean,
  depUnrelatedFileChanged: boolean,
): boolean {
  return invCache(`${depSpecChanged}|${depManifestCodecChanged}|${depUnrelatedFileChanged}`);
}
