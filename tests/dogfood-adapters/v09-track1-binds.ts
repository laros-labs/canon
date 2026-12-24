import {
  checkProgram,
  evalPureExpr,
  parse,
  type CanonValue,
  type ProgramEnv,
} from '../../src/core/index.ts';
import { formatDecimal } from '../../src/core/eval/decimal.ts';
import type { UntaggedDisjointVerdict } from '../../src/core/canon_core.types.canon.ts';

export function checkInline(src: string, file = 'p.canon') {
  const parsed = parse(src, file, { checkFileName: false });
  if (parsed.ast === null) {
    return { program: null, diagnostics: parsed.diagnostics, ast: null };
  }
  const checked = checkProgram([{ file, ast: parsed.ast }]);
  return { program: checked.program, diagnostics: [...parsed.diagnostics, ...checked.diagnostics], ast: parsed.ast };
}

function verdictOf(diags: readonly { readonly code: string; readonly message: string }[]): UntaggedDisjointVerdict {
  const unexpected = diags.find(d => d.code !== 'E312' && d.code !== 'E313');
  if (unexpected !== undefined) {
    throw new Error(`Unexpected diagnostic in untagged disjointness fixture: ${unexpected.code}: ${unexpected.message}`);
  }
  if (diags.some(d => d.code === 'E313')) return 'non_strict_e313';
  if (diags.some(d => d.code === 'E312')) return 'overlap_e312';
  return 'disjoint_ok';
}

function optLiteral(opt: string): string {
  switch (opt) {
    case 'opt_null':
      return 'null';
    case 'opt_omit':
      return 'omit';
    case 'opt_undefined':
      return 'undefined';
    case 'opt_nullish':
      return 'nullish';
    default:
      return 'omit';
  }
}

function extraLiteral(extra: string): string {
  switch (extra) {
    case 'extra_reject':
      return 'reject';
    case 'extra_strip':
      return 'strip';
    case 'extra_passthrough':
      return 'passthrough';
    default:
      return 'reject';
  }
}

export function liveUntaggedSymVerdict(
  opt: string,
  hasDefault: boolean,
  reqDefaults: boolean,
  extra: string,
): UntaggedDisjointVerdict {
  const defA = hasDefault ? ' = none' : '';
  const defB = hasDefault ? ' = none' : '';
  const wreq = reqDefaults ? ', wire_require_defaults: true' : '';
  const src = `canon 0.9
area p
type U =
  | a { x: Int?${defA} }
  | b { y: Int?${defB} }
  codec with { union_style: "untagged_exclusive", option: "${optLiteral(opt)}", extra_keys: "${extraLiteral(extra)}"${wreq} }
`;
  return verdictOf(checkInline(src).diagnostics);
}

export function liveUntaggedAsymVerdict(extra: string, ov: string): UntaggedDisjointVerdict {
  const ex = extraLiteral(extra);
  if (ov === 'ov_rename_collide') {
    const src = `canon 0.9
area p
type U =
  | a { user_id: String }
  | b { other: String }
  codec with {
    union_style: "untagged_exclusive",
    field_case: "camel",
    extra_keys: "${ex}",
    variants: { b: { fields: { other: "userId" } } },
  }
`;
    return verdictOf(checkInline(src).diagnostics);
  }
  if (ov === 'ov_opt_null_disjoint') {
    const src = `canon 0.9
area p
type U =
  | a { x: Int? }
  | b { y: Int? }
  codec with {
    union_style: "untagged_exclusive",
    option: "omit",
    extra_keys: "${ex}",
    variants: { a: { option: "null" }, b: { option: "null" } },
  }
`;
    return verdictOf(checkInline(src).diagnostics);
  }
  const src = `canon 0.9
area p
type U =
  | a { id: String }
  | b { id: String, extra: Int }
  codec with { union_style: "untagged_exclusive", extra_keys: "${ex}" }
`;
  return verdictOf(checkInline(src).diagnostics);
}

export function liveTemporalE312(mode: string, isTimestamp: boolean, peerIsString: boolean): boolean {
  const tType = isTimestamp ? 'Timestamp' : 'Duration';
  const pType = peerIsString ? 'String' : 'Int';
  let temporalClause = '';
  if (mode === 'temporal_iso_string') temporalClause = ', temporal: "iso_string"';
  else if (mode === 'temporal_temporal_api') temporalClause = ', temporal: "temporal_api"';
  else if (mode === 'temporal_epoch_ms') temporalClause = ', temporal: "epoch_ms"';
  const src = `canon 0.9
area p
type U = | t(${tType}) | p(${pType}) codec with { union_style: "untagged_exclusive"${temporalClause} }
`;
  return checkInline(src).diagnostics.some(d => d.code === 'E312');
}

export function liveDecimalE312(dec: string, peerIsString: boolean): boolean {
  const dMode = dec === 'dec_wire_number' ? 'number' : 'string';
  const pType = peerIsString ? 'String' : 'Int';
  const src = `canon 0.9
area p
type U = | d(Decimal(10, 2)) | p(${pType}) codec with { union_style: "untagged_exclusive", decimal: "${dMode}" }
`;
  return checkInline(src).diagnostics.some(d => d.code === 'E312');
}

