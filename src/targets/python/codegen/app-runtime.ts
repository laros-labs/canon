import { pascalAreaName, type AppCodecMeta, codecForType } from '../../../core/app-codec.ts';
import type { AreaEnv, ProgramEnv } from '../../../core/env.ts';
import { buildProgramExternDepPlan, externGuardWrapExpr, externPassArgExpr, externsParamTypePy } from '../../../core/glue/extern-deps.ts';
import { callableKey, type NameTables } from '../../../core/ir/name-tables.ts';
import type { IrArea } from '../../../core/ir/types.ts';
import { getAreaAssumes } from '../../../core/runtime/assumes.ts';
import { unwrapType } from '../../../core/types.ts';
import { emitPyActions } from './actions.ts';
import { allocateUniquePyIdents, clonePyCtx, collectLocalHandlesPy, pyIdent, type PyCompileContext } from './context.ts';
import { compilePyExpr } from './expr.ts';
import { emitPyQueries, emitPyRuleFunction } from './patterns-rules.ts';
import { emitPyTypesAndState } from './types-state.ts';
import { compilePyCodecConvertExpr, resolveWireFieldName, rewritePyOracleLinesSafe, wireTypePy } from './app-codec.ts';

function rewritePyOracleLines(lines: readonly string[]): string[] {
  return rewritePyOracleLinesSafe(lines);
}

/** Builds internal Python oracle functions + public pure decision & stateful transition APIs. */
export function buildPyAppRuntime(
  area: AreaEnv,
  program: ProgramEnv,
  irArea: IrArea,
  tables: NameTables,
  wireCtx: PyCompileContext,
  oracleCtx: PyCompileContext,
  meta: AppCodecMeta,
  usedPublicNames: Set<string>,
  skipTypeKeys?: ReadonlySet<string>,
  skipRuleKeys?: ReadonlySet<string>,
  skipQueryKeys?: ReadonlySet<string>,
): { readonly oracleLines: readonly string[]; readonly publicLines: readonly string[] } {
  const rawOracle: string[] = [];
  const { localAtoms, localEntities } = collectLocalHandlesPy(oracleCtx);

  const oracleOrderedTypes = tables.orderedTypes
    .filter(td => !skipTypeKeys?.has(td.key))
    .map(td => ({ ...td, tsName: oracleCtx.pyNameByKey.get(`${td.areaName}::${td.origName}`) ?? `_O_${td.tsName}` }));

  const isStateful =
    irArea.stateFields.length > 0 ||
    localEntities.length > 0 ||
    localAtoms.length > 0 ||
    irArea.actions.length > 0 ||
    irArea.queries.length > 0 ||
    irArea.invariants.length > 0 ||
    area.transitiveReadsAreas.size > 0;

  emitPyTypesAndState(
    rawOracle,
    oracleOrderedTypes,
    localAtoms,
    localEntities,
    irArea.stateFields,
    getAreaAssumes(irArea, area, program),
    oracleCtx,
    compilePyExpr,
  );

  for (const r of tables.rulesToEmit) {
    if (oracleCtx.stripGhost === true && r.irRule.isGhost === true) continue;
    if (skipRuleKeys?.has(callableKey(r.irRule.area, r.irRule.name))) continue;
    rawOracle.push(...emitPyRuleFunction({ irRule: r.irRule, fnName: r.fnName, exportedName: null }, oracleCtx));
  }

  const mappedQueries = tables.queriesToEmit
    .filter(q => !skipQueryKeys?.has(callableKey(q.irQuery.area, q.irQuery.name)))
    .map(q => ({ irQuery: q.irQuery, fnName: q.fnName, exportedName: null }));
  if (isStateful) {
    if (mappedQueries.length > 0) emitPyQueries(rawOracle, mappedQueries, irArea.queries, oracleCtx);
    emitPyActions(rawOracle, irArea.actions, localEntities, irArea.stateFields, oracleCtx);
  }

  const oracleLines = rewritePyOracleLines(rawOracle);
  const publicLines: string[] = [];
  emitPyPublicPureRules(publicLines, tables, wireCtx, oracleCtx, meta, usedPublicNames);
  if (isStateful) {
    emitPyStatefulApi(publicLines, area, irArea, tables, wireCtx, oracleCtx, meta);
  }
  return { oracleLines, publicLines };
}

