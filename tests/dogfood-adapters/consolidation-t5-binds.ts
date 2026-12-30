import { checkProgram } from '../../src/core/checker.ts';
import { buildEmitterProgramBundle, type EmittedFile } from '../../src/core/emitter.ts';
import type { ProgramEnv } from '../../src/core/env.ts';
import { getOrLowerArea } from '../../src/core/ir/lower.ts';
import { planTransaction } from '../../src/core/ir/plan-transaction.ts';
import { analyzeAreaTransactionPlan } from '../../src/core/ir/tx-plan/analyze.ts';
import type {
  ChooseOrderBasis,
  ChooseOutcome,
  EnumSetOrderBasis,
  SetAlgebraOp,
  UnionVariantLayout,
} from '../../src/core/ir/tx-plan/types.ts';
import { parse } from '../../src/core/parser.ts';
import { runRuntimePreEffects } from '../../src/core/runtime/pre-effects.ts';
import { createRuntimeInitialState } from '../../src/core/runtime/state.ts';
import { runRuntimeAction } from '../../src/core/runtime/step.ts';
import { makeStateReaderHooks } from '../../src/core/runtime/types.ts';
import { emitStoreCommandsPy } from '../../src/targets/python/codegen/store-commands.ts';
import { collectStoreAreaMeta } from '../../src/targets/python/codegen/store-types.ts';
import { pythonFamilyEmitter } from '../../src/targets/python/family.ts';
import { emitStoreCommandsFile } from '../../src/targets/ts/codegen/store-commands.ts';
import { collectStoreAreaPlan } from '../../src/targets/ts/codegen/store-types.ts';
import { tsFamilyEmitter } from '../../src/targets/ts/family.ts';
import { runPyGeneratedModule, runTsGeneratedModule } from '../consolidation/observation-runner.ts';

export type EnumSetSourceKind =
  'src_direct_literal' | 'src_to_list_to_set' | 'src_duplicate_input' | 'src_type_alias' | 'src_subset_enum' | 'src_reversed_input';

export type SetOperandShape = 'set_shape_empty' | 'set_shape_equal' | 'set_shape_overlapping' | 'set_shape_disjoint';

const F06_SPEC = `
canon 1.0
area f06_t5
pub type NamedCmd = | cmd_fetch { target_id: String } | cmd_other { label: String }
pub type PosCmd = | pos_fetch(String) | pos_other(String)
pub type WrapNamed = | wrap_n { inner: NamedCmd }
pub type WrapPos = | wrap_p(PosCmd)
entity Item bound 4 { key id: String }
pub query get_named(c: NamedCmd) -> String because "Named." { return match c { | cmd_fetch { target_id: let t } => t | cmd_other { label: let l } => l } }
pub query get_pos(c: PosCmd) -> String because "Pos." { return match c { | pos_fetch(let t) => t | pos_other(let l) => l } }
pub query get_wrap_named(w: WrapNamed) -> String because "Nested named." { return match w { | wrap_n { inner: cmd_fetch { target_id: let t } } => t | wrap_n { inner: cmd_other { label: let l } } => l } }
pub query get_wrap_pos(w: WrapPos) -> String because "Nested pos." { return match w { | wrap_p(pos_fetch(let t)) => t | wrap_p(pos_other(let l)) => l } }
`;

const F07_SPEC = `
canon 1.0
area f07_t5
enum Priority = z_first | m_mid | a_last
entity Item bound 4 { key id: String }
pub query inter_set(a: Set<Priority>, b: Set<Priority>) -> Set<Priority> because "Inter." { return a inter b }
pub query diff_set(a: Set<Priority>, b: Set<Priority>) -> Set<Priority> because "Diff." { return a diff b }
`;

const F08_SPEC = `
canon 1.0
area f08_t5
entity Item bound 4 { key id: String }
state { var last: Int = 0 }
pub action pick_pos(cands: Set<Int>) -> Int because "Canonical choose." {
  let picked = choose x in cands where x > 0
  state.last := picked
  return picked
}
pub action pick_item() -> String because "Entity choose." {
  let chosen = choose it in scan_all(Item) where it.id != ""
  return chosen.id
}
`;

