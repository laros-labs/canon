import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HandleTable } from '../../../src/core/adapter.ts';
import { buildEmitterProgramBundle } from '../../../src/core/emitter.ts';
import { pythonFamilyEmitter } from '../../../src/targets/python/family.ts';
import { tsFamilyEmitter } from '../../../src/targets/ts/family.ts';
import { createSubprocessSpecAdapter } from '../../../src/targets/ts/protocol-adapter.ts';
import { checkInlineSpec, makeObservation, runPyGeneratedModule, runTsGeneratedModule, withTempDir } from '../observation-runner.ts';
import type { FindingExecutionResult, FindingSpec, ObservationRecord } from '../observation-types.ts';

function emitRecord(files: readonly { readonly path: string; readonly content: string }[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of files) out[f.path] = f.content;
  return out;
}

function specCheckFail(
  id: string,
  owner: 'T2' | 'T5',
  gates: readonly ('G2' | 'G3' | 'G4' | 'G5' | 'G6')[],
  title: string,
  errors: readonly { code: string; message: string }[],
): FindingExecutionResult {
  const msg = errors.map(d => `${d.code}: ${d.message}`).join('; ');
  return {
    id,
    severity: 'P1',
    owner,
    gates,
    status: 'open_baseline',
    title,
    controlPassed: false,
    baselineBugObserved: false,
    acceptancePassed: false,
    summary: `Spec check failed: ${msg}`,
    observations: [],
    error: msg,
  };
}

const F06_SPEC = `
canon 1.0
area f06_named_union
entity Rec bound 4 { key id: String }
type NamedCmd =
  | cmd_fetch { target_id: String }
  | cmd_noop
type PosCmd =
  | pos_fetch(String)
  | pos_noop
pub query get_named(c: NamedCmd) -> String because "Named union field match in StorePort." {
  return match c {
    | cmd_fetch { target_id: let t } => t
    | cmd_noop => "none"
  }
}
pub query get_pos(c: PosCmd) -> String because "Control: positional union match." {
  return match c {
    | pos_fetch(let t) => t
    | pos_noop => "none"
  }
}
`;

async function runF06(): Promise<FindingExecutionResult> {
  const title = 'TS StorePort named union field match reads positional args';
  const checked = checkInlineSpec(F06_SPEC, 'f06_named_union.canon');
  if (checked.program === null || checked.errors.length > 0) return specCheckFail('F06', 'T5', ['G3', 'G4'], title, checked.errors);
  const files = emitRecord(
    tsFamilyEmitter.emitProgram!({
      bundle: buildEmitterProgramBundle(checked.program),
      options: { features: ['store'], defaultOutDir: 'gen' },
    }),
  );
  const tsRes = runTsGeneratedModule(
    files,
    `
import { InMemoryF06NamedUnionStorePort } from './gen/f06_named_union.inmemory.canon.ts';
import { getNamed, getPos } from './gen/f06_named_union.commands.canon.ts';
const store = new InMemoryF06NamedUnionStorePort();
let named: unknown = null, namedErr: string | null = null;
try { named = await getNamed(store, { kind: 'cmd_fetch', target_id: 'foo' }); } catch (e) { namedErr = String(e); }
console.log(JSON.stringify({ named, namedErr, pos: await getPos(store, { kind: 'pos_fetch', args: ['bar'] }) }));
`,
    { checkDeclarations: true },
  );
  const parsed = (tsRes.parsed ?? {}) as { named?: unknown; namedErr?: string | null; pos?: unknown };
  const obs: ObservationRecord[] = [
    makeObservation({
      fixture: 'F06',
      target: 'ts-store',
      phase: 'named_union',
      outcome:
        tsRes.runStatus === 0 && parsed.namedErr == null
          ? { kind: 'ok', value: parsed.named }
          : { kind: 'compile_error', tool: tsRes.tscOk ? 'runtime' : 'tsc', stderr: parsed.namedErr ?? (tsRes.tscOutput || tsRes.stderr) },
    }),
    makeObservation({
      fixture: 'F06',
      target: 'ts-store',
      phase: 'control_pos_union',
      outcome:
        tsRes.runStatus === 0
          ? { kind: 'ok', value: parsed.pos }
          : { kind: 'runtime_error', errorClass: 'TsRun', message: tsRes.stderr || tsRes.tscOutput },
    }),
  ];
  const controlPassed = tsRes.runStatus === 0 && parsed.pos === 'bar';
  const bugTriggered = !tsRes.tscOk || parsed.namedErr != null || parsed.named !== 'foo';
  return {
    id: 'F06',
    severity: 'P1',
    owner: 'T5',
    gates: ['G3', 'G4'],
    status: 'fixed',
    title,
    controlPassed,
    baselineBugObserved: false,
    acceptancePassed: controlPassed && !bugTriggered,
    summary: `tscOk=${tsRes.tscOk}, named=${JSON.stringify(parsed.named)}, namedErr=${JSON.stringify(parsed.namedErr)}, pos=${JSON.stringify(parsed.pos)}`,
    observations: obs,
  };
}

