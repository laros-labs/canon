/**
 * Python 3.12+ async `workflow` codegen emitter.
 *
 * Reuses `IrWorkflow` / `IrWorkflowStmt` / `IrParam` from Core IR,
 * `collectWorkflowDeps` from `emitter-sdk.ts`, rule import / inlining via
 * `workflow-rules.ts`, and exact `Decimal` / expression lowering via `workflow-expr.ts`.
 */

import {
  collectExternReferencedNamedTypes,
  collectUnboundResultActionErrors,
  collectWorkflowDeps,
  collectWorkflowTypes,
  groupWorkflowItemsBy as groupBy,
  planExternNamedTypeImports,
  resolveAreaAppCodec,
  snakeToPascal,
  toSnakeCase,
  unwrapType,
  type AppCodecMeta,
  type AreaEnv,
  type CodecOptions,
  type IrParam,
  type IrWorkflow,
  type IrWorkflowStmt,
  type ProgramEnv,
  type SemType,
  type TsFamilyCodegenConfig,
  type WorkflowDepsPlan,
  type WorkflowStepSig,
} from '../../../core/emitter-sdk.ts';
import {
  emitPyPatCheck,
  emitPyWfDecimalHelpers,
  emitPyWfExpr,
  emitPyWfNamedTypeDefs,
  pyWfType,
  safePyWfIdent,
  type PyWfExprEnv,
  type PyWfHelperFlags,
  type PyWfRuleCallTarget,
} from './workflow-expr.ts';
import {
  buildPyStateFieldExprMap,
  emitInlinedPyRule,
  emitPyStateFieldsProtocol,
  resolvePyWorkflowRules,
} from './workflow-rules.ts';

export type { IrParam, IrWorkflow, IrWorkflowStmt };
export type WorkflowParam = IrParam;

export interface PyWorkflowEmitOptions {
  readonly area?: AreaEnv;
  readonly program?: ProgramEnv;
  readonly codec?: CodecOptions;
  readonly enum_strip_prefix?: boolean;
  readonly enum_prefixes?: Readonly<Record<string, string>>;
  readonly importTypesFrom?: string;
  readonly includePrivate?: boolean;
  readonly importRulesFrom?: string;
  readonly resolveCrossAreaRulesFrom?: (ownerArea: string) => string | undefined;
  readonly isExportedFromRules?: (ownerArea: string, ruleFnName: string) => boolean;
}

function buildPyWorkflowCodecEnv(options?: PyWorkflowEmitOptions): {
  readonly areaMeta?: AppCodecMeta;
  readonly codec?: CodecOptions;
} {
  const codecCfg: TsFamilyCodegenConfig | undefined =
    options?.enum_strip_prefix !== undefined || options?.enum_prefixes !== undefined
      ? {
          runtime_roots: [],
          areas: {},
          imports: {},
          bigint_types: [],
          bigint_areas: [],
          ...(options.enum_strip_prefix !== undefined ? { enum_strip_prefix: options.enum_strip_prefix } : {}),
          enum_prefixes: options.enum_prefixes ?? {},
        }
      : undefined;
  const areaMeta =
    options?.area !== undefined
      ? resolveAreaAppCodec(options.area, options.codec, 'python', options.program, codecCfg)
      : undefined;
  return {
    ...(areaMeta !== undefined ? { areaMeta } : {}),
    ...(options?.codec !== undefined ? { codec: options.codec } : {}),
  };
}

function emitPyMethodProtocol(clsName: string, methods: Iterable<WorkflowStepSig>, lines: string[]): void {
  lines.push(`class ${clsName}(Protocol):`);
  for (const m of methods) {
    const params = ['self', ...m.argTypes.map((t, i) => `arg${i}: ${pyWfType(t)}`)].join(', ');
    const ret = pyWfType(m.resultType);
    lines.push(`    def ${safePyWfIdent(toSnakeCase(m.name))}(${params}) -> Awaitable[${ret}] | ${ret}: ...`);
  }
  lines.push('');
}

