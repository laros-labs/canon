import { createRuntimeInitialState } from '../../../src/core/runtime/state.ts';
import { runRuntimeAction } from '../../../src/core/runtime/step.ts';
import { lowerProgram } from '../../../src/core/ir/lower.ts';
import { stripGhostIr } from '../../../src/core/ir/strip-ghost.ts';
import { evaluateTransplantedLawWitnessRepro, makeZeroReproSpan } from '../../../src/core/task/repro.ts';
import { tsStoreEmitter } from '../../../src/targets/ts/index.ts';
import { createSubprocessSpecAdapter } from '../../../src/targets/ts/protocol-adapter.ts';
import { HandleTable, type EntityHandle } from '../../../src/core/adapter.ts';
import type { CoverageWitnessFile } from '../../../src/core/runtime/coverage-witness.ts';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import {
  checkInlineSpec,
  makeObservation,
  runCoreRule,
  runTsGeneratedModule,
  validateDecimalDomain,
  withTempDir,
} from '../observation-runner.ts';
import {
  isTaggedDecimal,
  tagBigInt,
  tagDecimal,
  type FindingExecutionResult,
  type FindingSpec,
  type ObservationRecord,
} from '../observation-types.ts';

function emitRecord(files: readonly { readonly path: string; readonly content: string }[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of files) out[f.path] = f.content;
  return out;
}

const F01_SPEC = `
canon 0.9
area f01_ghost_cond
entity Rec bound 8 {
  key id: String
}
state {
  var total: Int = 0
  ghost var secret: Int = 0
}
pub action bump_bug(v: Int) -> Int
  because "Ghost branch condition calls effectful next_seq on real state."
{
  if next_seq(state.total) > 0 {
    state.secret := v
  }
  return next(state.total)
}
pub action bump_ctrl(v: Int) -> Int
  because "Control: non-effectful ghost branch leaves real next_seq intact."
{
  let n = next_seq(state.total)
  if v > 0 {
    state.secret := v
  }
  return next(state.total)
}
`;

