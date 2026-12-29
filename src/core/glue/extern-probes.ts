/**
 * Pure Host Glue extern determinism, purity, vacuous-always-err, and cross-target
 * conformance probes shared by TypeScript and Python live runners (`G03`, `V25–29`).
 *
 * Pure module: zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { SemType } from '../types.ts';
import { canonicalStubValueKey, evaluateExternReplay, type ExternProvenance } from './extern-plan.ts';
import { unwrapRefinedAlias } from './extern-types.ts';

export type ExternProbeFailureKind = 'repeated_call' | 'bytes_aliasing' | 'reordered_call' | 'always_err' | 'known_answer_mismatch';

export interface ExternProbeResult {
  readonly ok: boolean;
  readonly probe?: ExternProbeFailureKind;
  readonly message?: string;
}

export interface ExternKnownVector {
  readonly args: readonly unknown[];
  readonly expected: unknown;
  readonly expectsOk: boolean;
}

export interface CrossTargetDivergence {
  readonly index: number;
  readonly input: readonly unknown[];
  readonly tsOutput: unknown;
  readonly pyOutput: unknown;
}

export interface CrossTargetConformanceResult {
  readonly ok: boolean;
  readonly simulated: boolean;
  readonly verdict: 'conformance_ok' | 'profile_mismatch' | 'output_divergence' | 'incomplete_observation';
  readonly reason?: string;
  readonly firstDivergence?: CrossTargetDivergence;
  readonly tsProfile: ExternProvenance;
  readonly pyProfile: ExternProvenance;
}

/** Recursively clones `Uint8Array` buffers and container structures so probes cannot share mutable references. */
export function cloneBytesDeep<T>(value: T): T {
  if (value instanceof Uint8Array) return new Uint8Array(value) as unknown as T;
  if (Array.isArray(value)) return value.map(cloneBytesDeep) as unknown as T;
  if (value instanceof Set) return new Set([...value].map(cloneBytesDeep)) as unknown as T;
  if (value instanceof Map) {
    return new Map([...value.entries()].map(([k, v]) => [cloneBytesDeep(k), cloneBytesDeep(v)])) as unknown as T;
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = cloneBytesDeep(v);
    return out as T;
  }
  return value;
}

/** Mutates every `Uint8Array` found inside `value` in place (XOR 0xff on byte 0) to expose host buffer aliasing. */
export function mutateBytesInPlace(value: unknown): boolean {
  let mutated = false;
  if (value instanceof Uint8Array) {
    if (value.byteLength > 0) {
      value[0] = value[0]! ^ 0xff;
      mutated = true;
    }
    return mutated;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (mutateBytesInPlace(item)) mutated = true;
    }
    return mutated;
  }
  if (value instanceof Set) {
    for (const item of value) {
      if (mutateBytesInPlace(item)) mutated = true;
    }
    return mutated;
  }
  if (value instanceof Map) {
    for (const [k, v] of value.entries()) {
      if (mutateBytesInPlace(k)) mutated = true;
      if (mutateBytesInPlace(v)) mutated = true;
    }
    return mutated;
  }
  if (value !== null && typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) {
      if (mutateBytesInPlace(v)) mutated = true;
    }
  }
  return mutated;
}

/** Structural canonical key reused from `extern-plan.ts` for probe output comparison. */
export function canonicalProbeKey(value: unknown): string {
  return canonicalStubValueKey(value);
}

function checkRepeatedCallKeys(externName: string, key1: string, key2: string, mutatedInput: boolean): ExternProbeResult | null {
  if (key1 === key2) return null;
  return {
    ok: false,
    probe: mutatedInput ? 'bytes_aliasing' : 'repeated_call',
    message: `E506: Non-deterministic or aliasing extern fn "${externName}" diverged across repeated identical calls (${key1} != ${key2}).`,
  };
}

function checkAliasedOutKey(externName: string, key2: string, key3: string): ExternProbeResult {
  if (key3 === key2) return { ok: true };
  return {
    ok: false,
    probe: 'bytes_aliasing',
    message: `E506: Extern fn "${externName}" leaked a mutable Bytes buffer across calls (${key2} != ${key3}).`,
  };
}

