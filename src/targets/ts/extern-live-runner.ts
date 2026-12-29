/**
 * Live TypeScript `extern fn` contract enforcement and determinism/purity probe runner:
 * - Resolves real `ContractSpecPlan`s (`ensureAreaExternPlans`) for `ExternFnDecl`s.
 * - Enforces input/output refinements and `requires`/`ensures` predicates (`E506` with source span).
 * - Runs repeated-call probe (with caller & returned `Bytes` buffer mutation), reordered-call probe,
 *   known-answer `given fn` vector comparison, and vacuous always-`err` detection (`G03`).
 */

import type { AreaEnv, ProgramEnv } from '../../core/env.ts';
import type { CodecOptions } from '../../core/config-codec.ts';
import { makeDiagnostic, type Diagnostic } from '../../core/diagnostics.ts';
import { checkValueMatchesType } from '../../core/runtime/state.ts';
import type { CanonValue } from '../../core/eval/values.ts';
import { evalIrExpr } from '../../core/evaluator.ts';
import { fileForSpan } from '../../core/env.ts';
import { ensureAreaExternPlans } from '../../core/checker/extern-check.ts';
import { isResultSemType, type ContractSpecPlan } from '../../core/glue/contracts.ts';
import {
  buildExternSampleInputs,
  canonicalProbeKey,
  evaluateVacuousAndKnownAnswersAsync,
  runReorderedCallProbeAsync,
  runRepeatedCallProbeAsync,
  type ExternKnownVector,
} from '../../core/glue/extern-probes.ts';
import { getOrLowerArea } from '../../core/ir/lower.ts';
import { lowerExpr } from '../../core/ir/lower-expr.ts';
import { visitIrExpr } from '../../core/ir/visit.ts';
import type { IrArea, IrExpr } from '../../core/ir/types.ts';
import type { SemType } from '../../core/types.ts';
import { canonValueToWire, wireToCanonValue } from './codec-marshal.ts';
import type { BindsCodecTransformNode } from '../../core/ir/binds-codec-plan.ts';
import { codecForType, type AppCodecMeta } from '../../core/app-codec.ts';

export interface LiveExternEntry {
  readonly key: string;
  readonly fnName: string;
  readonly fn: (...args: unknown[]) => unknown;
  readonly ownerArea: AreaEnv;
  readonly codecOpts: CodecOptions;
  readonly paramTypes: readonly SemType[];
  readonly returnType: SemType;
  readonly plan?: ContractSpecPlan;
  readonly returnTransform?: BindsCodecTransformNode;
  readonly areaMeta?: AppCodecMeta;
  readonly normalizeReturn: (rawOut: unknown) => unknown;
}

/** Validates input refinements and `requires` predicates for a live `extern fn` call. */
export function checkExternPreContract(
  plan: ContractSpecPlan,
  args: readonly CanonValue[],
  ownerArea: AreaEnv,
  irArea: IrArea,
  program: ProgramEnv,
): { readonly ok: true } | { readonly ok: false; readonly message: string } {
  for (let i = 0; i < plan.params.length; i++) {
    const p = plan.params[i]!;
    const a = args[i];
    if (a !== undefined) {
      const m = checkValueMatchesType(a, p.type, ownerArea, program);
      if (!m.ok) {
        return {
          ok: false,
          message: `E506: Input refinement violated for extern fn "${plan.qualifiedName}" parameter "${p.name}": ${m.message}.`,
        };
      }
    }
  }
  const env = new Map<string, CanonValue>();
  const vars = new Map<string, SemType>();
  for (let i = 0; i < plan.params.length; i++) {
    const p = plan.params[i]!;
    if (args[i] !== undefined) env.set(p.name, args[i]!);
    vars.set(p.name, p.type);
  }
  for (const req of plan.requires) {
    try {
      const irPred = lowerExpr(req.expr, { area: ownerArea, program, vars });
      const res = evalIrExpr(irPred, env, irArea, ownerArea, program);
      if (res.kind !== 'bool' || !res.value) {
        return { ok: false, message: `E506: Precondition (requires) violated for extern fn "${plan.qualifiedName}".` };
      }
    } catch (err) {
      return {
        ok: false,
        message: `E506: Precondition evaluation failed for extern fn "${plan.qualifiedName}": ${err instanceof Error ? err.message : String(err)}.`,
      };
    }
  }
  return { ok: true };
}

