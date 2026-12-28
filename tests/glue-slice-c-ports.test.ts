import { describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkProgram, diffPrograms, format, parse, type CheckedFileInput, type SourceFileInput } from '../src/core/index.ts';
import {
  assertNotInActiveTx,
  classifyPackageProviderSwap,
  consumeFixture,
  providerDiff,
  withActiveTxScope,
} from '../src/core/glue/port-plan.ts';
import { computeExternProvenance, evaluateExternReplay } from '../src/core/glue/extern-plan.ts';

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

describe('Host Glue Slice C: port grammar, formatter, contextual safety, and canon diff', () => {
  test('round-trips port declarations with @read_only/@idempotent tags and contracts', () => {
    const src = [
      'canon 1.0',
      '',
      'area storage',
      '',
      'port BlobStore because "Host object storage capability." {',
      '  @read_only',
      '  op read_blob(key: String) -> Result<Bytes, String>',
      '    requires len(trim(key)) > 0',
      '    because "Reads bytes by key."',
      '  @idempotent',
      '  op put_blob(key: String, payload: Bytes) -> Result<Int, String>',
      '    requires len(trim(key)) > 0',
      '    ensures r => is_ok(r) or is_err(r)',
      '    because "Idempotent blob write."',
      '}',
      '',
    ].join('\n');
    const parsed = parse(src, 'storage.canon');
    expect(parsed.diagnostics).toEqual([]);
    expect(format(parsed.ast!)).toBe(src);
  });

  test('keeps port and op strictly contextual (no E104 on identifiers named port/op)', () => {
    const src = [
      'canon 1.0',
      'area net',
      'record Endpoint { port: Int, op: String }',
      'pub rule read_port(e: Endpoint) -> Int',
      '  because "Field names port and op stay valid."',
      '  = e.port',
    ].join('\n');
    const res = parseAndCheck([{ path: 'net.canon', content: src }]);
    expect(res.diagnostics.filter(d => d.code === 'E104' || d.severity === 'error')).toEqual([]);
  });

  test('canon diff reports added/modified port op tags and contracts', () => {
    const base = parseAndCheck([
      {
        path: 's.canon',
        content: [
          'canon 1.0',
          'area s',
          'pub port Store because "Base." {',
          '  op write(k: String) -> Result<Int, String>',
          '    because "Write."',
          '}',
        ].join('\n'),
      },
    ]);
    const head = parseAndCheck([
      {
        path: 's.canon',
        content: [
          'canon 1.0',
          'area s',
          'pub port Store because "Updated." {',
          '  @idempotent',
          '  op write(k: String) -> Result<Int, String>',
          '    requires len(k) > 0',
          '    because "Write."',
          '}',
        ].join('\n'),
      },
    ]);
    const diff = diffPrograms(base.program, head.program, 'base');
    expect(diff.changed_symbols.some(s => s.kind === 'port' && s.name === 'Store' && s.change === 'modified')).toBe(true);
  });
});

describe('Host Glue Slice C: E823, E320, E822 isolation, W830, W831, active-tx trap', () => {
  test('rejects non-Result op (E823), ghost payload (E320), ambiguous tags (W830), and pure/tx port refs (E822)', () => {
    const res = parseAndCheck([
      {
        path: 'badp.canon',
        content: [
          'canon 1.0',
          'area badp',
          'entity SecretEnt bound 4 { id: String, ghost internal_note: String }',
          'pub port BadPort because "Bad port contracts." {',
          '  op no_result(x: Int) -> Int',
          '    because "Missing Result."',
          '  op ghost_leak(r: SecretEnt) -> Result<Int, String>',
          '    because "Ghost field exposed."',
          '  @read_only',
          '  @idempotent',
          '  op both_tags(k: String) -> Result<Int, String>',
          '    because "Ambiguous retry metadata."',
          '}',
          'pub rule helper_calls_port(n: Int) -> Int',
          '  because "Touches port indirectly."',
          '  = BadPort(n)',
          'pub rule caller(n: Int) -> Int',
          '  because "Transitive leak into rule."',
          '  = helper_calls_port(n)',
          'pub const C: Int = BadPort(1)',
        ].join('\n'),
      },
    ]);
    expect(res.diagnostics.some(d => d.code === 'E823')).toBe(true);
    expect(res.diagnostics.some(d => d.code === 'E320')).toBe(true);
    expect(res.diagnostics.some(d => d.code === 'W830')).toBe(true);
    expect(res.diagnostics.some(d => d.code === 'E822' && d.message.includes('caller'))).toBe(true);
    expect(res.diagnostics.some(d => d.code === 'E822' && d.message.includes('helper_calls_port'))).toBe(true);
  });

  test('active-tx scope traps port calls with E822 (G05)', () => {
    expect(() => assertNotInActiveTx('BlobStore', 'put_blob')).not.toThrow();
    expect(() => withActiveTxScope(() => assertNotInActiveTx('BlobStore', 'put_blob'))).toThrow(/E822/);
    expect(() => assertNotInActiveTx('BlobStore', 'put_blob')).not.toThrow();
  });

  test('Gate #8 disclosure: hidden field in view cannot flow into port op arg (E343)', () => {
    const res = parseAndCheck([
      {
        path: 'vp.canon',
        content: [
          'canon 1.0',
          'area vp',
          'record Doc { pub_title: String, secret_body: String }',
          'pub port AuditPort because "Audit capability." {',
          '  op log(s: String) -> Result<Bool, String>',
          '    because "Log."',
          '}',
          'view PublicDoc of Doc {',
          '  keep pub_title',
          '  drop secret_body',
          '  compute leaked: String = AuditPort(self.secret_body)',
          '}',
        ].join('\n'),
      },
    ]);
    expect(res.diagnostics.some(d => d.code === 'E343')).toBe(true);
    expect(res.diagnostics.some(d => d.code === 'E822')).toBe(true);
  });
});

