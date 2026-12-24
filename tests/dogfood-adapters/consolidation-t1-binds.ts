import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { targetFeatureAllowed } from '../../src/core/canon_core.rules.canon.ts';
import { checkProgram } from '../../src/core/checker.ts';
import type { Span } from '../../src/core/diagnostics.ts';
import type { ProgramEnv } from '../../src/core/env.ts';
import type { CanonValue } from '../../src/core/eval/values.ts';
import { buildTargetCapabilities, isTargetFeatureAllowed, OPERATION_INVENTORY } from '../../src/core/ir/operation-inventory.ts';
import { getEnumOrder, lowerExecution } from '../../src/core/ir/plan-execution.ts';
import type {
  ClosedDefaultEntry,
  EnumOrderDescriptor,
  ExecutionPlan,
  OperationId,
  PlanSourceRef,
  TargetFamily,
  TargetFeature,
  ValidationGateOutcome,
} from '../../src/core/ir/plan-types.ts';
import { validatePlan } from '../../src/core/ir/plan-validate.ts';
import { parse } from '../../src/core/parser.ts';
import type { SemType } from '../../src/core/types.ts';
import { emitCanonValueToPy } from '../../src/targets/python/shared/emit-value.ts';
import { generatePythonStoreFiles } from '../../src/targets/python/store-emitter.ts';
import { inspectTsModuleSymbols } from '../../src/targets/ts/shared/ast-inspect.ts';
import { emitCanonValueToTs } from '../../src/targets/ts/shared/emit-value.ts';
import { generateTsStoreProgram } from '../../src/targets/ts/store-emitter.ts';
import { compareObservations, makeObservation, runPyGeneratedModule, runTsGeneratedModule } from '../consolidation/observation-runner.ts';

export type PilotOrderScenario = 'ord_reverse_alpha' | 'ord_duplicate_input' | 'ord_subset_alias' | 'ord_imported_enum';
export type PilotDefaultScenario =
  'def_int_expr' | 'def_bool_short_circuit' | 'def_enum_member' | 'def_decimal_literal' | 'def_non_closed_ref';
export type TsPilotCase = 'ts_pilot_enum_order' | 'ts_pilot_closed_defaults' | 'ts_pilot_seeded_order_mutation';
export type PyPilotCase = 'py_pilot_enum_order' | 'py_pilot_closed_defaults' | 'py_pilot_seeded_order_mutation';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const EMPTY_SPAN: Span = { start: { line: 1, col: 1, offset: 0 }, end: { line: 1, col: 1, offset: 0 } };
const ALL_OPS: readonly OperationId[] = [
  'enum_ordering',
  'closed_default_eval',
  'pattern_projection',
  'ghost_erasure',
  'decimal_arithmetic',
  'decimal_fold',
  'temporal_iso_codec',
  'union_wire_codec',
  'map_wire_decode',
  'store_transaction',
  'store_choose',
  'witness_decode',
];

const PILOT_SPEC = `
canon 0.9
area pilot
enum Priority = z_first | a_second
entity Item bound 4 {
  key id: String
}
state {
  var ps: Set<Priority> = {a_second, z_first, a_second}
  var n: Int = 1 + 2
  var b: Bool = false and (1 div 0 == 0)
  var d: Decimal(6, 2) = 12.50
  var p: Priority = z_first
}
`;

function compileFiles(files: readonly { readonly file: string; readonly source: string }[]): ProgramEnv {
  const inputs = files.map(f => {
    const res = parse(f.source, f.file, { checkFileName: false });
    const parseErrs = res.diagnostics.filter(d => d.severity === 'error');
    if (parseErrs.length > 0 || res.ast === null)
      throw new Error(`Parse failed for ${f.file}: ${parseErrs.map(d => `${d.code}:${d.message}`).join('; ')}`);
    return { file: f.file, ast: res.ast };
  });
  const checked = checkProgram(inputs, { skipRuntimeChecks: true });
  const errs = checked.diagnostics.filter(d => d.severity === 'error');
  if (errs.length > 0) throw new Error(`Check failed: ${errs.map(d => `${d.code}:${d.message}`).join('; ')}`);
  return checked.program;
}

const sameArray = <T>(a: readonly T[], b: readonly T[]): boolean => a.length === b.length && a.every((v, i) => v === b[i]);
const makeSource = (area: string, symbol: string): PlanSourceRef => ({ area, symbol, span: EMPTY_SPAN });
const findStateDefault = (plan: ExecutionPlan, fieldName: string): ClosedDefaultEntry | undefined =>
  plan.closedDefaults.find(e => e.ownerKind === 'state' && e.fieldName === fieldName);

