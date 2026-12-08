/**
 * Public `SpecAdapter` and entity/atom handle contract for Phase 7 (`v0.7`).
 *
 * Zero Node/Bun/TypeScript imports so specs, generated oracles, and runtime tools
 * can share the contract safely under `tsconfig.json` (`types: []`).
 */

import type { OracleStateLike } from './adapter-step.ts';

export type EntityHandle<Kind extends string = string> = `${Kind}#${number}`;

/** Passed to `init` and `hydrate` to register pre-existing atoms and hydrated entities. */
export interface InitHandles {
  /** Bind a spec atom or pre-existing hydrated entity handle (`'IdempotencyKey#1'`, `'Hold#1'`) to a real ID. */
  bind(handle: EntityHandle, realId: string): void;
  toReal(handle: EntityHandle): string;
  toSpec(kind: string, realId: string): EntityHandle | undefined;
}

/** Passed to `step` and witness-bound actions during command execution. */
export interface StepHandles {
  toReal(handle: EntityHandle): string;
  toSpec(kind: string, realId: string): EntityHandle | undefined;
  /**
   * Optimistically allocates the next tentative handle `${kind}#${cursor[kind]++}` during `adapter.step`
   * and records `{ kind, handle, realId }` in `observedCreated` alongside a step-local binding.
   * After `adapter.step` resolves and `stepAction(oracleState, call, witnesses)` runs, `observedCreated`
   * is verified against `step.createdQueue` in exact length, kind, and order (`E509` on mismatch,
   * including any `created()` call made during a refused outcome). Committed only on `ok`.
   */
  created<K extends string>(kind: K, realId: string): EntityHandle<K>;
  /** Records an adapter's concrete choice for a witness-bound `choose` variable (`E506` if missing or outside allowed set `C`). */
  chose<T>(varName: string, realValue: T): void;
}

/** Read-only handle lookup interface passed to `query` and `project`. */
export type QueryHandles = Pick<StepHandles, 'toReal' | 'toSpec'>;

export interface SpecAdapter<
  Driver,
  OracleState extends { atoms: unknown; entities: unknown; state: unknown; imported?: unknown },
  ActionCall,
  ActionOutcome,
  QueryCall = never,
  QueryOutcome = never,
> {
  readonly name: string;
  readonly supportsEnvActions?: boolean;
  init(atoms: OracleState['atoms'], handles: InitHandles, imported?: OracleState['imported']): Promise<Driver>;
  step(driver: Driver, call: ActionCall, handles: StepHandles): Promise<ActionOutcome>;
  query?(driver: Driver, call: QueryCall, handles: QueryHandles): Promise<QueryOutcome>;
  project?(driver: Driver, handles: QueryHandles): Promise<Pick<OracleState, 'entities' | 'state'>>;
  hydrate?(state: OracleState, handles: InitHandles): Promise<Driver>;
  teardown?(driver: Driver): Promise<void>;
}

export type AdapterDiagnosticCode = 'E506' | 'E509' | 'E510';

/** Typed runtime failure thrown by adapter runners for handle, capability, or oracle mismatches. */
export class AdapterDiagnosticError extends Error {
  readonly code: AdapterDiagnosticCode;
  readonly area?: string;
  readonly law?: string;
  readonly label?: string;
  readonly hint?: string;
  readonly witness?: Readonly<Record<string, unknown>>;

  constructor(
    code: AdapterDiagnosticCode,
    message: string,
    options?: {
      readonly area?: string;
      readonly law?: string;
      readonly label?: string;
      readonly hint?: string;
      readonly witness?: Readonly<Record<string, unknown>>;
    },
  ) {
    super(message);
    this.name = 'AdapterDiagnosticError';
    this.code = code;
    if (options?.area !== undefined) this.area = options.area;
    if (options?.law !== undefined) this.law = options.law;
    if (options?.label !== undefined) this.label = options.label;
    if (options?.hint !== undefined) this.hint = options.hint;
    if (options?.witness !== undefined) this.witness = options.witness;
  }
}

const HANDLE_RE = /^([A-Za-z_][A-Za-z0-9_]*)#([1-9][0-9]*)$/;

export function parseHandleKind(handle: string): string {
  const m = HANDLE_RE.exec(handle);
  if (m === null) {
    throw new AdapterDiagnosticError('E509', `Malformed EntityHandle "${handle}"; expected "<Kind>#<n>".`);
  }
  return m[1]!;
}

function realKey(kind: string, realId: string): string {
  return `${kind}\0${realId}`;
}

function collectAtomsFromRecord(atoms: unknown, out: EntityHandle[]): void {
  if (atoms === null || typeof atoms !== 'object') return;
  for (const list of Object.values(atoms as Record<string, unknown>)) {
    if (Array.isArray(list)) {
      for (const h of list) {
        if (typeof h === 'string') out.push(h as EntityHandle);
      }
    }
  }
}

