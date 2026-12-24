import { describe, expect, test } from 'bun:test';
import { FINDINGS_REGISTRY } from './findings-registry.ts';
import { runAllMutationChecks } from './mutation-checks.ts';

describe('Canon semantic consolidation T0 corpus', () => {
  test('all 5 differential observation mutation checks are caught', () => {
    const results = runAllMutationChecks();
    expect(results).toHaveLength(5);
    for (const r of results) {
      expect(r.caught).toBe(true);
      expect(r.diffs.length).toBeGreaterThan(0);
    }
  });

  test('registry contains all 19 findings plus B01 without duplicate IDs', () => {
    const ids = FINDINGS_REGISTRY.map(s => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toHaveLength(20);
  });

  for (const spec of FINDINGS_REGISTRY) {
    test(`${spec.id} (${spec.severity}, ${spec.owner}, ${spec.status}): ${spec.title}`, async () => {
      const res = await spec.run();
      expect(res.id).toBe(spec.id);
      expect(res.error).toBeUndefined();
      expect(res.controlPassed).toBe(true);
      if (spec.status === 'open_baseline') {
        expect(res.baselineBugObserved).toBe(true);
        expect(res.acceptancePassed).toBe(false);
      } else {
        expect(res.acceptancePassed).toBe(true);
      }
    }, 60_000);
  }
});