/** Checks `OPERATION_INVENTORY`, `isTargetFeatureAllowed`, and `buildTargetCapabilities`. */
export function liveOpInventoryComplete(family: TargetFamily, feat: TargetFeature): boolean {
  if (Object.keys(OPERATION_INVENTORY).length !== ALL_OPS.length) return false;
  for (const op of ALL_OPS) {
    const e = OPERATION_INVENTORY[op];
    if (!e || !e.semanticsOwner.trim() || e.specSymbols.length === 0 || e.gates.length === 0 || !e.remediation.trim()) return false;
  }
  const specAllowed = targetFeatureAllowed(family, feat);
  if (isTargetFeatureAllowed(family, feat) !== specAllowed) return false;
  if (specAllowed) {
    const caps = buildTargetCapabilities(family, [feat]);
    return caps.family === family && caps.supportedOps.size === ALL_OPS.length;
  }
  try {
    buildTargetCapabilities(family, [feat]);
    return false;
  } catch {
    return true;
  }
}

/** Runs real `validatePlan` on a synthetic `ExecutionPlan` with the requested fault flags. */
export function livePlanValidationGate(
  hasUnsupported: boolean,
  hasInvalidDefault: boolean,
  hasGhostLeak: boolean,
  hasMissingBinding: boolean,
): ValidationGateOutcome {
  const capabilities = buildTargetCapabilities('fam_ts', ['feat_app']);
  const closedDefaults: ClosedDefaultEntry[] = hasInvalidDefault
    ? [
        {
          id: 'synth:state:synth.bad',
          ownerKind: 'state',
          ownerName: 'synth',
          fieldName: 'bad',
          expectedType: { kind: 'int' },
          status: 'non_closed',
          error: 'synthetic non-closed default',
          source: makeSource('synth', 'state.bad'),
        },
      ]
    : [];
  const plan: ExecutionPlan = {
    schemaVersion: 1,
    areaName: 'synth',
    semanticHash: 'v1:0000000000000000',
    enumOrders: new Map(),
    closedDefaults,
    usedOps: hasUnsupported ? [{ op: 'unknown_synth_op' as OperationId, source: makeSource('synth', 'op') }] : [],
    hasGhostLeak,
    missingBindings: hasMissingBinding ? [makeSource('synth', 'missing_fn')] : [],
  };
  const res = validatePlan(plan, capabilities, { requireClosedStateDefaults: true });
  for (const d of res.diagnostics) {
    if (d.target !== 'fam_ts' || !d.remediation.trim() || !d.source.area || !d.source.symbol) {
      throw new Error(`Incomplete diagnostic emitted by validatePlan: ${JSON.stringify(d)}`);
    }
  }
  const expectedFaults = Number(hasUnsupported) + Number(hasInvalidDefault) + Number(hasGhostLeak) + Number(hasMissingBinding);
  if (res.diagnostics.length !== expectedFaults) throw new Error(`Expected ${expectedFaults} diagnostics, got ${res.diagnostics.length}`);
  return res.outcome;
}

