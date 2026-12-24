import { describe, expect, test } from 'bun:test';
import { planValidationOutcome, targetFeatureAllowed } from '../../src/core/canon_core.rules.canon.ts';
import { checkProgram } from '../../src/core/checker.ts';
import { buildTargetCapabilities, deriveSupportMatrix, OPERATION_INVENTORY } from '../../src/core/ir/operation-inventory.ts';
import { lowerExecution } from '../../src/core/ir/plan-execution.ts';
import { planTransaction } from '../../src/core/ir/plan-transaction.ts';
import type { OperationId, TargetFamily, TargetFeature, ValidationGateOutcome } from '../../src/core/ir/plan-types.ts';
import { validatePlan } from '../../src/core/ir/plan-validate.ts';
import { resolveWirePlan } from '../../src/core/ir/plan-wire.ts';
import { parse } from '../../src/core/parser.ts';
import { decodeWitnessEnvelope } from '../../src/core/runtime/witness-decode.ts';
import {
  liveCoreClosedDefaultPilot,
  liveCoreEnumOrderPilot,
  liveOpInventoryComplete,
  livePlanValidationGate,
  livePyPilotCase,
  livePyPilotNoLocalEval,
  liveTsPilotCase,
  liveTsPilotNoLocalEval,
  type PilotDefaultScenario,
  type PilotOrderScenario,
  type PyPilotCase,
  type TsPilotCase,
} from '../dogfood-adapters/consolidation-t1-binds.ts';

const FAMILIES: readonly TargetFamily[] = ['fam_ts', 'fam_python'];
const FEATURES: readonly TargetFeature[] = ['feat_app', 'feat_zod', 'feat_pydantic', 'feat_store', 'feat_oracle', 'feat_adapter'];

const ORDER_SCENARIOS: readonly PilotOrderScenario[] = [
  'ord_reverse_alpha',
  'ord_duplicate_input',
  'ord_subset_alias',
  'ord_imported_enum',
];

const DEFAULT_SCENARIOS: readonly PilotDefaultScenario[] = [
  'def_int_expr',
  'def_bool_short_circuit',
  'def_enum_member',
  'def_decimal_literal',
  'def_non_closed_ref',
];

const TS_CASES: readonly TsPilotCase[] = ['ts_pilot_enum_order', 'ts_pilot_closed_defaults', 'ts_pilot_seeded_order_mutation'];
const PY_CASES: readonly PyPilotCase[] = ['py_pilot_enum_order', 'py_pilot_closed_defaults', 'py_pilot_seeded_order_mutation'];

function compileSingle(source: string, filePath: string) {
  const res = parse(source, filePath, { checkFileName: false });
  expect(res.diagnostics.filter(d => d.severity === 'error')).toHaveLength(0);
  const checked = checkProgram([{ file: filePath, ast: res.ast! }], { skipRuntimeChecks: true });
  expect(checked.diagnostics.filter(d => d.severity === 'error')).toHaveLength(0);
  return checked.program;
}

