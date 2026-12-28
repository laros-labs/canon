import {
  parseAutoBarrelConfig,
  parseGraphsConfig,
  parseLayersConfig,
  parseWorkspacePackagesConfig,
  type AutoBarrelBoundaryConfig,
  type BoundaryGraphRule,
  type LayerBoundaryRule,
  type WorkspacePackagesBoundaryConfig,
} from './config-boundaries-ergonomics.ts';
import { asStringArray, asTable, assertKnownKeys, parseRuleArray, readTomlScalar, validateBarrelFilename } from './config-sections.ts';
import { CanonConfigError, isTomlTable, type TomlValue } from './toml.ts';

export type {
  AutoBarrelBoundaryConfig,
  BoundaryGraphRule,
  GraphViolation,
  LayerBoundaryRule,
  WorkspacePackageInfo,
  WorkspacePackagesBoundaryConfig,
} from './config-boundaries-ergonomics.ts';

export interface OnlyInBoundaryRule {
  readonly packages: readonly string[];
  readonly folders: readonly string[];
  readonly except?: readonly string[];
}

export interface BannedCallRule {
  readonly folders: readonly string[];
  readonly patterns: readonly string[];
  readonly except?: readonly string[];
}

export interface RequireExtensionsRule {
  readonly folders: readonly string[];
  readonly extensions: readonly string[];
  readonly except: readonly string[];
}

export interface ForbidImportRule {
  readonly folders: readonly string[];
  readonly targets: readonly string[];
  readonly packages: readonly string[];
  readonly except: readonly string[];
  readonly from_areas?: readonly string[];
  readonly to_areas?: readonly string[];
}

export interface NoCyclesBoundaryRule {
  readonly folders: readonly string[];
  readonly except: readonly string[];
}

export interface BarrelBoundaryRule {
  readonly file: string;
  readonly folders: readonly string[];
  readonly except: readonly string[];
}

export interface EnumBranchAllowRule {
  readonly enum: string;
  readonly area?: string;
  readonly folders: readonly string[];
  readonly areas?: readonly string[];
  readonly except: readonly string[];
}

export interface AllowImportRule {
  readonly folders: readonly string[];
  readonly local_only: boolean;
  readonly allow_packages: readonly string[];
  readonly allow_dynamic: boolean;
  readonly except: readonly string[];
  readonly from_areas?: readonly string[];
}

export type GlueRoleConfigKey = 'store' | 'externs' | 'ffi' | 'surface' | 'port' | 'component';

export interface GlueRoleBoundaryRule {
  readonly allow_packages: readonly string[];
}

export type GlueRolesBoundaryConfig = Readonly<Partial<Record<GlueRoleConfigKey, GlueRoleBoundaryRule>>>;

export interface BoundariesConfig {
  readonly siblings_isolated: readonly string[];
  readonly only_in: readonly OnlyInBoundaryRule[];
  readonly banned_calls: readonly BannedCallRule[];
  readonly shared_areas?: readonly string[];
  readonly require_owned?: readonly string[];
  readonly require_extensions?: readonly RequireExtensionsRule[];
  readonly test_location_strict?: boolean;
  readonly forbid_imports?: readonly ForbidImportRule[];
  readonly enum_branch_allow?: readonly EnumBranchAllowRule[];
  readonly allow_imports?: readonly AllowImportRule[];
  readonly glue_roles?: GlueRolesBoundaryConfig;
  readonly no_cycles?: boolean;
  readonly no_cycles_rule?: NoCyclesBoundaryRule;
  readonly barrel?: string;
  readonly barrel_rules?: readonly BarrelBoundaryRule[];
  readonly layers?: readonly LayerBoundaryRule[];
  readonly graphs?: readonly BoundaryGraphRule[];
  readonly workspace_packages?: WorkspacePackagesBoundaryConfig;
  readonly auto_barrel?: AutoBarrelBoundaryConfig;
}

