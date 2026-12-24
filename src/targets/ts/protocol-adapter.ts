/**
 * Out-of-process JSON-lines subprocess adapter protocol client (pilot).
 * Implements `SpecAdapter` over `node:child_process` `spawn` stdin/stdout JSON-lines
 * with `hello` negotiation, `{ $int: "..." }` bigints, timeouts, and clean teardown.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  AdapterDiagnosticError,
  type EntityHandle,
  type InitHandles,
  type QueryHandles,
  type SpecAdapter,
  type StepHandles,
} from '../../core/adapter.ts';
import type { ActionCallLike, OracleStateLike, QueryCallLike } from '../../core/adapter-step.ts';

export const PROTOCOL_VERSION = 1;

export interface SubprocessProtocolCapabilities {
  readonly hydrate: boolean;
  readonly query: boolean;
  readonly concurrency: boolean;
}

export interface SubprocessAdapterOptions {
  readonly name: string;
  readonly command: readonly string[];
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly fallibleActions?: ReadonlySet<string>;
  readonly fallibleQueries?: ReadonlySet<string>;
}

export interface SubprocessDriver {
  readonly child: ChildProcessWithoutNullStreams;
  readonly capabilities: SubprocessProtocolCapabilities;
  readonly serverName: string;
  readonly driverId?: string;
  closed: boolean;
  request(msg: Readonly<Record<string, unknown>>): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

/** Encodes Canon runtime values for JSON-lines RPC (`bigint` -> `{ $int: "..." }`). */
export function encodeProtocolValue(val: unknown): unknown {
  if (typeof val === 'bigint') return { $int: val.toString() };
  if (val === null || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map(encodeProtocolValue);
  if (val instanceof Map) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of val) if (v !== undefined) out[String(k)] = encodeProtocolValue(v);
    return out;
  }
  if (val instanceof Set) return [...val].map(encodeProtocolValue);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) if (v !== undefined) out[k] = encodeProtocolValue(v);
  return out;
}

/** Decodes JSON-lines RPC payloads back into JS values (`{ $int: "..." }` -> `bigint`). */
export function decodeProtocolValue(raw: unknown): unknown {
  if (raw === null || typeof raw !== 'object') return raw;
  if (Array.isArray(raw)) return raw.map(decodeProtocolValue);
  const rec = raw as Record<string, unknown>;
  const keys = Object.keys(rec);
  if (keys.length === 1 && keys[0] === '$int' && typeof rec['$int'] === 'string') return BigInt(rec['$int']);
  const out: Record<string, unknown> = {};
  for (const k of keys) out[k] = decodeProtocolValue(rec[k]);
  return out;
}

const isEntityHandle = (val: unknown): val is EntityHandle =>
  typeof val === 'string' && /^[A-Za-z_][A-Za-z0-9_]*#[1-9][0-9]*$/.test(val);

function mapArgsWithHandles(val: unknown, handles: Pick<StepHandles, 'toReal'>): unknown {
  if (isEntityHandle(val)) {
    try { return handles.toReal(val); } catch { return val; }
  }
  if (Array.isArray(val)) return val.map(v => mapArgsWithHandles(v, handles));
  if (val !== null && typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) if (v !== undefined) out[k] = mapArgsWithHandles(v, handles);
    return out;
  }
  return val;
}

const createdKey = (kind: string, realId: string): string => `${kind}\0${realId}`;

interface CreatedHandleRef {
  readonly kind: string;
  readonly realId: string;
  readonly handle: EntityHandle;
}

function resolveHandleRef(
  val: unknown,
  createdByKind: ReadonlyMap<string, EntityHandle>,
  handles: Pick<StepHandles, 'toSpec'>,
  adapterName: string,
): EntityHandle | undefined {
  if (val === null || typeof val !== 'object' || Array.isArray(val)) return undefined;
  const rec = val as Record<string, unknown>;
  const keys = Object.keys(rec);
  if (keys.length !== 1 || keys[0] !== '$handle') return undefined;
  const ref = rec['$handle'];
  if (ref === null || typeof ref !== 'object' || Array.isArray(ref)) {
    throw new Error(`Subprocess "${adapterName}" returned malformed $handle reference: ${JSON.stringify(val)}.`);
  }
  const refRec = ref as Record<string, unknown>;
  const kind = refRec['kind'];
  const id = refRec['id'];
  if (typeof kind !== 'string' || typeof id !== 'string') {
    throw new Error(`Subprocess "${adapterName}" returned malformed $handle reference: ${JSON.stringify(val)}.`);
  }
  const resolved = createdByKind.get(createdKey(kind, id)) ?? handles.toSpec(kind, id);
  if (resolved === undefined) {
    throw new Error(`Subprocess "${adapterName}" returned unmapped $handle reference ${kind}("${id}").`);
  }
  return resolved;
}

