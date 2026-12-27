/**
 * Canon `rust-oracle` emitter (`<area>.oracle.canon.rs`).
 *
 * Emits 100% `std`-only Edition 2024 property-test oracle modules using a seeded
 * `CanonRng` (`SplitMix64`) PRNG, deterministic shrinkers, pre/post/temporal world
 * snapshot evaluators, Maranget obligation taggers, and `WireValue` JSON witnesses.
 * Zero `proptest`, zero external crates.
 */

import { findMultiCreateAction } from '../../core/adapter-step.ts';
import type { CanonEmitter, EmitContext, EmittedFile } from '../../core/emitter.ts';
import { isExternalArea, type AreaEnv, type ProgramEnv } from '../../core/env.ts';
import { getOrLowerArea, lowerProgram } from '../../core/ir/lower.ts';
import { irExprUsesTemporalOrStateRefs } from '../../core/ir/temporal.ts';
import { buildNameTables } from '../../core/ir/name-tables.ts';
import type { IrArea } from '../../core/ir/types.ts';
import { analyzeLawAntecedent } from '../../core/law-coverage.ts';
import { extractAreaLawObligations } from '../../core/law-obligations.ts';
import { rsSnakeName, type RsCompileContext } from './codegen/context.ts';
import { emitRustOracleDiagnose } from './codegen/laws-diagnose.ts';
import { emitRustViewSafetyProbes } from './codegen/v010-emit.ts';
import { compileLawOracleBlock, compileLawReplayArm, collectRuleOracleEnums, emitOracleEnumDecls } from './codegen/laws-generators.ts';
import { emitRustRules } from './codegen/rules.ts';
import { emitRustOracleStrategies } from './codegen/laws-strategies.ts';
import { emitRustOracleWorlds } from './codegen/laws-worlds.ts';
import { readRsCodegenOpts, rsAreaFilePath, rsModName } from './codegen/store-context.ts';

export const DEFAULT_RS_ORACLE_FILE_SUFFIX = '.oracle.canon.rs';

export interface RsOracleCodegenOptions {
  readonly out_dir?: string;
  readonly file_suffix?: string;
  readonly areas?: Readonly<Record<string, string>>;
  readonly default_runs?: number;
  readonly default_seed?: number;
}

