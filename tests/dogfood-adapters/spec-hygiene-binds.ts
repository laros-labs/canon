import type {
  DomainOpacityVerdict,
  ExampleHygieneVerdict,
  LawRecitationVerdict,
  LggCompressionVerdict,
  LggVariationKind,
  SpecHygieneMode,
  SpecLivenessVerdict,
  SpecStrictnessProfile,
} from '../../src/core/canon_guardrails.types.canon.ts';
import {
  DEFAULT_CANON_CONFIG,
  DEFAULT_HYGIENE_CONFIG,
  checkAntiUnifyHygiene,
  checkDomainOpacityHygiene,
  checkExamplesWitnessHygiene,
  checkLawRecitationHygiene,
  checkProgram,
  checkSpecIslandsHygiene,
  effectiveSpecHygieneMode,
  parse,
  type CanonConfig,
  type CheckedFileInput,
  type Diagnostic,
  type HygieneCloneMode,
  type HygieneConfig,
  type SpecStrictnessMode,
} from '../../src/core/index.ts';
import { createMemoProbe } from './probe-helpers.ts';

const toProfile = (p: SpecStrictnessProfile): SpecStrictnessMode =>
  p === 'strictness_strict' ? 'strict' : p === 'strictness_warn' ? 'warn' : 'standard';
const toMode = (m: SpecHygieneMode): HygieneCloneMode => (m === 'hygiene_error' ? 'error' : m === 'hygiene_warn' ? 'warn' : 'off');

function checkSpecs(
  files: Readonly<Record<string, string>>,
  cfg: CanonConfig,
): { program: NonNullable<ReturnType<typeof checkProgram>['program']>; cfg: CanonConfig } {
  const inputs: CheckedFileInput[] = Object.entries(files).map(([file, src]) => {
    const p = parse(src, file, { checkFileName: false });
    if (p.ast === null) throw new Error(`Parse failed for ${file}: ${p.diagnostics.map(d => d.message).join('; ')}`);
    return { file, ast: p.ast };
  });
  const res = checkProgram(inputs);
  if (res.program === null || res.diagnostics.some(d => d.severity === 'error')) {
    throw new Error(
      `Check failed: ${res.diagnostics
        .filter(d => d.severity === 'error')
        .map(d => `${d.code}: ${d.message}`)
        .join('; ')}`,
    );
  }
  return { program: res.program, cfg };
}

const warnCfg = (extraHygiene?: Partial<HygieneConfig>, enumAllow?: CanonConfig['boundaries']['enum_branch_allow']): CanonConfig => ({
  ...DEFAULT_CANON_CONFIG,
  hygiene: { ...DEFAULT_HYGIENE_CONFIG, spec_strictness: 'warn', ...extraHygiene },
  boundaries: enumAllow ? { ...DEFAULT_CANON_CONFIG.boundaries, enum_branch_allow: enumAllow } : DEFAULT_CANON_CONFIG.boundaries,
});

/** Calls live `effectiveSpecHygieneMode` with real `HygieneConfig` overrides and deny-list entries. */
export function liveResolveSpecHygieneMode(
  profile: SpecStrictnessProfile,
  hasOverride: boolean,
  overrideMode: SpecHygieneMode,
  inDenyList: boolean,
): SpecHygieneMode {
  const hygiene: HygieneConfig = {
    ...DEFAULT_HYGIENE_CONFIG,
    spec_strictness: toProfile(profile),
    ...(hasOverride ? { law_recitation: toMode(overrideMode) } : {}),
    ...(inDenyList ? { deny: ['W528'] } : {}),
  };
  return effectiveSpecHygieneMode(hygiene, 'chk_law_recitation', 'W528');
}