/** Validates output shape/refinements and `ensures` predicates for a live `extern fn` call. */
export function checkExternPostContract(
  plan: ContractSpecPlan,
  args: readonly CanonValue[],
  answer: CanonValue,
  ownerArea: AreaEnv,
  irArea: IrArea,
  program: ProgramEnv,
): { readonly ok: true } | { readonly ok: false; readonly message: string } {
  const m = checkValueMatchesType(answer, plan.returnType, ownerArea, program);
  if (!m.ok) {
    return { ok: false, message: `E506: Output refinement/shape violated for extern fn "${plan.qualifiedName}": ${m.message}.` };
  }
  const env = new Map<string, CanonValue>();
  const vars = new Map<string, SemType>();
  for (let i = 0; i < plan.params.length; i++) {
    const p = plan.params[i]!;
    if (args[i] !== undefined) env.set(p.name, args[i]!);
    vars.set(p.name, p.type);
  }
  for (const ens of plan.ensures) {
    const ensEnv = new Map(env);
    ensEnv.set(ens.binder, answer);
    const ensVars = new Map(vars);
    ensVars.set(ens.binder, plan.returnType);
    try {
      const irPred = lowerExpr(ens.expr, { area: ownerArea, program, vars: ensVars });
      const res = evalIrExpr(irPred, ensEnv, irArea, ownerArea, program);
      if (res.kind !== 'bool' || !res.value) {
        return { ok: false, message: `E506: Postcondition (ensures) violated for extern fn "${plan.qualifiedName}".` };
      }
    } catch (err) {
      return {
        ok: false,
        message: `E506: Postcondition evaluation failed for extern fn "${plan.qualifiedName}": ${err instanceof Error ? err.message : String(err)}.`,
      };
    }
  }
  return { ok: true };
}

function exprMentionsOkResult(expr: IrExpr | undefined): boolean {
  if (expr === undefined) return false;
  let found = false;
  visitIrExpr(expr, node => {
    if (found) return;
    if (node.kind === 'builtin' && (node.name === 'ok' || node.name === 'is_ok')) found = true;
    if (node.kind === 'match') {
      for (const arm of node.arms) {
        if (arm.pattern.kind === 'ok') found = true;
      }
    }
  });
  return found;
}

function collectKnownVectorsFromArea(
  ownerArea: AreaEnv,
  currentArea: AreaEnv,
  plan: ContractSpecPlan,
  program: ProgramEnv,
  codecOpts: CodecOptions,
  areaMeta?: AppCodecMeta,
  normalizeReturn?: (rawOut: unknown) => unknown,
): { readonly vectors: readonly ExternKnownVector[]; readonly hasPositiveExpectation: boolean } {
  const vectors: ExternKnownVector[] = [];
  let hasPositiveExpectation = false;
  const candidateAreas = ownerArea.areaName === currentArea.areaName ? [currentArea] : [ownerArea, currentArea];
  for (const a of candidateAreas) {
    const irA = getOrLowerArea(a, program);
    for (const ex of irA.examples) {
      for (const g of ex.givens) {
        if (g.kind !== 'given_fn') continue;
        if (g.targetArea !== ownerArea.areaName || g.fnName !== plan.ownerName) continue;
        try {
          const argVals = g.args.map(arg => evalIrExpr(arg, new Map(), irA, a, program));
          const ansVal = evalIrExpr(g.value, new Map(), irA, a, program);
          const wireArgs = argVals.map((v, i) => {
            const pt = plan.params[i]?.type ?? { kind: 'unit' };
            const argCodec = areaMeta !== undefined ? codecForType(pt, areaMeta, codecOpts) : codecOpts;
            return canonValueToWire(v, pt, argCodec, ownerArea, program, areaMeta);
          });
          const retCodec = areaMeta !== undefined ? codecForType(plan.returnType, areaMeta, codecOpts) : codecOpts;
          const rawWireAns = canonValueToWire(ansVal, plan.returnType, retCodec, ownerArea, program, areaMeta);
          const wireAns = normalizeReturn !== undefined ? normalizeReturn(rawWireAns) : rawWireAns;
          const expectsOk = wireAns !== null && typeof wireAns === 'object' && (wireAns as { ok?: unknown }).ok === true;
          if (expectsOk) hasPositiveExpectation = true;
          vectors.push({ args: wireArgs, expected: wireAns, expectsOk });
        } catch {
          // Non-closed stub expressions are handled elsewhere during offline checking.
        }
      }
    }
    for (const law of irA.laws) {
      if (exprMentionsOkResult(law.where) || exprMentionsOkResult(law.body)) hasPositiveExpectation = true;
    }
  }
  for (const ens of plan.ensures) {
    try {
      const vars = new Map(plan.params.map(p => [p.name, p.type]));
      vars.set(ens.binder, plan.returnType);
      const irPred = lowerExpr(ens.expr, { area: ownerArea, program, vars });
      if (exprMentionsOkResult(irPred)) hasPositiveExpectation = true;
    } catch {
      // Ignore predicates that fail lowering here; checker reports E824.
    }
  }
  return { vectors, hasPositiveExpectation };
}

