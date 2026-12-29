import { toCamelFunctionName } from '../../../core/config-codegen.ts';
import { resolveFieldOptionMode, resolveWireFieldName } from '../../../core/config-codec.ts';
import { buildProgramExternDepPlan, externGuardWrapExpr, externPassArgExpr, externsParamTypeTs } from '../../../core/glue/extern-deps.ts';
import type { AreaEnv, ProgramEnv } from '../../../core/env.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import { callableKey, type NameTables } from '../../../core/ir/name-tables.ts';
import type { IrArea } from '../../../core/ir/types.ts';
import { getAreaAssumes } from '../../../core/runtime/assumes.ts';
import { unwrapType } from '../../../core/types.ts';
import { emitActionRuntimeFunctions, emitActionTypesAndStepResult } from './actions.ts';
import { cloneCompileCtx, hasIdentUsage, type CompileContext, type LocalAtomInfo, type LocalEntityInfo } from './context.ts';
import { compileIrExpr } from './expr.ts';
import { emitCreateImportedStatesFn, emitImportedReadHelper, emitImportedStateTypes } from './imported-state.ts';
import { sanitizeIdent } from './names.ts';
import { compileQueryLines } from './queries.ts';
import { compileRuleLines } from './rules.ts';
import { buildTypeDeclItems, emitCreateInitialState, emitStateHelpers, emitStateTypes } from './types-state.ts';
import { codecForType, compileCodecConvertExpr, wireTypeTS, type AppCodecMeta } from './app-codec.ts';
import { pascalAreaName, type NamedHelperBlock } from './app-contracts.ts';
import { allocateUniqueTsParamIdents, rewriteOracleLinesSafe, tsObjPropKey, tsPropAccess } from './app-rewrite.ts';

function rewriteOracleInternalLine(line: string, areaPascal?: string): string {
  const rw = rewriteOracleLinesSafe([line])[0]!;
  if (areaPascal === undefined) return rw;
  return rw.replace(/\b_O_AreaOracleState\b/g, `${areaPascal}State`).replace(/\b_O_ImportedStates\b/g, `${areaPascal}ImportedStates`);
}

export interface TsAppRuntimeOutput {
  readonly oracleTypeLines: readonly string[];
  readonly internalFnBlocks: readonly NamedHelperBlock[];
  readonly statefulInternalLines: readonly string[];
  readonly publicRuntimeLines: readonly string[];
  readonly emitStatefulHelpersForIdents: (used: ReadonlySet<string>) => readonly string[];
}

