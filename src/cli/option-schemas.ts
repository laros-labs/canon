/**
 * Shared CLI option schemas for Canon subcommands.
 *
 * Single source of truth consumed by both `parseCliWithNodeUtil(...)` in each
 * command handler and `workspace-dispatch.ts` when separating value flags from
 * positional file arguments at workspace roots.
 */

export interface CliOptionSpec {
  readonly type: 'boolean' | 'string';
  readonly short?: string;
  readonly multiple?: boolean;
}

export type CliOptionSchema = Readonly<Record<string, CliOptionSpec>>;

/** Options accepted globally across workspace-dispatched commands (`--config`, `-p`/`--member`). */
export const GLOBAL_CLI_OPTIONS = {
  config: { type: 'string' },
  member: { type: 'string', short: 'p', multiple: true },
} as const satisfies CliOptionSchema;

/** Option schema for `canon check`. */
export const CHECK_CLI_OPTIONS = {
  json: { type: 'boolean' },
  draft: { type: 'boolean' },
  codegen: { type: 'boolean' },
  changed: { type: 'boolean' },
  jobs: { type: 'string' },
  profile: { type: 'boolean' },
  'no-cache': { type: 'boolean' },
  ratchet: { type: 'boolean' },
  'ratchet-update': { type: 'boolean' },
  'ratchet-file': { type: 'string' },
  solver: { type: 'string' },
  area: { type: 'string', multiple: true },
  target: { type: 'string', multiple: true },
} as const satisfies CliOptionSchema;

/** Option schema for `canon codegen`. */
export const CODEGEN_CLI_OPTIONS = {
  'out-dir': { type: 'string' },
  area: { type: 'string', multiple: true },
  target: { type: 'string', multiple: true },
  features: { type: 'string', multiple: true },
  audience: { type: 'string' },
  'doc-lang': { type: 'string' },
  emitter: { type: 'string', multiple: true },
  'list-targets': { type: 'boolean' },
  draft: { type: 'boolean' },
  check: { type: 'boolean' },
} as const satisfies CliOptionSchema;

/** Option schema for `canon test`. */
export const TEST_CLI_OPTIONS = {
  json: { type: 'boolean' },
  draft: { type: 'boolean' },
  area: { type: 'string', multiple: true },
  adapter: { type: 'string', multiple: true },
  target: { type: 'string', multiple: true },
  all: { type: 'boolean' },
  runs: { type: 'string' },
  seed: { type: 'string' },
  solver: { type: 'string' },
  concurrency: { type: 'boolean' },
  'replay-witnesses': { type: 'string' },
  'replay-mode': { type: 'string' },
  'port-provider': { type: 'string', multiple: true },
  'coverage-report': { type: 'boolean' },
  coverage: { type: 'boolean' },
  'in-process': { type: 'boolean' },
  'coverage-lcov': { type: 'string' },
  'coverage-ratchet': { type: 'boolean' },
  'coverage-ratchet-update': { type: 'boolean' },
  fuzz: { type: 'boolean' },
  'fuzz-corpus-max': { type: 'string' },
  mutation: { type: 'boolean' },
  'mutation-min': { type: 'string' },
  'mutation-max': { type: 'string' },
  'mutation-timeout': { type: 'string' },
  'ratchet-file': { type: 'string' },
  'witness-cache': { type: 'string' },
  'no-witness-cache': { type: 'boolean' },
  'quiet-warnings': { type: 'boolean' },
} as const satisfies CliOptionSchema;

/** Option schema for `canon fmt`. */
export const FMT_CLI_OPTIONS = {
  check: { type: 'boolean' },
} as const satisfies CliOptionSchema;

/** Option schema for `canon diff`. */
export const DIFF_CLI_OPTIONS = {
  json: { type: 'boolean' },
  strict: { type: 'boolean' },
  target: { type: 'string', multiple: true },
} as const satisfies CliOptionSchema;

/** Option schema for `canon exports`. */
export const EXPORTS_CLI_OPTIONS = {
  file: { type: 'string', multiple: true },
  area: { type: 'string', multiple: true },
  json: { type: 'boolean' },
} as const satisfies CliOptionSchema;

/** Option schema for `canon docs`. */
export const DOCS_CLI_OPTIONS = {
  full: { type: 'boolean' },
  all: { type: 'boolean' },
  list: { type: 'boolean' },
  skill: { type: 'boolean' },
  review: { type: 'boolean' },
} as const satisfies CliOptionSchema;

/** Option schema for `canon skill install`. */
export const SKILL_INSTALL_CLI_OPTIONS = {
  global: { type: 'boolean', short: 'g' },
  'out-dir': { type: 'string' },
} as const satisfies CliOptionSchema;

export const CLI_COMMAND_OPTION_SCHEMAS = {
  check: CHECK_CLI_OPTIONS,
  codegen: CODEGEN_CLI_OPTIONS,
  test: TEST_CLI_OPTIONS,
  fmt: FMT_CLI_OPTIONS,
  diff: DIFF_CLI_OPTIONS,
  exports: EXPORTS_CLI_OPTIONS,
} as const satisfies Readonly<Record<string, CliOptionSchema>>;

export type CliSchemaCommand = keyof typeof CLI_COMMAND_OPTION_SCHEMAS;

function collectStringFlags(schema: CliOptionSchema, out: Set<string>): void {
  for (const [name, spec] of Object.entries(schema)) {
    if (spec.type !== 'string') continue;
    out.add(`--${name}`);
    if (spec.short !== undefined && spec.short.length > 0) {
      out.add(`-${spec.short}`);
    }
  }
}

/**
 * Derives the set of value-taking CLI flags (`--<name>` and `-<short>`) directly
 * from the shared option schemas so workspace dispatch never misclassifies option
 * arguments as positional file paths.
 */
export function deriveCliValueOptionFlags(subcmd?: CliSchemaCommand): ReadonlySet<string> {
  const out = new Set<string>();
  collectStringFlags(GLOBAL_CLI_OPTIONS, out);
  if (subcmd !== undefined) {
    collectStringFlags(CLI_COMMAND_OPTION_SCHEMAS[subcmd], out);
  } else {
    for (const schema of Object.values(CLI_COMMAND_OPTION_SCHEMAS)) {
      collectStringFlags(schema, out);
    }
  }
  return out;
}
