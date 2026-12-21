import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { checkProgram, DEFAULT_CANON_CONFIG, parse } from '../../src/core/index.ts';
import { disambiguateAppContractTypeNames } from '../../src/core/app-codec.ts';
import { generatePythonAppCode } from '../../src/targets/python/index.ts';
import { generateTsAppCode } from '../../src/targets/ts/index.ts';
import { resolvePythonExec, withTempWorkspace } from './probe-helpers.ts';

function memoTuple<A extends readonly unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const cache = new Map<string, R>();
  return (...args: A): R => {
    const key = JSON.stringify(args);
    if (cache.has(key)) return cache.get(key)!;
    const val = fn(...args);
    cache.set(key, val);
    return val;
  };
}

function checkMultiArea(files: readonly { readonly path: string; readonly content: string }[]) {
  const inputs = files.map(f => {
    const p = parse(f.content, f.path);
    if (p.diagnostics.length > 0 || p.ast === null) {
      throw new Error(`Spec parse error in ${f.path}: ${p.diagnostics.map(d => d.message).join('; ')}`);
    }
    return { file: f.path, ast: p.ast };
  });
  const checked = checkProgram(inputs, { strictImportsOnly: true });
  const errs = checked.diagnostics.filter(d => d.severity === 'error');
  if (errs.length > 0) {
    throw new Error(`Spec check error: ${errs.map(d => `${d.code}:${d.message}`).join('; ')}`);
  }
  return checked.program;
}

function runTsScript(prefix: string, contractCode: string, runnerBody: string): string {
  return withTempWorkspace(prefix, { 'contract.ts': contractCode, 'run.ts': `${runnerBody}\n` }, dir => {
    const res = spawnSync('bun', ['run', join(dir, 'run.ts')], { cwd: dir, encoding: 'utf8', timeout: 20_000 });
    if (res.status !== 0) return `ERR:${res.stderr || res.stdout}`;
    return res.stdout.trim();
  });
}

function runPyScript(prefix: string, contractCode: string, runnerBody: string): string {
  return withTempWorkspace(prefix, { 'contract_mod.py': contractCode, 'run.py': `${runnerBody}\n` }, dir => {
    const py = resolvePythonExec();
    const res = spawnSync(py, [join(dir, 'run.py')], { cwd: dir, encoding: 'utf8', timeout: 20_000 });
    if (res.status !== 0) return `ERR:${res.stderr || res.stdout}`;
    return res.stdout.trim();
  });
}

