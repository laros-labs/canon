import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  checkFile,
  checkProgram,
  containsEntityType,
  finiteCardinality,
  isFiniteType,
  isSubtype,
  lub,
  parse,
  resolveProgram,
  type DiagnosticCode,
  type SemType,
} from '../src/core/index.ts';

function checkSrc(
  source: string,
  file = 'sample.canon',
  options?: { readonly draft?: boolean },
) {
  const { ast, diagnostics: parseDiags } = parse(source, file, { checkFileName: false });
  if (ast === null) {
    return { parseDiags, diagnostics: parseDiags, codes: parseDiags.map((d) => d.code) };
  }
  const { diagnostics: checkDiags } = checkFile({ file, ast }, options);
  const all = [...parseDiags, ...checkDiags];
  return { parseDiags, diagnostics: all, codes: all.map((d) => d.code) };
}

function checkMulti(
  sources: ReadonlyArray<{ readonly file: string; readonly source: string }>,
  options?: { readonly draft?: boolean },
) {
  const inputs: { file: string; ast: NonNullable<ReturnType<typeof parse>['ast']> }[] = [];
  const parseDiags = [];
  for (const s of sources) {
    const p = parse(s.source, s.file, { checkFileName: false });
    parseDiags.push(...p.diagnostics);
    if (p.ast !== null) {
      inputs.push({ file: s.file, ast: p.ast });
    }
  }
  const res = checkProgram(inputs, options);
  const all = [...parseDiags, ...res.diagnostics];
  return { parseDiags, diagnostics: all, codes: all.map((d) => d.code), program: res.program };
}

function expectCode(
  source: string,
  expected: DiagnosticCode | readonly DiagnosticCode[],
  options?: { draft?: boolean },
) {
  const res = checkSrc(source, 'sample.canon', options);
  expect(res.parseDiags).toEqual([]);
  expect(res.codes).toEqual(Array.isArray(expected) ? [...expected] : [expected]);
  return res;
}

describe('Canon SemType lattice, subtyping & lub', () => {
  const enumType: SemType = {
    kind: 'enum',
    area: 'a',
    name: 'State',
    members: ['pending', 'running', 'done'],
  };
  const subA: SemType = {
    kind: 'subset',
    area: 'a',
    name: 'Active',
    parentEnum: { area: 'a', name: 'State' },
    members: ['pending', 'running'],
    parentMembers: ['pending', 'running', 'done'],
  };
  const subB: SemType = {
    kind: 'subset',
    area: 'a',
    name: 'Finished',
    parentEnum: { area: 'a', name: 'State' },
    members: ['done'],
    parentMembers: ['pending', 'running', 'done'],
  };

  test('subset subtyping and lub collapse to parent enum', () => {
    expect(isSubtype(subA, enumType)).toBe(true);
    expect(isSubtype(enumType, subA)).toBe(false);
    const joined = lub(subA, subB);
    expect(joined).not.toBeNull();
    expect(joined?.kind).toBe('enum');
  });

  test('refined bounds and bounded lists subtype covariantly', () => {
    const intSmall: SemType = { kind: 'refined', base: 'int', min: 1, max: 5 };
    const intWide: SemType = { kind: 'refined', base: 'int', min: 0, max: 10 };
    const intBase: SemType = { kind: 'int' };
    expect(isSubtype(intSmall, intWide)).toBe(true);
    expect(isSubtype(intSmall, intBase)).toBe(true);
    expect(isSubtype(intWide, intSmall)).toBe(false);

    const listBounded: SemType = { kind: 'list', elem: subA, lenBounds: { min: 1, max: 4 } };
    const listUnbounded: SemType = { kind: 'list', elem: enumType };
    expect(isSubtype(listBounded, listUnbounded)).toBe(true);
    expect(isSubtype(listUnbounded, listBounded)).toBe(false);
  });

  test('finite type classification per §4.1', () => {
    expect(isFiniteType({ kind: 'bool' })).toBe(true);
    expect(isFiniteType(enumType)).toBe(true);
    expect(isFiniteType({ kind: 'set', elem: enumType })).toBe(true);
    expect(isFiniteType({ kind: 'int' })).toBe(false);
    expect(isFiniteType({ kind: 'list', elem: { kind: 'bool' } })).toBe(false);
    expect(isFiniteType({ kind: 'entity', area: 'a', name: 'E', fields: new Map() })).toBe(false);
    expect(containsEntityType({ kind: 'entity', area: 'a', name: 'E', fields: new Map() })).toBe(true);
  });
});

describe('Flagship examples typecheck cleanly', () => {
  test('checks initial state without examples and permits unresolved initialization in draft mode', () => {
    const invalid = checkSrc(`canon 0.8
area sample
state { count: Int = 1 div 0 }
`);
    expect(invalid.diagnostics).toEqual([
      expect.objectContaining({ code: 'E407', message: expect.stringContaining('Integer division by zero') }),
    ]);

    const draft = `canon 0.8
area sample
rule initial(flag: Bool) -> Int by priority because "Still drafting the initial value." {
  when flag => 1
  otherwise => ?
}
state { count: Int = initial(false) }
`;
    expect(checkSrc(draft).codes).toEqual(['E305']);
    expect(checkSrc(draft, 'sample.canon', { draft: true }).diagnostics).toEqual([]);
  });

  test('examples/payments.canon passes with 0 errors and 0 warnings', () => {
    const paymentsPath = resolve('examples/payments.canon');
    const src = readFileSync(paymentsPath, 'utf8');
    const parsed = parse(src, paymentsPath);
    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.ast).not.toBeNull();
    const res = checkFile({ file: paymentsPath, ast: parsed.ast! });
    expect(res.diagnostics).toEqual([]);
  });

  test('examples/routing.canon passes with 0 errors and 0 warnings', () => {
    const routingPath = resolve('examples/routing.canon');
    const src = readFileSync(routingPath, 'utf8');
    const parsed = parse(src, routingPath);
    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.ast).not.toBeNull();
    const res = checkFile({ file: routingPath, ast: parsed.ast! });
    expect(res.diagnostics).toEqual([]);
  });
});

