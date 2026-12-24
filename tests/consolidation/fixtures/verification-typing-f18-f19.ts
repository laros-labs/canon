import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { OracleModuleLike } from '../../../src/core/adapter-step.ts';
import { checkProgram } from '../../../src/core/checker.ts';
import { parseCanonConfig } from '../../../src/core/config.ts';
import { getOrLowerArea } from '../../../src/core/ir/lower.ts';
import { parse } from '../../../src/core/parser.ts';
import {
  computeLawGuardFingerprint,
  parseCoverageWitnessJson,
  serializeCoverageWitnessJson,
  witnessFileNameForObligation,
} from '../../../src/core/runtime/coverage-witness.ts';
import { generateOracleCode } from '../../../src/targets/ts/emitter.ts';
import { runLawObligations } from '../../../src/targets/ts/law-obligations-runner.ts';
import type { AreaRunnerContext } from '../../../src/targets/ts/runner-types.ts';
import { resolveTscBin } from '../../helpers/runtime-env.ts';
import { checkInlineSpec, makeObservation, withTempDir } from '../observation-runner.ts';
import type { FindingExecutionResult, FindingSpec } from '../observation-types.ts';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

function runOracleModule(oracleFile: string, oracleCode: string, driverCode: string) {
  return withTempDir('canon-oracle-obs-', dir => {
    symlinkSync(resolve(REPO_ROOT, 'node_modules'), join(dir, 'node_modules'));
    writeFileSync(join(dir, oracleFile), oracleCode, 'utf8');
    writeFileSync(join(dir, '__driver__.ts'), driverCode, 'utf8');
    const tscRes = spawnSync(
      resolveTscBin(),
      [
        '--noEmit',
        '--strict',
        '--allowImportingTsExtensions',
        '--target',
        'ES2023',
        '--module',
        'Preserve',
        '--moduleResolution',
        'Bundler',
        '--skipLibCheck',
        oracleFile,
        '__driver__.ts',
      ],
      { cwd: dir, encoding: 'utf8', timeout: 30_000 },
    );
    const runRes = spawnSync('bun', ['run', '__driver__.ts'], { cwd: dir, encoding: 'utf8', timeout: 30_000 });
    let parsed: unknown;
    try {
      parsed = JSON.parse((runRes.stdout ?? '').trim());
    } catch {
      parsed = undefined;
    }
    return {
      tscOk: tscRes.status === 0,
      tscOutput: `${tscRes.stdout ?? ''}${tscRes.stderr ?? ''}`.trim(),
      runStatus: runRes.status,
      parsed,
    };
  }) as { tscOk: boolean; tscOutput: string; runStatus: number | null; parsed: unknown };
}

