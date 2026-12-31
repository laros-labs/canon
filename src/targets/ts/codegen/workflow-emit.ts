/**
 * TypeScript async `workflow` codegen emitter.
 *
 * Reuses `IrWorkflow` / `IrWorkflowStmt` / `IrParam` from Core IR, `collectWorkflowDeps`
 * from `src/core/workflow/types.ts`, `glue-shared.ts` type/result import planning, and
 * `workflow-expr.ts` for TS `app`-aligned expressions (sorted-array `Set`, `{ tag }` /
 * `{ kind }` unions, `Map`, `match`, exact scaled-BigInt `Decimal`, comprehensions, and
 * `list_*` combinators).
 */

import {
  collectExternReferencedNamedTypes,
  collectUnboundResultActionErrors,
  collectWorkflowTypes,
  groupWorkflowItemsBy as groupBy,
  resolveWireFieldName,
  snakeToPascal,
  toCamelFunctionName,
  typeContainsResult,
  unwrapType,
  type CodecOptions,
  type IrExpr,
  type IrParam,
  type IrWorkflow,
  type IrWorkflowStmt,
  type SemType,
} from '../../../core/emitter-sdk.ts';
import {
  collectReachableLocalWorkflows,
  collectWorkflowDeps,
  collectWorkflowDepTypes,
  type WorkflowDepsPlan,
  type WorkflowStepSig,
} from '../../../core/workflow/types.ts';
import {
  emitTsGlueTypeAndResultLines,
  resolveTsGlueSetup,
  TS_CANON_EQ_LINES,
  type TsGlueEmitOptions,
} from './glue-shared.ts';
import {
  emitTsPatCheck,
  emitTsWfDecimalHelpers,
  emitTsWfExpr,
  emitTsWfSetHelpers,
  safeTsWfIdent,
  type TsWfExprEnv,
  type TsWfHelperFlags,
  type TsWfRuleCallTarget,
} from './workflow-expr.ts';
import {
  buildStateFieldExprMap,
  emitInlinedTsRule,
  resolveWorkflowRules,
  stateFieldsByAreaLines,
} from './workflow-rules.ts';
import { emitTsWfSleepHelpers, type WfCodecEnv } from './workflow-expr-helpers.ts';

export type { IrParam, IrWorkflow, IrWorkflowStmt };
export type WorkflowParam = IrParam;

export interface TsWorkflowEmitOptions extends TsGlueEmitOptions {
  readonly codec?: CodecOptions;
  readonly intMode?: 'bigint' | 'number';
  readonly includePrivate?: boolean;
  readonly functionCase?: 'snake' | 'camel';
  readonly importRulesFrom?: string;
  readonly resolveCrossAreaRulesFrom?: (ownerArea: string) => string | undefined;
  readonly resolveCrossAreaWorkflowsFrom?: (ownerArea: string) => string | undefined;
  readonly isExportedFromRules?: (ownerArea: string, ruleFnName: string) => boolean;
}

function emitTsDepsInterface(wfPascal: string, deps: WorkflowDepsPlan, tsType: (t: SemType) => string, intMode: 'bigint' | 'number'): string[] {
  const sigLine = (s: WorkflowStepSig, ind: string): string =>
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
  if (deps.stateFields.size > 0) {
    lines.push('  readonly state: {', ...stateFieldsByAreaLines(deps.stateFields, tsType, '    '), '  };');
  }
  if (deps.usesSleep === true) {
    lines.push(`  readonly sleep?: (ms: ${intMode === 'bigint' ? 'bigint' : 'number'}) => Promise<void> | void;`);
  }
  lines.push('  readonly store?: WorkflowStoreHooks;', '}');
  return lines;
}

function wfHasDurationSleep(stmts: readonly IrWorkflowStmt[]): boolean {
  for (const s of stmts) {
    if (s.kind === 'wf_step_sleep' && s.durationKind === 'duration') return true;
    if (s.kind === 'wf_if' && (wfHasDurationSleep(s.thenStmts) || wfHasDurationSleep(s.elseStmts))) return true;
    if (s.kind === 'wf_match' && s.arms.some(a => wfHasDurationSleep(a.stmts))) return true;
    if (s.kind === 'wf_for' && wfHasDurationSleep(s.body)) return true;
  }
  return false;
}

