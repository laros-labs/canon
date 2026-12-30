/**
 * Python 3.12+ async `workflow` codegen emitter.
 *
 * Reuses `IrWorkflow` / `IrWorkflowStmt` / `IrParam` from Core IR, honors
 * `area` / `program` / `importTypesFrom` for real named types (enums, records,
 * unions, refined aliases), and delegates expression lowering to `workflow-expr.ts`.
 */

import {
  collectExternReferencedNamedTypes,
  collectWorkflowTypes,
  groupWorkflowItemsBy as groupBy,
  planExternNamedTypeImports,
  snakeToPascal,
  toSnakeCase,
  unwrapType,
  type AreaEnv,
  type IrParam,
  type IrWorkflow,
  type IrWorkflowStmt,
  type ProgramEnv,
  type SemType,
} from '../../../core/emitter-sdk.ts';
import {
  emitPyWfExpr,
  emitPyWfNamedTypeDefs,
  pyWfType,
  safePyWfIdent,
} from './workflow-expr.ts';

export type { IrParam, IrWorkflow, IrWorkflowStmt };
export type WorkflowParam = IrParam;

export interface PyWorkflowEmitOptions {
  readonly area?: AreaEnv;
  readonly program?: ProgramEnv;
  readonly importTypesFrom?: string;
  readonly includePrivate?: boolean;
}

interface StepSig {
  readonly area: string;
  readonly name: string;
  readonly port?: string;
  readonly argTypes: readonly SemType[];
  readonly resultType: SemType;
}

interface CollectedWorkflowDeps {
  readonly actions: Map<string, StepSig>;
  readonly queries: Map<string, StepSig>;
  readonly ports: Map<string, StepSig>;
}

function collectWorkflowDeps(stmts: readonly IrWorkflowStmt[], out: CollectedWorkflowDeps): void {
  for (const s of stmts) {
    switch (s.kind) {
      case 'wf_step_action': {
        const key = `${s.area}::${s.action}`;
        if (!out.actions.has(key)) out.actions.set(key, { area: s.area, name: s.action, argTypes: s.args.map(a => a.type), resultType: s.resultType });
        break;
      }
      case 'wf_step_query': {
        const key = `${s.area}::${s.query}`;
        if (!out.queries.has(key)) out.queries.set(key, { area: s.area, name: s.query, argTypes: s.args.map(a => a.type), resultType: s.resultType });
        break;
      }
      case 'wf_step_port': {
        const key = `${s.area}::${s.port}::${s.op}`;
        if (!out.ports.has(key)) out.ports.set(key, { area: s.area, name: s.op, port: s.port, argTypes: s.args.map(a => a.type), resultType: s.resultType });
        break;
      }
      case 'wf_if':
        collectWorkflowDeps(s.thenStmts, out);
        collectWorkflowDeps(s.elseStmts, out);
        break;
      default:
        break;
    }
  }
}

