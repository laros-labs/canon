import { memoCase, runCanonCli, withTempDir } from './v089-enum-companions-helpers.ts';

interface JsonDiag {
  readonly code: string;
  readonly file: string;
  readonly span: { readonly start: { readonly line: number; readonly col: number } };
  readonly message: string;
  readonly severity: string;
}

const BASE_TOML = `[project]
spec_version = "0.8"
specs_dir = "specs"
target = "typescript"

[codegen.ts_app]
out_dir = "src/gen"
runtime = "shared"
file_suffix = ".canon.ts"
split = ["types"]
`;

function runWorkspaceCheck(
  prefix: string,
  toml: string,
  specs: Record<string, string>,
  srcFiles: Record<string, string>,
): readonly JsonDiag[] {
  return withTempDir(prefix, { 'canon.toml': toml, ...specs, ...srcFiles }, (dir) => {
    const cg = runCanonCli(dir, ['codegen', '--target', 'ts-app']);
    if (cg.status !== 0) {
      throw new Error(`codegen failed (${cg.status}): ${cg.stderr || cg.stdout}`);
    }
    const chk = runCanonCli(dir, ['check', '--json', '--no-cache']);
    const parsed = JSON.parse(chk.stdout) as JsonDiag[] | { diagnostics?: JsonDiag[] };
    const list = Array.isArray(parsed) ? parsed : (parsed.diagnostics ?? []);
    return list.filter((d) => d.code === 'W525' || d.code === 'W526');
  });
}

function checkW525Cases(caseName: string): boolean {
  if (caseName === 'w525_exact_union_reordered_formatted') {
    const diags = runWorkspaceCheck(
      'w525-exact',
      BASE_TOML,
      {
        'specs/models.canon': `canon 0.8
area models
pub enum FailureCode = authentication | authorization | invalid_request | invalid_response | output_cut | rate_limited | provider_unavailable | transport | unknown
`,
      },
      {
        'src/core/types.ts': `// comment
export type FailureCode = (
  | 'unknown'
  | 'transport'
  | 'authentication'
  | 'authorization'
  | 'invalid_request'
  | 'invalid_response'
  | 'output_cut'
  | 'rate_limited'
  | 'provider_unavailable'
);
`,
      },
    );
    return (
      diags.length === 1 &&
      diags[0]!.code === 'W525' &&
      diags[0]!.file === 'src/core/types.ts' &&
      diags[0]!.span.start.line === 2 &&
      diags[0]!.message.includes('All 9 wire members match') &&
      diags[0]!.message.includes("export type { FailureCode } from '../gen/")
    );
  }

  if (caseName === 'w525_wire_aliases_and_prefix_strip') {
    const toml = `${BASE_TOML}enum_strip_prefix = true\n`;
    const specs = {
      'specs/wire.canon': `canon 0.8
area wire
  codec with { enum_variants: { k_a: "alpha-wire", k_b: "beta-wire", k_c: "gamma-wire" } }
pub enum Kind = k_a | k_b | k_c
pub enum Stage = st_init | st_run | st_done
`,
    };
    const wireHit = runWorkspaceCheck('w525-wire-hit', toml, specs, {
      'src/app.ts': `export type Kind = 'alpha-wire' | 'beta-wire' | 'gamma-wire';
export type Stage = 'init' | 'run' | 'done';
`,
    });
    const rawMiss = runWorkspaceCheck('w525-raw-miss', toml, specs, {
      'src/app.ts': `export type Kind = 'k_a' | 'k_b' | 'k_c';
export type Stage = 'st_init' | 'st_run' | 'st_done';
`,
    });
    return (
      wireHit.length === 2 &&
      wireHit.every((d) => d.code === 'W525') &&
      rawMiss.length === 0
    );
  }

  if (caseName === 'w525_skips_contract_consumers') {
    const diags = runWorkspaceCheck(
      'w525-skip-consume',
      BASE_TOML,
      {
        'specs/models.canon': `canon 0.8\narea models\npub enum FailureCode = auth | rate_limited | unknown\n`,
      },
      {
        'src/use.ts': `import type { FailureCode } from './gen/models.types.canon.ts';
export type { FailureCode } from './gen/models.types.canon.ts';
export type LocalFailure = FailureCode;
type Retryable = Extract<FailureCode, 'rate_limited' | 'unknown'>;
export type { Retryable };
`,
      },
    );
    return diags.length === 0;
  }

  if (caseName === 'w525_skips_small_unrelated_union') {
    const diags = runWorkspaceCheck(
      'w525-small-unrel',
      BASE_TOML,
      {
        'specs/priv.canon': `canon 0.8\narea priv\npub enum PrivacyScope = general | private\n`,
      },
      {
        'src/ui.ts': `export type Visibility = 'general' | 'private';\n`,
      },
    );
    return diags.length === 0;
  }

  if (caseName === 'w525_string_enum_runtime_caveat') {
    const diags = runWorkspaceCheck(
      'w525-enum',
      BASE_TOML,
      {
        'specs/m.canon': `canon 0.8\narea m\npub enum Mode = fast | safe | off\n`,
      },
      {
        'src/mode.ts': `export enum Mode { Fast = 'fast', Safe = 'safe', Off = 'off' }\n`,
      },
    );
    return (
      diags.length === 1 &&
      diags[0]!.code === 'W525' &&
      diags[0]!.message.includes('TypeScript enums have runtime and nominal semantics') &&
      diags[0]!.message.includes('MODE_MEMBERS')
    );
  }

  if (caseName === 'w525_omitted_contract_suggests_pub') {
    const diags = runWorkspaceCheck(
      'w525-omitted',
      `${BASE_TOML}exports = "pub_only"\n`,
      {
        'specs/m.canon': `canon 0.8\narea m\nenum HiddenMode = fast | safe | off\npub enum Live = a | b\n`,
      },
      {
        'src/mode.ts': `export type HiddenMode = 'fast' | 'safe' | 'off';\n`,
      },
    );
    return diags.length === 1 && diags[0]!.code === 'W525' && diags[0]!.message.includes('mark it pub');
  }

  // w525_skips_generated_tests_and_dts
  const diags = runWorkspaceCheck(
    'w525-exempt',
    BASE_TOML,
    {
      'specs/m.canon': `canon 0.8\narea m\npub enum Mode = fast | safe | off\n`,
    },
    {
      'tests/mode.test.ts': `export type Mode = 'fast' | 'safe' | 'off';\nexport const MODES = ['fast', 'safe', 'off'] as const;\n`,
      'src/types.d.ts': `export type Mode = 'fast' | 'safe' | 'off';\n`,
    },
  );
  return diags.length === 0;
}

