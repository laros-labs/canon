import type { CodecOptions } from '../../../src/core/config-codec.ts';
import { generatePythonPydanticCode } from '../../../src/targets/python/pydantic-emitter.ts';
import { generateTsAppCode } from '../../../src/targets/ts/app-emitter.ts';
import { generateTsZodCode } from '../../../src/targets/ts/zod-emitter.ts';
import { checkInlineSpec, makeObservation, runPyGeneratedModule, runTsGeneratedModule } from '../observation-runner.ts';
import type { FindingExecutionResult, FindingSpec, FindingStatus, GateId, ObservationRecord } from '../observation-types.ts';

function compileSpec(src: string, file: string) {
  const res = checkInlineSpec(src, file);
  if (res.program === null || res.errors.length > 0) return { ok: false as const, res };
  const area = res.program.areaOrder[res.program.areaOrder.length - 1]!;
  return { ok: true as const, res, area, program: res.program };
}

function makeWireResult(
  id: string,
  gates: readonly GateId[],
  title: string,
  controlPassed: boolean,
  baselineBugObserved: boolean,
  acceptancePassed: boolean,
  summary: string,
  observations: readonly ObservationRecord[],
  status: FindingStatus = 'open_baseline',
): FindingExecutionResult {
  return {
    id,
    severity: 'P1',
    owner: 'T4',
    gates,
    title,
    status,
    controlPassed,
    baselineBugObserved,
    acceptancePassed,
    summary,
    observations,
  };
}

function runF11(): FindingExecutionResult {
  const ctrl = checkInlineSpec(
    `canon 0.9\narea f11_ctrl\ntype U = | a { value: String } | b { value: Int }\n  codec with { union_style: "untagged_exclusive" }`,
    'f11_ctrl.canon',
  );
  const tsIso = checkInlineSpec(
    `canon 0.9\narea f11_ts\ntype U = | ts { value: Timestamp } | txt { value: String }\n  codec with { union_style: "untagged_exclusive", temporal: "iso_string" }`,
    'f11_ts.canon',
  );
  const decNum = checkInlineSpec(
    `canon 0.9\narea f11_dec\ntype U = | d { value: Decimal(10, 2) } | n { value: Int }\n  codec with { union_style: "untagged_exclusive", decimal: "number" }`,
    'f11_dec.canon',
  );
  const ctrlCodes = ctrl.errors.map(d => d.code);
  const tsCodes = tsIso.errors.map(d => d.code);
  const decCodes = decNum.errors.map(d => d.code);
  const controlPassed = ctrl.errors.length === 0;
  const tsHasE312 = tsCodes.includes('E312');
  const decHasE312 = decCodes.includes('E312');
  const obs = (phase: string, r: typeof ctrl) =>
    makeObservation({
      fixture: 'F11',
      target: 'core-checker',
      phase,
      outcome:
        r.errors.length === 0
          ? { kind: 'ok', value: 'accepted' }
          : { kind: 'diagnostic', codes: r.errors.map(d => d.code), message: r.errors[0]!.message },
    });
  return makeWireResult(
    'F11',
    ['G5'],
    'Untagged named union ignores owner codec for Timestamp/Decimal fields (misses E312)',
    controlPassed,
    !tsHasE312 || !decHasE312,
    controlPassed && tsHasE312 && decHasE312,
    `control=${ctrlCodes.join(',') || 'ok'}; ts_iso=[${tsCodes.join(',') || 'accepted'}]; dec_num=[${decCodes.join(',') || 'accepted'}]`,
    [obs('control_disjoint', ctrl), obs('bug_ts_iso_vs_string', tsIso), obs('bug_dec_num_vs_int', decNum)],
    'fixed',
  );
}

