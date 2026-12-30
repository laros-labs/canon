import {
  createRuntimeInitialState,
  EmitterRegistry,
  emitProgram,
  runRuntimeAction,
  stepRuntimeQuery,
  type CanonValue,
} from '../../src/core/index.ts';
import { pythonFamilyEmitter } from '../../src/targets/python/family.ts';
import { tsFamilyEmitter } from '../../src/targets/ts/family.ts';
import type { CanonEmitter } from '../../src/core/index.ts';
import { checkInline, execPyDriver, execTsDriver, runInTempDir } from './v09-track2-binds.ts';

function emitStoreTargets(src: string, areaName: string) {
  const res = checkInline(src, `${areaName}.canon`);
  if (!res.program) return null;
  const area = res.program.areas.get(areaName);
  if (!area) return null;
  const tsFiles =
    emitProgram(res.program, {
      registry: new EmitterRegistry().register(tsFamilyEmitter as unknown as CanonEmitter), targets: ['ts'], targetOptions: { ts: { features: ['store'], codegen: { exports: 'pub_only' } } },
    })[0]?.files ?? [];
  const pyFiles =
    emitProgram(res.program, {
      registry: new EmitterRegistry().register(pythonFamilyEmitter as unknown as CanonEmitter),
      targets: ['python'],
      targetOptions: { python: { features: ['store'], codegen: { exports: 'pub_only' } } },
    })[0]?.files ?? [];
  return { program: res.program, area, tsFiles, pyFiles };
}

type StoreBundle = NonNullable<ReturnType<typeof emitStoreTargets>>;
type CoreRuntimeState = Extract<ReturnType<typeof createRuntimeInitialState>, { state: unknown }>['state'];

function runCoreAction(
  program: StoreBundle['program'],
  area: StoreBundle['area'],
  actionName: string,
  args: readonly CanonValue[],
  state: CoreRuntimeState,
) {
  const act = area.callables.get(actionName);
  if (!act || act.kind !== 'action') return { kind: 'missing' as const };
  try {
    return runRuntimeAction(act, args, state, area, program);
  } catch (err) {
    return { kind: 'throw' as const, message: String(err) };
  }
}

const TX_SPEC = `canon 1.0
area tx
state {
  var c: Int = 1 + 2
}
entity It {
  key id: String
  var tag_code: String
  var count_x: Int = 0
  unique by_tag_code(tag_code)
}
pub action seed(id: String, tag_code: String) -> Unit because "seed row" {
  let o = create It { id: id, tag_code: tag_code, count_x: 0 }
}
pub action create_and_destroy(id: String, tag_code: String, read_first: Bool) -> Unit because "create + destroy same key in one action" {
  let pre = if read_first then [x for x in instances(It) where x.id == id] else []
  let o = create It { id: id, tag_code: tag_code, count_x: 0 }
  destroy o
}
pub action unique_transfer_del(old_id: String, new_id: String, tag_code: String) -> Unit because "delete old holder and create new with same unique code" {
  let old = [x for x in instances(It) where x.tag_code == tag_code]
  let o = create It { id: new_id, tag_code: tag_code, count_x: 0 }
  for each x in old { destroy x }
}
pub action unique_transfer_upd(old_id: String, new_id: String, tag_code: String, moved_code: String) -> Unit because "re-code old holder and create new with same unique code" {
  let old = [x for x in instances(It) where x.tag_code == tag_code]
  let o = create It { id: new_id, tag_code: tag_code, count_x: 0 }
  for each x in old { x.tag_code := moved_code }
}
pub action dup_create(id: String, c1: String, c2: String) -> Unit because "duplicate staged key create must reject" {
  let a = create It { id: id, tag_code: c1, count_x: 0 }
  let b = create It { id: id, tag_code: c2, count_x: 0 }
}
pub action create_and_inc(id: String, tag_code: String) -> Unit because "same-action update of newly created entity (#6)" {
  let o = create It { id: id, tag_code: tag_code, count_x: 0 }
  o.count_x := o.count_x + 1
}
pub action snapshot_and_seq() -> (Int, Int, Int, Int) because "pre-state snapshot read and monotonic next_seq" {
  let a = state.c
  let s1 = next_seq(state.c)
  let b = state.c
  let s2 = next_seq(state.c)
  return (a, b, s1, s2)
}
pub action dup_field_write(id: String) -> Unit because "duplicate field write throws DuplicateEffectWriteError" {
  let targets = [x for x in instances(It) where x.id == id]
  let dup = concat(targets, targets)
  for each x in dup { x.count_x := 7 }
}
pub query get_c() -> Int because "read state counter" { return state.c }
pub query get_it(id: String) -> Option<It> because "lookup item by key" { return [x for x in instances(It) where x.id == id] |> list_find(fn(x) => true) }
pub query get_it_count(id: String) -> Int because "lookup item count_x by key" { return match ([x for x in instances(It) where x.id == id] |> list_find(fn(x) => true)) { | some(let x) => x.count_x | none => -1 } }`;