const F09_SPEC = `
canon 1.0
area f09_t5
enum Priority = z_first | a_second
subset PriSub = z_first | a_second
type PriAlias = Priority
entity Item bound 4 { key id: String }
pub query dir_pri(xs: List<Priority>) -> Set<Priority> because "Direct Pri." { return { x for x in xs } }
pub query dir_sub(xs: List<PriSub>) -> Set<PriSub> because "Direct Sub." { return { x for x in xs } }
pub query dir_alias(xs: List<PriAlias>) -> Set<PriAlias> because "Direct Alias." { return { x for x in xs } }
pub query conv_pri(xs: List<Priority>) -> List<Priority> because "Conv Pri." { return to_list(to_set(xs)) }
pub query conv_sub(xs: List<PriSub>) -> List<PriSub> because "Conv Sub." { return to_list(to_set(xs)) }
pub query conv_alias(xs: List<PriAlias>) -> List<PriAlias> because "Conv Alias." { return to_list(to_set(xs)) }
`;

function compileSingle(source: string, file: string): ProgramEnv {
  const parsed = parse(source, file, { checkFileName: false });
  if (parsed.ast === null || parsed.diagnostics.some(d => d.severity === 'error')) {
    throw new Error(`Parse failed (${file}): ${parsed.diagnostics.map(d => `${d.code}:${d.message}`).join('; ')}`);
  }
  const checked = checkProgram([{ file, ast: parsed.ast }], { skipRuntimeChecks: true });
  const errs = checked.diagnostics.filter(d => d.severity === 'error');
  if (errs.length > 0) throw new Error(`Check failed (${file}): ${errs.map(d => `${d.code}:${d.message}`).join('; ')}`);
  return checked.program;
}

const toRec = (files: readonly EmittedFile[]): Record<string, string> => Object.fromEntries(files.map(f => [f.path, f.content]));
const eqArr = (a: readonly string[] | undefined, b: readonly string[]): boolean =>
  Array.isArray(a) && a.length === b.length && a.every((v, i) => v === b[i]);

const DECL_ORDER = ['z_first', 'a_second'] as const;
const f06Prog = compileSingle(F06_SPEC, 'f06_t5.canon');
const f07Prog = compileSingle(F07_SPEC, 'f07_t5.canon');
const f08Prog = compileSingle(F08_SPEC, 'f08_t5.canon');
const f09Prog = compileSingle(F09_SPEC, 'f09_t5.canon');

const f06Tx = planTransaction(f06Prog.areas.get('f06_t5')!, f06Prog);
const f08Tx = planTransaction(f08Prog.areas.get('f08_t5')!, f08Prog);
const f09Tx = planTransaction(f09Prog.areas.get('f09_t5')!, f09Prog);

function buildUnboundChooseIr() {
  const area = f08Prog.areas.get('f08_t5')!;
  const ir = getOrLowerArea(area, f08Prog);
  const actions = ir.actions.map(act => {
    if (act.name !== 'pick_pos') return act;
    return {
      ...act,
      preEffects: act.preEffects.map(pe => {
        if (pe.kind !== 'choose') return pe;
        return { ...pe, where: { kind: 'local' as const, name: '__unbound_local__', type: { kind: 'bool' as const }, span: pe.span } };
      }),
    };
  });
  return { area, ir: { ...ir, actions }, act: actions.find(a => a.name === 'pick_pos')! };
}