/** Builds internal oracle helpers (non-exported) plus public pure decision & stateful transition APIs. */
export function buildTsAppRuntime(
  area: AreaEnv,
  program: ProgramEnv,
  irArea: IrArea,
  tables: NameTables,
  wireCtx: CompileContext,
  oracleCtx: CompileContext,
  localAtoms: readonly LocalAtomInfo[],
  localEntities: readonly LocalEntityInfo[],
  meta: AppCodecMeta,
  reservedPublicNames?: ReadonlySet<string>,
  functionCase: 'snake' | 'camel' = 'snake',
  allowedRuleNames?: ReadonlySet<string>,
  includeStatefulPublic = true,
  allowedViewNames?: ReadonlySet<string>,
): TsAppRuntimeOutput {
  const oracleTypeLines: string[] = [];
  const internalFnBlocks: NamedHelperBlock[] = [];

  const areaPascal = pascalAreaName(area.areaName);
  const emittedPublicViewKeys = new Set(
    (irArea.views ?? [])
      .filter(v => allowedViewNames === undefined || allowedViewNames.has(v.name))
      .map(v => `${area.areaName}::${v.name}`),
  );
  const oracleOrderedTypes = tables.orderedTypes
    .filter(td => !emittedPublicViewKeys.has(`${td.areaName}::${td.origName}`))
    .map(td => ({ ...td, exported: false, tsName: oracleCtx.tsNameByKey.get(`${td.areaName}::${td.origName}`) ?? `_O_${td.tsName}` }));
  for (const item of buildTypeDeclItems(oracleOrderedTypes, oracleCtx)) {
    const clean = item.lines.map(l => {
      const rw = rewriteOracleInternalLine(l, areaPascal);
      return rw.startsWith('interface ') || rw.startsWith('type ') ? `export ${rw}` : rw;
    });
    if (item.name.startsWith('wf_')) {
      internalFnBlocks.push({ name: item.name, lines: clean });
    } else {
      oracleTypeLines.push(...clean);
    }
  }

  for (const r of tables.rulesToEmit) {
    const raw = compileRuleLines({ ...r, exportedName: `_o_pure_${r.exportedName}` }, oracleCtx);
    const body = raw.filter(l => !l.startsWith('export function _o_pure_')).map(l => rewriteOracleInternalLine(l, areaPascal));
    internalFnBlocks.push({ name: r.fnName, lines: body });
  }

  const isStateful =
    irArea.stateFields.length > 0 ||
    localEntities.length > 0 ||
    localAtoms.length > 0 ||
    irArea.actions.length > 0 ||
    irArea.queries.length > 0 ||
    irArea.invariants.length > 0 ||
    area.transitiveReadsAreas.size > 0;

  const statefulInternalLines: string[] = [];
  const emitStatefulHelpersForIdents = (used: ReadonlySet<string>): readonly string[] => {
    const hl: string[] = [];
    if (isStateful) {
      emitStateHelpers(hl, localEntities, used);
      if (area.transitiveReadsAreas.size > 0) emitImportedReadHelper(hl, oracleCtx, used);
    } else if (used.has('checkRefinement')) {
      emitStateHelpers(hl, [], used);
    }
    return hl.map(l => rewriteOracleInternalLine(l, areaPascal));
  };
  if (isStateful) {
    const rawStateLines: string[] = [];
    if (area.transitiveReadsAreas.size > 0) emitImportedStateTypes(rawStateLines, oracleCtx);
    emitStateTypes(rawStateLines, localAtoms, localEntities, irArea.stateFields, oracleCtx);
    if (area.transitiveReadsAreas.size > 0) {
      emitCreateImportedStatesFn(rawStateLines, oracleCtx);
    }
    emitCreateInitialState(rawStateLines, localAtoms, localEntities, irArea.stateFields, oracleCtx, getAreaAssumes(irArea, area, program));
    if (irArea.actions.length > 0) {
      emitActionTypesAndStepResult(rawStateLines, irArea.actions, oracleCtx);
      emitActionRuntimeFunctions(rawStateLines, irArea.actions, localEntities, irArea.stateFields, oracleCtx);
    }
    for (const ln of rawStateLines) {
      if (ln.startsWith('export const ACTION_META') || ln.startsWith('export type StepOutcome')) continue;
      const isPublicStateDecl =
        includeStatefulPublic &&
        (ln.startsWith('export interface AreaOracleState') ||
          ln.startsWith('export interface ImportedStates') ||
          ln.startsWith('export interface $ImportedState_') ||
          ln.startsWith('export type ImportedStates'));
      const rw = rewriteOracleInternalLine(ln, areaPascal);
      statefulInternalLines.push(isPublicStateDecl ? `export ${rw}` : rw);
    }
    for (const q of tables.queriesToEmit) {
      const raw = compileQueryLines({ ...q, exportedName: `_o_q_${q.exportedName ?? q.irQuery.name}` }, oracleCtx);
      const body = raw.filter(l => !l.startsWith('export function _o_q_')).map(l => rewriteOracleInternalLine(l, areaPascal));
      internalFnBlocks.push({ name: q.fnName, lines: body });
    }
  }

  const publicRuntimeLines: string[] = [];
  emitPublicPureRules(publicRuntimeLines, tables, wireCtx, oracleCtx, meta, reservedPublicNames, functionCase, undefined, allowedRuleNames);
  if (isStateful && includeStatefulPublic) {
    emitPublicStatefulApi(publicRuntimeLines, area, irArea, tables, wireCtx, oracleCtx, meta);
  }
  return { oracleTypeLines, internalFnBlocks, statefulInternalLines, publicRuntimeLines, emitStatefulHelpersForIdents };
}

const TS_RULE_PARAM_RESERVED = new Set([
  'ok',
  'err',
  'canonSome',
  'canonNone',
  'canonSort',
  'canonSortEntries',
  '_fromSafeNum',
  '_toSafeNum',
  'BigInt',
  'String',
  'Number',
  'TextEncoder',
  'TextDecoder',
  'Uint8Array',
  'Object',
  'Array',
]);

