import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { HandleTable } from '../src/core/adapter.ts';
import { executeVerifiedAdapterStep, type OracleModuleLike, type OracleStateLike } from '../src/core/adapter-step.ts';
import { checkProgram } from '../src/core/checker.ts';
import { parseCanonConfig } from '../src/core/config.ts';
import { parse } from '../src/core/parser.ts';
import {
  checkGuardStepNecessityAsync,
  parseCoverageWitnessJson,
  serializeCoverageWitnessJson,
  shrinkTracePreservingPredicate,
  witnessFileNameForObligation,
} from '../src/core/runtime/coverage-witness.ts';
import {
  createSubprocessSpecAdapter,
  decodeProtocolValue,
  encodeProtocolValue,
  generateOracleCode,
  runLawObligations,
  verifyAndShrinkCoverageTrace,
  type AreaRunnerContext,
  type LoadedBoundAdapter,
} from '../src/targets/ts/index.ts';

async function compileAndLoadArea(source: string, fileName: string) {
  const tmp = mkdtempSync(join(tmpdir(), 'canon-t4-eng-'));
  const parsed = parse(source, fileName, { checkFileName: false });
  const parseErrs = parsed.diagnostics.filter(d => d.severity === 'error');
  expect(parseErrs, parseErrs.map(e => `${e.code}: ${e.message}`).join('\n')).toHaveLength(0);
  const checked = checkProgram([{ file: fileName, ast: parsed.ast! }], { skipRuntimeChecks: true });
  const errs = checked.diagnostics.filter(d => d.severity === 'error');
  expect(errs, errs.map(e => `${e.code}: ${e.message}`).join('\n')).toHaveLength(0);
  const area = checked.program.areaOrder[0]!;
  symlinkSync(resolve(import.meta.dirname, '..', 'node_modules'), join(tmp, 'node_modules'));
  writeFileSync(join(tmp, fileName), source, 'utf8');
  const oraclePath = join(tmp, `${area.areaName}.oracle.ts`);
  writeFileSync(oraclePath, generateOracleCode(area, checked.program), 'utf8');
  const oracle = (await import(pathToFileURL(oraclePath).href)) as OracleModuleLike;
  const config = parseCanonConfig('');
  const ctx: AreaRunnerContext = {
    area,
    program: checked.program,
    config,
    workspaceRoot: tmp,
    oracle,
    oraclePath,
    outGenDir: tmp,
    boundAdapters: [],
  };
  return { tmp, ctx, area, program: checked.program, oracle };
}

