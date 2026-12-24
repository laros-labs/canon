import { describe, expect, test } from 'bun:test';
import {
  buildCoverageReport,
  checkGuardStepNecessity,
  checkGuardStepNecessityAsync,
  checkProgram,
  checkWitnessCacheFreshness,
  computeLawGuardFingerprint,
  evaluateTransplantedLawWitnessRepro,
  extractAreaLawObligations,
  formatCoverageReportHuman,
  formatCoverageReportJson,
  formatTaskContract,
  getOrLowerArea,
  parse,
  parseCoverageWitnessJson,
  parseTaskContract,
  resolveTaskContract,
  serializeCoverageWitnessJson,
  shrinkTracePreservingPredicate,
  shrinkTraceSync,
  witnessFileNameForObligation,
  type CoverageWitnessFile,
  type ObligationOutcome,
  type ReproLawWitnessEntry,
} from '../src/core/index.ts';

function compileArea(src: string, file = 'test.canon') {
  const parsed = parse(src, file);
  expect(parsed.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  const checked = checkProgram([{ file, ast: parsed.ast! }]);
  expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  const area = checked.program.areas.get(parsed.ast!.area.name.name)!;
  return { program: checked.program, area, irArea: getOrLowerArea(area, checked.program) };
}

describe('v0.9 track4 law obligations & coverage reports', () => {
  test('extractAreaLawObligations separates model_only vs adapter_observed and respects law.adapters', () => {
    const src = `canon 0.9

area billing
  binds adapter live_pg = "./live-pg.ts"::livePgAdapter
  binds adapter mock_mem = "./mock-mem.ts"::mockMemAdapter

  state {
    total: Int = 0
  }

  action charge(n: Int) -> Int
    because "Adds a non-negative charge to total."
  {
    requires n >= 0
    state.total := state.total + n
    return state.total
  }

  law global_cond [reachable]
    because "Global conditional law applies to model and all adapters."
  {
    for any x: Int
      where x > 0:
      state.total >= 0 implies x > 0
  }

  law live_only [reachable] on live_pg
    because "Adapter-scoped law only applies to live_pg."
  {
    for any x: Int
      where x > 1:
      x > 0
  }

  law pure_cond [pure]
    because "Unscoped pure conditional law must only emit model_only, never adapter_observed."
  {
    for any x: Int
      where x > 0:
      x >= 1
  }

  law unconditional [pure]
    because "Unconditional law has no guard obligation."
  {
    for any b: Bool:
      b == b
  }
`;
    const { program, area } = compileArea(src, 'billing.canon');
    const obligations = extractAreaLawObligations(area, program, { sourceText: src });

    expect(obligations.map(o => o.id)).toEqual([
      'billing::global_cond::model_only::model',
      'billing::global_cond::adapter_observed::live_pg',
      'billing::global_cond::adapter_observed::mock_mem',
      'billing::live_only::adapter_observed::live_pg',
      'billing::pure_cond::model_only::model',
    ]);

    const modelOnly = obligations.filter(o => o.context === 'model_only');
    const adapterObs = obligations.filter(o => o.context === 'adapter_observed');
    expect(modelOnly.length).toBe(2);
    expect(adapterObs.length).toBe(3);
    expect(modelOnly[0]!.adapter).toBeUndefined();
    expect(modelOnly[0]!.conjuncts.length).toBe(2);
    expect(modelOnly[0]!.guardFingerprint).toMatch(/^v1:[0-9a-f]{16}$/);

    const noModel = extractAreaLawObligations(area, program, { includeModel: false, adapters: ['mock_mem'] });
    expect(noModel.map(o => o.id)).toEqual(['billing::global_cond::adapter_observed::mock_mem']);
  });

  test('CoverageReport aggregates all 5 statuses and formats human/JSON with budget_exhausted note', () => {
    const outcomes: ObligationOutcome[] = [
      {
        obligationId: 'a::l1::model_only::model',
        area: 'a',
        law: 'l1',
        mode: 'pure',
        context: 'model_only',
        status: 'covered',
        guardFingerprint: 'v1:0000000000000001',
        stateOrigin: 'constructed',
        witnessPath: '.canon/witnesses/l1.json',
        guardHits: 1,
        attempts: 4,
      },
      {
        obligationId: 'a::l2::adapter_observed::pg',
        area: 'a',
        law: 'l2',
        mode: 'reachable',
        context: 'adapter_observed',
        adapter: 'pg',
        status: 'covered',
        guardFingerprint: 'v1:0000000000000002',
        stateOrigin: 'reached',
        guardHits: 2,
        attempts: 10,
      },
      {
        obligationId: 'a::l3::model_only::model',
        area: 'a',
        law: 'l3',
        mode: 'pure',
        context: 'model_only',
        status: 'failed',
        guardFingerprint: 'v1:0000000000000003',
        guardHits: 1,
        attempts: 1,
        message: 'counterexample found',
      },
      {
        obligationId: 'a::l4::model_only::model',
        area: 'a',
        law: 'l4',
        mode: 'reachable',
        context: 'model_only',
        status: 'budget_exhausted',
        guardFingerprint: 'v1:0000000000000004',
        guardHits: 0,
        attempts: 50,
      },
      {
        obligationId: 'a::l5::model_only::model',
        area: 'a',
        law: 'l5',
        mode: 'any',
        context: 'model_only',
        status: 'unsupported',
        guardFingerprint: 'v1:0000000000000005',
        guardHits: 0,
        attempts: 0,
      },
      {
        obligationId: 'a::l6::adapter_observed::pg',
        area: 'a',
        law: 'l6',
        mode: 'reachable',
        context: 'adapter_observed',
        adapter: 'pg',
        status: 'missing_adapter_capability',
        guardFingerprint: 'v1:0000000000000006',
        guardHits: 0,
        attempts: 0,
        missingCapability: 'hydrate',
      },
    ];

    const report = buildCoverageReport(outcomes);
    expect(report.version).toBe(1);
    expect(report.summary).toEqual({
      total: 6,
      covered: 2,
      failed: 1,
      budgetExhausted: 1,
      unsupported: 1,
      missingAdapterCapability: 1,
      modelOnlyCovered: 1,
      adapterObservedCovered: 1,
    });
    expect(report.note.toLowerCase()).toContain('budget_exhausted');
    expect(report.note.toLowerCase()).toContain('never establishes impossibility');

    const human = formatCoverageReportHuman(report);
    expect(human).toContain('2/6 covered');
    expect(human).toContain('model_only: 1, adapter_observed: 1');
    expect(human).toContain('[covered]');
    expect(human).toContain('[failed]');
    expect(human).toContain('[budget_exhausted]');
    expect(human).toContain('[unsupported]');
    expect(human).toContain('[missing_adapter_capability]');
    expect(human).toContain('missing=hydrate');
    expect(human).toContain('never establishes impossibility');

    const parsedJson = JSON.parse(formatCoverageReportJson(report));
    expect(parsedJson.summary).toEqual(report.summary);
    expect(parsedJson.note).toBe(report.note);
  });
});

describe('v0.9 track4 guard fingerprint, witness cache & shrinker', () => {
  test('computeLawGuardFingerprint ignores formatting/comments and changes on guard/consequent/mode edits', () => {
    const base = `canon 0.9
area demo
  state { n: Int = 0 }
  law check_it [pure]
    because "Original reason."
  {
    for any x: Int
      where x > 0:
      x >= 1 implies x > 0
  }
`;
    const reformatted = `canon 0.9
-- leading comment
area demo
  state { n: Int = 0 }
  -- law comment
  law check_it [pure]
    because "Different reason text."
  {
    for any x: Int
      where ((x > 0)):
      (x >= 1) implies (x > 0)
  }
`;
    const changedGuard = base.replace('where x > 0:', 'where x > 2:');
    const changedConsequent = base.replace('implies x > 0', 'implies x >= 2');
    const changedMode = base.replace('[pure]', '[reachable]');

    const fBase = computeLawGuardFingerprint(compileArea(base, 'demo.canon').irArea.laws[0]!, compileArea(base, 'demo.canon').irArea);
    const fFmt = computeLawGuardFingerprint(
      compileArea(reformatted, 'demo.canon').irArea.laws[0]!,
      compileArea(reformatted, 'demo.canon').irArea,
    );
    const fGuard = computeLawGuardFingerprint(
      compileArea(changedGuard, 'demo.canon').irArea.laws[0]!,
      compileArea(changedGuard, 'demo.canon').irArea,
    );
    const fCons = computeLawGuardFingerprint(
      compileArea(changedConsequent, 'demo.canon').irArea.laws[0]!,
      compileArea(changedConsequent, 'demo.canon').irArea,
    );
    const fMode = computeLawGuardFingerprint(
      compileArea(changedMode, 'demo.canon').irArea.laws[0]!,
      compileArea(changedMode, 'demo.canon').irArea,
    );

    expect(fFmt).toBe(fBase);
    expect(fGuard).not.toBe(fBase);
    expect(fCons).not.toBe(fBase);
    expect(fMode).not.toBe(fBase);
  });

  test('CoverageWitnessFile round-trips cleanly and rejects invalid inputs', () => {
    const witness: CoverageWitnessFile = {
      version: 1,
      kind: 'coverage',
      obligationId: 'billing::global_cond::adapter_observed::live_pg',
      area: 'billing',
      law: 'global_cond',
      mode: 'reachable',
      adapter: 'live_pg',
      stateOrigin: 'reached',
      guardFingerprint: 'v1:1234567890abcdef',
      seed: 42,
      trace: { version: '0.8', area: 'billing', steps: [{ action: 'charge', args: { n: { $int: '5' } } }] },
      guardStepIndex: 0,
      minimalityVerified: true,
    };
    const json = serializeCoverageWitnessJson(witness);
    const parsed = parseCoverageWitnessJson(json, 'w.json');
    expect(parsed).toEqual(witness);
    expect(checkWitnessCacheFreshness(parsed, 'v1:1234567890abcdef')).toBe('fresh');
    expect(checkWitnessCacheFreshness(parsed, 'v1:deadbeefdeadbeef')).toBe('stale_spec');
    expect(witnessFileNameForObligation(witness.obligationId)).toMatch(
      /^billing_global_cond_adapter_observed_live_pg\.[0-9a-f]{8}\.witness\.json$/,
    );

    expect(() => parseCoverageWitnessJson('{bad', 'bad.json')).toThrow();
    expect(() => parseCoverageWitnessJson(JSON.stringify({ ...witness, version: 2 }), 'v2.json')).toThrow();
    expect(() => parseCoverageWitnessJson(JSON.stringify({ ...witness, mode: 'bogus' }), 'mode.json')).toThrow();
    expect(() => parseCoverageWitnessJson(JSON.stringify({ ...witness, stateOrigin: 'magic' }), 'origin.json')).toThrow();
    expect(() => parseCoverageWitnessJson(JSON.stringify({ ...witness, seed: 1.5 }), 'seed.json')).toThrow();
    expect(() => parseCoverageWitnessJson(JSON.stringify({ ...witness, obligationId: '' }), 'id.json')).toThrow();
    expect(() => parseCoverageWitnessJson(JSON.stringify({ ...witness, guardStepIndex: -1 }), 'idx.json')).toThrow();
    expect(() => parseCoverageWitnessJson(JSON.stringify({ ...witness, guardStepIndex: 1 }), 'oob.json')).toThrow();
    expect(() => parseCoverageWitnessJson(JSON.stringify({ ...witness, missingStepIndex: 1 }), 'moob.json')).toThrow();
    expect(() => parseCoverageWitnessJson(JSON.stringify({ ...witness, trace: { steps: [] } }), 'trace.json')).toThrow();
  });

  test('shrinkTracePreservingPredicate, shrinkTraceSync, and checkGuardStepNecessity', async () => {
    const steps = ['noop1', 'setup', 'noop2', 'trigger', 'noop3', 'noop4'];
    const hitsCoverage = (cand: readonly string[]): boolean => {
      const s = cand.indexOf('setup');
      const t = cand.indexOf('trigger');
      return s !== -1 && t !== -1 && s < t;
    };

    const minimalAsync = await shrinkTracePreservingPredicate(steps, async c => hitsCoverage(c));
    expect(minimalAsync).toEqual(['setup', 'trigger']);
    expect(checkGuardStepNecessity(minimalAsync, 1, hitsCoverage)).toBe(true);
    expect(await checkGuardStepNecessityAsync(minimalAsync, 1, async c => hitsCoverage(c))).toBe(true);
    expect(await checkGuardStepNecessityAsync(steps, 0, async c => hitsCoverage(c))).toBe(false);
    expect(checkGuardStepNecessity(steps, 0, hitsCoverage)).toBe(false);
    expect(checkGuardStepNecessity(steps, 99, hitsCoverage)).toBe(false);

    const failSteps = ['a', 'b', 'boom', 'c', 'd', 'e'];
    const fails = (cand: readonly string[]): boolean => cand.includes('boom');
    const minimalSync = shrinkTraceSync(failSteps, fails);
    expect(minimalSync).toEqual(['boom']);
    expect(await shrinkTracePreservingPredicate(['x', 'y'], () => false)).toEqual(['x', 'y']);
    expect(await shrinkTracePreservingPredicate(['x', 'y'], () => true)).toEqual([]);
  });
});

describe('v0.9 track4 task repro law witness entries', () => {
  test('parses, round-trip formats, and validates law witness repro entries', () => {
    const contractText = `canon task 0.8

task bugfix "Fix discount rounding law" {
  base: "HEAD"

  repro {
    law pricing::discount_safe witness "witnesses/discount.json" on spec
    law pricing::discount_safe witness "witnesses/discount_live.json" on adapter("pg")
    example pricing::"keeps positive" on spec
  }
}
`;
    const parsed = parseTaskContract(contractText, '.canon/task.canon');
    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.ast!.repro.length).toBe(3);
    expect(parsed.ast!.repro[0]!.kind).toBe('law');
    expect(parsed.ast!.repro[1]!.kind).toBe('law');
    expect(parsed.ast!.repro[2]!.kind).toBeUndefined();

    const formatted = formatTaskContract(parsed.ast!);
    const reparsed = parseTaskContract(formatted, '.canon/task.canon');
    expect(reparsed.diagnostics).toEqual([]);
    expect(formatTaskContract(reparsed.ast!)).toBe(formatted);

    // Also accepts unparenthesized adapter "<id>" on law repro entries
    const altText = `canon task 0.8

task bugfix "Alt syntax" {
  base: "HEAD"

  repro {
    law pricing::discount_safe witness "witnesses/d.json" on adapter "pg"
  }
}
`;
    const altParsed = parseTaskContract(altText, '.canon/task.canon');
    expect(altParsed.diagnostics).toEqual([]);
    expect(altParsed.ast!.repro[0]!.target).toMatchObject({ kind: 'adapter', adapterId: 'pg' });

    const specSrc = `canon 0.9
area pricing
  binds adapter pg = "./pg.ts"::pgAdapter
  law discount_safe [pure]
    because "Discount must stay bounded."
  {
    for any x: Int:
      x >= 0
  }
  example "keeps positive"
    because "Sanity check."
  {
    expect 1 == 1
  }
`;
    const { program } = compileArea(specSrc, 'pricing.canon');
    expect(resolveTaskContract(parsed.ast!, program)).toEqual([]);

    const badText = `canon task 0.8
task bugfix "Bad repros" {
  base: "HEAD"
  repro {
    law pricing::missing_law witness "../escape.json" on adapter("unknown")
    law pricing::discount_safe witness "/abs.json" on spec
    law pricing::discount_safe witness "w.json" on spec
    law pricing::discount_safe witness "w.json" on spec
  }
}
`;
    const badParsed = parseTaskContract(badText, '.canon/task.canon');
    expect(badParsed.diagnostics).toEqual([]);
    const diags = resolveTaskContract(badParsed.ast!, program);
    expect(diags.some(d => d.message.includes('missing_law'))).toBe(true);
    expect(diags.some(d => d.message.includes('../escape.json'))).toBe(true);
    expect(diags.some(d => d.message.includes('/abs.json'))).toBe(true);
    expect(diags.some(d => d.message.includes('unknown'))).toBe(true);
    expect(diags.some(d => d.message.includes('Duplicate law repro'))).toBe(true);
  });

  test('evaluateTransplantedLawWitnessRepro evaluates pureArgs and stateful traces against base vs HEAD', () => {
    const baseSpec = `canon 0.9
area mathx
  law non_negative_sq [pure]
    because "Buggy base formula."
  {
    for any x: Int
      where x > 0:
      x - 10 > 0
  }
`;
    const headSpec = `canon 0.9
area mathx
  law non_negative_sq [pure]
    because "Fixed formula."
  {
    for any x: Int
      where x > 0:
      x * x > 0
  }
`;
    const head = compileArea(headSpec, 'mathx.canon');
    const entry: ReproLawWitnessEntry = {
      kind: 'law',
      area: 'mathx',
      lawName: 'non_negative_sq',
      witnessPath: 'witnesses/mathx.json',
      target: { kind: 'spec' },
      span: head.irArea.laws[0]!.span,
    };
    const witness: CoverageWitnessFile = {
      version: 1,
      kind: 'coverage',
      obligationId: 'mathx::non_negative_sq::model_only::model',
      area: 'mathx',
      law: 'non_negative_sq',
      mode: 'pure',
      stateOrigin: 'constructed',
      guardFingerprint: 'v1:0000000000000000',
      seed: 1,
      pureArgs: [{ $int: '3' }],
    };

    const res = evaluateTransplantedLawWitnessRepro({
      entry,
      witness,
      headProgram: head.program,
      baseSpecFiles: [{ path: 'mathx.canon', content: baseSpec }],
      baseSha: 'abcdef1234567890',
      taskFile: '.canon/task.canon',
    });
    expect(res.kind).toBe('ready');

    const alreadyPasses = evaluateTransplantedLawWitnessRepro({
      entry,
      witness: { ...witness, pureArgs: [{ $int: '20' }] },
      headProgram: head.program,
      baseSpecFiles: [{ path: 'mathx.canon', content: baseSpec }],
      baseSha: 'abcdef1234567890',
      taskFile: '.canon/task.canon',
    });
    expect(alreadyPasses.kind).toBe('already_passes_on_base');

    const noBase = evaluateTransplantedLawWitnessRepro({
      entry,
      witness,
      headProgram: head.program,
      baseSpecFiles: [],
      baseSha: 'abcdef1234567890',
      taskFile: '.canon/task.canon',
    });
    expect(noBase.kind).toBe('baseline_error');

    const statefulBase = `canon 0.9
area acct
  state { bal: Int = 0 }
  action deposit(n: Int) -> Int
    because "Deposits non-negative amount."
  {
    requires n >= 0
    state.bal := state.bal + n
    return state.bal
  }
  law positive_bal [reachable]
    because "Balance must be >= 10 after deposit(10)."
  {
    state.bal >= 100
  }
`;
    const statefulHead = statefulBase.replace('state.bal >= 100', 'state.bal >= 10');
    const sHead = compileArea(statefulHead, 'acct.canon');
    const sRes = evaluateTransplantedLawWitnessRepro({
      entry: {
        kind: 'law',
        area: 'acct',
        lawName: 'positive_bal',
        witnessPath: 'witnesses/acct.json',
        target: { kind: 'spec' },
        span: sHead.irArea.laws[0]!.span,
      },
      witness: {
        version: 1,
        kind: 'coverage',
        obligationId: 'acct::positive_bal::model_only::model',
        area: 'acct',
        law: 'positive_bal',
        mode: 'reachable',
        stateOrigin: 'reached',
        guardFingerprint: 'v1:0000000000000000',
        seed: 7,
        trace: { version: '0.8', area: 'acct', steps: [{ action: 'deposit', args: { n: { $int: '10' } } }] },
      },
      headProgram: sHead.program,
      baseSpecFiles: [{ path: 'acct.canon', content: statefulBase }],
      baseSha: '1234567890abcdef',
      taskFile: '.canon/task.canon',
    });
    expect(sRes.kind).toBe('ready');

    // (b) witness area/law identity mismatch -> head_error (E703)
    const mismatch = evaluateTransplantedLawWitnessRepro({
      entry,
      witness: { ...witness, area: 'other_area' },
      headProgram: head.program,
      baseSpecFiles: [{ path: 'mathx.canon', content: baseSpec }],
      baseSha: 'abcdef1234567890',
      taskFile: '.canon/task.canon',
    });
    expect(mismatch.kind).toBe('head_error');
    if (mismatch.kind === 'head_error') expect(mismatch.diagnostic.code).toBe('E703');

    // (c) newly-added trivial HEAD law transplanted into base -> already_passes_on_base (E707)
    const baseNoLaw = `canon 0.9
area mathx
  rule helper(x: Int) -> Int
    because "Buggy helper on base."
  = x - 10
`;
    const headTrivialNewLaw = `canon 0.9
area mathx
  rule helper(x: Int) -> Int
    because "Fixed helper on HEAD."
  = x + 10
  law always_true [pure]
    because "Trivial new law must not falsely pass repro."
  {
    for any x: Int
      where x > 0:
      x == x
  }
`;
    const headRealNewLaw = `canon 0.9
area mathx
  rule helper(x: Int) -> Int
    because "Fixed helper on HEAD."
  = x + 10
  law helper_positive [pure]
    because "Helper must stay positive for positive inputs."
  {
    for any x: Int
      where x > 0:
      helper(x) > 0
  }
`;
    const trivialHead = compileArea(headTrivialNewLaw, 'mathx.canon');
    const trivialRes = evaluateTransplantedLawWitnessRepro({
      entry: {
        kind: 'law',
        area: 'mathx',
        lawName: 'always_true',
        witnessPath: 'w.json',
        target: { kind: 'spec' },
        span: trivialHead.irArea.laws[0]!.span,
      },
      witness: { ...witness, law: 'always_true', pureArgs: [{ $int: '3' }] },
      headProgram: trivialHead.program,
      baseSpecFiles: [{ path: 'mathx.canon', content: baseNoLaw }],
      baseSha: 'abcdef1234567890',
      taskFile: '.canon/task.canon',
    });
    expect(trivialRes.kind).toBe('already_passes_on_base');

    const realHead = compileArea(headRealNewLaw, 'mathx.canon');
    const realRes = evaluateTransplantedLawWitnessRepro({
      entry: {
        kind: 'law',
        area: 'mathx',
        lawName: 'helper_positive',
        witnessPath: 'w.json',
        target: { kind: 'spec' },
        span: realHead.irArea.laws[0]!.span,
      },
      witness: { ...witness, law: 'helper_positive', pureArgs: [{ $int: '3' }] },
      headProgram: realHead.program,
      baseSpecFiles: [{ path: 'mathx.canon', content: baseNoLaw }],
      baseSha: 'abcdef1234567890',
      taskFile: '.canon/task.canon',
    });
    expect(realRes.kind).toBe('ready');

    // (d) coverage witness missing guard on HEAD -> head_error (E708)
    const guardMiss = evaluateTransplantedLawWitnessRepro({
      entry,
      witness: { ...witness, pureArgs: [{ $int: '-5' }] },
      headProgram: head.program,
      baseSpecFiles: [{ path: 'mathx.canon', content: baseSpec }],
      baseSha: 'abcdef1234567890',
      taskFile: '.canon/task.canon',
    });
    expect(guardMiss.kind).toBe('head_error');
    if (guardMiss.kind === 'head_error') expect(guardMiss.diagnostic.code).toBe('E708');

    // Missing pureArgs when law quantifies variables -> explicit head_error
    const noArgs = evaluateTransplantedLawWitnessRepro({
      entry,
      witness: { ...witness, pureArgs: undefined, trace: { version: '0.8', area: 'mathx', steps: [] } },
      headProgram: head.program,
      baseSpecFiles: [{ path: 'mathx.canon', content: baseSpec }],
      baseSha: 'abcdef1234567890',
      taskFile: '.canon/task.canon',
    });
    expect(noArgs.kind).toBe('head_error');
  });
});
