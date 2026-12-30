import { describe, expect, test } from 'bun:test';
import {
  checkLawRecitationHygiene,
  checkProgram,
  checkSpecIslandsHygiene,
  checkSpecModelingHygiene,
  checkExamplesWitnessHygiene,
  parse,
  parseCanonConfig,
} from '../src/core/index.ts';

function runSpec(source: string, toml = '[hygiene]\npreset = "full"\n', file = 'specs/demo.canon') {
  const parsed = parse(source, file);
  expect(parsed.diagnostics).toEqual([]);
  const checked = checkProgram([{ file, ast: parsed.ast! }]);
  expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  const config = parseCanonConfig(toml);
  return { program: checked.program, config };
}

describe('Wave 5.5 / Wave 6 — Spec-Modeling & Review Hygiene', () => {
  test('W529 flags structural record TypeDecl shadow twins (ignoring 1-member tag enums) and singleton tag enum clusters', () => {
    const spec = [
      'canon 1.0',
      'area demo',
      'pub enum AttemptKind = attempt',
      'pub enum IntentKind = intent',
      'pub type AttemptMeta = { kind: AttemptKind, run_id: String, step_id: String, actor: String, tenant: String }',
      'pub type IntentMeta = { kind: IntentKind, run_id: String, step_id: String, actor: String, tenant: String }',
      '',
    ].join('\n');
    const { program, config } = runSpec(spec);
    const diags = checkSpecIslandsHygiene(program, config).filter(d => d.code === 'W529');
    expect(diags.some(d => d.message.includes('IntentMeta') && d.message.includes('shadow twin'))).toBe(true);
    expect(diags.some(d => d.message.includes('IntentKind') && d.message.includes('Single-variant enum'))).toBe(true);
  });

  test('W528 flags vacuous extern fn and port op contracts while allowing real postconditions', () => {
    const spec = [
      'canon 1.0',
      'area demo',
      'pub enum CelErr = cel_invalid_expression | cel_non_boolean',
      'pub enum StoreErr = not_found | unavailable',
      'pub extern fn cel_guard_eval_status(expr: String) -> Result<Bool, CelErr>',
      '  ensures res => match res {',
      '    | ok(let b) => b == true or b == false',
      '    | err(let e) => e == cel_invalid_expression or e == cel_non_boolean',
      '  }',
      '  because "Evaluate CEL guard expression."',
      'pub extern fn real_add(x: Int) -> Result<Int, CelErr>',
      '  ensures res => match res {',
      '    | ok(let v) => v == x + 1',
      '    | err(_) => true',
      '  }',
      '  because "Add one."',
      'pub port BlobStore because "Blob storage." {',
      '  op put(n: Int) -> Result<Int, StoreErr>',
      '    ensures res => is_ok(res) or is_err(res)',
      '    because "Store payload."',
      '}',
      '',
    ].join('\n');
    const { program, config } = runSpec(spec);
    const w528 = checkLawRecitationHygiene(program, config).filter(d => d.code === 'W528');
    expect(w528.some(d => d.message.includes('cel_guard_eval_status'))).toBe(true);
    expect(w528.some(d => d.message.includes('BlobStore.put'))).toBe(true);
    expect(w528.some(d => d.message.includes('real_add'))).toBe(false);
  });

  test('W532 flags zero-step pure-dump examples in stateful areas without flagging smaller examples', () => {
    const expects = Array.from({ length: 18 }, (_, i) => `  expect r${i % 6}(${i}) == ${i}`).join('\n');
    const rules = Array.from({ length: 6 }, (_, i) => `pub rule r${i}(x: Int) -> Int because "Rule ${i}." = x`).join('\n');
    const spec = [
      'canon 1.0',
      'area demo',
      'state { var total: Int = 0 }',
      'action inc() -> Int because "Increment." {',
      '  state.total := state.total + 1',
      '  return next(state.total)',
      '}',
      rules,
      'example "big pure dump"',
      '  because "Too many pure expects in stateful area."',
      '{',
      expects,
      '}',
      'example "small pure check"',
      '  because "Small focused check."',
      '{',
      '  expect r0(1) == 1',
      '  expect r1(2) == 2',
      '}',
      '',
    ].join('\n');
    const { program, config } = runSpec(spec);
    const w532 = checkExamplesWitnessHygiene(program, config).filter(d => d.code === 'W532');
    expect(w532.some(d => d.message.includes('big pure dump'))).toBe(true);
    expect(w532.some(d => d.message.includes('small pure check'))).toBe(false);
  });

  test('W538 detects all 5 modeling anti-patterns and ignores clean grid/ghost/enum idioms', () => {
    const spec = [
      'canon 1.0',
      'area demo',
      'pub enum Mode = fast | safe',
      'pub enum Tier = free | pro',
      'state {',
      '  var total: Int = 0',
      '  var audit_hits: Int = 0',
      '  ghost var good_hits: Int = 0',
      '}',
      'pub entity WorkflowRun {',
      '  key id: String',
      '  step1_state: String',
      '  var step1_dispatches: Int = 0',
      '  step2_state: String',
      '  var step2_dispatches: Int = 0',
      '}',
      'pub rule prio_rule(m: Mode, t: Tier) -> Int by priority',
      '  because "Should be a grid."',
      '{',
      '  when m == fast and t == pro => 1',
      '  when m == fast => 2',
      '  otherwise => 3',
      '}',
      'pub rule soup_rule(has_a: Bool, a_ok: Bool, a_match: Bool) -> Bool',
      '  because "Gated booleans."',
      '= if has_a then (a_ok and a_match) else false',
      'pub rule stringly_err(m: Mode) -> String',
      '  because "Closed snake_case codes."',
      '= if m == fast then "fast_failed" else "safe_blocked"',
      'pub grid clean_ortho(a: Bool, b: Bool, c: Bool, d: Bool) -> Bool',
      '  because "Orthogonal bools in grid stay clean."',
      '{',
      '  | a     | b     | c     | d     | => allowed |',
      '  | true  | _     | _     | _     | => true  |',
      '  | false | true  | _     | _     | => true  |',
      '  | false | false | true  | _     | => true  |',
      '  | false | false | false | true  | => true  |',
      '  | false | false | false | false | => false |',
      '}',
      'action bump() -> Int because "Mutate state and counters." {',
      '  state.total := state.total + 1',
      '  state.audit_hits := state.audit_hits + 1',
      '  ghost { state.good_hits := state.good_hits + 1 }',
      '  return next(state.total)',
      '}',
      'invariant counters_nonneg because "Audit counter stays non-negative." { state.audit_hits >= 0 and state.good_hits >= 0 }',
      '',
    ].join('\n');
    const { program, config } = runSpec(spec);
    const w539 = checkSpecModelingHygiene(program, config).filter(d => d.code === 'W538');
    expect(w539.some(d => d.message.includes('prio_rule'))).toBe(true);
    expect(w539.some(d => d.message.includes('soup_rule'))).toBe(true);
    expect(w539.some(d => d.message.includes('stringly_err'))).toBe(true);
    expect(w539.some(d => d.message.includes('WorkflowRun'))).toBe(true);
    expect(w539.some(d => d.message.includes('audit_hits'))).toBe(true);
    expect(w539.some(d => d.message.includes('clean_ortho'))).toBe(false);
    expect(w539.some(d => d.message.includes('good_hits'))).toBe(false);
  });

  test('W538 defaults to warn, honors preset="none"/spec_modeling="off"/allowlist, and promotes under deny/strict', () => {
    const spec = [
      'canon 1.0',
      'area demo',
      'pub enum Mode = fast | safe',
      'pub rule stringly_err(m: Mode) -> String because "Closed snake_case codes." = if m == fast then "fast_failed" else "safe_blocked"',
      '',
    ].join('\n');
    const def = runSpec(spec, '');
    const defW539 = checkSpecModelingHygiene(def.program, def.config);
    expect(defW539).toHaveLength(1);
    expect(defW539[0]!.code).toBe('W538');
    expect(defW539[0]!.severity).toBe('warning');

    const denied = runSpec(spec, '[hygiene]\ndeny = ["W*"]\n');
    const deniedW539 = checkSpecModelingHygiene(denied.program, denied.config);
    expect(deniedW539).toHaveLength(1);
    expect(deniedW539[0]!.severity).toBe('error');

    const strict = runSpec(spec, '[hygiene]\npreset = "strict"\n');
    expect(checkSpecModelingHygiene(strict.program, strict.config)[0]!.severity).toBe('error');

    const presetNone = runSpec(spec, '[hygiene]\npreset = "none"\n');
    expect(checkSpecModelingHygiene(presetNone.program, presetNone.config)).toEqual([]);

    const off = runSpec(spec, '[hygiene]\npreset = "strict"\n\n[hygiene.specs]\nspec_modeling = "off"\n');
    expect(checkSpecModelingHygiene(off.program, off.config)).toEqual([]);

    const allowed = runSpec(spec, '[hygiene]\npreset = "full"\n\n[hygiene.specs]\nallowlist = ["W538|demo::stringly_err"]\n');
    expect(checkSpecModelingHygiene(allowed.program, allowed.config)).toEqual([]);
  });

  test('Neon review regressions: shared mixin W529, refuse-read counter W538, cross-param priority rule W538, and cases boolean soup', () => {
    const mixinSpec = [
      'canon 1.0',
      'area demo',
      'pub mixin CommonMeta {',
      '  run_id: String',
      '  step_id: String',
      '  actor: String',
      '  tenant: String',
      '}',
      'pub record AttemptMeta { ...CommonMeta, extra_a: Int }',
      'pub record IntentMeta { ...CommonMeta, extra_b: Int }',
      '',
    ].join('\n');
    const m = runSpec(mixinSpec);
    expect(checkSpecIslandsHygiene(m.program, m.config).filter(d => d.code === 'W529' && d.message.includes('shadow twin'))).toEqual([]);

    const modSpec = [
      'canon 1.0',
      'area demo',
      'pub enum TryErr = too_many',
      'state { var attempts: Int = 0 }',
      'action try_op() -> Int ! TryErr because "Attempts limited by refuse guard." {',
      '  refuse when state.attempts >= 3 => too_many',
      '  state.attempts := state.attempts + 1',
      '  return next(state.attempts)',
      '}',
      'invariant attempts_nonneg because "Non-negative attempts." { state.attempts >= 0 }',
      'pub rule rel_rule(a: Int(min: 0, max: 5), b: Int(min: 0, max: 5)) -> Int by priority',
      '  because "Cross-param comparison cannot be a grid."',
      '{',
      '  when a < b => 1',
      '  when a == b => 2',
      '  otherwise => 3',
      '}',
      'pub rule cases_soup(has_x: Bool, x_ok: Bool, x_valid: Bool) -> Bool by priority',
      '  because "Gated booleans in cases rule."',
      '{',
      '  when has_x and x_ok and x_valid => true',
      '  when has_x => false',
      '  otherwise => false',
      '}',
      '',
    ].join('\n');
    const md = runSpec(modSpec);
    const w539 = checkSpecModelingHygiene(md.program, md.config).filter(d => d.code === 'W538');
    expect(w539.some(d => d.message.includes('attempts'))).toBe(false);
    expect(w539.some(d => d.message.includes('rel_rule'))).toBe(false);
    expect(w539.some(d => d.message.includes('cases_soup'))).toBe(true);
  });
});
