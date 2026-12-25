import { describe, expect, test } from 'bun:test';
import { checkFile, checkProgram } from '../src/core/checker.ts';
import { evalIrRule, evalPureExpr, type CanonValue } from '../src/core/evaluator.ts';
import { checkValueMatchesType } from '../src/core/eval/refinement.ts';
import { lowerProgram } from '../src/core/ir/index.ts';
import { createProgramMonoState, recordGeneratedType } from '../src/core/ir/monomorphize.ts';
import { parse } from '../src/core/parser.ts';
import { typeKeySegment } from '../src/core/resolver/generics.ts';
import { isSubtype, type SemType } from '../src/core/types.ts';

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
  const parsedFiles = files.map(f => ({ file: f.file, res: parse(f.source, f.file, { checkFileName: false }) }));
  const parseDiags = parsedFiles.flatMap(p => p.res.diagnostics);
  const astFiles = parsedFiles.filter(p => p.res.ast !== null).map(p => ({ file: p.file, ast: p.res.ast! }));
  const checked = checkProgram(astFiles);
  const diags = [...parseDiags, ...checked.diagnostics];
  return { checked, diags, codes: diags.map(d => d.code) };
}

function evalRule(source: string, ruleName: string, args: readonly CanonValue[]): CanonValue {
  const res = parseAndCheck(source);
  const errors = res.diags.filter(d => d.severity === 'error');
  expect(errors, errors.map(e => `${e.code}: ${e.message}`).join('\n')).toHaveLength(0);
  const program = res.checked!.program;
  const irProg = lowerProgram(program);
  const irArea = irProg.areaOrder[0]!;
  const area = program.areaOrder[0]!;
  const rule = irArea.rulesByName.get(ruleName);
  expect(rule, `Rule "${ruleName}" not found`).toBeDefined();
  return evalIrRule(rule!, args, irArea, area, program, 0);
}