function emitPyAreaProtocolGroup(
  wfPascal: string,
  suffix: string,
  fieldKey: string,
  entries: Iterable<WorkflowStepSig>,
  lines: string[],
  depsFields: string[],
): void {
  const areaProtos: string[] = [];
  for (const [area, items] of groupBy(entries, e => e.area)) {
    const cls = `_${wfPascal}${snakeToPascal(area)}${suffix}`;
    emitPyMethodProtocol(cls, items, lines);
    areaProtos.push(`${safePyWfIdent(area)}: ${cls}`);
  }
  if (areaProtos.length === 0) return;
  lines.push(`class _${wfPascal}${suffix}(Protocol):`);
  for (const f of areaProtos) lines.push(`    ${f}`);
  lines.push('');
  depsFields.push(`${fieldKey}: _${wfPascal}${suffix}`);
}

function emitPyDepsProtocols(wfPascal: string, deps: WorkflowDepsPlan): string[] {
  const lines: string[] = [];
  const depsFields: string[] = [];
  emitPyAreaProtocolGroup(wfPascal, 'Actions', 'actions', deps.actions.values(), lines, depsFields);
  emitPyAreaProtocolGroup(wfPascal, 'Queries', 'queries', deps.queries.values(), lines, depsFields);
  if (deps.ports.size > 0) {
    const areaProtos: string[] = [];
    for (const [area, areaItems] of groupBy(deps.ports.values(), p => p.area)) {
      const portFields: string[] = [];
      for (const [port, ops] of groupBy(areaItems, p => p.port!)) {
        const portCls = `_${wfPascal}${snakeToPascal(area)}${snakeToPascal(port)}Port`;
        emitPyMethodProtocol(portCls, ops, lines);
        portFields.push(`${safePyWfIdent(snakeToPascal(port))}: ${portCls}`);
      }
      const areaCls = `_${wfPascal}${snakeToPascal(area)}Ports`;
      lines.push(`class ${areaCls}(Protocol):`);
      for (const f of portFields) lines.push(`    ${f}`);
      lines.push('');
      areaProtos.push(`${safePyWfIdent(area)}: ${areaCls}`);
    }
    lines.push(`class _${wfPascal}Ports(Protocol):`);
    for (const f of areaProtos) lines.push(`    ${f}`);
    lines.push('');
    depsFields.push(`ports: _${wfPascal}Ports`);
  }
  emitPyStateFieldsProtocol(wfPascal, deps.stateFields, lines, depsFields);
  if (deps.usesSleep === true) {
    depsFields.push('def sleep(self, ms: int) -> Awaitable[None] | None: ...');
  }
  lines.push(`class ${wfPascal}Deps(Protocol):`);
  for (const f of depsFields) lines.push(`    ${f}`);
  if (depsFields.length === 0) lines.push('    pass');
  return lines;
}

function emitPyActionStep(
  stmt: Extract<IrWorkflowStmt, { kind: 'wf_step_action' }>,
  curEnv: PyWfExprEnv,
  indent: string,
  tmpCounter: { value: number },
): { readonly lines: string[]; readonly bind?: readonly [string, string] } {
  const args = stmt.args.map(a => emitPyWfExpr(a, curEnv)).join(', ');
  const target = `_wf_deps.actions.${safePyWfIdent(stmt.area)}.${safePyWfIdent(toSnakeCase(stmt.action))}`;
  const call = `await _wf_run_action_tx(getattr(_wf_deps, "store", None), lambda: ${target}(${args}))`;
  if (stmt.bind !== undefined) {
    const vName = safePyWfIdent(stmt.bind);
    return { lines: [`${indent}${vName}: ${pyWfType(stmt.resultType)} = ${call}`], bind: [stmt.bind, vName] };
  }
  if (unwrapType(stmt.resultType).kind === 'result') {
    tmpCounter.value += 1;
    const rVar = `_wf_act_${tmpCounter.value}`;
    return {
      lines: [
        `${indent}${rVar}: ${pyWfType(stmt.resultType)} = ${call}`,
        `${indent}if isinstance(${rVar}, dict) and len(${rVar}) == 2 and ${rVar}.get("ok") is False and "value" in ${rVar}:`,
        `${indent}    return WorkflowRefused(error=${rVar}["value"])`,
      ],
    };
  }
  return { lines: [`${indent}${call}`] };
}

