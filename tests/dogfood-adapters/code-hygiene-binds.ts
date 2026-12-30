import type {
  AdapterHonestyVerdict,
  CodeIslandVerdict,
  PolicyShadowVerdict,
  TestHygieneVerdict,
} from '../../src/core/canon_guardrails.types.canon.ts';
import {
  DEFAULT_CANON_CONFIG,
  DEFAULT_HYGIENE_CONFIG,
  checkProgram,
  parse,
  type CanonConfig,
  type CheckedFileInput,
  type Diagnostic,
  type TargetAnalysisContext,
} from '../../src/core/index.ts';
import { analyzeTsHygiene } from '../../src/targets/ts/hygiene.ts';
import { createMemoProbe } from './probe-helpers.ts';

function runTsCodeHygiene(
  specs: Readonly<Record<string, string>>,
  files: ReadonlyArray<{ readonly path: string; readonly content: string }>,
  hygieneOverrides?: Partial<CanonConfig['hygiene']>,
): readonly Diagnostic[] {
  const inputs: CheckedFileInput[] = Object.entries(specs).map(([file, src]) => {
    const p = parse(src, file, { checkFileName: false });
    if (p.ast === null || p.diagnostics.some(d => d.severity === 'error')) {
      throw new Error(`Parse failed for ${file}: ${p.diagnostics.map(d => `${d.code}: ${d.message}`).join('; ')}`);
    }
    return { file, ast: p.ast };
  });
  const checked = checkProgram(inputs);
  if (checked.program === null || checked.diagnostics.some(d => d.severity === 'error')) {
    throw new Error(
      `Check failed: ${checked.diagnostics
        .filter(d => d.severity === 'error')
        .map(d => `${d.code}: ${d.message}`)
        .join('; ')}`,
    );
  }
  const config: CanonConfig = {
    ...DEFAULT_CANON_CONFIG,
    hygiene: { ...DEFAULT_HYGIENE_CONFIG, code_strictness: 'warn', ...hygieneOverrides },
  };
  const ctx: TargetAnalysisContext = { program: checked.program, config, workspaceRoot: '/virtual/code-hygiene-probe', files };
  return analyzeTsHygiene(ctx);
}

const policyCache = createMemoProbe((key: string): PolicyShadowVerdict => {
  const [exemptS, exactS, sharesS, shingleS] = key.split('|');
  const isExempt = exemptS === 'true';
  const exact = exactS === 'true';
  const shares = sharesS === 'true';
  const shingleGe75 = shingleS === 'true';

  const spec = `canon 1.0
area orders
  owns code "src/orders.ts"
  ${isExempt ? 'binds fn can_export_live(ctx: OrderCtx, limit: Int) -> Bool = "../src/orders.ts"::canExport\n' : ''}
pub record OrderCtx { total: Int, active: Bool, role: String }
pub rule can_export(ctx: OrderCtx, limit: Int) -> Bool
  because "Allow export for active admins or owners with positive totals under limit."
  = ctx.active and (ctx.total > 0) and (ctx.total <= limit) and ((ctx.role == "admin") or (ctx.role == "owner"))
`;
  let body: string;
  if (exact) {
    body = `return ctx.active && ctx.total > 0 && ctx.total <= limit && ['admin', 'owner'].includes(ctx.role);`;
  } else if (shares && shingleGe75) {
    body = `return ctx.active && ctx.total > 0 && ctx.total <= limit && ['admin', 'owner', 'super'].includes(ctx.role);`;
  } else if (shares) {
    body = `return ctx.total >= 100 && ctx.role.length > 0;`;
  } else {
    body = `return a + b > c && d < e;`;
  }
  const sig =
    shares || exact || isExempt
      ? 'export function canExport(ctx: OrderCtx, limit: number): boolean'
      : 'export function unrelatedMath(a: number, b: number, c: number, d: number, e: number): boolean';
  const targetPath = isExempt ? 'tests/.canon-gen/orders.gen.ts' : 'src/orders.ts';
  const diags = runTsCodeHygiene({ 'specs/orders.canon': spec }, [{ path: targetPath, content: `${sig} {\n  ${body}\n}\n` }], {
    policy_shadow: 'warn',
    adapter_honesty: 'off',
    code_islands: 'off',
    test_hygiene: 'off',
  });
  const w534 = diags.find(d => d.code === 'W534');
  if (w534 === undefined) return 'policy_shadow_ok';
  if (w534.message.includes('drifted shadow')) return 'policy_drifted_domain_shadow_w534';
  return 'policy_exact_egraph_shadow_w534';
});

/** Live non-circular probe invoking `analyzeTsHygiene` (`W534`) on synthesized TS policies. */
export function liveClassifyPolicyShadow(
  isGeneratedOrBoundTarget: boolean,
  exactEgraphMatch: boolean,
  sharesDomainTypes: boolean,
  shingleOverlapGe75: boolean,
): PolicyShadowVerdict {
  return policyCache(`${isGeneratedOrBoundTarget}|${exactEgraphMatch}|${sharesDomainTypes}|${shingleOverlapGe75}`);
}