const F07_BUG_SPEC = `
canon 1.0
area f07_enum_set_ops
enum Priority = z_first | m_mid | a_last
entity Item bound 4 { key id: String }
pub query inter_set(a: Set<Priority>, b: Set<Priority>) -> Set<Priority> because "Enum set intersection." { return a inter b }
pub query diff_set(a: Set<Priority>, b: Set<Priority>) -> Set<Priority> because "Enum set difference." { return a diff b }
`;

const F07_CTRL_SPEC = `
canon 1.0
area f07_enum_set_ctrl
enum Priority = z_first | m_mid | a_last
entity Item bound 4 { key id: String }
pub query union_set(a: Set<Priority>, b: Set<Priority>) -> Set<Priority> because "Control: enum set union." { return a union b }
pub query has_mem(a: Set<Priority>, p: Priority) -> Bool because "Control: enum set membership." { return p in a }
`;

async function runF07(): Promise<FindingExecutionResult> {
  const title = 'Python StorePort emits unparenthesized generator for enum set inter/diff';
  const bugChecked = checkInlineSpec(F07_BUG_SPEC, 'f07_enum_set_ops.canon');
  const ctrlChecked = checkInlineSpec(F07_CTRL_SPEC, 'f07_enum_set_ctrl.canon');
  if (bugChecked.program === null || ctrlChecked.program === null)
    return specCheckFail('F07', 'T5', ['G3', 'G4'], title, [...bugChecked.errors, ...ctrlChecked.errors]);
  const bugRes = runPyGeneratedModule(
    emitRecord(
      pythonFamilyEmitter.emitProgram!({
        bundle: buildEmitterProgramBundle(bugChecked.program),
        options: { features: ['store'], codegen: { out_dir: 'gen', areas: {} } },
      }),
    ),
    `
import asyncio, json
from gen.f07_enum_set_ops_inmemory_canon import InMemoryF07EnumSetOpsStorePort
from gen.f07_enum_set_ops_commands_canon import inter_set, diff_set
async def main():
    s = InMemoryF07EnumSetOpsStorePort()
    print(json.dumps({"inter": list(await inter_set(s, ("z_first", "m_mid"), ("m_mid", "a_last"))), "diff": list(await diff_set(s, ("z_first", "m_mid"), ("m_mid", "a_last")))}))
asyncio.run(main())
`,
  );
  const ctrlRes = runPyGeneratedModule(
    emitRecord(
      pythonFamilyEmitter.emitProgram!({
        bundle: buildEmitterProgramBundle(ctrlChecked.program),
        options: { features: ['store'], codegen: { out_dir: 'gen', areas: {} } },
      }),
    ),
    `
import asyncio, json
from gen.f07_enum_set_ctrl_inmemory_canon import InMemoryF07EnumSetCtrlStorePort
from gen.f07_enum_set_ctrl_commands_canon import union_set, has_mem
async def main():
    s = InMemoryF07EnumSetCtrlStorePort()
    print(json.dumps({"union": list(await union_set(s, ("z_first",), ("a_last",))), "has": await has_mem(s, ("z_first",), "z_first")}))
asyncio.run(main())
`,
  );
  const obs: ObservationRecord[] = [
    makeObservation({
      fixture: 'F07',
      target: 'py-store',
      phase: 'inter_diff',
      outcome:
        bugRes.compileOk && bugRes.runStatus === 0
          ? { kind: 'ok', value: bugRes.parsed }
          : { kind: 'compile_error', tool: 'py_compile', stderr: bugRes.compileOutput || bugRes.stderr },
    }),
    makeObservation({
      fixture: 'F07',
      target: 'py-store',
      phase: 'control_union_in',
      outcome:
        ctrlRes.compileOk && ctrlRes.runStatus === 0
          ? { kind: 'ok', value: ctrlRes.parsed }
          : { kind: 'compile_error', tool: 'py_compile', stderr: ctrlRes.compileOutput || ctrlRes.stderr },
    }),
  ];
  const ctrlParsed = (ctrlRes.parsed ?? {}) as { union?: string[]; has?: boolean };
  const bugParsed = (bugRes.parsed ?? {}) as { inter?: string[]; diff?: string[] };
  const controlPassed =
    ctrlRes.compileOk &&
    ctrlRes.runStatus === 0 &&
    JSON.stringify(ctrlParsed.union) === JSON.stringify(['z_first', 'a_last']) &&
    ctrlParsed.has === true;
  const syntaxErr = bugRes.compileOutput.includes('SyntaxError');
  const acceptancePassed =
    controlPassed &&
    bugRes.compileOk &&
    bugRes.runStatus === 0 &&
    JSON.stringify(bugParsed.inter) === JSON.stringify(['m_mid']) &&
    JSON.stringify(bugParsed.diff) === JSON.stringify(['z_first']);
  return {
    id: 'F07',
    severity: 'P1',
    owner: 'T5',
    gates: ['G3', 'G4'],
    status: 'fixed',
    title,
    controlPassed,
    baselineBugObserved: false,
    acceptancePassed,
    summary: `bugCompileOk=${bugRes.compileOk}, syntaxErr=${syntaxErr}, ctrlCompileOk=${ctrlRes.compileOk}`,
    observations: obs,
  };
}

