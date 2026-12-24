import { HandleTable } from '../../src/core/adapter.ts';
import { checkProgram } from '../../src/core/checker.ts';
import type { ProgramEnv } from '../../src/core/env.ts';
import { getOrLowerArea } from '../../src/core/ir/lower.ts';
import { extractAreaLawObligations } from '../../src/core/law-obligations.ts';
import { parse } from '../../src/core/parser.ts';
import { computeLawGuardFingerprint, type CoverageWitnessFile } from '../../src/core/runtime/coverage-witness.ts';
import { parseCanonConfig } from '../../src/core/config.ts';
import type {
  CachedWitnessDisposition,
  CachedWitnessReplayOutcome,
  ProjectionBatchVerdict,
  ProjectionKeyKind,
  ProtocolChannel,
  ProtocolTranslationAction,
  ProtocolValueRole,
} from '../../src/core/runtime/canon_witnesses.types.canon.ts';
import { decodeWitness } from '../../src/core/runtime/witness-decode.ts';
import type { ReproGuardOutcome, TaskReproDomainStatus } from '../../src/core/task/canon_task.types.canon.ts';
import { evaluateTransplantedLawWitnessRepro } from '../../src/core/task/repro.ts';
import { replayPureCachedWitness } from '../../src/targets/ts/law-obligations-helpers.ts';
import {
  decodeProjectedEntities,
  makeTaggedHandleRef,
  translateInboundProtocolValue,
  translateOutboundProtocolValue,
} from '../../src/targets/ts/protocol-codec.ts';
import type { AreaRunnerContext } from '../../src/targets/ts/runner-types.ts';

const EMPTY_SPAN = { start: { line: 1, col: 1, offset: 0 }, end: { line: 1, col: 1, offset: 0 } };
const EMPTY_SNAP = { atoms: {}, entities: {}, state: {}, bounds: {}, nextEntityIds: {} };

const EMAIL_SPEC = `
canon 0.9
area email_t2
pub type Email = String where len(self) >= 3 and contains(self, "@")
rule ok_email(e: Email) -> Bool because "Email non-empty." = len(e) > 0
law email_valid [pure] because "Valid emails satisfy ok_email." {
  for any e: Email: len(e) >= 0 implies ok_email(e)
}
`;

function compileSingle(source: string, file: string): ProgramEnv {
  const parsed = parse(source, file, { checkFileName: false });
  if (parsed.ast === null || parsed.diagnostics.some(d => d.severity === 'error')) {
    throw new Error(`Parse failed (${file}): ${parsed.diagnostics.map(d => `${d.code}:${d.message}`).join('; ')}`);
  }
  const checked = checkProgram([{ file, ast: parsed.ast }], { skipRuntimeChecks: true });
  const errs = checked.diagnostics.filter(d => d.severity === 'error');
  if (errs.length > 0) throw new Error(`Check failed (${file}): ${errs.map(d => `${d.code}:${d.message}`).join('; ')}`);
  return checked.program;
}

const emailProgCache = compileSingle(EMAIL_SPEC, 'email_t2.canon');
const emailArea = emailProgCache.areas.get('email_t2')!;
const emailIr = getOrLowerArea(emailArea, emailProgCache);
const emailLaw = emailIr.laws.find(l => l.name === 'email_valid')!;
const emailFp = computeLawGuardFingerprint(emailLaw, emailIr, emailProgCache);

/** F18: Calls live `decodeWitness` against a real `Email` refinement law. */
export function liveF18ClassifyCachedWitness(
  fingerprintMatches: boolean,
  versionMatches: boolean,
  identityMatches: boolean,
  arityMatches: boolean,
  argsInDomain: boolean,
  handlesLive: boolean,
  traceLegal: boolean,
): CachedWitnessDisposition {
  const raw = {
    version: versionMatches ? 1 : 2,
    kind: 'coverage',
    obligationId: 'email_t2::email_valid:pure:init',
    area: identityMatches ? 'email_t2' : 'wrong_area',
    law: 'email_valid',
    mode: 'pure',
    stateOrigin: 'init',
    guardFingerprint: fingerprintMatches ? emailFp : 'v1:0000000000000000',
    seed: 7,
    pureArgs: arityMatches ? [argsInDomain ? 'a@b.com' : ''] : ['a@b.com', 'extra'],
  };
  const report = decodeWitness({
    raw,
    expectedFingerprint: emailFp,
    expectedArea: 'email_t2',
    expectedLaw: 'email_valid',
    expectedVarTypes: emailLaw.quantifiers.flatMap(q => (q.kind === 'vars' ? q.names.map(() => q.varType) : [])),
    areaEnv: emailArea,
    program: emailProgCache,
    handlesLive,
    traceLegal,
  });
  return report.disposition;
}

