/**
 * TypeScript async `workflow` codegen emitter.
 *
 * Reuses `IrWorkflow` / `IrWorkflowStmt` / `IrParam` from Core IR, `glue-shared.ts`
 * type/result import planning (`importTypesFrom`, `runtimeImportFrom`, `CanonResult`),
 * and `workflow-expr.ts` for TS `app`-aligned expressions (sorted-array `Set`, `{ tag }`
 * unions, `Map`, `match`, comprehensions, and `list_*` combinators).
 */

import {
  collectExternReferencedNamedTypes,
  collectWorkflowTypes,
  groupWorkflowItemsBy as groupBy,
  snakeToPascal,
  toCamelFunctionName,
  typeContainsResult,
  unwrapType,
  type CodecOptions,
  type IrParam,
  type IrWorkflow,
  type IrWorkflowStmt,
  type SemType,
} from '../../../core/emitter-sdk.ts';
import {
  emitTsGlueTypeAndResultLines,
  resolveTsGlueSetup,
  TS_CANON_EQ_LINES,
  type TsGlueEmitOptions,
} from './glue-shared.ts';
import {
  emitTsWfExpr,
  emitTsWfSetHelpers,
  safeTsWfIdent,
  type TsWfExprEnv,
  type TsWfHelperFlags,
} from './workflow-expr.ts';

export type { IrParam, IrWorkflow, IrWorkflowStmt };
export type WorkflowParam = IrParam;

export interface TsWorkflowEmitOptions extends TsGlueEmitOptions {
  readonly codec?: CodecOptions;
  readonly intMode?: 'bigint' | 'number';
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
    if (s.kind === 'wf_step_action') {
      const k = `${s.area}::${s.action}`;
      if (!out.actions.has(k)) out.actions.set(k, { area: s.area, name: s.action, argTypes: s.args.map(a => a.type), resultType: s.resultType });
    } else if (s.kind === 'wf_step_query') {
      const k = `${s.area}::${s.query}`;
      if (!out.queries.has(k)) out.queries.set(k, { area: s.area, name: s.query, argTypes: s.args.map(a => a.type), resultType: s.resultType });
    } else if (s.kind === 'wf_step_port') {
      const k = `${s.area}::${s.port}::${s.op}`;
      if (!out.ports.has(k)) out.ports.set(k, { area: s.area, name: s.op, port: s.port, argTypes: s.args.map(a => a.type), resultType: s.resultType });
    } else if (s.kind === 'wf_if') {
      collectWorkflowDeps(s.thenStmts, out);
      collectWorkflowDeps(s.elseStmts, out);
    }
  }
}

function emitTsDepsInterface(wfPascal: string, deps: CollectedWorkflowDeps, tsType: (t: SemType) => string): string[] {
  const sigLine = (s: StepSig, ind: string): string =>
    `${ind}readonly ${safeTsWfIdent(toCamelFunctionName(s.name))}: (${s.argTypes.map((t, i) => `arg${i}: ${tsType(t)}`).join(', ')}) => Promise<${tsType(s.resultType)}> | ${tsType(s.resultType)};`;
  const lines: string[] = [`export interface ${wfPascal}Deps {`];
  for (const [label, bucket] of [['actions', deps.actions], ['queries', deps.queries]] as const) {
    if (bucket.size === 0) continue;
    lines.push(`  readonly ${label}: {`);
    for (const [area, items] of groupBy(bucket.values(), x => x.area)) {
      lines.push(`    readonly ${safeTsWfIdent(area)}: {`);
      for (const item of items) lines.push(sigLine(item, '      '));
      lines.push('    };');
    }
    lines.push('  };');
  }
  if (deps.ports.size > 0) {
    lines.push('  readonly ports: {');
    for (const [area, areaItems] of groupBy(deps.ports.values(), p => p.area)) {
      lines.push(`    readonly ${safeTsWfIdent(area)}: {`);
      for (const [port, ops] of groupBy(areaItems, p => p.port!)) {
        lines.push(`      readonly ${safeTsWfIdent(snakeToPascal(port))}: {`);
        for (const p of ops) lines.push(sigLine(p, '        '));
        lines.push('      };');
      }
      lines.push('    };');
    }
    lines.push('  };');
  }
  lines.push('  readonly store?: WorkflowStoreHooks;', '}');
  return lines;
}