const enumOrderCache = new Map<PilotOrderScenario, boolean>();
/** Checks Core `lowerExecution` enum/subset/imported declaration ordering scenarios. */
export function liveCoreEnumOrderPilot(s: PilotOrderScenario): boolean {
  const cached = enumOrderCache.get(s);
  if (cached !== undefined) return cached;
  let ok = false;
  if (s === 'ord_reverse_alpha') {
    const program = compileFiles([{ file: 'pilot.canon', source: `canon 0.9\narea pilot\nenum Priority = z_first | a_second\n` }]);
    const desc = getEnumOrder(lowerExecution(program.areas.get('pilot')!, program).enumOrders, 'pilot', 'Priority');
    ok =
      desc !== undefined &&
      !desc.isSubset &&
      sameArray(desc.members, ['z_first', 'a_second']) &&
      desc.ordinals.z_first === 0 &&
      desc.ordinals.a_second === 1;
  } else if (s === 'ord_duplicate_input') {
    const program = compileFiles([
      {
        file: 'pilot.canon',
        source: `canon 0.9\narea pilot\nenum Priority = z_first | a_second\nstate { var ps: Set<Priority> = {a_second, z_first, a_second} }\n`,
      },
    ]);
    const plan = lowerExecution(program.areas.get('pilot')!, program);
    const desc = getEnumOrder(plan.enumOrders, 'pilot', 'Priority');
    const def = findStateDefault(plan, 'ps');
    const members =
      def?.status === 'ok' && def.value?.kind === 'set' ? def.value.elements.map(e => (e.kind === 'enum' ? e.member : '')) : [];
    ok =
      desc !== undefined &&
      sameArray(desc.members, ['z_first', 'a_second']) &&
      def?.status === 'ok' &&
      sameArray(members, ['z_first', 'a_second']);
  } else if (s === 'ord_subset_alias') {
    const program = compileFiles([
      { file: 'pilot.canon', source: `canon 0.9\narea pilot\nenum Priority = z_first | a_low | m_mid\nsubset High = z_first | m_mid\n` },
    ]);
    const plan = lowerExecution(program.areas.get('pilot')!, program);
    const desc = getEnumOrder(plan.enumOrders, 'pilot', 'High');
    ok =
      desc !== undefined &&
      desc.isSubset &&
      desc.parentKey === 'pilot.Priority' &&
      desc.ordinals.z_first === 0 &&
      desc.ordinals.m_mid === 2;
  } else if (s === 'ord_imported_enum') {
    const program = compileFiles([
      { file: 'leaf.canon', source: `canon 0.9\narea leaf\npub enum RemoteOrd = z_remote | a_remote\n` },
      { file: 'root.canon', source: `canon 0.9\narea root\nuse leaf::{RemoteOrd}\nstate { var r: RemoteOrd = z_remote }\n` },
    ]);
    const plan = lowerExecution(program.areas.get('root')!, program);
    const desc = getEnumOrder(plan.enumOrders, 'leaf', 'RemoteOrd');
    ok =
      desc !== undefined &&
      sameArray(desc.members, ['z_remote', 'a_remote']) &&
      desc.ordinals.z_remote === 0 &&
      desc.ordinals.a_remote === 1;
  }
  enumOrderCache.set(s, ok);
  return ok;
}

const closedDefaultCache = new Map<PilotDefaultScenario, boolean>();
/** Checks Core `lowerExecution` closed-default evaluation and non-closed rejection. */
export function liveCoreClosedDefaultPilot(s: PilotDefaultScenario): boolean {
  const cached = closedDefaultCache.get(s);
  if (cached !== undefined) return cached;
  let ok = false;
  if (s === 'def_non_closed_ref') {
    const program = compileFiles([
      { file: 'nonclosed.canon', source: `canon 0.9\narea nonclosed\nstate {\n  var seed: Int = 5\n  var derived: Int = 1 div 0\n}\n` },
    ]);
    const entry = findStateDefault(lowerExecution(program.areas.get('nonclosed')!, program), 'derived');
    ok = entry !== undefined && entry.status === 'non_closed' && typeof entry.error === 'string' && entry.error.trim().length > 0;
  } else {
    const program = compileFiles([{ file: 'pilot.canon', source: PILOT_SPEC }]);
    const plan = lowerExecution(program.areas.get('pilot')!, program);
    if (s === 'def_int_expr') {
      const e = findStateDefault(plan, 'n');
      ok = e?.status === 'ok' && e.value?.kind === 'int' && e.value.value === 3n;
    } else if (s === 'def_bool_short_circuit') {
      const e = findStateDefault(plan, 'b');
      ok = e?.status === 'ok' && e.value?.kind === 'bool' && e.value.value === false;
    } else if (s === 'def_enum_member') {
      const e = findStateDefault(plan, 'p');
      ok = e?.status === 'ok' && e.value?.kind === 'enum' && e.value.member === 'z_first' && e.value.ordinal === 0;
    } else if (s === 'def_decimal_literal') {
      const e = findStateDefault(plan, 'd');
      ok = e?.status === 'ok' && e.value?.kind === 'decimal' && e.value.mantissa === 1250n && e.value.scale === 2;
    }
  }
  closedDefaultCache.set(s, ok);
  return ok;
}

function pilotCoreValues(program: ProgramEnv): {
  readonly ps: readonly string[];
  readonly n: string;
  readonly b: boolean;
  readonly d: { readonly mantissa: string; readonly scale: number };
  readonly p: string;
} {
  const plan = lowerExecution(program.areas.get('pilot')!, program);
  const ps = findStateDefault(plan, 'ps')?.value;
  const n = findStateDefault(plan, 'n')?.value;
  const b = findStateDefault(plan, 'b')?.value;
  const d = findStateDefault(plan, 'd')?.value;
  const p = findStateDefault(plan, 'p')?.value;
  return {
    ps: ps?.kind === 'set' ? ps.elements.map(e => (e.kind === 'enum' ? e.member : '')) : [],
    n: n?.kind === 'int' ? n.value.toString(10) : '',
    b: b?.kind === 'bool' ? b.value : true,
    d: d?.kind === 'decimal' ? { mantissa: d.mantissa.toString(10), scale: d.scale } : { mantissa: '0', scale: 0 },
    p: p?.kind === 'enum' ? p.member : '',
  };
}

