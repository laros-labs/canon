import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import {
  checkProgram,
  computeLawGuardFingerprint,
  evaluateTransplantedLawWitnessRepro,
  extractAreaLawObligations,
  lowerProgram,
  makeDiagnostic,
  makeSpan,
  parse,
  parseTaskContract,
  type CoverageWitnessFile,
} from '../../src/core/index.ts';
import { buildPythonAreaCoverageReport } from '../../src/targets/python/py-witness-out.ts';
import { createMemoProbe, ROOT, runAsyncProbe, withTempWorkspace } from './probe-helpers.ts';
import { runLiveCanonTest } from './v09-track4-binds.ts';

function checkInline(src: string, file = 'p.canon') {
  const parsed = parse(src, file, { checkFileName: false });
  if (parsed.ast === null) return { program: null, diagnostics: parsed.diagnostics };
  const checked = checkProgram([{ file, ast: parsed.ast }]);
  return { program: checked.program, diagnostics: [...parsed.diagnostics, ...checked.diagnostics] };
}

function makeLawWitness(params: {
  area: string;
  law: string;
  baseSrc: string;
  pureArgs: readonly unknown[];
  fileName?: string;
}): CoverageWitnessFile {
  const file = params.fileName ?? `${params.area}.canon`;
  const baseChecked = checkInline(params.baseSrc, file);
  const ir = baseChecked.program ? lowerProgram(baseChecked.program).areas.get(params.area) : undefined;
  const irLaw = ir?.laws.find(l => l.name === params.law);
  if (!baseChecked.program || !ir || !irLaw) {
    throw new Error(`Failed to lower ${params.area}::${params.law} for witness construction`);
  }
  return {
    version: 1,
    kind: 'coverage',
    obligationId: `model:${params.area}::${params.law}`,
    area: params.area,
    law: params.law,
    mode: irLaw.mode,
    stateOrigin: 'constructed',
    guardFingerprint: computeLawGuardFingerprint(irLaw, ir, baseChecked.program),
    seed: 1,
    pureArgs: params.pureArgs,
  };
}

export const liveTrack4LawWitnessRepro = createMemoProbe((c: string): string => {
  const runEval = (
    areaName: string,
    baseSrc: string,
    headSrc: string,
    pureArgs: readonly unknown[],
    witnessArea = areaName,
    witnessLaw = 'l',
  ): string => {
    const headChecked = checkInline(headSrc, `${areaName}.canon`);
    if (!headChecked.program) return 'repro_rejected';
    const baseWitness = makeLawWitness({ area: areaName, law: 'l', baseSrc, pureArgs });
    const witness: CoverageWitnessFile = { ...baseWitness, area: witnessArea, law: witnessLaw };
    const result = evaluateTransplantedLawWitnessRepro({
      entry: {
        kind: 'law',
        area: areaName,
        lawName: 'l',
        witnessPath: 'w.json',
        target: { kind: 'spec' },
        span: makeSpan({ line: 1, col: 1, offset: 0 }, { line: 1, col: 1, offset: 0 }),
      },
      witness,
      headProgram: headChecked.program,
      baseSpecFiles: [{ path: `${areaName}.canon`, content: baseSrc }],
      baseSha: '0000000000000000000000000000000000000000',
      taskFile: '.canon/task.canon',
    });
    return result.kind === 'ready' ? 'repro_ready' : 'repro_rejected';
  };

  switch (c) {
    case 'valid_red_to_green':
      return runEval(
        'valid_r',
        `canon 0.9\narea valid_r\nlaw l [pure] because "base bug" {\n  for any x: Int(min: 0, max: 10): x == 3 implies x < 0\n}`,
        `canon 0.9\narea valid_r\nlaw l [pure] because "head fix" {\n  for any x: Int(min: 0, max: 10): x == 3 implies x > 0\n}`,
        [3n],
      );
    case 'invalid_email_empty':
      return runEval(
        'email_r',
        `canon 0.9\narea email_r\nlaw l [pure] because "email law" {\n  for any e: String(format: email): e != "a@b.com" implies false\n}`,
        `canon 0.9\narea email_r\nlaw l [pure] because "email law fixed" {\n  for any e: String(format: email): e != "a@b.com" implies true\n}`,
        [''],
      );
    case 'out_of_range_refined_int':
      return runEval(
        'range_r',
        `canon 0.9\narea range_r\nlaw l [pure] because "range law" {\n  for any x: Int(min: 1, max: 5): x == 3 implies false\n}`,
        `canon 0.9\narea range_r\nlaw l [pure] because "range law fixed" {\n  for any x: Int(min: 1, max: 5): x == 3 implies true\n}`,
        [999n],
      );
    case 'wrong_area_or_law':
      return runEval(
        'target_r',
        `canon 0.9\narea target_r\nlaw l [pure] because "target law" {\n  for any x: Int(min: 0, max: 10): x == 3 implies false\n}`,
        `canon 0.9\narea target_r\nlaw l [pure] because "target law fixed" {\n  for any x: Int(min: 0, max: 10): x == 3 implies true\n}`,
        [3n],
        'other_r',
      );
    default:
      return 'repro_ready';
  }
});

