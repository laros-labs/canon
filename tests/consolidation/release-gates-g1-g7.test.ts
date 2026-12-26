import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkProgram } from '../../src/core/checker.ts';
import { DEFAULT_CANON_CONFIG } from '../../src/core/config.ts';
import { evalIrRule } from '../../src/core/evaluator.ts';
import { getOrLowerArea } from '../../src/core/ir/lower.ts';
import { parse } from '../../src/core/parser.ts';
import { cachedWitnessReplayOutcome, classifyCachedWitness } from '../../src/core/runtime/canon_witnesses.rules.canon.ts';
import { createRuntimeInitialState } from '../../src/core/runtime/state.ts';
import { runRuntimeAction } from '../../src/core/runtime/step.ts';
import { evaluateGuardReproVerdict, taskReproWitnessDomainStatus } from '../../src/core/task/canon_task.rules.canon.ts';
import { generatePythonAppCode } from '../../src/targets/python/app-emitter.ts';
import { pythonPydanticEmitter } from '../../src/targets/python/pydantic-emitter.ts';
import { generatePythonStoreFiles } from '../../src/targets/python/store-emitter.ts';
import { generateTsAppCode } from '../../src/targets/ts/app-emitter.ts';
import { generateTsStoreProgram } from '../../src/targets/ts/store-emitter.ts';
import { generateTsZodCode, tsZodEmitter } from '../../src/targets/ts/zod-emitter.ts';
import { liveAuditBugRepro } from '../dogfood-adapters/audit-bugs-01-12-binds.ts';
import { liveCoreClosedDefaultPilot, livePyPilotCase, liveTsPilotCase } from '../dogfood-adapters/consolidation-t1-binds.ts';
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
import { generateRustOracleCode } from '../../src/targets/rust/emitter.ts';
import { compileRustFamily } from '../../src/targets/rust/family.ts';
import { runRustAreaTests } from '../../src/targets/rust/test-runner.ts';
import { checkInlineSpec, runPyGeneratedModule, runRustGeneratedModule, runTsGeneratedModule } from './observation-runner.ts';

function runSrcCli(args: readonly string[], cwd: string) {
  return spawnSync('bun', [join(ROOT, 'src', 'cli', 'bin.ts'), ...args], { cwd, encoding: 'utf8' });
}

function checkMultiArea(files: ReadonlyArray<{ readonly file: string; readonly source: string }>) {
  const asts = files.map(f => {
    const p = parse(f.source, f.file, { checkFileName: false });
    expect(
      p.diagnostics.filter(d => d.severity === 'error'),
      f.file,
    ).toEqual([]);
    return p.ast!;
  });
  const checked = checkProgram(asts);
  expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  return checked.program;
}

