/**
 * Shared recursive `IrStepBind` matching & leaf extraction helpers used by
 * example execution, external-value collection, and task repro tracing.
 *
 * Pure module: zero `node:*`, `bun:*`, or `typescript` imports.
 */

import { formatCanonValue, type CanonValue } from '../eval/values.ts';
import type { IrStepBind } from '../ir/types-examples.ts';
import type { SemType } from '../types.ts';

/** Recursively collects leaf bound variable names and their resolved types from an `IrStepBind`. */
export function collectIrStepBindLeaves(
  pat: IrStepBind,
  out: { readonly name: string; readonly type: SemType }[] = [],
): readonly { readonly name: string; readonly type: SemType }[] {
  if (pat.kind === 'plain') out.push({ name: pat.name, type: pat.type });
  else if (pat.kind !== 'none') collectIrStepBindLeaves(pat.inner, out);
  return out;
}

/** Recursively matches a runtime `CanonValue` against an `IrStepBind` and binds every leaf identifier into `env`. */
export function matchAndBindIrStepPat(
  pat: IrStepBind,
  val: CanonValue,
  env: Map<string, CanonValue>,
  label: string,
): { readonly ok: true } | { readonly ok: false; readonly code: 'E401' | 'E402'; readonly message: string } {
  if (pat.kind === 'plain') {
    env.set(pat.name, val);
    return { ok: true };
  }
  if (pat.kind === 'ok' || pat.kind === 'err') {
    const wantOk = pat.kind === 'ok';
    if (val.kind !== 'result') {
      return { ok: false, code: 'E401', message: `Expected Result for ${pat.kind}(...) in ${label}, got ${formatCanonValue(val)}.` };
    }
    if (val.ok !== wantOk) {
      return wantOk
        ? { ok: false, code: 'E402', message: `Expected ${label} to succeed (ok), but it refused with ${formatCanonValue(val.value)}.` }
        : { ok: false, code: 'E401', message: `Expected ${label} to refuse (err), but it succeeded with ${formatCanonValue(val.value)}.` };
    }
    return matchAndBindIrStepPat(pat.inner, val.value, env, label);
  }
  const wantSome = pat.kind === 'some';
  const patText = wantSome ? 'some(...)' : 'none';
  if (val.kind !== 'option') {
    return { ok: false, code: 'E401', message: `Expected Option for ${patText} in ${label}, got ${formatCanonValue(val)}.` };
  }
  const isSome = val.value !== null;
  if (isSome !== wantSome) {
    return {
      ok: false,
      code: 'E401',
      message: wantSome
        ? `Expected some(...) in ${label}, got none.`
        : `Expected none in ${label}, got some(${formatCanonValue(val.value!)}).`,
    };
  }
  return pat.kind === 'some' ? matchAndBindIrStepPat(pat.inner, val.value!, env, label) : { ok: true };
}