/** Returns true when any boundary policy in `[boundaries]` requires target analysis. */
export function hasConfiguredBoundaries(b: BoundariesConfig): boolean {
  return (
    b.siblings_isolated.length > 0 ||
    b.only_in.length > 0 ||
    b.banned_calls.length > 0 ||
    (b.shared_areas?.length ?? 0) > 0 ||
    (b.require_owned?.length ?? 0) > 0 ||
    (b.require_extensions?.length ?? 0) > 0 ||
    b.test_location_strict === true ||
    (b.forbid_imports?.length ?? 0) > 0 ||
    (b.enum_branch_allow?.length ?? 0) > 0 ||
    (b.allow_imports?.length ?? 0) > 0 ||
    (b.glue_roles !== undefined && Object.keys(b.glue_roles).length > 0) ||
    b.no_cycles === true ||
    b.no_cycles_rule !== undefined ||
    b.barrel !== undefined ||
    (b.barrel_rules?.length ?? 0) > 0 ||
    (b.layers?.length ?? 0) > 0 ||
    (b.graphs?.length ?? 0) > 0 ||
    b.workspace_packages !== undefined ||
    b.auto_barrel !== undefined
  );
}

export const DEFAULT_BOUNDARIES_CONFIG: BoundariesConfig = {
  siblings_isolated: [],
  only_in: [],
  banned_calls: [],
  shared_areas: [],
  require_owned: [],
  require_extensions: [],
  test_location_strict: false,
  forbid_imports: [],
  enum_branch_allow: [],
  allow_imports: [],
  glue_roles: {},
  no_cycles: false,
};

const DEFAULT_REQUIRE_EXTENSIONS: readonly string[] = ['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs', '.json'];
const DEFAULT_EXTENSION_EXCEPT: readonly string[] = ['**/*.tsx', '**/*.jsx'];

const ALLOWED_BOUNDARIES_KEYS = new Set([
  'siblings_isolated',
  'only_in',
  'banned_calls',
  'shared_areas',
  'require_owned',
  'require_extensions',
  'test_location_strict',
  'forbid_imports',
  'enum_branch_allow',
  'allow_imports',
  'glue_roles',
  'no_cycles',
  'barrel',
  'layers',
  'graphs',
  'workspace_packages',
  'auto_barrel',
]);
const ALLOWED_GLUE_ROLE_NAMES = new Set<GlueRoleConfigKey>(['store', 'externs', 'ffi', 'surface', 'port', 'component']);
const ALLOWED_GLUE_ROLE_RULE_KEYS = new Set(['allow_packages']);
const ALLOWED_ONLY_IN_KEYS = new Set(['packages', 'folders', 'except']);
const ALLOWED_BANNED_CALLS_KEYS = new Set(['folders', 'patterns', 'except']);
const ALLOWED_REQUIRE_EXT_KEYS = new Set(['folders', 'extensions', 'except']);
const ALLOWED_FORBID_IMPORTS_KEYS = new Set(['folders', 'targets', 'packages', 'except', 'from_areas', 'to_areas']);
const ALLOWED_ENUM_BRANCH_KEYS = new Set(['enum', 'area', 'folders', 'areas', 'except']);
const ALLOWED_ALLOW_IMPORTS_KEYS = new Set(['folders', 'local_only', 'allow_packages', 'allow_dynamic', 'except', 'from_areas']);
const ALLOWED_NO_CYCLES_KEYS = new Set(['folders', 'except']);
const ALLOWED_BARREL_KEYS = new Set(['file', 'folders', 'except']);

/** Parses and validates the `[boundaries]` section of `canon.toml`. */
function asNonEmptyStringArray(raw: TomlValue | undefined, path: string, def: string[]): readonly string[] {
  const arr = asStringArray(raw, path, def);
  for (let i = 0; i < arr.length; i++) {
    if (arr[i]!.trim() === '') {
      throw new CanonConfigError(`${path}[${i}] must not be empty`);
    }
  }
  return arr;
}

