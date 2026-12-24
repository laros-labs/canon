/**
 * Live Track T3 dogfood bindings (F01, F04, F05, F19).
 *
 * Every exported function executes the real Canon checker, IR ghost-erasure pass,
 * Core Decimal evaluator, emitted TypeScript runtime, or emitted Python runtime.
 * Zero short-circuits to generated `canon_core.rules.canon.ts` rules.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type {
  DecimalBoundOutcome,
  EffectKind,
  ErasedContextKind,
  FoldAccRecheckVerdict,
  FoldClosureVerdict,
  GhostEffectVerdict,
} from '../../src/core/canon_core.types.canon.ts';
import { checkProgram } from '../../src/core/checker.ts';
import { CanonDecimalError, decimalFromInt, divDecimal, parseDecimalLiteral, type CanonDecimal } from '../../src/core/eval/decimal.ts';
import { lowerProgram } from '../../src/core/ir/lower.ts';
import { stripGhostIr } from '../../src/core/ir/strip-ghost.ts';
import { parse } from '../../src/core/parser.ts';
import { compilePythonFamily } from '../../src/targets/python/family.ts';
import { compileTsFamily } from '../../src/targets/ts/family.ts';

type DecimalBoundVector =
  | 'dec_from_int_zero_s38'
  | 'dec_from_int_one_s38'
  | 'dec_from_int_neg1_s38'
  | 'dec_from_int_max_fit_s36'
  | 'dec_from_int_over_fit_s36'
  | 'dec_div_one_one_s38'
  | 'dec_div_neg1_one_s38'
  | 'dec_div_zero_one_s38'
  | 'dec_div_rounding_carry_s38'
  | 'dec_div_max_fit_s38'
  | 'dec_div_by_zero_vec';

type TsDecimalBoundCase =
  | 'ts_dec_from_int_zero_s38'
  | 'ts_dec_from_int_one_s38'
  | 'ts_dec_from_int_neg1_s38'
  | 'ts_dec_from_int_max_fit_s36'
  | 'ts_dec_from_int_over_fit_s36'
  | 'ts_dec_div_one_one_s38'
  | 'ts_dec_div_neg1_one_s38'
  | 'ts_dec_div_zero_one_s38'
  | 'ts_dec_div_rounding_carry_s38'
  | 'ts_dec_div_max_fit_s38'
  | 'ts_dec_div_by_zero';

type PyDecimalBoundCase =
  | 'py_dec_from_int_zero_s38'
  | 'py_dec_from_int_one_s38'
  | 'py_dec_from_int_neg1_s38'
  | 'py_dec_from_int_max_fit_s36'
  | 'py_dec_from_int_over_fit_s36'
  | 'py_dec_div_one_one_s38'
  | 'py_dec_div_neg1_one_s38'
  | 'py_dec_div_zero_one_s38'
  | 'py_dec_div_rounding_carry_s38'
  | 'py_dec_div_max_fit_s38'
  | 'py_dec_div_by_zero';

type FoldBodyShape =
  | 'fold_body_unbounded_add'
  | 'fold_body_unbounded_mul'
  | 'fold_body_round_still_widens'
  | 'fold_body_fit_closed'
  | 'fold_body_fit_wider'
  | 'fold_body_max_select'
  | 'fold_body_sum_aggregate';

function checkInline(src: string, file = 't3_probe.canon') {
  const parsed = parse(src, file, { checkFileName: false });
  if (parsed.ast === null || parsed.diagnostics.some(d => d.severity === 'error')) {
    return { program: null, errors: parsed.diagnostics.filter(d => d.severity === 'error') };
  }
  const checked = checkProgram([{ file, ast: parsed.ast }], { skipRuntimeChecks: true });
  return { program: checked.program, errors: checked.diagnostics.filter(d => d.severity === 'error') };
}

function resolvePythonBin(): string {
  const repoRoot = resolve(import.meta.dirname, '../..');
  const venvPy = join(repoRoot, '.venv', 'bin', 'python');
  if (existsSync(venvPy)) return venvPy;
  return 'python3';
}

function mapDecimalErr(err: unknown): DecimalBoundOutcome {
  if (err instanceof CanonDecimalError) {
    if (err.code === 'div_by_zero') return 'dec_div_by_zero';
    if (err.code === 'overflow') return 'dec_overflow';
    return 'dec_invalid_params';
  }
  const msg = String(err);
  if (msg.includes('division by zero')) return 'dec_div_by_zero';
  if (msg.includes('overflow') || msg.includes('exceeds precision')) return 'dec_overflow';
  return 'dec_invalid_params';
}

// ---------------------------------------------------------------------------
// F01: Live ghost-effect rejection & pure ghost erasure
// ---------------------------------------------------------------------------

export function liveF01GhostEffectVerdict(ctx: ErasedContextKind, eff: EffectKind): GhostEffectVerdict {
  const expr = eff === 'effect_pure' ? '1' : eff === 'effect_direct_observable' ? 'next_seq(state.total)' : 'seq_helper()';
  const helperDecl =
    eff === 'effect_transitive_observable'
      ? `rule seq_helper() -> Int\n  because "Transitive observable effect."\n  = next_seq(state.total)\n`
      : '';
  const ghostRuleDecl = ctx === 'erased_ghost_arg' ? `ghost rule g_rule(v: Int) -> Int\n  because "Ghost rule probe."\n  = ${expr}\n` : '';
  const ghostStateDecl = ctx === 'erased_ghost_init' ? `  ghost var g_init: Int = ${expr}\n` : '';
  let actionBody = '  return next(state.total)\n';
  if (ctx === 'erased_ghost_branch') {
    actionBody = `  ghost {\n    state.secret := ${expr}\n  }\n  return next(state.total)\n`;
  } else if (ctx === 'erased_ghost_condition') {
    actionBody = `  if ${expr} > 0 {\n    state.secret := v\n  }\n  return next(state.total)\n`;
  } else if (ctx === 'erased_ghost_init') {
    actionBody = `  let g = state.g_init\n  state.secret := g\n  return next(state.total)\n`;
  } else if (ctx === 'erased_ghost_iterator') {
    actionBody = `  for each x in (if ${expr} > 0 then [1] else [2]) {\n    state.secret := x\n  }\n  return next(state.total)\n`;
  } else if (ctx === 'erased_ghost_arg') {
    actionBody = `  state.secret := g_rule(v)\n  return next(state.total)\n`;
  } else if (ctx === 'erased_ghost_assignment') {
    actionBody = `  state.secret := ${expr}\n  return next(state.total)\n`;
  } else {
    actionBody = `  state.total := ${expr}\n  return next(state.total)\n`;
  }

  const src = `canon 0.9
area t3_f01_probe
state {
  var total: Int = 0
  ghost var secret: Int = 0
${ghostStateDecl}}
${helperDecl}${ghostRuleDecl}pub action act(v: Int) -> Int
  because "F01 probe action."
{
${actionBody}}
`;
  const res = checkInline(src, 't3_f01_probe.canon');
  if (res.errors.some(d => d.code === 'E320')) return 'ghost_effect_reject_e320';
  if (res.program === null) return 'ghost_effect_reject_e320';
  const stripped = stripGhostIr(lowerProgram(res.program)).areas.get('t3_f01_probe')!;
  const actEffects = stripped.actions.find(a => a.name === 'act')?.effects ?? [];
  if (ctx === 'runtime_context') {
    return actEffects.length > 0 ? 'ghost_effect_ok_keep' : 'ghost_effect_reject_e320';
  }
  return actEffects.length === 0 ? 'ghost_effect_ok_erase' : 'ghost_effect_ok_keep';
}

// ---------------------------------------------------------------------------
// F04: Live Decimal(38, S) bounds across Core, emitted TS, and emitted Python
// ---------------------------------------------------------------------------

const NINE_38 = '0.' + '9'.repeat(38);
const NINE_37_8 = '0.' + '9'.repeat(37) + '8';

function evalCoreDecVector(v: DecimalBoundVector): DecimalBoundOutcome {
  try {
    let out: CanonDecimal;
    switch (v) {
      case 'dec_from_int_zero_s38':
        out = decimalFromInt(0n, 38);
        break;
      case 'dec_from_int_one_s38':
        out = decimalFromInt(1n, 38);
        break;
      case 'dec_from_int_neg1_s38':
        out = decimalFromInt(-1n, 38);
        break;
      case 'dec_from_int_max_fit_s36':
        out = decimalFromInt(99n, 36);
        break;
      case 'dec_from_int_over_fit_s36':
        out = decimalFromInt(100n, 36);
        break;
      case 'dec_div_one_one_s38':
        out = divDecimal(parseDecimalLiteral('1'), parseDecimalLiteral('1'), 38, 'half_even');
        break;
      case 'dec_div_neg1_one_s38':
        out = divDecimal(parseDecimalLiteral('-1'), parseDecimalLiteral('1'), 38, 'half_even');
        break;
      case 'dec_div_zero_one_s38':
        out = divDecimal(parseDecimalLiteral('0'), parseDecimalLiteral('1'), 38, 'half_even');
        break;
      case 'dec_div_rounding_carry_s38':
        out = divDecimal(parseDecimalLiteral(NINE_38), parseDecimalLiteral(NINE_37_8), 38, 'half_even');
        break;
      case 'dec_div_max_fit_s38':
        out = divDecimal(parseDecimalLiteral(NINE_38), parseDecimalLiteral('1'), 38, 'half_even');
        break;
      case 'dec_div_by_zero_vec':
        out = divDecimal(parseDecimalLiteral('1'), parseDecimalLiteral('0'), 2, 'half_even');
        break;
    }
    const mag = out.mantissa < 0n ? -out.mantissa : out.mantissa;
    return mag < 10n ** 38n ? 'dec_fits' : 'dec_overflow';
  } catch (err) {
    return mapDecimalErr(err);
  }
}

export function liveF04CoreDecimalBound(v: DecimalBoundVector): DecimalBoundOutcome {
  return evalCoreDecVector(v);
}

const F04_PROBE_SPEC = `canon 0.9
area t3_f04_probe
pub rule r_from_int_zero_s38() -> Decimal(38, 38)
  because "Zero fits Decimal(38, 38)."
  = decimal_from_int(0, 38)
pub rule r_from_int_one_s38() -> Decimal(38, 38)
  because "1 overflows Decimal(38, 38)."
  = decimal_from_int(1, 38)
pub rule r_from_int_neg1_s38() -> Decimal(38, 38)
  because "-1 overflows Decimal(38, 38)."
  = decimal_from_int(-1, 38)
pub rule r_from_int_max_fit_s36() -> Decimal(38, 36)
  because "99 fits Decimal(38, 36)."
  = decimal_from_int(99, 36)
pub rule r_from_int_over_fit_s36() -> Decimal(38, 36)
  because "100 overflows Decimal(38, 36)."
  = decimal_from_int(100, 36)
pub rule r_div_one_one_s38() -> Decimal(38, 38)
  because "1/1 overflows Decimal(38, 38)."
  = div_decimal(1.0, 1.0, 38, half_even)
pub rule r_div_neg1_one_s38() -> Decimal(38, 38)
  because "-1/1 overflows Decimal(38, 38)."
  = div_decimal(-1.0, 1.0, 38, half_even)
pub rule r_div_zero_one_s38() -> Decimal(38, 38)
  because "0/1 fits Decimal(38, 38)."
  = div_decimal(0.0, 1.0, 38, half_even)
pub rule r_div_rounding_carry_s38() -> Decimal(38, 38)
  because "Rounding carry overflows Decimal(38, 38)."
  = div_decimal(${NINE_38}, ${NINE_37_8}, 38, half_even)
pub rule r_div_max_fit_s38() -> Decimal(38, 38)
  because "Max fitting mantissa at scale 38."
  = div_decimal(${NINE_38}, 1.0, 38, half_even)
pub rule r_div_by_zero() -> Decimal(38, 2)
  because "Division by zero rejected."
  = div_decimal(1.0, 0.0, 2, half_even)
`;

function compileF04ProbeProgram() {
  const checked = checkInline(F04_PROBE_SPEC, 't3_f04_probe.canon');
  if (checked.program === null || checked.errors.length > 0) {
    throw new Error(`F04 probe spec failed: ${checked.errors.map(d => `${d.code}: ${d.message}`).join('; ')}`);
  }
  return checked.program;
}

const F04_CASES = [
  ['from_int_zero_s38', 'rFromIntZeroS38', 'r_from_int_zero_s38'],
  ['from_int_one_s38', 'rFromIntOneS38', 'r_from_int_one_s38'],
  ['from_int_neg1_s38', 'rFromIntNeg1S38', 'r_from_int_neg1_s38'],
  ['from_int_max_fit_s36', 'rFromIntMaxFitS36', 'r_from_int_max_fit_s36'],
  ['from_int_over_fit_s36', 'rFromIntOverFitS36', 'r_from_int_over_fit_s36'],
  ['div_one_one_s38', 'rDivOneOneS38', 'r_div_one_one_s38'],
  ['div_neg1_one_s38', 'rDivNeg1OneS38', 'r_div_neg1_one_s38'],
  ['div_zero_one_s38', 'rDivZeroOneS38', 'r_div_zero_one_s38'],
  ['div_rounding_carry_s38', 'rDivRoundingCarryS38', 'r_div_rounding_carry_s38'],
  ['div_max_fit_s38', 'rDivMaxFitS38', 'r_div_max_fit_s38'],
  ['div_by_zero', 'rDivByZero', 'r_div_by_zero'],
] as const;

let cachedTsDecResults: Record<string, DecimalBoundOutcome> | null = null;
function getTsDecResults(): Record<string, DecimalBoundOutcome> {
  if (cachedTsDecResults !== null) return cachedTsDecResults;
  const program = compileF04ProbeProgram();
  const emitted = compileTsFamily(program, { features: ['app'], defaultOutDir: 'gen' });
  const dir = mkdtempSync(join(tmpdir(), 'canon-t3-ts-dec-'));
  try {
    for (const f of emitted) {
      const target = join(dir, f.path);
      mkdirSync(resolve(target, '..'), { recursive: true });
      writeFileSync(target, f.content, 'utf8');
    }
    const rulesFile = emitted.find(f => f.path.includes('contract'))?.path ?? emitted[0]!.path;
    const calls = F04_CASES.map(([suffix, , fnName]) => `  ts_dec_${suffix}: run(mod.${fnName})`).join(',\n');
    const driver = `
import * as mod from './${rulesFile}';
function run(fn) {
  try {
    const d = fn();
    const s = String(d);
    const digits = s.replace('-', '').replace('.', '');
    return BigInt(digits) < 10n ** 38n ? 'dec_fits' : 'dec_overflow';
  } catch (e) {
    const msg = String(e && e.message ? e.message : e).toLowerCase();
    if (msg.includes('division by zero') || (e && e.code === 'div_by_zero')) return 'dec_div_by_zero';
    if (msg.includes('overflow') || msg.includes('exceeds precision') || (e && e.code === 'overflow')) return 'dec_overflow';
    return 'dec_invalid_params';
  }
}
console.log(JSON.stringify({\n${calls}\n}));
`;
    writeFileSync(join(dir, 'driver.ts'), driver, 'utf8');
    const res = spawnSync(process.execPath, ['run', join(dir, 'driver.ts')], { encoding: 'utf8', timeout: 15_000 });
    if (res.status !== 0) {
      throw new Error(`TS app decimal probe failed: ${res.stderr || res.stdout}`);
    }
    cachedTsDecResults = JSON.parse(res.stdout.trim()) as Record<string, DecimalBoundOutcome>;
    return cachedTsDecResults;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function liveF04TsDecimalBound(v: TsDecimalBoundCase): DecimalBoundOutcome {
  return getTsDecResults()[v] ?? 'dec_invalid_params';
}

let cachedPyDecResults: Record<string, DecimalBoundOutcome> | null = null;
function getPyDecResults(): Record<string, DecimalBoundOutcome> {
  if (cachedPyDecResults !== null) return cachedPyDecResults;
  const program = compileF04ProbeProgram();
  const emitted = compilePythonFamily(program, { features: ['app'], defaultOutDir: '' });
  const dir = mkdtempSync(join(tmpdir(), 'canon-t3-py-dec-'));
  try {
    for (const f of emitted) writeFileSync(join(dir, f.path), f.content, 'utf8');
    const modName = emitted[0]!.path.replace(/\.py$/, '');
    const entries = F04_CASES.map(([suffix, , pyFn]) => `    'py_dec_${suffix}': run(m.${pyFn})`).join(',\n');
    const driver = `import json, sys\nsys.path.insert(0, ${JSON.stringify(dir)})\nimport ${modName} as m\nfrom decimal import Decimal\ndef run(fn):\n    try:\n        d = Decimal(str(fn()))\n        digits = format(d, 'f').lstrip('-').replace('.', '')\n        return 'dec_fits' if int(digits) < 10 ** 38 else 'dec_overflow'\n    except ZeroDivisionError:\n        return 'dec_div_by_zero'\n    except ValueError as e:\n        s = str(e).lower()\n        return 'dec_overflow' if ('overflow' in s or 'exceeds precision' in s) else 'dec_invalid_params'\nprint(json.dumps({\n${entries}\n}))\n`;
    const res = spawnSync(resolvePythonBin(), ['-c', driver], { encoding: 'utf8', timeout: 15_000 });
    if (res.status !== 0) {
      throw new Error(`Python app decimal probe failed: ${res.stderr || res.stdout}`);
    }
    cachedPyDecResults = JSON.parse(res.stdout.trim()) as Record<string, DecimalBoundOutcome>;
    return cachedPyDecResults;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function liveF04PyDecimalBound(v: PyDecimalBoundCase): DecimalBoundOutcome {
  return getPyDecResults()[v] ?? 'dec_invalid_params';
}

// ---------------------------------------------------------------------------
// F05: Live list_fold Decimal precision closure (E329) & scale mismatch (E205)
// ---------------------------------------------------------------------------

export function liveF05DecimalFoldClosed(pAcc: number, sAcc: number, pBody: number, sBody: number): FoldClosureVerdict {
  const src = `canon 0.9
area t3_f05_closed
rule combine_dec(a: Decimal(${pAcc}, ${sAcc}), x: Decimal(${pBody}, ${sBody})) -> Decimal(${pBody}, ${sBody})
  because "Step probe."
  = x
pub rule probe(xs: List<Decimal(${pBody}, ${sBody})>, init: Decimal(${pAcc}, ${sAcc})) -> Decimal(${pAcc}, ${sAcc})
  because "F05 precision/scale probe."
  = list_fold(xs, init, fn(acc, x) => combine_dec(acc, x))
`;
  const res = checkInline(src, 't3_f05_closed.canon');
  if (res.errors.some(d => d.code === 'E101' || d.code === 'E104')) {
    throw new Error(`F05 probe parse error: ${res.errors.map(d => `${d.code}: ${d.message}`).join('; ')}`);
  }
  if (res.errors.some(d => d.code === 'E329')) return 'fold_reject_e329';
  if (res.errors.some(d => d.code === 'E205')) return 'fold_reject_scale_mismatch';
  return 'fold_closed_ok';
}

export function liveF05FoldBodyShape(shape: FoldBodyShape): FoldClosureVerdict {
  let body = '';
  let sig = 'pub rule probe(xs: List<Decimal(1, 0)>, init: Decimal(2, 0)) -> Decimal(2, 0)';
  switch (shape) {
    case 'fold_body_unbounded_add':
      body = 'list_fold(xs, init, fn(acc, x) => acc + x)';
      break;
    case 'fold_body_unbounded_mul':
      body = 'list_fold(xs, init, fn(acc, x) => acc * x)';
      break;
    case 'fold_body_round_still_widens':
      body = 'list_fold(xs, init, fn(acc, x) => round_decimal(acc + x, 0, half_even))';
      break;
    case 'fold_body_fit_closed':
      body = 'list_fold(xs, init, fn(acc, x) => match fit_decimal(acc + x, 2, 0) { | ok(let v) => v | err(_) => acc })';
      break;
    case 'fold_body_fit_wider':
      body = 'list_fold(xs, init, fn(acc, x) => match fit_decimal(acc + x, 3, 0) { | ok(let v) => v | err(_) => acc })';
      break;
    case 'fold_body_max_select':
      sig = 'pub rule probe(xs: List<Decimal(2, 0)>, init: Decimal(2, 0)) -> Decimal(2, 0)';
      body = 'list_fold(xs, init, fn(acc, x) => if x > acc then x else acc)';
      break;
    case 'fold_body_sum_aggregate':
      sig = 'pub rule probe(xs: List<Decimal(2, 0)>) -> Decimal(38, 0)';
      body = 'sum(xs)';
      break;
  }
  const src = `canon 0.9\narea t3_f05_shape\n${sig}\n  because "F05 body shape probe."\n  = ${body}\n`;
  const res = checkInline(src, 't3_f05_shape.canon');
  if (res.errors.some(d => d.code === 'E101' || d.code === 'E104')) {
    throw new Error(`F05 shape probe parse error (${shape}): ${res.errors.map(d => `${d.code}: ${d.message}`).join('; ')}`);
  }
  if (res.errors.some(d => d.code === 'E329')) return 'fold_reject_e329';
  if (res.errors.some(d => d.code === 'E205')) return 'fold_reject_scale_mismatch';
  return 'fold_closed_ok';
}

// ---------------------------------------------------------------------------
// F19: Live list_fold widened accumulator recheck
// ---------------------------------------------------------------------------

export function liveF19FoldRecheck(helperAcceptsWidened: boolean, bodySubtypesWidened: boolean): FoldAccRecheckVerdict {
  if (helperAcceptsWidened && bodySubtypesWidened) {
    const src = `canon 0.9
area t3_f19_ok
pub enum Role = owner | staff | guest
  subset Admin = owner | staff
rule as_role(r: Role) -> Role
  because "Accepts widened Role."
  = r
pub rule probe(init: Admin, xs: List<Role>) -> Role
  because "Safe fold helper."
  = list_fold(xs, init, fn(acc, x) => as_role(acc))
`;
    return checkInline(src, 't3_f19_ok.canon').errors.length === 0 ? 'fold_recheck_ok' : 'fold_recheck_reject_arg_type';
  }
  if (!helperAcceptsWidened) {
    const src = `canon 0.9
area t3_f19_arg
pub enum Role = owner | staff | guest
  subset Admin = owner | staff
rule admin_only(a: Admin) -> Role
  because "Requires Admin subset."
  = a
pub rule probe(init: Admin, xs: List<Role>) -> Role
  because "Unsafe fold helper."
  = list_fold(xs, init, fn(acc, x) => ${bodySubtypesWidened ? 'admin_only(acc)' : 'if x == guest then x else admin_only(acc)'})
`;
    return checkInline(src, 't3_f19_arg.canon').errors.some(d => d.code === 'E205') ? 'fold_recheck_reject_arg_type' : 'fold_recheck_ok';
  }
  const src = `canon 0.9
area t3_f19_unclosed
pub rule probe(xs: List<Decimal(1, 0)>, init: Decimal(2, 0)) -> Decimal(2, 0)
  because "Unclosed widening probe: + accepts widened Decimal(2, 0) but returns Decimal(3, 0)."
  = list_fold(xs, init, fn(acc, x) => acc + x)
`;
  const res = checkInline(src, 't3_f19_unclosed.canon');
  if (res.errors.some(d => d.code === 'E329')) return 'fold_recheck_reject_not_closed';
  if (res.errors.some(d => d.code === 'E205')) return 'fold_recheck_reject_arg_type';
  return 'fold_recheck_ok';
}