export function emitPublicPureRules(
  lines: string[],
  tables: NameTables,
  wireCtx: CompileContext,
  oracleCtx: CompileContext,
  meta: AppCodecMeta,
  reservedPublicNames?: ReadonlySet<string>,
  functionCase: 'snake' | 'camel' = 'snake',
  localAreaOnly?: string,
  allowedRuleNames?: ReadonlySet<string>,
): void {
  let emitted = false;
  const usedNames = new Set(reservedPublicNames ?? []);
  const externPlans = oracleCtx.externDepPlan !== undefined ? buildProgramExternDepPlan(oracleCtx.program) : undefined;
  const boundRuleEntries: {
    readonly pubName: string;
    readonly params: readonly string[];
    readonly paramNames: readonly string[];
    readonly retW: string;
    readonly ownerAreas: readonly string[];
  }[] = [];
  const allExternOwners = new Set<string>();
  for (const r of tables.rulesToEmit) {
    const isReader = tables.isReaderByKey.get(callableKey(r.irRule.area, r.irRule.name)) ?? r.irRule.purity === 'state_reader';
    if (isReader || r.exportedName === null) continue;
    if (localAreaOnly !== undefined && r.irRule.area !== localAreaOnly) continue;
    if (allowedRuleNames !== undefined && !allowedRuleNames.has(r.irRule.name)) continue;
    emitted = true;
    let pubName = functionCase === 'camel' ? toCamelFunctionName(r.exportedName) : r.exportedName;
    if (usedNames.has(pubName)) {
      pubName = `${pubName}_rule`;
      while (usedNames.has(pubName)) pubName += '_';
    }
    usedNames.add(pubName);
    const paramNames = allocateUniqueTsParamIdents(
      r.irRule.params.map(p => p.name),
      new Set([...TS_RULE_PARAM_RESERVED, r.fnName]),
    );
    const paramOptsList = r.irRule.params.map(p => codecForType(p.type, meta));
    const params = r.irRule.params.map((p, idx) => `${paramNames[idx]}: ${wireTypeTS(p.type, wireCtx, paramOptsList[idx]!, false, meta)}`);
    const ownerAreas = externPlans?.get(r.irRule.area)?.ownerAreasForDecl(r.irRule.name) ?? [];
    for (const oa of ownerAreas) allExternOwners.add(oa);
    const retOpts = codecForType(r.irRule.returnType, meta);
    const retW = wireTypeTS(r.irRule.returnType, wireCtx, retOpts, true, meta);
    const args = r.irRule.params.map((p, idx) =>
      compileCodecConvertExpr(paramNames[idx]!, p.type, wireCtx, meta, paramOptsList[idx]!, 'to', oracleCtx),
    );
    const sigParams = ownerAreas.length > 0 ? [...params, `externs: ${externsParamTypeTs(ownerAreas)}`] : params;
    const callArgs = ownerAreas.length > 0 ? [...args, externGuardWrapExpr('externs', ownerAreas, 'ts')] : args;
    const call = `${r.fnName}(${callArgs.join(', ')})`;
    if (retW === 'void') {
      lines.push(`export function ${pubName}(${sigParams.join(', ')}): void { ${call}; }`);
    } else {
      lines.push(
        `export function ${pubName}(${sigParams.join(', ')}): ${retW} { return ${compileCodecConvertExpr(call, r.irRule.returnType, wireCtx, meta, retOpts, 'from', oracleCtx)}; }`,
      );
    }
    boundRuleEntries.push({ pubName, params, paramNames, retW, ownerAreas });
  }
  if (allExternOwners.size > 0) {
    const sortedOwners = [...allExternOwners].sort();
    const factoryName = `create${pascalAreaName(localAreaOnly ?? oracleCtx.area.areaName)}Rules`;
    lines.push('');
    lines.push(`export function ${factoryName}(rawExterns: ${externsParamTypeTs(sortedOwners)}) {`);
    lines.push(`  const _externs = ${externGuardWrapExpr('rawExterns', sortedOwners, 'ts')};`);
    lines.push('  return {');
    for (const b of boundRuleEntries) {
      const fwd =
        b.ownerAreas.length > 0 ? [...b.paramNames, externPassArgExpr('_externs', sortedOwners, b.ownerAreas, 'ts')] : b.paramNames;
      lines.push(`    ${b.pubName}(${b.params.join(', ')}): ${b.retW} { return ${b.pubName}(${fwd.join(', ')}); },`);
    }
    lines.push('  };');
    lines.push('}');
  }
  if (emitted) lines.push('');
}