describe('Wave 1 — Decimal subtyping, decimal_from_int, and composite list_fold (C-P0-1, C-P0-2)', () => {
  test('Decimal subtyping requires sub.precision <= sup.precision and equal scale', () => {
    const d42: SemType = { kind: 'decimal', precision: 4, scale: 2 };
    const d62: SemType = { kind: 'decimal', precision: 6, scale: 2 };
    const d43: SemType = { kind: 'decimal', precision: 4, scale: 3 };
    expect(isSubtype(d42, d62)).toBe(true);
    expect(isSubtype(d62, d42)).toBe(false);
    expect(isSubtype(d42, d43)).toBe(false);

    const bad = parseAndCheck(`
canon 0.9
area dec_sub

rule narrow(x: Decimal(6, 2)) -> Decimal(4, 2)
  because "must reject narrowing precision"
  = x
`);
    expect(bad.codes).toContain('E205');
  });

  test('decimal_from_int synthesizes tight literal precision and enforces runtime maxPrecision', () => {
    const okSrc = `
canon 0.9
area dec_from_int

rule z0() -> Decimal(2, 0)
  because "decimal_from_int(0, 0) is Decimal(1, 0) <: Decimal(2, 0)"
  = decimal_from_int(0, 0)

rule z38() -> Decimal(38, 38)
  because "decimal_from_int(0, 38) is Decimal(38, 38)"
  = decimal_from_int(0, 38)

rule three2() -> Decimal(3, 2)
  because "decimal_from_int(3, 2) is Decimal(3, 2)"
  = decimal_from_int(3, 2)

rule overflow_lit() -> Decimal(38, 38)
  because "decimal_from_int(1, 38) synthesizes Decimal(38, 38) and traps at runtime"
  = decimal_from_int(1, 38)

rule conv(n: Int) -> Decimal(19, 0)
  because "non-literal synthesizes Decimal(19, 0) and traps on 10^19"
  = decimal_from_int(n, 0)
`;
    expect(evalRule(okSrc, 'z0', [])).toEqual({ kind: 'decimal', mantissa: 0n, scale: 0 });
    expect(evalRule(okSrc, 'z38', [])).toEqual({ kind: 'decimal', mantissa: 0n, scale: 38 });
    expect(evalRule(okSrc, 'three2', [])).toEqual({ kind: 'decimal', mantissa: 300n, scale: 2 });
    expect(() => evalRule(okSrc, 'overflow_lit', [])).toThrow(/overflow/i);
    expect(evalRule(okSrc, 'conv', [{ kind: 'int', value: 9999999999999999999n }])).toEqual({
      kind: 'decimal',
      mantissa: 9999999999999999999n,
      scale: 0,
    });
    expect(() => evalRule(okSrc, 'conv', [{ kind: 'int', value: 10000000000000000000n }])).toThrow(/overflow/i);
  });

  test('composite list_fold accumulators reject Decimal precision widening (E329) and scale mismatch (E205)', () => {
    const tupleWiden = parseAndCheck(`
canon 0.9
area fold_tuple

rule bad_tuple(xs: List<Decimal(4, 2)>) -> (Int, Decimal(4, 2))
  because "tuple decimal widening must emit E329"
  = list_fold(xs, (0, 0.00), fn(acc, x) => (acc.0 + 1, acc.1 + x))
`);
    expect(tupleWiden.codes).toContain('E329');

    const recordWiden = parseAndCheck(`
canon 0.9
area fold_record

rule bad_rec(xs: List<Decimal(4, 2)>) -> { count: Int, total: Decimal(4, 2) }
  because "record decimal widening must emit E329"
  = list_fold(xs, { count: 0, total: 0.00 }, fn(acc, x) => { count: acc.count + 1, total: acc.total + x })
`);
    expect(recordWiden.codes).toContain('E329');

    const optWiden = parseAndCheck(`
canon 0.9
area fold_opt

rule bad_opt(xs: List<Decimal(4, 2)>) -> Option<Decimal(4, 2)>
  because "option decimal widening must emit E329"
  = list_fold(xs, some(0.00), fn(acc, x) => some(unwrap_or(acc, 0.00) + x))
`);
    expect(optWiden.codes).toContain('E329');

    const scaleMismatch = parseAndCheck(`
canon 0.9
area fold_scale

rule bad_scale(xs: List<Decimal(4, 3)>) -> (Int, Decimal(4, 2))
  because "tuple decimal scale mismatch must emit E205"
  = list_fold(xs, (0, 0.00), fn(acc, x) => (acc.0 + 1, x))
`);
    expect(scaleMismatch.codes).toContain('E205');
  });
});

describe('Wave 1 — Generic record where & ..rest (C-P0-4)', () => {
  test('generic record where and ..rest substitute and check cleanly', () => {
    const src = `
canon 0.9
area gen_rec

record Range<T> {
  lo: Int
  hi: Int
  label: T
} where self.lo <= self.hi

record Bag<V> {
  id: Int
  ..extra: Map<String, V>
}

type NonEmpty<T> = List<T> where len(self) > 0

rule make_range(lo: Int, hi: Int) -> Range<String>
  because "construct generic record with where"
  = Range { lo: lo, hi: hi, label: "ok" }

rule bag_id(b: Bag<Int>) -> Int
  because "access generic record with restField"
  = b.id
`;
    const res = parseAndCheck(src);
    const errors = res.diags.filter(d => d.severity === 'error');
    expect(errors, errors.map(e => `${e.code}: ${e.message}`).join('\n')).toHaveLength(0);

    const area = res.checked!.program.areaOrder[0]!;
    const makeRangeEntry = area.callables.get('make_range');
    expect(makeRangeEntry?.kind).toBe('rule');
    const rangeStrType = makeRangeEntry?.kind === 'rule' ? makeRangeEntry.returnType : undefined;
    expect(rangeStrType?.kind).toBe('record');
    if (rangeStrType?.kind === 'record') {
      expect(rangeStrType.where).toBeDefined();
      const goodVal: CanonValue = {
        kind: 'record',
        typeName: rangeStrType.name,
        fields: [
          { name: 'lo', value: { kind: 'int', value: 1n } },
          { name: 'hi', value: { kind: 'int', value: 5n } },
          { name: 'label', value: { kind: 'string', value: 'ok' } },
        ],
      };
      const badVal: CanonValue = {
        kind: 'record',
        typeName: rangeStrType.name,
        fields: [
          { name: 'lo', value: { kind: 'int', value: 10n } },
          { name: 'hi', value: { kind: 'int', value: 5n } },
          { name: 'label', value: { kind: 'string', value: 'bad' } },
        ],
      };
      const evalRef = (
        expr: Parameters<typeof evalPureExpr>[0],
        ownerArea: typeof area,
        prog: NonNullable<typeof res.checked>['program'],
        selfVal: CanonValue,
      ) => evalPureExpr(expr, new Map(), ownerArea, prog, selfVal);
      expect(checkValueMatchesType(goodVal, rangeStrType, area, res.checked!.program, undefined, undefined, evalRef).ok).toBe(true);
      expect(checkValueMatchesType(badVal, rangeStrType, area, res.checked!.program, undefined, undefined, evalRef).ok).toBe(false);
    }

    const bagIdEntry = area.callables.get('bag_id');
    const bagIntType = bagIdEntry?.kind === 'rule' ? bagIdEntry.params[0]?.type : undefined;
    expect(bagIntType?.kind).toBe('record');
    if (bagIntType?.kind === 'record') {
      expect(bagIntType.restField?.name).toBe('extra');
      expect(bagIntType.restField?.valueType).toEqual({ kind: 'int' });
    }
  });
});