const PY_RULE_PARAM_RESERVED = new Set([
  'ok',
  'err',
  'canon_some',
  'canon_none',
  'CANON_NONE',
  'CanonNone',
  'canon_sort',
  'canon_sort_entries',
  'canon_record_make',
  'int',
  'str',
  'bytes',
  'tuple',
  'list',
  'dict',
  'isinstance',
  'getattr',
]);

function emitPyPublicPureRules(
  lines: string[],
  tables: NameTables,
  wireCtx: PyCompileContext,
  oracleCtx: PyCompileContext,
  meta: AppCodecMeta,
  reservedPublicNames: Set<string>,
): void {
  const externPlans = oracleCtx.externDepPlan !== undefined ? buildProgramExternDepPlan(oracleCtx.program) : undefined;
  const boundRules: {
    readonly fnName: string;
    readonly params: readonly string[];
    readonly pyParamNames: readonly string[];
    readonly retAnn: string;
    readonly ownerAreas: readonly string[];
  }[] = [];
  const allOwners = new Set<string>();
  for (const r of tables.rulesToEmit) {
    if (oracleCtx.stripGhost === true && r.irRule.isGhost === true) continue;
    const isReader = tables.isReaderByKey.get(callableKey(r.irRule.area, r.irRule.name)) ?? r.irRule.purity === 'state_reader';
    if (isReader || r.exportedName === null) continue;
    let fnName = pyIdent(r.exportedName);
    if (reservedPublicNames.has(fnName)) {
      fnName = `${fnName}_rule`;
      while (reservedPublicNames.has(fnName)) fnName += '_';
    }
    reservedPublicNames.add(fnName);
    const pyParamNames = allocateUniquePyIdents(
      r.irRule.params.map(p => p.name),
      new Set([...PY_RULE_PARAM_RESERVED, r.fnName]),
    );
    const params = pyParamNames.map((name, idx) => {
      const p = r.irRule.params[idx]!;
      const po = codecForType(p.type, meta);
      return `${name}: ${wireTypePy(p.type, wireCtx, po, meta)}`;
    });
    const ownerAreas = externPlans?.get(r.irRule.area)?.ownerAreasForDecl(r.irRule.name) ?? [];
    for (const oa of ownerAreas) allOwners.add(oa);
    const sigParams = ownerAreas.length > 0 ? [...params, `externs: ${externsParamTypePy(ownerAreas)}`] : params;
    const ro = codecForType(r.irRule.returnType, meta);
    const retAnn = unwrapType(r.irRule.returnType).kind === 'unit' ? 'None' : wireTypePy(r.irRule.returnType, wireCtx, ro, meta);
    const callArgs = pyParamNames.map((name, idx) => {
      const p = r.irRule.params[idx]!;
      return compilePyCodecConvertExpr(name, p.type, wireCtx, meta, codecForType(p.type, meta), 'to', oracleCtx);
    });
    if (ownerAreas.length > 0) callArgs.push(externGuardWrapExpr('externs', ownerAreas, 'python'));
    const callExpr = `${r.fnName}(${callArgs.join(', ')})`;
    if (retAnn === 'None') {
      lines.push(`def ${fnName}(${sigParams.join(', ')}) -> None:`, `    ${callExpr}`, '    return None', '');
    } else {
      lines.push(
        `def ${fnName}(${sigParams.join(', ')}) -> ${retAnn}:`,
        `    return ${compilePyCodecConvertExpr(callExpr, r.irRule.returnType, wireCtx, meta, ro, 'from', oracleCtx)}`,
        '',
      );
    }
    boundRules.push({ fnName, params, pyParamNames, retAnn, ownerAreas });
  }
  if (allOwners.size > 0) {
    const sortedOwners = [...allOwners].sort();
    const areaPascal = pascalAreaName(oracleCtx.area.areaName);
    const areaSnake = oracleCtx.area.areaName.replace(/[^A-Za-z0-9_]/g, '_');
    lines.push(`class _Bound${areaPascal}App:`);
    lines.push(`    def __init__(self, raw_externs: ${externsParamTypePy(sortedOwners)}) -> None:`);
    lines.push(`        self._externs = ${externGuardWrapExpr('raw_externs', sortedOwners, 'python')}`);
    for (const b of boundRules) {
      const mParams = ['self', ...b.params].join(', ');
      const fwd =
        b.ownerAreas.length > 0
          ? [...b.pyParamNames, externPassArgExpr('self._externs', sortedOwners, b.ownerAreas, 'python')]
          : b.pyParamNames;
      lines.push(`    def ${b.fnName}(${mParams}) -> ${b.retAnn}:`, `        return ${b.fnName}(${fwd.join(', ')})`);
    }
    lines.push(
      '',
      `def bind_${areaSnake}_app(raw_externs: ${externsParamTypePy(sortedOwners)}) -> _Bound${areaPascal}App:`,
      `    return _Bound${areaPascal}App(raw_externs)`,
      '',
    );
  }
}

