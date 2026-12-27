/**
 * Pure 2-safety relational checker for policy-gated `view` projections.
 *
 * Given a projector and two source inputs that agree on every kept field and
 * every redact guard outcome, asserts the projected outputs are identical.
 * Zero Node/Bun/TypeScript imports.
 */

export interface View2SafetyViolation {
  readonly viewName: string;
  readonly field: string;
  readonly leftValue: unknown;
  readonly rightValue: unknown;
}

function deepValueEq(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a instanceof Uint8Array && b instanceof Uint8Array) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => deepValueEq(v, b[i]));
  }
  const ak = Object.keys(a as Record<string, unknown>);
  const bk = Object.keys(b as Record<string, unknown>);
  if (ak.length !== bk.length) return false;
  return ak.every(k => deepValueEq((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

export interface View2SafetyOptions {
  /** Redacted fields whose `when` guard evaluated to `true` (exempt from hiding). */
  readonly guardedRedactedFields?: readonly string[];
  /** Values of explicit `declassify(...)` expressions evaluated on the left world. */
  readonly leftDeclassify?: readonly unknown[];
  /** Values of explicit `declassify(...)` expressions evaluated on the right world. */
  readonly rightDeclassify?: readonly unknown[];
}

/**
 * Checks 2-safety non-interference for a single pair of view projection outputs.
 * Callers ensure `leftOut` and `rightOut` were produced from inputs agreeing on
 * all `keep` fields and matching `redact` guard outcomes. When `leftDeclassify` /
 * `rightDeclassify` are provided, also asserts `declassify_i(w1) == declassify_i(w2)`.
 */
export function checkView2SafetyPair(
  viewName: string,
  leftOut: Readonly<Record<string, unknown>>,
  rightOut: Readonly<Record<string, unknown>>,
  optsOrGuarded: readonly string[] | View2SafetyOptions = [],
): View2SafetyViolation | null {
  const opts: View2SafetyOptions = Array.isArray(optsOrGuarded)
    ? { guardedRedactedFields: optsOrGuarded }
    : (optsOrGuarded as View2SafetyOptions);
  if (opts.leftDeclassify !== undefined || opts.rightDeclassify !== undefined) {
    const ld = opts.leftDeclassify ?? [];
    const rd = opts.rightDeclassify ?? [];
    const len = Math.max(ld.length, rd.length);
    for (let i = 0; i < len; i++) {
      if (!deepValueEq(ld[i], rd[i])) {
        return { viewName, field: `declassify[${i}]`, leftValue: ld[i], rightValue: rd[i] };
      }
    }
  }
  const skip = new Set(opts.guardedRedactedFields ?? []);
  const keys = new Set([...Object.keys(leftOut), ...Object.keys(rightOut)]);
  for (const k of keys) {
    if (skip.has(k)) continue;
    if (!deepValueEq(leftOut[k], rightOut[k])) {
      return { viewName, field: k, leftValue: leftOut[k], rightValue: rightOut[k] };
    }
  }
  return null;
}