function runF12(): FindingExecutionResult {
  const ctrlC = compileSpec(`canon 0.9\narea f12_ctrl\npub type Price = | price(Decimal(10, 2)) | empty`, 'f12_ctrl.canon');
  const bugC = compileSpec(
    `canon 0.9\narea f12_bug\npub type Price = | price(Decimal(10, 2)) | empty\n  codec with { tag_field: "kind", variants: { price: { tag: "price", fields: ["amount"] } } }`,
    'f12_bug.canon',
  );
  const e315Check = checkInlineSpec(
    `canon 0.9\narea f12_e315\npub type Price = | price(Decimal(10, 2)) | empty\n  codec with { tag_field: "kind", variants: { price: { tag: "price", fields: ["kind"] } } }`,
    'f12_e315.canon',
  );
  const e315Codes = e315Check.errors.map(d => d.code);

  let controlPassed = false;
  let ctrlDetail = 'compile_failed';
  if (ctrlC.ok) {
    const code = generateTsZodCode({ area: ctrlC.area, program: ctrlC.program });
    const run = runTsGeneratedModule(
      { 'f12_ctrl.zod.canon.ts': code },
      `import { PriceCodec } from './f12_ctrl.zod.canon.ts';\nconst enc = PriceCodec.encode(PriceCodec.decode({ kind: "price", args: ["1.00"] }));\nconsole.log(JSON.stringify({ enc }));`,
      { linkZod: true },
    );
    const enc = (run.parsed as { enc?: { kind?: string; args?: string[] } } | undefined)?.enc;
    controlPassed = run.tscOk && run.runStatus === 0 && enc?.kind === 'price' && enc?.args?.[0] === '1.00';
    ctrlDetail = controlPassed ? 'ok' : `tsc=${run.tscOk} ${(run.tscOutput || run.stderr).slice(0, 120)}`;
  }

  let codecBug = false;
  let bugDetail = 'compile_failed';
  if (bugC.ok) {
    const code = generateTsZodCode({ area: bugC.area, program: bugC.program });
    const run = runTsGeneratedModule(
      { 'f12_bug.zod.canon.ts': code },
      `import { PriceCodec } from './f12_bug.zod.canon.ts';\ntry { const enc = PriceCodec.encode(PriceCodec.decode({ kind: "price", amount: "1.00" })); console.log(JSON.stringify({ ok: true, enc })); } catch (e) { console.log(JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e) })); }`,
      { linkZod: true },
    );
    const p = run.parsed as { ok?: boolean; enc?: { kind?: string; amount?: string }; error?: string } | undefined;
    codecBug = !(run.tscOk && run.runStatus === 0 && p?.ok === true && p.enc?.kind === 'price' && p.enc?.amount === '1.00');
    bugDetail = `tsc=${run.tscOk} ok=${String(p?.ok)} readsArgs=${String(code.includes('.args'))} err=${(p?.error ?? run.tscOutput ?? run.stderr).slice(0, 120)}`;
  }

  const e315Missing = !e315Codes.includes('E315');
  return makeWireResult(
    'F12',
    ['G5'],
    'Positional variant renamed payload field ignored by TS Zod codec and E315 check',
    controlPassed,
    codecBug || e315Missing,
    controlPassed && !codecBug && !e315Missing,
    `control=${ctrlDetail}; renamedCodecBug=${codecBug} (${bugDetail}); e315=[${e315Codes.join(',') || 'missing'}]`,
    [
      makeObservation({
        fixture: 'F12',
        target: 'ts-zod',
        phase: 'control_default_positional',
        outcome: controlPassed
          ? { kind: 'ok', value: ctrlDetail }
          : { kind: 'runtime_error', errorClass: 'ControlFailed', message: ctrlDetail },
      }),
      makeObservation({
        fixture: 'F12',
        target: 'ts-zod',
        phase: 'bug_renamed_payload_codec',
        outcome: codecBug ? { kind: 'runtime_error', errorClass: 'CodecMismatch', message: bugDetail } : { kind: 'ok', value: bugDetail },
      }),
      makeObservation({
        fixture: 'F12',
        target: 'core-checker',
        phase: 'bug_positional_e315',
        outcome: e315Missing
          ? { kind: 'ok', value: 'accepted_without_E315' }
          : { kind: 'diagnostic', codes: e315Codes, message: e315Check.errors[0]!.message },
      }),
    ],
    'fixed',
  );
}

