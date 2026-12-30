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
import { escapeRustIdent, rsStrLit, type RsCompileContext } from './context.ts';
import { emitRustExpr } from './expr.ts';
import { collectExprOracleEnums, collectRuleOracleEnums, emitOracleEnumDecls, registerOracleEnum } from './oracle-enums.ts';
import { rsVariantName } from './types-state.ts';

export { collectRuleOracleEnums, emitOracleEnumDecls };

function genExprForSemType(
  t: SemType,
  rngVar: string,
  ctx: RsCompileContext,
  program: ProgramEnv,
  oracleEnums: Map<string, { readonly rsName: string; readonly members: readonly string[] }>,
  depth = 0,
): string | null {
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
        const minLen = u.min !== undefined && Number.isFinite(u.min) ? Math.max(0, Math.min(u.min, 16)) : 0;
        const maxLen = u.max !== undefined && Number.isFinite(u.max) ? Math.max(minLen, Math.min(u.max, 16)) : Math.max(minLen, 12);
        return `${rngVar}.gen_ascii_string_range(${minLen}, ${maxLen})`;
      }
      return null;
    case 'refined_alias':
      return genExprForSemType(u.base, rngVar, ctx, program, oracleEnums, depth + 1);
    case 'string':
      return `${rngVar}.gen_ascii_string(12)`;
    case 'bytes': {
      const minLen = u.lenBounds?.min !== undefined && Number.isFinite(u.lenBounds.min) ? Math.max(0, u.lenBounds.min) : 0;
      const maxLen = u.lenBounds?.max !== undefined && Number.isFinite(u.lenBounds.max) ? Math.max(minLen, Math.min(u.lenBounds.max, 32)) : Math.max(minLen, 12);
      return `${rngVar}.gen_bytes_range(${minLen}, ${maxLen})`;
    }
    case 'enum':
    case 'subset':
    case 'lattice': {
      if (u.members.length === 0) return null;
      const { rsName, variantByMember } = registerOracleEnum(u, ctx, program, oracleEnums);
      const list = u.members.map(m => rsStrLit(m)).join(', ');
      const arms = u.members
        .map(m => `${rsStrLit(m)} => ${rsName}::${variantByMember.get(m) ?? rsVariantName(m, new Set())}`)
        .join(', ');
      return `match ${rngVar}.gen_enum(&[${list}]) { ${arms}, _ => unreachable!() }`;
    }
    case 'option': {
      const inner = genExprForSemType(u.elem, rngVar, ctx, program, oracleEnums, depth + 1);
      if (!inner) return null;
      return `if ${rngVar}.gen_bool() { Some(${inner}) } else { None }`;
    }
    case 'list': {
      const inner = genExprForSemType(u.elem, rngVar, ctx, program, oracleEnums, depth + 1);
      if (!inner) return null;
      return `${rngVar}.gen_vec(4, |${rngVar}| ${inner})`;
    }
    case 'set': {
      const inner = genExprForSemType(u.elem, rngVar, ctx, program, oracleEnums, depth + 1);
      if (!inner) return null;
      return `${rngVar}.gen_vec(4, |${rngVar}| ${inner}).into_iter().collect::<BTreeSet<_>>()`;
    }
    case 'decimal': {
      const scale = u.scale ?? 2;
      return `${rngVar}.gen_decimal(${scale}, -10_000, 10_000)`;
    }
    case 'map': {
      const kGen = genExprForSemType(u.key, rngVar, ctx, program, oracleEnums, depth + 1);
      const vGen = genExprForSemType(u.value, rngVar, ctx, program, oracleEnums, depth + 1);
      if (!kGen || !vGen) return null;
      return `${rngVar}.gen_map(4, |${rngVar}| ${kGen}, |${rngVar}| ${vGen})`;
    }
    default:
      return null;
  }
}

