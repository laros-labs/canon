/**
 * Pure `std`-only Rust Edition 2024 `app` feature emitter (`<area>.canon.rs`).
 *
 * Strictly isolated from companion features (`serde`, `store`, `oracle`, `adapter`):
 * pure `app` bytes are identical regardless of companion feature flags or ordering.
 */

import { disambiguateAppContractTypeNames, pascalAreaName, resolveAreaAppCodec } from '../../core/app-codec.ts';
import type { CodecOptions } from '../../core/config-codec.ts';
import type { CanonEmitter, EmitContext, EmittedFile } from '../../core/emitter.ts';
import type { AreaEnv, ProgramEnv } from '../../core/env.ts';
import { lowerProgram } from '../../core/ir/lower.ts';
import { buildNameTables, type OrderedTypeEntry } from '../../core/ir/name-tables.ts';
import { lowerExecution } from '../../core/ir/plan-execution.ts';
import type { WirePlan } from '../../core/ir/plan-types.ts';
import { stripGhostIr } from '../../core/ir/strip-ghost.ts';
import { resolveWirePlan } from '../../core/ir/wire-plan/index.ts';
import type { SemType } from '../../core/types.ts';
import { rsWireItemExported } from './canon_rust.rules.canon.ts';
import { emitRustStateAndActions } from './codegen/actions.ts';
import { emitRustWireCodecs } from './codegen/app-codec.ts';
import { emitRustJsonHelpers } from './codegen/app-codec-json.ts';
import { emitRustAppContracts } from './codegen/app-contracts.ts';
import { emitRustModularFiles } from './codegen/app-modular.ts';
import { buildRsCodecStemMap, buildRsMappedDepPlan, collectRsRuntimeHelpersFromType } from './codegen/dep-links.ts';
import {
  RUST_KEYWORDS,
  rsAreaFileStem,
  rsBuildVariantMap,
  rsIntType,
  rsModuleName,
  type RsCompileContext,
  type RustFamilyCodegenConfig,
} from './codegen/context.ts';
import { emitRustPreamble } from './codegen/preamble.ts';
import { emitRustRefinementValidators } from './codegen/refinements.ts';
import { emitRustQueries, emitRustRules } from './codegen/rules.ts';
import { emitRustRuntimeBlocks } from './codegen/runtime-v09.ts';
import { collectAnonRecords, emitAnonRecordDecls } from './codegen/types-anon.ts';
import { emitRustTypeDecls, findRecursiveTypes, rsType, typeSupportsOrd } from './codegen/types-state.ts';

function joinDir(dir: string, file: string): string {
  const clean = dir.replace(/\/+$/, '');
  return clean.length > 0 ? `${clean}/${file}` : file;
}

export interface RustAppEmitOptions {
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
  readonly codec?: CodecOptions;
  readonly config?: RustFamilyCodegenConfig;
  readonly runtimeModPath?: string;
  readonly outDir?: string;
  readonly skipRuntimeShake?: boolean;
  readonly wirePlan?: WirePlan;
}

const RUST_APP_RESERVED = [
  'DecodeError',
  'DecodeResult',
  'WireValue',
  'CanonDecimal',
  'CanonTimestamp',
  'CanonDuration',
  'CanonInterval',
  'CanonRng',
  'ActionInput',
  'ActionOutcome',
  'QueryInput',
  'QueryOutcome',
  'StepOutcome',
  'Vec',
  'Box',
  'BTreeMap',
  'BTreeSet',
  'Option',
  'Result',
  'String',
] as const;

