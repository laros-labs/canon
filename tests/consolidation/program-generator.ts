/**
 * Deterministic seeded random-program generator, invalid-neighbor generator,
 * and delta-debugging shrinker for Canon 0.9 differential fuzzing (Track T6).
 *
 * Zero external dependencies. Writes reproducible failure artifacts under
 * `/tmp/canon-consolidation-artifacts/fuzz-failures/`.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CodecOptions } from '../../src/core/config-codec.ts';

export const FUZZ_ARTIFACTS_DIR = '/tmp/canon-consolidation-artifacts/fuzz-failures';

export type GeneratedFeatureKind =
  | 'enum_set'
  | 'named_union'
  | 'positional_union'
  | 'untagged_union'
  | 'record_defaults'
  | 'decimal_fold'
  | 'interval'
  | 'map'
  | 'choose_action'
  | 'ghost'
  | 'recursive_record';

export const ALL_GENERATED_FEATURES: readonly GeneratedFeatureKind[] = Object.freeze([
  'enum_set',
  'named_union',
  'positional_union',
  'untagged_union',
  'record_defaults',
  'decimal_fold',
  'interval',
  'map',
  'choose_action',
  'ghost',
  'recursive_record',
]);

export interface GeneratedBlock {
  readonly id: string;
  readonly kind: GeneratedFeatureKind;
  readonly decls: readonly string[];
  readonly stateFields?: readonly string[];
  readonly extraCodec?: Readonly<Record<string, unknown>>;
  readonly payloadSamples?: readonly unknown[];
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
  readonly runtimeDecoderCase?: {
    readonly typeName: string;
    readonly invalidPayloads: readonly unknown[];
  };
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

function buildBlock(kind: GeneratedFeatureKind, idx: number, rng: SeededRng): GeneratedBlock {
  const id = `${kind}_${idx}`;
  switch (kind) {
    case 'enum_set': {
      const en = `Pri${idx}`;
      const sub = `HiPri${idx}`;
      return {
        id,
        kind,
        decls: [
          `pub enum ${en} = z_first | m_mid | a_last\n  subset ${sub} = z_first | a_last`,
          `pub rule order_set_${idx}(xs: List<${en}>) -> List<${en}> because "Declaration order." = to_list(to_set(xs))`,
          `pub rule inter_set_${idx}(a: Set<${en}>, b: Set<${en}>) -> List<${en}> because "Intersection order." = to_list(a inter b)`,
          `pub rule diff_set_${idx}(a: Set<${en}>, b: Set<${en}>) -> List<${en}> because "Difference order." = to_list(a diff b)`,
        ],
      };
    }
    case 'named_union': {
      const un = `Cmd${idx}`;
      const str = rng.pick(['abc', 'hello', 'canon']);
      return {
        id,
        kind,
        decls: [
          `pub type ${un} = | fetch { target_id: String, count: Int = len("${str}") } | ping`,
          `pub rule cmd_target_${idx}(c: ${un}) -> String because "Project named field." = match c { | fetch { target_id: let t, count: _ } => t | ping => "none" }`,
        ],
      };
    }
    case 'positional_union': {
      const un = `Price${idx}`;
      return {
        id,
        kind,
        decls: [
          `pub type ${un} = | paid(Decimal(10, 2)) | free\n  codec with { tag_field: "kind", variants: { paid: { tag: "price", fields: ["amount"] } } }`,
          `pub rule price_tag_${idx}(p: ${un}) -> Bool because "Check paid." = match p { | paid(_) => true | free => false }`,
        ],
      };
    }
    case 'untagged_union': {
      const un = `Alt${idx}`;
      return {
        id,
        kind,
        decls: [
          `pub type ${un} = | num { amount: Int } | txt { label: String }\n  codec with { union_style: "untagged_exclusive" }`,
          `pub rule alt_is_num_${idx}(a: ${un}) -> Bool because "Check numeric." = match a { | num { amount: _ } => true | txt { label: _ } => false }`,
        ],
      };
    }
    case 'record_defaults': {
      const rn = `RecDef${idx}`;
      const negScale = rng.pick(['-1.25', '-0.50', '-9.99']);
      const a = rng.int(2, 9);
      const b = rng.int(1, 5);
      return {
        id,
        kind,
        decls: [
          `pub type ${rn} = | item { label: String = "ok", n: Int = len("abc") + ${a} - ${b}, neg: Decimal(6, 2) = ${negScale} }`,
          `pub rule rec_n_${idx}(r: ${rn}) -> Int because "Read n." = match r { | item { label: _, n: let v, neg: _ } => v }`,
        ],
      };
    }
    case 'decimal_fold': {
      return {
        id,
        kind,
        decls: [
          `pub rule dec_sum_${idx}(xs: List<Decimal(10, 2)>) -> Decimal(38, 2) because "Exact decimal sum." = sum(xs)`,
          `pub rule dec_fold_closed_${idx}(xs: List<Decimal(6, 2)>, init: Decimal(6, 2)) -> Decimal(6, 2) because "Bounded fold." = list_fold(xs, init, fn(acc, x) => match fit_decimal(acc + x, 6, 2) { | ok(let v) => v | err(_) => acc })`,
        ],
      };
    }
    case 'interval': {
      const rn = `Win${idx}`;
      return {
        id,
        kind,
        decls: [
          `pub record ${rn} { int_iv: Interval<Int>, dur_iv: Interval<Duration>, ts_iv: Interval<Timestamp> }`,
          `pub rule win_ok_${idx}(w: ${rn}) -> Bool because "Interval present." = true`,
        ],
      };
    }
    case 'map': {
      const sk = `StrMap${idx}`;
      const dk = `DecMap${idx}`;
      const tk = `TsMap${idx}`;
      const ck = `PairMap${idx}`;
      return {
        id,
        kind,
        decls: [
          `pub type ${sk} = Map<String, Int>`,
          `pub type ${dk} = Map<Decimal(10, 2), Int>`,
          `pub type ${tk} = Map<Timestamp, Int>`,
          `pub type ${ck} = Map<(Int, String), Int>`,
          `pub rule map_size_${idx}(m: ${sk}) -> Int because "Map cardinality." = size(keys(m))`,
        ],
      };
    }
    case 'choose_action': {
      const sf = `cands_${idx}`;
      const picked = `picked_${idx}`;
      return {
        id,
        kind,
        stateFields: [`var ${sf}: Set<Int> = {3, 1, 2}`, `var ${picked}: Int = 0`],
        decls: [
          `action pick_item_${idx}() because "Select canonical item." {\n  let p = choose x in state.${sf} where x > 0\n  state.${picked} := p\n}`,
        ],
      };
    }
    case 'ghost': {
      const sf = `secret_${idx}`;
      return {
        id,
        kind,
        stateFields: [`ghost var ${sf}: Int = 0`],
        decls: [
          `action note_ghost_${idx}(v: Int) because "Pure ghost write." {\n  state.${sf} := v\n}`,
        ],
      };
    }
    case 'recursive_record': {
      const tn = `TreeNode${idx}`;
      return {
        id,
        kind,
        decls: [
          `pub rec record ${tn} depth 2 { label: String, children: List<${tn}> }`,
          `pub rule tree_label_${idx}(t: ${tn}) -> String because "Root label." = t.label`,
        ],
      };
    }
  }
}

/** Generates a valid, deterministic `GeneratedProgram` from `seed`. */
export function generateProgram(seed: number, opts?: GenerateProgramOptions): GeneratedProgram {
  const rng = new SeededRng(seed);
  const pool = opts?.features !== undefined && opts.features.length > 0 ? opts.features : ALL_GENERATED_FEATURES;
  const maxBlocks = Math.max(1, Math.min(opts?.maxBlocks ?? pool.length, pool.length));
  const count = opts?.features !== undefined ? pool.length : rng.int(Math.min(3, maxBlocks), maxBlocks);
  const selected = opts?.features !== undefined ? [...pool] : rng.shuffle(pool).slice(0, count);
  const blocks = selected.map((kind, idx) => buildBlock(kind, idx, rng));
  const areaName = opts?.areaName ?? `fuzz_${seed >>> 0}`;
  const codec: CodecOptions = {
    temporal: opts?.temporal ?? 'iso_string',
    decimal: opts?.decimal ?? 'string',
  };
  return { seed: seed >>> 0, areaName, codec, blocks };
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
    for (const decl of block.decls) lines.push(decl);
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
          [['1.00', 1], ['01.00', 2]],
          [['1.00', 1], ['1.00', 1]],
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
        invalidPayloads: [
          { ts: '2026-01-01T00:00:00+0200' },
          { ts: '2026-01-01T00:00:00' },
          { ts: '2026-01-01T00:00:00+02' },
        ],
      },
    },
  ];
}

/**
 * Deterministically shrinks `prog` while `predicate(candidate)` remains `true`.
 *
 * Uses chunked delta-debugging followed by single-block removal and line-level
 * declaration simplification within surviving blocks.
 */
export function shrinkGeneratedProgram(
  prog: GeneratedProgram,
  predicate: (candidate: GeneratedProgram) => boolean,
  maxSteps = 64,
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

  // Phase 2: simplify multi-decl blocks by dropping trailing helper decls if still failing.
  for (let i = 0; i < current.blocks.length && steps < maxSteps; i++) {
    const b = current.blocks[i]!;
    while (b.decls.length > 1 && steps < maxSteps) {
      const curBlock = current.blocks[i]!;
      if (curBlock.decls.length <= 1) break;
      steps++;
      const trimmed: GeneratedBlock = { ...curBlock, decls: curBlock.decls.slice(0, -1) };
      const nextBlocks = current.blocks.map((item, idx) => (idx === i ? trimmed : item));
      const candidate: GeneratedProgram = { ...current, blocks: nextBlocks };
      if (predicate(candidate)) current = candidate;
      else break;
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
