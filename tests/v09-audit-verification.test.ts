import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { HandleTable } from '../src/core/adapter.ts';
import type { OracleModuleLike, OracleStateLike } from '../src/core/adapter-step.ts';
import { checkProgram } from '../src/core/checker.ts';
import { parseCanonConfig } from '../src/core/config.ts';
import { getOrLowerArea } from '../src/core/ir/lower.ts';
import { parse } from '../src/core/parser.ts';
import {
  computeLawGuardFingerprint,
  parseCoverageWitnessJson,
  serializeCoverageWitnessJson,
  witnessFileNameForObligation,
} from '../src/core/runtime/coverage-witness.ts';
import {
  createSubprocessSpecAdapter,
  generateOracleCode,
  runLawObligations,
  type AreaRunnerContext,
} from '../src/targets/ts/index.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..');

async function compileAndLoadArea(files: readonly { readonly fileName: string; readonly source: string }[], targetAreaName?: string) {
  const tmp = mkdtempSync(join(tmpdir(), 'canon-audit-verif-'));
  const asts = files.map(f => {
    const parsed = parse(f.source, f.fileName, { checkFileName: false });
    const parseErrs = parsed.diagnostics.filter(d => d.severity === 'error');
    expect(parseErrs, parseErrs.map(e => `${e.code}: ${e.message}`).join('\n')).toHaveLength(0);
    writeFileSync(join(tmp, f.fileName), f.source, 'utf8');
    return { file: f.fileName, ast: parsed.ast! };
  });
  const checked = checkProgram(asts, { skipRuntimeChecks: true });
  const errs = checked.diagnostics.filter(d => d.severity === 'error');
  expect(errs, errs.map(e => `${e.code}: ${e.message}`).join('\n')).toHaveLength(0);
  const area =
    targetAreaName !== undefined
      ? checked.program.areas.get(targetAreaName)!
      : checked.program.areaOrder[checked.program.areaOrder.length - 1]!;
  symlinkSync(resolve(REPO_ROOT, 'node_modules'), join(tmp, 'node_modules'));
  const oraclePath = join(tmp, `${area.areaName}.oracle.ts`);
  writeFileSync(oraclePath, generateOracleCode(area, checked.program), 'utf8');
  const oracle = (await import(pathToFileURL(oraclePath).href)) as OracleModuleLike;
  const ctx: AreaRunnerContext = {
    area,
    program: checked.program,
    config: parseCanonConfig(''),
    workspaceRoot: tmp,
    oracle,
    oraclePath,
    outGenDir: tmp,
    boundAdapters: [],
  };
  return { tmp, ctx, area, program: checked.program, oracle, irArea: getOrLowerArea(area, checked.program) };
}

