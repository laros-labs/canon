import { checkProgram, EmitterRegistry, emitProgram, parse } from '../../src/core/index.ts';
import type { UntaggedDisjointVerdict } from '../../src/core/canon_core.types.canon.ts';
import { tsZodEmitter } from '../../src/targets/ts/zod-emitter.ts';
import { pythonPydanticEmitter } from '../../src/targets/python/pydantic-emitter.ts';

function checkInline(src: string, file: string) {
  const parsed = parse(src, file);
  if (parsed.ast === null) {
    return { program: null, diagnostics: parsed.diagnostics };
  }
  const checked = checkProgram([{ file, ast: parsed.ast }]);
  return { program: checked.program, diagnostics: [...parsed.diagnostics, ...checked.diagnostics] };
}

export function liveV09CoreDisjointCase(c: string): UntaggedDisjointVerdict {
  const snippets: Record<string, string> = {
    strict_overlap: `canon 0.9\narea p\ntype U = | a { x: Int? } | b { y: Int? } codec with { union_style: "untagged_exclusive", option: "omit" }`,
    strict_disjoint: `canon 0.9\narea p\ntype U = | a { x: Int? } | b { y: Int? } codec with { union_style: "untagged_exclusive", option: "null" }`,
    non_strict_sym_ok: `canon 0.9\narea p\ntype U = | a { x: Int } | b { y: Int } codec with { union_style: "untagged_exclusive", extra_keys: "strip" }`,
    non_strict_one_sided: `canon 0.9\narea p\ntype U = | a { id: String } | b { id: String, extra: Int } codec with { union_style: "untagged_exclusive", extra_keys: "strip" }`,
    camel_collision: `canon 0.9\narea p\ntype U = | a { user_id: String } | b { userId: String } codec with { union_style: "untagged_exclusive", field_case: "camel" }`,
  };
  const src = snippets[c];
  if (src === undefined) return 'overlap_e312';
  const res = checkInline(src, 'p.canon');
  if (res.diagnostics.some(d => d.code === 'E313')) return 'non_strict_e313';
  if (res.diagnostics.some(d => d.code === 'E312')) return 'overlap_e312';
  return 'disjoint_ok';
}

export function liveTsZodParityCase(c: string): boolean {
  const reg = new EmitterRegistry().register(tsZodEmitter);
  const src = `canon 0.9
area zp
pub type Pos = Int where self >= 1 and self mod 2 == 0
pub record Box {
  a_null: Int?,
  b_omit: Int?,
  c_undef: Int?,
  d_nullish: Int?,
} codec with {
  field_options: { a_null: "null", b_omit: "omit", c_undef: "undefined", d_nullish: "nullish" },
}
pub type Sel = | by_id { record_id: String(format: uuid) } | by_group { group_id: String(format: uuid) }
  codec with { union_style: "untagged_exclusive", field_case: "camel" }
`;
  const res = checkInline(src, 'zp.canon');
  if (res.program === null) return false;
  const out = emitProgram(res.program, { registry: reg, targets: ['ts-zod'] });
  const code = out[0]?.files[0]?.content ?? '';
  switch (c) {
    case 'option_combinators':
      return (
        code.includes('a_null: z.int().nullable()') &&
        code.includes('b_omit: z.int().exactOptional()') &&
        code.includes('c_undef: z.int().optional()') &&
        code.includes('d_nullish: z.int().nullish()')
      );
    case 'wire_schema_no_transform': {
      const wireDecls = code.split('\n').filter(l => l.includes('WireSchema ='));
      return wireDecls.length > 0 && wireDecls.every(l => !l.includes('.transform('));
    }
    case 'structural_and_xor':
      return code.includes('.min(1)') && code.includes('.multipleOf(2)') && code.includes('z.xor([') && code.includes('z.strictObject(');
    default:
      return false;
  }
}

export function livePyPydanticParityCase(c: string): boolean {
  const reg = new EmitterRegistry().register(pythonPydanticEmitter);
  const src = `canon 0.9
area pp
pub type Pos = Int where self >= 1 and self mod 2 == 0
pub record StrictRec {
  opt_omit: Int?,
} codec with { option: "omit" }
pub type Sel = | by_id { record_id: String(format: uuid) } | by_group { group_id: String(format: uuid) }
  codec with { union_style: "untagged_exclusive", field_case: "camel" }
`;
  const res = checkInline(src, 'pp.canon');
  if (res.program === null) return false;
  const out = emitProgram(res.program, { registry: reg, targets: ['py-pydantic'] });
  const code = out[0]?.files[0]?.content ?? '';
  switch (c) {
    case 'extra_forbid_and_wrap':
      return code.includes('extra="forbid"') && code.includes('WrapValidator(') && code.includes('untagged_union_ambiguous');
    case 'rejects_explicit_none_omit':
      return code.includes('mode="before"') && code.includes('is None');
    case 'field_constraints':
      return code.includes('ge=1') && code.includes('multiple_of=2');
    default:
      return false;
  }
}
