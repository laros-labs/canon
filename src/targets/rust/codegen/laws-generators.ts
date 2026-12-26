/**
 * Multi-variable Canon `SemType` generator & real `emitRustExpr`-backed law compiler
 * for 100% `std`-only Edition 2024 `<area>.oracle.canon.rs`.
 *
 * Reuses `emitRustExpr` from `./expr.ts` (single source of truth with `app-emitter.ts`)
 * instead of a parallel expression subset.
 */

import type { AreaEnv, ProgramEnv } from '../../../core/env.ts';
import { irExprUsesTemporalOrStateRefs } from '../../../core/ir/temporal.ts';
import type { IrArea, IrExpr, IrLaw } from '../../../core/ir/types.ts';
import { analyzeLawAntecedent } from '../../../core/law-coverage.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { escapeRustIdent, type RsCompileContext } from './context.ts';
import { emitRustExpr } from './expr.ts';

function genExprForSemType(t: SemType, rngVar: string, depth = 0): string | null {
  if (depth > 4) return null;
  const u = unwrapType(t);
  switch (u.kind) {
    case 'bool':
      return `${rngVar}.gen_bool()`;
    case 'int':
      return `${rngVar}.gen_i64_range(-1000, 1000)`;
    case 'refined':
      if (u.base === 'int') {
        const lo = u.min !== undefined ? Number(u.min) : -1000;
        const hi = u.max !== undefined ? Number(u.max) : 1000;
        return `${rngVar}.gen_i64_range(${lo}, ${hi})`;
      }
      if (u.base === 'string') {
        const maxLen = u.max ?? 12;
        return `${rngVar}.gen_ascii_string(${Math.min(maxLen, 16)})`;
      }
      return null;
    case 'refined_alias':
      return genExprForSemType(u.base, rngVar, depth + 1);
    case 'string':
      return `${rngVar}.gen_ascii_string(12)`;
    case 'enum':
    case 'subset': {
      if (u.members.length === 0) return null;
      const list = u.members.map(m => JSON.stringify(m)).join(', ');
      return `String::from(${rngVar}.gen_enum(&[${list}]))`;
    }
    case 'option': {
      const inner = genExprForSemType(u.elem, rngVar, depth + 1);
      if (!inner) return null;
      return `if ${rngVar}.gen_bool() { Some(${inner}) } else { None }`;
    }
    case 'list': {
      const inner = genExprForSemType(u.elem, rngVar, depth + 1);
      if (!inner) return null;
      return `${rngVar}.gen_vec(4, |${rngVar}| ${inner})`;
    }
    case 'set': {
      const inner = genExprForSemType(u.elem, rngVar, depth + 1);
      if (!inner) return null;
      return `${rngVar}.gen_vec(4, |${rngVar}| ${inner}).into_iter().collect::<BTreeSet<_>>()`;
    }
    case 'decimal': {
      const scale = u.scale ?? 2;
      return `CanonDecimal::new(${rngVar}.gen_i64_range(-10_000, 10_000) as i128, ${scale})`;
    }
    default:
      return null;
  }
}

function wireExprForSemType(t: SemType, valExpr: string, depth = 0): string | null {
  if (depth > 4) return null;
  const u = unwrapType(t);
  switch (u.kind) {
    case 'bool':
      return `WireValue::Bool(${valExpr})`;
    case 'int':
      return `WireValue::Int((${valExpr}) as i128)`;
    case 'refined':
      return u.base === 'int' ? `WireValue::Int((${valExpr}) as i128)` : `WireValue::Str((${valExpr}).clone())`;
    case 'refined_alias':
      return wireExprForSemType(u.base, valExpr, depth + 1);
    case 'string':
    case 'enum':
    case 'subset':
      return `WireValue::Str((${valExpr}).clone())`;
    case 'option': {
      const inner = wireExprForSemType(u.elem, 'x', depth + 1);
      if (!inner) return null;
      return `match &(${valExpr}) { Some(x) => ${inner}, None => WireValue::Null }`;
    }
    case 'list':
    case 'set': {
      const inner = wireExprForSemType(u.elem, 'x', depth + 1);
      if (!inner) return null;
      return `WireValue::Array((${valExpr}).iter().map(|x| ${inner}).collect())`;
    }
    case 'decimal':
      return `WireValue::Str((${valExpr}).to_string())`;
    default:
      return null;
  }
}