function emitPyStatefulApi(
  lines: string[],
  area: AreaEnv,
  irArea: IrArea,
  tables: NameTables,
  wireCtx: PyCompileContext,
  oracleCtx: PyCompileContext,
  meta: AppCodecMeta,
): void {
  const areaPascal = pascalAreaName(area.areaName);
  const areaStem = area.areaName.replace(/[^A-Za-z0-9_]/g, '_');

  const hasReads = area.transitiveReadsAreas.size > 0;
  lines.push(
    `${areaPascal}State: TypeAlias = _O_AreaOracleState`,
    '@dataclass(frozen=True)',
    'class StepOk:',
    `    next_state: ${areaPascal}State`,
    '    outcome: ActionOutcome',
    '    created: tuple[EntityHandle, ...]',
    '    ok: Literal[True] = True',
    '',
    '@dataclass(frozen=True)',
    'class StepDisabled:',
    '    action: str',
    "    reason: Literal['disabled'] = 'disabled'",
    '    ok: Literal[False] = False',
    '',
    'StepOutcome = StepOk | StepDisabled',
    '',
    'def _wrap_imported_ns(raw_imp: Any) -> Any:',
    '    if not isinstance(raw_imp, dict): return raw_imp',
    '    return SimpleNamespace(**{k: SimpleNamespace(**{ik: (_wrap_imported_ns(iv) if ik == "imported" else iv) for ik, iv in v.items()}) if isinstance(v, dict) else v for k, v in raw_imp.items()})',
    '',
    `def create_initial_${areaStem}_state(bounds: dict[str, int] | None = None, imported: dict[str, Any] | SimpleNamespace | None = None) -> ${areaPascal}State:`,
    hasReads
      ? '    _imp = imported if (imported is not None and not isinstance(imported, dict)) else (SimpleNamespace(**{**vars(_O_create_imported_states(bounds)), **vars(_wrap_imported_ns(imported))}) if isinstance(imported, dict) else None)'
      : '    _imp = _wrap_imported_ns(imported)',
    '    return _O_create_initial_state(bounds, _imp)',
    '',
  );

  if (irArea.actions.length === 0) {
    lines.push(
      `def can_run_${areaStem}_action(state: ${areaPascal}State, action_input: ActionInput) -> bool: return False`,
      `def step_${areaStem}_action(state: ${areaPascal}State, action_input: ActionInput) -> StepOutcome: return StepDisabled(action=action_input.action)`,
      '',
    );
  } else {
    emitPyActionBridge(lines, irArea, wireCtx, oracleCtx, meta);
    lines.push(
      `def can_run_${areaStem}_action(state: ${areaPascal}State, action_input: ActionInput) -> bool:`,
      '    return _O_can_run_action(state, _to_i_action_input(action_input))',
      `def step_${areaStem}_action(state: ${areaPascal}State, action_input: ActionInput) -> StepOutcome:`,
      '    call = _to_i_action_input(action_input)',
      '    if not _O_can_run_action(state, call): return StepDisabled(action=action_input.action)',
      '    res = _O_step_action(state, call)',
      '    return StepOk(next_state=res.next_state, outcome=_from_i_action_outcome(res.outcome), created=res.created_queue)',
      '',
    );
  }

  lines.push(`def run_${areaStem}_query(state: ${areaPascal}State, query_input: QueryInput) -> QueryOutcome:`);
  if (irArea.queries.length === 0) {
    lines.push("    raise ValueError('Area declares no queries')");
  } else {
    for (const iq of irArea.queries) {
      const q = tables.queriesToEmit.find(qt => qt.irQuery.area === area.areaName && qt.irQuery.name === iq.name);
      const qFn = q?.fnName ?? `fn_query_${pyIdent(iq.name)}`;
      const qArgs = [
        'EvalCtx(state=state)',
        ...iq.params.map(p => {
          const wk = resolveWireFieldName(p.name, meta.areaCodec);
          return compilePyCodecConvertExpr(
            `query_input.args.get(${JSON.stringify(wk)})`,
            p.type,
            wireCtx,
            meta,
            codecForType(p.type, meta),
            'to',
            oracleCtx,
          );
        }),
      ];
      const qCall = `${qFn}(${qArgs.join(', ')})`;
      const ro = codecForType(iq.returnType, meta);
      if (iq.errorType.kind !== 'never') {
        const eo = codecForType(iq.errorType, meta);
        const okC = compilePyCodecConvertExpr('_qr.value', iq.returnType, wireCtx, meta, ro, 'from', oracleCtx);
        const errC = compilePyCodecConvertExpr('_qr.value', iq.errorType, wireCtx, meta, eo, 'from', oracleCtx);
        lines.push(
          `    if query_input.query == ${JSON.stringify(iq.name)}: _qr = ${qCall}; return QueryOutcome(${JSON.stringify(iq.name)}, ok(${okC}) if _qr.ok else err(${errC}))`,
        );
      } else {
        const retExpr = compilePyCodecConvertExpr(qCall, iq.returnType, wireCtx, meta, ro, 'from', oracleCtx);
        lines.push(`    if query_input.query == ${JSON.stringify(iq.name)}: return QueryOutcome(${JSON.stringify(iq.name)}, ${retExpr})`);
      }
    }
    lines.push("    raise ValueError(f'Unknown query: {query_input.query}')");
  }
  lines.push('');

  lines.push(`def check_${areaStem}_invariants(state: ${areaPascal}State) -> list[str]:`);
  if (irArea.invariants.length === 0) {
    lines.push('    return []');
  } else {
    const invCtx = clonePyCtx(oracleCtx, { ctxVar: '_inv_ctx' });
    lines.push('    _inv_ctx = EvalCtx(state=state)', '    violated: list[str] = []');
    for (const inv of irArea.invariants) {
      lines.push(`    if not (${compilePyExpr(inv.expr, invCtx)}): violated.append(${JSON.stringify(inv.name)})`);
    }
    lines.push('    return violated');
  }
  lines.push('');
}

