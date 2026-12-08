import type { IrAction, IrExpr, IrInvariant, IrLaw, IrQuantItem } from '../ir/types.ts';
import { unwrapType, type SemType } from '../types.ts';
import { compileTypeArbitrary } from './arbitraries.ts';
import { cloneCompileCtx, nextTmp, type CompileContext } from './context.ts';
import { compileIrExpr } from './expr.ts';
import {
  areaContainsHole,
  compileDiagnoseIrExpr,
  emitLawOptionsSetup,
  emitWithAdapterGuard,
  unwrapTopImplies,
} from './laws-diagnose.ts';
import { emitStepQuantifierBranches, hasStepQueryTargets } from './laws-tags.ts';
import { resolveTypeNameTS, sanitizeIdent, typeKey, vName } from './names.ts';

export { emitLawOptionsSetup, emitWithAdapterGuard, unwrapTopImplies } from './laws-diagnose.ts';

export interface QuantLoopOptions {
  readonly lines: string[];
  readonly lawName: string;
  readonly quantifiers: readonly IrQuantItem[];
  readonly whereExpr: IrExpr | undefined;
  readonly bodyExpr: IrExpr;
  readonly isStep: boolean;
  readonly indent: string;
  readonly baseCtx: CompileContext;
  readonly prevCtxVar?: string;
  readonly nextCtxVar?: string;
  readonly seedExpr?: string;
  readonly numRunsExpr?: string;
  readonly hitsVar?: string;
  readonly statsVar?: string;
  readonly statesVar?: string;
  readonly stepMode?: 'action' | 'query' | 'any_sample';
  readonly actions?: readonly IrAction[];
}