function checkReorderedCallKeys(
  externName: string,
  ax1: string,
  ay1: string,
  ax2: string,
  by1: string,
  bx1: string,
  by2: string,
): ExternProbeResult {
  if (ax1 !== ax2 || ax1 !== bx1 || ay1 !== by1 || ay1 !== by2) {
    return {
      ok: false,
      probe: 'reordered_call',
      message: `E506: Extern fn "${externName}" output depended on call order across distinct inputs (x: ${ax1}/${ax2}/${bx1}, y: ${ay1}/${by1}/${by2}).`,
    };
  }
  return { ok: true };
}

function checkKnownAnswerKey(externName: string, expected: unknown, actual: unknown): ExternProbeResult | null {
  if (canonicalProbeKey(actual) === canonicalProbeKey(expected)) return null;
  return {
    ok: false,
    probe: 'known_answer_mismatch',
    message: `E506: Extern fn "${externName}" disagreed with known answer vector (expected ${canonicalProbeKey(expected)}, got ${canonicalProbeKey(actual)}).`,
  };
}

function checkVacuousAlwaysErr(
  externName: string,
  isResultReturn: boolean,
  hasPositiveExpectation: boolean,
  observedOutputs: readonly unknown[],
): ExternProbeResult {
  if (isResultReturn && hasPositiveExpectation && observedOutputs.length > 0) {
    const sawOk = observedOutputs.some(isOkResultValue);
    const allErr = observedOutputs.every(isErrResultValue);
    if (!sawOk && allErr) {
      return {
        ok: false,
        probe: 'always_err',
        message: `E506: Vacuous always-err extern fn "${externName}" returned only err(...) across ${observedOutputs.length} sampled valid call(s) despite positive ok(...) expectation.`,
      };
    }
  }
  return { ok: true };
}

/**
 * Repeated-call determinism & `Bytes` aliasing probe:
 * calls `fn(x)` twice with cloned identical inputs, mutating caller `Bytes` buffers after call 1
 * and mutating returned `Bytes` buffers before a 3rd check to catch input/output aliasing.
 */
export function runRepeatedCallProbe(
  externName: string,
  args: readonly unknown[],
  invoke: (callArgs: readonly unknown[]) => unknown,
): ExternProbeResult {
  const input1 = cloneBytesDeep(args);
  const out1 = invoke(input1);
  const key1 = canonicalProbeKey(out1);
  const mutatedInput = mutateBytesInPlace(input1);
  const key2 = canonicalProbeKey(invoke(cloneBytesDeep(args)));
  const mismatch = checkRepeatedCallKeys(externName, key1, key2, mutatedInput);
  if (mismatch !== null) return mismatch;
  return mutateBytesInPlace(out1) ? checkAliasedOutKey(externName, key2, canonicalProbeKey(invoke(cloneBytesDeep(args)))) : { ok: true };
}

/**
 * Reordered-call purity probe:
 * across distinct sampled inputs `[x, y]`, executes `[f(x), f(y), f(x)]` and `[f(y), f(x), f(y)]`
 * and asserts per-input equality (`E506` if call order alters outputs).
 */
export function runReorderedCallProbe(
  externName: string,
  x: readonly unknown[],
  y: readonly unknown[],
  invoke: (callArgs: readonly unknown[]) => unknown,
): ExternProbeResult {
  if (canonicalProbeKey(x) === canonicalProbeKey(y)) return { ok: true };
  return checkReorderedCallKeys(
    externName,
    canonicalProbeKey(invoke(cloneBytesDeep(x))),
    canonicalProbeKey(invoke(cloneBytesDeep(y))),
    canonicalProbeKey(invoke(cloneBytesDeep(x))),
    canonicalProbeKey(invoke(cloneBytesDeep(y))),
    canonicalProbeKey(invoke(cloneBytesDeep(x))),
    canonicalProbeKey(invoke(cloneBytesDeep(y))),
  );
}