let unboundCache: { core: ChooseOutcome; ts: ChooseOutcome; py: ChooseOutcome } | null = null;
function probeUnboundChoose() {
  if (unboundCache !== null) return unboundCache;
  const { area, ir, act } = buildUnboundChooseIr();
  const analyzed = analyzeAreaTransactionPlan(ir, area, f08Prog);
  if (!analyzed.chooses.some(c => !c.hasDominatingBinding)) {
    throw new Error('analyzeAreaTransactionPlan failed to flag missing dominating binding');
  }
  const s0 = createRuntimeInitialState(area, f08Prog);
  if ('error' in s0) throw new Error(s0.error.message);
  const stepEnv = new Map([['cands', { kind: 'set' as const, elements: [{ kind: 'int' as const, value: 1n }] }]]);
  const coreRes = runRuntimePreEffects(
    act.preEffects,
    stepEnv,
    ir,
    area,
    f08Prog,
    s0.state,
    act.name,
    { kind: 'unit' },
    [],
    new Map(),
    new Map(),
    makeStateReaderHooks(s0.state, area),
  );
  if (coreRes.kind !== 'error' || !coreRes.message.includes('choose_reject_missing_binding')) {
    throw new Error(`Core runRuntimePreEffects did not reject unbound choose: ${JSON.stringify(coreRes)}`);
  }
  let tsRejected = false;
  try {
    emitStoreCommandsFile(collectStoreAreaPlan(area, ir, ir, f08Prog), './s', './r', false, f08Prog);
  } catch (e) {
    tsRejected = String(e).includes('Missing dominating binding');
  }
  let pyRejected = false;
  try {
    emitStoreCommandsPy(collectStoreAreaMeta(area, ir, ir, f08Prog), f08Prog, false);
  } catch (e) {
    pyRejected = String(e).includes('choose_reject_missing_binding');
  }
  unboundCache = {
    core: 'choose_reject_missing_binding',
    ts: tsRejected ? 'choose_reject_missing_binding' : 'choose_selected_canonical',
    py: pyRejected ? 'choose_reject_missing_binding' : 'choose_selected_canonical',
  };
  return unboundCache;
}

const F09_COMBOS: readonly {
  key: string;
  viaToSet: boolean;
  kind: 'pri' | 'sub' | 'alias';
  dups: boolean;
  rev: boolean;
  input: readonly string[];
}[] = (() => {
  const out: { key: string; viaToSet: boolean; kind: 'pri' | 'sub' | 'alias'; dups: boolean; rev: boolean; input: readonly string[] }[] =
    [];
  for (const viaToSet of [false, true]) {
    for (const kind of ['pri', 'sub', 'alias'] as const) {
      for (const dups of [false, true]) {
        for (const rev of [false, true]) {
          const input = rev
            ? dups
              ? ['a_second', 'z_first', 'a_second']
              : ['a_second', 'z_first']
            : dups
              ? ['z_first', 'a_second', 'z_first']
              : ['z_first', 'a_second'];
          out.push({
            key: `${viaToSet ? 'conv' : 'dir'}_${kind}_${dups ? 'd' : 'u'}_${rev ? 'r' : 'f'}`,
            viaToSet,
            kind,
            dups,
            rev,
            input,
          });
        }
      }
    }
  }
  return out;
})();

const f09ComboKey = (viaToSet: boolean, dups: boolean, rev: boolean, subOrAlias: boolean): string =>
  `${viaToSet ? 'conv' : 'dir'}_${subOrAlias ? 'sub' : 'pri'}_${dups ? 'd' : 'u'}_${rev ? 'r' : 'f'}`;