const F08_SPEC = `
canon 1.0
area f08_choose
entity Item bound 4 { key id: String }
pub action pick_pos(cands: Set<Int>) -> Int because "StorePort choose pre-effect binding." {
  let picked = choose x in cands where x > 0
  return picked
}
pub query first_item(xs: List<Int>) -> Int? because "Control: indexed lookup without choose." {
  return nth(xs, 0)
}
`;

async function runF08(): Promise<FindingExecutionResult> {
  const title = 'TS and Python StorePort emitters drop choose pre-effects leaving unbound variable';
  const checked = checkInlineSpec(F08_SPEC, 'f08_choose.canon');
  if (checked.program === null || checked.errors.length > 0) return specCheckFail('F08', 'T5', ['G3'], title, checked.errors);
  const tsRes = runTsGeneratedModule(
    emitRecord(
      tsFamilyEmitter.emitProgram!({
        bundle: buildEmitterProgramBundle(checked.program),
        options: { features: ['store'], defaultOutDir: 'gen' },
      }),
    ),
    `
import { InMemoryF08ChooseStorePort } from './gen/f08_choose.inmemory.canon.ts';
import { pickPos, firstItem } from './gen/f08_choose.commands.canon.ts';
const s = new InMemoryF08ChooseStorePort();
const ctrl = await firstItem(s, [7n]);
let picked: string | null = null, pickErr: string | null = null;
try { picked = String(await pickPos(s, [1n])); } catch (e) { pickErr = String(e); }
console.log(JSON.stringify({ ctrl: String(ctrl), picked, pickErr }));
`,
    { checkDeclarations: true },
  );
  const tsParsed = (tsRes.parsed ?? {}) as { ctrl?: string; picked?: string | null; pickErr?: string | null };

  const pyRes = runPyGeneratedModule(
    emitRecord(
      pythonFamilyEmitter.emitProgram!({
        bundle: buildEmitterProgramBundle(checked.program),
        options: { features: ['store'], codegen: { out_dir: 'gen', areas: {} } },
      }),
    ),
    `
import asyncio, json
from gen.f08_choose_inmemory_canon import InMemoryF08ChooseStorePort
from gen.f08_choose_commands_canon import pick_pos, first_item
async def main():
    s = InMemoryF08ChooseStorePort()
    ctrl = await first_item(s, (7,))
    picked, pick_err = None, None
    try: picked = await pick_pos(s, (1,))
    except Exception as e: pick_err = f"{type(e).__name__}: {e}"
    print(json.dumps({"ctrl": ctrl, "picked": picked, "pickErr": pick_err}))
asyncio.run(main())
`,
  );
  const pyParsed = (pyRes.parsed ?? {}) as { ctrl?: number; picked?: number | null; pickErr?: string | null };
  const obs: ObservationRecord[] = [
    makeObservation({
      fixture: 'F08',
      target: 'ts-store',
      phase: 'choose',
      outcome:
        tsRes.tscOk && tsParsed.pickErr == null
          ? { kind: 'ok', value: tsParsed.picked }
          : { kind: 'compile_error', tool: tsRes.tscOk ? 'runtime' : 'tsc', stderr: tsParsed.pickErr ?? tsRes.tscOutput },
    }),
    makeObservation({
      fixture: 'F08',
      target: 'py-store',
      phase: 'choose',
      outcome:
        pyRes.compileOk && pyRes.runStatus === 0 && pyParsed.pickErr == null
          ? { kind: 'ok', value: pyParsed.picked }
          : { kind: 'runtime_error', errorClass: 'PyChoose', message: pyParsed.pickErr ?? (pyRes.compileOutput || pyRes.stderr) },
    }),
  ];
  const controlPassed = tsParsed.ctrl === '7' && pyRes.compileOk && pyParsed.ctrl === 7;
  const tsBug = !tsRes.tscOk || tsParsed.pickErr != null;
  const pyBug = !pyRes.compileOk || pyParsed.pickErr != null;
  return {
    id: 'F08',
    severity: 'P1',
    owner: 'T5',
    gates: ['G3'],
    status: 'fixed',
    title,
    controlPassed,
    baselineBugObserved: false,
    acceptancePassed: controlPassed && !tsBug && tsParsed.picked === '1' && !pyBug && pyParsed.picked === 1,
    summary: `ts(tscOk=${tsRes.tscOk}, err=${tsParsed.pickErr != null}), py(compileOk=${pyRes.compileOk}, err=${JSON.stringify(pyParsed.pickErr)}), ctrl(ts=${String(tsParsed.ctrl)}, py=${String(pyParsed.ctrl)})`,
    observations: obs,
  };
}