describe('Multi-file resolution, imports & area boundaries', () => {
  test('resolves pure cross-area types and pure rules', () => {
    const res = checkMulti([
      {
        file: 'core.canon',
        source: `canon 0.8
area core
enum Tier = low | high
rule is_high(t: Tier) -> Bool because "Checks high tier." = t == high
`,
      },
      {
        file: 'app.canon',
        source: `canon 0.8
area app
  imports only core
use core::{Tier, is_high}
rule check_tier(t: Tier) -> Bool because "Delegates to pure rule." = is_high(t)
`,
      },
    ]);
    expect(res.diagnostics).toEqual([]);
  });

  test('E504: rejects unauthorized import outside imports only and circular imports', () => {
    const unauth = checkMulti([
      {
        file: 'a.canon',
        source: `canon 0.8
area a
enum X = x1 | x2
`,
      },
      {
        file: 'b.canon',
        source: `canon 0.8
area b
  imports only c
use a::X
`,
      },
    ]);
    expect(unauth.codes).toEqual(['E504']);

    const cycle = checkMulti([
      {
        file: 'a.canon',
        source: `canon 0.8
area a
  imports only b
`,
      },
      {
        file: 'b.canon',
        source: `canon 0.8
area b
  imports only a
`,
      },
    ]);
    expect(cycle.codes).toEqual(['E504']);
  });

  test('E220: rejects importing entity, action, or StateReader rule across areas', () => {
    const res = checkMulti([
      {
        file: 'core.canon',
        source: `canon 0.8
area core
entity Row bound 2 {
  var count: Int
}
state { total: Int = 0 }
rule read_total() -> Int because "Reads total state." = state.total
action bump() because "Bumps total." { state.total := state.total + 1 }
`,
      },
      {
        file: 'app.canon',
        source: `canon 0.8
area app
use core::{Row, read_total, bump}
`,
      },
    ]);
    const e220Count = res.codes.filter((c) => c === 'E220').length;
    expect(e220Count).toBe(3);
  });

  test('E216: rejects cross-area entity mutation and E225 rejects cross-area assume', () => {
    const res = checkMulti([
      {
        file: 'core.canon',
        source: `canon 0.8
area core
atom Key bound 2 {
  val: Int
}
entity Row bound 2 {
  var val: Int
}
`,
      },
      {
        file: 'app.canon',
        source: `canon 0.8
area app
use core::Key
assume positive_keys because "Foreign atom constraint should fail." {
  all(k in instances(Key): k.val > 0)
}
action bad_mutate(r: core::Row) because "Cannot mutate or destroy foreign entity." {
  r.val := 2
  destroy r
}
`,
      },
    ]);
    expect(res.codes).toEqual(['E220', 'E225', 'E225', 'E225', 'E216', 'E216']);
  });
});