let tsSuiteCache: {
  f06: Record<string, boolean>;
  f08: Record<string, ChooseOutcome>;
  f09: Record<string, EnumSetOrderBasis>;
  f08OrderOk: boolean;
} | null = null;
function runTsSuite() {
  if (tsSuiteCache !== null) return tsSuiteCache;
  const files = {
    ...toRec(tsFamilyEmitter.emitProgram!({ bundle: buildEmitterProgramBundle(f06Prog), options: { features: ['store'], defaultOutDir: 'gen' } })),
    ...toRec(tsFamilyEmitter.emitProgram!({ bundle: buildEmitterProgramBundle(f08Prog), options: { features: ['store'], defaultOutDir: 'gen' } })),
    ...toRec(tsFamilyEmitter.emitProgram!({ bundle: buildEmitterProgramBundle(f09Prog), options: { features: ['store'], defaultOutDir: 'gen' } })),
  };
  const f09Calls = F09_COMBOS.map(c => {
    const fn = `${c.viaToSet ? 'conv' : 'dir'}${c.kind[0]!.toUpperCase()}${c.kind.slice(1)}`;
    return `${JSON.stringify(c.key)}: Array.from(await f09.${fn}(s9, ${JSON.stringify(c.input)} as any))`;
  }).join(', ');
  const driver = `
import { InMemoryF06T5StorePort } from './gen/f06_t5.inmemory.canon.ts';
import { getNamed, getPos, getWrapNamed, getWrapPos } from './gen/f06_t5.commands.canon.ts';
import { InMemoryF08T5StorePort } from './gen/f08_t5.inmemory.canon.ts';
import { pickPos, pickItem } from './gen/f08_t5.commands.canon.ts';
import { InMemoryF09T5StorePort } from './gen/f09_t5.inmemory.canon.ts';
import * as f09 from './gen/f09_t5.commands.canon.ts';
const s6 = new InMemoryF06T5StorePort();
const f06 = {
  named_main: (await getNamed(s6, { kind: 'cmd_fetch', target_id: 'foo' })) === 'foo',
  named_other: (await getNamed(s6, { kind: 'cmd_other', label: 'baz' })) === 'baz',
  named_nest_main: (await getWrapNamed(s6, { kind: 'wrap_n', inner: { kind: 'cmd_fetch', target_id: 'foo' } })) === 'foo',
  named_nest_other: (await getWrapNamed(s6, { kind: 'wrap_n', inner: { kind: 'cmd_other', label: 'baz' } })) === 'baz',
  pos_main: (await getPos(s6, { kind: 'pos_fetch', args: ['bar'] })) === 'bar',
  pos_other: (await getPos(s6, { kind: 'pos_other', args: ['qux'] })) === 'qux',
  pos_nest_main: (await getWrapPos(s6, { kind: 'wrap_p', args: [{ kind: 'pos_fetch', args: ['bar'] }] })) === 'bar',
  pos_nest_other: (await getWrapPos(s6, { kind: 'wrap_p', args: [{ kind: 'pos_other', args: ['qux'] }] })) === 'qux',
};
const classify = async (cands: bigint[], w?: Record<string, unknown>) => {
  const s = new InMemoryF08T5StorePort();
  try {
    const v = await pickPos(s, cands, w);
    if (w && 'x' in w) return v === w.x ? 'choose_preserved_witness' : 'wrong';
    return v === 1n ? 'choose_selected_canonical' : 'wrong';
  } catch (e) {
    if (String(e).includes('witness')) return 'choose_reject_invalid_witness';
    return s.snapshot().state.last === 0n ? 'choose_disabled_no_write' : 'wrong';
  }
};
const s8e = new InMemoryF08T5StorePort();
s8e.restore({ Item: [{ id: 'b' }, { id: 'a' }], state: { last: 0n } });
const f08 = { sel: await classify([5n, 1n, 2n, 1n]), pres: await classify([5n, 1n, 2n], { x: 2n }), inv_nonempty: await classify([1n, 2n], { x: 99n }), inv_empty: await classify([], { x: 1n }), dis: await classify([]) };
const f08OrderOk = (await pickItem(s8e)) === 'a' && (await pickPos(new InMemoryF08T5StorePort(), [3n, 1n, 2n, 1n])) === 1n;
const s9 = new InMemoryF09T5StorePort();
const f09Out = { ${f09Calls} };
console.log(JSON.stringify({ f06, f08, f08OrderOk, f09Out }));
`;
  const res = runTsGeneratedModule(files, driver, { checkDeclarations: true, runtime: 'bun' });
  if (!res.tscOk || res.runStatus !== 0 || !res.parsed) throw new Error(`TS T5 suite failed: ${res.tscOutput || res.stderr}`);
  const p = res.parsed as {
    f06: Record<string, boolean>;
    f08: Record<string, ChooseOutcome>;
    f08OrderOk: boolean;
    f09Out: Record<string, string[]>;
  };
  const f09: Record<string, EnumSetOrderBasis> = {};
  for (const [k, v] of Object.entries(p.f09Out)) f09[k] = eqArr(v, DECL_ORDER) ? 'enum_order_declaration' : 'enum_order_scalar_ord';
  tsSuiteCache = { f06: p.f06, f08: p.f08, f09, f08OrderOk: p.f08OrderOk };
  return tsSuiteCache;
}