function wireExprForSemType(t: SemType, valExpr: string, depth = 0, isRef = false): string | null {
  if (depth > 4) return null;
  const u = unwrapType(t);
  const deref = isRef ? `*${valExpr}` : valExpr;
  switch (u.kind) {
    case 'bool':
      return `WireValue::Bool(${deref})`;
    case 'int':
      return `WireValue::Int((${deref}) as i128)`;
    case 'refined':
      return u.base === 'int' ? `WireValue::Int((${deref}) as i128)` : `WireValue::Str((${valExpr}).clone())`;
    case 'refined_alias':
      return wireExprForSemType(u.base, valExpr, depth + 1, isRef);
    case 'string':
      return `WireValue::Str((${valExpr}).clone())`;
    case 'bytes':
      return `WireValue::Str(bytes_encode_base64(&(${valExpr})))`;
    case 'enum':
    case 'subset':
    case 'lattice':
      return `WireValue::Str(String::from((${valExpr}).as_wire_str()))`;
    case 'option': {
      const inner = wireExprForSemType(u.elem, 'x', depth + 1, true);
      if (!inner) return null;
      return `match ${isRef ? `(${valExpr})` : `&(${valExpr})`} { Some(x) => ${inner}, None => WireValue::Null }`;
    }
    case 'list':
    case 'set': {
      const inner = wireExprForSemType(u.elem, 'x', depth + 1, true);
      if (!inner) return null;
      return `WireValue::Array((${valExpr}).iter().map(|x| ${inner}).collect())`;
    }
    case 'decimal':
      return `WireValue::Str((${valExpr}).to_string())`;
    case 'map': {
      const kWire = wireExprForSemType(u.key, 'k', depth + 1, true);
      const vWire = wireExprForSemType(u.value, 'v', depth + 1, true);
      if (!kWire || !vWire) return null;
      return `WireValue::Array((${valExpr}).iter().map(|(k, v)| WireValue::Array(vec![${kWire}, ${vWire}])).collect())`;
    }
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
  if (u.kind === 'bytes') {
    return `shrink_bytes(&${valExpr})`;
  }
  if (u.kind === 'decimal') {
    return `shrink_decimal(&${valExpr})`;
  }
  if (u.kind === 'list') {
    return `shrink_vec(&${valExpr})`;
  }
  if (u.kind === 'set') {
    return `shrink_btree_set(&${valExpr})`;
  }
  if (u.kind === 'map') {
    return `shrink_btree_map(&${valExpr})`;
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
  program: ProgramEnv,
  oracleEnums: Map<string, { readonly rsName: string; readonly members: readonly string[] }> = new Map(),
  usedPureRules: Set<string> = new Set(),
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
    const g = genExprForSemType(v.type, 'rng', ctx, program, oracleEnums);
    const w = wireExprForSemType(v.type, v.rsName);
    if (!g || !w) return null;
    gens.push(g);
    wires.push(w);
  }

  const ant = analyzeLawAntecedent(law, area.areaName);
  const { guard, consequence } = rewriteImpliesBody(law.body);
  const guardExpr = guard ?? (ant && ant.conjuncts.length === 1 ? ant.conjuncts[0]!.expr : undefined);

  // Reject laws referencing state fields, entity instances, or unhandled binds calls in pure probe.
  if (containsStatefulOrExternalNode(consequence, irArea, program, usedPureRules) || (guardExpr && containsStatefulOrExternalNode(guardExpr, irArea, program, usedPureRules))) {
    return null;
  }
  collectExprOracleEnums(consequence, ctx, program, oracleEnums);
  if (guardExpr) collectExprOracleEnums(guardExpr, ctx, program, oracleEnums);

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
    ...(vars.length === 1 && shrinkBody !== 'Vec::new()'
      ? [
          `                    let mut best = sample.clone();`,
          '                    let mut shrunk = false;',
          `                    let cands_fn = |s: &_| -> Vec<_> { let ${vars[0]!.rsName} = s; ${shrinkBody} };`,
          '                    for _ in 0..16 {',
          '                        let mut improved = false;',
          '                        for cand in cands_fn(&best) {',
          `                            let ${destructure} = cand.clone();`,
          guardRs !== null
            ? `                            if !std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| ${guardRs})).unwrap_or(false) { continue; }`
            : '                            ',
          `                            let _c_ok = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| ${consRs}));`,
          '                            if !matches!(_c_ok, Ok(true)) { best = cand; shrunk = true; improved = true; break; }',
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
    '                        steps: Vec::new(),',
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

const STATEFUL_BUILTINS = new Set([
  'next_seq', 'scan_all', 'is_live', 'lookup_by_key', 'lookup_by_unique', 'scan_by_index', 'instances',
]);

function findPureIrRule(areaName: string, ruleName: string, irArea: IrArea, program: ProgramEnv) {
  if (areaName === irArea.areaName) {
    const local = irArea.rules.find(r => r.name === ruleName);
    if (local && local.purity === 'pure') return local;
  }
  const otherArea = program.areas.get(areaName);
  if (otherArea) {
    const otherRule = otherArea.callables.get(ruleName);
    if (otherRule?.kind === 'rule' && otherRule.purity === 'pure') {
      return irArea.rules.find(r => r.name === ruleName);
    }
  }
  return undefined;
}

function containsStatefulOrExternalNode(
  expr: IrExpr,
  irArea: IrArea,
  program: ProgramEnv,
  usedPureRules: Set<string>,
  visitingRules = new Set<string>(),
  pureMemo = new Map<string, boolean>(),
): boolean {
  if (irExprUsesTemporalOrStateRefs(expr)) return true;
  switch (expr.kind) {
    case 'state_field':
    case 'unchanged_all':
    case 'record_lit':
    case 'record_update':
      return true;
    case 'call':
      if (expr.target.kind === 'builtin' && !STATEFUL_BUILTINS.has(expr.target.name)) {
        return expr.args.some(a => containsStatefulOrExternalNode(a, irArea, program, usedPureRules, visitingRules, pureMemo));
      }
      if (expr.target.kind === 'rule' && !expr.target.isStateReader) {
        const rArea = expr.target.area ?? irArea.areaName;
        const rName = expr.target.name;
        const rKey = `${rArea}::${rName}`;
        const irRule = findPureIrRule(rArea, rName, irArea, program);
        if (!irRule || irRule.body.kind !== 'expr') return true;
        if (visitingRules.has(rKey)) return true;
        let isUnsafe = pureMemo.get(rKey);
        if (isUnsafe === undefined) {
          visitingRules.add(rKey);
          try {
            isUnsafe = containsStatefulOrExternalNode(irRule.body.expr, irArea, program, usedPureRules, visitingRules, pureMemo);
          } finally {
            visitingRules.delete(rKey);
          }
          pureMemo.set(rKey, isUnsafe);
        }
        if (isUnsafe) return true;
        usedPureRules.add(irRule.name);
        return expr.args.some(a => containsStatefulOrExternalNode(a, irArea, program, usedPureRules, visitingRules, pureMemo));
      }
      return true;
    case 'paren':
      return containsStatefulOrExternalNode(expr.inner, irArea, program, usedPureRules, visitingRules, pureMemo);
    case 'labeled':
      return containsStatefulOrExternalNode(expr.expr, irArea, program, usedPureRules, visitingRules, pureMemo);
    case 'field':
    case 'tuple_proj':
      return containsStatefulOrExternalNode(expr.target, irArea, program, usedPureRules, visitingRules, pureMemo);
    case 'unary':
      return containsStatefulOrExternalNode(expr.operand, irArea, program, usedPureRules, visitingRules, pureMemo);
    case 'binary':
      return (
        containsStatefulOrExternalNode(expr.left, irArea, program, usedPureRules, visitingRules, pureMemo) ||
        containsStatefulOrExternalNode(expr.right, irArea, program, usedPureRules, visitingRules, pureMemo)
      );
    case 'if':
      return (
        containsStatefulOrExternalNode(expr.cond, irArea, program, usedPureRules, visitingRules, pureMemo) ||
        containsStatefulOrExternalNode(expr.thenExpr, irArea, program, usedPureRules, visitingRules, pureMemo) ||
        containsStatefulOrExternalNode(expr.elseExpr, irArea, program, usedPureRules, visitingRules, pureMemo)
      );
    case 'list_lit':
    case 'set_lit':
    case 'tuple_lit':
      return expr.elements.some(el => containsStatefulOrExternalNode(el, irArea, program, usedPureRules, visitingRules, pureMemo));
    default:
      return false;
  }
}

/**
 * Generates a `match` arm for `replay_law_witness` dispatching directly to a compiled pure Rust law.
 */
export function compileLawReplayArm(
  law: IrLaw,
  area: AreaEnv,
  irArea: IrArea,
  ctx: RsCompileContext,
  program: ProgramEnv,
  oracleEnums: Map<string, { readonly rsName: string; readonly members: readonly string[] }>,
  usedPureRules: Set<string> = new Set(),
): string[] | null {
  if (law.mode !== 'pure') return null;
  const vars: { readonly name: string; readonly rsName: string; readonly type: SemType }[] = [];
  for (const q of law.quantifiers) {
    if (q.kind !== 'vars') return null;
    for (const n of q.names) vars.push({ name: n, rsName: escapeRustIdent(n), type: q.varType });
  }
  if (vars.length === 0) return null;
  const { guard, consequence } = rewriteImpliesBody(law.body);
  if (
    containsStatefulOrExternalNode(consequence, irArea, program, usedPureRules) ||
    (guard && containsStatefulOrExternalNode(guard, irArea, program, usedPureRules))
  ) {
    return null;
  }
  collectExprOracleEnums(consequence, ctx, program, oracleEnums);
  if (guard) collectExprOracleEnums(guard, ctx, program, oracleEnums);
  const decodeVar = (v: { name: string; rsName: string; type: SemType }, src: string): string | null => {
    const u = unwrapType(v.type);
    if (u.kind === 'int' || (u.kind === 'refined' && u.base === 'int')) {
      return `match ${src} { WireValue::Int(n) => (*n) as i64, _ => return Err(format!("expected int for ${v.name}")) }`;
    }
    if (u.kind === 'bool') {
      return `match ${src} { WireValue::Bool(b) => *b, _ => return Err(format!("expected bool for ${v.name}")) }`;
    }
    if (u.kind === 'string' || (u.kind === 'refined' && u.base === 'string')) {
      return `match ${src} { WireValue::Str(s) => s.clone(), _ => return Err(format!("expected string for ${v.name}")) }`;
    }
    if (u.kind === 'bytes') {
      return `match ${src} { WireValue::Str(s) => super::_runtime::bytes_decode_base64(s, "$").map_err(|e| e.message)?, _ => return Err(format!("expected bytes string for ${v.name}")) }`;
    }
    return null;
  };
  const bindings: string[] = [];
  for (let i = 0; i < vars.length; i++) {
    const v = vars[i]!;
    const src =
      vars.length === 1
        ? `match input { WireValue::Object(es) => es.iter().find(|(k, _)| k == ${JSON.stringify(v.name)}).map(|(_, w)| w).unwrap_or(input), WireValue::Array(arr) if !arr.is_empty() => &arr[0], other => other }`
        : `match input { WireValue::Object(es) => es.iter().find(|(k, _)| k == ${JSON.stringify(v.name)}).map(|(_, w)| w).ok_or_else(|| format!("missing field ${v.name}"))?, WireValue::Array(arr) if arr.len() > ${i} => &arr[${i}], _ => return Err(format!("missing witness input index ${i} (${v.name})")) }`;
    const dec = decodeVar(v, `_w_${i}`);
    if (!dec) return null;
    bindings.push(`            let _w_${i} = ${src};`);
    bindings.push(`            let ${v.rsName} = ${dec};`);
  }
  const savedVars = new Map(ctx.vars);
  for (const v of vars) ctx.vars.set(v.name, v.rsName);
  let consRs: string;
  let guardRs: string | null = null;
  try {
    consRs = emitRustExpr(consequence, ctx);
    if (guard) guardRs = emitRustExpr(guard, ctx);
  } catch {
    return null;
  } finally {
    ctx.vars.clear();
    for (const [k, val] of savedVars) ctx.vars.set(k, val);
  }
  void area;
  return [
    `        ${JSON.stringify(law.name)} => {`,
    ...bindings,
    ...(guardRs !== null ? [`            if !(${guardRs}) { return Err(String::from("witness did not satisfy law guard")); }`] : []),
    `            let _ok = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| ${consRs}));`,
    `            match _ok { Ok(true) => Ok(()), Ok(false) => Err(format!("law '${law.name}' failed on witness input {}", input.to_json_string())), Err(_) => Err(String::from("law '${law.name}' panicked on witness input")) }`,
    '        }',
  ];
}