/** Compiles quantified law loops, witness construction, and `@label` diagnosis checks. */
export function emitQuantLoopAndBody(opts: QuantLoopOptions): void {
  const {
    lines,
    lawName,
    quantifiers,
    whereExpr,
    bodyExpr,
    isStep,
    indent,
    baseCtx,
    prevCtxVar = 'prevCtx',
    nextCtxVar = isStep ? 'nextCtx' : prevCtxVar,
    seedExpr = '_seed',
    numRunsExpr = '_numRuns',
    hitsVar = '_hits',
    statsVar,
    statesVar = '_anyStates',
    stepMode = 'action',
    actions = [],
  } = opts;
  const catchHoles = areaContainsHole(baseCtx.area, baseCtx.program);

  const recurse = (
    idx: number,
    pad: string,
    curPrevCtxVar: string,
    curNextCtxVar: string,
    vars: Map<string, string>,
    varTypes: Map<string, SemType>,
    witnessFields: string[],
  ): void => {
    if (idx >= quantifiers.length) {
      const lCtx: CompileContext = {
        area: baseCtx.area,
        program: baseCtx.program,
        ctxVar: curPrevCtxVar,
        nextCtxVar: curNextCtxVar,
        memVar: 'mem',
        vars,
        varTypes,
        temporalSlots: baseCtx.temporalSlots,
        tsNameByKey: baseCtx.tsNameByKey,
        ruleFnByKey: baseCtx.ruleFnByKey,
        isReaderByKey: baseCtx.isReaderByKey,
        tmpCounter: baseCtx.tmpCounter,
      };
      const whereCond = whereExpr !== undefined ? compileIrExpr(whereExpr, lCtx) : null;
      const topImp = unwrapTopImplies(bodyExpr);
      const diagCode = compileDiagnoseIrExpr(bodyExpr, lCtx);
      if (isStep && !witnessFields.some((w) => w.startsWith('call') || w.startsWith('target'))) {
        witnessFields.push('call', 'outcome');
      }
      const witnessObj = `{ ${[...new Set(witnessFields)].join(', ')} }`;
      const failLine = `return { law: ${JSON.stringify(lawName)}, label: ${diagCode}, witness: ${witnessObj} };`;
      const leafPad = catchHoles ? `${pad}  ` : pad;
      const leafLines: string[] = [];
      if (statsVar !== undefined) {
        leafLines.push(`${leafPad}if (${statsVar} !== undefined) ${statsVar}.runs++;`);
      }
      if (whereCond === null && topImp === null) {
        const bodyCond = compileIrExpr(bodyExpr, lCtx);
        leafLines.push(`${leafPad}if (!(${bodyCond})) {`);
        leafLines.push(`${leafPad}  ${failLine}`);
        leafLines.push(`${leafPad}}`);
      } else {
        const guardExpr = topImp !== null
          ? (whereCond !== null ? `(${whereCond}) && (${compileIrExpr(topImp.antecedent, lCtx)})` : compileIrExpr(topImp.antecedent, lCtx))
          : whereCond!;
        const checkExpr = topImp !== null ? compileIrExpr(topImp.consequent, lCtx) : compileIrExpr(bodyExpr, lCtx);
        const lawJson = JSON.stringify(lawName);
        leafLines.push(`${leafPad}if (${guardExpr}) {`);
        leafLines.push(`${leafPad}  if (${hitsVar} !== undefined) ${hitsVar}[${lawJson}] = (${hitsVar}[${lawJson}] ?? 0) + 1;`);
        leafLines.push(`${leafPad}  if (!(${checkExpr})) {`);
        leafLines.push(`${leafPad}    ${failLine}`);
        leafLines.push(`${leafPad}  }`);
        leafLines.push(`${leafPad}}`);
      }
      if (catchHoles) {
        lines.push(`${pad}try {`);
        lines.push(...leafLines);
        lines.push(`${pad}} catch (_e) {`);
        lines.push(`${pad}  if (!(_e instanceof Error && _e.message.startsWith('Unresolved question hole ?'))) throw _e;`);
        lines.push(`${pad}}`);
      } else {
        lines.push(...leafLines);
      }
      return;
    }

    const q = quantifiers[idx]!;
    if (q.kind === 'step') {
      emitStepQuantifierBranches(
        lines,
        q,
        idx,
        pad,
        curPrevCtxVar,
        curNextCtxVar,
        seedExpr,
        stepMode,
        actions,
        baseCtx,
        vars,
        varTypes,
        witnessFields,
        recurse,
      );
      return;
    }

    if (q.domainKind === 'state') {
      const loopStateVars = (ni: number, curPad: string): void => {
        if (ni >= q.names.length) {
          recurse(idx + 1, curPad, curPrevCtxVar, curNextCtxVar, vars, varTypes, witnessFields);
          return;
        }
        const name = q.names[ni]!;
        const vn = vName(name);
        const stVar = nextTmp(baseCtx, '_st');
        const nextVars = new Map(vars);
        const nextTypes = new Map(varTypes);
        nextVars.set(name, vn);
        nextTypes.set(name, { kind: 'state' });
        const nextWitnesses = [...witnessFields, `${name}: ${stVar}`];
        lines.push(`${curPad}for (const ${stVar} of ${statesVar}) {`);
        lines.push(`${curPad}  const ${vn}: EvalCtx = { state: ${stVar} };`);
        lines.push(`${curPad}  void ${vn};`);
        vars.set(name, vn);
        varTypes.set(name, { kind: 'state' });
        witnessFields.push(`${name}: ${stVar}`);
        loopStateVars(ni + 1, curPad + '  ');
        void nextVars; void nextTypes; void nextWitnesses;
        lines.push(`${curPad}}`);
      };
      loopStateVars(0, pad);
    } else if (q.domainKind === 'type') {
      const vType = q.varType;
      const u = unwrapType(vType);
      const finiteRefinements: string[] = [];
      for (let t = vType; t.kind === 'refined_alias'; t = t.base) {
        finiteRefinements.unshift(`wf_${resolveTypeNameTS(t, baseCtx)}`);
      }
      const loopVarsForNames = (ni: number, curPad: string): void => {
        if (ni >= q.names.length) {
          recurse(idx + 1, curPad, curPrevCtxVar, curNextCtxVar, vars, varTypes, witnessFields);
          return;
        }
        const name = q.names[ni]!;
        const vn = vName(name);
        vars.set(name, vn);
        varTypes.set(name, vType);
        witnessFields.push(`${name}: ${vn}`);
        let domain: string;
        let refinements = finiteRefinements;
        if (u.kind === 'entity') {
          const px = u.area !== baseCtx.area.areaName ? `imported.${u.area}.` : '';
          domain = `${curPrevCtxVar}.state.${px}entities.${u.name}.keys()`;
        } else if (u.kind === 'atom') {
          const px = u.area !== baseCtx.area.areaName ? `imported.${u.area}.` : '';
          domain = `${curPrevCtxVar}.state.${px}atoms.${u.name}`;
        } else if (u.kind === 'enum' || u.kind === 'subset' || u.kind === 'lattice') {
          const tsName = baseCtx.tsNameByKey.get(typeKey(u.area, u.name)) ?? sanitizeIdent(u.name);
          domain = `MEMBERS_${tsName}`;
        } else if (u.kind === 'bool') {
          domain = '[false, true] as const';
        } else {
          const sampleArb = compileTypeArbitrary(vType, baseCtx, `${curPrevCtxVar}.state`);
          domain = nextTmp(baseCtx, '_samples');
          lines.push(`${curPad}let ${domain}: readonly (${resolveTypeNameTS(vType, baseCtx)})[] = [];`);
          lines.push(`${curPad}try { ${domain} = fc.sample(${sampleArb}, { numRuns: ${numRunsExpr}, seed: ${seedExpr} }); } catch { ${domain} = []; }`);
          refinements = [];
        }
        lines.push(`${curPad}for (const ${vn} of ${domain}) {`);
        if (refinements.length > 0) {
          const allowed = refinements.map((predicate) => `${predicate}(${vn})`).join(' && ');
          lines.push(`${curPad}  if (!(${allowed})) continue;`);
        }
        loopVarsForNames(ni + 1, curPad + '  ');
        lines.push(`${curPad}}`);
      };
      loopVarsForNames(0, pad);
    } else if (q.domainKind === 'permutation' && q.permExpr !== undefined) {
      const permCtx = cloneCompileCtx(baseCtx, { ctxVar: curPrevCtxVar, vars, varTypes, memVar: 'mem' });
      const permCode = compileIrExpr(q.permExpr, permCtx);
      const permsVar = nextTmp(baseCtx, '_perms');
      lines.push(`${pad}const ${permsVar} = $canonPermutations(${permCode}, ${seedExpr});`);
      const loopVarsForNames = (ni: number, curPad: string): void => {
        if (ni >= q.names.length) {
          recurse(idx + 1, curPad, curPrevCtxVar, curNextCtxVar, vars, varTypes, witnessFields);
          return;
        }
        const name = q.names[ni]!;
        const vn = vName(name);
        vars.set(name, vn);
        varTypes.set(name, q.varType);
        witnessFields.push(`${name}: ${vn}`);
        lines.push(`${curPad}for (const ${vn} of ${permsVar}) {`);
        loopVarsForNames(ni + 1, curPad + '  ');
        lines.push(`${curPad}}`);
      };
      loopVarsForNames(0, pad);
    } else {
      recurse(idx + 1, pad, curPrevCtxVar, curNextCtxVar, vars, varTypes, witnessFields);
    }
  };

  recurse(0, indent, prevCtxVar, nextCtxVar, new Map<string, string>(), new Map<string, SemType>(), []);
}

