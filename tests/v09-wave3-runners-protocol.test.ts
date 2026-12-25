import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  checkProgram,
  extractAreaLawObligations,
  parse,
  parseCanonConfig,
  witnessFileNameForObligation,
  type AreaEnv,
  type ProgramEnv,
  type SemType,
} from '../src/core/index.ts';
import { AdapterDiagnosticError } from '../src/core/adapter.ts';
import { DEFAULT_CODEC_CONFIG } from '../src/core/config-codec.ts';
import { getOrLowerArea } from '../src/core/ir/lower.ts';
import { wrapOutboundArgsWithSchemas } from '../src/targets/ts/protocol-schema-wrap.ts';
import { remapBranchOutcome } from '../src/targets/ts/concurrency-remap.ts';
import { oracleToWireValue, wireToOracleValue } from '../src/targets/ts/adapter-codec-values.ts';
import { canonValToJson, serializeSemType } from '../src/targets/python/py-payload.ts';
import { PY_RUNNER_CORE_SCRIPT } from '../src/targets/python/py-runner-core.ts';
import { generatePythonOracleCode } from '../src/targets/python/index.ts';
import { buildPythonAreaCoverageReport } from '../src/targets/python/py-witness-out.ts';
import { runPythonAreaTests } from '../src/targets/python/test-runner.ts';
import { runUnboundReachableOracleLaws } from '../src/targets/ts/law-runners-reachable.ts';
import { searchReachableLawWitness } from '../src/targets/ts/law-search-reachable.ts';
import { generateOracleCode } from '../src/targets/ts/index.ts';
import type { OracleModuleLike } from '../src/core/adapter-step.ts';

const DEFAULT_CONFIG = parseCanonConfig('');

function checkSingleSpec(src: string): { program: ProgramEnv; area: AreaEnv } {
  const full = src.trimStart().startsWith('canon ') ? src : `canon 0.9\n${src}`;
  const m = /\barea\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(full);
  const fileName = `${m?.[1] ?? 'spec'}.canon`;
  const parsed = parse(full, fileName);
  expect(parsed.diagnostics).toEqual([]);
  const checked = checkProgram([parsed.ast!]);
  const errs = checked.diagnostics.filter(d => d.severity === 'error');
  expect(errs).toEqual([]);
  const area = checked.program.areaOrder[0]!;
  return { program: checked.program, area };
}

