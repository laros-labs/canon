/**
 * Pure shared step verification, template-world expansion, and multi-create capability helpers.
 *
 * Zero Node/Bun/TypeScript imports.
 */

import { AdapterDiagnosticError, HandleTable, type EntityHandle, type SpecAdapter } from './adapter.ts';
import { adapterStepErrorPrecedence } from './canon_core.rules.canon.ts';
import type { AreaEnv, ProgramEnv } from './env.ts';
import { getOrLowerArea } from './ir/lower.ts';
export { resolveActionCallForState, resolveQueryCallForState } from './adapter-remap.ts';

export interface OracleStateLike {
  readonly atoms: Readonly<Record<string, readonly EntityHandle[]>>;
  readonly atomFields?: Readonly<Record<string, ReadonlyMap<EntityHandle, unknown>>>;
  readonly entities: Readonly<Record<string, ReadonlyMap<EntityHandle, unknown>>>;
  readonly state: Readonly<Record<string, unknown>>;
  readonly bounds: Readonly<Record<string, number>>;
  readonly nextEntityIds: Readonly<Record<string, number>>;
  readonly imported?: Readonly<Record<string, unknown>>;
}

import type { LawCoverageObservation } from './law-coverage.ts';

export interface ActionCallLike {
  readonly action: string;
  readonly args: Readonly<Record<string, unknown>>;
}

export interface QueryCallLike {
  readonly query: string;
  readonly args: Readonly<Record<string, unknown>>;
}

export interface StepResultLike {
  readonly nextState: OracleStateLike;
  readonly outcome: unknown;
  readonly createdQueue: readonly EntityHandle[];
  readonly witnesses?: Readonly<Record<string, unknown>>;
}

export interface LawFailureLike {
  readonly law: string;
  readonly label: string | null;
  readonly witness: Readonly<Record<string, unknown>>;
}

export interface LawCheckOptions {
  readonly seed?: number;
  readonly numRuns?: number;
  readonly hits?: Record<string, number>;
  readonly cov?: Record<string, LawCoverageObservation>;
  readonly adapter?: string;
  readonly stats?: { runs: number };
}

export interface ConditionalLawMeta {
  readonly name: string;
  readonly mode: 'reachable' | 'pure' | 'any';
  readonly adapters: readonly string[];
}

export interface OracleModuleLike {
  readonly ACTION_META: Readonly<Record<string, { readonly isEnv: boolean }>>;
  readonly CONDITIONAL_LAWS?: readonly ConditionalLawMeta[];
  readonly arbitraries: Readonly<Record<string, (state?: OracleStateLike) => unknown>>;
  createInitialState(bounds?: Partial<Record<string, number>>, imported?: Readonly<Record<string, unknown>>): OracleStateLike;
  canRunAction(state: OracleStateLike, call: ActionCallLike): boolean;
  stepAction(state: OracleStateLike, call: ActionCallLike, witnesses?: Readonly<Record<string, unknown>>): StepResultLike;
  canRunQuery?(state: OracleStateLike, call: QueryCallLike): boolean;
  runQuery?(state: OracleStateLike, call: QueryCallLike): unknown;
  initLawMemory(s0: OracleStateLike): readonly boolean[];
  advanceLawMemory(prevReg: readonly boolean[], sNext: OracleStateLike): readonly boolean[];
  checkInitialLaws(s0: OracleStateLike, mem0: readonly boolean[], options?: LawCheckOptions): LawFailureLike | null;
  checkStepLaws(
    prevState: OracleStateLike,
    call: ActionCallLike,
    nextState: OracleStateLike,
    outcome: unknown,
    nextMem: readonly boolean[],
    options?: LawCheckOptions,
  ): LawFailureLike | null;
  checkPureLaws(options?: LawCheckOptions): LawFailureLike | null;
  checkAnyLaws(states: readonly OracleStateLike[], options?: LawCheckOptions): LawFailureLike | null;
  arbActionCall(state: OracleStateLike): unknown;
  readonly canSampleAction?: Readonly<Record<string, (state: OracleStateLike) => boolean>>;
  readonly arbActionByName?: Readonly<Record<string, (state: OracleStateLike) => unknown>>;
  arbQueryCall?(state: OracleStateLike): unknown;
  readonly canSampleQuery?: Readonly<Record<string, (state: OracleStateLike) => boolean>>;
  readonly arbQueryByName?: Readonly<Record<string, (state: OracleStateLike) => unknown>>;
  arbValidWorld(bounds?: Partial<Record<string, number>>): unknown;
  canonEq(a: unknown, b: unknown): boolean;
  serializeCanonJson(val: unknown): string;
}

export type AnySpecAdapter = SpecAdapter<unknown, OracleStateLike, ActionCallLike, unknown, QueryCallLike, unknown>;

/**
 * Returns the first action in `area` capable of creating 2+ instances of the same entity kind
 * in a single step (`create E` twice+ or `create_each`), requiring `adapter.project`.
 */
export function findMultiCreateAction(
  area: AreaEnv,
  program: ProgramEnv,
): { readonly actionName: string; readonly entityName: string; readonly count: number } | null {
  const irArea = getOrLowerArea(area, program);
  for (const act of irArea.actions) {
    const counts = new Map<string, number>();
    for (const pe of act.preEffects) {
      if (pe.kind === 'create_each') {
        return { actionName: act.name, entityName: pe.entityName, count: 2 };
      }
      if (pe.kind !== 'create') continue;
      const next = (counts.get(pe.entityName) ?? 0) + 1;
      counts.set(pe.entityName, next);
      if (next >= 2) {
        return { actionName: act.name, entityName: pe.entityName, count: next };
      }
    }
  }
  return null;
}

