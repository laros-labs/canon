/**
 * Rust Edition 2024 `serde` companion emitter (`<area>.serde.canon.rs`).
 *
 * Sole Rust feature requiring `serde` + `serde_json`. Strictly isolated from
 * pure `std`-only `<area>.canon.rs` (Option A): delegates all validation to
 * `from_wire_*` / `to_wire_*` / `wf_*` via `WireValue` visitor bridge so G5
 * decoder closure, F14 duplicate keys, F15 defaults/null, F16 duration, and
 * F17 strict RFC-3339 timestamps hold identically across `app` and `serde`.
 */

import { disambiguateAppContractTypeNames, pascalAreaName } from '../../core/app-codec.ts';
import type { CodecOptions } from '../../core/config-codec.ts';
import type { CanonEmitter, EmitContext, EmittedFile } from '../../core/emitter.ts';
import { isExternalArea, type AreaEnv, type ProgramEnv } from '../../core/env.ts';
import { lowerProgram } from '../../core/ir/lower.ts';
import { buildNameTables, type OrderedTypeEntry } from '../../core/ir/name-tables.ts';
import type { WirePlan } from '../../core/ir/plan-types.ts';
import { stripGhostIr } from '../../core/ir/strip-ghost.ts';
import { resolveWirePlan } from '../../core/ir/wire-plan/index.ts';
import { joinDir } from '../../core/target.ts';
import { rsWireItemExported } from './canon_rust.rules.canon.ts';
import { rsAreaFileStem, rsModuleName, rsPascalName, rsSnakeName, type RustFamilyCodegenConfig } from './codegen/context.ts';
import { RUST_KEYWORDS } from './codegen/context.ts';
import { buildRsCodecStemMap, buildRsMappedDepPlan } from './codegen/dep-links.ts';
import { emitSerdePreamble, emitSerdeWireBridge } from './codegen/serde-modular.ts';
import { emitSerdeTypeCodecs } from './codegen/serde-types.ts';

export interface RustSerdeEmitOptions {
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
  readonly codec?: CodecOptions;
  readonly config?: RustFamilyCodegenConfig;
  readonly outDir?: string;
  readonly runtimeModPath?: string;
  readonly appModPath?: string;
  readonly wirePlan?: WirePlan;
}

