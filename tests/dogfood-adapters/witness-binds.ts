import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { collectWitnessFiles } from '../../src/cli/witness-loader.ts';
import { createMemoProbe, resolvePythonExec, ROOT, runAsyncProbe, withTempWorkspace } from './probe-helpers.ts';

export const liveWitnessInput = createMemoProbe<string, string>((kind: string): string => {
  const validJson = JSON.stringify({ area: 'counter', steps: [{ action: 'inc', args: {} }] });
  return withTempWorkspace('win-in', {}, dir => {
    if (kind === 'single_json_file') {
      const p = join(dir, 'one.witness.json');
      writeFileSync(p, validJson, 'utf8');
      const res = collectWitnessFiles(p);
      return 'witnesses' in res && res.witnesses.length === 1 ? 'load_ok' : 'reject_usage';
    }
    if (kind === 'directory_with_json') {
      const sub = join(dir, 'wdir');
      mkdirSync(sub, { recursive: true });
      writeFileSync(join(sub, 'a.witness.json'), validJson, 'utf8');
      const res = collectWitnessFiles(sub);
      return 'witnesses' in res && res.witnesses.length === 1 ? 'load_ok' : 'reject_usage';
    }
    if (kind === 'empty_directory') {
      const sub = join(dir, 'empty');
      mkdirSync(sub, { recursive: true });
      const res = collectWitnessFiles(sub);
      return 'witnesses' in res && res.witnesses.length === 0 ? 'reject_empty_e506' : 'reject_usage';
    }
    if (kind === 'missing_path') {
      const res = collectWitnessFiles(join(dir, 'nope.json'));
      return 'error' in res ? 'reject_usage' : 'load_ok';
    }
    if (kind === 'invalid_json_file') {
      const p = join(dir, 'bad.json');
      writeFileSync(p, '{bad json', 'utf8');
      const res = collectWitnessFiles(p);
      return 'error' in res ? 'reject_usage' : 'load_ok';
    }
    return 'reject_usage';
  });
});

let initStrategyCache: Map<string, string> | null = null;

function ensureInitStrategyCache(): Map<string, string> {
  if (initStrategyCache !== null) return initStrategyCache;
  const coreImport = JSON.stringify(join(ROOT, 'src', 'core', 'index.ts'));
  const loaderImport = JSON.stringify(join(ROOT, 'src', 'targets', 'ts', 'oracle-loader.ts'));
  const results = withTempWorkspace(
    'win-init-all',
    {},
    dir =>
      runAsyncProbe<Record<string, string>>(
        dir,
        `import { checkProgram, parse, parseCanonicalTraceJson, replayCanonicalTrace } from ${coreImport};
import { writeAndLoadAreaOracle } from ${loaderImport};
import { join } from 'node:path';
const depSrc = 'canon 1.0\\narea dep\\nstate { d: Int = 0 }\\n';
const mainSrc = \`canon 1.0
area main_w
  reads dep
atom Tag { v: Int }
entity Box bound 2 { n: Int }
state { c: Int = 0 }
action noop() because "Noop action." { state.c := state.c }
\`;
const pDep = parse(depSrc, 'dep.canon', { checkFileName: false }).ast!;
const pMain = parse(mainSrc, 'main_w.canon', { checkFileName: false }).ast!;
const chk = checkProgram([{ file: 'dep.canon', ast: pDep }, { file: 'main_w.canon', ast: pMain }]);
const area = chk.program.areas.get('main_w')!;
const { oracle } = await writeAndLoadAreaOracle(area, chk.program, join(${JSON.stringify(dir)}, 'gen'));
const out: Record<string, string> = {};
for (let mask = 0; mask < 32; mask++) {
  const hasInit = (mask & 1) !== 0;
  const hasEnts = (mask & 2) !== 0;
  const hasAtom = (mask & 4) !== 0;
  const hasImp = (mask & 8) !== 0;
  const hasHyd = (mask & 16) !== 0;
  const traceObj: Record<string, unknown> = { area: 'main_w', steps: [] };
  if (hasInit) traceObj.initialState = { state: { c: { $int: '1' } } };
  if (hasEnts) traceObj.initialState = { ...(traceObj.initialState as object ?? {}), entities: { Box: { 'Box#1': { n: { $int: '1' } } } } };
  if (hasAtom) traceObj.atomFields = { Tag: { 'Tag#1': { v: { $int: '2' } } } };
  if (hasImp) traceObj.imported = { dep: { state: { d: { $int: '3' } } } };
  let mode = 'none';
  const adapter: any = {
    name: 'probe_ad',
    async init() { mode = 'use_init'; return {}; },
    async step() { return undefined; },
  };
  if (hasHyd) {
    adapter.hydrate = async (s: any, h: any) => {
      mode = 'use_hydrate';
      for (const k of s.entities.Box.keys()) h.bind(k, 'real_' + k);
      return {};
    };
  }
  const trace = parseCanonicalTraceJson(JSON.stringify(traceObj), 'w.json');
  const rep = await replayCanonicalTrace({ trace, filePath: 'w.json', area, oracle, adapter });
  out[\`\${hasInit}|\${hasEnts}|\${hasAtom}|\${hasImp}|\${hasHyd}\`] =
    rep.diagnostics.some((d) => d.code === 'E510') ? 'reject_e510' : mode;
}
console.log(JSON.stringify(out));`,
      ),
    true,
  );
  initStrategyCache = new Map(Object.entries(results));
  return initStrategyCache;
}