describe('Wave 3B Track 4 directed conditional-law engine', () => {
  test('covers multi-conjunct [pure] law with literal thresholds and aliasing without handwritten examples', async () => {
    const spec = `
canon 0.9
area thresholds
law narrow_window [pure]
  because "Checks narrow threshold window with aliased ints."
{
  for any x: Int, y: Int, z: Int
    where x >= 100 and x <= 102 and y == z:
    x + y - z >= 100
}
`;
    const { tmp, ctx } = await compileAndLoadArea(spec, 'thresholds.canon');
    try {
      const cacheDir = join(tmp, 'witnesses');
      const res = await runLawObligations(ctx, { witnessCacheDir: cacheDir, runs: 20, seed: 7 });
      expect(res.diagnostics).toHaveLength(0);
      expect(res.outcomes).toHaveLength(1);
      const ob = res.outcomes[0]!;
      expect(ob.status).toBe('covered');
      expect(ob.context).toBe('model_only');
      expect(ob.guardHits).toBeGreaterThan(0);
      expect(ob.witnessPath).toBeDefined();
      expect(res.cacheStats.written).toBe(1);
      const savedPath = join(cacheDir, witnessFileNameForObligation(ob.obligationId));
      expect(existsSync(savedPath)).toBe(true);
      const parsed = parseCoverageWitnessJson(readFileSync(savedPath, 'utf8'), savedPath);
      expect(parsed.pureArgs).toHaveLength(3);
      expect(parsed.guardFingerprint).toBe(ob.guardFingerprint);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('covers multi-conjunct [reachable] law requiring 3 sequential steps from fresh world (stateOrigin: reached)', async () => {
    const spec = `
canon 0.9
area workflow
enum Stage = s0 | s1 | s2 | s3
state {
  stage: Stage = s0
  count: Int = 0
}
action advance() -> Unit
  because "Advances the workflow through stages s0 -> s1 -> s2 -> s3."
{
  requires state.stage != s3
  let next_stage = match state.stage {
    | s0 => s1
    | s1 => s2
    | s2 => s3
  }
  state.stage := next_stage
  state.count := state.count + 1
}
law reached_final_stage [reachable]
  because "Verifies count matches stage once s3 is reached."
{
  (state.stage == s3 and state.count == 3) implies state.count >= 3
}
`;
    const { tmp, ctx } = await compileAndLoadArea(spec, 'workflow.canon');
    try {
      const cacheDir = join(tmp, 'witnesses');
      const res = await runLawObligations(ctx, { witnessCacheDir: cacheDir, runs: 10, seed: 11, maxBfsDepth: 5, maxBfsNodes: 80 });
      expect(res.diagnostics).toHaveLength(0);
      expect(res.outcomes).toHaveLength(1);
      const ob = res.outcomes[0]!;
      expect(ob.status).toBe('covered');
      expect(ob.stateOrigin).toBe('reached');
      expect(ob.guardHits).toBe(1);
      const savedPath = join(cacheDir, witnessFileNameForObligation(ob.obligationId));
      const saved = parseCoverageWitnessJson(readFileSync(savedPath, 'utf8'), savedPath);
      expect(saved.stateOrigin).toBe('reached');
      expect(saved.minimalityVerified).toBe(true);
      expect(saved.trace?.steps.length).toBe(3);
      expect(saved.guardStepIndex).toBe(2);

      // Second run should hit cache and still pass verification against current contract.
      const res2 = await runLawObligations(ctx, { witnessCacheDir: cacheDir, runs: 10, seed: 11, maxBfsDepth: 5 });
      expect(res2.cacheStats.hits).toBe(1);
      expect(res2.outcomes[0]!.status).toBe('covered');
      expect(res2.outcomes[0]!.stateOrigin).toBe('reached');

      // Corrupt guardFingerprint to simulate stale spec -> must invalidate & regenerate!
      writeFileSync(savedPath, serializeCoverageWitnessJson({ ...saved, guardFingerprint: 'v1:0000000000000000' }), 'utf8');
      const res3 = await runLawObligations(ctx, { witnessCacheDir: cacheDir, runs: 10, seed: 11, maxBfsDepth: 5 });
      expect(res3.cacheStats.staleInvalidated).toBe(1);
      expect(res3.cacheStats.written).toBe(1);
      expect(res3.outcomes[0]!.status).toBe('covered');
      const regen = parseCoverageWitnessJson(readFileSync(savedPath, 'utf8'), savedPath);
      expect(regen.guardFingerprint).toBe(ob.guardFingerprint);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('verifies guard-step minimality revocation and redundant step shrinking', async () => {
    // Case A: redundant prefix step is stripped; guard step remains necessary.
    const trimmed = await verifyAndShrinkCoverageTrace({
      steps: ['noop', 'setup', 'trigger'],
      guardStepIndex: 2,
      hitsGuard: cand => cand.includes('setup') && cand.includes('trigger') && cand.indexOf('setup') < cand.indexOf('trigger'),
    });
    expect(trimmed.shrunkSteps).toEqual(['setup', 'trigger']);
    expect(trimmed.guardStepIndex).toBe(1);
    expect(trimmed.minimalityVerified).toBe(true);

    // Case B: dropping the claimed guard step still hits the guard -> credit revoked!
    const rawNotNecessary = await checkGuardStepNecessityAsync(['always_hits_a', 'always_hits_b'], 1, cand => cand.length > 0);
    expect(rawNotNecessary).toBe(false);
    const revoked = await verifyAndShrinkCoverageTrace({
      steps: ['always_hits_a', 'always_hits_b'],
      guardStepIndex: 1,
      hitsGuard: () => true,
    });
    expect(revoked.minimalityVerified).toBe(false);
  });

  test('separates model_only vs adapter_observed and reports all 5 ObligationStatus values', async () => {
    const spec = `
canon 0.9
area statuses
binds fn ext_check(x: Int) -> Bool = "./ext.ts"::extCheck
state {
  flag: Bool = false
}
action flip() -> Unit
  because "Flips flag to true."
{
  state.flag := true
}
law law_covered [pure]
  because "Covered by directed threshold search."
{
  for any x: Int where x == 42: x > 0
}
law law_failed [pure]
  because "Fails consequent when x equals 7."
{
  for any x: Int where x == 7: x > 10
}
law law_exhausted [pure]
  because "Unsatisfied within budget."
{
  for any x: Int where x * x == 999999999 and x > 0: x > 0
}
law law_unsupported [pure]
  because "Requires unavailable external fn."
{
  for any x: Int where ext_check(x): x >= 0
}
law law_needs_hydrate [any]
  because "Requires hydrate on adapter."
{
  state.flag == true implies state.flag
}
`;
    const { tmp, ctx } = await compileAndLoadArea(spec, 'statuses.canon');
    try {
      const bareAdapter: LoadedBoundAdapter = {
        specName: 'bare',
        exportName: 'bareAdapter',
        moduleSpec: './bare.ts',
        endpoint: {
          module: { value: './bare.ts', span: ctx.area.header.span },
          exportName: { name: 'bareAdapter', span: ctx.area.header.span },
          span: ctx.area.header.span,
        },
        adapter: {
          name: 'bare',
          async init() {
            return {};
          },
          async step() {
            return undefined;
          },
        },
      };
      const withAdapter: AreaRunnerContext = { ...ctx, boundAdapters: [bareAdapter] };
      const res = await runLawObligations(withAdapter, { runs: 10, seed: 3, maxBfsDepth: 2, maxBfsNodes: 20 });
      const byLawCtx = new Map(res.outcomes.map(o => [`${o.law}::${o.context}`, o]));

      expect(byLawCtx.get('law_covered::model_only')?.status).toBe('covered');
      expect(byLawCtx.get('law_failed::model_only')?.status).toBe('failed');
      expect(byLawCtx.get('law_exhausted::model_only')?.status).toBe('budget_exhausted');
      expect(byLawCtx.get('law_unsupported::model_only')?.status).toBe('unsupported');
      expect(byLawCtx.get('law_needs_hydrate::adapter_observed')?.status).toBe('missing_adapter_capability');
      expect(byLawCtx.get('law_needs_hydrate::adapter_observed')?.missingCapability).toBe('hydrate');
      // Pure untargeted laws must NOT produce adapter_observed obligations.
      expect(byLawCtx.has('law_covered::adapter_observed')).toBe(false);
      // Summary counts match all 5 statuses distinctly.
      expect(res.report.summary.covered).toBeGreaterThanOrEqual(1);
      expect(res.report.summary.failed).toBe(1);
      expect(res.report.summary.budgetExhausted).toBe(res.outcomes.filter(o => o.status === 'budget_exhausted').length);
      expect(res.report.summary.unsupported).toBe(1);
      expect(res.report.summary.missingAdapterCapability).toBe(1);
      expect(res.diagnostics.some(d => d.code === 'E506')).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('runs live python3 JSON-lines subprocess adapter pilot with { $int } bigints, oracle verification, shrinking, and clean exit', async () => {
    const spec = `
canon 0.9
area vault
entity Account bound 4 {
  var balance: Int = 0
}
query get_balance(acc: Account) -> Int
  because "Returns the exact arbitrary-precision account balance."
{
  return acc.balance
}
action open_account() -> Account
  because "Opens a new account starting at zero balance."
{
  let acc = create Account { balance: 0 }
  return acc
}
action deposit(acc: Account, amount: Int) -> Int
  because "Deposits a positive amount into the account and returns the updated balance."
{
  requires amount > 0
  let next_bal = acc.balance + amount
  acc.balance := next_bal
  return next_bal
}
`;
    const { tmp, oracle, ctx } = await compileAndLoadArea(spec, 'vault.canon');
    const pyServer = `
import json, sys

def dec(v):
    if isinstance(v, list):
        return [dec(x) for x in v]
    if isinstance(v, dict):
        if len(v) == 1 and "$int" in v and isinstance(v["$int"], str):
            return int(v["$int"])
        return {k: dec(val) for k, val in v.items()}
    return v

def enc(v):
    if isinstance(v, bool):
        return v
    if isinstance(v, int):
        return {"$int": str(v)}
    if isinstance(v, list):
        return [enc(x) for x in v]
    if isinstance(v, dict):
        return {k: enc(val) for k, val in v.items()}
    return v

accounts = {}
seq = 0

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    req = dec(json.loads(line))
    op = req.get("op")
    if op == "hello":
        out = {"ok": True, "protocol": 1, "name": "py-vault", "capabilities": {"hydrate": False, "query": True, "concurrency": False}}
    elif op == "init":
        accounts = {}
        seq = 0
        out = {"ok": True, "driver": "d1", "boundAtoms": {}}
    elif op == "apply":
        act = req.get("action")
        args = req.get("args", {})
        if act == "open_account":
            seq += 1
            rid = f"py-acc-{seq}"
            accounts[rid] = 0
            out = {"ok": True, "value": {"$handle": {"kind": "Account", "id": rid}}, "created": [{"kind": "Account", "realId": rid}]}
        elif act == "deposit":
            rid = args["acc"]["$handle"]["id"]
            amt = args["amount"]
            accounts[rid] += amt
            out = {"ok": True, "value": enc(accounts[rid])}
        else:
            out = {"ok": False, "error": f"unknown action {act}"}
    elif op == "query":
        q = req.get("query")
        args = req.get("args", {})
        if q == "get_balance":
            out = {"ok": True, "value": enc(accounts[args["acc"]["$handle"]["id"]])}
        else:
            out = {"ok": False, "error": f"unknown query {q}"}
    elif op == "project":
        out = {"ok": True, "state": {"entities": {"Account": {rid: {"balance": enc(bal)} for rid, bal in accounts.items()}}, "state": {}}}
    elif op == "teardown":
        sys.stdout.write(json.dumps({"ok": True}) + "\\n")
        sys.stdout.flush()
        break
    else:
        out = {"ok": False, "error": f"unknown op {op}"}
    sys.stdout.write(json.dumps(out) + "\\n")
    sys.stdout.flush()
`;
    const pyPath = join(tmp, 'vault_server.py');
    mkdirSync(tmp, { recursive: true });
    writeFileSync(pyPath, pyServer, 'utf8');

    // Verify canonical bigint round-trip codec directly.
    const huge = 987654321098765432109876543210n;
    expect(encodeProtocolValue({ amount: huge })).toEqual({ amount: { $int: huge.toString() } });
    expect(decodeProtocolValue({ amount: { $int: huge.toString() } })).toEqual({ amount: huge });

    const accountSemType = ctx.area.types.get('Account')!.semType;
    const adapter = createSubprocessSpecAdapter({
      name: 'py-vault',
      command: ['python3', pyPath],
      timeoutMs: 5000,
      actionParamSchemas: { deposit: { acc: accountSemType } },
      queryParamSchemas: { get_balance: { acc: accountSemType } },
    });

    const handles = new HandleTable();
    let driver: Awaited<ReturnType<typeof adapter.init>> | undefined;
    try {
      let state: OracleStateLike = oracle.createInitialState();
      driver = await adapter.init(state.atoms, handles.createInitHandles(state), state.imported);
      handles.finalizeInit(state);
      expect(driver.capabilities).toEqual({ hydrate: false, query: true, concurrency: false });

      // Step 1: open_account
      const openRes = await executeVerifiedAdapterStep({
        oracle,
        adapter,
        driver,
        state,
        handles,
        call: { action: 'open_account', args: {} },
      });
      state = openRes.nextState;
      const accHandle = openRes.createdQueue[0]!;

      // Step 2: deposit arbitrary-precision bigint beyond Number.MAX_SAFE_INTEGER!
      const dep1 = await executeVerifiedAdapterStep({
        oracle,
        adapter,
        driver,
        state,
        handles,
        call: { action: 'deposit', args: { acc: accHandle, amount: huge } },
      });
      state = dep1.nextState;

      // Step 3: deposit + 42n and query exact balance (must match oracle.runQuery envelope!)
      const dep2 = await executeVerifiedAdapterStep({
        oracle,
        adapter,
        driver,
        state,
        handles,
        call: { action: 'deposit', args: { acc: accHandle, amount: 42n } },
      });
      state = dep2.nextState;
      const qCall = { query: 'get_balance', args: { acc: accHandle } };
      const qOut = await adapter.query!(driver, qCall, handles.asQueryHandles());
      const expectedQ = oracle.runQuery!(state, qCall);
      expect(oracle.canonEq(qOut, expectedQ)).toBe(true);
      expect((qOut as { readonly query: string; readonly result: bigint }).result).toBe(huge + 42n);

      // Project verifies full arbitrary-precision state equality.
      const proj = await adapter.project!(driver, handles.asQueryHandles());
      expect(oracle.canonEq(proj.entities, state.entities)).toBe(true);

      // Shrink trace preserving deposit >= huge balance check.
      const shrunk = await shrinkTracePreservingPredicate(
        [
          { action: 'deposit', amount: 1n },
          { action: 'deposit', amount: huge },
          { action: 'deposit', amount: 2n },
        ],
        cand => cand.reduce((sum, s) => sum + s.amount, 0n) >= huge,
      );
      expect(shrunk).toEqual([{ action: 'deposit', amount: huge }]);

      await adapter.teardown!(driver);
      expect(driver.child.exitCode !== null || driver.child.signalCode !== null).toBe(true);
      driver = undefined;
    } finally {
      if (driver !== undefined) await adapter.teardown?.(driver).catch(() => undefined);
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('executes hydrate/project for adapter_observed [any] law and detects buggy projection as failed (E506)', async () => {
    const spec = `
canon 0.9
area anyproj
state {
  flag: Bool = false
}
action set_flag(v: Bool) -> Unit
  because "Sets flag."
{
  state.flag := v
}
law flag_true_any [any]
  because "Checks state.flag via hydrate and project."
{
  state.flag == true implies state.flag
}
`;
    const { tmp, ctx } = await compileAndLoadArea(spec, 'anyproj.canon');
    try {
      let hydrateCalls = 0;
      let projectCalls = 0;
      const buggyAdapter: LoadedBoundAdapter = {
        specName: 'buggy',
        exportName: 'buggyAdapter',
        moduleSpec: './buggy.ts',
        endpoint: {
          module: { value: './buggy.ts', span: ctx.area.header.span },
          exportName: { name: 'buggyAdapter', span: ctx.area.header.span },
          span: ctx.area.header.span,
        },
        adapter: {
          name: 'buggy',
          async init() {
            return {};
          },
          async hydrate() {
            hydrateCalls++;
            return {};
          },
          async step() {
            return undefined;
          },
          async project() {
            projectCalls++;
            return { entities: {}, state: { flag: false } };
          },
        },
      };
      const res = await runLawObligations(
        { ...ctx, boundAdapters: [buggyAdapter] },
        { runs: 12, seed: 5, includeModel: false, adapters: ['buggy'] },
      );
      expect(hydrateCalls).toBeGreaterThan(0);
      expect(projectCalls).toBeGreaterThan(0);
      expect(res.outcomes[0]?.status).toBe('failed');
      expect(res.diagnostics.some(d => d.code === 'E506')).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('rejects subprocess timeout cleanly and closes the hanging child process', async () => {
    const adapter = createSubprocessSpecAdapter({
      name: 'py-hang',
      command: ['python3', '-c', 'import sys, time; sys.stdin.readline(); time.sleep(30)'],
      timeoutMs: 120,
    });
    const handles = new HandleTable();
    await expect(
      adapter.init({}, handles.createInitHandles({ atoms: {}, entities: {}, state: {}, bounds: {}, nextEntityIds: {} })),
    ).rejects.toThrow(/timed out/);
  });
});