async function runF01(): Promise<FindingExecutionResult> {
  const obs: ObservationRecord[] = [];
  const checked = checkInlineSpec(F01_SPEC, 'f01_ghost_cond.canon');
  if (checked.program === null || checked.errors.length > 0) {
    const msg = checked.errors.map(d => `${d.code}: ${d.message}`).join('; ');
    return {
      id: 'F01',
      severity: 'P0',
      owner: 'T3',
      gates: ['G3'],
      status: 'open_baseline',
      title: 'Effectful condition inside ghost branch erased by stripGhostIr',
      controlPassed: false,
      baselineBugObserved: false,
      acceptancePassed: false,
      summary: `Spec check failed unexpectedly: ${msg}`,
      observations: obs,
      error: msg,
    };
  }
  const area = checked.program.areas.get('f01_ghost_cond')!;
  const init = createRuntimeInitialState(area, checked.program);
  if ('error' in init) throw new Error(init.error.message);
  const coreBug = runRuntimeAction(
    area.callables.get('bump_bug') as Extract<ReturnType<typeof area.callables.get>, { kind: 'action' }>,
    [{ kind: 'int', value: 42n }],
    init.state,
    area,
    checked.program,
  );
  const coreCtrl = runRuntimeAction(
    area.callables.get('bump_ctrl') as Extract<ReturnType<typeof area.callables.get>, { kind: 'action' }>,
    [{ kind: 'int', value: 42n }],
    init.state,
    area,
    checked.program,
  );
  const coreBugVal = coreBug.status === 'ok' && coreBug.value?.kind === 'int' ? coreBug.value.value : null;
  const coreCtrlVal = coreCtrl.status === 'ok' && coreCtrl.value?.kind === 'int' ? coreCtrl.value.value : null;
  obs.push(
    makeObservation({
      fixture: 'F01',
      target: 'core',
      phase: 'bug',
      outcome:
        coreBugVal !== null
          ? { kind: 'ok', value: tagBigInt(coreBugVal) }
          : { kind: 'runtime_error', errorClass: 'CoreAction', message: coreBug.status },
    }),
  );
  obs.push(
    makeObservation({
      fixture: 'F01',
      target: 'core',
      phase: 'control',
      outcome:
        coreCtrlVal !== null
          ? { kind: 'ok', value: tagBigInt(coreCtrlVal) }
          : { kind: 'runtime_error', errorClass: 'CoreAction', message: coreCtrl.status },
    }),
  );

  const stripped = stripGhostIr(lowerProgram(checked.program)).areas.get('f01_ghost_cond')!;
  const strippedBugEffects = stripped.actions.find(a => a.name === 'bump_bug')?.effects.length ?? -1;
  const files = emitRecord(tsStoreEmitter.emitProgram!(checked.program, { defaultOutDir: 'gen' }));
  const driver = `
import { InMemoryF01GhostCondStorePort } from './gen/f01_ghost_cond.inmemory.canon.ts';
import { bumpBug, bumpCtrl } from './gen/f01_ghost_cond.commands.canon.ts';
const s1 = new InMemoryF01GhostCondStorePort();
const bugRes = await bumpBug(s1, 42n);
const s2 = new InMemoryF01GhostCondStorePort();
const ctrlRes = await bumpCtrl(s2, 42n);
console.log(JSON.stringify({ bug: String(bugRes), ctrl: String(ctrlRes) }));
`;
  const tsRes = runTsGeneratedModule(files, driver, { checkDeclarations: true });
  const parsed = (tsRes.parsed ?? {}) as { bug?: string; ctrl?: string };
  obs.push(
    makeObservation({
      fixture: 'F01',
      target: 'ts-store',
      phase: 'bug',
      outcome:
        tsRes.runStatus === 0 && parsed.bug !== undefined
          ? { kind: 'ok', value: tagBigInt(BigInt(parsed.bug)) }
          : { kind: 'runtime_error', errorClass: 'TsRun', message: tsRes.stderr || tsRes.tscOutput },
      stateDelta: [{ strippedBugEffects }],
    }),
  );
  obs.push(
    makeObservation({
      fixture: 'F01',
      target: 'ts-store',
      phase: 'control',
      outcome:
        tsRes.runStatus === 0 && parsed.ctrl !== undefined
          ? { kind: 'ok', value: tagBigInt(BigInt(parsed.ctrl)) }
          : { kind: 'runtime_error', errorClass: 'TsRun', message: tsRes.stderr || tsRes.tscOutput },
    }),
  );

  const controlPassed = coreCtrlVal === 1n && tsRes.tscOk && tsRes.runStatus === 0 && parsed.ctrl === '1';
  const baselineBugObserved = coreBugVal === 1n && tsRes.runStatus === 0 && parsed.bug === '0' && strippedBugEffects === 0;
  const acceptancePassed = controlPassed && coreBugVal === 1n && parsed.bug === '1';
  return {
    id: 'F01',
    severity: 'P0',
    owner: 'T3',
    gates: ['G3'],
    status: 'open_baseline',
    title: 'Effectful condition inside ghost branch erased by stripGhostIr',
    controlPassed,
    baselineBugObserved,
    acceptancePassed,
    summary: `core=${String(coreBugVal)}, ts-store=${String(parsed.bug)}, strippedBugEffects=${strippedBugEffects}, ctrl(core/ts)=${String(coreCtrlVal)}/${String(parsed.ctrl)}`,
    observations: obs,
  };
}