function isErrResultValue(val: unknown): boolean {
  return val !== null && typeof val === 'object' && !Array.isArray(val) && (val as { ok?: unknown }).ok === false;
}

function isOkResultValue(val: unknown): boolean {
  return val !== null && typeof val === 'object' && !Array.isArray(val) && (val as { ok?: unknown }).ok === true;
}

/**
 * Vacuous always-`err` detection (`G03`) and known-answer check for live `extern fn` bindings.
 */
export function evaluateVacuousAndKnownAnswers(params: {
  readonly externName: string;
  readonly isResultReturn: boolean;
  readonly hasPositiveExpectation: boolean;
  readonly observedOutputs: readonly unknown[];
  readonly knownVectors: readonly ExternKnownVector[];
  readonly invoke: (callArgs: readonly unknown[]) => unknown;
}): ExternProbeResult {
  let mismatch: ExternProbeResult | null = null;
  params.knownVectors.some(vec => {
    mismatch = checkKnownAnswerKey(params.externName, vec.expected, params.invoke(cloneBytesDeep(vec.args)));
    return mismatch !== null;
  });
  return mismatch ?? checkVacuousAlwaysErr(params.externName, params.isResultReturn, params.hasPositiveExpectation, params.observedOutputs);
}

/**
 * Async variant of `runRepeatedCallProbe`: awaits every invocation so async host externs
 * are checked for determinism and `Bytes` input/output aliasing.
 */
export async function runRepeatedCallProbeAsync(
  externName: string,
  args: readonly unknown[],
  invoke: (callArgs: readonly unknown[]) => unknown | Promise<unknown>,
): Promise<ExternProbeResult> {
  const input1 = cloneBytesDeep(args);
  const out1 = await invoke(input1);
  const key1 = canonicalProbeKey(out1);
  const mutatedInput = mutateBytesInPlace(input1);
  const key2 = canonicalProbeKey(await invoke(cloneBytesDeep(args)));
  const mismatch = checkRepeatedCallKeys(externName, key1, key2, mutatedInput);
  if (mismatch !== null) return mismatch;
  return mutateBytesInPlace(out1)
    ? checkAliasedOutKey(externName, key2, canonicalProbeKey(await invoke(cloneBytesDeep(args))))
    : { ok: true };
}

/**
 * Async variant of `runReorderedCallProbe`: awaits every invocation across `[f(x), f(y), f(x)]`
 * and `[f(y), f(x), f(y)]`.
 */
export async function runReorderedCallProbeAsync(
  externName: string,
  x: readonly unknown[],
  y: readonly unknown[],
  invoke: (callArgs: readonly unknown[]) => unknown | Promise<unknown>,
): Promise<ExternProbeResult> {
  if (canonicalProbeKey(x) === canonicalProbeKey(y)) return { ok: true };
  return checkReorderedCallKeys(
    externName,
    canonicalProbeKey(await invoke(cloneBytesDeep(x))),
    canonicalProbeKey(await invoke(cloneBytesDeep(y))),
    canonicalProbeKey(await invoke(cloneBytesDeep(x))),
    canonicalProbeKey(await invoke(cloneBytesDeep(y))),
    canonicalProbeKey(await invoke(cloneBytesDeep(x))),
    canonicalProbeKey(await invoke(cloneBytesDeep(y))),
  );
}

/**
 * Async variant of `evaluateVacuousAndKnownAnswers`: awaits every known-answer vector invocation.
 */
export async function evaluateVacuousAndKnownAnswersAsync(params: {
  readonly externName: string;
  readonly isResultReturn: boolean;
  readonly hasPositiveExpectation: boolean;
  readonly observedOutputs: readonly unknown[];
  readonly knownVectors: readonly ExternKnownVector[];
  readonly invoke: (callArgs: readonly unknown[]) => unknown | Promise<unknown>;
}): Promise<ExternProbeResult> {
  const { externName, isResultReturn, hasPositiveExpectation, observedOutputs, knownVectors, invoke } = params;
  for (const vec of knownVectors) {
    const mismatch = checkKnownAnswerKey(externName, vec.expected, await invoke(cloneBytesDeep(vec.args)));
    if (mismatch !== null) return mismatch;
  }
  return checkVacuousAlwaysErr(externName, isResultReturn, hasPositiveExpectation, observedOutputs);
}