describe('Wave 1 — typeKeySegment & monomorphize collision resistance (C-P0-5)', () => {
  test('typeKeySegment distinguishes areas, lenBounds, refined_alias, and regex patterns', () => {
    const recA: SemType = { kind: 'record', area: 'alpha', name: 'Item', fields: new Map() };
    const recB: SemType = { kind: 'record', area: 'beta', name: 'Item', fields: new Map() };
    expect(typeKeySegment(recA)).not.toBe(typeKeySegment(recB));

    const list1: SemType = { kind: 'list', elem: { kind: 'int' }, lenBounds: { min: 1, max: 3 } };
    const list2: SemType = { kind: 'list', elem: { kind: 'int' }, lenBounds: { min: 1, max: 5 } };
    expect(typeKeySegment(list1)).not.toBe(typeKeySegment(list2));

    const map1: SemType = { kind: 'map', key: { kind: 'string' }, value: { kind: 'int' }, lenBounds: { min: 0, max: 2 } };
    const map2: SemType = { kind: 'map', key: { kind: 'string' }, value: { kind: 'int' }, lenBounds: { min: 1, max: 4 } };
    expect(typeKeySegment(map1)).not.toBe(typeKeySegment(map2));

    const pat1: SemType = { kind: 'refined', base: 'string', min: 0, max: 10, pattern: '^a-b$' };
    const pat2: SemType = { kind: 'refined', base: 'string', min: 0, max: 10, pattern: '^a_b$' };
    expect(typeKeySegment(pat1)).not.toBe(typeKeySegment(pat2));
  });

  test('recordGeneratedType stores unwrapped monomorphized type cleanly without refined_alias corruption', () => {
    const mono = createProgramMonoState();
    const boxInt: SemType = {
      kind: 'record',
      area: 'main',
      name: 'Box__Int',
      genericBaseName: 'Box',
      typeArgs: [{ kind: 'int' }],
      fields: new Map([['v', { kind: 'int' }]]),
    };
    const refinedBox: SemType = {
      kind: 'refined_alias',
      area: 'other',
      name: 'PosBox',
      base: boxInt,
      where: { kind: 'bool', value: true, span: { start: { line: 1, col: 1, offset: 0 }, end: { line: 1, col: 5, offset: 4 } } },
    };
    recordGeneratedType(mono, refinedBox);
    const entries = [...(mono.generatedByArea.get('main')?.values() ?? [])];
    expect(entries).toHaveLength(1);
    expect(entries[0]!.semType.kind).toBe('record');
  });
});

