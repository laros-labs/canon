import { describe, expect, test } from 'bun:test';
import {
  checkProgram,
  createRuntimeInitialState,
  EmitterRegistry,
  emitProgram,
  evalIrRule,
  lowerProgram,
  parse,
  runRuntimeAction,
  type CanonEmitter,
} from '../src/core/index.ts';
import { pythonFamilyEmitter } from '../src/targets/python/family.ts';
import { tsFamilyEmitter } from '../src/targets/ts/family.ts';
import { checkInline, execPyDriver, execTsDriver, runInTempDir } from './dogfood-adapters/v09-track2-binds.ts';

const findTsRulesFile = (files: readonly { readonly path: string; readonly content: string }[]) =>
  files.find(f => f.path.endsWith('.rules.gen.ts'));
const findPyFile = (files: readonly { readonly path: string; readonly content: string }[]) =>
  files.find(f => f.path.endsWith('.py') && !f.path.endsWith('__init__.py'));

function emitStore(src: string, areaName: string) {
  const res = checkInline(src, `${areaName}.canon`);
  if (!res.program) throw new Error(`Check failed: ${res.diagnostics.map(d => `${d.code}: ${d.message}`).join('; ')}`);
  const area = res.program.areas.get(areaName)!;
  const tsFiles =
    emitProgram(res.program, {
      registry: new EmitterRegistry().register(tsFamilyEmitter as unknown as CanonEmitter),
      targets: ['ts'],
      targetOptions: { ts: { features: ['store'], codegen: { exports: 'pub_only' } } },
    })[0]?.files ?? [];
  const pyFiles =
    emitProgram(res.program, {
      registry: new EmitterRegistry().register(pythonFamilyEmitter as unknown as CanonEmitter),
      targets: ['python'],
      targetOptions: { python: { features: ['store'], codegen: { exports: 'pub_only' } } },
    })[0]?.files ?? [];
  return { program: res.program, area, tsFiles, pyFiles };
}