const CREATE_EACH_SPEC = `canon 1.0
area ce
entity Item {
  key id: String
  var tag_code: String
}
pub action spawn_set(ids: Set<String>) -> Int because "create_each over set returns map (#8)" {
  let created = create_each i in ids => Item { id: i, tag_code: concat_str("u_", i) }
  return match get(created, "a") { | some(_) => 1 | none => 0 }
}`;

function runCreateEachScenario(): boolean {
  const b = emitStoreTargets(CREATE_EACH_SPEC, 'ce');
  if (!b) return false;
  const s0 = createRuntimeInitialState(b.area, b.program);
  if (!('state' in s0)) return false;
  const core = runCoreAction(
    b.program,
    b.area,
    'spawn_set',
    [
      {
        kind: 'set',
        elements: [
          { kind: 'string', value: 'a' },
          { kind: 'string', value: 'b' },
        ],
      },
    ],
    s0.state,
  );
  const coreOk = 'status' in core && core.status === 'ok' && core.value.kind === 'int' && core.value.value === 1n;
  const tsCmd = b.tsFiles.find(f => f.path.includes('ce.commands.canon.ts'))?.path;
  const tsMem = b.tsFiles.find(f => f.path.includes('ce.inmemory.canon.ts'))?.path;
  const tsOk =
    tsCmd && tsMem
      ? runInTempDir(
          'canon-g3-ce-ts-',
          b.tsFiles,
          dir =>
            execTsDriver(
              dir,
              `import { InMemoryCeStorePort } from './${tsMem}';\nimport { spawnSet } from './${tsCmd}';\nif (Number(await spawnSet(new InMemoryCeStorePort(), ['a', 'b'])) !== 1) process.exit(1);\n`,
              b.tsFiles.map(f => f.path),
            ).status === 0,
        )
      : false;
  const pyOk =
    b.pyFiles.length > 0
      ? runInTempDir(
          'canon-g3-ce-py-',
          b.pyFiles,
          dir =>
            execPyDriver(
              dir,
              b.pyFiles.map(f => f.path),
              `import asyncio\nfrom ce_inmemory_canon import InMemoryCeStorePort\nfrom ce_commands_canon import spawn_set\nasync def main(): assert await spawn_set(InMemoryCeStorePort(), frozenset(["a", "b"])) == 1\nasyncio.run(main())\n`,
            ).status === 0,
        )
      : false;
  return coreOk && tsOk && pyOk;
}