describe('Wave 1 — Cross-area / refined_alias / recursive generic mixins & E227 (C-P0-6, P1)', () => {
  test('cross-area mixin and refined_alias mixin evaluate each where clause in its ownerArea', () => {
    const res = parseAndCheckMulti([
      {
        file: 'base.canon',
        source: `
canon 0.9
area base

rule is_positive(n: Int) -> Bool
  because "helper local to base"
  = n > 0

record BaseRec {
  a: Int
} where is_positive(self.a)

type BigBase = BaseRec where self.a >= 10
`,
      },
      {
        file: 'consumer.canon',
        source: `
canon 0.9
area consumer
use base::BigBase

record ChildRec {
  ...BigBase
  b: Int
} where self.b >= 0
`,
      },
    ]);
    const errors = res.diags.filter(d => d.severity === 'error');
    expect(errors, errors.map(e => `${e.code}: ${e.message}`).join('\n')).toHaveLength(0);

    const consumerArea = res.checked.program.areas.get('consumer')!;
    const childType = consumerArea.types.get('ChildRec')!.semType;
    const evalRef = (
      expr: Parameters<typeof evalPureExpr>[0],
      ownerArea: typeof consumerArea,
      prog: typeof res.checked.program,
      selfVal: CanonValue,
    ) => evalPureExpr(expr, new Map(), ownerArea, prog, selfVal);

    const mk = (a: bigint, b: bigint): CanonValue => ({
      kind: 'record',
      typeName: 'ChildRec',
      fields: [
        { name: 'a', value: { kind: 'int', value: a } },
        { name: 'b', value: { kind: 'int', value: b } },
      ],
    });
    expect(checkValueMatchesType(mk(12n, 1n), childType, consumerArea, res.checked.program, undefined, undefined, evalRef).ok).toBe(true);
    // Violates base.BaseRec where (is_positive(self.a))
    expect(checkValueMatchesType(mk(-1n, 1n), childType, consumerArea, res.checked.program, undefined, undefined, evalRef).ok).toBe(false);
    // Violates base.BigBase alias where (self.a >= 10)
    expect(checkValueMatchesType(mk(5n, 1n), childType, consumerArea, res.checked.program, undefined, undefined, evalRef).ok).toBe(false);
    // Violates consumer.ChildRec where (self.b >= 0)
    expect(checkValueMatchesType(mk(12n, -1n), childType, consumerArea, res.checked.program, undefined, undefined, evalRef).ok).toBe(false);
  });

  test('named union variant rejects refined_alias mixin with E331', () => {
    const res = parseAndCheck(`
canon 0.9
area variant_alias_mix

record Plain { x: Int }
type PosPlain = Plain where self.x > 0

type Msg =
  | Good { ...PosPlain, tag: String }
`);
    expect(res.codes).toContain('E331');
  });

  test('recursive generic mixin sees local fields on rec record Node<T>', () => {
    const res = parseAndCheck(`
canon 0.9
area rec_mix

record LinkMixin<T> {
  next: Option<Node<T>>
}

rec record Node<T> depth 3 {
  ...LinkMixin<T>
  val: T
}

rule head_val(n: Node<Int>) -> Int
  because "reads local val field alongside mixed-in next"
  = n.val
`);
    const errors = res.diags.filter(d => d.severity === 'error');
    expect(errors, errors.map(e => `${e.code}: ${e.message}`).join('\n')).toHaveLength(0);
  });

  test('checkGenericExpandingCycles traverses mixins and restField (E227), and Map(len: 1..N) inhabitation (E227)', () => {
    const mixCycle = parseAndCheck(`
canon 0.9
area exp_mix

record Wrap<T> {
  ...Wrap<List<T>>
  x: Int
}
`);
    expect(mixCycle.codes).toContain('E227');

    const restCycle = parseAndCheck(`
canon 0.9
area exp_rest

record Bag<T> {
  id: Int
  ..items: Map<String, Bag<List<T>>>
}
`);
    expect(restCycle.codes).toContain('E227');

    const mapNoBase = parseAndCheck(`
canon 0.9
area map_no_base

rec record Tree depth 3 {
  children: Map<String, Tree>(len: 1..3)
}
`);
    expect(mapNoBase.codes).toContain('E227');
  });
});