let pySuiteCache: {
  f06: Record<string, boolean>;
  f07: Record<string, boolean>;
  f08: Record<string, ChooseOutcome>;
  f09: Record<string, EnumSetOrderBasis>;
  f08OrderOk: boolean;
} | null = null;
function runPySuite() {
  if (pySuiteCache !== null) return pySuiteCache;
  const files = {
    ...toRec(pythonFamilyEmitter.emitProgram!({ bundle: buildEmitterProgramBundle(f06Prog), options: { features: ['store'], codegen: { out_dir: 'gen', areas: {} } } })),
    ...toRec(pythonFamilyEmitter.emitProgram!({ bundle: buildEmitterProgramBundle(f07Prog), options: { features: ['store'], codegen: { out_dir: 'gen', areas: {} } } })),
    ...toRec(pythonFamilyEmitter.emitProgram!({ bundle: buildEmitterProgramBundle(f08Prog), options: { features: ['store'], codegen: { out_dir: 'gen', areas: {} } } })),
    ...toRec(pythonFamilyEmitter.emitProgram!({ bundle: buildEmitterProgramBundle(f09Prog), options: { features: ['store'], codegen: { out_dir: 'gen', areas: {} } } })),
  };
  const f09Calls = F09_COMBOS.map(c => {
    const tup = `(${c.input.map(s => JSON.stringify(s)).join(', ')}${c.input.length === 1 ? ',' : ''})`;
    return `${JSON.stringify(c.key)}: list(await f09.${c.viaToSet ? 'conv' : 'dir'}_${c.kind}(s9, ${tup}))`;
  }).join(', ');
  const driver = `
import asyncio, json
from gen.f06_t5_inmemory_canon import InMemoryF06T5StorePort
from gen.f06_t5_commands_canon import get_named, get_pos, get_wrap_named, get_wrap_pos
from gen.f06_t5_store_canon import CanonVariant
from gen.f07_t5_inmemory_canon import InMemoryF07T5StorePort
from gen.f07_t5_commands_canon import inter_set, diff_set
from gen.f08_t5_inmemory_canon import InMemoryF08T5StorePort
from gen.f08_t5_commands_canon import pick_pos, pick_item
from gen.f08_t5_store_canon import ItemRow
from gen.f09_t5_inmemory_canon import InMemoryF09T5StorePort
import gen.f09_t5_commands_canon as f09
async def main():
    s6 = InMemoryF06T5StorePort()
    f06 = {
        "named_main": (await get_named(s6, {"tag": "cmd_fetch", "target_id": "foo"})) == "foo",
        "named_other": (await get_named(s6, {"tag": "cmd_other", "label": "baz"})) == "baz",
        "named_nest_main": (await get_wrap_named(s6, {"tag": "wrap_n", "inner": {"tag": "cmd_fetch", "target_id": "foo"}})) == "foo",
        "named_nest_other": (await get_wrap_named(s6, {"tag": "wrap_n", "inner": {"tag": "cmd_other", "label": "baz"}})) == "baz",
        "pos_main": (await get_pos(s6, CanonVariant(kind="pos_fetch", args=("bar",)))) == "bar",
        "pos_other": (await get_pos(s6, CanonVariant(kind="pos_other", args=("qux",)))) == "qux",
        "pos_nest_main": (await get_wrap_pos(s6, CanonVariant(kind="wrap_p", args=(CanonVariant(kind="pos_fetch", args=("bar",)),)))) == "bar",
        "pos_nest_other": (await get_wrap_pos(s6, CanonVariant(kind="wrap_p", args=(CanonVariant(kind="pos_other", args=("qux",)),)))) == "qux",
    }
    s7 = InMemoryF07T5StorePort()
    f07 = {
        "inter_empty": list(await inter_set(s7, (), ("z_first",))) == [],
        "inter_equal": list(await inter_set(s7, ("z_first", "a_last"), ("z_first", "a_last"))) == ["z_first", "a_last"],
        "inter_overlap": list(await inter_set(s7, ("z_first", "m_mid"), ("m_mid", "a_last"))) == ["m_mid"],
        "inter_disjoint": list(await inter_set(s7, ("z_first",), ("a_last",))) == [],
        "diff_empty": list(await diff_set(s7, (), ("z_first",))) == [],
        "diff_equal": list(await diff_set(s7, ("z_first", "a_last"), ("z_first", "a_last"))) == [],
        "diff_overlap": list(await diff_set(s7, ("z_first", "m_mid"), ("m_mid", "a_last"))) == ["z_first"],
        "diff_disjoint": list(await diff_set(s7, ("z_first", "m_mid"), ("a_last",))) == ["z_first", "m_mid"],
    }
    async def classify(cands, w=None):
        s = InMemoryF08T5StorePort()
        try:
            v = await pick_pos(s, cands, witnesses=w)
            if w is not None and "x" in w:
                return "choose_preserved_witness" if v == w["x"] else "wrong"
            return "choose_selected_canonical" if v == 1 else "wrong"
        except Exception as e:
            if "witness" in str(e).lower():
                return "choose_reject_invalid_witness"
            return "choose_disabled_no_write" if s.snapshot()["state"].last == 0 else "wrong"
    s8e = InMemoryF08T5StorePort()
    s8e.seed_rows("Item", [ItemRow(id="b"), ItemRow(id="a")])
    f08 = {"sel": await classify((5, 1, 2, 1)), "pres": await classify((5, 1, 2), {"x": 2}), "inv_nonempty": await classify((1, 2), {"x": 99}), "inv_empty": await classify((), {"x": 1}), "dis": await classify(())}
    f08_order_ok = (await pick_item(s8e)) == "a" and (await pick_pos(InMemoryF08T5StorePort(), (3, 1, 2, 1))) == 1
    s9 = InMemoryF09T5StorePort()
    f09_out = { ${f09Calls} }
    print(json.dumps({"f06": f06, "f07": f07, "f08": f08, "f08OrderOk": f08_order_ok, "f09Out": f09_out}))
asyncio.run(main())
`;
  const res = runPyGeneratedModule(files, driver);
  if (!res.compileOk || res.runStatus !== 0 || !res.parsed) throw new Error(`Py T5 suite failed: ${res.compileOutput || res.stderr}`);
  const p = res.parsed as {
    f06: Record<string, boolean>;
    f07: Record<string, boolean>;
    f08: Record<string, ChooseOutcome>;
    f08OrderOk: boolean;
    f09Out: Record<string, string[]>;
  };
  const f09: Record<string, EnumSetOrderBasis> = {};
  for (const [k, v] of Object.entries(p.f09Out)) f09[k] = eqArr(v, DECL_ORDER) ? 'enum_order_declaration' : 'enum_order_scalar_ord';
  pySuiteCache = { f06: p.f06, f07: p.f07, f08: p.f08, f09, f08OrderOk: p.f08OrderOk };
  return pySuiteCache;
}

