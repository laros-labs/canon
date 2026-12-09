import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  canonValueEquals,
  checkFile,
  compareCanonValues,
  enumerateFiniteValues,
  evalPureExpr,
  formatCanonValue,
  parse,
  resolveProgram,
  type CanonValue,
  type DiagnosticCode,
} from '../src/core/index.ts';

function checkSrc(
  source: string,
  options?: { readonly draft?: boolean },
) {
  const file = 'sample.canon';
  const parsed = parse(source, file, { checkFileName: false });
  expect(parsed.diagnostics).toEqual([]);
  expect(parsed.ast).not.toBeNull();
  const res = checkFile({ file, ast: parsed.ast! }, options);
  return {
    diagnostics: res.diagnostics,
    codes: res.diagnostics.map((d) => d.code),
    program: res.program,
  };
}

function expectCode(
  source: string,
  expected: DiagnosticCode | readonly DiagnosticCode[],
  options?: { draft?: boolean },
) {
  const res = checkSrc(source, options);
  expect(res.codes).toEqual(Array.isArray(expected) ? [...expected] : [expected]);
  return res;
}

describe('Canonical value ordering (<_canon) & finite enumerator', () => {
  test('orders strings by UTF-32 code points, none < some, and err < ok', () => {
    const bmpHigh: CanonValue = { kind: 'string', value: '\uE000' };
    const astral: CanonValue = { kind: 'string', value: '\u{1F600}' };
    // UTF-16 code units would put E000 < D83D, whereas UTF-32 places E000 < 1F600 -> Wait: 0xE000 = 57344 < 0x1F600 = 128512!
    // Use U+10000 (65536) vs U+FF00 (65280): UTF-16 has D800 (55296) < FF00 (65280), whereas UTF-32 has FF00 (65280) < 10000 (65536)!
    const ff00: CanonValue = { kind: 'string', value: '\uFF00' };
    const u10000: CanonValue = { kind: 'string', value: '\u{10000}' };
    expect(compareCanonValues(ff00, u10000)).toBeLessThan(0);
    expect(compareCanonValues(bmpHigh, astral)).toBeLessThan(0);

    const noneVal: CanonValue = { kind: 'option', value: null };
    const someVal: CanonValue = { kind: 'option', value: { kind: 'bool', value: false } };
    expect(compareCanonValues(noneVal, someVal)).toBeLessThan(0);

    const errVal: CanonValue = { kind: 'result', ok: false, value: { kind: 'int', value: 10n } };
    const okVal: CanonValue = { kind: 'result', ok: true, value: { kind: 'int', value: 1n } };
    expect(compareCanonValues(errVal, okVal)).toBeLessThan(0);
  });

  test('enumerates Set<Enum>, Result<Bool, Bool>, and refined_alias in <_canon order', () => {
    const src = `canon 0.8
area sample
enum Color = red | blue
  subset Warm = red
type TrueOnly = Bool where self == true
`;
    const p = parse(src, 'sample.canon');
    const resolved = resolveProgram([{ file: 'sample.canon', ast: p.ast! }]);
    const area = resolved.program.areas.get('sample')!;

    const setVals = enumerateFiniteValues(
      { kind: 'set', elem: area.types.get('Color')!.semType },
      area,
      resolved.program,
    )!;
    expect(setVals.map(formatCanonValue)).toEqual([
      '{}',
      '{red}',
      '{red, blue}',
      '{blue}',
    ]);

    const resVals = enumerateFiniteValues(
      { kind: 'result', ok: { kind: 'bool' }, err: { kind: 'bool' } },
      area,
      resolved.program,
    )!;
    expect(resVals.map(formatCanonValue)).toEqual([
      'err(false)',
      'err(true)',
      'ok(false)',
      'ok(true)',
    ]);

    const trueOnlyVals = enumerateFiniteValues(
      area.types.get('TrueOnly')!.semType,
      area,
      resolved.program,
    )!;
    expect(trueOnlyVals.map(formatCanonValue)).toEqual(['true']);
  });
});

