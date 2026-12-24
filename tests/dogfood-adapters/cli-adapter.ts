import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCanonCliWorkspaceSpecAdapter, type EntityHandle, type InitHandles } from './gen/canon_cli_workspace.adapter.canon.ts';
import { EmitterRegistry } from '../../src/core/emitter.ts';
import { acquireLockdirSlot, type LockdirLease } from '../../src/core/lockdir.ts';
import { format, parse } from '../../src/core/index.ts';
import { createNodeLockdirHost } from '../../src/cli/lockdir-node.ts';

type FmtTargetH = EntityHandle<'FmtTarget'>;
type WorkerPidH = EntityHandle<'WorkerPid'>;
type LockLeaseH = EntityHandle<'LockLease'>;
type TargetNameH = EntityHandle<'TargetName'>;
type RegEmitterH = EntityHandle<'RegisteredEmitter'>;

type FmtStatus = 'pending' | 'valid_clean' | 'valid_dirty' | 'syntax_error';
type FmtPhase = 'validating' | 'committed' | 'write_failed';

interface ImportedRegistryShape {
  readonly canon_registry: {
    readonly entities: {
      readonly RegisteredEmitter: ReadonlyMap<RegEmitterH, { readonly target_id: TargetNameH; readonly aliases: readonly TargetNameH[] }>;
    };
  };
}

interface RealFmtFile {
  readonly path: string;
  readonly position: number;
  status: FmtStatus;
  written: boolean;
}
interface RealLockEntry {
  readonly slot: number;
  readonly ownerReal: string;
  stale: boolean;
  readonly lease: LockdirLease;
}

interface CliDriver {
  readonly tmpDir: string;
  readonly locksDir: string;
  readonly importedRegistry: EmitterRegistry;
  readonly fmtFiles: Map<string, RealFmtFile>;
  readonly lockLeases: Map<string, RealLockEntry>;
  phase: FmtPhase;
  queuedCount: number;
  dirtyCount: number;
  filesWritten: number;
  nextFmtSeq: number;
  nextLeaseSeq: number;
  lock: Promise<void>;
}

const ok = <T>(value: T) => ({ ok: true as const, value });
const err = <E>(value: E) => ({ ok: false as const, value });

function makeFormattedSource(idx: number, dirty: boolean): string {
  const area = `fmt_${idx.toString()}`;
  return dirty ? `canon 0.8\narea ${area}\n` : `canon 0.8\n\narea ${area}\n\nrule id(x: Int) -> Int\n  because "Id."\n  = x\n`;
}

function compareWorkerHandles(a: string, b: string): number {
  const na = Number(a.split('#')[1] ?? 0);
  const nb = Number(b.split('#')[1] ?? 0);
  return na - nb;
}

async function withMutex<T>(d: CliDriver, fn: () => Promise<T>): Promise<T> {
  const prev = d.lock;
  let rel!: () => void;
  d.lock = new Promise<void>(res => {
    rel = res;
  });
  await prev;
  try {
    return await fn();
  } finally {
    rel();
  }
}

function seedImportedRegistry(
  imported: Readonly<Record<string, unknown>> | undefined,
  handles: InitHandles | undefined,
  registry: EmitterRegistry,
): void {
  if (imported === undefined || handles === undefined) return;
  const reg = (imported as Partial<ImportedRegistryShape>).canon_registry;
  if (reg === undefined) return;
  for (const [, row] of reg.entities.RegisteredEmitter.entries()) {
    const rid = handles.toReal(row.target_id);
    const aliases = row.aliases.map(a => handles.toReal(a));
    registry.register({ id: rid, aliases, emitArea: () => [] });
  }
}