async function runF18(): Promise<FindingExecutionResult> {
  const src = `
canon 0.9
area f18_email_witness
type Email = String where len(self) >= 3 and contains(self, "@")
rule nonempty(e: Email) -> Bool
  because "Valid email is always non-empty."
  = len(e) > 0
law email_valid [pure]
  because "Every valid email satisfies nonempty."
{
  for any e: Email:
    len(e) >= 0 implies nonempty(e)
}
`;
  return withTempDir('canon-f18-', async tmp => {
    const fileName = 'f18_email_witness.canon';
    const parsed = parse(src, fileName, { checkFileName: false });
    if (parsed.ast === null || parsed.diagnostics.some(d => d.severity === 'error')) {
      return {
        id: 'F18',
        severity: 'P1',
        owner: 'T2',
        gates: ['G1', 'G6'],
        title: 'Mutated out-of-domain cached email witness falsely triggers E506 instead of invalidating',
        status: 'open_baseline',
        controlPassed: false,
        baselineBugObserved: false,
        acceptancePassed: false,
        summary: `parse failed: ${parsed.diagnostics.map(d => `${d.code}:${d.message}`).join('; ')}`,
        observations: [],
      };
    }
    writeFileSync(join(tmp, fileName), src, 'utf8');
    const checked = checkProgram([{ file: fileName, ast: parsed.ast }], { skipRuntimeChecks: true });
    const errs = checked.diagnostics.filter(d => d.severity === 'error');
    if (errs.length > 0) {
      return {
        id: 'F18',
        severity: 'P1',
        owner: 'T2',
        gates: ['G1', 'G6'],
        title: 'Mutated out-of-domain cached email witness falsely triggers E506 instead of invalidating',
        status: 'open_baseline',
        controlPassed: false,
        baselineBugObserved: false,
        acceptancePassed: false,
        summary: `check failed: ${errs.map(d => `${d.code}:${d.message}`).join('; ')}`,
        observations: [],
      };
    }
    const area = checked.program.areas.get('f18_email_witness')!;
    const irArea = getOrLowerArea(area, checked.program);
    symlinkSync(resolve(REPO_ROOT, 'node_modules'), join(tmp, 'node_modules'));
    const oraclePath = join(tmp, 'f18_email_witness.oracle.ts');
    writeFileSync(oraclePath, generateOracleCode(area, checked.program), 'utf8');
    const oracle = (await import(pathToFileURL(oraclePath).href)) as OracleModuleLike;
    const ctx: AreaRunnerContext = {
      area,
      program: checked.program,
      config: parseCanonConfig(''),
      workspaceRoot: tmp,
      oracle,
      oraclePath,
      outGenDir: tmp,
      boundAdapters: [],
    };

    const cacheDir = join(tmp, 'witnesses');
    const first = await runLawObligations(ctx, { witnessCacheDir: cacheDir, runs: 25, seed: 7 });
    const obId = first.outcomes[0]?.obligationId;
    if (obId === undefined || first.outcomes[0]?.status !== 'covered' || first.diagnostics.length > 0) {
      return {
        id: 'F18',
        severity: 'P1',
        owner: 'T2',
        gates: ['G1', 'G6'],
        title: 'Mutated out-of-domain cached email witness falsely triggers E506 instead of invalidating',
        status: 'open_baseline',
        controlPassed: false,
        baselineBugObserved: false,
        acceptancePassed: false,
        summary: `initial run failed: status=${String(first.outcomes[0]?.status)} diags=${first.diagnostics.map(d => d.code).join(',')}`,
        observations: [],
      };
    }
    const ctrlReplay = await runLawObligations(ctx, { witnessCacheDir: cacheDir, runs: 25, seed: 7 });
    const controlPassed = ctrlReplay.outcomes[0]?.status === 'covered' && ctrlReplay.diagnostics.length === 0;

    const savedPath = join(cacheDir, witnessFileNameForObligation(obId));
    if (!existsSync(savedPath)) {
      return {
        id: 'F18',
        severity: 'P1',
        owner: 'T2',
        gates: ['G1', 'G6'],
        title: 'Mutated out-of-domain cached email witness falsely triggers E506 instead of invalidating',
        status: 'open_baseline',
        controlPassed,
        baselineBugObserved: false,
        acceptancePassed: false,
        summary: 'saved witness file not found',
        observations: [],
      };
    }
    const saved = parseCoverageWitnessJson(readFileSync(savedPath, 'utf8'), savedPath);
    const fp = computeLawGuardFingerprint(irArea.laws[0]!, irArea, checked.program);
    const mutatedDir = join(tmp, 'mutated-witnesses');
    mkdirSync(mutatedDir, { recursive: true });
    writeFileSync(
      join(mutatedDir, witnessFileNameForObligation(obId)),
      serializeCoverageWitnessJson({ ...saved, pureArgs: [''], guardFingerprint: fp }),
      'utf8',
    );
    const mutated = await runLawObligations(ctx, { witnessCacheDir: mutatedDir, runs: 25, seed: 7 });
    const diagCodes = mutated.diagnostics.map(d => d.code);
    const outcomeStatus = mutated.outcomes[0]?.status;
    const staleInv = mutated.cacheStats.staleInvalidated;
    const baselineBugObserved = diagCodes.includes('E506') || outcomeStatus === 'failed' || staleInv === 0;
    const acceptancePassed = controlPassed && !diagCodes.includes('E506') && outcomeStatus === 'covered' && staleInv >= 1;

    return {
      id: 'F18',
      severity: 'P1',
      owner: 'T2',
      gates: ['G1', 'G6'],
      title: 'Mutated out-of-domain cached email witness falsely triggers E506 instead of invalidating',
      status: 'open_baseline',
      controlPassed,
      baselineBugObserved,
      acceptancePassed,
      summary: `ctrlStatus=${String(ctrlReplay.outcomes[0]?.status)} mutatedStatus=${String(outcomeStatus)} staleInvalidated=${staleInv} diags=[${diagCodes.join(',')}]`,
      observations: [
        makeObservation({
          fixture: 'F18',
          target: 'law-obligations-runner',
          phase: 'control_valid_email_replay',
          outcome: controlPassed
            ? { kind: 'ok', value: { status: ctrlReplay.outcomes[0]?.status } }
            : { kind: 'diagnostic', codes: ctrlReplay.diagnostics.map(d => d.code), message: 'control failed' },
        }),
        makeObservation({
          fixture: 'F18',
          target: 'law-obligations-runner',
          phase: 'bug_mutated_empty_email_replay',
          outcome:
            diagCodes.length > 0
              ? { kind: 'diagnostic', codes: diagCodes, message: mutated.diagnostics[0]!.message }
              : { kind: 'ok', value: { status: outcomeStatus, staleInvalidated: staleInv } },
        }),
      ],
    };
  });
}

