import { disambiguateAppContractTypeNames, resolveAreaAppCodec, pascalAreaName } from '../../core/app-codec.ts';
import type { CodecOptions } from '../../core/config-codec.ts';
import type { TsFamilyCodegenConfig } from '../../core/config-codegen.ts';
import type { EmitContext } from '../../core/emitter.ts';
import { lowerProgram } from '../../core/ir/lower.ts';
import { buildNameTables } from '../../core/ir/name-tables.ts';
import { stripGhostIr } from '../../core/ir/strip-ghost.ts';
import { PY_KEYWORDS, type PyCompileContext } from './codegen/context.ts';
import { emitPyPreamble } from './codegen/preamble.ts';
import { buildPyMappedAppDepPlan } from './codegen/dep-links.ts';
import { emitPyAppCodecDecls } from './codegen/app-codec-decls.ts';
import { emitPyAppContracts, emitPyCodecPrimitives } from './codegen/app-contracts.ts';
import { buildPyExternImportLines, getAreaExternDepPlan } from '../../core/glue/extern-deps.ts';
import { buildPyAppRuntime } from './codegen/app-runtime.ts';
import { compilePyExpr } from './codegen/expr.ts';
import { emitPyConsts, emitPyViews } from './codegen/v010-emit.ts';
import { collectNamedFieldAliasMap } from './shared/named-aliases.ts';

const PY_APP_RESERVED = [
  'DecodeError',
  'DecodeOk',
  'DecodeErr',
  'DecodeResult',
  'ActionInput',
  'ActionOutcome',
  'QueryInput',
  'QueryOutcome',
  'StepOk',
  'StepDisabled',
  'StepOutcome',
  'ImportedStates',
] as const;

function buildPyWireNamesWithoutCollisions(
  tables: ReturnType<typeof buildNameTables>,
  areaName: string,
): { readonly orderedTypes: typeof tables.orderedTypes; readonly wirePyNameByKey: Map<string, string> } {
  const areaPascal = pascalAreaName(areaName);
  const reserved = new Set<string>([...PY_APP_RESERVED, `${areaPascal}State`, `${areaPascal}Handlers`]);
  const res = disambiguateAppContractTypeNames(tables.orderedTypes, reserved);
  return { orderedTypes: res.orderedTypes, wirePyNameByKey: res.nameByKey };
}

