/**
 * Zero-dependency `canon.toml` manifest parser & configuration schema.
 *
 * Pure module (zero `node:` / `bun:` imports) so core tools, target plugins,
 * diff, and hooks share a single strongly-typed manifest contract.
 */

export interface ProjectConfig {
  readonly spec_version: string;
  readonly specs_dir: string;
  readonly gen_dir: string;
  readonly target: string;
  readonly tsconfig: string;
  readonly test_runner: 'bun' | 'vitest' | 'node';
  readonly locales: readonly string[];
}

export interface AdapterVerificationConfig {
  readonly fc_runs?: number;
  readonly fc_max_steps?: number;
}

export interface VerificationConfig {
  readonly default_bound: number;
  readonly alloy_steps: string;
  readonly alloy_int_bitwidth: number;
  readonly alloy_jar: string;
  readonly alloy_solver: 'sat4j' | 'minisat';
  readonly z3_timeout_ms: number;
  readonly fc_runs: number;
  readonly fc_max_steps: number;
  readonly max_parallel_slots: number;
  readonly adapters: Readonly<Record<string, AdapterVerificationConfig>>;
}

export interface OnlyInBoundaryRule {
  readonly packages: readonly string[];
  readonly folders: readonly string[];
}

export interface BannedCallRule {
  readonly folders: readonly string[];
  readonly patterns: readonly string[];
}

export interface BoundariesConfig {
  readonly siblings_isolated: readonly string[];
  readonly only_in: readonly OnlyInBoundaryRule[];
  readonly banned_calls: readonly BannedCallRule[];
}

export interface HygieneConfig {
  readonly max_code_lines?: number;
  readonly max_test_lines?: number;
  readonly test_patterns: readonly string[];
  readonly scan_secrets: boolean;
}

export interface GovernanceConfig {
  readonly enabled: boolean;
  readonly require_decisions: boolean;
  readonly verify_cmd?: string;
  readonly max_hook_output_lines?: number;
}

export interface CanonConfig {
  readonly project: ProjectConfig;
  readonly code_areas: Readonly<Record<string, readonly string[]>>;
  readonly verification: VerificationConfig;
  readonly boundaries: BoundariesConfig;
  readonly hygiene: HygieneConfig;
  readonly governance: GovernanceConfig;
}

export const DEFAULT_CANON_CONFIG: CanonConfig = {
  project: {
    spec_version: '0.5',
    specs_dir: 'specs',
    gen_dir: 'tests/.canon-gen',
    target: 'typescript',
    tsconfig: 'tsconfig.json',
    test_runner: 'bun',
    locales: ['en'],
  },
  code_areas: {},
  verification: {
    default_bound: 3,
    alloy_steps: '1..6',
    alloy_int_bitwidth: 6,
    alloy_jar: '/opt/alloy/org.alloytools.alloy.dist.jar',
    alloy_solver: 'sat4j',
    z3_timeout_ms: 5000,
    fc_runs: 200,
    fc_max_steps: 30,
    max_parallel_slots: 2,
    adapters: {},
  },
  boundaries: {
    siblings_isolated: [],
    only_in: [],
    banned_calls: [],
  },
  hygiene: {
    test_patterns: ['tests/', '*.test.ts', '*.spec.ts', '.test.', '.spec.', '__tests__/'],
    scan_secrets: false,
  },
  governance: {
    enabled: false,
    require_decisions: false,
  },
};

export class CanonConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CanonConfigError';
  }
}

class TomlFloatValue {
  readonly value: number;
  constructor(value: number) {
    this.value = value;
  }
}

type TomlValue = string | number | TomlFloatValue | boolean | readonly TomlValue[] | TomlTable;
type TomlTable = { [key: string]: TomlValue };

class TomlParser {
  private pos = 0;
  private line = 1;
  private readonly src: string;

  constructor(source: string) {
    this.src = source.startsWith('\uFEFF') ? source.slice(1) : source;
  }

  parseDocument(): TomlTable {
    const root = Object.create(null) as TomlTable;
    let currentTable: TomlTable = root;
    const seenHeaders = new Set<string>();

    while (!this.eof()) {
      this.skipWhitespaceAndComments(true);
      if (this.eof()) break;

      const ch = this.peek();
      if (ch === '[') {
        const headerPath = this.parseTableHeader();
        const headerKey = headerPath.join('.');
        if (seenHeaders.has(headerKey)) {
          throw new CanonConfigError(`Duplicate TOML table header "[${headerKey}]" on line ${this.line}.`);
        }
        seenHeaders.add(headerKey);
        currentTable = this.ensureTable(root, headerPath);
        this.skipLineRest();
        continue;
      }

      const keyPath = this.parseKeyPath();
      this.skipSpaces();
      this.expectChar('=');
      this.skipSpaces();
      const value = this.parseValue();
      this.assignKeyPath(currentTable, keyPath, value);
      this.skipLineRest();
    }

    return root;
  }