function emitPyMethodProtocol(clsName: string, methods: Iterable<StepSig>, lines: string[]): void {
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
  entries: Iterable<StepSig>,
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

function emitPyDepsProtocols(wfPascal: string, deps: CollectedWorkflowDeps): string[] {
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
  lines.push(`class ${wfPascal}Deps(Protocol):`);
  for (const f of depsFields) lines.push(`    ${f}`);
  if (depsFields.length === 0) lines.push('    pass');
  return lines;
}

function emitPyStmts(
  stmts: readonly IrWorkflowStmt[],
  vars: Map<string, string>,
  indent: string,
  wrapReturn: (exprCode: string) => string,
  out: string[],
): boolean {
  for (const stmt of stmts) {
    switch (stmt.kind) {
      case 'wf_let': {
        const vName = safePyWfIdent(stmt.name);
        out.push(`${indent}${vName}: ${pyWfType(stmt.type)} = ${emitPyWfExpr(stmt.value, vars)}`);
        vars.set(stmt.name, vName);
        break;
      }
      case 'wf_step_action': {
        const args = stmt.args.map(a => emitPyWfExpr(a, vars)).join(', ');
        const target = `_wf_deps.actions.${safePyWfIdent(stmt.area)}.${safePyWfIdent(toSnakeCase(stmt.action))}`;
        const call = `await _wf_run_action_tx(getattr(_wf_deps, "store", None), lambda: ${target}(${args}))`;
        if (stmt.bind !== undefined) {
          const vName = safePyWfIdent(stmt.bind);
          out.push(`${indent}${vName}: ${pyWfType(stmt.resultType)} = ${call}`);
          vars.set(stmt.bind, vName);
        } else {
          out.push(`${indent}${call}`);
        }
        break;
      }
      case 'wf_step_query': {
        const args = stmt.args.map(a => emitPyWfExpr(a, vars)).join(', ');
        const vName = safePyWfIdent(stmt.bind);
        out.push(`${indent}${vName}: ${pyWfType(stmt.resultType)} = await _wf_maybe_await(_wf_deps.queries.${safePyWfIdent(stmt.area)}.${safePyWfIdent(toSnakeCase(stmt.query))}(${args}))`);
        vars.set(stmt.bind, vName);
        break;
      }
      case 'wf_step_port': {
        const args = stmt.args.map(a => emitPyWfExpr(a, vars)).join(', ');
        const vName = safePyWfIdent(stmt.bind);
        out.push(`${indent}${vName}: ${pyWfType(stmt.resultType)} = await _wf_maybe_await(_wf_deps.ports.${safePyWfIdent(stmt.area)}.${safePyWfIdent(snakeToPascal(stmt.port))}.${safePyWfIdent(toSnakeCase(stmt.op))}(${args}))`);
        vars.set(stmt.bind, vName);
        break;
      }
      case 'wf_if': {
        out.push(`${indent}if ${emitPyWfExpr(stmt.cond, vars)}:`);
        const thenRet = stmt.thenStmts.length > 0
          ? emitPyStmts(stmt.thenStmts, new Map(vars), `${indent}    `, wrapReturn, out)
          : (out.push(`${indent}    pass`), false);
        if (stmt.elseStmts.length > 0) {
          out.push(`${indent}else:`);
          const elseRet = emitPyStmts(stmt.elseStmts, new Map(vars), `${indent}    `, wrapReturn, out);
          if (thenRet && elseRet) return true;
        }
        break;
      }
      case 'wf_return': {
        out.push(`${indent}return ${wrapReturn(emitPyWfExpr(stmt.value, vars))}`);
        return true;
      }
    }
  }
  return false;
}

function emitPyEnsuresHelper(
  wf: IrWorkflow,
  okType: string,
  errType: string,
  vars: ReadonlyMap<string, string>,
  lines: string[],
): void {
  if (wf.ensures.length === 0) return;
  lines.push(`    def _check_ensures(_result: ${okType}) -> WorkflowOutcome[${okType}, ${errType}]:`);
  for (let i = 0; i < wf.ensures.length; i++) {
    const ens = wf.ensures[i]!;
    const ensVars = new Map(vars);
    ensVars.set(ens.binder ?? 'result', '_result');
    lines.push(`        if not (${emitPyWfExpr(ens.pred, ensVars)}):`);
    lines.push(`            return WorkflowEnsuresViolation(message=${JSON.stringify(`Workflow "${wf.name}" ensures clause #${i + 1} failed.`)})`);
  }
  lines.push(`        return WorkflowOk(value=_result)`);
}

/** Emits Python code for a single `IrWorkflow` (without shared module header). */
export function emitPythonWorkflow(wf: IrWorkflow, options?: PyWorkflowEmitOptions): string {
  const wfPascal = snakeToPascal(wf.name);
  const deps: CollectedWorkflowDeps = { actions: new Map(), queries: new Map(), ports: new Map() };
  collectWorkflowDeps(wf.body, deps);

  const okType = pyWfType(wf.returnType);
  const errTypes = [...new Set(wf.refuses.map(r => pyWfType(r.error.type)))];
  const errType = errTypes.length > 0 ? errTypes.join(' | ') : 'Any';

  const lines: string[] = [];
  if (options?.includePrivate === undefined && options?.area === undefined && options?.importTypesFrom === undefined) {
    // Standalone single-workflow emission keeps output compact.
  }
  lines.push(...emitPyDepsProtocols(wfPascal, deps), '');
  const params = [`_wf_deps: ${wfPascal}Deps`, ...wf.params.map(p => `${safePyWfIdent(p.name)}: ${pyWfType(p.type)}`)];
  lines.push(`async def run_${safePyWfIdent(wf.name)}(${params.join(', ')}) -> WorkflowOutcome[${okType}, ${errType}]:`);

  const vars = new Map<string, string>();
  for (const p of wf.params) vars.set(p.name, safePyWfIdent(p.name));

  for (const req of wf.requires) {
    lines.push(`    if not (${emitPyWfExpr(req, vars)}):`);
    lines.push(`        return WorkflowDisabled()`);
  }
  for (const ref of wf.refuses) {
    lines.push(`    if ${emitPyWfExpr(ref.cond, vars)}:`);
    lines.push(`        return WorkflowRefused(error=${emitPyWfExpr(ref.error, vars)})`);
  }

  const wrapReturn = (exprCode: string): string =>
    wf.ensures.length === 0 ? `WorkflowOk(value=${exprCode})` : `_check_ensures(${exprCode})`;
  emitPyEnsuresHelper(wf, okType, errType, vars, lines);

  const alwaysReturned = emitPyStmts(wf.body, vars, '    ', wrapReturn, lines);
  if (!alwaysReturned) {
    if (unwrapType(wf.returnType).kind === 'unit') {
      lines.push(`    return ${wrapReturn('None')}`);
    } else {
      lines.push(`    return WorkflowEnsuresViolation(message=${JSON.stringify(`Workflow "${wf.name}" completed without returning a value.`)})`);
    }
  }
  return lines.join('\n');
}

/** Emits a Python 3.12+ module containing `pub workflow` runners for `areaName`. */
export function emitPythonWorkflowModule(
  areaName: string,
  workflows: readonly IrWorkflow[],
  options?: PyWorkflowEmitOptions,
): string {
  const selected = options?.includePrivate ? workflows : workflows.filter(w => w.isPub);
  const allTypes = collectWorkflowTypes(selected);
  const named = collectExternReferencedNamedTypes([], allTypes);
  const { importsByModule, standalone } = planExternNamedTypeImports(
    named,
    options?.area,
    options?.importTypesFrom,
  );

  const lines: string[] = [
    `# Generated by Canon — ${areaName} workflows (do not edit).`,
    'from __future__ import annotations',
    'from dataclasses import dataclass, replace',
    'from decimal import Decimal',
    'import inspect',
    'from typing import Any, Awaitable, Callable, Generic, Literal, Protocol, TypeVar, Union',
    '',
  ];
  for (const grp of importsByModule) {
    lines.push(`from ${grp.from} import ${grp.names.join(', ')}`);
  }
  if (importsByModule.length > 0) lines.push('');
  lines.push(...emitPyWfNamedTypeDefs(standalone));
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
  for (const wf of selected) {
    lines.push(emitPythonWorkflow(wf, options), '');
  }
  return lines.join('\n');
}
