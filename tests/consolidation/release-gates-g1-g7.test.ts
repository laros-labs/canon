import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import {
  cachedWitnessReplayOutcome,
  classifyCachedWitness,
} from '../../src/core/runtime/canon_witnesses.rules.canon.ts';
import {
  evaluateGuardReproVerdict,
  taskReproWitnessDomainStatus,
} from '../../src/core/task/canon_task.rules.canon.ts';
import { evalIrRule } from '../../src/core/evaluator.ts';
import { getOrLowerArea } from '../../src/core/ir/lower.ts';
import { generatePythonAppCode } from '../../src/targets/python/app-emitter.ts';
import { generateTsAppCode } from '../../src/targets/ts/app-emitter.ts';
import { liveAuditBugRepro } from '../dogfood-adapters/audit-bugs-01-12-binds.ts';
import {
  liveCoreClosedDefaultPilot,
  livePyPilotCase,
  liveTsPilotCase,
} from '../dogfood-adapters/consolidation-t1-binds.ts';
import { livePyIsolationCase, liveTsIsolationCase } from '../dogfood-adapters/consolidation-t1a-binds.ts';
import {
  liveF03GuardReproVerdict,
  liveF18CachedWitnessReplay,
  liveF18ClassifyCachedWitness,
  liveF18TaskReproDomainStatus,
} from '../dogfood-adapters/consolidation-t2-binds.ts';
import {
  liveF06UnionMatchStore,
  liveF08ChooseSemantics,
  livePyF06NamedUnionQuery,
  livePyF07EnumSetAlgebra,
  livePyF08ChooseStore,
  livePyF09EnumSetOrder,
  liveTsF06NamedUnionQuery,
  liveTsF08ChooseStore,
  liveTsF09EnumSetOrder,
} from '../dogfood-adapters/consolidation-t5-binds.ts';
import { ROOT, withTempWorkspace } from '../dogfood-adapters/probe-helpers.ts';
import { livePyCoverageHonesty } from '../dogfood-adapters/v09-track4-task-binds.ts';
import { checkInlineSpec, runPyGeneratedModule, runTsGeneratedModule } from './observation-runner.ts';

function runSrcCli(args: readonly string[], cwd: string) {
  return spawnSync('bun', [join(ROOT, 'src', 'cli', 'bin.ts'), ...args], { cwd, encoding: 'utf8' });
}