function mapCreatedIds(
  val: unknown,
  createdByKind: ReadonlyMap<string, EntityHandle>,
  createdList: readonly CreatedHandleRef[],
  handles: Pick<StepHandles, 'toSpec'>,
  adapterName: string,
  isTopLevel = true,
): unknown {
  // Single unambiguous top-level realId string compatibility (e.g. `open_account() -> Account`).
  if (isTopLevel && typeof val === 'string' && createdList.length === 1 && createdList[0]!.realId === val) {
    return createdList[0]!.handle;
  }
  const handleRef = resolveHandleRef(val, createdByKind, handles, adapterName);
  if (handleRef !== undefined) return handleRef;
  if (Array.isArray(val)) {
    return val.map(v => mapCreatedIds(v, createdByKind, createdList, handles, adapterName, false));
  }
  if (val !== null && typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      out[k] = mapCreatedIds(v, createdByKind, createdList, handles, adapterName, false);
    }
    return out;
  }
  return val;
}

function registerCreatedHandles(
  rawCreated: unknown,
  handles: StepHandles,
): { readonly byKind: Map<string, EntityHandle>; readonly list: CreatedHandleRef[] } {
  const byKind = new Map<string, EntityHandle>();
  const list: CreatedHandleRef[] = [];
  const record = (kind: string, realId: string): void => {
    const handle = handles.created(kind, realId);
    byKind.set(createdKey(kind, realId), handle);
    list.push({ kind, realId, handle });
  };
  if (Array.isArray(rawCreated)) {
    for (const item of rawCreated) {
      if (item !== null && typeof item === 'object') {
        const c = item as Record<string, unknown>;
        if (typeof c['kind'] === 'string' && typeof c['realId'] === 'string') {
          record(c['kind'], c['realId']);
        }
      }
    }
  } else if (rawCreated !== null && typeof rawCreated === 'object') {
    for (const [kind, ids] of Object.entries(rawCreated as Record<string, unknown>)) {
      if (Array.isArray(ids)) {
        for (const realId of ids) {
          if (typeof realId === 'string') record(kind, realId);
        }
      }
    }
  }
  return { byKind, list };
}

interface PendingRpc {
  readonly resolve: (val: Record<string, unknown>) => void;
  readonly reject: (err: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

function spawnRpcSession(opts: SubprocessAdapterOptions) {
  const [cmd, ...args] = opts.command;
  if (!cmd) throw new Error(`Subprocess adapter "${opts.name}": command must be a non-empty array.`);
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const child = spawn(cmd, args, {
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
    ...(opts.env !== undefined ? { env: opts.env } : {}),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const pending: PendingRpc[] = [];
  let stdoutBuf = '';
  let stderrTail = '';
  let closed = false;
  let exitErr: Error | null = null;
  const fmtErr = (msg: string): Error => new Error(stderrTail.trim() ? `${msg} (stderr: ${stderrTail.trim()})` : msg);
  const rejectAll = (err: Error): void => {
    exitErr ??= err;
    while (pending.length > 0) {
      const p = pending.shift()!;
      clearTimeout(p.timer);
      p.reject(err);
    }
  };
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => { stderrTail = (stderrTail + chunk).slice(-1024); });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    stdoutBuf += chunk;
    let nl = stdoutBuf.indexOf('\n');
    while (nl !== -1) {
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      nl = stdoutBuf.indexOf('\n');
      if (!line) continue;
      const p = pending.shift();
      if (!p) continue;
      clearTimeout(p.timer);
      try {
        const parsed: unknown = JSON.parse(line);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) p.reject(fmtErr(`Subprocess "${opts.name}": expected JSON object.`));
        else p.resolve(parsed as Record<string, unknown>);
      } catch (err) {
        p.reject(fmtErr(`Subprocess "${opts.name}": invalid JSON line: ${err instanceof Error ? err.message : String(err)}`));
      }
    }
  });
  child.on('error', err => { closed = true; rejectAll(fmtErr(`Subprocess "${opts.name}" error: ${err.message}`)); });
  child.on('close', (code, signal) => { closed = true; rejectAll(fmtErr(`Subprocess "${opts.name}" exited (code=${code}, signal=${signal ?? 'none'}).`)); });