const replayCache = new Map<string, CachedWitnessReplayOutcome>();
/** F18: Runs live `replayPureCachedWitness` to verify cached replay outcomes before fresh search. */
export function liveF18CachedWitnessReplay(
  disposition: CachedWitnessDisposition,
  guardHit: boolean,
  lawHolds: boolean,
): CachedWitnessReplayOutcome {
  const key = `${disposition}|${guardHit}|${lawHolds}`;
  const cached = replayCache.get(key);
  if (cached !== undefined) return cached;
  const spec =
    disposition === 'witness_invalid_rescan'
      ? EMAIL_SPEC
      : lawHolds
        ? `canon 0.9\narea r_t2\nlaw l_t2 [pure] because "Guarded law." { for any x: Int: (x > 100) implies (x > 0) }\n`
        : `canon 0.9\narea r_t2\nlaw l_t2 [pure] because "Failing guarded law." { for any x: Int: (x > 100) implies (x < 0) }\n`;
  const areaName = disposition === 'witness_invalid_rescan' ? 'email_t2' : 'r_t2';
  const lawName = disposition === 'witness_invalid_rescan' ? 'email_valid' : 'l_t2';
  const pureArgs = disposition === 'witness_invalid_rescan' ? [''] : guardHit ? [150] : [1];
  const prog = compileSingle(spec, `${areaName}.canon`);
  const area = prog.areas.get(areaName)!;
  const irArea = getOrLowerArea(area, prog);
  const irLaw = irArea.laws.find(l => l.name === lawName)!;
  const ob = extractAreaLawObligations(area, prog).find(o => o.law === lawName)!;
  const ctx: AreaRunnerContext = {
    area,
    program: prog,
    config: parseCanonConfig(''),
    workspaceRoot: '.',
    oracle: { createInitialState: () => EMPTY_SNAP } as unknown as AreaRunnerContext['oracle'],
    oraclePath: `${areaName}.oracle.ts`,
    outGenDir: '.',
    boundAdapters: [],
  };
  const rawWitness = {
    version: 1,
    kind: disposition === 'witness_replay_ok' && guardHit && !lawHolds ? 'failure' : 'coverage',
    obligationId: ob.id,
    area: areaName,
    law: lawName,
    mode: 'pure',
    stateOrigin: 'constructed',
    guardFingerprint: ob.guardFingerprint,
    seed: 7,
    pureArgs,
  };
  const out = replayPureCachedWitness(
    irLaw,
    ob,
    irArea,
    ctx,
    rawWitness,
    () => {
      throw new Error('unexpected external fn call');
    },
    EMPTY_SNAP,
  ).outcome;
  replayCache.set(key, out);
  return out;
}

/** F02: Calls live `decodeProjectedEntities` on a single key to classify its resolution. */
export function liveF02ResolveProjectionKey(isKnownDbId: boolean, isKnownHandle: boolean, sameTargetHandle: boolean): ProjectionKeyKind {
  const table = new HandleTable();
  let key = 'unknown-id';
  if (isKnownDbId && isKnownHandle && !sameTargetHandle) {
    table.bind('Rec#1', 'db-1');
    table.bind('Rec#2', 'Rec#1');
    key = 'Rec#1';
  } else if (isKnownDbId && isKnownHandle && sameTargetHandle) {
    table.bind('Rec#1', 'Rec#1');
    key = 'Rec#1';
  } else if (isKnownDbId && !isKnownHandle) {
    table.bind('Rec#1', 'db-1');
    key = 'db-1';
  } else if (!isKnownDbId && isKnownHandle) {
    table.bind('Rec#1', 'db-1');
    key = 'Rec#1';
  } else {
    table.bind('Rec#1', 'db-1');
  }
  const { handles } = table.beginStep(EMPTY_SNAP);
  try {
    decodeProjectedEntities({ Rec: { [key]: { v: 1 } } }, handles, 't2');
    return key === 'Rec#1' ? 'proj_key_handle' : 'proj_key_db_id';
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('ambiguous dual-mapped')) return 'proj_key_ambiguous';
    if (msg.includes('unexpected unmapped')) return 'proj_key_unknown';
    throw err;
  }
}

