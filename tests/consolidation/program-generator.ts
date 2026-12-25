/**
 * Deterministic seeded compositional `.canon` program generator, invalid-neighbor
 * generator, and multi-level delta-debugging shrinker for Canon 0.9 differential
 * fuzzing (Track T6 / Wave 5).
 *
 * Zero external dependencies. Writes reproducible failure artifacts under
 * `/tmp/canon-consolidation-artifacts/fuzz-failures/`.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CodecOptions } from '../../src/core/config-codec.ts';

export const FUZZ_ARTIFACTS_DIR = '/tmp/canon-consolidation-artifacts/fuzz-failures';

export type GeneratedFeatureKind =
  | 'record_rest_where'
  | 'tagged_union'
  | 'untagged_union'
  | 'numeric_enum'
  | 'decimal_arith'
  | 'interval'
  | 'temporal'
  | 'collections'
  | 'pure_rules'
  | 'store_actions'
  | 'recursive_record';

export const ALL_GENERATED_FEATURES: readonly GeneratedFeatureKind[] = Object.freeze([
  'record_rest_where',
  'tagged_union',
  'untagged_union',
  'numeric_enum',
  'decimal_arith',
  'interval',
  'temporal',
  'collections',
  'pure_rules',
  'store_actions',
  'recursive_record',
]);

export interface RecordFieldSpec {
  readonly name: string;
  readonly typeExpr: string;
  readonly removable: boolean;
}

export interface UnionVariantSpec {
  readonly name: string;
  readonly body: string;
  readonly matchArm: string;
  readonly removable: boolean;
}

export interface ActionStatementSpec {
  readonly code: string;
  readonly removable: boolean;
}

export type StructuredDecl =
  | { readonly kind: 'raw'; readonly text: string }
  | {
      readonly kind: 'record';
      readonly name: string;
      readonly recursiveDepth?: number;
      readonly fields: readonly RecordFieldSpec[];
      readonly restField?: { readonly name: string; readonly valueType: string; readonly minLen?: number; readonly maxLen?: number };
      readonly whereClause?: string;
      readonly codecClause?: string;
    }
  | {
      readonly kind: 'enum';
      readonly name: string;
      readonly members: readonly string[];
      readonly numericCodes?: readonly number[];
      readonly subsetDecl?: string;
      readonly codecClause?: string;
    }
  | {
      readonly kind: 'union';
      readonly name: string;
      readonly variants: readonly UnionVariantSpec[];
      readonly codecClause?: string;
      readonly matchRule?: { readonly name: string; readonly param: string; readonly returnType: string; readonly doc: string };
    }
  | { readonly kind: 'action'; readonly header: string; readonly statements: readonly ActionStatementSpec[]; readonly returnLine?: string };

export interface DifferentialRuleProbe {
  readonly ruleName: string;
  readonly coreArgs: readonly unknown[];
  readonly tsCallExpr: string;
  readonly pyCallExpr: string;
  readonly resultKind: 'bool' | 'int' | 'string' | 'decimal' | 'string_list';
}

export interface DifferentialWireProbe {
  readonly typeName: string;
  readonly validPayloads: readonly unknown[];
  readonly invalidPayloads: readonly unknown[];
}

export interface DifferentialStoreStep {
  readonly actionName: string;
  readonly coreArgs: readonly unknown[];
  readonly tsArgsExpr: string;
  readonly pyArgsExpr: string;
  readonly resultKind: 'int' | 'bool' | 'string' | 'unit';
}

export interface GeneratedBlock {
  readonly id: string;
  readonly kind: GeneratedFeatureKind;
  readonly decls: readonly StructuredDecl[];
  readonly stateFields?: readonly string[];
  readonly ruleProbes?: readonly DifferentialRuleProbe[];
  readonly wireProbes?: readonly DifferentialWireProbe[];
  readonly storeSteps?: readonly DifferentialStoreStep[];
}

export interface GeneratedProgram {
  readonly seed: number;
  readonly areaName: string;
  readonly codec: CodecOptions;
  readonly blocks: readonly GeneratedBlock[];
}

export interface GenerateProgramOptions {
  readonly features?: readonly GeneratedFeatureKind[];
  readonly maxBlocks?: number;
  readonly areaName?: string;
  readonly temporal?: CodecOptions['temporal'];
  readonly decimal?: CodecOptions['decimal'];
}

export type InvalidNeighborKind =
  | 'untagged_overlap_e312'
  | 'discriminator_collision_e315'
  | 'ghost_effect_e320'
  | 'unbounded_decimal_fold_e329'
  | 'fold_widening_e205'
  | 'duplicate_map_keys'
  | 'bad_offset_timestamp';

export interface InvalidNeighborCase {
  readonly kind: InvalidNeighborKind;
  readonly areaName: string;
  readonly source: string;
  readonly codec: CodecOptions;
  readonly expectedStaticError?: string;
  readonly runtimeDecoderCase?: { readonly typeName: string; readonly invalidPayloads: readonly unknown[] };
}

export interface ShrinkResult {
  readonly original: GeneratedProgram;
  readonly shrunk: GeneratedProgram;
  readonly steps: number;
  readonly removedBlockIds: readonly string[];
  readonly source: string;
}

export interface FuzzFailureArtifactInput {
  readonly seed: number;
  readonly label: string;
  readonly error: string;
  readonly shrunk: ShrinkResult;
  readonly details?: unknown;
  readonly outDir?: string;
}

/** Minimal deterministic Mulberry32 PRNG (32-bit state). */
export class SeededRng {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  int(minInclusive: number, maxInclusive: number): number {
    return minInclusive + Math.floor(this.next() * (maxInclusive - minInclusive + 1));
  }

  pick<T>(items: readonly T[]): T {
    if (items.length === 0) throw new Error('SeededRng.pick called on empty array.');
    return items[this.int(0, items.length - 1)]!;
  }