function emitPyMatchStmt(
  stmt: Extract<IrWorkflowStmt, { kind: 'wf_match' }>,
  curEnv: PyWfExprEnv,
  indent: string,
  wrapReturn: (exprCode: string) => string,
  tmpCounter: { value: number },
  out: string[],
): boolean {
  tmpCounter.value += 1;
  const scrVar = `_wf_m_${tmpCounter.value}`;
  out.push(`${indent}${scrVar} = ${emitPyWfExpr(stmt.scrutinee, curEnv)}`);
  let allRet = stmt.arms.length > 0;
  let sawCatchAll = false;
  for (let i = 0; i < stmt.arms.length; i++) {
    const arm = stmt.arms[i]!;
    const { cond, bindings } = emitPyPatCheck(arm.pattern, scrVar, curEnv);
    const isCatchAll = cond === 'True';
    const header = i === 0 ? (isCatchAll ? 'if True:' : `if ${cond}:`) : isCatchAll ? 'else:' : `elif ${cond}:`;
    out.push(`${indent}${header}`);
    const armVars = new Map(curEnv.vars);
    for (const b of bindings) {
      out.push(`${indent}    ${b.name} = ${b.expr}`);
      armVars.set(b.raw, b.name);
    }
    const armRet =
      arm.stmts.length > 0
        ? emitPyStmts(arm.stmts, { ...curEnv, vars: armVars }, `${indent}    `, wrapReturn, tmpCounter, out)
        : (out.push(`${indent}    pass`), false);
    if (!armRet) allRet = false;
    if (isCatchAll) {
      sawCatchAll = true;
      break;
    }
  }
  if (stmt.arms.length > 0 && !sawCatchAll) {
    out.push(`${indent}else:`);
    out.push(`${indent}    raise RuntimeError("Non-exhaustive match in workflow")`);
  }
  return allRet;
}

