/**
 * Rule import planning and private/`state_reader` rule inlining helpers for
 * Python 3.12+ workflow codegen (`workflow-emit.ts`).
 */

import {
  groupWorkflowItemsBy as groupBy,
  makeWorkflowModulePathResolver,
  resolveWorkflowRulePlan,
  toSnakeCase,
  type AreaEnv,
  type AppCodecMeta,
  type CodecOptions,
  type IrRule,
  type ProgramEnv,
  type SemType,
  type WorkflowDepsPlan,
  type WorkflowStateFieldRef,
} from '../../../core/emitter-sdk.ts';
import {
  emitPyPatCheck,
  emitPyWfExpr,
  pyWfType,
  safePyWfIdent,
  type PyWfExprEnv,
  type PyWfHelperFlags,
  type PyWfRuleCallTarget,
} from './workflow-expr.ts';

export interface PyWorkflowRuleResolveOptions {
  readonly area?: AreaEnv;
  readonly program?: ProgramEnv;
  readonly importRulesFrom?: string;
  readonly resolveCrossAreaRulesFrom?: (ownerArea: string) => string | undefined;
  readonly isExportedFromRules?: (ownerArea: string, ruleFnName: string) => boolean;
}

export interface ResolvedPyWorkflowRulePlan {
  readonly ruleCalls: Map<string, PyWfRuleCallTarget>;
  readonly importsByModule: Map<string, string[]>;
  readonly inlineRules: {
    readonly irRule: IrRule;
    readonly ident: string;
    readonly stateFields: Map<string, WorkflowStateFieldRef>;
  }[];
  readonly extraTypes: SemType[];
}

export function buildPyStateFieldExprMap(
  stateFields: ReadonlyMap<string, WorkflowStateFieldRef>,
  root = '_wf_deps.state',
): Map<string, string> {
  const out = new Map<string, string>();
  for (const f of stateFields.values()) {
    const a = safePyWfIdent(f.area);
    const fld = safePyWfIdent(f.field);
    out.set(f.key, `(${root}[${JSON.stringify(f.area)}][${JSON.stringify(f.field)}] if isinstance(${root}, dict) else getattr(getattr(${root}, ${JSON.stringify(a)}), ${JSON.stringify(fld)}))`);
  }
  return out;
}

export function emitPyStateFieldsProtocol(
  wfPascal: string,
  stateFields: ReadonlyMap<string, WorkflowStateFieldRef>,
  lines: string[],
  depsFields: string[],
): void {
  if (stateFields.size === 0) return;
  const areaFields: string[] = [];
  for (const [area, items] of groupBy(stateFields.values(), f => f.area)) {
    const cls = `_${wfPascal}${toSnakeCase(area).split('_').map(s => (s ? s[0]!.toUpperCase() + s.slice(1) : '')).join('')}State`;
    lines.push(`class ${cls}(Protocol):`);
    for (const f of items) {
      lines.push(`    ${safePyWfIdent(f.field)}: ${pyWfType(f.type)}`);
    }
    lines.push('');
    areaFields.push(`${safePyWfIdent(area)}: ${cls}`);
  }
  lines.push(`class _${wfPascal}State(Protocol):`);
  for (const f of areaFields) lines.push(`    ${f}`);
  lines.push('');
  depsFields.push(`state: _${wfPascal}State`);
}

function ruleAliasIdent(area: string, name: string): string {
  return `_wf_rule_${safePyWfIdent(area)}_${safePyWfIdent(name)}`;
}

/** Resolves workflow rule calls to module imports or inlined private/`state_reader` helpers. */
export function resolvePyWorkflowRules(
  areaName: string,
  allDeps: readonly WorkflowDepsPlan[],
  options: PyWorkflowRuleResolveOptions,
): ResolvedPyWorkflowRulePlan {
  const { area, program, importRulesFrom, resolveCrossAreaRulesFrom, isExportedFromRules } = options;
  return resolveWorkflowRulePlan(areaName, allDeps, {
    area,
    program,
    targetLabel: 'Python workflow codegen',
    formatAliasIdent: ruleAliasIdent,
    formatExportName: name => safePyWfIdent(toSnakeCase(name)),
    resolveModulePath: makeWorkflowModulePathResolver(areaName, importRulesFrom, resolveCrossAreaRulesFrom),
    isExportedFromRules,
  });
}