/** F02: Calls live `decodeProjectedEntities` on two projected entries to verify collision/order rules. */
export function liveF02CheckProjectionPair(
  sameEntityKind: boolean,
  firstKey: ProjectionKeyKind,
  secondKey: ProjectionKeyKind,
  sameCanonicalHandle: boolean,
): ProjectionBatchVerdict {
  const table = new HandleTable();
  table.bind('Rec#1', 'db-1');
  table.bind('Rec#2', 'db-2');
  table.bind('Other#1', 'db-1');
  table.bind('Other#2', 'db-2');
  if (firstKey === 'proj_key_ambiguous' || secondKey === 'proj_key_ambiguous') {
    table.bind('Rec#3', 'Rec#1');
    table.bind('Other#3', 'Other#1');
  }
  const { handles } = table.beginStep(EMPTY_SNAP);
  const keyFor = (k: ProjectionKeyKind, slot: 1 | 2, kind: 'Rec' | 'Other'): string => {
    if (k === 'proj_key_ambiguous') return `${kind}#1`;
    if (k === 'proj_key_unknown') return `missing-${slot}`;
    if (k === 'proj_key_handle') return `${kind}#${slot}`;
    return `db-${slot}`;
  };
  const k1Kind: 'Rec' = 'Rec';
  const k2Kind: 'Rec' | 'Other' = sameEntityKind ? 'Rec' : 'Other';
  const slot2: 1 | 2 = sameCanonicalHandle ? 1 : 2;
  const rawEntities: Record<string, Record<string, unknown>> = sameEntityKind
    ? { Rec: {} }
    : secondKey === 'proj_key_ambiguous' && firstKey !== 'proj_key_ambiguous'
      ? { Other: {}, Rec: {} }
      : { Rec: {}, Other: {} };
  const rid1 = keyFor(firstKey, 1, k1Kind);
  const rid2 = keyFor(secondKey, slot2, k2Kind);
  // Put ambiguous entry first when present so fail-fast iteration matches spec precedence.
  if (secondKey === 'proj_key_ambiguous' && firstKey !== 'proj_key_ambiguous') {
    rawEntities[k2Kind]![rid2] = { v: 2 };
    rawEntities[k1Kind]![rid1] = { v: 1 };
  } else {
    rawEntities[k1Kind]![rid1] = { v: 1 };
    if (k1Kind === k2Kind && rid1 === rid2) {
      if (firstKey !== 'proj_key_ambiguous' && firstKey !== 'proj_key_unknown' && sameCanonicalHandle) {
        rawEntities[k1Kind]!['db-1'] = { v: 1 };
        rawEntities[k1Kind]!['Rec#1'] = { v: 2 };
      }
    } else {
      rawEntities[k2Kind]![rid2] = { v: 2 };
    }
  }
  try {
    decodeProjectedEntities(rawEntities, handles, 't2');
    return 'proj_accept';
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('ambiguous dual-mapped')) return 'proj_reject_ambiguous_key';
    if (msg.includes('unexpected unmapped')) return 'proj_reject_unknown_id';
    if (msg.includes('duplicate canonical')) return 'proj_reject_duplicate_canonical_id';
    throw err;
  }
}

