import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { checkProgram, diffPrograms, parse, type CheckedFileInput } from '../src/core/index.ts';
import { generatePythonOracleCode } from '../src/targets/python/emitter.ts';
import { generateOracleCode } from '../src/targets/ts/emitter.ts';

import { resolvePythonBin } from './helpers/runtime-env.ts';

const ROOT = resolve(import.meta.dirname, '..');
const BIN = join(ROOT, 'src/cli/bin.ts');
const PY_BIN = resolvePythonBin({ requireModules: ['hypothesis', 'pydantic'] });

const tempDirs: string[] = [];

afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

function makeWorkspace(prefix: string, files: Record<string, string>, linkNodeModules = false): string {
  const dir = mkdtempSync(join(tmpdir(), `canon-ssw-${prefix}-`));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  if (linkNodeModules && existsSync(join(ROOT, 'node_modules'))) {
    symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'), 'dir');
  }
  return dir;
}

function runCli(cwd: string, args: string[], envExtra: Record<string, string> = {}): SpawnSyncReturns<string> {
  return spawnSync('bun', [BIN, ...args], { cwd, encoding: 'utf8', timeout: 30_000, env: { ...process.env, NO_COLOR: '1', ...envExtra } });
}

function parseProgramFromMap(files: Record<string, string>) {
  const inputs: CheckedFileInput[] = Object.entries(files).map(([file, src]) => {
    const p = parse(src, file, { checkFileName: false });
    if (p.ast === null) {
      throw new Error(`Parse failed for ${file}: ${p.diagnostics.map(d => d.message).join('; ')}`);
    }
    return { file, ast: p.ast };
  });
  return checkProgram(inputs);
}