/**
 * Cross-target conformance comparator: verifies semantic profile compatibility and compares
 * live TS vs Python outputs on identical inputs, reporting the first divergent observation + profiles.
 */
export function evaluateCrossTargetConformance(params: {
  readonly tsProfile: ExternProvenance;
  readonly pyProfile: ExternProvenance;
  readonly inputs: readonly (readonly unknown[])[];
  readonly tsOutputs: readonly unknown[];
  readonly pyOutputs: readonly unknown[];
}): CrossTargetConformanceResult {
  const { tsProfile, pyProfile, inputs, tsOutputs, pyOutputs } = params;
  const anySimulated = tsProfile.simulated === true || pyProfile.simulated === true;
  if (anySimulated) {
    return {
      ok: false,
      simulated: true,
      verdict: 'profile_mismatch',
      reason: 'Simulated provenance cannot satisfy live cross-target conformance.',
      tsProfile,
      pyProfile,
    };
  }
  const replay = evaluateExternReplay({ mode: 'replay_cross_target', recorded: tsProfile, current: pyProfile, hasValidatedFixture: false });
  if (replay.verdict !== 'replay_run_live') {
    return {
      ok: false,
      simulated: replay.simulated,
      verdict: 'profile_mismatch',
      ...(replay.reason !== undefined ? { reason: replay.reason } : {}),
      tsProfile,
      pyProfile,
    };
  }
  if (tsOutputs.length !== inputs.length || pyOutputs.length !== inputs.length) {
    return {
      ok: false,
      simulated: false,
      verdict: 'incomplete_observation',
      reason: `Incomplete cross-target observations: expected ${inputs.length} output(s) per target, got TS=${tsOutputs.length} and Python=${pyOutputs.length}.`,
      tsProfile,
      pyProfile,
    };
  }
  for (let i = 0; i < inputs.length; i++) {
    const tk = canonicalProbeKey(tsOutputs[i]);
    const pk = canonicalProbeKey(pyOutputs[i]);
    if (tk !== pk) {
      return {
        ok: false,
        simulated: false,
        verdict: 'output_divergence',
        reason: `Cross-target divergence at input #${i}: TS=${tk} vs Python=${pk}.`,
        firstDivergence: { index: i, input: inputs[i]!, tsOutput: tsOutputs[i], pyOutput: pyOutputs[i] },
        tsProfile,
        pyProfile,
      };
    }
  }
  return { ok: true, simulated: false, verdict: 'conformance_ok', tsProfile, pyProfile };
}

function formatDecimalSample(mantissa: bigint, scale: number): string {
  const neg = mantissa < 0n;
  const digits = (neg ? -mantissa : mantissa).toString();
  if (scale <= 0) return `${neg ? '-' : ''}${digits}`;
  const padded = digits.padStart(scale + 1, '0');
  const intPart = padded.slice(0, padded.length - scale);
  const fracPart = padded.slice(padded.length - scale);
  return `${neg ? '-' : ''}${intPart}.${fracPart}`;
}