const honestyCache = createMemoProbe((key: string): AdapterHonestyVerdict => {
  const [inAdapterS, importsOracleS, hollowS, inOwnedS, domainCastS] = key.split('|');
  const inAdapter = inAdapterS === 'true';
  const importsOracle = importsOracleS === 'true';
  const hollow = hollowS === 'true';
  const inOwned = inOwnedS === 'true';
  const domainCast = domainCastS === 'true';

  const spec = `canon 1.0
area billing
  ${inOwned ? 'owns code "src/billing.ts"\n' : ''}
  ${inAdapter ? 'binds adapter billing_adapter = "../src/billing.ts"::BillingAdapter\n' : ''}
pub record Invoice { amount: Int }
pub rule charge_ok(x: Int) -> Bool because "Positive charge amount." = x > 0
`;
  const lines: string[] = [];
  if (importsOracle) {
    lines.push(`import { chargeOk as genCharge } from './gen/billing.rules.canon.ts';`);
  }
  if (domainCast) {
    lines.push(`export function loadInvoice(raw: string): Invoice { return JSON.parse(raw) as Invoice; }`);
  } else {
    lines.push(`export function loadInvoice(inv: Invoice): boolean { return inv.amount > 0; }`);
  }
  if (hollow) {
    lines.push(`export const BillingAdapter = { step(driver: unknown) { try { return Boolean(driver); } catch {} return true; } };`);
    lines.push(`export function step(driver: unknown) { try { return Boolean(driver); } catch {} return true; }`);
  } else {
    lines.push(`export const BillingAdapter = { step(driver: unknown) { return Boolean(driver); } };`);
  }
  if (importsOracle) {
    lines.push(`export function chargeOk(x: number): boolean { return genCharge(x); }`);
  } else {
    lines.push(`export function chargeOk(x: number): boolean { return x > 0; }`);
  }
  const filePath = inAdapter || inOwned ? 'src/billing.ts' : 'src/misc.ts';
  const diags = runTsCodeHygiene({ 'specs/billing.canon': spec }, [{ path: filePath, content: `${lines.join('\n')}\n` }], {
    policy_shadow: 'off',
    adapter_honesty: 'warn',
    code_islands: 'off',
    test_hygiene: 'off',
  });
  const w535 = diags.filter(d => d.code === 'W535');
  if (w535.some(d => d.message.includes('oracle/rules'))) return 'adapter_oracle_echo_w535';
  if (w535.some(d => d.message.toLowerCase().includes('hollow') || d.message.toLowerCase().includes('swallow'))) {
    return 'adapter_hollow_hook_w535';
  }
  if (w535.some(d => d.message.includes('JSON.parse') || d.message.includes('cast'))) {
    return 'boundary_cast_bypass_w535';
  }
  return 'adapter_honesty_ok';
});

/** Live non-circular probe invoking `analyzeTsHygiene` (`W535`) on synthesized adapter/prod files. */
export function liveClassifyBoundaryHonesty(
  inAdapterOrBindsFile: boolean,
  importsGeneratedOracleOrRules: boolean,
  hasHollowHookOrSwallowedErr: boolean,
  inOwnedProdFile: boolean,
  hasDomainCastOrUncheckedParse: boolean,
): AdapterHonestyVerdict {
  return honestyCache(
    `${inAdapterOrBindsFile}|${importsGeneratedOracleOrRules}|${hasHollowHookOrSwallowedErr}|${inOwnedProdFile}|${hasDomainCastOrUncheckedParse}`,
  );
}

const islandCache = createMemoProbe((key: string): CodeIslandVerdict => {
  const [hasTwinS, isEpS, hasCallerS] = key.split('|');
  const hasTwin = hasTwinS === 'true';
  const isEp = isEpS === 'true';
  const hasCaller = hasCallerS === 'true';

  const spec = `canon 1.0
area acct
  owns code "src/acct.ts"
  ${isEp ? 'binds fn target_fn(x: Int) -> Int = "../src/acct.ts"::targetFn\n' : ''}
pub rule ok_acct(x: Int) -> Bool because "Non-negative account id." = x >= 0
`;
  const files: Array<{ path: string; content: string }> = [
    {
      path: 'src/acct.ts',
      content: hasTwin
        ? `export interface OrderDto { id: string; total: number; currency: string; active: boolean; }\nexport interface OrderDtoV2 { id: string; total: number; currency: string; active: boolean; }\nexport function targetFn(x: number): number { return x + 1; }\n`
        : `export function targetFn(x: number): number { return x + 1; }\n`,
    },
  ];
  if (hasCaller) {
    files.push({ path: 'src/app.ts', content: `import { targetFn } from './acct.ts';\nexport const out = targetFn(1);\n` });
  }
  const diags = runTsCodeHygiene({ 'specs/acct.canon': spec }, files, {
    policy_shadow: 'off',
    adapter_honesty: 'off',
    code_islands: 'warn',
    test_hygiene: 'off',
  });
  const w536 = diags.filter(d => d.code === 'W536');
  if (w536.some(d => d.message.includes('shadow/revision twin'))) return 'code_shadow_twin_w536';
  if (w536.some(d => d.message.includes('targetFn'))) return 'code_test_only_or_dead_export_w536';
  return 'code_decl_live_ok';
});