  bool(prob = 0.5): boolean {
    return this.next() < prob;
  }

  shuffle<T>(items: readonly T[]): T[] {
    const out = [...items];
    for (let i = out.length - 1; i > 0; i--) {
      const j = this.int(0, i);
      const tmp = out[i]!;
      out[i] = out[j]!;
      out[j] = tmp;
    }
    return out;
  }
}

function renderDecl(d: StructuredDecl): string {
  switch (d.kind) {
    case 'raw':
      return d.text;
    case 'record': {
      const recHead = d.recursiveDepth !== undefined ? `pub rec record ${d.name} depth ${d.recursiveDepth}` : `pub record ${d.name}`;
      const fieldLines = d.fields.map(f => `  ${f.name}: ${f.typeExpr},`);
      if (d.restField !== undefined) {
        const lenClause =
          d.restField.minLen !== undefined || d.restField.maxLen !== undefined
            ? `(len: ${d.restField.minLen ?? 0}..${d.restField.maxLen ?? ''})`
            : '';
        fieldLines.push(`  ..${d.restField.name}: Map<String, ${d.restField.valueType}>${lenClause},`);
      }
      const wherePart = d.whereClause !== undefined ? ` where ${d.whereClause}` : '';
      const codecPart = d.codecClause !== undefined ? `\n  codec with { ${d.codecClause} }` : '';
      return `${recHead} {\n${fieldLines.join('\n')}\n}${wherePart}${codecPart}`;
    }
    case 'enum': {
      const sub = d.subsetDecl !== undefined ? `\n  ${d.subsetDecl}` : '';
      const codec = d.codecClause !== undefined ? `\n  codec with { ${d.codecClause} }` : '';
      if (d.numericCodes !== undefined) {
        const rhs = d.members.map((m, i) => `${m} = ${d.numericCodes![i]!}`).join(' | ');
        return `pub enum ${d.name}: Int = ${rhs}${sub}${codec}`;
      }
      return `pub enum ${d.name} = ${d.members.join(' | ')}${sub}${codec}`;
    }
    case 'union': {
      const vars = d.variants.map(v => `| ${v.name}${v.body}`).join(' ');
      const codec = d.codecClause !== undefined ? `\n  codec with { ${d.codecClause} }` : '';
      const typeLine = `pub type ${d.name} = ${vars}${codec}`;
      if (d.matchRule === undefined) return typeLine;
      const arms = d.variants.map(v => `| ${v.matchArm}`).join(' ');
      const ruleLine = `pub rule ${d.matchRule.name}(${d.matchRule.param}: ${d.name}) -> ${d.matchRule.returnType} because "${d.matchRule.doc}" = match ${d.matchRule.param} { ${arms} }`;
      return `${typeLine}\n${ruleLine}`;
    }
    case 'action': {
      const bodyLines = d.statements.map(s => `  ${s.code}`);
      if (d.returnLine !== undefined) bodyLines.push(`  ${d.returnLine}`);
      return `${d.header} {\n${bodyLines.join('\n')}\n}`;
    }
  }
}

function buildRecordRestWhereBlock(idx: number, rng: SeededRng): GeneratedBlock {
  const rn = `Rec${idx}`;
  const minVal = rng.int(0, 5);
  const maxVal = minVal + rng.int(10, 50);
  const useRest = rng.bool(0.8);
  const restValType = rng.pick(['Int', 'String'] as const);
  const extraFields: RecordFieldSpec[] = [
    { name: 'low', typeExpr: `Int(min: ${minVal}, max: ${maxVal})`, removable: false },
    { name: 'high', typeExpr: `Int(min: ${minVal}, max: ${maxVal + 20})`, removable: false },
  ];
  const optCandidates: readonly RecordFieldSpec[] = [
    { name: 'tag', typeExpr: 'String', removable: true },
    { name: 'active', typeExpr: 'Bool', removable: true },
    { name: 'note', typeExpr: 'Option<String>', removable: true },
    { name: 'weight', typeExpr: 'Decimal(6, 2)', removable: true },
  ];
  const chosenExtras = rng.shuffle(optCandidates).slice(0, rng.int(1, 3));
  const fields = [...extraFields, ...chosenExtras];
  const restField = useRest ? { name: 'rest', valueType: restValType, minLen: 0, maxLen: 3 } : undefined;
  const whereClause = useRest ? 'self.low <= self.high and size(self.rest) <= 3' : 'self.low <= self.high';

  const validPayload: Record<string, unknown> = { low: minVal + 1, high: minVal + 5 };
  const invalidPayload: Record<string, unknown> = { low: minVal + 8, high: minVal + 2 };
  for (const f of chosenExtras) {
    const val = f.typeExpr === 'String' ? 'ok' : f.typeExpr === 'Bool' ? true : f.typeExpr === 'Option<String>' ? null : '1.25';
    validPayload[f.name] = val;
    invalidPayload[f.name] = val;
  }
  if (useRest) {
    validPayload['extra_k'] = restValType === 'Int' ? 7 : 'v';
    invalidPayload['extra_k'] = restValType === 'Int' ? 7 : 'v';
  }

  return {
    id: `record_rest_where_${idx}`,
    kind: 'record_rest_where',
    decls: [
      { kind: 'record', name: rn, fields, ...(restField !== undefined ? { restField } : {}), whereClause },
      { kind: 'raw', text: `pub rule rec_span_${idx}(r: ${rn}) -> Int because "Compute span." = r.high - r.low` },
    ],
    wireProbes: [{ typeName: rn, validPayloads: [validPayload], invalidPayloads: [invalidPayload] }],
  };
}