function emitPyCasesBranch(
  br: Extract<IrRule['body'], { kind: 'cases' }>['branches'][number],
  irRule: IrRule,
  vars: ReadonlyMap<string, string>,
  env: PyWfExprEnv,
): string[] {
  if (br.outcome.kind !== 'expr') throw new Error(`Unsupported hole outcome in rule "${irRule.name}".`);
  if (br.patterns !== undefined && br.patterns.length > 0) {
    const checks = br.patterns.slice(0, irRule.params.length).map((pat, idx) =>
      emitPyPatCheck(pat, safePyWfIdent(irRule.params[idx]!.name), env),
    );
    const branchVars = new Map(vars);
    const assigns = checks.flatMap(chk =>
      chk.bindings.map(b => {
        branchVars.set(b.raw, b.name);
        return `        ${b.name} = ${b.expr}`;
      }),
    );
    return [
      `    if ${checks.map(c => c.cond).join(' and ')}:`,
      ...assigns,
      `        return ${emitPyWfExpr(br.outcome.expr, { ...env, vars: branchVars })}`,
    ];
  }
  if (br.condition !== undefined) {
    return [`    if ${emitPyWfExpr(br.condition, env)}:`, `        return ${emitPyWfExpr(br.outcome.expr, env)}`];
  }
  return [];
}

/** Emits a module-private Python function for an inlined local, cross-area, or `state_reader` rule. */
export function emitInlinedPyRule(
  irRule: IrRule,
  ident: string,
  stateFields: ReadonlyMap<string, WorkflowStateFieldRef>,
  helpers: PyWfHelperFlags,
  ruleCalls: ReadonlyMap<string, PyWfRuleCallTarget>,
  codecEnv?: { readonly areaMeta?: AppCodecMeta; readonly codec?: CodecOptions },
): string {
  const vars = new Map<string, string>();
  const paramDecls = irRule.params.map(p => {
    const pn = safePyWfIdent(p.name);
    vars.set(p.name, pn);
    return `${pn}: ${pyWfType(p.type)}`;
  });
  if (ruleCalls.get(`${irRule.area}::${irRule.name}`)?.needsState === true) {
    paramDecls.push('_wf_deps_state: Any');
  }
  const isRecRule = irRule.isRec === true && irRule.maxDepth !== undefined;
  if (isRecRule) {
    paramDecls.push(`_rem: int = ${irRule.maxDepth}`);
  }
  const env: PyWfExprEnv = {
    vars,
    helpers,
    stateFields: buildPyStateFieldExprMap(stateFields, '_wf_deps_state'),
    stateRoot: '_wf_deps_state',
    ruleCalls,
    defaultArea: irRule.area,
    ...(isRecRule ? { activeRecScc: new Set((irRule.recScc ?? [irRule.name]).map(m => `${irRule.area}::${m}`)) } : {}),
    ...(codecEnv?.areaMeta !== undefined ? { areaMeta: codecEnv.areaMeta } : {}),
    ...(codecEnv?.codec !== undefined ? { codec: codecEnv.codec } : {}),
  };
  const retTy = pyWfType(irRule.returnType);
  const recGuardLines = isRecRule
    ? ['    if _rem < 0:', `        raise RecursionError(${JSON.stringify(`rec rule "${irRule.name}" exceeded depth ${irRule.maxDepth}`)})`]
    : [];
  if (irRule.body.kind === 'expr') {
    return [`def ${ident}(${paramDecls.join(', ')}) -> ${retTy}:`, ...recGuardLines, `    return ${emitPyWfExpr(irRule.body.expr, env)}`].join('\n');
  }
  const fallback =
    irRule.body.otherwise?.kind === 'expr'
      ? `    return ${emitPyWfExpr(irRule.body.otherwise.expr, env)}`
      : `    raise RuntimeError(${JSON.stringify(`Non-exhaustive cases in rule "${irRule.name}"`)})`;
  return [
    `def ${ident}(${paramDecls.join(', ')}) -> ${retTy}:`,
    ...recGuardLines,
    ...irRule.body.branches.flatMap(br => emitPyCasesBranch(br, irRule, vars, env)),
    fallback,
  ].join('\n');
}