function emitPyStmts(
  stmts: readonly IrWorkflowStmt[],
  env: PyWfExprEnv,
  indent: string,
  wrapReturn: (exprCode: string) => string,
  tmpCounter: { value: number },
  out: string[],
): boolean {
  const vars = new Map(env.vars);
  let curEnv: PyWfExprEnv = { ...env, vars };
  const bindLocal = (raw: string, pyName: string): void => {
    vars.set(raw, pyName);
    curEnv = { ...curEnv, vars: new Map(vars) };
  };
  for (const stmt of stmts) {
    if (stmt.kind === 'wf_return') {
      out.push(`${indent}return ${wrapReturn(emitPyWfExpr(stmt.value, curEnv))}`);
      return true;
    }
    if (stmt.kind === 'wf_if') {
      out.push(`${indent}if ${emitPyWfExpr(stmt.cond, curEnv)}:`);
      const thenRet = stmt.thenStmts.length > 0
        ? emitPyStmts(stmt.thenStmts, curEnv, `${indent}    `, wrapReturn, tmpCounter, out)
        : (out.push(`${indent}    pass`), false);
      if (stmt.elseStmts.length > 0) {
        out.push(`${indent}else:`);
        const elseRet = emitPyStmts(stmt.elseStmts, curEnv, `${indent}    `, wrapReturn, tmpCounter, out);
        if (thenRet && elseRet) return true;
      }
      continue;
    }
    if (stmt.kind === 'wf_step_action') {
      const emitted = emitPyActionStep(stmt, curEnv, indent, tmpCounter);
      out.push(...emitted.lines);
      if (emitted.bind !== undefined) bindLocal(emitted.bind[0], emitted.bind[1]);
      continue;
    }
    if (stmt.kind === 'wf_match') {
      if (emitPyMatchStmt(stmt, curEnv, indent, wrapReturn, tmpCounter, out)) return true;
      continue;
    }
    if (stmt.kind === 'wf_step_sleep') {
      const durExpr = emitPyWfExpr(stmt.duration, curEnv);
      if (unwrapType(stmt.duration.type).kind === 'duration') {
        tmpCounter.value += 1;
        const dVar = `_wf_dur_${tmpCounter.value}`;
        out.push(`${indent}${dVar} = ${durExpr}`);
        out.push(`${indent}await _wf_maybe_await(_wf_deps.sleep(int(getattr(${dVar}, "ticks", ${dVar}))))`);
      } else {
        out.push(`${indent}await _wf_maybe_await(_wf_deps.sleep(${durExpr}))`);
      }
      continue;
    }
    const rawBind = stmt.kind === 'wf_let' ? stmt.name : stmt.bind;
    const vName = safePyWfIdent(rawBind);
    const args = stmt.kind === 'wf_let' ? '' : stmt.args.map(a => emitPyWfExpr(a, curEnv)).join(', ');
    const rhs =
      stmt.kind === 'wf_let'
        ? emitPyWfExpr(stmt.value, curEnv)
        : stmt.kind === 'wf_step_query'
          ? `await _wf_maybe_await(_wf_deps.queries.${safePyWfIdent(stmt.area)}.${safePyWfIdent(toSnakeCase(stmt.query))}(${args}))`
          : `await _wf_maybe_await(_wf_deps.ports.${safePyWfIdent(stmt.area)}.${safePyWfIdent(snakeToPascal(stmt.port))}.${safePyWfIdent(toSnakeCase(stmt.op))}(${args}))`;
    const ann = pyWfType(stmt.kind === 'wf_let' ? stmt.type : stmt.resultType);
    out.push(`${indent}${vName}: ${ann} = ${rhs}`);
    bindLocal(rawBind, vName);
  }
  return false;
}