  const request = (msg: Readonly<Record<string, unknown>>): Promise<Record<string, unknown>> => {
    if (closed) return Promise.reject(exitErr ?? fmtErr(`Subprocess "${opts.name}" is closed.`));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const err = fmtErr(`Subprocess "${opts.name}" timed out after ${timeoutMs}ms on "${String(msg['op'])}".`);
        rejectAll(err);
        void close();
      }, timeoutMs);
      pending.push({ resolve, reject, timer });
      try { child.stdin.write(`${JSON.stringify(encodeProtocolValue(msg))}\n`); }
      catch (err) {
        const idx = pending.findIndex(item => item.timer === timer);
        if (idx >= 0) pending.splice(idx, 1);
        clearTimeout(timer);
        reject(fmtErr(`Subprocess "${opts.name}" stdin write failed: ${err instanceof Error ? err.message : String(err)}`));
      }
    });
  };

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    try { child.stdin.end(); } catch { /* ignore */ }
    await new Promise<void>(resolve => {
      if (child.exitCode !== null || child.signalCode !== null) { resolve(); return; }
      let forceTimer: ReturnType<typeof setTimeout> | undefined;
      const killTimer = setTimeout(() => {
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
        forceTimer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
          resolve();
        }, 500);
        forceTimer.unref();
      }, 300);
      killTimer.unref();
      child.once('close', () => {
        clearTimeout(killTimer);
        if (forceTimer !== undefined) clearTimeout(forceTimer);
        resolve();
      });
    });
    rejectAll(new Error(`Subprocess "${opts.name}" closed.`));
  };

  return { child, request, close };
}

function bindReturnedHandles(raw: unknown, handles: InitHandles): void {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return;
  for (const [h, rid] of Object.entries(raw as Record<string, unknown>)) if (typeof rid === 'string') handles.bind(h as EntityHandle, rid);
}

async function negotiateSession(opts: SubprocessAdapterOptions): Promise<{ readonly driver: SubprocessDriver; readonly caps: SubprocessProtocolCapabilities }> {
  const session = spawnRpcSession(opts);
  try {
    const res = await session.request({ op: 'hello', protocol: PROTOCOL_VERSION });
    if (res['ok'] !== true || res['protocol'] !== PROTOCOL_VERSION) {
      throw new Error(`Subprocess "${opts.name}": incompatible protocol (expected ${PROTOCOL_VERSION}, got ${JSON.stringify(res['protocol'])}).`);
    }
    const rawCaps = (res['capabilities'] ?? {}) as Record<string, unknown>;
    const caps: SubprocessProtocolCapabilities = {
      hydrate: rawCaps['hydrate'] === true,
      query: rawCaps['query'] === true,
      concurrency: rawCaps['concurrency'] === true,
    };
    const driver: SubprocessDriver = {
      child: session.child,
      capabilities: caps,
      serverName: typeof res['name'] === 'string' ? res['name'] : opts.name,
      closed: false,
      request: session.request,
      close: async () => { driver.closed = true; await session.close(); },
    };
    return { driver, caps };
  } catch (err) {
    await session.close();
    throw err;
  }
}

