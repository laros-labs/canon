const VALID_CHECK_OUTCOMES = new Set(['clean', 'warnings_only', 'errors_present']);

export interface StandardValidateResult<T> {
  readonly value?: T;
  readonly issues?: readonly { readonly message: string }[];
}

/**
 * Dual Standard Schema + `.safeParse()` runtime validator for `canon_core::CheckOutcome`.
 * Deliberately exposes no internal Zod `_def` properties (`W503` / Phase 7 `7D`).
 */
export const CheckOutcomeSchema = {
  safeParse(input: unknown): { readonly success: true; readonly data: string } | { readonly success: false; readonly error: string } {
    if (typeof input === 'string' && VALID_CHECK_OUTCOMES.has(input)) {
      return { success: true, data: input };
    }
    return { success: false, error: `Invalid CheckOutcome "${String(input)}"` };
  },
  '~standard': {
    version: 1 as const,
    vendor: 'canon-dogfood',
    validate(input: unknown): StandardValidateResult<string> {
      if (typeof input === 'string' && VALID_CHECK_OUTCOMES.has(input)) {
        return { value: input };
      }
      return { issues: [{ message: `Invalid CheckOutcome "${String(input)}"` }] };
    },
  },
};