describe('v0.9 audit2 store / core / decimal / combinators', () => {
  test('#2 in_subset & #9 exact set patterns across TS and Python StorePort', () => {
    const src = `canon 1.0
area auth
entity AuthRec { key id: String }
pub enum Role = owner | staff | guest
  subset Admin = owner | staff
pub enum Tag = a | b
pub query can_admin(r: Role) -> Bool because "subset pattern auth check" {
  return match r { | in Admin => true | guest => false }
}
pub query match_tags(ts: Set<Tag>) -> String because "exact set pattern check" {
  return match ts { | {} => "empty" | {a} => "only_a" | {a, b} => "both" | {b} => "only_b" }
}`;
    const { tsFiles, pyFiles } = emitStore(src, 'auth');
    const tsRun = runInTempDir('a2-auth-ts-', tsFiles, dir =>
      execTsDriver(
        dir,
        `import { InMemoryAuthStorePort } from './auth.inmemory.canon.ts';
import { canAdmin, matchTags } from './auth.commands.canon.ts';
const s = new InMemoryAuthStorePort();
const out = {
  roles: [await canAdmin(s, 'owner'), await canAdmin(s, 'staff'), await canAdmin(s, 'guest')],
  sets: [await matchTags(s, []), await matchTags(s, ['a']), await matchTags(s, ['a', 'b']), await matchTags(s, ['b'])],
};
console.log(JSON.stringify(out));`,
        tsFiles.map(f => f.path),
      ),
    );
    expect(tsRun.status).toBe(0);
    expect(JSON.parse(tsRun.stdout.trim())).toEqual({ roles: [true, true, false], sets: ['empty', 'only_a', 'both', 'only_b'] });

    const pyRun = runInTempDir('a2-auth-py-', pyFiles, dir =>
      execPyDriver(
        dir,
        pyFiles.map(f => f.path),
        `import asyncio, json
from auth_inmemory_canon import InMemoryAuthStorePort
from auth_commands_canon import can_admin, match_tags
async def main():
    s = InMemoryAuthStorePort()
    print(json.dumps({
        "roles": [await can_admin(s, "owner"), await can_admin(s, "staff"), await can_admin(s, "guest")],
        "sets": [await match_tags(s, frozenset()), await match_tags(s, frozenset(["a"])), await match_tags(s, frozenset(["a", "b"])), await match_tags(s, frozenset(["b"]))],
    }))
asyncio.run(main())`,
      ),
    );
    expect(pyRun.status).toBe(0);
    expect(JSON.parse(pyRun.stdout.trim())).toEqual({ roles: [true, true, false], sets: ['empty', 'only_a', 'both', 'only_b'] });
  });

  test('C1 deferred uniqueness, #1 create+destroy read-order, #6 self-update, #7 closed state init', () => {
    const src = `canon 1.0
area tx
state {
  var c: Int = 1 + 2
  var flag: Bool = not false
  var thresh: Int = if true then 10 else 20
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
pub action create_and_destroy(id: String, tag_code: String, read_first: Bool) -> Unit because "create and destroy same key" {
  let pre = if read_first then [x for x in instances(It) where x.id == id] else []
  let o = create It { id: id, tag_code: tag_code, count_x: 0 }
  destroy o
}
pub action unique_transfer_del(new_id: String, tag_code: String) -> Unit because "delete old holder then create" {
  let old = [x for x in instances(It) where x.tag_code == tag_code]
  let o = create It { id: new_id, tag_code: tag_code, count_x: 0 }
  for each x in old { destroy x }
}
pub action unique_transfer_upd(new_id: String, tag_code: String, moved_code: String) -> Unit because "update old holder then create" {
  let old = [x for x in instances(It) where x.tag_code == tag_code]
  let o = create It { id: new_id, tag_code: tag_code, count_x: 0 }
  for each x in old { x.tag_code := moved_code }
}
pub action dup_create(id: String, c1: String, c2: String) -> Unit because "duplicate staged key create" {
  let a = create It { id: id, tag_code: c1, count_x: 0 }
  let b = create It { id: id, tag_code: c2, count_x: 0 }
}
pub action create_and_inc(id: String, tag_code: String) -> Int because "same-action read and update of created entity" {
  let o = create It { id: id, tag_code: tag_code, count_x: 0 }
  o.count_x := o.count_x + 1
  return next(o.count_x)
}
pub query state_vals() -> (Int, Bool, Int) because "verify closed state initializers" {
  return (state.c, state.flag, state.thresh)
}
pub query has_it(id: String) -> Bool because "check existence by key" {
  return match [x for x in instances(It) where x.id == id] |> list_find(fn(x) => true) { | some(_) => true | none => false }
}`;
    const { program, area, tsFiles, pyFiles } = emitStore(src, 'tx');
    const s0 = createRuntimeInitialState(area, program);
    expect('state' in s0).toBe(true);
    if ('state' in s0) {
      expect(s0.state.state.get('c')).toEqual({ kind: 'int', value: 3n });
      const act = area.callables.get('create_and_inc')!;
      if (act.kind === 'action') {
        const res = runRuntimeAction(
          act,
          [
            { kind: 'string', value: 'k1' },
            { kind: 'string', value: 'u1' },
          ],
          s0.state,
          area,
          program,
        );
        expect('status' in res && res.status === 'ok').toBe(true);
      }
    }

    const tsRun = runInTempDir('a2-tx-ts-', tsFiles, dir =>
      execTsDriver(
        dir,
        `import { InMemoryTxStorePort } from './tx.inmemory.canon.ts';
import { createAndDestroy, createAndInc, dupCreate, hasIt, seed, stateVals, uniqueTransferDel, uniqueTransferUpd } from './tx.commands.canon.ts';
import { SpecUniqueConstraintError } from './tx.store.canon.ts';
const s0 = new InMemoryTxStorePort();
const [c, flag, thresh] = await stateVals(s0);
const cdEmpty = await (async () => { const s = new InMemoryTxStorePort(); await createAndDestroy(s, 'k1', 'u1', false); return await hasIt(s, 'k1'); })();
const cdUnread = await (async () => { const s = new InMemoryTxStorePort(); await seed(s, 'k1', 'u1'); await createAndDestroy(s, 'k1', 'u1', false); return await hasIt(s, 'k1'); })();
const cdRead = await (async () => { const s = new InMemoryTxStorePort(); await seed(s, 'k1', 'u1'); await createAndDestroy(s, 'k1', 'u1', true); return await hasIt(s, 'k1'); })();
const utDel = await (async () => { const s = new InMemoryTxStorePort(); await seed(s, 'k1', 'u1'); await uniqueTransferDel(s, 'k2', 'u1'); return [await hasIt(s, 'k1'), await hasIt(s, 'k2')]; })();
const utUpd = await (async () => { const s = new InMemoryTxStorePort(); await seed(s, 'k1', 'u1'); await uniqueTransferUpd(s, 'k2', 'u1', 'u2'); return [await hasIt(s, 'k1'), await hasIt(s, 'k2')]; })();
const dupRej = await (async () => { const s = new InMemoryTxStorePort(); try { await dupCreate(s, 'k1', 'u1', 'u2'); return false; } catch (e) { return e instanceof SpecUniqueConstraintError; } })();
const incVal = Number(await createAndInc(new InMemoryTxStorePort(), 'k1', 'u1'));
console.log(JSON.stringify({ state: [Number(c), flag, Number(thresh)], cdEmpty, cdUnread, cdRead, utDel, utUpd, dupRej, incVal }));`,
        tsFiles.map(f => f.path),
      ),
    );
    expect(tsRun.status).toBe(0);
    expect(JSON.parse(tsRun.stdout.trim())).toEqual({
      state: [3, true, 10],
      cdEmpty: false,
      cdUnread: true,
      cdRead: true,
      utDel: [false, true],
      utUpd: [true, true],
      dupRej: true,
      incVal: 1,
    });

    const pyRun = runInTempDir('a2-tx-py-', pyFiles, dir =>
      execPyDriver(
        dir,
        pyFiles.map(f => f.path),
        `import asyncio, json
from tx_inmemory_canon import InMemoryTxStorePort
from tx_commands_canon import create_and_destroy, create_and_inc, dup_create, has_it, seed, state_vals, unique_transfer_del, unique_transfer_upd
from tx_store_canon import SpecUniqueConstraintError
async def main():
    s0 = InMemoryTxStorePort()
    st = list(await state_vals(s0))
    s1 = InMemoryTxStorePort(); await create_and_destroy(s1, "k1", "u1", False); cd_empty = await has_it(s1, "k1")
    s2 = InMemoryTxStorePort(); await seed(s2, "k1", "u1"); await create_and_destroy(s2, "k1", "u1", False); cd_unread = await has_it(s2, "k1")
    s3 = InMemoryTxStorePort(); await seed(s3, "k1", "u1"); await create_and_destroy(s3, "k1", "u1", True); cd_read = await has_it(s3, "k1")
    s4 = InMemoryTxStorePort(); await seed(s4, "k1", "u1"); await unique_transfer_del(s4, "k2", "u1"); ut_del = [await has_it(s4, "k1"), await has_it(s4, "k2")]
    s5 = InMemoryTxStorePort(); await seed(s5, "k1", "u1"); await unique_transfer_upd(s5, "k2", "u1", "u2"); ut_upd = [await has_it(s5, "k1"), await has_it(s5, "k2")]
    s6 = InMemoryTxStorePort()
    try: await dup_create(s6, "k1", "u1", "u2"); dup_rej = False
    except SpecUniqueConstraintError: dup_rej = True
    inc_val = await create_and_inc(InMemoryTxStorePort(), "k1", "u1")
    print(json.dumps({"state": st, "cdEmpty": cd_empty, "cdUnread": cd_unread, "cdRead": cd_read, "utDel": ut_del, "utUpd": ut_upd, "dupRej": dup_rej, "incVal": inc_val}))
asyncio.run(main())`,
      ),
    );
    expect(pyRun.status).toBe(0);
    expect(JSON.parse(pyRun.stdout.trim())).toEqual({
      state: [3, true, 10],
      cdEmpty: false,
      cdUnread: true,
      cdRead: true,
      utDel: [false, true],
      utUpd: [true, true],
      dupRej: true,
      incVal: 1,
    });
  });

  test('#8 create_each over set returns map using builtin get()', () => {
    const src = `canon 1.0
area ce
entity Item { key id: String\n var tag_code: String }
pub action spawn_set(ids: Set<String>) -> Int because "create_each over set returns map" {
  let created = create_each i in ids => Item { id: i, tag_code: concat_str("u_", i) }
  return match get(created, "a") { | some(_) => 1 | none => 0 }
}`;
    const { tsFiles, pyFiles } = emitStore(src, 'ce');
    const tsRun = runInTempDir('a2-ce-ts-', tsFiles, dir =>
      execTsDriver(
        dir,
        `import { InMemoryCeStorePort } from './ce.inmemory.canon.ts';
import { spawnSet } from './ce.commands.canon.ts';
if (Number(await spawnSet(new InMemoryCeStorePort(), ['a', 'b'])) !== 1) process.exit(1);`,
        tsFiles.map(f => f.path),
      ),
    );
    expect(tsRun.status).toBe(0);

    const pyRun = runInTempDir('a2-ce-py-', pyFiles, dir =>
      execPyDriver(
        dir,
        pyFiles.map(f => f.path),
        `import asyncio
from ce_inmemory_canon import InMemoryCeStorePort
from ce_commands_canon import spawn_set
async def main(): assert await spawn_set(InMemoryCeStorePort(), frozenset(["a", "b"])) == 1
asyncio.run(main())`,
      ),
    );
    expect(pyRun.status).toBe(0);
  });

  test('C2 lazy min_of/max_of, C3 decimal sum overflow, #15 list_fold widening, #16 enum decl order, dec_add E329', () => {
    // Unannotated dec_add E329
    expect(
      checkInline(
        `canon 1.0\narea d\nrule f(a: Decimal(38, 0), b: Decimal(1, 0)) -> Bool because "decimal add overflow" = let x = a + b; true`,
      ).diagnostics.some(d => d.code === 'E329'),
    ).toBe(true);
    expect(
      checkInline(
        `canon 1.0\narea d\nrule f(a: Decimal(30, 0), b: Decimal(10, 10)) -> Bool because "decimal add scale overflow" = let x = a + b; true`,
      ).diagnostics.some(d => d.code === 'E329'),
    ).toBe(true);
    expect(
      checkInline(
        `canon 1.0\narea d\nrule f(a: Decimal(37, 26), b: Decimal(33, 15)) -> Bool because "decimal add promoted overflow" = let x = a + b; true`,
      ).diagnostics.some(d => d.code === 'E329'),
    ).toBe(true);

    // C3 decimal sum final-total overflow across TS and Python
    const max38 = '99999999999999999999999999999999999999';
    const sumRes = checkInline(
      `canon 1.0\narea ds\npub rule total(xs: List<Decimal(38, 0)>) -> Decimal(38, 0) because "sum overflow final only" = sum(xs)`,
      'ds.canon',
    );
    expect(sumRes.program).toBeTruthy();
    const sumTs =
      emitProgram(sumRes.program!, {
        registry: new EmitterRegistry().register(tsFamilyEmitter as unknown as CanonEmitter),
        targets: ['ts'],
        targetOptions: { ts: { features: ['app'], codegen: { exports: 'pub_only', int: 'bigint', field_case: 'preserve', option: 'null' } } },
      })[0]?.files ?? [];
    const sumTsMod = findTsRulesFile(sumTs)!;
    expect(
      runInTempDir(
        'a2-sum-ts-',
        sumTs,
        dir =>
          execTsDriver(
            dir,
            `import { total } from './${sumTsMod.path}';\nif (total(['${max38}', '1', '-1']) !== '${max38}') process.exit(1);\nlet threw = false; try { total(['${max38}', '1']); } catch { threw = true; }\nif (!threw) process.exit(2);`,
          ).status,
      ),
    ).toBe(0);
    const sumPy =
      emitProgram(sumRes.program!, {
        registry: new EmitterRegistry().register(pythonFamilyEmitter as unknown as CanonEmitter),
        targets: ['python'],
        targetOptions: { python: { features: ['app'] } },
      })[0]?.files ?? [];
    const sumPyMod = findPyFile(sumPy)!;
    expect(
      runInTempDir(
        'a2-sum-py-',
        sumPy,
        dir =>
          execPyDriver(
            dir,
            [sumPyMod.path],
            `from ${sumPyMod.path.replace(/\.py$/, '')} import total\nassert total(['${max38}', '1', '-1']) == '${max38}'\ntry:\n    total(['${max38}', '1'])\n    raise SystemExit(2)\nexcept ValueError:\n    pass`,
          ).status,
      ),
    ).toBe(0);

    // #16 to_list(Set<Enum>) decl order in Core + TS StorePort + Python StorePort
    const ordSrc = `canon 1.0\narea ord\nentity M { key id: String }\npub enum Prio = z_first | a_second | m_third\npub rule f(xs: Set<Prio>) -> List<Prio> because "decl order" = to_list(xs)\npub query q(xs: Set<Prio>) -> List<Prio> because "decl order store" { return to_list(xs) }`;
    const { program: op, area: oa, tsFiles: oTs, pyFiles: oPy } = emitStore(ordSrc, 'ord');
    const oIr = lowerProgram(op).areas.get('ord')!;
    const coreOut = evalIrRule(
      oIr.rulesByName.get('f')!,
      [
        {
          kind: 'set',
          elements: [
            { kind: 'enum', area: 'ord', name: 'Prio', member: 'a_second', ordinal: 1 },
            { kind: 'enum', area: 'ord', name: 'Prio', member: 'z_first', ordinal: 0 },
            { kind: 'enum', area: 'ord', name: 'Prio', member: 'm_third', ordinal: 2 },
          ],
        },
      ],
      oIr,
      oa,
      op,
      0,
    );
    expect(coreOut.kind === 'list' && coreOut.elements.map(e => (e.kind === 'enum' ? e.member : ''))).toEqual([
      'z_first',
      'a_second',
      'm_third',
    ]);
    expect(
      runInTempDir(
        'a2-ord-ts-',
        oTs,
        dir =>
          execTsDriver(
            dir,
            `import { InMemoryOrdStorePort } from './ord.inmemory.canon.ts';\nimport { q } from './ord.commands.canon.ts';\nif (JSON.stringify(await q(new InMemoryOrdStorePort(), ['a_second', 'z_first', 'm_third'])) !== '["z_first","a_second","m_third"]') process.exit(1);`,
            oTs.map(f => f.path),
          ).status,
      ),
    ).toBe(0);
    expect(
      runInTempDir(
        'a2-ord-py-',
        oPy,
        dir =>
          execPyDriver(
            dir,
            oPy.map(f => f.path),
            `import asyncio\nfrom ord_inmemory_canon import InMemoryOrdStorePort\nfrom ord_commands_canon import q\nasync def main(): assert list(await q(InMemoryOrdStorePort(), frozenset(["a_second", "z_first", "m_third"]))) == ["z_first", "a_second", "m_third"]\nasyncio.run(main())`,
          ).status,
      ),
    ).toBe(0);

    // #15 list_fold widening under tsc --strict & C2 lazy min_of/max_of in ts-store
    const foldSrc = `canon 1.0\narea cb\npub enum Role = owner | staff | guest\n  subset Admin = owner | staff\npub rule f(init: Admin, xs: List<Role>) -> Role because "fold widens accumulator" = list_fold(xs, init, fn(acc, x) => x)`;
    const foldRes = checkInline(foldSrc, 'cb.canon');
    const foldTs =
      emitProgram(foldRes.program!, {
        registry: new EmitterRegistry().register(tsFamilyEmitter as unknown as CanonEmitter),
        targets: ['ts'],
        targetOptions: { ts: { features: ['app'], codegen: { exports: 'pub_only', int: 'bigint', field_case: 'preserve', option: 'null' } } },
      })[0]?.files ?? [];
    const foldMod = findTsRulesFile(foldTs)!;
    expect(
      runInTempDir(
        'a2-fold-ts-',
        foldTs,
        dir =>
          execTsDriver(
            dir,
            `import { f } from './${foldMod.path}';\nif (f('owner', ['guest']) !== 'guest') process.exit(1);`,
            foldTs.map(x => x.path),
          ).status,
      ),
    ).toBe(0);

    const mmSrc = `canon 1.0\narea mm\nentity M { key id: String }\npub query q() -> (Int, Int) because "lazy min_of max_of fallback" { return (min_of([3, 1, 2], 1 div 0), max_of({1, 2}, 1 div 0)) }`;
    const { tsFiles: mmTs } = emitStore(mmSrc, 'mm');
    expect(
      runInTempDir(
        'a2-mm-ts-',
        mmTs,
        dir =>
          execTsDriver(
            dir,
            `import { InMemoryMmStorePort } from './mm.inmemory.canon.ts';\nimport { q } from './mm.commands.canon.ts';\nconst [a, b] = await q(new InMemoryMmStorePort());\nif (a !== 1n || b !== 2n) process.exit(1);`,
            mmTs.map(f => f.path),
          ).status,
      ),
    ).toBe(0);
  });

  test('Codex b2 #1/#3/#4: Core-evaluated StorePort state initializers (builtins, set inclusion, big int div/mod)', () => {
    const src = `canon 1.0
area st_init
state {
  var c: Int = size({1, 2})
  var sub: Bool = {2} < {1, 2}
  var sup: Bool = {1, 2} > {2}
  var big_rem: Int = 9007199254740995 mod 2
  var big_q: Int = -9007199254740995 div 2
}
entity E { key id: String }
pub query snap() -> (Int, Bool, Bool, Int, Int) because "Return default state values." {
  return (state.c, state.sub, state.sup, state.big_rem, state.big_q)
}`;
    const { tsFiles, pyFiles } = emitStore(src, 'st_init');
    const tsRun = runInTempDir('a2-stinit-ts-', tsFiles, dir =>
      execTsDriver(
        dir,
        `import { InMemoryStInitStorePort } from './st_init.inmemory.canon.ts';
import { snap } from './st_init.commands.canon.ts';
const res = await snap(new InMemoryStInitStorePort());
if (res[0] !== 2n || res[1] !== true || res[2] !== true || res[3] !== 1n || res[4] !== -4503599627370497n) {
  console.error(res);
  process.exit(1);
}`,
        tsFiles.map(f => f.path),
      ),
    );
    expect(tsRun.status, tsRun.stderr + tsRun.stdout).toBe(0);

    const pyRun = runInTempDir('a2-stinit-py-', pyFiles, dir =>
      execPyDriver(
        dir,
        pyFiles.map(f => f.path),
        `import asyncio
from st_init_inmemory_canon import InMemoryStInitStorePort
from st_init_commands_canon import snap
async def main():
    res = await snap(InMemoryStInitStorePort())
    assert res == (2, True, True, 1, -4503599627370497), res
asyncio.run(main())`,
      ),
    );
    expect(pyRun.status, pyRun.stderr + pyRun.stdout).toBe(0);

    // Non-evaluable state initializer still emits cleanly and accepts explicit initialState
    const extSrc = `canon 1.0
area st_ext
state { var c: Int = 1 div 0 }
entity E { key id: String }
pub query get_c() -> Int because "Read explicit state." { return state.c }`;
    const { tsFiles: extTs, pyFiles: extPy } = emitStore(extSrc, 'st_ext');
    expect(
      runInTempDir('a2-stext-ts-', extTs, dir =>
        execTsDriver(
          dir,
          `import { InMemoryStExtStorePort } from './st_ext.inmemory.canon.ts';
import { getC } from './st_ext.commands.canon.ts';
if (await getC(new InMemoryStExtStorePort({ c: 42n })) !== 42n) process.exit(1);`,
          extTs.map(f => f.path),
        ),
      ).status,
    ).toBe(0);
    expect(
      runInTempDir('a2-stext-py-', extPy, dir =>
        execPyDriver(
          dir,
          extPy.map(f => f.path),
          `import asyncio
from st_ext_store_canon import StExtStateRow
from st_ext_inmemory_canon import InMemoryStExtStorePort
from st_ext_commands_canon import get_c
async def main(): assert await get_c(InMemoryStExtStorePort(initial_state=StExtStateRow(c=42))) == 42
asyncio.run(main())`,
        ),
      ).status,
    ).toBe(0);
  });
});

// Keep imported names referenced for parse/check helpers
void parse;
void checkProgram;