let txCache: Record<string, boolean> | null = null;
function runTxMatrix(): Record<string, boolean> {
  if (txCache !== null) return txCache;
  const out: Record<string, boolean> = {};
  const bundle = emitStoreTargets(TX_SPEC, 'tx');
  if (!bundle) return (txCache = out);
  const { program, area, tsFiles, pyFiles } = bundle;
  const initRes = createRuntimeInitialState(area, program);
  const coreInitOk = 'state' in initRes;
  const coreStateInit = coreInitOk ? initRes.state.state.get('c') : undefined;
  const coreC = coreStateInit?.kind === 'int' ? Number(coreStateInit.value) : -1;

  const tsCmd = tsFiles.find(f => f.path.includes('tx.commands.canon.ts'))?.path;
  const tsMem = tsFiles.find(f => f.path.includes('tx.inmemory.canon.ts'))?.path;
  const tsStore = tsFiles.find(f => f.path.includes('tx.store.canon.ts'))?.path;
  const pyPaths = pyFiles.map(f => f.path);

  // Core checks helper
  const coreRun = (scenario: 'empty' | 'unread' | 'read' | 'ut_del' | 'ut_upd' | 'dup_create' | 'self_upd' | 'snap' | 'dup_write') => {
    const s0 = createRuntimeInitialState(area, program);
    if (!('state' in s0)) return { ok: false, count: -1, detail: 'init_err' };
    let st = s0.state;
    if (scenario === 'unread' || scenario === 'read' || scenario === 'ut_del' || scenario === 'ut_upd' || scenario === 'dup_write') {
      const seeded = runCoreAction(
        program,
        area,
        'seed',
        [
          { kind: 'string', value: 'k1' },
          { kind: 'string', value: 'u1' },
        ],
        st,
      );
      if (!('status' in seeded) || seeded.status !== 'ok') return { ok: false, count: -1, detail: 'seed_err' };
      st = seeded.nextState;
    }
    const call = (name: string, args: readonly CanonValue[]) => runCoreAction(program, area, name, args, st);
    const res =
      scenario === 'empty'
        ? call('create_and_destroy', [
            { kind: 'string', value: 'k1' },
            { kind: 'string', value: 'u1' },
            { kind: 'bool', value: false },
          ])
        : scenario === 'unread'
          ? call('create_and_destroy', [
              { kind: 'string', value: 'k1' },
              { kind: 'string', value: 'u1' },
              { kind: 'bool', value: false },
            ])
          : scenario === 'read'
            ? call('create_and_destroy', [
                { kind: 'string', value: 'k1' },
                { kind: 'string', value: 'u1' },
                { kind: 'bool', value: true },
              ])
            : scenario === 'ut_del'
              ? call('unique_transfer_del', [
                  { kind: 'string', value: 'k1' },
                  { kind: 'string', value: 'k2' },
                  { kind: 'string', value: 'u1' },
                ])
              : scenario === 'ut_upd'
                ? call('unique_transfer_upd', [
                    { kind: 'string', value: 'k1' },
                    { kind: 'string', value: 'k2' },
                    { kind: 'string', value: 'u1' },
                    { kind: 'string', value: 'u2' },
                  ])
                : scenario === 'dup_create'
                  ? call('dup_create', [
                      { kind: 'string', value: 'k1' },
                      { kind: 'string', value: 'u1' },
                      { kind: 'string', value: 'u2' },
                    ])
                  : scenario === 'self_upd'
                    ? call('create_and_inc', [
                        { kind: 'string', value: 'k1' },
                        { kind: 'string', value: 'u1' },
                      ])
                    : scenario === 'snap'
                      ? call('snapshot_and_seq', [])
                      : call('dup_field_write', [{ kind: 'string', value: 'k1' }]);
    const ok = 'status' in res && res.status === 'ok';
    const nextSt = ok ? res.nextState : st;
    const count = nextSt.entities.get('It')?.live.size ?? 0;
    return {
      ok,
      count,
      detail: ok ? JSON.stringify(res.value, (_, v) => (typeof v === 'bigint' ? v.toString() : v)) : 'status' in res ? res.status : 'err',
    };
  };

  const tsDriver = `
import { InMemoryTxStorePort } from './${tsMem}';
import { createAndDestroy, createAndInc, dupCreate, dupFieldWrite, getC, getIt, getItCount, seed, snapshotAndSeq, uniqueTransferDel, uniqueTransferUpd } from './${tsCmd}';
import { DuplicateEffectWriteError, SpecUniqueConstraintError } from './${tsStore}';
const res: Record<string, any> = {};
async function run(name: string, fn: () => Promise<any>) {
  try { res[name] = { ok: true, val: await fn() }; }
  catch (e: any) { res[name] = { ok: false, err: e?.constructor?.name ?? String(e) }; }
}
const sInit = new InMemoryTxStorePort();
await run('init_c', async () => Number(await getC(sInit)));
for (const [k, doSeed, rf] of [['empty', false, false], ['unread', true, false], ['read', true, true]] as const) {
  await run(k, async () => {
    const s = new InMemoryTxStorePort();
    if (doSeed) await seed(s, 'k1', 'u1');
    await createAndDestroy(s, 'k1', 'u1', rf);
    return (await getIt(s, 'k1')) !== null ? 1 : 0;
  });
}
await run('ut_del', async () => { const s = new InMemoryTxStorePort(); await seed(s, 'k1', 'u1'); await uniqueTransferDel(s, 'k1', 'k2', 'u1'); return (await getIt(s, 'k2')) !== null; });
await run('ut_upd', async () => { const s = new InMemoryTxStorePort(); await seed(s, 'k1', 'u1'); await uniqueTransferUpd(s, 'k1', 'k2', 'u1', 'u2'); return (await getIt(s, 'k2')) !== null; });
await run('dup_create', async () => { const s = new InMemoryTxStorePort(); try { await dupCreate(s, 'k1', 'u1', 'u2'); return false; } catch (e) { return e instanceof SpecUniqueConstraintError; } });
await run('self_upd', async () => { const s = new InMemoryTxStorePort(); await createAndInc(s, 'k1', 'u1'); return Number(await getItCount(s, 'k1')); });
await run('snap', async () => { const s = new InMemoryTxStorePort(); const [a, b, s1, s2] = await snapshotAndSeq(s); return [Number(a), Number(b), Number(s1), Number(s2)]; });
await run('dup_write', async () => { const s = new InMemoryTxStorePort(); await seed(s, 'k1', 'u1'); try { await dupFieldWrite(s, 'k1'); return false; } catch (e) { return e instanceof DuplicateEffectWriteError; } });
console.log(JSON.stringify(res));`;

  const pyDriver = `
import asyncio, json
from tx_inmemory_canon import InMemoryTxStorePort
from tx_commands_canon import create_and_destroy, create_and_inc, dup_create, dup_field_write, get_c, get_it, get_it_count, seed, snapshot_and_seq, unique_transfer_del, unique_transfer_upd
from tx_store_canon import DuplicateEffectWriteError, SpecUniqueConstraintError
async def main():
    res = {}
    async def run(name, fn):
        try:
            res[name] = {"ok": True, "val": await fn()}
        except Exception as e:
            res[name] = {"ok": False, "err": type(e).__name__}
    await run("init_c", lambda: get_c(InMemoryTxStorePort()))
    for k, do_seed, rf in [("empty", False, False), ("unread", True, False), ("read", True, True)]:
        async def _cd(ds=do_seed, r=rf):
            s = InMemoryTxStorePort()
            if ds: await seed(s, "k1", "u1")
            await create_and_destroy(s, "k1", "u1", r)
            return 1 if (await get_it(s, "k1")) is not None else 0
        await run(k, _cd)
    async def _utd():
        s = InMemoryTxStorePort(); await seed(s, "k1", "u1"); await unique_transfer_del(s, "k1", "k2", "u1"); return (await get_it(s, "k2")) is not None
    async def _utu():
        s = InMemoryTxStorePort(); await seed(s, "k1", "u1"); await unique_transfer_upd(s, "k1", "k2", "u1", "u2"); return (await get_it(s, "k2")) is not None
    async def _dc():
        s = InMemoryTxStorePort()
        try: await dup_create(s, "k1", "u1", "u2"); return False
        except SpecUniqueConstraintError: return True
    async def _su():
        s = InMemoryTxStorePort(); await create_and_inc(s, "k1", "u1"); return await get_it_count(s, "k1")
    async def _sn():
        s = InMemoryTxStorePort(); return list(await snapshot_and_seq(s))
    async def _dw():
        s = InMemoryTxStorePort(); await seed(s, "k1", "u1")
        try: await dup_field_write(s, "k1"); return False
        except DuplicateEffectWriteError: return True
    for n, fn in [("ut_del", _utd), ("ut_upd", _utu), ("dup_create", _dc), ("self_upd", _su), ("snap", _sn), ("dup_write", _dw)]:
        await run(n, fn)
    print(json.dumps(res))
asyncio.run(main())`;

  const tsRun =
    tsCmd && tsMem && tsStore
      ? runInTempDir('canon-g3-ts-', tsFiles, dir =>
          execTsDriver(
            dir,
            tsDriver,
            tsFiles.map(f => f.path),
          ),
        )
      : { status: 1, stdout: '', stderr: 'no_ts' };
  const pyRun =
    pyPaths.length > 0
      ? runInTempDir('canon-g3-py-', pyFiles, dir => execPyDriver(dir, pyPaths, pyDriver))
      : { status: 1, stdout: '', stderr: 'no_py' };
  const tsMap = tsRun.status === 0 ? (JSON.parse(tsRun.stdout.trim()) as Record<string, { ok: boolean; val?: unknown; err?: string }>) : {};
  const pyMap = pyRun.status === 0 ? (JSON.parse(pyRun.stdout.trim()) as Record<string, { ok: boolean; val?: unknown; err?: string }>) : {};

  for (const pre of ['empty', 'unread', 'read'] as const) {
    const c = coreRun(pre);
    const t = tsMap[pre];
    const p = pyMap[pre];
    out[pre] = Boolean(t && p && c.ok === t.ok && c.ok === p.ok && (!c.ok || (c.count === t.val && c.count === p.val)));
  }
  out['unique_transfer_delete'] = Boolean(
    coreRun('ut_del').ok && tsMap.ut_del?.ok && tsMap.ut_del.val === true && pyMap.ut_del?.ok && pyMap.ut_del.val === true,
  );
  out['unique_transfer_update'] = Boolean(
    coreRun('ut_upd').ok && tsMap.ut_upd?.ok && tsMap.ut_upd.val === true && pyMap.ut_upd?.ok && pyMap.ut_upd.val === true,
  );
  out['dup_staged_create_reject'] = Boolean(
    !coreRun('dup_create').ok &&
    tsMap.dup_create?.ok &&
    tsMap.dup_create.val === true &&
    pyMap.dup_create?.ok &&
    pyMap.dup_create.val === true,
  );
  out['created_entity_self_update'] = Boolean(
    coreRun('self_upd').ok && tsMap.self_upd?.ok && tsMap.self_upd.val === 1 && pyMap.self_upd?.ok && pyMap.self_upd.val === 1,
  );
  out['non_literal_state_init'] = Boolean(
    coreC === 3 && tsMap.init_c?.ok && tsMap.init_c.val === 3 && pyMap.init_c?.ok && pyMap.init_c.val === 3,
  );
  out['create_each_returns_map'] = runCreateEachScenario();
  out['pre_state_snapshot_reads'] = Boolean(
    tsMap.snap?.ok && JSON.stringify(tsMap.snap.val) === '[3,3,3,4]' && pyMap.snap?.ok && JSON.stringify(pyMap.snap.val) === '[3,3,3,4]',
  );
  out['duplicate_write_throws'] = Boolean(
    !coreRun('dup_write').ok && tsMap.dup_write?.ok && tsMap.dup_write.val === true && pyMap.dup_write?.ok && pyMap.dup_write.val === true,
  );
  out['next_seq_monotonic_no_mix'] = Boolean(
    out['pre_state_snapshot_reads'] &&
    checkInline(
      `canon 1.0\narea m\nstate { var c: Int = 0 }\naction a() -> Int because "forbid mixing next_seq and explicit assign" { let x = next_seq(state.c)\n state.c := 9\n return x }`,
    ).diagnostics.some(d => d.severity === 'error'),
  );
  return (txCache = out);
}

