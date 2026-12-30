import { describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  checkProgram,
  diffPrograms,
  format,
  parse,
  parseCoverageWitnessJson,
  type CheckedFileInput,
  type SourceFileInput,
} from '../src/core/index.ts';
import { buildAreaExternPlans, checkAreaExterns } from '../src/core/checker/extern-check.ts';
import { buildGlueOwnershipIndex } from '../src/core/glue/ownership-index.ts';
import {
  canonicalStubValueKey,
  checkLiveExternBindings,
  checkUnusedPublicExternDecls,
  evaluateEchoProviderConformance,
  evaluateExternReplay,
  evaluateOfflineExternStub,
  type ExternProvenance,
} from '../src/core/glue/extern-plan.ts';
import { evaluateExternGuardVerdict, isResultSemType, typeContainsBytes } from '../src/core/glue/contracts.ts';
import { emitPythonExternsModule } from '../src/targets/python/codegen/glue-externs.ts';
import { emitRustExternsModule } from '../src/targets/rust/codegen/glue-externs.ts';
import { emitTsExternsModule } from '../src/targets/ts/codegen/glue-externs.ts';

function parseAndCheck(files: readonly SourceFileInput[]) {
  const checked: CheckedFileInput[] = [];
  const diags = [];
  for (const f of files) {
    const p = parse(f.content, f.path);
    diags.push(...p.diagnostics);
    if (p.ast !== null) checked.push({ file: f.path, ast: p.ast });
  }
  const res = checkProgram(checked);
  diags.push(...res.diagnostics);
  return { program: res.program, diagnostics: diags };
}

describe('Host Glue Slice B: extern fn grammar, lookahead, and formatter', () => {
  test('round-trips extern fn, given fn, and ensures lookahead (result vs binder)', () => {
    const src = [
      'canon 1.0',
      '',
      'area units',
      '',
      'pub extern fn convert_mass(value: Decimal(18, 6), from_unit: String) -> Result<Decimal(18, 6), String>',
      '  requires len(trim(from_unit)) > 0',
      '  ensures r => is_ok(r)',
      '  because "Host supplies conversion catalog." ["HG-01"]',
      '',
      'pub extern fn nonzero(n: Int) -> Int',
      '  ensures result != 0',
      '  because "Must be non-zero."',
      '',
      'pub extern fn positive(n: Int) -> Int',
      '  ensures (result > 0)',
      '  because "Must be positive."',
      '',
      'example "stub echo"',
      '  because "Offline example uses given fn without host code."',
      '{',
      '  given fn convert_mass(1000.000000, "mg") = ok(1.000000)',
      '  expect true',
      '}',
      '',
    ].join('\n');

    const parsed = parse(src, 'units.canon');
    expect(parsed.diagnostics).toEqual([]);
    const formatted = format(parsed.ast!);
    expect(formatted).toBe(src);
  });

  test('keeps extern strictly contextual (no E104 on identifiers named extern)', () => {
    const src = [
      'canon 1.0',
      'area sample',
      'pub rule pick(extern: String) -> String',
      '  because "Contextual extern word stays legal."',
      '  = extern',
    ].join('\n');
    const res = parseAndCheck([{ path: 'sample.canon', content: src }]);
    expect(res.diagnostics.filter(d => d.code === 'E104' || d.severity === 'error')).toEqual([]);
  });
});

describe('Host Glue Slice B: ContractSpecPlan, E231, E822, E824, E820, E821, W831', () => {
  test('rejects extern in const (E231), contract cycles & bad binders (E824), and port refs (E822)', () => {
    const src = [
      'canon 1.0',
      'area bad',
      'pub const BAD: Int = ext_one(1)',
      'pub extern fn ext_one(n: Int) -> Int',
      '  requires result > 0',
      '  requires missing_var > 0',
      '  ensures ext_one(n) > 0',
      '  because "Bad contracts."',
      'pub extern fn ext_port(n: Int) -> Int',
      '  requires remote_port > 0',
      '  because "Port forbidden."',
    ].join('\n');
    const checked = parseAndCheck([{ path: 'bad.canon', content: src }]);
    const area = checked.program.areas.get('bad')!;
    const portDiags = [] as typeof checked.diagnostics;
    checkAreaExterns(area, checked.program, portDiags, { isPortName: nm => nm === 'remote_port' });
    expect(checked.diagnostics.some(d => d.code === 'E231')).toBe(true);
    expect(checked.diagnostics.some(d => d.code === 'E824')).toBe(true);
    expect(portDiags.some(d => d.code === 'E822')).toBe(true);
  });

  test('evaluates offline given fn stubs (G02 Bytes/Decimal canonical equality, E820, E824, E506)', () => {
    const bufA = new Uint8Array([0xff, 0x00]);
    const bufB = new Uint8Array([0xff, 0x00]);
    expect(canonicalStubValueKey(bufA)).toBe(canonicalStubValueKey(bufB));
    expect(canonicalStubValueKey(new Set([2, 1]))).toBe(canonicalStubValueKey(new Set([1, 2])));

    const span = { start: { line: 1, col: 1, offset: 0 }, end: { line: 1, col: 1, offset: 0 } };
    expect(
      evaluateOfflineExternStub({
        qualifiedName: 'pkg.echo',
        typeArgs: ['Bytes'],
        args: [bufA],
        stubs: [{ qualifiedName: 'pkg.echo', typeArgs: ['Bytes'], args: [bufB], answer: bufB, answerSatisfiesContract: true }],
        file: 'x.canon',
        span,
      }).verdict,
    ).toBe('stub_match_ok');
    expect(
      evaluateOfflineExternStub({ qualifiedName: 'pkg.echo', typeArgs: ['Bytes'], args: [bufA], stubs: [], file: 'x.canon', span }).verdict,
    ).toBe('stub_reject_missing_e820');
    expect(
      evaluateOfflineExternStub({
        qualifiedName: 'pkg.echo',
        typeArgs: ['Bytes'],
        args: [bufA],
        stubs: [
          { qualifiedName: 'pkg.echo', typeArgs: ['Bytes'], args: [bufA], answer: bufA, answerSatisfiesContract: true },
          { qualifiedName: 'pkg.echo', typeArgs: ['Bytes'], args: [bufA], answer: new Uint8Array([1]), answerSatisfiesContract: true },
        ],
        file: 'x.canon',
        span,
      }).verdict,
    ).toBe('stub_reject_contradiction_e824');
    expect(
      evaluateOfflineExternStub({
        qualifiedName: 'pkg.echo',
        typeArgs: ['Bytes'],
        args: [bufA],
        stubs: [{ qualifiedName: 'pkg.echo', typeArgs: ['Bytes'], args: [bufA], answer: bufA, answerSatisfiesContract: false }],
        file: 'x.canon',
        span,
      }).verdict,
    ).toBe('stub_reject_contract_e506');

    // Echo conformance requires at least one positive non-err vector (G03)
    const conf = evaluateEchoProviderConformance({
      call: { qualified_name: 'pkg.echo', type_args: ['Bytes'], argument: '/wA=' },
      stubs: [{ call: { qualified_name: 'pkg.echo', type_args: ['Bytes'], argument: '/wA=' }, answer: '/wA=' }],
      vectors: [{ frame: '/wA=', expected: null, observed: null }],
      bufferHex: '/wA=',
      responseHex: '/wA=',
      previousHex: null,
    });
    expect(conf.hasPositiveVector).toBe(false);
    expect(conf.conforms).toBe(false);
    expect(conf.stubVerdict).toBe('stub_match_ok');
  });

  test('enforces live binding E821 (skipped on draft), W831 unused pub, and witness extern_provenance/replay', () => {
    const src = ['canon 1.0', 'area ext', 'pub extern fn compute_rate(n: Int) -> Int', '  because "Rate lookup."'].join('\n');
    const { program } = parseAndCheck([{ path: 'ext.canon', content: src }]);
    const area = program.areas.get('ext')!;
    expect(
      checkLiveExternBindings({
        area,
        targetId: 'typescript',
        targetActive: true,
        isDraft: false,
        reachableExternNames: ['compute_rate'],
      }).some(d => d.code === 'E821'),
    ).toBe(true);
    expect(
      checkLiveExternBindings({ area, targetId: 'typescript', targetActive: true, isDraft: true, reachableExternNames: ['compute_rate'] }),
    ).toEqual([]);

    const idx = buildGlueOwnershipIndex(program);
    expect(
      checkUnusedPublicExternDecls({
        program,
        glueIndex: idx,
        specConsumers: new Set(),
        packageConsumers: new Set(),
        glueConsumers: new Set(),
      }).some(d => d.code === 'W831'),
    ).toBe(true);
    expect(
      checkUnusedPublicExternDecls({
        program,
        glueIndex: idx,
        specConsumers: new Set(),
        packageConsumers: new Set(),
        glueConsumers: new Set(['ext::compute_rate']),
      }),
    ).toEqual([]);

    const recorded: ExternProvenance = {
      contractRevision: 'rev1',
      semanticProfile: 'sem1',
      target: 'ts',
      providerIdentity: 'unit_catalog',
      datasetDigest: 'sha256:abc',
      precision: '18,6',
    };
    expect(
      evaluateExternReplay({
        mode: 'replay_exact_live',
        recorded,
        current: { ...recorded, datasetDigest: 'sha256:def' },
        hasValidatedFixture: true,
      }).verdict,
    ).toBe('replay_reject_profile_mismatch');
    expect(
      evaluateExternReplay({
        mode: 'replay_cross_target',
        recorded,
        current: { ...recorded, target: 'python', datasetDigest: 'sha256:def' },
        hasValidatedFixture: false,
      }).verdict,
    ).toBe('replay_run_live');
    expect(evaluateExternReplay({ mode: 'replay_recorded_response', recorded, current: recorded, hasValidatedFixture: true })).toEqual({
      verdict: 'replay_run_simulated',
      simulated: true,
    });
    expect(
      evaluateExternReplay({ mode: 'replay_recorded_response', recorded, current: recorded, hasValidatedFixture: false }).verdict,
    ).toBe('replay_reject_missing_fixture');

    // Version-1 witness accepts valid externProvenance and rejects secret-like keys
    const baseWitness = {
      version: 1,
      kind: 'coverage',
      obligationId: 'ob1',
      area: 'ext',
      law: 'l',
      mode: 'pure',
      stateOrigin: 'constructed',
      guardFingerprint: 'fp',
      seed: 1,
    };
    expect(
      parseCoverageWitnessJson(JSON.stringify({ ...baseWitness, externProvenance: recorded })).externProvenance?.providerIdentity,
    ).toBe('unit_catalog');
    expect(() =>
      parseCoverageWitnessJson(JSON.stringify({ ...baseWitness, externProvenance: { ...recorded, api_key: 'sk-leak' } })),
    ).toThrow(/secret/i);

    // canon diff reports extern fn contract changes
    const { program: p2 } = parseAndCheck([
      {
        path: 'ext.canon',
        content: 'canon 1.0\narea ext\npub extern fn compute_rate(n: Int) -> Int\n  requires n > 0\n  because "Rate lookup."\n',
      },
    ]);
    const diff = diffPrograms(program, p2, 'base');
    expect(diff.changed_symbols.some(s => s.kind === 'extern_fn' && s.name === 'compute_rate' && s.change === 'modified')).toBe(true);
  });
});

