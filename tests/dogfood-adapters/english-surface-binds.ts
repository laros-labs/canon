/**
 * Dogfood adapter binding for `specs/canon_targets/canon_english.canon`.
 * Exercises the live composable English verbalizer and multi-language API surface
 * compiler across all 4 `DocTargetLang` values and both `DocAudienceMode` values.
 */

import type {
  ActionDecl,
  ConstDecl,
  EntityDecl,
  EnumDecl,
  ExampleDecl,
  GridDecl,
  LawDecl,
  PortDecl,
  RecordDecl,
  RuleDecl,
  ViewDecl,
} from '../../src/core/ast.ts';
import { checkProgram, parse } from '../../src/core/index.ts';
import {
  compileExampleToEnglish,
  compileGridToHumanTable,
  compileLawToEnglish,
  compileOperationToEnglish,
  compileRuleToEnglish,
} from '../../src/core/markdown/english-decls.ts';
import { buildConstValues, detectRuleIdiom } from '../../src/core/markdown/english-expr.ts';
import {
  createEnglishPolicyContext,
  docTargetLangToId,
  isDocSurfaceVisible,
} from '../../src/core/markdown/english-policy.ts';
import {
  fenceLangForTarget,
  renderCallableSignatureSurface,
  renderConstSurface,
  renderPortSurface,
  renderTypeSurface,
  renderViewSurface,
} from '../../src/core/markdown/target-surface.ts';
import type { DocAudienceMode, DocTargetLang } from '../../src/targets/canon_targets.types.canon.ts';

const PROBE_SPEC = `canon 1.0

area eng_probe

pub const MAX_BATCH: Int because "Caps batch size." = 50

pub enum Priority = low | fast_lane | high_value

pub enum HttpCode: Int = ok_code = 200 | err_code = 500

pub record Payload {
  recipient_name: String
  amount: Int
}

pub entity Order {
  key id: String
  var total_cents: Int = 0
  ghost internal_flag: Bool = false
}

state {
  var count: Int = 0
}

pub rule clamp_qty(qty: Int, lo: Int, hi: Int) -> Int
  because "Keeps quantity in bounds."
  = if qty < lo then lo else if qty > hi then hi else qty

pub rule base_fee(x: Int) -> Int
  because "Computes fallback fee."
  = x + 1

pub rule dispatch_fee(x: Int, high_value: Bool) -> Int
  because "Overrides fee for high-value items."
  = if high_value then 0 else base_fee(x)

pub rule describe_priority(p: Priority) -> String
  because "Formats priority tier."
  = match p {
    | low => "standard"
    | fast_lane => "priority"
    | high_value => "vip"
  }

pub grid route_order(fast_lane: Bool, high_value: Bool) -> String
  because "Routes orders by lane and value."
{
  | fast_lane | high_value | => route    |
  | true      | true       | => "vip"    |
  | true      | false      | => "fast"   |
  | false     | _          | => "normal" |
}

pub action place_order(qty: Int) -> Int ! String
  because "Places an order."
{
  refuse when qty > MAX_BATCH => "too_many"
  state.count := state.count + qty
  return next(state.count)
}

pub view PublicOrder of Order
  because "Exposes safe order fields."
{
  keep id
  keep total_cents
  drop internal_flag
}

pub port Mailer because "Sends order notifications." {
  @idempotent
  op send_mail(to: String) -> Result<Unit, String>
    because "Delivers mail."
}

law clamp_bounded [pure]
  because "clamp_qty stays inside bounds."
{
  for any q: Int(min: 0, max: 10):
    (q >= 0) implies (clamp_qty(q, 2, 8) >= 2 and clamp_qty(q, 2, 8) <= 8)
}

example "clamps and places orders"
  because "Verifies clamping and action flow."
{
  let target_amt = decimal_from_int(1250, 2)
  expect clamp_qty(0, 2, 8) == 2
  expect clamp_qty(10, 2, 8) == 8
  expect target_amt == decimal_from_int(1250, 2)
  step ok(new_total) = place_order(3)
  expect new_total >= 3
  step ok(unused_ack) = place_order(1)
}
`;

interface ParsedProbe {
  readonly consts: ReadonlyMap<string, string>;
  readonly maxBatch: ConstDecl;
  readonly priority: EnumDecl;
  readonly httpCode: EnumDecl;
  readonly payload: RecordDecl;
  readonly order: EntityDecl;
  readonly clampRule: RuleDecl;
  readonly dispatchRule: RuleDecl;
  readonly matchRule: RuleDecl;
  readonly routeGrid: GridDecl;
  readonly placeAction: ActionDecl;
  readonly publicOrder: ViewDecl;
  readonly mailer: PortDecl;
  readonly clampLaw: LawDecl;
  readonly smokeEx: ExampleDecl;
}

let cachedProbe: ParsedProbe | null = null;

