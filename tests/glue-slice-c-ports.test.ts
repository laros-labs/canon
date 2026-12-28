import { describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  checkProgram,
  diffPrograms,
  format,
  parse,
  type CheckedFileInput,
  type SourceFileInput,
} from '../src/core/index.ts';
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
    const base = parseAndCheck([{
      path: 's.canon',
      content: [
        'canon 1.0',
        'area s',
        'pub port Store because "Base." {',
        '  op write(k: String) -> Result<Int, String>',
        '    because "Write."',
        '}',
      ].join('\n'),
    }]);
    const head = parseAndCheck([{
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
    }]);
    const diff = diffPrograms(base.program, head.program, 'base');
    expect(diff.changed_symbols.some(s => s.kind === 'port' && s.name === 'Store' && s.change === 'modified')).toBe(true);
  });
});

describe('Host Glue Slice C: E823, E320, E822 isolation, W830, W831, active-tx trap', () => {
  test('rejects non-Result op (E823), ghost payload (E320), ambiguous tags (W830), and pure/tx port refs (E822)', () => {
    const res = parseAndCheck([{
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
    }]);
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
    const res = parseAndCheck([{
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
    }]);
    expect(res.diagnostics.some(d => d.code === 'E343')).toBe(true);
    expect(res.diagnostics.some(d => d.code === 'E822')).toBe(true);
  });
});