const F02_SERVER_SCRIPT = `
import readline from 'node:readline';
const mode = process.env.F02_MODE || 'order1';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.op === 'hello') {
    console.log(JSON.stringify({ ok: true, protocol: 1, name: 'f02-srv', capabilities: { hydrate: true, query: false, concurrency: false } }));
  } else if (msg.op === 'hydrate') {
    const bound = mode === 'ctrl'
      ? { 'Rec#1': 'db', 'Other#1': 'db' }
      : { 'Rec#1': 'db' };
    console.log(JSON.stringify({ ok: true, driver: 'd1', boundEntities: bound }));
  } else if (msg.op === 'project') {
    const entities = mode === 'ctrl'
      ? { Rec: { db: { v: 1 } }, Other: { db: { v: 2 } } }
      : mode === 'unknown'
        ? { Rec: { unknown_id: { v: 9 } } }
        : mode === 'order2'
          ? { Rec: { 'Rec#1': { v: 2 }, db: { v: 1 } } }
          : { Rec: { db: { v: 1 }, 'Rec#1': { v: 2 } } };
    console.log(JSON.stringify({ ok: true, state: { entities, state: {} } }));
  } else if (msg.op === 'teardown') {
    console.log(JSON.stringify({ ok: true }));
    process.exit(0);
  }
});
`;

async function runF02Mode(
  scriptPath: string,
  mode: string,
): Promise<{ ok: boolean; error?: string; rows?: Record<string, Record<string, unknown>> }> {
  const adapter = createSubprocessSpecAdapter({
    name: `f02-${mode}`,
    command: [process.execPath, scriptPath],
    env: { ...process.env, F02_MODE: mode },
  });
  const handles = new HandleTable();
  const driver = await adapter.hydrate!(
    { atoms: {}, entities: {}, state: {}, bounds: {}, nextEntityIds: {} },
    { bind: (h, id) => handles.bind(h, id), toReal: h => handles.toReal(h), toSpec: (k, id) => handles.toSpec(k, id) },
  );
  try {
    const proj = await adapter.project!(driver, handles.asQueryHandles());
    const rows: Record<string, Record<string, unknown>> = {};
    for (const [k, m] of Object.entries(proj.entities)) {
      rows[k] = Object.fromEntries([...m.entries()]);
    }
    return { ok: true, rows };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    await adapter.teardown!(driver);
  }
}

async function runF02(): Promise<FindingExecutionResult> {
  return withTempDir('canon-f02-', async dir => {
    const scriptPath = join(dir, 'server.mjs');
    writeFileSync(scriptPath, F02_SERVER_SCRIPT, 'utf8');
    const [order1, order2, unknown, ctrl] = await Promise.all([
      runF02Mode(scriptPath, 'order1'),
      runF02Mode(scriptPath, 'order2'),
      runF02Mode(scriptPath, 'unknown'),
      runF02Mode(scriptPath, 'ctrl'),
    ]);
    const obs: ObservationRecord[] = [
      makeObservation({
        fixture: 'F02',
        target: 'ts-protocol-adapter',
        phase: 'order1_db_then_handle',
        outcome: order1.ok
          ? { kind: 'ok', value: order1.rows }
          : { kind: 'runtime_error', errorClass: 'ProjectReject', message: order1.error! },
      }),
      makeObservation({
        fixture: 'F02',
        target: 'ts-protocol-adapter',
        phase: 'order2_handle_then_db',
        outcome: order2.ok
          ? { kind: 'ok', value: order2.rows }
          : { kind: 'runtime_error', errorClass: 'ProjectReject', message: order2.error! },
      }),
      makeObservation({
        fixture: 'F02',
        target: 'ts-protocol-adapter',
        phase: 'unknown_id',
        outcome: unknown.ok
          ? { kind: 'ok', value: unknown.rows }
          : { kind: 'runtime_error', errorClass: 'ProjectReject', message: unknown.error! },
      }),
      makeObservation({
        fixture: 'F02',
        target: 'ts-protocol-adapter',
        phase: 'control_distinct_kinds',
        outcome: ctrl.ok ? { kind: 'ok', value: ctrl.rows } : { kind: 'runtime_error', errorClass: 'ProjectReject', message: ctrl.error! },
      }),
    ];
    const ctrlOk =
      ctrl.ok &&
      (ctrl.rows?.Rec?.['Rec#1' as EntityHandle] as { v?: number } | undefined)?.v === 1 &&
      (ctrl.rows?.Other?.['Other#1' as EntityHandle] as { v?: number } | undefined)?.v === 2;
    const unknownRejected = !unknown.ok;
    const controlPassed = ctrlOk && unknownRejected;
    const o1Rec = order1.rows?.Rec?.['Rec#1' as EntityHandle] as { v?: number } | undefined;
    const o2Rec = order2.rows?.Rec?.['Rec#1' as EntityHandle] as { v?: number } | undefined;
    const baselineBugObserved = order1.ok && order2.ok && o1Rec?.v === 2 && o2Rec?.v === 1;
    const acceptancePassed = controlPassed && !order1.ok && !order2.ok;
    return {
      id: 'F02',
      severity: 'P0',
      owner: 'T2',
      gates: ['G2', 'G6'],
      status: 'open_baseline',
      title: 'Protocol adapter silently collides mapped DB ID and canonical handle key on project()',
      controlPassed,
      baselineBugObserved,
      acceptancePassed,
      summary: `order1.ok=${order1.ok}(v=${String(o1Rec?.v)}), order2.ok=${order2.ok}(v=${String(o2Rec?.v)}), unknownRejected=${unknownRejected}, ctrlOk=${ctrlOk}`,
      observations: obs,
    };
  });
}

