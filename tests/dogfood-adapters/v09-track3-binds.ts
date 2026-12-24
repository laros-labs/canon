import { checkProgram, EmitterRegistry, emitProgram, lowerProgram, parse } from '../../src/core/index.ts';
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

function firstQueryAccessPath(src: string) {
  const res = checkInline(src, 'sp.canon');
  if (res.program === null) return null;
  const irArea = lowerProgram(res.program).areas.get('sp');
  const q = irArea?.queries[0];
  if (!q?.returnExpr || (q.returnExpr.kind !== 'list_comp' && q.returnExpr.kind !== 'set_comp')) return null;
  return q.returnExpr.resolvedAccessPath ?? null;
}

export function liveV09Track3Case(c: string): boolean {
  switch (c) {
    case 'key_eq_by_key':
      return (
        firstQueryAccessPath(`canon 0.9\narea sp\nentity It { key id: String }\npub query q(k: String) -> Set<It> because "lookup by key" { return { x for x in instances(It) where x.id == k } }`)?.kind ===
        'by_key'
      );
    case 'key_in_by_keys':
      return (
        firstQueryAccessPath(`canon 0.9\narea sp\nentity It { key id: String }\npub query q(ks: Set<String>) -> Set<It> because "lookup by keys" { return { x for x in instances(It) where x.id in ks } }`)?.kind ===
        'by_keys'
      );
    case 'col0_range_covered': {
      const src = `canon 0.9\narea sp\nentity It { key id: String\n static ts: Int\n index by_ts(ts) }\npub query q(lo: Int) -> Set<It> because "range query on col 0" { return { x for x in instances(It) where x.ts >= lo } }`;
      const res = checkInline(src, 'sp.canon');
      return !res.diagnostics.some(d => d.code === 'E426') && firstQueryAccessPath(src)?.kind === 'by_index';
    }
    case 'double_in_rejected': {
      const src = `canon 0.9\narea sp\nentity It { key id: String\n static a: String\n static b: String\n index by_ab(a, b) }\npub query q(xs: Set<String>, ys: Set<String>) -> Set<It> because "double in rejected in prefix" { return { x for x in instances(It) where x.a in xs and x.b in ys } }`;
      const ap = firstQueryAccessPath(src);
      return ap?.kind === 'by_index' && ap.inField?.field === 'a' && ap.residualFilter !== undefined;
    }
    case 'scan_all_w431': {
      const src = `canon 0.9\narea sp\nentity It { key id: String }\npub query q() -> Set<It> because "explicit scan all" { return scan_all(It) }`;
      const diags = checkInline(src, 'sp.canon').diagnostics;
      return !diags.some(d => d.code === 'E426') && diags.some(d => d.code === 'W431');
    }
    case 'acyclic_zero_e425':
      return checkInline(`canon 0.9\narea sp\nentity It { key id: String\n var p: It? = none\n acyclic p (max_hops: 0) }`).diagnostics.some(d => d.code === 'E425');
    case 'acyclic_1025_e425':
      return checkInline(`canon 0.9\narea sp\nentity It { key id: String\n var p: It? = none\n acyclic p (max_hops: 1025) }`).diagnostics.some(d => d.code === 'E425');
    case 'next_seq_in_ghost_e320':
      return checkInline(`canon 0.9\narea sp\nstate { var c: Int = 0\n ghost var g: Int = 0 }\naction a() -> Unit because "next_seq inside ghost block" { ghost { state.g := next_seq(state.c) } }`).diagnostics.some(d => d.code === 'E320');
    case 'next_seq_in_rule_e424':
      return checkInline(`canon 0.9\narea sp\nstate { var c: Int = 0 }\nrule r() -> Int because "next_seq inside pure rule" = next_seq(state.c)`).diagnostics.some(d => d.code === 'E424');
    default:
      return false;
  }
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

export function liveTsStoreParityCase(c: string): boolean {
  const reg = new EmitterRegistry().register(tsStoreEmitter);
  const program = storeGhostProgram(c === 'ghost_witness_required', false);
  const opts = c === 'metior_decimal_runtime' ? { 'ts-store': { codegen: { pub_only: true, areas: {}, imports: {}, decimal_runtime: 'metior' } } } : undefined;
  const out = emitProgram(program, { registry: reg, targets: ['ts-store'], ...(opts ? { targetOptions: opts } : {}) });
  const files = out[0]?.files ?? [];
  const storeFile = files.find(f => f.path.includes('items.store.canon.ts'))?.content ?? '';
  const hooksFile = files.find(f => f.path.includes('items.adapter-hooks.canon.ts'))?.content ?? '';
  const rtFile = files.find(f => f.path.includes('_store_runtime.canon.ts'))?.content ?? '';
  switch (c) {
    case 'ghost_witness_required':
      return hooksFile.includes('readonly ghostWitnesses:') && !storeFile.includes('seen');
    case 'ghost_witness_omitted':
      return !hooksFile.includes('ghostWitnesses');
    case 'reads_dep_read_only':
      return storeFile.includes('getTenancyTenantByKey') && !storeFile.includes('createTenancyTenant') && !storeFile.includes('deleteTenancyTenant');
    case 'metior_decimal_runtime':
      return storeFile.includes('@laros/metior/decimal') || rtFile.includes('@laros/metior/decimal');
    default:
      return false;
  }
}

export function livePyStoreParityCase(c: string): boolean {
  const reg = new EmitterRegistry().register(pythonStoreEmitter);
  const program = storeGhostProgram(c === 'ghost_witness_required', false);
  const out = emitProgram(program, { registry: reg, targets: ['py-store'] });
  const files = out[0]?.files ?? [];
  const storeFile = files.find(f => f.path.includes('items_store_canon.py'))?.content ?? '';
  const hooksFile = files.find(f => f.path.includes('items_adapter_hooks_canon.py'))?.content ?? '';
  switch (c) {
    case 'ghost_witness_required':
      return hooksFile.includes('ghost_witnesses: Callable[[Any], Any]') && !storeFile.includes('seen');
    case 'ghost_witness_omitted':
      return !hooksFile.includes('ghost_witnesses: Callable[[Any], Any]');
    case 'reads_dep_read_only':
      return storeFile.includes('get_tenancy_tenant_by_key') && !storeFile.includes('create_tenancy_tenant') && !storeFile.includes('delete_tenancy_tenant');
    default:
      return false;
  }
}