export function emitPublicStatefulApi(
  lines: string[],
  area: AreaEnv,
  irArea: IrArea,
  tables: NameTables,
  wireCtx: CompileContext,
  oracleCtx: CompileContext,
  meta: AppCodecMeta,
  omitEmptyStubs = false,
): void {
  const areaPascal = pascalAreaName(area.areaName);
  const hasReads = area.transitiveReadsAreas.size > 0;
  lines.push(
    hasReads
      ? `export function createInitial${areaPascal}State(bounds?: Partial<Record<string, number>>, imported?: Partial<${areaPascal}ImportedStates>): ${areaPascal}State { return _O_createInitialState(bounds, imported); }`
      : `export function createInitial${areaPascal}State(bounds?: Partial<Record<string, number>>): ${areaPascal}State { return _O_createInitialState(bounds); }`,
  );

  if (irArea.actions.length === 0) {
    if (!omitEmptyStubs) {
      lines.push(
        `export function canRun${areaPascal}Action(state: ${areaPascal}State, input: ActionInput): boolean { void state; void input; return false; }`,
      );
      lines.push(
        `export function step${areaPascal}Action(state: ${areaPascal}State, input: ActionInput): { readonly ok: false; readonly reason: 'disabled'; readonly action: string } { void state; void input; return { ok: false, reason: 'disabled', action: '' }; }`,
      );
    }
  } else {
    emitActionBridgeFns(lines, irArea, wireCtx, oracleCtx, meta);
    lines.push(
      `export function canRun${areaPascal}Action(state: ${areaPascal}State, input: ActionInput): boolean { return _O_canRunAction(state, _toI_ActionInput(input)); }`,
    );
    lines.push(
      `export type ${areaPascal}StepOutcome = { readonly ok: true; readonly nextState: ${areaPascal}State; readonly outcome: ActionOutcome; readonly created: readonly EntityHandle[] } | { readonly ok: false; readonly reason: 'disabled'; readonly action: string };`,
    );
    lines.push(`export function step${areaPascal}Action(state: ${areaPascal}State, input: ActionInput): ${areaPascal}StepOutcome {`);
    lines.push('  const call = _toI_ActionInput(input);');
    lines.push('  if (!_O_canRunAction(state, call)) return { ok: false, reason: "disabled", action: input.action };');
    lines.push('  const res = _O_stepAction(state, call);');
    lines.push('  return { ok: true, nextState: res.nextState, outcome: _fromI_ActionOutcome(res.outcome), created: res.createdQueue };');
    lines.push('}');
  }

  if (irArea.queries.length > 0) {
    lines.push(`export function run${areaPascal}Query(state: ${areaPascal}State, input: QueryInput): QueryOutcome {`);
    lines.push('  switch (input.query) {');
    for (const iq of irArea.queries) {
      const q = tables.queriesToEmit.find(qt => qt.irQuery.area === area.areaName && qt.irQuery.name === iq.name);
      const qFn = q?.fnName ?? `fn_query_${sanitizeIdent(iq.name)}`;
      const argsList = [
        '{ state }',
        ...iq.params.map(p => {
          const wk = resolveWireFieldName(p.name, meta.areaCodec);
          const po = codecForType(p.type, meta);
          const uf = unwrapType(p.type);
          const paramOpts =
            uf.kind === 'option' && !needsBoxedOption(uf.elem) ? { ...po, option: resolveFieldOptionMode(p.name, wk, meta.areaCodec) } : po;
          return compileCodecConvertExpr(tsPropAccess('input.args', wk), p.type, wireCtx, meta, paramOpts, 'to', oracleCtx);
        }),
      ];
      const qCall = `${qFn}(${argsList.join(', ')})`;
      if (iq.errorType.kind !== 'never') {
        const okC = compileCodecConvertExpr(
          '_qr.value',
          iq.returnType,
          wireCtx,
          meta,
          codecForType(iq.returnType, meta),
          'from',
          oracleCtx,
        );
        const errC = compileCodecConvertExpr('_qr.value', iq.errorType, wireCtx, meta, codecForType(iq.errorType, meta), 'from', oracleCtx);
        lines.push(
          `    case ${JSON.stringify(iq.name)}: { const _qr = ${qCall}; return { query: ${JSON.stringify(iq.name)}, result: _qr.ok ? ok(${okC}) : err(${errC}) }; }`,
        );
      } else if (unwrapType(iq.returnType).kind === 'unit') {
        lines.push(`    case ${JSON.stringify(iq.name)}: { ${qCall}; return { query: ${JSON.stringify(iq.name)}, result: undefined }; }`);
      } else {
        const retExpr = compileCodecConvertExpr(qCall, iq.returnType, wireCtx, meta, codecForType(iq.returnType, meta), 'from', oracleCtx);
        lines.push(`    case ${JSON.stringify(iq.name)}: return { query: ${JSON.stringify(iq.name)}, result: ${retExpr} };`);
      }
    }
    lines.push('  }');
    lines.push('}');
  }

  lines.push(`export function check${areaPascal}Invariants(state: ${areaPascal}State): readonly string[] {`);
  if (irArea.invariants.length === 0) {
    lines.push('  void state; return [];');
  } else {
    const invCtx = cloneCompileCtx(oracleCtx, { ctxVar: '_invCtx' });
    const checks = irArea.invariants.map(inv => ({ name: inv.name, expr: compileIrExpr(inv.expr, invCtx) }));
    const usesInvCtx = checks.some(c => hasIdentUsage(c.expr, '_invCtx'));
    if (usesInvCtx) lines.push('  const _invCtx: EvalCtx = { state };');
    else lines.push('  void state;');
    lines.push('  const violated: string[] = [];');
    for (const c of checks) {
      lines.push(`  if (!(${c.expr})) violated.push(${JSON.stringify(c.name)});`);
    }
    lines.push('  return violated;');
  }
  lines.push('}');
  lines.push('');
}