/** F10: Calls live `translateInboundProtocolValue` / `translateOutboundProtocolValue` across all 5 channels. */
export function liveF10ProtocolTranslationAction(
  channel: ProtocolChannel,
  role: ProtocolValueRole,
  isMappedHandleSpelling: boolean,
): ProtocolTranslationAction {
  const table = new HandleTable();
  table.bind('Rec#1', 'db');
  const { handles } = table.beginStep(EMPTY_SNAP);
  const spelling = isMappedHandleSpelling ? 'db' : 'plain';
  if (role === 'val_plain_string') {
    const out = translateInboundProtocolValue(channel, spelling, undefined, handles, 't2');
    if (out !== spelling) throw new Error(`Plain string altered on ${channel}: ${String(out)}`);
    return 'action_preserve_string';
  }
  if (role === 'val_entity_ref') {
    const wire = makeTaggedHandleRef('Rec', 'db');
    const out = translateInboundProtocolValue(channel, wire, undefined, handles, 't2');
    if (out !== 'Rec#1') throw new Error(`Tagged ref not translated on ${channel}: ${String(out)}`);
    const back = translateOutboundProtocolValue(channel, makeTaggedHandleRef('Rec', 'Rec#1'), handles, 't2') as {
      $handle?: { kind: string; id: string };
    };
    if (back.$handle?.kind !== 'Rec' || back.$handle?.id !== 'db') throw new Error(`Outbound ref roundtrip failed on ${channel}`);
    return 'action_translate_ref';
  }
  const okFlag = role === 'val_nested_result_ok';
  const payload = { ok: okFlag, value: { ref: makeTaggedHandleRef('Rec', 'db'), text: spelling } };
  const out = translateInboundProtocolValue(channel, payload, undefined, handles, 't2') as {
    ok: boolean;
    value: { ref: string; text: string };
  };
  if (out.ok !== okFlag || out.value.ref !== 'Rec#1' || out.value.text !== spelling) {
    throw new Error(`Nested result translation failed on ${channel}: ${JSON.stringify(out)}`);
  }
  return 'action_translate_nested_payload';
}

const f03Cache = new Map<string, ReproGuardOutcome>();
/** F03: Calls live `evaluateTransplantedLawWitnessRepro` on real base/HEAD specs. */
export function liveF03GuardReproVerdict(
  witnessValid: boolean,
  baseGuardHit: boolean,
  baseFailed: boolean,
  headGuardHit: boolean,
  headPassed: boolean,
): ReproGuardOutcome {
  const key = `${witnessValid}|${baseGuardHit}|${baseFailed}|${headGuardHit}|${headPassed}`;
  const cached = f03Cache.get(key);
  if (cached !== undefined) return cached;
  const baseElig = baseGuardHit ? 'x > 0' : 'x > 1000';
  const baseGood = baseFailed ? 'x < 0' : 'x > 0';
  const headElig = headGuardHit ? 'x > 0' : 'x > 1000';
  const headGood = headPassed ? 'x > 0' : 'x < 0';
  const usePreGuardFail = !headGuardHit && !headPassed;
  const makeSrc = (elig: string, good: string, stepReq: string) =>
    `canon 0.9\narea f03_live\n${usePreGuardFail ? `state { var last: Int = 0 }\naction probe_step(x: Int) because "Pre-guard step." {\n  requires ${stepReq}\n  state.last := x\n}\n` : ''}rule eligible(x: Int) -> Bool because "Antecedent." = ${elig}\nrule good(x: Int) -> Bool because "Consequent." = ${good}\nlaw check_f03 [${usePreGuardFail ? 'any' : 'pure'}] because "Guarded law." { for any x: Int: eligible(x) implies good(x) }\n`;
  const headProgram = compileSingle(makeSrc(headElig, headGood, 'x > 1000'), 'f03_live.canon');
  const headArea = headProgram.areas.get('f03_live')!;
  const headIr = getOrLowerArea(headArea, headProgram);
  const headLaw = headIr.laws.find(l => l.name === 'check_f03')!;
  const fp = computeLawGuardFingerprint(headLaw, headIr, headProgram);
  const witness: CoverageWitnessFile = {
    version: 1,
    kind: 'failure',
    obligationId: 'f03_live::check_f03:pure:init',
    area: 'f03_live',
    law: 'check_f03',
    mode: usePreGuardFail ? 'any' : 'pure',
    stateOrigin: 'constructed',
    guardFingerprint: fp,
    seed: 1,
    pureArgs: witnessValid ? [5] : ['not-an-int'],
    ...(usePreGuardFail
      ? {
          trace: {
            version: 1,
            initialState: { atoms: {}, entities: {}, state: { last: 0 }, bounds: {}, nextEntityIds: {} },
            steps: [{ kind: 'action', action: 'probe_step', args: { x: 5 } }],
          } as unknown as NonNullable<CoverageWitnessFile['trace']>,
        }
      : {}),
  };
  const res = evaluateTransplantedLawWitnessRepro({
    entry: { kind: 'law', area: 'f03_live', lawName: 'check_f03', witnessPath: 'w.json', target: { kind: 'spec' }, span: EMPTY_SPAN },
    witness,
    headProgram,
    baseSpecFiles: [{ path: 'f03_live.canon', content: makeSrc(baseElig, baseGood, 'x > 0') }],
    baseSha: '425402e',
    taskFile: '.canon/task.canon',
  });
  let verdict: ReproGuardOutcome;
  if (res.kind === 'ready') verdict = 'repro_guard_verified_red_to_green';
  else if (res.kind === 'already_passes_on_base') verdict = 'repro_guard_base_not_red';
  else if (res.kind === 'baseline_error')
    verdict = res.diagnostic.message.includes('did not hit the guard') ? 'repro_guard_base_not_red' : 'repro_guard_invalid_witness';
  else if (res.diagnostic.message.startsWith('Guard lost:')) verdict = 'repro_guard_lost';
  else if (res.diagnostic.code === 'E703') verdict = 'repro_guard_invalid_witness';
  else verdict = 'repro_guard_head_still_red';
  f03Cache.set(key, verdict);
  return verdict;
}