function runF13(): FindingExecutionResult {
  const ctrlC = compileSpec(`canon 0.9\narea f13_ctrl\npub record Box { items: List<Decimal(10, 2)> }`, 'f13_ctrl.canon');
  const bugC = compileSpec(`canon 0.9\narea f13_bug\npub record Box { items: List<(Decimal(10, 2), Int)> }`, 'f13_bug.canon');
  let controlPassed = false;
  let ctrlOut = 'compile_failed';
  if (ctrlC.ok) {
    const code = generateTsZodCode({ area: ctrlC.area, program: ctrlC.program });
    const run = runTsGeneratedModule(
      { 'f13_ctrl.zod.canon.ts': code },
      `import { BoxCodec } from './f13_ctrl.zod.canon.ts';\nconsole.log(JSON.stringify({ enc: BoxCodec.encode(BoxCodec.decode({ items: ["1.25"] })) }));`,
      { linkZod: true },
    );
    const enc = (run.parsed as { enc?: { items?: string[] } } | undefined)?.enc;
    controlPassed = run.tscOk && run.runStatus === 0 && enc?.items?.[0] === '1.25';
    ctrlOut = controlPassed ? 'ok' : `tsc=${run.tscOk} ${run.tscOutput.slice(0, 140)}`;
  }

  let baselineBugObserved = false;
  let bugOut = 'compile_failed';
  if (bugC.ok) {
    const code = generateTsZodCode({ area: bugC.area, program: bugC.program });
    const run = runTsGeneratedModule(
      { 'f13_bug.zod.canon.ts': code },
      `import { BoxCodec } from './f13_bug.zod.canon.ts';\nconsole.log(JSON.stringify({ enc: BoxCodec.encode(BoxCodec.decode({ items: [["1.25", 7]] })) }));`,
      { linkZod: true },
    );
    const enc = (run.parsed as { enc?: { items?: [string, number][] } } | undefined)?.enc;
    const rtOk = run.runStatus === 0 && enc?.items?.[0]?.[0] === '1.25' && enc?.items?.[0]?.[1] === 7;
    baselineBugObserved = !run.tscOk || !rtOk;
    bugOut = `tscOk=${run.tscOk} rtOk=${rtOk} ${run.tscOutput.slice(0, 180)}`;
  }

  return makeWireResult(
    'F13',
    ['G5'],
    'List<(Decimal(10, 2), Int)> emits duplicate readonly modifier failing strict tsc',
    controlPassed,
    baselineBugObserved,
    controlPassed && !baselineBugObserved,
    `control=${ctrlOut}; bug=${bugOut}`,
    [
      makeObservation({
        fixture: 'F13',
        target: 'ts-zod',
        phase: 'control_flat_list',
        outcome: controlPassed ? { kind: 'ok', value: ctrlOut } : { kind: 'compile_error', tool: 'tsc', stderr: ctrlOut },
      }),
      makeObservation({
        fixture: 'F13',
        target: 'ts-zod',
        phase: 'bug_list_of_tuples',
        outcome: baselineBugObserved ? { kind: 'compile_error', tool: 'tsc', stderr: bugOut } : { kind: 'ok', value: bugOut },
      }),
    ],
    'fixed',
  );
}

function runF14(): FindingExecutionResult {
  const c = compileSpec(`canon 0.9\narea f14_map\npub record Holder { m: Map<String, Int> }`, 'f14_map.canon');
  if (!c.ok) {
    return makeWireResult(
      'F14',
      ['G5'],
      'TS Zod Map decoder silently accepts duplicate wire keys',
      false,
      false,
      false,
      `spec check failed: ${c.res.errors.map(e => e.code).join(',')}`,
      [],
      'fixed',
    );
  }
  const code = generateTsZodCode({ area: c.area, program: c.program });
  const run = runTsGeneratedModule(
    { 'f14_map.zod.canon.ts': code },
    `import { HolderCodec } from './f14_map.zod.canon.ts';
const ctrl = HolderCodec.decode({ m: [["a", 1], ["b", 2]] });
let dupAccepted = false; let dupSize = -1; let dupVal: unknown; let dupErr = "";
try { const dup = HolderCodec.decode({ m: [["a", 1], ["a", 2]] }); dupAccepted = true; dupSize = dup.m.size; dupVal = dup.m.get("a"); }
catch (e) { dupErr = e instanceof Error ? e.message : String(e); }
console.log(JSON.stringify({ ctrlSize: ctrl.m.size, dupAccepted, dupSize, dupVal, dupErr }));`,
    { linkZod: true },
  );
  const p = run.parsed as { ctrlSize?: number; dupAccepted?: boolean; dupSize?: number; dupVal?: number; dupErr?: string } | undefined;
  const controlPassed = run.tscOk && run.runStatus === 0 && p?.ctrlSize === 2;
  const baselineBugObserved = run.tscOk && run.runStatus === 0 && p?.dupAccepted === true;
  return makeWireResult(
    'F14',
    ['G5'],
    'TS Zod Map decoder silently accepts duplicate wire keys',
    controlPassed,
    baselineBugObserved,
    controlPassed && p?.dupAccepted === false,
    `ctrlSize=${String(p?.ctrlSize)} dupAccepted=${String(p?.dupAccepted)} dupSize=${String(p?.dupSize)} dupVal=${String(p?.dupVal)}`,
    [
      makeObservation({
        fixture: 'F14',
        target: 'ts-zod',
        phase: 'control_distinct_keys',
        outcome: controlPassed
          ? { kind: 'ok', value: { size: p?.ctrlSize } }
          : { kind: 'runtime_error', errorClass: 'ControlFailed', message: run.tscOutput || run.stderr },
      }),
      makeObservation({
        fixture: 'F14',
        target: 'ts-zod',
        phase: 'bug_duplicate_key',
        outcome: p?.dupAccepted
          ? { kind: 'ok', value: { size: p.dupSize, a: p.dupVal } }
          : { kind: 'refusal', code: 'DUPLICATE_MAP_KEY', message: p?.dupErr ?? 'rejected' },
      }),
    ],
    'fixed',
  );
}