export function liveTrack4TaskReproSyntax(c: string): string {
  const wrap = (body: string) =>
    parseTaskContract(`canon task 0.8\ntask bugfix "repro check" {\n  base: "HEAD"\n  repro {\n${body}\n  }\n}`, '.canon/task.canon');
  const classify = (r: ReturnType<typeof wrap>): string => {
    if (r.ast !== null && r.diagnostics.length === 0) return 'repro_syntax_ok';
    if (r.diagnostics.some(d => d.code === 'E703')) return 'repro_syntax_e703';
    return 'repro_syntax_other';
  };
  switch (c) {
    case 'example_only_valid':
      return classify(wrap(`    example foo::"bar" on spec`));
    case 'law_and_witness_valid':
      return classify(wrap(`    law foo::my_law witness "w.json" on spec`));
    case 'law_only_rejected':
      return classify(wrap(`    law foo::my_law on spec`));
    case 'witness_only_rejected':
      return classify(wrap(`    witness "w.json" on spec`));
    case 'mixed_example_and_law_rejected':
      return classify(wrap(`    example foo::"bar" law foo::my_law witness "w.json" on spec`));
    default:
      return 'repro_syntax_other';
  }
}

export const livePyCoverageHonesty = createMemoProbe((scenario: string): string => {
  const pyToml = `[project]\nspec_version = "0.9"\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "python"\n\n[verification]\nfc_runs = 20\n`;
  const zeroSpan = makeSpan({ line: 1, col: 1, offset: 0 }, { line: 1, col: 1, offset: 0 });
  switch (scenario) {
    case 'impossible_guard_no_hit': {
      const spec = `canon 0.9\narea py_imp\nlaw imp [pure] because "impossible guard must never report covered" {\n  for any y: Int: y != y implies false\n}`;
      const checked = checkInline(spec, 'py_imp.canon');
      const area = checked.program?.areas.get('py_imp');
      if (!checked.program || !area) return 'claim_covered';
      const built = buildPythonAreaCoverageReport({
        area,
        program: checked.program,
        workspaceRoot: '/tmp',
        executedModel: true,
        diagnostics: [],
      });
      const unitOb = built.report.obligations.find(o => o.law === 'imp' && o.context === 'model_only');
      if (unitOb?.status === 'covered') return 'claim_covered';
      const cliCovered = withTempWorkspace('py-imp', { 'canon.toml': pyToml, 'specs/py_imp.canon': spec }, dir => {
        const res = runLiveCanonTest(dir, ['--target', 'python', '--coverage-report', '--json']);
        const json = (() => {
          try {
            return JSON.parse(res.stdout.trim());
          } catch {
            return null;
          }
        })();
        const ob = json?.coverageReport?.obligations?.find((o: { law?: string }) => o.law === 'imp');
        return ob?.status === 'covered';
      });
      return cliCovered ? 'claim_covered' : 'claim_not_covered';
    }
    case 'skipped_after_prior_failure': {
      const spec = `canon 0.9\narea py_skip\nlaw fail_first [pure] because "fails early" {\n  for any x: Int(min: 0, max: 5): x == x implies false\n}\nlaw skipped_second [pure] because "skipped after failure" {\n  for any x: Int(min: 0, max: 5): x >= 0 implies x + 1 > 0\n}`;
      const checked = checkInline(spec, 'py_skip.canon');
      const area = checked.program?.areas.get('py_skip');
      if (!checked.program || !area) return 'claim_covered';
      const built = buildPythonAreaCoverageReport({
        area,
        program: checked.program,
        workspaceRoot: '/tmp',
        executedModel: true,
        diagnostics: [makeDiagnostic('E506', 'py_skip.canon', zeroSpan, 'Law "fail_first" failed', { area: 'py_skip' })],
      });
      const ob = built.report.obligations.find(o => o.law === 'skipped_second' && o.context === 'model_only');
      return ob?.status === 'covered' ? 'claim_covered' : 'claim_not_covered';
    }
    case 'crashed_adapter_run': {
      const spec = `canon 0.9\narea py_crash\nstate { var n: Int = 0 }\naction inc() -> Unit because "inc" { state.n := state.n + 1 }\nlaw r_ok [reachable] because "non-negative" {\n  state.n > 0 implies state.n >= 1\n}`;
      const checked = checkInline(spec, 'py_crash.canon');
      const area = checked.program?.areas.get('py_crash');
      if (!checked.program || !area) return 'claim_covered';
      const built = buildPythonAreaCoverageReport({
        area,
        program: checked.program,
        workspaceRoot: '/tmp',
        selectedAdapterIds: ['py_mem'],
        executedAdapters: ['py_mem'],
        diagnostics: [makeDiagnostic('E509', 'py_crash.canon', zeroSpan, 'Adapter "py_mem" crashed', { area: 'py_crash' })],
      });
      const ob = built.report.obligations.find(o => o.context === 'adapter_observed' && o.adapter === 'py_mem');
      return ob?.status === 'covered' ? 'claim_covered' : 'claim_not_covered';
    }
    case 'verified_positive_hit': {
      const spec = `canon 0.9\narea py_ok\nlaw cond_ok [pure] because "hits guard x==2" {\n  for any x: Int(min: 0, max: 5): x == 2 implies x + 1 == 3\n}`;
      const checked = checkInline(spec, 'py_ok.canon');
      const area = checked.program?.areas.get('py_ok');
      if (!checked.program || !area) return 'claim_not_covered';
      const obs = extractAreaLawObligations(area, checked.program, { includeModel: true });
      const target = obs.find(o => o.law === 'cond_ok' && o.context === 'model_only');
      if (!target) return 'claim_not_covered';
      const built = buildPythonAreaCoverageReport({
        area,
        program: checked.program,
        workspaceRoot: '/tmp',
        executedModel: true,
        diagnostics: [],
        lawHits: [{ law: 'cond_ok', context: 'model_only', hits: 1, runs: 5 }],
        coverageWitnessData: { [target.id]: { pureArgs: [2n], stateOrigin: 'constructed' } },
      });
      const ob = built.report.obligations.find(o => o.obligationId === target.id);
      return ob?.status === 'covered' ? 'claim_covered' : 'claim_not_covered';
    }
    default:
      return 'claim_covered';
  }
});

