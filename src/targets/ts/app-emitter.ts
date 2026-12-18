import { disambiguateAppContractTypeNames, validateTsAppBigintTypes } from '../../core/app-codec.ts';
import { DEFAULT_TS_APP_FILE_SUFFIX, type TsAppCodegenConfig } from '../../core/config-codegen.ts';
import type { CodecOptions } from '../../core/config-codec.ts';
import type { CanonEmitter, EmittedFile } from '../../core/emitter.ts';
import type { AreaEnv, ProgramEnv } from '../../core/env.ts';
import { getOrLowerArea } from '../../core/ir/lower.ts';
import { collectReferencedIdents, type CompileContext } from './codegen/context.ts';
import { buildNameTables } from './codegen/names.ts';
import { emitPreambleCompare } from './codegen/preamble-compare.ts';
import { emitPreambleCore, emitPreambleHelpers } from './codegen/preamble.ts';
import { collectLocalHandles } from './codegen/types-state.ts';
import { resolveAreaAppCodec } from './codegen/app-codec.ts';
import { emitAppCodecDecls as emitAppWireDecls } from './codegen/app-codec-decls.ts';
import { buildCodecHelperBlocks, emitAppContracts, pascalAreaName, type NamedHelperBlock } from './codegen/app-contracts.ts';
import { withEnumCompanionReservations } from './codegen/app-enum-companions.ts';
import { emitTsAppProgram } from './codegen/app-modular.ts';
import {
  collectAreaPubSurface,
  collectInlineRequiredTypeKeys,
  resolveTsAppExportFilter,
} from './codegen/app-modular-pub.ts';
import { typeKey } from './codegen/names.ts';
import { APP_CONTRACT_RESERVED_NAMES, splitOracleStatefulBlocksSafe } from './codegen/app-rewrite.ts';
import { buildTsAppRuntime } from './codegen/app-runtime.ts';
import { SHARED_RUNTIME_TYPES, SHARED_RUNTIME_VALUES } from './codegen/app-shared-runtime.ts';

function treeShakeHelperBlocks(
  rootLines: readonly string[],
  blocks: readonly NamedHelperBlock[],
): readonly string[] {
  const referenced = collectReferencedIdents(rootLines.join('\n'));
  const kept = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const blk of blocks) {
      if (kept.has(blk.name) || !referenced.has(blk.name)) continue;
      kept.add(blk.name);
      changed = true;
      for (const id of collectReferencedIdents(blk.lines.join('\n'))) {
        referenced.add(id);
      }
    }
  }
  const out: string[] = [];
  for (const blk of blocks) {
    if (kept.has(blk.name)) out.push(...blk.lines);
  }
  return out;
}

/** Splits top-level declarations using lexer-aware scanning (`splitOracleStatefulBlocksSafe`). */
function splitOracleStatefulBlocks(lines: readonly string[]): {
  readonly keepLines: readonly string[];
  readonly fnBlocks: readonly NamedHelperBlock[];
} {
  return splitOracleStatefulBlocksSafe(lines);
}

/** Disambiguates wire type names that collide with public contract type/interface exports. */
function buildWireNamesWithoutContractCollisions(
  tables: ReturnType<typeof buildNameTables>,
  areaName: string,
): { readonly orderedTypes: typeof tables.orderedTypes; readonly wireTsNameByKey: Map<string, string> } {
  const areaPascal = pascalAreaName(areaName);
  const reserved = new Set<string>([
    ...APP_CONTRACT_RESERVED_NAMES,
    `${areaPascal}State`,
    `${areaPascal}Handlers`,
    `${areaPascal}StepOutcome`,
  ]);
  const res = disambiguateAppContractTypeNames(tables.orderedTypes, reserved);
  return { orderedTypes: res.orderedTypes, wireTsNameByKey: res.nameByKey };
}