function emitTsStmts(
  stmts: readonly IrWorkflowStmt[],
  env: TsWfExprEnv,
  indent: string,
  wrapReturn: (exprCode: string) => string,
  out: string[],
): boolean {
  const vars = new Map(env.vars);
  let curEnv: TsWfExprEnv = { ...env, vars };
  for (const stmt of stmts) {
    switch (stmt.kind) {
      case 'wf_let': {
        const vName = safeTsWfIdent(stmt.name);
        out.push(`${indent}const ${vName}: ${curEnv.tsType(stmt.type)} = ${emitTsWfExpr(stmt.value, curEnv)};`);
        vars.set(stmt.name, vName);
        curEnv = { ...curEnv, vars: new Map(vars) };
        break;
      }
      case 'wf_step_action': {
        const args = stmt.args.map(a => emitTsWfExpr(a, curEnv)).join(', ');
        const call = `_wf_deps.actions.${safeTsWfIdent(stmt.area)}.${safeTsWfIdent(toCamelFunctionName(stmt.action))}(${args})`;
        const wrapped = `await _wfRunActionTx(_wf_deps.store, () => ${call})`;
        if (stmt.bind !== undefined) {
          const vName = safeTsWfIdent(stmt.bind);
          out.push(`${indent}const ${vName}: ${curEnv.tsType(stmt.resultType)} = ${wrapped};`);
          vars.set(stmt.bind, vName);
          curEnv = { ...curEnv, vars: new Map(vars) };
        } else {
          out.push(`${indent}await _wfRunActionTx(_wf_deps.store, () => ${call});`);
        }
        break;
      }
      case 'wf_step_query': {
        const args = stmt.args.map(a => emitTsWfExpr(a, curEnv)).join(', ');
        const vName = safeTsWfIdent(stmt.bind);
        out.push(
          `${indent}const ${vName}: ${curEnv.tsType(stmt.resultType)} = await _wf_deps.queries.${safeTsWfIdent(stmt.area)}.${safeTsWfIdent(toCamelFunctionName(stmt.query))}(${args});`,
        );
        vars.set(stmt.bind, vName);
        curEnv = { ...curEnv, vars: new Map(vars) };
        break;
      }
      case 'wf_step_port': {
        const args = stmt.args.map(a => emitTsWfExpr(a, curEnv)).join(', ');
        const vName = safeTsWfIdent(stmt.bind);
        out.push(
          `${indent}const ${vName}: ${curEnv.tsType(stmt.resultType)} = await _wf_deps.ports.${safeTsWfIdent(stmt.area)}.${safeTsWfIdent(snakeToPascal(stmt.port))}.${safeTsWfIdent(toCamelFunctionName(stmt.op))}(${args});`,
        );
        vars.set(stmt.bind, vName);
        curEnv = { ...curEnv, vars: new Map(vars) };
        break;
      }
      case 'wf_if': {
        out.push(`${indent}if (${emitTsWfExpr(stmt.cond, curEnv)}) {`);
        const thenRet = emitTsStmts(stmt.thenStmts, curEnv, `${indent}  `, wrapReturn, out);
        if (stmt.elseStmts.length > 0) {
          out.push(`${indent}} else {`);
          const elseRet = emitTsStmts(stmt.elseStmts, curEnv, `${indent}  `, wrapReturn, out);
          out.push(`${indent}}`);
          if (thenRet && elseRet) return true;
        } else {
          out.push(`${indent}}`);
        }
        break;
      }
      case 'wf_return': {
        out.push(`${indent}return ${wrapReturn(emitTsWfExpr(stmt.value, curEnv))};`);
        return true;
      }
    }
  }
  return false;
}

function buildEffectiveOptions(options?: TsWorkflowEmitOptions): TsWorkflowEmitOptions {
  const intMode = options?.intMode ?? (options?.codec?.int === 'bigint' ? 'bigint' : 'number');
  return {
    ...options,
    intMode,
    codec: { ...options?.codec, int: intMode },
  };
}

