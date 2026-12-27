import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkProgram, parse } from '../../src/core/index.ts';
import { checkView2SafetyPair } from '../../src/core/runtime/view-safety.ts';
import { generateJsonSchemaForArea } from '../../src/targets/json-schema/emitter.ts';
import { generateRustRuntimeFile } from '../../src/targets/rust/codegen/runtime-v09.ts';
import { compileAndRunRustStandalone } from '../../src/targets/rust/rs-exec.ts';

function compileAll(files: Record<string, string>) {
  const inputs = Object.entries(files).map(([file, src]) => {
    const p = parse(src, file, { checkFileName: false });
    if (!p.ast || p.diagnostics.some(d => d.severity === 'error')) {
      throw new Error(`Parse failed for ${file}: ${p.diagnostics.map(d => `${d.code}: ${d.message}`).join('; ')}`);
    }
    return { file, ast: p.ast };
  });
  const c = checkProgram(inputs);
  const errs = c.diagnostics.filter(d => d.severity === 'error');
  if (!c.program || errs.length > 0) {
    throw new Error(`Check failed: ${errs.map(d => `${d.code}: ${d.message}`).join('; ')}`);
  }
  return c.program;
}

const AUTH_SPEC = `canon 0.10

area auth_area

pub enum ViewerRole = guest | staff | admin

pub rule can_read_tier(role: ViewerRole, tier: Int) -> Bool
  because "Staff reads tier <= 1; admin reads all tiers; guests read tier 0 only."
  = match role {
    | admin => true
    | staff => tier <= 1
    | guest => tier == 0
  }
`;

const RECORDS_SPEC = `canon 0.10

area g8_records

use auth_area::ViewerRole
use auth_area::can_read_tier

pub record PureTag {
  label: String
}

mixin TenantAudit {
  ...PureTag
  tenant_id: String
  drop_rank: Int
  ghost rev: Int = 0
}

pub record ChildItem {
  item_id: String
  title: String
  secret_cost: Int
  sort_secret: Int
}

pub entity Document {
  key id: String
  ...TenantAudit
  title: String
  tier: Int
  note: String?
  digest: Bytes(len: 4)
  child: ChildItem
  items: List<ChildItem>
  tags: Set<String>
  item_map: Map<String, ChildItem>
  internal_ssn: String
}

pub view ChildView of ChildItem for (role: ViewerRole) because "Axis 1: nested child projection hiding secret_cost and sort_secret." {
  keep item_id, title
  redact secret_cost when can_read_tier(role, 2)
  drop sort_secret
}

pub view PublicDocument of Document for (role: ViewerRole) because "Release Gate #8: 9-axis information-flow equivalence projection." {
  keep id as doc_id
  keep label, tenant_id, title, tier, tags
  redact note when can_read_tier(role, self.tier)
  keep digest
  drop drop_rank, internal_ssn
  redact child as ChildView? when can_read_tier(role, 0) => some(ChildView(self.child, role)) else none
  redact items when can_read_tier(role, 2)
  drop item_map
  compute item_count: Int because "Discloses only collection length." = declassify(len(self.items))
  compute has_note: Bool because "Discloses only presence bit of optional note." = declassify(self.note != none)
  compute tier_badge: String = if can_read_tier(role, self.tier) then "visible" else "restricted"
}
`;

// Canonical recursive key-sorting JSON normalizer for cross-target wire equivalence
function canonicalizeJson(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonicalizeJson);
  if (v !== null && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as Record<string, unknown>).sort()) {
      out[k] = canonicalizeJson((v as Record<string, unknown>)[k]);
    }
    return out;
  }
  return v;
}

