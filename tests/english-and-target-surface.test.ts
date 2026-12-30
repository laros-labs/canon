import { describe, expect, test } from 'bun:test';
import type {
  ActionDecl,
  AssumeDecl,
  AtomDecl,
  CheckDecl,
  ConstDecl,
  Decl,
  EffectDecl,
  EntityDecl,
  EnumDecl,
  ExampleDecl,
  ExternFnDecl,
  GridDecl,
  InvariantDecl,
  LatticeDecl,
  LawDecl,
  MixinDecl,
  PortDecl,
  QueryDecl,
  RecordDecl,
  RuleDecl,
  TypeDecl,
  ViewDecl,
} from '../src/core/ast.ts';
import { checkProgram, parse } from '../src/core/index.ts';
import {
  compileExampleToEnglish,
  compileGridToHumanTable,
  compileLawToEnglish,
  compileOperationToEnglish,
  compilePredicateToEnglish,
  compileRuleToEnglish,
} from '../src/core/markdown/english-decls.ts';
import {
  buildConstValues,
  detectClampPattern,
  detectRuleIdiom,
  humanizeIdent,
  verbalizeExpr,
  type EnglishContext,
} from '../src/core/markdown/english-expr.ts';
import {
  createEnglishPolicyContext,
  docTargetLangToId,
  isDocSurfaceVisible,
} from '../src/core/markdown/english-policy.ts';
import {
  fenceLangForTarget,
  renderCallableSignatureSurface,
  renderConstSurface,
  renderPortSurface,
  renderTypeSurface,
  renderViewSurface,
  type DocTargetLangId,
} from '../src/core/markdown/target-surface.ts';

function parseDecls(src: string): readonly Decl[] {
  const file = 'specs/sample_eng.canon';
  const parsed = parse(src, file);
  const errors = parsed.diagnostics.filter(d => d.severity === 'error');
  expect(errors).toEqual([]);
  const checked = checkProgram([{ file, ast: parsed.ast! }]);
  const cErrors = checked.diagnostics.filter(d => d.severity === 'error');
  expect(cErrors).toEqual([]);
  return checked.program.areaOrder[0]!.spec.decls;
}

function findDecl<T extends Decl>(decls: readonly Decl[], kind: T['kind'], name: string): T {
  const found = decls.find(
    d => d.kind === kind && 'name' in d && d.name !== undefined && ('name' in d.name ? d.name.name : d.name.value) === name,
  );
  if (!found) throw new Error(`Missing ${kind} "${name}"`);
  return found as T;
}