function runF19(): FindingExecutionResult {
  const ctrlSrc = `
canon 0.9
area f19_ctrl
pub enum Role = owner | staff | guest
  subset Admin = owner | staff
rule as_role(r: Role) -> Role
  because "Accepts full Role."
  = r
pub rule fold_roles(init: Admin, xs: List<Role>) -> Role
  because "Safe fold helper accepts full Role."
  = list_fold(xs, init, fn(acc, x) => as_role(acc))
`;
  const bugSrc = `
canon 0.9
area f19_bug
pub enum Role = owner | staff | guest
  subset Admin = owner | staff
rule admin_only(a: Admin) -> Role
  because "Requires Admin subset."
  = a
pub rule fold_roles(init: Admin, xs: List<Role>) -> Role
  because "Unsafe fold lambda passes widened acc to Admin-only helper."
  = list_fold(xs, init, fn(acc, x) => admin_only(acc))
`;
  const ctrl = checkInlineSpec(ctrlSrc, 'f19_ctrl.canon');
  let controlPassed = false;
  let ctrlDetail = `check=${ctrl.errors.map(e => e.code).join(',')}`;
  if (ctrl.program !== null && ctrl.errors.length === 0) {
    const area = ctrl.program.areas.get('f19_ctrl')!;
    const oracleCode = generateOracleCode(area, ctrl.program);
    const run = runOracleModule(
      'f19_ctrl.oracle.ts',
      oracleCode,
      `import { fold_roles } from './f19_ctrl.oracle.ts';
console.log(JSON.stringify({ ok: true, res: fold_roles("owner", ["guest"]) }));`,
    );
    controlPassed = run.tscOk && run.runStatus === 0 && (run.parsed as { res?: string } | undefined)?.res === 'owner';
    ctrlDetail = controlPassed ? 'ok' : `tsc=${run.tscOk} ${run.tscOutput.slice(0, 140)}`;
  }

  const bug = checkInlineSpec(bugSrc, 'f19_bug.canon');
  const bugCodes = bug.errors.map(d => d.code);
  let tscBugOk: boolean | undefined;
  let tscOut = '';
  if (bug.program !== null && bug.errors.length === 0) {
    const area = bug.program.areas.get('f19_bug')!;
    const oracleCode = generateOracleCode(area, bug.program);
    const run = runOracleModule(
      'f19_bug.oracle.ts',
      oracleCode,
      `import { fold_roles } from './f19_bug.oracle.ts'; console.log(JSON.stringify({ res: fold_roles("owner", ["guest"]) }));`,
    );
    tscBugOk = run.tscOk;
    tscOut = run.tscOutput.slice(0, 180);
  }
  const checkerRejected = bugCodes.length > 0;
  const baselineBugObserved = !checkerRejected;
  return {
    id: 'F19',
    severity: 'P1',
    owner: 'T3',
    gates: ['G5'],
    title: 'list_fold binds lambda accumulator to init subtype instead of widened loop type',
    status: 'open_baseline',
    controlPassed,
    baselineBugObserved,
    acceptancePassed: controlPassed && checkerRejected,
    summary: `control=${ctrlDetail}; bugChecker=[${bugCodes.join(',') || 'accepted'}] tscOk=${String(tscBugOk)} ${tscOut.slice(0, 120)}`,
    observations: [
      makeObservation({
        fixture: 'F19',
        target: 'core-checker',
        phase: 'control_full_role_helper',
        outcome: controlPassed ? { kind: 'ok', value: ctrlDetail } : { kind: 'compile_error', tool: 'tsc', stderr: ctrlDetail },
      }),
      makeObservation({
        fixture: 'F19',
        target: 'core-checker',
        phase: 'bug_admin_only_helper_in_fold',
        outcome: checkerRejected
          ? { kind: 'diagnostic', codes: bugCodes, message: bug.errors[0]!.message }
          : tscBugOk === false
            ? { kind: 'compile_error', tool: 'tsc', stderr: tscOut }
            : { kind: 'ok', value: 'accepted_unsound' },
      }),
    ],
  };
}