function isThenable(val: unknown): val is PromiseLike<unknown> {
  return val !== null && (typeof val === 'object' || typeof val === 'function') && typeof (val as { then?: unknown }).then === 'function';
}

/**
 * Executes live TS `extern fn` contract checks plus repeated-call (with `Bytes` mutation),
 * reordered-call, known-answer, and vacuous always-`err` probes (`G03`).
 */
export async function runLiveExternProbes(params: {
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
  readonly loadedMap: ReadonlyMap<string, LiveExternEntry>;
  readonly diagnostics: Diagnostic[];
  readonly addTestRun: () => void;
}): Promise<void> {
  const { area, program, loadedMap, diagnostics, addTestRun } = params;
  const localPlans = ensureAreaExternPlans(area, program);
  if (localPlans.size === 0) return;

  for (const [fnName, plan] of localPlans.entries()) {
    const key = `${area.areaName}::${fnName}`;
    const entry = loadedMap.get(key);
    if (entry === undefined) continue;

    const irArea = getOrLowerArea(area, program);
    const { vectors, hasPositiveExpectation } = collectKnownVectorsFromArea(
      area,
      area,
      plan,
      program,
      entry.codecOpts,
      entry.areaMeta,
      entry.normalizeReturn,
    );
    const sampleCandidates = buildExternSampleInputs(
      plan.params.map(p => p.type),
      6,
    );

    const toHostWireArgs = (canonArgs: readonly CanonValue[]): readonly unknown[] =>
      canonArgs.map((c, i) => {
        const pt = plan.params[i]!.type;
        const argCodec = entry.areaMeta !== undefined ? codecForType(pt, entry.areaMeta, entry.codecOpts) : entry.codecOpts;
        return canonValueToWire(c, pt, argCodec, area, program, entry.areaMeta);
      });

    const validSamples: { readonly wire: readonly unknown[]; readonly canon: readonly CanonValue[] }[] = [];
    for (const rawArgs of sampleCandidates) {
      try {
        const canonArgs = rawArgs.map((w, i) =>
          wireToCanonValue(w, plan.params[i]!.type, entry.codecOpts, area, program, false, entry.areaMeta),
        );
        if (checkExternPreContract(plan, canonArgs, area, irArea, program).ok) {
          validSamples.push({ wire: toHostWireArgs(canonArgs), canon: canonArgs });
        }
      } catch {
        // Skip candidate that cannot satisfy wire/refinement decoding.
      }
    }
    // Also add inputs from known `given fn` vectors so positive vectors seed probing.
    for (const v of vectors) {
      const k = canonicalProbeKey(v.args);
      if (validSamples.some(s => canonicalProbeKey(s.wire) === k)) continue;
      try {
        const canonArgs = v.args.map((w, i) => {
          const pt = plan.params[i]!.type;
          const argCodec = entry.areaMeta !== undefined ? codecForType(pt, entry.areaMeta, entry.codecOpts) : entry.codecOpts;
          return wireToCanonValue(w, pt, argCodec, area, program, false, entry.areaMeta);
        });
        if (checkExternPreContract(plan, canonArgs, area, irArea, program).ok) {
          validSamples.push({ wire: v.args, canon: canonArgs });
        }
      } catch {
        // Leave vector validation to the explicit mismatch check below.
      }
    }

    const diagFile = fileForSpan(area, plan.span);
    const emitE506 = (message: string): void => {
      diagnostics.push(makeDiagnostic('E506', diagFile, plan.span, message, { area: area.areaName }));
    };
    const emitInvokeE506 = (err: unknown): void => {
      const msg = err instanceof Error ? err.message : String(err);
      emitE506(msg.startsWith('E506:') ? msg : `E506: Live extern fn "${plan.qualifiedName}" threw: ${msg}.`);
    };

    const isAsyncPlan = plan.isAsync === true;
    const rawInvoke = async (wireArgs: readonly unknown[]): Promise<unknown> => {
      const called = entry.fn(...wireArgs);
      if (!isAsyncPlan && isThenable(called)) {
        throw new Error(
          `E506: Synchronous extern fn "${plan.qualifiedName}" returned a Promise/thenable at runtime; declare it as "async extern fn".`,
        );
      }
      const awaited = isAsyncPlan ? await called : called;
      return entry.normalizeReturn(awaited);
    };
    const observedOutputs: unknown[] = [];

    // 1. Validate output refinements & postconditions on every valid sample.
    let contractFailed = false;
    for (const s of validSamples) {
      addTestRun();
      let rawOut: unknown;
      try {
        rawOut = await rawInvoke(s.wire.map(x => (x instanceof Uint8Array ? new Uint8Array(x) : x)));
      } catch (err) {
        emitInvokeE506(err);
        contractFailed = true;
        break;
      }
      observedOutputs.push(rawOut);
      let canonOut: CanonValue;
      try {
        const retCodec = entry.areaMeta !== undefined ? codecForType(plan.returnType, entry.areaMeta, entry.codecOpts) : entry.codecOpts;
        canonOut = wireToCanonValue(rawOut, plan.returnType, retCodec, area, program, false, entry.areaMeta);
      } catch (err) {
        emitE506(
          `E506: Live extern fn "${plan.qualifiedName}" returned malformed value: ${err instanceof Error ? err.message : String(err)}.`,
        );
        contractFailed = true;
        break;
      }
      const post = checkExternPostContract(plan, s.canon, canonOut, area, irArea, program);
      if (!post.ok) {
        emitE506(post.message);
        contractFailed = true;
        break;
      }
    }
    if (contractFailed) continue;

    // 2. Repeated-call determinism & Bytes aliasing probe (also probe first Bytes-bearing sample for generic type_param).
    if (validSamples.length > 0) {
      const hasBytesVal = (v: unknown): boolean =>
        v instanceof Uint8Array ||
        (Array.isArray(v) && v.some(hasBytesVal)) ||
        (v instanceof Map && [...v.entries()].some(([k, val]) => hasBytesVal(k) || hasBytesVal(val))) ||
        (v !== null && typeof v === 'object' && Object.values(v as Record<string, unknown>).some(hasBytesVal));
      const repTargets = [validSamples[0]!];
      const bytesSample = validSamples.slice(1).find(s => s.wire.some(hasBytesVal));
      if (bytesSample !== undefined) repTargets.push(bytesSample);
      let repFailed = false;
      for (const rt of repTargets) {
        addTestRun();
        try {
          const rep = await runRepeatedCallProbeAsync(plan.qualifiedName, rt.wire, rawInvoke);
          if (!rep.ok) {
            emitE506(rep.message!);
            repFailed = true;
            break;
          }
        } catch (err) {
          emitInvokeE506(err);
          repFailed = true;
          break;
        }
      }
      if (repFailed) continue;
    }

    // 3. Reordered-call purity probe across 2 distinct sampled inputs `[x, y]`.
    if (validSamples.length >= 2) {
      const x = validSamples[0]!;
      const y = validSamples.find(s => canonicalProbeKey(s.wire) !== canonicalProbeKey(x.wire));
      if (y !== undefined) {
        addTestRun();
        try {
          const reo = await runReorderedCallProbeAsync(plan.qualifiedName, x.wire, y.wire, rawInvoke);
          if (!reo.ok) {
            emitE506(reo.message!);
            continue;
          }
        } catch (err) {
          emitInvokeE506(err);
          continue;
        }
      }
    }

    // 4. Vacuous always-`err` detection (`G03`) + known-answer `given fn` check.
    if (validSamples.length > 0 || vectors.length > 0) {
      addTestRun();
      try {
        const vac = await evaluateVacuousAndKnownAnswersAsync({
          externName: plan.qualifiedName,
          isResultReturn: isResultSemType(plan.returnType),
          hasPositiveExpectation,
          observedOutputs,
          knownVectors: vectors,
          invoke: rawInvoke,
        });
        if (!vac.ok) emitE506(vac.message!);
      } catch (err) {
        emitInvokeE506(err);
      }
    }
  }
}