export function liveSimultaneousEffectCase(c: string): boolean {
  return Boolean(runTxMatrix()[c]);
}
export function liveGate3CreateDestroy(pre: string): boolean {
  const key = pre === 'empty_db' ? 'empty' : pre === 'unread_existing_row' ? 'unread' : 'read';
  return Boolean(runTxMatrix()[key]);
}
export function liveGate3TxScenario(s: string): boolean {
  return Boolean(runTxMatrix()[s]);
}

const AUTH_SPEC = `canon 1.0
area auth
entity AuthRec { key id: String }
pub enum Role = owner | staff | guest
  subset Admin = owner | staff
pub enum Tag = a | b
pub query can_admin(r: Role) -> Bool because "subset pattern auth check (P0 #2)" {
  return match r { | in Admin => true | guest => false }
}
pub query match_tags(ts: Set<Tag>) -> String because "exact set pattern check (P1 #9)" {
  return match ts { | {} => "empty" | {a} => "only_a" | {a, b} => "both" | {b} => "only_b" }
}`;

let authCache: { roles: Record<string, boolean>; sets: Record<string, boolean> } | null = null;
function runAuthMatrix() {
  if (authCache !== null) return authCache;
  const roles: Record<string, boolean> = {};
  const sets: Record<string, boolean> = {};
  const bundle = emitStoreTargets(AUTH_SPEC, 'auth');
  if (!bundle) return (authCache = { roles, sets });
  const { program, area, tsFiles, pyFiles } = bundle;
  const initSt = createRuntimeInitialState(area, program);
  const qRole = area.callables.get('can_admin');
  const qTags = area.callables.get('match_tags');
  const coreRoles: Record<string, boolean> = {};
  const coreSets: Record<string, string> = {};
  if ('state' in initSt && qRole?.kind === 'query' && qTags?.kind === 'query') {
    for (const [k, v, ord] of [
      ['auth_owner', 'owner', 0],
      ['auth_staff', 'staff', 1],
      ['auth_guest', 'guest', 2],
    ] as const) {
      const r = stepRuntimeQuery(
        qRole,
        [{ kind: 'enum', area: 'auth', name: 'Role', member: v, ordinal: ord }],
        initSt.state,
        area,
        program,
      );
      coreRoles[k] = r.status === 'ok' && r.value.kind === 'bool' ? r.value.value : false;
    }
    const tagOrd: Record<string, number> = { a: 0, b: 1 };
    const setCases: readonly [string, readonly string[]][] = [
      ['set_empty', []],
      ['set_a', ['a']],
      ['set_a_b', ['a', 'b']],
      ['set_b', ['b']],
    ];
    for (const [k, elems] of setCases) {
      const r = stepRuntimeQuery(
        qTags,
        [{ kind: 'set', elements: elems.map(e => ({ kind: 'enum', area: 'auth', name: 'Tag', member: e, ordinal: tagOrd[e]! })) }],
        initSt.state,
        area,
        program,
      );
      coreSets[k] = r.status === 'ok' && r.value.kind === 'string' ? r.value.value : 'ERR';
    }
  }
  const tsCmd = tsFiles.find(f => f.path.includes('auth.commands.canon.ts'))?.path;
  const tsMem = tsFiles.find(f => f.path.includes('auth.inmemory.canon.ts'))?.path;
  const pyPaths = pyFiles.map(f => f.path);
  const tsRun =
    tsCmd && tsMem
      ? runInTempDir('canon-g4-ts-', tsFiles, dir =>
          execTsDriver(
            dir,
            `
import { InMemoryAuthStorePort } from './${tsMem}';
import { canAdmin, matchTags } from './${tsCmd}';
const s = new InMemoryAuthStorePort();
const tryQ = async (fn: () => Promise<any>) => { try { return await fn(); } catch (e: any) { return 'ERR:' + (e?.message ?? e); } };
const roles = { auth_owner: await tryQ(() => canAdmin(s, 'owner')), auth_staff: await tryQ(() => canAdmin(s, 'staff')), auth_guest: await tryQ(() => canAdmin(s, 'guest')) };
const sets = { set_empty: await tryQ(() => matchTags(s, new Set([]))), set_a: await tryQ(() => matchTags(s, new Set(['a']))), set_a_b: await tryQ(() => matchTags(s, new Set(['a', 'b']))), set_b: await tryQ(() => matchTags(s, new Set(['b']))) };
console.log(JSON.stringify({ roles, sets }));`,
          ),
        )
      : { status: 1, stdout: '', stderr: 'no_ts' };
  const pyRun =
    pyPaths.length > 0
      ? runInTempDir('canon-g4-py-', pyFiles, dir =>
          execPyDriver(
            dir,
            pyPaths,
            `
import asyncio, json
from auth_inmemory_canon import InMemoryAuthStorePort
from auth_commands_canon import can_admin, match_tags
async def main():
    s = InMemoryAuthStorePort()
    async def try_q(fn):
        try: return await fn()
        except Exception as e: return 'ERR:' + type(e).__name__ + ':' + str(e)
    roles = {"auth_owner": await try_q(lambda: can_admin(s, "owner")), "auth_staff": await try_q(lambda: can_admin(s, "staff")), "auth_guest": await try_q(lambda: can_admin(s, "guest"))}
    sets = {"set_empty": await try_q(lambda: match_tags(s, frozenset())), "set_a": await try_q(lambda: match_tags(s, frozenset(["a"]))), "set_a_b": await try_q(lambda: match_tags(s, frozenset(["a", "b"]))), "set_b": await try_q(lambda: match_tags(s, frozenset(["b"])))}
    print(json.dumps({"roles": roles, "sets": sets}))
asyncio.run(main())`,
          ),
        )
      : { status: 1, stdout: '', stderr: 'no_py' };
  const ts = tsRun.status === 0 ? JSON.parse(tsRun.stdout.trim()) : null;
  const py = pyRun.status === 0 ? JSON.parse(pyRun.stdout.trim()) : null;
  const expRole: Record<string, boolean> = { auth_owner: true, auth_staff: true, auth_guest: false };
  for (const r of ['auth_owner', 'auth_staff', 'auth_guest']) {
    roles[r] = Boolean(ts && py && coreRoles[r] === expRole[r] && ts.roles[r] === expRole[r] && py.roles[r] === expRole[r]);
  }
  const exp: Record<string, string> = { set_empty: 'empty', set_a: 'only_a', set_a_b: 'both', set_b: 'only_b' };
  for (const k of Object.keys(exp)) {
    sets[k] = Boolean(ts && py && coreSets[k] === exp[k] && ts.sets[k] === exp[k] && py.sets[k] === exp[k]);
  }
  return (authCache = { roles, sets });
}

export function liveGate4RoleAuth(r: string): boolean {
  return Boolean(runAuthMatrix().roles[r]);
}
export function liveGate4SetPattern(s: string): boolean {
  return Boolean(runAuthMatrix().sets[s]);
}