/** Emits `LawFailure`, `CONDITIONAL_LAWS`, `checkInitialLaws`, `checkStepLaws`, and `diagnoseLaw`. */
export function emitLawEvaluators(
  lines: string[],
  invariants: readonly IrInvariant[],
  reachableLaws: readonly IrLaw[],
  baseCtx: CompileContext,
  allLaws: readonly IrLaw[] = reachableLaws,
): void {
  lines.push('export interface LawFailure {');
  lines.push('  readonly law: string;');
  lines.push('  readonly label: string | null;');
  lines.push('  readonly witness: Readonly<Record<string, unknown>>;');
  lines.push('}');
  lines.push('');
  lines.push('export interface ConditionalLawInfo {');
  lines.push('  readonly name: string;');
  lines.push("  readonly mode: 'reachable' | 'pure' | 'any';");
  lines.push('  readonly adapters: readonly string[];');
  lines.push('}');
  lines.push('');
  const condLaws = allLaws
    .filter((l) => l.where !== undefined || unwrapTopImplies(l.body) !== null)
    .map((l) => ({ name: l.name, mode: l.mode, adapters: l.adapters }));
  lines.push(`export const CONDITIONAL_LAWS: readonly ConditionalLawInfo[] = ${JSON.stringify(condLaws)};`);
  lines.push('');

  const stateLaws = reachableLaws.filter((l) => !l.hasStepQuantifier);
  const queryTagLaws = reachableLaws.filter((l) => hasStepQueryTargets(l));
  const stepLaws = reachableLaws.filter((l) => l.hasStepQuantifier);

  lines.push('function checkStateLawsAt(');
  lines.push('  state: AreaOracleState,');
  lines.push('  mem: ReadonlyArray<boolean>,');
  lines.push('  options?: { readonly seed?: number; readonly numRuns?: number; readonly hits?: Record<string, number>; readonly adapter?: string },');
  lines.push('): LawFailure | null {');
  const stateBodyLines: string[] = [];
  for (const inv of invariants) {
    const lCtx = cloneCompileCtx(baseCtx, { ctxVar: 'prevCtx', memVar: 'mem' });
    const cond = compileIrExpr(inv.expr, lCtx);
    const diag = compileDiagnoseIrExpr(inv.expr, lCtx);
    stateBodyLines.push(`  if (!(${cond})) return { law: ${JSON.stringify(inv.name)}, label: ${diag}, witness: {} };`);
  }
  for (const law of stateLaws) {
    emitWithAdapterGuard(stateBodyLines, law.adapters, '  ', (inner, indent) =>
      emitQuantLoopAndBody({
        lines: inner,
        lawName: law.name,
        quantifiers: law.quantifiers,
        whereExpr: law.where,
        bodyExpr: law.body,
        isStep: false,
        indent,
        baseCtx,
      }),
    );
  }
  for (const law of queryTagLaws) {
    emitWithAdapterGuard(stateBodyLines, law.adapters, '  ', (inner, indent) =>
      emitQuantLoopAndBody({
        lines: inner,
        lawName: law.name,
        quantifiers: law.quantifiers,
        whereExpr: law.where,
        bodyExpr: law.body,
        isStep: false,
        indent,
        baseCtx,
        stepMode: 'query',
      }),
    );
  }
  const stateBodyText = stateBodyLines.join('\n');
  lines.push('  const prevCtx: EvalCtx = { state, mem };');
  lines.push('  void prevCtx; void mem;');
  emitLawOptionsSetup(lines, stateBodyText, 32);
  lines.push(...stateBodyLines);
  lines.push('  return null;');
  lines.push('}');
  lines.push('');

  lines.push('export function checkInitialLaws(');
  lines.push('  s0: AreaOracleState,');
  lines.push('  mem0: ReadonlyArray<boolean>,');
  lines.push('  options?: { readonly seed?: number; readonly numRuns?: number; readonly hits?: Record<string, number>; readonly adapter?: string },');
  lines.push('): LawFailure | null {');
  lines.push('  return checkStateLawsAt(s0, mem0, options);');
  lines.push('}');
  lines.push('');

  lines.push('export function checkStepLaws(');
  lines.push('  prevState: AreaOracleState,');
  lines.push('  call: ActionCall,');
  lines.push('  nextState: AreaOracleState,');
  lines.push('  outcome: ActionOutcome,');
  lines.push('  nextMem: ReadonlyArray<boolean>,');
  lines.push('  options?: { readonly seed?: number; readonly numRuns?: number; readonly hits?: Record<string, number>; readonly adapter?: string },');
  lines.push('): LawFailure | null {');
  lines.push('  const stateFailure = checkStateLawsAt(nextState, nextMem, options);');
  lines.push('  if (stateFailure !== null) return stateFailure;');
  if (stepLaws.length === 0) {
    lines.push('  void prevState; void call; void outcome;');
  } else {
    const stepBodyLines: string[] = [];
    for (const law of stepLaws) {
      emitWithAdapterGuard(stepBodyLines, law.adapters, '  ', (inner, indent) =>
        emitQuantLoopAndBody({
          lines: inner,
          lawName: law.name,
          quantifiers: law.quantifiers,
          whereExpr: law.where,
          bodyExpr: law.body,
          isStep: true,
          indent,
          baseCtx,
        }),
      );
    }
    const stepBodyText = stepBodyLines.join('\n');
    lines.push('  const prevCtx: EvalCtx = { state: prevState, mem: nextMem };');
    lines.push('  const nextCtx: EvalCtx = { state: nextState, mem: nextMem };');
    lines.push('  const mem = nextMem;');
    lines.push('  void prevCtx; void nextCtx; void mem;');
    emitLawOptionsSetup(lines, stepBodyText, 32);
    lines.push(...stepBodyLines);
  }
  lines.push('  return null;');
  lines.push('}');
  lines.push('');

  lines.push('export function diagnoseLaw(');
  lines.push('  predicate: () => boolean,');
  lines.push('  diagnose: () => string | null,');
  lines.push('  law: string,');
  lines.push('  witness: Readonly<Record<string, unknown>> = {},');
  lines.push('): LawFailure | null {');
  lines.push('  if (predicate()) return null;');
  lines.push('  return { law, label: diagnose(), witness };');
  lines.push('}');
  lines.push('');
}