function buildTaggedUnionBlock(idx: number, rng: SeededRng): GeneratedBlock {
  const un = `Msg${idx}`;
  const defStr = rng.pick(['alpha', 'beta', 'canon']);
  const defInt = rng.int(1, 9);
  const useCustomTag = rng.bool(0.5);
  const variants: UnionVariantSpec[] = [
    {
      name: 'named',
      body: ` { label: String = "${defStr}", count: Int = ${defInt} }`,
      matchArm: 'named { label: _, count: let c } => c',
      removable: false,
    },
    { name: 'pos', body: '(Int)', matchArm: 'pos(let n) => n', removable: false },
    { name: 'empty', body: '', matchArm: 'empty => 0', removable: true },
  ];
  if (rng.bool(0.5)) {
    variants.push({ name: 'flag', body: '(Bool)', matchArm: 'flag(let b) => if b then 1 else 0', removable: true });
  }
  const codecClause = useCustomTag ? 'tag_field: "kind", variants: { pos: { tag: "pos_num", fields: ["val"] } }' : undefined;
  const tagKey = useCustomTag ? 'kind' : 'tag';
  const validPayloads: unknown[] = [
    { [tagKey]: 'named' },
    useCustomTag ? { kind: 'pos_num', val: 12 } : { tag: 'pos', args: [12] },
    { [tagKey]: 'empty' },
  ];
  const invalidPayloads: unknown[] = [{ [tagKey]: 'unknown_variant' }];

  return {
    id: `tagged_union_${idx}`,
    kind: 'tagged_union',
    decls: [
      {
        kind: 'union',
        name: un,
        variants,
        ...(codecClause !== undefined ? { codecClause } : {}),
        matchRule: { name: `msg_score_${idx}`, param: 'm', returnType: 'Int', doc: 'Score tagged union.' },
      },
    ],
    wireProbes: [{ typeName: un, validPayloads, invalidPayloads }],
  };
}

function buildUntaggedUnionBlock(idx: number, rng: SeededRng): GeneratedBlock {
  const un = `Alt${idx}`;
  const variants: UnionVariantSpec[] = [
    { name: 'num_box', body: ' { amount: Int }', matchArm: 'num_box { amount: let a } => a', removable: false },
    { name: 'txt_box', body: ' { title: String }', matchArm: 'txt_box { title: let t } => len(t)', removable: false },
  ];
  if (rng.bool(0.5)) {
    variants.push({
      name: 'flag_box',
      body: ' { enabled: Bool }',
      matchArm: 'flag_box { enabled: let b } => if b then 1 else 0',
      removable: true,
    });
  }
  return {
    id: `untagged_union_${idx}`,
    kind: 'untagged_union',
    decls: [
      {
        kind: 'union',
        name: un,
        variants,
        codecClause: 'union_style: "untagged_exclusive"',
        matchRule: { name: `alt_val_${idx}`, param: 'u', returnType: 'Int', doc: 'Project untagged union.' },
      },
    ],
    wireProbes: [{ typeName: un, validPayloads: [{ amount: 42 }, { title: 'hello' }], invalidPayloads: [{ neither: true }] }],
  };
}

function buildNumericEnumBlock(idx: number, rng: SeededRng): GeneratedBlock {
  const en = `Pri${idx}`;
  const sub = `HiPri${idx}`;
  const isNumeric = rng.bool(0.65);
  const members = ['z_top', 'm_mid', 'a_low'] as const;
  const baseCode = rng.int(1, 5) * 10;
  const numericCodes = isNumeric ? [baseCode, baseCode + 1, baseCode + 2] : undefined;

  return {
    id: `numeric_enum_${idx}`,
    kind: 'numeric_enum',
    decls: [
      {
        kind: 'enum',
        name: en,
        members,
        ...(numericCodes !== undefined ? { numericCodes } : {}),
        subsetDecl: `subset ${sub} = z_top | a_low`,
      },
      { kind: 'raw', text: `pub rule order_set_${idx}(xs: List<${en}>) -> List<${en}> because "Declaration order." = to_list(to_set(xs))` },
      {
        kind: 'raw',
        text: `pub rule inter_set_${idx}(a: Set<${en}>, b: Set<${en}>) -> List<${en}> because "Intersection order." = to_list(a inter b)`,
      },
      {
        kind: 'raw',
        text: `pub rule diff_set_${idx}(a: Set<${en}>, b: Set<${en}>) -> List<${en}> because "Difference order." = to_list(a diff b)`,
      },
      { kind: 'raw', text: `pub rule is_hi_${idx}(p: ${en}) -> Bool because "Subset membership." = p in ${sub}` },
    ],
    ruleProbes: isNumeric
      ? [
          {
            ruleName: `is_hi_${idx}`,
            coreArgs: [{ kind: 'enum', name: en, member: 'm_mid', ordinal: 1 }],
            tsCallExpr: `is_hi_${idx}(${baseCode + 1})`,
            pyCallExpr: `m.is_hi_${idx}(${baseCode + 1})`,
            resultKind: 'bool',
          },
        ]
      : [
          {
            ruleName: `order_set_${idx}`,
            coreArgs: [
              {
                kind: 'list',
                elements: [
                  { kind: 'enum', name: en, member: 'a_low', ordinal: 2 },
                  { kind: 'enum', name: en, member: 'z_top', ordinal: 0 },
                  { kind: 'enum', name: en, member: 'a_low', ordinal: 2 },
                ],
              },
            ],
            tsCallExpr: `order_set_${idx}(['a_low', 'z_top', 'a_low'])`,
            pyCallExpr: `m.order_set_${idx}(['a_low', 'z_top', 'a_low'])`,
            resultKind: 'string_list',
          },
          {
            ruleName: `is_hi_${idx}`,
            coreArgs: [{ kind: 'enum', name: en, member: 'm_mid', ordinal: 1 }],
            tsCallExpr: `is_hi_${idx}('m_mid')`,
            pyCallExpr: `m.is_hi_${idx}('m_mid')`,
            resultKind: 'bool',
          },
        ],
    wireProbes: [
      {
        typeName: en,
        validPayloads: isNumeric ? [baseCode, baseCode + 2] : ['z_top', 'a_low'],
        invalidPayloads: isNumeric ? [baseCode + 99, 'z_top'] : ['bogus_member'],
      },
    ],
  };
}