export const liveCrossAreaCodecAndArgs = memoTuple((target: string, caseName: string): string => {
  const isTs = target === 'ts_app_target';
  const emitConsumer = (files: readonly { readonly path: string; readonly content: string }[], targetArea: string) => {
    const prog = checkMultiArea(files);
    const area = prog.areas.get(targetArea)!;
    return isTs
      ? generateTsAppCode(area, prog, DEFAULT_CANON_CONFIG.codec)
      : generatePythonAppCode({ area, program: prog, options: { codec: DEFAULT_CANON_CONFIG.codec } });
  };

  if (caseName === 'imported_area_camel_codec' || caseName === 'imported_schema_camel_codec') {
    const defsClause =
      caseName === 'imported_area_camel_codec'
        ? '  codec with { field_case: "camel" }\n'
        : isTs
          ? '  binds schema Payload = "./p.ts"::PayloadSchema with { field_case: "camel" }\n'
          : '  binds schema Payload = "./p.py"::PayloadSchema with { field_case: "camel" }\n';
    const code = emitConsumer(
      [
        { path: 'specs/defs.canon', content: `canon 0.8\narea defs\n${defsClause}record Payload { user_id: Int }\n` },
        {
          path: 'specs/consumer.canon',
          content: `canon 0.8\narea consumer\n  imports only defs\nuse defs::Payload\nrecord Req { payload: Payload }\n`,
        },
      ],
      'consumer',
    );
    const out = isTs
      ? runTsScript(
          'v087-imp-ts',
          code,
          `import { decodeReq } from './contract.ts';
const good = decodeReq({ payload: { userId: 1 } });
const bad = decodeReq({ payload: { user_id: 1 } });
console.log(good.ok && !bad.ok ? 'OK' : 'FAIL');`,
        )
      : runPyScript(
          'v087-imp-py',
          code,
          `import contract_mod as m
good = m.decode_req({"payload": {"userId": 1}})
bad = m.decode_req({"payload": {"user_id": 1}})
print("OK" if (good.ok and not bad.ok) else "FAIL")`,
        );
    return out === 'OK' ? 'wire_contract_ok' : 'wire_contract_failed';
  }

  const billingSrc = `canon 0.8
area billing
  codec with { field_case: "camel" }
state {
  total: Int = 0
  rate: Int = 2
}
action charge(total_cents: Int) -> Int
  because "Adds total_cents."
{
  state.total := state.total + total_cents
  return next(state.total)
}
query calc_fee(base_cents: Int) -> Int
  because "Computes fee."
{
  return base_cents * state.rate
}
`;
  const code = emitConsumer([{ path: 'specs/billing.canon', content: billingSrc }], 'billing');
  if (caseName === 'action_args_camel_case') {
    const out = isTs
      ? runTsScript(
          'v087-act-ts',
          code,
          `import { decodeActionInput, createInitialBillingState, stepBillingAction, dispatchBillingAction } from './contract.ts';
const good = decodeActionInput({ action: 'charge', args: { totalCents: 100 } });
const bad = decodeActionInput({ action: 'charge', args: { total_cents: 100 } });
if (!good.ok || bad.ok) { console.log('FAIL_DEC'); process.exit(0); }
const s0 = createInitialBillingState();
const st = stepBillingAction(s0, good.value);
const disp = await dispatchBillingAction({ charge: ({ totalCents }) => totalCents }, good.value);
console.log(st.ok && st.outcome.result === 100 && disp.result === 100 ? 'OK' : 'FAIL_RUN');`,
        )
      : runPyScript(
          'v087-act-py',
          code,
          `import contract_mod as m
good = m.decode_action_input({"action": "charge", "args": {"totalCents": 100}})
bad = m.decode_action_input({"action": "charge", "args": {"total_cents": 100}})
if not good.ok or bad.ok:
    print("FAIL_DEC")
else:
    s0 = m.create_initial_billing_state()
    st = m.step_billing_action(s0, good.value)
    class H:
        def charge(self, totalCents: int) -> int:
            return totalCents
    disp = m.dispatch_billing_action(H(), good.value)
    print("OK" if (st.ok and st.outcome.result == 100 and disp.result == 100) else "FAIL_RUN")`,
        );
    return out === 'OK' ? 'wire_contract_ok' : 'wire_contract_failed';
  }

  const out = isTs
    ? runTsScript(
        'v087-qry-ts',
        code,
        `import { decodeQueryInput, createInitialBillingState, runBillingQuery } from './contract.ts';
const good = decodeQueryInput({ query: 'calc_fee', args: { baseCents: 50 } });
const bad = decodeQueryInput({ query: 'calc_fee', args: { base_cents: 50 } });
if (!good.ok || bad.ok) { console.log('FAIL_DEC'); process.exit(0); }
const res = runBillingQuery(createInitialBillingState(), good.value);
console.log(res.result === 100 ? 'OK' : 'FAIL_RUN');`,
      )
    : runPyScript(
        'v087-qry-py',
        code,
        `import contract_mod as m
good = m.decode_query_input({"query": "calc_fee", "args": {"baseCents": 50}})
bad = m.decode_query_input({"query": "calc_fee", "args": {"base_cents": 50}})
if not good.ok or bad.ok:
    print("FAIL_DEC")
else:
    res = m.run_billing_query(m.create_initial_billing_state(), good.value)
    print("OK" if res.result == 100 else "FAIL_RUN")`,
      );
  return out === 'OK' ? 'wire_contract_ok' : 'wire_contract_failed';
});