/** Generates the 100% `std`-only Rust Edition 2024 `<area>.oracle.canon.rs` source string. */
export function generateRustOracleCode(area: AreaEnv, program: ProgramEnv, opts?: RsOracleCodegenOptions): string {
  const irArea: IrArea = getOrLowerArea(area, program);
  const defaultRuns = opts?.default_runs ?? 100;
  const defaultSeed = opts?.default_seed ?? 42;
  const lawNames = irArea.laws.map(l => l.name);
  const invNames = irArea.invariants.map(i => i.name);
  const actionNames = irArea.actions.map(a => a.name);
  const queryNames = irArea.queries.map(q => q.name);
  const obligations = extractAreaLawObligations(area, program);
  const obligationIds = obligations.map(o => o.id);
  const antecedentCounts = irArea.laws.map(l => analyzeLawAntecedent(l, area.areaName)?.conjuncts.length ?? 0);
  const temporalLawNames = irArea.laws.filter(l => irExprUsesTemporalOrStateRefs(l.body)).map(l => l.name);
  const multiCreateAction = findMultiCreateAction(area, program);

  const lines: string[] = [
    `//! Canon Rust Edition 2024 std-only oracle for area \`${area.areaName}\`.`,
    '//! 100% std-only, zero external crates — compiles with bare `rustc --edition 2024 -D warnings`.',
    '',
    '#![forbid(unsafe_code)]',
    '#![allow(dead_code, unused_imports, unused_variables, unused_parens, non_camel_case_types)]',
    '',
    'use std::collections::{BTreeMap, BTreeSet};',
    'use super::_runtime::{CanonDecimal, CanonDuration, CanonInterval, CanonRoundingMode, CanonTimestamp, WireValue, bytes_concat, bytes_decode_base64, bytes_encode_base64, bytes_from_hex, bytes_slice, bytes_to_hex};',
    '',
    `pub const AREA_NAME: &str = ${JSON.stringify(area.areaName)};`,
    `pub const DEFAULT_RUNS: u64 = ${defaultRuns};`,
    `pub const DEFAULT_SEED: u64 = ${defaultSeed};`,
    `pub const LAW_NAMES: &[&str] = &[${lawNames.map(n => JSON.stringify(n)).join(', ')}];`,
    `pub const INVARIANT_NAMES: &[&str] = &[${invNames.map(n => JSON.stringify(n)).join(', ')}];`,
    `pub const ACTION_NAMES: &[&str] = &[${actionNames.map(n => JSON.stringify(n)).join(', ')}];`,
    `pub const QUERY_NAMES: &[&str] = &[${queryNames.map(n => JSON.stringify(n)).join(', ')}];`,
    `pub const LAW_OBLIGATION_IDS: &[&str] = &[${obligationIds.map(id => JSON.stringify(id)).join(', ')}];`,
    `pub const LAW_ANTECEDENT_COUNTS: &[usize] = &[${antecedentCounts.join(', ')}];`,
    `pub const TEMPORAL_LAW_NAMES: &[&str] = &[${temporalLawNames.map(n => JSON.stringify(n)).join(', ')}];`,
    `pub const MULTI_CREATE_ACTION: Option<&str> = ${multiCreateAction ? `Some(${JSON.stringify(multiCreateAction.actionName)})` : 'None'};`,
    '',
  ];

  lines.push(...emitRustOracleStrategies());
  lines.push(...emitRustOracleWorlds());
  lines.push(...emitRustOracleDiagnose());
  lines.push(...emitRustViewSafetyProbes(irArea));

  const nameTables = buildNameTables(area, program, irArea);
  const exprCtx: RsCompileContext = {
    program,
    area,
    areaName: area.areaName,
    rustModName: rsModName(area.areaName),
    config: {},
    codec: {},
    activeFeatures: new Set(['oracle']),
    runtimeModPath: 'super::_runtime',
    areaImportPaths: new Map(),
    pubOnlyActive: false,
    hasGhostEntity: false,
    hasGhostState: false,
    requiresGhostWitnesses: false,
    usedRuntimeHelpers: new Set(),
    escapedIdents: new Map(),
    rsNameByKey: nameTables.tsNameByKey,
    ruleFnByKey: new Map(),
    isReaderByKey: new Map(),
    recursiveTypes: new Set(),
    recursiveEdgeKeys: new Set(),
    vars: new Map(),
    varTypes: new Map(),
    tmpCounter: { value: 0 },
    stripGhost: true,
    areaPrefix: '',
    intType: 'i64',
    usedNames: new Set(),
  };

  const oracleEnums = new Map<string, { readonly rsName: string; readonly members: readonly string[] }>();
  const usedPureRules = new Set<string>();
  const lawBlocks: string[] = [];
  const replayArms: string[] = [];
  for (const law of irArea.laws) {
    const ob = obligations.find(o => o.law === law.name);
    const obId = ob?.id ?? `${area.areaName}::${law.name}`;
    const block = compileLawOracleBlock(law, area, irArea, obId, exprCtx, program, oracleEnums, usedPureRules);
    const rArm = compileLawReplayArm(law, area, irArea, exprCtx, program, oracleEnums, usedPureRules);
    if (rArm !== null) replayArms.push(...rArm);
    if (block !== null) {
      lawBlocks.push(...block);
    } else {
      lawBlocks.push(
        `    records.push(WireValue::Object(vec![`,
        `        (String::from("id"), WireValue::Str(String::from(${JSON.stringify(obId)}))),`,
        `        (String::from("law"), WireValue::Str(String::from(${JSON.stringify(law.name)}))),`,
        `        (String::from("status"), WireValue::Str(String::from("ob_unsupported"))),`,
        `        (String::from("guardHits"), WireValue::Int(0)),`,
        `    ]));`,
      );
    }
  }
  const rulesToEmit =
    usedPureRules.size > 0
      ? irArea.rules
          .filter(r => usedPureRules.has(r.name))
          .map(irRule => {
            collectRuleOracleEnums(irRule, exprCtx, program, oracleEnums);
            return { irRule, fnName: rsSnakeName(irRule.name), exportedName: null };
          })
      : [];
  lines.push(...emitOracleEnumDecls(oracleEnums));
  // Emit local pure rule helpers referenced by compiled pure laws so `law dbl_even { dbl(x) == x * 2 }` executes live.
  if (rulesToEmit.length > 0) {
    emitRustRules(lines, rulesToEmit, exprCtx, rsModName(area.areaName));
  }

  // Emit real compiled-Rust witness replay dispatcher (used by `--replay-witnesses`).
  lines.push(
    '/// Dispatches a supplied witness trace directly to the compiled Rust law evaluator.',
    'pub fn replay_law_witness(law_name: &str, input: &WireValue, _steps: &[WireValue]) -> Result<(), String> {',
    '    match law_name {',
    ...replayArms,
    '        _ => Err(format!("no compiled replay evaluator for law \'{law_name}\'")),',
    '    }',
    '}',
    '',
  );

  // Gate #8 2-safety checks are reported honestly (`ob_unsupported` in standalone oracle without `<area>.canon.rs`).
  for (const view of (irArea.views ?? []).filter(v => v.isPub)) {
    const obId = `${area.areaName}::view_2safety::${view.name}`;
    lawBlocks.push(
      '    records.push(WireValue::Object(vec![',
      `        (String::from("id"), WireValue::Str(String::from(${JSON.stringify(obId)}))),`,
      `        (String::from("law"), WireValue::Str(String::from(${JSON.stringify(`view_2safety::${view.name}`)}))),`,
      '        (String::from("status"), WireValue::Str(String::from("ob_unsupported"))),',
      '        (String::from("guardHits"), WireValue::Int(0)),',
      '    ]));',
    );
  }

  // Compile each law into a real standalone Rust probe (never fakes `Ok(true)`).
  // Supported pure expressions evaluate their actual antecedent guard & consequence;
  // unsupported constructs honestly report `ObligationStatus::Unsupported`.
  lines.push(
    '/// Evaluates one law probe honestly with seeded `CanonRng` and panic containment.',
    '#[must_use]',
    'pub fn run_oracle_summary(seed: u64, runs: u64) -> WireValue {',
    '    #[allow(unused_mut)]',
    '    let mut records: Vec<WireValue> = Vec::new();',
    '    #[allow(unused_mut)]',
    '    let mut witnesses: Vec<WireValue> = Vec::new();',
    '    #[allow(unused_mut)]',
    '    let mut rng_idx: u64 = 0;',
    '    let _ = rng_idx;',
    ...lawBlocks,
  );
  lines.push(
    '    WireValue::Object(vec![',
    '        (String::from("area"), WireValue::Str(String::from(AREA_NAME))),',
    '        (String::from("seed"), WireValue::Int(seed as i128)),',
    '        (String::from("runs"), WireValue::Int(runs as i128)),',
    '        (String::from("obligations"), WireValue::Array(records)),',
    '        (String::from("witnesses"), WireValue::Array(witnesses)),',
    '    ])',
    '}',
    '',
  );

  // Per-area helper metadata consts for quick Rust harness introspection
  lines.push(
    `pub const ORACLE_MODULE_NAME: &str = ${JSON.stringify(`${rsModName(area.areaName)}_oracle`)};`,
    '',
  );
  return lines.join('\n');
}