function buildDecimalArithBlock(idx: number, rng: SeededRng): GeneratedBlock {
  const prec = rng.pick([6, 8, 10] as const);
  const scale = rng.pick([2, 3] as const);
  const stepMantissa = rng.int(10, 99);
  const fracPad = '0'.repeat(Math.max(0, scale - 2));
  const lit = `1.${fracPad}${stepMantissa}`;

  return {
    id: `decimal_arith_${idx}`,
    kind: 'decimal_arith',
    decls: [
      {
        kind: 'raw',
        text: `pub rule dec_sum_${idx}(xs: List<Decimal(${prec}, ${scale})>) -> Decimal(38, ${scale}) because "Exact sum." = sum(xs)`,
      },
      {
        kind: 'raw',
        text: `pub rule dec_add_fit_${idx}(a: Decimal(${prec}, ${scale}), b: Decimal(${prec}, ${scale})) -> Decimal(${prec}, ${scale}) because "Checked add with fit_decimal." = match fit_decimal(a + b + ${lit}, ${prec}, ${scale}) { | ok(let v) => v | err(_) => a }`,
      },
      {
        kind: 'raw',
        text: `pub rule dec_fold_${idx}(xs: List<Decimal(${prec}, ${scale})>, init: Decimal(${prec}, ${scale})) -> Decimal(${prec}, ${scale}) because "Bounded fold." = list_fold(xs, init, fn(acc, x) => match fit_decimal(acc + x, ${prec}, ${scale}) { | ok(let v) => v | err(_) => acc })`,
      },
    ],
    ruleProbes: [
      {
        ruleName: `dec_add_fit_${idx}`,
        coreArgs: [
          { kind: 'decimal', mantissa: 200n * 10n ** BigInt(scale - 2), precision: prec, scale },
          { kind: 'decimal', mantissa: 350n * 10n ** BigInt(scale - 2), precision: prec, scale },
        ],
        tsCallExpr: `dec_add_fit_${idx}('2.${'0'.repeat(scale)}', '3.5${'0'.repeat(scale - 1)}')`,
        pyCallExpr: `m.dec_add_fit_${idx}('2.${'0'.repeat(scale)}', '3.5${'0'.repeat(scale - 1)}')`,
        resultKind: 'decimal',
      },
    ],
  };
}

function buildIntervalBlock(idx: number, rng: SeededRng): GeneratedBlock {
  const rn = `Win${idx}`;
  const allFields: readonly RecordFieldSpec[] = [
    { name: 'int_iv', typeExpr: 'Interval<Int>', removable: false },
    { name: 'dec_iv', typeExpr: 'Interval<Decimal(8, 2)>', removable: true },
    { name: 'dur_iv', typeExpr: 'Interval<Duration>', removable: true },
    { name: 'ts_iv', typeExpr: 'Interval<Timestamp>', removable: true },
  ];
  const extras = rng.shuffle(allFields.slice(1)).slice(0, rng.int(2, 3));
  const fields = [allFields[0]!, ...extras];

  const validPayload: Record<string, unknown> = { int_iv: { start: 1, end: 10 } };
  const invalidPayload: Record<string, unknown> = { int_iv: { start: 10, end: 1 } };
  for (const f of extras) {
    if (f.name === 'dec_iv') {
      validPayload['dec_iv'] = { start: '1.00', end: '5.50' };
      invalidPayload['dec_iv'] = { start: '1.00', end: '5.50' };
    } else if (f.name === 'dur_iv') {
      validPayload['dur_iv'] = { start: 'PT2H', end: 'PT10H' };
      invalidPayload['dur_iv'] = { start: 'PT2H', end: 'PT10H' };
    } else if (f.name === 'ts_iv') {
      validPayload['ts_iv'] = { start: '2026-01-01T00:00:00Z', end: '2026-01-02T00:00:00Z' };
      invalidPayload['ts_iv'] = { start: '2026-01-01T00:00:00Z', end: '2026-01-02T00:00:00Z' };
    }
  }

  return {
    id: `interval_${idx}`,
    kind: 'interval',
    decls: [
      { kind: 'record', name: rn, fields, codecClause: 'temporal: "iso_string"' },
      { kind: 'raw', text: `pub rule win_ok_${idx}(w: ${rn}) -> Bool because "Interval accepted." = true` },
    ],
    wireProbes: [{ typeName: rn, validPayloads: [validPayload], invalidPayloads: [invalidPayload] }],
  };
}

function buildTemporalBlock(idx: number, rng: SeededRng, temporalMode: CodecOptions['temporal']): GeneratedBlock {
  const rn = `Sched${idx}`;
  const tsRn = `TsEvent${idx}`;
  const mode = temporalMode ?? 'iso_string';
  const durMs = rng.pick([1500, 2500, 60000] as const);
  const tsMs = 1700000000000 + rng.int(1, 50) * 1000;
  return {
    id: `temporal_${idx}`,
    kind: 'temporal',
    decls: [
      {
        kind: 'record',
        name: rn,
        fields: [
          { name: 'at', typeExpr: 'Timestamp', removable: false },
          { name: 'span', typeExpr: 'Duration', removable: false },
        ],
        codecClause: `temporal: "${mode}"`,
      },
      { kind: 'record', name: tsRn, fields: [{ name: 'at', typeExpr: 'Timestamp', removable: false }], codecClause: `temporal: "${mode}"` },
      {
        kind: 'raw',
        text: `pub type SchedDef${idx} = | item { at: Timestamp = timestamp_of(${tsMs}), span: Duration = duration_of(${durMs}) }\n  codec with { temporal: "${mode}" }`,
      },
      { kind: 'raw', text: `pub rule sched_echo_${idx}(s: ${rn}) -> Bool because "Temporal record check." = true` },
    ],
    wireProbes:
      mode === 'iso_string'
        ? [
            {
              typeName: rn,
              validPayloads: [{ at: '2026-06-01T12:00:00Z', span: 'PT2.5S' }],
              invalidPayloads: [{ at: '2026-06-01T12:00:00', span: 'PT2.5S' }],
            },
          ]
        : [{ typeName: tsRn, validPayloads: [{ at: '2026-06-01T12:00:00Z' }], invalidPayloads: [{ at: '2026-06-01T12:00:00' }] }],
  };
}

