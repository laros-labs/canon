import { createCanonRegistrySpecAdapter, type AdapterResult, type EntityHandle } from './gen/canon_registry.adapter.canon.ts';
import { EmitterRegistry } from '../../src/core/emitter.ts';
import { TargetRegistry } from '../../src/core/target.ts';
import { makeProvedVerdict, VerificationBackendRegistry } from '../../src/core/verification/index.ts';

type TargetHandle = EntityHandle<'TargetName'>;
type RegHandle = EntityHandle<'RegisteredEmitter'>;
type CoreError = 'id_conflicts_with_alias' | 'already_registered' | 'alias_taken_by_other';

interface RegistryDriver {
  readonly backend: 'emitter' | 'target' | 'verification_backend';
  readonly emitters: EmitterRegistry;
  readonly targets: TargetRegistry;
  readonly verificationBackends: VerificationBackendRegistry;
  lock: Promise<void>;
}

function makeOk<T>(value: T): AdapterResult<T, CoreError> {
  return { ok: true, value };
}

function makeErr<T>(value: CoreError): AdapterResult<T, CoreError> {
  return { ok: false, value };
}

async function withMutex<T>(drv: RegistryDriver, fn: () => Promise<T>): Promise<T> {
  const prev = drv.lock;
  let rel!: () => void;
  drv.lock = new Promise<void>(res => {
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
  } else if (drv.backend === 'target') {
    drv.targets.register(
      {
        id,
        aliases,
        emitter: { id, aliases, emitArea: () => [] },
        runtime: {
          bindsQualifier: id,
          sourceExtensions: ['.ts'],
          supportsLiveTests: false,
          supportsAdapters: false,
          supportsWorkflows: false,
          supportsConcurrency: false,
        },
        analyzeBoundaries: () => [],
      },
      { override },
    );
  } else {
    drv.verificationBackends.register(
      {
        id,
        aliases,
        capabilities: ['check_decision'],
        verifySync: () => makeProvedVerdict(id, { tag: 'exhaustive_finite' }),
      },
      { override },
    );
  }
}

function listBackendItems(drv: RegistryDriver): readonly { readonly id: string; readonly aliases?: readonly string[] }[] {
  if (drv.backend === 'emitter') return drv.emitters.list();
  if (drv.backend === 'target') return drv.targets.list();
  return drv.verificationBackends.list();
}

function getBackendItem(drv: RegistryDriver, idOrAlias: string): { readonly id: string } | undefined {
  if (drv.backend === 'emitter') return drv.emitters.get(idOrAlias);
  if (drv.backend === 'target') return drv.targets.get(idOrAlias);
  return drv.verificationBackends.get(idOrAlias);
}

function makeRegistryAdapter(name: string, backend: 'emitter' | 'target' | 'verification_backend') {
  return createCanonRegistrySpecAdapter<RegistryDriver>({
    name,
    init(): RegistryDriver {
      return {
        backend,
        emitters: new EmitterRegistry(),
        targets: new TargetRegistry(),
        verificationBackends: new VerificationBackendRegistry(),
        lock: Promise.resolve(),
      };
    },
    hydrate(drv, state, handles): void {
      for (const [h, row] of state.entities.RegisteredEmitter.entries()) {
        const realId = handles.toReal(row.target_id);
        handles.bind(h, realId);
        const realAliases = [...new Set(row.aliases.map(a => handles.toReal(a)).filter(a => a !== realId))];
        registerBackendItem(drv, realId, realAliases, false);
      }
    },
    actions: {
      register_emitter: (drv, args, handles) =>
        withMutex(drv, async () => {
          const realId = handles.toReal(args.id);
          const realAliases = [...new Set(args.aliases.map(a => handles.toReal(a)).filter(a => a !== realId))];
          try {
            registerBackendItem(drv, realId, realAliases, false);
            return makeOk<RegHandle>(handles.created('RegisteredEmitter', realId));
          } catch (e) {
            return makeErr<RegHandle>(classifyRegistryError(e));
          }
        }),
      override_emitter: (drv, args, handles) =>
        withMutex(drv, async () => {
          const realId = handles.toReal(args.existing);
          const realAliases = [...new Set(args.aliases.map(a => handles.toReal(a)).filter(a => a !== realId))];
          try {
            registerBackendItem(drv, realId, realAliases, true);
            return makeOk<undefined>(undefined);
          } catch (e) {
            return makeErr<undefined>(classifyRegistryError(e));
          }
        }),
    },
    queries: {
      lookup_registered_target: (drv, args, handles) => {
        const found = getBackendItem(drv, handles.toReal(args.name));
        return (found !== undefined ? handles.toSpec('RegisteredEmitter', found.id) : undefined) ?? null;
      },
    },
    project(drv, handles) {
      const RegisteredEmitter = new Map<RegHandle, { readonly target_id: TargetHandle; readonly aliases: readonly TargetHandle[] }>();
      for (const item of listBackendItems(drv)) {
        const regH = handles.toSpec('RegisteredEmitter', item.id);
        const tidH = handles.toSpec('TargetName', item.id);
        if (regH === undefined || tidH === undefined) continue;
        const aliases = (item.aliases ?? [])
          .map(a => handles.toSpec('TargetName', a))
          .filter((a): a is TargetHandle => a !== undefined)
          .sort((a, b) => a.localeCompare(b));
        RegisteredEmitter.set(regH, { target_id: tidH, aliases });
      }
      return { entities: { RegisteredEmitter }, state: {} };
    },
  });
}

export const emitterRegistryAdapter = makeRegistryAdapter('emitter_registry', 'emitter');
export const targetRegistryAdapter = makeRegistryAdapter('target_registry', 'target');
export const verificationBackendRegistryAdapter = makeRegistryAdapter('verification_backend_registry', 'verification_backend');
