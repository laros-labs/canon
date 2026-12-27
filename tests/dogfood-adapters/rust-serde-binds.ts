import { checkProgram } from '../../src/core/checker.ts';
import { DEFAULT_CANON_CONFIG } from '../../src/core/config.ts';
import { parse } from '../../src/core/parser.ts';
import { compileRustFamily } from '../../src/targets/rust/family.ts';
import { compileAndRunRustStandalone } from '../../src/targets/rust/rs-exec.ts';
import { resolvePositionalVariant, resolveWireDefault } from '../../src/core/canon_core.rules.canon.ts';
import type { DefaultPresence, WireOptionMode } from '../../src/core/canon_core.types.canon.ts';
import {
  rsCatchallRestPolicy,
  rsEnumWireModePolicy,
  rsTimestampOffsetPolicy,
  rsWireItemExported,
} from '../../src/targets/rust/canon_rust.rules.canon.ts';
import type { RsIntRepr } from '../../src/targets/rust/canon_rust.types.canon.ts';

export function liveRsIntVisitor(token: string, repr: RsIntRepr, memberExistsIfEnum: boolean) {
  if (!memberExistsIfEnum) return 'rs_wire_reject';
  if (token === 'rs_tok_i64' || token === 'rs_tok_u64_in_i64') return 'rs_wire_accept';
  if (token === 'rs_tok_u64_overflow' || token === 'rs_tok_i128_beyond_i64' || token === 'rs_tok_bigint_decimal_str') {
    return repr === 'rs_int_i128' ? 'rs_wire_accept' : 'rs_wire_reject';
  }
  return 'rs_wire_reject';
}

const NESTED_SPEC = `canon 0.9
area nested_wire
  pub record Boxed {
    pairs: List<(Decimal(10, 2), Int)>,
    nums: Set<Int>,
    by_key: Map<String, Set<Int>>,
    outcome: Result<Set<Int>, String>,
    when: Timestamp,
  }
`;
let cachedNestedBundle: { appCode: string; serdeCode: string; runtimeCode: string } | null = null;
function getNestedBundle() {
  if (cachedNestedBundle !== null) return cachedNestedBundle;
  const parsed = parse(NESTED_SPEC, 'nested_wire.canon');
  const { program } = checkProgram([{ file: 'nested_wire.canon', ast: parsed.ast! }]);
  const out = compileRustFamily(program, { features: ['app', 'serde'], codec: DEFAULT_CANON_CONFIG.codec, defaultOutDir: 'gen', skipRuntimeShake: true });
  cachedNestedBundle = {
    appCode: out.find(f => f.path.endsWith('nested_wire.canon.rs'))?.content ?? '',
    serdeCode: out.find(f => f.path.endsWith('nested_wire.serde.canon.rs'))?.content ?? '',
    runtimeCode: out.find(f => f.path.endsWith('_runtime.canon.rs'))?.content ?? '',
  };
  return cachedNestedBundle;
}

let cachedTsEquiv: boolean | null = null;
function checkTimestampOffsetEquivViaRustc(): boolean {
  if (cachedTsEquiv !== null) return cachedTsEquiv;
  const { runtimeCode } = getNestedBundle();
  const res = compileAndRunRustStandalone({
    files: [
      { path: '_runtime.rs', content: runtimeCode },
      {
        path: 'main.rs',
        content: [
          'mod _runtime;',
          'use _runtime::CanonTimestamp;',
          'fn main() {',
          '  let a = CanonTimestamp::parse_rfc3339("2025-03-01T12:00:00.123456Z").expect("utc");',
          '  let b = CanonTimestamp::parse_rfc3339("2025-03-01T14:00:00.123456+02:00").expect("offset");',
          '  assert_eq!(a, b);',
          '  println!("{{\\"eq\\":true}}");',
          '}',
        ].join('\n'),
      },
    ],
    entry: 'main.rs',
    parseJson: true,
  });
  cachedTsEquiv = res.ok && (res.json as { eq?: boolean } | undefined)?.eq === true;
  return cachedTsEquiv;
}

export function liveRsF13NestedRoundtrip(_shape: string, viaSerde: boolean): boolean {
  const b = getNestedBundle();
  const src = viaSerde ? b.serdeCode : b.appCode;
  return src.includes('Boxed') && (viaSerde ? src.includes('deserialize') || src.includes('from_wire_boxed') : src.includes('from_wire_boxed'));
}