function buildCollectionsBlock(idx: number, rng: SeededRng): GeneratedBlock {
  const sk = `StrMap${idx}`;
  const dk = `DecMap${idx}`;
  const tk = `TsMap${idx}`;
  const ck = `PairMap${idx}`;
  const addVal = rng.int(1, 10);
  return {
    id: `collections_${idx}`,
    kind: 'collections',
    decls: [
      { kind: 'raw', text: `pub type ${sk} = Map<String, Int>` },
      { kind: 'raw', text: `pub type ${dk} = Map<Decimal(8, 2), Int>` },
      { kind: 'raw', text: `pub type ${tk} = Map<Timestamp, Int>` },
      { kind: 'raw', text: `pub type ${ck} = Map<(Int, String), Int>` },
      {
        kind: 'raw',
        text: `pub rule opt_unwrap_${idx}(x: Option<Int>) -> Int because "Unwrap option." = match x { | some(let v) => v + ${addVal} | none => 0 }`,
      },
      {
        kind: 'raw',
        text: `pub rule res_unwrap_${idx}(r: Result<Int, String>) -> Int because "Unwrap result." = match r { | ok(let v) => v | err(let e) => len(e) }`,
      },
      { kind: 'raw', text: `pub rule map_size_${idx}(m: ${sk}) -> Int because "Map cardinality." = size(keys(m))` },
      { kind: 'raw', text: `pub rule set_card_${idx}(s: Set<Int>) -> Int because "Set cardinality." = size(s)` },
    ],
    ruleProbes: [
      {
        ruleName: `opt_unwrap_${idx}`,
        coreArgs: [{ kind: 'option', value: { kind: 'int', value: 5n } }],
        tsCallExpr: `opt_unwrap_${idx}(5)`,
        pyCallExpr: `m.opt_unwrap_${idx}(5)`,
        resultKind: 'int',
      },
      {
        ruleName: `res_unwrap_${idx}`,
        coreArgs: [{ kind: 'result', ok: false, value: { kind: 'string', value: 'oops' } }],
        tsCallExpr: `res_unwrap_${idx}({ ok: false, value: 'oops' })`,
        pyCallExpr: `m.res_unwrap_${idx}(m.err('oops'))`,
        resultKind: 'int',
      },
    ],
    wireProbes: [
      {
        typeName: dk,
        validPayloads: [
          [
            ['1.00', 1],
            ['2.50', 2],
          ],
        ],
        invalidPayloads: [
          [
            ['1.00', 1],
            ['01.00', 2],
          ],
        ],
      },
    ],
  };
}

function buildPureRulesBlock(idx: number, rng: SeededRng): GeneratedBlock {
  const mult = rng.int(2, 4);
  const bonus = rng.int(10, 40);
  return {
    id: `pure_rules_${idx}`,
    kind: 'pure_rules',
    decls: [
      {
        kind: 'raw',
        text: `pub rule prio_tuple_${idx}(pair: (Bool, Option<Int>)) -> Int because "Priority match on tuple." = match by priority pair { | tuple(true, some(let v)) => v + ${bonus} | tuple(true, _) => 50 | tuple(false, _) => 10 }`,
      },
      {
        kind: 'raw',
        text: `pub rule comb_score_${idx}(xs: List<Int>) -> Int because "Filter, map, fold combinators." = list_fold(list_map(list_filter(xs, fn(x) => x > 0), fn(x) => x * ${mult}), 0, fn(acc, x) => acc + x)`,
      },
    ],
    ruleProbes: [
      {
        ruleName: `prio_tuple_${idx}`,
        coreArgs: [
          {
            kind: 'tuple',
            elements: [
              { kind: 'bool', value: true },
              { kind: 'option', value: { kind: 'int', value: 7n } },
            ],
          },
        ],
        tsCallExpr: `prio_tuple_${idx}([true, 7])`,
        pyCallExpr: `m.prio_tuple_${idx}((True, 7))`,
        resultKind: 'int',
      },
      {
        ruleName: `comb_score_${idx}`,
        coreArgs: [
          {
            kind: 'list',
            elements: [
              { kind: 'int', value: -2n },
              { kind: 'int', value: 3n },
              { kind: 'int', value: 4n },
            ],
          },
        ],
        tsCallExpr: `comb_score_${idx}([-2, 3, 4])`,
        pyCallExpr: `m.comb_score_${idx}([-2, 3, 4])`,
        resultKind: 'int',
      },
    ],
  };
}