describe('Canon 0.9 — Permanent Differential Release Gates (G1–G7) & Option A Isolation', () => {
  test('G1: verification invariance — cache and reporting flags preserve failure detection', () => {
    const failingSpec = `
canon 0.9
area g1_inv
rule bad_add(x: Int) -> Int because "Sample." = x
law fails_always [pure] because "Must always fail." {
  for any x: Int(min: 0, max: 5):
    bad_add(x) == x + 1
}
`;
    withTempWorkspace(
      'gate-g1',
      {
        'canon.toml': `[project]\nspecs_dir = "specs"\n`,
        'specs/g1_inv.canon': failingSpec,
      },
      dir => {
        const plain = runSrcCli(['test', '--seed', '7'], dir);
        const flagged = runSrcCli(['test', '--seed', '7', '--no-witness-cache', '--quiet-warnings', '--json'], dir);
        expect(plain.status).toBe(1);
        expect(flagged.status).toBe(1);
        expect(`${plain.stdout}\n${plain.stderr}`).toContain('fails_always');
        const parsed = JSON.parse(flagged.stdout) as { diagnostics?: { message?: string }[] };
        expect(JSON.stringify(parsed)).toContain('fails_always');
      },
    );

    expect(liveF18ClassifyCachedWitness(false, true, true, true, true, true, true)).toBe(
      classifyCachedWitness(false, true, true, true, true, true, true),
    );
    expect(liveF18ClassifyCachedWitness(true, true, true, true, true, true, true)).toBe('witness_replay_ok');
    expect(liveF18CachedWitnessReplay('witness_replay_ok', false, true)).toBe(
      cachedWitnessReplayOutcome('witness_replay_ok', false, true),
    );
    expect(liveF18CachedWitnessReplay('witness_invalid_rescan', true, false)).toBe(
      cachedWitnessReplayOutcome('witness_invalid_rescan', true, false),
    );
  });

  test('G2: coverage honesty — positive guard-hit evidence required for covered across Core and Python', () => {
    expect(liveF03GuardReproVerdict(true, true, true, false, true)).toBe(
      evaluateGuardReproVerdict(true, true, true, false, true),
    );
    expect(liveF03GuardReproVerdict(true, true, true, false, false)).toBe(
      evaluateGuardReproVerdict(true, true, true, false, false),
    );
    expect(liveAuditBugRepro('bug07_py_coverage_fabricated_hit')).toBe(true);
    expect(livePyCoverageHonesty('verified_positive_hit')).toBe('claim_covered');
  });

  test('G3: transactional equivalence — Core, TS StorePort, and Python StorePort agree on F06–F09', () => {
    for (const layout of ['layout_named', 'layout_positional'] as const) {
      for (const isOther of [false, true]) {
        for (const isNested of [false, true]) {
          const core = liveF06UnionMatchStore(layout, isOther, isNested);
          expect(liveTsF06NamedUnionQuery(layout, isOther, isNested)).toBe(core);
          expect(livePyF06NamedUnionQuery(layout, isOther, isNested)).toBe(core);
        }
      }
    }
    for (const elig of [false, true]) {
      for (const hasW of [false, true]) {
        for (const wOk of [false, true]) {
          for (const dom of [false, true]) {
            const core = liveF08ChooseSemantics(elig, hasW, wOk, dom);
            expect(liveTsF08ChooseStore(elig, hasW, wOk, dom)).toBe(core);
            expect(livePyF08ChooseStore(elig, hasW, wOk, dom)).toBe(core);
          }
        }
      }
    }
    expect(livePyF07EnumSetAlgebra('set_op_intersect', 'set_shape_overlapping')).toBe(true);
    expect(livePyF07EnumSetAlgebra('set_op_difference', 'set_shape_disjoint')).toBe(true);
    for (const viaToSet of [false, true]) {
      for (const hasDups of [false, true]) {
        for (const isRev of [false, true]) {
          for (const isSub of [false, true]) {
            expect(liveTsF09EnumSetOrder(viaToSet, hasDups, isRev, isSub)).toBe(
              livePyF09EnumSetOrder(viaToSet, hasDups, isRev, isSub),
            );
          }
        }
      }
    }
  });

  test('G4: authorization equivalence — exhaustive enum subset and exact set patterns match across Core, TS, Python', () => {
    const src = `
canon 0.9
area g4_auth
pub enum Role = admin | editor | viewer | guest
  partition Staff {
    Privileged = admin | editor,
    External = viewer | guest,
  }
pub rule can_edit(r: Role) -> Bool because "Only privileged staff edit." = r in Privileged
pub rule exact_pair(rs: Set<Role>) -> Bool because "Exact {admin, editor} set." = rs == {admin, editor}
`;
    const checked = checkInlineSpec(src, 'g4_auth.canon');
    expect(checked.errors).toEqual([]);
    const area = checked.program!.areas.get('g4_auth')!;
    const irArea = getOrLowerArea(area, checked.program!);
    const roles = ['admin', 'editor', 'viewer', 'guest'] as const;
    const roleOrdinal = (r: string) => roles.indexOf(r as (typeof roles)[number]);
    const coreCanEdit = (r: string) => {
      const rule = irArea.rules.find(x => x.name === 'can_edit')!;
      const res = evalIrRule(
        rule,
        [{ kind: 'enum', area: 'g4_auth', name: 'Role', member: r, ordinal: roleOrdinal(r) }],
        irArea,
        area,
        checked.program!,
        0,
      );
      return res.kind === 'bool' && res.value;
    };
    const coreExactPair = (rs: readonly string[]) => {
      const rule = irArea.rules.find(x => x.name === 'exact_pair')!;
      const sorted = [...new Set(rs)].sort((a, b) => roleOrdinal(a) - roleOrdinal(b));
      const setVal = {
        kind: 'set' as const,
        elements: sorted.map(m => ({ kind: 'enum' as const, area: 'g4_auth', name: 'Role', member: m, ordinal: roleOrdinal(m) })),
      };
      const res = evalIrRule(rule, [setVal], irArea, area, checked.program!, 0);
      return res.kind === 'bool' && res.value;
    };
    const roleSets = [[], ['admin'], ['admin', 'editor'], ['editor', 'admin'], ['admin', 'editor', 'viewer']] as const;
    const expectedEdit = roles.map(coreCanEdit);
    const expectedSets = roleSets.map(coreExactPair);

    const tsSrc = generateTsAppCode(area, checked.program!, undefined, 'snake', {
      runtime: 'inline',
      int: 'number',
      runtime_roots: [],
      areas: {},
      imports: {},
    });
    const tsRun = runTsGeneratedModule(
      { 'g4_auth.ts': tsSrc },
      `import { can_edit, exact_pair } from './g4_auth.ts';
console.log(JSON.stringify({
  edit: ${JSON.stringify(roles)}.map(r => can_edit(r as never)),
  sets: ${JSON.stringify(roleSets)}.map(s => exact_pair(s as never)),
}));`,
    );
    expect(tsRun.tscOk, tsRun.tscOutput).toBe(true);
    expect(tsRun.runStatus, tsRun.stderr).toBe(0);
    expect((tsRun.parsed as { edit: boolean[] }).edit).toEqual(expectedEdit);
    expect((tsRun.parsed as { sets: boolean[] }).sets).toEqual(expectedSets);

    const pySrc = generatePythonAppCode({ area, program: checked.program! });
    const pyRun = runPyGeneratedModule(
      { 'g4_auth.py': pySrc },
      `import json, g4_auth as m
print(json.dumps({
  "edit": [m.can_edit(r) for r in ${JSON.stringify(roles)}],
  "sets": [m.exact_pair(s) for s in ${JSON.stringify(roleSets)}],
}))`,
    );
    expect(pyRun.compileOk, pyRun.compileOutput).toBe(true);
    expect(pyRun.runStatus, pyRun.stderr).toBe(0);
    expect((pyRun.parsed as { edit: boolean[] }).edit).toEqual(expectedEdit);
    expect((pyRun.parsed as { sets: boolean[] }).sets).toEqual(expectedSets);
  });

  test('G5: decoder closure — decoded wire payloads pass generated TS and Python app functions', () => {
    const src = `
canon 0.9
area g5_close
pub record Order {
  amount: Decimal(6, 2)
  note: Option<String>
  ts: Timestamp
}
pub rule total_positive(o: Order) -> Bool because "Positive amount." = o.amount > 0.00
`;
    const checked = checkInlineSpec(src, 'g5_close.canon');
    expect(checked.errors).toEqual([]);
    const area = checked.program!.areas.get('g5_close')!;
    const codec = { temporal: 'iso_string' as const, decimal: 'string' as const, option: 'null' as const };
    const payload = { amount: '12.50', note: null, ts: '2026-06-01T12:00:00Z' };

    const tsSrc = generateTsAppCode(area, checked.program!, codec, 'snake', {
      runtime: 'inline',
      runtime_roots: [],
      areas: {},
      imports: {},
    });
    const tsRun = runTsGeneratedModule(
      { 'g5_close.ts': tsSrc },
      `import { decodeOrder, total_positive } from './g5_close.ts';
const d = decodeOrder(${JSON.stringify(payload)});
console.log(JSON.stringify({ ok: d.ok, res: d.ok ? total_positive(d.value) : null }));`,
    );
    expect(tsRun.tscOk, tsRun.tscOutput).toBe(true);
    expect(tsRun.runStatus, tsRun.stderr).toBe(0);
    expect(tsRun.parsed).toEqual({ ok: true, res: true });

    const pySrc = generatePythonAppCode({ area, program: checked.program!, options: { codec } });
    const pyRun = runPyGeneratedModule(
      { 'g5_close.py': pySrc },
      `import json, g5_close as m
d = m.decode_order(json.loads(${JSON.stringify(JSON.stringify(payload))}))
print(json.dumps({"ok": d.ok, "res": m.total_positive(d.value) if d.ok else None}))`,
    );
    expect(pyRun.compileOk, pyRun.compileOutput).toBe(true);
    expect(pyRun.runStatus, pyRun.stderr).toBe(0);
    expect(pyRun.parsed).toEqual({ ok: true, res: true });
  });

  test('G6: witness validity — repro witnesses must belong to declared input domains', () => {
    expect(liveF18TaskReproDomainStatus(true, true, true, true)).toBe(taskReproWitnessDomainStatus(true, true, true, true));
    expect(liveF18TaskReproDomainStatus(true, false, true, true)).toBe(taskReproWitnessDomainStatus(true, false, true, true));
    expect(liveF18TaskReproDomainStatus(true, true, false, true)).toBe(taskReproWitnessDomainStatus(true, true, false, true));
    expect(liveF18TaskReproDomainStatus(false, true, true, true)).toBe(taskReproWitnessDomainStatus(false, true, true, true));
  });

  test('G7: default equivalence — closed default expressions agree across Core, TS, and Python', () => {
    for (const s of ['def_int_expr', 'def_bool_short_circuit', 'def_enum_member', 'def_decimal_literal', 'def_non_closed_ref'] as const) {
      expect(liveCoreClosedDefaultPilot(s), s).toBe(true);
    }
    expect(liveTsPilotCase('ts_pilot_closed_defaults')).toBe(true);
    expect(livePyPilotCase('py_pilot_closed_defaults')).toBe(true);
  });

  test('Option A feature isolation & zero runtime dependencies in pure app outputs', () => {
    for (const c of ['ts_iso_app_only_zero_dep', 'ts_iso_app_plus_zod_bytes', 'ts_iso_app_plus_store_bytes'] as const) {
      expect(liveTsIsolationCase(c), c).toBe(true);
    }
    for (const c of ['py_iso_app_only_stdlib', 'py_iso_app_plus_pydantic_bytes', 'py_iso_app_plus_store_bytes'] as const) {
      expect(livePyIsolationCase(c), c).toBe(true);
    }
    const checked = checkInlineSpec(`canon 0.9\narea iso_zero\npub record Ping { id: Int }\n`, 'iso_zero.canon');
    const area = checked.program!.areas.get('iso_zero')!;
    const tsApp = generateTsAppCode(area, checked.program!, undefined, 'snake', {
      runtime: 'inline',
      runtime_roots: [],
      areas: {},
      imports: {},
    });
    const pyApp = generatePythonAppCode({ area, program: checked.program! });
    for (const forbidden of ['from "zod"', "from 'zod'", '@laros/canon']) {
      expect(tsApp).not.toContain(forbidden);
    }
    expect(pyApp).not.toContain('pydantic');
  });
});