/** Generates the pure `app` Rust Edition 2024 source files (and collects used runtime helpers). */
export function generateRustAppFiles(opts: RustAppEmitOptions): {
  readonly files: readonly EmittedFile[];
  readonly usedRuntimeHelpers: ReadonlySet<string>;
} {
  const { area, program } = opts;
  const cfg = opts.config ?? {};
  const manifestCodec = opts.codec;
  const meta = resolveAreaAppCodec(area, manifestCodec, 'rust', program);
  const execPlan = lowerExecution(area, program);
  const wirePlan = opts.wirePlan ?? resolveWirePlan(area, program, manifestCodec, 'rust');
  const irArea = stripGhostIr(lowerProgram(program)).areas.get(area.areaName)!;
  const tables = buildNameTables(area, program, irArea, RUST_KEYWORDS);
  const areaPascal = pascalAreaName(area.areaName);
  const disambig = disambiguateAppContractTypeNames(
    tables.orderedTypes,
    new Set<string>([...RUST_APP_RESERVED, `${areaPascal}State`]),
  );
  const orderedTypes = disambig.orderedTypes;
  const { recursiveTypes, recursiveEdgeKeys } = findRecursiveTypes(orderedTypes);
  const pubOnlyActive = cfg.pub_only === true || cfg.exports === 'pub_only';
  const isInlineRuntime = cfg.runtime === 'inline';
  const runtimeModPath = opts.runtimeModPath ?? 'super::_runtime';
  const fileSuffix = cfg.file_suffix ?? '.canon.rs';
  const stem = rsAreaFileStem(area.areaName);
  const outDir = cfg.areas?.[area.areaName] ?? opts.outDir ?? cfg.out_dir ?? '';

  const rsNameByKey = new Map<string, string>(disambig.nameByKey);
  const codecStemByKey = buildRsCodecStemMap(orderedTypes, rsNameByKey, area.areaName);
  const depPlan = buildRsMappedDepPlan(
    area,
    program,
    orderedTypes,
    rsNameByKey,
    codecStemByKey,
    tables.rulesToEmit,
    tables.queriesToEmit,
    cfg.imports,
  );

  const areaImportPaths = new Map<string, string>();
  if (cfg.imports) {
    for (const [k, v] of Object.entries(cfg.imports)) areaImportPaths.set(k, v);
  }

  const effectiveIntCodec: CodecOptions = {
    ...meta.areaCodec,
    ...(cfg.int !== undefined ? { int: cfg.int } : {}),
    ...(cfg.bigint_areas?.includes(area.areaName) ? { int: 'bigint' as const } : {}),
  };

  const entityTables = new Map<string, { readonly field: string; readonly rowType: string }>();
  const entityTypes = new Map<string, SemType>();
  const variantNameByKey = new Map<string, ReadonlyMap<string, string>>();
  const reservedRowNames = new Set<string>([...RUST_APP_RESERVED, `${areaPascal}State`, ...rsNameByKey.values()]);
  for (const td of orderedTypes) {
    if (td.semType.kind === 'entity') {
      if ((td.semType as { readonly isGhost?: boolean }).isGhost === true) continue;
      const rsName = rsNameByKey.get(td.key) ?? td.tsName;
      let rowType = `${rsName}Row`;
      let rowIdx = 1;
      while (reservedRowNames.has(rowType)) rowType = `${rsName}Row_${rowIdx++}`;
      reservedRowNames.add(rowType);
      entityTables.set(td.key, {
        field: rsName.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase(),
        rowType,
      });
      entityTypes.set(td.key, td.semType);
    } else if (td.semType.kind === 'enum' || td.semType.kind === 'lattice') {
      const orderDesc = execPlan.enumOrders.get(td.key);
      const members = orderDesc ? [...orderDesc.members] : [...td.semType.members];
      const intValues = td.semType.kind === 'enum' ? td.semType.intValues : undefined;
      variantNameByKey.set(td.key, rsBuildVariantMap(members, intValues));
    } else if (td.semType.kind === 'union') {
      variantNameByKey.set(td.key, rsBuildVariantMap([...td.semType.variants.keys()]));
    }
  }
  const anonRecords = collectAnonRecords(
    irArea,
    orderedTypes.map(td => td.semType),
    new Set([...RUST_APP_RESERVED, `${areaPascal}State`, ...rsNameByKey.values()]),
  );

  const ctx: RsCompileContext = {
    program,
    area,
    areaName: area.areaName,
    rustModName: rsModuleName(area.areaName),
    config: cfg,
    codec: effectiveIntCodec,
    activeFeatures: new Set(['app']),
    runtimeModPath,
    areaImportPaths,
    pubOnlyActive,
    hasGhostEntity: false,
    hasGhostState: false,
    requiresGhostWitnesses: false,
    usedRuntimeHelpers: new Set(['CanonInt', 'DecodeError', 'DecodeResult', 'WireValue']),
    escapedIdents: new Map(),
    rsNameByKey,
    variantNameByKey,
    codecStemByKey,
    ruleFnByKey: tables.ruleFnByKey,
    isReaderByKey: tables.isReaderByKey,
    recursiveTypes,
    recursiveEdgeKeys,
    vars: new Map(),
    varTypes: new Map(),
    tmpCounter: { value: 0 },
    stripGhost: true,
    areaPrefix: stem,
    intType: rsIntType(effectiveIntCodec),
    usedNames: new Set(),
    anonRecords,
    entityTables,
    entityTypes,
  };

  const areaHasPub = tables.orderedTypes.some(td => td.exported);
  const areaEmitsAnyPub =
    areaHasPub ||
    tables.rulesToEmit.some(r => r.exportedName !== null) ||
    tables.queriesToEmit.some(q => q.exportedName !== null);
  const wireOnly = cfg.wire_only === true;
  const visForEntry = (td: OrderedTypeEntry): string =>
    td.areaName !== area.areaName && td.exported && areaEmitsAnyPub
      ? 'pub '
      : rsWireItemExported(wireOnly, pubOnlyActive, areaHasPub, td.exported, true)
        ? 'pub '
        : 'pub(crate) ';

  const typesLines: string[] = [];
  for (const td of orderedTypes) {
    if (depPlan.externalTypeKeys.has(td.key)) {
      collectRsRuntimeHelpersFromType(td.semType, ctx.usedRuntimeHelpers);
    }
  }
  emitRustTypeDecls(typesLines, orderedTypes, ctx, execPlan.enumOrders, meta, visForEntry, depPlan.externalTypeKeys);
  emitAnonRecordDecls(typesLines, anonRecords, ctx, rsType, typeSupportsOrd);
  emitRustRefinementValidators(typesLines, orderedTypes, ctx, depPlan.externalTypeKeys);
  emitRustWireCodecs(typesLines, orderedTypes, ctx, meta, wirePlan.resolvedDefaults, visForEntry, depPlan.externalTypeKeys);
  emitRustJsonHelpers(typesLines, orderedTypes, ctx, visForEntry, depPlan.externalTypeKeys);

  const rulesLines: string[] = [];
  emitRustRules(rulesLines, tables.rulesToEmit, ctx, areaPascal, depPlan.externalRuleKeys);
  emitRustQueries(rulesLines, tables.queriesToEmit, ctx, areaPascal, depPlan.externalQueryKeys);

  const transitionsLines: string[] = [];
  emitRustAppContracts(transitionsLines, irArea.actions ?? [], irArea.queries ?? [], ctx);
  emitRustStateAndActions(transitionsLines, irArea, ctx, execPlan.closedDefaults);

  const machineLines: string[] = [
    `/// Re-exports for area \`${area.areaName}\`.`,
    `pub use super::${stem}_types::*;`,
  ];

  if (cfg.split && cfg.split.length > 0) {
    return {
      files: emitRustModularFiles(
        outDir,
        stem,
        fileSuffix,
        cfg.split,
        runtimeModPath,
        {
          typesLines,
          rulesLines,
          transitionsLines,
          machineLines,
        },
        depPlan.useLines,
      ),
      usedRuntimeHelpers: ctx.usedRuntimeHelpers,
    };
  }

  const lines: string[] = [];
  emitRustPreamble(lines, {
    title: `Canon Rust app contract for area \`${area.areaName}\``,
    runtimeModPath,
    includeRuntimeInline: isInlineRuntime,
  });
  if (depPlan.useLines.length > 0) lines.push(...depPlan.useLines, '');
  if (isInlineRuntime) {
    emitRustRuntimeBlocks(lines, ctx.usedRuntimeHelpers, opts.skipRuntimeShake === true);
  }
  lines.push(...typesLines, ...rulesLines, ...transitionsLines);

  return {
    files: [{ path: joinDir(outDir, `${stem}${fileSuffix}`), content: lines.join('\n') }],
    usedRuntimeHelpers: ctx.usedRuntimeHelpers,
  };
}

/** Convenience wrapper returning the single generated `.canon.rs` file content. */
export function generateRustAppCode(ctx: EmitContext): string {
  const opts = (ctx.options ?? {}) as Readonly<Record<string, unknown>>;
  const res = generateRustAppFiles({
    area: ctx.area,
    program: ctx.program,
    codec: opts.codec as CodecOptions | undefined,
    config: opts.codegen as RustFamilyCodegenConfig | undefined,
  });
  return res.files[0]?.content ?? '';
}

/** Built-in Canon emitter producing zero-dep `std`-only Rust Edition 2024 app contracts. */
export const rustAppEmitter: CanonEmitter = {
  id: 'rust-app',
  aliases: ['rs-app'],
  description: 'Rust Edition 2024 zero-dependency std-only application contracts, wire codecs, and pure rules',
  emitArea(ctx: EmitContext): readonly EmittedFile[] {
    const opts = (ctx.options ?? {}) as Readonly<Record<string, unknown>>;
    return generateRustAppFiles({
      area: ctx.area,
      program: ctx.program,
      codec: opts.codec as CodecOptions | undefined,
      config: opts.codegen as RustFamilyCodegenConfig | undefined,
    }).files;
  },
};