function emitPyActionBridge(
  lines: string[],
  irArea: IrArea,
  wireCtx: PyCompileContext,
  oracleCtx: PyCompileContext,
  meta: AppCodecMeta,
): void {
  const inputMap = irArea.actions.map(act => {
    const items = act.params.map(p => {
      const wk = resolveWireFieldName(p.name, meta.areaCodec);
      const value = compilePyCodecConvertExpr(
        `action_input.args.get(${JSON.stringify(wk)})`,
        p.type,
        wireCtx,
        meta,
        codecForType(p.type, meta),
        'to',
        oracleCtx,
      );
      return `${JSON.stringify(p.name)}: ${value}`;
    });
    return `${JSON.stringify(act.name)}: lambda action_input: _O_ActionCall(${JSON.stringify(act.name)}, {${items.join(', ')}})`;
  });
  lines.push(`_PY_TO_CALL: dict[str, Callable[[ActionInput], _O_ActionCall]] = {${inputMap.join(', ')}}`);
  lines.push(
    'def _to_i_action_input(action_input: ActionInput) -> _O_ActionCall:',
    '    conv = _PY_TO_CALL.get(action_input.action)',
    "    if conv is None: raise ValueError(f'Unknown action: {action_input.action}')",
    '    return conv(action_input)',
  );

  const outcomeMap = irArea.actions.map(act => {
    const ro = codecForType(act.returnType, meta);
    const eo = codecForType(act.errorType, meta);
    const expr =
      act.errorType.kind !== 'never'
        ? `ok(${compilePyCodecConvertExpr('out.result.value', act.returnType, wireCtx, meta, ro, 'from', oracleCtx)}) if out.result.ok else err(${compilePyCodecConvertExpr('out.result.value', act.errorType, wireCtx, meta, eo, 'from', oracleCtx)})`
        : compilePyCodecConvertExpr('out.result', act.returnType, wireCtx, meta, ro, 'from', oracleCtx);
    return `${JSON.stringify(act.name)}: lambda out: ActionOutcome(${JSON.stringify(act.name)}, ${expr})`;
  });
  lines.push(`_PY_FROM_OUTCOME: dict[str, Callable[[_O_ActionOutcome], ActionOutcome]] = {${outcomeMap.join(', ')}}`);
  lines.push(
    'def _from_i_action_outcome(out: _O_ActionOutcome) -> ActionOutcome:',
    '    conv = _PY_FROM_OUTCOME.get(out.action)',
    '    return ActionOutcome(out.action, out.result) if conv is None else conv(out)',
  );
}
