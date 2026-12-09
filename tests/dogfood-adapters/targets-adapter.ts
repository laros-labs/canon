import type {
  EntityHandle,
  InitHandles,
  QueryHandles,
  SpecAdapter,
  StepHandles,
} from '../../src/core/adapter.ts';
import { checkProgram, DEFAULT_CANON_CONFIG, parse } from '../../src/core/index.ts';
import { tsTargetPlugin } from '../../src/targets/ts/index.ts';

type CloneFileH = EntityHandle<'CloneFile'>;

type TargetActionCall =
  | { readonly action: 'add_clone_file'; readonly args: Readonly<Record<string, never>> }
  | { readonly action: 'add_unique_file'; readonly args: Readonly<Record<string, never>> }
  | { readonly action: 'set_pair_allowlist'; readonly args: { readonly a: CloneFileH; readonly b: CloneFileH } }
  | { readonly action: 'clear_allowlist'; readonly args: Readonly<Record<string, never>> };

type TargetActionOutcome =
  | { readonly action: 'add_clone_file'; readonly result: CloneFileH }
  | { readonly action: 'add_unique_file'; readonly result: CloneFileH }
  | { readonly action: 'set_pair_allowlist'; readonly result: undefined }
  | { readonly action: 'clear_allowlist'; readonly result: undefined };

type TargetQueryCall = { readonly query: 'has_clone_warning'; readonly args: Readonly<Record<string, never>> };
type TargetQueryOutcome = { readonly query: 'has_clone_warning'; readonly result: boolean };

interface CloneFileRow {
  readonly fnName: string;
  readonly path: string;
  readonly identical: boolean;
  inAllowlistPair: boolean;
}

interface TargetDriver {
  readonly files: Map<string, CloneFileRow>;
  nextSeq: number;
  lock: Promise<void>;
}

const PLAIN_PROG = checkProgram([{ file: 'a.canon', ast: parse('canon 0.8\narea a\n', 'a.canon').ast! }]).program;

function makeFileSource(row: CloneFileRow, seqSeed: number): string {
  if (row.identical) {
    return `export function ${row.fnName}(xs: number[]): number { let acc = 0; for (const x of xs) { if (x > 1) { acc += x * 2; } } return acc; }\n`;
  }
  return `export function ${row.fnName}(n: number): number { return n + ${seqSeed}; }\n`;
}

function hasW515(drv: TargetDriver): boolean {
  const files = [...drv.files.values()].map((row, idx) => ({
    path: row.path,
    content: makeFileSource(row, idx + 100),
  }));
  const paired = [...drv.files.values()].filter((r) => r.inAllowlistPair).map((r) => r.fnName);
  const allowEntry = paired.length === 2 ? [`${paired[0]}|${paired[1]}`] : [];
  const diags = tsTargetPlugin.analyzeHygiene!({
    program: PLAIN_PROG,
    config: {
      ...DEFAULT_CANON_CONFIG,
      hygiene: {
        ...DEFAULT_CANON_CONFIG.hygiene,
        min_clone_nodes: 15,
        clone_allowlist: allowEntry,
      },
    },
    workspaceRoot: '/virtual',
    files,
  });
  const w515Count = diags.filter((d) => d.code === 'W515').length;
  if (allowEntry.length === 0 && w515Count > 1) {
    throw new Error(`Expected <= 1 grouped W515 warning when unfiltered, got ${w515Count}`);
  }
  return w515Count > 0;
}

async function withMutex<T>(drv: TargetDriver, fn: () => Promise<T>): Promise<T> {
  const prev = drv.lock;
  let rel!: () => void;
  drv.lock = new Promise<void>((res) => { rel = res; });
  await prev;
  try { return await fn(); } finally { rel(); }
}

export const targetAnalyzerAdapter: SpecAdapter<
  TargetDriver,
  {
    readonly atoms: Readonly<Record<string, never>>;
    readonly entities: { readonly CloneFile: ReadonlyMap<CloneFileH, { readonly identical: boolean; readonly in_allowlist_pair: boolean }> };
    readonly state: Readonly<Record<string, never>>;
  },
  TargetActionCall,
  TargetActionOutcome,
  TargetQueryCall,
  TargetQueryOutcome
> = {
  name: 'target_analyzer',
  async init(): Promise<TargetDriver> {
    return { files: new Map(), nextSeq: 1, lock: Promise.resolve() };
  },
  async hydrate(state, handles: InitHandles): Promise<TargetDriver> {
    const files = new Map<string, CloneFileRow>();
    let seq = 1;
    for (const [h, row] of state.entities.CloneFile.entries()) {
      const idNum = seq++;
      const rid = `file-${idNum}`;
      handles.bind(h, rid);
      files.set(rid, {
        fnName: `cloneFn${idNum}`,
        path: `src/f_${idNum}.ts`,
        identical: row.identical,
        inAllowlistPair: row.in_allowlist_pair,
      });
    }
    return { files, nextSeq: seq + 5, lock: Promise.resolve() };
  },
  async step(drv: TargetDriver, call: TargetActionCall, handles: StepHandles): Promise<TargetActionOutcome> {
    return withMutex(drv, async () => {
      switch (call.action) {
        case 'add_clone_file':
        case 'add_unique_file': {
          const idNum = drv.nextSeq++;
          const rid = `file-${idNum}`;
          drv.files.set(rid, {
            fnName: `cloneFn${idNum}`,
            path: `src/f_${idNum}.ts`,
            identical: call.action === 'add_clone_file',
            inAllowlistPair: false,
          });
          return { action: call.action, result: handles.created('CloneFile', rid) };
        }
        case 'set_pair_allowlist': {
          const rowA = drv.files.get(handles.toReal(call.args.a))!;
          const rowB = drv.files.get(handles.toReal(call.args.b))!;
          rowA.inAllowlistPair = true;
          rowB.inAllowlistPair = true;
          return { action: 'set_pair_allowlist', result: undefined };
        }
        case 'clear_allowlist': {
          for (const row of drv.files.values()) row.inAllowlistPair = false;
          return { action: 'clear_allowlist', result: undefined };
        }
      }
    });
  },
  async query(drv: TargetDriver): Promise<TargetQueryOutcome> {
    return withMutex(drv, async () => ({
      query: 'has_clone_warning',
      result: hasW515(drv),
    }));
  },
  async project(drv: TargetDriver, handles: QueryHandles) {
    const CloneFile = new Map<CloneFileH, { readonly identical: boolean; readonly in_allowlist_pair: boolean }>();
    for (const [rid, row] of drv.files.entries()) {
      const h = handles.toSpec('CloneFile', rid) as CloneFileH | undefined;
      if (h !== undefined) CloneFile.set(h, { identical: row.identical, in_allowlist_pair: row.inAllowlistPair });
    }
    return { entities: { CloneFile }, state: {} };
  },
  async teardown(): Promise<void> {},
};