const F03_BASE_SPEC = `
canon 0.9
area f03_repro
rule eligible(x: Int) -> Bool because "Antecedent." = x > 0
rule good(x: Int) -> Bool because "Consequent." = x > 10
law eligible_good [pure] because "Eligible implies good." {
  for any x: Int: eligible(x) implies good(x)
}
`;

const F03_HEAD_GUARD_LOST = `
canon 0.9
area f03_repro
rule eligible(x: Int) -> Bool because "Narrowed antecedent." = x > 10
rule good(x: Int) -> Bool because "Consequent." = x > 10
law eligible_good [pure] because "Eligible implies good." {
  for any x: Int: eligible(x) implies good(x)
}
`;

const F03_HEAD_FIXED_CTRL = `
canon 0.9
area f03_repro
rule eligible(x: Int) -> Bool because "Antecedent." = x > 0
rule good(x: Int) -> Bool because "Fixed consequent." = x > 0
law eligible_good [pure] because "Eligible implies good." {
  for any x: Int: eligible(x) implies good(x)
}
`;

async function runF03(): Promise<FindingExecutionResult> {
  const headBad = checkInlineSpec(F03_HEAD_GUARD_LOST, 'f03_repro.canon');
  const headCtrl = checkInlineSpec(F03_HEAD_FIXED_CTRL, 'f03_repro.canon');
  if (headBad.program === null || headCtrl.program === null) {
    throw new Error(`F03 spec failed: ${[...headBad.errors, ...headCtrl.errors].map(d => d.message).join('; ')}`);
  }
  const witness: CoverageWitnessFile = {
    version: 1,
    kind: 'failure',
    obligationId: 'f03_repro::eligible_good',
    area: 'f03_repro',
    law: 'eligible_good',
    mode: 'pure',
    stateOrigin: 'constructed',
    guardFingerprint: 'eligible(x)',
    seed: 1,
    pureArgs: [5],
  };
  const entry = {
    kind: 'law' as const,
    area: 'f03_repro',
    lawName: 'eligible_good',
    witnessPath: 'w.json',
    target: { kind: 'spec' as const },
    span: makeZeroReproSpan(),
  };
  const baseFiles = [{ path: 'f03_repro.canon', content: F03_BASE_SPEC }];
  const bugRes = evaluateTransplantedLawWitnessRepro({
    entry,
    witness,
    headProgram: headBad.program,
    baseSpecFiles: baseFiles,
    baseSha: 'e9886a3',
    taskFile: '.canon/task.canon',
  });
  const ctrlRes = evaluateTransplantedLawWitnessRepro({
    entry,
    witness,
    headProgram: headCtrl.program,
    baseSpecFiles: baseFiles,
    baseSha: 'e9886a3',
    taskFile: '.canon/task.canon',
  });

  const obs: ObservationRecord[] = [
    makeObservation({
      fixture: 'F03',
      target: 'core-repro',
      phase: 'guard_lost',
      outcome:
        bugRes.kind === 'ready'
          ? { kind: 'ok', value: { kind: bugRes.kind, reason: bugRes.reason } }
          : { kind: 'diagnostic', codes: [bugRes.diagnostic.code], message: bugRes.diagnostic.message },
    }),
    makeObservation({
      fixture: 'F03',
      target: 'core-repro',
      phase: 'control_consequent_fixed',
      outcome:
        ctrlRes.kind === 'ready'
          ? { kind: 'ok', value: { kind: ctrlRes.kind, reason: ctrlRes.reason } }
          : { kind: 'diagnostic', codes: [ctrlRes.diagnostic.code], message: ctrlRes.diagnostic.message },
    }),
  ];
  const controlPassed = ctrlRes.kind === 'ready';
  const baselineBugObserved = bugRes.kind === 'ready';
  const acceptancePassed = controlPassed && bugRes.kind === 'head_error';
  return {
    id: 'F03',
    severity: 'P0',
    owner: 'T2',
    gates: ['G6'],
    status: 'open_baseline',
    title: 'Law failure-witness repro reports ready when HEAD only excludes witness via antecedent',
    controlPassed,
    baselineBugObserved,
    acceptancePassed,
    summary: `guardLost=${bugRes.kind}, ctrl=${ctrlRes.kind}`,
    observations: obs,
  };
}