export function sampleSingleSemType(t: SemType, variantIdx: number): unknown {
  const u = unwrapRefinedAlias(t);
  switch (u.kind) {
    case 'bool':
      return variantIdx % 2 === 0;
    case 'int':
      return [0n, 1n, 2n, 10n][variantIdx % 4]!;
    case 'decimal': {
      const unit = 10n ** BigInt(u.scale);
      const vals = [0n, unit, unit * 2n, unit * 10n];
      return formatDecimalSample(vals[variantIdx % vals.length]!, u.scale);
    }
    case 'string':
      return ['a', 'b', 'alpha', 'beta'][variantIdx % 4]!;
    case 'bytes': {
      const minLen = u.lenBounds !== undefined ? Math.max(0, Math.ceil(u.lenBounds.min)) : 4;
      const maxLen = u.lenBounds !== undefined ? Math.floor(u.lenBounds.max) : Math.max(minLen, 4);
      const len = Math.min(maxLen, minLen + (variantIdx % Math.max(1, maxLen - minLen + 1)));
      const buf = new Uint8Array(len);
      for (let i = 0; i < len; i++) buf[i] = (variantIdx * 4 + i + 1) & 0xff;
      return buf;
    }
    case 'refined': {
      if (u.base === 'int') {
        const min = u.min !== undefined ? BigInt(Math.ceil(u.min)) : 0n;
        const max = u.max !== undefined ? BigInt(Math.floor(u.max)) : min + 10n;
        const cand = min + BigInt(variantIdx);
        return cand <= max ? cand : min;
      }
      if (u.base === 'string') {
        if (u.sample !== undefined && u.sample.length > 0) return u.sample[variantIdx % u.sample.length]!;
        const minLen = Math.max(0, Math.ceil(u.min ?? 1));
        const maxLen = u.max !== undefined ? Math.floor(u.max) : Math.max(minLen + 2, 4);
        const targetLen = Math.min(maxLen, Math.max(minLen, minLen + (variantIdx % 2)));
        const ch = variantIdx % 2 === 0 ? 'a' : 'b';
        return ch.repeat(Math.max(0, targetLen));
      }
      return 0n;
    }
    case 'enum':
    case 'subset': {
      const mems = u.kind === 'enum' ? [...u.members] : [...u.members];
      return mems.length > 0 ? mems[variantIdx % mems.length]! : '';
    }
    case 'option':
      return variantIdx % 2 === 0 ? sampleSingleSemType(u.elem, variantIdx) : null;
    case 'list':
      return [sampleSingleSemType(u.elem, variantIdx)];
    case 'set':
      return [sampleSingleSemType(u.elem, variantIdx), sampleSingleSemType(u.elem, variantIdx + 1)];
    case 'tuple':
      return u.elems.map(el => sampleSingleSemType(el, variantIdx));
    case 'record': {
      const obj: Record<string, unknown> = {};
      for (const [k, ft] of u.fields.entries()) obj[k] = sampleSingleSemType(ft, variantIdx);
      return obj;
    }
    case 'union': {
      const entries = [...u.variants.entries()];
      if (entries.length === 0) return null;
      const [vName, args] = entries[variantIdx % entries.length]!;
      const named = u.namedVariants?.get(vName);
      if (named !== undefined && named.length > 0) {
        const obj: Record<string, unknown> = { tag: vName };
        for (const f of named) obj[f.name] = sampleSingleSemType(f.type, variantIdx);
        return obj;
      }
      if (args.length === 0) return { tag: vName };
      if (args.length === 1) return { tag: vName, value: sampleSingleSemType(args[0]!, variantIdx) };
      return { tag: vName, values: args.map(a => sampleSingleSemType(a, variantIdx)) };
    }
    case 'map':
      return new Map([[sampleSingleSemType(u.key, variantIdx), sampleSingleSemType(u.value, variantIdx)]]);
    case 'unit':
      return undefined;
    case 'type_param': {
      const samples: readonly unknown[] = ['a', 1n, new Uint8Array([1, 2, 3, 4]), 'b', 2n, new Uint8Array([5, 6, 7, 8])];
      return samples[variantIdx % samples.length]!;
    }
    default:
      return null;
  }
}

/** Builds deterministic argument tuples for live `extern fn` determinism/purity probes. */
export function buildExternSampleInputs(paramTypes: readonly SemType[], count = 4): readonly (readonly unknown[])[] {
  if (paramTypes.length === 0) return [[]];
  const out: (readonly unknown[])[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < count; i++) {
    const tuple = paramTypes.map(pt => sampleSingleSemType(pt, i));
    const key = canonicalProbeKey(tuple);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(tuple);
    }
  }
  return out;
}