function buildReversedSetFixtures(): {
  readonly setVal: CanonValue;
  readonly setType: SemType;
  readonly reversedOrders: ReadonlyMap<string, EnumOrderDescriptor>;
} {
  const enumType: SemType = { kind: 'enum', area: 'pilot', name: 'Priority', members: ['z_first', 'a_second'] };
  const setVal: CanonValue = {
    kind: 'set',
    elements: [
      { kind: 'enum', area: 'pilot', name: 'Priority', member: 'z_first', ordinal: 0 },
      { kind: 'enum', area: 'pilot', name: 'Priority', member: 'a_second', ordinal: 1 },
    ],
  };
  const reversedOrders = new Map<string, EnumOrderDescriptor>([
    [
      'pilot.Priority',
      {
        key: 'pilot.Priority',
        area: 'pilot',
        name: 'Priority',
        isSubset: false,
        members: ['a_second', 'z_first'],
        ordinals: { a_second: 0, z_first: 1 },
        source: makeSource('pilot', 'Priority'),
      },
    ],
  ]);
  return { setVal, setType: { kind: 'set', elem: enumType }, reversedOrders };
}

let tsPilotCache: Record<TsPilotCase, boolean> | null = null;
function runTsPilotSuite(): Record<TsPilotCase, boolean> {
  if (tsPilotCache !== null) return tsPilotCache;
  const program = compileFiles([{ file: 'pilot.canon', source: PILOT_SPEC }]);
  const core = pilotCoreValues(program);
  const emitted = generateTsStoreProgram(program);
  const files: Record<string, string> = {};
  for (const f of emitted) files[f.path] = f.content;

  const { setVal, setType, reversedOrders } = buildReversedSetFixtures();
  const mutatedExpr = emitCanonValueToTs(setVal, setType, { usesBigInt: true, enumOrders: reversedOrders, rtNeeds: new Set() });
  const driver = [
    `import { InMemoryPilotStorePort } from './pilot.inmemory.canon.ts';`,
    `import { dedupSortBy } from './_store_runtime.canon.ts';`,
    `const store = new InMemoryPilotStorePort();`,
    `const s = store.snapshot().state;`,
    `const mutated = Array.from(${mutatedExpr});`,
    `console.log(JSON.stringify({ ps: Array.from(s.ps), n: s.n.toString(), b: s.b, d: { mantissa: s.d.mantissa.toString(), scale: s.d.scale }, p: s.p, mutated }));`,
  ].join('\n');

  const res = runTsGeneratedModule(files, driver, { checkDeclarations: true, runtime: 'bun' });
  const parsed = res.parsed as
    { ps: string[]; n: string; b: boolean; d: { mantissa: string; scale: number }; p: string; mutated: string[] } | undefined;
  const ranOk = res.tscOk && res.runStatus === 0 && parsed !== undefined;
  const coreObs = makeObservation({
    fixture: 't1-ts',
    target: 'core',
    phase: 'defaults',
    outcome: { kind: 'ok', value: { n: core.n, b: core.b, d: core.d, p: core.p } },
  });
  const tsObs = makeObservation({
    fixture: 't1-ts',
    target: 'ts-store',
    phase: 'defaults',
    outcome: { kind: 'ok', value: parsed ? { n: parsed.n, b: parsed.b, d: parsed.d, p: parsed.p } : null },
  });
  const ordCoreObs = makeObservation({ fixture: 't1-ts', target: 'core', phase: 'order', outcome: { kind: 'ok', value: core.ps } });
  const ordMutObs = makeObservation({
    fixture: 't1-ts',
    target: 'ts-mutated',
    phase: 'order',
    outcome: { kind: 'ok', value: parsed?.mutated ?? null },
  });

  tsPilotCache = {
    ts_pilot_enum_order: ranOk && sameArray(parsed.ps, ['z_first', 'a_second']),
    ts_pilot_closed_defaults: ranOk && compareObservations(coreObs, tsObs).equal,
    ts_pilot_seeded_order_mutation: ranOk && !compareObservations(ordCoreObs, ordMutObs).equal,
  };
  return tsPilotCache;
}