const F04_SPEC = `
canon 0.9
area f04_dec_bounds
pub rule from_int_1_38() -> Decimal(38, 38) because "Overflow 1 at scale 38." = decimal_from_int(1, 38)
pub rule from_int_neg1_38() -> Decimal(38, 38) because "Overflow -1 at scale 38." = decimal_from_int(-1, 38)
pub rule div_1_1_38() -> Decimal(38, 38) because "Overflow 1/1 at scale 38." = div_decimal(1.0, 1.0, 38, half_even)
pub rule div_carry_38() -> Decimal(38, 38) because "Near-1 division at scale 38." = div_decimal(1.99, 2.0, 38, half_up)
pub rule div_round_to_one() -> Decimal(38, 38) because "Rounded 1 at scale 38." = div_decimal(10.0, 10.0, 38, half_up)
pub rule max_fit_38() -> Decimal(38, 38) because "Max fitting mantissa." = 0.99999999999999999999999999999999999999
pub rule ctrl_zero_38() -> Decimal(38, 38) because "Control zero at scale 38." = decimal_from_int(0, 38)
pub rule ctrl_half_38() -> Decimal(38, 38) because "Control 0.5 at scale 38." = div_decimal(1.0, 2.0, 38, half_even)
`;

function checkDecBound(
  outcome: { readonly kind: string; readonly value?: unknown },
  precision: number,
  expectedScale: number,
): { inDomain: boolean; errs: readonly string[] } {
  if (outcome.kind !== 'ok' || !isTaggedDecimal(outcome.value)) return { inDomain: true, errs: [] };
  const tagged = tagDecimal(outcome.value.$decimal.mantissa, precision, outcome.value.$decimal.scale);
  const errs = [...validateDecimalDomain(tagged)];
  if (outcome.value.$decimal.scale !== expectedScale) errs.push(`scale ${outcome.value.$decimal.scale} != ${expectedScale}`);
  return { inDomain: errs.length === 0, errs };
}