describe('Phase 2 diagnostic catalogue (DESIGN.md §1.4)', () => {
  test('E201: unresolved name', () => {
    expectCode(
      `canon 0.8
area sample
rule f() -> Int because "Unresolved." = missing_var
`,
      'E201',
    );
  });

  test('E202: duplicate declaration', () => {
    expectCode(
      `canon 0.8
area sample
enum A = x | y
enum A = z | w
`,
      'E202',
    );
  });

  test('E203: shadowed builtin', () => {
    expectCode(
      `canon 0.8
area sample
rule len(x: Int) -> Int because "Shadows builtin len." = x
`,
      'E203',
    );
  });

  test('E204: ambiguous variant without qualification or contextual expectation', () => {
    expectCode(
      `canon 0.8
area sample
enum A = shared | only_a
enum B = shared | only_b
rule f() -> Bool because "Ambiguous bare variant." = shared == shared
`,
      ['E204', 'E204'],
    );
  });

  test('E205: type mismatch, invalid bounds, non-Bool where, and invalid TypeRef atom literal', () => {
    expectCode(
      `canon 0.8
area sample
rule f(x: Bool) -> Int because "Returns Bool for Int." = x
`,
      'E205',
    );
    expectCode(
      `canon 0.8
area sample
atom A bound 2 { v: Int }
rule f() -> A because "Atom cannot use record literal syntax." = A { v: 1 }
`,
      'E205',
    );
  });

  test('E206 & E207 & E222: partition incomplete, partition overlap, unknown subset member', () => {
    expectCode(
      `canon 0.8
area sample
enum S = a | b | c
  partition P {
    P1 = a,
    P2 = b,
  }
`,
      'E206',
    );
    expectCode(
      `canon 0.8
area sample
enum S = a | b
  partition P {
    P1 = a | b,
    P2 = b,
  }
`,
      'E207',
    );
    expectCode(
      `canon 0.8
area sample
enum S = a | b
  subset Sub = a | ghost
`,
      'E222',
    );
  });

  test('E208: type annotation required for empty bottom containers', () => {
    expectCode(
      `canon 0.8
area sample
rule f() -> Set<Int> because "Untyped empty set binding." = let s = {}; s
`,
      'E208',
    );
  });

  test('E209: recursive non-entity type rejected while entity recursion allowed', () => {
    expectCode(
      `canon 0.8
area sample
record A { b: B }
record B { a: A }
`,
      'E209',
    );
    const okEntity = checkSrc(`canon 0.8
area sample
entity Node bound 2 {
  var parent: Node?
}
`);
    expect(okEntity.diagnostics).toEqual([]);
  });

  test('E210: recursive rule/grid call cycle', () => {
    expectCode(
      `canon 0.8
area sample
rule a(n: Int) -> Int because "Calls b." = b(n)
rule b(n: Int) -> Int because "Calls a." = a(n)
`,
      'E210',
    );
  });

  test('E211, E215, E216: static field mutation and duplicate field assign', () => {
    expectCode(
      `canon 0.8
area sample
entity E bound 2 {
  static id: Int
  var count: Int
}
action mutate_static(e: E) because "Mutates static field." {
  e.id := 1
}
`,
      'E211',
    );
    expectCode(
      `canon 0.8
area sample
entity E bound 2 {
  var count: Int
}
action double_write(e: E) because "Writes same field twice." {
  e.count := 1
  e.count := 2
}
`,
      'E215',
    );
  });

  test('E212 & E507: impure grid, impure [pure] law, and binds fn on StateReader rule', () => {
    expectCode(
      `canon 0.8
area sample
state { flag: Bool = false }
enum K = a | b
rule reader() -> Bool because "Reads mutable state." = state.flag
grid g(k: K) -> Bool because "Calls StateReader." {
  | k | => out |
  | a | => reader() |
  | b | => true |
}
`,
      ['E212', 'E212'],
    );
    expectCode(
      `canon 0.8
area sample
  binds fn reader = "mod"::reader
state { flag: Bool = false }
rule reader() -> Bool because "Reads state." = state.flag
`,
      'E507',
    );
  });

  test('E213: temporal operators outside [reachable] laws', () => {
    expectCode(
      `canon 0.8
area sample
state { x: Int = 0 }
law bad_temporal [any] because "Once outside reachable." {
  once(state.x == 0)
}
`,
      'E213',
    );
  });

  test('E214: action called inside expression', () => {
    expectCode(
      `canon 0.8
area sample
state { x: Int = 0 }
action inc() -> Int because "Inc x." {
  state.x := state.x + 1
  return next(state.x)
}
rule bad() -> Int because "Calls action in expr." = inc()
`,
      'E214',
    );
  });

  test('E217: rationale policy violation on empty or stub because', () => {
    expectCode(
      `canon 0.8
area sample
rule f() -> Bool because "no" = true
`,
      'E217',
    );
  });

  test('E218: unqualified state access in hyperproperty [any] law', () => {
    expectCode(
      `canon 0.8
area sample
state { x: Int = 0 }
law hyper [any] because "Unqualified state read." {
  for any s1, s2: state:
    state.x == 0
}
`,
      'E218',
    );
  });

  test('E219: external binds fn called inside TS oracle rule/action', () => {
    expectCode(
      `canon 0.8
area sample
  binds fn ext_fn(s: String) -> String = "mod"::extFn
rule f(s: String) -> String because "Cannot call external binds fn in oracle rule." = ext_fn(s)
`,
      'E219',
    );
  });

  test('E221: missing or duplicate field init', () => {
    expectCode(
      `canon 0.8
area sample
record R { a: Int, b: Int }
rule f() -> R because "Missing field b." = R { a: 1 }
`,
      'E221',
    );
  });

  test('E223: atom referencing entity field', () => {
    expectCode(
      `canon 0.8
area sample
entity E bound 2 { var x: Int }
atom A bound 2 { e: E }
`,
      'E223',
    );
  });

  test('E224: inconsistent pattern binders in disjunction pattern', () => {
    expectCode(
      `canon 0.8
area sample
type U = left(Int) | right(Bool)
rule f(u: U) -> Int because "Mismatched binders." = match u {
  | left(let a), right(let b) => 1
}
`,
      'E224',
    );
  });

  test('E301: non-finite grid parameter rejected', () => {
    expectCode(
      `canon 0.8
area sample
grid g(n: Int) -> Bool because "Int is non-finite." {
  | n | => out |
  | _ | => true |
}
`,
      'E301',
    );
  });

  test('E305: unresolved question hole fails by default and passes in draft mode', () => {
    const src = `canon 0.8
area sample
enum K = a | b
grid g(k: K) -> Bool because "Has open hole." {
  | k | => out |
  | a | => true |
  | b | => ?("TBD") |
}
`;
    const normal = checkSrc(src);
    expect(normal.codes).toEqual(['E305']);
    const draft = checkSrc(src, 'sample.canon', { draft: true });
    expect(draft.codes).toEqual([]);
  });

  test('W309: filter refinement warns only for non-linear where predicates', () => {
    const warn = checkSrc(`canon 0.8
area sample
type Odd = Int where self mod 2 == 1
`);
    expect(warn.codes).toEqual(['W309']);
    expect(warn.diagnostics.find((d) => d.code === 'W309')?.severity).toBe('warning');

    const clean = checkSrc(`canon 0.8
area sample
type Pos = Int where self >= 1 and self <= 100
`);
    expect(clean.codes).toEqual([]);
  });

  test('E408 & E410: assume referencing mutable state and atom bound exceeded in example', () => {
    expectCode(
      `canon 0.8
area sample
state { n: Int = 0 }
assume bad_assume because "Reads mutable state." { state.n >= 0 }
`,
      'E408',
    );
    expectCode(
      `canon 0.8
area sample
atom A bound 1
example "too many atoms" because "Exceeds atom bound 1." {
  given a1: A
  given a2: A
  expect true
}
`,
      'E410',
    );
  });

  test('E508: owns enum requires matching binds schema', () => {
    expectCode(
      `canon 0.8
area sample
  owns enum Kind
enum Kind = a | b
`,
      'E508',
    );
  });

  test('Flow narrowing: 2-arm partition complement in if and sequential action requires/refuse', () => {
    const ok = checkSrc(`canon 0.8
area sample
enum Phase = open | closed | archived
  partition Life {
    Live = open,
    Done = closed | archived,
  }
entity Item bound 2 {
  var phase: Phase
}
rule need_done(d: Done) -> Bool because "Accepts only Done." = true
rule route(p: Phase) -> Bool because "Complement narrows else branch to Done." =
  if p in Live then true else need_done(p)
action seed(ph: Phase) -> Item because "Seeds an Item instance for flow test." {
  let it = create Item { phase: ph }
  return it
}
action finish(it: Item) because "Requires Done narrows it.phase." {
  requires it.phase in Done
  let ok_flag: Bool = need_done(it.phase)
}
`);
    expect(ok.diagnostics).toEqual([]);
  });
});

