import type { IrAction, IrExpr, IrQuantItem } from '../../../core/ir/types.ts';
import { flattenAndConjuncts } from '../../../core/law-coverage.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { compileTypeArbitrary } from './arbitraries.ts';
import { nextTmp, type CompileContext } from './context.ts';
import { compileIrExpr } from './expr.ts';
import { areaContainsHole, compileDiagnoseIrExpr, unwrapTopImplies } from './laws-diagnose.ts';
import { emitStepQuantifierBranches } from './laws-tags.ts';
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
  readonly hitsVar?: string;
  readonly covVar?: string;
  readonly statsVar?: string;
  readonly statesVar?: string;
  readonly stepMode?: 'action' | 'query' | 'any_sample';
  readonly actions?: readonly IrAction[];
}

interface NonFiniteVarBinding {
  readonly qIdx: number;
  readonly name: string;
  readonly varType: SemType;
  readonly vn: string;
}

function isFiniteQuantType(vType: SemType): boolean {
  const kind = unwrapType(vType).kind;
  return kind === 'entity' || kind === 'atom' || kind === 'enum' || kind === 'subset' || kind === 'lattice' || kind === 'bool';
}

function buildSegmentPlans(quantifiers: readonly IrQuantItem[]): Map<number, readonly NonFiniteVarBinding[]> {
  const plans = new Map<number, readonly NonFiniteVarBinding[]>();
  let curStart = 0;
  let curVars: NonFiniteVarBinding[] = [];

  const flush = (): void => {
    if (curVars.length > 0) plans.set(curStart, curVars);
    curVars = [];
  };

  for (let i = 0; i < quantifiers.length; i++) {
    const q = quantifiers[i]!;
    if (q.kind === 'step' || q.domainKind === 'state') {
      flush();
      curStart = i + 1;
      continue;
    }
    if (q.domainKind === 'type' && !isFiniteQuantType(q.varType)) {
      for (const name of q.names) {
        curVars.push({ qIdx: i, name, varType: q.varType, vn: vName(name) });
      }
    }
  }
  flush();
  return plans;
}

function emitSegmentHoistedSample(
  planVars: readonly NonFiniteVarBinding[],
  pad: string,
  lines: string[],
  curPrevCtxVar: string,
  baseCtx: CompileContext,
  segIdx: number,
  totalNonFiniteSegs: number,
  numRunsExpr: string,
  seedExpr: string,
): string {
  const samplesVar = nextTmp(baseCtx, '_samples');
  const runsExpr = totalNonFiniteSegs <= 1 ? numRunsExpr : `Math.max(4, Math.ceil(Math.pow(${numRunsExpr}, 1 / ${totalNonFiniteSegs})))`;
  const segSeed = segIdx === 0 ? seedExpr : `((${seedExpr}) + ${segIdx}) | 0`;
  const stateArg = `${curPrevCtxVar}.state`;

  if (planVars.length === 1) {
    const v = planVars[0]!;
    const sampleArb = compileTypeArbitrary(v.varType, baseCtx, stateArg);
    lines.push(`${pad}let ${samplesVar}: readonly (${resolveTypeNameTS(v.varType, baseCtx)})[] = [];`);
    lines.push(
      `${pad}try { ${samplesVar} = fc.sample(${sampleArb}, { numRuns: ${runsExpr}, seed: ${segSeed} }); } catch { ${samplesVar} = []; }`,
    );
    return samplesVar;
  }

  const arbExprs = planVars.map(v => compileTypeArbitrary(v.varType, baseCtx, stateArg));
  const emptyVar = nextTmp(baseCtx, '_empty');
  lines.push(`${pad}const ${samplesVar} = (() => {`);
  lines.push(`${pad}  try { return fc.sample(fc.tuple(${arbExprs.join(', ')}), { numRuns: ${runsExpr}, seed: ${segSeed} }); }`);
  lines.push(`${pad}  catch { const ${emptyVar}: never[] = []; return ${emptyVar}; }`);
  lines.push(`${pad}})();`);
  return samplesVar;
}