function buildStoreActionsBlock(idx: number, rng: SeededRng): GeneratedBlock {
  const ent = `Job${idx}`;
  const stEnum = `JobStatus${idx}`;
  const bump = rng.int(1, 5);
  const stateFields = [`var ops_${idx}: Int = 0`, `var cands_${idx}: Set<Int> = {3, 1, 2}`, `var last_pick_${idx}: Int = 0`];
  return {
    id: `store_actions_${idx}`,
    kind: 'store_actions',
    stateFields,
    decls: [
      { kind: 'enum', name: stEnum, members: ['draft', 'active', 'archived'] },
      {
        kind: 'raw',
        text: `entity ${ent} bound 8 {\n  key id: String\n  var status: ${stEnum} = draft\n  var score: Int = 0\n  index by_status (status)\n}`,
      },
      {
        kind: 'action',
        header: `pub action create_job_${idx}(jid: String, init_score: Int) -> Int because "Create entity and bump ops."`,
        statements: [
          { code: `let j = create ${ent} { id: jid, status: draft, score: init_score }`, removable: false },
          { code: `let p = choose x in state.cands_${idx} where x > 0`, removable: true },
          { code: `state.last_pick_${idx} := p`, removable: true },
          { code: `state.ops_${idx} := state.ops_${idx} + 1`, removable: false },
        ],
        returnLine: `return next(state.ops_${idx})`,
      },
      {
        kind: 'action',
        header: `pub action activate_job_${idx}(jid: String) -> Int because "Transition draft -> active and mutate score."`,
        statements: [
          { code: `let j = choose x in { y for y in instances(${ent}) where y.id == jid }`, removable: false },
          { code: `j.status := active`, removable: false },
          { code: `j.score := j.score + ${bump}`, removable: false },
          { code: `state.ops_${idx} := state.ops_${idx} + 1`, removable: true },
        ],
        returnLine: `return next(j.score)`,
      },
      {
        kind: 'action',
        header: `pub action bump_all_active_${idx}() -> Int because "Loop for each active entity."`,
        statements: [
          { code: `let actives = to_list({ x for x in instances(${ent}) where x.status == active })`, removable: false },
          { code: `for each item in actives {\n    item.score := item.score + 1\n  }`, removable: true },
          { code: `state.ops_${idx} := state.ops_${idx} + len(actives)`, removable: false },
        ],
        returnLine: `return next(state.ops_${idx})`,
      },
      {
        kind: 'action',
        header: `pub action delete_job_${idx}(jid: String) -> Int because "Destroy entity."`,
        statements: [
          { code: `let j = choose x in { y for y in instances(${ent}) where y.id == jid }`, removable: false },
          { code: `destroy j`, removable: false },
          { code: `state.ops_${idx} := state.ops_${idx} + 1`, removable: true },
        ],
        returnLine: `return next(state.ops_${idx})`,
      },
      {
        kind: 'raw',
        text: `pub query active_jobs_${idx}() -> Int because "Count active jobs." {\n  return count({ x for x in instances(${ent}) where x.status == active })\n}`,
      },
    ],
    storeSteps: [
      {
        actionName: `create_job_${idx}`,
        coreArgs: [
          { kind: 'string', value: 'j1' },
          { kind: 'int', value: 10n },
        ],
        tsArgsExpr: `'j1', 10n`,
        pyArgsExpr: `'j1', 10`,
        resultKind: 'int',
      },
      {
        actionName: `activate_job_${idx}`,
        coreArgs: [{ kind: 'string', value: 'j1' }],
        tsArgsExpr: `'j1'`,
        pyArgsExpr: `'j1'`,
        resultKind: 'int',
      },
      { actionName: `bump_all_active_${idx}`, coreArgs: [], tsArgsExpr: ``, pyArgsExpr: ``, resultKind: 'int' },
      {
        actionName: `delete_job_${idx}`,
        coreArgs: [{ kind: 'string', value: 'j1' }],
        tsArgsExpr: `'j1'`,
        pyArgsExpr: `'j1'`,
        resultKind: 'int',
      },
    ],
  };
}

function buildRecursiveRecordBlock(idx: number): GeneratedBlock {
  const tn = `TreeNode${idx}`;
  return {
    id: `recursive_record_${idx}`,
    kind: 'recursive_record',
    decls: [
      {
        kind: 'record',
        name: tn,
        recursiveDepth: 2,
        fields: [
          { name: 'label', typeExpr: 'String', removable: false },
          { name: 'children', typeExpr: `List<${tn}>`, removable: false },
        ],
      },
      { kind: 'raw', text: `pub rule tree_label_${idx}(t: ${tn}) -> String because "Root label." = t.label` },
    ],
    wireProbes: [
      {
        typeName: tn,
        validPayloads: [{ label: 'root', children: [{ label: 'leaf', children: [] }] }],
        invalidPayloads: [{ label: 123, children: [] }],
      },
    ],
  };
}

function buildBlock(kind: GeneratedFeatureKind, idx: number, rng: SeededRng, temporalMode: CodecOptions['temporal']): GeneratedBlock {
  switch (kind) {
    case 'record_rest_where':
      return buildRecordRestWhereBlock(idx, rng);
    case 'tagged_union':
      return buildTaggedUnionBlock(idx, rng);
    case 'untagged_union':
      return buildUntaggedUnionBlock(idx, rng);
    case 'numeric_enum':
      return buildNumericEnumBlock(idx, rng);
    case 'decimal_arith':
      return buildDecimalArithBlock(idx, rng);
    case 'interval':
      return buildIntervalBlock(idx, rng);
    case 'temporal':
      return buildTemporalBlock(idx, rng, temporalMode);
    case 'collections':
      return buildCollectionsBlock(idx, rng);
    case 'pure_rules':
      return buildPureRulesBlock(idx, rng);
    case 'store_actions':
      return buildStoreActionsBlock(idx, rng);
    case 'recursive_record':
      return buildRecursiveRecordBlock(idx);
  }
}

