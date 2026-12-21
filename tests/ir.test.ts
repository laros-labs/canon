import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkProgram, EvalAbortError, evalPureExpr, parse, type ProgramEnv, type SemType } from '../src/core/index.ts';
import {
  divInt,
  extractLinearIntBounds,
  getLocalHandleKinds,
  getOrLowerArea,
  hasRefinement,
  isDirectLinearIntBoundsPredicate,
  lowerArea,
  lowerProgram,
  modInt,
  needsBoxedOption,
  type IrExpr,
} from '../src/core/ir/index.ts';

function checkSource(src: string, file = 'sample.canon') {
  const parsed = parse(src, file);
  expect(parsed.diagnostics).toEqual([]);
  expect(parsed.ast).not.toBeNull();
  const checked = checkProgram([{ file, ast: parsed.ast! }]);
  const errors = checked.diagnostics.filter(d => d.severity === 'error');
  expect(errors).toEqual([]);
  return checked.program;
}

function loadExample(relPath: string) {
  const abs = join(process.cwd(), relPath);
  const src = readFileSync(abs, 'utf8');
  return checkSource(src, relPath);
}

describe('Core IR canonical helpers', () => {
  test('divInt truncates toward zero and throws on zero divisor', () => {
    expect(divInt(7n, 2n)).toBe(3n);
    expect(divInt(-7n, 2n)).toBe(-3n);
    expect(divInt(7n, -2n)).toBe(-3n);
    expect(divInt(-7n, -2n)).toBe(3n);
    expect(() => divInt(5n, 0n)).toThrow('Integer division by zero.');
  });

  test('modInt retains dividend sign and throws on zero divisor', () => {
    expect(modInt(7n, 2n)).toBe(1n);
    expect(modInt(-7n, 2n)).toBe(-1n);
    expect(modInt(7n, -2n)).toBe(1n);
    expect(modInt(-7n, -2n)).toBe(-1n);
    expect(() => modInt(5n, 0n)).toThrow('Integer modulo by zero.');
  });

  test('needsBoxedOption boxes Unit and Option<T> only', () => {
    expect(needsBoxedOption({ kind: 'unit' })).toBe(true);
    expect(needsBoxedOption({ kind: 'option', elem: { kind: 'int' } })).toBe(true);
    expect(needsBoxedOption({ kind: 'int' })).toBe(false);
    expect(needsBoxedOption({ kind: 'bool' })).toBe(false);
    expect(needsBoxedOption({ kind: 'string' })).toBe(false);
  });

  test('hasRefinement detects direct and nested refinements including list lenBounds', () => {
    expect(hasRefinement({ kind: 'int' })).toBe(false);
    expect(hasRefinement({ kind: 'refined', base: 'int', min: 0, max: 10 })).toBe(true);
    expect(hasRefinement({ kind: 'list', elem: { kind: 'int' }, lenBounds: { min: 1, max: 5 } })).toBe(true);
    expect(hasRefinement({ kind: 'list', elem: { kind: 'int' } })).toBe(false);
    expect(hasRefinement({ kind: 'option', elem: { kind: 'refined', base: 'string', min: 1, max: 8 } })).toBe(true);
    expect(hasRefinement({ kind: 'record', fields: new Map([['x', { kind: 'refined', base: 'int', min: 1, max: 3 }]]) })).toBe(true);
  });

  test('extractLinearIntBounds and isDirectLinearIntBoundsPredicate handle linear and non-linear predicates', () => {
    const program = checkSource(
      `canon 0.8
area bounds_test
type Pos = Int where self >= 1 and self <= 100
type EvenPos = Int where (self > 0 and self < 20) and (self mod 2 == 0)
type HighOnly = Int where self >= 2000000
`,
      'bounds_test.canon',
    );
    const area = program.areas.get('bounds_test')!;
    const posEntry = area.types.get('Pos')!;
    const evenEntry = area.types.get('EvenPos')!;
    const highEntry = area.types.get('HighOnly')!;

    expect(isDirectLinearIntBoundsPredicate(posEntry.aliasWhere!)).toBe(true);
    expect(extractLinearIntBounds(posEntry.aliasWhere!, area, program)).toEqual({ min: 1n, max: 100n, nonLinear: [] });

    expect(isDirectLinearIntBoundsPredicate(evenEntry.aliasWhere!)).toBe(false);
    const evenBounds = extractLinearIntBounds(evenEntry.aliasWhere!, area, program);
    expect(evenBounds.min).toBe(1n);
    expect(evenBounds.max).toBe(19n);
    expect(evenBounds.nonLinear.length).toBe(1);

    const highBounds = extractLinearIntBounds(highEntry.aliasWhere!, area, program);
    expect(highBounds.min).toBe(2_000_000n);
    expect(highBounds.max).toBe(3_000_000n);
  });
});