describe('Permanent Differential Release Gate #8: Information-Flow Equivalence (All 9 Axes)', () => {
  test('spec checks cleanly across auth_area + g8_records with mixin, Bytes, optional, collections, nested view, declassify, and cross-area rule', () => {
    const program = compileAll({
      'auth_area.canon': AUTH_SPEC,
      'g8_records.canon': RECORDS_SPEC,
    });
    expect(program.areas.has('g8_records')).toBe(true);
    const view = program.areas.get('g8_records')!.views?.get('PublicDocument');
    expect(view).toBeDefined();
    expect(view!.declassifyExprs?.length).toBe(2);
    expect(view!.declassifyExprs!.map(d => d.because)).toEqual([
      'Discloses only collection length.',
      'Discloses only presence bit of optional note.',
    ]);
  });

  test('2-safety & 4-target wire JSON equivalence across guest/staff/admin and null/omit + base64/base64url/hex', () => {
    const program = compileAll({
      'auth_area.canon': AUTH_SPEC,
      'g8_records.canon': RECORDS_SPEC,
    });

    // Axis 8: Draft 2020-12 JSON Schema omits dropped & ghost fields under all 3 Bytes encodings
    const area = program.areas.get('g8_records')!;
    for (const enc of ['base64', 'base64url', 'hex'] as const) {
      const schema = generateJsonSchemaForArea(area, program, { codec: { bytes_encoding: enc } }) as {
        $defs: Record<string, { properties?: Record<string, unknown> }>;
      };
      const props = schema.$defs.PublicDocument?.properties ?? {};
      expect(props.doc_id).toBeDefined();
      expect(props.digest).toBeDefined();
      expect(props.drop_rank).toBeUndefined();
      expect(props.internal_ssn).toBeUndefined();
      expect(props.rev).toBeUndefined();
      expect(props.items).toBeDefined();
      expect(props.item_map).toBeUndefined();
    }

    // End-to-end 3-target codegen (TS+Zod, Python+Pydantic, Rust+Serde) under option = "null" & bytes_encoding = "hex"
    const dir = mkdtempSync(join(tmpdir(), 'canon-g8-infoflow-'));
    try {
      mkdirSync(join(dir, 'specs'), { recursive: true });
      writeFileSync(join(dir, 'specs/auth_area.canon'), AUTH_SPEC);
      writeFileSync(join(dir, 'specs/g8_records.canon'), RECORDS_SPEC);
      writeFileSync(
        join(dir, 'canon.toml'),
        `[project]\n[codec]\noption = "null"\nbytes_encoding = "hex"\n[codegen.ts]\nout_dir = "gen_ts"\nfeatures = ["app", "zod"]\n[codegen.python]\nout_dir = "gen_py"\nfeatures = ["app", "pydantic"]\n[codegen.rust]\nout_dir = "gen_rs"\nfeatures = ["app", "serde"]\n`,
      );
      for (const t of ['ts', 'python', 'rust']) {
        execFileSync('bun', [join(process.cwd(), 'src/cli/bin.ts'), 'codegen', '--target', t], { cwd: dir, encoding: 'utf8' });
      }

      // Two worlds w1 / w2 agreeing on keep fields, guard outcomes, and declassify(is_some(note)),
      // differing on ALL dropped/ghost/unauthorized secret fields (axes 1, 2, 3, 4, 5, 6, 7, 9)
      const tsDriver = `
import { project_PublicDocument } from './gen_ts/g8_records.types.gen.ts';
const bytes = new Uint8Array([0xDE, 0xAD, 0xBE, 0xEF]);
const w1 = {
  id: 'd1', label: 'pub', tenant_id: 't1', drop_rank: 1n, rev: 10n,
  title: 'Report', tier: 1n, note: 'secret-A', digest: bytes,
  child: { item_id: 'c1', title: 'Item1', secret_cost: 100n, sort_secret: 99n },
  items: [{ item_id: 'c1', title: 'Item1', secret_cost: 100n, sort_secret: 99n }],
  tags: new Set(['alpha', 'beta']),
  item_map: new Map([['k1', { item_id: 'c1', title: 'Item1', secret_cost: 100n, sort_secret: 99n }]]),
  internal_ssn: '111-11-1111',
};
const w2 = {
  ...w1,
  drop_rank: 999n, rev: 20n, note: 'secret-B',
  child: { item_id: 'c1', title: 'Item1', secret_cost: 99999n, sort_secret: 1n },
  items: [{ item_id: 'c1', title: 'Item1', secret_cost: 99999n, sort_secret: 1n }],
  item_map: new Map([['k1', { item_id: 'c1', title: 'Item1', secret_cost: 99999n, sort_secret: 1n }]]),
  internal_ssn: '999-99-9999',
};
const unbox = (v: any): any => (v && typeof v === 'object' && 'tag' in v ? (v.tag === 'none' ? null : unbox(v.value)) : v);
const fmt = (o: any) => ({
  doc_id: o.doc_id ?? o.id,
  label: o.label,
  tenant_id: o.tenant_id,
  title: o.title,
  tier: o.tier,
  tags: [...o.tags].sort(),
  note: unbox(o.note),
  digest: o.digest,
  child: o.child === null ? null : { item_id: o.child.item_id, title: o.child.title, secret_cost: unbox(o.child.secret_cost) },
  item_count: o.item_count,
  has_note: o.has_note,
  tier_badge: o.tier_badge,
});
const out = {
  guest1: fmt(project_PublicDocument(w1, 'guest')),
  guest2: fmt(project_PublicDocument(w2, 'guest')),
  staff1: fmt(project_PublicDocument(w1, 'staff')),
  admin1: fmt(project_PublicDocument(w1, 'admin')),
};
console.log(JSON.stringify(out, (_, v) => (typeof v === 'bigint' ? Number(v) : v)));
`;
      const tsOutRaw = execFileSync('bun', ['-e', tsDriver], { cwd: dir, encoding: 'utf8' });
      const tsOut = JSON.parse(tsOutRaw.trim()) as Record<string, Record<string, unknown>>;

      // Guest views are strictly 2-safe identical (axes 1-7, 9) and declassify bit matches
      expect(
        checkView2SafetyPair('PublicDocument', tsOut.guest1!, tsOut.guest2!, {
          guardedRedactedFields: [],
          leftDeclassify: [true],
          rightDeclassify: [true],
        }),
      ).toBeNull();
      // Guest sees redacted note = null, child.secret_cost = null, has_note = true, tier_badge = "restricted"
      expect(tsOut.guest1!.note).toBeNull();
      expect((tsOut.guest1!.child as Record<string, unknown>).secret_cost).toBeNull();
      expect(tsOut.guest1!.has_note).toBe(true);
      expect(tsOut.guest1!.tier_badge).toBe('restricted');
      expect(tsOut.guest1!.digest).toBe('deadbeef');
      expect(tsOut.guest1!.drop_rank).toBeUndefined();
      expect(tsOut.guest1!.internal_ssn).toBeUndefined();
      expect(tsOut.guest1!.rev).toBeUndefined();

      // Axis 5: Authorization transitions guest -> staff -> admin reveal progressively more data
      expect(tsOut.staff1!.note).toBe('secret-A');
      expect(tsOut.staff1!.tier_badge).toBe('visible');
      expect((tsOut.staff1!.child as Record<string, unknown>).secret_cost).toBeNull();
      expect((tsOut.admin1!.child as Record<string, unknown>).secret_cost).toBe(100);

      // Python 3.12 parity execution
      const pyDriver = `
import json, sys
from types import SimpleNamespace
sys.path.insert(0, "gen_py")
import g8_records_contract as rec
b = bytes.fromhex("deadbeef")
c1 = rec.ChildItem(item_id="c1", title="Item1", secret_cost=100, sort_secret=99)
c2 = rec.ChildItem(item_id="c1", title="Item1", secret_cost=99999, sort_secret=1)
w1 = SimpleNamespace(id="d1", label="pub", tenant_id="t1", drop_rank=1, rev=10, title="Report", tier=1, note="secret-A", digest=b, child=c1, items=[c1], tags=frozenset(["alpha","beta"]), item_map={"k1": c1}, internal_ssn="111-11-1111")
w2 = SimpleNamespace(id="d1", label="pub", tenant_id="t1", drop_rank=999, rev=20, title="Report", tier=1, note="secret-B", digest=b, child=c2, items=[c2], tags=frozenset(["alpha","beta"]), item_map={"k1": c2}, internal_ssn="999-99-9999")
def unbox(v):
    if hasattr(v, "value"): return unbox(v.value)
    if v.__class__.__name__ == "CanonNone": return None
    return v
def fmt(o):
    ch = None if o.child is None else {"item_id": o.child.item_id, "title": o.child.title, "secret_cost": unbox(o.child.secret_cost)}
    return {"doc_id": o.id, "label": o.label, "tenant_id": o.tenant_id, "title": o.title, "tier": o.tier, "tags": sorted(o.tags), "note": unbox(o.note), "digest": o.digest.hex(), "child": ch, "item_count": o.item_count, "has_note": o.has_note, "tier_badge": o.tier_badge}
print(json.dumps({
    "guest1": fmt(rec.project_public_document(w1, "guest")),
    "guest2": fmt(rec.project_public_document(w2, "guest")),
    "staff1": fmt(rec.project_public_document(w1, "staff")),
    "admin1": fmt(rec.project_public_document(w1, "admin")),
}))
`;
      const pyOut = JSON.parse(execFileSync('python3', ['-c', pyDriver], { cwd: dir, encoding: 'utf8' }).trim());
      expect(canonicalizeJson(pyOut)).toEqual(canonicalizeJson(tsOut));

      // Rust Edition 2024 parity execution
      const rsRuntime = generateRustRuntimeFile();
      const rsAuth = readFileSync(join(dir, 'gen_rs/auth_area.canon.rs'), 'utf8');
      const rsRec = readFileSync(join(dir, 'gen_rs/g8_records.canon.rs'), 'utf8');
      const rsDriver = `
#![forbid(unsafe_code)]
#[path = "_runtime.canon.rs"]
#[allow(dead_code, unused_imports)]
pub mod _runtime;
#[path = "auth_area.canon.rs"]
#[allow(dead_code, unused_imports)]
pub mod auth_area;
#[path = "g8_records.canon.rs"]
#[allow(dead_code, unused_imports)]
pub mod g8_records;
use std::collections::{BTreeMap, BTreeSet};
fn main() {
    let b = vec![0xDEu8, 0xAD, 0xBE, 0xEF];
    let c1 = g8_records::ChildItem { item_id: "c1".into(), title: "Item1".into(), secret_cost: 100, sort_secret: 99 };
    let c2 = g8_records::ChildItem { item_id: "c1".into(), title: "Item1".into(), secret_cost: 99999, sort_secret: 1 };
    let mut tags = BTreeSet::new(); tags.insert("alpha".to_string()); tags.insert("beta".to_string());
    let mut m1 = BTreeMap::new(); m1.insert("k1".to_string(), c1.clone());
    let mut m2 = BTreeMap::new(); m2.insert("k1".to_string(), c2.clone());
    let w1 = g8_records::DocumentRow { id: "d1".into(), label: "pub".into(), tenant_id: "t1".into(), drop_rank: 1, title: "Report".into(), tier: 1, note: Some("secret-A".into()), digest: b.clone(), child: c1.clone(), items: vec![c1], tags: tags.clone(), item_map: m1, internal_ssn: "111-11-1111".into() };
    let w2 = g8_records::DocumentRow { id: "d1".into(), label: "pub".into(), tenant_id: "t1".into(), drop_rank: 999, title: "Report".into(), tier: 1, note: Some("secret-B".into()), digest: b, child: c2.clone(), items: vec![c2], tags, item_map: m2, internal_ssn: "999-99-9999".into() };
    let g1 = g8_records::project_public_document(&w1, g8_records::auth_area__ViewerRole::Guest);
    let g2 = g8_records::project_public_document(&w2, g8_records::auth_area__ViewerRole::Guest);
    let s1 = g8_records::project_public_document(&w1, g8_records::auth_area__ViewerRole::Staff);
    let a1 = g8_records::project_public_document(&w1, g8_records::auth_area__ViewerRole::Admin);
    assert_eq!(g1, g2, "Gate #8 Rust 2-safety violation for guest");
    assert!(g1.note.is_none());
    assert!(g1.has_note);
    assert_eq!(g1.tier_badge, "restricted");
    assert_eq!(s1.note.as_ref().and_then(|o| o.as_deref()), Some("secret-A"));
    assert_eq!(s1.tier_badge, "visible");
    assert!(s1.child.as_ref().unwrap().secret_cost.is_none());
    assert_eq!(a1.child.as_ref().unwrap().secret_cost, Some(100));
    println!("{{\\"ok\\":true}}");
}
`;
      const rsRes = compileAndRunRustStandalone({
        entry: 'main.rs',
        files: [
          { path: '_runtime.canon.rs', content: rsRuntime },
          { path: 'auth_area.canon.rs', content: rsAuth },
          { path: 'g8_records.canon.rs', content: rsRec },
          { path: 'main.rs', content: rsDriver },
        ],
      });
      expect(rsRes.exitCode).toBe(0);
      expect(JSON.parse(rsRes.stdout.trim())).toEqual({ ok: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