/** Live non-circular probe invoking `analyzeTsHygiene` (`W536`) on synthesized export/twin files. */
export function liveClassifyCodeIslandOrTwin(
  hasRevisionOrStructuralTwin: boolean,
  isEntrypointOrBoundOrReexported: boolean,
  hasNonTestCaller: boolean,
): CodeIslandVerdict {
  return islandCache(`${hasRevisionOrStructuralTwin}|${isEntrypointOrBoundOrReexported}|${hasNonTestCaller}`);
}

const testCache = createMemoProbe((key: string): TestHygieneVerdict => {
  const [vacuousS, mockS, reciteS, unrolledS] = key.split('|');
  const vacuous = vacuousS === 'true';
  const mocks = mockS === 'true';
  const recites = reciteS === 'true';
  const unrolled = unrolledS === 'true';

  const spec = `canon 1.0
area mathx
  binds fn add_one(x: Int) -> Int = "../src/mathx.ts"::addOne
law add_one_eq [pure] because "Increment equals input plus one." {
  for any x: Int: add_one(x) == x + 1
}
`;
  const testLines: string[] = [
    `import { expect, test${mocks ? ', vi' : ''} } from 'bun:test';`,
    `import { addOne } from '../src/mathx.ts';`,
  ];
  if (mocks) testLines.push(`vi.mock('../src/mathx.ts', () => ({ addOne: (x: number) => x + 1 }));`);
  const bodyStmts: string[] = [];
  if (vacuous) {
    if (recites) bodyStmts.push(`const _r = addOne(1); void _r;`);
    bodyStmts.push(`expect(true).toBe(true);`);
  } else if (recites) {
    bodyStmts.push(`expect(addOne(1)).toBe(2);`);
  } else {
    bodyStmts.push(`const n = Date.now(); expect(addOne(n)).toBe(n + 1);`);
  }
  if (unrolled) {
    const makeUnrolled = (idx: number, c1: number, c2: number, exp: number) =>
      vacuous
        ? `test('u${idx}', () => { ${recites ? `const _r = addOne(${idx}); void _r;` : `const n = Date.now(); const a = addOne(n) + ${c1}; const b = a * ${c2}; void b;`} expect(true).toBe(true); });`
        : recites
          ? `test('u${idx}', () => { const a = addOne(${c1}) + ${c2}; const b = a * ${idx}; expect(addOne(${idx})).toBe(${exp}); });`
          : `test('u${idx}', () => { const n = Date.now(); const a = addOne(n) + ${c1}; const b = a * ${c2}; expect(b).toBe(${exp}); });`;
    testLines.push(makeUnrolled(1, 10, 2, 24), makeUnrolled(2, 20, 3, 69), makeUnrolled(3, 30, 4, 136));
  } else {
    testLines.push(`test('target', () => { ${bodyStmts.join(' ')} });`);
  }
  const diags = runTsCodeHygiene(
    { 'specs/mathx.canon': spec },
    [
      { path: 'src/mathx.ts', content: `export function addOne(x: number): number { return x + 1; }\n` },
      { path: 'tests/mathx.test.ts', content: `${testLines.join('\n')}\n` },
    ],
    { policy_shadow: 'off', adapter_honesty: 'off', code_islands: 'off', test_hygiene: 'warn' },
  );
  const w537 = diags.filter(d => d.code === 'W537');
  if (w537.some(d => d.message.includes('vacuous') || d.message.includes('mocks') || d.message.includes('trivial'))) {
    return 'test_vacuous_or_self_mock_w537';
  }
  if (w537.some(d => d.message.includes('recites'))) return 'test_bound_rule_recitation_w537';
  if (w537.some(d => d.message.includes('Unrolled test clone group'))) return 'test_unrolled_clone_group_w537';
  return 'test_hygiene_ok';
});

/** Live non-circular probe invoking `analyzeTsHygiene` (`W537`) on synthesized TS test files. */
export function liveClassifyTestHygiene(
  hasZeroOrTrivialAssertions: boolean,
  mocksSubjectUnderTest: boolean,
  recitesExhaustivelyBoundRule: boolean,
  unrolledCloneGroupGe3: boolean,
): TestHygieneVerdict {
  return testCache(`${hasZeroOrTrivialAssertions}|${mocksSubjectUnderTest}|${recitesExhaustivelyBoundRule}|${unrolledCloneGroupGe3}`);
}
