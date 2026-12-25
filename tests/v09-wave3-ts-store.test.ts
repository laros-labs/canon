import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkProgram } from '../src/core/checker.ts';
import type { EmittedFile } from '../src/core/emitter.ts';
import { parse } from '../src/core/parser.ts';
import type { AreaEnv, CallableEntry } from '../src/core/env.ts';
import { createRuntimeInitialState } from '../src/core/runtime/state.ts';
import { runRuntimeAction } from '../src/core/runtime/step.ts';
import { tsStoreEmitter, writeAndLoadAreaOracle } from '../src/targets/ts/index.ts';

function getAction(area: AreaEnv, name: string): Extract<CallableEntry, { kind: 'action' }> {
  const found = area.callables.get(name);
  if (!found || found.kind !== 'action') throw new Error(`Missing action ${name}`);
  return found;
}

function compileSpec(files: readonly { file: string; source: string }[]) {
  const inputs = files.map(f => ({ file: f.file, parsed: parse(f.source, f.file, { checkFileName: false }) }));
  const parseDiags = inputs.flatMap(i => i.parsed.diagnostics);
  const valid = inputs.filter(i => i.parsed.ast !== null).map(i => ({ file: i.file, ast: i.parsed.ast! }));
  const checked = checkProgram(valid, { skipRuntimeChecks: true });
  const diags = [...parseDiags, ...checked.diagnostics];
  const errs = diags.filter(d => d.severity === 'error');
  expect(errs, errs.map(e => `${e.code}: ${e.message}`).join('\n')).toHaveLength(0);
  return checked.program;
}

function writeEmitted(dir: string, files: readonly EmittedFile[]): void {
  for (const f of files) {
    const abs = join(dir, f.path);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, f.content, 'utf8');
  }
}

function runStrictTsc(dir: string, fileNames: readonly string[]): void {
  writeFileSync(
    join(dir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        strict: true,
        declaration: true,
        noEmit: true,
        allowImportingTsExtensions: true,
        skipLibCheck: true,
      },
      include: [...fileNames],
    }),
    'utf8',
  );
  execFileSync('bunx', ['tsc', '-p', join(dir, 'tsconfig.json')], { stdio: 'pipe' });
}