function runF15(): FindingExecutionResult {
  const ctrlC = compileSpec(`canon 0.9\narea f15_ctrl\npub type U = | item { count: Int = 3 }`, 'f15_ctrl.canon');
  const bugC = compileSpec(`canon 0.9\narea f15_bug\npub type U = | item { count: Int = len("abc") }`, 'f15_bug.canon');
  let controlPassed = false;
  let ctrlDetail = 'compile_failed';
  if (ctrlC.ok) {
    const zCode = generateTsZodCode({ area: ctrlC.area, program: ctrlC.program });
    const run = runTsGeneratedModule(
      { 'f15_ctrl.zod.canon.ts': zCode },
      `import { UWireSchema } from './f15_ctrl.zod.canon.ts';\nconsole.log(JSON.stringify({ count: UWireSchema.parse({ tag: "item" }).count }));`,
      { linkZod: true },
    );
    controlPassed = run.tscOk && run.runStatus === 0 && (run.parsed as { count?: number } | undefined)?.count === 3;
    ctrlDetail = controlPassed ? 'ok(3)' : `tsc=${run.tscOk} ${(run.tscOutput || run.stderr).slice(0, 120)}`;
  }

  const failures: string[] = [];
  if (bugC.ok) {
    const targets: readonly (readonly [string, () => string])[] = [
      ['ts-zod', () => generateTsZodCode({ area: bugC.area, program: bugC.program })],
      ['ts-app', () => generateTsAppCode(bugC.area, bugC.program)],
      ['py-pydantic', () => generatePythonPydanticCode({ area: bugC.area, program: bugC.program })],
    ];
    for (const [label, fn] of targets) {
      try {
        const out = fn();
        if (label === 'ts-zod') {
          const r = runTsGeneratedModule(
            { 'f15_bug.zod.canon.ts': out },
            `import { UWireSchema } from './f15_bug.zod.canon.ts'; console.log(JSON.stringify({ count: UWireSchema.parse({ tag: "item" }).count }));`,
            { linkZod: true },
          );
          if (!r.tscOk || r.runStatus !== 0 || (r.parsed as { count?: number } | undefined)?.count !== 3) {
            failures.push(`${label}:runtime(${r.tscOutput || r.stderr})`.slice(0, 100));
          }
        }
      } catch (e) {
        failures.push(`${label}:throw(${e instanceof Error ? e.message : String(e)})`);
      }
    }
  } else {
    failures.push(`check:${bugC.res.errors.map(e => e.code).join(',')}`);
  }
  const baselineBugObserved = failures.length > 0;
  return makeWireResult(
    'F15',
    ['G7'],
    'Named union default len("abc") fails to materialize 3 across targets',
    controlPassed,
    baselineBugObserved,
    controlPassed && !baselineBugObserved,
    `control=${ctrlDetail}; failures=${failures.join(' | ') || 'none'}`,
    [
      makeObservation({
        fixture: 'F15',
        target: 'ts-zod',
        phase: 'control_literal_default',
        outcome: controlPassed ? { kind: 'ok', value: 3 } : { kind: 'runtime_error', errorClass: 'ControlFailed', message: ctrlDetail },
      }),
      makeObservation({
        fixture: 'F15',
        target: 'multi-target',
        phase: 'bug_len_default',
        outcome: baselineBugObserved ? { kind: 'compile_error', tool: 'codegen', stderr: failures.join(' | ') } : { kind: 'ok', value: 3 },
      }),
    ],
    'fixed',
  );
}