export const liveSubprocessIntegrity = createMemoProbe((c: string): boolean => {
  const protoUrl = pathToFileURL(join(ROOT, 'src', 'targets', 'ts', 'protocol-adapter.ts')).href;
  const adapterUrl = pathToFileURL(join(ROOT, 'src', 'core', 'adapter.ts')).href;
  const mockServer = `import readline from 'node:readline';
const mode = process.argv[2];
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.op === 'hello') return process.stdout.write(JSON.stringify({ id: msg.id, ok: true, protocol: 1, name: 'mock', capabilities: { hydrate: false, query: false, concurrency: false } }) + '\\n');
  if (msg.op === 'init') return process.stdout.write(JSON.stringify({ id: msg.id, ok: true, driver: 'd1' }) + '\\n');
  if (msg.op === 'apply') {
    const created = mode === 'same_id_distinct_entity_kinds' ? [{ kind: 'User', realId: 'id-1' }, { kind: 'Order', realId: 'id-1' }] : [];
    return process.stdout.write(JSON.stringify({ id: msg.id, ok: true, created, value: null }) + '\\n');
  }
  if (msg.op === 'project') {
    if (mode === 'unmapped_projected_row_fails') {
      return process.stdout.write(JSON.stringify({ id: msg.id, ok: true, state: { entities: { Item: { 'unmapped-99': { name: 'ghost' } } }, state: {} } }) + '\\n');
    }
    if (mode === 'same_id_distinct_entity_kinds') {
      return process.stdout.write(JSON.stringify({ id: msg.id, ok: true, state: { entities: { User: { 'id-1': { role: 'owner' } }, Order: { 'id-1': { total: 5 } } }, state: {} } }) + '\\n');
    }
    return process.stdout.write(JSON.stringify({ id: msg.id, ok: true, state: { entities: {}, state: { tag: '$int:42', ref: 'User#1', raw: 'id-1' } } }) + '\\n');
  }
  return process.stdout.write(JSON.stringify({ id: msg.id, ok: true }) + '\\n');
});
`;
  const probeBody = `import { createSubprocessSpecAdapter } from ${JSON.stringify(protoUrl)};
import { HandleTable } from ${JSON.stringify(adapterUrl)};
const mode = ${JSON.stringify(c)};
const runtime = process.execPath;
const adapter = createSubprocessSpecAdapter({ name: 'mock', command: [runtime, './server.mjs', mode] });
const handles = new HandleTable();
const initState = { atoms: {}, entities: {}, state: {}, nextEntityIds: {} };
const driver = await adapter.init(initState.atoms, handles.createInitHandles(initState));
try {
  if (mode === 'unmapped_projected_row_fails') {
    let threw = false;
    try { await adapter.project!(driver, handles.asQueryHandles()); } catch { threw = true; }
    console.log(JSON.stringify({ ok: threw }));
  } else if (mode === 'same_id_distinct_entity_kinds') {
    const sess = handles.beginStep(initState);
    await adapter.step(driver, { action: 'mk', args: {} }, sess.handles);
    const u = sess.handles.toSpec('User', 'id-1');
    const o = sess.handles.toSpec('Order', 'id-1');
    sess.verifyAndCommit([u!, o!]);
    const proj = await adapter.project!(driver, handles.asQueryHandles());
    const uMap = proj.entities['User'];
    const oMap = proj.entities['Order'];
    const ok = u !== undefined && o !== undefined && u !== o && uMap?.has(u) === true && oMap?.has(o) === true && uMap?.size === 1 && oMap?.size === 1;
    console.log(JSON.stringify({ ok }));
  } else {
    const proj = await adapter.project!(driver, handles.asQueryHandles());
    const s = proj.state as Record<string, unknown>;
    const ok = s['tag'] === '$int:42' && s['ref'] === 'User#1' && s['raw'] === 'id-1';
    console.log(JSON.stringify({ ok }));
  }
} finally {
  await adapter.teardown?.(driver);
}`;
  return withTempWorkspace('t4-subproc', { 'server.mjs': mockServer }, dir => {
    const res = runAsyncProbe<{ ok: boolean }>(dir, probeBody);
    return res.ok === true;
  });
});
