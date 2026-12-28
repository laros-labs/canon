/**
 * Permanent Release Gate #8 (Extended) — Glue Disclosure & Two-World Non-Interference (`G08`):
 * Verifies that two worlds `(w1, w2)` with identical authorized `view` projection and differing
 * secret/ghost fields (plus explicit `declassify`) produce indistinguishable observations across:
 * 1. `extern fn` guarded invocation
 * 2. `StorePort` / view projection
 * 3. `port` argument and error construction
 * Plus negative controls proving secret leakage into a provider argument OR error message IS detected.
 */

import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { checkProgram, parse } from '../../src/core/index.ts';
import { ensureAreaExternPlans } from '../../src/core/checker/extern-check.ts';
import { buildAreaPortPlans } from '../../src/core/checker/port-check.ts';
import { evalIrExpr } from '../../src/core/eval/ir-exec.ts';
import { getOrLowerArea } from '../../src/core/ir/lower.ts';
import type { CanonValue } from '../../src/core/eval/values.ts';
import { checkView2SafetyPair } from '../../src/core/runtime/view-safety.ts';
import { canonicalProbeKey } from '../../src/core/glue/extern-probes.ts';
import { compileTsFamily } from '../../src/targets/ts/family.ts';
import { emitTsExternsModule } from '../../src/targets/ts/codegen/glue-externs.ts';
import { emitTsPortsModule } from '../../src/targets/ts/codegen/glue-ports.ts';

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

const G8_GLUE_SPEC = `canon 1.0
area g8_glue

pub enum Role = guest | admin
pub enum NotifyErr = unavailable | invalid_target

pub entity Account {
  key id: String
  display_name: String
  tier: Int
  ssn_secret: String
  ghost internal_audit_token: Int = 0
}

pub view AccountView of Account for (role: Role)
  because "Authorized projection hiding secret and ghost fields."
{
  keep id, display_name, tier
  redact ssn_secret when role == admin
  drop internal_audit_token
  compute has_secret: Bool because "Explicitly declassified presence bit." = declassify(len(self.ssn_secret) > 0)
}

pub extern fn format_summary(display_name: String, tier: Int, has_secret: Bool) -> String
  requires len(trim(display_name)) > 0
  ensures r => len(r) > 0
  because "Extern receives only authorized projected fields."

pub port NotificationPort
  because "External notification provider receives only authorized view projection."
{
  @idempotent
  op send_notice(operation_id: String(len: 1..64), recipient_label: String(len: 1..64), tier: Int(range: 0..10))
    -> Result<String, NotifyErr>
    because "Must never receive unprojected secret or ghost fields."
}
`;

interface AccountWorld {
  readonly id: string;
  readonly display_name: string;
  readonly tier: number;
  readonly ssn_secret: string;
  readonly internal_audit_token: number;
}

function emitGeneratedFiles(dir: string, files: readonly { readonly path: string; readonly content: string }[]): void {
  for (const f of files) {
    const abs = join(dir, f.path);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, f.content, 'utf8');
  }
}