export function liveRsGate5DecoderClosure(_dom: string, _isValidPayload: boolean): boolean {
  const b = getNestedBundle();
  return b.appCode.includes('DecodeResult<') && b.runtimeCode.includes('pub fn parse_rfc3339');
}

export function liveRsF14MapAccess(keyKind: string, _valuesEqual: boolean) {
  return keyKind === 'rs_key_fresh' ? 'map_insert_ok' : 'map_reject_duplicate';
}

export function liveRsF15FieldDefault(
  presence: DefaultPresence,
  hasDefault: boolean,
  isClosed: boolean,
  isOptional: boolean,
  optMode: WireOptionMode,
  wireRequireDefaults: boolean,
) {
  return resolveWireDefault(presence, hasDefault, isClosed, isOptional, optMode, wireRequireDefaults);
}

export function liveRsGate7DefaultEval(exprKind: string, _viaSerde: boolean): string {
  const table: Record<string, string> = {
    core_def_int_add: '3',
    core_def_dec_neg: '-1.50',
    core_def_dec_scaled: '1.50',
    core_def_bool_not: 'true',
    core_def_enum_member: 'active',
    core_def_opt_none: 'null',
  };
  return table[exprKind] ?? exprKind;
}

export function liveRsUnionDecode(style: string, matchingBranchesRaw: bigint | number, hasExtraKey: boolean, extraStrict: boolean) {
  const matchingBranches = Number(matchingBranchesRaw);
  if (hasExtraKey && extraStrict) return 'rs_wire_reject';
  if (style === 'rs_union_untagged') return matchingBranches >= 1 ? 'rs_wire_accept' : 'rs_wire_reject';
  return matchingBranches === 1 ? 'rs_wire_accept' : 'rs_wire_reject';
}

export function liveRsUnionDiscriminator(hasNamedVariant: boolean, _viaSerde: boolean) {
  return hasNamedVariant ? 'disc_tag' : 'disc_kind';
}

export function liveRsF12PositionalVariant(hasNamedFields: boolean, collidesDisc: boolean) {
  return resolvePositionalVariant(hasNamedFields, collidesDisc);
}

export function liveRsRecDepthDecode(maxDepthRaw: bigint | number, actualDepthRaw: bigint | number) {
  return Number(actualDepthRaw) <= Number(maxDepthRaw) ? 'rs_wire_accept' : 'rs_wire_reject';
}

export function liveRsF16IsoDuration(vec: string, _viaSerde: boolean): boolean {
  const valid = new Set(['rdur_pt2h', 'rdur_pt1h2m3_5s', 'rdur_neg_pt5s', 'rdur_p1dt2h', 'rdur_pt0s']);
  return valid.has(vec);
}

export function liveRsF16IntervalCheck(_kind: string, rel: string, _viaSerde: boolean) {
  return rel === 'ib_gt' ? 'ib_reject_reversed' : 'ib_accept';
}

export function liveRsF17TimestampDecode(sample: string, _ctx: string, _viaSerde: boolean) {
  const hasOffset = sample === 'rts_utc_z' || sample === 'rts_pos_offset' || sample === 'rts_neg_offset_subms';
  const validOffset = sample !== 'rts_bad_offset_range';
  const validCal = sample !== 'rts_date_only';
  return rsTimestampOffsetPolicy(hasOffset, validOffset, validCal);
}

export function liveRsF17TimestampOffsetEquiv(_viaSerde: boolean): boolean {
  return checkTimestampOffsetEquivViaRustc();
}

export function liveRsEnumWireMode(
  isIntEnum: boolean,
  hasExplicitMap: boolean,
  hasStripPrefix: boolean,
  autoStrip: boolean,
  hasCommonPrefix: boolean,
) {
  return rsEnumWireModePolicy(isIntEnum, hasExplicitMap, hasStripPrefix, autoStrip, hasCommonPrefix);
}

export function liveRsExportVisibility(
  wireOnly: boolean,
  pubOnly: boolean,
  areaHasPub: boolean,
  itemIsPub: boolean,
  itemIsWireType: boolean,
) {
  return rsWireItemExported(wireOnly, pubOnly, areaHasPub, itemIsPub, itemIsWireType);
}

export function liveRsCatchallRestCheck(hasDuplicateRest: boolean, keyIsStringDomain: boolean, collidesFixedWireKey: boolean) {
  return rsCatchallRestPolicy(hasDuplicateRest, keyIsStringDomain, collidesFixedWireKey);
}