const F09_SPEC = `
canon 1.0
area f09_enum_order
enum Priority = z_first | a_second
enum Ordered = a_first | z_second
entity Item bound 4 { key id: String }
pub query direct_set() -> Set<Priority> because "Direct enum set literal." { return {z_first, a_second} }
pub query converted_list() -> List<Priority> because "to_list(to_set([z_first, a_second]))." { return to_list(to_set([z_first, a_second])) }
pub query ctrl_list() -> List<Ordered> because "Control: lexicographically matching enum." { return to_list(to_set([a_first, z_second])) }
`;

async function runF09(): Promise<FindingExecutionResult> {
  const title = 'Python StorePort to_list(to_set([...])) sorts enum alphabetically instead of declaration order';
  const checked = checkInlineSpec(F09_SPEC, 'f09_enum_order.canon');
  if (checked.program === null || checked.errors.length > 0) return specCheckFail('F09', 'T5', ['G3', 'G4'], title, checked.errors);
  const pyRes = runPyGeneratedModule(
    emitRecord(
      pythonFamilyEmitter.emitProgram!({
        bundle: buildEmitterProgramBundle(checked.program),
        options: { features: ['store'], codegen: { out_dir: 'gen', areas: {} } },
      }),
    ),
    `
import asyncio, json
from gen.f09_enum_order_inmemory_canon import InMemoryF09EnumOrderStorePort
from gen.f09_enum_order_commands_canon import direct_set, converted_list, ctrl_list
async def main():
    s = InMemoryF09EnumOrderStorePort()
    print(json.dumps({"direct": list(await direct_set(s)), "converted": list(await converted_list(s)), "ctrl": list(await ctrl_list(s))}))
asyncio.run(main())
`,
  );
  const parsed = (pyRes.parsed ?? {}) as { direct?: string[]; converted?: string[]; ctrl?: string[] };
  const obs: ObservationRecord[] = [
    makeObservation({
      fixture: 'F09',
      target: 'py-store',
      phase: 'direct_and_converted',
      outcome:
        pyRes.compileOk && pyRes.runStatus === 0
          ? { kind: 'ok', value: { direct: parsed.direct, converted: parsed.converted } }
          : { kind: 'runtime_error', errorClass: 'PyRun', message: pyRes.compileOutput || pyRes.stderr },
    }),
    makeObservation({
      fixture: 'F09',
      target: 'py-store',
      phase: 'control',
      outcome:
        pyRes.compileOk && pyRes.runStatus === 0
          ? { kind: 'ok', value: parsed.ctrl }
          : { kind: 'runtime_error', errorClass: 'PyRun', message: pyRes.compileOutput || pyRes.stderr },
    }),
  ];
  const want = JSON.stringify(['z_first', 'a_second']);
  const ctrlOk = pyRes.compileOk && pyRes.runStatus === 0 && JSON.stringify(parsed.ctrl) === JSON.stringify(['a_first', 'z_second']);
  const directBad = JSON.stringify(parsed.direct) !== want;
  const convertedBad = JSON.stringify(parsed.converted) !== want;
  return {
    id: 'F09',
    severity: 'P1',
    owner: 'T5',
    gates: ['G3', 'G4'],
    status: 'fixed',
    title,
    controlPassed: ctrlOk,
    baselineBugObserved: false,
    acceptancePassed: ctrlOk && !directBad && !convertedBad,
    summary: `direct=${JSON.stringify(parsed.direct)}, converted=${JSON.stringify(parsed.converted)}, ctrl=${JSON.stringify(parsed.ctrl)}`,
    observations: obs,
  };
}