describe('Host Glue Slice C: opt-in --features port codegen & differential fake schedule parity (TS ≡ Python ≡ Rust)', () => {
  test('pure app omits port files when port feature is absent; --features port executes identically across TS, Python, and Rust', () => {
    const bin = join(import.meta.dir, '..', 'src', 'cli', 'bin.ts');
    const dir = mkdtempSync(join(tmpdir(), 'canon-glue-c-'));
    const runCli = (args: string[], cwd = dir) => spawnSync(process.execPath, [bin, ...args], { cwd, encoding: 'utf8' });

    try {
      execFileSync('mkdir', ['-p', join(dir, 'specs'), join(dir, 'glue')]);
      writeFileSync(
        join(dir, 'specs', 'blobs.canon'),
        [
          'canon 1.0',
          'area blobs owns glue "glue" implements port(BlobStore)',
          'pub port BlobStore because "Blob storage capability." {',
          '  @idempotent',
          '  op put_blob(key: String, payload: Bytes) -> Result<Int, String>',
          '    requires len(trim(key)) > 0',
          '    ensures r => is_ok(r) or is_err(r)',
          '    because "Idempotent blob write."',
          '}',
        ].join('\n'),
      );
      writeFileSync(
        join(dir, 'glue', 'blobs.ts'),
        'import type { BlobStorePort } from "../gen/ts/blobs.ports.canon.ts"; export function makeBlobStore(p: BlobStorePort) { return p; }\n',
      );

      // 1. Without `port` feature, NO *.ports.canon.* file is emitted.
      writeFileSync(
        join(dir, 'canon.toml'),
        [
          '[project]',
          'spec_version = "1.0"',
          'specs_dir = "specs"',
          'gen_dir = "gen"',
          'targets = ["typescript", "python", "rust"]',
          '[codegen.ts]',
          'features = ["app"]',
          'out_dir = "gen/ts_no_port"',
          '[codegen.python]',
          'features = ["app"]',
          'out_dir = "gen/py_no_port"',
          '[codegen.rust]',
          'features = ["app"]',
          'out_dir = "gen/rs_no_port"',
        ].join('\n'),
      );
      expect(runCli(['codegen']).status).toBe(0);
      expect(existsSync(join(dir, 'gen', 'ts_no_port', 'blobs.ports.canon.ts'))).toBe(false);
      expect(existsSync(join(dir, 'gen', 'py_no_port', 'blobs_ports_canon.py'))).toBe(false);
      expect(existsSync(join(dir, 'gen', 'rs_no_port', 'blobs.ports.canon.rs'))).toBe(false);

      // W831 recognizes glue/blobs.ts referencing BlobStorePort / guardBlobStorePort
      const chk = JSON.parse(runCli(['check', '--json']).stdout || '[]') as { code: string; message: string }[];
      expect(chk.some(d => d.code === 'W831' && d.message.includes('BlobStore'))).toBe(false);

      // 2. With opt-in `port` feature enabled across TS, Python, and Rust
      writeFileSync(
        join(dir, 'canon.toml'),
        [
          '[project]',
          'spec_version = "1.0"',
          'specs_dir = "specs"',
          'gen_dir = "gen"',
          'targets = ["typescript", "python", "rust"]',
          '[codegen.ts]',
          'features = ["app", "port"]',
          'out_dir = "gen/ts"',
          '[codegen.python]',
          'features = ["app", "port"]',
          'out_dir = "gen/py"',
          '[codegen.rust]',
          'features = ["app", "port"]',
          'out_dir = "gen/rs"',
        ].join('\n'),
      );
      expect(runCli(['codegen']).status).toBe(0);

      // TypeScript execution: active-tx trap (E822), requires guard (E506), fake 6-step schedule, lost ack recovery, @idempotent receipt & frame conflict
      const tsMod = join(dir, 'gen', 'ts', 'blobs.ports.canon.ts');
      const tsRun = spawnSync(
        process.execPath,
        [
          '-e',
          `import { guardBlobStorePort, createFakeBlobStorePort, enterActiveTxScope, exitActiveTxScope, CanonPortError } from ${JSON.stringify(tsMod)};
let calls = 0;
const handler = { putBlob: async (_k, p) => { calls += 1; return { ok: true, value: BigInt(p.byteLength) }; } };
const g = guardBlobStorePort(handler);
enterActiveTxScope();
let txErr = ''; try { await g.putBlob("k1", new Uint8Array([1])); } catch (e) { txErr = e.code; }
exitActiveTxScope();
if (txErr !== 'E822' || calls !== 0) throw new Error('expected E822 trap with 0 calls');
let reqErr = ''; try { await g.putBlob("   ", new Uint8Array([1])); } catch (e) { reqErr = e.code; }
if (reqErr !== 'E506') throw new Error('expected E506 requires guard');
const okRes = await g.putBlob("k1", new Uint8Array([1, 2]));
if (!okRes.ok || okRes.value !== 2n) throw new Error('expected ok 2n');

// Deterministic fake schedule: transient err -> lost ack after commit -> retry (cached receipt, no new commit!) -> conflicting frame
const fake = createFakeBlobStorePort({
  schedule: ["fake_step_transient_transport_err", "fake_step_lost_ack_after_commit", "fake_step_ok", "fake_step_ok"],
  handler: { putBlob: async (_k, p) => ({ ok: true, value: BigInt(p.byteLength) }) },
});
let tErr = ''; try { await fake.port.putBlob("k2", new Uint8Array([9])); } catch (e) { tErr = e.code; }
if (tErr !== 'TRANSPORT' || fake.commits !== 0) throw new Error('expected TRANSPORT without commit');
let lostErr = ''; try { await fake.port.putBlob("k2", new Uint8Array([9])); } catch (e) { lostErr = e.code; }
if (lostErr !== 'TRANSPORT' || fake.commits !== 1) throw new Error('expected lost ack after 1 commit');
const retry = await fake.port.putBlob("k2", new Uint8Array([9]));
if (!retry.ok || retry.value !== 1n || fake.commits !== 1) throw new Error('expected cached receipt with no new commit');
let confErr = ''; try { await fake.port.putBlob("k2", new Uint8Array([8])); } catch (e) { confErr = e.code; }
if (confErr !== 'IDEM_CONFLICT') throw new Error('expected IDEM_CONFLICT on different frame');`,
        ],
        { encoding: 'utf8' },
      );
      expect(tsRun.stderr).toBe('');
      expect(tsRun.status).toBe(0);

      // Python 3.12+ execution parity
      const pyBin = process.env.CANON_PYTHON;
      if (pyBin) {
        const pyRun = spawnSync(
          pyBin,
          [
            '-c',
            `import asyncio, sys; sys.path.insert(0, ${JSON.stringify(join(dir, 'gen', 'py'))})
import blobs_ports_canon as m
class H:
    def __init__(self): self.calls = 0
    async def put_blob(self, key, payload):
        self.calls += 1
        return {"ok": True, "value": len(payload)}
async def main():
    h = H()
    g = m.guard_blob_store_port(h)
    m.enter_active_tx_scope()
    try:
        await g.put_blob("k1", b"\\x01")
        raise AssertionError("expected E822")
    except m.CanonPortError as e:
        assert e.code == "E822" and h.calls == 0
    finally:
        m.exit_active_tx_scope()
    try:
        await g.put_blob("   ", b"\\x01")
        raise AssertionError("expected E506")
    except m.CanonPortError as e:
        assert e.code == "E506"
    fake = m.FakeBlobStorePort(H(), ["fake_step_transient_transport_err", "fake_step_lost_ack_after_commit", "fake_step_ok", "fake_step_ok"])
    for expected in ("TRANSPORT", "TRANSPORT"):
        try:
            await fake.put_blob("k2", b"\\x09")
            raise AssertionError("expected TRANSPORT")
        except m.CanonPortError as e:
            assert e.code == expected
    assert fake.commits == 1
    assert await fake.put_blob("k2", b"\\x09") == {"ok": True, "value": 1}
    assert fake.commits == 1
    try:
        await fake.put_blob("k2", b"\\x08")
        raise AssertionError("expected IDEM_CONFLICT")
    except m.CanonPortError as e:
        assert e.code == "IDEM_CONFLICT"
asyncio.run(main())`,
          ],
          { encoding: 'utf8' },
        );
        expect(pyRun.stderr).toBe('');
        expect(pyRun.status).toBe(0);
      }

      // Rust Edition 2024 compile + execute parity
      const rsMod = join(dir, 'gen', 'rs', 'blobs.ports.canon.rs');
      const rsMain = join(dir, 'rs_ports.rs');
      writeFileSync(
        rsMain,
        `#[allow(dead_code)] mod bp { include!(${JSON.stringify(rsMod)}); }
use bp::*;
struct H { calls: usize }
impl BlobStorePort for H {
    fn put_blob(&mut self, _key: String, payload: Vec<u8>) -> Result<i64, String> {
        self.calls += 1;
        Ok(payload.len() as i64)
    }
}
fn main() {
    let mut g = GuardedBlobStorePort::new(H { calls: 0 });
    enter_active_tx_scope();
    assert_eq!(g.put_blob("k1".into(), vec![1]).unwrap_err().code, "E822");
    exit_active_tx_scope();
    assert_eq!(g.put_blob("   ".into(), vec![1]).unwrap_err().code, "E506");
    assert_eq!(g.put_blob("k1".into(), vec![1, 2]).unwrap().unwrap(), 2);

    let mut fake = FakeBlobStorePort::new(
        H { calls: 0 },
        vec![FakeScheduleStepKind::TransientTransportErr, FakeScheduleStepKind::LostAckAfterCommit, FakeScheduleStepKind::Ok, FakeScheduleStepKind::Ok],
    );
    assert_eq!(fake.put_blob("k2".into(), vec![9]).unwrap_err().code, "TRANSPORT");
    assert_eq!(fake.commits, 0);
    assert_eq!(fake.put_blob("k2".into(), vec![9]).unwrap_err().code, "TRANSPORT");
    assert_eq!(fake.commits, 1);
    assert_eq!(fake.put_blob("k2".into(), vec![9]).unwrap().unwrap(), 1);
    assert_eq!(fake.commits, 1);
    assert_eq!(fake.put_blob("k2".into(), vec![8]).unwrap_err().code, "IDEM_CONFLICT");
}`,
      );
      const rsBin = join(dir, 'rs_ports');
      const rsC = spawnSync('rustc', ['--edition', '2024', rsMain, '-o', rsBin], { encoding: 'utf8' });
      expect(rsC.stderr).toBe('');
      expect(rsC.status).toBe(0);
      expect(spawnSync(rsBin, [], { encoding: 'utf8' }).status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('§7 external [dependencies] package provider swap (G12): compatible swap ok, exact replay drift rejected, cross-package W831 resolved', () => {
    const linked = consumeFixture(
      {
        package_release: '1',
        pure_contract: 'units.scale',
        host_contract: 'units.convert',
        claimed_paths: ['root'],
        claimed_permissions: ['db'],
      },
      ['consumer_glue'],
      ['units'],
    );
    expect(linked.paths).toEqual(['consumer_glue']);
    expect(linked.permissions).toEqual(['units']);

    const base = {
      contract_id: 'units.convert',
      semantics: 'metric',
      target: 'ts',
      provider: 'pkg_a',
      revision: '1',
      dataset_digest: 'sha:1',
    };
    const swap = { ...base, provider: 'pkg_b', revision: '2' };
    expect(classifyPackageProviderSwap(base, swap, false)).toBe('pkg_compat_live_swap_ok');
    expect(classifyPackageProviderSwap(base, swap, true)).toBe('pkg_compat_exact_replay_incompatible');
    expect(classifyPackageProviderSwap(base, { ...base, semantics: 'imperial' }, false)).toBe('pkg_compat_contract_mismatch');
    const diff = providerDiff(base, swap, [{ witness_id: 'w1', profile: base }]);
    expect(diff.revision_changed).toBe(true);
    expect(diff.affected).toEqual(['w1']);

    const p1 = parseAndCheck([
      { path: 'pkg.canon', content: 'canon 1.0\narea pkg\npub extern fn conv(n: Int) -> Int\n  because "Unit conversion."\n' },
    ]);
    const prov1 = computeExternProvenance({
      program: p1.program,
      activeAreas: new Set(['pkg']),
      targetId: 'ts',
      specVersion: '1.0',
      explicitProviderId: 'pkg_a',
    });
    const prov2 = computeExternProvenance({
      program: p1.program,
      activeAreas: new Set(['pkg']),
      targetId: 'ts',
      specVersion: '1.0',
      explicitProviderId: 'pkg_b',
    });
    expect(evaluateExternReplay({ mode: 'replay_exact_live', recorded: prov1, current: prov2, hasValidatedFixture: true }).verdict).toBe(
      'replay_reject_profile_mismatch',
    );
    expect(evaluateExternReplay({ mode: 'replay_cross_target', recorded: prov1, current: prov2, hasValidatedFixture: false }).verdict).toBe(
      'replay_run_live',
    );
  });

  test('codex pre-release audit (#25): Port.op E822, async tx trap, _canonEq, _deep_copy_bytes, refined Result E506, concurrent @idempotent dedup, reordered completion, W831 string-strip, real [dependencies] pkg swap', () => {
    const bin = join(import.meta.dir, '..', 'src', 'cli', 'bin.ts');
    const dir = mkdtempSync(join(tmpdir(), 'canon-glue-c-r2-'));
    const runCli = (args: string[], cwd = dir) => spawnSync(process.execPath, [bin, ...args], { cwd, encoding: 'utf8' });

    try {
      // #1 Port.op and Port::op detected as E822
      const dotRes = parseAndCheck([
        {
          path: 'dotp.canon',
          content: [
            'canon 1.0',
            'area dotp',
            'pub port Blob because "Blob." {',
            '  op put(k: String) -> Result<Int, String>',
            '    because "Put."',
            '}',
            'pub rule bad_dot(k: String) -> Int',
            '  because "Must emit E822 on Blob.put."',
            '  = Blob.put(k)',
            'pub rule bad_qual(k: String) -> Int',
            '  because "Must emit E822 on Blob::put."',
            '  = Blob::put(k)',
          ].join('\n'),
        },
      ]);
      expect(dotRes.diagnostics.some(d => d.code === 'E822' && d.message.includes('bad_dot'))).toBe(true);
      expect(dotRes.diagnostics.some(d => d.code === 'E822' && d.message.includes('bad_qual'))).toBe(true);

      // #11 string-only mention in glue file does NOT suppress W831 + #14 real [dependencies] package
      const pkgDir = join(dir, 'pkg');
      execFileSync('mkdir', ['-p', join(dir, 'specs'), join(dir, 'glue'), join(pkgDir, 'specs'), join(pkgDir, 'src')]);
      writeFileSync(join(pkgDir, 'canon.toml'), '[project]\nspec_version = "1.0"\nspecs_dir = "specs"\n');
      writeFileSync(
        join(pkgDir, 'specs', 'units.canon'),
        [
          'canon 1.0',
          'area units',
          'pub extern fn pkg_scale(n: Int) -> Int',
          '  because "Packaged pure extern."',
          'pub port UnitCatalog because "Packaged port." {',
          '  op fetch_unit(code: String) -> Result<Bytes, String>',
          '    because "Returns bytes."',
          '}',
        ].join('\n'),
      );
      writeFileSync(join(pkgDir, 'src', 'impl.ts'), 'import { pkgScale } from "./host"; export const use = pkgScale;\n');
      writeFileSync(join(dir, 'glue', 'str_only.ts'), 'export const note = "HiddenPort HiddenPortPort";\n');
      writeFileSync(
        join(dir, 'canon.toml'),
        [
          '[project]',
          'spec_version = "1.0"',
          'specs_dir = "specs"',
          'gen_dir = "gen"',
          'targets = ["typescript", "python", "rust"]',
          '[dependencies]',
          'units_pkg = { path = "pkg" }',
          '[codegen.ts]',
          'features = ["app", "port"]',
          'out_dir = "gen/ts"',
          '[codegen.python]',
          'features = ["app", "port"]',
          'out_dir = "gen/py"',
          '[codegen.rust]',
          'features = ["app", "port"]',
          'out_dir = "gen/rs"',
        ].join('\n'),
      );
      writeFileSync(
        join(dir, 'specs', 'app.canon'),
        [
          'canon 1.0',
          'area app owns glue "glue" implements port(HiddenPort)',
          'pub port HiddenPort because "String-only mention must warn W831." {',
          '  op ping(n: Int) -> Result<Int(range: 1..10), String>',
          '    requires n == 1',
          '    because "Tests _canonEq and refined Result<Int(range: 1..10), String>."',
          '}',
          'pub port AsyncStore because "Tests Bytes copy, concurrent dedup, and reordering." {',
          '  @idempotent',
          '  op save_bytes(key: String, data: Bytes) -> Result<Bytes, String>',
          '    because "Returns Bytes inside Result."',
          '}',
        ].join('\n'),
      );

      const chk = JSON.parse(runCli(['check', '--json']).stdout || '[]') as { code: string; message: string }[];
      expect(chk.some(d => d.code === 'W831' && d.message.includes('HiddenPort'))).toBe(true);
      expect(chk.some(d => d.code === 'W831' && d.message.includes('pkg_scale'))).toBe(false);

      expect(runCli(['codegen']).status).toBe(0);

      // TS: #2 async tx trap, #3 _canonEq, #6 refined Result E506, #8 concurrent @idempotent dedup, #9 reordered completion
      const tsMod = join(dir, 'gen', 'ts', 'app.ports.canon.ts');
      const tsRun = spawnSync(
        process.execPath,
        [
          '-e',
          `import { guardHiddenPortPort, createFakeAsyncStorePort, withActiveTxScope } from ${JSON.stringify(tsMod)};
let calls = 0;
const hp = guardHiddenPortPort({ ping: async n => { calls += 1; return n === 1n ? { ok: true, value: 99n } : { ok: true, value: 2n }; } });
let txCode = '';
try { await withActiveTxScope(async () => { await Promise.resolve(); await hp.ping(1n); }); } catch (e) { txCode = e.code; }
if (txCode !== 'E822' || calls !== 0) throw new Error('async tx trap failed: ' + txCode + ' calls=' + calls);
let refCode = '';
try { await hp.ping(1n); } catch (e) { refCode = e.code; }
if (refCode !== 'E506') throw new Error('refined Result E506 failed: ' + refCode);

let saveCalls = 0;
const fk = createFakeAsyncStorePort({
  schedule: ["fake_step_ok", "fake_step_ok", "fake_step_reordered_completion", "fake_step_ok"],
  handler: { saveBytes: async (_k, d) => { saveCalls += 1; await Promise.resolve(); return { ok: true, value: new Uint8Array(d) }; } },
});
const [r1, r2] = await Promise.all([fk.port.saveBytes("k1", new Uint8Array([7])), fk.port.saveBytes("k1", new Uint8Array([7]))]);
if (saveCalls !== 1 || fk.commits !== 1 || !r1.ok || !r2.ok) throw new Error('concurrent dedup failed');
const resolvedOrder = [];
await Promise.all([
  fk.port.saveBytes("k2", new Uint8Array([8])).then(r => { resolvedOrder.push("k2"); return r; }),
  fk.port.saveBytes("k3", new Uint8Array([9])).then(r => { resolvedOrder.push("k3"); return r; }),
]);
if (resolvedOrder[0] !== "k3" || resolvedOrder[1] !== "k2") throw new Error('async reordered completion failed: ' + JSON.stringify(resolvedOrder));
if (!fk.completions[2].includes("k3") || !fk.completions[3].includes("k2")) throw new Error('completion log mismatch: ' + JSON.stringify(fk.completions));`,
        ],
        { encoding: 'utf8' },
      );
      expect(tsRun.stderr).toBe('');
      expect(tsRun.status).toBe(0);

      // Python 3.12+: #4 _deep_copy_bytes on Result<Bytes, String>, #6 refined Result E506, #8 concurrent dedup, #9 reordering
      const pyBin = process.env.CANON_PYTHON;
      if (pyBin) {
        const pyRun = spawnSync(
          pyBin,
          [
            '-c',
            `import asyncio, sys; sys.path.insert(0, ${JSON.stringify(join(dir, 'gen', 'py'))})
import app_ports_canon as m
class HP:
    async def ping(self, n): return {"ok": True, "value": 99}
class AS:
    def __init__(self): self.calls = 0
    async def save_bytes(self, key, data):
        self.calls += 1
        await asyncio.sleep(0)
        return {"ok": True, "value": data}
async def main():
    g = m.guard_hidden_port_port(HP())
    try:
        await g.ping(1)
        raise AssertionError("expected E506 on refined Result ok: 99")
    except m.CanonPortError as e:
        assert e.code == "E506"
    h = AS()
    fk = m.FakeAsyncStorePort(h, ["fake_step_ok", "fake_step_ok", "fake_step_reordered_completion", "fake_step_ok"])
    r1, r2 = await asyncio.gather(fk.save_bytes("k1", b"\\x07"), fk.save_bytes("k1", b"\\x07"))
    assert h.calls == 1 and fk.commits == 1 and r1 == {"ok": True, "value": b"\\x07"} and r2 == r1
    order = []
    async def _run(k, b):
        res = await fk.save_bytes(k, b)
        order.append(k)
        return res
    await asyncio.gather(_run("k2", b"\\x08"), _run("k3", b"\\x09"))
    assert order == ["k3", "k2"], f"expected ['k3', 'k2'], got {order}"
    assert "k3" in fk.completions[2] and "k2" in fk.completions[3]
asyncio.run(main())`,
          ],
          { encoding: 'utf8' },
        );
        expect(pyRun.stderr).toBe('');
        expect(pyRun.status).toBe(0);
      }

      // Rust Edition 2024: compile & verify refined Result E506 + reordered completion
      const rsMod = join(dir, 'gen', 'rs', 'app.ports.canon.rs');
      const rsMain = join(dir, 'rs_r25.rs');
      writeFileSync(
        rsMain,
        `#[allow(dead_code)] mod ap { include!(${JSON.stringify(rsMod)}); }
use ap::*;
struct HP;
impl HiddenPortPort for HP { fn ping(&mut self, _n: i64) -> Result<i64, String> { Ok(99) } }
struct AS;
impl AsyncStorePort for AS { fn save_bytes(&mut self, _k: String, d: Vec<u8>) -> Result<Vec<u8>, String> { Ok(d) } }
fn main() {
    let mut g = GuardedHiddenPortPort::new(HP);
    assert_eq!(g.ping(1).unwrap_err().code, "E506");
    let mut fk = FakeAsyncStorePort::new(AS, vec![FakeScheduleStepKind::Ok, FakeScheduleStepKind::ReorderedCompletion]);
    assert_eq!(fk.save_bytes("k1".into(), vec![7]).unwrap().unwrap(), vec![7]);
    assert_eq!(fk.save_bytes("k2".into(), vec![8]).unwrap().unwrap(), vec![8]);
    assert!(fk.completions[0].contains("k2"));
}`,
      );
      const rsBin = join(dir, 'rs_r25');
      const rsC = spawnSync('rustc', ['--edition', '2024', rsMain, '-o', rsBin], { encoding: 'utf8' });
      expect(rsC.stderr).toBe('');
      expect(rsC.status).toBe(0);
      expect(spawnSync(rsBin, [], { encoding: 'utf8' }).status).toBe(0);

      // #27 checks: malformed Result discriminant E506, domain_err rejecting ok, duplicate_delivery (2 log entries, 1 commit), cross-package unreferenced pub port W831, Decimal('1.0')==Decimal('1.00') & Set([2,1])==Set([1,2])
      expect(chk.some(d => d.code === 'W831' && d.message.includes('UnitCatalog'))).toBe(true);
      const ts27 = spawnSync(
        process.execPath,
        [
          '-e',
          `import { guardHiddenPortPort, createFakeAsyncStorePort } from ${JSON.stringify(tsMod)};
const badDisc = guardHiddenPortPort({ ping: async () => ({ bogus: true }) });
let discCode = ''; try { await badDisc.ping(1n); } catch (e) { discCode = e.code; }
if (discCode !== 'E506') throw new Error('expected E506 on malformed Result discriminant, got ' + discCode);
const fkErr = createFakeAsyncStorePort({ schedule: ["fake_step_domain_err", "fake_step_duplicate_delivery"], handler: { saveBytes: async (_k, d) => ({ ok: true, value: d }) } });
let deCode = ''; try { await fkErr.port.saveBytes("x", new Uint8Array([1])); } catch (e) { deCode = e.code; }
if (deCode !== 'E506') throw new Error('domain_err returning ok must fail E506, got ' + deCode);
await fkErr.port.saveBytes("y", new Uint8Array([2]));
if (fkErr.commits !== 1 || fkErr.log.filter(l => l.op === 'save_bytes' && l.step === 'fake_step_duplicate_delivery').length !== 2) throw new Error('duplicate_delivery must record 2 deliveries and 1 commit');
// Order-insensitive Set framing & provider swap
const fkSet = createFakeAsyncStorePort({ schedule: ["fake_step_ok", "fake_step_ok"], handler: { saveBytes: async (_k, d) => ({ ok: true, value: d }) } });
await fkSet.port.saveBytes(new Set([2, 1]), new Uint8Array([3]));
await fkSet.port.saveBytes(new Set([1, 2]), new Uint8Array([3]));
if (fkSet.commits !== 1) throw new Error('Set([2,1]) and Set([1,2]) must deduplicate to 1 commit');`,
        ],
        { encoding: 'utf8' },
      );
      expect(ts27.stderr).toBe('');
      expect(ts27.status).toBe(0);

      if (pyBin) {
        const py27 = spawnSync(
          pyBin,
          [
            '-c',
            `import asyncio, sys; from decimal import Decimal; sys.path.insert(0, ${JSON.stringify(join(dir, 'gen', 'py'))})
import app_ports_canon as m
class BadDisc:
    async def ping(self, n): return {"bogus": True}
class OkAS:
    async def save_bytes(self, key, data): return {"ok": True, "value": data}
async def main():
    g = m.guard_hidden_port_port(BadDisc())
    try:
        await g.ping(1); raise AssertionError("expected E506")
    except m.CanonPortError as e:
        assert e.code == "E506"
    fk = m.FakeAsyncStorePort(OkAS(), ["fake_step_domain_err", "fake_step_duplicate_delivery"])
    try:
        await fk.save_bytes("x", b"\\x01"); raise AssertionError("expected E506 on domain_err returning ok")
    except m.CanonPortError as e:
        assert e.code == "E506"
    await fk.save_bytes("y", b"\\x02")
    assert fk.commits == 1 and len([l for l in fk.log if l["step"] == "fake_step_duplicate_delivery"]) == 2
    assert m._canon_frame_key(Decimal("1.0")) == m._canon_frame_key(Decimal("1.00"))
    assert m._canon_frame_key(frozenset([2, 1])) == m._canon_frame_key(frozenset([1, 2]))
asyncio.run(main())`,
          ],
          { encoding: 'utf8' },
        );
        expect(py27.stderr).toBe('');
        expect(py27.status).toBe(0);
      }

      const rs27Main = join(dir, 'rs_r27.rs');
      writeFileSync(
        rs27Main,
        `#[allow(dead_code)] mod ap27 { include!(${JSON.stringify(rsMod)}); }
use ap27::*;
struct AS;
impl AsyncStorePort for AS { fn save_bytes(&mut self, _k: String, d: Vec<u8>) -> Result<Vec<u8>, String> { Ok(d) } }
fn main() {
    let mut fk = FakeAsyncStorePort::new(AS, vec![FakeScheduleStepKind::DomainErr, FakeScheduleStepKind::DuplicateDelivery]);
    assert_eq!(fk.save_bytes("x".into(), vec![1]).unwrap_err().code, "E506");
    assert_eq!(fk.save_bytes("y".into(), vec![2]).unwrap().unwrap(), vec![2]);
    assert_eq!(fk.commits, 1);
    assert_eq!(fk.log.iter().filter(|l| l.1 == FakeScheduleStepKind::DuplicateDelivery).count(), 2);
}`,
      );
      const rs27Bin = join(dir, 'rs_r27');
      expect(spawnSync('rustc', ['--edition', '2024', rs27Main, '-o', rs27Bin], { encoding: 'utf8' }).status).toBe(0);
      expect(spawnSync(rs27Bin, [], { encoding: 'utf8' }).status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('gpt-6.1-sol PR #7 regressions: AsyncLocalStorage/ContextVar tx isolation, qualified port E826, receipt defensive copy, record op_key IDEM_CONFLICT, domain err not committed/cached, standalone --features port, unused_pub_ignore_areas', async () => {
    const { readFileSync } = await import('node:fs');
    const { parseCanonConfig } = await import('../src/core/index.ts');
    const { analyzeTsBoundaries } = await import('../src/targets/ts/boundaries.ts');

    // 7. unused_pub_ignore_areas = [] verified in canon.toml
    const repoToml = readFileSync(join(import.meta.dir, '..', 'canon.toml'), 'utf8');
    expect(repoToml).toContain('unused_pub_ignore_areas = []');

    // 2. Qualified port(storage::BlobStore) rejects other::BlobStore's BlobStorePort / guardBlobStorePort
    const qualSpec: SourceFileInput = {
      path: 'specs/qual.canon',
      content: [
        'canon 1.0',
        'area app',
        '  owns glue "src/bad_qual/" implements port(storage::BlobStore)',
        '  owns glue "src/bad_guard/" implements port(storage::BlobStore)',
        '  owns glue "src/ok_qual/" implements port(storage::BlobStore)',
      ].join('\n'),
    };
    const qp = parseAndCheck([qualSpec]);
    const qDiags = analyzeTsBoundaries({
      program: qp.program,
      config: parseCanonConfig('[project]\nspec_version = "1.0"\n'),
      workspaceRoot: '/tmp/ws-pr7-qual',
      files: [
        {
          path: 'src/bad_qual/p.ts',
          content:
            'import type { BlobStorePort } from "../gen/other.ports.canon.ts";\nexport function make(): BlobStorePort { return {} as BlobStorePort; }\n',
        },
        {
          path: 'src/bad_guard/p.ts',
          content:
            'import { guardBlobStorePort } from "../gen/other.ports.canon.ts";\nexport const make = (r: never) => guardBlobStorePort(r);\n',
        },
        {
          path: 'src/ok_qual/p.ts',
          content:
            'import { guardBlobStorePort } from "../gen/storage.ports.canon.ts";\nexport const make = (r: never) => guardBlobStorePort(r);\n',
        },
      ],
    });
    expect(qDiags.some(d => d.code === 'E826' && d.message.includes('src/bad_qual/'))).toBe(true);
    expect(qDiags.some(d => d.code === 'E826' && d.message.includes('src/bad_guard/'))).toBe(true);
    expect(qDiags.some(d => d.code === 'E826' && d.message.includes('src/ok_qual/'))).toBe(false);

    // 1, 3, 4, 5, 6. Standalone --features port (WITHOUT app) with named enum + record + single-record { op_key, payload }
    const bin = join(import.meta.dir, '..', 'src', 'cli', 'bin.ts');
    const dir = mkdtempSync(join(tmpdir(), 'canon-glue-c-r7-'));
    try {
      execFileSync('mkdir', ['-p', join(dir, 'specs')]);
      writeFileSync(
        join(dir, 'canon.toml'),
        [
          '[project]',
          'spec_version = "1.0"',
          'specs_dir = "specs"',
          'gen_dir = "gen"',
          'targets = ["typescript", "python", "rust"]',
          '[codegen.ts]',
          'features = ["port"]',
          'out_dir = "gen/ts"',
          '[codegen.python]',
          'features = ["port"]',
          'out_dir = "gen/py"',
          '[codegen.rust]',
          'features = ["port"]',
          'out_dir = "gen/rs"',
        ].join('\n'),
      );
      writeFileSync(
        join(dir, 'specs', 'jobs.canon'),
        [
          'canon 1.0',
          'area jobs',
          'pub enum JobKind = email | sms',
          'pub record JobReq {',
          '  op_key: String',
          '  kind: JobKind',
          '  payload: Bytes',
          '}',
          'pub port JobQueue because "Async job queue." {',
          '  @idempotent',
          '  op enqueue(req: JobReq) -> Result<Bytes, String>',
          '    because "Enqueues a job idempotently."',
          '}',
        ].join('\n'),
      );
      const cg = spawnSync(process.execPath, [bin, 'codegen'], { cwd: dir, encoding: 'utf8' });
      expect(cg.stderr || '').toBe('');
      expect(cg.status).toBe(0);

      const tsModPath = join(dir, 'gen', 'ts', 'jobs.ports.canon.ts');
      const pyModPath = join(dir, 'gen', 'py', 'jobs_ports_canon.py');
      const rsModPath = join(dir, 'gen', 'rs', 'jobs.ports.canon.rs');
      expect(existsSync(tsModPath)).toBe(true);
      expect(existsSync(pyModPath)).toBe(true);
      expect(existsSync(rsModPath)).toBe(true);

      // TypeScript standalone compile + runtime assertions (ALS concurrency, defensive copy, op_key IDEM_CONFLICT, domain err not committed/cached)
      const tsMod = await import(tsModPath);
      const guarded = tsMod.guardJobQueuePort({
        enqueue: async (req: { payload: Uint8Array }) => ({ ok: true as const, value: new Uint8Array(req.payload) }),
      });
      // Request A inside tx hits E822 while concurrent Request B succeeds!
      const [resA, resB] = await Promise.all([
        tsMod.withActiveTxScope(async () => {
          await new Promise(r => setTimeout(r, 20));
          try {
            await guarded.enqueue({ op_key: 'a', kind: 'email', payload: new Uint8Array([1]) });
            return 'unexpected-ok';
          } catch (e) {
            return (e as { code?: string }).code ?? 'other';
          }
        }),
        (async () => {
          await new Promise(r => setTimeout(r, 5));
          const r = await guarded.enqueue({ op_key: 'b', kind: 'sms', payload: new Uint8Array([2]) });
          return r.ok ? 'ok' : 'err';
        })(),
      ]);
      expect(resA).toBe('E822');
      expect(resB).toBe('ok');

      // Defensive copy + explicit record op_key IDEM_CONFLICT + domain err not committed/cached
      let calls = 0;
      const fake = tsMod.createFakeJobQueuePort({
        handler: {
          enqueue: async (req: { op_key: string; payload: Uint8Array }) => {
            calls += 1;
            if (calls === 1) return { ok: false as const, value: 'temporary' };
            return { ok: true as const, value: new Uint8Array(req.payload) };
          },
        },
      });
      const r1 = await fake.port.enqueue({ op_key: 'k1', kind: 'email', payload: new Uint8Array([7]) });
      expect(r1.ok).toBe(false);
      expect(fake.commits).toBe(0); // domain err NOT committed!
      const r2 = await fake.port.enqueue({ op_key: 'k1', kind: 'email', payload: new Uint8Array([7]) });
      expect(r2.ok).toBe(true);
      expect(fake.commits).toBe(1); // domain err was NOT cached, so retry executed & committed!
      if (r2.ok) r2.value[0] = 99; // mutate returned Bytes
      const r3 = await fake.port.enqueue({ op_key: 'k1', kind: 'email', payload: new Uint8Array([7]) });
      expect(r3.ok).toBe(true);
      if (r3.ok) expect(r3.value[0]).toBe(7); // cached receipt uncorrupted!
      expect(fake.commits).toBe(1);
      // Same op_key, changed payload -> IDEM_CONFLICT!
      await expect(fake.port.enqueue({ op_key: 'k1', kind: 'email', payload: new Uint8Array([8]) })).rejects.toMatchObject({
        code: 'IDEM_CONFLICT',
      });

      // Python standalone execution (ContextVar asyncio isolation + defensive copy + op_key IDEM_CONFLICT + domain err)
      const pyBin = process.env.CANON_PYTHON;
      if (pyBin) {
        const pyTest = [
          'import asyncio, importlib.util',
          `spec = importlib.util.spec_from_file_location("jp", ${JSON.stringify(pyModPath)})`,
          'm = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)',
          'class H:',
          '    def __init__(self): self.calls = 0',
          '    async def enqueue(self, req):',
          '        self.calls += 1',
          '        if req["op_key"] == "k1" and self.calls == 1: return {"ok": False, "error": "temp"}',
          '        return {"ok": True, "value": [req["payload"][0]]}',
          'async def main():',
          '    g = m.guard_job_queue_port(H())',
          '    async def req_a():',
          '        async def inner():',
          '            await asyncio.sleep(0.02)',
          '            try:',
          '                await g.enqueue({"op_key": "a", "kind": "email", "payload": b"\\x01"})',
          '                return "unexpected"',
          '            except m.CanonPortError as e: return e.code',
          '        return await m.with_active_tx_scope(inner)',
          '    async def req_b():',
          '        await asyncio.sleep(0.005)',
          '        r = await g.enqueue({"op_key": "b", "kind": "sms", "payload": b"\\x02"})',
          '        return "ok" if r["ok"] else "err"',
          '    ra, rb = await asyncio.gather(req_a(), req_b())',
          '    assert ra == "E822" and rb == "ok", (ra, rb)',
          '    fk = m.FakeJobQueuePort(H())',
          '    r1 = await fk.enqueue({"op_key": "k1", "kind": "email", "payload": b"\\x07"})',
          '    assert r1["ok"] is False and fk.commits == 0',
          '    r2 = await fk.enqueue({"op_key": "k1", "kind": "email", "payload": b"\\x07"})',
          '    assert r2["ok"] is True and fk.commits == 1',
          '    r2["value"][0] = 99',
          '    r3 = await fk.enqueue({"op_key": "k1", "kind": "email", "payload": b"\\x07"})',
          '    assert r3["value"][0] == 7 and fk.commits == 1',
          '    try:',
          '        await fk.enqueue({"op_key": "k1", "kind": "email", "payload": b"\\x08"})',
          '        raise AssertionError("expected IDEM_CONFLICT")',
          '    except m.CanonPortError as e:',
          '        assert e.code == "IDEM_CONFLICT"',
          'asyncio.run(main())',
        ].join('\n');
        const pyRes = spawnSync(pyBin, ['-c', pyTest], { encoding: 'utf8' });
        expect(pyRes.stderr || '').toBe('');
        expect(pyRes.status).toBe(0);
      }

      // Rust Edition 2024 standalone compile + run (named enum/record, op_key IDEM_CONFLICT, domain err not committed/cached)
      const rsMain = join(dir, 'rs_r7.rs');
      const rsBin = join(dir, 'rs_r7');
      writeFileSync(
        rsMain,
        `#[allow(dead_code)] mod jp { include!(${JSON.stringify(rsModPath)}); }
use jp::*;
struct H { calls: usize }
impl JobQueuePort for H {
    fn enqueue(&mut self, req: JobReq) -> Result<Vec<u8>, String> {
        self.calls += 1;
        if self.calls == 1 { return Err("temp".into()); }
        Ok(req.payload)
    }
}
fn main() {
    let mut fk = FakeJobQueuePort::new(H { calls: 0 }, vec![]);
    assert!(fk.enqueue(JobReq { op_key: "k1".into(), kind: JobKind::Email, payload: vec![7] }).unwrap().is_err());
    assert_eq!(fk.commits, 0);
    assert_eq!(fk.enqueue(JobReq { op_key: "k1".into(), kind: JobKind::Email, payload: vec![7] }).unwrap().unwrap(), vec![7]);
    assert_eq!(fk.commits, 1);
    assert_eq!(fk.enqueue(JobReq { op_key: "k1".into(), kind: JobKind::Email, payload: vec![7] }).unwrap().unwrap(), vec![7]);
    assert_eq!(fk.commits, 1);
    assert_eq!(fk.enqueue(JobReq { op_key: "k1".into(), kind: JobKind::Email, payload: vec![8] }).unwrap_err().code, "IDEM_CONFLICT");
}`,
      );
      const rsC = spawnSync('rustc', ['--edition', '2024', rsMain, '-o', rsBin], { encoding: 'utf8' });
      expect(rsC.stderr || '').toBe('');
      expect(rsC.status).toBe(0);
      expect(spawnSync(rsBin, [], { encoding: 'utf8' }).status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('gpt-6.1-sol final sign-off (#37): union payload E506, 30-digit Py Decimal, repeated Set alias eq, helper requires on port, write(payload, key), lost_ack domain err, Rust record-set canonical frame', async () => {
    const { tsEqShapeLiteral } = await import('../src/core/glue/extern-types.ts');
    const { emitTsPortsModule } = await import('../src/targets/ts/codegen/glue-ports.ts');
    const { emitPythonPortsModule } = await import('../src/targets/python/codegen/glue-ports.ts');
    const { emitRustPortsModule } = await import('../src/targets/rust/codegen/glue-ports.ts');
    const { emitPythonExternsModule } = await import('../src/targets/python/codegen/glue-externs.ts');
    const { buildAreaExternPlans } = await import('../src/core/checker/extern-check.ts');
    const { ensureAreaPortPlans } = await import('../src/core/checker/port-check.ts');

    // #3 Repeated Set<Int> alias fields BOTH receive "set" descriptors
    const tagSet: import('../src/core/types.ts').SemType = { kind: 'set', elem: { kind: 'int' } };
    const twoSetRec: import('../src/core/types.ts').SemType = {
      kind: 'record',
      name: 'TwoSets',
      fields: new Map([
        ['a', tagSet],
        ['b', tagSet],
      ]),
    };
    const shape = tsEqShapeLiteral(twoSetRec);
    expect(shape).toContain('"a": "set"');
    expect(shape).toContain('"b": "set"');

    // #7 Ambiguous @idempotent Bytes-only op warns W830
    const ambRes = parseAndCheck([
      {
        path: 'amb.canon',
        content:
          'canon 1.0\narea amb\nport P because "Ambiguous key." {\n  @idempotent\n  op put(a: Bytes, b: Bytes) -> Result<Int, String>\n    because "No unambiguous key."\n}\n',
      },
    ]);
    expect(ambRes.diagnostics.some(d => d.code === 'W830' && d.message.includes('idempotency key'))).toBe(true);

    // #1, #2, #6, #7, #8, #9 combined spec
    const spec = [
      'canon 1.0',
      'area s37',
      'pub type Frame = empty | raw(Int(range: 1..3))',
      'pub record TaggedReq {',
      '  op_key: String',
      '  tags: Set<Int>',
      '}',
      'pub rule positive(n: Int) -> Bool',
      '  because "Pure helper usable inside port requires."',
      '  = n > 0',
      'pub extern fn big_dec(a: Decimal(32, 1), b: Decimal(32, 1)) -> Decimal(33, 1)',
      '  ensures r => r == a + b',
      '  because "30-digit Decimal arithmetic."',
      'pub port BlobSvc because "Final sign-off port." {',
      '  @read_only',
      '  op fetch(n: Int) -> Result<Frame, String>',
      '    requires positive(n)',
      '    because "Checks pure helper requires and union payload refinement."',
      '  @idempotent',
      '  op write(payload: Bytes, key: String) -> Result<Int, String>',
      '    because "Explicit key param after Bytes payload."',
      '  @idempotent',
      '  op write_tagged(req: TaggedReq) -> Result<Int, String>',
      '    because "Set field inside record for canonical frame."',
      '}',
    ].join('\n');
    const checked = parseAndCheck([{ path: 's37.canon', content: spec }]);
    expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const area = checked.program.areas.get('s37')!;
    const portPlans = [...ensureAreaPortPlans(area, checked.program).values()];
    const extPlans = [...buildAreaExternPlans(area, checked.program, []).values()];

    const tsPorts = emitTsPortsModule('s37', portPlans, { area, program: checked.program });
    const pyPorts = emitPythonPortsModule('s37', portPlans, { area, program: checked.program });
    const rsPorts = emitRustPortsModule('s37', portPlans, { area, program: checked.program });
    const pyExt = emitPythonExternsModule('s37', extPlans, [], { area, program: checked.program });

    const dir = mkdtempSync(join(tmpdir(), 'canon-glue-c-s37-'));
    try {
      // TS runtime: union payload Raw(0) -> E506, requires positive(-1) -> E506, write(payload, key) IDEM_CONFLICT, lost_ack on domain err does NOT commit
      const tsPath = join(dir, 's37.ports.ts');
      writeFileSync(tsPath, tsPorts);
      const tsMod = await import(tsPath);
      const g = tsMod.guardBlobSvcPort({
        fetch: async (n: bigint) => ({
          ok: true as const,
          value: n === 1n ? { tag: 'raw' as const, value: 0n } : { tag: 'raw' as const, value: 2n },
        }),
        write: async () => ({ ok: true as const, value: 1n }),
        writeTagged: async () => ({ ok: true as const, value: 1n }),
      });
      await expect(g.fetch(-1n)).rejects.toMatchObject({ code: 'E506' }); // #6 helper requires
      await expect(g.fetch(1n)).rejects.toMatchObject({ code: 'E506' }); // #1 union Raw(0)
      expect(await g.fetch(2n)).toEqual({ ok: true, value: { tag: 'raw', value: 2n } });

      const fkWrite = tsMod.createFakeBlobSvcPort({
        handler: {
          fetch: async () => ({ ok: true as const, value: { tag: 'empty' as const } }),
          write: async () => ({ ok: true as const, value: 1n }),
          writeTagged: async () => ({ ok: true as const, value: 1n }),
        },
      });
      await fkWrite.port.write(new Uint8Array([1]), 'k1');
      await expect(fkWrite.port.write(new Uint8Array([2]), 'k1')).rejects.toMatchObject({ code: 'IDEM_CONFLICT' }); // #7 keys on `key`, not `payload`!

      const fkLostErr = tsMod.createFakeBlobSvcPort({
        schedule: ['fake_step_lost_ack_after_commit'],
        handler: {
          fetch: async () => ({ ok: true as const, value: { tag: 'empty' as const } }),
          write: async () => ({ ok: false as const, value: 'rejected' }),
          writeTagged: async () => ({ ok: true as const, value: 1n }),
        },
      });
      const le = await fkLostErr.port.write(new Uint8Array([1]), 'k2');
      expect(le.ok).toBe(false);
      expect(fkLostErr.commits).toBe(0); // #8 domain err on lost_ack_after_commit NEVER commits!

      // Python runtime: #1 Raw(0) -> E506, #2 30-digit Decimal exact, #6 positive(-1) -> E506, #8 lost_ack domain err
      const pyBin = process.env.CANON_PYTHON;
      if (pyBin) {
        const pyPortPath = join(dir, 's37_ports.py');
        const pyExtPath = join(dir, 's37_ext.py');
        writeFileSync(pyPortPath, pyPorts);
        writeFileSync(pyExtPath, pyExt);
        const pyTest = [
          'import asyncio, importlib.util',
          'from decimal import Decimal',
          `s1 = importlib.util.spec_from_file_location("p37", ${JSON.stringify(pyPortPath)})`,
          'mp = importlib.util.module_from_spec(s1); s1.loader.exec_module(mp)',
          `s2 = importlib.util.spec_from_file_location("e37", ${JSON.stringify(pyExtPath)})`,
          'me = importlib.util.module_from_spec(s2); s2.loader.exec_module(me)',
          'class ExtImpl:',
          '    def big_dec(self, a, b): return Decimal("1000000000000000000000000000001.0")',
          'ge = me.create_guarded_s37_externs(ExtImpl())',
          'assert ge.big_dec(Decimal("1000000000000000000000000000000.0"), Decimal("1.0")) == Decimal("1000000000000000000000000000001.0")',
          'class PImpl:',
          '    async def fetch(self, n): return {"ok": True, "value": {"tag": "raw", "value": 0 if n == 1 else 2}}',
          '    async def write(self, payload, key): return {"ok": False, "error": "nope"}',
          '    async def write_tagged(self, req): return {"ok": True, "value": 1}',
          'async def main():',
          '    g = mp.guard_blob_svc_port(PImpl())',
          '    for bad in (-1, 1):',
          '        try:',
          '            await g.fetch(bad); raise AssertionError("expected E506")',
          '        except mp.CanonPortError as e: assert e.code == "E506"',
          '    fk = mp.FakeBlobSvcPort(PImpl(), ["fake_step_lost_ack_after_commit"])',
          '    r = await fk.write(b"\\x01", "k2")',
          '    assert r["ok"] is False and fk.commits == 0',
          'asyncio.run(main())',
        ].join('\n');
        const pyRes = spawnSync(pyBin, ['-c', pyTest], { encoding: 'utf8' });
        expect(pyRes.stderr || '').toBe('');
        expect(pyRes.status).toBe(0);
      }

      // Rust runtime: #1 Raw(0) -> E506, #6 positive(-1) -> E506, #7 write(payload, key), #8 lost_ack domain err, #9 reordered set inside record
      const rsPath = join(dir, 's37_ports.rs');
      const rsBin = join(dir, 's37_test');
      writeFileSync(
        rsPath,
        [
          rsPorts,
          'struct Impl;',
          'impl BlobSvcPort for Impl {',
          '    fn fetch(&mut self, n: i64) -> Result<Frame, String> { Ok(if n == 1 { Frame::Raw(0) } else { Frame::Raw(2) }) }',
          '    fn write(&mut self, _payload: Vec<u8>, _key: String) -> Result<i64, String> { Err("nope".into()) }',
          '    fn write_tagged(&mut self, _req: TaggedReq) -> Result<i64, String> { Ok(1) }',
          '}',
          'fn main() {',
          '    let mut g = GuardedBlobSvcPort::new(Impl);',
          '    assert_eq!(g.fetch(-1).unwrap_err().code, "E506");',
          '    assert_eq!(g.fetch(1).unwrap_err().code, "E506");',
          '    assert_eq!(g.fetch(2).unwrap().unwrap(), Frame::Raw(2));',
          '    let mut fk = FakeBlobSvcPort::new(Impl, vec![FakeScheduleStepKind::LostAckAfterCommit]);',
          '    assert!(fk.write(vec![1], "k2".into()).unwrap().is_err());',
          '    assert_eq!(fk.commits, 0);',
          '    let mut ft = FakeBlobSvcPort::new(Impl, vec![]);',
          '    assert_eq!(ft.write_tagged(TaggedReq { op_key: "t1".into(), tags: vec![2, 1] }).unwrap().unwrap(), 1);',
          '    assert_eq!(ft.write_tagged(TaggedReq { op_key: "t1".into(), tags: vec![1, 2] }).unwrap().unwrap(), 1);',
          '    assert_eq!(ft.commits, 1);',
          '}',
        ].join('\n'),
      );
      const rsC = spawnSync('rustc', ['--edition', '2024', rsPath, '-o', rsBin], { encoding: 'utf8' });
      expect(rsC.stderr || '').toBe('');
      expect(rsC.status).toBe(0);
      expect(spawnSync(rsBin, [], { encoding: 'utf8' }).status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