/** Runs TypeScript StorePort pilot checks (enum order, closed defaults, seeded mutation). */
export function liveTsPilotCase(c: TsPilotCase): boolean {
  return runTsPilotSuite()[c];
}

let pyPilotCache: Record<PyPilotCase, boolean> | null = null;
function runPyPilotSuite(): Record<PyPilotCase, boolean> {
  if (pyPilotCache !== null) return pyPilotCache;
  const program = compileFiles([{ file: 'pilot.canon', source: PILOT_SPEC }]);
  const core = pilotCoreValues(program);
  const emitted = generatePythonStoreFiles(program);
  const files: Record<string, string> = {};
  for (const f of emitted) files[f.path] = f.content;

  const { setVal, setType, reversedOrders } = buildReversedSetFixtures();
  const mutatedExpr = emitCanonValueToPy(setVal, setType, new Map(), new Set(), reversedOrders);
  const driver = [
    `import json`,
    `from pilot_inmemory_canon import InMemoryPilotStorePort`,
    `store = InMemoryPilotStorePort()`,
    `s = store.snapshot()["state"]`,
    `d_digits = s.d.as_tuple()`,
    `d_mantissa = str(int(s.d.scaleb(-d_digits.exponent)))`,
    `d_scale = max(0, -d_digits.exponent)`,
    `print(json.dumps({"ps": list(s.ps), "n": str(s.n), "b": s.b, "d": {"mantissa": d_mantissa, "scale": d_scale}, "p": s.p, "mutated": list(${mutatedExpr})}))`,
  ].join('\n');

  const res = runPyGeneratedModule(files, driver);
  const parsed = res.parsed as
    { ps: string[]; n: string; b: boolean; d: { mantissa: string; scale: number }; p: string; mutated: string[] } | undefined;
  const ranOk = res.compileOk && res.runStatus === 0 && parsed !== undefined;
  const coreObs = makeObservation({
    fixture: 't1-py',
    target: 'core',
    phase: 'defaults',
    outcome: { kind: 'ok', value: { n: core.n, b: core.b, d: core.d, p: core.p } },
  });
  const pyObs = makeObservation({
    fixture: 't1-py',
    target: 'py-store',
    phase: 'defaults',
    outcome: { kind: 'ok', value: parsed ? { n: parsed.n, b: parsed.b, d: parsed.d, p: parsed.p } : null },
  });
  const ordCoreObs = makeObservation({ fixture: 't1-py', target: 'core', phase: 'order', outcome: { kind: 'ok', value: core.ps } });
  const ordMutObs = makeObservation({
    fixture: 't1-py',
    target: 'py-mutated',
    phase: 'order',
    outcome: { kind: 'ok', value: parsed?.mutated ?? null },
  });

  pyPilotCache = {
    py_pilot_enum_order: ranOk && sameArray(parsed.ps, ['z_first', 'a_second']),
    py_pilot_closed_defaults: ranOk && compareObservations(coreObs, pyObs).equal,
    py_pilot_seeded_order_mutation: ranOk && !compareObservations(ordCoreObs, ordMutObs).equal,
  };
  return pyPilotCache;
}

/** Runs Python StorePort pilot checks (enum order, closed defaults, seeded mutation). */
export function livePyPilotCase(c: PyPilotCase): boolean {
  return runPyPilotSuite()[c];
}

function checkNoLocalEvalViaAst(relPath: string): boolean {
  const summary = inspectTsModuleSymbols(join(REPO_ROOT, relPath));
  const hasEvalImport = summary.importedNames.has('evalIrExpr');
  const hasEvalCall = summary.calledIdentifiers.has('evalIrExpr');
  const hasPlanImport = summary.importedNames.has('planTransaction') || summary.importedNames.has('lowerExecution');
  const hasPlanCall = summary.calledIdentifiers.has('planTransaction') || summary.calledIdentifiers.has('lowerExecution');
  return !hasEvalImport && !hasEvalCall && hasPlanImport && hasPlanCall;
}

/** AST check: TS StorePort emitter consumes Core plans without importing or calling `evalIrExpr`. */
export function liveTsPilotNoLocalEval(): boolean {
  return checkNoLocalEvalViaAst('src/targets/ts/codegen/store-inmemory.ts');
}

/** AST check: Python StorePort emitter consumes Core plans without importing or calling `evalIrExpr`. */
export function livePyPilotNoLocalEval(): boolean {
  return checkNoLocalEvalViaAst('src/targets/python/codegen/store-inmemory.ts');
}
