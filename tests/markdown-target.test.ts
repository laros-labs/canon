import { describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildWorkspaceToolchainSnapshot, checkProgram, parse } from '../src/core/index.ts';
import {
  buildEmitterProgramBundle,
  EmitterRegistry,
  emitWithRegistry,
  parseCanonConfig,
} from '../src/core/emitter-sdk.ts';
import { escapeMdTableCell, mdCodeBlock, mdInlineCode, mdSlug, mdTable } from '../src/core/markdown/index.ts';
import { generateMarkdownForArea, markdownEmitter } from '../src/targets/markdown/emitter.ts';

const ROOT = resolve(import.meta.dirname, '..');
const BIN = resolve(ROOT, 'src/cli/bin.ts');

function runCli(args: readonly string[], cwd = ROOT) {
  return spawnSync('bun', [BIN, ...args], { cwd, encoding: 'utf8' });
}

function checkSpec(files: readonly { readonly file: string; readonly source: string }[]) {
  const inputs = files.map(f => {
    const parsed = parse(f.source, f.file);
    expect(parsed.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    expect(parsed.ast).not.toBeNull();
    return { file: f.file, ast: parsed.ast! };
  });
  const checked = checkProgram(inputs);
  expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  return checked.program;
}

const FULL_CONSTRUCT_SPEC = `canon 1.0

-- Settlement ledger specification covering balances, fees, and public projections.

area ledger_docs
  codec with { field_case: "snake" }
  binds fn live_case_check(c: InternalHarnessCase) -> Bool = "./harness.ts"::liveCaseCheck

pub const MAX_BATCH: Int because "Bounds batch settlement." = 50

pub enum Currency =
  | usd
  | eur
  subset Major = usd | eur

enum BucketSize: Int =
  | small = 64
  | large = 256

enum InternalHarnessCase = h_alpha | h_beta

lattice TrustLevel = low < medium < high

-- Monetary amount paired with currency and validity window.
pub record Money {
  amount: Decimal(12, 2)
  currency: Currency
  window: Interval<Timestamp>
}

type AccountNote = String(len: 1..120)

type EntryKind =
  | credit(Money)
  | debit { amount: Decimal(12, 2), memo: String = "n/a" }

mixin Auditable {
  static created_at: Int
}

-- Ledger account tracking label, hierarchy, and reconciliation status.
pub entity Account {
  key id: String
  var label: String = "main"
  var parent: Account?
  ghost reconciled: Bool = false
  ...Auditable
  index by_label(label)
  unique uniq_id(id)
  acyclic parent (max_hops: 8)
}

state {
  var total_ops: Int = 0
  ghost seen_errors: Int = 0
}

-- Caps batch sizes to a non-negative bounded integer.
pub rule clamp_batch(n: Int) -> Int
  because "Caps batch sizes to the settlement limit." ["DEC-001", "DEC-002"]
  = if n < 0 then 0 else if n > MAX_BATCH then MAX_BATCH else n

pub rule classify_entry(entry: EntryKind) -> String
  because "Formats a concise label for each ledger entry kind."
  = match entry {
    | credit(_) => "credit"
    | debit { let memo, .. } => if len(memo) > 0 then memo else "debit"
  }

pub rule normalize_note(s: String) -> String
  because "Normalizes note text."
  = trim(s)

pub grid fee_tier(c: Currency, is_large: Bool) -> Int
  because "Selects base fee in basis points." ["DEC-003"]
{
  skip when c == eur and is_large because "EU large waivers apply separately." ["DEC-004"]
  | c   | is_large | => bps |
  | usd | false    | => 10  |
  | usd | true     | => 25  |
  | eur | false    | => 15  |
}

check check_batch(n: Int) ! String
  because "Rejects oversized batches."
{
  refuse when n > MAX_BATCH => "too_large"
}

effect record_op(delta: Int)
  because "Increments total operation count."
{
  state.total_ops := state.total_ops + delta
}

pub query get_ops() -> Int
  because "Returns processed op count."
{
  return state.total_ops
}

pub action settle(n: Int) -> Int ! String
  because "Validates and records a settlement batch." ["DEC-005"]
{
  refuse when n < 0 => "negative_batch"
  check check_batch(n)
  effect record_op(clamp_batch(n))
  return next(state.total_ops)
}

pub view PublicAccount of Account
  because "Redacts internal state from public payloads." ["DEC-006"]
{
  keep id as account_id
  drop parent
  drop created_at
  drop reconciled
  redact label when true => "[redacted]" else label
}

pub port LedgerBus because "Publishes ledger settlement events." ["DEC-007"] {
  @idempotent
  op publish(event_id: String) -> Result<Unit, String>
    requires event_id != ""
    because "Emits a settlement notification."
}

pub extern fn hash_payload(payload: String) -> String
  because "Computes deterministic checksum."

assume positive_batch_cap
  because "Batch cap is strictly positive."
{
  MAX_BATCH > 0
}

invariant ops_non_negative [inductive]
  because "Total operations never drop below zero."
{
  state.total_ops >= 0
}

law clamp_batch_bounded [pure]
  because "clamp_batch stays within 0..MAX_BATCH."
{
  for any n: Int(min: -5, max: 60):
    clamp_batch(n) >= 0 and clamp_batch(n) <= MAX_BATCH
}

law complex_implication_law [pure]
  because "Guards and multi-clause conjunctions verbalize cleanly."
{
  for any a: Int(min: 0, max: 10), b: Int(min: 0, max: 10):
    (a >= 0 and b >= 0) implies (clamp_batch(a) >= 0 and clamp_batch(b) <= MAX_BATCH)
}

law live_harness_parity [pure]
  because "Live harness check matches expectations."
{
  for any c: InternalHarnessCase:
    live_case_check(c) == true
}

sweep note_sweep on normalize_note
  because "Checks normalize_note across letter case perturbations."
{
  seeds ["Main"]
  axes [letter_case]
  must_stay ["Main"]
  expect (seed, variant, out): len(out) >= 0
}

example "clamps negative batch to zero"
  because "Prevents negative batch sizes." ["DEC-008"]
{
  step ok(total) = settle(3)
  expect clamp_batch(-3) == 0 and total >= 0
}
`;

const LITERATE_SPEC = `canon 1.0

area billing_guide

# Billing Overview

pub prose {
  Settlement batches process up to @[MAX_BATCH] orders at a time using @[clamp_batch].
  See @[PublicInvoice.label] for the visible customer description.
}

prose {
  INTERNAL_DEV_NOTE: secret batch tuning happens via @[internal_helper].
}

## Limits and Pricing

pub const MAX_BATCH: Int because "Maximum orders per settlement batch." = 50

pub enum Tier = standard | enterprise

pub rule clamp_batch(n: Int) -> Int
  because "Clamps requested batch sizes within allowed bounds."
  = if n < 0 then 0 else if n > MAX_BATCH then MAX_BATCH else n

pub prose {
  The pricing grid below determines the base fee:
  @embed(base_fee)

  Walk through a real example:
  @["small batch refund"]
}

pub grid base_fee(t: Tier, urgent: Bool) -> Int
  because "Computes base fee in dollars."
{
  | t          | urgent | => fee |
  | standard   | false  | => 10  |
  | standard   | true   | => 25  |
  | enterprise | _      | => 5   |
}

pub entity Invoice {
  key key_id: String
  var label: String = ""
  var internal_secret: String = ""
  ghost audit_flag: Bool = false
}

pub view PublicInvoice of Invoice
  because "Customer-facing invoice projection."
{
  keep key_id as invoice_id
  keep label
  drop internal_secret
  drop audit_flag
}

# Internal Engineering

prose {
  Engineers maintain @[internal_helper] for retry backoff.
}

## Private Helpers

rule internal_helper(x: Int) -> Int
  because "Private helper hidden from customers."
  = x + 1

enum InternalCase = case_a | case_b

example "small batch refund"
  because "Shows clamping and fee calculation for a typical refund."
{
  expect clamp_batch(-4) == 0
  expect base_fee(standard, false) == 10
}

example "internal unreferenced scenario"
  because "Unreferenced test case hidden from user guide."
{
  expect internal_helper(2) == 3
}
`;

describe('Readable Markdown specification compiler (--target markdown, alias md)', () => {
  test('renders 9 narrative chapters with target-language surfaces, composable English, zero canon fences, and harness appendix', () => {
    const program = checkSpec([{ file: 'specs/ledger_docs.canon', source: FULL_CONSTRUCT_SPEC }]);
    const area = program.areaOrder[0]!;
    const md = generateMarkdownForArea(area, program);

    // Executive intro + doc prose + jump bar
    expect(md).toContain('# ledger_docs');
    expect(md).toContain('Settlement ledger specification covering balances, fees, and public projections.');
    expect(md).toContain('Canon 1.0 stateful specification defining');
    expect(md).toContain('**Contents:** [State and Entities](#state-and-entities)');
    expect(md).toContain('[Decision Grids](#decision-grids)');
    expect(md).toContain('[Verification and Examples](#verification-and-examples)');

    // Zero raw canon dumps & zero legacy noisy formatting
    expect(md).not.toContain('```canon');
    expect(md).not.toContain('| Variant |');
    expect(md).not.toContain('> **Rationale:**');
    expect(md).toContain('```ts');

    // Narrative chapter ordering
    const order = [
      '## State and Entities',
      '## Data Model',
      '## Decision Grids',
      '## Operations',
      '## Views and Boundaries',
      '## Rules',
      '## Invariants and Laws',
      '## Decision Traceability',
      '## Verification and Examples',
    ].map(h => md.indexOf(h));
    expect(order.every(i => i >= 0)).toBe(true);
    for (let i = 1; i < order.length; i++) {
      expect(order[i]!).toBeGreaterThan(order[i - 1]!);
    }

    // State & Entities (with attached doc comment + TS surface)
    expect(md).toContain('### Area State');
    expect(md).toContain('### Account');
    expect(md).toContain('Ledger account tracking label, hierarchy, and reconciliation status.');
    expect(md).toContain('export interface Account');
    expect(md).toContain('**Index** `by_label`: (`label`)');
    expect(md).toContain('**Unique** `uniq_id`: (`id`)');
    expect(md).toContain('**Acyclic:** `parent` (max hops: `8`)');
    expect(md).toContain('### Mixin: Auditable');

    // Data Model
    expect(md).toContain('### Constants');
    expect(md).toContain('export const MAX_BATCH = 50 as const;');
    expect(md).toContain('### Money');
    expect(md).toContain('Monetary amount paired with currency and validity window.');
    expect(md).toContain('### EntryKind');
    expect(md).toContain('export const BucketSize = { small: 64, large: 256 } as const;');
    expect(md).toContain('export type BucketSize = (typeof BucketSize)[keyof typeof BucketSize];');
    expect(md).toContain('Subset `Major`: {`usd`, `eur`}');

    // Decision Grids
    expect(md).toContain('### fee_tier');
    expect(md).toContain('export function feeTier(');
    expect(md).toContain('Selects base fee in basis points.');
    expect(md).toContain('**Excluded inputs:**');

    // Operations: English refusal description + TS surface
    expect(md).toContain('**Checks and refusals:**');
    expect(md).toContain('Refuses with');
    expect(md).toContain('negative_batch');
    expect(md).toContain('**Returns:** the updated');

    // Views & Boundaries: dropped summary in dev + TS surface
    expect(md).toContain('### View: PublicAccount');
    expect(md).toContain('`account_id`');
    expect(md).toContain('Dropped fields (never serialized): `parent`, `created_at`, `reconciled`.');
    expect(md).toContain('### Port: LedgerBus');
    expect(md).toContain('export interface LedgerBus');

    // Rules: composable English clamp + match
    expect(md).toContain('### clamp_batch');
    expect(md).toContain('### classify_entry');

    // Invariants & Laws: composable English (no canon fences)
    expect(md).toContain('### complex_implication_law');
    expect(md).toContain('whenever');

    // Decision Traceability
    expect(md).toContain('`DEC-001`');
    expect(md).toContain('`DEC-008`');

    // Harness separation into appendix (NOT in Data Model or Invariants and Laws)
    const dataModel = md.slice(md.indexOf('## Data Model'), md.indexOf('## Decision Grids'));
    const lawsSection = md.slice(md.indexOf('## Invariants and Laws'), md.indexOf('## Decision Traceability'));
    const appendix = md.slice(md.indexOf('## Verification and Examples'));
    expect(dataModel).not.toContain('InternalHarnessCase');
    expect(lawsSection).not.toContain('live_harness_parity');
    expect(appendix).toContain('### Host Binding Conformance');
    expect(appendix).toContain('`live_harness_parity`');
    expect(appendix).toContain('`live_case_check`');
    expect(appendix).toContain('### Verification Harness Types');
    expect(appendix).toContain('`InternalHarnessCase`');
    expect(appendix).toContain('**When** calling');

    // No host paths leaked
    expect(md).not.toContain(ROOT);
    expect(md).not.toContain(process.cwd());
  });

  test('supports all 4 target-language API surfaces (ts, js+JSDoc, python, rust) with zero canon fences', () => {
    const program = checkSpec([{ file: 'specs/ledger_docs.canon', source: FULL_CONSTRUCT_SPEC }]);
    const area = program.areaOrder[0]!;

    const tsDoc = generateMarkdownForArea(area, program, { lang: 'ts' });
    const jsDoc = generateMarkdownForArea(area, program, { lang: 'js' });
    const pyDoc = generateMarkdownForArea(area, program, { lang: 'python' });
    const rsDoc = generateMarkdownForArea(area, program, { lang: 'rust' });

    for (const doc of [tsDoc, jsDoc, pyDoc, rsDoc]) {
      expect(doc).not.toContain('```canon');
    }

    expect(tsDoc).toContain('```ts');
    expect(tsDoc).toContain('export const MAX_BATCH = 50 as const;');
    expect(tsDoc).toContain('export function clampBatch(');

    expect(jsDoc).toContain('```js');
    expect(jsDoc).toContain('@param {number}');
    expect(jsDoc).toContain('@typedef {object} Money');

    expect(pyDoc).toContain('```python');
    expect(pyDoc).toContain('MAX_BATCH: Final[int] = 50');
    expect(pyDoc).toContain('def clamp_batch(');
    expect(pyDoc).toContain('@dataclass(frozen=True)');

    expect(rsDoc).toContain('```rust');
    expect(rsDoc).toContain('pub const MAX_BATCH: i64 = 50;');
    expect(rsDoc).toContain('pub fn clamp_batch(');
    expect(rsDoc).toContain('pub struct Money');
  });

  test('author-order literate rendering: dev vs user vs both, prose filtering, section pruning, splicing, and no duplication', () => {
    const program = checkSpec([{ file: 'specs/billing_guide.canon', source: LITERATE_SPEC }]);
    const area = program.areaOrder[0]!;

    const devMd = generateMarkdownForArea(area, program, { audience: 'dev', lang: 'python' });
    const userMd = generateMarkdownForArea(area, program, { audience: 'user' });

    // Author narrative order preserved
    expect(devMd.indexOf('# Billing Overview')).toBeGreaterThanOrEqual(0);
    expect(devMd.indexOf('## Limits and Pricing')).toBeGreaterThan(devMd.indexOf('# Billing Overview'));
    expect(devMd.indexOf('# Internal Engineering')).toBeGreaterThan(devMd.indexOf('## Limits and Pricing'));
    expect(devMd.indexOf('## Private Helpers')).toBeGreaterThan(devMd.indexOf('# Internal Engineering'));

    // Dev mode: includes internal prose, private helpers, python surfaces, zero canon fences
    expect(devMd).not.toContain('```canon');
    expect(devMd).toContain('```python');
    expect(devMd).toContain('INTERNAL_DEV_NOTE');
    expect(devMd).toContain('internal_helper');
    expect(devMd).toContain('`MAX_BATCH` (`50`)');
    expect(devMd).toContain('[`clamp_batch`](#clamp_batch)');
    expect(devMd).toContain('Dropped fields (never serialized): `internal_secret`, `audit_flag`.');

    // Embedded grid and example appear ONCE inside prose flow (no duplicate headings!)
    expect(devMd.split('### base_fee').length - 1).toBe(1);
    expect(devMd.split('Scenario: small batch refund').length - 1).toBe(1);

    // User mode: ZERO fenced code blocks of ANY kind!
    expect(userMd).not.toContain('```');

    // User mode: non-pub prose dropped, empty `# Internal Engineering` & `## Private Helpers` pruned!
    expect(userMd).not.toContain('INTERNAL_DEV_NOTE');
    expect(userMd).not.toContain('Internal Engineering');
    expect(userMd).not.toContain('Private Helpers');
    expect(userMd).not.toContain('internal_helper');
    expect(userMd).not.toContain('InternalCase');
    expect(userMd).not.toContain('internal unreferenced scenario');

    // User mode: ZERO leaks of dropped or ghost fields!
    expect(userMd).not.toContain('internal_secret');
    expect(userMd).not.toContain('audit_flag');
    expect(userMd).not.toContain('Dropped fields');

    // User mode: live spliced constants, humanized refs, Yes/No/Any table, inline worked English scenario (once!)
    expect(userMd).toContain('process up to 50 orders at a time using **Clamp batch**');
    expect(userMd).toContain('See **Public invoice label** for the visible customer description.');
    expect(userMd).toContain('| Yes');
    expect(userMd).toContain('| No');
    expect(userMd).toContain('| Any');
    expect(userMd).toContain('Scenario: small batch refund');
    expect(userMd.split('Scenario: small batch refund').length - 1).toBe(1);
    expect(userMd.split('Base fee').length - 1).toBe(1);

    // `audience: 'both'` emits BOTH dev and user files without collision (`<area>.md` and `<area>.user.md`)
    const bothFiles = markdownEmitter.emitProgram!({
      bundle: buildEmitterProgramBundle(program),
      options: { codegen: { audience: 'both', layout: 'repo', out_dir: 'docs' } },
    });
    expect(bothFiles.map(f => f.path)).toEqual(['docs/billing_guide.md', 'docs/billing_guide.user.md']);
    expect(bothFiles[0]!.content).toContain('INTERNAL_DEV_NOTE');
    expect(bothFiles[1]!.content).not.toContain('```');
    expect(bothFiles[1]!.content).not.toContain('INTERNAL_DEV_NOTE');
  });

  test('routes monorepo packages via layout = "package" vs "repo" and infers target language from toolchain', () => {
    const rsSpec = {
      file: 'specs/payments.canon',
      source: `canon 1.0
area payments
  owns code "crates/payments/src"

pub const MAX_CENTS: Int because "Caps payment." = 1000
pub rule cap(x: Int) -> Int because "Caps value." = if x > MAX_CENTS then MAX_CENTS else x
`,
    };
    const pySpec = {
      file: 'specs/ml_score.canon',
      source: `canon 1.0
area ml_score
  owns code "services/scorer/app"

pub const THRESHOLD: Int because "Cutoff." = 80
pub rule passes(s: Int) -> Bool because "Checks cutoff." = s >= THRESHOLD
`,
    };
    const program = checkSpec([rsSpec, pySpec]);
    const toolchain = buildWorkspaceToolchainSnapshot([
      'crates/payments/Cargo.toml',
      'services/scorer/pyproject.toml',
    ]);

    const pkgFiles = markdownEmitter.emitProgram!({
      bundle: buildEmitterProgramBundle(program),
      options: {
        codegen: { layout: 'package', package_docs_dir: 'docs', audience: 'both' },
        workspaceToolchainSnapshot: toolchain,
      },
    });
    expect(pkgFiles.map(f => f.path)).toEqual([
      'crates/payments/docs/payments.md',
      'crates/payments/docs/payments.user.md',
      'services/scorer/docs/ml_score.md',
      'services/scorer/docs/ml_score.user.md',
    ]);
    // Inferred Rust surface for Cargo crate, Python surface for pyproject service
    expect(pkgFiles[0]!.content).toContain('```rust');
    expect(pkgFiles[0]!.content).toContain('pub const MAX_CENTS: i64 = 1000;');
    expect(pkgFiles[2]!.content).toContain('```python');
    expect(pkgFiles[2]!.content).toContain('THRESHOLD: Final[int] = 80');
    // User docs have zero code fences
    expect(pkgFiles[1]!.content).not.toContain('```');
    expect(pkgFiles[3]!.content).not.toContain('```');

    const repoFiles = markdownEmitter.emitProgram!({
      bundle: buildEmitterProgramBundle(program),
      options: {
        codegen: { layout: 'repo', out_dir: 'docs/spec', user_out_dir: 'docs/guide', audience: 'both' },
        workspaceToolchainSnapshot: toolchain,
      },
    });
    expect(repoFiles.map(f => f.path)).toEqual([
      'docs/spec/payments.md',
      'docs/guide/payments.md',
      'docs/spec/ml_score.md',
      'docs/guide/ml_score.md',
    ]);
  });

  test('produces byte-identical output across reversed fragment orders while keeping author order', () => {
    const base = {
      file: 'specs/multi.canon',
      source: `canon 1.0
area multi
state {
  var second_field: Int = 2
}
rule z_first(x: Int) -> Int
  because "Written first in primary file."
  = x + 1
rule a_second(x: Int) -> Int
  because "Written second in primary file."
  = x - 1
`,
    };
    const frag = {
      file: 'specs/multi_a.canon',
      source: `canon 1.0
fragment area multi
state {
  var frag_field: Int = 1
}
rule frag_rule(x: Int) -> Int
  because "From fragment file."
  = x * 2
`,
    };

    const p1 = checkSpec([base, frag]);
    const p2 = checkSpec([frag, base]);
    const out1 = markdownEmitter.emitProgram!({ bundle: buildEmitterProgramBundle(p1) })[0]!.content;
    const out2 = markdownEmitter.emitProgram!({ bundle: buildEmitterProgramBundle(p2) })[0]!.content;
    const out3 = markdownEmitter.emitProgram!({ bundle: buildEmitterProgramBundle(p1) })[0]!.content;

    expect(out1).toBe(out2);
    expect(out1).toBe(out3);
    expect(out1.split('### Area State').length - 1).toBe(1);
    expect(out1).toContain('`second_field`');
    expect(out1).toContain('`frag_field`');
    expect(out1.indexOf('### z_first')).toBeLessThan(out1.indexOf('### a_second'));
    expect(out1.indexOf('### a_second')).toBeLessThan(out1.indexOf('### frag_rule'));
    expect(out1).toContain('- **Fragments:** `multi`, `multi_a`');
  });

  test('renders P0/P1/P2 fixes across v09_showcase, mixins/catchall, numeric enums, untagged unions, atoms, and links', () => {
    const showcaseSource = readFileSync(resolve(ROOT, 'examples/v09_showcase.canon'), 'utf8');
    const showcaseProg = checkSpec([{ file: 'examples/v09_showcase.canon', source: showcaseSource }]);
    const showcaseArea = showcaseProg.areaOrder[0]!;

    const tsMd = generateMarkdownForArea(showcaseArea, showcaseProg, { audience: 'dev', lang: 'ts' });
    const jsMd = generateMarkdownForArea(showcaseArea, showcaseProg, { audience: 'dev', lang: 'js' });
    const pyMd = generateMarkdownForArea(showcaseArea, showcaseProg, { audience: 'dev', lang: 'python' });
    const rsMd = generateMarkdownForArea(showcaseArea, showcaseProg, { audience: 'dev', lang: 'rust' });
    const userMd = generateMarkdownForArea(showcaseArea, showcaseProg, { audience: 'user' });

    // P0 #1: Envelope expands Identified + Timestamped<Timestamp> + catchall headers in all 4 targets & user/
    expect(tsMd).toContain('readonly traceId: string;');
    expect(tsMd).toContain('readonly createdAt: number;');
    expect(tsMd).toContain('readonly updatedAt: number;');
    expect(tsMd).toContain('readonly headers: Readonly<Record<string, string>>; // ..headers catchall');
    expect(jsMd).toContain('@property {Record<string, string>} headers');
    expect(pyMd).toContain('trace_id: str');
    expect(pyMd).toContain('created_at: int');
    expect(pyMd).toContain('headers: dict[str, str]');
    expect(rsMd).toContain('pub trace_id: String,');
    expect(rsMd).toContain('pub headers: BTreeMap<String, String>,');
    expect(userMd).toContain('Trace id');
    expect(userMd).toContain('Created at');
    expect(userMd).toContain('Updated at');
    expect(userMd).toContain('Headers (additional fields)');
    expect(userMd).toContain('map of text to text');

    // P0 #1: AlertPayload email & webhook variants include mixed-in attempt
    expect(tsMd).toContain('{ tag: "email"; attempt: AttemptCount; recipient: string; subject: string }');
    expect(tsMd).toContain('{ tag: "webhook"; attempt: AttemptCount; url: string; retries: number }');
    expect(pyMd).toContain('class AlertPayloadEmail:\n    attempt: AttemptCount');
    expect(rsMd).toContain('Email { attempt: AttemptCount, recipient: String, subject: String },');
    expect(userMd).toContain('Attempt (Attempt count)');

    // P0 #4: : Int enums in TS/JS, untagged_exclusive unions, JS @template, Decimal comment
    expect(tsMd).toContain('export const PriorityTier = { low: 1, standard: 2, urgent: 3 } as const;');
    expect(jsMd).toContain('export const PriorityTier = /** @type {const} */ ({ low: 1, standard: 2, urgent: 3 });');
    expect(tsMd).toContain('export type QuotaLimit = number | string;');
    expect(jsMd).toContain('/** @typedef {number | string} QuotaLimit */');
    expect(pyMd).toContain('type QuotaLimit = int | str');
    expect(rsMd).toContain('#[serde(untagged)]\npub enum QuotaLimit {');
    expect(jsMd).toContain('* @template T\n * @typedef {object} Timestamped');
    expect(tsMd).toContain('export type Money = string; // Decimal(12, 2)');
    expect(jsMd).toContain('/** @typedef {string} Money */ // Decimal(12, 2)');

    // P0 #4: @embed at minimum H3 (never ##) and author-narrative **Contents:** jump bar
    expect(tsMd).toContain('### dispatch_lane');
    expect(tsMd).not.toContain('\n## dispatch_lane\n');
    expect(tsMd).toContain('**Contents:** [Data Model](#data-model) · [Routing & Fee Rules](#routing--fee-rules)');
    expect(tsMd).toContain('[Worked End-to-End Scenario](#worked-end-to-end-scenario)');

    // P1/P2: Plain enums in user/ mode inline without "Option" spam; : Int keeps Option/Value table
    expect(userMd).toContain('Allowed values: **Fast lane**, **Queued**, **Hold**.');
    expect(userMd).not.toContain('| Option  |');
    expect(userMd).toContain('| Option');
    expect(userMd).toContain('| Value');

    // Showcase scenario sits after quota_is_numeric
    expect(tsMd.indexOf('## Worked End-to-End Scenario')).toBeGreaterThan(tsMd.indexOf('quota_is_numeric'));

    // P0 #1/#4 + P1/P2: Python tagged single-payload uses `value`, opaque atom, redundant entity table, 2-item Oxford comma, cross-area dep link
    const multiSpec = checkSpec([
      {
        file: 'specs/shared_types.canon',
        source: `canon 1.0
area shared_types
pub enum Mode = fast | slow
pub atom OpKey bound 3
pub entity Plain {
  var title: String
}
pub record HasMeta {
  meta_id: OpKey
}
pub record Child {
  ...HasMeta
  label: String
}
pub type TaggedBox = box(Int) | empty codec with {
  union_style: "tagged",
}
`,
      },
      {
        file: 'specs/consumer.canon',
        source: `canon 1.0
area consumer
use shared_types::{ Mode, OpKey }
pub enum TwoState = enabled | disabled
pub record Entry {
  mode: Mode
  key_id: OpKey
}
`,
      },
    ]);
    const shared = multiSpec.areaOrder.find(a => a.areaName === 'shared_types')!;
    const consumer = multiSpec.areaOrder.find(a => a.areaName === 'consumer')!;
    const sharedDevTs = generateMarkdownForArea(shared, multiSpec, { audience: 'dev', lang: 'ts' });
    const sharedDevPy = generateMarkdownForArea(shared, multiSpec, { audience: 'dev', lang: 'python' });
    const sharedDevRs = generateMarkdownForArea(shared, multiSpec, { audience: 'dev', lang: 'rust' });
    const sharedUser = generateMarkdownForArea(shared, multiSpec, { audience: 'user' });
    const consumerDev = generateMarkdownForArea(consumer, multiSpec, { audience: 'dev', lang: 'ts' });
    const consumerUser = generateMarkdownForArea(consumer, multiSpec, { audience: 'user' });

    // Opaque atoms
    expect(sharedDevTs).toContain('export type OpKey = string & { readonly __brand: "OpKey" };');
    expect(sharedDevPy).toContain('OpKey = NewType("OpKey", str)');
    expect(sharedDevRs).toContain('pub struct OpKey(pub String);');
    // Python tagged single-payload uses `value`, not `v0`
    expect(sharedDevPy).toContain('class TaggedBoxBox:\n    value: int');
    expect(sharedDevPy).not.toContain('v0: int');
    // Mixin field expanded in Child
    expect(sharedDevTs).toContain('readonly metaId: OpKey;');
    // Redundant entity details table omitted when no key/ghost/static/default
    const plainSection = sharedDevTs.slice(sharedDevTs.indexOf('### Plain'), sharedDevTs.indexOf('## Data Model'));
    expect(plainSection).not.toContain('| Field');
    // 2-item list has no Oxford comma & user/ summary counts visible data types
    expect(sharedUser).toContain('1 entity and 5 data types.');
    expect(consumerUser).toContain('User reference describing 2 data types.');
    // Cross-area doc link in dev/ executive intro Dependencies
    expect(consumerDev).toContain('[shared_types](./shared_types.md)::`{Mode, OpKey}`');
  });

  test('Markdown escaping, code fences, slugs, and aligned tables handle special characters', () => {
    expect(escapeMdTableCell('a | b\nc   d')).toBe('a \\| b c d');
    expect(mdInlineCode('has `tick` inside')).toBe('``has `tick` inside``');
    expect(mdCodeBlock('```inner```', 'canon')).toBe('````canon\n```inner```\n````');
    expect(mdSlug('State and Entities')).toBe('state-and-entities');
    const tbl = mdTable(['Name', 'Val'], [['x', '100'], ['long_name', '1']]);
    const lines = tbl.split('\n');
    expect(lines[0]!.length).toBe(lines[1]!.length);
    expect(lines[1]!.length).toBe(lines[2]!.length);
    expect(lines[2]!.length).toBe(lines[3]!.length);
  });

  test('supports --target markdown, --target md, --audience, --doc-lang, --list-targets, --check, and [codegen.markdown] routing via CLI', () => {
    const listRes = runCli(['codegen', '--list-targets']);
    expect(listRes.status).toBe(0);
    expect(listRes.stdout).toContain('markdown');

    const tmp = mkdtempSync(join(tmpdir(), 'canon-md-test-'));
    try {
      const specPath = join(tmp, 'ledger_docs.canon');
      const outDir = join(tmp, 'docs');
      const outDirAlias = join(tmp, 'docs-md');
      const outDirUser = join(tmp, 'docs-user');
      writeFileSync(specPath, FULL_CONSTRUCT_SPEC, 'utf8');

      const gen1 = runCli(['codegen', '--target', 'markdown', '--doc-lang', 'rust', '--out-dir', outDir, specPath], tmp);
      if (gen1.status !== 0) throw new Error(gen1.stderr || gen1.stdout);
      expect(gen1.status).toBe(0);
      expect(readdirSync(outDir)).toEqual(['ledger_docs.md']);
      const rsContent = readFileSync(join(outDir, 'ledger_docs.md'), 'utf8');
      expect(rsContent).toContain('```rust');
      expect(rsContent).not.toContain('```canon');

      const gen2 = runCli(['codegen', '--target', 'md', '--doc-lang', 'rust', '--out-dir', outDirAlias, specPath], tmp);
      expect(gen2.status).toBe(0);
      expect(readFileSync(join(outDirAlias, 'ledger_docs.md'), 'utf8')).toBe(rsContent);

      const genUser = runCli(['codegen', '--target', 'markdown', '--audience', 'user', '--out-dir', outDirUser, specPath], tmp);
      expect(genUser.status).toBe(0);
      expect(readFileSync(join(outDirUser, 'ledger_docs.md'), 'utf8')).not.toContain('```');

      const checkOk = runCli(['codegen', '--target', 'markdown', '--doc-lang', 'rust', '--out-dir', outDir, '--check', specPath], tmp);
      expect(checkOk.status).toBe(0);

      // Workspace monorepo routing via canon.toml [codegen.markdown] layout = "package"
      const ws = join(tmp, 'mono');
      mkdirSync(join(ws, 'specs'), { recursive: true });
      mkdirSync(join(ws, 'crates/billing/src'), { recursive: true });
      writeFileSync(join(ws, 'crates/billing/Cargo.toml'), '[package]\nname = "billing"\nversion = "0.1.0"\n', 'utf8');
      writeFileSync(
        join(ws, 'canon.toml'),
        `[project]\nspec_version = "1.0"\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "ts"\n\n[codegen.markdown]\nlayout = "package"\naudience = "both"\npackage_docs_dir = "docs"\n`,
        'utf8',
      );
      writeFileSync(
        join(ws, 'specs/billing.canon'),
        `canon 1.0\narea billing\n  owns code "crates/billing/src"\npub const FEE: Int because "Flat fee." = 15\npub rule fee_for(x: Int) -> Int because "Returns fee." = FEE\n`,
        'utf8',
      );
      const monoGen = runCli(['codegen', '--target', 'markdown'], ws);
      if (monoGen.status !== 0) throw new Error(monoGen.stderr || monoGen.stdout);
      const devOut = readFileSync(join(ws, 'crates/billing/docs/billing.md'), 'utf8');
      const userOut = readFileSync(join(ws, 'crates/billing/docs/billing.user.md'), 'utf8');
      expect(devOut).toContain('```rust');
      expect(devOut).not.toContain('```canon');
      expect(userOut).not.toContain('```');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('CanonEmitter 1.0 contract: kind, isConfigured, resolveOptions (6-field reset & cliOverrides), getOutputDirs, and emitWithRegistry', () => {
    expect(markdownEmitter.kind).toBe('emitter_docs');
    expect(markdownEmitter.manifestKey).toBe('markdown');

    const unconfiguredCfg = parseCanonConfig(`[project]\nspec_version = "1.0"\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "ts"\n`);
    expect(markdownEmitter.isConfigured!(unconfiguredCfg)).toBe(false);

    const configuredCfg = parseCanonConfig(
      `[project]\nspec_version = "1.0"\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "ts"\n\n[codegen.markdown]\nlayout = "package"\naudience = "both"\nout_dir = "docs/spec"\nuser_out_dir = "docs/guide"\nauto_areas = true\nareas = { a = "custom/a" }\nuser_areas = { a = "custom/u" }\n`,
    );
    expect(markdownEmitter.isConfigured!(configuredCfg)).toBe(true);

    const program = checkSpec([
      {
        file: 'specs/a.canon',
        source: `canon 1.0\narea a\npub const X: Int = 1\n`,
      },
    ]);

    const workspaceResolved = markdownEmitter.resolveOptions!({
      config: configuredCfg,
      program,
      usedExplicitOutDir: false,
    });
    expect(workspaceResolved.routedToWorkspace).toBe(true);
    expect(workspaceResolved.lockKey).toBe('markdown');
    expect(markdownEmitter.getOutputDirs!(workspaceResolved.options, program)).toEqual(['custom/a', 'custom/u']);

    const explicitResolved = markdownEmitter.resolveOptions!({
      config: configuredCfg,
      program,
      usedExplicitOutDir: true,
      cliOutDir: 'tmp-out',
      cliOverrides: { audience: 'user', docLang: 'rust' },
    });
    expect(explicitResolved.routedToWorkspace).toBe(false);
    expect(explicitResolved.lockKey).toBe('markdown');
    const cg = explicitResolved.options.codegen as Record<string, unknown>;
    expect(cg.layout).toBe('repo');
    expect(cg.out_dir).toBeUndefined();
    expect(cg.user_out_dir).toBeUndefined();
    expect(cg.auto_areas).toBe(false);
    expect(cg.areas).toEqual({});
    expect(cg.user_areas).toEqual({});
    expect(cg.audience).toBe('user');
    expect(cg.lang).toBe('rust');

    const registry = new EmitterRegistry().register(markdownEmitter);
    const emitted = emitWithRegistry(program, registry, {
      targets: ['md'],
      targetOptions: { markdown: explicitResolved.options },
    });
    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.targetId).toBe('markdown');
    expect(emitted[0]!.files.map(f => f.path)).toEqual(['a.md']);
    expect(emitted[0]!.files[0]!.content).not.toContain('```');
  });
});
