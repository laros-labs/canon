import {
  asStringArray,
  asTable,
  assertKnownKeys,
  parseRuleArray,
  readTomlScalar,
  validateBarrelFilename,
} from './config-sections.ts';
import { CanonConfigError, type TomlValue } from './toml.ts';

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
}

export interface BoundariesConfig {
  readonly siblings_isolated: readonly string[];
  readonly only_in: readonly OnlyInBoundaryRule[];
  readonly banned_calls: readonly BannedCallRule[];
  readonly shared_areas?: readonly string[];
  readonly require_owned?: readonly string[];
  readonly require_extensions?: readonly RequireExtensionsRule[];
  readonly test_location_strict?: boolean;
  readonly forbid_imports?: readonly ForbidImportRule[];
  readonly no_cycles?: boolean;
  readonly barrel?: string;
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
    b.no_cycles === true ||
    b.barrel !== undefined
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
  'no_cycles',
  'barrel',
]);
const ALLOWED_ONLY_IN_KEYS = new Set(['packages', 'folders', 'except']);
const ALLOWED_BANNED_CALLS_KEYS = new Set(['folders', 'patterns', 'except']);
const ALLOWED_REQUIRE_EXT_KEYS = new Set(['folders', 'extensions', 'except']);
const ALLOWED_FORBID_IMPORTS_KEYS = new Set(['folders', 'targets', 'packages', 'except']);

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

export function parseBoundariesConfig(rawBoundaries: TomlValue | undefined): BoundariesConfig {
  const bndT = asTable(rawBoundaries, 'boundaries');
  assertKnownKeys(bndT, ALLOWED_BOUNDARIES_KEYS, 'boundaries');
  const barrel = validateBarrelFilename(bndT.barrel);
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
        ruleT.extensions !== undefined
          ? asNonEmptyStringArray(ruleT.extensions, `${p}.extensions`, [])
          : [...DEFAULT_REQUIRE_EXTENSIONS];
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
    forbid_imports: parseRuleArray(bndT.forbid_imports, 'boundaries.forbid_imports', ALLOWED_FORBID_IMPORTS_KEYS, (ruleT, p) => ({
      folders: asNonEmptyStringArray(ruleT.folders, `${p}.folders`, []),
      targets: asNonEmptyStringArray(ruleT.targets, `${p}.targets`, []),
      packages: asNonEmptyStringArray(ruleT.packages, `${p}.packages`, []),
      except: asNonEmptyStringArray(ruleT.except, `${p}.except`, []),
    })),
    no_cycles: readTomlScalar(bndT.no_cycles, 'boundaries.no_cycles', 'boolean', false),
    ...(barrel !== undefined ? { barrel } : {}),
  };
}