describe('Core IR lowering on repository examples', () => {
  test('lowers examples/payments.canon accurately', () => {
    const program = loadExample('examples/payments.canon');
    const irProg = lowerProgram(program);
    const ir = irProg.areas.get('payments')!;

    expect(ir.areaName).toBe('payments');
    expect(ir.localHandleKinds).toEqual(['Hold', 'IdempotencyKey']);
    expect(getLocalHandleKinds(program.areas.get('payments')!)).toEqual(['Hold', 'IdempotencyKey']);

    expect(ir.rules.length).toBe(1);
    const eff = ir.rulesByName.get('effective_status')!;
    expect(eff.sourceKind).toBe('rule');
    expect(eff.body.kind).toBe('expr');
    if (eff.body.kind === 'expr') {
      expect(eff.body.expr.kind).toBe('if');
      expect(eff.body.expr.type.kind).toBe('enum');
    }

    const auth = ir.actions.find(a => a.name === 'authorize')!;
    expect(auth.createdEntities).toEqual(['Hold']);
    expect(auth.preEffects[0]?.kind).toBe('create');
    expect(auth.returnExpr?.kind).toBe('local');
    expect(auth.returnExpr?.type.kind).toBe('entity');

    const retry = ir.actions.find(a => a.name === 'retry_authorize')!;
    expect(retry.preEffects.filter(p => p.kind === 'refuse').length).toBe(1);
    expect(retry.returnExpr?.kind).toBe('call');
    if (retry.returnExpr?.kind === 'call') {
      expect(retry.returnExpr.target.kind).toBe('rule');
      expect(retry.returnExpr.target.name).toBe('effective_status');
    }

    const settle = ir.actions.find(a => a.name === 'settle_hold')!;
    expect(settle.requires.length).toBe(1);
    expect(settle.effects[0]?.kind).toBe('assign_entity');
    if (settle.effects[0]?.kind === 'assign_entity') {
      expect(settle.effects[0].entityName).toBe('Hold');
      expect(settle.effects[0].field).toBe('state');
    }

    const expLaw = ir.laws.find(l => l.name === 'expired_hold_cannot_capture')!;
    expect(expLaw.hasStepQuantifier).toBe(true);
    expect(expLaw.hasStateQuantifier).toBe(false);
    expect(expLaw.inductive).toBe(true);
    expect(expLaw.steps).toEqual({ min: 1, max: 6 });

    expect(ir.examples.length).toBe(1);
    expect(ir.examples[0]!.givens[0]?.kind).toBe('typed');
  });

  test('lowers examples/routing.canon including GridDecl -> unified IrRule', () => {
    const program = loadExample('examples/routing.canon');
    const ir = lowerProgram(program).areas.get('routing')!;

    expect(ir.localHandleKinds).toEqual(['JobSlot']);
    expect(ir.stateFields.map(s => s.name)).toEqual(['pool_dispatches', 'scheduled_batches']);

    const gridRule = ir.rulesByName.get('eligible_pools')!;
    expect(gridRule.sourceKind).toBe('grid');
    expect(gridRule.byPriority).toBe(false);
    expect(gridRule.purity).toBe('pure');
    expect(gridRule.body.kind).toBe('cases');
    if (gridRule.body.kind === 'cases') {
      expect(gridRule.body.branches.length).toBe(4);
      const b0 = gridRule.body.branches[0]!;
      expect(b0.condition).toBeUndefined();
      expect(b0.patterns?.length).toBe(2);
      expect(b0.patterns?.[0]?.kind).toBe('variant');
      expect(b0.patterns?.[1]?.kind).toBe('wildcard');
      const b1 = gridRule.body.branches[1]!;
      expect(b1.patterns?.[1]?.kind).toBe('in_subset');
      if (b1.patterns?.[1]?.kind === 'in_subset') {
        expect(b1.patterns[1].subset.kind).toBe('subset');
      }
      const b3 = gridRule.body.branches[3]!;
      expect(b3.outcome.kind).toBe('expr');
      if (b3.outcome.kind === 'expr') {
        expect(b3.outcome.expr.kind).toBe('set_lit');
        if (b3.outcome.expr.kind === 'set_lit') {
          expect(b3.outcome.expr.elemType.kind).toBe('enum');
        }
      }
    }

    const selectPool = ir.rulesByName.get('select_pool')!;
    expect(selectPool.sourceKind).toBe('rule');
    expect(selectPool.byPriority).toBe(true);
    if (selectPool.body.kind === 'cases') {
      expect(selectPool.body.branches.length).toBe(8);
      expect(selectPool.body.branches[0]?.patterns).toBeUndefined();
      expect(selectPool.body.branches[0]?.condition).toBeDefined();
      expect(selectPool.body.otherwise?.kind).toBe('expr');
    }

    const describe = ir.rulesByName.get('describe_schedule')!;
    if (describe.body.kind === 'expr') {
      expect(describe.body.expr.kind).toBe('let');
      if (describe.body.expr.kind === 'let') {
        expect(describe.body.expr.value.kind).toBe('call');
        if (describe.body.expr.value.kind === 'call') {
          expect(describe.body.expr.value.target.kind).toBe('builtin');
          expect(describe.body.expr.value.target.name).toBe('len');
        }
        expect(describe.body.expr.body.kind).toBe('match');
      }
    }

    const activeSlots = ir.rulesByName.get('active_slots')!;
    expect(activeSlots.purity).toBe('state_reader');

    const parity = ir.laws.find(l => l.name === 'counter_parity')!;
    expect(parity.mode).toBe('any');
    expect(parity.hasStateQuantifier).toBe(true);
    expect(parity.hasStepQuantifier).toBe(false);
  });
});