function getProbe(): ParsedProbe {
  if (cachedProbe !== null) return cachedProbe;
  const file = 'specs/eng_probe.canon';
  const parsed = parse(PROBE_SPEC, file);
  if (parsed.ast === null || parsed.diagnostics.some(d => d.severity === 'error')) {
    throw new Error(`eng_probe parse failed: ${parsed.diagnostics.map(d => `${d.code}:${d.message}`).join('; ')}`);
  }
  const checked = checkProgram([{ file, ast: parsed.ast }]);
  if (checked.diagnostics.some(d => d.severity === 'error')) {
    throw new Error(`eng_probe check failed: ${checked.diagnostics.map(d => `${d.code}:${d.message}`).join('; ')}`);
  }
  const decls = checked.program.areaOrder[0]!.spec.decls;
  const byName = <T>(kind: string, name: string): T =>
    decls.find(d => d.kind === kind && 'name' in d && d.name !== undefined && ('name' in d.name ? d.name.name : d.name.value) === name) as T;

  cachedProbe = {
    consts: buildConstValues(decls),
    maxBatch: byName<ConstDecl>('ConstDecl', 'MAX_BATCH'),
    priority: byName<EnumDecl>('EnumDecl', 'Priority'),
    httpCode: byName<EnumDecl>('EnumDecl', 'HttpCode'),
    payload: byName<RecordDecl>('RecordDecl', 'Payload'),
    order: byName<EntityDecl>('EntityDecl', 'Order'),
    clampRule: byName<RuleDecl>('RuleDecl', 'clamp_qty'),
    dispatchRule: byName<RuleDecl>('RuleDecl', 'dispatch_fee'),
    matchRule: byName<RuleDecl>('RuleDecl', 'describe_priority'),
    routeGrid: byName<GridDecl>('GridDecl', 'route_order'),
    placeAction: byName<ActionDecl>('ActionDecl', 'place_order'),
    publicOrder: byName<ViewDecl>('ViewDecl', 'PublicOrder'),
    mailer: byName<PortDecl>('PortDecl', 'Mailer'),
    clampLaw: byName<LawDecl>('LawDecl', 'clamp_bounded'),
    smokeEx: byName<ExampleDecl>('ExampleDecl', 'clamps and places orders'),
  };
  return cachedProbe;
}

/** Verifies English verbalization and target-surface compilation for a `(lang, aud)` pair. */
export function liveEnglishAndSurfaceOk(lang: string, aud: string): boolean {
  const probe = getProbe();
  const targetLang = lang as DocTargetLang;
  const audience = aud as DocAudienceMode;
  const langId = docTargetLangToId(targetLang);
  const ctx = createEnglishPolicyContext(audience, probe.consts);

  // Visibility policy checks.
  if (audience === 'doc_aud_user' && isDocSurfaceVisible(audience, false, false)) return false;
  if (audience === 'doc_aud_user' && isDocSurfaceVisible(audience, true, true)) return false;
  if (!isDocSurfaceVisible(audience, true, false)) return false;

  // Idiom detection & English prose checks.
  if (probe.clampRule.body.kind !== 'expr' || detectRuleIdiom(probe.clampRule.body.expr, ctx) !== 'idiom_clamp_bounds') {
    return false;
  }
  if (probe.dispatchRule.body.kind !== 'expr' || detectRuleIdiom(probe.dispatchRule.body.expr, ctx) !== 'idiom_guard_delegate') {
    return false;
  }
  if (probe.matchRule.body.kind !== 'expr' || detectRuleIdiom(probe.matchRule.body.expr, ctx) !== 'idiom_match_cases') {
    return false;
  }
  const clampProse = compileRuleToEnglish(probe.clampRule, ctx);
  if (!clampProse.includes('Clamps')) return false;
  const gridProse = compileGridToHumanTable(probe.routeGrid, ctx);
  if (audience === 'doc_aud_user' && (!gridProse.includes('Yes') || !gridProse.includes('No') || !gridProse.includes('Any'))) {
    return false;
  }
  const opProse = compileOperationToEnglish(probe.placeAction, ctx);
  if (audience === 'doc_aud_user' && !opProse.includes('50')) return false;
  if (audience === 'doc_aud_dev' && (!opProse.includes('`MAX_BATCH`') || !opProse.includes('`50`'))) return false;
  const lawProse = compileLawToEnglish(probe.clampLaw, ctx);
  if (!lawProse.includes('For every')) return false;
  const exProse = compileExampleToEnglish(probe.smokeEx, ctx);
  if (!exProse.includes('succeeds with') || !exProse.includes('→ succeeds.') || !exProse.includes('Outcomes for')) return false;

  // Target surface checks (never emits ```canon fences).
  const fence = fenceLangForTarget(langId);
  if (fence === 'canon') return false;
  const blocks = [
    renderConstSurface(probe.maxBatch, langId),
    renderTypeSurface(probe.priority, langId),
    renderTypeSurface(probe.httpCode, langId),
    renderTypeSurface(probe.payload, langId),
    renderViewSurface(probe.publicOrder, langId, probe.order),
    renderCallableSignatureSurface(probe.placeAction, langId),
    renderPortSurface(probe.mailer, langId),
  ];
  for (const b of blocks) {
    if (!b.startsWith(`\`\`\`${fence}\n`) || b.startsWith('```canon')) return false;
  }
  const viewBlock = blocks[4]!;
  if (viewBlock.includes('internal_flag') || viewBlock.includes('internalFlag')) return false;
  return true;
}
