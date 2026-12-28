/**
 * TypeScript `canon test` port runner:
 * Emits `<area>.ports.canon.ts` into a temp directory and runs a subprocess verifying
 * guard `E506` checks, all 6 deterministic fake schedules (incl. `IDEM_CONFLICT` and real
 * async reordering), active-tx `E822` trap, and optional live `--port-provider`.
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveAreaAppCodec } from '../../core/app-codec.ts';
import type { CodecOptions } from '../../core/config-codec.ts';
import { makeDiagnostic } from '../../core/diagnostics.ts';
import type { AreaEnv, ProgramEnv } from '../../core/env.ts';
import {
  buildPortOpDescriptor,
  collectPortRunSummary,
  type PortAreaRunSummary,
  type PortEvidenceKind,
  type PortOpRunReport,
  type PortProviderSpec,
  type RawPortOpResult,
} from '../../core/glue/port-test-descriptor.ts';
import { formatPortInterfaceName } from '../../core/glue/port-codegen-plan.ts';
import type { PortPlan } from '../../core/glue/port-plan.ts';
import { emitTsPortsModule } from './codegen/glue-ports.ts';
import { resolveTsScriptRuntime } from './ts-exec.ts';

export type { PortAreaRunSummary, PortEvidenceKind, PortOpRunReport, PortProviderSpec };

const TS_PORT_DRIVER_SOURCE = `
import * as ports from "./ports.canon.ts";

function decodeVal(v) {
  if (Array.isArray(v)) return v.map(decodeVal);
  if (v !== null && typeof v === "object") {
    if (v.__canonTag === "bigint") return BigInt(v.v);
    if (v.__canonTag === "bytes") return new Uint8Array(v.v);
    if (v.__canonTag === "map") return new Map(v.v.map(([k, val]) => [decodeVal(k), decodeVal(val)]));
    if (v.__canonTag === "set") return new Set(v.v.map(decodeVal));
    if (v.__canonTag === "undef") return undefined;
    const out = {};
    for (const [k, val] of Object.entries(v)) out[k] = decodeVal(val);
    return out;
  }
  return v;
}

const _jsonKey = x => JSON.stringify(x, (_, v) => typeof v === "bigint" ? v.toString() : v instanceof Uint8Array ? [...v] : v);
const fail = (code, msg) => ({ code, msg });

function makeStub(portSpec, targetOp, responder) {
  const h = {};
  for (const op of portSpec.ops) h[op.fnName] = async (...args) => op.opName === targetOp.opName ? responder(...args) : undefined;
  return h;
}

async function runOp(portSpec, op) {
  const failures = [], notes = [], schedulesPassed = [];
  const portIface = portSpec.ifaceName;
  const guardFn = ports["guard" + portIface];
  const fakeFn = ports["createFake" + portIface];
  const valids = op.validCandidates.map(decodeVal);
  const invalids = op.invalidCandidates.map(decodeVal);
  const okCands = op.okCandidates.map(decodeVal);
  const errCands = op.errCandidates.map(decodeVal);
  let chosenIdx = 0, altIdx = valids.length > 1 ? 1 : 0, chosenOk = okCands[0], validFound = false;
  for (let i = 0; i < (valids.length || 1); i++) {
    const ca = valids[i] ?? [];
    for (const co of okCands) {
      try { await guardFn(makeStub(portSpec, op, async () => co))[op.fnName](...ca); chosenIdx = i; chosenOk = co; validFound = true; break; } catch {}
    }
    if (validFound) break;
  }
  const chosenArgs = valids[chosenIdx] ?? [];
  for (let i = 0; i < valids.length; i++) if (_jsonKey(valids[i]) !== _jsonKey(chosenArgs)) { altIdx = i; break; }
  const chosenArgs2 = valids[altIdx] ?? chosenArgs;
  let guardChecksPassed = true;
  if (!validFound) {
    guardChecksPassed = false;
    failures.push(fail("E506", \`Incomplete port verification on \${op.portName}.\${op.opName}: could not synthesize a contract-satisfying ok payload without a live handler.\`));
    notes.push("Could not synthesize a contract-satisfying ok payload without a live handler.");
  }
  if (validFound && op.isResult) {
    let badCode = null;
    try { await guardFn(makeStub(portSpec, op, async () => ({ ok: "bad" })))[op.fnName](...chosenArgs); } catch (e) { badCode = e?.code ?? "ERR"; }
    if (badCode !== "E506") { guardChecksPassed = false; failures.push(fail("E506", \`Malformed Result output on \${op.portName}.\${op.opName} expected E506 (got \${badCode}).\`)); }
  }
  if (invalids.length > 0) {
    let calls = 0, invCode = null;
    try { await guardFn(makeStub(portSpec, op, async () => { calls += 1; return chosenOk; }))[op.fnName](...invalids[0]); } catch (e) { invCode = e?.code ?? "ERR"; }
    if (invCode !== "E506" || calls !== 0) { guardChecksPassed = false; failures.push(fail("E506", \`Invalid input on \${op.portName}.\${op.opName} expected E506/0 calls (got \${invCode}/\${calls}).\`)); }
  } else if (op.hasRequires) notes.push("No automatic invalid input sample synthesized for requires clause.");

  let txTrapPassed = true;
  {
    let calls = 0, txCode = null;
    const gTx = guardFn(makeStub(portSpec, op, async () => { calls += 1; return chosenOk; }));
    try { await ports.withActiveTxScope(async () => { await Promise.resolve(); await gTx[op.fnName](...chosenArgs); }); } catch (e) { txCode = e?.code ?? "ERR"; }
    if (txCode !== "E822" || calls !== 0) { txTrapPassed = false; failures.push(fail("E822", \`Active-tx trap on \${op.portName}.\${op.opName} expected E822/0 calls (got \${txCode}/\${calls}).\`)); }
    if (validFound) { try { await gTx[op.fnName](...chosenArgs); } catch (e) { txTrapPassed = false; failures.push(fail("E506", \`Call outside tx failed on \${op.portName}.\${op.opName}: \${e?.message ?? e}\`)); } }
  }

  if (validFound) {
    const f1 = fakeFn({ schedule: ["fake_step_ok"], handler: makeStub(portSpec, op, async () => chosenOk) });
    await f1.port[op.fnName](...chosenArgs);
    if (f1.commits === 1 && f1.deliveries === 1 && f1.providerInvocations === 1) schedulesPassed.push("success");
    else failures.push(fail("E506", \`Fake schedule success failed on \${op.portName}.\${op.opName}.\`));

    if (op.isResult && errCands.length > 0) {
      const f2 = fakeFn({ schedule: ["fake_step_domain_err"], handler: makeStub(portSpec, op, async () => errCands[0]) });
      await f2.port[op.fnName](...chosenArgs);
      if (f2.commits === 0 && f2.finalReceipts === 0) schedulesPassed.push("domain_error");
      else failures.push(fail("E506", \`Fake schedule domain_error committed/cached on \${op.portName}.\${op.opName}.\`));
    } else notes.push("domain_error skipped (non-Result return type).");

    const f3 = fakeFn({ schedule: ["fake_step_transient_transport_err"], handler: makeStub(portSpec, op, async () => chosenOk) });
    let t3 = null; try { await f3.port[op.fnName](...chosenArgs); } catch (e) { t3 = e?.code ?? null; }
    if (t3 === "TRANSPORT" && f3.providerInvocations === 0 && f3.commits === 0) schedulesPassed.push("transient_failure");
    else failures.push(fail("E506", \`Fake schedule transient_failure failed on \${op.portName}.\${op.opName}.\`));

    const f4 = fakeFn({ schedule: ["fake_step_lost_ack_after_commit"], handler: makeStub(portSpec, op, async () => chosenOk) });
    let t4 = null; try { await f4.port[op.fnName](...chosenArgs); } catch (e) { t4 = e?.code ?? null; }
    if (t4 === "TRANSPORT" && f4.commits === 1 && f4.providerInvocations === 1 && (!op.isIdempotent || f4.finalReceipts === 1)) schedulesPassed.push("lost_ack_after_commit");
    else failures.push(fail("E506", \`Fake schedule lost_ack_after_commit failed on \${op.portName}.\${op.opName}.\`));

    const f5 = fakeFn({ schedule: ["fake_step_duplicate_delivery"], handler: makeStub(portSpec, op, async () => chosenOk) });
    await f5.port[op.fnName](...chosenArgs);
    let dupOk = f5.deliveries === 2 && f5.commits === 1 && f5.providerInvocations === 1;
    let dupFailPushed = false;
    if (dupOk && op.isIdempotent && op.idempotencyKeyMode !== "none") {
      const mut = decodeVal(op.validCandidates[chosenIdx] ?? []);
      const baseKey = _jsonKey(mut);
      let didMut = false;
      for (let ci = 0; ci < op.validCandidates.length && !didMut; ci++) {
        if (ci === chosenIdx) continue;
        const alt = decodeVal(op.validCandidates[ci] ?? []);
        if (op.idempotencyKeyMode === "param") {
          const ki = op.paramNames.indexOf(op.idempotencyKeyParam);
          for (let i = 0; i < mut.length; i++) {
            if (i !== ki && alt[i] !== undefined && _jsonKey(alt[i]) !== _jsonKey(mut[i])) {
              mut[i] = alt[i];
              didMut = true;
              break;
            }
          }
        } else if (op.idempotencyKeyMode === "record_field") {
          const pi = op.paramNames.indexOf(op.idempotencyKeyParam);
          if (mut[pi] && typeof mut[pi] === "object" && alt[pi] && typeof alt[pi] === "object") {
            for (const k of Object.keys(mut[pi])) {
              if (k !== op.idempotencyKeyField && alt[pi][k] !== undefined && _jsonKey(alt[pi][k]) !== _jsonKey(mut[pi][k])) {
                mut[pi][k] = alt[pi][k];
                didMut = true;
                break;
              }
            }
          }
        }
      }
      if (didMut && _jsonKey(mut) !== baseKey) {
        let cc = null; try { await f5.port[op.fnName](...mut); } catch (e) { cc = e?.code ?? null; }
        if (cc !== "IDEM_CONFLICT") {
          dupOk = false;
          dupFailPushed = true;
          failures.push(fail("E506", \`Expected IDEM_CONFLICT on \${op.portName}.\${op.opName} (got \${cc}).\`));
        }
      } else {
        notes.push("conflict check untested (no distinct payload sample)");
      }
    }
    if (dupOk) schedulesPassed.push("duplicate_delivery");
    else if (!dupFailPushed) failures.push(fail("E506", \`Fake schedule duplicate_delivery failed on \${op.portName}.\${op.opName}.\`));

    const f6 = fakeFn({ schedule: ["fake_step_reordered_completion", "fake_step_ok"], handler: makeStub(portSpec, op, async () => chosenOk) });
    const order = [];
    await Promise.all([f6.port[op.fnName](...chosenArgs).then(() => order.push("A")), f6.port[op.fnName](...chosenArgs2).then(() => order.push("B"))]);
    if (f6.completions.length === 2 && (f6.commits === 2 || (op.isIdempotent && f6.commits === 1)) && f6.deliveries === 2 && order[0] === "B") schedulesPassed.push("reordered_completion");
    else failures.push(fail("E506", \`Fake schedule reordered_completion failed on \${op.portName}.\${op.opName} (order=\${order.join(",")}).\`));
  }

  let evidence = "port_fake_schedule", simulated = true;
  if (op.provider !== null) {
    evidence = "live_port_provider"; simulated = false;
    let mod;
    try { mod = await import(op.provider.url); } catch (e) {
      failures.push(fail("E506", \`Failed to import --port-provider for \${op.portName}: \${e?.message ?? e}\`));
      return { port: op.portName, op: op.opName, target: "ts", evidence, simulated, ok: false, schedulesPassed, txTrapPassed, guardChecksPassed, notes, failures };
    }
    const rawProv = mod?.[op.provider.exportName];
    if (!rawProv || typeof rawProv[op.fnName] !== "function") {
      failures.push(fail("E506", \`--port-provider export "\${op.provider.exportName}" missing "\${op.fnName}".\`));
      return { port: op.portName, op: op.opName, target: "ts", evidence, simulated, ok: false, schedulesPassed, txTrapPassed, guardChecksPassed, notes, failures };
    }
    let liveCalls = 0;
    const spy = {};
    for (const o2 of portSpec.ops) spy[o2.fnName] = async (...args) => { if (o2.opName === op.opName) liveCalls += 1; return await rawProv[o2.fnName](...args); };
    const gLive = guardFn(spy);
    let ltc = null;
    try { await ports.withActiveTxScope(async () => { await Promise.resolve(); await gLive[op.fnName](...chosenArgs); }); } catch (e) { ltc = e?.code ?? "ERR"; }
    if (ltc !== "E822" || liveCalls !== 0) { txTrapPassed = false; failures.push(fail("E822", \`Live active-tx trap on \${op.portName}.\${op.opName} expected E822/0 calls (got \${ltc}/\${liveCalls}).\`)); }
    if (invalids.length > 0) {
      let lic = null; try { await gLive[op.fnName](...invalids[0]); } catch (e) { lic = e?.code ?? "ERR"; }
      if (lic !== "E506" || liveCalls !== 0) { guardChecksPassed = false; failures.push(fail("E506", \`Live invalid input on \${op.portName}.\${op.opName} expected E506/0 calls (got \${lic}/\${liveCalls}).\`)); }
    }
    try { await gLive[op.fnName](...chosenArgs); } catch (e) { failures.push(fail(e?.code === "E822" ? "E822" : "E506", \`Live provider failed on \${op.portName}.\${op.opName}: \${e?.message ?? e}\`)); }
  }
  return { port: op.portName, op: op.opName, target: "ts", evidence, simulated, ok: failures.length === 0, schedulesPassed, txTrapPassed, guardChecksPassed, notes, failures };
}

const spec = JSON.parse(process.argv[2]);
const results = [];
for (const p of spec.ports) for (const op of p.ops) results.push(await runOp(p, op));
process.stdout.write(JSON.stringify({ results }));
`;

/** Executes TypeScript port guard, 6-schedule fake, active-tx `E822`, and optional live provider tests. */
export function runTsPortScenarios(params: {
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
  readonly plans: readonly PortPlan[];
  readonly providers: ReadonlyMap<string, PortProviderSpec>;
  readonly codec?: CodecOptions;
  readonly enumStripPrefix?: boolean;
  readonly enumPrefixes?: Readonly<Record<string, string>>;
}): PortAreaRunSummary {
  const { area, program, plans, providers, codec, enumStripPrefix, enumPrefixes } = params;
  if (plans.length === 0) return { reports: [], diagnostics: [], testsRun: 0 };
  const tmpDir = mkdtempSync(join(tmpdir(), 'canon-ts-ports-'));
  try {
    const codecMeta = resolveAreaAppCodec(area, codec, 'typescript', program, {
      runtime_roots: [],
      areas: {},
      imports: {},
      ...(enumStripPrefix !== undefined ? { enum_strip_prefix: enumStripPrefix } : {}),
      ...(enumPrefixes !== undefined ? { enum_prefixes: enumPrefixes } : {}),
    });
    const portEmitOpts = {
      area,
      program,
      areaMeta: codecMeta,
      codec: codecMeta.areaCodec,
      ...(enumStripPrefix !== undefined ? { enumStripPrefix } : {}),
      ...(enumPrefixes !== undefined ? { enumPrefixes } : {}),
    };
    writeFileSync(join(tmpDir, 'ports.canon.ts'), emitTsPortsModule(area.areaName, plans, portEmitOpts), 'utf8');
    writeFileSync(join(tmpDir, 'driver.ts'), TS_PORT_DRIVER_SOURCE, 'utf8');
    const rt = resolveTsScriptRuntime();
    if (!rt.ok) {
      return {
        reports: [],
        diagnostics: [
          makeDiagnostic('E506', area.file, plans[0]!.span, `Port runner unavailable for area "${area.areaName}": ${rt.error}`, {
            area: area.areaName,
          }),
        ],
        testsRun: 0,
      };
    }
    const payload = {
      ports: plans.map(plan => {
        const prov = providers.get(plan.name);
        const provInfo = prov ? { url: pathToFileURL(prov.modulePath).href, exportName: prov.exportName } : null;
        return {
          name: plan.name,
          ifaceName: formatPortInterfaceName(plan.name),
          ops: plan.ops.map(op => buildPortOpDescriptor(op, 'ts', provInfo, codecMeta)),
        };
      }),
    };
    const proc = spawnSync(rt.cmd, [join(tmpDir, 'driver.ts'), JSON.stringify(payload)], {
      encoding: 'utf8',
      timeout: 60_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (proc.error || proc.status !== 0) {
      const msg = (proc.stderr || proc.stdout || proc.error?.message || 'Port runner subprocess failed').trim();
      return {
        reports: [],
        diagnostics: [
          makeDiagnostic('E506', area.file, plans[0]!.span, `Port runner crashed for area "${area.areaName}": ${msg}`, {
            area: area.areaName,
          }),
        ],
        testsRun: 0,
      };
    }
    const parsed = JSON.parse(proc.stdout) as { readonly results: readonly RawPortOpResult[] };
    return collectPortRunSummary(area, plans, parsed.results);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      reports: [],
      diagnostics: [
        makeDiagnostic('E506', area.file, plans[0]!.span, `Port runner failed for area "${area.areaName}": ${msg}`, {
          area: area.areaName,
        }),
      ],
      testsRun: 0,
    };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}
