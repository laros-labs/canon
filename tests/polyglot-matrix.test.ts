import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalizeJson, DRIVERS, runPolyglotMatrix } from '../examples/polyglot-matrix/run-matrix.mjs';

const CANON_BIN = join(process.cwd(), 'src/cli/bin.ts');
const MATRIX_SRC = join(process.cwd(), 'examples/polyglot-matrix');

function withTempMatrix<T>(fn: (dir: string, cfg: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'canon-pg-'));
  try {
    cpSync(MATRIX_SRC, dir, { recursive: true });
    return fn(dir, join(dir, 'canon.toml'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runCanonJson(args: readonly string[], cwd: string): { status: number; stdout: string } {
  try {
    const stdout = execFileSync('bun', [CANON_BIN, ...args], {
      cwd,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout };
  } catch (err) {
    const e = err as { status?: number; stdout?: string };
    return { status: e.status ?? 1, stdout: String(e.stdout ?? '[]') };
  }
}

describe('Wave 5 Stage 2: Exhaustive 3x3 Polyglot Full-Feature & Interop Matrix', () => {
  test('all 3 TargetDrivers compile cleanly, match all pure vectors, real views, StorePort traces (incl. Rust InMemoryVaultLedgerStore), JSON Schema, and 9/9 pairs', () => {
    withTempMatrix((_dir, cfg) => {
      const res = runPolyglotMatrix(DRIVERS, cfg);

      for (const d of DRIVERS) {
        expect(res.compiles[d.id]).toEqual(expect.objectContaining({ ok: true }));
      }

      // 1. All pure vectors match bit-for-bit across TS ≡ Python ≡ Rust (incl. raw [0xFF, 0xFE], B64Blob, B64UrlBlob, AuditBase, TaggedNote, TreeNode, RawPayload)
      const tsPure = canonicalizeJson(res.pureVectors.ts);
      expect(canonicalizeJson(res.pureVectors.python)).toEqual(tsPure);
      expect(canonicalizeJson(res.pureVectors.rust)).toEqual(tsPure);
      expect(res.pureVectors.ts!.raw_roundtrip_hex).toBe('fffe');
      expect(res.pureVectors.ts!.b64_hex).toBe('cafe');
      expect(res.pureVectors.ts!.b64url_hex).toBe('fbff');
      expect(res.pureVectors.ts!.audit_actor).toBe('u-1');
      expect(res.pureVectors.ts!.tagged_label).toBe('note-1');
      expect(res.pureVectors.ts!.tree_leaf).toBe(true);
      expect(res.pureVectors.ts!.raw_payload_tag).toBe('int');
      expect(res.pureVectors.ts!.http_ok).toBe(200);
      expect(res.pureVectors.ts!.duration_ms).toBe(1234);

      // 2. Real generated outbound views & Gate #8 2-safety across TS ≡ Python ≡ Rust (incl. full union secretBadge)
      for (const d of DRIVERS) {
        const v = res.views[d.id]!;
        expect(canonicalizeJson(v.account_guest1)).toEqual(canonicalizeJson(v.account_guest2));
        expect(canonicalizeJson(v.bundle_guest1)).toEqual(canonicalizeJson(v.bundle_guest2));
        expect(v.account_guest1.account_id).toBe('acct-1');
        expect(v.account_guest1.tenantId).toBe('t1');
        expect(v.account_guest1.hasSecret).toBe(true);
        expect(v.account_guest1.secretNote).toEqual({ tag: 'none' });
        expect(v.account_admin1.secretNote).toEqual({ tag: 'some', value: 'top-secret-A' });
        expect(v.account_guest1.secretBadge).toEqual({ kind: 'redacted' });
        expect(v.account_admin1.secretBadge).toEqual({ kind: 'shown', args: ['top-secret-A'] });
        expect(v.bundle_guest1.child.secret).toEqual({ tag: 'none' });
        expect(v.bundle_admin1.child.secret).toEqual({ tag: 'some', value: 'child-secret-A' });
      }
      const tsViews = canonicalizeJson(res.views.ts);
      expect(canonicalizeJson(res.views.python)).toEqual(tsViews);
      expect(canonicalizeJson(res.views.rust)).toEqual(tsViews);

      // 3. Real transactional StorePort / state-machine traces (9 commands incl. refusals, batch_seed, choose, destroy, for each, Rust InMemoryVaultLedgerStore rollback)
      expect(canonicalizeJson(res.traces.python)).toEqual(canonicalizeJson(res.traces.ts));
      const normHandle = (t: Record<string, unknown>) => ({ ...t, open_ok: { ok: (t.open_ok as { ok: boolean }).ok }, waive_picked: Boolean(t.waive_picked) });
      expect(canonicalizeJson(normHandle(res.traces.rust!))).toEqual(canonicalizeJson(normHandle(res.traces.ts!)));
      expect(res.traces.ts!.open_neg_refused).toEqual({ ok: false, error: 'negative_initial' });
      expect(res.traces.ts!.charge2_refused).toEqual({ ok: false, error: 'insufficient_funds' });
      expect(res.traces.ts!.close_acct_refused).toEqual({ ok: false, error: 'non_zero_balance' });
      expect(res.traces.ts!.final_balance).toBe('90.0000');
      expect(res.traces.ts!.final_rev).toBe(2);
      expect(res.traces.ts!.live_count).toBe(1);

      // 4. Draft 2020-12 JSON Schema closure + tampered rejection on every backend
      for (const d of DRIVERS) {
        expect(res.schemaChecks[d.id]).toEqual([]);
        expect(res.schemaRejects[d.id]).toBe(true);
      }

      // 5. All 9 ordered (backend -> client) pairs accept valid views and reject tampered payloads
      expect(res.pairs).toHaveLength(DRIVERS.length * DRIVERS.length);
      for (const p of res.pairs) {
        expect(p).toEqual(expect.objectContaining({ ok: true }));
      }
    });
  }, 120_000);

  test('isolated temp copy passes canon codegen (3 targets), canon check --codegen --no-cache, and canon test (--concurrency, --coverage-report, --replay-witnesses)', () => {
    withTempMatrix((dir, cfg) => {
      for (const target of ['ts', 'python', 'rust'] as const) {
        execFileSync('bun', [CANON_BIN, 'codegen', '--config', cfg, '--target', target], {
          cwd: dir,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      }

      const chk = runCanonJson(['check', '--config', cfg, '--codegen', '--no-cache', '--json'], dir);
      expect({ status: chk.status, diags: JSON.parse(chk.stdout) }).toEqual({ status: 0, diags: [] });

      const witnessDir = join(dir, 'witnesses');
      mkdirSync(witnessDir, { recursive: true });
      writeFileSync(
        join(witnessDir, 'vault_ledger_open.witness.json'),
        JSON.stringify({
          version: 1,
          area: 'vault_ledger',
          steps: [
            {
              action: 'open_account',
              args: {
                tenant_id: 't1',
                label: 'acct-w',
                tier: 'guest',
                initial: { kind: 'decimal', mantissa: { $int: '1000000' }, scale: 4 },
                secret_note: null,
                digest: { '0': 1, '1': 2, '2': 3, '3': 4 },
              },
              expectedOutcome: { action: 'open_account', result: { ok: true, value: 'Account#1' } },
            },
          ],
        }),
      );
      for (const target of ['ts', 'python', 'rust'] as const) {
        const out = execFileSync(
          'bun',
          [CANON_BIN, 'test', '--config', cfg, '--target', target, '--runs', '15', '--concurrency', '--coverage-report'],
          { cwd: dir, encoding: 'utf8' },
        );
        expect(out).toContain('canon test: 3 area(s)');
      }

      const replay = execFileSync(
        'bun',
        [CANON_BIN, 'test', '--config', cfg, '--target', 'ts', '--runs', '5', '--replay-witnesses', witnessDir],
        { cwd: dir, encoding: 'utf8' },
      );
      expect(replay).toContain('canon test: 3 area(s)');
    });
  }, 180_000);

  test('negative hygiene & boundary probes fire E518 (all 3 targets), E513, W528, W525, W534, and E505 on temp copy', () => {
    withTempMatrix((dir, cfg) => {
      // Inject uncalled pub rule (E518 across TS/Py/Rust), W528 tautology law, and E505 foreign enum match
      writeFileSync(
        join(dir, 'specs/vault_policy.canon'),
        readFileSync(join(dir, 'specs/vault_policy.canon'), 'utf8') +
          `\npub rule dead_unused_probe(x: Int) -> Int\n  because "Intentional unused pub probe for E518."\n  = x + 1\n\npub rule fee_gate_probe(active: Bool, total: Int) -> Int\n  because "Intentional W534 policy shadow target."\n  = if active and total > 100 then 5 else 10\n\nlaw tautology_parity [pure]\n  because "Intentional W528 probe."\n{\n  for any x: Int:\n    dead_unused_probe(x) == x + 1\n}\n`,
      );
      writeFileSync(
        join(dir, 'specs/enum_owner.canon'),
        [
          `canon 0.10`,
          `area enum_owner`,
          `  owns code "src/ts/tier_owner.ts"`,
          `  owns enum ProbeKind`,
          `  binds schema ProbeKind = "../src/ts/tier_owner.ts"::ProbeKindSchema`,
          `pub enum ProbeKind = alpha | beta`,
        ].join('\n') + '\n',
      );
      mkdirSync(join(dir, 'src/ts'), { recursive: true });
      writeFileSync(
        join(dir, 'src/ts/tier_owner.ts'),
        `export const ProbeKind = { alpha: 'alpha', beta: 'beta' } as const;\nexport const ProbeKindSchema = ProbeKind;\n`,
      );
      writeFileSync(
        join(dir, 'src/ts/bad_boundary.ts'),
        [
          `import { ProbeKind } from './tier_owner.ts';`,
          `export type LocalTier = 'guest' | 'staff' | 'admin';`,
          `export const boom = () => eval("1+1");`,
          `export function feeGateCopy(active: boolean, total: number): number {`,
          `  if (!active || total <= 100) return 10;`,
          `  return 5;`,
          `}`,
          `export const badEnumRef = ProbeKind.alpha;`,
        ].join('\n') + '\n',
      );

      const res = runCanonJson(['check', '--config', cfg, '--json'], dir);
      const diags = JSON.parse(res.stdout) as { code: string; message: string }[];
      const deadE518 = diags.filter(d => d.code === 'E518' && d.message.includes('dead_unused_probe'));
      expect(deadE518.length).toBeGreaterThanOrEqual(3);
      expect(deadE518.some(d => /typescript|ts/i.test(d.message) || !/python|rust/i.test(d.message))).toBe(true);
      expect(deadE518.some(d => /python/i.test(d.message))).toBe(true);
      expect(deadE518.some(d => /rust/i.test(d.message))).toBe(true);
      expect(diags.some(d => d.code === 'E513')).toBe(true);
      expect(diags.some(d => d.code === 'W528' || d.code === 'E528')).toBe(true);
      expect(diags.some(d => d.code === 'W525')).toBe(true);
      expect(diags.some(d => d.code === 'W534')).toBe(true);
      expect(diags.some(d => d.code === 'E505')).toBe(true);
    });
  }, 120_000);
});
