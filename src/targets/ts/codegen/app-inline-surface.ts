import { disambiguateAppContractTypeNames } from '../../../core/app-codec.ts';
import type { EnumCompanionNames } from './enum-companion-names.ts';
import type { TsFamilyCodegenConfig } from '../../../core/config-codegen.ts';
import type { CodecOptions } from '../../../core/config-codec.ts';
import { isExternalArea, type AreaEnv, type ProgramEnv } from '../../../core/env.ts';
import { lowerProgram } from '../../../core/ir/lower.ts';
import { stripGhostIr } from '../../../core/ir/strip-ghost.ts';
import type { OrderedTypeEntry } from '../../../core/ir/name-tables.ts';
import type { IrArea, IrProgram } from '../../../core/ir/types.ts';
import { resolveAreaAppCodec, type AppCodecMeta } from './app-codec.ts';
import { pascalAreaName } from './app-contracts.ts';
import { withEnumCompanionReservations } from './app-enum-companions.ts';
import { collectAreaPubSurface, collectInlineRequiredTypeKeys, resolveTsAppExportFilter, type AreaPubSurface } from './app-modular-pub.ts';
import { APP_CONTRACT_RESERVED_NAMES } from './app-rewrite.ts';
import { SHARED_RUNTIME_TYPES, SHARED_RUNTIME_VALUES } from './app-shared-runtime.ts';
import type { CompileContext, LocalAtomInfo, LocalEntityInfo } from './context.ts';
import { buildNameTables, typeKey } from './names.ts';
import { collectLocalHandles } from './types-state.ts';

export interface InlineAreaSurface {
  readonly irProgram: IrProgram;
  readonly irArea: IrArea;
  readonly tables: ReturnType<typeof buildNameTables>;
  readonly orderedTypes: readonly OrderedTypeEntry[];
  readonly wireTsNameByKey: Map<string, string>;
  readonly oracleTsNameByKey: Map<string, string>;
  readonly wireCtx: CompileContext;
  readonly oracleCtx: CompileContext;
  readonly localAtoms: readonly LocalAtomInfo[];
  readonly localEntities: readonly LocalEntityInfo[];
  readonly meta: AppCodecMeta;
  readonly pubSurface: AreaPubSurface;
  readonly isFiltered: boolean;
  readonly includeStatefulPublic: boolean;
  readonly allowedRules?: ReadonlySet<string>;
  readonly requiredTypes?: ReadonlySet<string>;
  readonly reservedPublicNames: Set<string>;
  readonly companions: Map<string, EnumCompanionNames>;
  readonly shouldEmitType: (td: OrderedTypeEntry) => boolean;
}

/** Filters areas emitted by inline monolithic `ts-app` codegen under `exports` visibility. */
export function resolveInlineEmittedAreas(program: ProgramEnv, tsAppCfg?: TsFamilyCodegenConfig): readonly AreaEnv[] {
  const localAreas = program.areaOrder.filter(area => !isExternalArea(area));
  return tsAppCfg?.exports === 'pub_only' ? localAreas.filter(area => collectAreaPubSurface(area).areaHasPub) : localAreas;
}

/** Resolves naming, codec metadata, visibility filter, and companion names for inline `ts-app` emission. */
export function resolveInlineAreaSurface(
  area: AreaEnv,
  program: ProgramEnv,
  manifestCodec?: CodecOptions,
  tsAppCfg?: TsFamilyCodegenConfig,
  targetFlavor: 'typescript' | 'javascript' = 'typescript',
): InlineAreaSurface {
  const irProgram = stripGhostIr(lowerProgram(program));
  const irArea = irProgram.areas.get(area.areaName)!;
  const tables = buildNameTables(area, program, irArea);
  const oracleTsNameByKey = new Map<string, string>();
  for (const [k, v] of tables.tsNameByKey) oracleTsNameByKey.set(k, `_O_${v}`);
  const areaPascal = pascalAreaName(area.areaName);
  const contractReserved = new Set<string>([
    ...APP_CONTRACT_RESERVED_NAMES,
    `${areaPascal}State`,
    `${areaPascal}Handlers`,
    `${areaPascal}StepOutcome`,
  ]);
  const wireRes = disambiguateAppContractTypeNames(tables.orderedTypes, contractReserved);
  const orderedTypes = wireRes.orderedTypes;
  const wireTsNameByKey = wireRes.nameByKey;

  const baseShape = {
    area,
    program,
    ctxVar: 'ctx',
    vars: new Map<string, string>(),
    varTypes: new Map(),
    temporalSlots: new Map(),
    ruleFnByKey: tables.ruleFnByKey,
    isReaderByKey: tables.isReaderByKey,
    tmpCounter: { value: 0 },
    decimalRuntime: tsAppCfg?.decimal_runtime ?? 'builtin',
    stripGhost: true,
  };
  const meta = resolveAreaAppCodec(area, manifestCodec, targetFlavor, program, tsAppCfg);
  const wireCtx: CompileContext = { ...baseShape, tsNameByKey: wireTsNameByKey };
  const oracleCtx: CompileContext = { ...baseShape, tsNameByKey: oracleTsNameByKey, refinementHelpers: new Map(), externCodecMeta: meta };
  const { localAtoms, localEntities } = collectLocalHandles(oracleCtx);

  const pubSurface = collectAreaPubSurface(area);
  const isFiltered = tsAppCfg !== undefined && resolveTsAppExportFilter(tsAppCfg.exports, pubSurface.areaHasPub);
  const hasPubStateful = pubSurface.pubActions.size > 0 || pubSurface.pubQueries.size > 0;
  const includeStatefulPublic = !isFiltered || hasPubStateful;
  const allowedRules = isFiltered ? pubSurface.pubRules : undefined;
  const requiredTypes = isFiltered ? collectInlineRequiredTypeKeys(area, program, irArea, tables, pubSurface, hasPubStateful) : undefined;

  const baseReservedPublicNames = new Set<string>([
    ...APP_CONTRACT_RESERVED_NAMES,
    ...SHARED_RUNTIME_TYPES,
    ...SHARED_RUNTIME_VALUES,
    `${areaPascal}State`,
    `${areaPascal}Handlers`,
    `${areaPascal}StepOutcome`,
    'decodeActionInput',
    'decodeQueryInput',
    `dispatch${areaPascal}Action`,
    `createInitial${areaPascal}State`,
    `canRun${areaPascal}Action`,
    `step${areaPascal}Action`,
    `run${areaPascal}Query`,
    `check${areaPascal}Invariants`,
    ...orderedTypes.map(td => td.tsName),
    ...orderedTypes.filter(td => td.areaName === area.areaName).flatMap(td => [`decode${td.tsName}`, `assert${td.tsName}`]),
  ]);
  const { reserved: reservedPublicNames, companions } = withEnumCompanionReservations(baseReservedPublicNames, orderedTypes);
  const shouldEmitType = (td: OrderedTypeEntry): boolean =>
    requiredTypes === undefined || requiredTypes.has(typeKey(td.areaName, td.origName));

  return {
    irProgram,
    irArea,
    tables,
    orderedTypes,
    wireTsNameByKey,
    oracleTsNameByKey,
    wireCtx,
    oracleCtx,
    localAtoms,
    localEntities,
    meta,
    pubSurface,
    isFiltered,
    includeStatefulPublic,
    ...(allowedRules !== undefined ? { allowedRules } : {}),
    ...(requiredTypes !== undefined ? { requiredTypes } : {}),
    reservedPublicNames,
    companions,
    shouldEmitType,
  };
}