describe('Canon 0.9 Consolidation T1 — Core plans & capability matrix', () => {
  test('OPERATION_INVENTORY covers all 12 ops and deriveSupportMatrix renders all rows', () => {
    const opIds = Object.keys(OPERATION_INVENTORY) as OperationId[];
    expect(opIds).toHaveLength(12);
    const matrix = deriveSupportMatrix();
    expect(matrix).toContain('| Operation | Layer |');
    for (const opId of opIds) {
      expect(matrix).toContain(`\`${opId}\``);
      const entry = OPERATION_INVENTORY[opId];
      expect(entry.semanticsOwner.length).toBeGreaterThan(0);
      expect(entry.specSymbols.length).toBeGreaterThan(0);
      expect(entry.gates.length).toBeGreaterThan(0);
      expect(entry.remediation.length).toBeGreaterThan(0);
    }
  });

  test('buildTargetCapabilities accepts valid Option A pairs and rejects mismatched schema emitters', () => {
    for (const family of FAMILIES) {
      for (const feat of FEATURES) {
        if (targetFeatureAllowed(family, feat)) {
          const caps = buildTargetCapabilities(family, [feat]);
          expect(caps.family).toBe(family);
          expect(caps.supportedOps.size).toBe(12);
        } else {
          expect(() => buildTargetCapabilities(family, [feat])).toThrow();
        }
      }
    }
    expect(() => buildTargetCapabilities('fam_ts', ['feat_pydantic'])).toThrow();
    expect(() => buildTargetCapabilities('fam_python', ['feat_zod'])).toThrow();
  });

  test('validatePlan matches all 16 fault combinations and 5 precedence outcomes with structured diagnostics', () => {
    const seen = new Set<ValidationGateOutcome>();
    for (const u of [false, true]) {
      for (const d of [false, true]) {
        for (const g of [false, true]) {
          for (const m of [false, true]) {
            const expected = planValidationOutcome(u, d, g, m);
            seen.add(expected);
            expect(livePlanValidationGate(u, d, g, m)).toBe(expected);
          }
        }
      }
    }
    expect(seen).toEqual(
      new Set<ValidationGateOutcome>(['gate_ok', 'gate_unsupported_op', 'gate_invalid_default', 'gate_ghost_leak', 'gate_missing_binding']),
    );

    const caps = buildTargetCapabilities('fam_python', ['feat_app', 'feat_pydantic']);
    const diagRes = validatePlan(
      {
        schemaVersion: 1,
        areaName: 'demo',
        semanticHash: 'v1:1234567812345678',
        enumOrders: new Map(),
        closedDefaults: [],
        usedOps: [
          {
            op: 'nonexistent_op' as OperationId,
            source: { area: 'demo', symbol: 'foo', span: { start: { line: 4, col: 2, offset: 12 }, end: { line: 4, col: 5, offset: 15 } } },
          },
        ],
        hasGhostLeak: false,
        missingBindings: [],
      },
      caps,
    );
    expect(diagRes.ok).toBe(false);
    expect(diagRes.outcome).toBe('gate_unsupported_op');
    expect(diagRes.diagnostics[0]?.target).toBe('fam_python');
    expect(diagRes.diagnostics[0]?.source.span.start.line).toBe(4);
    expect(diagRes.diagnostics[0]?.remediation.length).toBeGreaterThan(0);
  });

  test('lowerExecution produces location-independent semanticHash and feeds wire/transaction plans', () => {
    const src = `
canon 0.9
area sample
enum Color = z_red | a_blue
record Msg {
  c: Color
}
entity Item bound 4 {
  key id: String
}
state {
  var active: Set<Color> = {a_blue, z_red}
  var count: Int = 2 + 3
}
pub action pick_one() -> Item because "Uses choose for plan check." {
  let picked = choose item in scan_all(Item) where item.id == "x"
  return picked
}
`;
    const progA = compileSingle(src, 'dir-a/sample.canon');
    const progB = compileSingle(src, 'completely/different/path/sample.canon');
    const planA = lowerExecution(progA.areas.get('sample')!, progA);
    const planB = lowerExecution(progB.areas.get('sample')!, progB);
    expect(planA.semanticHash).toBe(planB.semanticHash);
    expect(planA.enumOrders.get('sample.Color')?.members).toEqual(['z_red', 'a_blue']);

    const wire = resolveWirePlan(progA.areas.get('sample')!, progA);
    expect(wire.schemaVersion).toBe(1);
    expect(wire.codecEdges.some(e => e.symbol === 'Msg')).toBe(true);
    expect(wire.codecEdges.some(e => e.symbol === 'Color')).toBe(true);

    const tx = planTransaction(progA.areas.get('sample')!, progA);
    expect(tx.schemaVersion).toBe(1);
    expect(tx.usesChoose).toBe(true);
    expect(tx.stateInitializers.every(d => d.ownerKind === 'state')).toBe(true);
    expect(tx.enumOrders.get('sample.Color')?.ordinals).toEqual({ z_red: 0, a_blue: 1 });
  });

  test('decodeWitnessEnvelope accepts valid v1 envelopes and strictly rejects malformed inputs', () => {
    const valid = {
      version: 1,
      kind: 'repro',
      obligationId: 'ob-1',
      area: 'canon_core',
      law: 'sample_law',
      mode: 'pure',
      stateOrigin: 'init',
      guardFingerprint: 'gf-1',
      seed: 42,
      pureArgs: [1, 'two'],
    };
    const okRes = decodeWitnessEnvelope(valid);
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.value.version).toBe(1);
      expect(okRes.value.pureArgs).toEqual([1, 'two']);
    }

    const badVersion = decodeWitnessEnvelope({ ...valid, version: '1' });
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) expect(badVersion.reason).toBe('invalid_version');

    const missingField = decodeWitnessEnvelope({ ...valid, obligationId: '' });
    expect(missingField.ok).toBe(false);
    if (!missingField.ok) expect(missingField.path).toBe('obligationId');

    const badPureArgs = decodeWitnessEnvelope({ ...valid, pureArgs: 'not-an-array' });
    expect(badPureArgs.ok).toBe(false);
    if (!badPureArgs.ok) expect(badPureArgs.path).toBe('pureArgs');
  });
});

describe('Canon 0.9 Consolidation T1 — all 8 bound adapter functions', () => {
  test('Core inventory, enum-order, and closed-default bound functions pass', () => {
    for (const family of FAMILIES) {
      for (const feat of FEATURES) {
        expect(liveOpInventoryComplete(family, feat)).toBe(true);
      }
    }
    for (const s of ORDER_SCENARIOS) {
      expect(liveCoreEnumOrderPilot(s)).toBe(true);
    }
    for (const s of DEFAULT_SCENARIOS) {
      expect(liveCoreClosedDefaultPilot(s)).toBe(true);
    }
  });

  test('TS and Python StorePort pilots pass differential parity, seeded mutation catch, and AST no-local-eval', () => {
    for (const c of TS_CASES) expect(liveTsPilotCase(c)).toBe(true);
    for (const c of PY_CASES) expect(livePyPilotCase(c)).toBe(true);
    expect(liveTsPilotNoLocalEval()).toBe(true);
    expect(livePyPilotNoLocalEval()).toBe(true);
  });
});