describe('Seed stability across fragment splits and automatic failure witness emission', () => {
  test('shuffled 5-file fragment layout produces identical --seed failing trace, witness JSON, zero diff, and identical Python/TS generator order', () => {
    const adapterCode = `export const ledgerAdapter = {
  name: 'live_ledger',
  async init() {
    return { seq: 0, docs: new Map(), balance: 0n, opCount: 0n };
  },
  async step(d: any, call: any, handles: any) {
    if (call.action === 'open_doc') {
      const h = handles.created('Doc', 'doc_' + (++d.seq));
      d.docs.set(h, { active: true });
      return { action: 'open_doc', result: h };
    }
    if (call.action === 'close_doc') {
      const h = call.args.doc;
      d.docs.set(h, { active: false });
      return { action: 'close_doc', result: undefined };
    }
    if (call.action === 'credit') {
      d.balance += call.args.amount;
      d.opCount += 1n;
      // Intentional bug: drifts only after multiple credits while at least one Doc exists
      const ret = d.opCount >= 2n && d.docs.size >= 1 ? d.balance + 99n : d.balance;
      return { action: 'credit', result: ret };
    }
    return { action: call.action, result: undefined };
  },
  async query(d: any) {
    return { query: 'get_balance', result: d.balance };
  },
  async project(d: any) {
    return { entities: { Doc: d.docs }, state: { balance: d.balance, op_count: d.opCount } };
  },
};
`;

    const singleSpec = `canon 1.0
area ledger
  codec with { int: "bigint" }
  binds adapter live_ledger = "../adapter.ts"::ledgerAdapter
atom TagA { label: String }
atom TagZ { label: String }
type Amount = Int where self >= 1 and self <= 5
entity Doc bound 3 { var active: Bool }
entity AuditNote bound 2 { tag: TagZ }
state {
  balance: Int = 0
  op_count: Int = 0
}
action open_doc() -> Doc because "Creates a document." {
  let d = create Doc { active: true }
  return d
}
action close_doc(doc: Doc) because "Marks document closed." {
  requires doc.active
  doc.active := false
}
action credit(amount: Amount) -> Int because "Credits balance." {
  state.balance := state.balance + amount
  state.op_count := state.op_count + 1
  return next(state.balance)
}
query get_balance() -> Int because "Reads current balance." {
  return state.balance
}
example "ex_credit_two" because "Two credits add up." {
  step a = credit(2)
  step b = credit(3)
  expect a == 2 and b == 5
}
example "ex_open_credit" because "Open and credit." {
  step d = open_doc()
  step b = credit(1)
  expect b == 1
}
`;

    const fragFiles: Record<string, string> = {
      'specs/ledger.canon': `canon 1.0
area ledger
  codec with { int: "bigint" }
  binds adapter live_ledger = "../adapter.ts"::ledgerAdapter
`,
      'specs/ledger/01_z_types.canon': `canon 1.0
fragment area ledger
entity AuditNote bound 2 { tag: TagZ }
atom TagZ { label: String }
state {
  op_count: Int = 0
}
`,
      'specs/ledger/02_credit.canon': `canon 1.0
fragment area ledger
action credit(amount: Amount) -> Int because "Credits balance." {
  state.balance := state.balance + amount
  state.op_count := state.op_count + 1
  return next(state.balance)
}
type Amount = Int where self >= 1 and self <= 5
`,
      'specs/ledger/03_docs.canon': `canon 1.0
fragment area ledger
action close_doc(doc: Doc) because "Marks document closed." {
  requires doc.active
  doc.active := false
}
action open_doc() -> Doc because "Creates a document." {
  let d = create Doc { active: true }
  return d
}
entity Doc bound 3 { var active: Bool }
atom TagA { label: String }
state {
  balance: Int = 0
}
`,
      'specs/ledger/04_queries_examples.canon': `canon 1.0
fragment area ledger
query get_balance() -> Int because "Reads current balance." {
  return state.balance
}
example "ex_open_credit" because "Open and credit." {
  step d = open_doc()
  step b = credit(1)
  expect b == 1
}
example "ex_credit_two" because "Two credits add up." {
  step a = credit(2)
  step b = credit(3)
  expect a == 2 and b == 5
}
`,
    };

    const toml = `[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = "gen"
target = "typescript"
[verification]
fc_runs = 40
fc_seed = 1337
fc_max_steps = 8
`;

    const wsSingle = makeWorkspace(
      'seed-single',
      { 'canon.toml': toml, 'specs/ledger.canon': singleSpec, 'adapter.ts': adapterCode },
      true,
    );
    const wsFrags = makeWorkspace('seed-frags', { 'canon.toml': toml, ...fragFiles, 'adapter.ts': adapterCode }, true);

    const pSingle = parseProgramFromMap({ 'specs/ledger.canon': singleSpec });
    const pFrags = parseProgramFromMap(fragFiles);
    const diff = diffPrograms(pSingle.program, pFrags.program, 'HEAD');
    expect(diff.changed_symbols).toHaveLength(0);

    const aS = pSingle.program.areas.get('ledger')!;
    const aF = pFrags.program.areas.get('ledger')!;
    const tsS = generateOracleCode(aS, pSingle.program);
    const tsF = generateOracleCode(aF, pFrags.program);
    const sliceBetween = (s: string, a: string, b?: string): string => {
      const i = s.indexOf(a);
      const j = b !== undefined ? s.indexOf(b, i) : s.length;
      expect(i).toBeGreaterThanOrEqual(0);
      expect(j).toBeGreaterThan(i);
      return s.slice(i, j);
    };
    expect(sliceBetween(tsS, 'export interface AreaOracleState', 'export const arbitraries')).toBe(
      sliceBetween(tsF, 'export interface AreaOracleState', 'export const arbitraries'),
    );
    expect(sliceBetween(tsS, 'export function arbActionCall')).toBe(sliceBetween(tsF, 'export function arbActionCall'));
    const pyS = generatePythonOracleCode(aS, pSingle.program);
    const pyF = generatePythonOracleCode(aF, pFrags.program);
    expect(sliceBetween(pyS, '_ACTION_SPECS =')).toBe(sliceBetween(pyF, '_ACTION_SPECS ='));

    const resSingle = runCli(wsSingle, ['test', '--seed', '1337', '--runs', '40', '--json']);
    const resFrags = runCli(wsFrags, ['test', '--seed', '1337', '--runs', '40', '--json']);
    expect(resSingle.status).toBe(1);
    expect(resFrags.status).toBe(1);

    const wSinglePath = join(wsSingle, 'gen/witnesses/ledger.live_ledger.failure.witness.json');
    const wFragsPath = join(wsFrags, 'gen/witnesses/ledger.live_ledger.failure.witness.json');
    expect(existsSync(wSinglePath)).toBe(true);
    expect(existsSync(wFragsPath)).toBe(true);
    expect(readFileSync(wSinglePath, 'utf8')).toBe(readFileSync(wFragsPath, 'utf8'));

    // Cross-layout single-file replay reproduces exact same failure on fragment workspace
    const replayOnFrags = runCli(wsFrags, [
      'test',
      '--area',
      'ledger',
      '--adapter',
      'live_ledger',
      '--replay-witnesses',
      wSinglePath,
      '--runs',
      '1',
      '--json',
    ]);
    expect(replayOnFrags.status).toBe(1);
    const replayDiags = (JSON.parse(replayOnFrags.stdout) as { diagnostics: { code: string; message: string; hint?: string }[] }).diagnostics;
    expect(replayDiags.some(d => d.code === 'E506' && (d.hint?.includes('Witness ') ?? false))).toBe(true);
  }, 45_000);

  test('TS emits replayable witnesses with bigint args + choose witnesses and replays single file across buggy and fixed adapters', () => {
    const spec = `canon 1.0
area pick_game
  codec with { int: "bigint" }
  binds adapter game = "../game-ad.ts"::gameAdapter
type Pick = Int where self >= 1 and self <= 4
state {
  total: Int = 0
}
action draw(bonus: Pick) -> Int because "Adds chosen value plus bonus." {
  let p = choose s: Pick where s >= 1 and s <= 3
  let add = p + bonus
  state.total := state.total + add
  return next(state.total)
}
query read_total() -> Int because "Reads total." {
  return state.total
}
`;
    const adapter = `export const buggyMode = process.env.FIXED !== '1';
export const gameAdapter = {
  name: 'game',
  async init() { return { total: 0n }; },
  async step(d: any, call: any, handles: any) {
    if (call.action === 'draw') {
      const s = 2n;
      handles.chose('s', s);
      d.total += s + call.args.bonus;
      return { action: 'draw', result: buggyMode ? d.total + 10n : d.total };
    }
    return { action: call.action, result: undefined };
  },
  async query(d: any) {
    return { query: 'read_total', result: d.total };
  },
  async project(d: any) {
    return { entities: {}, state: { total: d.total } };
  },
};
`;
    const toml = `[project]\nspec_version = "1.0"\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "typescript"\n[verification]\nfc_runs = 6\nfc_seed = 7\nfc_max_steps = 4\n`;
    const dir = makeWorkspace('choose-ts', { 'canon.toml': toml, 'specs/pick_game.canon': spec, 'game-ad.ts': adapter }, true);

    const failRun = runCli(dir, ['test', '--json']);
    expect(failRun.status).toBe(1);
    const diags = (JSON.parse(failRun.stdout) as { diagnostics: { code: string; hint?: string }[] }).diagnostics;
    const errDiag = diags.find(d => d.code === 'E506');
    expect(errDiag?.hint).toContain('Witness saved to gen/witnesses/pick_game.game.failure.witness.json');

    const witnessRel = 'gen/witnesses/pick_game.game.failure.witness.json';
    const witnessJson = JSON.parse(readFileSync(join(dir, witnessRel), 'utf8')) as {
      area: string;
      initialState?: unknown;
      steps: { action: string; args: { bonus: { $int: string } }; witnesses?: { s: { $int: string } } }[];
    };
    expect(witnessJson.area).toBe('pick_game');
    expect(witnessJson.initialState).toBeUndefined();
    expect(witnessJson.steps.length).toBeGreaterThanOrEqual(1);
    expect(witnessJson.steps[0]!.action).toBe('draw');
    expect(witnessJson.steps[0]!.args.bonus).toHaveProperty('$int');
    expect(witnessJson.steps[0]!.witnesses?.s).toEqual({ $int: '2' });

    // Single-file replay fails on buggy adapter, passes once fixed
    const replayBuggy = runCli(dir, [
      'test',
      '--area',
      'pick_game',
      '--adapter',
      'game',
      '--replay-witnesses',
      witnessRel,
      '--runs',
      '1',
      '--json',
    ]);
    expect(replayBuggy.status).toBe(1);
    const replayFixed = runCli(dir, ['test', '--area', 'pick_game', '--adapter', 'game', '--replay-witnesses', witnessRel, '--runs', '1'], {
      FIXED: '1',
    });
    expect(replayFixed.status).toBe(0);
  }, 45_000);

  test('Python adapter failure emits CanonicalTrace witness and single-file replay fails on buggy and passes on fixed', () => {
    const spec = `canon 1.0
area py_counter
  binds adapter mem for python = "./py_ad.py"::mem_adapter
type StepInt = Int where self >= 1 and self <= 5
state {
  value: Int = 0
}
action inc(delta: StepInt) -> Int because "Increments counter." {
  state.value := state.value + delta
  return next(state.value)
}
`;
    const pyAd = `import os
class MemCounter:
    name = "mem"
    def init(self, atoms, handles, imported=None):
        return {"value": 0}
    def step(self, d, call, handles):
        d["value"] += call["args"]["delta"]
        bug = os.environ.get("FIXED") != "1"
        return {"action": "inc", "result": d["value"] + (1 if bug else 0)}
    def project(self, d, handles):
        return {"entities": {}, "state": {"value": d["value"]}}
mem_adapter = MemCounter()
`;
    const toml = `[project]\nspec_version = "1.0"\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "python"\n[targets.python]\npython = ${JSON.stringify(PY_BIN)}\n[verification]\nfc_runs = 6\nfc_seed = 42\nfc_max_steps = 4\n`;
    const dir = makeWorkspace('py-witness', { 'canon.toml': toml, 'specs/py_counter.canon': spec, 'specs/py_ad.py': pyAd });

    const failRes = runCli(dir, ['test', '--json']);
    expect(failRes.status).toBe(1);
    const diags = (JSON.parse(failRes.stdout) as { diagnostics: { code: string; hint?: string }[] }).diagnostics;
    const err = diags.find(d => d.code === 'E506');
    const rel = 'gen/witnesses/py_counter.mem.failure.witness.json';
    expect(err?.hint).toContain(`Witness saved to ${rel}`);
    expect(existsSync(join(dir, rel))).toBe(true);

    const witnessDoc = JSON.parse(readFileSync(join(dir, rel), 'utf8')) as {
      area: string;
      initialState?: unknown;
      steps: { action: string; args: { delta: { $int: string } } }[];
    };
    expect(witnessDoc.area).toBe('py_counter');
    expect(witnessDoc.initialState).toBeUndefined();
    expect(witnessDoc.steps).toHaveLength(1);
    expect(witnessDoc.steps[0]!.args.delta).toHaveProperty('$int');

    const replayBuggy = runCli(dir, ['test', '--replay-witnesses', rel, '--runs', '1', '--json']);
    expect(replayBuggy.status).toBe(1);
    const rDiags = (JSON.parse(replayBuggy.stdout) as { diagnostics: { code: string; message: string }[] }).diagnostics;
    expect(rDiags.some(d => d.code === 'E506' && d.message.startsWith("Witness '"))).toBe(true);

    const replayFixed = runCli(dir, ['test', '--replay-witnesses', rel, '--runs', '1'], { FIXED: '1' });
    expect(replayFixed.status).toBe(0);
  }, 45_000);
});