export function liveWithUpdateAllowed(isUnion: boolean): boolean {
  const src = isUnion
    ? `canon 0.9
area p
type U = | a { x: Int } | b { y: Int }
rule upd(u: U) -> U because "test union with update rejection" = u with { x: 1 }
`
    : `canon 0.9
area p
record R { x: Int }
rule upd(r: R) -> R because "test record with update allowed" = r with { x: 1 }
`;
  return !checkInline(src).diagnostics.some(d => d.code === 'E311');
}

export function liveDiscriminatorCollisionE315(
  hasExplicitTagField: boolean,
  collidesCanon: boolean,
  collidesWire: boolean,
): boolean {
  let fieldName = 'payload';
  let codecClause = '';
  if (hasExplicitTagField) {
    if (collidesCanon && !collidesWire) {
      fieldName = 'kind';
      codecClause = ' codec with { tag_field: "kind" }';
    } else if (collidesWire && !collidesCanon) {
      fieldName = 'event_tag';
      codecClause = ' codec with { tag_field: "eventTag", field_case: "camel" }';
    } else if (collidesCanon && collidesWire) {
      fieldName = 'kind';
      codecClause = ' codec with { tag_field: "kind", field_case: "camel" }';
    } else {
      codecClause = ' codec with { tag_field: "kind" }';
    }
  } else {
    if (collidesCanon && !collidesWire) {
      fieldName = 'tag';
    } else if (collidesWire && !collidesCanon) {
      fieldName = 'event_tag';
      codecClause = ' codec with { fields: { event_tag: "tag" } }';
    } else if (collidesCanon && collidesWire) {
      fieldName = 'tag';
      codecClause = ' codec with { field_case: "camel" }';
    }
  }
  const src = `canon 0.9
area p
type U =
  | first { ${fieldName}: Int }
  | second
${codecClause}
`;
  return checkInline(src).diagnostics.some(d => d.code === 'E315');
}

export const DEFAULTS_FIXTURE_SPEC = `canon 0.9
area df

pub enum Status = active | idle

pub type DefaultsUnion =
  | with_defs {
      int_add: Int = 1 + 2,
      dec_neg: Decimal(10, 2) = -1.5,
      dec_scaled: Decimal(10, 2) = 1.5,
      bool_not: Bool = not false,
      enum_mem: Status = active,
      opt_none: Int? = none,
    }
  | alt
`;

export function formatCanonValueCanonical(v: CanonValue): string {
  switch (v.kind) {
    case 'int':
      return v.value.toString();
    case 'bool':
      return v.value ? 'true' : 'false';
    case 'string':
      return v.value;
    case 'decimal':
      return formatDecimal({ kind: 'decimal', mantissa: v.mantissa, scale: v.scale });
    case 'enum':
      return v.member;
    case 'option':
      return v.value === null ? 'null' : formatCanonValueCanonical(v.value);
    default:
      return `unsupported:${v.kind}`;
  }
}

export function evaluateCoreDefaults(src: string, areaName: string, unionName: string): Record<string, string> {
  const checked = checkInline(src, `${areaName}.canon`);
  if (checked.program === null || checked.ast === null) return { __error: 'parse_failed' };
  const area = checked.program.areas.get(areaName);
  if (area === undefined) return { __error: 'missing_area' };
  const out: Record<string, string> = {};
  for (const decl of checked.ast.decls) {
    if (decl.kind !== 'TypeDecl' || decl.name.name !== unionName || decl.def.kind !== 'union') continue;
    for (const v of decl.def.variants) {
      for (const nf of v.namedFields ?? []) {
        if (nf.defaultValue === undefined) continue;
        try {
          const uSem = area.types.get(unionName)?.semType;
          const semFields = uSem?.kind === 'union' ? uSem.namedVariants?.get(v.name.name) : undefined;
          const hint = semFields?.find(sf => sf.name === nf.name.name)?.type;
          const val = evalPureExpr(nf.defaultValue, new Map(), area, checked.program as ProgramEnv, undefined, 0, hint);
          out[nf.name.name] = formatCanonValueCanonical(val);
        } catch (err) {
          out[nf.name.name] = `error:${String(err)}`;
        }
      }
    }
  }
  return out;
}

const CORE_DEFAULT_FIELD_MAP: Readonly<Record<string, string>> = {
  core_def_int_add: 'int_add',
  core_def_dec_neg: 'dec_neg',
  core_def_dec_scaled: 'dec_scaled',
  core_def_bool_not: 'bool_not',
  core_def_enum_member: 'enum_mem',
  core_def_opt_none: 'opt_none',
};

let cachedCoreDefaults: Record<string, string> | null = null;

export function liveCoreDefaultValue(d: string): string {
  if (cachedCoreDefaults === null) {
    cachedCoreDefaults = evaluateCoreDefaults(DEFAULTS_FIXTURE_SPEC, 'df', 'DefaultsUnion');
  }
  const field = CORE_DEFAULT_FIELD_MAP[d];
  if (field === undefined) return '__unknown';
  return cachedCoreDefaults[field] ?? '__missing';
}
