/**
 * Pure `std`-only Rust Edition 2024 `app` feature emitter (`<area>.canon.rs`).
 *
 * Strictly isolated from companion features (`serde`, `store`, `oracle`, `adapter`):
 * pure `app` bytes are identical regardless of companion feature flags or ordering.
 */

import { disambiguateAppContractTypeNames, pascalAreaName, resolveAreaAppCodec } from '../../core/app-codec.ts';
import type { CodecOptions } from '../../core/config-codec.ts';
import type { EmitContext, EmittedFile } from '../../core/emitter.ts';
import type { AreaEnv, ProgramEnv } from '../../core/env.ts';
import { lowerProgram } from '../../core/ir/lower.ts';
import { buildNameTables, type OrderedTypeEntry } from '../../core/ir/name-tables.ts';
import { lowerExecution } from '../../core/ir/plan-execution.ts';
import { callableKey } from '../../core/ir/name-tables.ts';
import type { WirePlan } from '../../core/ir/plan-types.ts';
import { stripGhostIr } from '../../core/ir/strip-ghost.ts';
import { resolveWirePlan } from '../../core/ir/wire-plan/index.ts';
import { joinDir } from '../../core/target.ts';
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
import { emitRustTypeDecls, findRecursiveTypes, isCopyRsType, rsType, typeSupportsDefault, typeSupportsOrd } from './codegen/types-state.ts';
import { buildRustRuleFnByKey, classifyRsParamMode, collectGeneratedRsFnNames } from './codegen/types-traits.ts';
import { emitRustConsts, emitRustViews } from './codegen/v010-emit.ts';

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
  const pubOnlyActive = cfg.exports === 'pub_only';
  const isInlineRuntime = cfg.runtime === 'inline';
  const runtimeModPath = opts.runtimeModPath ?? 'super::_runtime';
  const fileSuffix = cfg.file_suffix ?? '.canon.rs';
  const stem = rsAreaFileStem(area.areaName);
  const outDir = cfg.areas?.[area.areaName] ?? opts.outDir ?? cfg.out_dir ?? '';

  const rsNameByKey = new Map<string, string>(disambig.nameByKey);
  const codecStemByKey = buildRsCodecStemMap(orderedTypes, rsNameByKey, area.areaName);
  const generatedFnReserved = collectGeneratedRsFnNames(
    stem,
    codecStemByKey.values(),
    (irArea.views ?? []).map(v => v.name),
  );
  const rustRuleFnByKey = buildRustRuleFnByKey(
    tables.rulesToEmit,
    tables.queriesToEmit,
    area.areaName,
    new Set<string>([...RUST_APP_RESERVED, `${areaPascal}State`, ...generatedFnReserved]),
  );
  const depPlan = buildRsMappedDepPlan(
    area,
    program,
    orderedTypes,
    rsNameByKey,
    codecStemByKey,
    tables.rulesToEmit,
    tables.queriesToEmit,
    cfg.imports,
    rustRuleFnByKey,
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
  const atomFieldTables = new Map<string, { readonly field: string; readonly rowType: string }>();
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
    } else if (td.semType.kind === 'atom' && td.semType.fields.size > 0) {
      const rsName = rsNameByKey.get(td.key) ?? td.tsName;
      let rowType = `${rsName}Row`;
      let rowIdx = 1;
      while (reservedRowNames.has(rowType)) rowType = `${rsName}Row_${rowIdx++}`;
      reservedRowNames.add(rowType);
      atomFieldTables.set(td.key, {
        field: `atom_${rsName.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()}`,
        rowType,
      });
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
    ruleFnByKey: rustRuleFnByKey,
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
    atomFieldTables,
    entityTypes,
    borrowedParams: new Map(),
  };

  const areaHasPub = tables.orderedTypes.some(td => td.exported);
  const areaEmitsAnyPub =
    areaHasPub ||
    tables.rulesToEmit.some(r => r.exportedName !== null) ||
    tables.queriesToEmit.some(q => q.exportedName !== null) ||
    (irArea.views?.some(v => v.isPub) ?? false) ||
    (irArea.consts?.some(c => c.isPub) ?? false);
  const pubViewTypeKeys = new Set<string>();
  const collectPubViewTypeKeys = (t: SemType, seen = new Set<SemType>()): void => {
    if (seen.has(t)) return;
    seen.add(t);
    if (t.kind === 'refined_alias') {
      pubViewTypeKeys.add(`${t.area}::${t.name}`);
      collectPubViewTypeKeys(t.base, seen);
      return;
    }
    if ('area' in t && 'name' in t && typeof t.area === 'string' && typeof t.name === 'string') {
      pubViewTypeKeys.add(`${t.area}::${t.name}`);
    }
    if ('elem' in t && t.elem) collectPubViewTypeKeys(t.elem, seen);
    if ('key' in t && t.key) collectPubViewTypeKeys(t.key, seen);
    if ('value' in t && t.value) collectPubViewTypeKeys(t.value, seen);
    if ('ok' in t && t.ok) collectPubViewTypeKeys(t.ok, seen);
    if ('err' in t && t.err) collectPubViewTypeKeys(t.err, seen);
    if ('elems' in t && Array.isArray(t.elems)) for (const el of t.elems) collectPubViewTypeKeys(el, seen);
    if ('fields' in t && t.fields instanceof Map) {
      for (const fv of t.fields.values()) {
        const ft = fv && typeof fv === 'object' && 'type' in fv ? (fv as { type: SemType }).type : (fv as SemType);
        if (ft && typeof ft === 'object' && 'kind' in ft) collectPubViewTypeKeys(ft, seen);
      }
    }
  };
  for (const v of irArea.views ?? []) {
    if (!v.isPub) continue;
    collectPubViewTypeKeys(v.sourceType);
    for (const p of v.params) collectPubViewTypeKeys(p.type);
    for (const ft of v.outputFields.values()) collectPubViewTypeKeys(ft);
  }
  for (const r of tables.rulesToEmit) {
    if (r.exportedName === null && r.irRule.area === area.areaName) continue;
    for (const p of r.irRule.params) collectPubViewTypeKeys(p.type);
    collectPubViewTypeKeys(r.irRule.returnType);
  }
  for (const a of irArea.actions ?? []) {
    for (const p of a.params) collectPubViewTypeKeys(p.type);
  }
  for (const ent of entityTypes.values()) {
    collectPubViewTypeKeys(ent);
  }
  for (const key of atomFieldTables.keys()) {
    pubViewTypeKeys.add(key);
    const td = orderedTypes.find(t => t.key === key);
    if (td) collectPubViewTypeKeys(td.semType);
  }
  for (const q of tables.queriesToEmit) {
    if (q.exportedName === null) continue;
    for (const p of q.irQuery.params) collectPubViewTypeKeys(p.type);
    collectPubViewTypeKeys(q.irQuery.returnType);
    collectPubViewTypeKeys(q.irQuery.errorType);
  }
  for (const td of orderedTypes) {
    if (td.exported) collectPubViewTypeKeys(td.semType);
  }
  const wireOnly = cfg.wire_only === true;
  const visForEntry = (td: OrderedTypeEntry): string =>
    pubViewTypeKeys.has(td.key) || (td.areaName !== area.areaName && td.exported && areaEmitsAnyPub)
      ? 'pub '
      : rsWireItemExported(wireOnly, pubOnlyActive, areaHasPub, td.exported, true)
        ? 'pub '
        : 'pub(crate) ';

  const ruleBorrowedParams = new Map<string, readonly ('val' | 'str' | 'slice' | 'bytes_slice' | 'ref')[]>();
  for (const r of tables.rulesToEmit) {
    ruleBorrowedParams.set(
      callableKey(r.irRule.area, r.irRule.name),
      r.irRule.params.map(p => classifyRsParamMode(p.type, ctx)),
    );
  }
  for (const q of tables.queriesToEmit) {
    ruleBorrowedParams.set(
      callableKey(q.irQuery.area, q.irQuery.name),
      q.irQuery.params.map(p => classifyRsParamMode(p.type, ctx)),
    );
  }
  (ctx as { ruleBorrowedParams?: typeof ruleBorrowedParams }).ruleBorrowedParams = ruleBorrowedParams;

  const typesLines: string[] = [];
  for (const td of orderedTypes) {
    if (depPlan.externalTypeKeys.has(td.key)) {
      collectRsRuntimeHelpersFromType(td.semType, ctx.usedRuntimeHelpers);
    }
  }
  emitRustConsts(typesLines, irArea, ctx);
  emitRustTypeDecls(typesLines, orderedTypes, ctx, execPlan.enumOrders, meta, visForEntry, depPlan.externalTypeKeys);
  emitAnonRecordDecls(typesLines, anonRecords, ctx, rsType, typeSupportsOrd, isCopyRsType, typeSupportsDefault);
  emitRustRefinementValidators(typesLines, orderedTypes, ctx, depPlan.externalTypeKeys);
  emitRustWireCodecs(typesLines, orderedTypes, ctx, meta, wirePlan.resolvedDefaults, visForEntry, depPlan.externalTypeKeys);
  emitRustJsonHelpers(typesLines, orderedTypes, ctx, visForEntry, depPlan.externalTypeKeys);
  emitRustViews(typesLines, irArea, ctx, meta);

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

  const bodyLines: string[] = [];
  if (depPlan.useLines.length > 0) bodyLines.push(...depPlan.useLines, '');
  if (isInlineRuntime) {
    emitRustRuntimeBlocks(bodyLines, ctx.usedRuntimeHelpers, opts.skipRuntimeShake === true);
  }
  bodyLines.push(...typesLines, ...rulesLines, ...transitionsLines);
  const lines: string[] = [];
  emitRustPreamble(lines, {
    title: `Canon Rust app contract for area \`${area.areaName}\``,
    runtimeModPath,
    includeRuntimeInline: isInlineRuntime,
    bodyText: bodyLines.join('\n'),
  });
  lines.push(...bodyLines);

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
