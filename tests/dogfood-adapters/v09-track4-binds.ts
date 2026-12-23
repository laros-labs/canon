import {
  checkGuardStepNecessity,
  checkProgram,
  computeLawGuardFingerprint,
  EmitterRegistry,
  emitProgram,
  extractAreaLawObligations,
  lowerProgram,
  makeDiagnostic,
  makeSpan,
  parse,
  parseManifestCodegenConfig,
  parseTaskContract,
} from '../../src/core/index.ts';
import { subcommandUsage } from '../../src/cli/usage.ts';
import { tsAdapterEmitter } from '../../src/targets/ts/adapter-emitter.ts';
import { pythonAdapterEmitter } from '../../src/targets/python/adapter-emitter.ts';
import { buildPythonAreaCoverageReport } from '../../src/targets/python/py-witness-out.ts';

function checkInline(src: string, file = 'p.canon') {
  const parsed = parse(src, file, { checkFileName: false });
  if (parsed.ast === null) return { program: null, diagnostics: parsed.diagnostics };
  const checked = checkProgram([{ file, ast: parsed.ast }]);
  return { program: checked.program, diagnostics: [...parsed.diagnostics, ...checked.diagnostics] };
}

const ADAPTER_SAMPLE_GHOST = `canon 0.9
area unkeyed_bag
entity Note {
  var body: String = ""
  ghost var seen: Bool = false
}
pub action add_note(b: String) -> Unit ! String because "add note entry" {
  let n = create Note { body: b, seen: false }
}`;

const ADAPTER_SAMPLE_CLEAN = `canon 0.9
area unkeyed_bag
entity Note {
  var body: String = ""
}
pub action add_note(b: String) -> Unit ! String because "add note entry" {
  let n = create Note { body: b }
}`;

export function liveV09Track4CoreCase(c: string): boolean {
  switch (c) {
    case 'pure_law_model_only': {
      const res = checkInline(
        `canon 0.9\narea p\nlaw pos [pure] because "non-negative check" {\n  for any x: Int(min: 0, max: 10): x >= 0 implies x + 1 > 0\n}`,
      );
      const area = res.program?.areas.get('p');
      if (!res.program || !area) return false;
      const obs = extractAreaLawObligations(area, res.program, { adapters: ['pg'], includeModel: true });
      return obs.length === 1 && obs[0]!.context === 'model_only';
    }
    case 'reachable_separates_contexts': {
      const res = checkInline(
        `canon 0.9\narea p\nstate { var n: Int = 0 }\naction inc() -> Unit because "increment counter" { state.n := state.n + 1 }\nlaw r_ok [reachable] because "counter stays non-negative" {\n  state.n > 0 implies state.n >= 1\n}`,
      );
      const area = res.program?.areas.get('p');
      if (!res.program || !area) return false;
      const obs = extractAreaLawObligations(area, res.program, { adapters: ['pg'], includeModel: true });
      const model = obs.find(o => o.context === 'model_only');
      const adap = obs.find(o => o.context === 'adapter_observed' && o.adapter === 'pg');
      return model !== undefined && adap !== undefined && model.id !== adap.id;
    }
    case 'fingerprint_ignores_comments': {
      const a = checkInline(`canon 0.9\narea p\n// comment one\nlaw g [pure] because "threshold check" {\n  for any x: Int(min: 0, max: 10): x >= 5 implies x > 0\n}`);
      const b = checkInline(`canon 0.9\narea p\n// different comment with spaces\nlaw g [pure] because "threshold check" {\n  for any x: Int(min: 0, max: 10):   x >= 5 implies x > 0\n}`);
      const d = checkInline(`canon 0.9\narea p\nlaw g [pure] because "threshold check" {\n  for any x: Int(min: 0, max: 10): x >= 6 implies x > 0\n}`);
      if (!a.program || !b.program || !d.program) return false;
      const ia = lowerProgram(a.program).areas.get('p')!;
      const ib = lowerProgram(b.program).areas.get('p')!;
      const id = lowerProgram(d.program).areas.get('p')!;
      const fa = computeLawGuardFingerprint(ia.laws[0]!, ia);
      const fb = computeLawGuardFingerprint(ib.laws[0]!, ib);
      const fd = computeLawGuardFingerprint(id.laws[0]!, id);
      return fa === fb && fa !== fd;
    }
    case 'guard_step_minimality':
      return (
        checkGuardStepNecessity(['a', 'b'], 1, steps => steps.includes('b')) === true &&
        checkGuardStepNecessity(['a', 'b'], 1, steps => steps.length > 0) === false
      );
    case 'law_repro_parses_and_rejects_half': {
      const good = parseTaskContract(
        `canon task 0.8\ntask bugfix "law witness repro" {\n  base: "HEAD"\n  repro {\n    law foo::my_law witness "w.json" on spec\n  }\n}`,
        '.canon/task.canon',
      );
      const bad = parseTaskContract(
        `canon task 0.8\ntask bugfix "half repro" {\n  base: "HEAD"\n  repro {\n    law foo::my_law on spec\n  }\n}`,
        '.canon/task.canon',
      );
      return good.ast !== null && good.diagnostics.length === 0 && bad.diagnostics.some(d => d.code === 'E703');
    }
    default:
      return false;
  }
}

