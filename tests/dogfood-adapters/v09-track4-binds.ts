import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  checkProgram,
  computeLawGuardFingerprint,
  EmitterRegistry,
  emitProgram,
  extractAreaLawObligations,
  lowerProgram,
  parse,
  parseManifestCodegenConfig,
  type CanonEmitter,
} from '../../src/core/index.ts';
import { subcommandUsage } from '../../src/cli/usage.ts';
import { tsFamilyEmitter } from '../../src/targets/ts/family.ts';
import { pythonFamilyEmitter } from '../../src/targets/python/family.ts';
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
  return spawnSync(runtime, [binPath, 'test', ...args], { cwd, encoding: 'utf8', timeout: 45_000, env: { ...process.env, NO_COLOR: '1' } });
}

function parseJsonStdout(
  raw: string,
): {
  ok?: boolean;
  diagnostics?: readonly { code?: string }[];
  coverageReport?: { obligations?: readonly { law?: string; status?: string; context?: string; adapter?: string }[] };
} | null {
  try {
    const parsed = JSON.parse(raw.trim());
    return Array.isArray(parsed) ? { diagnostics: parsed } : parsed;
  } catch {
    return null;
  }
}

function buildAdapterSample(isKeyed: boolean, hasGhostEntity: boolean, hasGhostState: boolean): string {
  const keyLine = isKeyed ? '\n  key id: String' : '';
  const keyInit = isKeyed ? 'id: id, ' : '';
  const keyParam = isKeyed ? 'id: String, ' : '';
  const ghostEnt = hasGhostEntity ? '\n  ghost var seen: Bool = false' : '';
  const ghostInit = hasGhostEntity ? ', seen: false' : '';
  const stateBlock = hasGhostState ? '\nstate { ghost var note: Int = 0 }' : '';
  return `canon 1.0\narea unkeyed_bag${stateBlock}\nentity Note {${keyLine}\n  var body: String = ""${ghostEnt}\n}\npub action add_note(${keyParam}b: String) -> Unit ! String because "add note entry" {\n  let n = create Note { ${keyInit}body: b${ghostInit} }\n}`;
}

export function liveObligationContextSplit(isPure: boolean): boolean {
  if (isPure) {
    const res = checkInline(
      `canon 1.0\narea p\nlaw pos [pure] because "non-negative check" {\n  for any x: Int(min: 0, max: 10): x >= 0 implies x + 1 > 0\n}`,
    );
    const area = res.program?.areas.get('p');
    if (!res.program || !area) return false;
    const obs = extractAreaLawObligations(area, res.program, { adapters: ['pg'], includeModel: true });
    return obs.length === 1 && obs[0]!.context === 'model_only';
  }
  const res = checkInline(
    `canon 1.0\narea p\nstate { var n: Int = 0 }\naction inc() -> Unit because "increment counter" { state.n := state.n + 1 }\nlaw r_ok [reachable] because "counter stays non-negative" {\n  state.n > 0 implies state.n >= 1\n}`,
  );
  const area = res.program?.areas.get('p');
  if (!res.program || !area) return false;
  const obs = extractAreaLawObligations(area, res.program, { adapters: ['pg'], includeModel: true });
  const model = obs.find(o => o.context === 'model_only');
  const adap = obs.find(o => o.context === 'adapter_observed' && o.adapter === 'pg');
  return model !== undefined && adap !== undefined && model.id !== adap.id;
}

