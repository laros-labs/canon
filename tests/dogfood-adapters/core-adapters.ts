import type {
  EntityHandle,
  InitHandles,
  QueryHandles,
  SpecAdapter,
  StepHandles,
} from '../../src/core/adapter.ts';
type CanonResult<T, E> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly value: E };
import { EmitterRegistry } from '../../src/core/emitter.ts';
import { TargetRegistry } from '../../src/core/target.ts';

type TargetHandle = EntityHandle<'TargetName'>;
type RegHandle = EntityHandle<'RegisteredEmitter'>;

type CoreActionCall =
  | { readonly action: 'register_emitter'; readonly args: { readonly id: TargetHandle; readonly aliases: readonly TargetHandle[] } }
  | { readonly action: 'override_emitter'; readonly args: { readonly existing: RegHandle; readonly aliases: readonly TargetHandle[] } };

type CoreError = 'id_conflicts_with_alias' | 'already_registered' | 'alias_taken_by_other';

type CoreActionOutcome =
  | { readonly action: 'register_emitter'; readonly result: CanonResult<RegHandle, CoreError> }
  | { readonly action: 'override_emitter'; readonly result: CanonResult<undefined, CoreError> };

type CoreQueryCall = {
  readonly query: 'lookup_registered_target';
  readonly args: { readonly name: TargetHandle };
};

type CoreQueryOutcome = {
  readonly query: 'lookup_registered_target';
  readonly result: RegHandle | null;
};

interface CoreOracleState {
  readonly atoms: { readonly TargetName: readonly TargetHandle[] };
  readonly entities: { readonly RegisteredEmitter: ReadonlyMap<RegHandle, { readonly target_id: TargetHandle; readonly aliases: readonly TargetHandle[] }> };
  readonly state: Readonly<Record<string, never>>;
}

interface RegistryDriver {
  readonly backend: 'emitter' | 'target';
  readonly emitters: EmitterRegistry;
  readonly targets: TargetRegistry;
  lock: Promise<void>;
}

function makeOk<T>(value: T): { readonly ok: true; readonly value: T } {
  return { ok: true, value };
}

function makeErr<E>(value: E): { readonly ok: false; readonly value: E } {
  return { ok: false, value };
}

async function withMutex<T>(drv: RegistryDriver, fn: () => Promise<T>): Promise<T> {
  const prev = drv.lock;
  let rel!: () => void;
  drv.lock = new Promise<void>((res) => {
    rel = res;
  });
  await prev;
  try {
    return await fn();
  } finally {
    rel();
  }
}

function classifyRegistryError(errObj: unknown): CoreError {
  const msg = errObj instanceof Error ? errObj.message : String(errObj);
  if (msg.includes('conflicts with existing alias')) return 'id_conflicts_with_alias';
  if (msg.includes('is already registered')) return 'already_registered';
  return 'alias_taken_by_other';
}

function registerBackendItem(drv: RegistryDriver, id: string, aliases: readonly string[], override: boolean): void {
  if (drv.backend === 'emitter') {
    drv.emitters.register({ id, aliases, emitArea: () => [] }, { override });
  } else {
    drv.targets.register({ id, aliases, analyzeBoundaries: () => [] }, { override });
  }
}

function listBackendItems(drv: RegistryDriver): readonly { readonly id: string; readonly aliases?: readonly string[] }[] {
  return drv.backend === 'emitter' ? drv.emitters.list() : drv.targets.list();
}

function getBackendItem(drv: RegistryDriver, idOrAlias: string): { readonly id: string } | undefined {
  return drv.backend === 'emitter' ? drv.emitters.get(idOrAlias) : drv.targets.get(idOrAlias);
}

function makeRegistryAdapter(
  name: string,
  backend: 'emitter' | 'target',
): SpecAdapter<RegistryDriver, CoreOracleState, CoreActionCall, CoreActionOutcome, CoreQueryCall, CoreQueryOutcome> {
  return {
    name,
    async init(): Promise<RegistryDriver> {
      return { backend, emitters: new EmitterRegistry(), targets: new TargetRegistry(), lock: Promise.resolve() };
    },
    async hydrate(state: CoreOracleState, handles: InitHandles): Promise<RegistryDriver> {
      const drv: RegistryDriver = {
        backend,
        emitters: new EmitterRegistry(),
        targets: new TargetRegistry(),
        lock: Promise.resolve(),
      };
      for (const [h, row] of state.entities.RegisteredEmitter.entries()) {
        const realId = handles.toReal(row.target_id);
        handles.bind(h, realId);
        const realAliases = [...new Set(row.aliases.map((a) => handles.toReal(a)).filter((a) => a !== realId))];
        registerBackendItem(drv, realId, realAliases, false);
      }
      return drv;
    },
    async step(drv: RegistryDriver, call: CoreActionCall, handles: StepHandles): Promise<CoreActionOutcome> {
      return withMutex(drv, async () => {
        if (call.action === 'register_emitter') {
          const realId = handles.toReal(call.args.id);
          const realAliases = [...new Set(call.args.aliases.map((a) => handles.toReal(a)).filter((a) => a !== realId))];
          try {
            registerBackendItem(drv, realId, realAliases, false);
            const h = handles.created('RegisteredEmitter', realId);
            return { action: 'register_emitter', result: makeOk(h) as CanonResult<RegHandle, CoreError> };
          } catch (e) {
            return { action: 'register_emitter', result: makeErr(classifyRegistryError(e)) as CanonResult<RegHandle, CoreError> };
          }
        }
        const realId = handles.toReal(call.args.existing);
        const realAliases = [...new Set(call.args.aliases.map((a) => handles.toReal(a)).filter((a) => a !== realId))];
        try {
          registerBackendItem(drv, realId, realAliases, true);
          return { action: 'override_emitter', result: makeOk(undefined) as CanonResult<undefined, CoreError> };
        } catch (e) {
          return { action: 'override_emitter', result: makeErr(classifyRegistryError(e)) as CanonResult<undefined, CoreError> };
        }
      });
    },
    async query(drv: RegistryDriver, call: CoreQueryCall, handles: QueryHandles): Promise<CoreQueryOutcome> {
      const realTarget = handles.toReal(call.args.name);
      const found = getBackendItem(drv, realTarget);
      const spec = found !== undefined ? (handles.toSpec('RegisteredEmitter', found.id) as RegHandle | undefined) : undefined;
      return { query: 'lookup_registered_target', result: spec ?? null };
    },
    async project(drv: RegistryDriver, handles: QueryHandles) {
      const RegisteredEmitter = new Map<RegHandle, { readonly target_id: TargetHandle; readonly aliases: readonly TargetHandle[] }>();
      for (const item of listBackendItems(drv)) {
        const regH = handles.toSpec('RegisteredEmitter', item.id) as RegHandle | undefined;
        const tidH = handles.toSpec('TargetName', item.id) as TargetHandle | undefined;
        if (regH === undefined || tidH === undefined) continue;
        const aliases = (item.aliases ?? [])
          .map((a) => handles.toSpec('TargetName', a) as TargetHandle | undefined)
          .filter((a): a is TargetHandle => a !== undefined)
          .sort((a, b) => a.localeCompare(b));
        RegisteredEmitter.set(regH, { target_id: tidH, aliases });
      }
      return { entities: { RegisteredEmitter }, state: {} };
    },
    async teardown(): Promise<void> {},
  };
}

export const emitterRegistryAdapter = makeRegistryAdapter('emitter_registry', 'emitter');
export const targetRegistryAdapter = makeRegistryAdapter('target_registry', 'target');
