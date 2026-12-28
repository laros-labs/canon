/**
 * Python 3.12+ `canon test` port runner:
 * Mirrors TS port runner using `emitPythonPortsModule` and `runPythonJson` (`CANON_PYTHON` / `python3`):
 * guard `E506` checks, all 6 deterministic fake schedules, `ContextVar` `E822` trap, and optional live `--port-provider`.
 */

import { makeDiagnostic } from '../../core/diagnostics.ts';
import type { AreaEnv, ProgramEnv } from '../../core/env.ts';
import { toSnakePortName } from '../../core/glue/port-codegen-plan.ts';
import {
  buildPortOpDescriptor,
  collectPortRunSummary,
  type PortAreaRunSummary,
  type PortProviderSpec,
  type RawPortOpResult,
} from '../../core/glue/port-test-descriptor.ts';
import type { PortPlan } from '../../core/glue/port-plan.ts';
import { emitPythonPortsModule } from './codegen/glue-ports.ts';
import { runPythonJson } from './py-exec.ts';

const PY_PORT_DRIVER_SCRIPT = String.raw`
import asyncio, copy, importlib.util, json, sys, tempfile, pathlib

def _dec(v):
    if isinstance(v, list): return [_dec(x) for x in v]
    if isinstance(v, dict):
        tag = v.get("__canonTag")
        if tag == "bytes": return bytes(v["v"])
        if tag == "map": return {_dec(k): _dec(val) for k, val in v["v"]}
        if tag == "set": return frozenset(_dec(x) for x in v["v"])
        return {k: _dec(val) for k, val in v.items()}
    return v

def _key(v):
    return json.dumps(v, sort_keys=True, default=lambda x: list(x) if isinstance(x, (bytes, frozenset)) else str(x))

def _make_stub(port_spec, target_op_name, responder):
    class _Stub: pass
    s = _Stub()
    for o in port_spec["ops"]:
        name = o["opName"]
        if name == target_op_name: setattr(s, name, responder)
        else:
            async def _noop(*_a, **_kw): return None
            setattr(s, name, _noop)
    return s

async def _run_op(mod, port_spec, op):
    failures, notes, schedules_passed = [], [], []
    guard_fn = getattr(mod, f"guard_{port_spec['snake']}_port")
    fake_cls = getattr(mod, f"Fake{port_spec['name']}Port")
    op_name = op["opName"]
    valids = [_dec(x) for x in op["validCandidates"]]
    invalids = [_dec(x) for x in op["invalidCandidates"]]
    ok_cands = [_dec(x) for x in op["okCandidates"]]
    err_cands = [_dec(x) for x in op["errCandidates"]]
    chosen_idx, alt_idx = 0, (1 if len(valids) > 1 else 0)
    chosen_ok = ok_cands[0] if ok_cands else None
    valid_found = False
    for i, ca in enumerate(valids or [[]]):
        for co in ok_cands:
            async def _ret(*_a, _co=co): return copy.deepcopy(_co)
            try:
                await getattr(guard_fn(_make_stub(port_spec, op_name, _ret)), op_name)(*ca)
                chosen_idx, chosen_ok, valid_found = i, co, True
                break
            except Exception:
                pass
        if valid_found: break
    chosen_args = valids[chosen_idx] if valids else []
    for i, ca in enumerate(valids):
        if _key(ca) != _key(chosen_args): alt_idx = i; break
    chosen_args2 = valids[alt_idx] if valids else chosen_args
    guard_ok, tx_ok = True, True
    if not valid_found:
        guard_ok = False
        failures.append({"code": "E506", "msg": f"Incomplete port verification on {op['portName']}.{op_name}: could not synthesize a contract-satisfying ok payload without a live handler."})
        notes.append("Could not synthesize a contract-satisfying ok payload without a live handler.")
    if valid_found and op["isResult"]:
        async def _bad(*_a): return {"ok": "bad"}
        bad_code = None
        try: await getattr(guard_fn(_make_stub(port_spec, op_name, _bad)), op_name)(*chosen_args)
        except Exception as e: bad_code = getattr(e, "code", "ERR")
        if bad_code != "E506": guard_ok = False; failures.append({"code": "E506", "msg": f"Malformed Result output on {op['portName']}.{op_name} expected E506 (got {bad_code})."})

    if invalids:
        calls = [0]
        async def _inv(*_a): calls[0] += 1; return copy.deepcopy(chosen_ok)
        inv_code = None
        try: await getattr(guard_fn(_make_stub(port_spec, op_name, _inv)), op_name)(*invalids[0])
        except Exception as e: inv_code = getattr(e, "code", "ERR")
        if inv_code != "E506" or calls[0] != 0: guard_ok = False; failures.append({"code": "E506", "msg": f"Invalid input on {op['portName']}.{op_name} expected E506/0 calls (got {inv_code}/{calls[0]})."})
    elif op["hasRequires"]: notes.append("No automatic invalid input sample synthesized for requires clause.")

    calls = [0]
    async def _tx_h(*_a): calls[0] += 1; return copy.deepcopy(chosen_ok)
    g_tx = guard_fn(_make_stub(port_spec, op_name, _tx_h))
    tx_code = None
    async def _in_tx():
        await asyncio.sleep(0)
        await getattr(g_tx, op_name)(*chosen_args)
    try: await mod.with_active_tx_scope(_in_tx)
    except Exception as e: tx_code = getattr(e, "code", "ERR")
    if tx_code != "E822" or calls[0] != 0: tx_ok = False; failures.append({"code": "E822", "msg": f"Active-tx trap on {op['portName']}.{op_name} expected E822/0 calls (got {tx_code}/{calls[0]})."})
    if valid_found:
        try: await getattr(g_tx, op_name)(*chosen_args)
        except Exception as e: tx_ok = False; failures.append({"code": "E506", "msg": f"Call outside tx failed on {op['portName']}.{op_name}: {e}"})

    if valid_found:
        async def _ok_h(*_a): return copy.deepcopy(chosen_ok)
        async def _err_h(*_a): return copy.deepcopy(err_cands[0])
        f1 = fake_cls(_make_stub(port_spec, op_name, _ok_h), ["fake_step_ok"])
        await getattr(f1, op_name)(*chosen_args)
        if f1.commits == 1 and f1.deliveries == 1 and f1.provider_invocations == 1: schedules_passed.append("success")
        else: failures.append({"code": "E506", "msg": f"Fake schedule success failed on {op['portName']}.{op_name}."})

        if op["isResult"] and err_cands:
            f2 = fake_cls(_make_stub(port_spec, op_name, _err_h), ["fake_step_domain_err"])
            await getattr(f2, op_name)(*chosen_args)
            if f2.commits == 0 and f2.final_receipts == 0: schedules_passed.append("domain_error")
            else: failures.append({"code": "E506", "msg": f"Fake schedule domain_error committed/cached on {op['portName']}.{op_name}."})
        else: notes.append("domain_error skipped (non-Result return type).")

        f3 = fake_cls(_make_stub(port_spec, op_name, _ok_h), ["fake_step_transient_transport_err"])
        t3 = None
        try: await getattr(f3, op_name)(*chosen_args)
        except Exception as e: t3 = getattr(e, "code", None)
        if t3 == "TRANSPORT" and f3.provider_invocations == 0 and f3.commits == 0: schedules_passed.append("transient_failure")
        else: failures.append({"code": "E506", "msg": f"Fake schedule transient_failure failed on {op['portName']}.{op_name}."})

        f4 = fake_cls(_make_stub(port_spec, op_name, _ok_h), ["fake_step_lost_ack_after_commit"])
        t4 = None
        try: await getattr(f4, op_name)(*chosen_args)
        except Exception as e: t4 = getattr(e, "code", None)
        if t4 == "TRANSPORT" and f4.commits == 1 and f4.provider_invocations == 1 and ((not op["isIdempotent"]) or f4.final_receipts == 1): schedules_passed.append("lost_ack_after_commit")
        else: failures.append({"code": "E506", "msg": f"Fake schedule lost_ack_after_commit failed on {op['portName']}.{op_name}."})

        f5 = fake_cls(_make_stub(port_spec, op_name, _ok_h), ["fake_step_duplicate_delivery"])
        await getattr(f5, op_name)(*chosen_args)
        dup_ok = f5.deliveries == 2 and f5.commits == 1 and f5.provider_invocations == 1
        dup_fail_pushed = False
        if dup_ok and op["isIdempotent"] and op["idempotencyKeyMode"] != "none":
            mut = copy.deepcopy(chosen_args)
            base_key = _key(mut)
            did_mut = False
            for ci, alt_raw in enumerate(valids):
                if ci == chosen_idx or did_mut: continue
                alt = copy.deepcopy(alt_raw)
                if op["idempotencyKeyMode"] == "param" and op["idempotencyKeyParam"] in op["paramNames"]:
                    ki = op["paramNames"].index(op["idempotencyKeyParam"])
                    for i in range(min(len(mut), len(alt))):
                        if i != ki and _key(alt[i]) != _key(mut[i]): mut[i] = alt[i]; did_mut = True; break
                elif op["idempotencyKeyMode"] == "record_field" and op["idempotencyKeyParam"] in op["paramNames"]:
                    pi = op["paramNames"].index(op["idempotencyKeyParam"])
                    if isinstance(mut[pi], dict) and isinstance(alt[pi], dict):
                        for k in list(mut[pi].keys()):
                            if k != op["idempotencyKeyField"] and k in alt[pi] and _key(alt[pi][k]) != _key(mut[pi][k]): mut[pi][k] = alt[pi][k]; did_mut = True; break
            if did_mut and _key(mut) != base_key:
                cc = None
                try: await getattr(f5, op_name)(*mut)
                except Exception as e: cc = getattr(e, "code", None)
                if cc != "IDEM_CONFLICT":
                    dup_ok = False; dup_fail_pushed = True
                    failures.append({"code": "E506", "msg": f"Expected IDEM_CONFLICT on {op['portName']}.{op_name} (got {cc})."})
            else:
                notes.append("conflict check untested (no distinct payload sample)")
        if dup_ok: schedules_passed.append("duplicate_delivery")
        elif not dup_fail_pushed: failures.append({"code": "E506", "msg": f"Fake schedule duplicate_delivery failed on {op['portName']}.{op_name}."})

        f6 = fake_cls(_make_stub(port_spec, op_name, _ok_h), ["fake_step_reordered_completion", "fake_step_ok"])
        order = []
        async def _ra(): await getattr(f6, op_name)(*chosen_args); order.append("A")
        async def _rb(): await getattr(f6, op_name)(*chosen_args2); order.append("B")
        await asyncio.gather(_ra(), _rb())
        if len(f6.completions) == 2 and (f6.commits == 2 or (op["isIdempotent"] and f6.commits == 1)) and f6.deliveries == 2 and order == ["B", "A"]: schedules_passed.append("reordered_completion")
        else: failures.append({"code": "E506", "msg": f"Fake schedule reordered_completion failed on {op['portName']}.{op_name} (order={order})."})

    evidence, simulated = "port_fake_schedule", True
    if op["provider"] is not None:
        evidence, simulated = "live_port_provider", False
        pinfo = op["provider"]
        pspec = importlib.util.spec_from_file_location("_canon_live_port", pinfo["path"])
        if pspec is None or pspec.loader is None: failures.append({"code": "E506", "msg": f"Failed to load Python --port-provider at {pinfo['path']}."})
        else:
            pmod = importlib.util.module_from_spec(pspec); pspec.loader.exec_module(pmod)
            raw_prov = getattr(pmod, pinfo["exportName"], None)
            if raw_prov is None or not callable(getattr(raw_prov, op_name, None)): failures.append({"code": "E506", "msg": f"Python --port-provider export '{pinfo['exportName']}' missing '{op_name}'."})
            else:
                lcalls = [0]
                class _Spy: pass
                sp = _Spy()
                for o2 in port_spec["ops"]:
                    n2 = o2["opName"]
                    def _mk(n2):
                        async def _fn(*a, **kw):
                            if n2 == op_name: lcalls[0] += 1
                            return await getattr(raw_prov, n2)(*a, **kw)
                        return _fn
                    setattr(sp, n2, _mk(n2))
                gl = guard_fn(sp)
                ltc = None
                async def _ltx(): await asyncio.sleep(0); await getattr(gl, op_name)(*chosen_args)
                try: await mod.with_active_tx_scope(_ltx)
                except Exception as e: ltc = getattr(e, "code", "ERR")
                if ltc != "E822" or lcalls[0] != 0: tx_ok = False; failures.append({"code": "E822", "msg": f"Live active-tx trap on {op['portName']}.{op_name} expected E822/0 calls (got {ltc}/{lcalls[0]})."})
                if invalids:
                    lic = None
                    try: await getattr(gl, op_name)(*invalids[0])
                    except Exception as e: lic = getattr(e, "code", "ERR")
                    if lic != "E506" or lcalls[0] != 0: guard_ok = False; failures.append({"code": "E506", "msg": f"Live invalid input on {op['portName']}.{op_name} expected E506/0 calls (got {lic}/{lcalls[0]})."})
                try: await getattr(gl, op_name)(*chosen_args)
                except Exception as e: failures.append({"code": "E822" if getattr(e, "code", None) == "E822" else "E506", "msg": f"Live Python provider failed on {op['portName']}.{op_name}: {e}"})
    return {"port": op["portName"], "op": op_name, "target": "python", "evidence": evidence, "simulated": simulated, "ok": len(failures) == 0, "schedulesPassed": schedules_passed, "txTrapPassed": tx_ok, "guardChecksPassed": guard_ok, "notes": notes, "failures": failures}

async def _main():
    payload = json.load(sys.stdin)
    with tempfile.TemporaryDirectory(prefix="canon-py-ports-") as td:
        mp = pathlib.Path(td) / "ports_canon.py"
        mp.write_text(payload["source"], encoding="utf-8")
        spec = importlib.util.spec_from_file_location("ports_canon", str(mp))
        mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)
        results = [await _run_op(mod, p, op) for p in payload["ports"] for op in p["ops"]]
        sys.stdout.write(json.dumps({"results": results}))

asyncio.run(_main())
`;