export function liveWitnessInitStrategy(
  hasInitState: boolean,
  hasLiveEntities: boolean,
  hasAtomFields: boolean,
  hasImported: boolean,
  hasHydrate: boolean,
): string {
  const key = `${hasInitState}|${hasLiveEntities}|${hasAtomFields}|${hasImported}|${hasHydrate}`;
  return ensureInitStrategyCache().get(key) ?? 'reject_e510';
}

const TS_CASES_SPEC = `canon 1.0
area witness_probe
  codec with { int: "bigint" }
  binds adapter buggy = "./ad.ts"::buggyAdapter
type SmallDelta = Int where self >= 1 and self <= 5
entity Item bound 3 { val: SmallDelta }
state { count: Int = 0 }
action bump(delta: SmallDelta) -> Int because "Bumps count." {
  state.count := state.count + delta
  return next(state.count)
}
action mk(v: SmallDelta) -> Item because "Creates item." {
  let it = create Item { val: v }
  return it
}
query get_count() -> Int because "Reads count." { return state.count }
law nonneg [any] because "Count stays nonnegative." { state.count >= 0 }
`;

const TS_CASES_AD = `export const mode = process.env.CASE_MODE ?? 'ts_outcome_e506';
export const buggyAdapter = {
  name: 'buggy',
  async init() { return { count: 0n, items: new Map(), seq: 0 }; },
  async step(d: any, call: any, handles: any) {
    if (call.action === 'bump') {
      d.count += call.args.delta;
      const res = mode === 'ts_outcome_e506' ? d.count + 1n : d.count;
      return { action: 'bump', result: res };
    }
    if (call.action === 'mk') {
      if (mode === 'ts_handle_e509') return { action: 'mk', result: 'Item#1' };
      const id = 'id_' + (++d.seq);
      const h = handles.created('Item', id);
      d.items.set(h, { val: call.args.v });
      return { action: 'mk', result: h };
    }
    return { action: call.action, result: undefined };
  },
  async query(d: any) {
    const res = mode === 'ts_query_e506' ? d.count + 99n : d.count;
    return { query: 'get_count', result: res };
  },
  async project(d: any) {
    return {
      entities: { Item: d.items },
      state: { count: mode === 'ts_projection_e506' ? d.count + 7n : d.count },
    };
  },
};
`;

const PY_CASE_SPEC = `canon 1.0
area py_witness_probe
  binds adapter buggy for python = "./py_ad.py"::buggy_adapter
state { count: Int = 0 }
action bump(delta: Int) -> Int because "Bumps count." {
  requires delta >= 1 and delta <= 5
  state.count := state.count + delta
  return state.count
}
`;

const PY_CASE_AD = `class BuggyPy:
    name = "buggy"
    def init(self, atoms, handles, imported=None):
        return {"count": 0}
    def step(self, d, call, handles):
        d["count"] += call["args"]["delta"]
        return d["count"] + 1
buggy_adapter = BuggyPy()
`;

