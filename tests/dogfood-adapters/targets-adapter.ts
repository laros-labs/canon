import { createCanonTypescriptSpecAdapter, type EntityHandle } from './gen/canon_typescript.adapter.canon.ts';
import { checkProgram, DEFAULT_CANON_CONFIG, parse } from '../../src/core/index.ts';
import { tsTargetPlugin } from '../../src/targets/ts/index.ts';

type CloneFileH = EntityHandle<'CloneFile'>;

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
  const files = [...drv.files.values()].map((row, idx) => ({ path: row.path, content: makeFileSource(row, idx + 100) }));
  const paired = [...drv.files.values()].filter(r => r.inAllowlistPair).map(r => r.fnName);
  const allowEntry = paired.length === 2 ? [`${paired[0]}|${paired[1]}`] : [];
  const diags = tsTargetPlugin.analyzeHygiene!({
    program: PLAIN_PROG,
    config: { ...DEFAULT_CANON_CONFIG, hygiene: { ...DEFAULT_CANON_CONFIG.hygiene, min_clone_nodes: 15, clone_allowlist: allowEntry } },
    workspaceRoot: '/virtual',
    files,
  });
  const w515Count = diags.filter(d => d.code === 'W515').length;
  if (allowEntry.length === 0 && w515Count > 1) {
    throw new Error(`Expected <= 1 grouped W515 warning when unfiltered, got ${w515Count}`);
  }
  return w515Count > 0;
}

async function withMutex<T>(drv: TargetDriver, fn: () => Promise<T>): Promise<T> {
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

export const targetAnalyzerAdapter = createCanonTypescriptSpecAdapter<TargetDriver>({
  name: 'target_analyzer',
  init(): TargetDriver {
    return { files: new Map(), nextSeq: 1, lock: Promise.resolve() };
  },
  hydrate(drv, state, handles): void {
    drv.files.clear();
    let seq = 1;
    for (const [h, row] of state.entities.CloneFile.entries()) {
      const idNum = seq++;
      const rid = `file-${idNum}`;
      handles.bind(h, rid);
      drv.files.set(rid, {
        fnName: `cloneFn${idNum}`,
        path: `src/f_${idNum}.ts`,
        identical: row.identical,
        inAllowlistPair: row.in_allowlist_pair,
      });
    }
    drv.nextSeq = seq + 5;
  },
  actions: {
    add_clone_file: (drv, _args, handles) =>
      withMutex(drv, async () => {
        const idNum = drv.nextSeq++;
        const rid = `file-${idNum}`;
        drv.files.set(rid, { fnName: `cloneFn${idNum}`, path: `src/f_${idNum}.ts`, identical: true, inAllowlistPair: false });
        return handles.created('CloneFile', rid);
      }),
    add_unique_file: (drv, _args, handles) =>
      withMutex(drv, async () => {
        const idNum = drv.nextSeq++;
        const rid = `file-${idNum}`;
        drv.files.set(rid, { fnName: `cloneFn${idNum}`, path: `src/f_${idNum}.ts`, identical: false, inAllowlistPair: false });
        return handles.created('CloneFile', rid);
      }),
    set_pair_allowlist: (drv, args, handles) =>
      withMutex(drv, async () => {
        const rowA = drv.files.get(handles.toReal(args.a))!;
        const rowB = drv.files.get(handles.toReal(args.b))!;
        rowA.inAllowlistPair = true;
        rowB.inAllowlistPair = true;
        return undefined;
      }),
    clear_allowlist: drv =>
      withMutex(drv, async () => {
        for (const row of drv.files.values()) row.inAllowlistPair = false;
        return undefined;
      }),
  },
  queries: { has_clone_warning: drv => withMutex(drv, async () => hasW515(drv)) },
  project(drv, handles) {
    const CloneFile = new Map<CloneFileH, { readonly identical: boolean; readonly in_allowlist_pair: boolean }>();
    for (const [rid, row] of drv.files.entries()) {
      const h = handles.toSpec('CloneFile', rid);
      if (h !== undefined) CloneFile.set(h, { identical: row.identical, in_allowlist_pair: row.inAllowlistPair });
    }
    return { entities: { CloneFile }, state: {} };
  },
});