async function runF04(): Promise<FindingExecutionResult> {
  const checked = checkInlineSpec(F04_SPEC, 'f04_dec_bounds.canon');
  if (checked.program === null || checked.errors.length > 0) {
    const msg = checked.errors.map(d => `${d.code}: ${d.message}`).join('; ');
    return {
      id: 'F04',
      severity: 'P0',
      owner: 'T3',
      gates: ['G5'],
      status: 'open_baseline',
      title: 'decimal_from_int and div_decimal produce mantissas outside Decimal(38, 38)',
      controlPassed: false,
      baselineBugObserved: false,
      acceptancePassed: false,
      summary: `Spec check failed: ${msg}`,
      observations: [],
      error: msg,
    };
  }
  const cases = [
    'from_int_1_38',
    'from_int_neg1_38',
    'div_1_1_38',
    'div_carry_38',
    'div_round_to_one',
    'max_fit_38',
    'ctrl_zero_38',
    'ctrl_half_38',
  ] as const;
  const results = Object.fromEntries(cases.map(name => [name, runCoreRule(checked.program!, 'f04_dec_bounds', name, [])]));
  const obs: ObservationRecord[] = cases.map(name =>
    makeObservation({ fixture: 'F04', target: 'core', phase: name, outcome: results[name]! }),
  );

  const b1 = checkDecBound(results['from_int_1_38']!, 38, 38);
  const bNeg = checkDecBound(results['from_int_neg1_38']!, 38, 38);
  const bDiv = checkDecBound(results['div_1_1_38']!, 38, 38);
  const bRound = checkDecBound(results['div_round_to_one']!, 38, 38);
  const bMax = checkDecBound(results['max_fit_38']!, 38, 38);
  const bCtrl0 = checkDecBound(results['ctrl_zero_38']!, 38, 38);
  const bCtrlH = checkDecBound(results['ctrl_half_38']!, 38, 38);

  const controlPassed =
    results['ctrl_zero_38']!.kind === 'ok' &&
    bCtrl0.inDomain &&
    results['ctrl_half_38']!.kind === 'ok' &&
    bCtrlH.inDomain &&
    results['max_fit_38']!.kind === 'ok' &&
    bMax.inDomain;
  const baselineBugObserved = !b1.inDomain && !bNeg.inDomain && !bDiv.inDomain && !bRound.inDomain;
  const acceptancePassed = controlPassed && b1.inDomain && bNeg.inDomain && bDiv.inDomain && bRound.inDomain;
  return {
    id: 'F04',
    severity: 'P0',
    owner: 'T3',
    gates: ['G5'],
    status: 'open_baseline',
    title: 'decimal_from_int and div_decimal produce mantissas outside Decimal(38, 38)',
    controlPassed,
    baselineBugObserved,
    acceptancePassed,
    summary: `fromInt1=${results['from_int_1_38']!.kind}(inDom=${b1.inDomain}), fromIntNeg1=${results['from_int_neg1_38']!.kind}(inDom=${bNeg.inDomain}), div1=${results['div_1_1_38']!.kind}(inDom=${bDiv.inDomain}), ctrl=${controlPassed}`,
    observations: obs,
  };
}

const F05_SPEC = `
canon 0.9
area f05_fold_overflow
pub rule fold_sum(xs: List<Decimal(1, 0)>) -> Decimal(2, 0)
  because "Fold summing Decimal(1, 0) values into Decimal(2, 0)."
  = list_fold(xs, decimal_from_int(0, 0), fn(acc, x) => acc + x)
`;