  private eof(): boolean {
    return this.pos >= this.src.length;
  }

  private peek(offset = 0): string {
    return this.src[this.pos + offset] ?? '';
  }

  private advance(): string {
    const ch = this.src[this.pos] ?? '';
    this.pos++;
    if (ch === '\n') this.line++;
    return ch;
  }

  private expectChar(expected: string): void {
    if (this.peek() !== expected) {
      throw new CanonConfigError(
        `Invalid TOML on line ${this.line}: expected "${expected}", got "${this.peek() || 'EOF'}".`,
      );
    }
    this.advance();
  }

  private skipSpaces(): void {
    while (!this.eof()) {
      const ch = this.peek();
      if (ch === ' ' || ch === '\t') {
        this.advance();
      } else {
        break;
      }
    }
  }

  private skipWhitespaceAndComments(skipNewlines: boolean): void {
    while (!this.eof()) {
      const ch = this.peek();
      if (ch === ' ' || ch === '\t' || (skipNewlines && (ch === '\n' || ch === '\r'))) {
        this.advance();
      } else if (ch === '#') {
        while (!this.eof() && this.peek() !== '\n') {
          this.advance();
        }
      } else {
        break;
      }
    }
  }

  private skipLineRest(): void {
    this.skipSpaces();
    if (this.peek() === '#') {
      while (!this.eof() && this.peek() !== '\n') this.advance();
    }
    if (this.eof()) return;
    if (this.peek() === '\r') this.advance();
    if (this.peek() === '\n') {
      this.advance();
      return;
    }
    throw new CanonConfigError(
      `Invalid TOML on line ${this.line}: unexpected trailing token "${this.peek()}".`,
    );
  }

  private parseTableHeader(): string[] {
    this.expectChar('[');
    if (this.peek() === '[') {
      throw new CanonConfigError(`Invalid TOML on line ${this.line}: array-of-tables [[...]] is not needed or supported; use key = [{ ... }].`);
    }
    const path = this.parseKeyPath();
    this.skipSpaces();
    this.expectChar(']');
    return path;
  }

  private parseKeyPath(): string[] {
    const parts: string[] = [];
    while (true) {
      this.skipSpaces();
      parts.push(this.parseKeySegment());
      this.skipSpaces();
      if (this.peek() === '.') {
        this.advance();
        continue;
      }
      break;
    }
    return parts;
  }

  private parseKeySegment(): string {
    const ch = this.peek();
    if (ch === '"') return this.parseBasicString();
    if (ch === "'") return this.parseLiteralString();
    const start = this.pos;
    while (!this.eof() && /[A-Za-z0-9_-]/.test(this.peek())) {
      this.advance();
    }
    const key = this.src.slice(start, this.pos);
    if (key.length === 0) {
      throw new CanonConfigError(`Invalid TOML on line ${this.line}: expected key identifier.`);
    }
    return key;
  }