const lawCache = createMemoProbe((key: string): LawRecitationVerdict => {
  const [extS, parityS, errUnchS, pureRecS, refuseRecS, ckvS] = key.split('|');
  const hasExt = extS === 'true',
    claimsParity = parityS === 'true',
    errUnch = errUnchS === 'true';
  const pureRec = pureRecS === 'true',
    refuseRec = refuseRecS === 'true',
    ckv = ckvS === 'true';
  const hdr = hasExt ? '  binds fn ext_fn(x: Int) -> Int = "./ext.ts"::extFn\n' : '';
  let law: string;
  if (errUnch) {
    law = `law p [reachable] because "Err unchanged." { for any step act(x) -> r: is_err(r) implies unchanged_all }`;
  } else if (ckv) {
    law = `law p [reachable] because "CKV vacuity." { for any step act(x) -> r: (state.locked and not state.locked) implies x > 0 }`;
  } else if (hasExt) {
    law = `law ${claimsParity ? 'matches_ext' : 'p'} [pure] because "Bound law." { for any x: Int: ext_fn(x) == ext_fn(x) }`;
  } else if (claimsParity) {
    law = `law matches_score [pure] because "Fake parity." { for any x: Int, y: Int: dbl(x + y) == dbl(y + x) }`;
  } else if (pureRec) {
    law = `law p [pure] because "Pure echo." { for any x: Int: dbl(x) == x + x }`;
  } else if (refuseRec) {
    law = `law p [any] because "Refuse echo." { for any s: state, step act(x) -> r: at(s, state.locked) implies is_err(r) }`;
  } else {
    law = `law p [pure] because "Commutative." { for any x: Int, y: Int: dbl(x + y) == dbl(y + x) }`;
  }
  const spec = `canon 1.0\narea a\n${hdr}enum E = bad\nrule dbl(x: Int) -> Int because "Double input value." = x + x\nstate { n: Int = 0, locked: Bool = false }\naction act(x: Int) -> Int ! E because "Add positive delta." { requires x > 0 refuse when state.locked => bad state.n := state.n + x return state.n }\n${law}\n`;
  const { program, cfg } = checkSpecs({ 'a.canon': spec }, warnCfg());
  const msgs = checkLawRecitationHygiene(program, cfg)
    .map((d: Diagnostic) => d.message)
    .join('\n');
  if (msgs.includes('unchanged_all')) return 'law_err_unchanged_tautology_w528';
  if (msgs.includes('vacuous')) return 'law_ckv_vacuous_antecedent_w528';
  if (msgs.includes('parity/live')) return 'law_fake_parity_w528';
  if (msgs.includes('pure recitation')) return 'law_pure_recitation_w528';
  if (msgs.includes('refuse guard')) return 'law_refuse_recitation_w528';
  return 'law_hygiene_ok';
});

/** Invokes live `checkLawRecitationHygiene` on synthesized Canon specs. */
export function liveClassifyLawRecitation(
  hasExternalBind: boolean,
  claimsParityName: boolean,
  hasErrOrQueryUnchanged: boolean,
  reducesToPureRecitation: boolean,
  entailsSingleRefuseBranch: boolean,
  hasCkvVacuousConjunct: boolean,
): LawRecitationVerdict {
  return lawCache(
    `${hasExternalBind}|${claimsParityName}|${hasErrOrQueryUnchanged}|${reducesToPureRecitation}|${entailsSingleRefuseBranch}|${hasCkvVacuousConjunct}`,
  );
}

const liveCache = createMemoProbe((key: string): SpecLivenessVerdict => {
  const [reachS, pubS, twinS] = key.split('|');
  const reach = reachS === 'true',
    isPub = pubS === 'true',
    twin = twinS === 'true';
  const targetName = twin ? 'BaseV2' : 'Target';
  const pubKw = isPub ? 'pub ' : '';
  const stateDecl = reach
    ? `state { b: Base = ${twin ? 'b_one' : 'b_alpha'}, t: ${targetName} = t_one }`
    : `state { b: Base = ${twin ? 'b_one' : 'b_alpha'} }`;
  const actBody = reach ? `state.b := ${twin ? 'b_one' : 'b_alpha'}\n  state.t := t_one` : `state.b := ${twin ? 'b_one' : 'b_alpha'}`;
  const spec = `canon 1.0\narea a\n${twin ? 'pub ' : ''}enum Base = ${twin ? 'b_one | b_two | b_three' : 'b_alpha | b_beta'}\n${pubKw}enum ${targetName} = t_one | t_two | t_three\n${stateDecl}\naction go() because "Keep roots live." {\n  ${actBody}\n}\n`;
  const { program, cfg } = checkSpecs({ 'a.canon': spec }, warnCfg());
  const msgs = checkSpecIslandsHygiene(program, cfg)
    .filter(d => d.message.includes(targetName))
    .map(d => d.message)
    .join('\n');
  if (msgs.includes('shadow twin')) return 'decl_shadow_twin_w529';
  if (msgs.includes('spec island')) return 'decl_spec_island_w529';
  return 'decl_live_ok';
});

/** Invokes live `checkSpecIslandsHygiene` on synthesized Canon specs. */
export function liveClassifySpecLiveness(
  reachableFromLiveRoot: boolean,
  isPubSurface: boolean,
  hasStructuralShadowTwin: boolean,
): SpecLivenessVerdict {
  return liveCache(`${reachableFromLiveRoot}|${isPubSurface}|${hasStructuralShadowTwin}`);
}