export const liveTsAppRuntimeEdge = memoTuple((caseName: string): string => {
  if (caseName === 'unit_query_enforces_requires') {
    const src = `canon 0.8
area gate
state { enabled: Bool = false }
action enable() because "Enables gate." { state.enabled := true }
query assert_enabled() because "Requires enabled." {
  requires state.enabled
}
`;
    const prog = checkMultiArea([{ path: 'specs/gate.canon', content: src }]);
    const code = generateTsAppCode(prog.areas.get('gate')!, prog, DEFAULT_CANON_CONFIG.codec);
    const out = runTsScript(
      'v087-uq-ts',
      code,
      `import { createInitialGateState, stepGateAction, runGateQuery } from './contract.ts';
const s0 = createInitialGateState();
let threw = false;
try { runGateQuery(s0, { query: 'assert_enabled', args: {} }); } catch { threw = true; }
const s1Res = stepGateAction(s0, { action: 'enable', args: {} });
const okAfter = s1Res.ok ? runGateQuery(s1Res.nextState, { query: 'assert_enabled', args: {} }) : null;
console.log(threw && okAfter !== null && okAfter.result === undefined ? 'OK' : 'FAIL');`,
    );
    return out === 'OK' ? 'edge_ok' : 'edge_failed';
  }

  if (caseName === 'rule_param_helper_no_shadow') {
    const src = `canon 0.8
area okparam
rule wrap(fn_wrap: Int) -> Int
  because "Returns fn_wrap + 1 without shadowing internal fn_wrap oracle function."
  = fn_wrap + 1
`;
    const prog = checkMultiArea([{ path: 'specs/okparam.canon', content: src }]);
    const code = generateTsAppCode(prog.areas.get('okparam')!, prog, DEFAULT_CANON_CONFIG.codec);
    const out = runTsScript(
      'v087-okp-ts',
      code,
      `import { wrap } from './contract.ts';
console.log(wrap(41) === 42 ? 'OK' : 'FAIL');`,
    );
    return out === 'OK' ? 'edge_ok' : 'edge_failed';
  }

  if (caseName === 'contract_type_action_input_and_type_suffix') {
    const dis = disambiguateAppContractTypeNames(
      [
        { areaName: 'tsuffix', origName: 'ActionInput', tsName: 'ActionInput' },
        { areaName: 'tsuffix', origName: 'ActionInput_Type', tsName: 'ActionInput_Type' },
      ],
      new Set(['ActionInput']),
    );
    if (
      dis.nameByKey.get('tsuffix::ActionInput') !== 'ActionInput_Type' ||
      dis.nameByKey.get('tsuffix::ActionInput_Type') !== 'ActionInput_Type_Type'
    ) {
      return 'edge_failed';
    }
    const src = `canon 0.8
area tsuffix
record ActionInput { x: Int }
`;
    const prog = checkMultiArea([{ path: 'specs/tsuffix.canon', content: src }]);
    const code = generateTsAppCode(prog.areas.get('tsuffix')!, prog, DEFAULT_CANON_CONFIG.codec);
    const out = runTsScript(
      'v087-tsuf-ts',
      code,
      `import { decodeActionInput_Type } from './contract.ts';
const a = decodeActionInput_Type({ x: 1 });
console.log(a.ok && a.value.x === 1 ? 'OK' : 'FAIL');`,
    );
    return out === 'OK' ? 'edge_ok' : 'edge_failed';
  }

  const src = `canon 0.8
area safeint
  codec with { int: "number" }
rule twice_plus_one(n: Int) -> Int
  because "Computes 2*n+1."
  = 2 * n + 1
`;
  const prog = checkMultiArea([{ path: 'specs/safeint.canon', content: src }]);
  const code = generateTsAppCode(prog.areas.get('safeint')!, prog, DEFAULT_CANON_CONFIG.codec);
  if (caseName === 'safe_int_output_rejects_overflow') {
    const out = runTsScript(
      'v087-si-ov',
      code,
      `import { twice_plus_one } from './contract.ts';
let threw = false;
try { twice_plus_one(2 ** 52); } catch (e) { threw = e instanceof RangeError; }
console.log(threw ? 'OK' : 'FAIL');`,
    );
    return out === 'OK' ? 'edge_ok' : 'edge_failed';
  }
  const out = runTsScript(
    'v087-si-ok',
    code,
    `import { twice_plus_one } from './contract.ts';
console.log(twice_plus_one((2 ** 52) - 1) === 9007199254740991 ? 'OK' : 'FAIL');`,
  );
  return out === 'OK' ? 'edge_ok' : 'edge_failed';
});