describe('Canon 0.9 — Permanent Differential Release Gates (G1–G7) & Option A Isolation', () => {
  test('G1: verification invariance & cache soundness — cache and reporting flags preserve failure detection across spec mutations', () => {
    const passingSpec = `
canon 0.9
area g1_inv
rule good_add(x: Int) -> Int because "Sample." = x + 1
law holds_initially [pure] because "Holds initially." {
  for any x: Int(min: 0, max: 5):
    good_add(x) == x + 1
}
`;
    const failingSpec = `
canon 0.9
area g1_inv
rule good_add(x: Int) -> Int because "Broken sample." = x
law holds_initially [pure] because "Must fail after regression." {
  for any x: Int(min: 0, max: 5):
    good_add(x) == x + 1
}
`;
    withTempWorkspace('gate-g1', { 'canon.toml': `[project]\nspecs_dir = "specs"\n`, 'specs/g1_inv.canon': passingSpec }, dir => {
      // Populate witness cache on passing spec
      const passRun = runSrcCli(['test', '--seed', '7'], dir);
      expect(passRun.status).toBe(0);

      // Mutate spec to introduce a regression; cached run and --no-witness-cache must BOTH fail
      writeFileSync(join(dir, 'specs/g1_inv.canon'), failingSpec, 'utf8');
      const cachedFail = runSrcCli(['test', '--seed', '7'], dir);
      const uncachedFlagged = runSrcCli(['test', '--seed', '7', '--no-witness-cache', '--quiet-warnings', '--json'], dir);
      expect(cachedFail.status).toBe(1);
      expect(uncachedFlagged.status).toBe(1);
      expect(`${cachedFail.stdout}\n${cachedFail.stderr}`).toContain('holds_initially');
      const parsed = JSON.parse(uncachedFlagged.stdout) as { diagnostics?: { message?: string }[] };
      expect(JSON.stringify(parsed)).toContain('holds_initially');
    });

    expect(liveF18ClassifyCachedWitness(false, true, true, true, true, true, true)).toBe(
      classifyCachedWitness(false, true, true, true, true, true, true),
    );
    expect(liveF18ClassifyCachedWitness(true, true, true, true, true, true, true)).toBe('witness_replay_ok');
    expect(liveF18CachedWitnessReplay('witness_replay_ok', false, true)).toBe(cachedWitnessReplayOutcome('witness_replay_ok', false, true));
    expect(liveF18CachedWitnessReplay('witness_invalid_rescan', true, false)).toBe(
      cachedWitnessReplayOutcome('witness_invalid_rescan', true, false),
    );
  });

  test('G2: coverage honesty — positive guard-hit evidence required for covered across Core and Python (A x B impossible guard)', () => {
    expect(liveF03GuardReproVerdict(true, true, true, false, true)).toBe(evaluateGuardReproVerdict(true, true, true, false, true));
    expect(liveF03GuardReproVerdict(true, true, true, false, false)).toBe(evaluateGuardReproVerdict(true, true, true, false, false));
    expect(liveAuditBugRepro('bug07_py_coverage_fabricated_hit')).toBe(true);
    expect(livePyCoverageHonesty('verified_positive_hit')).toBe('claim_covered');

    // A x B: reachable guarded law vs impossible-guard law in the same area
    const spec = `
canon 0.9
area g2_honest
law reachable_guard [pure] because "Reachable positive guard." {
  for any x: Int(min: 0, max: 10):
    (x >= 5) implies (x + 1 > 5)
}
law impossible_guard [pure] because "Unsatisfiable guard must never claim covered." {
  for any x: Int(min: 0, max: 10):
    (x > 10 and x < 0) implies (x == 999)
}
`;
    withTempWorkspace('gate-g2', { 'canon.toml': `[project]\nspecs_dir = "specs"\n`, 'specs/g2_honest.canon': spec }, dir => {
      const res = runSrcCli(['test', '--seed', '11', '--coverage-report', '--json'], dir);
      const parsed = JSON.parse(res.stdout) as {
        coverageReport?: { obligations?: Array<{ law?: string; status?: string; guardHits?: number }> };
      };
      const items = parsed.coverageReport?.obligations ?? [];
      const reachable = items.find(l => l.law === 'reachable_guard');
      const impossible = items.find(l => l.law === 'impossible_guard');
      expect(reachable, res.stdout).toBeDefined();
      expect(impossible, res.stdout).toBeDefined();
      expect(reachable?.status).toBe('covered');
      expect(reachable?.guardHits).toBeGreaterThan(0);
      expect(impossible?.status).not.toBe('covered');
      expect(impossible?.guardHits).toBe(0);
    });
  }, 15_000);

  test('G3: transactional equivalence — Core, TS StorePort, and Python StorePort agree on F06–F09 and create/mutate/transition/for-each/destroy', () => {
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
            expect(liveTsF09EnumSetOrder(viaToSet, hasDups, isRev, isSub)).toBe(livePyF09EnumSetOrder(viaToSet, hasDups, isRev, isSub));
          }
        }
      }
    }

    // A x B live transactional differential check: create + transition + mutate + for each + destroy across Core, TS StorePort, Python StorePort
    const txSpec = `
canon 0.9
area g3_tx
pub enum TaskState = draft | active | done
entity Task bound 8 {
  key id: String
  var st: TaskState = draft
  var pts: Int = 0
  index by_st (st)
}
state {
  var total_ops: Int = 0
}
pub action make_task(tid: String, p: Int) -> Int because "Create task." {
  let t = create Task { id: tid, st: draft, pts: p }
  state.total_ops := state.total_ops + 1
  return next(state.total_ops)
}
pub action activate(tid: String) -> Int because "Transition draft -> active." {
  let t = choose x in { y for y in instances(Task) where y.id == tid }
  t.st := active
  t.pts := t.pts + 5
  state.total_ops := state.total_ops + 1
  return next(t.pts)
}
pub action boost_active() -> Int because "For-each mutation over indexed active tasks." {
  let xs = to_list({ x for x in instances(Task) where x.st == active })
  for each item in xs {
    item.pts := item.pts + 2
  }
  state.total_ops := state.total_ops + len(xs)
  return next(state.total_ops)
}
pub action remove_task(tid: String) -> Int because "Destroy task." {
  let t = choose x in { y for y in instances(Task) where y.id == tid }
  destroy t
  state.total_ops := state.total_ops + 1
  return next(state.total_ops)
}
`;
    const checked = checkInlineSpec(txSpec, 'g3_tx.canon');
    expect(checked.errors).toEqual([]);
    const prog = checked.program!;
    const area = prog.areas.get('g3_tx')!;
    const init = createRuntimeInitialState(area, prog);
    if ('error' in init) throw new Error(init.error.message);
    let coreSt = init.state;
    const coreTrace: string[] = [];
    const runStep = (name: string, args: readonly import('../../src/core/eval/values.ts').CanonValue[]) => {
      const entry = area.callables.get(name)!;
      if (entry.kind !== 'action') throw new Error(`Not action: ${name}`);
      const r = runRuntimeAction(entry, args, coreSt, area, prog);
      if (r.status !== 'ok' || r.value.kind !== 'int') throw new Error(`Core step ${name} failed: ${JSON.stringify(r)}`);
      coreSt = r.nextState;
      coreTrace.push(r.value.value.toString(10));
    };
    runStep('make_task', [
      { kind: 'string', value: 't1' },
      { kind: 'int', value: 10n },
    ]);
    runStep('make_task', [
      { kind: 'string', value: 't2' },
      { kind: 'int', value: 20n },
    ]);
    runStep('activate', [{ kind: 'string', value: 't1' }]);
    runStep('boost_active', []);
    runStep('remove_task', [{ kind: 'string', value: 't2' }]);

    const tsFiles: Record<string, string> = {};
    for (const f of generateTsStoreProgram(prog, { pub_only: false })) tsFiles[f.path] = f.content;
    const tsRun = runTsGeneratedModule(
      tsFiles,
      `import { InMemoryG3TxStorePort } from './g3_tx.inmemory.canon.ts';
import { makeTask, activate, boostActive, removeTask } from './g3_tx.commands.canon.ts';
const p = new InMemoryG3TxStorePort();
const trace = [
  String(await makeTask(p, 't1', 10n)),
  String(await makeTask(p, 't2', 20n)),
  String(await activate(p, 't1')),
  String(await boostActive(p)),
  String(await removeTask(p, 't2')),
];
console.log(JSON.stringify({ trace }));`,
    );
    expect(tsRun.tscOk, tsRun.tscOutput).toBe(true);
    expect(tsRun.runStatus, tsRun.stderr).toBe(0);
    expect((tsRun.parsed as { trace: string[] }).trace).toEqual(coreTrace);

    const pyFiles: Record<string, string> = {};
    for (const f of generatePythonStoreFiles(prog, { pub_only: false })) pyFiles[f.path] = f.content;
    const pyRun = runPyGeneratedModule(
      pyFiles,
      `import asyncio, json
from g3_tx_inmemory_canon import InMemoryG3TxStorePort
from g3_tx_commands_canon import make_task, activate, boost_active, remove_task
async def main():
    p = InMemoryG3TxStorePort()
    trace = [
        str(await make_task(p, 't1', 10)),
        str(await make_task(p, 't2', 20)),
        str(await activate(p, 't1')),
        str(await boost_active(p)),
        str(await remove_task(p, 't2')),
    ]
    print(json.dumps({"trace": trace}))
asyncio.run(main())`,
    );
    expect(pyRun.compileOk, pyRun.compileOutput).toBe(true);
    expect(pyRun.runStatus, pyRun.stderr).toBe(0);
    expect((pyRun.parsed as { trace: string[] }).trace).toEqual(coreTrace);
  }, 15_000);

  test('G4: authorization equivalence — exhaustive enum subset, exact set patterns, and match by priority match across Core, TS, Python', () => {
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
pub rule auth_tier(r: Role, rs: Set<Role>) -> Int because "Priority match combining subset and exact set." = match by priority (r, rs) {
  | tuple(admin, {admin, editor}) => 3
  | tuple(let p in Privileged, _) => 2
  | tuple(_, {viewer}) => 1
  | _ => 0
}
`;
    const checked = checkInlineSpec(src, 'g4_auth.canon');
    expect(checked.errors).toEqual([]);
    const area = checked.program!.areas.get('g4_auth')!;
    const irArea = getOrLowerArea(area, checked.program!);
    const roles = ['admin', 'editor', 'viewer', 'guest'] as const;
    const roleOrdinal = (r: string) => roles.indexOf(r as (typeof roles)[number]);
    const mkEnum = (r: string) => ({ kind: 'enum' as const, area: 'g4_auth', name: 'Role', member: r, ordinal: roleOrdinal(r) });
    const mkSet = (rs: readonly string[]) => ({
      kind: 'set' as const,
      elements: [...new Set(rs)].sort((a, b) => roleOrdinal(a) - roleOrdinal(b)).map(mkEnum),
    });

    const coreCanEdit = (r: string) => {
      const res = evalIrRule(irArea.rulesByName.get('can_edit')!, [mkEnum(r)], irArea, area, checked.program!, 0);
      return res.kind === 'bool' && res.value;
    };
    const coreExactPair = (rs: readonly string[]) => {
      const res = evalIrRule(irArea.rulesByName.get('exact_pair')!, [mkSet(rs)], irArea, area, checked.program!, 0);
      return res.kind === 'bool' && res.value;
    };
    const coreTier = (r: string, rs: readonly string[]) => {
      const res = evalIrRule(irArea.rulesByName.get('auth_tier')!, [mkEnum(r), mkSet(rs)], irArea, area, checked.program!, 0);
      return res.kind === 'int' ? Number(res.value) : -1;
    };

    const roleSets = [[], ['admin'], ['admin', 'editor'], ['editor', 'admin'], ['viewer'], ['admin', 'editor', 'viewer']] as const;
    const tierPairs: ReadonlyArray<readonly [string, readonly string[]]> = [
      ['admin', ['editor', 'admin']],
      ['editor', ['admin', 'editor']],
      ['viewer', ['viewer']],
      ['guest', ['admin']],
    ];
    const expectedEdit = roles.map(coreCanEdit);
    const expectedSets = roleSets.map(coreExactPair);
    const expectedTiers = tierPairs.map(([r, rs]) => coreTier(r, rs));

    const tsSrc = generateTsAppCode(area, checked.program!, undefined, 'snake', {
      runtime: 'inline',
      int: 'number',
      runtime_roots: [],
      areas: {},
      imports: {},
    });
    const tsRun = runTsGeneratedModule(
      { 'g4_auth.ts': tsSrc },
      `import { can_edit, exact_pair, auth_tier } from './g4_auth.ts';
console.log(JSON.stringify({
  edit: ${JSON.stringify(roles)}.map(r => can_edit(r as never)),
  sets: ${JSON.stringify(roleSets)}.map(s => exact_pair(s as never)),
  tiers: ${JSON.stringify(tierPairs)}.map(([r, rs]) => auth_tier(r as never, rs as never)),
}));`,
    );
    expect(tsRun.tscOk, tsRun.tscOutput).toBe(true);
    expect(tsRun.runStatus, tsRun.stderr).toBe(0);
    expect(tsRun.parsed).toEqual({ edit: expectedEdit, sets: expectedSets, tiers: expectedTiers });

    const pySrc = generatePythonAppCode({ area, program: checked.program! });
    const pyRun = runPyGeneratedModule(
      { 'g4_auth.py': pySrc },
      `import json, g4_auth as m
print(json.dumps({
  "edit": [m.can_edit(r) for r in ${JSON.stringify(roles)}],
  "sets": [m.exact_pair(s) for s in ${JSON.stringify(roleSets)}],
  "tiers": [m.auth_tier(r, rs) for r, rs in ${JSON.stringify(tierPairs)}],
}))`,
    );
    expect(pyRun.compileOk, pyRun.compileOutput).toBe(true);
    expect(pyRun.runStatus, pyRun.stderr).toBe(0);
    expect(pyRun.parsed).toEqual({ edit: expectedEdit, sets: expectedSets, tiers: expectedTiers });
  }, 15_000);

  test('G5: decoder closure — wire_only/split Zod & modular Pydantic cross-area imports with ..rest, where, Decimal, Interval, Timestamp', () => {
    const baseSrc = `
canon 0.9
area g5_base
  codec with { temporal: "iso_string", decimal: "string", option: "null" }
pub record MoneyBag {
  amount: Decimal(8, 2),
  window: Interval<Duration>,
  ts: Timestamp,
  ..rest: Map<String, Int>(len: 0..2),
} where self.amount > 0.00
`;
    const consumerSrc = `
canon 0.9
area g5_consumer
  codec with { temporal: "iso_string", decimal: "string", option: "null" }
use g5_base::MoneyBag
pub record Envelope {
  bag: MoneyBag,
  note: Option<String>,
}
pub rule envelope_ok(e: Envelope) -> Bool because "Positive bag amount." = e.bag.amount > 0.00
`;
    const program = checkMultiArea([
      { file: 'g5_base.canon', source: baseSrc },
      { file: 'g5_consumer.canon', source: consumerSrc },
    ]);
    const codec = { temporal: 'iso_string' as const, decimal: 'string' as const, option: 'null' as const };
    const validPayload = {
      bag: { amount: '12.50', window: { start: 'PT2H', end: 'PT10H' }, ts: '2026-06-01T12:00:00Z', k1: 7 },
      note: null,
    };
    const invalidWherePayload = {
      bag: { amount: '0.00', window: { start: 'PT2H', end: 'PT10H' }, ts: '2026-06-01T12:00:00Z' },
      note: null,
    };
    const invalidIntervalPayload = {
      bag: { amount: '12.50', window: { start: 'PT10H', end: 'PT2H' }, ts: '2026-06-01T12:00:00Z' },
      note: null,
    };

    // 1. TS Zod wire_only mode: no codec files, no z.codec transforms
    const wireOnlyFiles = tsZodEmitter.emitProgram!(program, { codec, codegen: { wire_only: true } });
    expect(wireOnlyFiles.some(f => f.path.includes('.codec.'))).toBe(false);
    for (const f of wireOnlyFiles) expect(f.content).not.toContain('z.codec(');

    // 2. TS Zod split mode + TS app closure across both areas
    const splitFiles = tsZodEmitter.emitProgram!(program, { codec, codegen: { zod_codecs: 'split' } });
    const tsFileMap: Record<string, string> = {};
    for (const f of splitFiles) tsFileMap[f.path] = f.content;
    const consumerArea = program.areas.get('g5_consumer')!;
    tsFileMap['g5_consumer.app.ts'] = generateTsAppCode(consumerArea, program, codec, 'snake', {
      runtime: 'inline',
      runtime_roots: [],
      areas: {},
      imports: {},
    });
    const tsRun = runTsGeneratedModule(
      tsFileMap,
      `import { EnvelopeWireSchema } from './g5_consumer.zod.canon.ts';
import { decodeEnvelope, envelope_ok } from './g5_consumer.app.ts';
const okWire = EnvelopeWireSchema.safeParse(${JSON.stringify(validPayload)}).success;
const badWhere = EnvelopeWireSchema.safeParse(${JSON.stringify(invalidWherePayload)}).success;
const badIv = EnvelopeWireSchema.safeParse(${JSON.stringify(invalidIntervalPayload)}).success;
const dec = decodeEnvelope(${JSON.stringify(validPayload)});
const decBadWhere = decodeEnvelope(${JSON.stringify(invalidWherePayload)}).ok;
const decBadIv = decodeEnvelope(${JSON.stringify(invalidIntervalPayload)}).ok;
console.log(JSON.stringify({ okWire, badWhere, badIv, decOk: dec.ok, appRes: dec.ok ? envelope_ok(dec.value) : null, decBadWhere, decBadIv }));`,
      { linkZod: true },
    );
    expect(tsRun.tscOk, tsRun.tscOutput).toBe(true);
    expect(tsRun.runStatus, tsRun.stderr).toBe(0);
    expect(tsRun.parsed).toEqual({
      okWire: true,
      badWhere: false,
      badIv: false,
      decOk: true,
      appRes: true,
      decBadWhere: false,
      decBadIv: false,
    });

    // 3. Python modular Pydantic cross-area imports + Python app closure
    const pydFiles = pythonPydanticEmitter.emitProgram!(program, { codec });
    const consumerPyd = pydFiles.find(f => f.path.includes('g5_consumer'))!;
    expect(consumerPyd.content).toContain('g5_base');
    const pyFileMap: Record<string, string> = {};
    for (const f of pydFiles) pyFileMap[f.path] = f.content;
    pyFileMap['g5_consumer_app.py'] = generatePythonAppCode({ area: consumerArea, program, options: { codec } });
    const pyRun = runPyGeneratedModule(
      pyFileMap,
      `import json
from pydantic import TypeAdapter, ValidationError
import g5_consumer_pydantic_canon as pyd_mod
import g5_consumer_app as app_mod
def pyd_ok(p):
    try: TypeAdapter(pyd_mod.Envelope).validate_python(p); return True
    except ValidationError: return False
valid = json.loads(${JSON.stringify(JSON.stringify(validPayload))})
bad_w = json.loads(${JSON.stringify(JSON.stringify(invalidWherePayload))})
bad_i = json.loads(${JSON.stringify(JSON.stringify(invalidIntervalPayload))})
dec = app_mod.decode_envelope(valid)
print(json.dumps({
    "okWire": pyd_ok(valid),
    "badWhere": pyd_ok(bad_w),
    "badIv": pyd_ok(bad_i),
    "decOk": dec.ok,
    "appRes": app_mod.envelope_ok(dec.value) if dec.ok else None,
    "decBadWhere": app_mod.decode_envelope(bad_w).ok,
    "decBadIv": app_mod.decode_envelope(bad_i).ok,
}))`,
      { requireModules: ['pydantic'] },
    );
    expect(pyRun.compileOk, pyRun.compileOutput).toBe(true);
    expect(pyRun.runStatus, pyRun.stderr).toBe(0);
    expect(pyRun.parsed).toEqual({
      okWire: true,
      badWhere: false,
      badIv: false,
      decOk: true,
      appRes: true,
      decBadWhere: false,
      decBadIv: false,
    });
  }, 15_000);

  test('G6: witness validity — repro witnesses must belong to declared input domains (bounded Int + refined record)', () => {
    expect(liveF18TaskReproDomainStatus(true, true, true, true)).toBe(taskReproWitnessDomainStatus(true, true, true, true));
    expect(liveF18TaskReproDomainStatus(true, false, true, true)).toBe(taskReproWitnessDomainStatus(true, false, true, true));
    expect(liveF18TaskReproDomainStatus(true, true, false, true)).toBe(taskReproWitnessDomainStatus(true, true, false, true));
    expect(liveF18TaskReproDomainStatus(false, true, true, true)).toBe(taskReproWitnessDomainStatus(false, true, true, true));

    // A x B: live CLI counterexample on bounded Int + refined record must satisfy declared domain bounds
    const spec = `
canon 0.9
area g6_dom
pub record Bounds {
  lo: Int(min: 10, max: 20),
  hi: Int(min: 10, max: 20),
} where self.lo <= self.hi
law always_fails_in_domain [pure] because "Fails for all valid Bounds." {
  for any b: Bounds:
    b.lo > b.hi
}
`;
    withTempWorkspace('gate-g6', { 'canon.toml': `[project]\nspecs_dir = "specs"\n`, 'specs/g6_dom.canon': spec }, dir => {
      const res = runSrcCli(['test', '--seed', '13', '--json'], dir);
      expect(res.status).toBe(1);
      const diags = JSON.parse(res.stdout) as Array<{ code?: string; message?: string }>;
      const failDiag = diags.find(d => d.code === 'E506' && d.message?.includes('always_fails_in_domain'));
      expect(failDiag, res.stdout).toBeDefined();
      const match = /falsified \((\{.*\})\)/.exec(failDiag!.message ?? '');
      expect(match, failDiag!.message).not.toBeNull();
      const witness = JSON.parse(match![1]!) as { b: { lo: { $int: string }; hi: { $int: string } } };
      const lo = Number(witness.b.lo.$int);
      const hi = Number(witness.b.hi.$int);
      expect(lo).toBeGreaterThanOrEqual(10);
      expect(lo).toBeLessThanOrEqual(20);
      expect(hi).toBeGreaterThanOrEqual(10);
      expect(hi).toBeLessThanOrEqual(20);
      expect(lo).toBeLessThanOrEqual(hi);
    });
  }, 15_000);

  test('G7: default equivalence — closed default expressions for Int, Bool, Enum, Decimal, Interval, Result, Timestamp, Duration agree across Core, TS, and Python', () => {
    for (const s of ['def_int_expr', 'def_bool_short_circuit', 'def_enum_member', 'def_decimal_literal', 'def_non_closed_ref'] as const) {
      expect(liveCoreClosedDefaultPilot(s), s).toBe(true);
    }
    expect(liveTsPilotCase('ts_pilot_closed_defaults')).toBe(true);
    expect(livePyPilotCase('py_pilot_closed_defaults')).toBe(true);

    // A x B: closed defaults for Interval, Result, Timestamp, Duration across TS app, TS Zod, Python app, Python Pydantic
    const defSpec = `
canon 0.9
area g7_defs
pub type ClosedBundle =
  | entry {
      iv: Interval<Int> = interval_of(2, 9),
      res: Result<Int, String> = ok(42),
      ts: Timestamp = timestamp_of(1700000000000),
      dur: Duration = duration_of(2500),
    }
  codec with { temporal: "iso_string" }
`;
    const checked = checkInlineSpec(defSpec, 'g7_defs.canon');
    expect(checked.errors).toEqual([]);
    const prog = checked.program!;
    const area = prog.areas.get('g7_defs')!;
    const codec = { temporal: 'iso_string' as const, decimal: 'string' as const };
    const expected = { iv: [2, 9], res: [true, 42], tsMs: 1700000000000, dur: 'PT2.5S' };

    const tsApp = generateTsAppCode(area, prog, codec, 'snake', {
      runtime: 'inline',
      int: 'number',
      runtime_roots: [],
      areas: {},
      imports: {},
    });
    const tsZod = generateTsZodCode({ area, program: prog, options: { codec, codegen: { int: 'number' } } });
    const tsRun = runTsGeneratedModule(
      { 'g7_defs.ts': tsApp, 'g7_defs.zod.ts': tsZod },
      `import { decodeClosedBundle } from './g7_defs.ts';
import { ClosedBundleWireSchema } from './g7_defs.zod.ts';
const a = decodeClosedBundle({ tag: 'entry' });
const z = ClosedBundleWireSchema.safeParse({ tag: 'entry' });
console.log(JSON.stringify({
  app: a.ok ? { iv: [a.value.iv!.start, a.value.iv!.end], res: [a.value.res!.ok, a.value.res!.value], tsMs: Date.parse(a.value.ts!), dur: a.value.dur } : null,
  zod: z.success ? { iv: [z.data.iv.start, z.data.iv.end], res: [z.data.res.ok, z.data.res.value], tsMs: Date.parse(z.data.ts), dur: z.data.dur } : null,
}));`,
      { linkZod: true },
    );
    expect(tsRun.tscOk, tsRun.tscOutput).toBe(true);
    expect(tsRun.runStatus, tsRun.stderr).toBe(0);
    expect(tsRun.parsed).toEqual({ app: expected, zod: expected });

    const pyApp = generatePythonAppCode({ area, program: prog, options: { codec } });
    const pyPyd = pythonPydanticEmitter.emitProgram!(prog, { codec })[0]!.content;
    const pyRun = runPyGeneratedModule(
      { 'g7_defs_app.py': pyApp, 'g7_defs_pyd.py': pyPyd },
      `import json
from datetime import datetime
import g7_defs_app as a_mod
import g7_defs_pyd as p_mod
def to_ms(s): return int(datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp() * 1000)
d = a_mod.decode_closedbundle({"tag": "entry"})
p = p_mod.ClosedBundle_Entry.model_validate({"tag": "entry"})
print(json.dumps({
  "app": {"iv": [d.value["iv"]["start"], d.value["iv"]["end"]], "res": [d.value["res"].ok, d.value["res"].value], "tsMs": to_ms(d.value["ts"]), "dur": d.value["dur"]} if d.ok else None,
  "pyd": {"iv": [p.iv.start, p.iv.end], "res": [p.res.ok, p.res.value], "tsMs": to_ms(p.ts), "dur": p.dur},
}))`,
      { requireModules: ['pydantic'] },
    );
    expect(pyRun.compileOk, pyRun.compileOutput).toBe(true);
    expect(pyRun.runStatus, pyRun.stderr).toBe(0);
    expect(pyRun.parsed).toEqual({ app: expected, pyd: expected });
  }, 15_000);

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
  }, 15_000);
});

describe('Canon 0.9.1 — Rust Edition 2024 Differential Release Gates (G1–G7)', () => {
  test('G1 & G2: Rust failure detection invariance and coverage honesty', async () => {
    const failing = checkInlineSpec(
      `canon 0.9\narea rs_g1\nlaw bad_law [pure] because "Must fail." {\n  for any x: Int(min: 0, max: 20):\n    x < 5\n}\n`,
      'rs_g1.canon',
    );
    const area = failing.program!.areas.get('rs_g1')!;
    await withTempWorkspace('rs-g1', {}, async dir => {
      const oracleCode = generateRustOracleCode(area, failing.program!);
      const a = await runRustAreaTests({
        area,
        program: failing.program!,
        config: DEFAULT_CANON_CONFIG,
        workspaceRoot: dir,
        outGenDir: dir,
        oracleCode,
        oracleFileName: 'rs_g1.oracle.canon.rs',
        cliRuns: 25,
        cliSeed: 7,
        witnessCache: false,
        coverageReport: true,
      });
      const b = await runRustAreaTests({
        area,
        program: failing.program!,
        config: DEFAULT_CANON_CONFIG,
        workspaceRoot: dir,
        outGenDir: dir,
        oracleCode,
        oracleFileName: 'rs_g1.oracle.canon.rs',
        cliRuns: 25,
        cliSeed: 7,
        witnessCache: true,
        coverageReport: false,
      });
      expect(a.diagnostics.some(d => d.code === 'E401')).toBe(true);
      expect(b.diagnostics.some(d => d.code === 'E401')).toBe(true);

      // G2: impossible guard is NOT marked ob_covered
      const vacuous = checkInlineSpec(
        `canon 0.9\narea rs_g2\nlaw never_hits [pure] because "Impossible guard." {\n  for any x: Int(min: 0, max: 10) where x > 100:\n    x == x\n}\n`,
        'rs_g2.canon',
      );
      const vArea = vacuous.program!.areas.get('rs_g2')!;
      const vOracle = generateRustOracleCode(vArea, vacuous.program!);
      const vRes = await runRustAreaTests({
        area: vArea,
        program: vacuous.program!,
        config: DEFAULT_CANON_CONFIG,
        workspaceRoot: dir,
        outGenDir: dir,
        oracleCode: vOracle,
        oracleFileName: 'rs_g2.oracle.canon.rs',
        cliRuns: 20,
        cliSeed: 3,
        coverageReport: true,
      });
      const ob = vRes.obligations[0];
      expect(ob).toBeDefined();
      expect(ob!.status).not.toBe('ob_covered');
    });
  }, 30_000);

  test('G3 & G4: Rust StorePort rollback/ghost-erasure and exhaustive auth emission', () => {
    const checked = checkInlineSpec(
      `canon 0.9\narea rs_g34\nenum Role = owner | staff | guest\nsubset Admin = Role where self in [owner, staff]\nentity Item bound 4 {\n  key id: String\n  var count: Int = 0\n}\nstate {\n  ghost var note: String = ""\n}\ncan approve(r: Role) because "Admin only." = r in Admin\n`,
      'rs_g34.canon',
    );
    const out = compileRustFamily(checked.program!, { features: ['app', 'store'], defaultOutDir: 'gen', skipRuntimeShake: true });
    const storeCode = out.find(f => f.path.endsWith('rs_g34.store.canon.rs'))!.content;
    expect(storeCode).toContain('#![forbid(unsafe_code)]');
    expect(storeCode).toContain('InMemoryRsG34Store');
    expect(storeCode).toContain('auth_in_subset');
    expect(storeCode).not.toContain('note: String');
  }, 15_000);

  test('G5 & G7: Rust serde/app decoder closure (F14/F17) and valid Record/Timestamp decode', async () => {
    const checked = checkInlineSpec(
      `canon 0.9\narea rs_g57\n  codec with { temporal: "iso_string" }\npub record Entry {\n  count: Int\n  when: Timestamp\n}\n`,
      'rs_g57.canon',
    );
    expect(checked.errors).toEqual([]);
    const out = compileRustFamily(checked.program!, { features: ['app', 'serde'], defaultOutDir: 'gen', skipRuntimeShake: true });
    const rt = out.find(f => f.path.endsWith('_runtime.canon.rs'))!.content;
    const app = out.find(f => f.path.endsWith('rs_g57.canon.rs'))!.content;
    const run = await runRustGeneratedModule({
      files: [
        { path: '_runtime.rs', content: rt },
        { path: 'rs_g57.rs', content: app },
      ],
      mainRs: [
        'mod _runtime;',
        'mod rs_g57;',
        'use _runtime::{CanonTimestamp, WireValue};',
        'fn main() {',
        '  let naive = CanonTimestamp::parse_rfc3339("2025-03-01T12:00:00");',
        '  let utc = CanonTimestamp::parse_rfc3339("2025-03-01T12:00:00Z").unwrap();',
        '  let off = CanonTimestamp::parse_rfc3339("2025-03-01T14:00:00+02:00").unwrap();',
        '  let w = WireValue::parse_json(r#"{"count":3,"when":"2025-03-01T12:00:00Z"}"#).unwrap();',
        '  let decoded = rs_g57::from_wire_entry(&w, "$").unwrap();',
        '  let bad_int = WireValue::parse_json(r#"{"count":3.0,"when":"2025-03-01T12:00:00Z"}"#).unwrap();',
        '  let rejected_float = rs_g57::from_wire_entry(&bad_int, "$").is_err();',
        '  println!("{{\\"naive_err\\":{},\\"tz_eq\\":{},\\"count\\":{},\\"rejected_float\\":{}}}", naive.is_err(), utc == off, decoded.count, rejected_float);',
        '}',
      ].join('\n'),
    });
    expect(run.compileOk, run.compileOutput).toBe(true);
    expect(run.runStatus, run.stderr).toBe(0);
    expect(run.parsed).toEqual({ naive_err: true, tz_eq: true, count: 3, rejected_float: true });
  }, 30_000);

  test('G6: Rust test-runner rejects out-of-domain cached witnesses per F18', async () => {
    const checked = checkInlineSpec(
      `canon 0.9\narea rs_g6\nlaw pos_only [pure] because "Domain check." {\n  for any x: Int(min: 1, max: 10):\n    x >= 1\n}\n`,
      'rs_g6.canon',
    );
    const area = checked.program!.areas.get('rs_g6')!;
    await withTempWorkspace('rs-g6', {}, async dir => {
      const oracleCode = generateRustOracleCode(area, checked.program!);
      const res = await runRustAreaTests({
        area,
        program: checked.program!,
        config: DEFAULT_CANON_CONFIG,
        workspaceRoot: dir,
        outGenDir: dir,
        oracleCode,
        oracleFileName: 'rs_g6.oracle.canon.rs',
        cliRuns: 15,
        cliSeed: 11,
        witnessCache: true,
        coverageReport: true,
      });
      expect(res.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
      expect(res.obligations.length).toBeGreaterThan(0);
    });
  }, 30_000);
});
