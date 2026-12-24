import { checkProgram, EmitterRegistry, emitProgram, parse } from '../../src/core/index.ts';
import { pythonStoreEmitter } from '../../src/targets/python/store-emitter.ts';
import { tsStoreEmitter } from '../../src/targets/ts/store-emitter.ts';
import { checkInline } from './v09-track2-binds.ts';

function checkMulti(files: readonly { readonly file: string; readonly src: string }[]) {
  const units = files.map(f => {
    const p = parse(f.src, f.file, { checkFileName: false });
    return { file: f.file, ast: p.ast!, diags: p.diagnostics };
  });
  const checked = checkProgram(units.map(u => ({ file: u.file, ast: u.ast })));
  return { program: checked.program, diagnostics: [...units.flatMap(u => u.diags), ...checked.diagnostics] };
}

const acyclicCache = new Map<string, boolean>();
export function liveAcyclicMaxHopsValid(hops: bigint | number): boolean {
  const key = String(hops);
  const cached = acyclicCache.get(key);
  if (cached !== undefined) return cached;
  const ok = !checkInline(
    `canon 0.9\narea sp\nentity It { key id: String\n var p: It? = none\n acyclic p (max_hops: ${hops}) }`,
  ).diagnostics.some(d => d.code === 'E425');
  acyclicCache.set(key, ok);
  return ok;
}

const nextSeqCache = new Map<string, boolean>();
export function liveNextSeqDomainCheck(inGhost: boolean, inRule: boolean): boolean {
  const key = `${inGhost}|${inRule}`;
  const cached = nextSeqCache.get(key);
  if (cached !== undefined) return cached;
  let ok: boolean;
  if (inRule) {
    ok = checkInline(
      `canon 0.9\narea sp\nstate { var c: Int = 0 }\nrule r() -> Int because "next_seq inside pure rule" = next_seq(state.c)`,
    ).diagnostics.some(d => d.code === 'E424');
  } else if (inGhost) {
    ok = checkInline(
      `canon 0.9\narea sp\nstate { var c: Int = 0\n ghost var g: Int = 0 }\naction a() -> Unit because "next_seq inside ghost block" { ghost { state.g := next_seq(state.c) } }`,
    ).diagnostics.some(d => d.code === 'E320');
  } else {
    const diags = checkInline(
      `canon 0.9\narea sp\nstate { var c: Int = 0 }\naction a() -> Unit because "next_seq in runtime effect" { state.c := next_seq(state.c) }`,
    ).diagnostics;
    ok = !diags.some(d => d.code === 'E424' || d.code === 'E320');
  }
  nextSeqCache.set(key, ok);
  return ok;
}

function storeGhostProgram(hasGhostEntity: boolean, hasGhostState: boolean) {
  const ghostEntField = hasGhostEntity ? '\n  ghost var seen: Bool = false' : '';
  const ghostEntInit = hasGhostEntity ? ', seen: false' : '';
  const ghostStateField = hasGhostState ? '\n  ghost var note: Int = 0' : '';
  const stateBlock = ghostStateField ? `state {${ghostStateField}\n}` : '';
  const depSrc = `canon 0.9\narea tenancy\npub entity Tenant { key id: String }\npub action add_tenant(id: String) -> Unit because "create tenant row" { let t = create Tenant { id: id } }`;
  const localSrc = `canon 0.9\narea items\nreads tenancy\nuse tenancy::{Tenant}\n${stateBlock}\nentity Item {\n  key id: String\n  static tenant: Tenant\n  var price: Decimal(10, 2) = 0.00${ghostEntField}\n  index by_tenant(tenant)\n}\npub action put(id: String, t: Tenant, p: Decimal(10, 2)) -> Unit ! String because "create item row" {\n  refuse when exists(x in instances(Item): x.id == id) => "dup"\n  let it = create Item { id: id, tenant: t, price: p${ghostEntInit} }\n}\npub query list_for(t: Tenant) -> List<Item> because "list tenant items" { return [x for x in instances(Item) where x.tenant == t] }`;
  return checkMulti([
    { file: 'tenancy.canon', src: depSrc },
    { file: 'items.canon', src: localSrc },
  ]).program;
}