/** Executes Python 3.12+ port guard, 6-schedule fake, `ContextVar` `E822`, and optional live provider tests. */
export function runPythonPortScenarios(params: {
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
  readonly plans: readonly PortPlan[];
  readonly providers: ReadonlyMap<string, PortProviderSpec>;
  readonly workspaceRoot: string;
  readonly configuredPython?: string;
}): PortAreaRunSummary {
  const { area, program, plans, providers, workspaceRoot, configuredPython } = params;
  if (plans.length === 0) return { reports: [], diagnostics: [], testsRun: 0 };
  let source: string;
  try {
    source = emitPythonPortsModule(area.areaName, plans, { area, program });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      reports: [],
      diagnostics: [
        makeDiagnostic('E506', area.file, plans[0]!.span, `Python port emit failed for "${area.areaName}": ${msg}`, {
          area: area.areaName,
        }),
      ],
      testsRun: 0,
    };
  }
  const payload = {
    source,
    ports: plans.map(plan => {
      const prov = providers.get(plan.name);
      const provInfo = prov ? { path: prov.modulePath, exportName: prov.exportName } : null;
      return { name: plan.name, snake: toSnakePortName(plan.name), ops: plan.ops.map(op => buildPortOpDescriptor(op, 'python', provInfo)) };
    }),
  };
  const res = runPythonJson<typeof payload, { readonly results: readonly RawPortOpResult[] }>(
    workspaceRoot,
    PY_PORT_DRIVER_SCRIPT,
    payload,
    60_000,
    configuredPython,
  );
  if (!res.ok) {
    return {
      reports: [],
      diagnostics: [
        makeDiagnostic('E506', area.file, plans[0]!.span, `Python port runner crashed for "${area.areaName}": ${res.error}`, {
          area: area.areaName,
        }),
      ],
      testsRun: 0,
    };
  }
  return collectPortRunSummary(area, plans, res.data.results);
}