function collectUsedLocalsInWf(wf: IrWorkflow): Set<string> {
  const used = new Set<string>();
  const walkExpr = (e: IrExpr): void => {
    if (e.kind === 'local') { used.add(e.name); return; }
    for (const v of Object.values(e)) {
      if (v && typeof v === 'object') {
        if (Array.isArray(v)) {
          for (const item of v) {
            if (item && typeof item === 'object' && 'kind' in item) walkExpr(item as IrExpr);
            else if (item && typeof item === 'object' && 'expr' in item && item.expr && typeof item.expr === 'object' && 'kind' in item.expr) walkExpr(item.expr as IrExpr);
            else if (item && typeof item === 'object' && 'value' in item && item.value && typeof item.value === 'object' && 'kind' in item.value) walkExpr(item.value as IrExpr);
          }
        } else if ('kind' in v) {
          walkExpr(v as IrExpr);
        }
      }
    }
  };
  const walkStmts = (stmts: readonly IrWorkflowStmt[]): void => {
    for (const s of stmts) {
      if (s.kind === 'wf_let' || s.kind === 'wf_return') walkExpr(s.value);
      else if (s.kind === 'wf_step_sleep') walkExpr(s.duration);
      else if (s.kind === 'wf_step_action' || s.kind === 'wf_step_query' || s.kind === 'wf_step_port' || s.kind === 'wf_step_workflow') {
        for (const a of s.args) walkExpr(a);
      } else if (s.kind === 'wf_for') {
        walkExpr(s.iter);
        walkStmts(s.body);
      } else if (s.kind === 'wf_if') {
        walkExpr(s.cond);
        walkStmts(s.thenStmts);
        walkStmts(s.elseStmts);
      } else if (s.kind === 'wf_match') {
        walkExpr(s.scrutinee);
        for (const a of s.arms) walkStmts(a.stmts);
      }
    }
  };
  for (const r of wf.requires) walkExpr(r);
  for (const rf of wf.refuses) { walkExpr(rf.cond); walkExpr(rf.error); }
  for (const en of wf.ensures) walkExpr(en.pred);
  walkStmts(wf.body);
  return used;
}