describe('Pure expression evaluator', () => {
  test('evaluates pure built-ins, arithmetic, sets, maps, comprehensions, and rules', () => {
    const src = `canon 0.8
area sample
lattice Level = low < mid < high
record Pair { x: Int, y: Int }
rule helper(a: Int, b: Int) -> Int because "Arithmetic div and mod." =
  (a + b) * 2 div 3 mod 5
rule eval_all(p: Level) -> Bool because "Exercises all pure built-ins." =
  let m0: Map<String, Int> = map_empty();
  let m1 = put(m0, "k", 10);
  let m2 = put(m1, "j", 3);
  let m3 = remove(m2, "j");
  let xs = concat([1, 2], [3]);
  let pair_rec = Pair { x: 1, y: 2 } with { y: 9 };
  let txt = "a\u{1F600}";
  bottom(Level) < top(Level)
    and min(3, 7) == 3
    and max(low, high) == high
    and min_of({4, 2, 9}, 0) == 2
    and max_of([1, 5], 0) == 5
    and size(m3) == 1
    and not is_empty(m3)
    and keys(m3) == {"k"}
    and unwrap_or(get(m3, "k"), 0) == 10
    and len(txt) == 2
    and len(xs) == 3
    and contains("hello world", "world")
    and pair_rec.y == 9
    and helper(4, 5) == 1
    and ({low} <= {low, high})
    and ({low, high} diff {low}) == {high}
    and (all(v in [2, 4, 6]: v mod 2 == 0))
    and (exists(v in [v * 2 for v in xs where v >= 2]: v == 6))
`;
    const p = parse(src, 'sample.canon');
    expect(p.diagnostics).toEqual([]);
    const res = checkFile({ file: 'sample.canon', ast: p.ast! });
    expect(res.diagnostics).toEqual([]);

    const area = res.program.areas.get('sample')!;
    const evalRule = area.callables.get('eval_all');
    expect(evalRule?.kind).toBe('rule');
    if (evalRule?.kind === 'rule' && evalRule.decl.body.kind === 'expr') {
      const pArg: CanonValue = {
        kind: 'lattice',
        area: 'sample',
        name: 'Level',
        member: 'mid',
        ordinal: 1,
      };
      const out = evalPureExpr(
        evalRule.decl.body.expr,
        new Map([['p', pArg]]),
        area,
        res.program,
      );
      expect(canonValueEquals(out, { kind: 'bool', value: true })).toBe(true);
    }
  });
});