const domCache = createMemoProbe((key: string): DomainOpacityVerdict => {
  const [brS, allowS, pureS, forS, locS] = key.split('|');
  const br = brS === 'true',
    allow = allowS === 'true',
    isPure = pureS === 'true',
    touchesFor = forS === 'true',
    touchesLoc = locS === 'true';
  const owner = `canon 1.0\narea owner\npub enum Priv = p_a | p_b\npub record Tok { p: Priv }\n`;
  const params = [...(touchesFor || br ? ['t: Tok'] : []), ...(touchesLoc ? ['l: Loc'] : [])].join(', ');
  const brExpr = `match t.p { | p_a => true | p_b => false }`;
  const useAction = !isPure || (br && !touchesFor);
  const consBody = !useAction
    ? `rule check(${params}) -> Bool because "Check domain opacity." = ${br ? brExpr : 'true'}`
    : `state { n: Int = 0 }\naction run(${params}) because "Run state update." { ${br ? `requires ${brExpr}\n  ` : ''}state.n := state.n + 1 }`;
  const cons = `canon 1.0\narea cons\nuse owner::{ Priv, Tok }\n${touchesLoc ? 'record Loc { v: Int }\n' : ''}${consBody}\n`;
  const enumAllow = allow ? [{ enum: 'Priv', area: 'owner', folders: [], areas: ['cons'], except: [] }] : undefined;
  const { program, cfg } = checkSpecs({ 'owner.canon': owner, 'cons.canon': cons }, warnCfg(undefined, enumAllow));
  const msgs = checkDomainOpacityHygiene(program, cfg)
    .map(d => d.message)
    .join('\n');
  if (msgs.includes('branches on foreign')) return 'foreign_ctor_branch_w530';
  if (msgs.includes('exclusively on foreign')) return 'foreign_footprint_gravity_w530';
  return 'domain_opacity_ok';
});

/** Invokes live `checkDomainOpacityHygiene` on synthesized Canon specs. */
export function liveClassifyDomainOpacity(
  branchesForeignCtor: boolean,
  ownerOpenOrAllowed: boolean,
  isPureNonReader: boolean,
  touchesForeignDomainType: boolean,
  touchesLocalDomainType: boolean,
): DomainOpacityVerdict {
  return domCache(`${branchesForeignCtor}|${ownerOpenOrAllowed}|${isPureNonReader}|${touchesForeignDomainType}|${touchesLocalDomainType}`);
}

const lggCache = createMemoProbe((key: string): LggCompressionVerdict => {
  const [variation, g2S, g3S] = key.split('|') as [LggVariationKind, string, string];
  const n = g3S === 'true' ? 3 : g2S === 'true' ? 2 : 1;
  let body: string;
  switch (variation) {
    case 'lgg_none':
      body = `rule f(x: Int) -> Int because "Identity rule." = x\nlaw l1 [pure] because "Check identity property." { for any x: Int: f(x) == x }`;
      break;
    case 'lgg_finite_enum_full':
      body = `enum E = e1 | e2\nrule f(e: E) -> Bool because "Check enum value." = e == e1\n${['e1', 'e2']
        .slice(0, n)
        .map((m, i) => `law l${i} [pure] because "Check enum case ${i}." { (f(${m}) or f(${m})) implies (f(${m}) == true) }`)
        .join('\n')}`;
      break;
    case 'lgg_finite_enum_partial':
      body = `enum E = e1 | e2 | e3\nrule f(e: E) -> Bool because "Check enum value." = e == e1\n${['e1', 'e2', 'e3']
        .slice(0, n)
        .map((m, i) => `law l${i} [pure] because "Check enum case ${i}." { (f(${m}) or f(${m})) implies (f(${m}) == true) }`)
        .join('\n')}`;
      break;
    case 'lgg_sibling_subsets':
      body = `enum E = e1 | e2 | e3\n  subset S1 = e1\n  subset S2 = e2\n  subset S3 = e3\nrule f(e: E) -> Bool because "Check non-first enum value." = e != e1\n${[
        'S1',
        'S2',
        'S3',
      ]
        .slice(0, n)
        .map((s, i) => `law l${i} [pure] because "Check subset slice ${i}." { for any r: ${s}: (f(r) and true) == (r != e1) }`)
        .join('\n')}`;
      break;
    case 'lgg_step_action_names':
      body = `enum Err = bad\nstate { n: Int = 0, locked: Bool = false }\n${Array.from({ length: n }, (_, i) => `action a${i}(x: Int) -> Int ! Err because "Update state slot ${i}." { refuse when state.locked => bad state.n := x return state.n }\nlaw l${i} [any] because "Check locked refusal ${i}." { for any s: state, step a${i}(x) -> r: at(s, state.locked) implies is_err(r) }`).join('\n')}`;
      break;
    case 'lgg_repeated_refuse_guard':
      body = `enum Err = bad\nstate { n: Int = 0, f1: Bool = false, f2: Bool = false, f3: Bool = false }\n${Array.from({ length: n }, (_, i) => `action a${i}(x: Int) -> Int ! Err because "Update state slot ${i}." { refuse when state.f1 or state.f2 or state.f3 or state.n < 0 => bad state.n := x return state.n }`).join('\n')}`;
      break;
  }
  const { program, cfg } = checkSpecs({ 'a.canon': `canon 1.0\narea a\n${body}\n` }, warnCfg());
  const msgs = checkAntiUnifyHygiene(program, cfg)
    .map(d => d.message)
    .join('\n');
  if (msgs.includes('unroll finite')) return 'lgg_unrolled_quantifier_w531';
  if (msgs.includes('sibling subsets')) return 'lgg_subset_sliced_w531';
  if (msgs.includes('repeat the same postcondition')) return 'lgg_use_on_tag_w531';
  if (msgs.includes('refuse-when guard')) return 'lgg_extract_guard_rule_w531';
  return 'lgg_ok';
});

