import { compareObservations, makeObservation, validateDecimalDomain } from './observation-runner.ts';
import { tagDecimal, tagOptionNone, tagOptionSome, tagSet, type MutationCheckResult } from './observation-types.ts';

export type { MutationCheckResult };

function checkReversedEnumOrder(): MutationCheckResult {
  const expected = makeObservation({
    fixture: 'mutation:reversed_enum_order',
    target: 'core',
    phase: 'mutation',
    outcome: { kind: 'ok', value: tagSet(['z_first', 'a_second']) },
  });
  const mutated = makeObservation({
    fixture: 'mutation:reversed_enum_order',
    target: 'core',
    phase: 'mutation',
    outcome: { kind: 'ok', value: tagSet(['a_second', 'z_first']) },
  });
  const res = compareObservations(expected, mutated);
  return { id: 'reversed_enum_order', caught: !res.equal, diffs: res.diffs };
}

function checkOmittedStagedWrite(): MutationCheckResult {
  const expected = makeObservation({
    fixture: 'mutation:omitted_staged_write',
    target: 'core',
    phase: 'mutation',
    outcome: { kind: 'ok', value: true },
    stateDelta: [
      { field: 'balance', next: 10 },
      { field: 'count', next: 2 },
    ],
    created: [{ kind: 'LedgerEntry', id: 1 }],
  });
  const mutated = makeObservation({
    fixture: 'mutation:omitted_staged_write',
    target: 'core',
    phase: 'mutation',
    outcome: { kind: 'ok', value: true },
    stateDelta: [{ field: 'balance', next: 10 }],
    created: [],
  });
  const res = compareObservations(expected, mutated);
  return { id: 'omitted_staged_write', caught: !res.equal, diffs: res.diffs };
}

function checkSuppressedGuardHit(): MutationCheckResult {
  const expected = makeObservation({
    fixture: 'mutation:suppressed_guard_hit',
    target: 'core',
    phase: 'mutation',
    outcome: { kind: 'ok', value: true },
    guardHits: [1],
  });
  const mutated = makeObservation({
    fixture: 'mutation:suppressed_guard_hit',
    target: 'core',
    phase: 'mutation',
    outcome: { kind: 'ok', value: true },
    guardHits: [0],
  });
  const res = compareObservations(expected, mutated);
  return { id: 'suppressed_guard_hit', caught: !res.equal, diffs: res.diffs };
}

function checkConflatedNoneAndSomeNone(): MutationCheckResult {
  const expected = makeObservation({
    fixture: 'mutation:conflated_none_and_some_none',
    target: 'core',
    phase: 'mutation',
    outcome: { kind: 'ok', value: tagOptionSome(tagOptionNone()) },
  });
  const mutated = makeObservation({
    fixture: 'mutation:conflated_none_and_some_none',
    target: 'core',
    phase: 'mutation',
    outcome: { kind: 'ok', value: tagOptionNone() },
  });
  const res = compareObservations(expected, mutated);
  return { id: 'conflated_none_and_some_none', caught: !res.equal, diffs: res.diffs };
}

function checkSkippedDecimalBoundsCheck(): MutationCheckResult {
  const valid = tagDecimal('99', 2, 0);
  const outOfDomain = tagDecimal('108', 2, 0);
  const expected = makeObservation({
    fixture: 'mutation:skipped_decimal_bounds_check',
    target: 'core',
    phase: 'mutation',
    outcome: { kind: 'ok', value: valid },
  });
  const mutated = makeObservation({
    fixture: 'mutation:skipped_decimal_bounds_check',
    target: 'core',
    phase: 'mutation',
    outcome: { kind: 'ok', value: outOfDomain },
  });
  const cmp = compareObservations(expected, mutated);
  const validErrs = validateDecimalDomain(valid);
  const invalidErrs = validateDecimalDomain(outOfDomain);
  const diffs = [...cmp.diffs, ...validErrs.map(e => `valid_unexpected: ${e}`), ...invalidErrs.map(e => `domain: ${e}`)];
  const caught = !cmp.equal && validErrs.length === 0 && invalidErrs.length > 0;
  return { id: 'skipped_decimal_bounds_check', caught, diffs };
}

export function runAllMutationChecks(): readonly MutationCheckResult[] {
  return [
    checkReversedEnumOrder(),
    checkOmittedStagedWrite(),
    checkSuppressedGuardHit(),
    checkConflatedNoneAndSomeNone(),
    checkSkippedDecimalBoundsCheck(),
  ];
}