const SAMPLE_SPEC = `canon 1.0

area sample_eng

pub const MAX_BATCH: Int because "Caps batch size." = 50
pub const DEFAULT_LABEL: String because "Default label." = "ok"

pub enum Lane = standard | fast_lane | high_value
pub enum HttpStatus: Int = status_ok = 200 | not_found = 404

pub lattice Trust = low < mid < high

pub mixin Timestamps {
  static created_at: Int
}

pub atom Tag {
  label: String
}

pub record Item {
  item_id: String
  unit_price: Int
}

pub type Msg =
  | ping
  | email { recipient: String, subject: String }

pub opaque type UserId
pub type Count = Int(min: 0)

pub entity Order {
  key id: String
  var total_cents: Int = 0
  var notes: List<String> = []
  ghost secret_audit: Bool = false
  ...Timestamps
}

state {
  var processed_count: Int = 0
  var pending_ids: Set<String> = {}
}

pub rule clamp_standard(x: Int, lo: Int, hi: Int) -> Int
  because "Clamps within inclusive bounds."
  = if x < lo then lo else if x > hi then hi else x

pub rule clamp_reversed(x: Int, lo: Int, hi: Int) -> Int
  because "Clamps with upper bound checked first."
  = if hi < x then hi else if lo > x then lo else x

pub rule fallback_price(x: Int) -> Int
  because "Fallback pricing."
  = x + 5

pub rule effective_price(x: Int, is_vip: Bool) -> Int
  because "VIP discount override."
  = if is_vip then 0 else fallback_price(x)

pub rule active_ids(items: List<Item>) -> List<String>
  because "Collects ids of positive-price items."
  = list_map(list_filter(items, fn(i) => i.unit_price > 0), fn(i) => i.item_id)

pub rule count_items(items: List<Item>) -> Int
  because "Counts items."
  = list_fold(items, 0, fn(acc, item) => acc + 1)

pub rule sum_prices(items: List<Item>) -> Int
  because "Sums unit prices."
  = list_fold(items, 0, fn(acc, item) => acc + item.unit_price)

pub rule describe_msg(m: Msg) -> String
  because "Renders message summary."
  = match m {
    | ping => "ping"
    | email { let recipient, .. } => recipient
  }

pub rule priority_cases(x: Int) -> String by priority
  because "Buckets x into labels."
{
  skip when x < 0 because "Negative values are ignored."
  when x == 0 => "zero"
  otherwise => "positive"
}

pub rule literal_probes(a: Interval<Int>, b: Interval<Int>, r: Result<Int, String>) -> Bool
  because "Exercises interval and result idioms."
  = interval_is_empty(a) or interval_overlaps(a, b) or is_ok(r) or is_err(r)

pub grid route_grid(is_fast_lane: Bool, is_high_value: Bool) -> Lane
  because "Routes orders."
{
  | is_fast_lane | is_high_value | => chosen_lane |
  | true         | true          | => high_value  |
  | true         | false         | => fast_lane   |
  | false        | _             | => standard    |
}

check ensure_batch(n: Int) ! String
  because "Validates batch bound."
{
  refuse when n > MAX_BATCH => "batch_too_large"
}

effect bump_stats(delta: Int)
  because "Updates processed stats."
{
  state.processed_count := state.processed_count + delta
  state.pending_ids := {}
}

pub query get_processed() -> Int
  because "Reads processed count."
{
  return state.processed_count
}

pub action submit_batch(qty: Int) -> Int ! String
  because "Submits a batch."
{
  requires qty >= 0
  refuse when qty > MAX_BATCH => "over_limit"
  check ensure_batch(qty)
  effect bump_stats(qty)
  return next(state.processed_count)
}

pub view PublicOrder of Order
  because "Public projection without internal fields."
{
  keep id
  keep total_cents as total
  drop notes
  drop secret_audit
  drop created_at
  compute display_tag: String = "ord"
}

pub port Notifier because "Outbound notifier." {
  @idempotent
  op send_notice(target_email: String) -> Result<Unit, String>
    because "Sends a notice."
}

pub extern fn compute_hash(raw_text: String) -> String
  because "Hashes text."

assume cap_positive
  because "Batch cap is positive."
{
  MAX_BATCH > 0
}

invariant count_non_negative
  because "Processed count never goes negative."
{
  state.processed_count >= 0
}

law clamp_stays_in_bounds [pure]
  because "Clamp keeps x inside [lo, hi]."
{
  for any x: Int(min: -5, max: 15):
    (x >= -5) implies (clamp_standard(x, 0, 10) >= 0 and clamp_standard(x, 0, 10) <= 10)
}

example "friendly literals and grouped expectations"
  because "Checks decimal, interval, duration, some/none, grouped expects, and steps."
{
  let price = decimal_from_int(1250, 2)
  let win = interval_of(1, 5)
  let wait = duration_of(250)
  let opt = some(42)
  expect clamp_standard(-1, 0, 10) == 0
  expect clamp_standard(5, 0, 10) == 5
  expect clamp_standard(20, 0, 10) == 10
  expect price == decimal_from_int(1250, 2) and interval_is_empty(win) == false and wait == duration_of(250) and opt != none
  step ok(after) = submit_batch(5)
  expect after >= 0
  step ok(ignored) = submit_batch(1)
  step err(reason) = submit_batch(99)
}

pub type Pct = Int where self >= 0 and self <= 100
pub type MinOne = Int where self >= 1
pub type AboveZero = Int where self > 0
pub type AtMostTen = Int where self <= 10

pub record SpanRec {
  trace_id: String
  created_at: Int
  updated_at: Int
} where self.updated_at >= self.created_at and len(self.trace_id) > 0

pub type Limit = fixed(Int) | label(String)

pub rule quota_is_fixed(l: Limit) -> Bool
  because "Checks fixed variant."
  = match l {
    | fixed(_) => true
    | label(_) => false
  }

pub rule fee_calc(amount: Decimal(12, 2), bps: Pct) -> Decimal(32, 2)
  because "Computes fee."
  = div_decimal(amount * decimal_from_int(bps, 0), decimal_from_int(10000, 0), 2, half_even)

pub rule rounded_fee(amount: Decimal(12, 2)) -> Decimal(32, 2)
  because "Rounds fee."
  = round_decimal(amount, 2, half_even)

pub rule fitted_amount(amount: Decimal(12, 2)) -> Result<Decimal(12, 2), String>
  because "Fits decimal."
  = fit_decimal(amount, 12, 2)

pub rule flat_append(base: List<Int>, x: Int, dup: Bool) -> List<Int>
  because "Appends single or duplicate."
  = list_flat_map([base, if dup then [x, x] else [x]], fn(b) => b)

pub rule list_comp_probe(items: List<Item>) -> List<String>
  because "List comprehension probe."
  = [it.item_id for it in items where it.unit_price > 0]

pub rule first_comp_probe(items: List<Item>) -> String?
  because "First comprehension probe."
  = first([it.item_id for it in items where it.unit_price > 0])

pub rule take_bound_probe(xs: List<Int>, n: Int) -> Bool
  because "Checks list length bound via list_take."
  = list_take(xs, n) == xs and xs == list_take(xs, n) and len(xs) > 0 and len(xs) == 0

pub rule nested_quant_probe(xs: List<Int>) -> Bool
  because "Checks nested universal quantifiers."
  = all(a in xs: all(b in xs: a == b or a != b))

pub rule negation_and_parens_probe(a: Interval<Int>, b: Interval<Int>, r: Item, flag: Bool, xs: List<Int>) -> Bool
  because "Checks negated calls, list/set brackets, with/if parens, and binary precedence."
  = not interval_is_empty(a) and not interval_overlaps(a, b) and (flag or len(xs) >= 1) and ((r with { unit_price: 5 }) == r)

pub action ordered_setup(n: Int) -> Int ! String
  because "Tests sequential let/refuse/check order."
{
  let decision = n > 0
  refuse when not decision => "must_be_positive"
  check ensure_batch(n)
  state.processed_count := state.processed_count + (if decision then n else 0)
  return next(state.processed_count)
}

law multi_conjunct_law [pure]
  because "Top-level conjunction splits into bullets."
{
  for any x: Int(min: 0, max: 10):
    (x >= 0) and (x <= 10) and (clamp_standard(x, 0, 10) == x)
}

example "decimal fit match unwrap and brackets"
  because "Verifies fit_decimal idiom unwrap, timestamp_of, brackets, and with parens."
{
  let t0 = timestamp_of(1000)
  let r0 = Item { item_id: "a", unit_price: 10 }
  expect match fit_decimal(decimal_from_int(1250, 2), 12, 2) {
    | ok(let big_amt) => big_amt == big_amt and t0 == timestamp_of(1000)
    | err(_) => false
  }
  expect match fit_decimal(decimal_from_int(1000, 2), 12, 2) {
    | ok(let thousand) => thousand == decimal_from_int(1000, 2)
    | err(_) => false
  }
  expect list_take([1, 2], 2) == [1, 2] and (r0 with { unit_price: 20 }) != r0
}
`;