function pyExec(code: string): { status: number; stdout: string; stderr: string } {
  const res = spawnSync('python3', ['-c', code], { encoding: 'utf8' });
  return { status: res.status ?? 1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

describe('Wave 3 P1-2: Map handle wrapping & concurrency remapping', () => {
  test('wrapOutboundArgsWithSchemas wraps [k, v] entry pairs for Map<Entity, String>', () => {
    const mapType: SemType = {
      kind: 'map',
      key: { kind: 'entity', area: 'a', name: 'Item', fields: new Map() },
      value: { kind: 'string' },
    };
    const wrapped = wrapOutboundArgsWithSchemas(
      'proto_apply',
      {
        entries: [
          ['Item#1', 'Item#1'],
          ['Item#2', 'plain'],
        ],
      },
      { entries: mapType },
      { toReal: h => `real-${h}` },
      'proto_ad',
    );
    expect(wrapped.entries).toEqual([
      [{ $handle: { kind: 'Item', id: 'real-Item#1' } }, 'Item#1'],
      [{ $handle: { kind: 'Item', id: 'real-Item#2' } }, 'plain'],
    ]);
  });

  test('remapBranchOutcome remaps entity handles inside [k, v] entry pairs', () => {
    const { area } = checkSingleSpec(`
      area map_remap
      entity Item { label: String }
      action snapshot() -> Map<Item, String> because "returns map of items" {
        return map_empty()
      }
    `);
    const outcome = {
      action: 'snapshot',
      result: [
        ['Item#1', 'Item#1'],
        ['Item#2', 'keep'],
      ],
    };
    const remapped = remapBranchOutcome(outcome, area, 'snapshot', new Map([['Item#1', 'Item#9']])) as { result: [string, string][] };
    expect(remapped.result).toEqual([
      ['Item#9', 'Item#1'],
      ['Item#2', 'keep'],
    ]);
  });
});

describe('Wave 3 P1-3: Adapter wire codecs in TS & Python', () => {
  test('TS oracleToWireValue / wireToOracleValue handle namedVariants, Decimal, Interval, and F14 duplicate Map keys', () => {
    const { program } = checkSingleSpec(`
      area codec_area
      type Money = Decimal(10, 2)
      type Span = Interval<Int>
      type Entry = credit { amount: Money, note: String } | empty
    `);
    const area = program.areaOrder[0]!;
    const moneyT = area.types.get('Money')!.semType;
    const spanT = area.types.get('Span')!.semType;
    const entryT = area.types.get('Entry')!.semType;
    const decMapT: SemType = { kind: 'map', key: moneyT, value: { kind: 'int' } };

    // Decimal
    const decOracle = { kind: 'decimal', mantissa: 1234n, scale: 2 };
    const decWire = oracleToWireValue(decOracle, moneyT, DEFAULT_CODEC_CONFIG, program);
    expect(decWire).toBe('12.34');
    expect(wireToOracleValue('12.34', moneyT, { opts: DEFAULT_CODEC_CONFIG, program })).toEqual(decOracle);
    expect(() => wireToOracleValue('12.3', moneyT, { opts: DEFAULT_CODEC_CONFIG, program })).toThrow(AdapterDiagnosticError);

    // Interval
    const ivOracle = { start: 1n, end: 5n };
    expect(oracleToWireValue(ivOracle, spanT, DEFAULT_CODEC_CONFIG, program)).toEqual({ start: 1, end: 5 });
    expect(wireToOracleValue({ start: 1, end: 5 }, spanT, { opts: DEFAULT_CODEC_CONFIG, program })).toEqual(ivOracle);
    expect(() => wireToOracleValue({ start: 9, end: 2 }, spanT, { opts: DEFAULT_CODEC_CONFIG, program })).toThrow(AdapterDiagnosticError);

    // namedVariants union
    const uOracle = { kind: 'credit', args: [decOracle, 'bonus'] };
    const uWire = oracleToWireValue(uOracle, entryT, DEFAULT_CODEC_CONFIG, program);
    expect(uWire).toEqual({ kind: 'credit', amount: '12.34', note: 'bonus' });
    expect(wireToOracleValue(uWire, entryT, { opts: DEFAULT_CODEC_CONFIG, program })).toEqual(uOracle);
    expect(() => wireToOracleValue({ kind: 'credit', amount: '12.34' }, entryT, { opts: DEFAULT_CODEC_CONFIG, program })).toThrow(
      AdapterDiagnosticError,
    );

    // F14 duplicate semantic Map key rejection
    expect(() =>
      wireToOracleValue(
        [
          ['1.00', 1n],
          ['1.00', 2n],
        ],
        decMapT,
        { opts: DEFAULT_CODEC_CONFIG, program },
      ),
    ).toThrow(AdapterDiagnosticError);
  });

  test('Python serializeSemType & _to_wire/_from_wire handle namedVariants, Decimal, Interval, and F14 duplicate Map keys', () => {
    const { area } = checkSingleSpec(`
      area py_codec
      type Money = Decimal(10, 2)
      type Span = Interval<Int>
      type Entry = credit { amount: Money, note: String } | empty
    `);
    const entrySer = serializeSemType(area.types.get('Entry')!.semType);
    expect(entrySer.namedVariants).toBeDefined();
    const moneySer = serializeSemType(area.types.get('Money')!.semType);
    const spanSer = serializeSemType(area.types.get('Span')!.semType);
    const mapSer = serializeSemType({ kind: 'map', key: area.types.get('Money')!.semType, value: { kind: 'int' } });

    const pyCode = `
${PY_RUNNER_CORE_SCRIPT}
from decimal import Decimal
class _FakeOracle:
    class CanonVariant:
        def __init__(self, kind, args=()):
            self.kind = kind
            self.args = tuple(args)
    @staticmethod
    def canon_eq(a, b): return a == b
    @staticmethod
    def canon_compare(a, b): return -1 if a < b else (1 if a > b else 0)
    @staticmethod
    def canon_sort_entries(ps): return tuple(sorted(ps, key=lambda kv: kv[0]))
    @staticmethod
    def _canon_dec_from_mantissa(m, s): return Decimal(m) / (Decimal(10) ** s)
    @staticmethod
    def interval_of(a, b): return {"start": a, "end": b}

om = _FakeOracle()
money_t = ${JSON.stringify(moneySer)}
span_t = ${JSON.stringify(spanSer)}
entry_t = ${JSON.stringify(entrySer)}
map_t = ${JSON.stringify(mapSer)}

d = _from_wire("12.34", money_t, {}, om)
assert d == Decimal("12.34"), d
assert _to_wire(d, money_t, {}) == "12.34"

iv = _from_wire({"start": 1, "end": 5}, span_t, {}, om)
assert iv == {"start": 1, "end": 5}
assert _to_wire(iv, span_t, {}) == {"start": 1, "end": 5}
try:
    _from_wire({"start": 6, "end": 2}, span_t, {}, om)
    raise AssertionError("expected reversed interval error")
except _WireDecodeError:
    pass

u = _from_wire({"kind": "credit", "amount": "12.34", "note": "hi"}, entry_t, {}, om)
assert u.kind == "credit" and u.args == (Decimal("12.34"), "hi")
assert _to_wire(u, entry_t, {}) == {"kind": "credit", "amount": "12.34", "note": "hi"}

try:
    _from_wire([["1.00", 1], ["1.00", 2]], map_t, {}, om)
    raise AssertionError("expected duplicate map key error")
except _WireDecodeError:
    pass
print("OK")
`;
    const res = pyExec(pyCode);
    expect(res.stderr).toBe('');
    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toBe('OK');
  });
});

describe('Wave 3 P1-4: Seed serialization, hydrate seeding, and BFS min-heap', () => {
  test('canonValToJson preserves $int for bigints and boxed Option<Option<Int>> tags', () => {
    const big = canonValToJson({ kind: 'int', value: 9007199254740993n }, { kind: 'int' });
    expect(big).toEqual({ $int: '9007199254740993' });

    const optOptT: SemType = { kind: 'option', elem: { kind: 'option', elem: { kind: 'int' } } };
    expect(canonValToJson({ kind: 'option', value: null }, optOptT)).toEqual({ tag: 'none' });
    expect(canonValToJson({ kind: 'option', value: { kind: 'option', value: null } }, optOptT)).toEqual({ tag: 'some', value: null });
    expect(canonValToJson({ kind: 'option', value: { kind: 'option', value: { kind: 'int', value: 7n } } }, optOptT)).toEqual({
      tag: 'some',
      value: { $int: '7' },
    });
  });

  test('TS runUnboundReachableOracleLaws & searchReachableLawWitness (min-heap) hit given-seeded reachable law', async () => {
    const { program, area } = checkSingleSpec(`
      area hydrate_seed
      state { var level: Int = 0 }
      action bump() because "increments level" {
        state.level := state.level + 1
      }
      example "from_high" because "starts at level 50" {
        given state.level = 50
        step bump()
        expect state.level == 51
      }
      law high_level_grows [reachable] because "high levels grow by 1" {
        for any step:
          state.level >= 50 implies next(state.level) == state.level + 1
      }
    `);
    const dir = mkdtempSync(join(tmpdir(), 'canon-w3-ts-'));
    try {
      symlinkSync(resolve(import.meta.dirname, '..', 'node_modules'), join(dir, 'node_modules'));
      const oraclePath = join(dir, 'oracle.ts');
      writeFileSync(oraclePath, generateOracleCode(area, program), 'utf8');
      const oracle = (await import(oraclePath)) as OracleModuleLike;
      const hits: Record<string, number> = {};
      const diagnostics: import('../src/core/diagnostics.ts').Diagnostic[] = [];
      const crashes: string[] = [];
      runUnboundReachableOracleLaws({
        ctx: { area, program, config: DEFAULT_CONFIG, oracle, oraclePath, boundAdapters: [], workspaceRoot: dir, outGenDir: dir },
        hits,
        numRuns: 4,
        seed: 7,
        diagnostics,
        crashes,
        addTestRun: () => {},
      });
      expect(crashes).toEqual([]);
      expect(diagnostics).toEqual([]);
      expect(hits['high_level_grows']).toBeGreaterThan(0);

      // Also verify searchReachableLawWitness (min-heap BFS) finds the witness
      const irArea = getOrLowerArea(area, program);
      const irLaw = irArea.laws.find(l => l.name === 'high_level_grows')!;
      const plan = extractAreaLawObligations(area, program).find(o => o.law === 'high_level_grows')!.plan;
      const res = searchReachableLawWitness({
        irLaw,
        plan,
        irArea,
        area,
        program,
        oracle,
        seed: 7,
        maxDepth: 4,
        maxNodes: 32,
        allowEnv: true,
        supportsHydrate: true,
        allowConstructed: true,
      });
      expect(res.status).toBe('hit_ok');
      expect(res.guardHits).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Python runner replays given/hydrateTraces on unbound [reachable] laws and adapters with hydrate()', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-w3-py-hyd-'));
    try {
      writeFileSync(
        join(dir, 'ad.py'),
        `class Ad:
    name = "py_ad"
    def init(self, atoms, handles):
        return {"level": 0}
    def hydrate(self, world, handles):
        return {"level": world.state["level"]}
    def step(self, d, call, handles):
        if call["action"] == "bump":
            d["level"] += 1
            return None
        return None
    def project(self, d, handles):
        return {"entities": {}, "state": {"level": d["level"]}}
py_adapter = Ad()
`,
        'utf8',
      );
      const src = `
        canon 0.9
        area py_hyd binds adapter py_ad for python = "./ad.py"::py_adapter
        state { var level: Int = 0 }
        action bump() because "increments level" {
          state.level := state.level + 1
        }
        example "from_high" because "starts at level 50" {
          given state.level = 50
          step bump()
          expect state.level == 51
        }
        law high_level_grows [reachable] because "high levels grow by 1" {
          for any step:
            state.level >= 50 implies next(state.level) == state.level + 1
        }
      `;
      const specFile = join(dir, 'py_hyd.canon');
      writeFileSync(specFile, src, 'utf8');
      const parsed = parse(src, specFile);
      expect(parsed.diagnostics).toEqual([]);
      const checked = checkProgram([parsed.ast!]);
      const area = checked.program.areaOrder[0]!;
      const oracleCode = generatePythonOracleCode(area, checked.program);
      const res = await runPythonAreaTests({
        area,
        program: checked.program,
        config: { ...DEFAULT_CONFIG, verification: { ...DEFAULT_CONFIG.verification, fc_runs: 4, fc_max_steps: 4 } },
        oracleCode,
        oracleFileName: 'py_hyd.py',
        workspaceRoot: dir,
        outGenDir: join(dir, 'gen'),
        cliRuns: 4,
        cliSeed: 7,
      });
      expect(res.crashes).toEqual([]);
      expect(res.diagnostics).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Wave 3 P1-5: 1-indexed Python handles, valid sample_valid_world, and Python decodeWitness', () => {
  test('Python compiled oracle initializes next_id to 1 and sample_valid_world enforces key/unique/acyclic/invariants', () => {
    const { program, area } = checkSingleSpec(`
      area wf_area
      type Code = Int where self >= 1 and self <= 4
      entity Node bound 4 {
        key code: Code
        var parent: Node? = none
        acyclic parent (max_hops: 3)
      }
      state { var total: Int = 0 }
      invariant non_neg because "total is non-negative" { state.total >= 0 }
      action make_node(c: Code) -> Node because "creates a node" {
        let n = create Node { code: c, parent: none }
        state.total := state.total + 1
        return n
      }
    `);
    const pyOracle = generatePythonOracleCode(area, program);
    const dir = mkdtempSync(join(tmpdir(), 'canon-w3-py-wf-'));
    try {
      writeFileSync(join(dir, 'wf_oracle.py'), pyOracle, 'utf8');
      const res = pyExec(`
import sys
sys.path.insert(0, ${JSON.stringify(dir)})
import wf_oracle as om

s0 = om.create_initial_state()
assert s0.next_id["Node"] == 1, s0.next_id
sr = om.step_action(s0, om.ActionCall("make_node", {"c": 1}))
assert sr.outcome.result == "Node#1", sr.outcome
assert "Node#1" in sr.next_state.entities["Node"]

for seed in range(1, 25):
    w = om.sample_valid_world(om._LcgRng(seed))
    assert w.state["total"] >= 0
    rows = list(w.entities["Node"].values())
    codes = [r.code for r in rows]
    assert len(codes) == len(set(codes)), f"duplicate key in {codes}"
    for h, r in w.entities["Node"].items():
        vis = {h}
        cur = r.parent
        hops = 0
        while cur is not None:
            hops += 1
            assert cur not in vis and hops <= 3, "cycle or max_hops exceeded"
            vis.add(cur)
            cur = w.entities["Node"][cur].parent if cur in w.entities["Node"] else None
print("OK")
`);
      expect(res.stderr).toBe('');
      expect(res.status).toBe(0);
      expect(res.stdout.trim()).toBe('OK');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('buildPythonAreaCoverageReport rejects out-of-domain cached pure witness via Core decodeWitness', () => {
    const { program, area } = checkSingleSpec(`
      area py_wit
      type Small = Int where self >= 1 and self <= 10
      law small_pos [pure] because "small values are positive" {
        for any x: Small:
          x > 0 implies x >= 1
      }
    `);
    const dir = mkdtempSync(join(tmpdir(), 'canon-w3-py-wit-'));
    try {
      const cacheDir = join(dir, 'cache');
      mkdirSync(cacheDir, { recursive: true });
      const obs = extractAreaLawObligations(area, program);
      expect(obs.length).toBe(1);
      const ob = obs[0]!;
      // Write a witness whose fingerprint matches, but whose pureArgs [999] violates Small (1..10)
      const badWitness = {
        version: 1,
        kind: 'coverage',
        obligationId: ob.id,
        area: ob.area,
        law: ob.law,
        mode: ob.mode,
        stateOrigin: 'constructed',
        guardFingerprint: ob.guardFingerprint,
        seed: 1,
        pureArgs: [999],
      };
      writeFileSync(join(cacheDir, witnessFileNameForObligation(ob.id)), JSON.stringify(badWitness), 'utf8');

      const res = buildPythonAreaCoverageReport({
        area,
        program,
        workspaceRoot: dir,
        witnessCacheDir: cacheDir,
        lawHits: [{ law: 'small_pos', context: 'model_only', hits: 1, runs: 10 }],
      });
      expect(res.cacheHits).toBe(0);
      expect(res.staleCacheCount).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