/** Generates stdlib-only Python 3.12+ application contracts, wire decoders, pure decisions, and state transitions. */
export function generatePythonAppCode(ctx: EmitContext): string {
  const { area, program } = ctx;
  const manifestCodec = ctx.options?.codec as CodecOptions | undefined;
  const codegenCfg = ctx.options?.codegen as
    | {
        readonly imports?: Readonly<Record<string, string>>;
        readonly exports?: 'auto' | 'pub_only';
        readonly file_suffix?: string;
        readonly enum_strip_prefix?: boolean;
        readonly enum_prefixes?: Readonly<Record<string, string>>;
        readonly int?: 'bigint' | 'number';
      }
    | undefined;
  const irArea = stripGhostIr(lowerProgram(program)).areas.get(area.areaName)!;
  const tables = buildNameTables(area, program, irArea, PY_KEYWORDS);
  const oraclePyNameByKey = new Map<string, string>();
  for (const [k, v] of tables.tsNameByKey) oraclePyNameByKey.set(k, `_O_${v}`);
  const { orderedTypes, wirePyNameByKey } = buildPyWireNamesWithoutCollisions(tables, area.areaName);

  const baseShape = {
    area,
    program,
    ctxVar: '_ctx',
    vars: new Map<string, string>(),
    varTypes: new Map(),
    temporalSlots: new Map(),
    ruleFnByKey: tables.ruleFnByKey,
    isReaderByKey: tables.isReaderByKey,
    tmpCounter: { value: 0 },
    stripGhost: true,
  };
  const wireCtx: PyCompileContext = { ...baseShape, pyNameByKey: wirePyNameByKey };
  const oracleCtx: PyCompileContext = { ...baseShape, pyNameByKey: oraclePyNameByKey };
  const codecCfg: TsFamilyCodegenConfig | undefined =
    codegenCfg !== undefined &&
    (codegenCfg.int !== undefined || codegenCfg.enum_strip_prefix !== undefined || codegenCfg.enum_prefixes !== undefined)
      ? {
          runtime_roots: [],
          areas: {},
          imports: {},
          bigint_types: [],
          bigint_areas: [],
          ...(codegenCfg.int !== undefined ? { int: codegenCfg.int } : {}),
          ...(codegenCfg.enum_strip_prefix !== undefined ? { enum_strip_prefix: codegenCfg.enum_strip_prefix } : {}),
          enum_prefixes: codegenCfg.enum_prefixes ?? {},
        }
      : undefined;
  const meta = resolveAreaAppCodec(area, manifestCodec, 'python', program, codecCfg);
  const areaPascal = pascalAreaName(area.areaName);
  const areaStem = area.areaName.replace(/[^A-Za-z0-9_]/g, '_');
  const usedPublicNames = new Set<string>([
    ...PY_APP_RESERVED,
    `${areaPascal}State`,
    `${areaPascal}Handlers`,
    'decode_action_input',
    'decode_query_input',
    `dispatch_${areaStem}_action`,
    `create_initial_${areaStem}_state`,
    `can_run_${areaStem}_action`,
    `step_${areaStem}_action`,
    `run_${areaStem}_query`,
    `check_${areaStem}_invariants`,
    ...orderedTypes.map(td => td.tsName),
  ]);
  const depPlan = buildPyMappedAppDepPlan(
    area,
    program,
    orderedTypes,
    wirePyNameByKey,
    oraclePyNameByKey,
    tables.rulesToEmit,
    tables.queriesToEmit,
    codegenCfg?.imports,
  );
  const codecDeclLines: string[] = [];
  const recordFieldAliasByKey = collectNamedFieldAliasMap(area, program, wirePyNameByKey);
  emitPyAppCodecDecls(
    codecDeclLines,
    orderedTypes,
    wireCtx,
    oracleCtx,
    oraclePyNameByKey,
    meta,
    area.areaName,
    usedPublicNames,
    recordFieldAliasByKey,
    depPlan.externalTypeKeys,
  );

  const lines: string[] = [
    '# Generated by Canon — Python 3.12+ Application Contracts, Pure Decisions, and State Transitions (do not edit).',
  ];
  emitPyPreamble(lines, false);
  lines.push('from types import SimpleNamespace', 'from typing import Protocol', '');
  if (depPlan.importLines.length > 0) lines.push(...depPlan.importLines, '');

  const extDepPlan = getAreaExternDepPlan(area, program);
  const extOracleCtx = extDepPlan.hasAnyExtern ? { ...oracleCtx, externDepPlan: extDepPlan } : oracleCtx;
  const rtOut = buildPyAppRuntime(
    area,
    program,
    irArea,
    tables,
    wireCtx,
    extOracleCtx,
    meta,
    usedPublicNames,
    depPlan.externalTypeKeys,
    depPlan.externalRuleKeys,
    depPlan.externalQueryKeys,
  );
  const bodyLines: string[] = [...rtOut.oracleLines];
  const codecTail: string[] = [];
  emitPyCodecPrimitives(codecTail);
  bodyLines.push(...codecTail, ...codecDeclLines);
  const contractTail: string[] = [];
  emitPyAppContracts(contractTail, area.areaName, irArea.actions, irArea.queries, wireCtx, meta);
  bodyLines.push(...contractTail, ...rtOut.publicLines);
  const constViewTail: string[] = [];
  emitPyConsts(constViewTail, irArea.consts, extOracleCtx, compilePyExpr);
  emitPyViews(constViewTail, irArea.views, extOracleCtx, compilePyExpr, false, meta.areaCodec, meta);
  bodyLines.push(...constViewTail);

  if (extDepPlan.hasAnyExtern) {
    lines.push(...buildPyExternImportLines(extDepPlan.allOwnerAreas, bodyLines.join('\n')));
  }
  lines.push(...bodyLines);

  return lines.join('\n');
}