export const liveFailureWitnessRoundtrip = createMemoProbe<string, string>((c: string): string => {
  if (c === 'py_outcome_e506') {
    const pyExec = resolvePythonExec();
    return withTempWorkspace(
      'fw-py',
      {
        'canon.toml': `[project]\nspec_version = "1.0"\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "python"\n[targets.python]\npython = ${JSON.stringify(pyExec)}\n[verification]\nfc_runs = 6\nfc_seed = 42\nfc_max_steps = 4\n`,
        'specs/py_witness_probe.canon': PY_CASE_SPEC,
        'specs/py_ad.py': PY_CASE_AD,
      },
      dir => {
        const runPyCli = (args: string[]) =>
          spawnSync('bun', [join(ROOT, 'src', 'cli', 'bin.ts'), ...args], {
            cwd: dir,
            encoding: 'utf8',
            env: { ...process.env, NO_COLOR: '1' },
          });
        const failRes = runPyCli(['test', '--json']);
        if (failRes.status !== 1) return 'witness_failed';
        const diags = (JSON.parse(failRes.stdout) as { diagnostics: { code: string; hint?: string }[] }).diagnostics;
        const d = diags.find(x => x.code === 'E506');
        const m = d?.hint?.match(/Witness saved to ([^\s)]+)/);
        if (!m) return 'witness_failed';
        const replayRes = runPyCli(['test', '--replay-witnesses', m[1]!, '--runs', '1', '--json']);
        if (replayRes.status !== 1) return 'witness_failed';
        const rDiags = (JSON.parse(replayRes.stdout) as { diagnostics: { code: string; message: string }[] }).diagnostics;
        const hasWitnessFail = rDiags.some(x => x.code === 'E506' && x.message.startsWith("Witness '"));
        return hasWitnessFail ? 'witness_reproduces_failure' : 'witness_failed';
      },
    );
  }

  const spec =
    c === 'ts_initial_law_e506'
      ? `canon 1.0\narea witness_probe\n  binds adapter buggy = "./ad.ts"::buggyAdapter\nstate { count: Int = -1 }\nlaw nonneg [reachable on buggy] because "Must be nonneg." { state.count >= 0 }\n`
      : TS_CASES_SPEC;

  return withTempWorkspace(
    `fw-${c}`,
    {
      'canon.toml': `[project]\nspec_version = "1.0"\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "typescript"\n[verification]\nfc_runs = 8\nfc_seed = 42\nfc_max_steps = 5\n`,
      'specs/witness_probe.canon': spec,
      'specs/ad.ts': TS_CASES_AD,
    },
    dir => {
      const runWithEnv = (args: string[]) =>
        spawnSync('bun', [join(ROOT, 'src', 'cli', 'bin.ts'), ...args], {
          cwd: dir,
          encoding: 'utf8',
          env: { ...process.env, NO_COLOR: '1', CASE_MODE: c },
        });
      const r1 = runWithEnv(['test', '--json']);
      if (r1.status !== 1) return 'witness_failed';
      const diags = (JSON.parse(r1.stdout) as { diagnostics: { code: string; hint?: string }[] }).diagnostics;
      const expectedCode = c === 'ts_handle_e509' ? 'E509' : 'E506';
      const d =
        diags.find(x => x.code === expectedCode && (x.hint?.includes('Witness saved to ') ?? false)) ??
        diags.find(x => x.code === expectedCode);
      const m = d?.hint?.match(/Witness saved to ([^\s)]+)/);
      if (!m) return 'witness_failed';
      const r2 = runWithEnv(['test', '--replay-witnesses', m[1]!, '--runs', '1', '--json']);
      if (r2.status !== 1) return 'witness_failed';
      const rDiags = (JSON.parse(r2.stdout) as { diagnostics: { code: string; message: string; hint?: string }[] }).diagnostics;
      const hasWitnessFail = rDiags.some(
        x => x.code === expectedCode && (x.message.startsWith('Witness "') || (x.hint?.startsWith('Witness "') ?? false)),
      );
      return hasWitnessFail ? 'witness_reproduces_failure' : 'witness_failed';
    },
    true,
  );
});