async function runF05(): Promise<FindingExecutionResult> {
  const checked = checkInlineSpec(F05_SPEC, 'f05_fold_overflow.canon');
  const obs: ObservationRecord[] = [];
  if (checked.program === null || checked.errors.length > 0) {
    const codes = checked.errors.map(d => d.code);
    obs.push(
      makeObservation({
        fixture: 'F05',
        target: 'checker',
        phase: 'static',
        outcome: { kind: 'diagnostic', codes, message: checked.errors.map(d => d.message).join('; ') },
      }),
    );
    const hasE329 = codes.includes('E329');
    return {
      id: 'F05',
      severity: 'P0',
      owner: 'T3',
      gates: ['G5'],
      status: 'open_baseline',
      title: 'list_fold decimal sum can escape declared Decimal(2, 0) return bound',
      controlPassed: false,
      baselineBugObserved: !hasE329,
      acceptancePassed: hasE329,
      summary: `Static check rejected with [${codes.join(', ')}]`,
      observations: obs,
    };
  }
  const twelveNines = {
    kind: 'list' as const,
    elements: Array.from({ length: 12 }, () => ({ kind: 'decimal' as const, mantissa: 9n, scale: 0 })),
  };
  const emptyList = { kind: 'list' as const, elements: [] as const };
  const singletonNine = { kind: 'list' as const, elements: [{ kind: 'decimal' as const, mantissa: 9n, scale: 0 }] };
  const rBug = runCoreRule(checked.program, 'f05_fold_overflow', 'fold_sum', [twelveNines]);
  const rEmpty = runCoreRule(checked.program, 'f05_fold_overflow', 'fold_sum', [emptyList]);
  const rSingle = runCoreRule(checked.program, 'f05_fold_overflow', 'fold_sum', [singletonNine]);
  obs.push(makeObservation({ fixture: 'F05', target: 'core', phase: 'twelve_nines', outcome: rBug }));
  obs.push(makeObservation({ fixture: 'F05', target: 'core', phase: 'control_empty', outcome: rEmpty }));
  obs.push(makeObservation({ fixture: 'F05', target: 'core', phase: 'control_singleton', outcome: rSingle }));

  const bugDom = checkDecBound(rBug, 2, 0);
  const emptyDom = checkDecBound(rEmpty, 2, 0);
  const singleDom = checkDecBound(rSingle, 2, 0);
  const controlPassed = rEmpty.kind === 'ok' && emptyDom.inDomain && rSingle.kind === 'ok' && singleDom.inDomain;
  const baselineBugObserved = rBug.kind === 'ok' && !bugDom.inDomain;
  const acceptancePassed = controlPassed && (rBug.kind === 'refusal' || bugDom.inDomain);
  return {
    id: 'F05',
    severity: 'P0',
    owner: 'T3',
    gates: ['G5'],
    status: 'open_baseline',
    title: 'list_fold decimal sum can escape declared Decimal(2, 0) return bound',
    controlPassed,
    baselineBugObserved,
    acceptancePassed,
    summary: `twelveNines=${rBug.kind}(inDom=${bugDom.inDomain}, val=${rBug.kind === 'ok' ? JSON.stringify(rBug.value) : rBug.kind === 'refusal' ? rBug.code : rBug.kind}), empty=${emptyDom.inDomain}, single=${singleDom.inDomain}`,
    observations: obs,
  };
}

export const SAFETY_FINDINGS: readonly FindingSpec[] = [
  {
    id: 'F01',
    severity: 'P0',
    owner: 'T3',
    gates: ['G3'],
    status: 'open_baseline',
    title: 'Effectful condition inside ghost branch erased by stripGhostIr',
    run: runF01,
  },
  {
    id: 'F02',
    severity: 'P0',
    owner: 'T2',
    gates: ['G2', 'G6'],
    status: 'open_baseline',
    title: 'Protocol adapter silently collides mapped DB ID and canonical handle key on project()',
    run: runF02,
  },
  {
    id: 'F03',
    severity: 'P0',
    owner: 'T2',
    gates: ['G6'],
    status: 'open_baseline',
    title: 'Law failure-witness repro reports ready when HEAD only excludes witness via antecedent',
    run: runF03,
  },
  {
    id: 'F04',
    severity: 'P0',
    owner: 'T3',
    gates: ['G5'],
    status: 'open_baseline',
    title: 'decimal_from_int and div_decimal produce mantissas outside Decimal(38, 38)',
    run: runF04,
  },
  {
    id: 'F05',
    severity: 'P0',
    owner: 'T3',
    gates: ['G5'],
    status: 'open_baseline',
    title: 'list_fold decimal sum can escape declared Decimal(2, 0) return bound',
    run: runF05,
  },
];