function emitActionBridgeFns(
  lines: string[],
  irArea: IrArea,
  wireCtx: CompileContext,
  oracleCtx: CompileContext,
  meta: AppCodecMeta,
): void {
  lines.push('function _toI_ActionInput(input: ActionInput): _O_ActionCall {');
  lines.push('  switch (input.action) {');
  for (const act of irArea.actions) {
    const props = act.params.map(p => {
      const wk = resolveWireFieldName(p.name, meta.areaCodec);
      const po = codecForType(p.type, meta);
      const uf = unwrapType(p.type);
      const paramOpts =
        uf.kind === 'option' && !needsBoxedOption(uf.elem) ? { ...po, option: resolveFieldOptionMode(p.name, wk, meta.areaCodec) } : po;
      return `${tsObjPropKey(p.name)}: ${compileCodecConvertExpr(tsPropAccess('input.args', wk), p.type, wireCtx, meta, paramOpts, 'to', oracleCtx)}`;
    });
    lines.push(`    case ${JSON.stringify(act.name)}: return { action: ${JSON.stringify(act.name)}, args: { ${props.join(', ')} } };`);
  }
  lines.push('  }');
  lines.push('}');
  lines.push('function _fromI_ActionOutcome(out: _O_ActionOutcome): ActionOutcome {');
  lines.push('  switch (out.action) {');
  for (const act of irArea.actions) {
    const ro = codecForType(act.returnType, meta);
    if (act.errorType.kind !== 'never') {
      const eo = codecForType(act.errorType, meta);
      const okExpr = compileCodecConvertExpr('out.result.value', act.returnType, wireCtx, meta, ro, 'from', oracleCtx);
      const errExpr = compileCodecConvertExpr('out.result.value', act.errorType, wireCtx, meta, eo, 'from', oracleCtx);
      lines.push(
        `    case ${JSON.stringify(act.name)}: return { action: ${JSON.stringify(act.name)}, result: out.result.ok ? { ok: true, value: ${okExpr} } : { ok: false, value: ${errExpr} } };`,
      );
    } else {
      lines.push(
        `    case ${JSON.stringify(act.name)}: return { action: ${JSON.stringify(act.name)}, result: ${compileCodecConvertExpr('out.result', act.returnType, wireCtx, meta, ro, 'from', oracleCtx)} };`,
      );
    }
  }
  lines.push('  }');
  lines.push('}');
}