function runF16(): FindingExecutionResult {
  const ctrlC = compileSpec(`canon 0.9\narea f16_ctrl\npub record Window { span: Interval<Int> }`, 'f16_ctrl.canon');
  const bugC = compileSpec(
    `canon 0.9\narea f16_bug\npub record Window { span: Interval<Duration> }\n  codec with { temporal: "iso_string" }`,
    'f16_bug.canon',
  );
  let controlPassed = false;
  let ctrlDetail = 'compile_failed';
  if (ctrlC.ok) {
    const code = generateTsAppCode(ctrlC.area, ctrlC.program);
    const run = runTsGeneratedModule(
      { 'f16_ctrl.canon.ts': code },
      `import { decodeWindow } from './f16_ctrl.canon.ts';\nconsole.log(JSON.stringify({ ok: decodeWindow({ span: { start: 2, end: 10 } }).ok, bad: decodeWindow({ span: { start: 10, end: 2 } }).ok }));`,
      { linkZod: false },
    );
    const p = run.parsed as { ok?: boolean; bad?: boolean } | undefined;
    controlPassed = run.tscOk && run.runStatus === 0 && p?.ok === true && p?.bad === false;
    ctrlDetail = controlPassed ? 'ok' : `tsc=${run.tscOk} p=${JSON.stringify(p)} ${(run.tscOutput || run.stderr).slice(0, 100)}`;
  }

  let baselineBugObserved = false;
  let bugDetail = 'compile_failed';
  if (bugC.ok) {
    const codec: CodecOptions = { temporal: 'iso_string' };
    const code = generateTsAppCode(bugC.area, bugC.program, codec);
    const hasLexCmp = code.includes('compareCodePoints(String(a), String(b))');
    const run = runTsGeneratedModule(
      { 'f16_bug.canon.ts': code },
      `import { decodeWindow } from './f16_bug.canon.ts';\nconsole.log(JSON.stringify({ ok: decodeWindow({ span: { start: "PT2H", end: "PT10H" } }).ok, bad: decodeWindow({ span: { start: "PT10H", end: "PT2H" } }).ok }));`,
      { linkZod: false },
    );
    const p = run.parsed as { ok?: boolean; bad?: boolean } | undefined;
    baselineBugObserved = !run.tscOk || p?.ok !== true || p?.bad !== false || hasLexCmp;
    bugDetail = `tsc=${run.tscOk} PT2H..PT10H=${String(p?.ok)} PT10H..PT2H=${String(p?.bad)} hasLexCmp=${String(hasLexCmp)}`;
  }

  return makeWireResult(
    'F16',
    ['G5'],
    'TS app ISO duration interval comparator orders lexicographically (PT2H > PT10H)',
    controlPassed,
    baselineBugObserved,
    controlPassed && !baselineBugObserved,
    `control=${ctrlDetail}; bug=${bugDetail}`,
    [
      makeObservation({
        fixture: 'F16',
        target: 'ts-app',
        phase: 'control_int_interval',
        outcome: controlPassed
          ? { kind: 'ok', value: ctrlDetail }
          : { kind: 'runtime_error', errorClass: 'ControlFailed', message: ctrlDetail },
      }),
      makeObservation({
        fixture: 'F16',
        target: 'ts-app',
        phase: 'bug_iso_duration_interval',
        outcome: baselineBugObserved
          ? { kind: 'runtime_error', errorClass: 'IntervalOrderingBug', message: bugDetail }
          : { kind: 'ok', value: bugDetail },
      }),
    ],
    'fixed',
  );
}