const decls = parseDecls(SAMPLE_SPEC);
const consts = buildConstValues(decls);
const devCtx: EnglishContext = createEnglishPolicyContext('doc_aud_dev', consts);
const userCtx: EnglishContext = createEnglishPolicyContext('doc_aud_user', consts);

describe('English verbalizer (dev and user modes)', () => {
  test('humanizes identifiers and splices const values per audience', () => {
    expect(humanizeIdent('fast_lane')).toBe('Fast lane');
    expect(humanizeIdent('high_value')).toBe('High value');

    const op = findDecl<ActionDecl>(decls, 'ActionDecl', 'submit_batch');
    const devText = compileOperationToEnglish(op, devCtx);
    const userText = compileOperationToEnglish(op, userCtx);
    expect(devText).toContain('`MAX_BATCH` (`50`)');
    expect(userText).toContain('50');
    expect(userText).not.toContain('`MAX_BATCH`');
    expect(userText).toContain('Returns:** the updated processed count.');
  });

  test('detects and verbalizes clamp, guard-delegate, filter-map, fold, and match idioms', () => {
    const clampStd = findDecl<RuleDecl>(decls, 'RuleDecl', 'clamp_standard');
    const clampRev = findDecl<RuleDecl>(decls, 'RuleDecl', 'clamp_reversed');
    expect(clampStd.body.kind).toBe('expr');
    expect(clampRev.body.kind).toBe('expr');
    if (clampStd.body.kind === 'expr' && clampRev.body.kind === 'expr') {
      expect(detectClampPattern(clampStd.body.expr)).toBeDefined();
      expect(detectClampPattern(clampRev.body.expr)).toBeDefined();
      expect(detectRuleIdiom(clampStd.body.expr, userCtx)).toBe('idiom_clamp_bounds');
    }
    expect(compileRuleToEnglish(clampStd, userCtx)).toContain('Clamps x between lo and hi.');

    const guardRule = findDecl<RuleDecl>(decls, 'RuleDecl', 'effective_price');
    expect(compileRuleToEnglish(guardRule, userCtx)).toContain('delegates to fallback price(x)');

    const filterMapRule = findDecl<RuleDecl>(decls, 'RuleDecl', 'active_ids');
    expect(compileRuleToEnglish(filterMapRule, userCtx)).toContain('Collects');
    expect(compileRuleToEnglish(filterMapRule, userCtx)).toContain('where');

    const countRule = findDecl<RuleDecl>(decls, 'RuleDecl', 'count_items');
    expect(compileRuleToEnglish(countRule, userCtx)).toContain('Counts the items');

    const sumRule = findDecl<RuleDecl>(decls, 'RuleDecl', 'sum_prices');
    expect(compileRuleToEnglish(sumRule, userCtx)).toContain('Sums');

    const matchRule = findDecl<RuleDecl>(decls, 'RuleDecl', 'describe_msg');
    const matchOut = compileRuleToEnglish(matchRule, userCtx);
    expect(matchOut).toContain('| Case');
    expect(matchOut).toContain('Email with recipient');

    const casesRule = findDecl<RuleDecl>(decls, 'RuleDecl', 'priority_cases');
    expect(compileRuleToEnglish(casesRule, userCtx)).toContain('**Skips**');

    const litRule = findDecl<RuleDecl>(decls, 'RuleDecl', 'literal_probes');
    if (litRule.body.kind === 'expr') {
      const litText = verbalizeExpr(litRule.body.expr, userCtx);
      expect(litText).toContain('is empty');
      expect(litText).toContain('overlap');
      expect(litText).toContain('succeeded');
      expect(litText).toContain('failed');
    }
  });

  test('renders humanized grid tables, effects, laws, predicates, and worked examples', () => {
    const grid = findDecl<GridDecl>(decls, 'GridDecl', 'route_grid');
    const userTable = compileGridToHumanTable(grid, userCtx);
    expect(userTable).toContain('Is fast lane');
    expect(userTable).toContain('Is high value');
    expect(userTable).toContain('Yes');
    expect(userTable).toContain('No');
    expect(userTable).toContain('Any');

    const eff = findDecl<EffectDecl>(decls, 'EffectDecl', 'bump_stats');
    const effText = compileOperationToEnglish(eff, userCtx);
    expect(effText).toContain('Increments processed count by delta.');
    expect(effText).toContain('Clears pending ids.');

    const chk = findDecl<CheckDecl>(decls, 'CheckDecl', 'ensure_batch');
    expect(compileOperationToEnglish(chk, userCtx)).toContain('Refuses with');

    const q = findDecl<QueryDecl>(decls, 'QueryDecl', 'get_processed');
    expect(compileOperationToEnglish(q, userCtx)).toContain('Returns:');

    const law = findDecl<LawDecl>(decls, 'LawDecl', 'clamp_stays_in_bounds');
    expect(compileLawToEnglish(law, userCtx)).toContain('For every');
    expect(compileLawToEnglish(law, userCtx)).toContain('whenever');

    const assume = findDecl<AssumeDecl>(decls, 'AssumeDecl', 'cap_positive');
    const inv = findDecl<InvariantDecl>(decls, 'InvariantDecl', 'count_non_negative');
    expect(compilePredicateToEnglish(assume, userCtx)).toContain('50');
    expect(compilePredicateToEnglish(inv, userCtx)).toContain('Always holds that');

    const ex = findDecl<ExampleDecl>(decls, 'ExampleDecl', 'friendly literals and grouped expectations');
    const exText = compileExampleToEnglish(ex, userCtx);
    expect(exText).toContain('1,250.00');
    expect(exText).toContain('1 to 5');
    expect(exText).toContain('250 ms');
    expect(exText).toContain('42');
    expect(exText).toContain('none');
    expect(exText).toContain('Outcomes for');
    expect(exText).toContain('succeeds with');
    expect(exText).toContain('→ succeeds.');
    expect(exText).toContain('refuses with');
  });

  test('P0/P1 verbalizer polish: brackets, decimals, comprehensions, sequential guards, precedence, self, and idioms', async () => {
    const { verbalizeConstraint } = await import('../src/core/markdown/english-expr.ts');

    // P0 #2: list_lit / set_lit brackets + inline parens around with/if
    const negRule = findDecl<RuleDecl>(decls, 'RuleDecl', 'negation_and_parens_probe');
    if (negRule.body.kind === 'expr') {
      const userOut = verbalizeExpr(negRule.body.expr, userCtx);
      const devOut = verbalizeExpr(negRule.body.expr, devCtx);
      expect(userOut).toContain('a is not empty');
      expect(userOut).toContain('a and b do not overlap');
      expect(userOut).toContain('(flag or xs is not empty)');
      expect(userOut).toContain('(r with unit price set to 5)');
      expect(devOut).toContain('(`r` with `unit_price` set to `5`)');
    }

    // P0 #3: decimal_from_int, div_decimal, round_decimal, fit_decimal, timestamp_of
    const feeRule = findDecl<RuleDecl>(decls, 'RuleDecl', 'fee_calc');
    const feeUser = compileRuleToEnglish(feeRule, userCtx);
    const feeDev = compileRuleToEnglish(feeRule, devCtx);
    expect(feeUser).toContain('divided by 10,000 (rounded to 2 decimal places, half-even)');
    expect(feeDev).toContain('divided by `10000` (rounded to `2` decimal places, `half_even`)');
    expect(feeDev).not.toContain('10000, 0');

    const roundRule = findDecl<RuleDecl>(decls, 'RuleDecl', 'rounded_fee');
    expect(compileRuleToEnglish(roundRule, userCtx)).toContain('rounded to 2 decimal places (half-even)');

    const fitRule = findDecl<RuleDecl>(decls, 'RuleDecl', 'fitted_amount');
    expect(compileRuleToEnglish(fitRule, devCtx)).toContain('fitted to `Decimal(12, 2)`');

    const fitEx = findDecl<ExampleDecl>(decls, 'ExampleDecl', 'decimal fit match unwrap and brackets');
    const fitUser = compileExampleToEnglish(fitEx, userCtx);
    const fitDev = compileExampleToEnglish(fitEx, devCtx);
    expect(fitUser).toContain('timestamp 1,000');
    expect(fitDev).toContain('timestamp `1000`');
    expect(fitUser).toContain('with big amt = 1,250.00');
    expect(fitDev).toContain('with `big_amt` = `1250.00`');
    expect(fitUser).not.toContain('Any other case');
    expect(fitUser).toContain('[1, 2]');
    expect(fitUser).toContain('(r0 with unit price set to 20)');
    expect(fitUser).not.toContain('error (');

    // P0 #5: list_comp, first(list_comp), list_flat_map, list_take, len
    const compRule = findDecl<RuleDecl>(decls, 'RuleDecl', 'list_comp_probe');
    expect(compileRuleToEnglish(compRule, userCtx)).toContain('each it\'s item id for it in items where it\'s unit price is greater than 0');
    const firstCompRule = findDecl<RuleDecl>(decls, 'RuleDecl', 'first_comp_probe');
    expect(compileRuleToEnglish(firstCompRule, userCtx)).toContain('the first it\'s item id for it in items where');
    const flatRule = findDecl<RuleDecl>(decls, 'RuleDecl', 'flat_append');
    expect(compileRuleToEnglish(flatRule, userCtx)).toContain('Appends ([x, x] when dup; otherwise [x]) to base.');
    const takeRule = findDecl<RuleDecl>(decls, 'RuleDecl', 'take_bound_probe');
    const takeUser = compileRuleToEnglish(takeRule, userCtx);
    expect(takeUser).toContain('xs has at most n items');
    expect(takeUser).toContain('xs is not empty');
    expect(takeUser).toContain('xs is empty');

    // P0 #6: sequential preEffects order + conjunction bullets in laws
    const seqOp = findDecl<ActionDecl>(decls, 'ActionDecl', 'ordered_setup');
    const seqText = compileOperationToEnglish(seqOp, userCtx);
    expect(seqText).toContain('**Guards and setup:**');
    expect(seqText.indexOf('Lets decision')).toBeGreaterThanOrEqual(0);
    expect(seqText.indexOf('Lets decision')).toBeLessThan(seqText.indexOf('Refuses with'));
    expect(seqText.indexOf('Refuses with')).toBeLessThan(seqText.indexOf('Enforces'));
    expect(seqText).toContain('by (n when decision; otherwise 0)');

    const conjLaw = findDecl<LawDecl>(decls, 'LawDecl', 'multi_conjunct_law');
    const conjText = compileLawToEnglish(conjLaw, userCtx);
    expect(conjText).toContain('For every x:\n- ');
    expect(conjText.split('\n- ').length - 1).toBe(3);

    // P1: scalar self constraints, self.field omission, loop var binding, Fixed(any), nested quantifiers
    const pct = findDecl<TypeDecl>(decls, 'TypeDecl', 'Pct');
    const minOne = findDecl<TypeDecl>(decls, 'TypeDecl', 'MinOne');
    const aboveZero = findDecl<TypeDecl>(decls, 'TypeDecl', 'AboveZero');
    const atMostTen = findDecl<TypeDecl>(decls, 'TypeDecl', 'AtMostTen');
    const spanRec = findDecl<RecordDecl>(decls, 'RecordDecl', 'SpanRec');
    const aliasWhere = (d: TypeDecl) => (d.def.kind === 'alias' ? d.def.where : undefined);
    const pctWhere = aliasWhere(pct);
    const minOneWhere = aliasWhere(minOne);
    const aboveZeroWhere = aliasWhere(aboveZero);
    const atMostTenWhere = aliasWhere(atMostTen);
    if (pctWhere) expect(verbalizeConstraint(pctWhere, userCtx, 'scalar')).toBe('Must be between 0 and 100.');
    if (minOneWhere) expect(verbalizeConstraint(minOneWhere, userCtx, 'scalar')).toBe('Must be at least 1.');
    if (aboveZeroWhere) expect(verbalizeConstraint(aboveZeroWhere, userCtx, 'scalar')).toBe('Must be greater than 0.');
    if (atMostTenWhere) expect(verbalizeConstraint(atMostTenWhere, userCtx, 'scalar')).toBe('Must be at most 10.');
    if (spanRec.where) {
      const recText = verbalizeConstraint(spanRec.where, devCtx, 'record');
      expect(recText).toContain('`updated_at` is at least `created_at`');
      expect(recText).toContain('`trace_id` is not empty');
      expect(recText).not.toContain('`self`');
    }

    const filterMapRule = findDecl<RuleDecl>(decls, 'RuleDecl', 'active_ids');
    expect(compileRuleToEnglish(filterMapRule, devCtx)).toContain('for each `i` in `items` where `i`\'s `unit_price`');

    const fixedRule = findDecl<RuleDecl>(decls, 'RuleDecl', 'quota_is_fixed');
    const fixedOut = compileRuleToEnglish(fixedRule, userCtx);
    expect(fixedOut).toContain('Fixed(any)');
    expect(fixedOut).not.toContain('Any other case');

    const quantRule = findDecl<RuleDecl>(decls, 'RuleDecl', 'nested_quant_probe');
    const quantOut = compileRuleToEnglish(quantRule, userCtx);
    expect(quantOut).toContain('every a and b in xs satisfies');
    expect(quantOut.split('satisfies').length - 1).toBe(1);
  });

  test('enforces doc_surface_visibility policy across dev and user modes', () => {
    expect(isDocSurfaceVisible('doc_aud_dev', false, true)).toBe(true);
    expect(isDocSurfaceVisible('doc_aud_user', true, false)).toBe(true);
    expect(isDocSurfaceVisible('doc_aud_user', false, false)).toBe(false);
    expect(isDocSurfaceVisible('doc_aud_user', true, true)).toBe(false);
    expect(docTargetLangToId('doc_lang_ts')).toBe('ts');
    expect(docTargetLangToId('doc_lang_js')).toBe('js');
    expect(docTargetLangToId('doc_lang_python')).toBe('python');
    expect(docTargetLangToId('doc_lang_rust')).toBe('rust');
  });
});