export function liveTsStoreGhostWitness(hasGhostEntity: boolean, hasGhostState: boolean): boolean {
  const reg = new EmitterRegistry().register(tsStoreEmitter);
  const program = storeGhostProgram(hasGhostEntity, hasGhostState);
  const out = emitProgram(program, { registry: reg, targets: ['ts-store'] });
  const hooksFile = out[0]?.files.find(f => f.path.includes('items.adapter-hooks.canon.ts'))?.content ?? '';
  return hooksFile.includes('readonly ghostWitnesses:');
}

export function livePyStoreGhostWitness(hasGhostEntity: boolean, hasGhostState: boolean): boolean {
  const reg = new EmitterRegistry().register(pythonStoreEmitter);
  const program = storeGhostProgram(hasGhostEntity, hasGhostState);
  const out = emitProgram(program, { registry: reg, targets: ['py-store'] });
  const hooksFile = out[0]?.files.find(f => f.path.includes('items_adapter_hooks_canon.py'))?.content ?? '';
  return hooksFile.includes('ghost_witnesses: Callable[[Any], Any]');
}

function standaloneStoreProgram() {
  const src = `canon 0.9\narea items\nentity Item {\n  key id: String\n  var price: Decimal(10, 2) = 0.00\n}\npub action put(id: String, p: Decimal(10, 2)) -> Unit ! String because "create item row" {\n  refuse when exists(x in instances(Item): x.id == id) => "dup"\n  let it = create Item { id: id, price: p }\n}\npub query get_one(id: String) -> List<Item> because "get item" { return [x for x in instances(Item) where x.id == id] }`;
  return checkInline(src, 'items.canon').program;
}

const tsStoreCfgCache = new Map<string, boolean>();
export function liveTsStoreConfigOk(hasReads: boolean, useMetior: boolean): boolean {
  const key = `${hasReads}|${useMetior}`;
  const cached = tsStoreCfgCache.get(key);
  if (cached !== undefined) return cached;
  const reg = new EmitterRegistry().register(tsStoreEmitter);
  const program = hasReads ? storeGhostProgram(false, false) : standaloneStoreProgram();
  if (program === null) return false;
  const opts = useMetior ? { 'ts-store': { codegen: { pub_only: true, areas: {}, imports: {}, decimal_runtime: 'metior' } } } : undefined;
  const out = emitProgram(program, { registry: reg, targets: ['ts-store'], ...(opts ? { targetOptions: opts } : {}) });
  const files = out[0]?.files ?? [];
  const storeFile = files.find(f => f.path.includes('items.store.canon.ts'))?.content ?? '';
  const rtFile = files.find(f => f.path.includes('_store_runtime.canon.ts'))?.content ?? '';
  const readsOk = hasReads
    ? storeFile.includes('getTenancyTenantByKey') &&
      !storeFile.includes('createTenancyTenant') &&
      !storeFile.includes('deleteTenancyTenant')
    : !storeFile.includes('getTenancyTenantByKey');
  const metiorOk = useMetior
    ? storeFile.includes('@laros/metior/decimal') || rtFile.includes('@laros/metior/decimal')
    : !rtFile.includes('@laros/metior/decimal');
  const ok = readsOk && metiorOk;
  tsStoreCfgCache.set(key, ok);
  return ok;
}

const pyStoreCfgCache = new Map<boolean, boolean>();
export function livePyStoreConfigOk(hasReads: boolean): boolean {
  const cached = pyStoreCfgCache.get(hasReads);
  if (cached !== undefined) return cached;
  const reg = new EmitterRegistry().register(pythonStoreEmitter);
  const program = hasReads ? storeGhostProgram(false, false) : standaloneStoreProgram();
  if (program === null) return false;
  const out = emitProgram(program, { registry: reg, targets: ['py-store'] });
  const files = out[0]?.files ?? [];
  const storeFile = files.find(f => f.path.includes('items_store_canon.py'))?.content ?? '';
  const ok = hasReads
    ? storeFile.includes('get_tenancy_tenant_by_key') &&
      !storeFile.includes('create_tenancy_tenant') &&
      !storeFile.includes('delete_tenancy_tenant')
    : !storeFile.includes('get_tenancy_tenant_by_key');
  pyStoreCfgCache.set(hasReads, ok);
  return ok;
}