/** Creates a `SpecAdapter` backed by an out-of-process JSON-lines subprocess. */
export function createSubprocessSpecAdapter(
  opts: SubprocessAdapterOptions,
): SpecAdapter<SubprocessDriver, OracleStateLike, ActionCallLike, unknown, QueryCallLike, unknown> {
  return {
    name: opts.name,

    async init(atoms: OracleStateLike['atoms'], handles: InitHandles, imported?: OracleStateLike['imported']): Promise<SubprocessDriver> {
      const { driver } = await negotiateSession(opts);
      try {
        const res = await driver.request({ op: 'init', atoms: encodeProtocolValue(atoms), ...(imported !== undefined ? { imported: encodeProtocolValue(imported) } : {}) });
        if (res['ok'] !== true) throw new Error(`Subprocess "${opts.name}" init failed: ${String(res['error'] ?? JSON.stringify(res))}`);
        bindReturnedHandles(res['boundAtoms'], handles);
        return typeof res['driver'] === 'string' ? { ...driver, driverId: res['driver'] } : driver;
      } catch (err) { await driver.close(); throw err; }
    },

    async hydrate(state: OracleStateLike, handles: InitHandles): Promise<SubprocessDriver> {
      const { driver, caps } = await negotiateSession(opts);
      try {
        if (!caps.hydrate) throw new AdapterDiagnosticError('E510', `Subprocess "${opts.name}" does not advertise hydrate capability.`);
        const res = await driver.request({ op: 'hydrate', state: encodeProtocolValue(state) });
        if (res['ok'] !== true) throw new Error(`Subprocess "${opts.name}" hydrate failed: ${String(res['error'] ?? JSON.stringify(res))}`);
        bindReturnedHandles(res['boundAtoms'], handles);
        bindReturnedHandles(res['boundEntities'], handles);
        return typeof res['driver'] === 'string' ? { ...driver, driverId: res['driver'] } : driver;
      } catch (err) { await driver.close(); throw err; }
    },

    async step(driver: SubprocessDriver, call: ActionCallLike, handles: StepHandles): Promise<unknown> {
      const res = await driver.request({
        op: 'apply', ...(driver.driverId !== undefined ? { driver: driver.driverId } : {}),
        action: call.action, args: encodeProtocolValue(mapArgsWithHandles(call.args, handles)),
      });
      const created = registerCreatedHandles(res['created'], handles);
      if (res['chose'] !== null && typeof res['chose'] === 'object' && !Array.isArray(res['chose'])) {
        for (const [k, v] of Object.entries(res['chose'] as Record<string, unknown>)) handles.chose(k, decodeProtocolValue(v));
      }
      if (res['ok'] === false) {
        if ('value' in res) return { action: call.action, result: { ok: false, value: decodeProtocolValue(res['value']) } };
        throw new Error(`Subprocess "${opts.name}" apply "${call.action}" error: ${String(res['error'] ?? JSON.stringify(res))}`);
      }
      const decoded = mapCreatedIds(decodeProtocolValue(res['value']), created.byKind, created.list, handles, opts.name);
      const result = opts.fallibleActions?.has(call.action) || res['isResult'] === true ? { ok: true, value: decoded } : decoded;
      return { action: call.action, result };
    },

    async query(driver: SubprocessDriver, call: QueryCallLike, handles: QueryHandles): Promise<unknown> {
      if (!driver.capabilities.query) throw new AdapterDiagnosticError('E510', `Subprocess "${opts.name}" does not advertise query capability.`);
      const res = await driver.request({
        op: 'query', ...(driver.driverId !== undefined ? { driver: driver.driverId } : {}),
        query: call.query, args: encodeProtocolValue(mapArgsWithHandles(call.args, handles)),
      });
      if (res['ok'] === false) {
        if ('value' in res) return { query: call.query, result: { ok: false, value: decodeProtocolValue(res['value']) } };
        throw new Error(`Subprocess "${opts.name}" query "${call.query}" error: ${String(res['error'] ?? JSON.stringify(res))}`);
      }
      const decoded = decodeProtocolValue(res['value']);
      const result = opts.fallibleQueries?.has(call.query) || res['isResult'] === true ? { ok: true, value: decoded } : decoded;
      return { query: call.query, result };
    },

    async project(driver: SubprocessDriver, handles: QueryHandles): Promise<Pick<OracleStateLike, 'entities' | 'state'>> {
      const res = await driver.request({ op: 'project', ...(driver.driverId !== undefined ? { driver: driver.driverId } : {}) });
      if (res['ok'] !== true) throw new Error(`Subprocess "${opts.name}" project failed: ${String(res['error'] ?? JSON.stringify(res))}`);
      const rawProj = (res['state'] ?? {}) as Record<string, unknown>;
      const rawEntities = (rawProj['entities'] ?? {}) as Record<string, Record<string, unknown>>;
      const entities: Record<string, ReadonlyMap<EntityHandle, unknown>> = {};
      for (const [kind, rows] of Object.entries(rawEntities)) {
        const m = new Map<EntityHandle, unknown>();
        if (rows !== null && typeof rows === 'object') {
          for (const [rid, row] of Object.entries(rows)) {
            const h = handles.toSpec(kind, rid) ?? (isEntityHandle(rid) ? rid : undefined);
            if (h === undefined) {
              throw new Error(`Subprocess "${opts.name}" projected unexpected unmapped ${kind} row "${rid}".`);
            }
            m.set(h, decodeProtocolValue(row));
          }
        }
        entities[kind] = m;
      }
      return { entities, state: (decodeProtocolValue(rawProj['state'] ?? {}) ?? {}) as Readonly<Record<string, unknown>> };
    },

    async teardown(driver: SubprocessDriver): Promise<void> {
      try {
        if (!driver.closed) await driver.request({ op: 'teardown', ...(driver.driverId !== undefined ? { driver: driver.driverId } : {}) }).catch(() => undefined);
      } finally {
        await driver.close();
      }
    },
  };
}