function shrinkExprForSemType(t: SemType, valExpr: string): string {
  const u = unwrapType(t);
  if (u.kind === 'int' || (u.kind === 'refined' && u.base === 'int')) {
    const lo = u.kind === 'refined' && u.min !== undefined ? Number(u.min) : 0;
    return `shrink_i64(${valExpr}, ${lo})`;
  }
  if (u.kind === 'string' || (u.kind === 'refined' && u.base === 'string')) {
    return `shrink_string(&${valExpr})`;
  }
  return 'Vec::new()';
}

function rewriteImpliesBody(body: IrExpr): { readonly guard?: IrExpr; readonly consequence: IrExpr } {
  if (body.kind === 'binary' && body.op === 'implies') {
    return { guard: body.left, consequence: body.right };
  }
  return { consequence: body };
}

/**
 * Compiles a pure multi-variable Canon `IrLaw` into real Rust code using `emitRustExpr`.
 * Evaluates antecedent guard (`guardHits`), consequence, and stripped-guard minimality.
 * Returns `null` if any quantifier type or IR node is unsupported in pure standalone mode.
 */
export function compileLawOracleBlock(
  law: IrLaw,
  area: AreaEnv,
  irArea: IrArea,
  obId: string,
  ctx: RsCompileContext,
  _program: ProgramEnv,
): string[] | null {
  if (law.mode !== 'pure') return null;
  const vars: { readonly name: string; readonly rsName: string; readonly type: SemType }[] = [];
  for (const q of law.quantifiers) {
    if (q.kind !== 'vars') return null;
    for (const n of q.names) {
      vars.push({ name: n, rsName: escapeRustIdent(n), type: q.varType });
    }
  }
  if (vars.length === 0) return null;

  const gens: string[] = [];
  const wires: string[] = [];
  for (const v of vars) {
    const g = genExprForSemType(v.type, 'rng');
    const w = wireExprForSemType(v.type, v.rsName);
    if (!g || !w) return null;
    gens.push(g);
    wires.push(w);
  }

  const ant = analyzeLawAntecedent(law, area.areaName);
  const { guard, consequence } = rewriteImpliesBody(law.body);
  const guardExpr = guard ?? (ant && ant.conjuncts.length === 1 ? ant.conjuncts[0]!.expr : undefined);

  // Reject laws referencing state fields, entity instances, or unhandled binds calls in pure probe.
  if (containsStatefulOrExternalNode(consequence) || (guardExpr && containsStatefulOrExternalNode(guardExpr))) {
    return null;
  }

  let guardRs: string | null = null;
  let consRs: string;
  const savedVars = new Map(ctx.vars);
  for (const v of vars) {
    ctx.vars.set(v.name, v.rsName);
  }
  try {
    consRs = emitRustExpr(consequence, ctx);
    if (guardExpr) {
      guardRs = emitRustExpr(guardExpr, ctx);
    }
  } catch {
    return null;
  } finally {
    ctx.vars.clear();
    for (const [k, val] of savedVars) ctx.vars.set(k, val);
  }
  void irArea;
  // Sanity check that emitRustExpr didn't emit an unimplemented placeholder panic.
  if (consRs.includes('todo!') || consRs.includes('unimplemented!') || (guardRs && (guardRs.includes('todo!') || guardRs.includes('unimplemented!')))) {
    return null;
  }

  const destructure = vars.length === 1 ? vars[0]!.rsName : `(${vars.map(v => v.rsName).join(', ')})`;
  const genBody = vars.length === 1 ? gens[0]! : `(${gens.join(', ')})`;
  const wireBody =
    vars.length === 1
      ? wires[0]!
      : `WireValue::Array(vec![${wires.join(', ')}])`;
  const shrinkBody =
    vars.length === 1
      ? shrinkExprForSemType(vars[0]!.type, `*${vars[0]!.rsName}`)
      : 'Vec::new()';

  const lines: string[] = [
    '    {',
    '        rng_idx += 1;',
    `        let mut rng = CanonRng::new(seed.wrapping_add(rng_idx));`,
    '        let mut guard_hits: u64 = 0;',
    '        let mut failed_wit: Option<FailureWitness> = None;',
    '        for run_i in 0..runs {',
    `            let sample = ${genBody};`,
    `            let ${destructure} = sample.clone();`,
  ];
  if (guardRs !== null) {
    lines.push(
      `            let guard_ok = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| ${guardRs})).unwrap_or(false);`,
      '            if !guard_ok { continue; }',
    );
  }
  lines.push(
    '            guard_hits += 1;',
    `            let check_ok = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| ${consRs}));`,
    '            match check_ok {',
    '                Ok(true) => {}',
    '                Ok(false) | Err(_) => {',
    ...(vars.length === 1
      ? [
          `                    let mut best = sample.clone();`,
          '                    let mut shrunk = false;',
          `                    let cands_fn = |s: &_| -> Vec<_> { let ${vars[0]!.rsName} = s; ${shrinkBody} };`,
          '                    for _ in 0..16 {',
          '                        let mut improved = false;',
          '                        for cand in cands_fn(&best) {',
          `                            let ${destructure} = cand.clone();`,
          guardRs !== null ? `                            if !(${guardRs}) { continue; }` : '                            ',
          `                            if !(${consRs}) { best = cand; shrunk = true; improved = true; break; }`,
          '                        }',
          '                        if !improved { break; }',
          '                    }',
        ]
      : [
          `                    let best = sample.clone();`,
          '                    let shrunk = false;',
        ]),
    `                    let ${destructure} = best;`,
    `                    let message = if matches!(check_ok, Err(_)) { String::from("law panicked during execution") } else { format!("law {} returned false", ${JSON.stringify(law.name)}) };`,
    '                    failed_wit = Some(FailureWitness {',
    '                        area: String::from(AREA_NAME),',
    `                        law: String::from(${JSON.stringify(law.name)}),`,
    '                        seed,',
    '                        run_index: run_i,',
    '                        message,',
    `                        input: ${wireBody},`,
    '                        shrunk,',
    '                    });',
    '                    break;',
    '                }',
    '            }',
    '        }',
    '        let status = evaluate_obligation(true, true, failed_wit.is_some(), guard_hits > 0, failed_wit.is_none());',
    '        records.push(WireValue::Object(vec![',
    `            (String::from("id"), WireValue::Str(String::from(${JSON.stringify(obId)}))),`,
    `            (String::from("law"), WireValue::Str(String::from(${JSON.stringify(law.name)}))),`,
    '            (String::from("status"), WireValue::Str(String::from(obligation_status_str(status)))),',
    '            (String::from("guardHits"), WireValue::Int(guard_hits as i128)),',
    '        ]));',
    '        if let Some(w) = failed_wit {',
    '            witnesses.push(w.to_wire());',
    '        }',
    '    }',
  );
  return lines;
}

function containsStatefulOrExternalNode(expr: IrExpr): boolean {
  if (irExprUsesTemporalOrStateRefs(expr)) return true;
  switch (expr.kind) {
    case 'state_field':
    case 'call':
    case 'unchanged_all':
      return true;
    case 'paren':
      return containsStatefulOrExternalNode(expr.inner);
    case 'unary':
      return containsStatefulOrExternalNode(expr.operand);
    case 'binary':
      return containsStatefulOrExternalNode(expr.left) || containsStatefulOrExternalNode(expr.right);
    case 'if':
      return (
        containsStatefulOrExternalNode(expr.cond) ||
        containsStatefulOrExternalNode(expr.thenExpr) ||
        containsStatefulOrExternalNode(expr.elseExpr)
      );
    default:
      return false;
  }
}