function emitSingleTsWorkflow(
  wf: IrWorkflow,
  intMode: 'bigint' | 'number',
  decimalMode: 'string' | 'number',
  unionTagKey: 'tag' | 'kind',
  tsType: (t: SemType) => string,
  helpers: TsWfHelperFlags,
): string {
  const wfPascal = snakeToPascal(wf.name);
  const deps: CollectedWorkflowDeps = { actions: new Map(), queries: new Map(), ports: new Map() };
  collectWorkflowDeps(wf.body, deps);

  const okType = tsType(wf.returnType);
  const errTypes = [...new Set(wf.refuses.map(r => tsType(r.error.type)))];
  const errType = errTypes.length > 0 ? errTypes.join(' | ') : 'never';

  const lines: string[] = [];
  if (wf.params.length > 0) {
    lines.push(`export interface ${wfPascal}Input {`);
    for (const p of wf.params) lines.push(`  readonly ${safeTsWfIdent(p.name)}: ${tsType(p.type)};`);
    lines.push('}', '');
  }
  lines.push(...emitTsDepsInterface(wfPascal, deps, tsType), '');

  const hasDeps = deps.actions.size > 0 || deps.queries.size > 0 || deps.ports.size > 0;
  const sigInput = wf.params.length > 0 ? `, _wf_input: ${wfPascal}Input` : '';
  lines.push(`export async function run${wfPascal}(${hasDeps ? '_wf_deps' : '_deps'}: ${wfPascal}Deps${sigInput}): Promise<WorkflowOutcome<${okType}, ${errType}>> {`);

  const vars = new Map<string, string>();
  for (const p of wf.params) {
    const vName = safeTsWfIdent(p.name);
    vars.set(p.name, vName);
    lines.push(`  const ${vName} = _wf_input.${vName};`);
  }
  const baseEnv: TsWfExprEnv = { vars, intMode, decimalMode, unionTagKey, tsType, helpers, tmpCounter: { value: 0 } };

  for (const req of wf.requires) {
    lines.push(`  if (!(${emitTsWfExpr(req, baseEnv)})) {`);
    lines.push(`    return { status: 'disabled' };`);
    lines.push('  }');
  }
  for (const ref of wf.refuses) {
    lines.push(`  if (${emitTsWfExpr(ref.cond, baseEnv)}) {`);
    lines.push(`    return { status: 'refused', error: ${emitTsWfExpr(ref.error, baseEnv)} };`);
    lines.push('  }');
  }

  const wrapReturn = (exprCode: string): string =>
    wf.ensures.length === 0 ? `{ status: 'ok', value: ${exprCode} }` : `_checkEnsures(${exprCode})`;

  if (wf.ensures.length > 0) {
    lines.push(`  const _checkEnsures = (_result: ${okType}): WorkflowOutcome<${okType}, ${errType}> => {`);
    for (let i = 0; i < wf.ensures.length; i++) {
      const ens = wf.ensures[i]!;
      const ensVars = new Map(vars);
      ensVars.set(ens.binder ?? 'result', '_result');
      const predCode = emitTsWfExpr(ens.pred, { ...baseEnv, vars: ensVars });
      const msg = `Workflow "${wf.name}" ensures clause #${i + 1} failed.`;
      lines.push(`    if (!(${predCode})) {`);
      lines.push(`      return { status: 'ensures_violation', message: ${JSON.stringify(msg)} };`);
      lines.push('    }');
    }
    lines.push(`    return { status: 'ok', value: _result };`);
    lines.push('  };');
  }

  const alwaysReturned = emitTsStmts(wf.body, baseEnv, '  ', wrapReturn, lines);
  if (!alwaysReturned) {
    if (unwrapType(wf.returnType).kind === 'unit') {
      lines.push(`  return ${wrapReturn('undefined')};`);
    } else {
      lines.push(`  return { status: 'ensures_violation', message: ${JSON.stringify(`Workflow "${wf.name}" completed without returning a value.`)} };`);
    }
  }
  lines.push('}');
  return lines.join('\n');
}

