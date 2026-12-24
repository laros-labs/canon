import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
import { createMemoProbe, ROOT, withTempWorkspace } from './probe-helpers.ts';

function checkInline(src: string, file = 'p.canon') {
  const parsed = parse(src, file, { checkFileName: false });
  if (parsed.ast === null) return { program: null, diagnostics: parsed.diagnostics };
  const checked = checkProgram([{ file, ast: parsed.ast }]);
  return { program: checked.program, diagnostics: [...parsed.diagnostics, ...checked.diagnostics] };
}

export function runLiveCanonTest(cwd: string, args: readonly string[]) {
  const binPath = join(ROOT, 'src', 'cli', 'bin.ts');
  const runtime = process.versions.bun !== undefined ? process.execPath : 'bun';
  return spawnSync(runtime, [binPath, 'test', ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 45_000,
    env: { ...process.env, NO_COLOR: '1' },
  });
}

function parseJsonStdout(raw: string): { ok?: boolean; diagnostics?: readonly { code?: string }[]; coverageReport?: { obligations?: readonly { law?: string; status?: string; context?: string; adapter?: string }[] } } | null {
  try {
    const parsed = JSON.parse(raw.trim());
    return Array.isArray(parsed) ? { diagnostics: parsed } : parsed;
  } catch {
    return null;
  }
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

export const liveTrack4FingerprintAndCache = createMemoProbe((mutationKind: string): boolean => {
  const baseSpec = `canon 0.9
area fp_check
record Payload { amount: Int }
rule inner_ok(x: Int) -> Bool because "inner rule" = x >= 0
rule outer_ok(p: Payload) -> Bool because "outer rule" = inner_ok(p.amount)
law g [pure] because "transitive rule guard" {
  for any p: Payload: p.amount == 42 implies outer_ok(p)
}`;
  const fpOf = (src: string): string | null => {
    const res = checkInline(src, 'fp_check.canon');
    if (!res.program) return null;
    const ir = lowerProgram(res.program).areas.get('fp_check');
    if (!ir || !ir.laws[0]) return null;
    return computeLawGuardFingerprint(ir.laws[0], ir, res.program);
  };
  const baseFp = fpOf(baseSpec);
  if (baseFp === null) return false;
  switch (mutationKind) {
    case 'comment_whitespace_only':
      return fpOf(baseSpec.replace('area fp_check', 'area fp_check\n// added comment').replace('p.amount == 42', '  p.amount  ==  42  ')) === baseFp;
    case 'direct_guard_change':
      return fpOf(baseSpec.replace('p.amount == 42', 'p.amount == 43')) !== baseFp;
    case 'helper_record_field_change':
      return fpOf(baseSpec.replaceAll('amount', 'total')) !== baseFp;
    case 'transitive_rule_change': {
      const mutated = baseSpec.replace('= x >= 0', '= x < 0');
      const mutatedFp = fpOf(mutated);
      if (mutatedFp === null || mutatedFp === baseFp) return false;
      const toml = `[project]\nspec_version = "0.9"\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n\n[verification]\nfc_runs = 30\n`;
      return withTempWorkspace(
        't4-warm-cache',
        { 'canon.toml': toml, 'specs/fp_check.canon': baseSpec },
        dir => {
          const cacheDir = join(dir, '.wcache');
          const passRun = runLiveCanonTest(dir, ['--coverage-report', '--witness-cache', cacheDir, '--json']);
          if (passRun.status !== 0) return false;
          writeFileSync(join(dir, 'specs', 'fp_check.canon'), mutated, 'utf8');
          const failRun = runLiveCanonTest(dir, ['--witness-cache', cacheDir, '--json']);
          const json = parseJsonStdout(failRun.stdout);
          return failRun.status === 1 && (json?.diagnostics?.some(d => d.code === 'E506') ?? false);
        },
        true,
      );
    }
    default:
      return false;
  }
});

export const liveTrack4DirectedSearch = createMemoProbe((kind: string): boolean => {
  const toml = `[project]\nspec_version = "0.9"\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n\n[verification]\nfc_runs = 30\n`;
  let specFile = 'specs/ds.canon';
  let specSrc = '';
  if (kind === 'email_format_guard') {
    specFile = 'specs/email_ds.canon';
    specSrc = `canon 0.9
area email_ds
law bad_email [pure] because "email guard must still be falsified honoring email format" {
  for any e: String(format: email): e == "boom@example.com" implies false
}`;
  } else if (kind === 'reverse_alpha_eq_alias') {
    specFile = 'specs/alias_ds.canon';
    specSrc = `canon 0.9
area alias_ds
law bad_alias [pure] because "reverse-alphabetical equality alias must be falsified" {
  for any z: Int(min: 0, max: 100000), a: Int(min: 0, max: 100000):
    z == a and z == 77777 implies false
}`;
  } else {
    return false;
  }
  return withTempWorkspace(
    `t4-ds-${kind}`,
    { 'canon.toml': toml, [specFile]: specSrc },
    dir => {
      const res = runLiveCanonTest(dir, ['--no-witness-cache', '--json']);
      const json = parseJsonStdout(res.stdout);
      return res.status === 1 && (json?.diagnostics?.some(d => d.code === 'E506') ?? false);
    },
    true,
  );
});

const invarianceCache = new Map<string, boolean>();
export function liveTrack4CliInvariance(disableCache: boolean, coverageReport: boolean): boolean {
  const key = `${disableCache}|${coverageReport}`;
  if (invarianceCache.has(key)) return invarianceCache.get(key)!;
  const toml = `[project]\nspec_version = "0.9"\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n\n[verification]\nfc_runs = 30\n`;
  const spec = `canon 0.9
area sparse_gate1
law sparse_fail [pure] because "sparse failing conditional law must fail regardless of cache or coverage flags" {
  for any x: Int(min: 0, max: 1000000): x == 777777 implies x < 0
}`;
  const ok = withTempWorkspace(
    `t4-inv-${disableCache ? 'nc' : 'wc'}-${coverageReport ? 'cr' : 'nr'}`,
    { 'canon.toml': toml, 'specs/sparse_gate1.canon': spec },
    dir => {
      const args: string[] = ['--json'];
      if (disableCache) args.push('--no-witness-cache');
      if (coverageReport) args.push('--coverage-report');
      const res = runLiveCanonTest(dir, args);
      const json = parseJsonStdout(res.stdout);
      return res.status === 1 && (json?.diagnostics?.some(d => d.code === 'E506') ?? false);
    },
    true,
  );
  invarianceCache.set(key, ok);
  return ok;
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