export const cliWorkspaceAdapter = createCanonCliWorkspaceSpecAdapter<CliDriver>({
  name: 'cli_workspace',
  supportsEnvActions: false,
  init(_worldSeed, _atoms, handles, imported): CliDriver {
    const tmpDir = mkdtempSync(join(tmpdir(), 'canon-dogfood-cli-'));
    const locksDir = join(tmpDir, 'locks');
    mkdirSync(locksDir, { recursive: true });
    const registry = new EmitterRegistry();
    seedImportedRegistry(imported, handles, registry);
    return {
      tmpDir,
      locksDir,
      importedRegistry: registry,
      fmtFiles: new Map(),
      lockLeases: new Map(),
      phase: 'validating',
      queuedCount: 0,
      dirtyCount: 0,
      filesWritten: 0,
      nextFmtSeq: 1,
      nextLeaseSeq: 1,
      lock: Promise.resolve(),
    };
  },
  hydrate(d, state, handles): void {
    const host = createNodeLockdirHost();
    d.fmtFiles.clear();
    d.lockLeases.clear();
    for (const [h, row] of state.entities.FmtTarget.entries()) {
      const rid = `fmt-${h.replace('#', '-')}`;
      const p = join(d.tmpDir, `${rid}.canon`);
      writeFileSync(p, makeFormattedSource(row.position, row.status === 'valid_dirty' && !row.written), 'utf8');
      handles.bind(h, rid);
      d.fmtFiles.set(rid, { path: p, position: row.position, status: row.status, written: row.written });
    }
    for (const [h, row] of state.entities.LockLease.entries()) {
      const rid = `lease-${h.replace('#', '-')}`;
      const slotPath = join(d.locksDir, `slot-${row.slot.toString()}.lock`);
      host.mkdirExclusive(slotPath);
      host.writeFileText(join(slotPath, 'pid'), `${process.pid}\n`);
      handles.bind(h, rid);
      d.lockLeases.set(rid, {
        slot: row.slot,
        ownerReal: handles.toReal(row.owner),
        stale: row.stale,
        lease: { slotIndex: Number(row.slot), slotPath, release: () => host.rmDirRecursive(slotPath) },
      });
    }
    d.phase = state.state.phase;
    d.queuedCount = state.state.queued_count;
    d.dirtyCount = state.state.dirty_count;
    d.filesWritten = state.state.files_written;
    d.nextFmtSeq = state.entities.FmtTarget.size + 10;
    d.nextLeaseSeq = state.entities.LockLease.size + 10;
  },
  actions: {
    queue_file: (d, _args, handles) =>
      withMutex(d, async () => {
        const rid = `fmt-${d.nextFmtSeq++}`;
        const pos = d.queuedCount;
        const p = join(d.tmpDir, `${rid}.canon`);
        writeFileSync(p, makeFormattedSource(pos, true), 'utf8');
        d.fmtFiles.set(rid, { path: p, position: pos, status: 'pending', written: false });
        d.queuedCount += 1;
        return handles.created('FmtTarget', rid);
      }),
    validate_file: (d, args, handles) =>
      withMutex(d, async () => {
        const entry = d.fmtFiles.get(handles.toReal(args.target))!;
        entry.status = args.result;
        if (args.result === 'valid_dirty') d.dirtyCount += 1;
        return undefined;
      }),
    commit_writes: d =>
      withMutex(d, async () => {
        for (const f of d.fmtFiles.values()) {
          if (f.status === 'syntax_error') return err('invalid_file_in_batch' as const);
        }
        for (const f of d.fmtFiles.values()) {
          if (f.status === 'valid_dirty') {
            const parsed = parse(makeFormattedSource(f.position, true), f.path);
            if (parsed.ast !== null) writeFileSync(f.path, format(parsed.ast), 'utf8');
            f.written = true;
          }
        }
        d.phase = 'committed';
        d.filesWritten = d.dirtyCount;
        return ok(d.dirtyCount);
      }),
    record_write_failure: (d, args, handles) =>
      withMutex(d, async () => {
        const target = d.fmtFiles.get(handles.toReal(args.target))!;
        let written = 0;
        for (const f of d.fmtFiles.values()) {
          if (f.position < target.position && f.status === 'valid_dirty') {
            f.written = true;
            written += 1;
          }
        }
        d.phase = 'write_failed';
        d.filesWritten = written;
        return written;
      }),
    acquire_slot: (d, args, handles) =>
      withMutex(d, async () => {
        const host = createNodeLockdirHost();
        if (d.lockLeases.size >= 2) return err('no_free_slots' as const);
        const lease = await acquireLockdirSlot(d.locksDir, 2, host, { pollIntervalMs: 2, timeoutMs: 200 });
        handles.chose('s', lease.slotIndex);
        const rid = `lease-${d.nextLeaseSeq++}`;
        d.lockLeases.set(rid, { slot: lease.slotIndex, ownerReal: handles.toReal(args.pid), stale: false, lease });
        return ok(handles.created('LockLease', rid));
      }),
    acquire_pair: (d, args, handles) =>
      withMutex(d, async () => {
        const host = createNodeLockdirHost();
        const { p1, p2 } = args;
        if (p1 === p2) return err('duplicate_worker' as const);
        if (d.lockLeases.size > 0) return err('no_free_slots' as const);
        const ordered = [p1, p2].sort(compareWorkerHandles);
        const entries: [WorkerPidH, LockLeaseH][] = [];
        for (const p of ordered) {
          const slotIdx = p === p1 ? 0 : 1;
          const slotPath = join(d.locksDir, `slot-${slotIdx}.lock`);
          host.mkdirExclusive(slotPath);
          host.writeFileText(join(slotPath, 'pid'), `${process.pid}\n`);
          const rid = `lease-${d.nextLeaseSeq++}`;
          const leaseH = handles.created('LockLease', rid);
          d.lockLeases.set(rid, {
            slot: slotIdx,
            ownerReal: handles.toReal(p),
            stale: false,
            lease: { slotIndex: slotIdx, slotPath, release: () => host.rmDirRecursive(slotPath) },
          });
          entries.push([p, leaseH]);
        }
        return ok(entries);
      }),
    mark_lease_stale: (d, args, handles) =>
      withMutex(d, async () => {
        const entry = d.lockLeases.get(handles.toReal(args.lease));
        if (entry !== undefined) entry.stale = true;
        return undefined;
      }),
    release_slot: (d, args, handles) =>
      withMutex(d, async () => {
        const rid = handles.toReal(args.lease);
        const entry = d.lockLeases.get(rid)!;
        entry.lease.release();
        d.lockLeases.delete(rid);
        return d.lockLeases.size;
      }),
  },
  queries: {
    is_cli_target_available: (d, args, handles) => {
      const realName = handles.toReal(args.name);
      return d.importedRegistry.list().some(e => e.id === realName);
    },
  },
  project(d, handles) {
    const FmtTarget = new Map<FmtTargetH, { readonly position: number; readonly status: FmtStatus; readonly written: boolean }>();
    for (const [rid, f] of d.fmtFiles) {
      const h = handles.toSpec('FmtTarget', rid);
      if (h !== undefined) FmtTarget.set(h, { position: f.position, status: f.status, written: f.written });
    }
    const LockLease = new Map<LockLeaseH, { readonly slot: number; readonly owner: WorkerPidH; readonly stale: boolean }>();
    for (const [rid, l] of d.lockLeases) {
      const h = handles.toSpec('LockLease', rid);
      const ow = handles.toSpec('WorkerPid', l.ownerReal);
      if (h !== undefined && ow !== undefined) LockLease.set(h, { slot: l.slot, owner: ow, stale: l.stale });
    }
    return {
      entities: { FmtTarget, LockLease },
      state: { phase: d.phase, queued_count: d.queuedCount, dirty_count: d.dirtyCount, files_written: d.filesWritten },
    };
  },
  teardown(d): void {
    for (const l of d.lockLeases.values()) l.lease.release();
    rmSync(d.tmpDir, { recursive: true, force: true });
  },
});
