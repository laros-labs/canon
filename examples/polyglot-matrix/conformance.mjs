import { isDeepStrictEqual } from 'node:util';
import { PURE, TRACE, VIEWS } from './reference.mjs';

// Independent input corpus. Use the same ordered calls on every backend.
const tiers = ['guest', 'staff', 'admin'];
export const AUTH_CASES = tiers.flatMap(viewer => tiers.flatMap(required =>
  [null, '-0.0001', '0.0000', '0.0001'].map(amount => ({
    viewer, required, event: amount === null ? { kind: 'ping' } : { kind: 'charged', amount, memo: 'edge' },
  }))));

// Explicit permission sets, independent of the generated rank/grid implementation.
const allowed = { guest: ['guest'], staff: ['guest', 'staff'], admin: tiers };
export function authorizationMatches({ viewer, required, event }, observed) {
  const valid = event.kind === 'ping' || (event.kind === 'charged' && !event.amount.startsWith('-'));
  return observed === (allowed[viewer].includes(required) && valid);
}

export function rollbackPreserved(before, after) {
  return typeof before === 'string' && before === after;
}

function compare(errors, path, actual, expected) {
  if (isDeepStrictEqual(actual, expected)) return;
  if (actual && expected && typeof actual === 'object' && typeof expected === 'object'
      && Array.isArray(actual) === Array.isArray(expected)) {
    const keys = new Set([...Object.keys(expected), ...Object.keys(actual)]);
    for (const key of keys) compare(errors, path + '.' + key, actual[key], expected[key]);
    return;
  }
  errors.push(`${path}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

// Both the CLI and the integration suite use this verdict. No emitter is the oracle.
export function matrixFailures(result, targets = ['ts', 'python', 'rust']) {
  const errors = [];
  if (!targets.length || new Set(targets).size !== targets.length) return ['Expected distinct matrix targets'];
  for (const id of targets) {
    const compiled = result.compiles[id];
    if (!compiled?.ok) {
      errors.push(`${id}.compile: ${compiled?.detail ?? 'missing'}`);
      continue;
    }
    const { authorization, ...pure } = result.pureVectors[id] ?? {};
    compare(errors, id + '.pure', pure, PURE);
    compare(errors, id + '.views', result.views[id], VIEWS);
    compare(errors, id + '.authorization.length', authorization?.length, AUTH_CASES.length);
    AUTH_CASES.forEach((input, i) => {
      if (!authorizationMatches(input, authorization?.[i])) {
        errors.push(`${id}.authorization[${i}] ${JSON.stringify(input)}: got ${String(authorization?.[i])}`);
      }
    });
    const { store_rollback, ...trace } = result.traces[id] ?? {};
    compare(errors, id + '.trace', trace, TRACE);
    if (id === 'rust') {
      compare(errors, 'rust.store_rollback.before', store_rollback?.before, '100.0000');
      if (!rollbackPreserved(store_rollback?.before, store_rollback?.after)) {
        errors.push(`rust.store_rollback: balance changed on refusal: ${JSON.stringify(store_rollback)}`);
      }
    }
    compare(errors, id + '.schemaChecks', result.schemaChecks[id], []);
    compare(errors, id + '.schemaRejects', result.schemaRejects[id], true);
    for (const client of targets) {
      const pairs = result.pairs.filter(p => p.backend === id && p.client === client);
      if (pairs.length !== 1 || !pairs[0].ok) {
        errors.push(`${id} -> ${client}: ${pairs.length === 1 ? pairs[0].detail : 'expected exactly one result'}`);
      }
    }
  }
  compare(errors, 'pair count', result.pairs.length, targets.length ** 2);
  return errors;
}