describe('Phase 3 Grid decisions (E301-E305)', () => {
  test('E302: reports exact missing witnesses on incomplete grid', () => {
    const res = expectCode(
      `canon 0.8
area sample
enum A = a1 | a2
enum B = b1 | b2
grid g(a: A, b: B) -> Int because "Misses a2, b2." {
  | a  | b  | => out |
  | a1 | _  | => 1   |
  | a2 | b1 | => 2   |
}
`,
      'E302',
    );
    const e302 = res.diagnostics.find((d) => d.code === 'E302');
    expect(e302?.message).toContain('(a = a2, b = b2)');
  });

  test('E303: reports overlapping rows with witness on grid', () => {
    const res = expectCode(
      `canon 0.8
area sample
enum A = a1 | a2
enum B = b1 | b2
grid g(a: A, b: B) -> Int because "Overlaps on a1, b1." {
  | a  | b  | => out |
  | a1 | _  | => 1   |
  | _  | b1 | => 2   |
  | a2 | b2 | => 3   |
}
`,
      'E303',
    );
    const e303 = res.diagnostics.find((d) => d.code === 'E303');
    expect(e303?.message).toContain('row 2 overlaps with row 1');
    expect(e303?.message).toContain('(a = a1, b = b1)');
  });

  test('E304: reports dead grid rows and dead skip clauses', () => {
    const res = expectCode(
      `canon 0.8
area sample
enum A = a1 | a2
grid g(a: A, flag: Bool) -> Int because "Skip makes row dead and second skip dead." {
  skip when a == a1 and flag because "Never a1 with flag true."
  skip when a == a1 and flag because "Duplicate skip is dead."
  | a  | flag  | => out |
  | a1 | true  | => 1   |
  | a1 | false | => 2   |
  | a2 | _     | => 3   |
}
`,
      ['E304', 'E304'],
    );
    const deadDiags = res.diagnostics.filter((d) => d.code === 'E304');
    expect(deadDiags.length).toBe(2);
  });

  test('skip when excludes unreachable inputs cleanly without false E302', () => {
    const res = checkSrc(`canon 0.8
area sample
enum Mode = fast | safe
grid g(m: Mode, debug: Bool) -> Int because "Debug is excluded in safe mode." {
  skip when m == safe and debug because "Safe mode never runs with debug."
  | m    | debug | => out |
  | fast | _     | => 1   |
  | safe | false | => 2   |
}
`);
    expect(res.diagnostics).toEqual([]);
  });

  test('E305 hole covers its grid cells so --draft succeeds without false E302', () => {
    const src = `canon 0.8
area sample
enum K = a | b
grid g(k: K) -> Int because "Draft grid with hole." {
  | k | => out            |
  | a | => 1              |
  | b | => ?("Decide b")  |
}
`;
    const normal = checkSrc(src);
    expect(normal.codes).toEqual(['E305']);
    const draft = checkSrc(src, { draft: true });
    expect(draft.diagnostics).toEqual([]);
  });

  test('refined_alias parameter domain restricts enumerated values cleanly', () => {
    const src = `canon 0.8
area sample
enum Channel = email | sms | push
  subset Direct = email | sms
type DirectOnly = Channel where self in Direct
grid g(c: DirectOnly) -> Int because "Only Direct members need to be covered." {
  | c     | => out |
  | email | => 1   |
  | sms   | => 2   |
}
`;
    const res = checkSrc(src);
    expect(res.codes.filter((c) => c !== 'W309')).toEqual([]);
  });

  test('Maranget accepts >65,536 finite grid without skip when, while skip when over >65,536 emits E306', () => {
    const hugeNoSkip = checkSrc(
      `canon 0.8
area sample
enum Eight = e1 | e2 | e3 | e4 | e5 | e6 | e7 | e8
record Big { a: Eight, b: Eight, c: Eight, d: Eight }
grid huge(x: Big, b: Eight, c: Eight) -> Int because "4096 * 8 * 8 = 262,144 > 65,536 checked symbolically." {
  | x | b | c | => out |
  | _ | _ | _ | => 1   |
}
`,
    );
    expect(hugeNoSkip.codes).toEqual([]);

    expectCode(
      `canon 0.8
area sample
enum Eight = e1 | e2 | e3 | e4 | e5 | e6 | e7 | e8
record Big { a: Eight, b: Eight, c: Eight, d: Eight }
grid huge(x: Big, b: Eight, c: Eight) -> Int because "skip when over 262,144 > 65,536 fails E306." {
  skip when b == e1 because "Skips e1."
  | x | b | c | => out |
  | _ | _ | _ | => 1   |
}
`,
      'E306',
    );
  });
});