export const livePyAppCollision = memoTuple((caseName: string): string => {
  if (caseName === 'rule_named_decode_action_input') {
    const src = `canon 0.8
area dec_clash
state { count: Int = 0 }
action ping(n: Int) -> Int because "Pings." {
  state.count := state.count + n
  return n
}
rule decode_action_input(x: Int) -> Int because "Colliding rule name." = x + 1
`;
    const prog = checkMultiArea([{ path: 'specs/dec_clash.canon', content: src }]);
    const code = generatePythonAppCode({
      area: prog.areas.get('dec_clash')!,
      program: prog,
      options: { codec: DEFAULT_CANON_CONFIG.codec },
    });
    const out = runPyScript(
      'v087-py-dec',
      code,
      `import contract_mod as m
dec = m.decode_action_input({"action": "ping", "args": {"n": 7}})
print("OK" if (dec.ok and dec.value.args["n"] == 7 and m.decode_action_input_rule(7) == 8) else "FAIL")`,
    );
    return out === 'OK' ? 'py_contract_ok' : 'py_contract_failed';
  }

  if (caseName === 'rule_param_helper_no_shadow') {
    const src = `canon 0.8
area py_okparam
  codec with { wire: "string" }
rule wrap(int: Timestamp, str: Timestamp) -> Timestamp
  because "Returns timestamp parameter without shadowing int/str."
  = if true then int else str
`;
    const prog = checkMultiArea([{ path: 'specs/py_okparam.canon', content: src }]);
    const code = generatePythonAppCode({
      area: prog.areas.get('py_okparam')!,
      program: prog,
      options: { codec: DEFAULT_CANON_CONFIG.codec },
    });
    const out = runPyScript(
      'v087-okp-py',
      code,
      `import contract_mod as m
print("OK" if m.wrap("12345", "67890") == "12345" else "FAIL")`,
    );
    return out === 'OK' ? 'py_contract_ok' : 'py_contract_failed';
  }

  if (caseName === 'inline_single_field_record_roundtrip') {
    const src = `canon 0.8
area py_rec1
rule wrap(r: { only_field: Int }) -> { only_field: Int }
  because "Round-trips 1-field inline record."
  = r
`;
    const prog = checkMultiArea([{ path: 'specs/py_rec1.canon', content: src }]);
    const code = generatePythonAppCode({ area: prog.areas.get('py_rec1')!, program: prog, options: { codec: DEFAULT_CANON_CONFIG.codec } });
    const out = runPyScript(
      'v087-rec1-py',
      code,
      `import contract_mod as m
print("OK" if m.wrap({"only_field": 7}) == {"only_field": 7} else "FAIL")`,
    );
    return out === 'OK' ? 'py_contract_ok' : 'py_contract_failed';
  }

  if (caseName === 'record_option_timestamp_inherits_wire_opts') {
    const src = `canon 0.8
area py_optts
  binds schema Event = "./e.py"::Event with { wire: "string" }
record Event { ts: Option<Timestamp> }
`;
    const prog = checkMultiArea([{ path: 'specs/py_optts.canon', content: src }]);
    const code = generatePythonAppCode({
      area: prog.areas.get('py_optts')!,
      program: prog,
      options: { codec: DEFAULT_CANON_CONFIG.codec },
    });
    const out = runPyScript(
      'v087-optts-py',
      code,
      `import contract_mod as m
good = m.decode_event({"ts": "12345"})
bad = m.decode_event({"ts": 12345})
print("OK" if (good.ok and good.value.ts == "12345" and not bad.ok) else "FAIL")`,
    );
    return out === 'OK' ? 'py_contract_ok' : 'py_contract_failed';
  }

  if (caseName === 'record_fields_class_and_class_underscore') {
    const src = `canon 0.8
area py_rec_kw
record Box { class: Int, class_: Int }
rule sum_box(b: Box) -> Int
  because "Sums keyword-colliding record fields."
  = b.class + b.class_
`;
    const prog = checkMultiArea([{ path: 'specs/py_rec_kw.canon', content: src }]);
    const code = generatePythonAppCode({
      area: prog.areas.get('py_rec_kw')!,
      program: prog,
      options: { codec: DEFAULT_CANON_CONFIG.codec },
    });
    const out = runPyScript(
      'v087-reckw-py',
      code,
      `import contract_mod as m
d = m.decode_box({"class": 2, "class_": 5})
print("OK" if (d.ok and m.sum_box(d.value) == 7) else "FAIL")`,
    );
    return out === 'OK' ? 'py_contract_ok' : 'py_contract_failed';
  }

  if (caseName === 'actions_named_class_and_class_underscore') {
    const src = `canon 0.8
area py_act_kw
state { total: Int = 0 }
action class(n: Int) -> Int because "Adds n." {
  state.total := state.total + n
  return next(state.total)
}
action class_(n: Int) -> Int because "Subtracts n." {
  state.total := state.total - n
  return next(state.total)
}
`;
    const prog = checkMultiArea([{ path: 'specs/py_act_kw.canon', content: src }]);
    const code = generatePythonAppCode({
      area: prog.areas.get('py_act_kw')!,
      program: prog,
      options: { codec: DEFAULT_CANON_CONFIG.codec },
    });
    const out = runPyScript(
      'v087-actkw-py',
      code,
      `import contract_mod as m
a1 = m.decode_action_input({"action": "class", "args": {"n": 4}})
a2 = m.decode_action_input({"action": "class_", "args": {"n": 1}})
class H:
    def class__(self, n: int) -> int: return n + 10
    def class_(self, n: int) -> int: return n + 20
r1 = m.dispatch_py_act_kw_action(H(), a1.value)
r2 = m.dispatch_py_act_kw_action(H(), a2.value)
print("OK" if (a1.ok and a2.ok and r1.result == 14 and r2.result == 21) else "FAIL")`,
    );
    return out === 'OK' ? 'py_contract_ok' : 'py_contract_failed';
  }

  const src = `canon 0.8
area kw_clash
state { last: Int = 0 }
action tag(class: Int, class_: Int) -> Int because "Adds class params." {
  state.last := class + class_
  return next(state.last)
}
`;
  const prog = checkMultiArea([{ path: 'specs/kw_clash.canon', content: src }]);
  const code = generatePythonAppCode({ area: prog.areas.get('kw_clash')!, program: prog, options: { codec: DEFAULT_CANON_CONFIG.codec } });
  const out = runPyScript(
    'v087-py-kw',
    code,
    `import contract_mod as m
dec = m.decode_action_input({"action": "tag", "args": {"class": 2, "class_": 5}})
s0 = m.create_initial_kw_clash_state()
st = m.step_kw_clash_action(s0, dec.value)
class H:
    def tag(self, class__: int, class_: int) -> int:
        return class__ - class_
disp = m.dispatch_kw_clash_action(H(), dec.value)
print("OK" if (dec.ok and st.ok and st.outcome.result == 7 and disp.result == -3) else "FAIL")`,
  );
  return out === 'OK' ? 'py_contract_ok' : 'py_contract_failed';
});
