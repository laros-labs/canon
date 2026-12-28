/**
 * §7 External Package Dependency Pilot & G12 Conformance Test.
 *
 * Exercises a real external dependency package linked via `[dependencies]` in `canon.toml`
 * (zero compiler hardcoding of package names):
 *   1. External package exports a pure contract (`unit_defs`) and a host-backed
 *      `extern fn` + `port` contract (`unit_host`).
 *   2. Consumer imports both via `use`, declares `owns glue` roles (`externs`,
 *      `port(...)`, `store`), runs domain rules with injected TS `externs`, AND
 *      executes a `SqlStoreDriver` action over real `node:sqlite`.
 *   3. Swaps a compatible provider implementation without regenerating or modifying
 *      generated app source.
 *   4. Upgrades dataset revision/digest and verifies `diffPrograms` + `canon diff`
 *      surface changed provider profiles & affected witnesses while `exact_live_replay`
 *      rejects the incompatible dataset (`G12`).
 *   5. Verifies `W831` / `E518` across package boundaries and consumer authority
 *      (external package cannot claim consumer paths or grant package permissions).
 */

import { describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { checkProgram, diffPrograms, parse, type CheckedFileInput } from '../src/core/index.ts';
import { evaluateExternReplay, type ExternProvenance } from '../src/core/glue/extern-plan.ts';
import { buildGlueOwnershipIndex } from '../src/core/glue/ownership-index.ts';
import { evaluatePartialSnapshotTurn } from '../src/core/glue/partial-snapshot-eval.ts';
import { wireKeyId, type WireValue } from '../src/core/glue/snapshot-protocol.ts';
import { createSqlStorePort, executeSqlDecisionTurnLoop } from '../src/targets/ts/sql-store-driver.ts';
import { createSqliteAdapter, sqlStorePlanFromAreaEnv } from '../src/targets/ts/sql-store-schema.ts';
import { parseCanonConfig } from '../src/core/config.ts';

const REPO_ROOT = resolve(import.meta.dir, '..');
const BIN = resolve(REPO_ROOT, 'dist', 'cli', 'bin.js');

function writeFiles(root: string, files: Readonly<Record<string, string>>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function runCli(args: readonly string[], cwd: string) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8' });
}

function checkInMemory(
  specs: readonly { readonly path: string; readonly content: string }[],
  originByFile?: Parameters<typeof checkProgram>[1],
) {
  const checked: CheckedFileInput[] = [];
  for (const s of specs) {
    const p = parse(s.content, s.path);
    expect(p.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    checked.push({ file: s.path, ast: p.ast! });
  }
  return checkProgram(checked, originByFile);
}

const PURE_PKG_SPEC = `canon 1.0
area unit_defs

pub enum UnitKind = mg | g | kg

pub enum UnitError = unknown_unit | incompatible_dimension

pub type PositiveQty = Int(range: 1..1000000)

pub rule is_heavy(qty_mg: Int) -> Bool
  because "Pure classification rule exported by the external standards package."
  = qty_mg >= 1000000

law heavy_monotonic [pure]
  because "Larger quantities remain classified as heavy."
  {
    for any a: Int(range: 0..2000000), b: Int(range: 0..2000000):
      (is_heavy(a) and b >= a) implies is_heavy(b)
  }
`;

const HOST_PKG_SPEC_V1 = `canon 1.0
area unit_host
use unit_defs::{ UnitKind, UnitError }

pub record ArchiveReceipt {
  receipt_id: String(len: 1..64)
  byte_length: Int(range: 0..1048576)
}

pub enum ArchiveError = conflict | unavailable

pub extern fn scale_units(value: Int, from_unit: UnitKind, to_unit: UnitKind) -> Result<Int, UnitError>
  requires value >= 0
  ensures res => is_ok(res) or is_err(res)
  because "External standards package declares conversion contract; consumer supplies dataset." ["G12-01"]

pub extern fn unused_pkg_helper(n: Int) -> Int
  because "Unconsumed public extern used to verify cross-package W831 detection."

pub port ReceiptArchive
  because "External package declares archival capability; consumer owns provider." ["G12-02"]
{
  @idempotent
  op archive_receipt(op_key: String(len: 1..64), payload: Bytes(len: 0..1048576)) -> Result<ArchiveReceipt, ArchiveError>
    ensures res => is_ok(res) or is_err(res)
    because "Idempotent archive write." ["G12-03"]
}
`;

const HOST_PKG_SPEC_V2 = HOST_PKG_SPEC_V1.replace('requires value >= 0', 'requires value >= 0 and value <= 1000000000');

const CONSUMER_SPEC = `canon 1.0
area shipment_app
  owns glue "src/adapters/externs/" implements externs
  owns glue "src/adapters/archive/" implements port(ReceiptArchive)
  owns glue "src/adapters/store/" implements store
use unit_defs::{ UnitKind, UnitError, PositiveQty, is_heavy }
use unit_host::{ scale_units, ArchiveReceipt, ArchiveError }

pub type UnusedConsumerType = Int(range: 1..10)

pub rule convert_shipment(qty: PositiveQty, from_u: UnitKind, to_u: UnitKind) -> Result<Int, UnitError>
  because "Consumer rule delegates unit scaling to injected external package extern."
  = scale_units(qty, from_u, to_u)

pub rule needs_heavy_freight(qty_mg: Int) -> Bool
  because "Consumer rule reuses pure rule from external package."
  = is_heavy(qty_mg)

entity ShipmentRecord bound 32 {
  key id: String
  qty_mg: Int
  var heavy: Bool = false
  var status: String = "pending"
}

pub action record_shipment(id: String, qty_mg: Int) -> Bool ! UnitError
  because "Persists scaled shipment decision through StorePort."
{
  let matched = { s for s in instances(ShipmentRecord) where s.id == id }
  refuse when count(matched) == 0 => unknown_unit
  let s = choose sx in matched
  let heavy = is_heavy(qty_mg)
  s.heavy := heavy
  s.status := "recorded"
  return heavy
}
`;

describe('§7 External Package Dependency Pilot (G12)', () => {
  test('links external pure + host package, swaps providers without regen, runs SqlStoreDriver, checks W831/E518 and consumer authority', () => {
    const root = mkdtempSync(join(tmpdir(), 'canon-g12-pilot-'));
    try {
      const pkgDir = join(root, 'ext_standards');
      const appDir = join(root, 'consumer_app');

      // Adversarial package attempts to declare owns glue pointing into consumer paths & roles.
      const advHostSpec = HOST_PKG_SPEC_V1.replace(
        'use unit_defs::{ UnitKind, UnitError }',
        `owns glue "src/domain/" implements ffi\nuse unit_defs::{ UnitKind, UnitError }`,
      );

      writeFiles(pkgDir, {
        'canon.toml': `[project]\nspec_version = "1.0"\nspecs_dir = "specs"\n`,
        'specs/unit_defs.canon': PURE_PKG_SPEC,
        'specs/unit_host.canon': advHostSpec,
      });

      writeFiles(appDir, {
        'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = "gen"
targets = ["typescript"]

[dependencies]
standards = { path = "../ext_standards" }

[boundaries.glue_roles]
ffi = { allow_packages = ["bun:ffi"] }
store = { allow_packages = ["node:sqlite"] }

[codegen.ts]
out_dir = "src/gen"
features = ["app", "port", "store"]
exports = "pub_only"
unused_pub = "error"
caller_roots = ["src/domain", "src/adapters"]
`,
        'specs/shipment_app.canon': CONSUMER_SPEC,
        'src/domain/use_shipment.ts': `import { convert_shipment, needs_heavy_freight } from '../gen/shipment_app.rules.gen.ts';
import type { UnitKind } from '../gen/shipment_app.types.gen.ts';
export function computeShipment(qty: number, from: UnitKind, to: UnitKind, externs: Parameters<typeof convert_shipment>[3]) {
  const scaled = convert_shipment(qty, from, to, externs);
  return { scaled, heavy: needs_heavy_freight(qty) };
}
`,
        // Consumer's domain file illegally tries to import ffi-restricted package.
        'src/domain/bad_ffi.ts': `import { dlopen } from 'bun:ffi';\nexport const illegal = dlopen;\n`,
        'src/adapters/externs/unit_provider.ts': `export interface ScaleExterns {
  scaleUnits(value: number, fromUnit: 'mg' | 'g' | 'kg', toUnit: 'mg' | 'g' | 'kg'):
    | { readonly ok: true; readonly value: number }
    | { readonly ok: false; readonly value: 'unknown_unit' | 'incompatible_dimension' };
}
export const providerV1: ScaleExterns = {
  scaleUnits(value, fromUnit, toUnit) {
    const factor: Record<string, number> = { mg: 1, g: 1000, kg: 1000000 };
    if (fromUnit === toUnit) return { ok: true, value };
    return { ok: true, value: Math.trunc((value * factor[fromUnit]!) / factor[toUnit]!) };
  },
};
export const providerV2Compat: ScaleExterns = {
  scaleUnits(value, fromUnit, toUnit) {
    if (fromUnit === toUnit) return { ok: true, value };
    if (fromUnit === 'kg' && toUnit === 'mg') return { ok: true, value: value * 1000000 };
    if (fromUnit === 'g' && toUnit === 'mg') return { ok: true, value: value * 1000 };
    if (fromUnit === 'kg' && toUnit === 'g') return { ok: true, value: value * 1000 };
    const factor: Record<string, number> = { mg: 1, g: 1000, kg: 1000000 };
    return { ok: true, value: Math.trunc((value * factor[fromUnit]!) / factor[toUnit]!) };
  },
};
`,
        'src/adapters/archive/receipt_adapter.ts': `export type { ReceiptArchivePort } from '../../gen/unit_host.ports.canon.ts';
export const archiveAdapter = {
  async archiveReceipt(_opKey: string, payload: Uint8Array) {
    return { ok: true as const, value: { receiptId: 'r-1', byteLength: BigInt(payload.byteLength) } };
  },
};
`,
        'src/adapters/store/shipment_store.ts': `import { DatabaseSync } from 'node:sqlite';
export { type ShipmentAppStore } from '../../gen/shipment_app.store.canon.ts';
export function openShipmentDb() {
  return new DatabaseSync(':memory:');
}
`,
      });

      // 1. Codegen from linked external dependency (pure + host + port + store).
      const codegenRes = runCli(['codegen'], appDir);
      expect(codegenRes.stderr).toBe('');
      expect(codegenRes.status).toBe(0);

      const appGenPath = join(appDir, 'src', 'gen', 'shipment_app.rules.gen.ts');
      const externsGenPath = join(appDir, 'src', 'gen', 'unit_host.externs.canon.ts');
      const portsGenPath = join(appDir, 'src', 'gen', 'unit_host.ports.canon.ts');
      if (!existsSync(appGenPath) || !existsSync(externsGenPath) || !existsSync(portsGenPath)) {
        const listed = existsSync(join(appDir, 'src', 'gen')) ? require('node:fs').readdirSync(join(appDir, 'src', 'gen')) : [];
        throw new Error(`Missing expected codegen outputs; found: ${JSON.stringify(listed)} stdout=${codegenRes.stdout}`);
      }
      const appHashBefore = sha256(readFileSync(appGenPath, 'utf8'));
      const externsHashBefore = sha256(readFileSync(externsGenPath, 'utf8'));

      // 2. Run generated domain rules with providerV1, then swap providerV2Compat WITHOUT regenerating.
      const swapScript = `
import { createShipmentAppRules, needs_heavy_freight } from ${JSON.stringify(appGenPath)};
import { providerV1, providerV2Compat } from ${JSON.stringify(join(appDir, 'src/adapters/externs/unit_provider.ts'))};
const rules1 = createShipmentAppRules(providerV1);
const r1 = rules1.convert_shipment(2, 'kg', 'g');
if (!r1.ok || r1.value !== 2000) throw new Error('providerV1 failed: ' + JSON.stringify(r1));
const rules2 = createShipmentAppRules(providerV2Compat);
const r2 = rules2.convert_shipment(2, 'kg', 'g');
if (!r2.ok || r2.value !== 2000) throw new Error('providerV2Compat failed: ' + JSON.stringify(r2));
if (needs_heavy_freight(999999) !== false) throw new Error('expected false');
if (needs_heavy_freight(1000000) !== true) throw new Error('expected true');
`;
      const swapRun = spawnSync(process.execPath, ['-e', swapScript], { encoding: 'utf8' });
      expect(swapRun.stderr).toBe('');
      expect(swapRun.status).toBe(0);
      expect(sha256(readFileSync(appGenPath, 'utf8'))).toBe(appHashBefore);
      expect(sha256(readFileSync(externsGenPath, 'utf8'))).toBe(externsHashBefore);

      // 3. Verify W831, E518, and E827 consumer authority via `canon check --json`.
      const checkRes = runCli(['check', '--json'], appDir);
      const diags = JSON.parse(checkRes.stdout || '[]') as { code: string; message: string; area?: string }[];

      // W831: scale_units & ReceiptArchive consumed across package boundary; unused_pkg_helper still warns.
      expect(diags.some(d => d.code === 'W831' && d.message.includes('scale_units'))).toBe(false);
      expect(diags.some(d => d.code === 'W831' && d.message.includes('ReceiptArchive'))).toBe(false);
      expect(diags.some(d => d.code === 'W831' && d.message.includes('unused_pkg_helper'))).toBe(true);

      // E518: external package pub symbols do NOT trigger consumer E518; UnusedConsumerType DOES.
      expect(diags.some(d => d.code === 'E518' && d.message.includes('UnusedConsumerType'))).toBe(true);
      expect(diags.some(d => d.code === 'E518' && d.message.includes('UnitKind'))).toBe(false);
      expect(diags.some(d => d.code === 'E518' && d.message.includes('is_heavy'))).toBe(false);

      // Consumer authority: external package's `owns glue "src/domain/" implements ffi` MUST NOT grant ffi permission.
      expect(diags.some(d => d.code === 'E827' && d.message.includes('bun:ffi'))).toBe(true);

      // Verify ownership index explicitly excludes non-local dependency areas.
      const cfg = parseCanonConfig(readFileSync(join(appDir, 'canon.toml'), 'utf8'));
      const originByFile = new Map([
        ['ext/unit_defs.canon', { origin: 'area_direct_dep' as const, depKey: 'standards', canonicalPackageId: pkgDir }],
        ['ext/unit_host.canon', { origin: 'area_direct_dep' as const, depKey: 'standards', canonicalPackageId: pkgDir }],
        ['specs/shipment_app.canon', { origin: 'area_local' as const }],
      ]);
      const checked = checkInMemory(
        [
          { path: 'ext/unit_defs.canon', content: PURE_PKG_SPEC },
          { path: 'ext/unit_host.canon', content: advHostSpec },
          { path: 'specs/shipment_app.canon', content: CONSUMER_SPEC },
        ],
        { originByFile },
      );
      const ownership = buildGlueOwnershipIndex(checked.program, cfg);
      expect(ownership.entries.some(e => e.area === 'unit_host')).toBe(false);
      expect(ownership.entries.some(e => e.normalizedPath === 'src/domain/')).toBe(false);
      expect(ownership.glueByArea.get('shipment_app')?.length).toBe(3);

      // 4. Run a SqlStoreDriver action over real node:sqlite using the scaled value from the package extern.
      const consumerArea = checked.program.areas.get('shipment_app')!;
      const plan = sqlStorePlanFromAreaEnv(consumerArea);
      const db = new DatabaseSync(':memory:');
      try {
        const adapter = createSqliteAdapter(db);
        const port = createSqlStorePort(adapter, plan);
        port.initializeSchema();

        const scaledMg: WireValue = { t: 'int', v: '2000000' }; // 2 kg -> 2,000,000 mg from providerV1
        port.upsertRow('ShipmentRecord', 1, { t: 'string', v: 'ship-1' }, [
          ['id', { t: 'string', v: 'ship-1' }],
          ['qty_mg', scaledMg],
          ['heavy', { t: 'bool', v: false }],
          ['status', { t: 'string', v: 'pending' }],
        ]);
        const txRes = executeSqlDecisionTurnLoop(
          adapter,
          plan,
          { operation: 'record_shipment', args: [{ t: 'string', v: 'ship-1' }, scaledMg], operationId: 'op-g12-1', isMutating: true },
          envelope => evaluatePartialSnapshotTurn(checked.program, 'shipment_app', envelope),
        );
        expect(txRes.status).toBe('ok');
        const stored = port.getByKey('ShipmentRecord', { t: 'string', v: 'ship-1' });
        expect(stored).toBeDefined();
        expect(stored?.keyId).toBe(wireKeyId({ t: 'string', v: 'ship-1' }));
        expect(stored?.fields.find(([k]) => k === 'heavy')?.[1]).toEqual({ t: 'bool', v: true });
        expect(stored?.fields.find(([k]) => k === 'status')?.[1]).toEqual({ t: 'string', v: 'recorded' });
      } finally {
        db.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('G12 dataset revision/digest upgrade surfaces provider_profile_changes & affected_witnesses in diff and rejects exact_live_replay', () => {
    const baseProg = checkInMemory([
      { path: 'unit_defs.canon', content: PURE_PKG_SPEC },
      { path: 'unit_host.canon', content: HOST_PKG_SPEC_V1 },
      { path: 'shipment_app.canon', content: CONSUMER_SPEC },
    ]).program;
    const headProg = checkInMemory([
      { path: 'unit_defs.canon', content: PURE_PKG_SPEC },
      { path: 'unit_host.canon', content: HOST_PKG_SPEC_V2 },
      { path: 'shipment_app.canon', content: CONSUMER_SPEC },
    ]).program;

    const provV1: ExternProvenance = {
      contractRevision: '1.0',
      semanticProfile: 'sem-units-v1',
      target: 'typescript',
      providerIdentity: 'standards-units',
      providerVersion: '1.0.0',
      datasetRevision: 'rev-2026-01',
      datasetDigest: 'sha256:1111',
    };
    const provV2: ExternProvenance = { ...provV1, datasetRevision: 'rev-2026-02', datasetDigest: 'sha256:2222' };

    // 1. exact_live_replay rejects BOTH datasetDigest drift and datasetRevision-only drift.
    const digestMismatch = evaluateExternReplay({
      mode: 'replay_exact_live',
      recorded: provV1,
      current: { ...provV1, datasetDigest: 'sha256:2222' },
      hasValidatedFixture: true,
    });
    expect(digestMismatch.verdict).toBe('replay_reject_profile_mismatch');

    const revisionMismatch = evaluateExternReplay({
      mode: 'replay_exact_live',
      recorded: provV1,
      current: { ...provV1, datasetRevision: 'rev-2026-02' },
      hasValidatedFixture: true,
    });
    expect(revisionMismatch.verdict).toBe('replay_reject_profile_mismatch');

    // 2. diffPrograms surfaces changed extern contract, provider profile diff, and affected witnesses (including transitive `use`).
    const report = diffPrograms(baseProg, headProg, 'v1', {
      baseExternProfiles: { unit_host: provV1 },
      headExternProfiles: { unit_host: provV2 },
      witnesses: [
        {
          area: 'shipment_app',
          path: 'gen/witnesses/shipment_app.failure.witness.json',
          law: 'heavy_monotonic',
          obligationId: 'ob-ship-1',
          externProvenance: provV1,
        },
        { area: 'unit_defs', path: 'gen/witnesses/unit_defs.pure.witness.json', law: 'heavy_monotonic', obligationId: 'ob-pure-1' },
      ],
    });
    expect(
      report.changed_symbols.some(
        s => s.area === 'unit_host' && s.kind === 'extern_fn' && s.name === 'scale_units' && s.change === 'modified',
      ),
    ).toBe(true);
    expect(report.provider_profile_changes).toEqual([
      {
        key: 'unit_host',
        change: 'modified',
        changed_fields: ['datasetRevision', 'datasetDigest'],
        base: provV1,
        head: provV2,
        exact_replay_compatible: false,
      },
    ]);
    expect(report.affected_witnesses?.some(w => w.area === 'shipment_app' && w.obligationId === 'ob-ship-1')).toBe(true);
    expect(report.affected_witnesses?.some(w => w.area === 'unit_defs')).toBe(false);

    // 3. Real `canon diff --json` CLI run discovers affected witness files in `<gen_dir>/witnesses/`.
    const repo = mkdtempSync(join(tmpdir(), 'canon-g12-diff-'));
    try {
      writeFiles(repo, {
        'canon.toml': `[project]\nspec_version = "1.0"\nspecs_dir = "specs"\ngen_dir = "gen"\ntargets = ["typescript"]\n`,
        'specs/unit_defs.canon': PURE_PKG_SPEC,
        'specs/unit_host.canon': HOST_PKG_SPEC_V1,
        'specs/shipment_app.canon': CONSUMER_SPEC,
        'gen/extern-profiles.json': JSON.stringify({ unit_host: provV1 }),
      });
      execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });
      execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'base'], { cwd: repo, stdio: 'ignore' });

      // 3a. Dataset-only change with UNCHANGED .canon specs surfaces provider_profile_changes & affected_witnesses!
      writeFiles(repo, {
        'gen/extern-profiles.json': JSON.stringify({ unit_host: provV2 }),
        'gen/witnesses/shipment_app.failure.witness.json': JSON.stringify({
          version: 1,
          kind: 'failure',
          obligationId: 'ob-cli-1',
          area: 'shipment_app',
          law: 'heavy_monotonic',
          mode: 'pure',
          stateOrigin: 'constructed',
          guardFingerprint: 'fp-1',
          seed: 7,
          externProvenance: provV1,
        }),
      });
      const dsDiffRes = runCli(['diff', 'HEAD', '--json'], repo);
      expect(dsDiffRes.stderr).toBe('');
      expect(dsDiffRes.status).toBe(0);
      const dsParsed = JSON.parse(dsDiffRes.stdout) as {
        changed_symbols: { area: string; kind: string; name: string; change: string }[];
        provider_profile_changes?: { key: string; changed_fields: string[]; exact_replay_compatible: boolean }[];
        affected_witnesses?: { area: string; obligationId?: string; reason: string }[];
      };
      expect(dsParsed.changed_symbols).toEqual([]);
      expect(
        dsParsed.provider_profile_changes?.some(
          p =>
            p.key === 'unit_host' &&
            p.changed_fields.includes('datasetDigest') &&
            p.changed_fields.includes('datasetRevision') &&
            p.exact_replay_compatible === false,
        ),
      ).toBe(true);
      expect(dsParsed.affected_witnesses?.some(w => w.area === 'shipment_app' && w.obligationId === 'ob-cli-1')).toBe(true);

      // 3b. Removed/replaced provider profile marks affected witnesses incompatible instead of silently skipping.
      const removedReport = diffPrograms(baseProg, baseProg, 'v1', {
        baseExternProfiles: { unit_host: provV1 },
        headExternProfiles: {},
        witnesses: [
          {
            area: 'shipment_app',
            path: 'gen/witnesses/shipment_app.failure.witness.json',
            obligationId: 'ob-removed-1',
            externProvenance: provV1,
          },
        ],
      });
      expect(
        removedReport.affected_witnesses?.some(w => w.obligationId === 'ob-removed-1' && w.reason.includes('removed or replaced')),
      ).toBe(true);

      // 3b-cli. Deleting gen/extern-profiles.json via CLI also flags affected witnesses incompatible; malformed JSON fails loudly (exit 2).
      rmSync(join(repo, 'gen/extern-profiles.json'));
      const deletedRes = runCli(['diff', 'HEAD', '--json'], repo);
      expect(deletedRes.stderr).toBe('');
      expect(deletedRes.status).toBe(0);
      const deletedParsed = JSON.parse(deletedRes.stdout) as {
        affected_witnesses?: { area: string; obligationId?: string; reason: string }[];
      };
      expect(deletedParsed.affected_witnesses?.some(w => w.obligationId === 'ob-cli-1' && w.reason.includes('removed or replaced'))).toBe(
        true,
      );
      writeFiles(repo, { 'gen/extern-profiles.json': '{not json' });
      const badJsonRes = runCli(['diff', 'HEAD', '--json'], repo);
      expect(badJsonRes.status).toBe(2);
      expect(badJsonRes.stderr).toContain('failed to parse extern profiles');
      writeFiles(repo, { 'gen/extern-profiles.json': JSON.stringify({ unit_host: provV2 }) });

      // 3c. Contract edit also surfaces changed extern_fn + affected witness.
      writeFiles(repo, { 'specs/unit_host.canon': HOST_PKG_SPEC_V2 });
      const diffRes = runCli(['diff', 'HEAD', '--json'], repo);
      expect(diffRes.stderr).toBe('');
      expect(diffRes.status).toBe(0);
      const parsed = JSON.parse(diffRes.stdout) as {
        changed_symbols: { area: string; kind: string; name: string; change: string }[];
        affected_witnesses?: { area: string; obligationId?: string; reason: string }[];
      };
      expect(parsed.changed_symbols.some(s => s.area === 'unit_host' && s.kind === 'extern_fn' && s.name === 'scale_units')).toBe(true);
      expect(parsed.affected_witnesses?.some(w => w.area === 'shipment_app' && w.obligationId === 'ob-cli-1')).toBe(true);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