/** Emits TypeScript code for a single `IrWorkflow` (without shared module header). */
export function emitTsWorkflow(wf: IrWorkflow, options?: TsWorkflowEmitOptions): string {
  const eff = buildEffectiveOptions(options);
  const setup = resolveTsGlueSetup(eff);
  const decimalMode = eff.codec?.decimal === 'number' ? 'number' : 'string';
  const unionTagKey = eff.importTypesFrom !== undefined ? 'kind' : 'tag';
  const helpers: TsWfHelperFlags = { needsDeepEq: false, usedSetHelpers: new Set() };
  return emitSingleTsWorkflow(wf, setup.intMode, decimalMode, unionTagKey, setup.tsTypeFor, helpers);
}

/** Emits a TypeScript module containing `pub workflow` runners for `areaName`. */
export function emitTsWorkflowModule(
  areaName: string,
  workflows: readonly IrWorkflow[],
  options?: TsWorkflowEmitOptions,
): string {
  const eff = buildEffectiveOptions(options);
  const setup = resolveTsGlueSetup(eff);
  const decimalMode = eff.codec?.decimal === 'number' ? 'number' : 'string';
  const unionTagKey = eff.importTypesFrom !== undefined ? 'kind' : 'tag';
  const selected = eff.includePrivate ? workflows : workflows.filter(w => w.isPub);

  const allTypes = collectWorkflowTypes(selected);
  const named = collectExternReferencedNamedTypes([], allTypes);
  const usesResult = allTypes.some(t => typeContainsResult(t));

  const helpers: TsWfHelperFlags = { needsDeepEq: false, usedSetHelpers: new Set() };
  const bodyBlocks = selected.map(wf => emitSingleTsWorkflow(wf, setup.intMode, decimalMode, unionTagKey, setup.tsTypeFor, helpers));
  const needsTxHelper = selected.some(wf => {
    const d: CollectedWorkflowDeps = { actions: new Map(), queries: new Map(), ports: new Map() };
    collectWorkflowDeps(wf.body, d);
    return d.actions.size > 0;
  });

  const lines: string[] = [
    `// Generated by Canon — ${areaName} workflows (do not edit).`,
    '',
    ...emitTsGlueTypeAndResultLines({
      named,
      typeTable: setup.typeTable,
      usesResult,
      options: eff,
      ...(setup.resolveEnumMember !== undefined ? { resolveEnumMember: setup.resolveEnumMember } : {}),
    }),
    `export type WorkflowOutcome<Ok, Err = never> =`,
    `  | { readonly status: 'ok'; readonly value: Ok }`,
    `  | { readonly status: 'disabled' }`,
    `  | { readonly status: 'refused'; readonly error: Err }`,
    `  | { readonly status: 'ensures_violation'; readonly message: string };`,
    '',
    `export interface WorkflowStoreHooks {`,
    `  readonly beginTx?: () => Promise<void> | void;`,
    `  readonly commitTx?: () => Promise<void> | void;`,
    `  readonly rollbackTx?: () => Promise<void> | void;`,
    `}`,
    '',
  ];
  if (needsTxHelper) {
    lines.push(
      `async function _wfRunActionTx<T>(store: WorkflowStoreHooks | undefined, fn: () => Promise<T> | T): Promise<T> {`,
      `  if (store?.beginTx) await store.beginTx();`,
      `  try {`,
      `    const res = await fn();`,
      `    if (res !== null && typeof res === 'object' && 'ok' in res && (res as { readonly ok?: unknown }).ok === false) {`,
      `      if (store?.rollbackTx) await store.rollbackTx();`,
      `    } else if (store?.commitTx) {`,
      `      await store.commitTx();`,
      `    }`,
      `    return res;`,
      `  } catch (err) {`,
      `    if (store?.rollbackTx) await store.rollbackTx();`,
      `    throw err;`,
      `  }`,
      `}`,
      '',
    );
  }
  if (helpers.needsDeepEq) {
    lines.push(...TS_CANON_EQ_LINES, '');
  }
  const setHelperLines = emitTsWfSetHelpers(helpers.usedSetHelpers);
  if (setHelperLines.length > 0) {
    lines.push(...setHelperLines, '');
  }
  for (const blk of bodyBlocks) {
    lines.push(blk, '');
  }
  return lines.join('\n');
}