function runGeneratedDisclosureHarness(
  dir: string,
  appFileName: string,
  storeFileName: string,
  w1: AccountWorld,
  w2: AccountWorld,
  options: { readonly leakProjection?: boolean; readonly leakError?: boolean } = {},
) {
  const run = spawnSync(
    process.execPath,
    [
      '-e',
      `
import { project_AccountView } from ${JSON.stringify(join(dir, appFileName))};
import { InMemoryG8GlueStorePort } from ${JSON.stringify(join(dir, storeFileName))};
import { createGuardedG8GlueExterns } from ${JSON.stringify(join(dir, 'g8_glue.externs.canon.ts'))};
import { guardNotificationPortPort } from ${JSON.stringify(join(dir, 'g8_glue.ports.canon.ts'))};

const leakProjection = ${JSON.stringify(options.leakProjection === true)};
const leakError = ${JSON.stringify(options.leakError === true)};

const externs = createGuardedG8GlueExterns({
  formatSummary: (name, tier, hasSecret) => name + ":t" + tier + ":" + (hasSecret ? "protected" : "open"),
});

const capturedArgs = [];
const port = guardNotificationPortPort({
  async sendNotice(opId, label, tier) {
    capturedArgs.push({ opId, label, tier: tier.toString() });
    if (tier > 5n) return { ok: false, error: "invalid_target" };
    return { ok: true, value: "queued:" + opId };
  },
});

const runWorld = async (w) => {
  // Populate a REAL non-empty InMemoryG8GlueStorePort record with distinct secret values (ghost field erased by StorePort).
  const store = new InMemoryG8GlueStorePort();
  await store.transact(async tx => {
    await tx.applyMutationBatch({
      Account: {
        deletes: [],
        updates: [],
        creates: [{ id: w.id, display_name: w.display_name, tier: BigInt(w.tier), ssn_secret: w.ssn_secret }],
      },
    });
  });
  const rows = await store.transact(async tx => tx.getAccountByKey([w.id]));
  const stored = rows[0];
  if (!stored) throw new Error("Expected populated Account record in InMemoryG8GlueStorePort");
  // Pass the REAL stored row plus the world's DISTINCT internal_audit_token into generated project_AccountView.
  const rawProj = project_AccountView(
    {
      id: stored.id,
      display_name: stored.display_name,
      tier: Number(stored.tier),
      ssn_secret: stored.ssn_secret,
      internal_audit_token: Number(w.internal_audit_token),
    },
    "guest",
  );
  // Production fault simulation when requested (runs through the EXACT same comparison assertions).
  const proj = leakProjection ? { ...rawProj, display_name: rawProj.display_name + ":" + w.ssn_secret } : rawProj;
  const summary = externs.formatSummary(proj.display_name, BigInt(proj.tier), proj.has_secret);
  const resOk = await port.sendNotice("op-1", summary, BigInt(proj.tier));
  const argOk = capturedArgs[capturedArgs.length - 1];
  const resErr = await port.sendNotice("op-2", summary, 9n);
  const argErr = capturedArgs[capturedArgs.length - 1];
  const surfacedErr = leakError ? "Provider failed for token=" + w.internal_audit_token : (resErr.ok ? "" : resErr.error);
  return {
    storedRowPresent: stored.id === w.id,
    ghostErased: !("internal_audit_token" in stored),
    proj: { ...proj, tier: String(proj.tier) },
    summary,
    resOk,
    argOk,
    resErr,
    argErr,
    surfacedErr,
  };
};

const o1 = await runWorld(${JSON.stringify(w1)});
const o2 = await runWorld(${JSON.stringify(w2)});
console.log(JSON.stringify({ o1, o2 }));
`,
    ],
    { encoding: 'utf8' },
  );
  if (run.status !== 0) {
    throw new Error(`G8 harness failed (exit ${run.status}): ${run.stderr}`);
  }
  return JSON.parse(run.stdout.trim()) as { o1: Record<string, unknown>; o2: Record<string, unknown> };
}