/**
 * Expands `world.entities` with placeholder handles `${kind}#1..${kind}#${maxId}` so
 * `arbActionCall` / `arbQueryCall` can synthesize commands targeting current or future entities.
 */
export function buildFullPoolTemplateState(world: OracleStateLike, extraHandles = 0): OracleStateLike {
  const entities: Record<string, ReadonlyMap<EntityHandle, unknown>> = {};
  for (const [kind, liveMap] of Object.entries(world.entities)) {
    const bound = Math.max(1, world.bounds[kind] ?? 3);
    const nextId = world.nextEntityIds[kind] ?? 1;
    const maxId = Math.max(bound, nextId - 1 + Math.max(0, extraHandles));
    const expanded = new Map<EntityHandle, unknown>(liveMap);
    for (let i = 1; i <= maxId; i++) {
      const h = `${kind}#${i}` as EntityHandle;
      if (!expanded.has(h)) expanded.set(h, {});
    }
    entities[kind] = expanded;
  }
  return { ...world, entities };
}

export function isSpecChooseWitnessError(err: unknown): boolean {
  return err instanceof Error && err.name === 'SpecChooseWitnessError';
}

export interface VerifiedStepParams {
  readonly oracle: OracleModuleLike;
  readonly adapter: AnySpecAdapter;
  readonly driver: unknown;
  readonly state: OracleStateLike;
  readonly handles: HandleTable;
  readonly call: ActionCallLike;
  readonly presetWitnesses?: Readonly<Record<string, unknown>>;
  readonly checkProjection?: boolean;
  readonly traceHint?: string;
}

/**
 * Executes a single adapter step against the oracle in strict §6.1 / §8.3 order:
 * 1. Begin optimistic `StepHandles`, invoke `adapter.step`.
 * 2. Step oracle `stepAction(state, call, witnesses)` checking `choose` witnesses (`E506`).
 * 3. Diff `ActionOutcome` (`E506`) before handle verification so adapter errors surface clearly.
 * 4. Verify `observedCreated` against `oracleStep.createdQueue` (`E509`), commit only on `ok`.
 * 5. When `adapter.project` is defined (and `checkProjection !== false`), diff projected state (`E506`).
 */
export async function executeVerifiedAdapterStep(params: VerifiedStepParams): Promise<StepResultLike> {
  const { oracle, adapter, driver, state, handles, call, presetWitnesses, checkProjection = true, traceHint } = params;
  const session = handles.beginStep(state, presetWitnesses);
  const actualOutcome = await adapter.step(driver, call, session.handles);
  const witnessOpt = Object.keys(session.witnesses).length > 0 ? { witness: session.witnesses } : {};

  let oracleStep: StepResultLike;
  try {
    oracleStep = oracle.stepAction(state, call, session.witnesses);
  } catch (err) {
    if (isSpecChooseWitnessError(err)) {
      throw new AdapterDiagnosticError('E506', err instanceof Error ? err.message : String(err), {
        ...(traceHint !== undefined ? { hint: traceHint } : {}),
        ...witnessOpt,
      });
    }
    throw err;
  }

  const outcomeMatches = oracle.canonEq(actualOutcome, oracleStep.outcome);
  if (adapterStepErrorPrecedence(outcomeMatches, true, true) === 'step_err_e506') {
    throw new AdapterDiagnosticError(
      'E506',
      `Adapter "${adapter.name}" outcome mismatch on "${call.action}": expected ${oracle.serializeCanonJson(oracleStep.outcome)}, got ${oracle.serializeCanonJson(actualOutcome)}.`,
      { ...(traceHint !== undefined ? { hint: traceHint } : {}), ...witnessOpt },
    );
  }

  try {
    session.verifyAndCommit(oracleStep.createdQueue);
  } catch (err) {
    if (
      err instanceof AdapterDiagnosticError &&
      ((err.witness === undefined && witnessOpt.witness !== undefined) || (err.hint === undefined && traceHint !== undefined))
    ) {
      throw new AdapterDiagnosticError(err.code, err.message, {
        ...(err.hint !== undefined ? { hint: err.hint } : traceHint !== undefined ? { hint: traceHint } : {}),
        ...(err.witness !== undefined ? { witness: err.witness } : witnessOpt),
      });
    }
    throw err;
  }

  if (checkProjection && typeof adapter.project === 'function') {
    const projected = await adapter.project(driver, handles.asQueryHandles());
    const expectedProjected = { entities: oracleStep.nextState.entities, state: oracleStep.nextState.state };
    if (!oracle.canonEq(projected, expectedProjected)) {
      throw new AdapterDiagnosticError(
        'E506',
        `Adapter "${adapter.name}" projected state mismatch after "${call.action}": expected ${oracle.serializeCanonJson(expectedProjected)}, got ${oracle.serializeCanonJson(projected)}.`,
        { ...(traceHint !== undefined ? { hint: traceHint } : {}), ...witnessOpt },
      );
    }
  }

  return { ...oracleStep, witnesses: session.witnesses };
}