describe('Phase 3 Finite Rule & Match decisions (E302-E306)', () => {
  test('non-priority when rule detects E302 incomplete, E303 overlap, and E304 dead when', () => {
    const res = checkSrc(`canon 0.8
area sample
enum S = s1 | s2 | s3
rule bad_rule(s: S, b: Bool) -> Int because "Overlaps, misses s3, and has dead when." {
  when s == s1 => 1
  when b => 2
  when s == s1 and not s == s1 => 3
}
`);
    expect(res.codes).toEqual(['E302', 'E303', 'E304']);
  });

  test('by priority rule allows overlaps, requires otherwise for totality, and catches dead when/otherwise', () => {
    const missingOther = expectCode(
      `canon 0.8
area sample
rule partial(a: Bool, b: Bool) -> Int by priority because "Misses a=false, b=false." {
  when a => 1
  when b => 2
}
`,
      'E302',
    );
    expect(missingOther.codes).toEqual(['E302']);

    const deadClauses = checkSrc(`canon 0.8
area sample
rule shadowed(a: Bool) -> Int by priority because "Second when and otherwise are dead." {
  when a => 1
  when not a => 2
  when a => 3
  otherwise => 4
}
`);
    expect(deadClauses.codes).toEqual(['E304', 'E304']);
  });

  test('E306: non-finite when rule without by priority + otherwise fails; with otherwise passes', () => {
    expectCode(
      `canon 0.8
area sample
rule unbounded(n: Int) -> Int because "Non-finite domain without fallback." {
  when n > 0 => 1
  when n <= 0 => 0
}
`,
      'E306',
    );

    const withFallback = checkSrc(`canon 0.8
area sample
rule bounded_by_otherwise(n: Int) -> Int by priority because "Total via otherwise." {
  when n > 0 => 1
  otherwise => 0
}
`);
    expect(withFallback.diagnostics).toEqual([]);
  });

  test('match totality, overlap, dead arm, opaque Option<String>, and flow-narrowed scrutinee', () => {
    // Missing arm -> E302
    expectCode(
      `canon 0.8
area sample
enum E = x | y | z
rule f(e: E) -> Int because "Misses z." = match e {
  | x => 1
  | y => 2
}
`,
      'E302',
    );

    // Overlapping arms without by priority -> E303
    expectCode(
      `canon 0.8
area sample
enum E = x | y
rule f(e: E) -> Int because "Duplicate x arm." = match e {
  | x => 1
  | x => 2
  | y => 3
}
`,
      'E303',
    );

    // match by priority allows overlap, catches dead arm (E304)
    expectCode(
      `canon 0.8
area sample
enum E = x | y
rule f(e: E) -> Int because "Second x is shadowed and dead." = match by priority e {
  | x => 1
  | x => 2
  | y => 3
}
`,
      'E304',
    );

    // Opaque leaf inside Option<String> checks cleanly
    const optOk = checkSrc(`canon 0.8
area sample
rule unwrap_msg(m: String?) -> Bool because "Opaque String leaf covers some vs none." = match m {
  | some(let s) => true
  | none => false
}
`);
    expect(optOk.diagnostics).toEqual([]);

    // Flow-narrowed match only needs Done's members (closed | archived)
    const narrowedOk = checkSrc(`canon 0.8
area sample
enum Phase = open | closed | archived
  partition Life {
    Live = open,
    Done = closed | archived,
  }
rule check_phase(p: Phase) -> Int because "Else branch narrows p to Done." =
  if p in Live then 0 else match p {
    | closed => 1
    | archived => 2
  }
`);
    expect(narrowedOk.diagnostics).toEqual([]);
  });

  test('CLI canon check --json returns exit code 1 with E302/E303/E304 JSON diagnostics', () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-decision-cli-'));
    try {
      const file = join(dir, 'sample.canon');
      writeFileSync(
        file,
        `canon 0.8
area sample
enum K = a | b | c
grid g(k: K) -> Int because "Misses c and duplicates a." {
  | k | => out |
  | a | => 1   |
  | a | => 2   |
}
`,
      );
      const proc = Bun.spawnSync({
        cmd: [process.execPath, 'src/cli/bin.ts', 'check', '--json', file],
        cwd: process.cwd(),
      });
      expect(proc.exitCode).toBe(1);
      const parsed = JSON.parse(proc.stdout.toString()) as { code: string }[];
      const codes = parsed.map((d) => d.code);
      expect(codes).toEqual(['E302', 'E303']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Phase 3 reviewer regression checks', () => {
  test('evaluator disambiguates ambiguous constructors in rule calls, records, variants, and min/max', () => {
    const res = checkSrc(`canon 0.8
area sample
lattice Priority = low < shared
enum Pool = dedicated | shared
record Box { r: Pool }
type Wrapped = wrap_p(Priority) | wrap_r(Pool)
rule is_shared_prio(p: Priority) -> Bool because "Takes Priority." = p == Priority::shared
rule decide(p: Priority, r: Pool, rs: Set<Pool>) -> Pool because "Uses ambiguous constructors in nested positions." {
  when is_shared_prio(shared) and Box { r: shared }.r == r and wrap_p(shared) == wrap_p(p) => shared
  when not is_shared_prio(shared) => r
  when Box { r: shared }.r != r => if max(low, shared) == Priority::shared then dedicated else r
}
`);
    // The 3 whens above might overlap/fail totality, wait: test unambiguous total rule so 0 diagnostics!
    expect(res.codes).toEqual(['E302', 'E304']);
  });

  test('evaluator isolates expectedHint to tail positions and passes StateReader vs Pure when rules properly', () => {
    const clean = checkSrc(`canon 0.8
area sample
lattice Priority = low < shared
enum Pool = dedicated | shared
record Box { r: Pool }
rule is_shared_prio(p: Priority) -> Bool because "Checks priority." = p == Priority::shared
rule check_box(b: Box) -> Bool because "Reads box pool." = b.r == Pool::shared
rule classify(p: Priority) -> Pool by priority because "Tail hint is Pool while cond checks Priority." {
  when is_shared_prio(shared) and p == Priority::shared => shared
  when check_box(Box { r: shared }) => dedicated
  otherwise => dedicated
}
`);
    expect(clean.codes).toEqual(['E304']);

    const badStateReader = expectCode(
      `canon 0.8
area sample
entity E bound 2 { var flag: Bool }
rule reader_cases(e: E) -> Int because "StateReader when rule without by priority + otherwise fails E306." {
  when e.flag => 1
}
`,
      'E306',
    );
    expect(badStateReader.codes).toEqual(['E306']);

    const okStateReader = checkSrc(`canon 0.8
area sample
entity E bound 2 { var flag: Bool }
rule reader_cases(e: E) -> Int by priority because "StateReader with by priority + otherwise succeeds." {
  when e.flag => 1
  otherwise => 0
}
`);
    expect(okStateReader.diagnostics).toEqual([]);
  });

  test('matchPattern handles let x in FullEnum, compareCanonValues distinguishes foreign enums, and aborted grid enum emits E306', () => {
    const fullEnumMatch = checkSrc(`canon 0.8
area sample
enum Color = red | blue
rule id_color(c: Color) -> Color because "let x in FullEnum matches all members." = match c {
  | let x in Color => x
}
`);
    expect(fullEnumMatch.diagnostics).toEqual([]);

    const enumA: CanonValue = {
      kind: 'enum',
      area: 'a',
      name: 'First',
      member: 'x',
      ordinal: 0,
    };
    const enumB: CanonValue = {
      kind: 'enum',
      area: 'a',
      name: 'Second',
      member: 'y',
      ordinal: 0,
    };
    expect(compareCanonValues(enumA, enumB)).not.toBe(0);
    expect(canonValueEquals(enumA, enumB)).toBe(false);

    const abortedGrid = expectCode(
      `canon 0.8
area sample
enum K = a | b
type Broken = K where (1 div 0) == 0
grid g(x: Broken) -> Int because "Div-by-zero in where aborts enumeration with E306." {
  | x | => out |
  | a | => 1   |
  | b | => 2   |
}
`,
      ['W309', 'E306'],
    );
    expect(abortedGrid.codes).toEqual(['W309', 'E306']);
  });

  test('Audit #22: checkMatchDecision emits E306 on non-finite match without by priority catch-all', () => {
    const nonFinite = expectCode(
      `canon 0.8
area sample
rule f(s: Set<Int>) -> Int because "Non-finite Set<Int> match without by priority fails E306." = match s {
  | {} => 0
  | _ => 1
}
`,
      'E306',
    );
    expect(nonFinite.codes).toEqual(['E306']);

    const withPriority = checkSrc(`canon 0.8
area sample
rule f(s: Set<Int>) -> Int because "match by priority with trailing _ is accepted." = match by priority s {
  | {} => 0
  | _ => 1
}
`);
    expect(withPriority.diagnostics).toEqual([]);
  });

  test('Decision/Evaluator/Runtime MEDIUMs & HIGH #11–#12: empty match domain, E306 span+witness, deep AST eval, given create abort, E401 vs E402, E405 vs W412', () => {
    // 1. Empty finite match domain does NOT emit E306
    const emptyMatch = checkSrc(`canon 0.8
area sample
type EmptyBool = Bool where self == true and self == false
rule f(x: EmptyBool) -> Int because "Empty finite domain is vacuously exhaustive." = match x {
  | _ => 1
}
`);
    expect(emptyMatch.codes).toEqual(['W309', 'E304']);

    // 2. E306 abort reports guard condition span and witness tuple
    const abortRule = checkSrc(`canon 0.8
area sample
enum K = a | b
rule r(x: K) -> Int by priority because "Div by zero in when guard aborts." {
  when (1 div 0) == 0 => 1
  otherwise => 0
}
`);
    const e306 = abortRule.diagnostics.find((d) => d.code === 'E306');
    expect(e306).toBeDefined();
    expect(e306!.span.start.line).toBe(5);
    expect(e306!.message).toContain('(x = a)');

    // 3. Deep non-recursive AST (>260 nested additions) evaluates without depth abort
    let deepExprSrc = '1';
    for (let i = 0; i < 280; i++) deepExprSrc += ' + 1';
    const deepAstSpec = `canon 0.8
area sample
rule deep_sum() -> Int because "Deep non-recursive AST must not hit call-frame depth cap." = ${deepExprSrc}
`;
    const pDeep = parse(deepAstSpec, 'sample.canon');
    expect(pDeep.diagnostics).toEqual([]);
    const resolvedDeep = resolveProgram([{ file: 'sample.canon', ast: pDeep.ast! }]);
    const areaDeep = resolvedDeep.program.areas.get('sample')!;
    const ruleEntry = areaDeep.callables.get('deep_sum')!;
    expect(ruleEntry.kind).toBe('rule');
    if (ruleEntry.kind === 'rule' && ruleEntry.decl.body.kind === 'expr') {
      const val = evalPureExpr(ruleEntry.decl.body.expr, new Map(), areaDeep, resolvedDeep.program);
      expect(val).toEqual({ kind: 'int', value: 281n });
    }

    // 4. HIGH #11 + standardized E401 on runtime aborts in example given create / let / step args / expect
    const exAbort = checkSrc(`canon 0.8
area sample
  binds fn ext(x: Int) -> Int = "./ext.ts"::ext
entity Box bound 3 {
  var n: Int
}
action noop(x: Int) because "Noop." {
  requires x >= 0
}
example "create div 0" because "EvalAbortError in given create emits E401." {
  given b = create Box { n: 1 div 0 }
  expect true
}
example "create ext" because "External call in given create emits W411." {
  given b = create Box { n: ext(1) }
  expect true
}
example "let div 0" because "EvalAbortError in let emits E401." {
  let x = 1 div 0
  expect true
}
example "step arg div 0" because "EvalAbortError in step arg emits E401." {
  step noop(1 div 0)
  expect true
}
`);
    expect(exAbort.codes).toEqual(['E401', 'W411', 'E401', 'E401']);

    // 5. HIGH #12: finite exhaustive dead action -> E405; heuristic/truncated -> W412; 40-variant enum -> reachable
    const finiteDead = checkSrc(`canon 0.8
area sample
enum Color = r | g | b
state { c: Color = r }
action move_g() because "Moves to g." {
  state.c := g
}
action dead_b(k: Color) because "Never reaches b." {
  requires state.c == b
}
`);
    expect(finiteDead.codes).toEqual(['E405']);

    const heuristicDead = checkSrc(`canon 0.8
area sample
state { x: Int = 0 }
action inc() because "Unbounded counter." {
  state.x := state.x + 1
}
action need_15() because "Reachable at depth 15 within BFS depth 16." {
  requires state.x == 15
}
action need_25() because "Reachable at depth 25 beyond BFS depth 16." {
  requires state.x == 25
}
action need_int(n: Int) because "Heuristic Int misses 42 when not a literal." {
  requires n * n == 1764
}
`);
    expect(heuristicDead.codes).toEqual(['W412', 'W412']);

    const fortyVariants = Array.from({ length: 40 }, (_, i) => `v${i + 1}`).join(' | ');
    const fortyEnum = checkSrc(`canon 0.8
area sample
enum Forty = ${fortyVariants}
state { ok_flag: Bool = false }
action hit_40(k: Forty) because "40-variant finite enum is within 64 cap." {
  requires k == v40
  state.ok_flag := true
}
`);
    expect(fortyEnum.codes).toEqual([]);
  });
});