describe('v0.9 Wave 3: TS StorePort & Oracle fixes', () => {
  test('S-P0-1: grid helpers compile skips, pattern branches, and let bindings matching Core', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-w3-grid-'));
    try {
      const prog = compileSpec([
        {
          file: 'pricing.canon',
          source: `
canon 0.9
area pricing
enum Tier = free | pro
type Promo = none_promo | flat(Int) | pct { rate: Int }
entity Cart bound 4 {
  key id: String
  var total: Int = 0
}
grid tier_bonus(tier: Tier, vip: Bool) -> Int because "Computes tier bonus." {
  | tier | vip   | => bonus |
  | free | false | => 0     |
  | free | true  | => 10    |
  | pro  | false | => 25    |
  | pro  | true  | => 50    |
}
rule discount(tier: Tier, promo: Promo, base: Int) -> Int by priority because "Applies priority rule with skip and pattern bindings." {
  skip when base < 0 because "negative base is out of domain"
  when tier == free and promo == none_promo => 0
  when tier == pro => match promo {
    | flat(let amt) => if amt <= base then amt else 5
    | pct { rate: let r } => (base * r) div 100
    | none_promo => tier_bonus(tier, true)
  }
  otherwise => tier_bonus(tier, false)
}
pub action apply_discount(c: Cart, tier: Tier, promo: Promo, base: Int) -> Int because "Applies grid + rule discount." {
  let d = discount(tier, promo, base)
  c.total := base - d
  return d
}
`,
        },
      ]);
      const emitted = tsStoreEmitter.emitProgram!(prog, {});
      writeEmitted(dir, emitted);
      runStrictTsc(
        dir,
        emitted.map(f => f.path),
      );

      const inmemMod = await import(pathToFileURL(join(dir, 'pricing.inmemory.canon.ts')).href);
      const cmdsMod = await import(pathToFileURL(join(dir, 'pricing.commands.canon.ts')).href);
      const store = new inmemMod.InMemoryPricingStorePort();
      store.restore({ Cart: [{ id: 'c1', total: 0n }] });

      // Differential check against Core
      const area = prog.areas.get('pricing')!;
      const initRes = createRuntimeInitialState(area, prog);
      expect('state' in initRes).toBe(true);
      const coreState =
        'state' in initRes
          ? initRes.state
          : (() => {
              throw new Error('init failed');
            })();
      coreState.entities.get('Cart')!.live.set(
        1,
        new Map([
          ['id', { kind: 'string', value: 'c1' }],
          ['total', { kind: 'int', value: 0n }],
        ]),
      );
      coreState.entities.get('Cart')!.nextId = 2;
      const act = getAction(area, 'apply_discount');

      const cases: Array<{
        tier: 'free' | 'pro';
        tierOrd: number;
        promoTs: unknown;
        promoCore: { kind: 'union'; typeName: string; variant: string; ordinal: number; args: readonly { kind: 'int'; value: bigint }[] };
        base: bigint;
        want: bigint;
      }> = [
        {
          tier: 'free',
          tierOrd: 0,
          promoTs: { kind: 'none_promo' },
          promoCore: { kind: 'union', typeName: 'Promo', variant: 'none_promo', ordinal: 0, args: [] },
          base: 100n,
          want: 0n,
        },
        {
          tier: 'pro',
          tierOrd: 1,
          promoTs: { kind: 'flat', args: [25n] },
          promoCore: { kind: 'union', typeName: 'Promo', variant: 'flat', ordinal: 1, args: [{ kind: 'int', value: 25n }] },
          base: 100n,
          want: 25n,
        },
        {
          tier: 'pro',
          tierOrd: 1,
          promoTs: { kind: 'pct', rate: 20n },
          promoCore: { kind: 'union', typeName: 'Promo', variant: 'pct', ordinal: 2, args: [{ kind: 'int', value: 20n }] },
          base: 100n,
          want: 20n,
        },
        {
          tier: 'pro',
          tierOrd: 1,
          promoTs: { kind: 'none_promo' },
          promoCore: { kind: 'union', typeName: 'Promo', variant: 'none_promo', ordinal: 0, args: [] },
          base: 100n,
          want: 50n,
        },
        {
          tier: 'pro',
          tierOrd: 1,
          promoTs: { kind: 'flat', args: [200n] },
          promoCore: { kind: 'union', typeName: 'Promo', variant: 'flat', ordinal: 1, args: [{ kind: 'int', value: 200n }] },
          base: 100n,
          want: 5n,
        },
      ];

      for (const tc of cases) {
        const tsOut = await cmdsMod.applyDiscount(store, 'c1', tc.tier, tc.promoTs, tc.base);
        const coreOut = runRuntimeAction(
          act,
          [
            { kind: 'handle', entityKind: 'Cart', id: 1 },
            { kind: 'enum', area: 'pricing', name: 'Tier', member: tc.tier, ordinal: tc.tierOrd },
            tc.promoCore,
            { kind: 'int', value: tc.base },
          ],
          coreState,
          area,
          prog,
        );
        expect(coreOut.status).toBe('ok');
        expect(tsOut).toBe(tc.want);
        if (coreOut.status === 'ok' && coreOut.value.kind === 'int') {
          expect(tsOut).toBe(coreOut.value.value);
        }
      }

      // Skip branch must throw
      await expect(cmdsMod.applyDiscount(store, 'c1', 'free', { kind: 'none_promo' }, -1n)).rejects.toThrow(/Skipped in discount/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('S-P0-2 & S-P0-7: InMemoryStore & TS Oracle reject acyclic cycles, max_hops overflow, and dangling FKs before committing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-w3-constraints-'));
    try {
      const prog = compileSpec([
        {
          file: 'graph.canon',
          source: `
canon 0.9
area graph
type RefUnion = empty | direct { target: Node }
entity Node bound 8 {
  key id: String
  var parent: Node? = none
  var refs: List<Node> = []
  var ref_u: RefUnion = empty
  acyclic parent (max_hops: 2)
}
state {
  var root: Node? = none
}
pub action link(a: Node, b: Node) -> Unit because "Links parent." {
  a.parent := some(b)
}
pub action drop_node(n: Node) -> Unit because "Destroys node." {
  destroy n
}
`,
        },
      ]);

      // 1. StorePort InMemoryStore
      const storeFiles = tsStoreEmitter.emitProgram!(prog, {});
      writeEmitted(dir, storeFiles);
      runStrictTsc(
        dir,
        storeFiles.map(f => f.path),
      );
      const inmemMod = await import(pathToFileURL(join(dir, 'graph.inmemory.canon.ts')).href);
      const cmdsMod = await import(pathToFileURL(join(dir, 'graph.commands.canon.ts')).href);

      const store = new inmemMod.InMemoryGraphStorePort({ root: null });
      store.restore({
        Node: [
          { id: 'n1', parent: 'n2', refs: [], ref_u: { kind: 'empty' } },
          { id: 'n2', parent: 'n3', refs: [], ref_u: { kind: 'empty' } },
          { id: 'n3', parent: null, refs: [], ref_u: { kind: 'empty' } },
          { id: 'n4', parent: null, refs: [], ref_u: { kind: 'empty' } },
        ],
        state: { root: 'n4' },
      });

      // Cycle: n3 -> n1 creates n1 -> n2 -> n3 -> n1
      await expect(cmdsMod.link(store, 'n3', 'n1')).rejects.toThrow(/Cycle detected/);
      // Store must remain uncommitted!
      expect(store.snapshot().Node.find((r: { id: string }) => r.id === 'n3')?.parent).toBeNull();

      // Max hops: n3 -> n4 creates n1 -> n2 -> n3 -> n4 (3 hops > max_hops 2)
      await expect(cmdsMod.link(store, 'n3', 'n4')).rejects.toThrow(/exceeds max_hops \(2\)/);
      expect(store.snapshot().Node.find((r: { id: string }) => r.id === 'n3')?.parent).toBeNull();

      // Dangling FK in state.root: destroying n4 must fail and leave n4 live
      await expect(cmdsMod.dropNode(store, 'n4')).rejects.toThrow(/Dangling foreign key/);
      expect(store.snapshot().Node.some((r: { id: string }) => r.id === 'n4')).toBe(true);

      // Dangling FK in surviving entity's RefUnion named variant
      store.restore({
        Node: [
          { id: 'n1', parent: null, refs: [], ref_u: { kind: 'direct', target: 'n2' } },
          { id: 'n2', parent: null, refs: [], ref_u: { kind: 'empty' } },
        ],
        state: { root: null },
      });
      await expect(cmdsMod.dropNode(store, 'n2')).rejects.toThrow(/Dangling foreign key/);
      expect(store.snapshot().Node.some((r: { id: string }) => r.id === 'n2')).toBe(true);

      // 2. TS Oracle (`writeAndLoadAreaOracle`, refinements.ts `emitPostStateChecks`) matches Core
      const loadedOracle = await writeAndLoadAreaOracle(prog.areas.get('graph')!, prog, join(dir, 'oracle'));
      const oracleMod = loadedOracle.oracle as unknown as {
        createInitialState: () => { entities: { Node: Map<string, Record<string, unknown>> }; nextEntityIds: { Node: number } };
        stepAction: (s: unknown, call: Record<string, unknown>) => unknown;
      };
      const s0 = oracleMod.createInitialState();
      s0.entities.Node.set('Node#1', { id: 'n1', parent: 'Node#2', refs: [], ref_u: { kind: 'empty' } });
      s0.entities.Node.set('Node#2', { id: 'n2', parent: 'Node#3', refs: [], ref_u: { kind: 'empty' } });
      s0.entities.Node.set('Node#3', { id: 'n3', parent: null, refs: [], ref_u: { kind: 'empty' } });
      s0.entities.Node.set('Node#4', { id: 'n4', parent: null, refs: [], ref_u: { kind: 'direct', args: ['Node#3'] } });
      s0.nextEntityIds.Node = 5;

      expect(() => oracleMod.stepAction(s0, { action: 'link', args: { a: 'Node#3', b: 'Node#1' } })).toThrow(/Cycle detected/);
      expect(() => oracleMod.stepAction(s0, { action: 'link', args: { a: 'Node#3', b: 'Node#4' } })).toThrow(/exceeds max_hops \(2\)/);
      expect(() => oracleMod.stepAction(s0, { action: 'drop_node', args: { n: 'Node#3' } })).toThrow(/Dangling entity reference/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('S-P0-3: next(...) routes live, scan_all, by_index, terminal, and helper queries through post-state overlay (InMemory + custom StorePort)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-w3-next-'));
    try {
      const prog = compileSpec([
        {
          file: 'items.canon',
          source: `
canon 0.9
area items
entity Item bound 8 {
  key id: String
  var active: Bool = false
  var parent: Item? = none
  index by_active(active)
  acyclic parent (max_hops: 8)
}
pub query active_count() -> Int because "Counts active items." {
  return size({ x for x in instances(Item) where x.active == true })
}
pub action promote_and_check_next(victim: Item, target: Item, new_id: String) -> (Int, Bool, Int) because "Tests next() routing." {
  let created = create Item { id: new_id, active: true, parent: none }
  destroy victim
  target.active := true
  return (active_count(), next(live(victim)), next(active_count()))
}
pub action link_and_next_terminal(a: Item, b: Item) -> Item? because "Tests next(terminal(...))." {
  a.parent := some(b)
  return next(terminal(x in a: x.parent))
}
`,
        },
      ]);
      const emitted = tsStoreEmitter.emitProgram!(prog, {});
      writeEmitted(dir, emitted);
      runStrictTsc(
        dir,
        emitted.map(f => f.path),
      );
      const inmemMod = await import(pathToFileURL(join(dir, 'items.inmemory.canon.ts')).href);
      const cmdsMod = await import(pathToFileURL(join(dir, 'items.commands.canon.ts')).href);

      // Wrap InMemoryStore as a custom StorePort to verify overlay works on ANY StorePort
      const rawStore = new inmemMod.InMemoryItemsStorePort();
      const customPort = { transact: <R>(fn: (tx: unknown) => Promise<R>) => rawStore.transact(fn) };

      rawStore.restore({
        Item: [
          { id: 'v', active: true, parent: null },
          { id: 't', active: false, parent: null },
        ],
      });

      const tsTuple = await cmdsMod.promoteAndCheckNext(customPort, 'v', 't', 'c');
      expect(tsTuple).toEqual([1n, false, 2n]);

      // Differential check against Core
      const area = prog.areas.get('items')!;
      const initRes = createRuntimeInitialState(area, prog);
      expect('state' in initRes).toBe(true);
      const coreState =
        'state' in initRes
          ? initRes.state
          : (() => {
              throw new Error('init failed');
            })();
      coreState.entities.get('Item')!.live.set(
        1,
        new Map([
          ['id', { kind: 'string', value: 'v' }],
          ['active', { kind: 'bool', value: true }],
          ['parent', { kind: 'option', value: null }],
        ]),
      );
      coreState.entities.get('Item')!.live.set(
        2,
        new Map([
          ['id', { kind: 'string', value: 't' }],
          ['active', { kind: 'bool', value: false }],
          ['parent', { kind: 'option', value: null }],
        ]),
      );
      coreState.entities.get('Item')!.nextId = 3;
      const corePromo = runRuntimeAction(
        getAction(area, 'promote_and_check_next'),
        [
          { kind: 'handle', entityKind: 'Item', id: 1 },
          { kind: 'handle', entityKind: 'Item', id: 2 },
          { kind: 'string', value: 'c' },
        ],
        coreState,
        area,
        prog,
      );
      expect(corePromo.status).toBe('ok');
      if (corePromo.status === 'ok' && corePromo.value.kind === 'tuple') {
        expect(corePromo.value.elements).toEqual([
          { kind: 'int', value: 1n },
          { kind: 'bool', value: false },
          { kind: 'int', value: 2n },
        ]);
      }

      // link_and_next_terminal
      rawStore.restore({
        Item: [
          { id: 'a', active: false, parent: null },
          { id: 'b', active: false, parent: null },
        ],
      });
      const tsTerm = await cmdsMod.linkAndNextTerminal(customPort, 'a', 'b');
      expect(tsTerm).toBe('b');

      const coreState2 = createRuntimeInitialState(area, prog);
      expect('state' in coreState2).toBe(true);
      const cs2 =
        'state' in coreState2
          ? coreState2.state
          : (() => {
              throw new Error('init failed');
            })();
      cs2.entities.get('Item')!.live.set(
        1,
        new Map([
          ['id', { kind: 'string', value: 'a' }],
          ['active', { kind: 'bool', value: false }],
          ['parent', { kind: 'option', value: null }],
        ]),
      );
      cs2.entities.get('Item')!.live.set(
        2,
        new Map([
          ['id', { kind: 'string', value: 'b' }],
          ['active', { kind: 'bool', value: false }],
          ['parent', { kind: 'option', value: null }],
        ]),
      );
      cs2.entities.get('Item')!.nextId = 3;
      const coreTerm = runRuntimeAction(
        getAction(area, 'link_and_next_terminal'),
        [
          { kind: 'handle', entityKind: 'Item', id: 1 },
          { kind: 'handle', entityKind: 'Item', id: 2 },
        ],
        cs2,
        area,
        prog,
      );
      expect(coreTerm.status).toBe('ok');
      if (coreTerm.status === 'ok' && coreTerm.value.kind === 'option' && coreTerm.value.value?.kind === 'handle') {
        expect(coreTerm.value.value.id).toBe(2);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('S-P0-4: same-key create never poisons pre-state cache or bypasses refuse, and delete-then-recreate succeeds', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-w3-samekey-'));
    try {
      const prog = compileSpec([
        {
          file: 'vault.canon',
          source: `
canon 0.9
area vault
enum Err = locked
entity Item bound 4 {
  key id: String
  var locked: Bool = false
  var val: Int = 0
}
pub action replace_item(existing: Item, new_val: Int) -> Int ! Err because "Replaces unlocked item with same key." {
  let replacement = create Item { id: existing.id, locked: false, val: new_val }
  refuse when existing.locked => locked
  destroy existing
  return next(replacement.val)
}
`,
        },
      ]);
      const emitted = tsStoreEmitter.emitProgram!(prog, {});
      writeEmitted(dir, emitted);
      runStrictTsc(
        dir,
        emitted.map(f => f.path),
      );
      const inmemMod = await import(pathToFileURL(join(dir, 'vault.inmemory.canon.ts')).href);
      const cmdsMod = await import(pathToFileURL(join(dir, 'vault.commands.canon.ts')).href);
      const store = new inmemMod.InMemoryVaultStorePort();

      // Case 1: existing.locked == true -> MUST refuse despite same-key create with locked: false!
      store.restore({ Item: [{ id: 'k1', locked: true, val: 10n }] });
      const refused = await cmdsMod.replaceItem(store, 'k1', 99n);
      expect(refused).toEqual({ ok: false, value: 'locked' });
      expect(store.snapshot().Item).toEqual([{ id: 'k1', locked: true, val: 10n }]);

      // Case 2: existing.locked == false -> delete-then-recreate replaces row cleanly!
      store.restore({ Item: [{ id: 'k1', locked: false, val: 10n }] });
      const replaced = await cmdsMod.replaceItem(store, 'k1', 99n);
      expect(replaced).toEqual({ ok: true, value: 99n });
      expect(store.snapshot().Item).toEqual([{ id: 'k1', locked: false, val: 99n }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('S-P0-5: AdapterHooks preserves EntityHandle <-> EntityKey bijection and translates FKs recursively + pre-effects namedVariants', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-w3-hooks-'));
    try {
      const prog = compileSpec([
        {
          file: 'mesh.canon',
          source: `
canon 0.9
area mesh
record LinkRec { primary: Node, label: String }
type LinkUnion = empty | pos(Node) | named { target: Node, weight: Int }
entity Node bound 8 {
  key id: String
  var parent: Node? = none
  var peer_list: List<Node> = []
  var peer_set: Set<Node> = {}
  var pair_ref: (Node, Int)
  var rec_ref: LinkRec
  var map_ref: Map<Node, Node> = map_empty()
  var union_ref: LinkUnion = empty
  var res_ref: Result<Node, Node>
  acyclic parent (max_hops: 8)
}
state {
  var focus: Node? = none
}
pub action noop() -> Unit because "No-op action." { }
`,
        },
      ]);
      const emitted = tsStoreEmitter.emitProgram!(prog, {});
      writeEmitted(dir, emitted);
      // Verify strict tsc with typed consumer asserting NodeOracleRow uses EntityHandle<"Node">
      writeFileSync(
        join(dir, 'check_types.ts'),
        `import type { EntityHandle, NodeOracleRow, MeshOracleStateRow } from './mesh.adapter-hooks.canon.ts';
type AssertEq<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
export const _p: AssertEq<NodeOracleRow['parent'], EntityHandle<'Node'> | null> = true;
export const _l: AssertEq<NodeOracleRow['peer_list'], readonly EntityHandle<'Node'>[]> = true;
export const _s: AssertEq<MeshOracleStateRow['focus'], EntityHandle<'Node'> | null> = true;
`,
        'utf8',
      );
      runStrictTsc(dir, [...emitted.map(f => f.path), 'check_types.ts']);

      const inmemMod = await import(pathToFileURL(join(dir, 'mesh.inmemory.canon.ts')).href);
      const hooksMod = await import(pathToFileURL(join(dir, 'mesh.adapter-hooks.canon.ts')).href);
      const store = new inmemMod.InMemoryMeshStorePort({ focus: null });
      const rawTable = new Map<string, Record<string, unknown>>();
      const rawState: { focus: string | null } = { focus: null };

      const adapter = hooksMod.createMeshSpecAdapter({
        store,
        async inspectPhysicalRows() {
          return { entities: { Node: [...rawTable.values()] }, state: { ...rawState } };
        },
        async hydrateRows(rows: { entities: { Node: Array<Record<string, unknown>> }; state: { focus: string | null } }) {
          rawTable.clear();
          for (const r of rows.entities.Node) rawTable.set(String(r.id), { ...r });
          rawState.focus = rows.state.focus;
        },
      });

      const oracleInit = {
        entities: {
          Node: new Map([
            [
              'Node#7',
              {
                id: 'z',
                parent: 'Node#3',
                peer_list: ['Node#3'],
                peer_set: ['Node#3'],
                pair_ref: ['Node#3', 1n] as const,
                rec_ref: { primary: 'Node#3', label: 'p' },
                map_ref: [['Node#7', 'Node#3']] as const,
                union_ref: { kind: 'named' as const, target: 'Node#3', weight: 5n },
                res_ref: { ok: true as const, value: 'Node#3' },
              },
            ],
            [
              'Node#3',
              {
                id: 'a',
                parent: null,
                peer_list: [],
                peer_set: [],
                pair_ref: ['Node#7', 2n] as const,
                rec_ref: { primary: 'Node#7', label: 'r' },
                map_ref: [] as const,
                union_ref: { kind: 'pos' as const, args: ['Node#7'] as const },
                res_ref: { ok: false as const, value: 'Node#7' },
              },
            ],
          ]),
        },
        state: { focus: 'Node#7' },
      };

      const bij = await adapter.hydrate(oracleInit);
      // Preserves exact incoming handles!
      expect(bij.keyToHandle.Node.get('s:"z"')).toBe('Node#7');
      expect(bij.keyToHandle.Node.get('s:"a"')).toBe('Node#3');
      // Physical rows received translated physical keys!
      expect(rawTable.get('z')?.parent).toBe('a');
      expect(rawTable.get('z')?.peer_list).toEqual(['a']);
      expect(rawTable.get('z')?.pair_ref).toEqual(['a', 1n]);
      expect(rawTable.get('z')?.rec_ref).toEqual({ primary: 'a', label: 'p' });
      expect(rawTable.get('z')?.map_ref).toEqual([['z', 'a']]);
      expect(rawTable.get('z')?.union_ref).toEqual({ kind: 'named', target: 'a', weight: 5n });
      expect(rawTable.get('z')?.res_ref).toEqual({ ok: true, value: 'a' });
      expect(rawTable.get('a')?.union_ref).toEqual({ kind: 'pos', args: ['z'] });
      expect(rawTable.get('a')?.res_ref).toEqual({ ok: false, value: 'z' });
      expect(rawState.focus).toBe('z');

      // Add a new physical row after hydrate() and project()
      rawTable.set('m', {
        id: 'm',
        parent: 'a',
        peer_list: ['z'],
        peer_set: ['a'],
        pair_ref: ['z', 3n],
        rec_ref: { primary: 'a', label: 'mid' },
        map_ref: [['m', 'a']],
        union_ref: { kind: 'empty' },
        res_ref: { ok: true, value: 'z' },
      });
      const projected = await adapter.project();
      // Existing handles preserved!
      expect(projected.bijection.keyToHandle.Node.get('s:"z"')).toBe('Node#7');
      expect(projected.bijection.keyToHandle.Node.get('s:"a"')).toBe('Node#3');
      const mHandle = projected.bijection.keyToHandle.Node.get('s:"m"');
      expect(mHandle).toBeDefined();
      expect(mHandle).not.toBe('Node#7');
      expect(mHandle).not.toBe('Node#3');
      // Projected oracle rows have EntityHandles everywhere!
      expect(projected.state.state.focus).toBe('Node#7');
      const projZ = projected.state.entities.Node.get('Node#7')!;
      expect(projZ.parent).toBe('Node#3');
      expect(projZ.peer_list).toEqual(['Node#3']);
      expect(projZ.rec_ref).toEqual({ primary: 'Node#3', label: 'p' });
      expect(projZ.map_ref).toEqual([['Node#7', 'Node#3']]);
      expect(projZ.union_ref).toEqual({ kind: 'named', target: 'Node#3', weight: 5n });
      expect(projZ.res_ref).toEqual({ ok: true, value: 'Node#3' });

      // Also verify pre-effects.ts namedVariants in finite choose domain (TS Oracle)
      const namedChooseProg = compileSpec([
        {
          file: 'choose_named.canon',
          source: `
canon 0.9
area choose_named
type Cmd = stop | set_flag { flag: Bool }
state { var last: Bool = false }
pub action pick() -> Cmd because "Chooses named union variant." {
  let c = choose x: Cmd where match x { | set_flag { flag: let f } => f | stop => false }
  state.last := true
  return c
}
`,
        },
      ]);
      const loadedNamed = await writeAndLoadAreaOracle(
        namedChooseProg.areas.get('choose_named')!,
        namedChooseProg,
        join(dir, 'oracle-named'),
      );
      const oracleMod = loadedNamed.oracle as unknown as {
        createInitialState: () => unknown;
        stepAction: (s: unknown, call: { action: string; args: unknown[] }) => { outcome: { result: unknown } };
      };
      const st = oracleMod.createInitialState();
      const step = oracleMod.stepAction(st, { action: 'pick', args: [] });
      expect(step.outcome.result).toEqual({ kind: 'set_flag', args: [true] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