/** Generates `<area>.serde.canon.rs` for one area. */
export function generateRustSerdeCode(opts: RustSerdeEmitOptions): string {
  const { area, program } = opts;
  const cfg = opts.config ?? {};
  const wirePlan = opts.wirePlan ?? resolveWirePlan(area, program, opts.codec, 'rust');
  const wireErrors = wirePlan.diagnostics ?? [];
  if (wireErrors.length > 0) {
    throw new Error(wireErrors.map(d => `${d.code}: ${d.message}`).join('; '));
  }
  const irArea = stripGhostIr(lowerProgram(program)).areas.get(area.areaName)!;
  const tables = buildNameTables(area, program, irArea, RUST_KEYWORDS);
  const disambig = disambiguateAppContractTypeNames(
    tables.orderedTypes,
    new Set<string>(['DecodeError', 'DecodeResult', 'WireValue', `${pascalAreaName(area.areaName)}State`]),
  );
  const pubOnlyActive = cfg.pub_only === true || cfg.exports === 'pub_only';
  const wireOnly = cfg.wire_only === true;
  const areaHasPub = disambig.orderedTypes.some(td => td.exported);
  const rsNameByKey = new Map<string, string>(disambig.nameByKey);
  const codecStemByKey = buildRsCodecStemMap(disambig.orderedTypes, rsNameByKey, area.areaName);
  const depPlan = buildRsMappedDepPlan(
    area,
    program,
    disambig.orderedTypes,
    rsNameByKey,
    codecStemByKey,
    [],
    [],
    cfg.imports,
  );

  const runtimeModPath = opts.runtimeModPath ?? 'super::_runtime';
  const appModPath = opts.appModPath ?? `super::${rsModuleName(area.areaName)}`;
  const visForEntry = (td: OrderedTypeEntry): string =>
    rsWireItemExported(wireOnly, pubOnlyActive, areaHasPub, td.exported, true) ? 'pub ' : 'pub(crate) ';

  const lines: string[] = [];
  emitSerdePreamble(lines, area.areaName, runtimeModPath, appModPath);
  if (depPlan.serdeUseLines.length > 0) lines.push(...depPlan.serdeUseLines, '');
  if (wirePlan.resolvedDefaults.length > 0) {
    lines.push(`/// Count of Core-evaluated closed defaults enforced by this module (G7/F15).`);
    lines.push(`pub const CLOSED_DEFAULT_COUNT: usize = ${wirePlan.resolvedDefaults.length};`, '');
  }
  emitSerdeWireBridge(lines);
  const viewTypeKeys = new Set((irArea.views ?? []).map(v => `${v.area}::${v.name}`));
  emitSerdeTypeCodecs(lines, disambig.orderedTypes, rsNameByKey, visForEntry, codecStemByKey, depPlan.externalTypeKeys, viewTypeKeys);
  // Full serde Serialize/Deserialize + Serde<ViewName> wrappers delegating to to_wire_<view>/from_wire_<view>.
  for (const view of irArea.views ?? []) {
    const vVis = view.isPub ? 'pub ' : 'pub(crate) ';
    const vStruct = rsNameByKey.get(`${view.area}::${view.name}`) ?? rsPascalName(view.name);
    const vSnake = rsSnakeName(view.name);
    const vWrapper = `Serde${vStruct.replace(/^r#/, '')}`;
    lines.push(
      `${vVis}fn serialize_${vSnake}<S: Serializer>(v: &${vStruct}, s: S) -> Result<S::Ok, S::Error> {`,
      `    let w = to_wire_${vSnake}(v);`,
      '    _serialize_wire(&w, s)',
      '}',
      `${vVis}fn deserialize_${vSnake}<'de, D: Deserializer<'de>>(d: D) -> Result<${vStruct}, D::Error> {`,
      '    let w = deserialize_wire_value(d)?;',
      `    from_wire_${vSnake}(&w, "$").map_err(de::Error::custom)`,
      '}',
      '#[derive(Debug, Clone, PartialEq)]',
      `${vVis}struct ${vWrapper}(pub ${vStruct});`,
      `impl Serialize for ${vWrapper} {`,
      `    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> { serialize_${vSnake}(&self.0, s) }`,
      '}',
      `impl<'de> Deserialize<'de> for ${vWrapper} {`,
      `    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> { deserialize_${vSnake}(d).map(Self) }`,
      '}',
      `${vVis}fn to_serde_json_${vSnake}(v: &${vStruct}) -> Result<String, serde_json::Error> {`,
      `    Ok(to_json_${vSnake}(v))`,
      '}',
      `${vVis}fn from_serde_json_${vSnake}(input: &str) -> Result<${vStruct}, serde_json::Error> {`,
      `    serde_json::from_str::<${vWrapper}>(input).map(|w| w.0)`,
      '}',
      '',
    );
  }
  return lines.join('\n');
}

/** Generates `<area>.serde.canon.rs` files for all areas in `program`. */
export function generateRustSerdeFiles(
  program: ProgramEnv,
  config?: RustFamilyCodegenConfig,
  outDir?: string,
): readonly EmittedFile[] {
  const suffix = config?.serde_file_suffix ?? '.serde.canon.rs';
  const baseDir = outDir ?? config?.out_dir ?? '';
  return program.areaOrder.filter(a => !isExternalArea(a)).map(area => {
    const dir = config?.areas?.[area.areaName] ?? baseDir;
    const stem = rsAreaFileStem(area.areaName);
    return {
      path: joinDir(dir, `${stem}${suffix}`),
      content: generateRustSerdeCode({ area, program, config, outDir: dir }),
    };
  });
}

/** Built-in Canon emitter producing `<area>.serde.canon.rs` (`rust-serde`). */
export const rustSerdeEmitter: CanonEmitter = {
  id: 'rust-serde',
  aliases: ['rs-serde'],
  description: 'Rust Edition 2024 serde/serde_json codecs delegating to verified WireValue validators',
  emitArea(ctx: EmitContext): readonly EmittedFile[] {
    const opts = (ctx.options ?? {}) as Readonly<Record<string, unknown>>;
    const cfg = opts.codegen as RustFamilyCodegenConfig | undefined;
    const suffix = cfg?.serde_file_suffix ?? '.serde.canon.rs';
    const stem = rsAreaFileStem(ctx.area.areaName);
    return [
      {
        path: `${stem}${suffix}`,
        content: generateRustSerdeCode({ area: ctx.area, program: ctx.program, config: cfg }),
      },
    ];
  },
};