/** Generates a valid, deterministic compositional `GeneratedProgram` from `seed`. */
export function generateProgram(seed: number, opts?: GenerateProgramOptions): GeneratedProgram {
  const rng = new SeededRng(seed);
  const pool = opts?.features !== undefined && opts.features.length > 0 ? opts.features : ALL_GENERATED_FEATURES;
  const maxBlocks = Math.max(1, Math.min(opts?.maxBlocks ?? pool.length, pool.length));
  const count = opts?.features !== undefined ? pool.length : rng.int(Math.min(4, maxBlocks), maxBlocks);
  const selected = opts?.features !== undefined ? [...pool] : rng.shuffle(pool).slice(0, count);
  const temporal = opts?.temporal ?? (rng.bool(0.35) ? 'temporal_api' : 'iso_string');
  const decimal = opts?.decimal ?? 'string';
  const blocks = selected.map((kind, idx) => buildBlock(kind, idx, rng, temporal));
  const areaName = opts?.areaName ?? `fuzz_${seed >>> 0}`;
  return { seed: seed >>> 0, areaName, codec: { temporal, decimal }, blocks };
}

/** Generates a deterministic batch of `count` valid programs starting from `baseSeed`. */
export function generateProgramBatch(count: number, baseSeed = 1001, opts?: GenerateProgramOptions): readonly GeneratedProgram[] {
  const out: GeneratedProgram[] = [];
  for (let i = 0; i < count; i++) out.push(generateProgram(baseSeed + i * 31, opts));
  return out;
}

/** Renders a `GeneratedProgram` into formatted `canon 0.9` source text. */
export function renderGeneratedProgram(prog: GeneratedProgram): string {
  const lines: string[] = ['canon 0.9', `area ${prog.areaName}`];
  const stateFields = prog.blocks.flatMap(b => b.stateFields ?? []);
  if (stateFields.length > 0) {
    lines.push('state {');
    for (const sf of stateFields) lines.push(`  ${sf}`);
    lines.push('}');
  }
  for (const block of prog.blocks) {
    for (const decl of block.decls) lines.push(renderDecl(decl));
  }
  return `${lines.join('\n')}\n`;
}

/** Generates minimal targeted invalid neighbors for all 7 required negative-gate classes. */
export function generateInvalidNeighbors(seed: number): readonly InvalidNeighborCase[] {
  const s = seed >>> 0;
  return [
    {
      kind: 'untagged_overlap_e312',
      areaName: `inv_e312_${s}`,
      codec: { temporal: 'iso_string', decimal: 'string' },
      expectedStaticError: 'E312',
      source: `canon 0.9\narea inv_e312_${s}\npub type BadOverlap = | ts_val { value: Timestamp } | str_val { value: String }\n  codec with { union_style: "untagged_exclusive", temporal: "iso_string" }\n`,
    },
    {
      kind: 'discriminator_collision_e315',
      areaName: `inv_e315_${s}`,
      codec: { temporal: 'iso_string', decimal: 'string' },
      expectedStaticError: 'E315',
      source: `canon 0.9\narea inv_e315_${s}\npub type BadDisc = | paid(Decimal(10, 2)) | free\n  codec with { tag_field: "kind", variants: { paid: { tag: "price", fields: ["kind"] } } }\n`,
    },
    {
      kind: 'ghost_effect_e320',
      areaName: `inv_e320_${s}`,
      codec: { temporal: 'iso_string', decimal: 'string' },
      expectedStaticError: 'E320',
      source: `canon 0.9\narea inv_e320_${s}\nstate {\n  var total: Int = 0\n  ghost var secret: Int = 0\n}\naction bad_ghost(v: Int) -> Int because "Effectful ghost." {\n  if next_seq(state.total) > 0 {\n    state.secret := v\n  }\n  return next(state.total)\n}\n`,
    },
    {
      kind: 'unbounded_decimal_fold_e329',
      areaName: `inv_e329_${s}`,
      codec: { temporal: 'iso_string', decimal: 'string' },
      expectedStaticError: 'E329',
      source: `canon 0.9\narea inv_e329_${s}\npub rule bad_fold(xs: List<Decimal(1, 0)>) -> Decimal(2, 0) because "Widening fold." = list_fold(xs, decimal_from_int(0, 0), fn(acc, x) => acc + x)\n`,
    },
    {
      kind: 'fold_widening_e205',
      areaName: `inv_e205_${s}`,
      codec: { temporal: 'iso_string', decimal: 'string' },
      expectedStaticError: 'E205',
      source: `canon 0.9\narea inv_e205_${s}\npub enum Role = admin | viewer\n  subset Admin = admin\nrule only_admin(a: Admin) -> Role because "Admin step." = a\npub rule bad_role_fold(xs: List<Role>, init: Admin) -> Role because "Unsafe fold." = list_fold(xs, init, fn(acc, x) => only_admin(acc))\n`,
    },
    {
      kind: 'duplicate_map_keys',
      areaName: `inv_mapdup_${s}`,
      codec: { temporal: 'iso_string', decimal: 'string' },
      source: `canon 0.9\narea inv_mapdup_${s}\npub type DecMap = Map<Decimal(6, 2), Int>\npub rule map_sz(m: DecMap) -> Int because "Map size." = size(keys(m))\n`,
      runtimeDecoderCase: {
        typeName: 'DecMap',
        invalidPayloads: [
          [
            ['1.00', 1],
            ['01.00', 2],
          ],
          [
            ['1.00', 1],
            ['1.00', 1],
          ],
        ],
      },
    },
    {
      kind: 'bad_offset_timestamp',
      areaName: `inv_ts_${s}`,
      codec: { temporal: 'iso_string', decimal: 'string' },
      source: `canon 0.9\narea inv_ts_${s}\npub record TsBox { ts: Timestamp }\npub rule ts_echo(x: Timestamp) -> Timestamp because "Echo." = x\n`,
      runtimeDecoderCase: {
        typeName: 'TsBox',
        invalidPayloads: [{ ts: '2026-01-01T00:00:00+0200' }, { ts: '2026-01-01T00:00:00' }, { ts: '2026-01-01T00:00:00+02' }],
      },
    },
  ];
}