const f06Key = (l: UnionVariantLayout, o: boolean, n: boolean): string =>
  `${l === 'layout_named' ? 'named' : 'pos'}_${n ? 'nest_' : ''}${o ? 'other' : 'main'}`;
const pickChooseKey = (elig: boolean, hasW: boolean, wOk: boolean): string =>
  hasW ? (!elig || !wOk ? (elig ? 'inv_nonempty' : 'inv_empty') : 'pres') : elig ? 'sel' : 'dis';

export function liveTsF06NamedUnionQuery(layout: UnionVariantLayout, isOther: boolean, isNested: boolean): boolean {
  return runTsSuite().f06[f06Key(layout, isOther, isNested)] === true;
}
export function livePyF06NamedUnionQuery(layout: UnionVariantLayout, isOther: boolean, isNested: boolean): boolean {
  return runPySuite().f06[f06Key(layout, isOther, isNested)] === true;
}
export function livePyF07EnumSetAlgebra(op: SetAlgebraOp, shape: SetOperandShape): boolean {
  const sfx =
    shape === 'set_shape_empty'
      ? 'empty'
      : shape === 'set_shape_equal'
        ? 'equal'
        : shape === 'set_shape_overlapping'
          ? 'overlap'
          : 'disjoint';
  return runPySuite().f07[`${op === 'set_op_intersect' ? 'inter' : 'diff'}_${sfx}`] === true;
}
export function liveTsF08ChooseStore(elig: boolean, hasW: boolean, wOk: boolean, dom: boolean): ChooseOutcome {
  return !dom ? probeUnboundChoose().ts : runTsSuite().f08[pickChooseKey(elig, hasW, wOk)]!;
}
export function livePyF08ChooseStore(elig: boolean, hasW: boolean, wOk: boolean, dom: boolean): ChooseOutcome {
  return !dom ? probeUnboundChoose().py : runPySuite().f08[pickChooseKey(elig, hasW, wOk)]!;
}
export function liveTsF09EnumSetOrder(viaToSet: boolean, hasDups: boolean, isRev: boolean, isSubOrAlias: boolean): EnumSetOrderBasis {
  return runTsSuite().f09[f09ComboKey(viaToSet, hasDups, isRev, isSubOrAlias)]!;
}
export function livePyF09EnumSetOrder(viaToSet: boolean, hasDups: boolean, isRev: boolean, isSubOrAlias: boolean): EnumSetOrderBasis {
  return runPySuite().f09[f09ComboKey(viaToSet, hasDups, isRev, isSubOrAlias)]!;
}
export function liveF06UnionMatchStore(layout: UnionVariantLayout, isOther: boolean, isNested: boolean): boolean {
  const expectedMode = layout === 'layout_named' ? 'access_by_field_name' : 'access_by_positional_args';
  return (
    f06Tx.unionPatterns.some(p => p.accessMode === expectedMode && p.isNested === isNested) &&
    liveTsF06NamedUnionQuery(layout, isOther, isNested) &&
    livePyF06NamedUnionQuery(layout, isOther, isNested)
  );
}
export function liveF08ChooseSemantics(elig: boolean, hasW: boolean, wOk: boolean, dom: boolean): ChooseOutcome {
  if (!dom) return probeUnboundChoose().core;
  const f08Area = f08Prog.areas.get('f08_t5')!;
  const act = f08Area.callables.get('pick_pos')!;
  const s0 = createRuntimeInitialState(f08Area, f08Prog);
  if ('error' in s0) throw new Error(s0.error.message);
  const cands = {
    kind: 'set' as const,
    elements: elig
      ? [
          { kind: 'int' as const, value: 5n },
          { kind: 'int' as const, value: 1n },
          { kind: 'int' as const, value: 2n },
        ]
      : [],
  };
  const witnesses = hasW ? new Map([['x', { kind: 'int' as const, value: wOk ? 2n : 99n }]]) : undefined;
  const res = runRuntimeAction(act as Extract<typeof act, { kind: 'action' }>, [cands], s0.state, f08Area, f08Prog, witnesses);
  const core: ChooseOutcome =
    res.status === 'ok'
      ? hasW && res.value.kind === 'int' && res.value.value === 2n
        ? 'choose_preserved_witness'
        : res.value.kind === 'int' && res.value.value === 1n
          ? 'choose_selected_canonical'
          : 'choose_reject_invalid_witness'
      : (res.status === 'disabled' && res.detail.toLowerCase().includes('witness')) ||
          (res.status === 'error' && res.message.toLowerCase().includes('witness'))
        ? 'choose_reject_invalid_witness'
        : 'choose_disabled_no_write';
  const ts = liveTsF08ChooseStore(elig, hasW, wOk, dom);
  const py = livePyF08ChooseStore(elig, hasW, wOk, dom);
  if (core !== ts || core !== py) throw new Error(`F08 divergence: core=${core}, ts=${ts}, py=${py}`);
  return core;
}
export function liveF08ChooseCanonicalOrder(isKeyedEntity: boolean): ChooseOrderBasis {
  if (!runTsSuite().f08OrderOk || !runPySuite().f08OrderOk) throw new Error('F08 canonical order failed');
  const match = f08Tx.chooses.find(c => (c.orderBasis === 'order_canonical_entity_key') === isKeyedEntity);
  if (!match) throw new Error(`Missing ChoosePlan for isKeyedEntity=${isKeyedEntity}`);
  return match.orderBasis;
}
export function liveF09EnumSetOrder(source: EnumSetSourceKind): EnumSetOrderBasis {
  const k =
    source === 'src_direct_literal'
      ? 'dir_pri_u_f'
      : source === 'src_to_list_to_set'
        ? 'conv_pri_u_f'
        : source === 'src_duplicate_input'
          ? 'conv_pri_d_f'
          : source === 'src_type_alias'
            ? 'conv_alias_d_r'
            : source === 'src_subset_enum'
              ? 'conv_sub_d_r'
              : 'conv_pri_u_r';
  const ts = runTsSuite().f09[k]!,
    py = runPySuite().f09[k]!;
  const planOk =
    f09Tx.setOrderBasisFor({ kind: 'enum', area: 'f09_t5', name: 'Priority', members: [...DECL_ORDER] }) === 'enum_order_declaration';
  return planOk && ts === 'enum_order_declaration' && py === 'enum_order_declaration' ? 'enum_order_declaration' : 'enum_order_scalar_ord';
}
