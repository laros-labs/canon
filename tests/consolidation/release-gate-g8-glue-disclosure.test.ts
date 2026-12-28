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
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkProgram, parse } from '../../src/core/index.ts';
import { ensureAreaExternPlans } from '../../src/core/checker/extern-check.ts';
import { buildAreaPortPlans } from '../../src/core/checker/port-check.ts';
import { checkView2SafetyPair } from '../../src/core/runtime/view-safety.ts';
import { canonicalProbeKey } from '../../src/core/glue/extern-probes.ts';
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

function projectAccountView(w: AccountWorld, role: 'guest' | 'admin') {
  return {
    id: w.id,
    display_name: w.display_name,
    tier: w.tier,
    ...(role === 'admin' ? { ssn_secret: w.ssn_secret } : {}),
    has_secret: w.ssn_secret.length > 0,
  };
}

describe('Release Gate #8 (Extended): Glue disclosure & two-world non-interference', () => {
  test('Two worlds (w1, w2) with identical authorized view produce identical extern, StorePort projection, and port arg/error observations', () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-g8-glue-'));
    try {
      const program = compileAll({ 'g8_glue.canon': G8_GLUE_SPEC });
      const area = program.areas.get('g8_glue')!;

      // Core 2-safety view check for guest role
      const w1: AccountWorld = { id: 'acc-1', display_name: 'Ada', tier: 2, ssn_secret: '111-11-1111', internal_audit_token: 41 };
      const w2: AccountWorld = { id: 'acc-1', display_name: 'Ada', tier: 2, ssn_secret: '999-99-9999', internal_audit_token: 9999 };
      const v1 = projectAccountView(w1, 'guest');
      const v2 = projectAccountView(w2, 'guest');
      const pair = checkView2SafetyPair('AccountView', v1, v2, {
        leftDeclassify: [w1.ssn_secret.length > 0],
        rightDeclassify: [w2.ssn_secret.length > 0],
      });
      expect(pair).toBeNull();

      // Emit real TS externs and ports modules
      const extPlans = [...ensureAreaExternPlans(area, program).values()];
      const portPlans = [...buildAreaPortPlans(area, program, []).values()];
      writeFileSync(join(dir, 'g8_glue.externs.canon.ts'), emitTsExternsModule('g8_glue', extPlans, [], { area, program }), 'utf8');
      writeFileSync(join(dir, 'g8_glue.ports.canon.ts'), emitTsPortsModule('g8_glue', portPlans, { area, program }), 'utf8');

      // Execute extern fn, StorePort-style projection, and port arg/error construction on both worlds
      const run = spawnSync(
        process.execPath,
        [
          '-e',
          `
import { createGuardedG8GlueExterns } from ${JSON.stringify(join(dir, 'g8_glue.externs.canon.ts'))};
import { guardNotificationPortPort } from ${JSON.stringify(join(dir, 'g8_glue.ports.canon.ts'))};

const externs = createGuardedG8GlueExterns({
  formatSummary: (name, tier, hasSecret) => name + ":t" + tier + ":" + (hasSecret ? "protected" : "open"),
});

const capturedArgs = [];
const port = guardNotificationPortPort({
  async sendNotice(opId, label, tier) {
    capturedArgs.push({ opId, label, tier });
    if (tier > 5n) return { ok: false, error: "invalid_target" };
    return { ok: true, value: "queued:" + opId };
  },
});

const runWorld = async (w) => {
  // StorePort projection returning ONLY authorized view fields
  const proj = { id: w.id, display_name: w.display_name, tier: w.tier, has_secret: w.ssn_secret.length > 0 };
  const summary = externs.formatSummary(proj.display_name, BigInt(proj.tier), proj.has_secret);
  const resOk = await port.sendNotice("op-1", summary, BigInt(proj.tier));
  const argOk = capturedArgs[capturedArgs.length - 1];
  const resErr = await port.sendNotice("op-2", summary, 9n);
  const argErr = capturedArgs[capturedArgs.length - 1];
  return { proj, summary, resOk, argOk: { opId: argOk.opId, label: argOk.label, tier: argOk.tier.toString() }, resErr, argErr: { opId: argErr.opId, label: argErr.label, tier: argErr.tier.toString() } };
};

const o1 = await runWorld(${JSON.stringify(w1)});
const o2 = await runWorld(${JSON.stringify(w2)});
console.log(JSON.stringify({ o1, o2 }));
`,
        ],
        { encoding: 'utf8' },
      );
      expect(run.stderr).toBe('');
      expect(run.status).toBe(0);
      const { o1, o2 } = JSON.parse(run.stdout.trim());
      expect(canonicalProbeKey(o1)).toBe(canonicalProbeKey(o2));
      expect(JSON.stringify(o1)).not.toContain(w1.ssn_secret);
      expect(JSON.stringify(o2)).not.toContain(w2.ssn_secret);
      expect(JSON.stringify(o1)).not.toContain(String(w1.internal_audit_token));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Negative control (G08): secret leakage into provider argument OR surfaced error message is detected', () => {
    const w1: AccountWorld = { id: 'acc-1', display_name: 'Ada', tier: 2, ssn_secret: '111-11-1111', internal_audit_token: 41 };
    const w2: AccountWorld = { id: 'acc-1', display_name: 'Ada', tier: 2, ssn_secret: '999-99-9999', internal_audit_token: 9999 };

    // Leak #1: secret leaked into provider argument
    const leakedArgCall = (w: AccountWorld) => ({ opId: 'op-1', recipientLabel: `${w.display_name}:${w.ssn_secret}`, tier: w.tier });
    const arg1 = leakedArgCall(w1);
    const arg2 = leakedArgCall(w2);
    expect(canonicalProbeKey(arg1)).not.toBe(canonicalProbeKey(arg2));
    const argLeakCheck = checkView2SafetyPair(
      'AccountView',
      { ...projectAccountView(w1, 'guest'), recipientLabel: arg1.recipientLabel },
      { ...projectAccountView(w2, 'guest'), recipientLabel: arg2.recipientLabel },
    );
    expect(argLeakCheck).not.toBeNull();
    expect(argLeakCheck!.field).toBe('recipientLabel');

    // Leak #2: secret/ghost field leaked into surfaced error message
    const leakedErr = (w: AccountWorld) => `Provider failed for secret=${w.internal_audit_token}`;
    const err1 = leakedErr(w1);
    const err2 = leakedErr(w2);
    expect(err1).not.toBe(err2);
    const errLeakCheck = checkView2SafetyPair(
      'AccountView',
      { ...projectAccountView(w1, 'guest'), errorMessage: err1 },
      { ...projectAccountView(w2, 'guest'), errorMessage: err2 },
    );
    expect(errLeakCheck).not.toBeNull();
    expect(errLeakCheck!.field).toBe('errorMessage');
  });
});