/** Built-in Canon emitter producing 100% `std`-only Rust Edition 2024 oracle modules (`rs-oracle`). */
export const rustOracleEmitter: CanonEmitter = {
  id: 'rs-oracle',
  aliases: ['rust-oracle', 'rs-laws'],
  description: 'Rust Edition 2024 std-only property-test oracle with seeded SplitMix64 RNG and deterministic shrinker',
  emitArea(ctx: EmitContext): readonly EmittedFile[] {
    const cfg = readRsCodegenOpts<RsOracleCodegenOptions>(ctx.options);
    const suffix = cfg.file_suffix ?? DEFAULT_RS_ORACLE_FILE_SUFFIX;
    const outDir = cfg.areas?.[ctx.area.areaName] ?? cfg.out_dir ?? '';
    return [
      {
        path: rsAreaFilePath(outDir, ctx.area.areaName, suffix),
        content: generateRustOracleCode(ctx.area, ctx.program, cfg),
      },
    ];
  },
  emitProgram(program: ProgramEnv, options?: Readonly<Record<string, unknown>>): readonly EmittedFile[] {
    const cfg = readRsCodegenOpts<RsOracleCodegenOptions>(options);
    const suffix = cfg.file_suffix ?? DEFAULT_RS_ORACLE_FILE_SUFFIX;
    const fallbackOutDir = typeof options?.defaultOutDir === 'string' ? options.defaultOutDir : '';
    const defaultDir = cfg.out_dir ?? fallbackOutDir;
    lowerProgram(program);
    const files: EmittedFile[] = [];
    for (const area of program.areaOrder) {
      if (isExternalArea(area)) continue;
      const dir = cfg.areas?.[area.areaName] ?? defaultDir;
      files.push({
        path: rsAreaFilePath(dir, area.areaName, suffix),
        content: generateRustOracleCode(area, program, cfg),
      });
    }
    return files;
  },
};