function parseNoCyclesConfig(raw: TomlValue | undefined): { no_cycles: boolean; no_cycles_rule?: NoCyclesBoundaryRule } {
  if (raw === undefined) return { no_cycles: false };
  if (typeof raw === 'boolean') {
    return raw ? { no_cycles: true, no_cycles_rule: { folders: [], except: [] } } : { no_cycles: false };
  }
  if (isTomlTable(raw)) {
    assertKnownKeys(raw, ALLOWED_NO_CYCLES_KEYS, 'boundaries.no_cycles');
    return {
      no_cycles: true,
      no_cycles_rule: {
        folders: asNonEmptyStringArray(raw.folders, 'boundaries.no_cycles.folders', []),
        except: asNonEmptyStringArray(raw.except, 'boundaries.no_cycles.except', []),
      },
    };
  }
  throw new CanonConfigError('Expected "boundaries.no_cycles" to be a boolean or table with { folders?, except? }.');
}

function parseBarrelConfig(raw: TomlValue | undefined): { barrel?: string; barrel_rules?: readonly BarrelBoundaryRule[] } {
  if (raw === undefined) return {};
  if (typeof raw === 'string') {
    const barrel = validateBarrelFilename(raw, 'boundaries.barrel')!;
    return { barrel, barrel_rules: [{ file: barrel, folders: [], except: [] }] };
  }
  const mapOne = (tbl: TomlValue, path: string): BarrelBoundaryRule => {
    const t = asTable(tbl, path);
    assertKnownKeys(t, ALLOWED_BARREL_KEYS, path);
    const file = validateBarrelFilename(t.file, `${path}.file`);
    if (file === undefined) throw new CanonConfigError(`Expected "${path}.file" to be a barrel filename.`);
    return {
      file,
      folders: asNonEmptyStringArray(t.folders, `${path}.folders`, []),
      except: asNonEmptyStringArray(t.except, `${path}.except`, []),
    };
  };
  if (isTomlTable(raw)) {
    const rule = mapOne(raw, 'boundaries.barrel');
    return { barrel: rule.file, barrel_rules: [rule] };
  }
  if (Array.isArray(raw)) {
    if (raw.length === 0) throw new CanonConfigError('Expected "boundaries.barrel" array to be non-empty.');
    const stringFolders: string[] = [];
    const rules: BarrelBoundaryRule[] = [];
    for (let i = 0; i < raw.length; i++) {
      const item = raw[i]!;
      if (typeof item === 'string') {
        if (item.trim() === '') throw new CanonConfigError(`boundaries.barrel[${i}] must not be empty`);
        stringFolders.push(item);
      } else {
        rules.push(mapOne(item, `boundaries.barrel[${i}]`));
      }
    }
    if (stringFolders.length > 0) {
      rules.unshift({ file: 'index.ts', folders: stringFolders, except: [] });
    }
    return { barrel: rules[0]!.file, barrel_rules: rules };
  }
  throw new CanonConfigError(
    'Expected "boundaries.barrel" to be a filename string, array of folder/glob strings, inline table, or array of inline tables.',
  );
}

function parseGlueRolesConfig(raw: TomlValue | undefined): GlueRolesBoundaryConfig {
  if (raw === undefined) return {};
  const tbl = asTable(raw, 'boundaries.glue_roles');
  assertKnownKeys(tbl, ALLOWED_GLUE_ROLE_NAMES, 'boundaries.glue_roles');
  const out: Partial<Record<GlueRoleConfigKey, GlueRoleBoundaryRule>> = {};
  for (const [key, val] of Object.entries(tbl)) {
    const rolePath = `boundaries.glue_roles.${key}`;
    const roleTbl = asTable(val, rolePath);
    assertKnownKeys(roleTbl, ALLOWED_GLUE_ROLE_RULE_KEYS, rolePath);
    out[key as GlueRoleConfigKey] = { allow_packages: asNonEmptyStringArray(roleTbl.allow_packages, `${rolePath}.allow_packages`, []) };
  }
  return out;
}

