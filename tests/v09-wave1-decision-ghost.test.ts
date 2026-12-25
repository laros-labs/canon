import { describe, expect, test } from 'bun:test';
import { checkFile, checkProgram } from '../src/core/checker.ts';
import { irExprTaint } from '../src/core/checker/ghost-taint-expr.ts';
import { containsOpaqueValue, enumerateFiniteValues } from '../src/core/eval/enumerate.ts';
import { lowerProgram } from '../src/core/ir/lower.ts';
import { buildTargetCapabilities } from '../src/core/ir/operation-inventory.ts';
import { lowerExecution } from '../src/core/ir/plan-execution.ts';
import { detectGhostLeak } from '../src/core/ir/plan-ops.ts';
import { validatePlan } from '../src/core/ir/plan-validate.ts';
import { collectGhostEntityFieldsFromArea } from '../src/core/ir/strip-ghost-symbols.ts';
import { parse } from '../src/core/parser.ts';

function parseAndCheck(source: string, file = 'demo.canon') {
  const parsed = parse(source, file, { checkFileName: false });
  const checked = parsed.ast ? checkFile({ file, ast: parsed.ast }) : null;
  return {
    parsed,
    checked,
    codes: [...parsed.diagnostics.map(d => d.code), ...(checked ? checked.diagnostics.map(d => d.code) : [])],
    diags: [...parsed.diagnostics, ...(checked?.diagnostics ?? [])],
  };
}

function parseAndCheckMulti(files: readonly { file: string; source: string }[]) {
  const parsed = files.map(f => ({ file: f.file, res: parse(f.source, f.file, { checkFileName: false }) }));
  const parseDiags = parsed.flatMap(p => p.res.diagnostics);
  const checked = checkProgram(parsed.map(p => ({ file: p.file, ast: p.res.ast! })));
  return {
    checked,
    diags: [...parseDiags, ...checked.diagnostics],
    codes: [...parseDiags.map(d => d.code), ...checked.diagnostics.map(d => d.code)],
  };
}