const F10_SERVER_SCRIPT = `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.op === 'hello') console.log(JSON.stringify({ ok: true, protocol: 1, name: 'f10-srv', capabilities: { hydrate: false, query: false, concurrency: false } }));
  else if (msg.op === 'init') console.log(JSON.stringify({ ok: true, driver: 'd1' }));
  else if (msg.op === 'apply') console.log(JSON.stringify({ ok: true, created: { Rec: ['db'] }, value: msg.action === 'echo_ctrl' ? 'hello' : 'db' }));
  else if (msg.op === 'teardown') { console.log(JSON.stringify({ ok: true })); process.exit(0); }
});
`;

async function runF10(): Promise<FindingExecutionResult> {
  return withTempDir('canon-f10-', async dir => {
    const scriptPath = join(dir, 'server.mjs');
    writeFileSync(scriptPath, F10_SERVER_SCRIPT, 'utf8');
    const adapter = createSubprocessSpecAdapter({ name: 'f10', command: [process.execPath, scriptPath] });
    const hBug = new HandleTable(),
      hCtrl = new HandleTable();
    const dBug = await adapter.init(
      {},
      { bind: (h, id) => hBug.bind(h, id), toReal: h => hBug.toReal(h), toSpec: (k, id) => hBug.toSpec(k, id) },
    );
    const dCtrl = await adapter.init(
      {},
      { bind: (h, id) => hCtrl.bind(h, id), toReal: h => hCtrl.toReal(h), toSpec: (k, id) => hCtrl.toSpec(k, id) },
    );
    try {
      const empty = { atoms: {}, entities: {}, state: {}, bounds: {}, nextEntityIds: {} };
      const bugStep = (await adapter.step(dBug, { action: 'echo_str', args: {} }, hBug.beginStep(empty).handles)) as { result: unknown };
      const ctrlStep = (await adapter.step(dCtrl, { action: 'echo_ctrl', args: {} }, hCtrl.beginStep(empty).handles)) as {
        result: unknown;
      };
      const obs: ObservationRecord[] = [
        makeObservation({
          fixture: 'F10',
          target: 'ts-protocol-adapter',
          phase: 'plain_string_matches_created_id',
          outcome: { kind: 'ok', value: bugStep.result },
        }),
        makeObservation({
          fixture: 'F10',
          target: 'ts-protocol-adapter',
          phase: 'control_unrelated_string',
          outcome: { kind: 'ok', value: ctrlStep.result },
        }),
      ];
      const controlPassed = ctrlStep.result === 'hello';
      return {
        id: 'F10',
        severity: 'P1',
        owner: 'T2',
        gates: ['G2', 'G5', 'G6'],
        status: 'fixed',
        title: 'Protocol adapter rewrites plain string matching created realId to entity handle',
        controlPassed,
        baselineBugObserved: false,
        acceptancePassed: controlPassed && bugStep.result === 'db',
        summary: `echoDb=${JSON.stringify(bugStep.result)}, ctrl=${JSON.stringify(ctrlStep.result)}`,
        observations: obs,
      };
    } finally {
      await adapter.teardown!(dBug);
      await adapter.teardown!(dCtrl);
    }
  });
}

export const STORE_PROTOCOL_FINDINGS: readonly FindingSpec[] = [
  {
    id: 'F06',
    severity: 'P1',
    owner: 'T5',
    gates: ['G3', 'G4'],
    status: 'fixed',
    title: 'TS StorePort named union field match reads positional args',
    run: runF06,
  },
  {
    id: 'F07',
    severity: 'P1',
    owner: 'T5',
    gates: ['G3', 'G4'],
    status: 'fixed',
    title: 'Python StorePort emits unparenthesized generator for enum set inter/diff',
    run: runF07,
  },
  {
    id: 'F08',
    severity: 'P1',
    owner: 'T5',
    gates: ['G3'],
    status: 'fixed',
    title: 'TS and Python StorePort emitters drop choose pre-effects leaving unbound variable',
    run: runF08,
  },
  {
    id: 'F09',
    severity: 'P1',
    owner: 'T5',
    gates: ['G3', 'G4'],
    status: 'fixed',
    title: 'Python StorePort to_list(to_set([...])) sorts enum alphabetically instead of declaration order',
    run: runF09,
  },
  {
    id: 'F10',
    severity: 'P1',
    owner: 'T2',
    gates: ['G2', 'G5', 'G6'],
    status: 'fixed',
    title: 'Protocol adapter rewrites plain string matching created realId to entity handle',
    run: runF10,
  },
];
