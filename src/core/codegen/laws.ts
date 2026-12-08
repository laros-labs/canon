import type { IrExpr, IrInvariant, IrLaw, IrQuantItem } from '../ir/types.ts';
import { unwrapType, type SemType } from '../types.ts';
import { compileTypeArbitrary } from './arbitraries.ts';
import { cloneCompileCtx, hasIdentUsage, nextTmp, type CompileContext } from './context.ts';
import { compileIrExpr } from './expr.ts';
import { compileDiagnoseIrExpr } from './laws-diagnose.ts';
import { resolveTypeNameTS, sanitizeIdent, typeKey, vName } from './names.ts';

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
  readonly statesVar?: string;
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
    statesVar = '_anyStates',
  } = opts;
  const vars = new Map<string, string>();
  const varTypes = new Map<string, SemType>();
  const witnessFields: string[] = [];

  const recurse = (idx: number, pad: string): void => {
    if (idx >= quantifiers.length) {
      const lCtx: CompileContext = {
        area: baseCtx.area,
        program: baseCtx.program,
        ctxVar: prevCtxVar,
        nextCtxVar,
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
      const bodyCond = compileIrExpr(bodyExpr, lCtx);
      const fullCond = whereCond !== null ? `(!(${whereCond}) || (${bodyCond}))` : bodyCond;
      const diagCode = compileDiagnoseIrExpr(bodyExpr, lCtx);
      if (isStep) witnessFields.push('call', 'outcome');
      const witnessObj = `{ ${[...new Set(witnessFields)].join(', ')} }`;
      lines.push(`${pad}if (!(${fullCond})) {`);
      lines.push(`${pad}  return { law: ${JSON.stringify(lawName)}, label: ${diagCode}, witness: ${witnessObj} };`);
      lines.push(`${pad}}`);
      return;
    }

    const q = quantifiers[idx]!;
    if (q.kind === 'step') {
      if (q.actionName !== undefined) {
        lines.push(`${pad}if (call.action === ${JSON.stringify(q.actionName)}) {`);
        const innerPad = pad + '  ';
        if (q.args !== undefined) {
          for (const a of q.args) {
            const vn = vName(a.name);
            vars.set(a.name, vn);
            varTypes.set(a.name, a.type);
            lines.push(`${innerPad}const ${vn} = call.args.${a.paramName};`);
            witnessFields.push(`${a.name}: ${vn}`);
          }
        }
        if (q.resultVar !== undefined) {
          const rn = vName(q.resultVar);
          vars.set(q.resultVar, rn);
          varTypes.set(q.resultVar, q.resultType ?? { kind: 'any_result' });
          lines.push(`${innerPad}const ${rn} = outcome.result;`);
          witnessFields.push(`${q.resultVar}: ${rn}`);
        }
        recurse(idx + 1, innerPad);
        lines.push(`${pad}}`);
      } else {
        if (q.resultVar !== undefined) {
          const rn = vName(q.resultVar);
          vars.set(q.resultVar, rn);
          varTypes.set(q.resultVar, q.resultType ?? { kind: 'any_result' });
          lines.push(`${pad}const ${rn} = outcome.result;`);
          witnessFields.push(`${q.resultVar}: ${rn}`);
        }
        recurse(idx + 1, pad);
      }
      return;
    }

    if (q.domainKind === 'state') {
      const loopStateVars = (ni: number, curPad: string): void => {
        if (ni >= q.names.length) {
          recurse(idx + 1, curPad);
          return;
        }
        const name = q.names[ni]!;
        const vn = vName(name);
        const stVar = nextTmp(baseCtx, '_st');
        vars.set(name, vn);
        varTypes.set(name, { kind: 'state' });
        witnessFields.push(`${name}: ${stVar}`);
        lines.push(`${curPad}for (const ${stVar} of ${statesVar}) {`);
        lines.push(`${curPad}  const ${vn}: EvalCtx = { state: ${stVar} };`);
        lines.push(`${curPad}  void ${vn};`);
        loopStateVars(ni + 1, curPad + '  ');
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
          recurse(idx + 1, curPad);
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
          domain = `${prevCtxVar}.state.entities.${u.name}.keys()`;
        } else if (u.kind === 'atom') {
          domain = `${prevCtxVar}.state.atoms.${u.name}`;
        } else if (u.kind === 'enum' || u.kind === 'subset' || u.kind === 'lattice') {
          const tsName = baseCtx.tsNameByKey.get(typeKey(u.area, u.name)) ?? sanitizeIdent(u.name);
          domain = `MEMBERS_${tsName}`;
        } else if (u.kind === 'bool') {
          domain = '[false, true] as const';
        } else {
          const sampleArb = compileTypeArbitrary(vType, baseCtx, `${prevCtxVar}.state`);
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
      const permCtx = cloneCompileCtx(baseCtx, { ctxVar: prevCtxVar, vars, varTypes, memVar: 'mem' });
      const permCode = compileIrExpr(q.permExpr, permCtx);
      const permsVar = nextTmp(baseCtx, '_perms');
      lines.push(`${pad}const ${permsVar} = $canonPermutations(${permCode}, ${seedExpr});`);
      const loopVarsForNames = (ni: number, curPad: string): void => {
        if (ni >= q.names.length) {
          recurse(idx + 1, curPad);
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
      recurse(idx + 1, pad);
    }
  };

  recurse(0, indent);
}

/** Emits `LawFailure`, `checkInitialLaws`, `checkStepLaws`, and `diagnoseLaw`. */
export function emitLawEvaluators(
  lines: string[],
  invariants: readonly IrInvariant[],
  reachableLaws: readonly IrLaw[],
  baseCtx: CompileContext,
): void {
  lines.push('export interface LawFailure {');
  lines.push('  readonly law: string;');
  lines.push('  readonly label: string | null;');
  lines.push('  readonly witness: Readonly<Record<string, unknown>>;');
  lines.push('}');
  lines.push('');

  const stateLaws = reachableLaws.filter((l) => !l.hasStepQuantifier);
  const stepLaws = reachableLaws.filter((l) => l.hasStepQuantifier);

  lines.push('function checkStateLawsAt(');
  lines.push('  state: AreaOracleState,');
  lines.push('  mem: ReadonlyArray<boolean>,');
  lines.push('  options?: { readonly seed?: number; readonly numRuns?: number },');
  lines.push('): LawFailure | null {');
  const stateBodyLines: string[] = [];
  for (const inv of invariants) {
    const lCtx = cloneCompileCtx(baseCtx, { ctxVar: 'prevCtx', memVar: 'mem' });
    const cond = compileIrExpr(inv.expr, lCtx);
    const diag = compileDiagnoseIrExpr(inv.expr, lCtx);
    stateBodyLines.push(`  if (!(${cond})) return { law: ${JSON.stringify(inv.name)}, label: ${diag}, witness: {} };`);
  }
  for (const law of stateLaws) {
    emitQuantLoopAndBody({
      lines: stateBodyLines,
      lawName: law.name,
      quantifiers: law.quantifiers,
      whereExpr: law.where,
      bodyExpr: law.body,
      isStep: false,
      indent: '  ',
      baseCtx,
    });
  }
  const stateBodyText = stateBodyLines.join('\n');
  lines.push('  const prevCtx: EvalCtx = { state, mem };');
  lines.push('  void prevCtx; void mem;');
  if (hasIdentUsage(stateBodyText, '_seed') || hasIdentUsage(stateBodyText, '_numRuns')) {
    lines.push('  const _seed = options?.seed ?? 42;');
    lines.push('  const _numRuns = options?.numRuns ?? 32;');
    lines.push('  void _seed; void _numRuns;');
  } else {
    lines.push('  void options;');
  }
  lines.push(...stateBodyLines);
  lines.push('  return null;');
  lines.push('}');
  lines.push('');

  lines.push('export function checkInitialLaws(');
  lines.push('  s0: AreaOracleState,');
  lines.push('  mem0: ReadonlyArray<boolean>,');
  lines.push('  options?: { readonly seed?: number; readonly numRuns?: number },');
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
  lines.push('  options?: { readonly seed?: number; readonly numRuns?: number },');
  lines.push('): LawFailure | null {');
  lines.push('  const stateFailure = checkStateLawsAt(nextState, nextMem, options);');
  lines.push('  if (stateFailure !== null) return stateFailure;');
  if (stepLaws.length === 0) {
    lines.push('  void prevState; void call; void outcome;');
  } else {
    const stepBodyLines: string[] = [];
    for (const law of stepLaws) {
      emitQuantLoopAndBody({
        lines: stepBodyLines,
        lawName: law.name,
        quantifiers: law.quantifiers,
        whereExpr: law.where,
        bodyExpr: law.body,
        isStep: true,
        indent: '  ',
        baseCtx,
      });
    }
    const stepBodyText = stepBodyLines.join('\n');
    lines.push('  const prevCtx: EvalCtx = { state: prevState, mem: nextMem };');
    lines.push('  const nextCtx: EvalCtx = { state: nextState, mem: nextMem };');
    lines.push('  const mem = nextMem;');
    lines.push('  void prevCtx; void nextCtx; void mem;');
    if (hasIdentUsage(stepBodyText, '_seed') || hasIdentUsage(stepBodyText, '_numRuns')) {
      lines.push('  const _seed = options?.seed ?? 42;');
      lines.push('  const _numRuns = options?.numRuns ?? 32;');
      lines.push('  void _seed; void _numRuns;');
    }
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