  private parseValue(): TomlValue {
    this.skipSpaces();
    const ch = this.peek();
    if (ch === '"') return this.parseBasicString();
    if (ch === "'") return this.parseLiteralString();
    if (ch === '[') return this.parseArray();
    if (ch === '{') return this.parseInlineTable();

    const startLine = this.line;
    const start = this.pos;
    while (!this.eof() && !/[\s,\]}#]/.test(this.peek())) {
      this.advance();
    }
    const raw = this.src.slice(start, this.pos);
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    if (/^[+-]?(?:0|[1-9](?:_?[0-9])*)$/.test(raw)) {
      const n = Number(raw.replace(/_/g, ''));
      if (!Number.isSafeInteger(n)) {
        throw new CanonConfigError(`Invalid TOML on line ${startLine}: unsafe integer "${raw}".`);
      }
      return n;
    }
    if (/^[+-]?(?:0|[1-9](?:_?[0-9])*)\.[0-9](?:_?[0-9])*$/.test(raw)) {
      return new TomlFloatValue(Number(raw.replace(/_/g, '')));
    }
    throw new CanonConfigError(`Invalid TOML value "${raw || this.peek()}" on line ${startLine}.`);
  }

  private parseBasicString(): string {
    const startLine = this.line;
    this.expectChar('"');
    let out = '';
    while (!this.eof()) {
      const ch = this.advance();
      if (ch === '"') return out;
      if (ch === '\n') {
        throw new CanonConfigError(`Unterminated string on line ${startLine}.`);
      }
      if (ch === '\\') {
        if (this.eof()) {
          throw new CanonConfigError(`Unterminated escape sequence on line ${startLine}.`);
        }
        const esc = this.advance();
        switch (esc) {
          case '"':
            out += '"';
            break;
          case '\\':
            out += '\\';
            break;
          case 'n':
            out += '\n';
            break;
          case 'r':
            out += '\r';
            break;
          case 't':
            out += '\t';
            break;
          default:
            throw new CanonConfigError(`Unsupported escape "\\${esc}" in TOML string on line ${startLine}.`);
        }
      } else {
        out += ch;
      }
    }
    throw new CanonConfigError(`Unterminated string starting on line ${startLine}.`);
  }

  private parseLiteralString(): string {
    const startLine = this.line;
    this.expectChar("'");
    let out = '';
    while (!this.eof()) {
      const ch = this.advance();
      if (ch === "'") return out;
      if (ch === '\n') {
        throw new CanonConfigError(`Unterminated literal string on line ${startLine}.`);
      }
      out += ch;
    }
    throw new CanonConfigError(`Unterminated literal string starting on line ${startLine}.`);
  }

  private parseArray(): readonly TomlValue[] {
    const items: TomlValue[] = [];
    this.expectChar('[');
    while (true) {
      this.skipWhitespaceAndComments(true);
      if (this.eof()) {
        throw new CanonConfigError(`Unterminated TOML array on line ${this.line}.`);
      }
      if (this.peek() === ']') {
        this.advance();
        return items;
      }
      items.push(this.parseValue());
      this.skipWhitespaceAndComments(true);
      if (this.peek() === ',') {
        this.advance();
        continue;
      }
      if (this.peek() === ']') {
        this.advance();
        return items;
      }
      throw new CanonConfigError(
        `Invalid TOML array on line ${this.line}: expected "," or "]".`,
      );
    }
  }

  private parseInlineTable(): TomlTable {
    const obj = Object.create(null) as TomlTable;
    this.expectChar('{');
    while (true) {
      this.skipWhitespaceAndComments(true);
      if (this.eof()) {
        throw new CanonConfigError(`Unterminated TOML inline table on line ${this.line}.`);
      }
      if (this.peek() === '}') {
        this.advance();
        return obj;
      }
      const keyPath = this.parseKeyPath();
      this.skipSpaces();
      this.expectChar('=');
      this.skipSpaces();
      const val = this.parseValue();
      this.assignKeyPath(obj, keyPath, val);
      this.skipWhitespaceAndComments(true);
      if (this.peek() === ',') {
        this.advance();
        continue;
      }
      if (this.peek() === '}') {
        this.advance();
        return obj;
      }
      throw new CanonConfigError(
        `Invalid TOML inline table on line ${this.line}: expected "," or "}".`,
      );
    }
  }

  private assertSafeKey(seg: string, path: readonly string[]): void {
    if (seg === '__proto__' || seg === 'constructor' || seg === 'prototype') {
      throw new CanonConfigError(`Unsafe TOML key segment "${seg}" in "${path.join('.')}".`);
    }
  }

  private ensureTable(root: TomlTable, path: readonly string[]): TomlTable {
    let cur = root;
    for (const seg of path) {
      this.assertSafeKey(seg, path);
      const existing = Object.hasOwn(cur, seg) ? cur[seg] : undefined;
      if (existing === undefined) {
        const next = Object.create(null) as TomlTable;
        cur[seg] = next;
        cur = next;
      } else if (isTomlTable(existing)) {
        cur = existing;
      } else {
        throw new CanonConfigError(`TOML key "${path.join('.')}" conflicts with a non-table value.`);
      }
    }
    return cur;
  }

  private assignKeyPath(root: TomlTable, path: readonly string[], value: TomlValue): void {
    let cur = root;
    for (let i = 0; i < path.length - 1; i++) {
      const seg = path[i]!;
      this.assertSafeKey(seg, path);
      const existing = Object.hasOwn(cur, seg) ? cur[seg] : undefined;
      if (existing === undefined) {
        const next = Object.create(null) as TomlTable;
        cur[seg] = next;
        cur = next;
      } else if (isTomlTable(existing)) {
        cur = existing;
      } else {
        throw new CanonConfigError(`TOML dotted key "${path.join('.')}" conflicts with non-table.`);
      }
    }
    const leaf = path[path.length - 1]!;
    this.assertSafeKey(leaf, path);
    if (Object.hasOwn(cur, leaf)) {
      throw new CanonConfigError(`Duplicate TOML key "${path.join('.')}".`);
    }
    cur[leaf] = value;
  }
}