/** Invokes live `checkAntiUnifyHygiene` on synthesized Canon specs. */
export function liveClassifyLggCompression(
  variation: LggVariationKind,
  groupSizeGe2: boolean,
  groupSizeGe3: boolean,
): LggCompressionVerdict {
  return lggCache(`${variation}|${groupSizeGe2}|${groupSizeGe3}`);
}

const exCache = createMemoProbe((key: string): ExampleHygieneVerdict => {
  const [olS, osS, stS, zStepS, opS, cwS, zmS] = key.split('|');
  const overLine = olS === 'true',
    overStep = osS === 'true',
    stateful = stS === 'true';
  const zeroStep = zStepS === 'true',
    overPure = opS === 'true',
    checkWit = cwS === 'true',
    zeroMarg = zmS === 'true';
  const stateHdr =
    stateful || overStep
      ? `state { n: Int = 0 }\naction inc(d: Int) because "Increment counter." { requires d > 0 state.n := state.n + d }\n`
      : '';
  const bodyLines: string[] = [];
  if (stateful) bodyLines.push('given state.n = 0');
  if (overStep) bodyLines.push('step inc(1)', 'step inc(1)', 'step inc(1)');
  else if (!zeroStep && stateful) bodyLines.push('step inc(1)');
  if (overPure) bodyLines.push(...Array.from({ length: 16 }, (_, i) => `expect dbl(${i + 1}) == ${(i + 1) * 2}`));
  else bodyLines.push(stateful && !zeroStep ? 'expect state.n >= 1' : 'expect dbl(1) == 2');
  if (overLine) while (bodyLines.length < 25) bodyLines.push('expect dbl(1) == 2');
  const ex1 = `example "e1" because "First hygiene example." {\n${bodyLines.map(l => `  ${l}`).join('\n')}\n}`;
  const ex2 = zeroMarg ? `\nexample "e2" because "Second hygiene example." {\n${bodyLines.map(l => `  ${l}`).join('\n')}\n}` : '';
  const spec = `canon 1.0\narea a\nrule dbl(x: Int) -> Int because "Double input value." = x * 2\n${stateHdr}${ex1}${ex2}\n`;
  const cfg = warnCfg({ max_example_lines: 24, max_example_steps: 2, witness_redundancy: checkWit ? 'warn' : 'off' });
  const { program } = checkSpecs({ 'a.canon': spec }, cfg);
  const diags = checkExamplesWitnessHygiene(program, cfg);
  const msgs = diags.map(d => `${d.code}:${d.message}`).join('\n');
  if (msgs.includes('lines (max')) return 'example_over_lines_w532';
  if (msgs.includes('step statements (max')) return 'example_over_steps_w532';
  if (msgs.includes('pure dump')) return 'example_pure_dump_w532';
  if (msgs.includes('W533:')) return 'example_zero_marginal_witness_w533';
  return 'example_hygiene_ok';
});

/** Invokes live `checkExamplesWitnessHygiene` on synthesized Canon specs. */
export function liveClassifyExampleHygiene(
  overLineCap: boolean,
  overStepCap: boolean,
  areaIsStateful: boolean,
  hasZeroSteps: boolean,
  overPureExpectCap: boolean,
  checkWitnessEnabled: boolean,
  hasZeroMarginalCoverage: boolean,
): ExampleHygieneVerdict {
  return exCache(
    `${overLineCap}|${overStepCap}|${areaIsStateful}|${hasZeroSteps}|${overPureExpectCap}|${checkWitnessEnabled}|${hasZeroMarginalCoverage}`,
  );
}
