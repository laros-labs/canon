import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EntityHandle, InitHandles, QueryHandles, SpecAdapter, StepHandles } from '../../src/core/adapter.ts';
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

interface CliOracleState {
  readonly atoms: { readonly WorkerPid: readonly WorkerPidH[] };
  readonly entities: {
    readonly FmtTarget: ReadonlyMap<FmtTargetH, { readonly position: number; readonly status: FmtStatus; readonly written: boolean }>;
    readonly LockLease: ReadonlyMap<LockLeaseH, { readonly slot: number; readonly owner: WorkerPidH; readonly stale: boolean }>;
  };
  readonly state: { readonly phase: FmtPhase; readonly queued_count: number; readonly dirty_count: number; readonly files_written: number };
  readonly imported?: {
    readonly canon_registry: {
      readonly entities: {
        readonly RegisteredEmitter: ReadonlyMap<RegEmitterH, { readonly target_id: TargetNameH; readonly aliases: readonly TargetNameH[] }>;
      };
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

function seedImportedRegistry(imported: CliOracleState['imported'], handles: InitHandles, registry: EmitterRegistry): void {
  if (imported === undefined) return;
  for (const [, row] of imported.canon_registry.entities.RegisteredEmitter.entries()) {
    const rid = handles.toReal(row.target_id);
    const aliases = row.aliases.map(a => handles.toReal(a));
    registry.register({ id: rid, aliases, emitArea: () => [] });
  }
}

export const cliWorkspaceAdapter: SpecAdapter<
  CliDriver,
  CliOracleState,
  { readonly action: string; readonly args: Record<string, unknown> },
  unknown,
  { readonly query: 'is_cli_target_available'; readonly args: { readonly name: TargetNameH } },
  { readonly query: 'is_cli_target_available'; readonly result: boolean }
> = {
  name: 'cli_workspace',
  supportsEnvActions: false,
  async init(_atoms, handles, imported): Promise<CliDriver> {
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
  async hydrate(state, handles): Promise<CliDriver> {
    const tmpDir = mkdtempSync(join(tmpdir(), 'canon-dogfood-cli-hyd-'));
    const locksDir = join(tmpDir, 'locks');
    mkdirSync(locksDir, { recursive: true });
    const registry = new EmitterRegistry();
    seedImportedRegistry(state.imported, handles, registry);
    const host = createNodeLockdirHost();
    const fmtFiles = new Map<string, RealFmtFile>();
    for (const [h, row] of state.entities.FmtTarget.entries()) {
      const rid = `fmt-${h.replace('#', '-')}`;
      const p = join(tmpDir, `${rid}.canon`);
      writeFileSync(p, makeFormattedSource(row.position, row.status === 'valid_dirty' && !row.written), 'utf8');
      handles.bind(h, rid);
      fmtFiles.set(rid, { path: p, position: row.position, status: row.status, written: row.written });
    }
    const lockLeases = new Map<string, RealLockEntry>();
    for (const [h, row] of state.entities.LockLease.entries()) {
      const rid = `lease-${h.replace('#', '-')}`;
      const slotPath = join(locksDir, `slot-${row.slot.toString()}.lock`);
      host.mkdirExclusive(slotPath);
      host.writeFileText(join(slotPath, 'pid'), `${process.pid}\n`);
      handles.bind(h, rid);
      lockLeases.set(rid, {
        slot: row.slot,
        ownerReal: handles.toReal(row.owner),
        stale: row.stale,
        lease: { slotIndex: Number(row.slot), slotPath, release: () => host.rmDirRecursive(slotPath) },
      });
    }
    return {
      tmpDir,
      locksDir,
      importedRegistry: registry,
      fmtFiles,
      lockLeases,
      phase: state.state.phase,
      queuedCount: state.state.queued_count,
      dirtyCount: state.state.dirty_count,
      filesWritten: state.state.files_written,
      nextFmtSeq: state.entities.FmtTarget.size + 10,
      nextLeaseSeq: state.entities.LockLease.size + 10,
      lock: Promise.resolve(),
    };
  },
  async step(d, call, handles) {
    return withMutex(d, async () => {
      const host = createNodeLockdirHost();
      switch (call.action) {
        case 'queue_file': {
          const rid = `fmt-${d.nextFmtSeq++}`;
          const pos = d.queuedCount;
          const p = join(d.tmpDir, `${rid}.canon`);
          writeFileSync(p, makeFormattedSource(pos, true), 'utf8');
          d.fmtFiles.set(rid, { path: p, position: pos, status: 'pending', written: false });
          d.queuedCount += 1;
          return { action: 'queue_file', result: handles.created('FmtTarget', rid) };
        }
        case 'validate_file': {
          const entry = d.fmtFiles.get(handles.toReal(call.args.target as FmtTargetH))!;
          const st = call.args.result as FmtStatus;
          entry.status = st;
          if (st === 'valid_dirty') d.dirtyCount += 1;
          return { action: 'validate_file', result: undefined };
        }
        case 'commit_writes': {
          for (const f of d.fmtFiles.values()) {
            if (f.status === 'syntax_error') return { action: 'commit_writes', result: err('invalid_file_in_batch') };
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
          return { action: 'commit_writes', result: ok(d.dirtyCount) };
        }
        case 'record_write_failure': {
          const target = d.fmtFiles.get(handles.toReal(call.args.target as FmtTargetH))!;
          let written = 0;
          for (const f of d.fmtFiles.values()) {
            if (f.position < target.position && f.status === 'valid_dirty') {
              f.written = true;
              written += 1;
            }
          }
          d.phase = 'write_failed';
          d.filesWritten = written;
          return { action: 'record_write_failure', result: written };
        }
        case 'acquire_slot': {
          if (d.lockLeases.size >= 2) return { action: 'acquire_slot', result: err('no_free_slots') };
          const lease = await acquireLockdirSlot(d.locksDir, 2, host, { pollIntervalMs: 2, timeoutMs: 200 });
          handles.chose('s', lease.slotIndex);
          const rid = `lease-${d.nextLeaseSeq++}`;
          d.lockLeases.set(rid, { slot: lease.slotIndex, ownerReal: handles.toReal(call.args.pid as WorkerPidH), stale: false, lease });
          return { action: 'acquire_slot', result: ok(handles.created('LockLease', rid)) };
        }
        case 'acquire_pair': {
          const p1 = call.args.p1 as WorkerPidH;
          const p2 = call.args.p2 as WorkerPidH;
          if (p1 === p2) return { action: 'acquire_pair', result: err('duplicate_worker') };
          if (d.lockLeases.size > 0) return { action: 'acquire_pair', result: err('no_free_slots') };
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
          return { action: 'acquire_pair', result: ok(entries) };
        }
        case 'release_slot': {
          const rid = handles.toReal(call.args.lease as LockLeaseH);
          const entry = d.lockLeases.get(rid)!;
          entry.lease.release();
          d.lockLeases.delete(rid);
          return { action: 'release_slot', result: d.lockLeases.size };
        }
        default:
          throw new Error(`Unsupported action ${call.action}`);
      }
    });
  },
  async query(d, call, handles) {
    const realName = handles.toReal(call.args.name);
    return { query: 'is_cli_target_available', result: d.importedRegistry.list().some(e => e.id === realName) };
  },
  async project(d, handles) {
    const FmtTarget = new Map<FmtTargetH, { readonly position: number; readonly status: FmtStatus; readonly written: boolean }>();
    for (const [rid, f] of d.fmtFiles) {
      const h = handles.toSpec('FmtTarget', rid) as FmtTargetH | undefined;
      if (h !== undefined) FmtTarget.set(h, { position: f.position, status: f.status, written: f.written });
    }
    const LockLease = new Map<LockLeaseH, { readonly slot: number; readonly owner: WorkerPidH; readonly stale: boolean }>();
    for (const [rid, l] of d.lockLeases) {
      const h = handles.toSpec('LockLease', rid) as LockLeaseH | undefined;
      const ow = handles.toSpec('WorkerPid', l.ownerReal) as WorkerPidH | undefined;
      if (h !== undefined && ow !== undefined) LockLease.set(h, { slot: l.slot, owner: ow, stale: l.stale });
    }
    return {
      entities: { FmtTarget, LockLease },
      state: { phase: d.phase, queued_count: d.queuedCount, dirty_count: d.dirtyCount, files_written: d.filesWritten },
    };
  },
  async teardown(d): Promise<void> {
    for (const l of d.lockLeases.values()) l.lease.release();
    rmSync(d.tmpDir, { recursive: true, force: true });
  },
};
