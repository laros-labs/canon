import {
  checkProgram,
  classifySemTypeFragment,
  createZ3VerificationBackend,
  getOrLowerArea,
  isSmtTypeFragmentSupported,
  parse,
  selectSmtLogicName,
  verdictKindOf,
  type SmtRawResult,
  type SmtSolverExecutor,
  type SmtStatus,
  type SmtTypeFragment,
  type UnknownReason,
  type VerdictKind,
} from '../../src/core/index.ts';

const PROBE_SPEC = `canon 1.0
area smt_probe
enum Color = red | green | blue
record Pt { x: Int, y: Bool }
law probe_law [pure] because "unbounded int law for status mapping probe" {
  for any x: Int: x >= 0
}`;

const CACHED_PROBE = (() => {
  const p = parse(PROBE_SPEC, 'smt_probe.canon', { checkFileName: false });
  if (p.ast === null) throw new Error('Failed to parse smt_probe');
  return checkProgram([{ file: 'smt_probe.canon', ast: p.ast }]);
})();

export function liveSmtTypeSupported(frag: SmtTypeFragment): boolean {
  const area = CACHED_PROBE.program.areas.get('smt_probe')!;
  const colorType = area.types.get('Color')!.semType;
  const ptType = area.types.get('Pt')!.semType;
  const sampleTypes: Readonly<Record<SmtTypeFragment, import('../../src/core/types.ts').SemType>> = {
    frag_bool: { kind: 'bool' },
    frag_int: { kind: 'int' },
    frag_string: { kind: 'string' },
    frag_enum: colorType,
    frag_decimal: { kind: 'decimal', precision: 10, scale: 2 },
    frag_interval: { kind: 'interval', elem: { kind: 'int' } },
    frag_option: { kind: 'option', elem: { kind: 'int' } },
    frag_record_tuple: ptType,
    frag_finite_set: { kind: 'set', elem: colorType },
    frag_unsupported_type: { kind: 'list', elem: { kind: 'int' } },
  };
  return isSmtTypeFragmentSupported(classifySemTypeFragment(sampleTypes[frag], CACHED_PROBE.program));
}

export function liveSmtLogicName(usesStrings: boolean, usesNonlinearInt: boolean, usesDatatypes: boolean): string {
  return selectSmtLogicName({ usesStrings, usesNonlinearInt, usesDatatypes }).logic;
}

function rawStatusFromSpec(status: SmtStatus): SmtRawResult['status'] {
  switch (status) {
    case 'smt_status_sat':
      return 'sat';
    case 'smt_status_unsat':
      return 'unsat';
    case 'smt_status_unknown':
      return 'unknown';
    case 'smt_status_timeout':
      return 'timeout';
    case 'smt_status_error':
      return 'error';
  }
}

function runProbeStatus(status: SmtStatus) {
  const area = CACHED_PROBE.program.areas.get('smt_probe')!;
  const irArea = getOrLowerArea(area, CACHED_PROBE.program);
  const law = irArea.laws[0]!;
  const rawStatus = rawStatusFromSpec(status);
  const executor: SmtSolverExecutor = {
    id: 'probe_z3',
    solve: async () => ({
      status: rawStatus,
      ...(rawStatus === 'sat' ? { modelText: '((q_x_1 (- 1)))' } : {}),
      elapsedMs: 1,
    }),
    solveSync: () => ({
      status: rawStatus,
      ...(rawStatus === 'sat' ? { modelText: '((q_x_1 (- 1)))' } : {}),
      elapsedMs: 1,
    }),
  };
  const backend = createZ3VerificationBackend(executor);
  return backend.verifySync!({
    capability: 'prove_pure',
    area,
    irArea,
    program: CACHED_PROBE.program,
    law,
  });
}

export function liveSmtStatusVerdictKind(status: SmtStatus): VerdictKind {
  return verdictKindOf(runProbeStatus(status));
}

export function liveSmtStatusUnknownReason(status: SmtStatus): UnknownReason | null {
  const verdict = runProbeStatus(status);
  return verdict.kind === 'unknown' ? verdict.reason : null;
}