function runB01(): FindingExecutionResult {
  const ctrlSrc = `
canon 0.9
area b01_ctrl
pub type ValidCode = String where self == "a" or self == "b"
`;
  const bugSrc = `
canon 0.9
area b01_bug
pub type ImpossibleCode = String where self == "a" and self == "b"
`;
  const ctrl = checkInlineSpec(ctrlSrc, 'b01_ctrl.canon');
  const bug = checkInlineSpec(bugSrc, 'b01_bug.canon');

  let controlPassed = false;
  let ctrlDetail = `check=${ctrl.errors.map(e => e.code).join(',')}`;
  if (ctrl.program !== null && ctrl.errors.length === 0) {
    const code = generateOracleCode(ctrl.program.areas.get('b01_ctrl')!, ctrl.program);
    const run = runOracleModule(
      'b01_ctrl.oracle.ts',
      code,
      `import { wf_ValidCode } from './b01_ctrl.oracle.ts';
console.log(JSON.stringify({ a: wf_ValidCode("a"), c: wf_ValidCode("c") }));`,
    );
    const p = run.parsed as { a?: boolean; c?: boolean } | undefined;
    controlPassed = run.tscOk && run.runStatus === 0 && p?.a === true && p?.c === false;
    ctrlDetail = controlPassed ? 'ok' : `tsc=${run.tscOk} ${run.tscOutput.slice(0, 140)}`;
  }

  let hasTs2367 = false;
  let bugDetail = `check=${bug.errors.map(e => e.code).join(',')}`;
  if (bug.program !== null && bug.errors.length === 0) {
    const code = generateOracleCode(bug.program.areas.get('b01_bug')!, bug.program);
    const run = runOracleModule(
      'b01_bug.oracle.ts',
      code,
      `import { wf_ImpossibleCode } from './b01_bug.oracle.ts';
console.log(JSON.stringify({ a: wf_ImpossibleCode("a") }));`,
    );
    hasTs2367 = !run.tscOk && run.tscOutput.includes('TS2367');
    bugDetail = `tscOk=${run.tscOk} hasTS2367=${String(hasTs2367)} ${run.tscOutput.slice(0, 180)}`;
  }

  return {
    id: 'B01',
    severity: 'P1',
    owner: 'T1a',
    gates: ['G5'],
    title: 'wf_ImpossibleCode strict TS2367',
    status: 'open_baseline',
    controlPassed,
    baselineBugObserved: hasTs2367,
    acceptancePassed: controlPassed && !hasTs2367,
    summary: `control=${ctrlDetail}; bug=${bugDetail}`,
    observations: [
      makeObservation({
        fixture: 'B01',
        target: 'ts-oracle',
        phase: 'control_satisfiable_or',
        outcome: controlPassed ? { kind: 'ok', value: ctrlDetail } : { kind: 'compile_error', tool: 'tsc', stderr: ctrlDetail },
      }),
      makeObservation({
        fixture: 'B01',
        target: 'ts-oracle',
        phase: 'bug_impossible_and',
        outcome: hasTs2367 ? { kind: 'compile_error', tool: 'tsc', stderr: bugDetail } : { kind: 'ok', value: bugDetail },
      }),
    ],
  };
}

export const VERIFICATION_TYPING_FINDINGS: readonly FindingSpec[] = [
  {
    id: 'F18',
    severity: 'P1',
    owner: 'T2',
    gates: ['G1', 'G6'],
    title: 'Mutated out-of-domain cached email witness falsely triggers E506 instead of invalidating',
    status: 'open_baseline',
    run: runF18,
  },
  {
    id: 'F19',
    severity: 'P1',
    owner: 'T3',
    gates: ['G5'],
    title: 'list_fold binds lambda accumulator to init subtype instead of widened loop type',
    status: 'open_baseline',
    run: runF19,
  },
  {
    id: 'B01',
    severity: 'P1',
    owner: 'T1a',
    gates: ['G5'],
    title: 'wf_ImpossibleCode strict TS2367',
    status: 'open_baseline',
    run: runB01,
  },
];