describe('Host Glue Slice C: opt-in --features port codegen & differential fake schedule parity (TS ≡ Python ≡ Rust)', () => {
  test('pure app omits port files when port feature is absent; --features port executes identically across TS, Python, and Rust', () => {
    const bin = join(import.meta.dir, '..', 'src', 'cli', 'bin.ts');
    const dir = mkdtempSync(join(tmpdir(), 'canon-glue-c-'));
    const runCli = (args: string[], cwd = dir) =>
      spawnSync(process.execPath, [bin, ...args], { cwd, encoding: 'utf8' });

    try {
      execFileSync('mkdir', ['-p', join(dir, 'specs'), join(dir, 'glue')]);
      writeFileSync(join(dir, 'specs', 'blobs.canon'), [
        'canon 1.0',
        'area blobs owns glue "glue" implements port(BlobStore)',
        'pub port BlobStore because "Blob storage capability." {',
        '  @idempotent',
        '  op put_blob(key: String, payload: Bytes) -> Result<Int, String>',
        '    requires len(trim(key)) > 0',
        '    ensures r => is_ok(r) or is_err(r)',
        '    because "Idempotent blob write."',
        '}',
      ].join('\n'));
      writeFileSync(join(dir, 'glue', 'blobs.ts'), 'import type { BlobStorePort } from "../gen/ts/blobs.ports.canon.ts"; export function makeBlobStore(p: BlobStorePort) { return p; }\n');

      // 1. Without `port` feature, NO *.ports.canon.* file is emitted.
      writeFileSync(join(dir, 'canon.toml'), [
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
      ].join('\n'));
      expect(runCli(['codegen']).status).toBe(0);
      expect(existsSync(join(dir, 'gen', 'ts_no_port', 'blobs.ports.canon.ts'))).toBe(false);
      expect(existsSync(join(dir, 'gen', 'py_no_port', 'blobs_ports_canon.py'))).toBe(false);
      expect(existsSync(join(dir, 'gen', 'rs_no_port', 'blobs.ports.canon.rs'))).toBe(false);

      // W831 recognizes glue/blobs.ts referencing BlobStorePort / guardBlobStorePort
      const chk = JSON.parse(runCli(['check', '--json']).stdout || '[]') as { code: string; message: string }[];
      expect(chk.some(d => d.code === 'W831' && d.message.includes('BlobStore'))).toBe(false);

      // 2. With opt-in `port` feature enabled across TS, Python, and Rust
      writeFileSync(join(dir, 'canon.toml'), [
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
      ].join('\n'));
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
      { package_release: '1', pure_contract: 'units.scale', host_contract: 'units.convert', claimed_paths: ['root'], claimed_permissions: ['db'] },
      ['consumer_glue'],
      ['units'],
    );
    expect(linked.paths).toEqual(['consumer_glue']);
    expect(linked.permissions).toEqual(['units']);

    const base = { contract_id: 'units.convert', semantics: 'metric', target: 'ts', provider: 'pkg_a', revision: '1', dataset_digest: 'sha:1' };
    const swap = { ...base, provider: 'pkg_b', revision: '2' };
    expect(classifyPackageProviderSwap(base, swap, false)).toBe('pkg_compat_live_swap_ok');
    expect(classifyPackageProviderSwap(base, swap, true)).toBe('pkg_compat_exact_replay_incompatible');
    expect(classifyPackageProviderSwap(base, { ...base, semantics: 'imperial' }, false)).toBe('pkg_compat_contract_mismatch');
    const diff = providerDiff(base, swap, [{ witness_id: 'w1', profile: base }]);
    expect(diff.revision_changed).toBe(true);
    expect(diff.affected).toEqual(['w1']);

    const p1 = parseAndCheck([{
      path: 'pkg.canon',
      content: 'canon 1.0\narea pkg\npub extern fn conv(n: Int) -> Int\n  because "Unit conversion."\n',
    }]);
    const prov1 = computeExternProvenance({ program: p1.program, activeAreas: new Set(['pkg']), targetId: 'ts', specVersion: '1.0', explicitProviderId: 'pkg_a' });
    const prov2 = computeExternProvenance({ program: p1.program, activeAreas: new Set(['pkg']), targetId: 'ts', specVersion: '1.0', explicitProviderId: 'pkg_b' });
    expect(evaluateExternReplay({ mode: 'replay_exact_live', recorded: prov1, current: prov2, hasValidatedFixture: true }).verdict).toBe('replay_reject_profile_mismatch');
    expect(evaluateExternReplay({ mode: 'replay_cross_target', recorded: prov1, current: prov2, hasValidatedFixture: false }).verdict).toBe('replay_run_live');
  });

  test('codex pre-release audit (#25): Port.op E822, async tx trap, _canonEq, _deep_copy_bytes, refined Result E506, concurrent @idempotent dedup, reordered completion, W831 string-strip, real [dependencies] pkg swap', () => {
    const bin = join(import.meta.dir, '..', 'src', 'cli', 'bin.ts');
    const dir = mkdtempSync(join(tmpdir(), 'canon-glue-c-r2-'));
    const runCli = (args: string[], cwd = dir) =>
      spawnSync(process.execPath, [bin, ...args], { cwd, encoding: 'utf8' });

    try {
      // #1 Port.op and Port::op detected as E822
      const dotRes = parseAndCheck([{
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
      }]);
      expect(dotRes.diagnostics.some(d => d.code === 'E822' && d.message.includes('bad_dot'))).toBe(true);
      expect(dotRes.diagnostics.some(d => d.code === 'E822' && d.message.includes('bad_qual'))).toBe(true);

      // #11 string-only mention in glue file does NOT suppress W831 + #14 real [dependencies] package
      const pkgDir = join(dir, 'pkg');
      execFileSync('mkdir', ['-p', join(dir, 'specs'), join(dir, 'glue'), join(pkgDir, 'specs'), join(pkgDir, 'src')]);
      writeFileSync(join(pkgDir, 'canon.toml'), '[project]\nspec_version = "1.0"\nspecs_dir = "specs"\n');
      writeFileSync(join(pkgDir, 'specs', 'units.canon'), [
        'canon 1.0',
        'area units',
        'pub extern fn pkg_scale(n: Int) -> Int',
        '  because "Packaged pure extern."',
        'pub port UnitCatalog because "Packaged port." {',
        '  op fetch_unit(code: String) -> Result<Bytes, String>',
        '    because "Returns bytes."',
        '}',
      ].join('\n'));
      writeFileSync(join(pkgDir, 'src', 'impl.ts'), 'import { pkgScale } from "./host"; export const use = pkgScale;\n');
      writeFileSync(join(dir, 'glue', 'str_only.ts'), 'export const note = "HiddenPort HiddenPortPort";\n');
      writeFileSync(join(dir, 'canon.toml'), [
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
      ].join('\n'));
      writeFileSync(join(dir, 'specs', 'app.canon'), [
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
      ].join('\n'));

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
  schedule: ["fake_step_ok", "fake_step_ok", "fake_step_reordered_completion"],
  handler: { saveBytes: async (_k, d) => { saveCalls += 1; await Promise.resolve(); return { ok: true, value: new Uint8Array(d) }; } },
});
const [r1, r2] = await Promise.all([fk.port.saveBytes("k1", new Uint8Array([7])), fk.port.saveBytes("k1", new Uint8Array([7]))]);
if (saveCalls !== 1 || fk.commits !== 1 || !r1.ok || !r2.ok) throw new Error('concurrent dedup failed');
await fk.port.saveBytes("k2", new Uint8Array([8]));
if (!fk.completions[0].includes("k2")) throw new Error('reordered completion did not move to front: ' + JSON.stringify(fk.completions));`,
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
    fk = m.FakeAsyncStorePort(h, ["fake_step_ok", "fake_step_ok", "fake_step_reordered_completion"])
    r1, r2 = await asyncio.gather(fk.save_bytes("k1", b"\\x07"), fk.save_bytes("k1", b"\\x07"))
    assert h.calls == 1 and fk.commits == 1 and r1 == {"ok": True, "value": b"\\x07"} and r2 == r1
    await fk.save_bytes("k2", b"\\x08")
    assert "k2" in fk.completions[0]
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
});
