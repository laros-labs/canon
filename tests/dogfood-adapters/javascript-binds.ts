/**
 * Dogfood bindings for `specs/canon_targets/canon_javascript.canon`.
 *
 * Delegates strict `tsc --allowJs --checkJs` execution to `src/targets/ts/js-checkjs-verify.ts`
 * so `typescript` imports stay strictly inside `src/targets/ts/` per `canon.toml`.
 */

import { checkProgram } from '../../src/core/checker.ts';
import { parse } from '../../src/core/parser.ts';
import type { JsFeature } from '../../src/targets/canon_targets.types.canon.ts';
import { typecheckEmittedJsFiles } from '../../src/targets/ts/js-checkjs-verify.ts';
import { emitJsFromProgram, type JsFeatureName } from '../../src/targets/ts/js-emit-helper.ts';

export { typecheckEmittedJsFiles };

const JS_FEAT_NAME: Readonly<Record<JsFeature, JsFeatureName>> = {
  js_feat_app: 'app',
  js_feat_validator: 'validator',
  js_feat_store: 'store',
  js_feat_oracle: 'oracle',
  js_feat_adapter: 'adapter',
  js_feat_port: 'port',
};

const MINI_FULL_FEATURE_SPEC = `canon 1.0
area js_probe

pub enum Tier = free | pro

pub record Account {
  id: String(len: 1..32)
  tier: Tier
  balance: Decimal(12, 2)
  note: String?
}

entity Wallet {
  key id: String
  var balance: Int = 0
  var label: String = ""
}

pub port Clock
  because "Provides monotonic timestamp."
{
  op now() -> Result<Int, String>
    because "Returns current tick."
}

pub rule fee_bps(tier: Tier, amount: Decimal(12, 2)) -> Int
  because "Computes fee in basis points."
  = match tier {
    | free => if amount >= decimal_from_int(100, 2) then 250 else 300
    | pro => 100
  }

pub action deposit(id: String, delta: Int) -> Int ! String
  because "Adds funds to wallet."
{
  refuse when delta <= 0 => "non_positive"
  let matched = { w for w in instances(Wallet) where w.id == id }
  refuse when count(matched) == 0 => "missing_wallet"
  let w = choose wx in matched
  let next_bal = w.balance + delta
  w.balance := next_bal
  return next_bal
}

pub query get_balance(id: String) -> Int?
  because "Reads wallet balance if present."
{
  let matched = [w.balance for w in instances(Wallet) where w.id == id]
  return list_find(matched, fn(v) => true)
}
`;

const strictCheckCache = new Map<JsFeature, boolean>();

/** Live conformance probe for `canon_targets::live_js_jsdoc_strict_check_ok`. */
export function liveJsJsdocStrictCheckOk(feat: JsFeature): boolean {
  const cached = strictCheckCache.get(feat);
  if (cached !== undefined) return cached;

  const parsed = parse(MINI_FULL_FEATURE_SPEC, 'js_probe.canon');
  if (parsed.ast === null || parsed.diagnostics.some(d => d.severity === 'error')) {
    strictCheckCache.set(feat, false);
    return false;
  }
  const checked = checkProgram([{ file: 'js_probe.canon', ast: parsed.ast }], {});
  if (checked.diagnostics.some(d => d.severity === 'error')) {
    strictCheckCache.set(feat, false);
    return false;
  }
  const featName = JS_FEAT_NAME[feat];
  const emitFeatures: readonly JsFeatureName[] = featName === 'app' ? ['app'] : ['app', featName];
  const files = emitJsFromProgram(checked.program, {
    features: emitFeatures,
    codegen: { runtime: 'shared', exports: 'auto', function_case: 'camel' },
  });
  const errs = typecheckEmittedJsFiles(files);
  if (errs.length > 0) {
    console.error(`[liveJsJsdocStrictCheckOk:${feat}] checkJs errors:\n${errs.join('\n')}`);
  }
  const ok = files.length > 0 && errs.length === 0;
  strictCheckCache.set(feat, ok);
  return ok;
}