function isTomlTable(val: TomlValue | undefined): val is TomlTable {
  return (
    typeof val === 'object' &&
    val !== null &&
    !Array.isArray(val) &&
    !(val instanceof TomlFloatValue)
  );
}

function asTable(val: TomlValue | undefined, name: string): TomlTable {
  if (val === undefined) return {};
  if (!isTomlTable(val)) {
    throw new CanonConfigError(`Expected [${name}] to be a TOML table.`);
  }
  return val;
}

function asString(val: TomlValue | undefined, path: string, fallback: string): string {
  if (val === undefined) return fallback;
  if (typeof val !== 'string') throw new CanonConfigError(`Expected "${path}" to be a string.`);
  return val;
}

function asOptionalString(val: TomlValue | undefined, path: string): string | undefined {
  if (val === undefined) return undefined;
  if (typeof val !== 'string') throw new CanonConfigError(`Expected "${path}" to be a string.`);
  return val;
}

function asBoolean(val: TomlValue | undefined, path: string, fallback: boolean): boolean {
  if (val === undefined) return fallback;
  if (typeof val !== 'boolean') throw new CanonConfigError(`Expected "${path}" to be a boolean.`);
  return val;
}

function asPosInt(val: TomlValue | undefined, path: string, fallback: number): number {
  if (val === undefined) return fallback;
  if (typeof val !== 'number' || !Number.isInteger(val) || val < 1) {
    throw new CanonConfigError(`Expected "${path}" to be a positive integer.`);
  }
  return val;
}

function asOptionalPosInt(val: TomlValue | undefined, path: string): number | undefined {
  if (val === undefined) return undefined;
  if (typeof val !== 'number' || !Number.isInteger(val) || val < 1) {
    throw new CanonConfigError(`Expected "${path}" to be a positive integer.`);
  }
  return val;
}

function asStringArray(
  val: TomlValue | undefined,
  path: string,
  fallback: readonly string[],
): readonly string[] {
  if (val === undefined) return fallback;
  if (!Array.isArray(val) || val.some((x) => typeof x !== 'string')) {
    throw new CanonConfigError(`Expected "${path}" to be an array of strings.`);
  }
  return val as readonly string[];
}

const ALLOWED_ROOT_KEYS = new Set([
  'project',
  'code_areas',
  'verification',
  'boundaries',
  'hygiene',
  'governance',
]);
const ALLOWED_PROJECT_KEYS = new Set([
  'spec_version',
  'specs_dir',
  'gen_dir',
  'target',
  'tsconfig',
  'test_runner',
  'locales',
]);
const ALLOWED_VERIFICATION_KEYS = new Set([
  'default_bound',
  'alloy_steps',
  'alloy_int_bitwidth',
  'alloy_jar',
  'alloy_solver',
  'z3_timeout_ms',
  'fc_runs',
  'fc_max_steps',
  'max_parallel_slots',
  'adapters',
]);
const ALLOWED_ADAPTER_KEYS = new Set(['fc_runs', 'fc_max_steps']);
const ALLOWED_BOUNDARIES_KEYS = new Set(['siblings_isolated', 'only_in', 'banned_calls']);
const ALLOWED_ONLY_IN_KEYS = new Set(['packages', 'folders']);
const ALLOWED_BANNED_CALLS_KEYS = new Set(['folders', 'patterns']);
const ALLOWED_HYGIENE_KEYS = new Set([
  'max_code_lines',
  'max_test_lines',
  'test_patterns',
  'scan_secrets',
]);
const ALLOWED_GOVERNANCE_KEYS = new Set([
  'enabled',
  'require_decisions',
  'verify_cmd',
  'max_hook_output_lines',
]);

function assertKnownKeys(
  table: TomlTable,
  allowed: ReadonlySet<string>,
  sectionName: string,
): void {
  for (const key of Object.keys(table)) {
    if (!allowed.has(key)) {
      throw new CanonConfigError(`Unknown canon.toml key "${sectionName ? `${sectionName}.` : ''}${key}".`);
    }
  }
}