describe('Multi-language target surface compiler', () => {
  const langs: readonly DocTargetLangId[] = ['ts', 'js', 'python', 'rust'];

  test('renders const declarations across all 4 targets with no canon fence', () => {
    const c = findDecl<ConstDecl>(decls, 'ConstDecl', 'MAX_BATCH');
    for (const lang of langs) {
      const out = renderConstSurface(c, lang);
      expect(out.startsWith(`\`\`\`${fenceLangForTarget(lang)}\n`)).toBe(true);
      expect(out).not.toContain('```canon');
    }
    expect(renderConstSurface(c, 'ts')).toContain('export const MAX_BATCH = 50 as const;');
    expect(renderConstSurface(c, 'js')).toContain('/** @type {50} */');
    expect(renderConstSurface(c, 'python')).toContain('MAX_BATCH: Final[int] = 50');
    expect(renderConstSurface(c, 'rust')).toContain('pub const MAX_BATCH: i64 = 50;');
  });

  test('renders all type declarations including : Int enums and unions', () => {
    const targets = [
      findDecl<RecordDecl>(decls, 'RecordDecl', 'Item'),
      findDecl<EnumDecl>(decls, 'EnumDecl', 'Lane'),
      findDecl<EnumDecl>(decls, 'EnumDecl', 'HttpStatus'),
      findDecl<LatticeDecl>(decls, 'LatticeDecl', 'Trust'),
      findDecl<TypeDecl>(decls, 'TypeDecl', 'Msg'),
      findDecl<TypeDecl>(decls, 'TypeDecl', 'UserId'),
      findDecl<TypeDecl>(decls, 'TypeDecl', 'Count'),
      findDecl<EntityDecl>(decls, 'EntityDecl', 'Order'),
      findDecl<MixinDecl>(decls, 'MixinDecl', 'Timestamps'),
      findDecl<AtomDecl>(decls, 'AtomDecl', 'Tag'),
    ];
    for (const lang of langs) {
      for (const t of targets) {
        const out = renderTypeSurface(t, lang);
        expect(out.startsWith(`\`\`\`${lang}\n`)).toBe(true);
        expect(out).not.toContain('```canon');
      }
    }
    expect(renderTypeSurface(findDecl<EnumDecl>(decls, 'EnumDecl', 'HttpStatus'), 'ts')).toContain('200 | 404');
    expect(renderTypeSurface(findDecl<EnumDecl>(decls, 'EnumDecl', 'HttpStatus'), 'python')).toContain('IntEnum');
    expect(renderTypeSurface(findDecl<EnumDecl>(decls, 'EnumDecl', 'HttpStatus'), 'rust')).toContain('#[repr(i64)]');
  });

  test('omits dropped and ghost fields in rendered views', () => {
    const order = findDecl<EntityDecl>(decls, 'EntityDecl', 'Order');
    const view = findDecl<ViewDecl>(decls, 'ViewDecl', 'PublicOrder');
    for (const lang of langs) {
      const out = renderViewSurface(view, lang, order);
      expect(out).not.toContain('secret_audit');
      expect(out).not.toContain('secretAudit');
      expect(out).not.toContain('notes');
    }
    expect(renderViewSurface(view, 'ts', order)).toContain('total: number;');
    expect(renderViewSurface(view, 'ts', order)).toContain('displayTag: string;');
    expect(renderViewSurface(view, 'python', order)).toContain('display_tag: str');
  });

  test('renders callable signatures and ports with target casing conventions', () => {
    const action = findDecl<ActionDecl>(decls, 'ActionDecl', 'submit_batch');
    const externFn = findDecl<ExternFnDecl>(decls, 'ExternFnDecl', 'compute_hash');
    const port = findDecl<PortDecl>(decls, 'PortDecl', 'Notifier');

    expect(renderCallableSignatureSurface(action, 'ts')).toContain('export function submitBatch(qty: number): Result<number, string>;');
    expect(renderCallableSignatureSurface(action, 'js')).toContain('@param {number} qty');
    expect(renderCallableSignatureSurface(action, 'python')).toContain('def submit_batch(qty: int) -> Result[int, str]: ...');
    expect(renderCallableSignatureSurface(action, 'rust')).toContain('pub fn submit_batch(qty: i64) -> Result<i64, String>');
    expect(renderCallableSignatureSurface(externFn, 'ts')).toContain('computeHash(rawText: string): string');

    expect(renderPortSurface(port, 'ts')).toContain('sendNotice(targetEmail: string): Result<void, string>;');
    expect(renderPortSurface(port, 'python')).toContain('class Notifier(Protocol):');
    expect(renderPortSurface(port, 'rust')).toContain('pub trait Notifier {');
  });
});