function emitTsStmts(
  stmts: readonly IrWorkflowStmt[],
  env: TsWfExprEnv,
  indent: string,
  wrapReturn: (exprCode: string) => string,
  out: string[],
  subWfLookup?: (area: string, name: string) => { readonly ident: string; readonly paramWireKeys: readonly string[] },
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
        } else if (unwrapType(stmt.resultType).kind === 'result') {
          env.tmpCounter.value += 1;
          const rVar = `_wf_act_${env.tmpCounter.value}`;
          out.push(`${indent}const ${rVar}: ${curEnv.tsType(stmt.resultType)} = ${wrapped};`);
          out.push(`${indent}if (!${rVar}.ok) {`);
          out.push(`${indent}  return { status: 'refused', error: ${rVar}.value };`);
          out.push(`${indent}}`);
        } else {
          out.push(`${indent}${wrapped};`);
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
      case 'wf_step_sleep': {
        const rawDur = emitTsWfExpr(stmt.duration, curEnv);
        const msExpr = stmt.durationKind === 'duration' ? `_wfDurToMs(${rawDur})` : rawDur;
        out.push(`${indent}await _wfSleep(_wf_deps.sleep, ${msExpr});`);
        break;
      }
      case 'wf_step_workflow': {
        const target = subWfLookup?.(stmt.area, stmt.workflow) ?? { ident: `run${snakeToPascal(stmt.workflow)}`, paramWireKeys: [] };
        const argExprs = stmt.args.map(a => emitTsWfExpr(a, curEnv));
        const callExpr =
          argExprs.length === 0
            ? `${target.ident}(_wf_deps)`
            : `${target.ident}(_wf_deps, { ${argExprs.map((ae, idx) => `${target.paramWireKeys[idx] ?? `arg${idx}`}: ${ae}`).join(', ')} })`;
        env.tmpCounter.value += 1;
        const rVar = `_wf_sub_${env.tmpCounter.value}`;
        out.push(`${indent}const ${rVar} = await ${callExpr};`);
        out.push(`${indent}if (${rVar}.status === 'disabled') return { status: 'disabled' };`);
        out.push(`${indent}if (${rVar}.status === 'ensures_violation') return { status: 'ensures_violation', message: ${rVar}.message };`);
        out.push(`${indent}if (${rVar}.status !== 'ok') return { status: 'ensures_violation', message: 'Sub-workflow failed' };`);
        if (stmt.bind !== undefined) {
          const vName = safeTsWfIdent(stmt.bind);
          out.push(`${indent}const ${vName}: ${curEnv.tsType(stmt.resultType)} = ${rVar}.value;`);
          vars.set(stmt.bind, vName);
          curEnv = { ...curEnv, vars: new Map(vars) };
        }
        break;
      }
      case 'wf_for': {
        env.tmpCounter.value += 1;
        const iterVar = `_wf_iter_${env.tmpCounter.value}`;
        const rawIter = emitTsWfExpr(stmt.iter, curEnv);
        if (stmt.isSet) {
          curEnv.helpers.usedSetHelpers.add('_wfSetSort');
          curEnv.helpers.usedSetHelpers.add('_wfCmp');
          curEnv.helpers.needsDeepEq = true;
        }
        const iterCode = stmt.isSet ? `_wfSetSort(${rawIter})` : rawIter;
        out.push(`${indent}const ${iterVar}: readonly (${curEnv.tsType(stmt.itemType)})[] = ${iterCode};`);
        out.push(`${indent}if (${iterVar}.length > ${stmt.limit}) {`);
        out.push(`${indent}  throw new Error(${JSON.stringify(`E506: Workflow for-loop exceeded limit ${stmt.limit}`)});`);
        out.push(`${indent}}`);
        const bName = safeTsWfIdent(stmt.binder);
        out.push(`${indent}for (const ${bName} of ${iterVar}) {`);
        const bodyVars = new Map(vars);
        bodyVars.set(stmt.binder, bName);
        emitTsStmts(stmt.body, { ...curEnv, vars: bodyVars }, `${indent}  `, wrapReturn, out, subWfLookup);
        out.push(`${indent}}`);
        break;
      }
      case 'wf_if': {
        out.push(`${indent}if (${emitTsWfExpr(stmt.cond, curEnv)}) {`);
        const thenRet = emitTsStmts(stmt.thenStmts, curEnv, `${indent}  `, wrapReturn, out, subWfLookup);
        if (stmt.elseStmts.length > 0) {
          out.push(`${indent}} else {`);
          const elseRet = emitTsStmts(stmt.elseStmts, curEnv, `${indent}  `, wrapReturn, out, subWfLookup);
          out.push(`${indent}}`);
          if (thenRet && elseRet) return true;
        } else {
          out.push(`${indent}}`);
        }
        break;
      }
      case 'wf_match': {
        env.tmpCounter.value += 1;
        const scrVar = `_wf_m_${env.tmpCounter.value}`;
        out.push(`${indent}const ${scrVar} = ${emitTsWfExpr(stmt.scrutinee, curEnv)};`);
        let allRet = stmt.arms.length > 0;
        let sawCatchAll = false;
        for (let i = 0; i < stmt.arms.length; i++) {
          const arm = stmt.arms[i]!;
          const { cond, bindings } = emitTsPatCheck(arm.pattern, scrVar, curEnv);
          const isCatchAll = cond === 'true';
          const header =
            i === 0 ? (isCatchAll ? '{' : `if (${cond}) {`) : isCatchAll ? '} else {' : `} else if (${cond}) {`;
          out.push(`${indent}${header}`);
          const armVars = new Map(vars);
          for (const b of bindings) {
            out.push(`${indent}  const ${b.name}: ${curEnv.tsType(b.type)} = ${b.expr};`);
            armVars.set(b.raw, b.name);
          }
          const armRet = emitTsStmts(arm.stmts, { ...curEnv, vars: armVars }, `${indent}  `, wrapReturn, out, subWfLookup);
          if (!armRet) allRet = false;
          if (isCatchAll) {
            sawCatchAll = true;
            break;
          }
        }
        if (stmt.arms.length > 0) {
          if (!sawCatchAll) {
            out.push(`${indent}} else {`);
            out.push(`${indent}  throw new Error('Non-exhaustive match in workflow');`);
          }
          out.push(`${indent}}`);
        }
        if (allRet) return true;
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
  deps: WorkflowDepsPlan,
  ruleCalls: ReadonlyMap<string, TsWfRuleCallTarget>,
  defaultArea: string,
  intMode: 'bigint' | 'number',
  decimalMode: 'string' | 'number',
  unionTagKey: 'tag' | 'kind',
  tsType: (t: SemType) => string,
  helpers: TsWfHelperFlags,
  codecEnv?: WfCodecEnv,
  subWfLookup?: (area: string, name: string) => { readonly ident: string; readonly paramWireKeys: readonly string[] },
): string {
  const wfPascal = snakeToPascal(wf.name);
  const okType = tsType(wf.returnType);
  const rawErrTypes: SemType[] = wf.refuses.map(r => r.error.type);
  collectUnboundResultActionErrors(wf.body, rawErrTypes);
  const errTypes = [...new Set(rawErrTypes.map(tsType))];
  const errType = errTypes.length > 0 ? errTypes.join(' | ') : 'never';

  const lines: string[] = [];
  const codec = codecEnv?.codec;
  const paramWireKey = (pName: string): string => safeTsWfIdent(codec !== undefined ? resolveWireFieldName(pName, codec) : pName);
  if (wf.params.length > 0) {
    lines.push(`export interface ${wfPascal}Input {`);
    for (const p of wf.params) lines.push(`  readonly ${paramWireKey(p.name)}: ${tsType(p.type)};`);
    lines.push('}', '');
  }
  lines.push(...emitTsDepsInterface(wfPascal, deps, tsType, intMode), '');

  const hasDeps =
    deps.actions.size > 0 ||
    deps.queries.size > 0 ||
    deps.ports.size > 0 ||
    deps.stateFields.size > 0 ||
    deps.usesSleep === true;
  const sigInput = wf.params.length > 0 ? `, _wf_input: ${wfPascal}Input` : '';
  lines.push(`export async function run${wfPascal}(${hasDeps ? '_wf_deps' : '_deps'}: ${wfPascal}Deps${sigInput}): Promise<WorkflowOutcome<${okType}, ${errType}>> {`);

  const usedLocals = collectUsedLocalsInWf(wf);
  const vars = new Map<string, string>();
  for (const p of wf.params) {
    const vName = safeTsWfIdent(p.name);
    vars.set(p.name, vName);
    if (usedLocals.has(p.name)) lines.push(`  const ${vName} = _wf_input.${paramWireKey(p.name)};`);
  }
  const baseEnv: TsWfExprEnv = {
    ...codecEnv,
    vars,
    intMode,
    decimalMode,
    unionTagKey,
    tsType,
    helpers,
    tmpCounter: { value: 0 },
    stateFields: buildStateFieldExprMap(deps.stateFields),
    ruleCalls,
    defaultArea,
  };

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

  const alwaysReturned = emitTsStmts(wf.body, baseEnv, '  ', wrapReturn, lines, subWfLookup);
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

function makeWfCodecEnv(eff: TsWorkflowEmitOptions, setup: ReturnType<typeof resolveTsGlueSetup>): WfCodecEnv {
  return {
    ...(eff.areaMeta !== undefined ? { areaMeta: eff.areaMeta } : {}),
    ...(eff.codec !== undefined ? { codec: eff.codec } : {}),
    optionMode: setup.optionMode,
    ...(setup.resolveEnumMember !== undefined ? { resolveEnumMember: setup.resolveEnumMember } : {}),
    resolveFieldName: setup.resolveFieldName,
  };
}

/** Emits TypeScript code for a single `IrWorkflow` (without shared module header). */
export function emitTsWorkflow(wf: IrWorkflow, options?: TsWorkflowEmitOptions): string {
  const eff = buildEffectiveOptions(options);
  const setup = resolveTsGlueSetup(eff);
  const decimalMode = eff.codec?.decimal === 'number' ? 'number' : 'string';
  const unionTagKey = eff.importTypesFrom !== undefined ? 'kind' : 'tag';
  const helpers: TsWfHelperFlags = { needsDeepEq: false, needsDecimalHelpers: false, usedSetHelpers: new Set() };
  const areaName = eff.area?.areaName ?? '';
  const deps = collectWorkflowDeps(wf, areaName, eff.program);
  const rules = resolveWorkflowRules(areaName, [deps], eff);
  const codecEnv = makeWfCodecEnv(eff, setup);
  const body = emitSingleTsWorkflow(wf, deps, rules.ruleCalls, areaName, setup.intMode, decimalMode, unionTagKey, setup.tsTypeFor, helpers, codecEnv);
  if (deps.usesSleep === true) {
    return `${emitTsWfSleepHelpers(setup.intMode, wfHasDurationSleep(wf.body)).join('\n')}\n${body}`;
  }
  return body;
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
  const rootSelected = eff.includePrivate ? workflows : workflows.filter(w => w.isPub);
  const selected = collectReachableLocalWorkflows(rootSelected, workflows, areaName);

  const depsPerWf = selected.map(wf => collectWorkflowDeps(wf, areaName, eff.program));
  const rulePlan = resolveWorkflowRules(areaName, depsPerWf, eff);
  const allTypes = [...collectWorkflowTypes(selected), ...rulePlan.extraTypes, ...collectWorkflowDepTypes(depsPerWf)];
  const named = collectExternReferencedNamedTypes([], allTypes);
  const usesResult = allTypes.some(t => typeContainsResult(t));
  const codecEnv = makeWfCodecEnv(eff, setup);

  const wfImportsByMod = new Map<string, Set<string>>();
  const subWfLookup = (targetArea: string, targetName: string): { readonly ident: string; readonly paramWireKeys: readonly string[] } => {
    const fnName = `run${snakeToPascal(targetName)}`;
    let ident = fnName;
    if (targetArea !== areaName) {
      const mod = eff.resolveCrossAreaWorkflowsFrom?.(targetArea) ?? `./${targetArea}.workflows.canon.ts`;
      const alias = `_wf_${safeTsWfIdent(targetArea)}_${fnName}`;
      ident = alias;
      let set = wfImportsByMod.get(mod);
      if (set === undefined) { set = new Set(); wfImportsByMod.set(mod, set); }
      set.add(`${fnName} as ${alias}`);
    }
    const localWf = workflows.find(w => targetArea === areaName && w.name === targetName);
    const sigParams = localWf?.params ?? eff.program?.areas.get(targetArea)?.workflowSigs?.get(targetName)?.params ?? [];
    const paramWireKeys = sigParams.map(p => safeTsWfIdent(eff.codec !== undefined ? resolveWireFieldName(p.name, eff.codec) : p.name));
    return { ident, paramWireKeys };
  };

  const helpers: TsWfHelperFlags = { needsDeepEq: false, needsDecimalHelpers: false, usedSetHelpers: new Set() };
  const inlinedBlocks = rulePlan.inlineRules.map(ir =>
    emitInlinedTsRule(ir.irRule, ir.ident, ir.stateFields, setup.intMode, decimalMode, unionTagKey, setup.tsTypeFor, helpers, rulePlan.ruleCalls, codecEnv),
  );
  const bodyBlocks = selected.map((wf, idx) =>
    emitSingleTsWorkflow(wf, depsPerWf[idx]!, rulePlan.ruleCalls, areaName, setup.intMode, decimalMode, unionTagKey, setup.tsTypeFor, helpers, codecEnv, subWfLookup),
  );
  const needsTxHelper = depsPerWf.some(d => d.actions.size > 0);
  const needsSleepHelper = depsPerWf.some(d => d.usesSleep === true);
  const needsDurToMs = selected.some(wf => wfHasDurationSleep(wf.body));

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
  ];
  for (const [mod, specs] of rulePlan.importsByModule) {
    lines.push(`import { ${specs.join(', ')} } from ${JSON.stringify(mod)};`);
  }
  for (const [mod, specs] of wfImportsByMod) {
    lines.push(`import { ${[...specs].join(', ')} } from ${JSON.stringify(mod)};`);
  }
  if (rulePlan.importsByModule.size > 0 || wfImportsByMod.size > 0) lines.push('');
  lines.push(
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
  );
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
  if (helpers.needsDeepEq) lines.push(...TS_CANON_EQ_LINES, '');
  if (needsSleepHelper) lines.push(...emitTsWfSleepHelpers(setup.intMode, needsDurToMs));
  if (helpers.needsDecimalHelpers) lines.push(...emitTsWfDecimalHelpers(), '');
  const setHelperLines = emitTsWfSetHelpers(helpers.usedSetHelpers);
  if (setHelperLines.length > 0) lines.push(...setHelperLines, '');
  for (const blk of inlinedBlocks) lines.push(blk, '');
  for (const blk of bodyBlocks) lines.push(blk, '');
  return lines.join('\n');
}