describe('Phase 2 resolveProgram & CLI JSON integration', () => {
  test('resolveProgram exposes resolved types and purity', () => {
    const src = readFileSync(resolve('examples/payments.canon'), 'utf8');
    const p = parse(src, 'examples/payments.canon');
    expect(p.ast).not.toBeNull();
    const res = resolveProgram([{ file: 'examples/payments.canon', ast: p.ast! }]);
    expect(res.diagnostics).toEqual([]);
    const area = res.program.areas.get('payments');
    expect(area).toBeDefined();
    const effectiveStatus = area!.callables.get('effective_status');
    expect(effectiveStatus?.kind).toBe('rule');
    if (effectiveStatus?.kind === 'rule') {
      expect(effectiveStatus.purity).toBe('state_reader');
    }
  });

  test('CLI canon check --json reports clean examples and semantic errors accurately', () => {
    const okProc = Bun.spawnSync({
      cmd: [process.execPath, 'src/cli/bin.ts', 'check', '--json', 'examples/payments.canon'],
      cwd: process.cwd(),
    });
    expect(okProc.exitCode).toBe(0);
    expect(JSON.parse(okProc.stdout.toString())).toEqual([]);

    const routingProc = Bun.spawnSync({
      cmd: [process.execPath, 'src/cli/bin.ts', 'check', '--json', 'examples/routing.canon'],
      cwd: process.cwd(),
    });
    expect(routingProc.exitCode).toBe(1);
    const routingDiags = JSON.parse(routingProc.stdout.toString()) as { code: string }[];
    expect(routingDiags.some((d) => d.code === 'E501')).toBe(true);
  }, 30_000);
});

