#!/usr/bin/env node
/**
 * Plug-and-play `3 × 3` Cross-Language Interop Matrix for Canon 0.10.0 (`examples/polyglot-matrix/`).
 *
 * Adding a future 4th target requires only adding 1 `TargetDriver` entry to `DRIVERS`.
 * ZERO fakes, ZERO hardcoded refusal literals, ZERO manual wire-format re-encoding:
 * - `evalPureVectors` calls generated `vault_policy` functions directly.
 * - `projectViews` calls generated `project_PublicAccount` / `encode_public_account_wire` / `to_json_public_account`.
 * - `executeBackendTrace` runs generated `InMemoryVaultLedgerStorePort` + transactional commands (`TS`, `Python`)
 *   and generated `step_vault_ledger_action` (`Rust`).
 * - `decodeAndVerifyClientView` validates real views AND asserts tampered payloads are rejected across
 *   Zod 4 (`TS`), Pydantic v2 (`Python`), `from_json_public_*` (`Rust`), and Draft 2020-12 JSON Schema.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { canonicalizeJson, validateJsonSchemaSubset } from './matrix-schema.mjs';

export { canonicalizeJson };

const MATRIX_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(MATRIX_DIR, '..', '..');
const CANON_BIN = join(REPO_ROOT, 'src', 'cli', 'bin.ts');
const CONFIG_PATH = join(MATRIX_DIR, 'canon.toml');
const VENV_PYTHON = join(REPO_ROOT, '.venv', 'bin', 'python');
const PYTHON_BIN = existsSync(VENV_PYTHON) ? VENV_PYTHON : 'python3';

export function runCanonCodegen(target, outDir, configPath = CONFIG_PATH) {
  mkdirSync(outDir, { recursive: true });
  execFileSync('bun', [CANON_BIN, 'codegen', '--config', configPath, '--target', target, '--out-dir', outDir], {
    cwd: dirname(configPath),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function createTsDriver() {
  return {
    id: 'ts',
    generate(outDir, configPath = CONFIG_PATH) {
      runCanonCodegen('ts', outDir, configPath);
    },
    compile(outDir) {
      try {
        execFileSync(
          'bunx',
          [
            'tsc', '--noEmit', '--strict', '--skipLibCheck', '--target', 'ES2022',
            '--module', 'ESNext', '--moduleResolution', 'Bundler', '--allowImportingTsExtensions',
            join(outDir, 'vault_policy.rules.gen.ts'),
            join(outDir, 'vault_ledger.commands.canon.ts'),
            join(outDir, 'vault_ledger.inmemory.canon.ts'),
            join(outDir, 'vault_views.types.gen.ts'),
          ],
          { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
        );
        return { ok: true, detail: 'tsc --strict clean' };
      } catch (err) {
        return { ok: false, detail: String(err.stderr || err.stdout || err.message).slice(0, 600) };
      }
    },
    evalPureVectors(outDir) {
      const code = `
import { active_positive_names, audit_actor, authorize_event, b64_blob_echo, b64url_blob_echo, fee_waived, is_digest_after, tag_digest, tagged_note_label, tree_is_leaf, raw_payload_tag, lattice_join_cap, trust_promoted, http_status_code, duration_roundtrip_ms, sort_dedup_scores, group_by_parity, comprehension_squares, comprehension_tags, join_all_caps, raw_blob_echo, effective_fee } from ${JSON.stringify(join(outDir, 'vault_policy.rules.gen.ts'))};
const b64 = (h: string) => Buffer.from(h, 'hex').toString('base64');
const b64u = (h: string) => Buffer.from(h, 'hex').toString('base64url');
const unb64 = (s: string) => Buffer.from(s, 'base64').toString('hex');
const unb64u = (s: string) => Buffer.from(s, 'base64url').toString('hex');
const rawOut = raw_blob_echo(new Uint8Array([0xff, 0xfe]));
console.log(JSON.stringify({
  effective_fee: effective_fee('100.0000'),
  is_digest_after: is_digest_after(b64('80'), b64('7f')),
  tag_digest: unb64(tag_digest(b64('ab'))),
  active_positive_names: active_positive_names([-2, 0, 1, 3]),
  fee_waived_admin: fee_waived('admin', false),
  fee_waived_staff_t: fee_waived('staff', true),
  fee_waived_staff_f: fee_waived('staff', false),
  fee_waived_guest_t: fee_waived('guest', true),
  lattice_join_cap: lattice_join_cap('cap_read', 'cap_write'),
  trust_promoted: trust_promoted('untrusted', 'attested'),
  auth_staff_ok: authorize_event('staff', 'staff', { kind: 'charged', amount: '10.0000', memo: 'ok' }),
  auth_guest_no: authorize_event('guest', 'staff', { kind: 'ping' }),
  http_ok: http_status_code(200),
  duration_ms: duration_roundtrip_ms(1234),
  sorted_desc: sort_dedup_scores([3, 1, 3, 2]),
  squares: comprehension_squares([-1, 0, 2, 3]),
  tags: [...comprehension_tags([-1, 0, 2, 2])],
  join_caps: join_all_caps(['cap_read', 'cap_write']),
  parity_keys: Object.keys(Object.fromEntries(group_by_parity([1, 2, 3, 4]))).sort(),
  raw_roundtrip_hex: [...rawOut].map(x => (typeof x === 'number' ? x : x.charCodeAt(0)).toString(16).padStart(2, '0')).join(''),
  b64_hex: unb64(b64_blob_echo(b64('cafe'))),
  b64url_hex: unb64u(b64url_blob_echo(b64u('fbff'))),
  audit_actor: audit_actor({ actorId: 'u-1', env: 'prod' }),
  tagged_label: tagged_note_label({ tag: 'ops', label: 'note-1' }),
  tree_leaf: tree_is_leaf({ tag: 'leaf', val: 'a' }),
  raw_payload_tag: raw_payload_tag(42),
}));`;
      return JSON.parse(execFileSync('bun', ['-e', code], { encoding: 'utf8' }).trim());
    },
    projectViews(outDir) {
      const code = `
import { project_PublicAccount, project_PublicBundle } from ${JSON.stringify(join(outDir, 'vault_views.types.gen.ts'))};
const fromHex = (h: string) => new Uint8Array(h.match(/../g)!.map(x => parseInt(x, 16)));
const a1 = { id: 'acct-1', tenant_id: 't1', rev: 1n, label: 'Primary', parent: null, tier: 'staff', balance: { mantissa: 900000n, scale: 4 }, secret_note: 'top-secret-A', digest: fromHex('deadbeef') };
const a2 = { ...a1, rev: 99n, secret_note: 'top-secret-B' };
const b1 = { id: 'b-1', internal_note: 'priv-1', child: { id: 'c-1', label: 'Child1', secret: 'child-secret-A', hidden_sort_key: 1n } };
const b2 = { id: 'b-1', internal_note: 'priv-2', child: { id: 'c-1', label: 'Child1', secret: 'child-secret-B', hidden_sort_key: 99n } };
console.log(JSON.stringify({
  account_guest1: project_PublicAccount(a1, 'guest'),
  account_guest2: project_PublicAccount(a2, 'guest'),
  account_admin1: project_PublicAccount(a1, 'admin'),
  bundle_guest1: project_PublicBundle(b1, 'guest'),
  bundle_guest2: project_PublicBundle(b2, 'guest'),
  bundle_admin1: project_PublicBundle(b1, 'admin'),
}));`;
      return JSON.parse(execFileSync('bun', ['-e', code], { encoding: 'utf8' }).trim());
    },
    executeBackendTrace(outDir) {
      const code = `
import { InMemoryVaultLedgerStorePort } from ${JSON.stringify(join(outDir, 'vault_ledger.inmemory.canon.ts'))};
import { openAccount, chargeFee, batchSeed, waiveAnyGuest, closeAccount, bulkBumpRev } from ${JSON.stringify(join(outDir, 'vault_ledger.commands.canon.ts'))};
import { makeCanonDecimal } from ${JSON.stringify(join(outDir, '_runtime.gen.ts'))};
const dec = (s: string) => { const neg = s.startsWith('-'); const raw = neg ? s.slice(1) : s; const m = BigInt(raw.replace('.', '')); return makeCanonDecimal(neg ? -m : m, 4); };
const fmt = (d: any) => { const neg = d.mantissa < 0n ? '-' : ''; const a = (d.mantissa < 0n ? -d.mantissa : d.mantissa).toString().padStart(5, '0'); return neg + a.slice(0, a.length - 4) + '.' + a.slice(a.length - 4); };
const hex = (h: string) => new Uint8Array(h.match(/../g)!.map(x => parseInt(x, 16)));
const port = new InMemoryVaultLedgerStorePort();
const rOpen = await openAccount(port, 't1', 'acct-1', 'staff', dec('100.0000'), 'top-secret-A', hex('deadbeef'));
const rNeg = await openAccount(port, 't1', 'acct-bad', 'guest', dec('-5.0000'), null, hex('00000000'));
const rFee1 = await chargeFee(port, rOpen.ok ? rOpen.value : 'acct-1', dec('400.0000'));
const rFee2 = await chargeFee(port, rOpen.ok ? rOpen.value : 'acct-1', dec('10000.0000'));
const rSeed = await batchSeed(port, 't1', ['g1'], 'guest');
const rWaive = await waiveAnyGuest(port, 't1');
const rCloseOk = await closeAccount(port, 'g1');
const rCloseRef = await closeAccount(port, 'acct-1');
const rBump = await bulkBumpRev(port, 't1');
const snap = port.snapshot();
const acct = snap.Account.find((row: any) => row.id === 'acct-1');
const errOf = (r: any) => (r.ok ? null : r.value ?? r.err ?? r.error ?? null);
console.log(JSON.stringify({
  open_ok: { ok: rOpen.ok, id: rOpen.ok ? rOpen.value : null },
  open_neg_refused: { ok: rNeg.ok, error: errOf(rNeg) },
  charge1_ok: { ok: rFee1.ok, fee: rFee1.ok ? fmt(rFee1.value) : null },
  charge2_refused: { ok: rFee2.ok, error: errOf(rFee2) },
  seed_ok: rSeed.ok,
  waive_picked: rWaive.ok ? rWaive.value : null,
  close_guest_ok: rCloseOk.ok,
  close_acct_refused: { ok: rCloseRef.ok, error: errOf(rCloseRef) },
  bump_ok: rBump.ok,
  final_balance: fmt(acct.balance),
  final_rev: Number(acct.rev),
  live_count: snap.Account.length,
}));`;
      return JSON.parse(execFileSync('bun', ['-e', code], { encoding: 'utf8' }).trim());
    },
    decodeAndVerifyClientView(outDir, wireViews) {
      const zodPath = join(outDir, 'vault_views.zod.canon.ts');
      if (!existsSync(zodPath)) return { ok: false, detail: `missing ${zodPath}` };
      const code = `
import { PublicAccountWireSchema, PublicBundleWireSchema } from ${JSON.stringify(zodPath)};
const v = JSON.parse(${JSON.stringify(JSON.stringify(wireViews))});
PublicAccountWireSchema.parse(v.account_guest1);
PublicAccountWireSchema.parse(v.account_admin1);
PublicBundleWireSchema.parse(v.bundle_guest1);
PublicBundleWireSchema.parse(v.bundle_admin1);
let rejected = false;
try { PublicAccountWireSchema.parse({ ...v.account_guest1, digest: 'zzzz' }); } catch { rejected = true; }
if (!rejected) throw new Error('Zod failed to reject invalid hex digest');
console.log('OK');`;
      try {
        execFileSync('bun', ['-e', code], { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
        return { ok: true, detail: 'zod4 parsed valid + rejected tampered' };
      } catch (err) {
        return { ok: false, detail: String(err.stderr || err.stdout || err.message).slice(0, 400) };
      }
    },
  };
}

function createPythonDriver() {
  return {
    id: 'python',
    generate(outDir, configPath = CONFIG_PATH) {
      runCanonCodegen('python', outDir, configPath);
    },
    compile(outDir) {
      const py = `
import ast, glob
for p in sorted(glob.glob(${JSON.stringify(join(outDir, '*.py'))})):
    with open(p, 'r', encoding='utf-8') as f:
        ast.parse(f.read(), filename=p)
print('OK')`;
      try {
        execFileSync(PYTHON_BIN, ['-c', py], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
        return { ok: true, detail: 'python ast.parse clean' };
      } catch (err) {
        return { ok: false, detail: String(err.stderr || err.stdout || err.message).slice(0, 500) };
      }
    },
    evalPureVectors(outDir) {
      const py = `
import base64, json, sys
sys.path.insert(0, ${JSON.stringify(outDir)})
import vault_policy_contract as vp
def b64(h): return base64.b64encode(bytes.fromhex(h)).decode("ascii")
def b64u(h): return base64.urlsafe_b64encode(bytes.fromhex(h)).decode("ascii").rstrip("=")
def unb64(s): return base64.b64decode(s).hex()
def unb64u(s):
    pad = "=" * ((4 - len(s) % 4) % 4)
    return base64.urlsafe_b64decode(s + pad).hex()
raw_out = vp.raw_blob_echo(bytes([0xff, 0xfe]))
print(json.dumps({
  "effective_fee": vp.effective_fee("100.0000"),
  "is_digest_after": vp.is_digest_after(b64("80"), b64("7f")),
  "tag_digest": unb64(vp.tag_digest(b64("ab"))),
  "active_positive_names": list(vp.active_positive_names([-2, 0, 1, 3])),
  "fee_waived_admin": vp.fee_waived("admin", False),
  "fee_waived_staff_t": vp.fee_waived("staff", True),
  "fee_waived_staff_f": vp.fee_waived("staff", False),
  "fee_waived_guest_t": vp.fee_waived("guest", True),
  "lattice_join_cap": vp.lattice_join_cap("cap_read", "cap_write"),
  "trust_promoted": vp.trust_promoted("untrusted", "attested"),
  "auth_staff_ok": vp.authorize_event("staff", "staff", {"kind": "charged", "amount": "10.0000", "memo": "ok"}),
  "auth_guest_no": vp.authorize_event("guest", "staff", {"kind": "ping"}),
  "http_ok": vp.http_status_code(200),
  "duration_ms": vp.duration_roundtrip_ms(1234),
  "sorted_desc": list(vp.sort_dedup_scores([3, 1, 3, 2])),
  "squares": list(vp.comprehension_squares([-1, 0, 2, 3])),
  "tags": sorted(vp.comprehension_tags([-1, 0, 2, 2])),
  "join_caps": vp.join_all_caps(["cap_read", "cap_write"]),
  "parity_keys": sorted(str(k) for k, _ in vp.group_by_parity([1, 2, 3, 4])),
  "raw_roundtrip_hex": raw_out.encode("latin-1").hex() if isinstance(raw_out, str) else bytes(raw_out).hex(),
  "b64_hex": unb64(vp.b64_blob_echo(b64("cafe"))),
  "b64url_hex": unb64u(vp.b64url_blob_echo(b64u("fbff"))),
  "audit_actor": vp.audit_actor({"actorId": "u-1", "env": "prod"}),
  "tagged_label": vp.tagged_note_label({"tag": "ops", "label": "note-1"}),
  "tree_leaf": vp.tree_is_leaf({"tag": "leaf", "val": "a"}),
  "raw_payload_tag": vp.raw_payload_tag(42),
}))`;
      return JSON.parse(execFileSync(PYTHON_BIN, ['-c', py], { encoding: 'utf8' }).trim());
    },
    projectViews(outDir) {
      const py = `
import json, sys
from decimal import Decimal
from types import SimpleNamespace
sys.path.insert(0, ${JSON.stringify(outDir)})
import vault_views_contract as vv
b = bytes.fromhex("deadbeef")
a1 = SimpleNamespace(id="acct-1", tenant_id="t1", rev=1, label="Primary", parent=None, tier="staff", balance=Decimal("90.0000"), secret_note="top-secret-A", digest=b)
a2 = SimpleNamespace(id="acct-1", tenant_id="t1", rev=99, label="Primary", parent=None, tier="staff", balance=Decimal("90.0000"), secret_note="top-secret-B", digest=b)
c1 = SimpleNamespace(id="c-1", label="Child1", secret="child-secret-A", hidden_sort_key=1)
c2 = SimpleNamespace(id="c-1", label="Child1", secret="child-secret-B", hidden_sort_key=99)
b1 = SimpleNamespace(id="b-1", internal_note="priv-1", child=c1)
b2 = SimpleNamespace(id="b-1", internal_note="priv-2", child=c2)
print(json.dumps({
  "account_guest1": vv.encode_public_account_wire(vv.project_public_account(a1, "guest")),
  "account_guest2": vv.encode_public_account_wire(vv.project_public_account(a2, "guest")),
  "account_admin1": vv.encode_public_account_wire(vv.project_public_account(a1, "admin")),
  "bundle_guest1": vv.encode_public_bundle_wire(vv.project_public_bundle(b1, "guest")),
  "bundle_guest2": vv.encode_public_bundle_wire(vv.project_public_bundle(b2, "guest")),
  "bundle_admin1": vv.encode_public_bundle_wire(vv.project_public_bundle(b1, "admin")),
}))`;
      return JSON.parse(execFileSync(PYTHON_BIN, ['-c', py], { encoding: 'utf8' }).trim());
    },
    executeBackendTrace(outDir) {
      const py = `
import asyncio, json, sys
from decimal import Decimal
sys.path.insert(0, ${JSON.stringify(outDir)})
from vault_ledger_inmemory_canon import InMemoryVaultLedgerStorePort
from vault_ledger_commands_canon import open_account, charge_fee, batch_seed, waive_any_guest, close_account, bulk_bump_rev
async def run():
    port = InMemoryVaultLedgerStorePort()
    r_open = await open_account(port, "t1", "acct-1", "staff", Decimal("100.0000"), "top-secret-A", bytes.fromhex("deadbeef"))
    r_neg = await open_account(port, "t1", "acct-bad", "guest", Decimal("-5.0000"), None, bytes.fromhex("00000000"))
    r_fee1 = await charge_fee(port, r_open["value"], Decimal("400.0000"))
    r_fee2 = await charge_fee(port, r_open["value"], Decimal("10000.0000"))
    r_seed = await batch_seed(port, "t1", ("g1",), "guest")
    r_waive = await waive_any_guest(port, "t1")
    r_close_ok = await close_account(port, "g1")
    r_close_ref = await close_account(port, "acct-1")
    r_bump = await bulk_bump_rev(port, "t1")
    snap = port.snapshot()
    acct_rows = list(snap["tables"]["Account"].values())
    acct = [r for r in acct_rows if r.id == "acct-1"][0]
    print(json.dumps({
      "open_ok": {"ok": r_open["ok"], "id": r_open["value"] if r_open["ok"] else None},
      "open_neg_refused": {"ok": r_neg["ok"], "error": None if r_neg["ok"] else r_neg["value"]},
      "charge1_ok": {"ok": r_fee1["ok"], "fee": f"{r_fee1['value']:.4f}" if r_fee1["ok"] else None},
      "charge2_refused": {"ok": r_fee2["ok"], "error": None if r_fee2["ok"] else r_fee2["value"]},
      "seed_ok": r_seed["ok"],
      "waive_picked": r_waive["value"] if r_waive["ok"] else None,
      "close_guest_ok": r_close_ok["ok"],
      "close_acct_refused": {"ok": r_close_ref["ok"], "error": None if r_close_ref["ok"] else r_close_ref["value"]},
      "bump_ok": r_bump["ok"],
      "final_balance": f"{acct.balance:.4f}",
      "final_rev": int(acct.rev),
      "live_count": len(acct_rows),
    }))
asyncio.run(run())`;
      return JSON.parse(execFileSync(PYTHON_BIN, ['-c', py], { encoding: 'utf8' }).trim());
    },
    decodeAndVerifyClientView(outDir, wireViews) {
      const py = `
import json, sys
sys.path.insert(0, ${JSON.stringify(outDir)})
import vault_views_pydantic_canon as pv
v = json.loads(${JSON.stringify(JSON.stringify(wireViews))})
pv.PublicAccount.model_validate(v["account_guest1"])
pv.PublicAccount.model_validate(v["account_admin1"])
pv.PublicBundle.model_validate(v["bundle_guest1"])
pv.PublicBundle.model_validate(v["bundle_admin1"])
rejected = False
try:
    bad = dict(v["account_guest1"]); bad["digest"] = "zzzz"
    pv.PublicAccount.model_validate(bad)
except Exception:
    rejected = True
assert rejected, "Pydantic failed to reject invalid hex digest"
print("OK")`;
      try {
        execFileSync(PYTHON_BIN, ['-c', py], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
        return { ok: true, detail: 'pydantic v2 validated valid + rejected tampered' };
      } catch (err) {
        return { ok: false, detail: String(err.stderr || err.stdout || err.message).slice(0, 400) };
      }
    },
  };
}

function createRustDriver() {
  const modHeader = [
    '#[path = "_runtime.canon.rs"] #[allow(dead_code, unused_imports)] pub mod _runtime;',
    '#[path = "vault_policy.canon.rs"] #[allow(dead_code, unused_imports)] pub mod vault_policy;',
    '#[path = "vault_policy.store.canon.rs"] #[allow(dead_code, unused_imports)] pub mod vault_policy_store;',
    '#[path = "vault_ledger.canon.rs"] #[allow(dead_code, unused_imports)] pub mod vault_ledger;',
    '#[path = "vault_ledger.store.canon.rs"] #[allow(dead_code, unused_imports)] pub mod vault_ledger_store;',
    '#[path = "vault_views.canon.rs"] #[allow(dead_code, unused_imports)] pub mod vault_views;',
  ].join('\n');

  function runRs(outDir, body) {
    const work = mkdtempSync(join(tmpdir(), 'canon-pg-rs-'));
    try {
      for (const f of ['_runtime.canon.rs', 'vault_policy.canon.rs', 'vault_policy.store.canon.rs', 'vault_ledger.canon.rs', 'vault_ledger.store.canon.rs', 'vault_views.canon.rs']) {
        writeFileSync(join(work, f), readFileSync(join(outDir, f), 'utf8'));
      }
      writeFileSync(join(work, 'main.rs'), `#![forbid(unsafe_code)]\n${modHeader}\n${body}\n`);
      const bin = join(work, 'probe');
      execFileSync('rustc', ['--edition', '2024', '-D', 'warnings', join(work, 'main.rs'), '-o', bin], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return execFileSync(bin, [], { encoding: 'utf8' }).trim();
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }

  return {
    id: 'rust',
    generate(outDir, configPath = CONFIG_PATH) {
      runCanonCodegen('rust', outDir, configPath);
    },
    compile(outDir) {
      try {
        runRs(outDir, 'fn main() { println!("OK"); }');
        const serdeSrc = readFileSync(join(outDir, 'vault_views.serde.canon.rs'), 'utf8');
        for (const sym of ['pub struct SerdePublicAccount', 'pub struct SerdePublicBundle', 'pub fn from_serde_json_public_account', 'pub fn from_serde_json_public_bundle']) {
          if (!serdeSrc.includes(sym)) return { ok: false, detail: `missing ${sym} in vault_views.serde.canon.rs` };
        }
        return { ok: true, detail: 'rustc --edition 2024 -D warnings clean + serde views emitted' };
      } catch (err) {
        return { ok: false, detail: String(err.stderr || err.stdout || err.message).slice(0, 500) };
      }
    },
    evalPureVectors(outDir) {
      const out = runRs(outDir, `
use _runtime::CanonDecimal;
use std::collections::{BTreeMap, BTreeSet};
fn main() {
    let fee = vault_policy::fn_effective_fee(CanonDecimal::parse_fixed("100.0000", 18, 4).unwrap());
    let after = vault_policy::fn_is_digest_after(vec![0x80], vec![0x7f]);
    let tag_hex: String = vault_policy::fn_tag_digest(vec![0xab]).iter().map(|b| format!("{b:02x}")).collect();
    let pos_s = vault_policy::fn_active_positive_names(vec![-2, 0, 1, 3]).iter().map(|n| n.to_string()).collect::<Vec<_>>().join(",");
    let wa = vault_policy::fn_fee_waived(vault_policy::shared_wire__Tier::Admin, false);
    let wst = vault_policy::fn_fee_waived(vault_policy::shared_wire__Tier::Staff, true);
    let wsf = vault_policy::fn_fee_waived(vault_policy::shared_wire__Tier::Staff, false);
    let wgt = vault_policy::fn_fee_waived(vault_policy::shared_wire__Tier::Guest, true);
    let jc = vault_policy::fn_lattice_join_cap(vault_policy::shared_wire__AccessCap::CapRead, vault_policy::shared_wire__AccessCap::CapWrite);
    let tp = vault_policy::fn_trust_promoted(vault_policy::shared_wire__TrustLevel::Untrusted, vault_policy::shared_wire__TrustLevel::Attested);
    let ev1 = vault_policy::shared_wire__WireEvent::Charged { amount: CanonDecimal::parse_fixed("10.0000", 18, 4).unwrap(), memo: "ok".into() };
    let ao = vault_policy::fn_authorize_event(vault_policy::shared_wire__Tier::Staff, vault_policy::shared_wire__Tier::Staff, ev1);
    let an = vault_policy::fn_authorize_event(vault_policy::shared_wire__Tier::Guest, vault_policy::shared_wire__Tier::Staff, vault_policy::shared_wire__WireEvent::Ping);
    let jc_s = match jc { vault_policy::shared_wire__AccessCap::CapFull => "cap_full", _ => "other" };
    let tp_s = match tp { vault_policy::shared_wire__TrustLevel::Attested => "attested", _ => "other" };
    let http_ok = vault_policy::fn_http_status_code(vault_policy::shared_wire__HttpCode::Ok200);
    let dur_ms = vault_policy::fn_duration_roundtrip_ms(1234);
    let sorted_s = vault_policy::fn_sort_dedup_scores(vec![3, 1, 3, 2]).iter().map(|n| n.to_string()).collect::<Vec<_>>().join(",");
    let sq_s = vault_policy::fn_comprehension_squares(vec![-1, 0, 2, 3]).iter().map(|n| n.to_string()).collect::<Vec<_>>().join(",");
    let tg_s = vault_policy::fn_comprehension_tags(vec![-1, 0, 2, 2]).iter().map(|n| n.to_string()).collect::<Vec<_>>().join(",");
    let mut caps = BTreeSet::new(); caps.insert(vault_policy::shared_wire__AccessCap::CapRead); caps.insert(vault_policy::shared_wire__AccessCap::CapWrite);
    let jcaps_s = match vault_policy::fn_join_all_caps(caps) { vault_policy::shared_wire__AccessCap::CapFull => "cap_full", _ => "other" };
    let pkeys: Vec<String> = vault_policy::fn_group_by_parity(vec![1, 2, 3, 4]).keys().map(|k| format!("\\"{k}\\"")).collect();
    let raw_hex: String = vault_policy::fn_raw_blob_echo(vec![0xff, 0xfe]).iter().map(|b| format!("{b:02x}")).collect();
    let b64_hex: String = vault_policy::fn_b64_blob_echo(vec![0xca, 0xfe]).iter().map(|b| format!("{b:02x}")).collect();
    let b64u_hex: String = vault_policy::fn_b64url_blob_echo(vec![0xfb, 0xff]).iter().map(|b| format!("{b:02x}")).collect();
    let actor = vault_policy::fn_audit_actor(vault_policy::shared_wire__AuditBase { actor_id: "u-1".into(), meta: BTreeMap::from([("env".into(), "prod".into())]) });
    let tlabel = vault_policy::fn_tagged_note_label(vault_policy::shared_wire__TaggedNote { tag: "ops".into(), label: "note-1".into() });
    let tleaf = vault_policy::fn_tree_is_leaf(vault_policy::shared_wire__TreeNode::Leaf { val: "a".into() });
    let rptag = vault_policy::fn_raw_payload_tag(vault_policy::shared_wire__RawPayload::RawInt(42));
    println!("{{\\"effective_fee\\":\\"{}\\",\\"is_digest_after\\":{after},\\"tag_digest\\":\\"{tag_hex}\\",\\"active_positive_names\\":[{pos_s}],\\"fee_waived_admin\\":{wa},\\"fee_waived_staff_t\\":{wst},\\"fee_waived_staff_f\\":{wsf},\\"fee_waived_guest_t\\":{wgt},\\"lattice_join_cap\\":\\"{jc_s}\\",\\"trust_promoted\\":\\"{tp_s}\\",\\"auth_staff_ok\\":{ao},\\"auth_guest_no\\":{an},\\"http_ok\\":{http_ok},\\"duration_ms\\":{dur_ms},\\"sorted_desc\\":[{sorted_s}],\\"squares\\":[{sq_s}],\\"tags\\":[{tg_s}],\\"join_caps\\":\\"{jcaps_s}\\",\\"parity_keys\\":[{}],\\"raw_roundtrip_hex\\":\\"{raw_hex}\\",\\"b64_hex\\":\\"{b64_hex}\\",\\"b64url_hex\\":\\"{b64u_hex}\\",\\"audit_actor\\":\\"{actor}\\",\\"tagged_label\\":\\"{tlabel}\\",\\"tree_leaf\\":{tleaf},\\"raw_payload_tag\\":\\"{rptag}\\"}}", fee.to_wire_string(), pkeys.join(","));
}`);
      return JSON.parse(out);
    },
    projectViews(outDir) {
      const out = runRs(outDir, `
use _runtime::CanonDecimal;
use std::collections::BTreeMap;
fn main() {
    let b = vec![0xDEu8, 0xAD, 0xBE, 0xEF];
    let a1 = vault_views::vault_ledger__AccountRow { id: "acct-1".into(), tenant_id: "t1".into(), rev: 1, label: "Primary".into(), parent: None, tier: vault_views::shared_wire__Tier::Staff, balance: CanonDecimal::parse_fixed("90.0000", 18, 4).unwrap(), secret_note: Some("top-secret-A".into()), digest: b.clone() };
    let a2 = vault_views::vault_ledger__AccountRow { rev: 99, secret_note: Some("top-secret-B".into()), ..a1.clone() };
    let ag1 = vault_views::project_public_account(&a1, vault_views::shared_wire__Tier::Guest);
    let ag2 = vault_views::project_public_account(&a2, vault_views::shared_wire__Tier::Guest);
    let aa1 = vault_views::project_public_account(&a1, vault_views::shared_wire__Tier::Admin);
    assert_eq!(ag1, ag2, "Rust 2-safety PublicAccount failed");
    let c1 = vault_views::vault_ledger__ChildEntryRow { id: "c-1".into(), label: "Child1".into(), secret: Some("child-secret-A".into()), hidden_sort_key: 1 };
    let c2 = vault_views::vault_ledger__ChildEntryRow { secret: Some("child-secret-B".into()), hidden_sort_key: 99, ..c1.clone() };
    let mut rows1 = BTreeMap::new(); rows1.insert("c-1".to_string(), c1);
    let mut rows2 = BTreeMap::new(); rows2.insert("c-1".to_string(), c2);
    let b1 = vault_views::BundleRecord { id: "b-1".into(), child: "c-1".into(), internal_note: "priv-1".into() };
    let b2 = vault_views::BundleRecord { id: "b-1".into(), child: "c-1".into(), internal_note: "priv-2".into() };
    let bg1 = vault_views::project_public_bundle(&b1, vault_views::shared_wire__Tier::Guest, &rows1);
    let bg2 = vault_views::project_public_bundle(&b2, vault_views::shared_wire__Tier::Guest, &rows2);
    let ba1 = vault_views::project_public_bundle(&b1, vault_views::shared_wire__Tier::Admin, &rows1);
    assert_eq!(bg1, bg2, "Rust 2-safety PublicBundle failed");
    println!("{{\\"account_guest1\\":{},\\"account_guest2\\":{},\\"account_admin1\\":{},\\"bundle_guest1\\":{},\\"bundle_guest2\\":{},\\"bundle_admin1\\":{}}}",
        vault_views::to_json_public_account(&ag1), vault_views::to_json_public_account(&ag2), vault_views::to_json_public_account(&aa1),
        vault_views::to_json_public_bundle(&bg1), vault_views::to_json_public_bundle(&bg2), vault_views::to_json_public_bundle(&ba1));
}`);
      return JSON.parse(out);
    },
    executeBackendTrace(outDir) {
      const out = runRs(outDir, `
use _runtime::CanonDecimal;
use std::collections::BTreeSet;
use vault_ledger::{create_initial_vault_ledger_state, step_vault_ledger_action, ActionInput, ActionOutcome, StepOutcome, shared_wire__Tier};
fn step_ok(st: &mut vault_ledger::VaultLedgerState, a: ActionInput) -> ActionOutcome {
    match step_vault_ledger_action(st, a) {
        StepOutcome::Ok { state, outcome } => { *st = state; outcome }
        StepOutcome::Disabled => panic!("disabled action"),
    }
}
fn main() {
    let mut st = create_initial_vault_ledger_state();
    let r_open = step_ok(&mut st, ActionInput::OpenAccount { tenant_id: "t1".into(), label: "acct-1".into(), tier: shared_wire__Tier::Staff, initial: CanonDecimal::parse_fixed("100.0000", 18, 4).unwrap(), secret_note: Some("top-secret-A".into()), digest: vec![0xDE, 0xAD, 0xBE, 0xEF] });
    let (open_ok, open_id) = match r_open { ActionOutcome::OpenAccount(Ok(id)) => (true, id), _ => panic!("expected open ok") };
    let r_neg = step_ok(&mut st, ActionInput::OpenAccount { tenant_id: "t1".into(), label: "acct-bad".into(), tier: shared_wire__Tier::Guest, initial: CanonDecimal::parse_fixed("-5.0000", 18, 4).unwrap(), secret_note: None, digest: vec![0, 0, 0, 0] });
    let (neg_ok, neg_err) = match r_neg { ActionOutcome::OpenAccount(Err(e)) => (false, e), _ => panic!("expected neg err") };
    let r_f1 = step_ok(&mut st, ActionInput::ChargeFee { acct: open_id.clone(), gross: CanonDecimal::parse_fixed("400.0000", 18, 4).unwrap() });
    let (f1_ok, f1_fee) = match r_f1 { ActionOutcome::ChargeFee(Ok(f)) => (true, f.to_wire_string()), _ => panic!("expected fee1 ok") };
    let r_f2 = step_ok(&mut st, ActionInput::ChargeFee { acct: open_id.clone(), gross: CanonDecimal::parse_fixed("10000.0000", 18, 4).unwrap() });
    let (f2_ok, f2_err) = match r_f2 { ActionOutcome::ChargeFee(Err(e)) => (false, e), _ => panic!("expected fee2 err") };
    let mut labels = BTreeSet::new(); labels.insert("g1".to_string());
    let seed_ok = matches!(step_ok(&mut st, ActionInput::BatchSeed { tenant_id: "t1".into(), labels, tier: shared_wire__Tier::Guest }), ActionOutcome::BatchSeed(Ok(())));
    let waive_id = match step_ok(&mut st, ActionInput::WaiveAnyGuest { tenant_id: "t1".into() }) { ActionOutcome::WaiveAnyGuest(Ok(id)) => id, _ => panic!("expected waive ok") };
    let close_g_ok = matches!(step_ok(&mut st, ActionInput::CloseAccount { acct: waive_id.clone() }), ActionOutcome::CloseAccount(Ok(())));
    let (close_a_ok, close_a_err) = match step_ok(&mut st, ActionInput::CloseAccount { acct: open_id.clone() }) { ActionOutcome::CloseAccount(Err(e)) => (false, e), _ => panic!("expected close err") };
    let bump_ok = matches!(step_ok(&mut st, ActionInput::BulkBumpRev { tenant_id: "t1".into() }), ActionOutcome::BulkBumpRev(Ok(())));
    let acct = st.account.get(&open_id).expect("acct live");
    // Also exercise generated vault_ledger.store.canon.rs (InMemoryVaultLedgerStore + run_tx + rollback)
    let mut store = vault_ledger_store::InMemoryVaultLedgerStore::new(vault_ledger_store::VaultLedgerState { next_id: 1 });
    let sh = store.run_tx(|tx| {
        tx.create_account(vault_ledger_store::AccountRow {
            handle: "Account#1".into(),
            id: "acct-1".into(), parent: None, tier: "staff".into(),
            balance: CanonDecimal::parse_fixed("100.0000", 18, 4).unwrap(),
            secret_note: Some("top-secret-A".into()),
            digest: _runtime::WireValue::Str("3q2+7w==".into()),
            tenant_id: "t1".into(), rev: 0, label: "acct-1".into(),
        })
    }).expect("store create tx");
    let rolled_back: vault_ledger_store::StoreResult<()> = store.run_tx(|tx| {
        tx.set_account_balance(&sh, CanonDecimal::parse_fixed("0.0000", 18, 4).unwrap())?;
        Err(vault_ledger_store::StoreError::Refused { code: "insufficient_funds".into(), detail: "rollback check".into() })
    });
    assert!(rolled_back.is_err());
    store.run_tx(|tx| {
        tx.set_account_balance(&sh, CanonDecimal::parse_fixed("90.0000", 18, 4).unwrap())?;
        tx.set_account_rev(&sh, 2)
    }).expect("store update tx");
    let srows = store.run_tx(|tx| Ok(tx.list_account_canonical())).expect("store list");
    assert_eq!(srows.len(), 1);
    assert_eq!(srows[0].balance, acct.balance);
    assert_eq!(srows[0].rev, acct.rev);
    println!("{{\\"open_ok\\":{{\\"ok\\":{open_ok},\\"id\\":\\"{open_id}\\"}},\\"open_neg_refused\\":{{\\"ok\\":{neg_ok},\\"error\\":\\"{neg_err}\\"}},\\"charge1_ok\\":{{\\"ok\\":{f1_ok},\\"fee\\":\\"{f1_fee}\\"}},\\"charge2_refused\\":{{\\"ok\\":{f2_ok},\\"error\\":\\"{f2_err}\\"}},\\"seed_ok\\":{seed_ok},\\"waive_picked\\":\\"{waive_id}\\",\\"close_guest_ok\\":{close_g_ok},\\"close_acct_refused\\":{{\\"ok\\":{close_a_ok},\\"error\\":\\"{close_a_err}\\"}},\\"bump_ok\\":{bump_ok},\\"final_balance\\":\\"{}\\",\\"final_rev\\":{},\\"live_count\\":{}}}",
        acct.balance.to_wire_string(), acct.rev, st.account.len());
}`);
      return JSON.parse(out);
    },
    decodeAndVerifyClientView(outDir, wireViews) {
      const ag1 = JSON.stringify(wireViews.account_guest1);
      const aa1 = JSON.stringify(wireViews.account_admin1);
      const bg1 = JSON.stringify(wireViews.bundle_guest1);
      const ba1 = JSON.stringify(wireViews.bundle_admin1);
      const bad = JSON.stringify({ ...wireViews.account_guest1, digest: 'zzzz' });
      try {
        runRs(outDir, `
fn main() {
    let ag = vault_views::from_json_public_account(${JSON.stringify(ag1)}).expect("ag");
    let aa = vault_views::from_json_public_account(${JSON.stringify(aa1)}).expect("aa");
    let bg = vault_views::from_json_public_bundle(${JSON.stringify(bg1)}).expect("bg");
    let ba = vault_views::from_json_public_bundle(${JSON.stringify(ba1)}).expect("ba");
    assert_eq!(ag.id, "acct-1");
    assert_eq!(ag.tenant_id, "t1");
    assert!(ag.secret_note.is_none());
    assert_eq!(aa.secret_note.as_ref().and_then(|o| o.as_deref()), Some("top-secret-A"));
    assert!(bg.child.secret.is_none());
    assert_eq!(ba.child.secret.as_ref().and_then(|o| o.as_deref()), Some("child-secret-A"));
    assert!(vault_views::from_json_public_account(${JSON.stringify(bad)}).is_err(), "Rust decoder must reject invalid hex digest");
    println!("OK");
}`);
        return { ok: true, detail: 'rust from_json_public_* validated valid + rejected tampered' };
      } catch (err) {
        return { ok: false, detail: String(err.stderr || err.stdout || err.message).slice(0, 400) };
      }
    },
  };
}

export const DRIVERS = [createTsDriver(), createPythonDriver(), createRustDriver()];

export function runPolyglotMatrix(drivers = DRIVERS, configPath = CONFIG_PATH) {
  const root = mkdtempSync(join(tmpdir(), 'canon-polyglot-matrix-'));
  try {
    const outDirs = new Map();
    const schemaDir = join(root, 'json-schema');
    runCanonCodegen('json-schema', schemaDir, configPath);
    const viewsSchema = JSON.parse(readFileSync(join(schemaDir, 'vault_views.schema.json'), 'utf8'));

    const compiles = {};
    const pureVectors = {};
    const views = {};
    const traces = {};
    for (const d of drivers) {
      const od = join(root, d.id);
      outDirs.set(d.id, od);
      d.generate(od, configPath);
      compiles[d.id] = d.compile(od);
      if (compiles[d.id].ok) {
        pureVectors[d.id] = d.evalPureVectors(od);
        views[d.id] = d.projectViews(od);
        traces[d.id] = d.executeBackendTrace(od);
      }
    }

    const schemaChecks = {};
    const schemaRejects = {};
    const pairs = [];
    for (const be of drivers) {
      if (!views[be.id]) continue;
      schemaChecks[be.id] = [
        ...validateJsonSchemaSubset(viewsSchema.$defs.PublicAccount, viewsSchema.$defs, views[be.id].account_guest1, `${be.id}.account_guest1`),
        ...validateJsonSchemaSubset(viewsSchema.$defs.PublicAccount, viewsSchema.$defs, views[be.id].account_admin1, `${be.id}.account_admin1`),
        ...validateJsonSchemaSubset(viewsSchema.$defs.PublicBundle, viewsSchema.$defs, views[be.id].bundle_guest1, `${be.id}.bundle_guest1`),
        ...validateJsonSchemaSubset(viewsSchema.$defs.PublicBundle, viewsSchema.$defs, views[be.id].bundle_admin1, `${be.id}.bundle_admin1`),
      ];
      schemaRejects[be.id] =
        validateJsonSchemaSubset(viewsSchema.$defs.PublicAccount, viewsSchema.$defs, { ...views[be.id].account_guest1, digest: 'zzzz' }, 'tampered').length > 0;
      for (const cl of drivers) {
        pairs.push({ backend: be.id, client: cl.id, ...cl.decodeAndVerifyClientView(outDirs.get(cl.id), views[be.id]) });
      }
    }

    return { compiles, pureVectors, views, traces, schemaChecks, schemaRejects, pairs };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const result = runPolyglotMatrix();
  console.log(JSON.stringify(result, null, 2));
  const ok =
    Object.values(result.compiles).every(c => c.ok) &&
    Object.values(result.schemaChecks).every(e => e.length === 0) &&
    Object.values(result.schemaRejects).every(Boolean) &&
    result.pairs.every(p => p.ok);
  process.exit(ok ? 0 : 1);
}