function runF17(): FindingExecutionResult {
  const c = compileSpec(
    `canon 0.9\narea f17_ts\npub record Window { span: Interval<Timestamp> }\n  codec with { temporal: "iso_string" }`,
    'f17_ts.canon',
  );
  if (!c.ok) {
    return makeWireResult(
      'F17',
      ['G5'],
      'Python Pydantic mixed offset-free and UTC timestamp interval leaks TypeError',
      false,
      false,
      false,
      `spec check failed: ${c.res.errors.map(e => e.code).join(',')}`,
      [],
      'fixed',
    );
  }
  const pyCode = generatePythonPydanticCode({ area: c.area, program: c.program });
  const driver = `import json
from pydantic import ValidationError
from f17_ts import Window
out = {}
try:
    Window.model_validate({"span": {"start": "2025-01-01T00:00:00Z", "end": "2025-01-01T01:00:00Z"}})
    out["ctrl"] = "ok"
except Exception as e:
    out["ctrl"] = f"{type(e).__name__}: {e}"
try:
    Window.model_validate({"span": {"start": "2025-01-01T00:00:00", "end": "2025-01-01T01:00:00Z"}})
    out["mixed"] = "accepted"
except ValidationError:
    out["mixed"] = "ValidationError"
except Exception as e:
    out["mixed"] = f"{type(e).__name__}: {e}"
print(json.dumps(out))`;
  const run = runPyGeneratedModule({ 'f17_ts.py': pyCode }, driver, { requireModules: ['pydantic'] });
  const p = run.parsed as { ctrl?: string; mixed?: string } | undefined;
  const controlPassed = run.compileOk && run.runStatus === 0 && p?.ctrl === 'ok';
  const leakedTypeError = typeof p?.mixed === 'string' && p.mixed.startsWith('TypeError:');
  return makeWireResult(
    'F17',
    ['G5'],
    'Python Pydantic mixed offset-free and UTC timestamp interval leaks TypeError',
    controlPassed,
    run.compileOk && run.runStatus === 0 && leakedTypeError,
    controlPassed && p?.mixed === 'ValidationError',
    `ctrl=${String(p?.ctrl)} mixed=${String(p?.mixed)}`,
    [
      makeObservation({
        fixture: 'F17',
        target: 'python-pydantic',
        phase: 'control_utc_bounds',
        outcome: controlPassed
          ? { kind: 'ok', value: p?.ctrl }
          : { kind: 'runtime_error', errorClass: 'ControlFailed', message: p?.ctrl ?? run.stderr },
      }),
      makeObservation({
        fixture: 'F17',
        target: 'python-pydantic',
        phase: 'bug_naive_vs_utc_bounds',
        outcome: leakedTypeError
          ? { kind: 'runtime_error', errorClass: 'TypeError', message: p!.mixed! }
          : p?.mixed === 'ValidationError'
            ? { kind: 'refusal', code: 'ValidationError', message: 'ValidationError' }
            : { kind: 'ok', value: p?.mixed },
      }),
    ],
    'fixed',
  );
}

export const WIRE_FINDINGS: readonly FindingSpec[] = [
  {
    id: 'F11',
    severity: 'P1',
    owner: 'T4',
    gates: ['G5'],
    title: 'Untagged named union ignores owner codec for Timestamp/Decimal fields',
    status: 'fixed',
    run: runF11,
  },
  {
    id: 'F12',
    severity: 'P1',
    owner: 'T4',
    gates: ['G5'],
    title: 'Positional variant renamed payload field ignored by TS Zod codec and E315 check',
    status: 'fixed',
    run: runF12,
  },
  {
    id: 'F13',
    severity: 'P1',
    owner: 'T4',
    gates: ['G5'],
    title: 'List<(Decimal(10, 2), Int)> emits duplicate readonly modifier failing strict tsc',
    status: 'fixed',
    run: runF13,
  },
  {
    id: 'F14',
    severity: 'P1',
    owner: 'T4',
    gates: ['G5'],
    title: 'TS Zod Map decoder silently accepts duplicate wire keys',
    status: 'fixed',
    run: runF14,
  },
  {
    id: 'F15',
    severity: 'P1',
    owner: 'T4',
    gates: ['G7'],
    title: 'Named union default len("abc") fails to materialize 3 across targets',
    status: 'fixed',
    run: runF15,
  },
  {
    id: 'F16',
    severity: 'P1',
    owner: 'T4',
    gates: ['G5'],
    title: 'TS app ISO duration interval comparator orders lexicographically',
    status: 'fixed',
    run: runF16,
  },
  {
    id: 'F17',
    severity: 'P1',
    owner: 'T4',
    gates: ['G5'],
    title: 'Python Pydantic mixed offset-free and UTC timestamp interval leaks TypeError',
    status: 'fixed',
    run: runF17,
  },
];