const f18TaskCache = new Map<string, TaskReproDomainStatus>();
/** F18: Calls live `evaluateTransplantedLawWitnessRepro` verifying `E703` regardless of fingerprint. */
export function liveF18TaskReproDomainStatus(
  fingerprintMatches: boolean,
  argsInDomain: boolean,
  handlesLive: boolean,
  targetMatches: boolean,
): TaskReproDomainStatus {
  const key = `${fingerprintMatches}|${argsInDomain}|${handlesLive}|${targetMatches}`;
  const cached = f18TaskCache.get(key);
  if (cached !== undefined) return cached;
  const srcBase = handlesLive
    ? `canon 0.9\narea f18_t\npub type Email = String where len(self) >= 3 and contains(self, "@")\nentity Rec bound 2 { var n: Int }\nlaw check_e [pure] because "Domain check." { for any e: Email: len(e) < 0 }\n`
    : `canon 0.9\narea f18_t\nentity Rec bound 2 { var n: Int }\nlaw check_e [any] because "Entity liveness check." { for any r: Rec: r.n < 0 }\n`;
  const srcHead = handlesLive
    ? `canon 0.9\narea f18_t\npub type Email = String where len(self) >= 3 and contains(self, "@")\nentity Rec bound 2 { var n: Int }\nlaw check_e [pure] because "Domain check." { for any e: Email: len(e) > 0 }\n`
    : `canon 0.9\narea f18_t\nentity Rec bound 2 { var n: Int }\nlaw check_e [any] because "Entity liveness check." { for any r: Rec: r.n >= 0 }\n`;
  const headProgram = compileSingle(srcHead, 'f18_t.canon');
  const headArea = headProgram.areas.get('f18_t')!;
  const headIr = getOrLowerArea(headArea, headProgram);
  const headLaw = headIr.laws.find(l => l.name === 'check_e')!;
  const fp = computeLawGuardFingerprint(headLaw, headIr, headProgram);
  const witness: CoverageWitnessFile = {
    version: 1,
    kind: 'failure',
    obligationId: 'f18_t::check_e:pure:init',
    area: targetMatches ? 'f18_t' : 'other_area',
    law: 'check_e',
    mode: handlesLive ? 'pure' : 'any',
    stateOrigin: 'constructed',
    guardFingerprint: fingerprintMatches ? fp : 'v1:0000000000000000',
    seed: 1,
    pureArgs: handlesLive ? [argsInDomain ? 'a@b.com' : ''] : ['Rec#99'],
  };
  const res = evaluateTransplantedLawWitnessRepro({
    entry: { kind: 'law', area: 'f18_t', lawName: 'check_e', witnessPath: 'w.json', target: { kind: 'spec' }, span: EMPTY_SPAN },
    witness,
    headProgram,
    baseSpecFiles: [{ path: 'f18_t.canon', content: srcBase }],
    baseSha: '425402e',
    taskFile: '.canon/task.canon',
  });
  if (
    !handlesLive &&
    targetMatches &&
    !(res.kind === 'head_error' && res.diagnostic.code === 'E703' && res.diagnostic.message.includes('Rec#99'))
  ) {
    throw new Error(`Expected E703 dangling handle rejection for Rec#99, got: ${JSON.stringify(res)}`);
  }
  const out: TaskReproDomainStatus =
    res.kind === 'head_error' && res.diagnostic.code === 'E703' ? 'task_repro_reject_e703' : 'task_repro_domain_ok';
  f18TaskCache.set(key, out);
  return out;
}