describe('Phase 2 reviewer regression checks', () => {
  test('finiteCardinality handles diamond DAG records cleanly and enforces §4.1 caps', () => {
    const okDiamond = checkSrc(`canon 0.8
area sample
record Inner { b: Bool }
record Outer { x: Inner, y: Inner }
grid g(o: Outer) -> Bool because "Diamond record DAG has cardinality 4." {
  | o | => out |
  | _ | => true |
}
`);
    expect(okDiamond.diagnostics).toEqual([]);

    const recOuter: SemType = {
      kind: 'record',
      area: 'sample',
      name: 'Outer',
      fields: new Map([
        [
          'x',
          {
            kind: 'record',
            area: 'sample',
            name: 'Inner',
            fields: new Map([['b', { kind: 'bool' }]]),
          },
        ],
        [
          'y',
          {
            kind: 'record',
            area: 'sample',
            name: 'Inner',
            fields: new Map([['b', { kind: 'bool' }]]),
          },
        ],
      ]),
    };
    expect(finiteCardinality(recOuter)).toBe(4);

    // Set<Enum13> exceeds |U| <= 12 cap -> E301
    expectCode(
      `canon 0.8
area sample
enum Thirteen = s1 | s2 | s3 | s4 | s5 | s6 | s7 | s8 | s9 | s10 | s11 | s12 | s13
grid g(s: Set<Thirteen>) -> Bool because "Exceeds Set elem cap 12." {
  | s | => out |
  | _ | => true |
}
`,
      'E301',
    );

    // 8^5 = 32,768 > 16,384 -> E301
    expectCode(
      `canon 0.8
area sample
enum Eight = e1 | e2 | e3 | e4 | e5 | e6 | e7 | e8
record Huge { a: Eight, b: Eight, c: Eight, d: Eight, e: Eight }
grid g(h: Huge) -> Bool because "Exceeds grid 16,384 cardinality cap." {
  | h | => out |
  | _ | => true |
}
`,
      'E301',
    );
  });

  test('String default utf8 alphabet subtyping and refined_alias metadata preservation', () => {
    const strDefault: SemType = { kind: 'refined', base: 'string', min: 0, max: 10 };
    const strUtf8: SemType = { kind: 'refined', base: 'string', min: 0, max: 20, alphabet: 'utf8' };
    expect(isSubtype(strDefault, strUtf8)).toBe(true);
    expect(isSubtype(strUtf8, strDefault)).toBe(false);

    // Arbitrary where predicates use the single real synthExpr/checkExpr (e.g., contains, if, let, rules)
    const whereValid = checkSrc(`canon 0.8
area sample
type TagA = String where contains(self, "a")
type NotFive = Int where self != 5
type Nat = Int where self >= 0
rule id_nat(n: Nat) -> Int because "Nat subtypes Int." = n
rule ok_lit() -> Nat because "Literal satisfies Int base." = 5
`);
    expect(whereValid.codes.filter((c) => c !== 'W309')).toEqual([]);
    expect(whereValid.codes.filter((c) => c === 'W309').length).toBe(2);

    // Passing unrefined Int where Nat is expected must fail E205
    expectCode(
      `canon 0.8
area sample
type Nat = Int where self >= 0
rule fail_int(x: Int) -> Nat because "Raw Int is not statically Nat." = x
`,
      'E205',
    );

    // Refined alias SemType preserves area/name/where metadata for Phase 4
    const p = parse('canon 0.8\narea sample\ntype Nat = Int where self >= 0\n', 'sample.canon');
    const resolved = resolveProgram([{ file: 'sample.canon', ast: p.ast! }]);
    const natType = resolved.program.areas.get('sample')!.types.get('Nat')!.semType;
    expect(natType.kind).toBe('refined_alias');
  });

  test('Purity classifies unwrap_or(E?, E).var_field as StateReader and allows binds fn on grid', () => {
    expectCode(
      `canon 0.8
area sample
  binds fn sneaky = "mod"::sneaky
entity E bound 2 {
  var flag: Bool
}
rule sneaky(opt: E?, fallback: E) -> Bool because "Reads var field via unwrap_or." =
  unwrap_or(opt, fallback).flag
`,
      'E507',
    );

    const gridBindOk = checkSrc(`canon 0.8
area sample
  binds fn table = "mod"::table
enum K = a | b
grid table(k: K) -> Bool because "Pure grids can bind via binds fn." {
  | k | => out |
  | a | => true |
  | b | => false |
}
`);
    expect(gridBindOk.diagnostics).toEqual([]);
  });

  test('Allow [any] step hyperproperties with at(s, next(...)) and catch unqualified next', () => {
    const okAnyStep = checkSrc(`canon 0.8
area sample
state { n: Int = 0 }
action bump() because "Increments n." {
  state.n := state.n + 1
}
law any_step [any] because "Step hyperproperty compares post-states via at(s, next(...))." {
  for any s1, s2: state, step bump():
    @post_eq: (at(s1, state.n) == at(s2, state.n)) implies (at(s1, next(state.n)) == at(s2, next(state.n)))
}
`);
    expect(okAnyStep.diagnostics).toEqual([]);

    expectCode(
      `canon 0.8
area sample
state { n: Int = 0 }
action bump() because "Increments n." {
  state.n := state.n + 1
}
law bad_any_step [any] because "Missing at(s, ...) around next." {
  for any s1: state, step bump():
    next(state.n) > 0
}
`,
      ['E218', 'E218'],
    );
  });

  test('imports only enforces E504 on qualified constructors and subset refs, and .. fails in expr', () => {
    const res = checkMulti([
      {
        file: 'secret.canon',
        source: `canon 0.8
area secret
enum S = a | b
  subset Sub = a
`,
      },
      {
        file: 'app.canon',
        source: `canon 0.8
area app
  imports only other
rule r1() -> Bool because "Unauthorized qualified constructor." = secret::S::a == secret::S::a
rule r2(x: secret::S) -> Bool because "Unauthorized subset ref." = x in secret::Sub
`,
      },
    ]);
    expect(res.codes.filter((c) => c === 'E504').length).toBeGreaterThanOrEqual(2);

    expectCode(
      `canon 0.8
area sample
rule bad() -> Bool because "Standalone range is invalid." = 1..5
`,
      'E205',
    );
  });

  test('Cross-area E220 catches records containing entity and adapter imports', () => {
    const res = checkMulti([
      {
        file: 'core.canon',
        source: `canon 0.8
area core
  binds adapter mem = "./mem.ts"::memAdapter
entity Row bound 2 {
  var val: Int
}
record Wrapper {
  row: Row
}
`,
      },
      {
        file: 'app.canon',
        source: `canon 0.8
area app
use core::{Wrapper, mem}
`,
      },
    ]);
    expect(res.codes.filter((c) => c === 'E220').length).toBe(2);
  });

  test('Action typed create validates annotation (E205) and duplicate @label emits E202', () => {
    expectCode(
      `canon 0.8
area sample
entity E1 bound 2 { var x: Int }
entity E2 bound 2 { var y: Int }
action bad() because "Type annotation mismatches create." {
  let e: E2 = create E1 { x: 1 }
}
`,
      'E205',
    );

    expectCode(
      `canon 0.8
area sample
law dup_lbl [pure] because "Duplicate @label in one law." {
  (@same: true) and (@same: true)
}
`,
      'E202',
    );
  });

  test('E217 validates non-empty and unique Because decision IDs', () => {
    const clean = checkSrc(`canon 0.8
area sample
rule ok_dec(x: Int) -> Int because "Valid provenance." ["d_01J9X", "ADR-12"] = x
`);
    expect(clean.codes).toEqual([]);

    const emptyId = checkSrc(`canon 0.8
area sample
rule bad_empty(x: Int) -> Int because "Empty id." ["   "] = x
`);
    expect(emptyId.codes).toEqual(['E217']);

    const dupId = checkSrc(`canon 0.8
area sample
rule bad_dup(x: Int) -> Int because "Dup id." ["ADR-1", "ADR-1"] = x
`);
    expect(dupId.codes).toEqual(['E217']);
  });

  test('Audit #16–#20: forward/self-ref skeletons, area::rule recursion/purity, core::Row E220, narrowing & with', () => {
    // #16a: Forward record & self-referential entity
    const fwdSelf = checkSrc(`canon 0.8
area sample
record Outer {
  inner: Inner
}
record Inner {
  n: Int
}
entity Node bound 3 {
  var parent: Node?
}
rule get_n(o: Outer) -> Int because "Accesses forward record field." = o.inner.n
action mk() -> Node because "Creates root node." {
  let r = create Node { parent: none }
  return r
}
action touch(n: Node) -> Node? because "Uses self-referential entity field." {
  return n.parent
}
`);
    expect(fwdSelf.codes).toEqual([]);

    // #16b & #18: Reversed file order (app before core) still catches core::Wrapper E220 & resolves forward fields
    const crossOrder = checkMulti([
      {
        file: 'app.canon',
        source: `canon 0.8
area app
rule use_row(w: core::Wrapper) -> Int because "Should reject entity inside cross-area core::Wrapper." = 1
`,
      },
      {
        file: 'core.canon',
        source: `canon 0.8
area core
entity Row bound 2 { var val: Int }
record Wrapper { row: Row }
`,
      },
    ]);
    expect(crossOrder.codes).toEqual(['E220']);

    // #17: Qualified same-area rule calls trigger E210 recursion and E212 grid purity
    const qualRec = checkSrc(`canon 0.8
area sample
state { n: Int = 0 }
rule sr() -> Int because "Reads state." = state.n
rule self_rec(x: Int) -> Int because "Self qualified recursion." = sample::self_rec(x)
grid bad_grid(b: Bool) -> Int because "Calls qualified StateReader rule." {
  | b    | => out          |
  | true | => sample::sr() |
  | false | => 0           |
}
`);
    expect(qualRec.codes).toEqual(['E210', 'E212', 'E212']);

    // #19a: == narrowing ignores local shadowing enum member
    const shadowEq = checkSrc(`canon 0.8
area sample
enum Color = red | blue
  subset OnlyRed = red
rule need_red(c: OnlyRed) -> Int because "Requires OnlyRed." = 1
rule test_shadow(c: Color, red: Color) -> Int because "Must not narrow when red is a local."
  = if c == red then need_red(c) else 0
`);
    expect(shadowEq.parseDiags).toEqual([]);
    expect(shadowEq.codes).toEqual(['E205']);

    // #19b: Match binder cannot silently shadow outer local without E202
    const shadowMatch = checkSrc(`canon 0.8
area sample
rule bad_shadow(x: Int) -> Int because "Binder x shadows param x." = match some(1) {
  | some(let x) => x
  | none => 0
}
`);
    expect(shadowMatch.parseDiags).toEqual([]);
    expect(shadowMatch.codes).toEqual(['E202']);

    // #19c: next(...) drops pre-state mutable field narrowings
    const nextStale = checkSrc(`canon 0.8
area sample
enum Tag = a | b
  subset OnlyA = a
entity Item bound 2 { var tag: Tag }
rule need_a(t: OnlyA) -> Bool because "Requires OnlyA." = true
action poke(i: Item) because "Mutates tag." {
  i.tag := b
}
law stale_next [reachable] because "i.tag after step is not guaranteed OnlyA." {
  for any step, i: Item:
    i.tag == a implies next(need_a(i.tag))
}
`);
    expect(nextStale.parseDiags).toEqual([]);
    expect(nextStale.codes).toEqual(['E205']);

    // #20: `with` drops refined alias wrapper
    const withRefined = checkSrc(`canon 0.8
area sample
record RawPt { x: Int, y: Int }
type PosPt = RawPt where self.x > 0
rule take_pos(p: PosPt) -> Int because "Requires PosPt." = p.x
rule unsafe_with(p: PosPt) -> Int because "with may violate PosPt." = take_pos(p with { x: 0 - 5 })
`);
    expect(withRefined.codes).toEqual(['W309', 'E205']);
  });

  test('HIGH #9: cross-area E220 completeness in actions, examples, sweeps, use, and qualified calls', () => {
    const actExSweep = checkMulti([
      {
        file: 'core.canon',
        source: `canon 0.8
area core
entity Box bound 2 { var n: Int }
record Wrap { b: Box }
rule read_wrap(w: Wrap) -> Int because "Takes entity wrapper." = w.b.n
rule mk_wrap(s: String) -> Int because "Pure string rule." = 1
grid g_wrap(w: Wrap) -> Int because "Grid taking entity wrapper." {
  | w | => out |
  | _ | => 1   |
}
`,
      },
      {
        file: 'app.canon',
        source: `canon 0.8
area app
use core::{read_wrap, g_wrap, mk_wrap}
entity Local bound 2 { var x: Int }
action bad_act() because "References core::Wrap inside action body." {
  requires size(instances(core::Box)) >= 0
  let l = create Local { x: size(instances(core::Box)) }
  refuse when size(instances(core::Box)) > 9 => "no"
  if size(instances(core::Box)) > 10 then {
    l.x := 1
  }
  for each item in core::Box {
    l.x := 2
  }
}
example "bad example" because "References core::Wrap in example." {
  given w: core::Wrap
  let x = size(instances(core::Box))
  expect x >= 0
}
sweep bad_sweep on core::read_wrap because "Sweep target references entity." {
  seeds ["a"]
  axes [core::Wrap]
  skips {
    skip [core::Box] because "Skip axis references entity."
  }
  must stay "ok"
  expect(s, v, o) => o >= 0
}
rule call_qual() -> Int because "Qualified entity-bearing call and valid pure call." =
  core::read_wrap(core::Wrap { b: create_missing }) + core::mk_wrap("ok")
`,
      },
    ]);
    const e220s = actExSweep.codes.filter((c) => c === 'E220');
    // Expect E220 from: use read_wrap, use g_wrap, action (requires, let, refuse, if, for_each), example (given, let), sweep (target, axis, skip), qualified call
    expect(e220s.length).toBeGreaterThanOrEqual(10);

    const validPureCall = checkMulti([
      {
        file: 'core.canon',
        source: `canon 0.8
area core
enum Tier = low | high
rule is_high(t: Tier) -> Bool because "Pure tier check." = t == high
`,
      },
      {
        file: 'app.canon',
        source: `canon 0.8
area app
rule check_it() -> Bool because "Qualified pure call is allowed." = core::is_high(core::Tier::high)
`,
      },
    ]);
    expect(validPureCall.diagnostics).toEqual([]);
  });

  test('HIGH #10: imported 2-arm partition complement resolves from ownerArea without local collision', () => {
    const res = checkMulti([
      {
        file: 'core.canon',
        source: `canon 0.8
area core
enum Phase = open | closed | archived
  partition Life {
    Live = open,
    Done = closed | archived,
  }
`,
      },
      {
        file: 'app.canon',
        source: `canon 0.8
area app
use core::Phase
enum Other = x | y
  subset Done = x
rule need_core_done(d: core::Done) -> Bool because "Expects core::Done." = true
rule route(p: Phase) -> Bool because "Else narrows to core::Done, not local app::Done." =
  if p in Live then true else need_core_done(p)
rule route_qual(p: core::Phase) -> Bool because "Qualified partition arm also narrows via ownerArea." =
  if p in core::Live then true else need_core_done(p)
`,
      },
    ]);
    expect(res.diagnostics).toEqual([]);
  });

  test('Semantics MEDIUMs: once/historically clear state narrowing, E212 in state/where, AnyResult == Result, imports only & qualified cycles, grid narrowing', () => {
    // 1. once/historically clear state.* and entity.* narrowings
    const staleTemporal = checkSrc(`canon 0.8
area sample
enum Tag = a | b
  subset OnlyA = a
state { tag: Tag = a }
entity Item bound 2 { var tag: Tag }
rule need_a(t: OnlyA) -> Bool because "Requires OnlyA." = true
action poke(i: Item) because "Mutates state." {
  state.tag := b
  i.tag := b
}
law stale_once [reachable] because "once() must not reuse current state.tag == a narrowing." {
  for any step:
    state.tag == a implies once(need_a(state.tag))
}
law stale_hist [reachable] because "historically() must not reuse current i.tag == a narrowing." {
  for any step:
    (all(i in instances(Item): i.tag == a)) implies historically(all(j in instances(Item): need_a(j.tag)))
}
`);
    expect(staleTemporal.parseDiags).toEqual([]);
    expect(staleTemporal.codes).toEqual(['E205', 'E205']);

    // 2. state initializer and where refinement forbid mutable state reads (E212)
    const stateInitRead = expectCode(
      `canon 0.8
area sample
state {
  a: Int = 0
  b: Int = state.a
}
`,
      'E212',
    );
    expect(stateInitRead.codes).toEqual(['E212']);

    const whereRead = expectCode(
      `canon 0.8
area sample
state { limit: Int = 10 }
type Bounded = Int where self <= state.limit
`,
      ['E212', 'W309'],
    );
    expect(whereRead.codes).toEqual(['E212', 'W309']);

    // 3. AnyResult == Result<T, E>
    const anyResultLaw = checkSrc(`canon 0.8
area sample
enum Err = fail
state { n: Int = 0 }
action inc() -> Int ! Err because "Fallible action." {
  refuse when state.n < 0 => fail
  state.n := state.n + 1
  return next(state.n)
}
law res_eq [reachable] because "AnyResult compares cleanly with ok(1) and err(fail)." {
  for any step -> r:
    (r == ok(1) or err(fail) == r or r != ok(2)) implies true
}
`);
    expect(anyResultLaw.diagnostics).toEqual([]);

    // 4. imports only self (E504) & duplicate (E202), binds_fn in use/qualified call (E220), qualified cycle (E504)
    const importsOnlyBad = checkMulti([
      {
        file: 'core.canon',
        source: `canon 0.8
area core
  binds fn ext_fn(x: Int) -> Int = "mod"::extFn
rule id_int(x: Int) -> Int because "Id." = x
`,
      },
      {
        file: 'app.canon',
        source: `canon 0.8
area app
  imports only app, core, core
use core::ext_fn
rule bad_qual(x: Int) -> Int because "Calls foreign binds_fn." = core::ext_fn(x)
`,
      },
    ]);
    expect(importsOnlyBad.codes).toEqual(['E504', 'E202', 'E220', 'E220', 'E219']);

    const qualCycle = checkMulti([
      {
        file: 'a.canon',
        source: `canon 0.8
area a
rule fa(x: Int) -> Int because "Calls b::fb." = b::fb(x)
`,
      },
      {
        file: 'b.canon',
        source: `canon 0.8
area b
rule fb(x: Int) -> Int because "Calls a::fa." = a::fa(x)
`,
      },
    ]);
    expect(qualCycle.codes).toEqual(['E504']);

    // 5. Grid skip when & row pattern narrowing into nested match
    const gridNarrow = checkSrc(`canon 0.8
area sample
enum Mode = a | b | c | d
  subset AB = a | b
grid g(m: Mode) -> Int because "Grid narrowing makes nested matches exhaustive." {
  skip when m == d because "d is excluded."
  | m     | => out |
  | in AB | => match m { | a => 1 | b => 2 } |
  | c     | => match m { | c => 3 } |
}
grid g_any_of(m: Mode) -> Int because "any_of and skip when narrow nested match." {
  skip when m == d because "d is excluded."
  | m    | => out |
  | a, b | => match m { | a => 1 | b => 2 } |
  | c    | => match m { | c => 3 } |
}
grid g_skip_only(m: Mode) -> Int because "skip when narrows wildcard row nested match." {
  skip when m == d because "d is excluded."
  | m | => out |
  | _ | => match m { | a => 1 | b => 2 | c => 3 } |
}
`);
    expect(gridNarrow.diagnostics).toEqual([]);
  });

  test('negative integer literals typecheck against refined Int aliases and bounds', () => {
    const repro = checkSrc(`canon 0.8
area refinement

type Sample = Int where self >= -4 and self <= 4

action observe(value: Sample) -> Int
  because "Returns the supplied sample."
{
  return value
}

example "negative literal within bounds"
  because "Negative one is within the Sample bounds."
{
  step actual = observe(-1)
  expect actual == -1
}
`);
    expect(repro.diagnostics).toEqual([]);

    // Out-of-bounds negative literal fails runtime refinement validation in example step
    const outOfBounds = checkSrc(`canon 0.8
area refinement

type Sample = Int where self >= -4 and self <= 4

action observe(value: Sample) -> Int
  because "Returns the supplied sample."
{
  return value
}

example "negative literal outside bounds"
  because "Negative five violates the Sample lower bound."
{
  step actual = observe(-5)
  expect actual == -5
}
`);
    expect(outOfBounds.codes).toEqual(['E402']);

    // Additional contexts: rule return, parenthesized forms, let, state, record field, list
    const contexts = checkSrc(`canon 0.8
area refinement

type Sample = Int where self >= -4 and self <= 4
record Box { item: Sample }
record Pair { item: Sample, ok: Bool }

state {
  current: Sample = -1
}

rule neg_ret() -> Sample because "Negative literal returns Sample." = -1
rule paren_ret() -> Sample because "Parenthesized negative literal returns Sample." = (-1)
rule inner_paren_ret() -> Sample because "Negated parenthesized literal returns Sample." = -(1)
rule neg_let() -> Sample because "Let-bound negative literal." =
  let x: Sample = -1; x
rule neg_box() -> Box because "Named record field negative literal." = Box { item: -1 }
rule neg_anon() -> Pair because "Anonymous record field negative literal." = { item: -1, ok: true }
rule neg_list() -> List<Sample> because "List of signed Sample literals." = [-1, 0, 1]
`);
    expect(contexts.diagnostics).toEqual([]);

    // Non-literal negated Int expression must still be rejected with E205
    expectCode(
      `canon 0.8
area refinement
type Sample = Int where self >= -4 and self <= 4
rule fail_neg(x: Int) -> Sample because "Negated raw Int variable is not statically Sample." = -x
`,
      'E205',
    );

    // Int(min: -4, max: 4) with parenthesized negative literal -(1) passes and -(5) fails E205
    const bounded = checkSrc(`canon 0.8
area refinement
type Bounded = Int(min: -4, max: 4)
rule ok_bounded() -> Bounded because "Within explicit Int bounds." = -(1)
`);
    expect(bounded.diagnostics).toEqual([]);

    expectCode(
      `canon 0.8
area refinement
type Bounded = Int(min: -4, max: 4)
rule bad_bounded() -> Bounded because "Outside explicit Int bounds." = -(5)
`,
      'E205',
    );
  });
});
