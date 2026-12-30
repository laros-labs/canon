import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { formatCliDiagnosticsHuman, shouldColorCliStderr } from '../../src/cli/args.ts';
import { readChangedTargetFiles, readGitCanonSpecs } from '../../src/cli/workspace.ts';
import { makeDiagnostic, makeSpan } from '../../src/core/index.ts';
import { ROOT, createMemoProbe, initGitRepo, runAsyncProbe, runCanonCli, runGitSync, withTempWorkspace } from './probe-helpers.ts';

function evalCliAuditCase(c: string): boolean {
  switch (c) {
    case 'batch_git_1mb_diff_and_bad_ref': {
      const rules = Array.from({ length: 500 }, (_, i) => `rule r_${i}(x: Int) -> Int because "Rule ${i}." = x + ${i % 100}`).join('\n');
      const comments = Array.from(
        { length: 20000 },
        (_, i) => `-- padding comment line ${i.toString().padStart(5, '0')} for >1.1MB git batch spec test`,
      ).join('\n');
      const bigSpec = `canon 1.0\n\narea big\n${rules}\n${comments}\n`;
      if (Buffer.byteLength(bigSpec, 'utf8') <= 1_100_000) return false;
      const files: Record<string, string> = {
        'canon.toml': '[project]\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "typescript"\n',
        'specs/big.canon': bigSpec,
      };
      for (let i = 0; i < 40; i++) {
        files[`specs/area_${i}.canon`] = `canon 1.0\n\narea area_${i}\nrule id_${i}(x: Int) -> Int because "Identity." = x\n`;
      }
      return withTempWorkspace('aud-1mb', files, dir => {
        initGitRepo(dir);
        const diffRes = runCanonCli(['diff', 'main', '--json'], { cwd: dir });
        const report = JSON.parse(diffRes.stdout || '{}') as { changed_symbols?: unknown[] };
        const badRef = readGitCanonSpecs(dir, 'nonexistent-ref-xyz', 'specs');
        return diffRes.status === 0 && (report.changed_symbols?.length ?? -1) === 0 && !badRef.ok && badRef.error.length > 0;
      });
    }

    case 'standalone_check_e501_without_manifest': {
      return withTempWorkspace(
        'aud-e501',
        {
          'standalone_fn.canon':
            'canon 1.0\n\narea standalone_fn\n  binds fn missing_helper(x: Int) -> Int = "./does_not_exist.ts"::missingHelper\n',
          'standalone_ad.canon': 'canon 1.0\n\narea standalone_ad\n  binds adapter mem = "./missing_adapter.ts"::memAdapter\n',
        },
        dir => {
          const fnRes = runCanonCli(['check', '--json', 'standalone_fn.canon'], { cwd: dir });
          const adRes = runCanonCli(['check', '--json', 'standalone_ad.canon'], { cwd: dir });
          return (
            fnRes.status === 1 &&
            (JSON.parse(fnRes.stdout) as { code: string }[]).some(d => d.code === 'E501') &&
            adRes.status === 1 &&
            (JSON.parse(adRes.stdout) as { code: string }[]).some(d => d.code === 'E501')
          );
        },
        true,
      );
    }

    case 'deferred_python_discovery_and_stale_python_exit2': {
      const okDeferred = withTempWorkspace(
        'aud-py-def',
        {
          'canon.toml':
            '[project]\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "python"\n\n[targets.python]\npython = "/nonexistent/canon-stale-python"\n',
          'specs/plain.canon': 'canon 1.0\n\narea plain\nrule id(x: Int) -> Int because "Identity." = x\n',
          'src/app.py': 'def ok():\n    return 1\n',
        },
        dir => {
          const r = runCanonCli(['check', '--json'], { cwd: dir, env: { CANON_PYTHON: '' } });
          return r.status === 0 && JSON.parse(r.stdout).length === 0;
        },
      );
      if (!okDeferred) return false;
      return withTempWorkspace(
        'aud-py-stale',
        {
          'canon.toml':
            '[project]\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "python"\n\n[targets.python]\npython = "/nonexistent/canon-stale-python"\n',
          'specs/app.canon': 'canon 1.0\n\narea app\n  owns code "src/app/"\nrule id(x: Int) -> Int because "Identity." = x\n',
          'src/app/main.py': 'def run():\n    return 1\n',
        },
        dir => {
          initGitRepo(dir);
          writeFileSync(join(dir, 'src/app/main.py'), 'def run():\n    return 2\n', 'utf8');
          const chk = runCanonCli(['check', '--json'], { cwd: dir, env: { CANON_PYTHON: '' } });
          const diff = runCanonCli(['diff', 'main', '--json'], { cwd: dir, env: { CANON_PYTHON: '' } });
          return (
            chk.status === 2 &&
            chk.stdout === '' &&
            chk.stderr.includes('canon check: Python AST analysis failed:') &&
            !chk.stderr.includes('at execPy') &&
            diff.status === 2 &&
            diff.stdout === '' &&
            diff.stderr.includes('canon diff: Python AST analysis failed:') &&
            !diff.stderr.includes('at execPy')
          );
        },
      );
    }

    case 'corrupted_source_blob_diff_exit2': {
      return withTempWorkspace(
        'aud-blob',
        {
          'canon.toml': '[project]\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "typescript"\n',
          'specs/app.canon': 'canon 1.0\n\narea app\n  owns code "src/app/"\nrule id(x: Int) -> Int because "Identity." = x\n',
          'src/app/lib.ts': 'export const stableFn = () => 1;\n',
        },
        dir => {
          initGitRepo(dir);
          const badRef = readChangedTargetFiles(dir, 'nonexistent-ref-xyz', 'gen', 'ts');
          if (badRef.ok || badRef.error.length === 0) return false;
          const oid = runGitSync(dir, ['rev-parse', 'main:src/app/lib.ts']).stdout.trim();
          rmSync(join(dir, '.git', 'objects', oid.slice(0, 2), oid.slice(2)), { force: true });
          writeFileSync(join(dir, 'src/app/lib.ts'), 'export const stableFn = () => 1;\nexport const nextFn = () => 2;\n', 'utf8');
          const diffRes = runCanonCli(['diff', 'main', '--json'], { cwd: dir });
          return (
            diffRes.status === 2 && diffRes.stdout === '' && diffRes.stderr.includes('canon diff: failed to read baseline source files')
          );
        },
      );
    }

    case 'cli_parse_args_no_color_and_lockdir': {
      const exitChecks = [
        runCanonCli(['test', '--help']).status === 0,
        runCanonCli(['test', '--unknown-flag']).status === 2,
        runCanonCli(['test', '--runs', '0', 'examples/payments.canon']).status === 2,
        runCanonCli(['test', '--config', '--json']).status === 2,
        runCanonCli(['check', '--config', '--json']).status === 2,
        runCanonCli(['test', '--adapter', 'nonexistent_adapter', 'examples/payments.canon']).status === 2,
        runCanonCli(['test', '--replay-witnesses', 'does-not-exist-dir', 'examples/payments.canon']).status === 2,
      ].every(Boolean);
      if (!exitChecks) return false;

      const prevNoColor = process.env.NO_COLOR;
      try {
        process.env.NO_COLOR = '1';
        if (shouldColorCliStderr()) return false;
        const diag = makeDiagnostic(
          'E506',
          'specs/a.canon',
          makeSpan({ line: 1, col: 1, offset: 0 }, { line: 1, col: 5, offset: 4 }),
          'oracle mismatch',
        );
        if (formatCliDiagnosticsHuman([diag]).includes('\x1b[')) return false;
      } finally {
        if (prevNoColor === undefined) delete process.env.NO_COLOR;
        else process.env.NO_COLOR = prevNoColor;
      }

      return withTempWorkspace(
        'lockdir',
        {},
        dir =>
          runAsyncProbe<{ ok: boolean }>(
            dir,
            `import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { acquireLockdirSlot } from ${JSON.stringify(join(ROOT, 'src/core/index.ts'))};
import { createNodeLockdirHost } from ${JSON.stringify(join(ROOT, 'src/cli/lockdir-node.ts'))};
const host = createNodeLockdirHost();
const dir = ${JSON.stringify(dir)};
const l1 = await acquireLockdirSlot(dir, 2, host, { pollIntervalMs: 5, timeoutMs: 500 });
const l2 = await acquireLockdirSlot(dir, 2, host, { pollIntervalMs: 5, timeoutMs: 500 });
let timedOut = false;
try { await acquireLockdirSlot(dir, 2, host, { pollIntervalMs: 5, timeoutMs: 40 }); } catch (e) { timedOut = e instanceof Error && /Timed out/.test(e.message); }
l1.release();
const l3 = await acquireLockdirSlot(dir, 2, host, { pollIntervalMs: 5, timeoutMs: 500 });
l2.release();
l3.release();
const stale = join(dir, 'slot-0.lock');
mkdirSync(stale, { recursive: true });
writeFileSync(join(stale, 'pid'), '99999999\\n', 'utf8');
const reclaimed = await acquireLockdirSlot(dir, 1, host, { pollIntervalMs: 5, timeoutMs: 500 });
const ok = l1.slotIndex !== l2.slotIndex && timedOut && l3.slotIndex === l1.slotIndex && reclaimed.slotIndex === 0;
reclaimed.release();
console.log(JSON.stringify({ ok }));`,
          ).ok,
        true,
      );
    }

    case 'single_file_transitive_area_adapter_and_reads_bind': {
      const okAdTs = `export const liveEgress = {
  name: 'live_egress',
  async init() { return { seq: 0, count: 0, rows: new Map<string, { vault: string; tier: string }>() }; },
  async hydrate(s: any, handles: any) {
    const rows = new Map<string, { vault: string; tier: string }>();
    for (const [h, row] of s.entities.Delivery.entries()) { const rid = 'real-' + h; handles.bind(h, rid); rows.set(rid, { vault: row.vault, tier: row.tier }); }
    return { seq: rows.size, count: s.state.count, rows };
  },
  async step(d: any, c: { action: string; args: { v: string; t: string } }, h: any) {
    const rid = 'del-' + (++d.seq); d.rows.set(rid, { vault: c.args.v, tier: c.args.t }); d.count += 1;
    return { action: 'send_one', result: h.created('Delivery', rid) };
  },
  async project(d: any, h: any) {
    const Delivery = new Map<string, { vault: string; tier: string }>();
    for (const [rid, row] of d.rows.entries()) { const sh = h.toSpec('Delivery', rid); if (sh) Delivery.set(sh, row); }
    return { entities: { Delivery }, state: { count: d.count } };
  },
  async teardown() {},
};`;
      const badLocalTs = okAdTs.replace(
        `async hydrate(s: any, handles: any) {\n    const rows = new Map<string, { vault: string; tier: string }>();\n    for (const [h, row] of s.entities.Delivery.entries()) { const rid = 'real-' + h; handles.bind(h, rid); rows.set(rid, { vault: row.vault, tier: row.tier }); }\n    return { seq: rows.size, count: s.state.count, rows };\n  }`,
        `async hydrate(s: any) { return { seq: 0, count: s.state.count, rows: new Map<string, { vault: string; tier: string }>() }; }`,
      );
      return withTempWorkspace(
        '4bugs-2-4',
        {
          'canon.toml':
            '[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n[verification]\nfc_runs = 8\nfc_max_steps = 4\n',
          'specs/models.canon': 'canon 1.0\narea models\nenum Tier = free | pro\n',
          'specs/tenancy.canon': `canon 1.0\narea tenancy\nuse models::Tier\nentity Account bound 2 { static label: String }\nentity Tenant bound 2 { static account: Account static tier: Tier }\nentity Vault bound 2 { static tenant: Tenant var active: Bool }\naction mk_all(tier: Tier) -> Vault because "Creates." {\n  let a = create Account { label: "acc" }\n  let t = create Tenant { account: a, tier: tier }\n  let v = create Vault { tenant: t, active: true }\n  return v\n}\nexample "seed" because "Seeds." {\n  step ok_v = mk_all(pro)\n  expect ok_v.active\n}\n`,
          'specs/egress.canon': `canon 1.0\narea egress\n  reads tenancy\n  binds adapter live_egress = "../src/egress.ts"::liveEgress\nuse models::Tier\nuse tenancy::{ Account, Tenant, Vault }\nentity Delivery bound 2 { static vault: Vault var tier: Tier }\nstate { count: Int = 0 }\naction send_one(v: Vault, t: Tier) -> Delivery because "Sends." {\n  let d = create Delivery { vault: v, tier: t }\n  state.count := state.count + 1\n  return d\n}\nlaw delivery_count_matches [any] because "Checks." { size(instances(Delivery)) >= 0 }\nexample "send" because "Covers." {\n  given a = create Account { label: "x" }\n  given tn = create Tenant { account: a, tier: pro }\n  given v = create Vault { tenant: tn, active: true }\n  step d = send_one(v, pro)\n  expect d.tier == pro\n}\n`,
          'specs/security_privacy.canon':
            'canon 1.0\narea security_privacy\nstate { ok: Bool = true }\nlaw intentional_fail_to_verify_scope [reachable] because "Scope check." { false }\n',
          'src/egress.ts': okAdTs,
        },
        dir => {
          const singleTest = runCanonCli(['test', 'specs/egress.canon', '--draft', '--adapter', 'live_egress', '--concurrency', '--json'], {
            cwd: dir,
          });
          const singleChk = runCanonCli(['check', 'specs/egress.canon', '--draft', '--json'], { cwd: dir });
          const byArea = runCanonCli(['test', '--area', 'egress', '--draft', '--concurrency', '--json'], { cwd: dir });
          const badArea = runCanonCli(['test', '--area', 'does_not_exist'], { cwd: dir });
          const adOnly = runCanonCli(['test', '--draft', '--adapter', 'live_egress', '--json'], { cwd: dir });
          const adAll = runCanonCli(['test', '--draft', '--adapter', 'live_egress', '--all', '--json'], { cwd: dir });
          writeFileSync(join(dir, 'src/egress.ts'), badLocalTs, 'utf8');
          const localMiss = runCanonCli(
            ['test', 'specs/egress.canon', '--adapter', 'live_egress', '--concurrency', '--runs', '10', '--json'],
            { cwd: dir },
          );
          const parseTestDiags = (stdout: string) =>
            (JSON.parse(stdout) as { diagnostics: { code: string; area?: string }[] }).diagnostics;
          return (
            singleTest.status === 0 &&
            parseTestDiags(singleTest.stdout).length === 0 &&
            singleChk.status === 0 &&
            JSON.parse(singleChk.stdout).length === 0 &&
            byArea.status === 0 &&
            parseTestDiags(byArea.stdout).length === 0 &&
            badArea.status === 2 &&
            adOnly.status === 0 &&
            parseTestDiags(adOnly.stdout).length === 0 &&
            adAll.status === 1 &&
            parseTestDiags(adAll.stdout).some(d => d.code === 'E506' && d.area === 'security_privacy') &&
            localMiss.status === 1 &&
            parseTestDiags(localMiss.stdout).some(d => d.code === 'E509')
          );
        },
        true,
      );
    }

    default:
      throw new Error(`Unknown CliAuditCase "${c}"`);
  }
}

/** Memoized CLI audit/scoping/lockdir probe bound by `canon_cli::live_cli_audit_case`. */
export const liveCliAuditCase = createMemoProbe(evalCliAuditCase);