describe('Core IR lowering details and caching', () => {
  test('record_lit sorts fields in declaration order and with lowers to record_update', () => {
    const program = checkSource(
      `canon 0.8
area recs
record Pair {
  first: Int
  second: String
  flag: Bool
}
rule make_pair() -> Pair because "Constructs Pair out of field order."
  = Pair { flag: true, second: "ok", first: 7 }
rule flip_pair(p: Pair) -> Pair because "Updates flag via with."
  = p with { flag: false }
`,
      'recs.canon',
    );
    const ir = lowerArea(program.areas.get('recs')!, program);
    const makePair = ir.rulesByName.get('make_pair')!;
    if (makePair.body.kind === 'expr') {
      const expr = makePair.body.expr;
      expect(expr.kind).toBe('record_lit');
      if (expr.kind === 'record_lit') {
        expect(expr.fields.map(f => f.name)).toEqual(['first', 'second', 'flag']);
        expect([...expr.schema!.keys()]).toEqual(['first', 'second', 'flag']);
      }
    }

    const flipPair = ir.rulesByName.get('flip_pair')!;
    if (flipPair.body.kind === 'expr') {
      const expr = flipPair.body.expr;
      expect(expr.kind).toBe('record_update');
      if (expr.kind === 'record_update') {
        expect([...expr.schema!.keys()]).toEqual(['first', 'second', 'flag']);
        expect(expr.fields.map(f => f.name)).toEqual(['flag']);
      }
    }
  });

  test('resolves call targets, ctor_ref ordinals, let refinements, and action effects', () => {
    const program = checkSource(
      `canon 0.8
area calls_test
binds fn ext_hash(s: String) -> Int = "mod"::extHash
lattice Level = low < mid < high
enum Color = red | green
type Msg = empty | payload(Int, String)
type SmallInt = Int(min: 0, max: 10)
entity Item bound 3 {
  var count: Int
}
grid pick(c: Color) -> Level because "Maps color to level." {
  | c     | => lvl  |
  | red   | => low  |
  | green | => high |
}
rule compute(s: String) -> Msg because "Exercises call targets and ctors."
  = let n: SmallInt = 3;
    let m: Msg = empty;
    if n > 5 then payload(n, s) else m
law ext_law [pure] because "Calls binds fn in pure law." {
  for any s: String:
    ext_hash(s) == ext_hash(s)
}
rule via_grid(c: Color) -> Level because "Calls grid."
  = pick(c)
action wipe_items() because "Resets or destroys items." {
  for each it: Item {
    if it.count == 0 {
      destroy it
    } else {
      it.count := it.count - 1
    }
  }
}
`,
      'calls_test.canon',
    );
    const ir = lowerArea(program.areas.get('calls_test')!, program);
    const compute = ir.rulesByName.get('compute')!;
    expect(compute.body.kind).toBe('expr');
    if (compute.body.kind === 'expr') {
      const letN = compute.body.expr;
      expect(letN.kind).toBe('let');
      if (letN.kind === 'let') {
        expect(letN.needsRefinement).toBe(true);
        expect(letN.declaredType?.kind).toBe('refined');
        const letM = letN.body;
        if (letM.kind === 'let') {
          expect(letM.needsRefinement).toBe(false);
          expect(letM.value.kind).toBe('ctor_ref');
          if (letM.value.kind === 'ctor_ref') {
            expect(letM.value.ctorKind).toBe('union_nullary');
            expect(letM.value.ordinal).toBe(0);
          }
          if (letM.body.kind === 'if' && letM.body.thenExpr.kind === 'call') {
            expect(letM.body.thenExpr.target.kind).toBe('union_variant');
            expect(letM.body.thenExpr.target.ordinal).toBe(1);
          }
        }
      }
    }

    const extLaw = ir.laws.find(l => l.name === 'ext_law')!;
    if (extLaw.body.kind === 'binary' && extLaw.body.left.kind === 'call') {
      expect(extLaw.body.left.target.kind).toBe('binds_fn');
      expect(extLaw.body.left.target.name).toBe('ext_hash');
    }

    const viaGrid = ir.rulesByName.get('via_grid')!;
    if (viaGrid.body.kind === 'expr' && viaGrid.body.expr.kind === 'call') {
      expect(viaGrid.body.expr.target.kind).toBe('grid');
      expect(viaGrid.body.expr.target.name).toBe('pick');
    }

    const pick = ir.rulesByName.get('pick')!;
    if (pick.body.kind === 'cases') {
      const o0 = pick.body.branches[0]!.outcome;
      expect(o0.kind).toBe('expr');
      if (o0.kind === 'expr') {
        const expr: IrExpr = o0.expr;
        expect(expr.kind).toBe('ctor_ref');
        if (expr.kind === 'ctor_ref') {
          expect(expr.ctorKind).toBe('lattice');
          expect(expr.ordinal).toBe(0);
        }
      }
    }

    const wipe = ir.actions.find(a => a.name === 'wipe_items')!;
    expect(wipe.effects[0]?.kind).toBe('for_each');
    if (wipe.effects[0]?.kind === 'for_each') {
      const inner = wipe.effects[0].effects[0];
      expect(inner?.kind).toBe('if');
      if (inner?.kind === 'if') {
        expect(inner.thenEffects[0]?.kind).toBe('destroy');
        expect(inner.elseEffects?.[0]?.kind).toBe('assign_entity');
      }
    }
  });

  test('lowers match patterns, map_of, quantified, invariants, and bidirectional none hints', () => {
    const program = checkSource(
      `canon 0.8
area pats
enum Tag = a | b | c
record Box {
  tag: Tag
  val: Int?
}
invariant non_empty_check because "Always true placeholder." {
  all(x in {1, 2, 3}: x > 0)
}
rule inspect_res(r: Result<Box, Tag>, s: Set<Tag>, opt: Int?) -> Int
  because "Exercises match patterns and map_of."
  = let m = map_of([a -> 1, b -> 2]);
    let eq_none = opt == none;
    let xs = [k for k in keys(m) where k in {a, b}];
    match by priority r {
      | ok(Box { tag: a, val: some(let v) }) => if eq_none then v else len(xs)
      | ok(Box { tag: _, val: none }) => 0
      | ok(_) => 1
      | err(let e) => match by priority s {
        | {a, b}, {c} => 10
        | _ => 20
      }
    }
`,
      'pats.canon',
    );
    const ir = lowerArea(program.areas.get('pats')!, program);
    expect(ir.invariants.length).toBe(1);
    expect(ir.invariants[0]!.expr.kind).toBe('quantified');

    const fn = ir.rulesByName.get('inspect_res')!;
    expect(fn.body.kind).toBe('expr');
    if (fn.body.kind === 'expr' && fn.body.expr.kind === 'let') {
      expect(fn.body.expr.value.kind).toBe('map_of');
      const l2 = fn.body.expr.body;
      if (l2.kind === 'let') {
        expect(l2.value.kind).toBe('binary');
        if (l2.value.kind === 'binary') {
          expect(l2.value.right.kind).toBe('none');
          expect(l2.value.rightType.kind).toBe('option');
          if (l2.value.rightType.kind === 'option') {
            expect(l2.value.rightType.elem.kind).toBe('int');
          }
        }
        if (l2.body.kind === 'let') {
          expect(l2.body.value.kind).toBe('list_comp');
          const m = l2.body.body;
          expect(m.kind).toBe('match');
          if (m.kind === 'match') {
            expect(m.byPriority).toBe(true);
            const arm0 = m.arms[0]!;
            expect(arm0.pattern.kind).toBe('ok');
            if (arm0.pattern.kind === 'ok' && arm0.pattern.inner.kind === 'record') {
              expect(arm0.pattern.inner.fieldPats[0]?.pattern.kind).toBe('variant');
              expect(arm0.pattern.inner.fieldPats[1]?.pattern.kind).toBe('some');
            }
            const arm2 = m.arms[3]!;
            expect(arm2.pattern.kind).toBe('err');
            if (arm2.expr.kind === 'match') {
              const innerPat = arm2.expr.arms[0]?.pattern;
              expect(innerPat?.kind).toBe('any_of');
              if (innerPat?.kind === 'any_of') {
                expect(innerPat.items[0]?.kind).toBe('set');
              }
            }
          }
        }
      }
    }
  });

  test('getOrLowerArea caches lowered IrArea by AreaEnv identity', () => {
    const program = loadExample('examples/payments.canon');
    const area = program.areas.get('payments')!;
    const first = getOrLowerArea(area, program);
    const second = getOrLowerArea(area, program);
    expect(second).toBe(first);

    const viaProg = lowerProgram(program).areas.get('payments')!;
    expect(viaProg).toBe(first);
  });

  test('getOrLowerArea isolates cache entries across distinct ProgramEnv instances sharing an AreaEnv', () => {
    const program = loadExample('examples/payments.canon');
    const area = program.areas.get('payments')!;
    const first = getOrLowerArea(area, program);
    const secondProgram: ProgramEnv = { areas: new Map(program.areas), areaOrder: [...program.areaOrder] };
    const second = getOrLowerArea(area, secondProgram);
    expect(second).not.toBe(first);
    expect(getOrLowerArea(area, secondProgram)).toBe(second);
  });

  test('unifies never/option-depth types across if, match, list, set, map_of, and binary ==', () => {
    const program = checkSource(
      `canon 0.8
area unify_test
rule check_unify(b: Bool) -> Bool because "Exercises never-type unification without outer hints."
  = let r_if = if b then none else some(some(7));
    let r_match = match b {
      | true => none
      | false => some(some(7))
    };
    let r_list = [none, some(some(7))];
    let r_set = {none, some(some(7))};
    let r_map = map_of(["a" -> none, "b" -> some(some(7))]);
    let r_eq = some(none) == none;
    r_eq and (len(r_list) == 2) and (size(r_set) > 0) and is_some_check(r_if, r_match, r_map)
rule is_some_check(x: Option<Option<Int>>, y: Option<Option<Int>>, m: Map<String, Option<Option<Int>>>) -> Bool because "Consumes unified bindings."
  = (x == y) and (size(keys(m)) == 2)
`,
      'unify_test.canon',
    );
    const ir = lowerArea(program.areas.get('unify_test')!, program);
    const fn = ir.rulesByName.get('check_unify')!;
    expect(fn.body.kind).toBe('expr');
    if (fn.body.kind !== 'expr') return;

    const expectOptOptInt = (t: SemType) => {
      expect(t).toEqual({ kind: 'option', elem: { kind: 'option', elem: { kind: 'int' } } });
    };

    const lIf = fn.body.expr;
    expect(lIf.kind).toBe('let');
    if (lIf.kind !== 'let') return;
    expect(lIf.value.kind).toBe('if');
    if (lIf.value.kind === 'if') {
      expectOptOptInt(lIf.value.type);
      expectOptOptInt(lIf.value.thenExpr.type);
      expectOptOptInt(lIf.value.elseExpr.type);
    }

    const lMatch = lIf.body;
    expect(lMatch.kind).toBe('let');
    if (lMatch.kind !== 'let') return;
    expect(lMatch.value.kind).toBe('match');
    if (lMatch.value.kind === 'match') {
      expectOptOptInt(lMatch.value.type);
      expectOptOptInt(lMatch.value.arms[0]!.expr.type);
      expectOptOptInt(lMatch.value.arms[1]!.expr.type);
    }

    const lList = lMatch.body;
    expect(lList.kind).toBe('let');
    if (lList.kind !== 'let') return;
    expect(lList.value.kind).toBe('list_lit');
    if (lList.value.kind === 'list_lit') {
      expectOptOptInt(lList.value.elemType);
      expectOptOptInt(lList.value.elements[0]!.type);
    }

    const lSet = lList.body;
    expect(lSet.kind).toBe('let');
    if (lSet.kind !== 'let') return;
    expect(lSet.value.kind).toBe('set_lit');
    if (lSet.value.kind === 'set_lit') {
      expectOptOptInt(lSet.value.elemType);
      expectOptOptInt(lSet.value.elements[0]!.type);
    }

    const lMap = lSet.body;
    expect(lMap.kind).toBe('let');
    if (lMap.kind !== 'let') return;
    expect(lMap.value.kind).toBe('map_of');
    if (lMap.value.kind === 'map_of') {
      expectOptOptInt(lMap.value.valType);
      expectOptOptInt(lMap.value.entries[0]!.value.type);
    }

    const lEq = lMap.body;
    expect(lEq.kind).toBe('let');
    if (lEq.kind !== 'let') return;
    expect(lEq.value.kind).toBe('binary');
    if (lEq.value.kind === 'binary') {
      const optOptNever: SemType = { kind: 'option', elem: { kind: 'option', elem: { kind: 'never' } } };
      expect(lEq.value.leftType).toEqual(optOptNever);
      expect(lEq.value.rightType).toEqual(optOptNever);
      expect(lEq.value.right.type).toEqual(optOptNever);
    }
  });

  test('evalPureExpr enforces needsRefinement on Core IR let bindings', () => {
    const program = checkSource(
      `canon 0.8
area ref_let
type Pos = Int where self >= 1
rule bad_alias() -> Int because "Binds 0 to Pos in let."
  = let x: Pos = 0; x
rule bad_nested_alias() -> Int because "Binds [0] to List<Pos> in let."
  = let xs: List<Pos> = [0]; len(xs)
rule bad_inline(n: Int(min: 1, max: 10)) -> Int because "Binds n to inline refined Int in let."
  = let x: Int(min: 1, max: 10) = n; x
rule good_alias() -> Int because "Binds 5 to Pos in let."
  = let x: Pos = 5; x
`,
      'ref_let.canon',
    );
    const area = program.areas.get('ref_let')!;
    const getRuleExpr = (name: string) => {
      const decl = area.spec.decls.find(d => d.kind === 'RuleDecl' && d.name.name === name);
      if (decl?.kind !== 'RuleDecl' || decl.body.kind !== 'expr') throw new Error(`Missing rule ${name}`);
      return decl.body.expr;
    };

    expect(() => evalPureExpr(getRuleExpr('bad_alias'), new Map(), area, program)).toThrow(EvalAbortError);
    expect(() => evalPureExpr(getRuleExpr('bad_nested_alias'), new Map(), area, program)).toThrow(EvalAbortError);
    expect(() => evalPureExpr(getRuleExpr('bad_inline'), new Map([['n', { kind: 'int', value: 0n }]]), area, program)).toThrow(
      EvalAbortError,
    );
    expect(evalPureExpr(getRuleExpr('good_alias'), new Map(), area, program)).toEqual({ kind: 'int', value: 5n });
  });
});
