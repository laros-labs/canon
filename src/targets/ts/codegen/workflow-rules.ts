/**
 * Rule import planning and private/`state_reader` rule inlining helpers for
 * TypeScript/JavaScript workflow codegen (`workflow-emit.ts`).
 */

import {
  groupWorkflowItemsBy as groupBy,
  makeWorkflowModulePathResolver,
  resolveWorkflowRulePlan,
  toCamelFunctionName,
  type AreaEnv,
  type IrRule,
  type ProgramEnv,
  type SemType,
  type WorkflowDepsPlan,
  type WorkflowStateFieldRef,
} from '../../../core/emitter-sdk.ts';
import {
  emitTsPatCheck,
  emitTsWfExpr,
  safeTsWfIdent,
  type TsWfExprEnv,
  type TsWfHelperFlags,
  type TsWfRuleCallTarget,
} from './workflow-expr.ts';
import type { WfCodecEnv } from './workflow-expr-helpers.ts';

export interface TsWorkflowRuleResolveOptions {
  readonly area?: AreaEnv;
  readonly program?: ProgramEnv;
  readonly functionCase?: 'snake' | 'camel';
  readonly importRulesFrom?: string;
  readonly resolveCrossAreaRulesFrom?: (ownerArea: string) => string | undefined;
  readonly isExportedFromRules?: (ownerArea: string, ruleFnName: string) => boolean;
}

export interface ResolvedWorkflowRulePlan {
  readonly ruleCalls: Map<string, TsWfRuleCallTarget>;
  readonly importsByModule: Map<string, string[]>;
  readonly inlineRules: {
    readonly irRule: IrRule;
    readonly ident: string;
    readonly stateFields: Map<string, WorkflowStateFieldRef>;
  }[];
  readonly extraTypes: SemType[];
}

export function buildStateFieldExprMap(
  stateFields: ReadonlyMap<string, WorkflowStateFieldRef>,
  root = '_wf_deps.state',
): Map<string, string> {
  const out = new Map<string, string>();
  for (const f of stateFields.values()) {
    out.set(f.key, `${root}.${safeTsWfIdent(f.area)}.${safeTsWfIdent(f.field)}`);
  }
  return out;
}

export function stateFieldsByAreaLines(
  stateFields: ReadonlyMap<string, WorkflowStateFieldRef>,
  tsType: (t: SemType) => string,
  indent: string,
): string[] {
  const lines: string[] = [];
  for (const [area, items] of groupBy(stateFields.values(), f => f.area)) {
    lines.push(`${indent}readonly ${safeTsWfIdent(area)}: {`);
    for (const f of items) lines.push(`${indent}  readonly ${safeTsWfIdent(f.field)}: ${tsType(f.type)};`);
    lines.push(`${indent}};`);
  }
  return lines;
}

function ruleAliasIdent(area: string, name: string): string {
  return `_wf_rule_${safeTsWfIdent(area)}_${safeTsWfIdent(name)}`;
}

/** Resolves workflow rule calls to rules-module imports or inlined private/`state_reader` helpers. */
export function resolveWorkflowRules(
  areaName: string,
  allDeps: readonly WorkflowDepsPlan[],
  options: TsWorkflowRuleResolveOptions,
): ResolvedWorkflowRulePlan {
  const fnCase = options.functionCase ?? 'snake';
  return resolveWorkflowRulePlan(areaName, allDeps, {
    ...(options.area !== undefined ? { area: options.area } : {}),
    ...(options.program !== undefined ? { program: options.program } : {}),
    targetLabel: 'TypeScript/JavaScript workflow codegen',
    formatAliasIdent: ruleAliasIdent,
    formatExportName: name => (fnCase === 'camel' ? toCamelFunctionName(name) : name),
    resolveModulePath: makeWorkflowModulePathResolver(areaName, options.importRulesFrom, options.resolveCrossAreaRulesFrom),
    ...(options.isExportedFromRules !== undefined ? { isExportedFromRules: options.isExportedFromRules } : {}),
  });
}