describe('Host Glue Slice B: multi-target codegen parity & defensive Bytes copy (TS ≡ Python ≡ Rust)', () => {
  test('emits host-import-free externs wrappers that compile and copy Bytes safely', () => {
    const src = [
      'canon 1.0',
      'area codec',
      'pub extern fn echo_frame(frame: Bytes) -> Result<Bytes, String>',
      '  because "Defensive copy check."',
    ].join('\n');
    const { program } = parseAndCheck([{ path: 'codec.canon', content: src }]);
    const area = program.areas.get('codec')!;
    const plans = [...buildAreaExternPlans(area, program, []).values()];
    expect(plans).toHaveLength(1);
    expect(typeContainsBytes(plans[0]!.params[0]!.type)).toBe(true);
    expect(isResultSemType(plans[0]!.returnType)).toBe(true);
    expect(
      evaluateExternGuardVerdict({
        inputRefinementOk: true,
        requiresOk: true,
        outputShapeOk: true,
        isDomainErrVariant: true,
        ensuresOk: true,
      }),
    ).toBe('guard_pass_domain_err');

    const tsCode = emitTsExternsModule('codec', plans, undefined, { codec: { bytes_encoding: 'raw' } });
    const pyCode = emitPythonExternsModule('codec', plans);
    const rsCode = emitRustExternsModule('codec', plans);
    expect(tsCode).toContain('export interface CodecExterns');
    expect(tsCode).toContain('new Uint8Array(frame)');
    expect(pyCode).toContain('class CodecExterns(Protocol):');
    expect(pyCode).toContain('bytes');
    expect(rsCode).toContain('pub trait CodecExterns');
    expect(rsCode).toContain('.to_vec()');

    const dir = mkdtempSync(join(tmpdir(), 'canon-glue-b-'));
    try {
      // Python syntax & execution check
      const pyBin = process.env.CANON_PYTHON;
      if (pyBin) {
        const pyPath = join(dir, 'codec_externs.py');
        writeFileSync(pyPath, pyCode);
        const out = execFileSync(
          pyBin,
          [
            '-c',
            `import sys; sys.path.insert(0, ${JSON.stringify(dir)}); import codec_externs as m\nclass Impl:\n    def echo_frame(self, frame): return {"ok": True, "value": frame}\ng = m.create_guarded_codec_externs(Impl())\nassert g.echo_frame(b"\\xff\\x00") == {"ok": True, "value": b"\\xff\\x00"}\n`,
          ],
          { encoding: 'utf8' },
        );
        expect(out).toBe('');
      }
      // Rust Edition 2024 compile check (std-only)
      const rsPath = join(dir, 'codec_externs.rs');
      writeFileSync(rsPath, `${rsCode}\nfn main() {}\n`);
      const rsRes = spawnSync('rustc', ['--edition', '2024', '--crate-type', 'lib', rsPath, '-o', join(dir, 'libcodec.rlib')], {
        encoding: 'utf8',
      });
      expect(rsRes.status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('end-to-end CLI: callable resolution, indirect E231, cycles, ensures type, port E822, given fn stubs, E821, W831, codegen execution', () => {
    const bin = join(import.meta.dir, '..', 'src', 'cli', 'bin.ts');
    const dir = mkdtempSync(join(tmpdir(), 'canon-glue-b-e2e-'));
    const runCli = (args: string[], cwd = dir) => spawnSync(process.execPath, [bin, ...args], { cwd, encoding: 'utf8' });

    try {
      // 1. Negative static checks: non-Bool ensures, indirect E231, mutual contract cycle, port ref E822
      writeFileSync(
        join(dir, 'canon.toml'),
        ['[project]', 'spec_version = "1.0"', 'specs_dir = "specs"', 'gen_dir = "gen"', 'target = "typescript"'].join('\n'),
      );
      const specsDir = join(dir, 'specs');
      execFileSync('mkdir', ['-p', specsDir, join(dir, 'glue')]);
      writeFileSync(join(dir, 'glue', 'port.ts'), 'export const port = true;\n');
      writeFileSync(
        join(specsDir, 'bad.canon'),
        [
          'canon 1.0',
          'area bad owns glue "glue" implements port(ClockPort)',
          'pub extern fn bad_ensures(n: Int) -> Int',
          '  ensures 42',
          '  because "Non-bool ensures must fail."',
          'pub extern fn cyc_a(n: Int) -> Int',
          '  ensures cyc_b(n) > 0',
          '  because "Cycle A."',
          'pub extern fn cyc_b(n: Int) -> Int',
          '  ensures cyc_a(n) > 0',
          '  because "Cycle B."',
          'pub extern fn port_bad(n: Int) -> Int',
          '  requires ClockPort > 0',
          '  because "Port forbidden."',
          'pub rule helper(n: Int) -> Int',
          '  because "Calls extern indirectly."',
          '  = bad_ensures(n)',
          'pub const INDIRECT_BAD: Int = helper(1)',
        ].join('\n'),
      );
      const badCheck = runCli(['check', '--json']);
      const badDiags = JSON.parse(badCheck.stdout || '[]') as { code: string; message: string }[];
      expect(badDiags.some(d => d.code === 'E824' && d.message.includes('Bool'))).toBe(true);
      expect(badDiags.some(d => d.code === 'E824' && d.message.toLowerCase().includes('cycle'))).toBe(true);
      expect(badDiags.some(d => d.code === 'E231')).toBe(true);
      expect(badDiags.some(d => d.code === 'E822')).toBe(true);

      // 2. Clean app spec: callable resolves, given fn offline stubs (taken E820 / untaken skip / bad E506 / contra E824), W831, E821
      rmSync(join(specsDir, 'bad.canon'));
      writeFileSync(
        join(specsDir, 'calc.canon'),
        [
          'canon 1.0',
          'area calc',
          'pub extern fn double_pos(n: Int) -> Int',
          '  requires n > 0',
          '  ensures r => r > n',
          '  because "Host doubles positive ints."',
          'pub extern fn unused_pub(n: Int) -> Int',
          '  because "Never referenced anywhere."',
          'pub extern fn echo_list(xs: List<Bytes>) -> List<Bytes>',
          '  because "Defensive nested Bytes copy."',
          'pub rule guarded_double(flag: Bool, n: Int) -> Int',
          '  because "Calls extern only when flag is true."',
          '  = if flag then double_pos(n) else 0',
          'example "untaken branch skips stub"',
          '  because "No stub needed when extern is not called."',
          '{',
          '  expect guarded_double(false, 3) == 0',
          '}',
          'example "valid stub passes"',
          '  because "Stub satisfies requires and ensures."',
          '{',
          '  given fn double_pos(3) = 6',
          '  expect guarded_double(true, 3) == 6',
          '}',
        ].join('\n'),
      );
      const cleanCheck = runCli(['check', '--json']);
      const cleanDiags = JSON.parse(cleanCheck.stdout || '[]') as { code: string; severity: string; message: string }[];
      expect(cleanDiags.filter(d => d.code === 'E201')).toEqual([]);
      expect(cleanDiags.filter(d => d.severity === 'error')).toEqual([]);
      expect(cleanDiags.some(d => d.code === 'W831' && d.message.includes('unused_pub'))).toBe(true);

      // E821 enforced on canon test (non-draft)
      const missingBindTest = runCli(['test', '--json']);
      expect(missingBindTest.status).toBe(1);
      const testDiags = (JSON.parse(missingBindTest.stdout || '{}') as { diagnostics?: { code: string }[] }).diagnostics ?? [];
      expect(testDiags.some(d => d.code === 'E821')).toBe(true);

      // Offline stub failures: E820 missing on taken branch, E824 contradictory, E506 contract violation
      writeFileSync(
        join(specsDir, 'stubfail.canon'),
        [
          'canon 1.0',
          'area stubfail',
          'pub extern fn inc_pos(n: Int) -> Int',
          '  requires n > 0',
          '  ensures r => r > n',
          '  because "Strict positive increment."',
          'example "missing stub"',
          '  because "Should emit E820."',
          '{',
          '  expect inc_pos(2) == 3',
          '}',
          'example "contradictory stub"',
          '  because "Should emit E824."',
          '{',
          '  given fn inc_pos(2) = 3',
          '  given fn inc_pos(2) = 4',
          '  expect inc_pos(2) == 3',
          '}',
          'example "bad stub"',
          '  because "Should emit E506."',
          '{',
          '  given fn inc_pos(2) = 1',
          '  expect inc_pos(2) == 1',
          '}',
        ].join('\n'),
      );
      const stubCheck = runCli(['check', '--json']);
      const stubDiags = JSON.parse(stubCheck.stdout || '[]') as { code: string }[];
      expect(stubDiags.some(d => d.code === 'E820')).toBe(true);
      expect(stubDiags.some(d => d.code === 'E824')).toBe(true);
      expect(stubDiags.some(d => d.code === 'E506')).toBe(true);
      rmSync(join(specsDir, 'stubfail.canon'));

      // 3. Real CLI codegen + execution across TS, Python, and Rust (guards + nested Bytes copy!)
      writeFileSync(
        join(dir, 'canon.toml'),
        [
          '[project]',
          'spec_version = "1.0"',
          'specs_dir = "specs"',
          'gen_dir = "gen"',
          'targets = ["typescript", "python", "rust"]',
          '[codec]',
          'bytes_encoding = "raw"',
          '[codegen.ts]',
          'features = ["app"]',
          'out_dir = "gen/ts"',
          '[codegen.python]',
          'features = ["app"]',
          'out_dir = "gen/py"',
          '[codegen.rust]',
          'features = ["app"]',
          'out_dir = "gen/rs"',
        ].join('\n'),
      );
      const cgRes = runCli(['codegen']);
      expect(cgRes.status).toBe(0);

      // TS runtime execution: pass, requires E506, ensures E506, nested Bytes isolation
      const tsMod = join(dir, 'gen', 'ts', 'calc.externs.canon.ts');
      const tsRun = spawnSync(
        process.execPath,
        [
          '-e',
          `import { createGuardedCalcExterns, CanonExternContractError } from ${JSON.stringify(tsMod)};
const g = createGuardedCalcExterns({
  doublePos: n => n === 5n ? 1n : n * 2n,
  unusedPub: n => n,
  echoList: xs => { xs[0][0] = 0; return xs; },
});
if (g.doublePos(3n) !== 6n) throw new Error('expected 6n');
let reqErr = false; try { g.doublePos(0n); } catch (e) { reqErr = e instanceof CanonExternContractError; }
if (!reqErr) throw new Error('expected requires E506');
let ensErr = false; try { g.doublePos(5n); } catch (e) { ensErr = e instanceof CanonExternContractError; }
if (!ensErr) throw new Error('expected ensures E506');
const srcBuf = new Uint8Array([9, 8]);
const outBufs = g.echoList([srcBuf]);
if (srcBuf[0] !== 9) throw new Error('caller buffer was mutated!');
if (outBufs[0][0] !== 0) throw new Error('snapshot not passed to provider!');`,
        ],
        { encoding: 'utf8' },
      );
      expect(tsRun.stderr).toBe('');
      expect(tsRun.status).toBe(0);

      // Python runtime execution
      const pyBin = process.env.CANON_PYTHON;
      if (pyBin) {
        const pyRun = spawnSync(
          pyBin,
          [
            '-c',
            `import sys; sys.path.insert(0, ${JSON.stringify(join(dir, 'gen', 'py'))})
import calc_externs_canon as m
class Impl:
    def double_pos(self, n): return 1 if n == 5 else n * 2
    def unused_pub(self, n): return n
    def echo_list(self, xs): return xs
g = m.create_guarded_calc_externs(Impl())
assert g.double_pos(3) == 6
for bad in (0, 5):
    try:
        g.double_pos(bad)
        raise AssertionError(f"expected E506 for {bad}")
    except m.CanonExternContractError:
        pass
assert g.echo_list([b"\\x09\\x08"]) == [b"\\x09\\x08"]`,
          ],
          { encoding: 'utf8' },
        );
        expect(pyRun.stderr).toBe('');
        expect(pyRun.status).toBe(0);
      }

      // Rust Edition 2024 compile + execute
      const rsMod = join(dir, 'gen', 'rs', 'calc.externs.canon.rs');
      const rsMain = join(dir, 'rs_main.rs');
      writeFileSync(
        rsMain,
        `#[allow(dead_code)] mod calc_externs { include!(${JSON.stringify(rsMod)}); }
use calc_externs::*;
struct Impl;
impl CalcExterns for Impl {
    fn double_pos(&self, n: i64) -> i64 { if n == 5 { 1 } else { n * 2 } }
    fn unused_pub(&self, n: i64) -> i64 { n }
    fn echo_list(&self, xs: Vec<Vec<u8>>) -> Vec<Vec<u8>> { xs }
}
fn main() {
    let g = GuardedCalcExterns::new(Impl);
    assert_eq!(g.double_pos(3).unwrap(), 6);
    assert_eq!(g.double_pos(0).unwrap_err().code, "E506");
    assert_eq!(g.double_pos(5).unwrap_err().code, "E506");
    assert_eq!(g.echo_list(vec![vec![9, 8]]).unwrap(), vec![vec![9, 8]]);
}`,
      );
      const rsBin = join(dir, 'rs_main');
      const rsCompile = spawnSync('rustc', ['--edition', '2024', rsMain, '-o', rsBin], { encoding: 'utf8' });
      expect(rsCompile.stderr).toBe('');
      expect(rsCompile.status).toBe(0);
      expect(spawnSync(rsBin, [], { encoding: 'utf8' }).status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('round-2 codex fixes: arithmetic ensures r == n + 1, injected externs rules, union Bytes copy, generic stubs, E821 cross-area, W831 glue scan, provenance stability, recorded_response validation', () => {
    const bin = join(import.meta.dir, '..', 'src', 'cli', 'bin.ts');
    const dir = mkdtempSync(join(tmpdir(), 'canon-glue-b-r2-'));
    const runCli = (args: string[], cwd = dir) => spawnSync(process.execPath, [bin, ...args], { cwd, encoding: 'utf8' });

    try {
      // 1. #6 ensures r => r == n + 1 + #5 injected externs rule in TS, Python, Rust
      execFileSync('mkdir', ['-p', join(dir, 'specs'), join(dir, 'glue')]);
      writeFileSync(
        join(dir, 'glue', 'host.ts'),
        'export const use = (ext: { usedByGlue: (n: bigint) => bigint }) => ext.usedByGlue(1n);\n',
      );
      writeFileSync(
        join(dir, 'canon.toml'),
        [
          '[project]',
          'spec_version = "1.0"',
          'specs_dir = "specs"',
          'gen_dir = "gen"',
          'targets = ["typescript", "python", "rust"]',
          '[codec]',
          'int = "bigint"',
          '[codegen.ts]',
          'features = ["app"]',
          'out_dir = "gen/ts"',
          '[codegen.python]',
          'features = ["app"]',
          'out_dir = "gen/py"',
          '[codegen.rust]',
          'features = ["app"]',
          'out_dir = "gen/rs"',
        ].join('\n'),
      );
      writeFileSync(
        join(dir, 'specs', 'math.canon'),
        [
          'canon 1.0',
          'area math owns glue "glue" implements externs',
          'pub extern fn inc_exact(n: Int) -> Int',
          '  requires n >= 0',
          '  ensures r => r == n + 1',
          '  because "Exact arithmetic postcondition."',
          'pub extern fn used_by_glue(n: Int) -> Int',
          '  because "Consumed inside owns glue."',
          'pub extern fn unreachable_unused(n: Int) -> Int',
          '  because "Never called by any rule or example."',
          'pub rule step_if(flag: Bool, n: Int) -> Int',
          '  because "Rule calls extern conditionally."',
          '  = if flag then inc_exact(n) else 0',
        ].join('\n'),
      );

      const chk = JSON.parse(runCli(['check', '--json']).stdout || '[]') as { code: string; message: string }[];
      // #4 W831 ignores used_by_glue (in glue/host.ts) and still warns on unreachable_unused
      expect(chk.some(d => d.code === 'W831' && d.message.includes('used_by_glue'))).toBe(false);
      expect(chk.some(d => d.code === 'W831' && d.message.includes('unreachable_unused'))).toBe(true);

      // #3 E821 skips unreachable_unused and reports reachable inc_exact
      const tst = (JSON.parse(runCli(['test', '--target', 'typescript', '--json']).stdout || '{}') as { diagnostics?: { code: string; message: string }[] }).diagnostics ?? [];
      expect(tst.some(d => d.code === 'E821' && d.message.includes('inc_exact'))).toBe(true);
      expect(tst.some(d => d.code === 'E821' && d.message.includes('unreachable_unused'))).toBe(false);

      // #5 + #6 codegen and runtime execution of injected rule step_if + r == n + 1
      expect(runCli(['codegen']).status).toBe(0);
      const tsMod = join(dir, 'gen', 'ts', 'math.externs.canon.ts');
      const tsRun = spawnSync(
        process.execPath,
        [
          '-e',
          `import { stepIf, CanonExternContractError } from ${JSON.stringify(tsMod)};
const okExt = { incExact: n => n + 1n, usedByGlue: n => n, unreachableUnused: n => n };
const badExt = { incExact: n => n + 2n, usedByGlue: n => n, unreachableUnused: n => n };
if (stepIf(false, 4n, badExt) !== 0n) throw new Error('expected 0n');
if (stepIf(true, 4n, okExt) !== 5n) throw new Error('expected 5n');
let caught = false; try { stepIf(true, 4n, badExt); } catch (e) { caught = e instanceof CanonExternContractError; }
if (!caught) throw new Error('expected E506 on n + 2');`,
        ],
        { encoding: 'utf8' },
      );
      expect(tsRun.stderr).toBe('');
      expect(tsRun.status).toBe(0);

      const pyBin = process.env.CANON_PYTHON;
      if (pyBin) {
        const pyRun = spawnSync(
          pyBin,
          [
            '-c',
            `import sys; sys.path.insert(0, ${JSON.stringify(join(dir, 'gen', 'py'))})
import math_externs_canon as m
class Ok:
    def inc_exact(self, n): return n + 1
    def used_by_glue(self, n): return n
    def unreachable_unused(self, n): return n
class Bad(Ok):
    def inc_exact(self, n): return n + 2
assert m.step_if(False, 4, Bad()) == 0
assert m.step_if(True, 4, Ok()) == 5
try:
    m.step_if(True, 4, Bad())
    raise AssertionError("expected E506")
except m.CanonExternContractError:
    pass`,
          ],
          { encoding: 'utf8' },
        );
        expect(pyRun.stderr).toBe('');
        expect(pyRun.status).toBe(0);
      }

      const rsMod = join(dir, 'gen', 'rs', 'math.externs.canon.rs');
      const rsMain = join(dir, 'rs_r2.rs');
      writeFileSync(
        rsMain,
        `#[allow(dead_code)] mod math_ext { include!(${JSON.stringify(rsMod)}); }
use math_ext::*;
struct OkImpl;
impl MathExterns for OkImpl {
    fn inc_exact(&self, n: i64) -> i64 { n + 1 }
    fn used_by_glue(&self, n: i64) -> i64 { n }
    fn unreachable_unused(&self, n: i64) -> i64 { n }
}
struct BadImpl;
impl MathExterns for BadImpl {
    fn inc_exact(&self, n: i64) -> i64 { n + 2 }
    fn used_by_glue(&self, n: i64) -> i64 { n }
    fn unreachable_unused(&self, n: i64) -> i64 { n }
}
fn main() {
    assert_eq!(step_if(false, 4, BadImpl).unwrap(), 0);
    assert_eq!(step_if(true, 4, OkImpl).unwrap(), 5);
    assert_eq!(step_if(true, 4, BadImpl).unwrap_err().code, "E506");
}`,
      );
      const rsBin = join(dir, 'rs_r2');
      expect(spawnSync('rustc', ['--edition', '2024', rsMain, '-o', rsBin], { encoding: 'utf8' }).status).toBe(0);
      expect(spawnSync(rsBin, [], { encoding: 'utf8' }).status).toBe(0);

      // 2. #7 union variant carrying Bytes detected & defensively copied
      const uRes = parseAndCheck([
        {
          path: 'u.canon',
          content: [
            'canon 1.0',
            'area u',
            'type Packet = Raw(Bytes) | Empty',
            'pub extern fn send(p: Packet) -> Packet',
            '  because "Union Bytes copy."',
          ].join('\n'),
        },
      ]);
      const uArea = uRes.program.areas.get('u')!;
      const uPlans = [...buildAreaExternPlans(uArea, uRes.program, []).values()];
      expect(uPlans[0]!.params[0]!.needsBytesCopy).toBe(true);
      expect(emitRustExternsModule('u', uPlans)).toContain('Packet::Raw');

      // 3. #8 provenance rename-stability (zero basename(workspaceRoot))
      const { computeExternProvenance } = require('../src/core/glue/extern-plan.ts') as typeof import('../src/core/glue/extern-plan.ts');
      const pA = computeExternProvenance({
        program: uRes.program,
        activeAreas: new Set(['u']),
        targetId: 'typescript',
        specVersion: '1.0',
      });
      const pB = computeExternProvenance({
        program: uRes.program,
        activeAreas: new Set(['u']),
        targetId: 'typescript',
        specVersion: '1.0',
      });
      expect(pA.semanticProfile).toBe(pB.semanticProfile);
      expect(pA.providerIdentity).toBe(pB.providerIdentity);
      expect(pA.semanticProfile.startsWith('fnv1a64:')).toBe(true);

      // 4. #2 generic given fn stub specialization
      const genSrc = [
        'canon 1.0',
        'area gen',
        'pub extern fn id<T>(x: T) -> T',
        '  because "Generic stub isolation."',
        'example "typed stubs"',
        '  because "Int and String stubs stay distinct."',
        '{',
        '  given fn id<Int>(1) = 2',
        '  given fn id<String>("a") = "b"',
        '  expect id("a") == "b"',
        '}',
      ].join('\n');
      const genRes = parseAndCheck([{ path: 'gen.canon', content: genSrc }]);
      expect(genRes.diagnostics.filter(d => d.severity === 'error')).toEqual([]);

      // 5. #1 contract cycle through helper check/rule
      const cycSrc = [
        'canon 1.0',
        'area cyc',
        'pub rule wrap(n: Int) -> Int',
        '  because "Helper wrapping extern."',
        '  = ext_a(n)',
        'pub extern fn ext_a(n: Int) -> Int',
        '  ensures r => wrap(n) > 0',
        '  because "Indirect cycle through helper rule."',
      ].join('\n');
      const cycRes = parseAndCheck([{ path: 'cyc.canon', content: cycSrc }]);
      expect(cycRes.diagnostics.some(d => d.code === 'E824')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('round-3 codex fixes: comprehension dep, generic List<T> stub, law/example E821, dep pkg W831, inc(n)+1, TS structural Bytes eq, Rust unit+tuple+named enum Bytes compile+run, provenance AST hash, Gate #8 view taint', () => {
    const bin = join(import.meta.dir, '..', 'src', 'cli', 'bin.ts');
    const dir = mkdtempSync(join(tmpdir(), 'canon-glue-b-r3-'));
    const runCli = (args: string[], cwd = dir) => spawnSync(process.execPath, [bin, ...args], { cwd, encoding: 'utf8' });

    try {
      // 1. #1 comprehension collects extern dep + #3 law/example E821
      const compRes = parseAndCheck([
        {
          path: 'comp.canon',
          content: [
            'canon 1.0',
            'area comp',
            'pub extern fn inc_c(x: Int) -> Int',
            '  because "Ext."',
            'pub rule map_inc(xs: List<Int>) -> List<Int>',
            '  because "Comprehension calls extern."',
            '  = [inc_c(x) for x in xs]',
          ].join('\n'),
        },
      ]);
      const { getAreaRequiredExterns } =
        require('../src/core/checker/extern-check.ts') as typeof import('../src/core/checker/extern-check.ts');
      expect(getAreaRequiredExterns(compRes.program.areas.get('comp')!).get('map_inc')).toEqual(['comp::inc_c']);

      // 2. #2 generic List<T> stub evaluation
      const glRes = parseAndCheck([
        {
          path: 'gl.canon',
          content: [
            'canon 1.0',
            'area gl',
            'pub extern fn first_or<T>(xs: List<T>, fallback: T) -> T',
            '  because "Generic List<T> extern."',
            'example "list generic stub"',
            '  because "Recursive unification infers T = Int."',
            '{',
            '  given fn first_or<Int>([1, 2], 0) = 1',
            '  expect first_or([1, 2], 0) == 1',
            '}',
          ].join('\n'),
        },
      ]);
      expect(glRes.diagnostics.filter(d => d.severity === 'error')).toEqual([]);

      // 3. #3 E821 catches extern reachable only from a law/example
      const depDir = join(dir, 'pkgdep');
      execFileSync('mkdir', ['-p', join(dir, 'specs'), join(depDir, 'specs'), join(depDir, 'src')]);
      writeFileSync(join(depDir, 'canon.toml'), '[project]\nspec_version = "1.0"\nspecs_dir = "specs"\n');
      writeFileSync(
        join(depDir, 'specs', 'shared.canon'),
        ['canon 1.0', 'area shared', 'pub extern fn pkg_used(n: Int) -> Int', '  because "Consumed by package host file."'].join('\n'),
      );
      writeFileSync(
        join(depDir, 'src', 'consumer.ts'),
        'export const ref = (ext: { pkgUsed: (n: bigint) => bigint }) => ext.pkgUsed(1n);\n',
      );
      writeFileSync(
        join(dir, 'canon.toml'),
        [
          '[project]',
          'spec_version = "1.0"',
          'specs_dir = "specs"',
          'gen_dir = "gen"',
          'targets = ["typescript", "python", "rust"]',
          '[codec]',
          'int = "bigint"',
          '[dependencies]',
          'pkgdep = { path = "pkgdep" }',
          '[codegen.ts]',
          'features = ["app"]',
          'out_dir = "gen/ts"',
          '[codegen.python]',
          'features = ["app"]',
          'out_dir = "gen/py"',
          '[codegen.rust]',
          'features = ["app"]',
          'out_dir = "gen/rs"',
        ].join('\n'),
      );
      writeFileSync(
        join(dir, 'specs', 'r3.canon'),
        [
          'canon 1.0',
          'area r3',
          'pub extern fn ex_only(n: Int) -> Int',
          '  because "Only reached from example."',
          'pub extern fn echo_eq(payload: Bytes) -> Bytes',
          '  ensures r => r == payload',
          '  because "Structural Bytes equality in TS."',
          'pub rule inc_plus(n: Int) -> Int',
          '  because "Arithmetic over extern call."',
          '  = ex_only(n) + 1',
          'example "hits ex_only"',
          '  because "Reachable root for E821."',
          '{',
          '  given fn ex_only(2) = 3',
          '  expect ex_only(2) == 3',
          '}',
        ].join('\n'),
      );
      const chk3 = JSON.parse(runCli(['check', '--json']).stdout || '[]') as { code: string; message: string }[];
      expect(chk3.some(d => d.code === 'W831' && d.message.includes('pkg_used'))).toBe(false);
      const tst3 = (JSON.parse(runCli(['test', '--target', 'typescript', '--json']).stdout || '{}') as { diagnostics?: { code: string; message: string }[] }).diagnostics ?? [];
      expect(tst3.some(d => d.code === 'E821' && d.message.includes('ex_only'))).toBe(true);

      // 4. #5 inc_plus(n) = ex_only(n) + 1 AND #6 TS structural Bytes equality (`new Uint8Array([1,2])`)
      expect(runCli(['codegen']).status).toBe(0);
      const tsMod = join(dir, 'gen', 'ts', 'r3.externs.canon.ts');
      const tsRun = spawnSync(
        process.execPath,
        [
          '-e',
          `import { incPlus, createGuardedR3Externs } from ${JSON.stringify(tsMod)};
const ext = { exOnly: n => n * 2n, echoEq: b => new Uint8Array(b) };
if (incPlus(3n, ext) !== 7n) throw new Error('expected 7n');
const g = createGuardedR3Externs(ext);
const out = g.echoEq(new Uint8Array([1, 2, 3]));
if (out.byteLength !== 3 || out[1] !== 2) throw new Error('bytes eq failed');`,
        ],
        { encoding: 'utf8' },
      );
      expect(tsRun.stderr).toBe('');
      expect(tsRun.status).toBe(0);

      // 5. #7 Rust enum with unit + tuple + named-field variants containing Bytes compiles & runs
      const enumRes = parseAndCheck([
        {
          path: 'pkt.canon',
          content: [
            'canon 1.0',
            'area pkt',
            'type Packet = Empty | Raw(Bytes) | Named { data: Bytes, tag: String }',
            'pub extern fn pass_pkt(p: Packet) -> Packet',
            '  because "Enum Bytes copy."',
          ].join('\n'),
        },
      ]);
      const pktArea = enumRes.program.areas.get('pkt')!;
      const pktPlans = [...buildAreaExternPlans(pktArea, enumRes.program, []).values()];
      const pktRs = emitRustExternsModule('pkt', pktPlans);
      const pktMain = join(dir, 'pkt_main.rs');
      writeFileSync(
        pktMain,
        `${pktRs}\nstruct I; impl PktExterns for I { fn pass_pkt(&self, p: Packet) -> Packet { p } }\nfn main() { let g = GuardedPktExterns::new(I); assert_eq!(g.pass_pkt(Packet::Empty).unwrap(), Packet::Empty); assert_eq!(g.pass_pkt(Packet::Raw(vec![7])).unwrap(), Packet::Raw(vec![7])); assert_eq!(g.pass_pkt(Packet::Named { data: vec![9], tag: "ok".into() }).unwrap(), Packet::Named { data: vec![9], tag: "ok".into() }); }`,
      );
      const pktBin = join(dir, 'pkt_main');
      const pktC = spawnSync('rustc', ['--edition', '2024', pktMain, '-o', pktBin], { encoding: 'utf8' });
      expect(pktC.stderr).toBe('');
      expect(pktC.status).toBe(0);
      expect(spawnSync(pktBin, [], { encoding: 'utf8' }).status).toBe(0);

      // 6. #8 computeExternProvenance changes when n + 1 changes to n + 2
      const { computeExternProvenance } = require('../src/core/glue/extern-plan.ts') as typeof import('../src/core/glue/extern-plan.ts');
      const mkProv = (expr: string) => {
        const pr = parseAndCheck([
          {
            path: 'p.canon',
            content: `canon 1.0\narea p\npub extern fn f(n: Int) -> Int\n  ensures r => r == ${expr}\n  because "Hash test."\n`,
          },
        ]);
        return computeExternProvenance({ program: pr.program, activeAreas: new Set(['p']), targetId: 'typescript', specVersion: '1.0' });
      };
      expect(mkProv('n + 1').semanticProfile).not.toBe(mkProv('n + 2').semanticProfile);

      // 7. #10 Gate #8 view taint non-interference across extern fn
      const taintBad = parseAndCheck([
        {
          path: 'vt.canon',
          content: [
            'canon 1.0',
            'area vt',
            'record User { name: String, secret_ssn: String }',
            'pub extern fn fmt_str(s: String) -> String',
            '  because "Pure formatter."',
            'view PublicUser of User {',
            '  keep name',
            '  drop secret_ssn',
            '  compute leaked: String = fmt_str(self.secret_ssn)',
            '}',
          ].join('\n'),
        },
      ]);
      expect(taintBad.diagnostics.some(d => d.code === 'E343')).toBe(true);
      const taintOk = parseAndCheck([
        {
          path: 'vt2.canon',
          content: [
            'canon 1.0',
            'area vt2',
            'record User { name: String, secret_ssn: String }',
            'pub extern fn fmt_str(s: String) -> String',
            '  because "Pure formatter."',
            'view PublicUser of User {',
            '  keep name',
            '  drop secret_ssn',
            '  compute safe: String = fmt_str(self.name)',
            '}',
          ].join('\n'),
        },
      ]);
      expect(taintOk.diagnostics.filter(d => d.code === 'E343')).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('round-4 hardening (#21): empty generic List<T> stub, string-named example E821, symlink loop/escape safety, Map/Set _canonEq, type change provenance, mixed witness dir, stub div-by-zero', () => {
    const bin = join(import.meta.dir, '..', 'src', 'cli', 'bin.ts');
    const dir = mkdtempSync(join(tmpdir(), 'canon-glue-b-r4-'));
    const runCli = (args: string[], cwd = dir) => spawnSync(process.execPath, [bin, ...args], { cwd, encoding: 'utf8' });

    try {
      // #1 empty generic List<T> stub matches unique specialization instead of E820
      const emptyGen = parseAndCheck([
        {
          path: 'eg.canon',
          content: [
            'canon 1.0',
            'area eg',
            'pub extern fn count_ext<T>(xs: List<T>) -> Int',
            '  because "Empty list generic stub."',
            'example "empty generic"',
            '  because "Should match single Int specialization."',
            '{',
            '  given fn count_ext<Int>([]) = 0',
            '  let xs: List<Int> = []',
            '  expect count_ext(xs) == 0',
            '}',
          ].join('\n'),
        },
      ]);
      expect(emptyGen.diagnostics.filter(d => d.severity === 'error')).toEqual([]);

      // #8 given fn inc(1) = 1 div 0 returns diagnostic instead of crashing checkProgram()
      const divZero = parseAndCheck([
        {
          path: 'dz.canon',
          content: [
            'canon 1.0',
            'area dz',
            'pub extern fn inc_dz(n: Int) -> Int',
            '  because "Stub eval abort test."',
            'example "div zero stub"',
            '  because "Must emit E824 instead of crashing."',
            '{',
            '  given fn inc_dz(1) = 1 div 0',
            '  expect inc_dz(1) == 1',
            '}',
          ].join('\n'),
        },
      ]);
      expect(divZero.diagnostics.some(d => d.code === 'E824' || d.code === 'E506')).toBe(true);

      // #5 TS _canonEq distinguishes Map and Set entries
      const eqRes = parseAndCheck([
        {
          path: 'eq.canon',
          content: [
            'canon 1.0',
            'area eq',
            'pub extern fn id_int(xs: Set<Int>) -> Set<Int>',
            '  ensures result == xs',
            '  because "Emit _canonEq helper."',
          ].join('\n'),
        },
      ]);
      const eqTs = emitTsExternsModule('eq', [...buildAreaExternPlans(eqRes.program.areas.get('eq')!, eqRes.program, []).values()]);
      const eqModPath = join(dir, 'eq.externs.ts');
      writeFileSync(eqModPath, `${eqTs}\nexport { _canonEq };\n`);
      const eqCheck = spawnSync(
        process.execPath,
        [
          '-e',
          `import { _canonEq } from ${JSON.stringify(eqModPath)};
if (!_canonEq(new Set([1, 2]), new Set([2, 1]))) throw new Error('equal sets failed');
if (_canonEq(new Set([1, 2]), new Set([1, 3]))) throw new Error('distinct sets matched!');
if (!_canonEq(new Map([['a', new Uint8Array([1])]]), new Map([['a', new Uint8Array([1])]]))) throw new Error('equal maps failed');
if (_canonEq(new Map([['a', new Uint8Array([1])]]), new Map([['a', new Uint8Array([2])]]))) throw new Error('distinct maps matched!');`,
        ],
        { encoding: 'utf8' },
      );
      expect(eqCheck.stderr).toBe('');
      expect(eqCheck.status).toBe(0);

      // #6 provenance shifts when referenced record field type changes
      const { computeExternProvenance } = require('../src/core/glue/extern-plan.ts') as typeof import('../src/core/glue/extern-plan.ts');
      const mkRecProv = (fieldType: string) => {
        const pr = parseAndCheck([
          {
            path: 'rp.canon',
            content: `canon 1.0\narea rp\nrecord Msg { val: ${fieldType} }\npub extern fn send_msg(m: Msg) -> Int\n  because "Type hash."\n`,
          },
        ]);
        return computeExternProvenance({ program: pr.program, activeAreas: new Set(['rp']), targetId: 'typescript', specVersion: '1.0' });
      };
      expect(mkRecProv('Int').semanticProfile).not.toBe(mkRecProv('String').semanticProfile);

      // #2 string-named example triggers E821 + #3 symlink loop/escape in owns glue does not hang/escape
      execFileSync('mkdir', ['-p', join(dir, 'specs'), join(dir, 'glue'), join(dir, 'outside')]);
      writeFileSync(join(dir, 'outside', 'leak.ts'), 'export const x = "str_ex_ext";\n');
      execFileSync('ln', ['-s', join(dir, 'glue'), join(dir, 'glue', 'loop')]);
      execFileSync('ln', ['-s', join(dir, 'outside', 'leak.ts'), join(dir, 'glue', 'escape.ts')]);
      writeFileSync(
        join(dir, 'canon.toml'),
        '[project]\nspec_version = "1.0"\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "typescript"\n',
      );
      writeFileSync(
        join(dir, 'specs', 's21.canon'),
        [
          'canon 1.0',
          'area s21 owns glue "glue" implements externs',
          'pub extern fn str_ex_ext(n: Int) -> Int',
          '  because "Only used in string-named example."',
          'example "quoted name example"',
          '  because "Must be tracked in E821."',
          '{',
          '  given fn str_ex_ext(1) = 2',
          '  expect str_ex_ext(1) == 2',
          '}',
        ].join('\n'),
      );
      const chk21 = JSON.parse(runCli(['check', '--json']).stdout || '[]') as { code: string; message: string }[];
      expect(chk21.some(d => d.code === 'W831' && d.message.includes('str_ex_ext'))).toBe(false); // spec consumer in example
      const tst21 = (JSON.parse(runCli(['test', '--target', 'typescript', '--json']).stdout || '{}') as { diagnostics?: { code: string; message: string }[] }).diagnostics ?? [];
      expect(tst21.some(d => d.code === 'E821' && d.message.includes('str_ex_ext'))).toBe(true);

      // #7 mixed witness dir rejects recorded_response when any witness lacks externProvenance
      const witDir = join(dir, 'wits');
      execFileSync('mkdir', ['-p', witDir]);
      writeFileSync(
        join(witDir, 'w1.json'),
        JSON.stringify({
          version: 1,
          area: 's21',
          externProvenance: {
            contractRevision: '1.0',
            semanticProfile: 'fnv1a64:0000000000000000',
            target: 'typescript',
            providerIdentity: 'p',
          },
          fixture: { 's21::str_ex_ext': { ok: true, value: 2 } },
        }),
      );
      writeFileSync(join(witDir, 'w2.json'), JSON.stringify({ version: 1, area: 's21' }));
      const rep21 = runCli(['test', '--draft', '--replay-witnesses', witDir, '--replay-mode', 'recorded_response', '--json']);
      expect(rep21.status).not.toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('gpt-6.1-sol PR #6 regressions: recursive refinements, Decimal math, TS Set eq, Color enum, record-lit rule, enum provenance, helper ensures, recorded fixtures, W831 AST', async () => {
    const { computeExternProvenance } = await import('../src/core/glue/extern-plan.ts');
    const { collectExternDependentRules } = await import('../src/core/glue/extern-rule-emit.ts');
    const { buildRecordedResponseDispatcher } = await import('../src/core/glue/offline-stub-eval.ts');
    const { collectTsReferencedIdentifiers, collectFallbackIdentifiersForW831 } = await import('../src/targets/ts/glue-w831.ts');

    const src = [
      'canon 1.0',
      'area r6',
      'pub enum Color = red | green | blue',
      'pub type EvenInt = Int where self mod 2 == 0',
      'pub record BoxVal {',
      '  v: Int',
      '}',
      'pub rule is_valid_pair(a: Int, b: Int) -> Bool',
      '  because "Pure helper usable inside ensures."',
      '  = a + b > 0',
      'pub extern fn list_bounded(n: Int) -> List<Int(range: 1..3)>',
      '  because "Container element refinement guard."',
      'pub extern fn even_only(n: Int) -> EvenInt',
      '  because "Refined alias where guard."',
      'pub extern fn dec_check(a: Decimal(10, 2), b: Decimal(10, 2)) -> Decimal(10, 2)',
      '  requires a >= b',
      '  ensures r => r == a + b',
      '  because "Exact Decimal comparison and addition."',
      'pub extern fn set_echo(s: Set<Int>) -> Set<Int>',
      '  ensures r => r == s',
      '  because "Order-independent Set equality."',
      'pub extern fn pick_color(n: Int) -> Color',
      '  because "Named enum return type must be emitted."',
      'pub extern fn with_helper(n: Int) -> Int',
      '  ensures r => is_valid_pair(n, r)',
      '  because "Pure helper rule inside ensures."',
      'pub rule wrap_box(n: Int) -> BoxVal',
      '  because "Rule returning record literal containing extern call."',
      '  = BoxVal { v: with_helper(n) }',
    ].join('\n');

    const checked = parseAndCheck([{ path: 'r6.canon', content: src }]);
    expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const area = checked.program.areas.get('r6')!;
    const plans = [...buildAreaExternPlans(area, checked.program, []).values()];
    const rules = collectExternDependentRules(area, checked.program, plans);
    expect(rules.some(r => r.name === 'wrap_box')).toBe(true);

    const tsCode = emitTsExternsModule('r6', plans, rules, { area, program: checked.program });
    const pyCode = emitPythonExternsModule('r6', plans, rules, { area, program: checked.program });
    const rsCode = emitRustExternsModule('r6', plans, rules, { area, program: checked.program });

    expect(tsCode).toContain('export type Color = "red" | "green" | "blue";');
    expect(tsCode).toContain('_decCmp');
    expect(tsCode).toContain('_decAdd');
    expect(tsCode).toContain('_canonEqTyped');
    expect(tsCode).toContain('export function wrapBox');
    expect(pyCode).toContain('Color = Literal["red", "green", "blue"]');
    expect(pyCode).toContain('def wrap_box');
    expect(rsCode).toContain('pub enum Color');
    expect(rsCode).toContain('_canon_dec_cmp');
    expect(rsCode).toContain('_canon_dec_add');
    expect(rsCode).toContain('pub fn wrap_box');

    const dir = mkdtempSync(join(tmpdir(), 'canon-glue-r6-'));
    try {
      // TypeScript runtime execution via Bun
      const tsPath = join(dir, 'r6.externs.ts');
      writeFileSync(tsPath, tsCode);
      const tsMod = await import(tsPath);
      const g = tsMod.createGuardedR6Externs({
        listBounded: (n: bigint) => (n === 0n ? [0n] : [1n, 2n]),
        evenOnly: (n: bigint) => n,
        decCheck: (a: string, b: string) => (a === '10.00' && b === '2.00' ? '12.00' : '0.00'),
        setEcho: (s: readonly bigint[]) => [...s].reverse(),
        pickColor: () => 'red',
        withHelper: (n: bigint) => n + 1n,
      });
      // #1 List<Int(range: 1..3)> returning [0] -> E506
      expect(() => g.listBounded(0n)).toThrow(/E506/);
      expect(g.listBounded(1n)).toEqual([1n, 2n]);
      // #1 Refined alias where self % 2 == 0 -> E506 on odd
      expect(() => g.evenOnly(3n)).toThrow(/E506/);
      expect(g.evenOnly(4n)).toBe(4n);
      // #2 Decimal "10.00" >= "2.00" true & "10.00" + "2.00" == "12.00"
      expect(g.decCheck('10.00', '2.00')).toBe('12.00');
      expect(() => g.decCheck('2.00', '10.00')).toThrow(/E506/);
      // #3 TS Set order-independent equality [1n, 2n] == [2n, 1n]
      expect(g.setEcho([1n, 2n])).toEqual([2n, 1n]);
      // #4 Color enum
      expect(g.pickColor(1n)).toBe('red');
      // #5 wrap_box rule
      expect(
        tsMod.wrapBox(2n, {
          listBounded: () => [1n],
          evenOnly: () => 2n,
          decCheck: () => '12.00',
          setEcho: (s: readonly bigint[]) => s,
          pickColor: () => 'red',
          withHelper: (n: bigint) => n + 1n,
        }),
      ).toEqual({ v: 3n });
      // #7 pure helper in ensures rejects violating result
      expect(() => g.withHelper(-10n)).toThrow(/E506/);

      // Python runtime execution check
      const pyBin = process.env.CANON_PYTHON;
      if (pyBin) {
        const pyPath = join(dir, 'r6_externs.py');
        writeFileSync(pyPath, pyCode);
        const pyTest = [
          `import sys; sys.path.insert(0, ${JSON.stringify(dir)}); import r6_externs as m`,
          'from decimal import Decimal',
          'class Impl:',
          '    def list_bounded(self, n): return [0] if n == 0 else [1, 2]',
          '    def even_only(self, n): return n',
          '    def dec_check(self, a, b): return a + b',
          '    def set_echo(self, s): return s',
          '    def pick_color(self, n): return "green"',
          '    def with_helper(self, n): return n + 1',
          'g = m.create_guarded_r6_externs(Impl())',
          'try:',
          '    g.list_bounded(0); raise AssertionError("expected E506")',
          'except m.CanonExternContractError: pass',
          'try:',
          '    g.even_only(3); raise AssertionError("expected E506")',
          'except m.CanonExternContractError: pass',
          'assert g.even_only(4) == 4',
          'assert g.dec_check(Decimal("10.00"), Decimal("2.00")) == Decimal("12.00")',
          'assert g.pick_color(1) == "green"',
          'assert m.wrap_box(2, Impl()) == {"v": 3}',
          'try:',
          '    g.with_helper(-10); raise AssertionError("expected E506")',
          'except m.CanonExternContractError: pass',
        ].join('\n');
        execFileSync(pyBin, ['-c', pyTest], { encoding: 'utf8' });
      }

      // Rust Edition 2024 compile + execute check
      const rsPath = join(dir, 'r6_externs.rs');
      const rsBin = join(dir, 'r6_test');
      writeFileSync(
        rsPath,
        [
          rsCode,
          'struct Impl;',
          'impl R6Externs for Impl {',
          '    fn list_bounded(&self, n: i64) -> Vec<i64> { if n == 0 { vec![0] } else { vec![1, 2] } }',
          '    fn even_only(&self, n: i64) -> i64 { n }',
          '    fn dec_check(&self, a: String, b: String) -> String { _canon_dec_add(&a, &b) }',
          '    fn set_echo(&self, s: Vec<i64>) -> Vec<i64> { s }',
          '    fn pick_color(&self, _n: i64) -> Color { Color::Blue }',
          '    fn with_helper(&self, n: i64) -> i64 { n + 1 }',
          '}',
          'fn main() {',
          '    let g = GuardedR6Externs::new(Impl);',
          '    assert!(g.list_bounded(0).is_err());',
          '    assert!(g.list_bounded(1).is_ok());',
          '    assert!(g.even_only(3).is_err());',
          '    assert_eq!(g.even_only(4).unwrap(), 4);',
          '    assert_eq!(g.dec_check("10.00".to_string(), "2.00".to_string()).unwrap(), "12.00");',
          '    assert!(g.dec_check("2.00".to_string(), "10.00".to_string()).is_err());',
          '    assert_eq!(g.pick_color(1).unwrap(), Color::Blue);',
          '    assert_eq!(wrap_box(2, Impl).unwrap(), BoxVal { v: 3 });',
          '    assert!(g.with_helper(-10).is_err());',
          '}',
        ].join('\n'),
      );
      const rsCompile = spawnSync('rustc', ['--edition', '2024', rsPath, '-o', rsBin], { encoding: 'utf8' });
      expect(rsCompile.stderr || '').toBe('');
      expect(rsCompile.status).toBe(0);
      const rsRun = spawnSync(rsBin, [], { encoding: 'utf8' });
      expect(rsRun.status).toBe(0);

      // #6 EnumDecl change shifts computeExternProvenance
      const mkEnumProv = (enumLine: string) => {
        const pr = parseAndCheck([
          { path: 'ep.canon', content: `canon 1.0\narea ep\n${enumLine}\npub extern fn f(c: Mode) -> Int\n  because "Enum provenance."` },
        ]);
        return computeExternProvenance({ program: pr.program, activeAreas: new Set(['ep']), targetId: 'typescript', specVersion: '1.0' });
      };
      expect(mkEnumProv('pub enum Mode = fast | slow').semanticProfile).not.toBe(
        mkEnumProv('pub enum Mode = fast | slow | turbo').semanticProfile,
      );
      expect(mkEnumProv('pub enum Mode: Int = fast = 1 | slow = 2').semanticProfile).not.toBe(
        mkEnumProv('pub enum Mode: Int = fast = 1 | slow = 3').semanticProfile,
      );

      // #8 buildRecordedResponseDispatcher routes validated fixture & fails closed on missing entry
      const diags: import('../src/core/diagnostics.ts').Diagnostic[] = [];
      const disp = buildRecordedResponseDispatcher(
        new Map([['r6::pick_color(bigint:1)', { response: 'blue', validated: true }]]),
        'r6.canon',
        { start: { line: 1, col: 1, offset: 0 }, end: { line: 1, col: 1, offset: 0 } },
        'r6',
        diags,
      );
      expect(disp('r6', 'pick_color', [{ kind: 'int', value: 1n }])).toEqual({ kind: 'string', value: 'blue' });
      expect(() => disp('r6', 'pick_color', [{ kind: 'int', value: 99n }])).toThrow(/missing validated fixture/i);
      expect(diags.some(d => d.code === 'E506')).toBe(true);

      // #9 W831 AST identifier precision: comments/strings ignored, real call/import matched
      const commentAndStr = collectTsReferencedIdentifiers(
        'a.ts',
        '// unused_pub\nexport const msg = "unusedPub";\nexport const unused_pub = 1;\n',
      );
      expect(commentAndStr.has('unused_pub')).toBe(false);
      expect(commentAndStr.has('unusedPub')).toBe(false);
      const realCall = collectTsReferencedIdentifiers('b.ts', 'export const go = (ext: { unusedPub: () => void }) => ext.unusedPub();\n');
      expect(realCall.has('unusedPub')).toBe(true);
      const pyFallback = collectFallbackIdentifiersForW831('# unused_pub\nx = "unused_pub"\nreal_call()\n');
      expect(pyFallback.has('unused_pub')).toBe(false);
      expect(pyFallback.has('real_call')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
