import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import {
  checkProgram,
  computeLawGuardFingerprint,
  evaluateTransplantedLawWitnessRepro,
  extractAreaLawObligations,
  lowerProgram,
  makeDiagnostic,
  makeSpan,
  parse,
  type CoverageWitnessFile,
} from '../src/core/index.ts';
import { buildPythonAreaCoverageReport } from '../src/targets/python/py-witness-out.ts';

const ROOT = join(import.meta.dir, '..');
const ZERO_SPAN = makeSpan({ line: 1, col: 1, offset: 0 }, { line: 1, col: 1, offset: 0 });

function checkInline(src: string, file = 'p.canon') {
  const parsed = parse(src, file, { checkFileName: false });
  if (parsed.ast === null) throw new Error(`Parse failed: ${parsed.diagnostics.map(d => d.message).join('; ')}`);
  const checked = checkProgram([{ file, ast: parsed.ast }]);
  return { program: checked.program, diagnostics: [...parsed.diagnostics, ...checked.diagnostics] };
}

function withTempWorkspace<T>(prefix: string, files: Record<string, string>, fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const abs = join(dir, rel);
      mkdirSync(join(abs, '..'), { recursive: true });
      writeFileSync(abs, content, 'utf8');
    }
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runCanonTest(cwd: string, args: readonly string[]) {
  return spawnSync(process.execPath, [join(ROOT, 'src', 'cli', 'bin.ts'), 'test', ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 45_000,
    env: { ...process.env, NO_COLOR: '1' },
  });
}