function emitPyEnsuresHelper(
  wf: IrWorkflow,
  okType: string,
  errType: string,
  baseEnv: PyWfExprEnv,
  lines: string[],
): void {
  if (wf.ensures.length === 0) return;
  lines.push(`    def _check_ensures(_result: ${okType}) -> WorkflowOutcome[${okType}, ${errType}]:`);
  for (let i = 0; i < wf.ensures.length; i++) {
    const ens = wf.ensures[i]!;
    const ensVars = new Map(baseEnv.vars);
    ensVars.set(ens.binder ?? 'result', '_result');
    lines.push(`        if not (${emitPyWfExpr(ens.pred, { ...baseEnv, vars: ensVars })}):`);
    lines.push(`            return WorkflowEnsuresViolation(message=${JSON.stringify(`Workflow "${wf.name}" ensures clause #${i + 1} failed.`)})`);
  }
  lines.push(`        return WorkflowOk(value=_result)`);
}

function emitSinglePyWorkflow(
  wf: IrWorkflow,
  deps: WorkflowDepsPlan,
  ruleCalls: ReadonlyMap<string, PyWfRuleCallTarget>,
  defaultArea: string,
  helpers: PyWfHelperFlags,
  codecEnv: { readonly areaMeta?: AppCodecMeta; readonly codec?: CodecOptions },
): string {
  const wfPascal = snakeToPascal(wf.name);
  const okType = pyWfType(wf.returnType);
  const rawErrTypes: SemType[] = wf.refuses.map(r => r.error.type);
  collectUnboundResultActionErrors(wf.body, rawErrTypes);
  const errTypes = [...new Set(rawErrTypes.map(pyWfType))];
  const errType = errTypes.length > 0 ? errTypes.join(' | ') : 'Any';

  const lines: string[] = [];
  lines.push(...emitPyDepsProtocols(wfPascal, deps), '');
  const params = [`_wf_deps: ${wfPascal}Deps`, ...wf.params.map(p => `${safePyWfIdent(p.name)}: ${pyWfType(p.type)}`)];
  lines.push(`async def run_${safePyWfIdent(wf.name)}(${params.join(', ')}) -> WorkflowOutcome[${okType}, ${errType}]:`);

  const vars = new Map<string, string>();
  for (const p of wf.params) vars.set(p.name, safePyWfIdent(p.name));
  const baseEnv: PyWfExprEnv = {
    vars,
    helpers,
    stateFields: buildPyStateFieldExprMap(deps.stateFields),
    stateRoot: '_wf_deps.state',
    ruleCalls,
    defaultArea,
    ...(codecEnv.areaMeta !== undefined ? { areaMeta: codecEnv.areaMeta } : {}),
    ...(codecEnv.codec !== undefined ? { codec: codecEnv.codec } : {}),
  };

  for (const req of wf.requires) {
    lines.push(`    if not (${emitPyWfExpr(req, baseEnv)}):`);
    lines.push(`        return WorkflowDisabled()`);
  }
  for (const ref of wf.refuses) {
    lines.push(`    if ${emitPyWfExpr(ref.cond, baseEnv)}:`);
    lines.push(`        return WorkflowRefused(error=${emitPyWfExpr(ref.error, baseEnv)})`);
  }

  const wrapReturn = (exprCode: string): string =>
    wf.ensures.length === 0 ? `WorkflowOk(value=${exprCode})` : `_check_ensures(${exprCode})`;
  emitPyEnsuresHelper(wf, okType, errType, baseEnv, lines);

  const alwaysReturned = emitPyStmts(wf.body, baseEnv, '    ', wrapReturn, { value: 0 }, lines);
  if (!alwaysReturned) {
    if (unwrapType(wf.returnType).kind === 'unit') {
      lines.push(`    return ${wrapReturn('None')}`);
    } else {
      lines.push(`    return WorkflowEnsuresViolation(message=${JSON.stringify(`Workflow "${wf.name}" completed without returning a value.`)})`);
    }
  }
  return lines.join('\n');
}

/** Emits Python code for a single `IrWorkflow` (without shared module header). */
export function emitPythonWorkflow(wf: IrWorkflow, options?: PyWorkflowEmitOptions): string {
  const areaName = options?.area?.areaName ?? '';
  const deps = collectWorkflowDeps(wf, areaName);
  const rules = resolvePyWorkflowRules(areaName, [deps], options ?? {});
  const helpers: PyWfHelperFlags = { needsDecimalHelpers: false };
  return emitSinglePyWorkflow(wf, deps, rules.ruleCalls, areaName, helpers, buildPyWorkflowCodecEnv(options));
}

/** Emits a Python 3.12+ module containing `pub workflow` runners for `areaName`. */
export function emitPythonWorkflowModule(
  areaName: string,
  workflows: readonly IrWorkflow[],
  options?: PyWorkflowEmitOptions,
): string {
  const selected = options?.includePrivate ? workflows : workflows.filter(w => w.isPub);
  const depsPerWf = selected.map(wf => collectWorkflowDeps(wf, areaName));
  const rulePlan = resolvePyWorkflowRules(areaName, depsPerWf, options ?? {});
  const allTypes = [...collectWorkflowTypes(selected), ...rulePlan.extraTypes];
  const named = collectExternReferencedNamedTypes([], allTypes);
  const { importsByModule, standalone } = planExternNamedTypeImports(
    named,
    options?.area,
    options?.importTypesFrom,
  );

  const codecEnv = buildPyWorkflowCodecEnv(options);
  const helpers: PyWfHelperFlags = { needsDecimalHelpers: false };
  const inlinedBlocks = rulePlan.inlineRules.map(ir =>
    emitInlinedPyRule(ir.irRule, ir.ident, ir.stateFields, helpers, rulePlan.ruleCalls, codecEnv),
  );
  const bodyBlocks = selected.map((wf, idx) =>
    emitSinglePyWorkflow(wf, depsPerWf[idx]!, rulePlan.ruleCalls, areaName, helpers, codecEnv),
  );

  const lines: string[] = [
    `# Generated by Canon — ${areaName} workflows (do not edit).`,
    'from __future__ import annotations',
    'from dataclasses import dataclass, replace',
    'from decimal import Decimal, localcontext as _dec_localcontext',
    'import inspect',
    'from typing import Any, Awaitable, Callable, Generic, Literal, Protocol, TypeVar, Union',
    '',
  ];
  for (const grp of importsByModule) {
    lines.push(`from ${grp.from} import ${grp.names.join(', ')}`);
  }
  for (const [mod, specs] of rulePlan.importsByModule) {
    lines.push(`from ${mod} import ${specs.join(', ')}`);
  }
  if (importsByModule.length > 0 || rulePlan.importsByModule.size > 0) lines.push('');
  lines.push(...emitPyWfNamedTypeDefs(standalone, codecEnv));
  lines.push(
    '_T = TypeVar("_T")',
    '_E = TypeVar("_E")',
    '',
    '@dataclass(frozen=True)',
    'class WorkflowOk(Generic[_T]):',
    '    value: _T',
    '    status: Literal["ok"] = "ok"',
    '',
    '@dataclass(frozen=True)',
    'class WorkflowDisabled:',
    '    status: Literal["disabled"] = "disabled"',
    '',
    '@dataclass(frozen=True)',
    'class WorkflowRefused(Generic[_E]):',
    '    error: _E',
    '    status: Literal["refused"] = "refused"',
    '',
    '@dataclass(frozen=True)',
    'class WorkflowEnsuresViolation:',
    '    message: str',
    '    status: Literal["ensures_violation"] = "ensures_violation"',
    '',
    'WorkflowOutcome = Union[WorkflowOk[_T], WorkflowDisabled, WorkflowRefused[_E], WorkflowEnsuresViolation]',
    '',
    'class WorkflowStoreHooks(Protocol):',
    '    def begin_tx(self) -> Awaitable[None] | None: ...',
    '    def commit_tx(self) -> Awaitable[None] | None: ...',
    '    def rollback_tx(self) -> Awaitable[None] | None: ...',
    '',
    'async def _wf_maybe_await(val: Awaitable[_T] | _T) -> _T:',
    '    if inspect.isawaitable(val):',
    '        return await val',
    '    return val',
    '',
    'async def _wf_run_action_tx(store: Any, fn: Callable[[], Awaitable[_T] | _T]) -> _T:',
    '    if store is not None and hasattr(store, "begin_tx") and store.begin_tx is not None:',
    '        await _wf_maybe_await(store.begin_tx())',
    '    try:',
    '        res = await _wf_maybe_await(fn())',
    '        if isinstance(res, dict) and len(res) == 2 and res.get("ok") is False and "value" in res:',
    '            if store is not None and hasattr(store, "rollback_tx") and store.rollback_tx is not None:',
    '                await _wf_maybe_await(store.rollback_tx())',
    '        elif store is not None and hasattr(store, "commit_tx") and store.commit_tx is not None:',
    '            await _wf_maybe_await(store.commit_tx())',
    '        return res',
    '    except BaseException:',
    '        if store is not None and hasattr(store, "rollback_tx") and store.rollback_tx is not None:',
    '            await _wf_maybe_await(store.rollback_tx())',
    '        raise',
    '',
  );
  if (helpers.needsDecimalHelpers) {
    lines.push(...emitPyWfDecimalHelpers());
  }
  for (const r of inlinedBlocks) lines.push(r, '');
  for (const b of bodyBlocks) lines.push(b, '');
  return lines.join('\n');
}