function emitLeafCheck(
  lines: string[],
  pad: string,
  curPrevCtxVar: string,
  curNextCtxVar: string,
  vars: Map<string, string>,
  varTypes: Map<string, SemType>,
  witnessFields: string[],
  opts: QuantLoopOptions,
  catchHoles: boolean,
): void {
  const { lawName, whereExpr, bodyExpr, isStep, baseCtx, hitsVar = '_hits', covVar = '_cov', statsVar } = opts;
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
  const topImp = unwrapTopImplies(bodyExpr);
  const diagCode = compileDiagnoseIrExpr(bodyExpr, lCtx);
  if (isStep && !witnessFields.some(w => w.startsWith('call') || w.startsWith('target'))) {
    witnessFields.push('call', 'outcome');
  }
  const witnessObj = `{ ${[...new Set(witnessFields)].join(', ')} }`;
  const failLine = `return { law: ${JSON.stringify(lawName)}, label: ${diagCode}, witness: ${witnessObj} };`;
  const leafPad = catchHoles ? `${pad}  ` : pad;
  const leafLines: string[] = [];
  if (statsVar !== undefined) {
    leafLines.push(`${leafPad}if (${statsVar} !== undefined) ${statsVar}.runs++;`);
  }
  if (whereExpr === undefined && topImp === null) {
    const bodyCond = compileIrExpr(bodyExpr, lCtx);
    leafLines.push(`${leafPad}if (!(${bodyCond})) {`);
    leafLines.push(`${leafPad}  ${failLine}`);
    leafLines.push(`${leafPad}}`);
  } else {
    const conjuncts: readonly IrExpr[] = [
      ...(whereExpr !== undefined ? flattenAndConjuncts(whereExpr) : []),
      ...(topImp !== null ? flattenAndConjuncts(topImp.antecedent) : []),
    ];
    const condCodes = conjuncts.map(c => compileIrExpr(c, lCtx));
    const checkExpr = topImp !== null ? compileIrExpr(topImp.consequent, lCtx) : compileIrExpr(bodyExpr, lCtx);
    const lawJson = JSON.stringify(lawName);
    const lcVar = nextTmp(baseCtx, '_lc');
    const zeros = Array.from({ length: condCodes.length }, () => '0').join(', ');
    leafLines.push(
      `${leafPad}const ${lcVar} = ${covVar} !== undefined ? (${covVar}[${lawJson}] ?? (${covVar}[${lawJson}] = { attempts: 0, fullHits: 0, evals: [${zeros}], hits: [${zeros}] })) : undefined;`,
    );
    leafLines.push(`${leafPad}if (${lcVar} !== undefined) ${lcVar}.attempts++;`);
    let curPad = leafPad;
    for (let ci = 0; ci < condCodes.length; ci++) {
      leafLines.push(`${curPad}if (${lcVar} !== undefined) ${lcVar}.evals[${ci}] = (${lcVar}.evals[${ci}] ?? 0) + 1;`);
      leafLines.push(`${curPad}if (${condCodes[ci]}) {`);
      curPad += '  ';
      leafLines.push(`${curPad}if (${lcVar} !== undefined) ${lcVar}.hits[${ci}] = (${lcVar}.hits[${ci}] ?? 0) + 1;`);
    }
    leafLines.push(`${curPad}if (${lcVar} !== undefined) ${lcVar}.fullHits++;`);
    leafLines.push(`${curPad}if (${hitsVar} !== undefined) ${hitsVar}[${lawJson}] = (${hitsVar}[${lawJson}] ?? 0) + 1;`);
    leafLines.push(`${curPad}if (!(${checkExpr})) {`);
    leafLines.push(`${curPad}  ${failLine}`);
    leafLines.push(`${curPad}}`);
    for (let ci = condCodes.length - 1; ci >= 0; ci--) {
      curPad = curPad.slice(0, -2);
      leafLines.push(`${curPad}}`);
    }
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
}

/** Compiles quantified law loops with hoisted joint tuple sampling for non-finite domains. */
export function emitQuantLoopAndBody(opts: QuantLoopOptions): void {
  const {
    lines,
    quantifiers,
    isStep,
    indent,
    baseCtx,
    prevCtxVar = 'prevCtx',
    nextCtxVar = isStep ? 'nextCtx' : prevCtxVar,
    seedExpr = '_seed',
    numRunsExpr = '_numRuns',
    statesVar = '_anyStates',
    stepMode = 'action',
    actions = [],
  } = opts;
  const catchHoles = areaContainsHole(baseCtx.area, baseCtx.program);
  const segPlans = buildSegmentPlans(quantifiers);
  const orderedSegStarts = [...segPlans.keys()].sort((a, b) => a - b);
  const segIndexByStart = new Map(orderedSegStarts.map((s, idx) => [s, idx] as const));

  const findSegmentStart = (idx: number): number | undefined => {
    for (let s = orderedSegStarts.length - 1; s >= 0; s--) {
      if (orderedSegStarts[s]! <= idx) return orderedSegStarts[s]!;
    }
    return undefined;
  };

  let curSamples = new Map<number, string>();
  const recurse = (
    idx: number,
    pad: string,
    curPrevCtxVar: string,
    curNextCtxVar: string,
    vars: Map<string, string>,
    varTypes: Map<string, SemType>,
    witnessFields: string[],
  ): void => {
    const startPlan = segPlans.get(idx);
    const prevSamples = curSamples;
    if (startPlan !== undefined) {
      const samplesVar = emitSegmentHoistedSample(
        startPlan,
        pad,
        lines,
        curPrevCtxVar,
        baseCtx,
        segIndexByStart.get(idx) ?? 0,
        orderedSegStarts.length,
        numRunsExpr,
        seedExpr,
      );
      curSamples = new Map(prevSamples);
      curSamples.set(idx, samplesVar);
    }

    try {
      if (idx >= quantifiers.length) {
        emitLeafCheck(lines, pad, curPrevCtxVar, curNextCtxVar, vars, varTypes, witnessFields, opts, catchHoles);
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
          lines.push(`${curPad}for (const ${stVar} of ${statesVar}) {`);
          lines.push(`${curPad}  const ${vn}: EvalCtx = { state: ${stVar} };`);
          lines.push(`${curPad}  void ${vn};`);
          vars.set(name, vn);
          varTypes.set(name, { kind: 'state' });
          witnessFields.push(`${name}: ${stVar}`);
          loopStateVars(ni + 1, curPad + '  ');
          lines.push(`${curPad}}`);
        };
        loopStateVars(0, pad);
        return;
      }

      if (q.domainKind === 'type') {
        const vType = q.varType;
        const u = unwrapType(vType);
        if (!isFiniteQuantType(vType)) {
          const segStart = findSegmentStart(idx);
          const planVars = segStart !== undefined ? segPlans.get(segStart) : undefined;
          const samplesVar = segStart !== undefined ? curSamples.get(segStart) : undefined;
          if (planVars !== undefined && samplesVar !== undefined && planVars[0]!.qIdx === idx) {
            for (const b of planVars) {
              vars.set(b.name, b.vn);
              varTypes.set(b.name, b.varType);
              witnessFields.push(`${b.name}: ${b.vn}`);
            }
            const binding = planVars.length === 1 ? planVars[0]!.vn : `[${planVars.map(b => b.vn).join(', ')}]`;
            lines.push(`${pad}for (const ${binding} of ${samplesVar}) {`);
            recurse(idx + 1, pad + '  ', curPrevCtxVar, curNextCtxVar, vars, varTypes, witnessFields);
            lines.push(`${pad}}`);
          } else {
            recurse(idx + 1, pad, curPrevCtxVar, curNextCtxVar, vars, varTypes, witnessFields);
          }
          return;
        }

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
          if (u.kind === 'entity') {
            const px = u.area !== baseCtx.area.areaName ? `imported.${u.area}.` : '';
            domain = `${curPrevCtxVar}.state.${px}entities.${u.name}.keys()`;
          } else if (u.kind === 'atom') {
            const px = u.area !== baseCtx.area.areaName ? `imported.${u.area}.` : '';
            domain = `${curPrevCtxVar}.state.${px}atoms.${u.name}`;
          } else if (u.kind === 'enum' || u.kind === 'subset' || u.kind === 'lattice') {
            const tsName = baseCtx.tsNameByKey.get(typeKey(u.area, u.name)) ?? sanitizeIdent(u.name);
            domain = `MEMBERS_${tsName}`;
          } else {
            domain = '[false, true] as const';
          }
          lines.push(`${curPad}for (const ${vn} of ${domain}) {`);
          if (finiteRefinements.length > 0) {
            const allowed = finiteRefinements.map(predicate => `${predicate}(${vn})`).join(' && ');
            lines.push(`${curPad}  if (!(${allowed})) continue;`);
          }
          loopVarsForNames(ni + 1, curPad + '  ');
          lines.push(`${curPad}}`);
        };
        loopVarsForNames(0, pad);
        return;
      }

      if (q.domainKind === 'permutation' && q.permExpr !== undefined) {
        const permCtx = { ...baseCtx, ctxVar: curPrevCtxVar, vars, varTypes, memVar: 'mem' };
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
        return;
      }

      recurse(idx + 1, pad, curPrevCtxVar, curNextCtxVar, vars, varTypes, witnessFields);
    } finally {
      curSamples = prevSamples;
    }
  };

  recurse(0, indent, prevCtxVar, nextCtxVar, new Map<string, string>(), new Map<string, SemType>(), []);
}