function collectLiveEntitiesFromRecord(entities: unknown, out: EntityHandle[]): void {
  if (entities === null || typeof entities !== 'object') return;
  for (const pool of Object.values(entities as Record<string, unknown>)) {
    if (pool instanceof Map) {
      for (const k of pool.keys()) {
        if (typeof k === 'string') out.push(k as EntityHandle);
      }
    }
  }
}

function collectStateAndImported(
  state: OracleStateLike,
  sectionKey: 'atoms' | 'entities',
  collectSection: (section: unknown, out: EntityHandle[]) => void,
): EntityHandle[] {
  const out: EntityHandle[] = [];
  collectSection(state[sectionKey], out);
  if (state.imported !== undefined && state.imported !== null && typeof state.imported === 'object') {
    for (const dep of Object.values(state.imported)) {
      if (dep !== null && typeof dep === 'object' && sectionKey in dep) {
        collectSection((dep as Record<string, unknown>)[sectionKey], out);
      }
    }
  }
  return out;
}

function collectOracleAtoms(state: OracleStateLike): EntityHandle[] {
  return collectStateAndImported(state, 'atoms', collectAtomsFromRecord);
}

export function collectOracleLiveEntities(
  state: OracleStateLike,
  scope: 'all' | 'local' | 'imported' = 'all',
): EntityHandle[] {
  if (scope === 'local') {
    const out: EntityHandle[] = [];
    collectLiveEntitiesFromRecord(state.entities, out);
    return out;
  }
  if (scope === 'imported') {
    const out: EntityHandle[] = [];
    if (state.imported !== undefined && state.imported !== null && typeof state.imported === 'object') {
      for (const dep of Object.values(state.imported)) {
        if (dep !== null && typeof dep === 'object' && 'entities' in dep) {
          collectLiveEntitiesFromRecord((dep as { entities?: unknown }).entities, out);
        }
      }
    }
    return out;
  }
  return collectStateAndImported(state, 'entities', collectLiveEntitiesFromRecord);
}

export interface StepHandleSession {
  readonly handles: StepHandles;
  readonly observedCreated: readonly { readonly kind: string; readonly handle: EntityHandle; readonly realId: string }[];
  readonly witnesses: Record<string, unknown>;
  verifyAndCommit(createdQueue: readonly EntityHandle[]): void;
}

/**
 * Stateful bidirectional mapping between Canon `EntityHandle`s (`Kind#n`) and real adapter IDs.
 */
export class HandleTable {
  private readonly specToReal = new Map<string, string>();
  private readonly realToSpec = new Map<string, EntityHandle>();

  clone(): HandleTable {
    const copy = new HandleTable();
    for (const [k, v] of this.specToReal) copy.specToReal.set(k, v);
    for (const [k, v] of this.realToSpec) copy.realToSpec.set(k, v);
    return copy;
  }

  hasSpec(handle: EntityHandle): boolean {
    return this.specToReal.has(handle);
  }

  bind(handle: EntityHandle, realId: string): void {
    const kind = parseHandleKind(handle);
    if (typeof realId !== 'string' || realId.length === 0) {
      throw new AdapterDiagnosticError('E509', `Cannot bind "${handle}" to empty real ID.`);
    }
    const existingReal = this.specToReal.get(handle);
    if (existingReal !== undefined) {
      if (existingReal !== realId) {
        throw new AdapterDiagnosticError(
          'E509',
          `Handle "${handle}" is already bound to "${existingReal}" and cannot be rebound to "${realId}".`,
        );
      }
      return;
    }
    const rk = realKey(kind, realId);
    const existingSpec = this.realToSpec.get(rk);
    if (existingSpec !== undefined && existingSpec !== handle) {
      throw new AdapterDiagnosticError(
        'E509',
        `Real ID "${realId}" of kind "${kind}" is already bound to "${existingSpec}", cannot also bind "${handle}".`,
      );
    }
    this.specToReal.set(handle, realId);
    this.realToSpec.set(rk, handle);
  }

  toReal(handle: EntityHandle): string {
    const found = this.specToReal.get(handle);
    if (found === undefined) {
      throw new AdapterDiagnosticError('E509', `Unmapped handle "${handle}": no real ID was bound or created.`);
    }
    return found;
  }

  toSpec(kind: string, realId: string): EntityHandle | undefined {
    return this.realToSpec.get(realKey(kind, realId));
  }

  createInitHandles(oracleState: OracleStateLike): InitHandles {
    const knownAtoms = new Set<string>(collectOracleAtoms(oracleState));
    return {
      bind: (handle, realId) => {
        this.bind(handle, realId);
      },
      toReal: (handle) => {
        const existing = this.specToReal.get(handle);
        if (existing !== undefined) return existing;
        if (knownAtoms.has(handle)) {
          this.bind(handle, handle);
          return handle;
        }
        throw new AdapterDiagnosticError('E509', `Unmapped handle "${handle}" during adapter initialization.`);
      },
      toSpec: (kind, realId) => this.toSpec(kind, realId),
    };
  }