describe('v09-audit2 verification fixes (#3, #4, #5)', () => {
  test('#3 Python coverage honesty requires positive guard-hit evidence', () => {
    const impSpec = `canon 1.0\narea py_imp\nlaw imp [pure] because "impossible guard" {\n  for any y: Int: y != y implies false\n}`;
    const imp = checkInline(impSpec, 'py_imp.canon');
    const impArea = imp.program.areas.get('py_imp')!;
    const noHit = buildPythonAreaCoverageReport({
      area: impArea,
      program: imp.program,
      workspaceRoot: '/tmp',
      executedModel: true,
      diagnostics: [],
    });
    expect(noHit.report.obligations[0]?.status).toBe('budget_exhausted');

    const skipSpec = `canon 1.0\narea py_skip\nlaw a [pure] because "fails first" {\n  for any x: Int(min: 0, max: 5): x == x implies false\n}\nlaw b [pure] because "skipped second" {\n  for any x: Int(min: 0, max: 5): x >= 0 implies x + 1 > 0\n}`;
    const skip = checkInline(skipSpec, 'py_skip.canon');
    const skipArea = skip.program.areas.get('py_skip')!;
    const skipRep = buildPythonAreaCoverageReport({
      area: skipArea,
      program: skip.program,
      workspaceRoot: '/tmp',
      executedModel: true,
      diagnostics: [makeDiagnostic('E506', 'py_skip.canon', ZERO_SPAN, "Law 'a' failed", { area: 'py_skip' })],
      lawHits: [{ law: 'a', context: 'model_only', hits: 1, runs: 5 }],
    });
    expect(skipRep.report.obligations.find(o => o.law === 'a')?.status).toBe('failed');
    expect(skipRep.report.obligations.find(o => o.law === 'b')?.status).toBe('budget_exhausted');

    const okSpec = `canon 1.0\narea py_ok\nlaw g [pure] because "positive hit" {\n  for any x: Int(min: 0, max: 5): x == 2 implies x + 1 == 3\n}`;
    const ok = checkInline(okSpec, 'py_ok.canon');
    const okArea = ok.program.areas.get('py_ok')!;
    const okRep = buildPythonAreaCoverageReport({
      area: okArea,
      program: ok.program,
      workspaceRoot: '/tmp',
      executedModel: true,
      diagnostics: [],
      lawHits: [{ law: 'g', context: 'model_only', hits: 3, runs: 20 }],
    });
    const okOb = okRep.report.obligations.find(o => o.law === 'g');
    expect(okOb?.status).toBe('covered');
    expect(okOb?.guardHits).toBe(3);

    // Live Python CLI end-to-end check: impossible guard is budget_exhausted, satisfiable guard is covered.
    const toml = `[project]\nspec_version = "1.0"\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "python"\n\n[verification]\nfc_runs = 20\n`;
    const bothSpec = `canon 1.0\narea py_cli\nlaw imp [pure] because "impossible guard" {\n  for any y: Int: y != y implies false\n}\nlaw sat [pure] because "always satisfied" {\n  for any x: Int(min: 0, max: 5): x >= 0 implies x + 1 > 0\n}`;
    withTempWorkspace('audit2-py-', { 'canon.toml': toml, 'specs/py_cli.canon': bothSpec }, dir => {
      const res = runCanonTest(dir, ['--target', 'python', '--coverage-report', '--json']);
      expect(res.status).toBe(0);
      const parsed = JSON.parse(res.stdout.trim()) as {
        coverageReport: { obligations: { law: string; status: string; guardHits: number }[] };
      };
      const impOb = parsed.coverageReport.obligations.find(o => o.law === 'imp');
      const satOb = parsed.coverageReport.obligations.find(o => o.law === 'sat');
      expect(impOb?.status).toBe('budget_exhausted');
      expect(impOb?.guardHits).toBe(0);
      expect(satOb?.status).toBe('covered');
      expect((satOb?.guardHits ?? 0) > 0).toBe(true);
    });
  });

  test('#4 law witness repro rejects invalid email, out-of-range int, and invalid state field', () => {
    const evalCase = (
      areaName: string,
      baseSrc: string,
      headSrc: string,
      pureArgs: readonly unknown[],
      trace?: CoverageWitnessFile['trace'],
    ) => {
      const base = checkInline(baseSrc, `${areaName}.canon`);
      const head = checkInline(headSrc, `${areaName}.canon`);
      const ir = lowerProgram(base.program).areas.get(areaName)!;
      const irLaw = ir.laws.find(l => l.name === 'l')!;
      const ob = extractAreaLawObligations(base.program.areas.get(areaName)!, base.program)[0]!;
      const witness: CoverageWitnessFile = {
        version: 1,
        kind: 'coverage',
        obligationId: ob.id,
        area: areaName,
        law: 'l',
        mode: irLaw.mode,
        stateOrigin: 'constructed',
        guardFingerprint: computeLawGuardFingerprint(irLaw, ir, base.program),
        seed: 1,
        pureArgs,
        ...(trace !== undefined ? { trace } : {}),
      };
      return evaluateTransplantedLawWitnessRepro({
        entry: { kind: 'law', area: areaName, lawName: 'l', witnessPath: 'w.json', target: { kind: 'spec' }, span: ZERO_SPAN },
        witness,
        headProgram: head.program,
        baseSpecFiles: [{ path: `${areaName}.canon`, content: baseSrc }],
        baseSha: '0000000000000000000000000000000000000000',
        taskFile: '.canon/task.canon',
      });
    };

    const emailBad = evalCase(
      'email_r',
      `canon 1.0\narea email_r\nlaw l [pure] because "email base" {\n  for any e: String(format: email): e != "a@b.com" implies false\n}`,
      `canon 1.0\narea email_r\nlaw l [pure] because "email head" {\n  for any e: String(format: email): e != "a@b.com" implies true\n}`,
      [''],
    );
    expect(emailBad.kind).toBe('head_error');

    const rangeBad = evalCase(
      'range_r',
      `canon 1.0\narea range_r\nlaw l [pure] because "range base" {\n  for any x: Int(min: 1, max: 5): x == 3 implies false\n}`,
      `canon 1.0\narea range_r\nlaw l [pure] because "range head" {\n  for any x: Int(min: 1, max: 5): x == 3 implies true\n}`,
      [999n],
    );
    expect(rangeBad.kind).toBe('head_error');

    const stateBad = evalCase(
      'st_r',
      `canon 1.0\narea st_r\nstate { var n: Int(min: 0, max: 5) = 1 }\nlaw l [reachable] because "state base" {\n  state.n > 0 implies false\n}`,
      `canon 1.0\narea st_r\nstate { var n: Int(min: 0, max: 5) = 1 }\nlaw l [reachable] because "state head" {\n  state.n > 0 implies true\n}`,
      [],
      { version: '1', area: 'st_r', initialState: { state: { n: 99 } }, steps: [] },
    );
    expect(stateBad.kind).toBe('head_error');

    const malformedDec = evalCase(
      'dec_r',
      `canon 1.0\narea dec_r\nlaw l [pure] because "dec base" {\n  for any d: Decimal(10, 2): d == d implies false\n}`,
      `canon 1.0\narea dec_r\nlaw l [pure] because "dec head" {\n  for any d: Decimal(10, 2): d == d implies true\n}`,
      ['not-a-decimal'],
    );
    expect(malformedDec.kind).toBe('head_error');
    if (malformedDec.kind === 'head_error') expect(malformedDec.diagnostic.code).toBe('E703');

    const widenedDomain = evalCase(
      'wide_r',
      `canon 1.0\narea wide_r\nlaw l [pure] because "narrow base" {\n  for any x: Int(min: 1, max: 5): x >= 1 implies true\n}`,
      `canon 1.0\narea wide_r\nlaw l [pure] because "widened head" {\n  for any x: Int(min: 1, max: 10): x == 8 implies true\n}`,
      [8n],
    );
    expect(widenedDomain.kind).toBe('baseline_error');
    if (widenedDomain.kind === 'baseline_error') expect(widenedDomain.diagnostic.code).toBe('E703');

    // Codex b3 #1: valid typed witnesses (Duration, Timestamp, subset, atom handle, Interval<Int>) succeed
    expect(
      evalCase(
        'dur_r',
        `canon 1.0\narea dur_r\nlaw l [pure] because "dur base" {\n  for any d: Duration: ticks_of(d) == 5000 implies false\n}`,
        `canon 1.0\narea dur_r\nlaw l [pure] because "dur head" {\n  for any d: Duration: ticks_of(d) == 5000 implies true\n}`,
        [5000n],
      ).kind,
    ).toBe('ready');
    expect(
      evalCase(
        'ts_r',
        `canon 1.0\narea ts_r\nlaw l [pure] because "ts base" {\n  for any t: Timestamp: ticks_of(t) == 1000 implies false\n}`,
        `canon 1.0\narea ts_r\nlaw l [pure] because "ts head" {\n  for any t: Timestamp: ticks_of(t) == 1000 implies true\n}`,
        [1000n],
      ).kind,
    ).toBe('ready');
    expect(
      evalCase(
        'sub_r',
        `canon 1.0\narea sub_r\nenum Role = owner | staff | guest\n  subset Admin = owner | staff\nlaw l [pure] because "sub base" {\n  for any r: Admin: r == owner implies false\n}`,
        `canon 1.0\narea sub_r\nenum Role = owner | staff | guest\n  subset Admin = owner | staff\nlaw l [pure] because "sub head" {\n  for any r: Admin: r == owner implies true\n}`,
        ['owner'],
      ).kind,
    ).toBe('ready');
    // Invalid subset member (valid parent enum, outside subset) still fails E703
    const subBad = evalCase(
      'sub_bad',
      `canon 1.0\narea sub_bad\nenum Role = owner | staff | guest\n  subset Admin = owner | staff\nlaw l [pure] because "sub base" {\n  for any r: Admin: r == owner implies false\n}`,
      `canon 1.0\narea sub_bad\nenum Role = owner | staff | guest\n  subset Admin = owner | staff\nlaw l [pure] because "sub head" {\n  for any r: Admin: r == owner implies true\n}`,
      ['guest'],
    );
    expect(subBad.kind).toBe('head_error');
    if (subBad.kind === 'head_error') expect(subBad.diagnostic.code).toBe('E703');

    expect(
      evalCase(
        'atom_r',
        `canon 1.0\narea atom_r\natom Tok bound 4\nlaw l [pure] because "atom base" {\n  for any a: Tok: a == a implies false\n}`,
        `canon 1.0\narea atom_r\natom Tok bound 4\nlaw l [pure] because "atom head" {\n  for any a: Tok: a == a implies true\n}`,
        ['Tok#1'],
      ).kind,
    ).toBe('ready');
    expect(
      evalCase(
        'iv_r',
        `canon 1.0\narea iv_r\nlaw l [pure] because "iv base" {\n  for any iv: Interval<Int>: iv.start <= iv.end implies false\n}`,
        `canon 1.0\narea iv_r\nlaw l [pure] because "iv head" {\n  for any iv: Interval<Int>: iv.start <= iv.end implies true\n}`,
        [{ start: 1n, end: 3n }],
      ).kind,
    ).toBe('ready');

    // Codex b3 #4: reduced-arity witness fails closed as baseline_error / E703
    const arityMismatch = evalCase(
      'arity_r',
      `canon 1.0\narea arity_r\nlaw l [pure] because "two-arg base" {\n  for any x: Int, y: Int: x == y implies true\n}`,
      `canon 1.0\narea arity_r\nlaw l [pure] because "one-arg head" {\n  for any x: Int: x == 1 implies true\n}`,
      [1n],
    );
    expect(arityMismatch.kind).toBe('baseline_error');
    if (arityMismatch.kind === 'baseline_error') expect(arityMismatch.diagnostic.code).toBe('E703');
  });

  test('#5 --no-witness-cache and --coverage-report preserve failure detection across sparse, email, alias, and transitive rule specs', () => {
    const toml = `[project]\nspec_version = "1.0"\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n\n[verification]\nfc_runs = 30\n`;

    const sparseSpec = `canon 1.0\narea sparse_gate1\nlaw sparse_fail [pure] because "sparse failing law" {\n  for any x: Int(min: 0, max: 1000000): x == 777777 implies x < 0\n}`;
    withTempWorkspace('audit2-inv-', { 'canon.toml': toml, 'specs/sparse_gate1.canon': sparseSpec }, dir => {
      for (const flags of [
        ['--json'],
        ['--no-witness-cache', '--json'],
        ['--coverage-report', '--json'],
        ['--no-witness-cache', '--coverage-report', '--json'],
      ]) {
        const res = runCanonTest(dir, flags);
        expect(res.status).toBe(1);
        const parsed = JSON.parse(res.stdout.trim()) as { diagnostics?: { code: string }[] } | { code: string }[];
        const diags = Array.isArray(parsed) ? parsed : (parsed.diagnostics ?? []);
        expect(diags.some(d => d.code === 'E506')).toBe(true);
      }
    });

    const emailSpec = `canon 1.0\narea email_ds\nlaw bad_email [pure] because "email format guard" {\n  for any e: String(format: email): e == "boom@example.com" implies false\n}`;
    withTempWorkspace('audit2-email-', { 'canon.toml': toml, 'specs/email_ds.canon': emailSpec }, dir => {
      const res = runCanonTest(dir, ['--no-witness-cache', '--json']);
      expect(res.status).toBe(1);
      expect((JSON.parse(res.stdout.trim()) as { diagnostics: { code: string }[] }).diagnostics.some(d => d.code === 'E506')).toBe(true);
    });

    const aliasSpec = `canon 1.0\narea alias_ds\nlaw bad_alias [pure] because "reverse alias guard" {\n  for any z: Int(min: 0, max: 100000), a: Int(min: 0, max: 100000):\n    z == a and z == 77777 implies false\n}`;
    withTempWorkspace('audit2-alias-', { 'canon.toml': toml, 'specs/alias_ds.canon': aliasSpec }, dir => {
      const res = runCanonTest(dir, ['--no-witness-cache', '--json']);
      expect(res.status).toBe(1);
      expect((JSON.parse(res.stdout.trim()) as { diagnostics: { code: string }[] }).diagnostics.some(d => d.code === 'E506')).toBe(true);
    });

    const fpSpec = `canon 1.0\narea fp_check\nrecord Payload { amount: Int }\nrule inner_ok(x: Int) -> Bool because "inner" = x >= 0\nrule outer_ok(p: Payload) -> Bool because "outer" = inner_ok(p.amount)\nlaw g [pure] because "transitive rule guard" {\n  for any p: Payload: p.amount == 42 implies outer_ok(p)\n}`;
    withTempWorkspace('audit2-fp-', { 'canon.toml': toml, 'specs/fp_check.canon': fpSpec }, dir => {
      const cacheDir = join(dir, '.wcache');
      const passRes = runCanonTest(dir, ['--coverage-report', '--witness-cache', cacheDir, '--json']);
      expect(passRes.status).toBe(0);
      writeFileSync(join(dir, 'specs', 'fp_check.canon'), fpSpec.replace('= x >= 0', '= x < 0'), 'utf8');
      const failRes = runCanonTest(dir, ['--witness-cache', cacheDir, '--json']);
      expect(failRes.status).toBe(1);
      expect((JSON.parse(failRes.stdout.trim()) as { diagnostics: { code: string }[] }).diagnostics.some(d => d.code === 'E506')).toBe(true);
    });
  });
});