function runSubprocessCli(args: readonly string[], cwd: string) {
  const proc = Bun.spawnSync(['bun', resolve(REPO_ROOT, 'src/cli/bin.ts'), ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString('utf8'),
    stderr: proc.stderr.toString('utf8'),
  };
}

describe('v0.9 audit verification integrity & subprocess adapter fixes', () => {
  test('#1: transitive rule body changes invalidate fingerprint and warm cache never hides regressions', async () => {
    const specV1 = `
canon 0.9
area warm_cache
rule inner(x: Int) -> Bool
  because "Inner helper rule."
  = true
rule accepts(x: Int) -> Bool
  because "Delegates to inner helper."
  = inner(x)
law accepts_special [pure]
  because "Checks both 999999 and 888888."
{
  for any x: Int:
    (x == 999999 or x == 888888) implies accepts(x)
}
`;
    const specV2 = specV1.replace('= true', '= x != 999999');

    const v1 = await compileAndLoadArea([{ fileName: 'warm_cache.canon', source: specV1 }]);
    const v2 = await compileAndLoadArea([{ fileName: 'warm_cache.canon', source: specV2 }]);
    try {
      // Fingerprint MUST change when a transitively referenced rule body changes.
      const fp1 = computeLawGuardFingerprint(v1.irArea.laws[0]!, v1.irArea, v1.program);
      const fp2 = computeLawGuardFingerprint(v2.irArea.laws[0]!, v2.irArea, v2.program);
      expect(fp2).not.toBe(fp1);

      // Step 1: Run v1 to populate cache with a passing witness (888888 passes both v1 and v2!).
      const cacheDir = join(v1.tmp, 'witnesses');
      const res1 = await runLawObligations(v1.ctx, { witnessCacheDir: cacheDir, runs: 20, seed: 3 });
      expect(res1.diagnostics).toHaveLength(0);
      expect(res1.outcomes[0]?.status).toBe('covered');

      const obId = res1.outcomes[0]!.obligationId;
      const savedPath = join(cacheDir, witnessFileNameForObligation(obId));
      expect(existsSync(savedPath)).toBe(true);
      const saved = parseCoverageWitnessJson(readFileSync(savedPath, 'utf8'), savedPath);

      // Step 2: Run v2 with the original cache -> invalidated by fingerprint AND fails E506 at 999999.
      const res2 = await runLawObligations(v2.ctx, { witnessCacheDir: cacheDir, runs: 20, seed: 3 });
      expect(res2.cacheStats.staleInvalidated).toBeGreaterThanOrEqual(1);
      expect(res2.outcomes[0]?.status).toBe('failed');
      expect(res2.diagnostics.some(d => d.code === 'E506')).toBe(true);
      expect(JSON.stringify(res2.outcomes[0]?.counterexample, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))).toContain('999999');

      // Step 3: Even if a cached passing witness (888888) has a MATCHING fingerprint on v2,
      // fresh falsification search MUST still run and catch 999999!
      const forgedDir = join(v2.tmp, 'forged-witnesses');
      mkdirSync(forgedDir, { recursive: true });
      const forgedPath = join(forgedDir, witnessFileNameForObligation(obId));
      writeFileSync(
        forgedPath,
        serializeCoverageWitnessJson({
          ...saved,
          pureArgs: [{ $int: '888888' }],
          guardFingerprint: fp2,
        }),
        'utf8',
      );
      const res3 = await runLawObligations(v2.ctx, { witnessCacheDir: forgedDir, runs: 20, seed: 3 });
      expect(res3.outcomes[0]?.status).toBe('failed');
      expect(res3.diagnostics.some(d => d.code === 'E506')).toBe(true);
      expect(JSON.stringify(res3.outcomes[0]?.counterexample, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))).toContain('999999');

      // Step 4: A cached kind='failure' witness that now passes on replay MUST be overwritten with kind='coverage'.
      writeFileSync(
        forgedPath,
        serializeCoverageWitnessJson({
          ...saved,
          kind: 'failure',
          pureArgs: [{ $int: '888888' }],
          guardFingerprint: fp1,
        }),
        'utf8',
      );
      const res4 = await runLawObligations(v1.ctx, { witnessCacheDir: forgedDir, runs: 20, seed: 3 });
      expect(res4.outcomes[0]?.status).toBe('covered');
      const overwritten = parseCoverageWitnessJson(readFileSync(forgedPath, 'utf8'), forgedPath);
      expect(overwritten.kind).toBe('coverage');
    } finally {
      rmSync(v1.tmp, { recursive: true, force: true });
      rmSync(v2.tmp, { recursive: true, force: true });
    }
  });

  test('#4: subprocess project() throws on unexpected unmapped entity rows instead of dropping them', async () => {
    const pyServer = `
import json, sys
for line in sys.stdin:
    req = json.loads(line)
    op = req.get("op")
    if op == "hello":
        out = {"ok": True, "protocol": 1, "name": "py-stray", "capabilities": {"hydrate": False, "query": False, "concurrency": False}}
    elif op == "init":
        out = {"ok": True, "driver": "d1", "boundAtoms": {}}
    elif op == "project":
        out = {"ok": True, "state": {"entities": {"Account": {"ghost-row-99": {"balance": {"$int": "0"}}}}, "state": {}}}
    elif op == "teardown":
        sys.stdout.write(json.dumps({"ok": True}) + "\\n")
        sys.stdout.flush()
        break
    else:
        out = {"ok": False, "error": "unknown"}
    sys.stdout.write(json.dumps(out) + "\\n")
    sys.stdout.flush()
`;
    const adapter = createSubprocessSpecAdapter({
      name: 'py-stray',
      command: ['python3', '-c', pyServer],
      timeoutMs: 5000,
    });
    const handles = new HandleTable();
    const emptyState: OracleStateLike = { atoms: {}, entities: {}, state: {}, bounds: {}, nextEntityIds: {} };
    const driver = await adapter.init(emptyState.atoms, handles.createInitHandles(emptyState));
    handles.finalizeInit(emptyState);
    try {
      await expect(adapter.project!(driver, handles.asQueryHandles())).rejects.toThrow(/unexpected unmapped Account row "ghost-row-99"/);
    } finally {
      await adapter.teardown!(driver);
    }
  });

  test('#5: canon test --area canon_registry --seed 41 --runs 5 exits 0 and keeps [reachable] step laws supported', () => {
    const res = runSubprocessCli(['test', '--area', 'canon_registry', '--seed', '41', '--runs', '5', '--json', '--coverage-report'], REPO_ROOT);
    expect(res.exitCode, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`).toBe(0);
    expect(res.stderr).not.toContain('Unsupported built-in');
    const parsed = JSON.parse(res.stdout) as {
      coverageReport: { obligations: readonly { law: string; status: string }[] };
    };
    const byLaw = new Map(parsed.coverageReport.obligations.map(o => [o.law, o.status]));
    expect(byLaw.get('refused_registration_preserves_registry')).toBeDefined();
    expect(byLaw.get('refused_registration_preserves_registry')).not.toBe('unsupported');
    expect(byLaw.get('registry_lookup_agreement')).toBe('unsupported');
  });

  test('#6: aliased variable ordering (z == a) runs cleanly without unbound slot crash or out-of-domain values', async () => {
    const spec = `
canon 0.9
area alias_order
law z_eq_a [pure]
  because "Checks aliased variables when first binder follows second alphabetically."
{
  for any z: Int, a: Int:
    z == a implies z == a
}
law z_eq_a_refined [pure]
  because "Checks aliased variables with distinct refined domains stay within each domain."
{
  for any z: Int(min: 1, max: 10), a: Int(min: 5, max: 20):
    z == a implies (z <= 10 and a >= 5)
}
`;
    const loaded = await compileAndLoadArea([{ fileName: 'alias_order.canon', source: spec }]);
    try {
      const res = await runLawObligations(loaded.ctx, { runs: 20, seed: 13 });
      expect(res.diagnostics).toHaveLength(0);
      expect(res.outcomes.find(o => o.law === 'z_eq_a')?.status).toBe('covered');
      expect(res.outcomes.find(o => o.law === 'z_eq_a_refined')?.status).toBe('covered');
    } finally {
      rmSync(loaded.tmp, { recursive: true, force: true });
    }
  });

  test('#7: String(format: email) conditional law produces zero false failures on invalid strings', async () => {
    const spec = `
canon 0.9
area email_fmt
type Email = String(format: email, len: 5..64)
law email_has_at [pure]
  because "Valid Email values must always contain @ and never test empty strings."
{
  for any e: Email:
    len(e) >= 5 implies contains(e, "@")
}
`;
    const loaded = await compileAndLoadArea([{ fileName: 'email_fmt.canon', source: spec }]);
    try {
      const res = await runLawObligations(loaded.ctx, { runs: 20, seed: 17 });
      expect(res.diagnostics).toHaveLength(0);
      expect(res.outcomes[0]?.status).toBe('covered');
      expect(res.outcomes[0]?.guardHits).toBeGreaterThan(0);
    } finally {
      rmSync(loaded.tmp, { recursive: true, force: true });
    }
  });

  test('#8: canon test --json --coverage-report serializes falsified Int law BigInt counterexample cleanly', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'canon-audit-bigint-'));
    try {
      const spec = `
canon 0.9
area bigint_fail
law always_small [pure]
  because "Intentionally fails at 100 to verify BigInt JSON serialization."
{
  for any x: Int:
    x == 100 implies x < 50
}
`;
      writeFileSync(join(tmp, 'bigint_fail.canon'), spec, 'utf8');
      const res = runSubprocessCli(['test', 'bigint_fail.canon', '--json', '--coverage-report', '--seed', '1', '--runs', '5'], tmp);
      expect(res.exitCode).toBe(1);
      expect(res.stderr).not.toContain('serialize BigInt');
      const parsed = JSON.parse(res.stdout) as {
        diagnostics: readonly { code: string }[];
        coverageReport: { summary: { failed: number }; obligations: readonly { counterexample?: unknown }[] };
      };
      expect(parsed.diagnostics.some(d => d.code === 'E506')).toBe(true);
      expect(parsed.coverageReport.summary.failed).toBe(1);
      expect(parsed.coverageReport.obligations[0]?.counterexample).toEqual([{ $int: '100' }]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('#13: subprocess created handles are keyed by (kind, realId) and never rewrite plain strings', async () => {
    const pyServer = `
import json, sys
for line in sys.stdin:
    req = json.loads(line)
    op = req.get("op")
    if op == "hello":
        out = {"ok": True, "protocol": 1, "name": "py-kinds", "capabilities": {"hydrate": False, "query": False, "concurrency": False}}
    elif op == "init":
        out = {"ok": True, "driver": "d1", "boundAtoms": {}}
    elif op == "apply":
        out = {
            "ok": True,
            "created": {"Foo": ["1"], "Bar": ["1"]},
            "value": {
                "foo": {"$handle": {"kind": "Foo", "id": "1"}},
                "bar": {"$handle": {"kind": "Bar", "id": "1"}},
                "label": "1",
            },
        }
    elif op == "teardown":
        sys.stdout.write(json.dumps({"ok": True}) + "\\n")
        sys.stdout.flush()
        break
    else:
        out = {"ok": False, "error": "unknown"}
    sys.stdout.write(json.dumps(out) + "\\n")
    sys.stdout.flush()
`;
    const adapter = createSubprocessSpecAdapter({
      name: 'py-kinds',
      command: ['python3', '-c', pyServer],
      timeoutMs: 5000,
    });
    const handles = new HandleTable();
    const emptyState: OracleStateLike = { atoms: {}, entities: {}, state: {}, bounds: {}, nextEntityIds: {} };
    const driver = await adapter.init(emptyState.atoms, handles.createInitHandles(emptyState));
    handles.finalizeInit(emptyState);
    try {
      const session = handles.beginStep(emptyState);
      const res = (await adapter.step(driver, { action: 'make_both', args: {} }, session.handles)) as {
        readonly action: string;
        readonly result: { readonly foo: string; readonly bar: string; readonly label: string };
      };
      expect(res.result).toEqual({ foo: 'Foo#1', bar: 'Bar#1', label: '1' });
    } finally {
      await adapter.teardown!(driver);
    }
  });
});
