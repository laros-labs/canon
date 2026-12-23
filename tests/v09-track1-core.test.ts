import { describe, expect, test } from 'bun:test';
import { checkProgram, format, parse } from '../src/core/index.ts';

function checkSpec(source: string, file = 'test_area.canon') {
  const parsed = parse(source, file);
  expect(parsed.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  expect(parsed.ast).not.toBeNull();
  return checkProgram([{ file, ast: parsed.ast! }]);
}

function checkRaw(source: string, file = 'test_area.canon') {
  const parsed = parse(source, file);
  const checkDiags = parsed.ast !== null ? checkProgram([{ file, ast: parsed.ast }]).diagnostics : [];
  return [...parsed.diagnostics, ...checkDiags];
}

describe('Canon 0.9 Track 1 core language', () => {
  test('accepts canon 0.9 header and round-trips named variants + per-type codec via formatter', () => {
    const src = `canon 0.9

area selector_fmt

enum Scope = group_only | with_descendants

type Selector =
  | by_id { record_id: String }
  | by_group {
      group_id: String,
      scope: Scope = with_descendants,
    }
  codec with {
    union_style: "untagged_exclusive",
    field_case: "camel",
    option: "omit",
  }

record WireBox {
  user_id: String
} codec with {
  field_case: "camel",
}

rule pick_id(s: Selector) -> String
  because "Extracts target identifier from selector."
  = match s {
    | by_id { let record_id } => record_id
    | by_group { group_id: let gid, .. } => gid
  }

example "named variant default fills omitted field"
  because "Omitting a defaulted named field uses the declared default."
{
  let s = by_group { group_id: "g-1" }
  expect pick_id(s) == "g-1"
}
`;
    const parsed1 = parse(src, 'selector_fmt.canon');
    expect(parsed1.diagnostics).toEqual([]);
    const fmt1 = format(parsed1.ast!);
    const parsed2 = parse(fmt1, 'selector_fmt.canon');
    expect(parsed2.diagnostics).toEqual([]);
    const fmt2 = format(parsed2.ast!);
    expect(fmt2).toBe(fmt1);

    const res = checkProgram([{ file: 'selector_fmt.canon', ast: parsed2.ast! }]);
    expect(res.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  });

  test('supports mixed unit, positional, and named variants with defaults and generic named unions', () => {
    const src = `canon 0.9

area mixed_unions

enum Scope = local | global

type Entry<T> =
  | empty
  | raw(T)
  | tagged { value: T, scope: Scope = local }

rule read_entry(e: Entry<Int>) -> Int
  because "Reads integer payload across all three variant shapes."
  = match e {
    | empty => 0
    | raw(let v) => v
    | tagged { value: let v, scope: local } => v
    | tagged { value: let v, scope: global } => v + 10
  }

example "mixed generic named union evaluates cleanly"
  because "Core evaluator fills named defaults and distinguishes bare enum literals from let binders."
{
  let a: Entry<Int> = empty
  let b: Entry<Int> = raw(3)
  let c: Entry<Int> = tagged { value: 5 }
  let d: Entry<Int> = tagged { value: 5, scope: global }
  expect read_entry(a) == 0
  expect read_entry(b) == 3
  expect read_entry(c) == 5
  expect read_entry(d) == 15
}
`;
    const res = checkSpec(src, 'mixed_unions.canon');
    expect(res.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  });

  test('reports E221 on missing/unknown fields and E311 on with-update of unions', () => {
    const missingField = checkRaw(
      `canon 0.9
area bad_missing
type Sel = | by_id { id: String } | none_sel
rule f() -> Sel because "Missing required field." = by_id {}
`,
      'bad_missing.canon',
    );
    expect(missingField.some(d => d.code === 'E221')).toBe(true);

    const unknownField = checkRaw(
      `canon 0.9
area bad_unknown
type Sel = | by_id { id: String } | none_sel
rule f() -> Sel because "Unknown field." = by_id { id: "a", extra: 1 }
`,
      'bad_unknown.canon',
    );
    expect(unknownField.some(d => d.code === 'E221')).toBe(true);

    const withOnUnion = checkRaw(
      `canon 0.9
area bad_with
type Sel = | by_id { id: String } | none_sel
rule f(s: Sel) -> Sel because "Cannot apply with to union." = s with { id: "x" }
`,
      'bad_with.canon',
    );
    expect(withOnUnion.some(d => d.code === 'E311')).toBe(true);
  });

  test('preserves Maranget exhaustiveness (E302), overlap (E303), and dead arm (E304) with .. and let punning', () => {
    const incomplete = checkRaw(
      `canon 0.9
area mar_inc
enum Mode = fast | safe
type Job = | run { mode: Mode, id: Int } | idle
rule f(j: Job) -> Int because "Missing safe mode." = match j {
  | run { mode: fast, .. } => 1
  | idle => 0
}
`,
      'mar_inc.canon',
    );
    expect(incomplete.some(d => d.code === 'E302')).toBe(true);

    const overlap = checkRaw(
      `canon 0.9
area mar_ov
enum Mode = fast | safe
type Job = | run { mode: Mode, id: Int } | idle
rule f(j: Job) -> Int because "Overlapping arms." = match j {
  | run { let mode, .. } => 1
  | run { mode: fast, .. } => 2
  | idle => 0
}
`,
      'mar_ov.canon',
    );
    expect(overlap.some(d => d.code === 'E303' || d.code === 'E304')).toBe(true);
  });

  test('untagged exclusive unions enforce Rules D1-D5, option modes, camelCase, extra_keys, and wire_require_defaults', () => {
    // D1 (kind) + D2 (tuple arity) + D3 (disjoint enum subsets & Int intervals)
    const d123 = checkSpec(
      `canon 0.9
area d123_ok
enum Tag = alpha | beta | gamma
  subset Left = alpha
  subset Right = beta | gamma
type Neg = Int where self <= -1
type NonNeg = Int where self >= 0
type Valid =
  | as_bool(Bool)
  | as_pair(Int, Int)
  | as_triple(Int, Int, Int)
  | as_left(Left)
  | as_right(Right)
  | as_neg(Neg)
  | as_nonneg(NonNeg)
  codec with { union_style: "untagged_exclusive" }
`,
      'd123_ok.canon',
    );
    expect(d123.diagnostics.filter(d => d.severity === 'error')).toEqual([]);

    // option: "null" keeps optional key in ReqKeys -> disjoint
    const optNull = checkSpec(
      `canon 0.9
area opt_null_ok
type U =
  | a { x: Int? }
  | b { y: Int? }
  codec with { union_style: "untagged_exclusive", option: "null" }
`,
      'opt_null_ok.canon',
    );
    expect(optNull.diagnostics.filter(d => d.severity === 'error')).toEqual([]);

    // option: "omit" / "undefined" / "nullish" drop optional key from ReqKeys -> E312 with witness {}
    for (const mode of ['omit', 'undefined', 'nullish'] as const) {
      const diags = checkRaw(
        `canon 0.9
area opt_${mode}_bad
type U =
  | a { x: Int? }
  | b { y: Int? }
  codec with { union_style: "untagged_exclusive", option: "${mode}" }
`,
        `opt_${mode}_bad.canon`,
      );
      const e312 = diags.find(d => d.code === 'E312');
      expect(e312).toBeDefined();
      expect(e312!.message).toContain('{}');
    }

    // field_case: "camel" post-casing collision -> E312
    const camelCollision = checkRaw(
      `canon 0.9
area camel_bad
type U =
  | v1 { user_id: String }
  | v2 { userId: String }
  codec with { union_style: "untagged_exclusive", field_case: "camel" }
`,
      'camel_bad.canon',
    );
    expect(camelCollision.some(d => d.code === 'E312')).toBe(true);

    // fields rename collision -> E312
    const fieldsCollision = checkRaw(
      `canon 0.9
area fields_bad
type U =
  | v1 { a: String }
  | v2 { b: String }
  codec with { union_style: "untagged_exclusive", fields: { a: "same", b: "same" } }
`,
      'fields_bad.canon',
    );
    expect(fieldsCollision.some(d => d.code === 'E312')).toBe(true);

    // extra_keys: "strip" rejects one-sided exclusion (E313), passes symmetric exclusion
    const nonStrictBad = checkRaw(
      `canon 0.9
area strip_bad
type U =
  | base { id: String }
  | ext { id: String, extra: Int }
  codec with { union_style: "untagged_exclusive", extra_keys: "strip" }
`,
      'strip_bad.canon',
    );
    expect(nonStrictBad.some(d => d.code === 'E313')).toBe(true);

    const nonStrictSym = checkSpec(
      `canon 0.9
area strip_sym_ok
type U =
  | left { left_id: String }
  | right { right_id: String }
  codec with { union_style: "untagged_exclusive", extra_keys: "strip" }
`,
      'strip_sym_ok.canon',
    );
    expect(nonStrictSym.diagnostics.filter(d => d.severity === 'error')).toEqual([]);

    // D5: recursive shared required key disjointness
    const d5 = checkSpec(
      `canon 0.9
area d5_ok
enum Kind = k_a | k_b
  subset KA = k_a
  subset KB = k_b
type U =
  | v_a { kind: KA, val: Int }
  | v_b { kind: KB, val: Int }
  codec with { union_style: "untagged_exclusive" }
`,
      'd5_ok.canon',
    );
    expect(d5.diagnostics.filter(d => d.severity === 'error')).toEqual([]);

    // wire_require_defaults: false drops defaulted field from ReqKeys -> E312; true keeps it -> ok
    const defFalse = checkRaw(
      `canon 0.9
area def_false
type U =
  | a { x: Int = 1 }
  | b { y: Int = 2 }
  codec with { union_style: "untagged_exclusive", wire_require_defaults: false }
`,
      'def_false.canon',
    );
    expect(defFalse.some(d => d.code === 'E312')).toBe(true);

    const defTrue = checkSpec(
      `canon 0.9
area def_true
type U =
  | a { x: Int = 1 }
  | b { y: Int = 2 }
  codec with { union_style: "untagged_exclusive", wire_require_defaults: true }
`,
      'def_true.canon',
    );
    expect(defTrue.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  });

  test('validates named-variant field defaults are closed and pure', () => {
    const impureDefault = checkRaw(
      `canon 0.9
area bad_def
state { count: Int = 0 }
type U = | a { n: Int = state.count } | b
`,
      'bad_def.canon',
    );
    expect(impureDefault.some(d => d.code === 'E212')).toBe(true);
  });

  test('covers reviewer regressions: generic named field checks, enum braces, boxed options, bool tags, and comment-safe formatting', () => {
    // 1. Generic named_variant_lit (both hinted and unhinted inference) must catch wrong field types
    const badGenNamed = checkRaw(
      `canon 0.9
area bad_gen_named
enum Scope = local | global
type Entry<T> = | empty | tagged { value: T, scope: Scope = local }
rule f() -> Entry<Int> because "Wrong scope type (hinted)." = tagged { value: 5, scope: 999 }
rule g() -> Int because "Wrong scope type (unhinted let)." =
  let x = tagged { value: 5, scope: 999 };
  0
`,
      'bad_gen_named.canon',
    );
    expect(badGenNamed.filter(d => d.code === 'E205').length).toBeGreaterThanOrEqual(2);

    // 2. Braced named pattern on enum member must fail E205
    const enumBracePat = checkRaw(
      `canon 0.9
area bad_enum_brace
enum Mode = fast | safe
rule f(m: Mode) -> Int because "Enum rejects named brace pattern." = match m {
  | fast { x: 1 } => 1
  | safe => 0
}
`,
      'bad_enum_brace.canon',
    );
    expect(enumBracePat.some(d => d.code === 'E205')).toBe(true);

    // 3. Positional call / pattern on named-field variant must fail E205
    const posOnNamed = checkRaw(
      `canon 0.9
area bad_pos_on_named
type Sel = | by_id { id: String } | idle
rule f() -> Sel because "Positional ctor rejected." = by_id("a")
rule g(s: Sel) -> String because "Positional pat rejected." = match s {
  | by_id(let x) => x
  | idle => ""
}
`,
      'bad_pos_on_named.canon',
    );
    expect(posOnNamed.filter(d => d.code === 'E205').length).toBeGreaterThanOrEqual(2);

    // 4. Formatter preserves leading comments on record fields when record has codec with { ... }
    const fmtRecSrc = `canon 0.9

area fmt_rec_comments

record Box {
  -- keep me inside Box
  user_id: String
} codec with {
  field_case: "camel",
}
`;
    const p1 = parse(fmtRecSrc, 'fmt_rec_comments.canon');
    expect(p1.diagnostics).toEqual([]);
    const f1 = format(p1.ast!);
    expect(f1).toContain('  -- keep me inside Box\n  user_id: String');
    const p2 = parse(f1, 'fmt_rec_comments.canon');
    expect(p2.diagnostics).toEqual([]);
    expect(format(p2.ast!)).toBe(f1);

    // 5. Boolean variant tags (distinct ok vs Bool payload E312) and intra-variant wire-key collisions
    const boolTagsOk = checkSpec(
      `canon 0.9
area bool_tags_ok
type Flag = yes | no
  codec with {
    union_style: "untagged_exclusive",
    variants: {
      yes: { tag: true },
      no: { tag: false },
    },
  }
`,
      'bool_tags_ok.canon',
    );
    expect(boolTagsOk.diagnostics.filter(d => d.severity === 'error')).toEqual([]);

    const boolTagsBad = checkRaw(
      `canon 0.9
area bool_tags_bad
type Flag = yes | flag(Bool)
  codec with {
    union_style: "untagged_exclusive",
    variants: {
      yes: { tag: true },
    },
  }
`,
      'bool_tags_bad.canon',
    );
    expect(boolTagsBad.some(d => d.code === 'E312')).toBe(true);

    const intraCollision = checkRaw(
      `canon 0.9
area intra_bad
type U = | v1 { user_id: String, userId: String } | v2 { other: Int }
  codec with { union_style: "untagged_exclusive", field_case: "camel" }
`,
      'intra_bad.canon',
    );
    expect(intraCollision.some(d => d.code === 'E312')).toBe(true);

    // 6. Boxed Option (Unit?) stays required even under option: "omit" and is NOT disjoint with another object sharing tag
    const boxedBad = checkRaw(
      `canon 0.9
area boxed_bad
type U = | opt_u(Unit?) | tagged_obj { tag: String }
  codec with { union_style: "untagged_exclusive" }
`,
      'boxed_bad.canon',
    );
    expect(boxedBad.some(d => d.code === 'E312')).toBe(true);

    const boxedOmitOk = checkSpec(
      `canon 0.9
area boxed_omit_ok
type U =
  | a { opt_u: Unit? }
  | b { other: String? }
  codec with { union_style: "untagged_exclusive", option: "omit" }
`,
      'boxed_omit_ok.canon',
    );
    expect(boxedOmitOk.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  });
});