export function liveTsTrack4Case(c: string): boolean {
  const reg = new EmitterRegistry().register(tsAdapterEmitter);
  const src = c === 'adapter_zero_ghost_omits' ? ADAPTER_SAMPLE_CLEAN : ADAPTER_SAMPLE_GHOST;
  const res = checkInline(src, 'unkeyed_bag.canon');
  if (!res.program) return false;
  const out = emitProgram(res.program, { registry: reg, targets: ['ts-adapter'] });
  const code = out[0]?.files.find(f => f.path.includes('unkeyed_bag.adapter.canon.ts'))?.content ?? '';
  switch (c) {
    case 'adapter_unkeyed_and_ghost':
      return (
        tsAdapterEmitter.emitArea === undefined &&
        code.includes('readonly ghostWitnesses:') &&
        code.includes('export async function replayTraceTwice')
      );
    case 'adapter_zero_ghost_omits':
      return !code.includes('ghostWitnesses');
    case 'adapter_result_uses_value':
      return code.includes('{ readonly ok: false; readonly value: E }') && !code.includes('readonly error: E');
    default:
      return false;
  }
}

export function livePyTrack4Case(c: string): boolean {
  const reg = new EmitterRegistry().register(pythonAdapterEmitter);
  switch (c) {
    case 'py_adapter_driver_passing': {
      const res = checkInline(ADAPTER_SAMPLE_GHOST, 'unkeyed_bag.canon');
      if (!res.program) return false;
      const code = emitProgram(res.program, { registry: reg, targets: ['py-adapter'] })[0]?.files.find(f => f.path.includes('adapter_canon.py'))?.content ?? '';
      return (
        pythonAdapterEmitter.emitArea === undefined &&
        code.includes('def step(self, driver') &&
        code.includes('def project(self, driver') &&
        code.includes('def replay_trace_twice(')
      );
    }
    case 'py_adapter_ghost_conditional': {
      const withGhost = checkInline(ADAPTER_SAMPLE_GHOST, 'unkeyed_bag.canon');
      const noGhost = checkInline(ADAPTER_SAMPLE_CLEAN, 'unkeyed_bag.canon');
      if (!withGhost.program || !noGhost.program) return false;
      const gCode = emitProgram(withGhost.program, { registry: reg, targets: ['py-adapter'] })[0]?.files.find(f => f.path.includes('adapter_canon.py'))?.content ?? '';
      const cCode = emitProgram(noGhost.program, { registry: reg, targets: ['py-adapter'] })[0]?.files.find(f => f.path.includes('adapter_canon.py'))?.content ?? '';
      return gCode.includes('ghost_witnesses: Callable') && !cCode.includes('ghost_witnesses');
    }
    case 'py_coverage_honest_crash': {
      const res = checkInline(
        `canon 0.9\narea p\nstate { var n: Int = 0 }\naction inc() -> Unit because "increment counter" { state.n := state.n + 1 }\nlaw r_ok [reachable] because "counter stays non-negative" {\n  state.n > 0 implies state.n >= 1\n}`,
        'p.canon',
      );
      const area = res.program?.areas.get('p');
      if (!res.program || !area) return false;
      const span = makeSpan({ line: 1, col: 1, offset: 0 }, { line: 1, col: 1, offset: 0 });
      const built = buildPythonAreaCoverageReport({
        area,
        program: res.program,
        workspaceRoot: '/tmp',
        selectedAdapterIds: ['py_mem'],
        executedAdapters: ['py_mem'],
        diagnostics: [makeDiagnostic('E509', 'p.canon', span, 'Adapter "py_mem" crashed', { area: 'p' })],
      });
      const adapOb = built.report.obligations.find(o => o.context === 'adapter_observed' && o.adapter === 'py_mem');
      return adapOb !== undefined && adapOb.status !== 'covered';
    }
    default:
      return false;
  }
}

export function liveCliTrack4Case(c: string): boolean {
  switch (c) {
    case 'manifest_parses_adapters': {
      const parsed = parseManifestCodegenConfig({ ts_adapter: {}, py_adapter: {} });
      return (
        parsed.ts_adapter?.pub_only === false &&
        parsed.ts_adapter?.file_suffix === '.adapter.canon.ts' &&
        parsed.py_adapter?.pub_only === false &&
        parsed.py_adapter?.file_suffix === '_adapter_canon.py'
      );
    }
    case 'usage_documents_track4': {
      const testHelp = subcommandUsage('test');
      const cgHelp = subcommandUsage('codegen');
      return (
        testHelp.includes('--coverage-report') &&
        testHelp.includes('--witness-cache') &&
        testHelp.includes('--no-witness-cache') &&
        cgHelp.includes('ts-adapter') &&
        cgHelp.includes('py-adapter')
      );
    }
    default:
      return false;
  }
}