export function parseCanonConfig(source: string): CanonConfig {
  const raw = new TomlParser(source).parseDocument();
  assertKnownKeys(raw, ALLOWED_ROOT_KEYS, '');

  const projT = asTable(raw.project, 'project');
  assertKnownKeys(projT, ALLOWED_PROJECT_KEYS, 'project');
  const runnerRaw = asString(projT.test_runner, 'project.test_runner', DEFAULT_CANON_CONFIG.project.test_runner);
  if (runnerRaw !== 'bun' && runnerRaw !== 'vitest' && runnerRaw !== 'node') {
    throw new CanonConfigError(
      `Invalid "project.test_runner": expected "bun", "vitest", or "node", got "${runnerRaw}".`,
    );
  }
  const project: ProjectConfig = {
    spec_version: asString(projT.spec_version, 'project.spec_version', DEFAULT_CANON_CONFIG.project.spec_version),
    specs_dir: asString(projT.specs_dir, 'project.specs_dir', DEFAULT_CANON_CONFIG.project.specs_dir),
    gen_dir: asString(projT.gen_dir, 'project.gen_dir', DEFAULT_CANON_CONFIG.project.gen_dir),
    target: asString(projT.target, 'project.target', DEFAULT_CANON_CONFIG.project.target),
    tsconfig: asString(projT.tsconfig, 'project.tsconfig', DEFAULT_CANON_CONFIG.project.tsconfig),
    test_runner: runnerRaw,
    locales: asStringArray(projT.locales, 'project.locales', DEFAULT_CANON_CONFIG.project.locales),
  };

  const codeAreasT = asTable(raw.code_areas, 'code_areas');
  const codeAreas: Record<string, readonly string[]> = {};
  for (const [k, v] of Object.entries(codeAreasT)) {
    codeAreas[k] = asStringArray(v, `code_areas.${k}`, []);
  }

  const verT = asTable(raw.verification, 'verification');
  assertKnownKeys(verT, ALLOWED_VERIFICATION_KEYS, 'verification');
  const solverRaw = asString(verT.alloy_solver, 'verification.alloy_solver', DEFAULT_CANON_CONFIG.verification.alloy_solver);
  if (solverRaw !== 'sat4j' && solverRaw !== 'minisat') {
    throw new CanonConfigError(`Invalid "verification.alloy_solver": expected "sat4j" or "minisat".`);
  }
  const adaptersRaw = asTable(verT.adapters, 'verification.adapters');
  const adapters: Record<string, AdapterVerificationConfig> = {};
  for (const [adName, adVal] of Object.entries(adaptersRaw)) {
    const adT = asTable(adVal, `verification.adapters.${adName}`);
    assertKnownKeys(adT, ALLOWED_ADAPTER_KEYS, `verification.adapters.${adName}`);
    const fcRuns = asOptionalPosInt(adT.fc_runs, `verification.adapters.${adName}.fc_runs`);
    const fcMaxSteps = asOptionalPosInt(adT.fc_max_steps, `verification.adapters.${adName}.fc_max_steps`);
    adapters[adName] = {
      ...(fcRuns !== undefined ? { fc_runs: fcRuns } : {}),
      ...(fcMaxSteps !== undefined ? { fc_max_steps: fcMaxSteps } : {}),
    };
  }
  const verification: VerificationConfig = {
    default_bound: asPosInt(verT.default_bound, 'verification.default_bound', DEFAULT_CANON_CONFIG.verification.default_bound),
    alloy_steps: asString(verT.alloy_steps, 'verification.alloy_steps', DEFAULT_CANON_CONFIG.verification.alloy_steps),
    alloy_int_bitwidth: asPosInt(verT.alloy_int_bitwidth, 'verification.alloy_int_bitwidth', DEFAULT_CANON_CONFIG.verification.alloy_int_bitwidth),
    alloy_jar: asString(verT.alloy_jar, 'verification.alloy_jar', DEFAULT_CANON_CONFIG.verification.alloy_jar),
    alloy_solver: solverRaw,
    z3_timeout_ms: asPosInt(verT.z3_timeout_ms, 'verification.z3_timeout_ms', DEFAULT_CANON_CONFIG.verification.z3_timeout_ms),
    fc_runs: asPosInt(verT.fc_runs, 'verification.fc_runs', DEFAULT_CANON_CONFIG.verification.fc_runs),
    fc_max_steps: asPosInt(verT.fc_max_steps, 'verification.fc_max_steps', DEFAULT_CANON_CONFIG.verification.fc_max_steps),
    max_parallel_slots: asPosInt(verT.max_parallel_slots, 'verification.max_parallel_slots', DEFAULT_CANON_CONFIG.verification.max_parallel_slots),
    adapters,
  };

  const bndT = asTable(raw.boundaries, 'boundaries');
  assertKnownKeys(bndT, ALLOWED_BOUNDARIES_KEYS, 'boundaries');
  const onlyInRaw = bndT.only_in;
  const onlyIn: OnlyInBoundaryRule[] = [];
  if (onlyInRaw !== undefined) {
    if (!Array.isArray(onlyInRaw)) {
      throw new CanonConfigError('Expected "boundaries.only_in" to be an array of inline tables.');
    }
    for (let i = 0; i < onlyInRaw.length; i++) {
      const ruleT = asTable(onlyInRaw[i], `boundaries.only_in[${i}]`);
      assertKnownKeys(ruleT, ALLOWED_ONLY_IN_KEYS, `boundaries.only_in[${i}]`);
      onlyIn.push({
        packages: asStringArray(ruleT.packages, `boundaries.only_in[${i}].packages`, []),
        folders: asStringArray(ruleT.folders, `boundaries.only_in[${i}].folders`, []),
      });
    }
  }
  const bannedRaw = bndT.banned_calls;
  const bannedCalls: BannedCallRule[] = [];
  if (bannedRaw !== undefined) {
    if (!Array.isArray(bannedRaw)) {
      throw new CanonConfigError('Expected "boundaries.banned_calls" to be an array of inline tables.');
    }
    for (let i = 0; i < bannedRaw.length; i++) {
      const ruleT = asTable(bannedRaw[i], `boundaries.banned_calls[${i}]`);
      assertKnownKeys(ruleT, ALLOWED_BANNED_CALLS_KEYS, `boundaries.banned_calls[${i}]`);
      bannedCalls.push({
        folders: asStringArray(ruleT.folders, `boundaries.banned_calls[${i}].folders`, []),
        patterns: asStringArray(ruleT.patterns, `boundaries.banned_calls[${i}].patterns`, []),
      });
    }
  }
  const boundaries: BoundariesConfig = {
    siblings_isolated: asStringArray(bndT.siblings_isolated, 'boundaries.siblings_isolated', []),
    only_in: onlyIn,
    banned_calls: bannedCalls,
  };

  const hygT = asTable(raw.hygiene, 'hygiene');
  assertKnownKeys(hygT, ALLOWED_HYGIENE_KEYS, 'hygiene');
  const maxCodeLines = asOptionalPosInt(hygT.max_code_lines, 'hygiene.max_code_lines');
  const maxTestLines = asOptionalPosInt(hygT.max_test_lines, 'hygiene.max_test_lines');
  const hygiene: HygieneConfig = {
    ...(maxCodeLines !== undefined ? { max_code_lines: maxCodeLines } : {}),
    ...(maxTestLines !== undefined ? { max_test_lines: maxTestLines } : {}),
    test_patterns: asStringArray(hygT.test_patterns, 'hygiene.test_patterns', DEFAULT_CANON_CONFIG.hygiene.test_patterns),
    scan_secrets: asBoolean(hygT.scan_secrets, 'hygiene.scan_secrets', false),
  };

  const hasGov = raw.governance !== undefined;
  const govT = asTable(raw.governance, 'governance');
  assertKnownKeys(govT, ALLOWED_GOVERNANCE_KEYS, 'governance');
  const verifyCmd = asOptionalString(govT.verify_cmd, 'governance.verify_cmd');
  const maxHookOutput = asOptionalPosInt(govT.max_hook_output_lines, 'governance.max_hook_output_lines');
  const governance: GovernanceConfig = {
    enabled: asBoolean(govT.enabled, 'governance.enabled', hasGov),
    require_decisions: asBoolean(govT.require_decisions, 'governance.require_decisions', false),
    ...(verifyCmd !== undefined ? { verify_cmd: verifyCmd } : {}),
    ...(maxHookOutput !== undefined ? { max_hook_output_lines: maxHookOutput } : {}),
  };

  return {
    project,
    code_areas: codeAreas,
    verification,
    boundaries,
    hygiene,
    governance,
  };
}