/** Generates standalone, zero-test-dependency TypeScript application contracts, decisions, and state transitions. */
export function generateTsAppCode(
  area: AreaEnv,
  program: ProgramEnv,
  manifestCodec?: CodecOptions,
  functionCase: 'snake' | 'camel' = 'snake',
  tsAppCfg?: TsAppCodegenConfig,
): string {
  validateTsAppBigintTypes(program, tsAppCfg);
  const irArea = getOrLowerArea(area, program);
  const tables = buildNameTables(area, program, irArea);
  const oracleTsNameByKey = new Map<string, string>();
  for (const [k, v] of tables.tsNameByKey) oracleTsNameByKey.set(k, `_O_${v}`);
  const { orderedTypes, wireTsNameByKey } = buildWireNamesWithoutContractCollisions(tables, area.areaName);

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
  };
  const wireCtx: CompileContext = { ...baseShape, tsNameByKey: wireTsNameByKey };
  const oracleCtx: CompileContext = { ...baseShape, tsNameByKey: oracleTsNameByKey };
  const { localAtoms, localEntities } = collectLocalHandles(oracleCtx);
  const meta = resolveAreaAppCodec(area, manifestCodec, 'typescript', program, tsAppCfg);

  const pubSurface = collectAreaPubSurface(area);
  const isFiltered = tsAppCfg !== undefined && resolveTsAppExportFilter(tsAppCfg.exports, pubSurface.areaHasPub);
  const hasPubStateful = pubSurface.pubActions.size > 0 || pubSurface.pubQueries.size > 0;
  const includeStatefulPublic = !isFiltered || hasPubStateful;
  const allowedRules = isFiltered ? pubSurface.pubRules : undefined;
  const requiredTypes = isFiltered
    ? collectInlineRequiredTypeKeys(area, program, irArea, tables, pubSurface, hasPubStateful)
    : undefined;

  const baseReservedPublicNames = new Set<string>([
    ...APP_CONTRACT_RESERVED_NAMES,
    ...SHARED_RUNTIME_TYPES,
    ...SHARED_RUNTIME_VALUES,
    `${pascalAreaName(area.areaName)}State`,
    `${pascalAreaName(area.areaName)}Handlers`,
    `${pascalAreaName(area.areaName)}StepOutcome`,
    'decodeActionInput',
    'decodeQueryInput',
    `dispatch${pascalAreaName(area.areaName)}Action`,
    `createInitial${pascalAreaName(area.areaName)}State`,
    `canRun${pascalAreaName(area.areaName)}Action`,
    `step${pascalAreaName(area.areaName)}Action`,
    `run${pascalAreaName(area.areaName)}Query`,
    `check${pascalAreaName(area.areaName)}Invariants`,
    ...orderedTypes.map((td) => td.tsName),
    ...orderedTypes.filter((td) => td.areaName === area.areaName).flatMap((td) => [`decode${td.tsName}`, `assert${td.tsName}`]),
  ]);
  const { reserved: reservedPublicNames, companions } = withEnumCompanionReservations(
    baseReservedPublicNames,
    orderedTypes,
  );

  const codecOut = emitAppWireDecls(
    orderedTypes,
    wireCtx,
    oracleCtx,
    oracleTsNameByKey,
    meta,
    area.areaName,
    {
      ...(requiredTypes !== undefined
        ? { shouldEmitType: (td) => requiredTypes.has(typeKey(td.areaName, td.origName)) }
        : {}),
      companionNames: companions,
    },
  );
  const contractLines: string[] = [];
  emitAppContracts(
    contractLines,
    area.areaName,
    includeStatefulPublic ? irArea.actions : [],
    includeStatefulPublic ? irArea.queries : [],
    wireCtx,
    meta,
    isFiltered,
  );
  const rtOut = buildTsAppRuntime(area, program, irArea, tables, wireCtx, oracleCtx, localAtoms, localEntities, meta, reservedPublicNames, functionCase, allowedRules, includeStatefulPublic);
  const typeSplit = splitOracleStatefulBlocks(rtOut.oracleTypeLines);
  const stateSplit = splitOracleStatefulBlocks(rtOut.statefulInternalLines);

  const rootLines = [
    ...codecOut.publicLines,
    ...contractLines,
    ...rtOut.publicRuntimeLines,
    ...typeSplit.keepLines,
    ...stateSplit.keepLines,
  ];
  const allBlocks: NamedHelperBlock[] = [
    ...buildCodecHelperBlocks(),
    ...codecOut.internalCodecBlocks,
    ...typeSplit.fnBlocks,
    ...rtOut.internalFnBlocks,
    ...stateSplit.fnBlocks,
  ];
  const keptHelpers = treeShakeHelperBlocks(rootLines, allBlocks);

  const bodyNoHelpers = [
    '// Generated by Canon — Application Contracts, Pure Decisions, and State Transitions (do not edit).',
    '',
    ...typeSplit.keepLines,
    ...stateSplit.keepLines,
    ...codecOut.publicLines,
    ...contractLines,
    ...rtOut.publicRuntimeLines,
    ...keptHelpers,
  ];
  const stateHelpers = rtOut.emitStatefulHelpersForIdents(collectReferencedIdents(bodyNoHelpers.join('\n')));
  const bodyLines = [...bodyNoHelpers, ...stateHelpers];

  const preambleLines: string[] = [];
  emitPreambleCore(preambleLines);
  emitPreambleCompare(preambleLines);
  emitPreambleHelpers(preambleLines, collectReferencedIdents(bodyLines.join('\n')));

  return [
    bodyLines[0]!,
    bodyLines[1]!,
    ...preambleLines,
    ...bodyLines.slice(2),
  ].join('\n');
}

/** Built-in Canon emitter producing zero-test-dependency TypeScript application contracts (`ts-app`). */
export const tsAppEmitter: CanonEmitter = {
  id: 'ts-app',
  aliases: ['ts-contract', 'ts-contracts', 'typescript-app'],
  description: 'TypeScript application contracts, strict wire decoders, pure decisions, and immutable state transitions',
  emitProgram(program: ProgramEnv, options?: Readonly<Record<string, unknown>>): readonly EmittedFile[] {
    const manifestCodec = options?.codec as CodecOptions | undefined;
    const codegenCfg = options?.codegen as TsAppCodegenConfig | undefined;
    validateTsAppBigintTypes(program, codegenCfg);
    const fallbackOutDir = typeof options?.defaultOutDir === 'string' ? options.defaultOutDir : '';
    const skipRuntimeShake = options?.skipRuntimeShake === true;
    if (codegenCfg !== undefined && codegenCfg.runtime !== 'inline') {
      return emitTsAppProgram(program, manifestCodec, codegenCfg, fallbackOutDir, skipRuntimeShake);
    }
    const fnCase = codegenCfg?.function_case ?? 'snake';
    const defaultDir = codegenCfg?.out_dir ?? fallbackOutDir;
    const inlineAreas =
      codegenCfg?.exports === 'pub_only'
        ? program.areaOrder.filter((area) => collectAreaPubSurface(area).areaHasPub)
        : program.areaOrder;
    return inlineAreas.map((area) => {
      const dir = codegenCfg?.areas?.[area.areaName] ?? defaultDir;
      const file = `${area.areaName}.contract${codegenCfg?.file_suffix ?? DEFAULT_TS_APP_FILE_SUFFIX}`;
      return {
        path: dir.length > 0 ? `${dir}/${file}` : file,
        content: generateTsAppCode(area, program, manifestCodec, fnCase, codegenCfg),
      };
    });
  },
};