describe('Wave 1 — Decision, Enumeration, and Ghost Erasure / ExecutionPlan', () => {
  test('C-P0-3: refined_alias over union with opaque payload preserves inhabited variants', () => {
    expect(
      containsOpaqueValue({
        kind: 'union',
        typeName: 'Shape',
        variant: 'circle',
        ordinal: 0,
        args: [{ kind: 'opaque', typeLabel: 'Int' }],
      }),
    ).toBe(true);
    expect(containsOpaqueValue({ kind: 'record', fields: [{ name: 'a', value: { kind: 'bool', value: true } }] })).toBe(false);

    const src = `
canon 0.9
area demo

type Shape = circle(Int) | empty

type ValidShape = Shape where match self {
  | circle(let r) => r > 0
  | empty => true
}

rule describe(s: ValidShape) -> Int
  because "match all variants of refined_alias over union with Int payload"
  = match s {
      | circle(let r) => r
      | empty => 0
    }
`;
    const res = parseAndCheck(src);
    const errors = res.diags.filter(d => d.severity === 'error');
    expect(errors, errors.map(e => `${e.code}: ${e.message}`).join('\n')).toHaveLength(0);

    // Missing circle arm must be caught as E302 (not pruned by opaque leaf evaluation).
    const missingSrc = `
canon 0.9
area demo

type Shape = circle(Int) | empty

type ValidShape = Shape where match self {
  | circle(let r) => r > 0
  | empty => true
}

rule describe(s: ValidShape) -> Int
  because "missing circle arm"
  = match s {
      | empty => 0
    }
`;
    const missingRes = parseAndCheck(missingSrc);
    expect(missingRes.codes).toContain('E302');
  });

  test('P1: RecordDecl with where filters finite enumeration and Maranget lowering without bogus E302', () => {
    const src = `
canon 0.9
area demo

record Exclusive {
  a: Bool,
  b: Bool,
} where self.a != self.b

rule classify(e: Exclusive) -> Int
  because "only valid Exclusive values are required"
  = match e {
      | Exclusive { a: true, b: false } => 1
      | Exclusive { a: false, b: true } => 2
    }

grid classify_grid(e: Exclusive) -> Int
  because "grid over constrained record"
{
  | e | => out |
  | Exclusive { a: true, b: false } | => 1 |
  | Exclusive { a: false, b: true } | => 2 |
}
`;
    const res = parseAndCheck(src);
    const errors = res.diags.filter(d => d.severity === 'error');
    expect(errors, errors.map(e => `${e.code}: ${e.message}`).join('\n')).toHaveLength(0);

    const program = res.checked!.program;
    const area = program.areas.get('demo')!;
    const exclusiveType = area.types.get('Exclusive')!.semType;
    const vals = enumerateFiniteValues(exclusiveType, area, program);
    expect(vals).not.toBeNull();
    expect(vals!.length).toBe(2);
  });

  test('P1: 24-boolean Flags match by priority checks in <150 ms without O(2^W) blowup', () => {
    const fields = Array.from({ length: 24 }, (_, i) => `  f${i}: Bool,`).join('\n');
    const arms = Array.from({ length: 24 }, (_, i) => `      | Flags { f${i}: true } => ${i}`).join('\n');
    const src = `
canon 0.9
area demo

record Flags {
${fields}
}

rule priority_flag(f: Flags) -> Int
  because "24-bool priority dispatch"
  = match by priority f {
${arms}
      | _ => 24
    }
`;
    const start = performance.now();
    const res = parseAndCheck(src);
    const elapsedMs = performance.now() - start;
    const errors = res.diags.filter(d => d.severity === 'error');
    expect(errors, errors.map(e => `${e.code}: ${e.message}`).join('\n')).toHaveLength(0);
    expect(elapsedMs).toBeLessThan(150);
    console.log(`[w1-decision-ghost] 24-bool Flags match by priority check: ${elapsedMs.toFixed(2)} ms`);
  });

  test('P1: Maranget bestColIdx detects dead arm and preserves witness positions on multi-bool record', () => {
    const fields = Array.from({ length: 16 }, (_, i) => `  f${i}: Bool,`).join('\n');
    const src = `
canon 0.9
area demo

record Flags {
${fields}
}

rule dead_arm(f: Flags) -> Int
  because "last arm is shadowed by earlier f15 cover"
  = match by priority f {
      | Flags { f15: true } => 1
      | Flags { f15: false } => 2
      | Flags { f0: true } => 3
    }
`;
    const res = parseAndCheck(src);
    expect(res.codes).toContain('E304');
  });

  test('P2: shadowed lambda/comprehension/quantifier/match binders do not inherit outer ghost taint', () => {
    const src = `
canon 0.9
area demo

state {
  var items: List<Int> = [1, 2, 3]
}

rule r_map(items: List<Int>) -> List<Int>
  because "combinator itemParam"
  = items |> list_map(fn(x) => x + 1)

rule r_fold(items: List<Int>) -> Int
  because "combinator accParam"
  = items |> list_fold(0, fn(x, y) => x + y)

rule r_comp(items: List<Int>) -> List<Int>
  because "comprehension binder"
  = [x + 1 for x in items]

rule r_quant(items: List<Int>) -> Bool
  because "quantifier binder"
  = all(x in items: x > 0)

rule r_match(m: Int?) -> Int
  because "match pattern binder"
  = match m {
      | some(let x) => x
      | none => 0
    }
`;
    const res = parseAndCheck(src);
    const errors = res.diags.filter(d => d.severity === 'error');
    expect(errors, errors.map(e => `${e.code}: ${e.message}`).join('\n')).toHaveLength(0);
    const program = res.checked!.program;
    const area = program.areas.get('demo')!;
    const irArea = lowerProgram(program).areas.get('demo')!;
    // Simulate outer ghost-tainted local "x" in localTaint; every shadowed binder must evaluate as 'runtime'.
    const outerGhost = new Map<string, 'runtime' | 'ghost_taint'>([['x', 'ghost_taint']]);
    for (const ruleName of ['r_map', 'r_fold', 'r_comp', 'r_quant', 'r_match']) {
      const rule = irArea.rulesByName.get(ruleName)!;
      expect(rule.body.kind).toBe('expr');
      if (rule.body.kind === 'expr') {
        expect(irExprTaint(rule.body.expr, area, program, outerGhost), ruleName).toBe('runtime');
      }
    }
  });

  test('P1: binds_fn calls and fallible div/mod/div_decimal inside erased ghost expressions emit E320', () => {
    const src = `
canon 0.9
area demo

binds fn ext_fn(x: Int) -> Int = "./ext.ts"::extFn

state {
  ghost var g1: Int = 0
  ghost var g2: Int = 0
  ghost var g3: Int = 0
  ghost var g4: Decimal(10, 2) = 0.00
}

action bad_ghost(x: Int, d: Decimal(10, 2)) -> Unit
  because "erased ghost assignments must not call binds_fn or fallible div/mod/div_decimal"
{
  ghost {
    state.g1 := ext_fn(x)
    state.g2 := 10 div x
    state.g3 := 10 mod x
    state.g4 := div_decimal(1.00, d, 2, half_up)
  }
}
`;
    const res = parseAndCheck(src);
    const e320s = res.diags.filter(d => d.code === 'E320');
    expect(e320s.length, res.diags.map(d => `${d.code}: ${d.message}`).join('\n')).toBeGreaterThanOrEqual(4);
  });

  test('P1: CheckDecl let pre-effects propagate ghost taint to refuse guards (E320)', () => {
    const src = `
canon 0.9
area demo

enum Err = bad

state {
  ghost var secret: Int = 0
}

check check_secret(x: Int) ! Err
  because "check must not leak ghost via let pre-effect"
{
  let g = state.secret
  refuse when g > x with bad
}
`;
    const res = parseAndCheck(src);
    expect(res.codes).toContain('E320');
  });

  test('P1: collectGhostEntityFieldsFromArea includes query preEffects', () => {
    const src = `
canon 0.9
area demo

entity Item {
  var name: String
  ghost var internal_tag: Int = 0
}

state {
  var dummy: Int = 0
}

query with_entity_let() -> Int
  because "query whose preEffect binds an entity"
{
  let maybe: Item? = none
  return match maybe {
    | some(_) => 1
    | none => 0
  }
}
`;
    const res = parseAndCheck(src);
    const errors = res.diags.filter(d => d.severity === 'error');
    expect(errors, errors.map(e => `${e.code}: ${e.message}`).join('\n')).toHaveLength(0);
    const irProg = lowerProgram(res.checked!.program);
    const irArea = irProg.areas.get('demo')!;
    const out = new Map<string, Set<string>>();
    collectGhostEntityFieldsFromArea(irArea, out);
    expect(out.get('demo::Item')?.has('internal_tag')).toBe(true);
  });

  test('P1: ExecutionPlan attaches strippedArea/strippedProgram and avoids false PLAN_GHOST_LEAK on valid ghost let/if', () => {
    const validSrc = `
canon 0.9
area demo

state {
  var count: Int = 0
  ghost var audit: Int = 0
  ghost var flag: Bool = false
}

action bump(n: Int) -> Int
  because "valid ghost let and ghost-only if must not trigger PLAN_GHOST_LEAK"
{
  let g = state.audit
  if state.flag {
    state.audit := g + n
  }
  ghost {
    state.flag := true
  }
  state.count := state.count + n
  return next(state.count)
}
`;
    const res = parseAndCheck(validSrc);
    const errors = res.diags.filter(d => d.severity === 'error');
    expect(errors, errors.map(e => `${e.code}: ${e.message}`).join('\n')).toHaveLength(0);
    const program = res.checked!.program;
    const area = program.areas.get('demo')!;
    const plan = lowerExecution(area, program);
    expect(plan.strippedArea).toBeDefined();
    expect(plan.strippedProgram).toBeDefined();
    expect(plan.strippedArea!.stateFields.some(sf => sf.isGhost)).toBe(false);
    expect(plan.hasGhostLeak).toBe(false);
    const validation = validatePlan(plan, buildTargetCapabilities('fam_ts', []));
    expect(validation.diagnostics.filter(d => d.code === 'PLAN_GHOST_LEAK')).toHaveLength(0);
  });

  test('P1: ExecutionPlan catches actual unstripped ghost leaks including indirect let and imported area ghost state', () => {
    const leakSrc = `
canon 0.9
area demo

state {
  ghost var audit: Int = 0
}

action leak_via_let() -> Int
  because "indirect leak via let"
{
  let g = state.audit
  return g
}
`;
    const leakRes = parseAndCheck(leakSrc);
    const leakProgram = leakRes.checked!.program;
    const leakPlan = lowerExecution(leakProgram.areas.get('demo')!, leakProgram);
    expect(leakPlan.hasGhostLeak).toBe(true);
    const leakVal = validatePlan(leakPlan, buildTargetCapabilities('fam_ts', []));
    expect(leakVal.diagnostics.some(d => d.code === 'PLAN_GHOST_LEAK')).toBe(true);

    // Cross-area ghost state leak
    const crossRes = parseAndCheckMulti([
      {
        file: 'base.canon',
        source: `
canon 0.9
area base

state {
  ghost var hidden: Int = 7
}
`,
      },
      {
        file: 'consumer.canon',
        source: `
canon 0.9
area consumer
reads base

rule peek() -> Int
  because "reads imported ghost state"
  = base::state.hidden
`,
      },
    ]);
    const crossProgram = crossRes.checked.program;
    const consumerPlan = lowerExecution(crossProgram.areas.get('consumer')!, crossProgram);
    expect(consumerPlan.hasGhostLeak).toBe(true);

    // Backward-compatible 1-arg detectGhostLeak still works
    const irProg = lowerProgram(leakProgram);
    expect(detectGhostLeak(irProg.areas.get('demo')!)).toBe(true);
  });
});
