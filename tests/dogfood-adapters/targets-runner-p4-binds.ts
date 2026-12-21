import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseCanonicalTraceJson } from '../../src/core/index.ts';
import { runAsyncProbe, runCanonCli, withTempWorkspace } from './probe-helpers.ts';
import { RUNNER_IMPORTS, runnerJsonDiags } from './targets-runner-p1-binds.ts';

export function evalTsRunnerPart4(c: string): boolean | undefined {
  const { coreImport, loaderImport, lawImport, concImport, testRunnerImport } = RUNNER_IMPORTS;
  switch (c) {
    case 'law_runners_schema_pure_any_and_e510': {
      const spec = `canon 0.8
area pure_any_area
  codec with { field_case: "camel", option: "undefined", int: "number" }
  binds schema Entry = "./bindings.ts"::entryZodSchema
  binds schema StdItem = "./bindings.ts"::itemStdSchema
  binds fn scale_score(x: Int) -> Int = "./bindings.ts"::scaleScore
  binds adapter good_ad = "./bindings.ts"::goodAdapter
  binds adapter stub_ad = "./bindings.ts"::stubAdapter
record Entry { user_score: Int, note: String? }
record StdItem { code_val: Int }
state { count: Int = 0 }
action bump(delta: Int) -> Int because "Bumps." {
  requires delta >= 0
  state.count := state.count + delta
  return state.count
}
law ext_pure_ok [pure] because "Doubles." { for any x: Int: x > 0 implies scale_score(x) == x * 2 }
law vacuous_cond [pure] because "Vacuous." { for any x: Bool: (x and not x) implies scale_score(1) == 2 }
law any_state_ok [any] because "Nonneg." { state.count >= 0 }
law mono_step_good [any on good_ad] because "Mono." { for any step(d: Int) -> r: next(state.count) >= state.count }
law stub_requires_hydrate [any on stub_ad] because "Needs hydrate." { state.count >= 0 }
`;
      const bindings = `export const entryZodSchema = {
  safeParse(v: any) { return v && typeof v === 'object' && typeof v.userScore === 'number' && Number.isInteger(v.userScore) && (v.note === undefined || typeof v.note === 'string') ? { success: true, data: v } : { success: false, error: { message: 'bad' } }; },
};
export const itemStdSchema = {
  '~standard': { version: 1, vendor: 'test', validate(v: any) { return v && typeof v === 'object' && typeof v.codeVal === 'number' ? { value: v } : { issues: [{ message: 'bad' }] }; } },
};
export function scaleScore(n: number) { return n * 2; }
export const goodAdapter = {
  name: 'good_ad',
  async init() { return { count: 0n }; },
  async hydrate(s: any) { return { count: s.state.count }; },
  async project(d: any) { return { entities: {}, state: { count: d.count } }; },
  async step(d: any, call: any) { const pre = d.count; d.count += call.args.delta; return { action: 'bump', result: pre }; },
};
export const stubAdapter = { name: 'stub_ad', async init() { return {}; }, async step() { return 0n; } };
`;
      const badBindings = bindings
        .replace(`typeof v.userScore === 'number'`, `typeof v.wrongField === 'string'`)
        .replace('return n * 2;', 'return n + 1;')
        .replace('d.count += call.args.delta;', 'd.count -= call.args.delta;');
      const missSpec = `canon 0.8\narea missing_schema_area\n  binds schema Item = "./missing.ts"::itemSchema\nrecord Item { id: Int }\n`;
      return withTempWorkspace(
        'laws-7d',
        { 'pure_any_area.canon': spec, 'bindings.ts': bindings },
        dir =>
          runAsyncProbe<{ ok: boolean }>(
            dir,
            `import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parse, checkProgram, DEFAULT_CANON_CONFIG } from ${coreImport};
import { loadAreaBoundAdapters, writeAndLoadAreaOracle } from ${loaderImport};
import { runAreaLawTests } from ${lawImport};
async function runDir(sub: string, file: string, src: string, b?: string) {
  const wd = join(${JSON.stringify(dir)}, sub);
  mkdirSync(wd, { recursive: true });
  writeFileSync(join(wd, file), src, 'utf8');
  if (b !== undefined) writeFileSync(join(wd, 'bindings.ts'), b, 'utf8');
  const chk = checkProgram([{ file, ast: parse(src, file, { checkFileName: false }).ast! }]);
  const area = chk.program.areaOrder[0]!;
  const loaded = await loadAreaBoundAdapters(area, wd, 'tsconfig.json');
  const { oracle, oraclePath } = await writeAndLoadAreaOracle(area, chk.program, join(wd, 'gen'));
  return runAreaLawTests({ area, program: chk.program, config: DEFAULT_CANON_CONFIG, workspaceRoot: wd, oracle, oraclePath, cliRuns: 8, boundAdapters: loaded.adapters });
}
const s1 = await runDir('ok', 'pure_any_area.canon', ${JSON.stringify(spec)}, ${JSON.stringify(bindings)});
const s2 = await runDir('bad', 'pure_any_area.canon', ${JSON.stringify(spec)}, ${JSON.stringify(badBindings)});
const s3 = await runDir('miss', 'missing_schema_area.canon', ${JSON.stringify(missSpec)});
const ok =
  s1.crashes.length === 0 &&
  s1.diagnostics.some((d) => d.code === 'W406' && d.message.includes('vacuous_cond')) &&
  s1.diagnostics.some((d) => d.code === 'E510' && d.message.includes('stub_requires_hydrate')) &&
  s1.diagnostics.filter((d) => d.code === 'E501' || d.code === 'E502' || d.code === 'E506').length === 0 &&
  s2.diagnostics.some((d) => d.code === 'E502') &&
  s2.diagnostics.some((d) => d.code === 'E506' && d.message.includes('ext_pure_ok')) &&
  s2.diagnostics.some((d) => d.code === 'E506' && d.message.includes('good_ad')) &&
  s3.diagnostics.some((d) => d.code === 'E501');
console.log(JSON.stringify({ ok }));`,
          ).ok,
        true,
      );
    }

    case 'ts_concurrency_safe_racy_empty_and_typed': {
      const bankSpec = `canon 0.8
area conc_bank
  binds adapter no_hyd = "./bank-adapters.ts"::noHydrateAdapter
  binds adapter safe_bank = "./bank-adapters.ts"::safeBankAdapter
  binds adapter racy_bank = "./bank-adapters.ts"::racyBankAdapter
entity Bucket bound 3 { var units: Int }
type SmallInt = Int where self >= 1 and self <= 5
state { reserved: Int = 0 }
action open_bucket() -> Bucket because "Opens." {
  let b = create Bucket { units: 5 }
  return b
}
action reserve(b: Bucket, n: SmallInt) -> Bool because "Reserves." {
  let can_take = b.units >= n
  if can_take {
    b.units := b.units - n
    state.reserved := state.reserved + n
  }
  return can_take
}
`;
      const bankAd = `export const noHydrateAdapter = { name: 'no_hyd', async init() { return {}; }, async step() { return true; } };
function mkBank(name: string, racy: boolean) {
  return {
    name,
    async init() { return { seq: 0, buckets: new Map(), reserved: 0, lock: Promise.resolve() }; },
    async hydrate(s: any, handles: any) {
      const buckets = new Map(); let maxSeq = 0;
      for (const [h, row] of s.entities.Bucket.entries()) { const rid = 'b-' + h; handles.bind(h, rid); buckets.set(rid, row.units); maxSeq++; }
      return { seq: maxSeq, buckets, reserved: s.state.reserved, lock: Promise.resolve() };
    },
    async project(drv: any, handles: any) {
      const Bucket = new Map(); for (const [rid, units] of drv.buckets.entries()) Bucket.set(handles.toSpec('Bucket', rid), { units });
      return { entities: { Bucket }, state: { reserved: drv.reserved } };
    },
    async step(drv: any, call: any, handles: any) {
      const exec = async () => {
        if (call.action === 'open_bucket') { const rid = 'b-' + (++drv.seq) + '-' + Math.random().toString(36).slice(2, 6); drv.buckets.set(rid, 5); return { action: 'open_bucket', result: handles.created('Bucket', rid) }; }
        if (call.action === 'reserve') {
          const rid = handles.toReal(call.args.b); const n = call.args.n; const avail = drv.buckets.get(rid) ?? 0;
          if (racy) await Promise.resolve();
          if (avail >= n) { drv.buckets.set(rid, avail - n); drv.reserved += n; return { action: 'reserve', result: true }; }
          return { action: 'reserve', result: false };
        }
        throw new Error('Unknown ' + call.action);
      };
      if (racy) return exec();
      const next = drv.lock.then(exec, exec);
      drv.lock = next.then(() => undefined, () => undefined);
      return next;
    },
  };
}
export const safeBankAdapter = mkBank('safe_bank', false);
export const racyBankAdapter = mkBank('racy_bank', true);
`;
      const emptySpec = `canon 0.8\narea ts_empty\n  binds adapter ad = "./ad.ts"::ad\nstate { claimed: Bool = false }\naction claim() -> Bool because "One-shot." {\n  requires not state.claimed\n  state.claimed := true\n  return true\n}\n`;
      const typedSpec = `canon 0.8\narea ts_typed\n  binds adapter safe_str = "./ad.ts"::safeStr\nentity Bucket bound 3 { var label: String }\naction open_literal() -> List<String> because "Returns literals." {\n  let b = create Bucket { label: "x" }\n  return ["Bucket#1", "ok"]\n}\n`;
      return withTempWorkspace(
        'conc-7e',
        {
          'canon.toml': '[project]\nspecs_dir = "specs"\ngen_dir = "gen"\n\n[verification]\nfc_runs = 4\nfc_max_steps = 3\n',
          'specs/conc_bank.canon': bankSpec.replaceAll('./bank-adapters.ts', '../bank-adapters.ts'),
          'bank-adapters.ts': bankAd,
        },
        dir => {
          const probe = runAsyncProbe<{ ok: boolean }>(
            dir,
            `import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse, checkProgram, DEFAULT_CANON_CONFIG } from ${coreImport};
import { loadAreaBoundAdapters, writeAndLoadAreaOracle } from ${loaderImport};
import { runConcurrencyTests } from ${concImport};
async function setup(sub: string, file: string, src: string, files: Record<string, string>, extraCfg: any = {}) {
  const wd = join(${JSON.stringify(dir)}, sub);
  mkdirSync(wd, { recursive: true });
  writeFileSync(join(wd, file), src, 'utf8');
  for (const [k, v] of Object.entries(files)) writeFileSync(join(wd, k), v, 'utf8');
  const chk = checkProgram([{ file, ast: parse(src, file, { checkFileName: false }).ast! }]);
  const area = chk.program.areaOrder[0]!;
  const cfg = { ...DEFAULT_CANON_CONFIG, ...extraCfg };
  const loaded = await loadAreaBoundAdapters(area, wd, 'tsconfig.json', undefined, undefined, { config: cfg, program: chk.program });
  const { oracle, oraclePath } = await writeAndLoadAreaOracle(area, chk.program, join(wd, 'gen'));
  return { area, program: chk.program, config: cfg, workspaceRoot: wd, oracle, oraclePath, boundAdapters: loaded.adapters };
}
const bCtx = await setup('bank', 'conc_bank.canon', ${JSON.stringify(bankSpec)}, { 'bank-adapters.ts': ${JSON.stringify(bankAd)} }, {
  verification: { ...DEFAULT_CANON_CONFIG.verification, fc_runs: 6, fc_max_steps: 3, adapters: { racy_bank: { fc_runs: 6, concurrency_trials: 4 }, safe_bank: { fc_runs: 6, concurrency_trials: 3 } } },
});
const noHyd = await runConcurrencyTests(bCtx, bCtx.boundAdapters.find((b) => b.specName === 'no_hyd')!);
const safeRes = await runConcurrencyTests(bCtx, bCtx.boundAdapters.find((b) => b.specName === 'safe_bank')!);
const racyRes = await runConcurrencyTests(bCtx, bCtx.boundAdapters.find((b) => b.specName === 'racy_bank')!);

const eCtx = await setup('empty', 'ts_empty.canon', ${JSON.stringify(emptySpec)}, {
  'ad.ts': 'export const ad = { name: "ad", async init() { return { claimed: false }; }, async hydrate(s: any) { return { claimed: s.state.claimed }; }, async project(d: any) { return { entities: {}, state: { claimed: d.claimed } }; }, async step(d: any) { d.claimed = true; return { action: "claim", result: true }; } };',
});
const emptyRes = await runConcurrencyTests(eCtx, eCtx.boundAdapters[0]!);

const tCtx = await setup('typed', 'ts_typed.canon', ${JSON.stringify(typedSpec)}, {
  'ad.ts': 'export const safeStr = { name: "safe_str", async init() { return { seq: 0, buckets: new Map(), lock: Promise.resolve() }; }, async hydrate(s: any, h: any) { const buckets = new Map(); for (const [eh, row] of s.entities.Bucket.entries()) { const rid = "b-" + eh; h.bind(eh, rid); buckets.set(rid, row.label); } return { seq: buckets.size, buckets, lock: Promise.resolve() }; }, async project(d: any, h: any) { const Bucket = new Map(); for (const [rid, label] of d.buckets.entries()) Bucket.set(h.toSpec("Bucket", rid), { label }); return { entities: { Bucket }, state: {} }; }, async step(d: any, _c: any, h: any) { const next = d.lock.then(async () => { await Promise.resolve(); const rid = "b-" + (++d.seq); d.buckets.set(rid, "x"); h.created("Bucket", rid); return { action: "open_literal", result: ["Bucket#1", "ok"] }; }); d.lock = next.then(() => undefined, () => undefined); return next; } };',
}, { verification: { ...DEFAULT_CANON_CONFIG.verification, fc_runs: 6, fc_max_steps: 3 } });
const typedRes = await runConcurrencyTests(tCtx, tCtx.boundAdapters[0]!);
const ok =
  noHyd.testsRun === 0 && noHyd.diagnostics.some((d) => d.code === 'E510') &&
  safeRes.crashes.length === 0 && safeRes.diagnostics.length === 0 && safeRes.testsRun > 0 &&
  racyRes.crashes.length === 0 && racyRes.diagnostics.some((d) => d.code === 'E506') &&
  emptyRes.testsRun === 0 && emptyRes.diagnostics.some((d) => d.code === 'W406' && d.message.includes('exercised 0 trials')) &&
  typedRes.crashes.length === 0 && typedRes.diagnostics.length === 0 && typedRes.testsRun > 0;
console.log(JSON.stringify({ ok }));`,
          );
          if (!probe.ok) return false;
          const okCli = runCanonCli(['test', '--adapter', 'safe_bank', '--concurrency', '--runs', '4', '--json'], { cwd: dir });
          const badCli = runCanonCli(['test', '--adapter', 'racy_bank', '--concurrency', '--runs', '4', '--json'], { cwd: dir });
          return okCli.status === 0 && badCli.status === 1 && runnerJsonDiags(badCli.stdout).some(d => d.code === 'E506');
        },
        true,
      );
    }

    case 'step_handles_queries_env_witness_replay': {
      const specSrc = `canon 0.8
area alloc
  binds adapter good = "../src/adapters.ts"::goodAdapter
  binds adapter bad_order = "../src/adapters.ts"::badOrderAdapter
  binds adapter bad_choose = "../src/adapters.ts"::badChooseAdapter
  binds adapter bad_refuse_create = "../src/adapters.ts"::badRefuseCreateAdapter
  binds adapter bad_query = "../src/adapters.ts"::badQueryAdapter
  binds adapter ignore_env = "../src/adapters.ts"::ignoreEnvAdapter
  binds adapter check_env = "../src/adapters.ts"::checkEnvAdapter
enum Err = empty_items | negative_tag
atom Key bound 2
entity Item bound 4 { static key: Key static pick: Int var tag: Int }
state { total: Int = 0 }
query item_tag(i: Item) -> Int because "Reads." { return i.tag }
action spawn_chosen(k: Key, cands: List<Int>) -> List<Item> ! Err because "Chooses." {
  refuse when len(cands) == 0 => empty_items
  let picked = choose x in cands where x > 0
  refuse when picked < 2 => negative_tag
  let created_items = create_each c in [1, 2] => Item { key: k, pick: picked, tag: c }
  state.total := state.total + len(created_items)
  return created_items
}
env action tick() because "Env." { state.total := state.total + 100 }
law positive_total [reachable] because "Nonneg." { state.total >= 0 }
law impossible_trigger [reachable] because "W406." { for any step -> res: state.total == -999999 implies is_ok(res) }
`;
      const witnessObj = {
        area: 'alloc',
        steps: [
          { action: 'spawn_chosen', args: { k: 'Key#1', cands: [{ $int: '2' }, { $int: '5' }] }, witnesses: { x: { $int: '2' } } },
          { query: 'item_tag', args: { i: 'Item#1' }, expectedOutcome: { query: 'item_tag', result: { $int: '1' } } },
        ],
      };
      return withTempWorkspace(
        'p7-7b-7f',
        {
          'canon.toml': `[project]\nspecs_dir = "specs"\ngen_dir = "gen"\n[verification]\nfc_runs = 15\nfc_max_steps = 8\nmax_parallel_slots = 2\n`,
          'specs/alloc.canon': specSrc,
          'src/adapters.ts': '// placeholder\n',
        },
        dir => {
          const parsedTrace = parseCanonicalTraceJson(JSON.stringify(witnessObj), 'witness.json');
          if (parsedTrace.steps.length !== 2) return false;
          const probe = runAsyncProbe<{ ok: boolean }>(
            dir,
            `import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse, checkProgram, DEFAULT_CANON_CONFIG, parseCanonicalTraceJson, replayCanonicalTrace } from ${coreImport};
import { loadAreaBoundAdapters, writeAndLoadAreaOracle } from ${loaderImport};
import { runAdapterModelTests } from ${testRunnerImport};
const chk = checkProgram([{ file: 'specs/alloc.canon', ast: parse(${JSON.stringify(specSrc)}, 'specs/alloc.canon').ast! }]);
const area = chk.program.areaOrder[0]!;
const { oraclePath, oracle } = await writeAndLoadAreaOracle(area, chk.program, ${JSON.stringify(join(dir, 'gen'))});
const adapterCode = \`import { ok, err } from \${JSON.stringify(oraclePath)};
function makeAdapter(name: string, opts: any = {}) {
  return {
    name,
    ...(opts.supportsEnv !== undefined ? { supportsEnvActions: opts.supportsEnv } : {}),
    async init() { return { items: new Map(), total: 0n, nextId: 1 }; },
    async step(d: any, call: any, h: any) {
      if (call.action === 'tick') { d.total += opts.wrongEnvStep ? 999n : 100n; return { action: 'tick', result: undefined }; }
      const cands = call.args.cands;
      if (cands.length === 0) { if (opts.createOnRefuse) h.created('Item', 'ghost'); return { action: 'spawn_chosen', result: err('empty_items') }; }
      const positives = cands.filter((x: bigint) => x > 0n);
      const picked = opts.badChoose ? -5n : positives[positives.length - 1]!;
      h.chose('x', picked);
      if (picked < 2n) { if (opts.createOnRefuse) h.created('Item', 'ghost'); return { action: 'spawn_chosen', result: err('negative_tag') }; }
      const specs: string[] = [];
      for (const tag of [1n, 2n]) { const realId = 'item-' + (d.nextId++); const specH = h.created('Item', realId); d.items.set(realId, { key: h.toReal(call.args.k), pick: picked, tag }); specs.push(specH); }
      if (opts.reverseCreates) h.created('Item', 'extra-' + (d.nextId++));
      d.total += 2n;
      return { action: 'spawn_chosen', result: ok(specs) };
    },
    async query(d: any, call: any, h: any) { const row = d.items.get(h.toReal(call.args.i)); return { query: 'item_tag', result: opts.badQuery ? row.tag + 1n : row.tag }; },
    async hydrate(s: any, h: any) {
      const d = { items: new Map(), total: s.state.total, nextId: s.entities.Item.size + 1 };
      for (const [eh, row] of s.entities.Item) { const rid = 'hyd-' + eh.replace('#', '-'); h.bind(eh, rid); d.items.set(rid, { key: h.toReal(row.key), pick: row.pick, tag: row.tag }); }
      return d;
    },
    async teardown() {},
    ...(opts.omitProject ? {} : {
      async project(d: any, h: any) {
        const Item = new Map();
        for (const [rid, row] of d.items) { const sh = h.toSpec('Item', rid); if (sh !== undefined) Item.set(sh, { key: h.toSpec('Key', row.key) ?? row.key, pick: row.pick, tag: row.tag }); }
        return { entities: { Item }, state: { total: d.total } };
      },
    }),
  };
}
export const goodAdapter = makeAdapter('good');
export const badOrderAdapter = makeAdapter('bad_order', { reverseCreates: true });
export const badChooseAdapter = makeAdapter('bad_choose', { badChoose: true });
export const badRefuseCreateAdapter = makeAdapter('bad_refuse_create', { createOnRefuse: true });
export const noProjectAdapter = makeAdapter('no_project', { omitProject: true });
export const badQueryAdapter = makeAdapter('bad_query', { badQuery: true });
export const ignoreEnvAdapter = makeAdapter('ignore_env', { supportsEnv: false, wrongEnvStep: true });
export const checkEnvAdapter = makeAdapter('check_env', { supportsEnv: true, wrongEnvStep: true });
\`;
writeFileSync(${JSON.stringify(join(dir, 'src/adapters.ts'))}, adapterCode, 'utf8');
const loaded = await loadAreaBoundAdapters(area, ${JSON.stringify(dir)}, 'tsconfig.json');
const runOne = (n: string) => runAdapterModelTests({ area, program: chk.program, config: DEFAULT_CANON_CONFIG, workspaceRoot: ${JSON.stringify(dir)}, oracle, oraclePath, cliRuns: 8, boundAdapters: [loaded.adapters.find((a) => a.specName === n)!] }, loaded.adapters.find((a) => a.specName === n)!);
const g = await runOne('good');
const bo = await runOne('bad_order');
const brc = await runOne('bad_refuse_create');
const bc = await runOne('bad_choose');
const bq = await runOne('bad_query');
const noProjMod = await import(${JSON.stringify(join(dir, 'src/adapters.ts'))});
const np = await runAdapterModelTests({ area, program: chk.program, config: DEFAULT_CANON_CONFIG, workspaceRoot: ${JSON.stringify(dir)}, oracle, oraclePath, cliRuns: 4, boundAdapters: [loaded.adapters[0]!] }, { specName: 'no_project', exportName: 'noProjectAdapter', moduleSpec: '../src/adapters.ts', endpoint: loaded.adapters[0]!.endpoint, adapter: noProjMod.noProjectAdapter });
const ie = await runOne('ignore_env');
const ce = await runOne('check_env');
const pt = parseCanonicalTraceJson(${JSON.stringify(JSON.stringify(witnessObj))}, 'witness.json');
const rg = await replayCanonicalTrace({ trace: pt, filePath: 'witness.json', area, oracle, adapter: loaded.adapters.find((a) => a.specName === 'good')!.adapter });
const rbq = await replayCanonicalTrace({ trace: pt, filePath: 'witness.json', area, oracle, adapter: loaded.adapters.find((a) => a.specName === 'bad_query')!.adapter });
const ok =
  loaded.diagnostics.length === 0 &&
  g.diagnostics.filter((d) => d.severity === 'error').length === 0 &&
  g.diagnostics.some((d) => d.code === 'W406' && d.message.includes('impossible_trigger')) &&
  bo.diagnostics.some((d) => d.code === 'E509') &&
  brc.diagnostics.some((d) => d.code === 'E509') &&
  bc.diagnostics.some((d) => d.code === 'E506') &&
  bq.diagnostics.some((d) => d.code === 'E506') &&
  np.diagnostics.some((d) => d.code === 'E510') &&
  ie.diagnostics.filter((d) => d.severity === 'error').length === 0 &&
  ce.diagnostics.some((d) => d.code === 'E506') &&
  rg.diagnostics.length === 0 && rg.stepsReplayed === 2 &&
  rbq.diagnostics.map((d) => d.code).join(',') === 'E506';
console.log(JSON.stringify({ ok }));`,
          );
          if (!probe.ok) return false;
          mkdirSync(join(dir, 'witnesses'), { recursive: true });
          writeFileSync(join(dir, 'witnesses/w1.json'), JSON.stringify(witnessObj), 'utf8');
          const cliOk = runCanonCli(['test', '--json', '--adapter', 'good', '--runs', '4', '--replay-witnesses', 'witnesses'], {
            cwd: dir,
          });
          const cliFail = runCanonCli(['test', '--adapter', 'bad_choose', '--runs', '4'], { cwd: dir });
          return cliOk.status === 0 && runnerJsonDiags(cliOk.stdout).some(d => d.code === 'W406') && cliFail.status === 1;
        },
        true,
      );
    }

    default:
      return undefined;
  }
}