export function parseBoundariesConfig(rawBoundaries: TomlValue | undefined): BoundariesConfig {
  const bndT = asTable(rawBoundaries, 'boundaries');
  assertKnownKeys(bndT, ALLOWED_BOUNDARIES_KEYS, 'boundaries');
  const ncCfg = parseNoCyclesConfig(bndT.no_cycles);
  const barrelCfg = parseBarrelConfig(bndT.barrel);
  const layers = parseLayersConfig(bndT.layers);
  const graphs = parseGraphsConfig(bndT.graphs);
  const workspacePackages = parseWorkspacePackagesConfig(bndT.workspace_packages);
  const autoBarrel = parseAutoBarrelConfig(bndT.auto_barrel);
  const glueRoles = parseGlueRolesConfig(bndT.glue_roles);
  return {
    siblings_isolated: asNonEmptyStringArray(bndT.siblings_isolated, 'boundaries.siblings_isolated', []),
    only_in: parseRuleArray(bndT.only_in, 'boundaries.only_in', ALLOWED_ONLY_IN_KEYS, (ruleT, p) => {
      const except = ruleT.except !== undefined ? asNonEmptyStringArray(ruleT.except, `${p}.except`, []) : undefined;
      return {
        packages: asNonEmptyStringArray(ruleT.packages, `${p}.packages`, []),
        folders: asNonEmptyStringArray(ruleT.folders, `${p}.folders`, []),
        ...(except !== undefined ? { except } : {}),
      };
    }),
    banned_calls: parseRuleArray(bndT.banned_calls, 'boundaries.banned_calls', ALLOWED_BANNED_CALLS_KEYS, (ruleT, p) => {
      const except = ruleT.except !== undefined ? asNonEmptyStringArray(ruleT.except, `${p}.except`, []) : undefined;
      return {
        folders: asNonEmptyStringArray(ruleT.folders, `${p}.folders`, []),
        patterns: asNonEmptyStringArray(ruleT.patterns, `${p}.patterns`, []),
        ...(except !== undefined ? { except } : {}),
      };
    }),
    shared_areas: asNonEmptyStringArray(bndT.shared_areas, 'boundaries.shared_areas', []),
    require_owned: asNonEmptyStringArray(bndT.require_owned, 'boundaries.require_owned', []),
    require_extensions: parseRuleArray(bndT.require_extensions, 'boundaries.require_extensions', ALLOWED_REQUIRE_EXT_KEYS, (ruleT, p) => {
      const extensions =
        ruleT.extensions !== undefined ? asNonEmptyStringArray(ruleT.extensions, `${p}.extensions`, []) : [...DEFAULT_REQUIRE_EXTENSIONS];
      if (extensions.length === 0) {
        throw new CanonConfigError(`${p}.extensions must not be empty`);
      }
      return {
        folders: asNonEmptyStringArray(ruleT.folders, `${p}.folders`, []),
        extensions,
        except: ruleT.except !== undefined ? asNonEmptyStringArray(ruleT.except, `${p}.except`, []) : [...DEFAULT_EXTENSION_EXCEPT],
      };
    }),
    test_location_strict: readTomlScalar(bndT.test_location_strict, 'boundaries.test_location_strict', 'boolean', false),
    forbid_imports: parseRuleArray(bndT.forbid_imports, 'boundaries.forbid_imports', ALLOWED_FORBID_IMPORTS_KEYS, (ruleT, p) => {
      const folders = asNonEmptyStringArray(ruleT.folders, `${p}.folders`, []);
      const fromAreas = ruleT.from_areas !== undefined ? asNonEmptyStringArray(ruleT.from_areas, `${p}.from_areas`, []) : undefined;
      const toAreas = ruleT.to_areas !== undefined ? asNonEmptyStringArray(ruleT.to_areas, `${p}.to_areas`, []) : undefined;
      if (folders.length === 0 && (fromAreas === undefined || fromAreas.length === 0)) {
        throw new CanonConfigError(`${p} requires non-empty "folders" or "from_areas"`);
      }
      return {
        folders,
        targets: asNonEmptyStringArray(ruleT.targets, `${p}.targets`, []),
        packages: asNonEmptyStringArray(ruleT.packages, `${p}.packages`, []),
        except: asNonEmptyStringArray(ruleT.except, `${p}.except`, []),
        ...(fromAreas !== undefined ? { from_areas: fromAreas } : {}),
        ...(toAreas !== undefined ? { to_areas: toAreas } : {}),
      };
    }),
    enum_branch_allow: parseRuleArray(bndT.enum_branch_allow, 'boundaries.enum_branch_allow', ALLOWED_ENUM_BRANCH_KEYS, (ruleT, p) => {
      const enumName = readTomlScalar(ruleT.enum, `${p}.enum`, 'opt_string');
      if (enumName === undefined || enumName.trim() === '') throw new CanonConfigError(`${p}.enum must be a non-empty string`);
      const area = readTomlScalar(ruleT.area, `${p}.area`, 'opt_string');
      if (area !== undefined && area.trim() === '') throw new CanonConfigError(`${p}.area must not be empty`);
      const folders = asNonEmptyStringArray(ruleT.folders, `${p}.folders`, []);
      const areas = ruleT.areas !== undefined ? asNonEmptyStringArray(ruleT.areas, `${p}.areas`, []) : undefined;
      if (folders.length === 0 && (areas === undefined || areas.length === 0)) {
        throw new CanonConfigError(`${p} requires non-empty "folders" or "areas"`);
      }
      return {
        enum: enumName,
        ...(area !== undefined ? { area } : {}),
        folders,
        ...(areas !== undefined ? { areas } : {}),
        except: asNonEmptyStringArray(ruleT.except, `${p}.except`, []),
      };
    }),
    allow_imports: parseRuleArray(bndT.allow_imports, 'boundaries.allow_imports', ALLOWED_ALLOW_IMPORTS_KEYS, (ruleT, p) => {
      const folders = asNonEmptyStringArray(ruleT.folders, `${p}.folders`, []);
      const fromAreas = ruleT.from_areas !== undefined ? asNonEmptyStringArray(ruleT.from_areas, `${p}.from_areas`, []) : undefined;
      if (folders.length === 0 && (fromAreas === undefined || fromAreas.length === 0)) {
        throw new CanonConfigError(`${p} requires non-empty "folders" or "from_areas"`);
      }
      return {
        folders,
        local_only: readTomlScalar(ruleT.local_only, `${p}.local_only`, 'boolean', false),
        allow_packages: asNonEmptyStringArray(ruleT.allow_packages, `${p}.allow_packages`, []),
        allow_dynamic: readTomlScalar(ruleT.allow_dynamic, `${p}.allow_dynamic`, 'boolean', true),
        except: asNonEmptyStringArray(ruleT.except, `${p}.except`, []),
        ...(fromAreas !== undefined ? { from_areas: fromAreas } : {}),
      };
    }),
    glue_roles: glueRoles,
    no_cycles: ncCfg.no_cycles,
    ...(ncCfg.no_cycles_rule !== undefined ? { no_cycles_rule: ncCfg.no_cycles_rule } : {}),
    ...(barrelCfg.barrel !== undefined ? { barrel: barrelCfg.barrel } : {}),
    ...(barrelCfg.barrel_rules !== undefined ? { barrel_rules: barrelCfg.barrel_rules } : {}),
    ...(layers.length > 0 ? { layers } : {}),
    ...(graphs.length > 0 ? { graphs } : {}),
    ...(workspacePackages !== undefined ? { workspace_packages: workspacePackages } : {}),
    ...(autoBarrel !== undefined ? { auto_barrel: autoBarrel } : {}),
  };
}