/** Emits a module-private TS function for an inlined private or `state_reader` rule. */
export function emitInlinedTsRule(
  irRule: IrRule,
  ident: string,
  stateFields: ReadonlyMap<string, WorkflowStateFieldRef>,
  intMode: 'bigint' | 'number',
  decimalMode: 'string' | 'number',
  unionTagKey: 'tag' | 'kind',
  tsType: (t: SemType) => string,
  helpers: TsWfHelperFlags,
  ruleCalls: ReadonlyMap<string, TsWfRuleCallTarget>,
  codecEnv?: WfCodecEnv,
): string {
  const vars = new Map<string, string>();
  const paramDecls = irRule.params.map(p => {
    const pn = safeTsWfIdent(p.name);
    vars.set(p.name, pn);
    return `${pn}: ${tsType(p.type)}`;
  });
  if (ruleCalls.get(`${irRule.area}::${irRule.name}`)?.needsState === true) {
    const sfLines = stateFieldsByAreaLines(stateFields, tsType, '').map(s => s.trim()).join(' ');
    paramDecls.push(`_wf_deps_state: { ${sfLines} }`);
  }
  const isRecRule = irRule.isRec === true && irRule.maxDepth !== undefined;
  if (isRecRule) {
    paramDecls.push(`_rem: number = ${irRule.maxDepth}`);
  }
  const env: TsWfExprEnv = {
    ...codecEnv,
    vars,
    intMode,
    decimalMode,
    unionTagKey,
    tsType,
    helpers,
    tmpCounter: { value: 0 },
    stateFields: buildStateFieldExprMap(stateFields, '_wf_deps_state'),
    ruleCalls,
    defaultArea: irRule.area,
    ...(isRecRule ? { activeRecScc: new Set((irRule.recScc ?? [irRule.name]).map(m => `${irRule.area}::${m}`)) } : {}),
  };
  const retTy = tsType(irRule.returnType);
  const recGuard = isRecRule
    ? `if (_rem < 0) throw new RangeError(${JSON.stringify(`rec rule "${irRule.name}" exceeded depth ${irRule.maxDepth}`)});`
    : undefined;
  if (irRule.body.kind === 'expr') {
    const body = `${recGuard !== undefined ? `${recGuard} ` : ''}return ${emitTsWfExpr(irRule.body.expr, env)};`;
    return `function ${ident}(${paramDecls.join(', ')}): ${retTy} { ${body} }`;
  }
  const lines: string[] = [`function ${ident}(${paramDecls.join(', ')}): ${retTy} {`];
  if (recGuard !== undefined) lines.push(`  ${recGuard}`);
  for (const br of irRule.body.branches) {
    if (br.outcome.kind !== 'expr') throw new Error(`Unsupported hole outcome in rule "${irRule.name}".`);
    if (br.patterns !== undefined && br.patterns.length > 0) {
      const conds: string[] = [];
      const bindDecls: string[] = [];
      const subVars = new Map(vars);
      for (let i = 0; i < Math.min(br.patterns.length, irRule.params.length); i++) {
        const chk = emitTsPatCheck(br.patterns[i]!, safeTsWfIdent(irRule.params[i]!.name), env);
        conds.push(chk.cond);
        for (const b of chk.bindings) {
          subVars.set(b.raw, b.name);
          bindDecls.push(`const ${b.name}: ${tsType(b.type)} = ${b.expr};`);
        }
      }
      lines.push(`  if (${conds.join(' && ')}) { ${bindDecls.join(' ')} return ${emitTsWfExpr(br.outcome.expr, { ...env, vars: subVars })}; }`);
    } else if (br.condition !== undefined) {
      lines.push(`  if (${emitTsWfExpr(br.condition, env)}) { return ${emitTsWfExpr(br.outcome.expr, env)}; }`);
    }
  }
  if (irRule.body.otherwise?.kind === 'expr') {
    lines.push(`  return ${emitTsWfExpr(irRule.body.otherwise.expr, env)};`);
  } else {
    lines.push(`  throw new Error(${JSON.stringify(`Non-exhaustive cases in rule "${irRule.name}"`)});`);
  }
  lines.push('}');
  return lines.join('\n');
}