export const liveTrack4FingerprintAndCache = createMemoProbe((mutationKind: string): boolean => {
  const baseSpec = `canon 1.0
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
      return (
        fpOf(baseSpec.replace('area fp_check', 'area fp_check\n// added comment').replace('p.amount == 42', '  p.amount  ==  42  ')) ===
        baseFp
      );
    case 'direct_guard_change':
      return fpOf(baseSpec.replace('p.amount == 42', 'p.amount == 43')) !== baseFp;
    case 'helper_record_field_change':
      return fpOf(baseSpec.replaceAll('amount', 'total')) !== baseFp;
    case 'transitive_rule_change': {
      const mutated = baseSpec.replace('= x >= 0', '= x < 0');
      const mutatedFp = fpOf(mutated);
      if (mutatedFp === null || mutatedFp === baseFp) return false;
      const toml = `[project]\nspec_version = "1.0"\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n\n[verification]\nfc_runs = 30\n`;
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
  const toml = `[project]\nspec_version = "1.0"\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n\n[verification]\nfc_runs = 30\n`;
  let specFile = 'specs/ds.canon';
  let specSrc = '';
  if (kind === 'email_format_guard') {
    specFile = 'specs/email_ds.canon';
    specSrc = `canon 1.0
area email_ds
law bad_email [pure] because "email guard must still be falsified honoring email format" {
  for any e: String(format: email): e == "boom@example.com" implies false
}`;
  } else if (kind === 'reverse_alpha_eq_alias') {
    specFile = 'specs/alias_ds.canon';
    specSrc = `canon 1.0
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
  const toml = `[project]\nspec_version = "1.0"\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n\n[verification]\nfc_runs = 30\n`;
  const spec = `canon 1.0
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

const tsAdapCache = new Map<string, boolean>();
export function liveTsAdapterContractOk(isKeyed: boolean, hasGhostEntity: boolean, hasGhostState: boolean): boolean {
  const key = `${isKeyed}|${hasGhostEntity}|${hasGhostState}`;
  const cached = tsAdapCache.get(key);
  if (cached !== undefined) return cached;
  const reg = new EmitterRegistry().register(tsFamilyEmitter as unknown as CanonEmitter);
  const res = checkInline(buildAdapterSample(isKeyed, hasGhostEntity, hasGhostState), 'unkeyed_bag.canon');
  if (!res.program) return false;
  const out = emitProgram(res.program, { registry: reg, targets: ['ts'], targetOptions: { ts: { features: ['adapter'] } } });
  const code = out[0]?.files.find(f => f.path.includes('unkeyed_bag.adapter.canon.ts'))?.content ?? '';
  const needsGhost = hasGhostEntity || hasGhostState;
  const ok =
    tsFamilyEmitter.emitArea === undefined &&
    code.includes('export async function replayTraceTwice') &&
    code.includes('{ readonly ok: false; readonly value: E }') &&
    !code.includes('readonly error: E') &&
    code.includes('readonly ghostWitnesses:') === needsGhost;
  tsAdapCache.set(key, ok);
  return ok;
}

const pyAdapCache = new Map<string, boolean>();
export function livePyAdapterContractOk(isKeyed: boolean, hasGhostEntity: boolean, hasGhostState: boolean): boolean {
  const key = `${isKeyed}|${hasGhostEntity}|${hasGhostState}`;
  const cached = pyAdapCache.get(key);
  if (cached !== undefined) return cached;
  const reg = new EmitterRegistry().register(pythonFamilyEmitter as unknown as CanonEmitter);
  const res = checkInline(buildAdapterSample(isKeyed, hasGhostEntity, hasGhostState), 'unkeyed_bag.canon');
  if (!res.program) return false;
  const code =
    emitProgram(res.program, { registry: reg, targets: ['python'], targetOptions: { python: { features: ['adapter'] } } })[0]?.files.find(f => f.path.includes('adapter_canon.py'))
      ?.content ?? '';
  const needsGhost = hasGhostEntity || hasGhostState;
  const ok =
    pythonFamilyEmitter.emitArea === undefined &&
    code.includes('def step(self, driver') &&
    code.includes('def project(self, driver') &&
    code.includes('def replay_trace_twice(') &&
    code.includes('ghost_witnesses: Callable') === needsGhost;
  pyAdapCache.set(key, ok);
  return ok;
}

export function liveCliTrack4Case(c: string): boolean {
  switch (c) {
    case 'manifest_parses_adapters': {
      const parsed = parseManifestCodegenConfig({ ts: { features: ['adapter'] }, python: { features: ['adapter'] } });
      return parsed.ts?.features?.includes('adapter') === true && parsed.python?.features?.includes('adapter') === true;
    }
    case 'usage_documents_track4': {
      const testHelp = subcommandUsage('test');
      const cgHelp = subcommandUsage('codegen');
      return (
        testHelp.includes('--coverage-report') &&
        testHelp.includes('--witness-cache') &&
        testHelp.includes('--no-witness-cache') &&
        cgHelp.includes('--features') &&
        cgHelp.includes('ts') &&
        cgHelp.includes('python')
      );
    }
    default:
      return false;
  }
}