function checkW526AndSharedCases(caseName: string): boolean {
  if (caseName === 'w526_exact_ordered_replacement') {
    const diags = runWorkspaceCheck(
      'w526-exact',
      BASE_TOML,
      {
        'specs/metior.canon': `canon 0.8
area metior
pub enum AggregateOp = count | sum | min | max | mean | latest | trend
`,
      },
      {
        'src/core/reads/series.ts': `const AGGREGATE_OPS = [
  'count',
  'sum',
  'min',
  'max',
  'mean',
  'latest',
  'trend',
] as const;
`,
      },
    );
    return (
      diags.length === 1 &&
      diags[0]!.code === 'W526' &&
      diags[0]!.span.start.line === 1 &&
      diags[0]!.message.includes('in declaration order') &&
      diags[0]!.message.includes('AGGREGATE_OP_MEMBERS')
    );
  }

  if (caseName === 'w526_typed_satisfies_freeze_variants') {
    const diags = runWorkspaceCheck(
      'w526-variants',
      BASE_TOML,
      {
        'specs/s.canon': `canon 0.8\narea s\npub enum Kind = a | b | c\n`,
      },
      {
        'src/a.ts': `type Value = string;
const KIND_A: readonly Value[] = ['a', 'b', 'c'];
const KIND_B = ['a', 'b', 'c'] satisfies readonly string[];
const KIND_C = Object.freeze(['a', 'b', 'c']);
const KIND_D = (['a', 'b', 'c']) as const;
`,
      },
    );
    return diags.length === 4 && diags.every((d) => d.code === 'W526');
  }

  if (caseName === 'w526_reordered_is_advisory_only') {
    const diags = runWorkspaceCheck(
      'w526-reordered',
      BASE_TOML,
      {
        'specs/s.canon': `canon 0.8\narea s\npub enum Step = first | second | third\n`,
      },
      {
        'src/steps.ts': `export const STEPS = ['third', 'first', 'second'] as const;\n`,
      },
    );
    return (
      diags.length === 1 &&
      diags[0]!.code === 'W526' &&
      diags[0]!.message.includes('different order') &&
      !diags[0]!.message.includes('Generated replacement')
    );
  }

  if (caseName === 'w526_duplicates_partial_superset_ignored') {
    const diags = runWorkspaceCheck(
      'w526-nonmatch',
      BASE_TOML,
      {
        'specs/s.canon': `canon 0.8\narea s\npub enum Role = owner | editor | viewer\n`,
      },
      {
        'src/lists.ts': `const ROLES_DUP = ['owner', 'editor', 'viewer', 'owner'] as const;
const ROLES_PARTIAL = ['owner', 'editor'] as const;
const ROLES_SUPER = ['owner', 'editor', 'viewer', 'guest'] as const;
`,
      },
    );
    return diags.length === 0;
  }

  if (caseName === 'w526_policy_and_contract_typed_ignored') {
    const diags = runWorkspaceCheck(
      'w526-policy',
      BASE_TOML,
      {
        'specs/v.canon': `canon 0.8\narea v\npub enum VaultRole = owner | editor | viewer\n`,
      },
      {
        'src/auth.ts': `import type { VaultRole } from './gen/v.types.canon.ts';
const ALLOWED_ROLES = ['owner', 'editor', 'viewer'] as const;
const TYPED_ROLES = ['owner', 'editor', 'viewer'] satisfies readonly VaultRole[];
const PLAIN_LIST = ['owner', 'editor', 'viewer'] as const;
`,
      },
    );
    return (
      diags.length === 1 &&
      diags[0]!.code === 'W526' &&
      diags[0]!.message.includes('"PLAIN_LIST"') &&
      diags[0]!.message.includes('intentional policy subset')
    );
  }

  if (caseName === 'dupes_allowlist_suppresses_exact_pair_only') {
    const toml = `${BASE_TOML}
[hygiene]
contract_allowlist = ["src/a.ts::ALLOWED_DUP|v::VaultRole"]
`;
    const diags = runWorkspaceCheck(
      'dupes-allow',
      toml,
      {
        'specs/v.canon': `canon 0.8\narea v\npub enum VaultRole = owner | editor | viewer\n`,
      },
      {
        'src/a.ts': `const ALLOWED_DUP = ['owner', 'editor', 'viewer'] as const;
const OTHER_DUP = ['owner', 'editor', 'viewer'] as const;
`,
      },
    );
    return diags.length === 1 && diags[0]!.code === 'W526' && diags[0]!.message.includes('"OTHER_DUP"');
  }

  // dupes_ambiguous_identical_contracts
  const diags = runWorkspaceCheck(
    'dupes-ambig',
    BASE_TOML,
    {
      'specs/a.canon': `canon 0.8\narea a\npub enum FirstKind = alpha | beta | gamma\n`,
      'specs/b.canon': `canon 0.8\narea b\npub enum SecondKind = alpha | beta | gamma\n`,
    },
    {
      'src/x.ts': `export type UnrelatedUnion = 'alpha' | 'beta' | 'gamma';\n`,
    },
  );
  return (
    diags.length === 1 &&
    diags[0]!.code === 'W525' &&
    diags[0]!.message.includes('a::FirstKind') &&
    diags[0]!.message.includes('b::SecondKind') &&
    diags[0]!.message.includes('no single replacement')
  );
}

/** Live dogfood binding evaluating all `TsContractDupCase` W525/W526 scenarios. */
export const liveTsContractDupCase = memoCase((caseName: string): boolean => {
  switch (caseName) {
    case 'w525_exact_union_reordered_formatted':
    case 'w525_wire_aliases_and_prefix_strip':
    case 'w525_skips_contract_consumers':
    case 'w525_skips_small_unrelated_union':
    case 'w525_string_enum_runtime_caveat':
    case 'w525_omitted_contract_suggests_pub':
    case 'w525_skips_generated_tests_and_dts':
      return checkW525Cases(caseName);
    case 'w526_exact_ordered_replacement':
    case 'w526_typed_satisfies_freeze_variants':
    case 'w526_reordered_is_advisory_only':
    case 'w526_duplicates_partial_superset_ignored':
    case 'w526_policy_and_contract_typed_ignored':
    case 'dupes_allowlist_suppresses_exact_pair_only':
    case 'dupes_ambiguous_identical_contracts':
      return checkW526AndSharedCases(caseName);
    default:
      return false;
  }
});