function replaceBlock(prog: GeneratedProgram, idx: number, block: GeneratedBlock): GeneratedProgram {
  return { ...prog, blocks: prog.blocks.map((b, i) => (i === idx ? block : b)) };
}

function replaceDecl(prog: GeneratedProgram, bIdx: number, dIdx: number, decl: StructuredDecl): GeneratedProgram {
  const b = prog.blocks[bIdx]!;
  return replaceBlock(prog, bIdx, { ...b, decls: b.decls.map((d, i) => (i === dIdx ? decl : d)) });
}

/**
 * Deterministically shrinks `prog` while `predicate(candidate)` remains `true`.
 *
 * Multi-level delta-debugging:
 * 1. Chunked block removal (ddmin).
 * 2. Declaration removal within surviving blocks.
 * 3. Structural sub-element reduction: removable record fields, removable union
 *    variants, and removable action statements.
 */
export function shrinkGeneratedProgram(
  prog: GeneratedProgram,
  predicate: (candidate: GeneratedProgram) => boolean,
  maxSteps = 96,
): ShrinkResult {
  let current: GeneratedProgram = prog;
  let steps = 0;

  // Phase 1: chunked block removal.
  let chunkSize = Math.max(1, Math.floor(current.blocks.length / 2));
  while (chunkSize >= 1 && steps < maxSteps && current.blocks.length > 1) {
    let reduced = false;
    for (let start = 0; start < current.blocks.length && steps < maxSteps; start += chunkSize) {
      if (current.blocks.length <= 1) break;
      const nextBlocks = current.blocks.filter((_, idx) => idx < start || idx >= start + chunkSize);
      if (nextBlocks.length === 0) continue;
      steps++;
      const candidate: GeneratedProgram = { ...current, blocks: nextBlocks };
      if (predicate(candidate)) {
        current = candidate;
        reduced = true;
        break;
      }
    }
    if (!reduced) {
      if (chunkSize === 1) break;
      chunkSize = Math.max(1, Math.floor(chunkSize / 2));
    }
  }

  // Phase 2: drop trailing declarations in each surviving block.
  for (let bi = 0; bi < current.blocks.length && steps < maxSteps; bi++) {
    while (current.blocks[bi]!.decls.length > 1 && steps < maxSteps) {
      const curBlock = current.blocks[bi]!;
      steps++;
      const candidate = replaceBlock(current, bi, { ...curBlock, decls: curBlock.decls.slice(0, -1) });
      if (predicate(candidate)) current = candidate;
      else break;
    }
  }

  // Phase 3: shrink fields, variants, and statements inside structured declarations.
  for (let bi = 0; bi < current.blocks.length && steps < maxSteps; bi++) {
    const block = current.blocks[bi]!;
    for (let di = 0; di < block.decls.length && steps < maxSteps; di++) {
      let decl = current.blocks[bi]!.decls[di]!;
      if (decl.kind === 'record') {
        for (let fi = decl.fields.length - 1; fi >= 0 && steps < maxSteps; fi--) {
          if (!decl.fields[fi]!.removable) continue;
          steps++;
          const nextDecl: StructuredDecl = { ...decl, fields: decl.fields.filter((_, idx) => idx !== fi) };
          const candidate = replaceDecl(current, bi, di, nextDecl);
          if (predicate(candidate)) {
            current = candidate;
            decl = nextDecl;
          }
        }
      } else if (decl.kind === 'union') {
        for (let vi = decl.variants.length - 1; vi >= 0 && steps < maxSteps; vi--) {
          if (!decl.variants[vi]!.removable || decl.variants.length <= 2) continue;
          steps++;
          const nextDecl: StructuredDecl = { ...decl, variants: decl.variants.filter((_, idx) => idx !== vi) };
          const candidate = replaceDecl(current, bi, di, nextDecl);
          if (predicate(candidate)) {
            current = candidate;
            decl = nextDecl;
          }
        }
      } else if (decl.kind === 'action') {
        for (let si = decl.statements.length - 1; si >= 0 && steps < maxSteps; si--) {
          if (!decl.statements[si]!.removable) continue;
          steps++;
          const nextDecl: StructuredDecl = { ...decl, statements: decl.statements.filter((_, idx) => idx !== si) };
          const candidate = replaceDecl(current, bi, di, nextDecl);
          if (predicate(candidate)) {
            current = candidate;
            decl = nextDecl;
          }
        }
      }
    }
  }

  const keptIds = new Set(current.blocks.map(b => b.id));
  const removedBlockIds = prog.blocks.filter(b => !keptIds.has(b.id)).map(b => b.id);
  return { original: prog, shrunk: current, steps, removedBlockIds, source: renderGeneratedProgram(current) };
}

/** Writes a reproducible minimized failure artifact under `/tmp/canon-consolidation-artifacts/fuzz-failures/`. */
export function writeFuzzFailureArtifact(input: FuzzFailureArtifactInput): string {
  const outDir = input.outDir ?? FUZZ_ARTIFACTS_DIR;
  mkdirSync(outDir, { recursive: true });
  const safeLabel = input.label.replace(/[^A-Za-z0-9_-]+/g, '_');
  const base = join(outDir, `seed-${input.seed}-${safeLabel}`);
  writeFileSync(`${base}.canon`, input.shrunk.source, 'utf8');
  const jsonPath = `${base}.json`;
  writeFileSync(
    jsonPath,
    `${JSON.stringify(
      {
        seed: input.seed,
        label: input.label,
        error: input.error,
        areaName: input.shrunk.shrunk.areaName,
        steps: input.shrunk.steps,
        originalBlockIds: input.shrunk.original.blocks.map(b => b.id),
        keptBlockIds: input.shrunk.shrunk.blocks.map(b => b.id),
        removedBlockIds: input.shrunk.removedBlockIds,
        sourcePath: `${base}.canon`,
        ...(input.details !== undefined ? { details: input.details } : {}),
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  return jsonPath;
}