  private bindDefaultAtoms(oracleState: OracleStateLike): void {
    for (const atomHandle of collectOracleAtoms(oracleState)) {
      if (!this.specToReal.has(atomHandle)) {
        this.bind(atomHandle, atomHandle);
      }
    }
  }

  private bindDefaultImportedEntities(oracleState: OracleStateLike): void {
    let suffix = 1;
    for (const eh of collectOracleLiveEntities(oracleState, 'imported')) {
      if (this.specToReal.has(eh)) continue;
      const kind = parseHandleKind(eh);
      let realId: string = eh;
      while (this.realToSpec.has(realKey(kind, realId))) {
        realId = `${eh}__auto_${suffix++}`;
      }
      this.bind(eh, realId);
    }
  }

  finalizeInit(oracleState: OracleStateLike): void {
    this.bindDefaultAtoms(oracleState);
    this.bindDefaultImportedEntities(oracleState);
  }

  finalizeHydrate(oracleState: OracleStateLike): void {
    this.bindDefaultAtoms(oracleState);
    this.bindDefaultImportedEntities(oracleState);
    for (const eh of collectOracleLiveEntities(oracleState, 'local')) {
      if (!this.specToReal.has(eh)) {
        throw new AdapterDiagnosticError(
          'E509',
          `Live entity handle "${eh}" was not bound via handles.bind before hydrate resolved.`,
        );
      }
    }
  }

  beginStep(oracleState: OracleStateLike, presetWitnesses?: Readonly<Record<string, unknown>>): StepHandleSession {
    const cursors: Record<string, number> = { ...(oracleState.nextEntityIds ?? {}) };
    const observedCreated: { readonly kind: string; readonly handle: EntityHandle; readonly realId: string }[] = [];
    const witnesses: Record<string, unknown> = presetWitnesses !== undefined ? { ...presetWitnesses } : {};
    const localSpecToReal = new Map<string, string>();
    const localRealToSpec = new Map<string, EntityHandle>();

    const lookupReal = (handle: EntityHandle): string => {
      const local = localSpecToReal.get(handle);
      if (local !== undefined) return local;
      return this.toReal(handle);
    };

    const lookupSpec = (kind: string, realId: string): EntityHandle | undefined => {
      return localRealToSpec.get(realKey(kind, realId)) ?? this.toSpec(kind, realId);
    };

    const handles: StepHandles = {
      toReal: lookupReal,
      toSpec: lookupSpec,
      created: <K extends string>(kind: K, realId: string): EntityHandle<K> => {
        if (typeof realId !== 'string' || realId.length === 0) {
          throw new AdapterDiagnosticError('E509', `handles.created("${kind}", ...) requires a non-empty real ID.`);
        }
        const rk = realKey(kind, realId);
        const existingSpec = localRealToSpec.get(rk) ?? this.realToSpec.get(rk);
        if (existingSpec !== undefined) {
          throw new AdapterDiagnosticError(
            'E509',
            `Real ID "${realId}" of kind "${kind}" is already bound to handle "${existingSpec}".`,
          );
        }
        const nextIdx = cursors[kind] ?? 1;
        cursors[kind] = nextIdx + 1;
        const handle = `${kind}#${nextIdx}` as EntityHandle<K>;
        localSpecToReal.set(handle, realId);
        localRealToSpec.set(rk, handle);
        observedCreated.push({ kind, handle, realId });
        return handle;
      },
      chose: <T>(varName: string, realValue: T): void => {
        witnesses[varName] = realValue;
      },
    };

    const verifyAndCommit = (createdQueue: readonly EntityHandle[]): void => {
      const observedHandles = observedCreated.map((c) => c.handle);
      if (observedHandles.length !== createdQueue.length) {
        throw new AdapterDiagnosticError(
          'E509',
          `Created handle mismatch: adapter recorded [${observedHandles.join(', ')}], oracle expected [${createdQueue.join(', ')}].`,
        );
      }
      for (let i = 0; i < createdQueue.length; i++) {
        if (observedHandles[i] !== createdQueue[i]) {
          throw new AdapterDiagnosticError(
            'E509',
            `Created handle order/kind mismatch at index ${i}: adapter recorded "${observedHandles[i]}", oracle expected "${createdQueue[i]}".`,
          );
        }
      }
      for (const c of observedCreated) {
        this.bind(c.handle, c.realId);
      }
    };

    return { handles, observedCreated, witnesses, verifyAndCommit };
  }

  asQueryHandles(): QueryHandles {
    return {
      toReal: (handle) => this.toReal(handle),
      toSpec: (kind, realId) => this.toSpec(kind, realId),
    };
  }
}