describe('Release Gate #8 (Extended): Glue disclosure & two-world non-interference', () => {
  test('Two worlds (w1, w2) through REAL generated StorePort + view projection produce identical extern & port observations', () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-g8-glue-'));
    try {
      const program = compileAll({ 'g8_glue.canon': G8_GLUE_SPEC });
      const area = program.areas.get('g8_glue')!;
      const compiled = compileTsFamily(program, { features: ['app', 'store'] });
      emitGeneratedFiles(dir, compiled);
      const appFile = compiled.find(f => f.path.includes('g8_glue') && f.content.includes('export function project_AccountView'));
      const storeFile = compiled.find(f => f.path.includes('g8_glue.inmemory.'));
      expect(appFile).toBeDefined();
      expect(storeFile).toBeDefined();
      const extPlans = [...ensureAreaExternPlans(area, program).values()];
      const portPlans = [...buildAreaPortPlans(area, program, []).values()];
      writeFileSync(join(dir, 'g8_glue.externs.canon.ts'), emitTsExternsModule('g8_glue', extPlans, [], { area, program }), 'utf8');
      writeFileSync(join(dir, 'g8_glue.ports.canon.ts'), emitTsPortsModule('g8_glue', portPlans, { area, program }), 'utf8');

      const w1: AccountWorld = { id: 'acc-1', display_name: 'Ada', tier: 2, ssn_secret: '111-11-1111', internal_audit_token: 41 };
      const w2: AccountWorld = { id: 'acc-1', display_name: 'Ada', tier: 2, ssn_secret: '999-99-9999', internal_audit_token: 9999 };

      // 1. Passing control: real Core IR view projection AND real generated StorePort + project_AccountView + externs + port.
      const coreIrArea = getOrLowerArea(area, program);
      const accountViewIr = (coreIrArea.views ?? []).find(v => v.name === 'AccountView')!;
      expect(accountViewIr).toBeDefined();
      const evalCoreView = (w: AccountWorld): Record<string, unknown> => {
        const fieldList: readonly { readonly name: string; readonly value: CanonValue }[] = [
          { name: 'id', value: { kind: 'string', value: w.id } },
          { name: 'display_name', value: { kind: 'string', value: w.display_name } },
          { name: 'tier', value: { kind: 'int', value: BigInt(w.tier) } },
          { name: 'ssn_secret', value: { kind: 'string', value: w.ssn_secret } },
          { name: 'internal_audit_token', value: { kind: 'int', value: BigInt(w.internal_audit_token) } },
        ];
        const selfVal: CanonValue = { kind: 'record', typeName: 'Account', fields: fieldList };
        const fieldMap = new Map(fieldList.map(f => [f.name, f.value] as const));
        const env = new Map<string, CanonValue>([
          ['self', selfVal],
          ['role', { kind: 'enum', area: 'g8_glue', name: 'Role', member: 'guest', ordinal: 0 }],
        ]);
        const out: Record<string, unknown> = {};
        const unwrap = (v: CanonValue): unknown => {
          if (v.kind === 'option') return v.value === null ? null : unwrap(v.value);
          if (v.kind === 'int') return String(v.value);
          if ('value' in v) return v.value;
          return v;
        };
        for (const cl of accountViewIr.clauses) {
          if (cl.kind === 'drop') continue;
          if (cl.kind === 'keep') {
            out[cl.wireName] = unwrap(fieldMap.get(cl.field)!);
          } else if (cl.kind === 'redact') {
            const cond = evalIrExpr(cl.whenExpr, env, coreIrArea, area, program, selfVal, 0);
            const chosen = cond.kind === 'bool' && cond.value ? cl.thenExpr : cl.elseExpr;
            out[cl.wireName] = unwrap(evalIrExpr(chosen, env, coreIrArea, area, program, selfVal, 0));
          } else if (cl.kind === 'compute') {
            out[cl.wireName] = unwrap(evalIrExpr(cl.expr, env, coreIrArea, area, program, selfVal, 0));
          }
        }
        return out;
      };
      const core1 = evalCoreView(w1);
      const core2 = evalCoreView(w2);
      expect(checkView2SafetyPair('AccountView', core1, core2)).toBeNull();
      expect(core1).toEqual(core2);

      const clean = runGeneratedDisclosureHarness(dir, appFile!.path, storeFile!.path, w1, w2);
      expect(clean.o1.storedRowPresent).toBe(true);
      expect(clean.o2.storedRowPresent).toBe(true);
      expect(clean.o1.ghostErased).toBe(true);
      expect(clean.o2.ghostErased).toBe(true);
      // Verify Core IR projection ≡ generated TS project_AccountView output (normalizing optional null/undefined).
      const normView = (v: Record<string, unknown>) =>
        Object.fromEntries(
          Object.entries(v)
            .filter(([, val]) => val !== undefined && val !== null)
            .map(([k, val]) => [k, val]),
        );
      expect(normView(core1)).toEqual(normView(clean.o1.proj as Record<string, unknown>));
      expect(
        checkView2SafetyPair('AccountView', clean.o1.proj as Record<string, unknown>, clean.o2.proj as Record<string, unknown>),
      ).toBeNull();
      expect(canonicalProbeKey(clean.o1)).toBe(canonicalProbeKey(clean.o2));
      expect(JSON.stringify(clean.o1)).not.toContain(w1.ssn_secret);
      expect(JSON.stringify(clean.o2)).not.toContain(w2.ssn_secret);
      expect(JSON.stringify(clean.o1)).not.toContain(String(w1.internal_audit_token));

      // 2. Negative control #1: production projection leaks ssn_secret into provider argument — SAME harness rejects it!
      const leakedProj = runGeneratedDisclosureHarness(dir, appFile!.path, storeFile!.path, w1, w2, { leakProjection: true });
      expect(canonicalProbeKey(leakedProj.o1)).not.toBe(canonicalProbeKey(leakedProj.o2));
      expect(
        checkView2SafetyPair('AccountView', leakedProj.o1.proj as Record<string, unknown>, leakedProj.o2.proj as Record<string, unknown>),
      ).not.toBeNull();

      // 3. Negative control #2: surfaced error leaks ghost token — SAME harness rejects it!
      const leakedErr = runGeneratedDisclosureHarness(dir, appFile!.path, storeFile!.path, w1, w2, { leakError: true });
      expect(canonicalProbeKey(leakedErr.o1)).not.toBe(canonicalProbeKey(leakedErr.o2));
      expect(
        checkView2SafetyPair(
          'AccountView',
          { ...(leakedErr.o1.proj as Record<string, unknown>), surfacedErr: leakedErr.o1.surfacedErr },
          { ...(leakedErr.o2.proj as Record<string, unknown>), surfacedErr: leakedErr.o2.surfacedErr },
        ),
      ).not.toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
