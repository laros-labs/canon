import { describe, expect, test } from 'bun:test';
import { checkFile, checkProgram } from '../src/core/checker.ts';
import { format } from '../src/core/formatter.ts';
import { getOrLowerArea, lowerProgram, stripGhostIr } from '../src/core/ir/index.ts';
import { parse } from '../src/core/parser.ts';
import { createRuntimeInitialState } from '../src/core/runtime/state.ts';
import { runRuntimeAction, stepRuntimeQuery } from '../src/core/runtime/step.ts';

function parseAndCheck(source: string, file = 'demo.canon', options?: { readonly skipRuntimeChecks?: boolean }) {
  const parsed = parse(source, file, { checkFileName: false });
  const checked = parsed.ast ? checkFile({ file, ast: parsed.ast }, options) : null;
  const diags = [...parsed.diagnostics, ...(checked?.diagnostics ?? [])];
  return { parsed, checked, diags, codes: diags.map(d => d.code) };
}

function parseAndCheckMany(files: readonly { file: string; source: string }[]) {
  const inputs = files.map(f => ({ file: f.file, parsed: parse(f.source, f.file, { checkFileName: false }) }));
  const parseDiags = inputs.flatMap(i => i.parsed.diagnostics);
  const valid = inputs.filter(i => i.parsed.ast !== null).map(i => ({ file: i.file, ast: i.parsed.ast! }));
  const checked = checkProgram(valid);
  const diags = [...parseDiags, ...checked.diagnostics];
  return { checked, diags, codes: diags.map(d => d.code) };
}

describe('Canon 0.9 Track 3 — Core StorePort, Keys, Indexes, Acyclic, next_seq, for each in', () => {
  test('contextual keywords key/index/unique/acyclic do not break fields named key/index/unique/acyclic', () => {
    const src = `
canon 0.9
area demo
entity Item {
  key id: String
  var index: Int = 0
  var unique: Bool = false
  var acyclic: Bool = false
  var key_label: String = ""
  index by_idx(index)
}
pub action bump(it: Item) -> Unit because "Update field named index." {
  it.index := it.index + 1
  it.unique := true
  it.acyclic := true
}
`;
    const res = parseAndCheck(src, 'demo.canon', { skipRuntimeChecks: true });
    expect(res.diags.filter(d => d.severity === 'error')).toHaveLength(0);
    const formatted = format(res.parsed.ast!);
    expect(formatted).toContain('key id: String');
    expect(formatted).toContain('var index: Int = 0');
    expect(formatted).toContain('index by_idx(index)');
    const reparsed = parse(formatted, 'demo.canon', { checkFileName: false });
    expect(reparsed.diagnostics).toHaveLength(0);
  });

  test('E420 duplicate key, E421 invalid key/index/unique/acyclic declarations, E422 key mutation', () => {
    const dupKey = parseAndCheck(`
canon 0.9
area demo
entity Item {
  key id: String
  key code: String
}
`);
    expect(dupKey.codes).toContain('E420');

    const badKey = parseAndCheck(`
canon 0.9
area demo
entity Item {
  key id: String?
  ghost var tag: String = ""
  index bad_empty()
  index bad_missing(nope)
  unique bad_ghost(tag)
  acyclic ghost_ptr
  ghost var ghost_ptr: Item? = none
}
`);
    expect(badKey.codes.filter(c => c === 'E421').length).toBeGreaterThanOrEqual(5);

    const badTupleKey = parseAndCheck(`
canon 0.9
area demo
entity Item {
  key id: List<Int>
}
`);
    expect(badTupleKey.codes).toContain('E421');

    const goodCompositeKey = parseAndCheck(`
canon 0.9
area demo
entity Pair {
  key pk: (String, Int)
}
`);
    expect(goodCompositeKey.diags.filter(d => d.severity === 'error')).toHaveLength(0);

    const mutKey = parseAndCheck(`
canon 0.9
area demo
entity Item {
  key id: String
}
pub action rename(it: Item, next_id: String) -> Unit because "Mutate immutable key." {
  it.id := next_id
}
`);
    expect(mutKey.codes).toContain('E422');
  });

  test('E425 acyclic non-self-option field and max_hops bounds 1..1024', () => {
    const badType = parseAndCheck(`
canon 0.9
area demo
entity Item {
  key id: String
  var parent: String? = none
  acyclic parent
}
`);
    expect(badType.codes).toContain('E425');

    const zeroHops = parseAndCheck(`
canon 0.9
area demo
entity Item {
  key id: String
  var merged_into: Item? = none
  acyclic merged_into (max_hops: 0)
}
`);
    expect(zeroHops.codes).toContain('E425');

    const negHops = parseAndCheck(`
canon 0.9
area demo
entity Item {
  key id: String
  var merged_into: Item? = none
  acyclic merged_into (max_hops: -2)
}
`);
    expect(negHops.codes).toContain('E425');

    const hugeHops = parseAndCheck(`
canon 0.9
area demo
entity Item {
  key id: String
  var merged_into: Item? = none
  acyclic merged_into (max_hops: 1025)
}
`);
    expect(hugeHops.codes).toContain('E425');

    const okHops = parseAndCheck(`
canon 0.9
area demo
entity Item {
  key id: String
  var merged_into: Item? = none
  acyclic merged_into (max_hops: 1024)
}
`);
    expect(okHops.diags.filter(d => d.severity === 'error')).toHaveLength(0);
  });

  test('E423 StorePort eligibility on unkeyed entity touched by keyed area pub code', () => {
    const src = `
canon 0.9
area demo
entity Keyed {
  key id: String
}
entity Unkeyed {
  var name: String = ""
}
pub query fetch_unkeyed(u: Unkeyed) -> String because "Touches unkeyed entity." {
  return u.name
}
`;
    const res = parseAndCheck(src);
    expect(res.codes).toContain('E423');
  });

  test('E426 unindexed scans, W431 scan_all, allowed in invariant/law/ghost, and ResolvedAccessPath plans', () => {
    const src = `
canon 0.9
area demo
entity Item {
  key id: String
  tenant: String
  group_id: String
  seq: Int
  var note: String = ""
  index by_group(tenant, group_id, seq)
  unique by_tg(tenant, group_id)
  index by_bucket(note, seq)
}
pub query bare_scan() -> Set<Item> because "Bare unindexed scan." {
  return instances(Item)
}
pub query explicit_scan() -> Set<Item> because "Explicit scan_all opt-in." {
  return scan_all(Item)
}
pub query by_pk(k: String) -> Bool because "Primary key eq." {
  return exists(x in instances(Item): x.id == k)
}
pub query by_pks(ks: Set<String>) -> Set<Item> because "Primary key membership." {
  return { x for x in instances(Item) where x.id in ks }
}
pub query by_unique_tie(t: String, g: String) -> Set<Item> because "unique outranks index." {
  return { x for x in instances(Item) where x.tenant == t and x.group_id == g and x.note == "hi" }
}
pub query by_range(n: String, lo: Int, hi: Int) -> Set<Item> because "eq prefix + range." {
  return { x for x in instances(Item) where x.note == n and x.seq >= lo and x.seq <= hi }
}
pub query by_two_in(ts: Set<String>, gs: Set<String>) -> Set<Item> because "only one in clause consumed in prefix." {
  return { x for x in instances(Item) where x.tenant in ts and x.group_id in gs }
}
pub query by_unindexed_col(s: Int) -> Set<Item> because "missing leading index column fails E426." {
  return { x for x in instances(Item) where x.seq == s }
}
invariant unindexed_ok because "Invariants run over full model state." {
  all(x in instances(Item): x.seq >= 0)
}
`;
    const res = parseAndCheck(src);
    const e426Names = res.diags.filter(d => d.code === 'E426');
    const w431 = res.diags.filter(d => d.code === 'W431');
    expect(e426Names.length).toBe(2); // bare_scan and by_unindexed_col
    expect(w431.length).toBe(1); // explicit_scan

    const irArea = getOrLowerArea(res.checked!.program.areaOrder[0]!, res.checked!.program);
    expect(irArea.isStorePort).toBe(true);

    const byPk = irArea.queriesByName.get('by_pk')!.returnExpr!;
    expect(byPk.kind === 'quantified' && byPk.resolvedAccessPath?.kind).toBe('by_key');

    const byPks = irArea.queriesByName.get('by_pks')!.returnExpr!;
    expect(byPks.kind === 'set_comp' && byPks.resolvedAccessPath?.kind).toBe('by_keys');

    const byTwoIn = irArea.queriesByName.get('by_two_in')!.returnExpr!;
    expect(byTwoIn.kind === 'set_comp' && byTwoIn.resolvedAccessPath?.kind).toBe('by_index');
    if (byTwoIn.kind === 'set_comp' && byTwoIn.resolvedAccessPath?.kind === 'by_index') {
      expect(byTwoIn.resolvedAccessPath.inField?.field).toBe('tenant');
      expect(byTwoIn.resolvedAccessPath.residualFilter).toBeDefined();
    }

    const byUnique = irArea.queriesByName.get('by_unique_tie')!.returnExpr!;
    expect(byUnique.kind === 'set_comp' && byUnique.resolvedAccessPath?.kind).toBe('by_index');
    if (byUnique.kind === 'set_comp' && byUnique.resolvedAccessPath?.kind === 'by_index') {
      expect(byUnique.resolvedAccessPath.indexName).toBe('by_tg');
      expect(byUnique.resolvedAccessPath.isUnique).toBe(true);
      expect(byUnique.resolvedAccessPath.residualFilter).toBeDefined();
    }

    const byRange = irArea.queriesByName.get('by_range')!.returnExpr!;
    expect(byRange.kind === 'set_comp' && byRange.resolvedAccessPath?.kind).toBe('by_index');
    if (byRange.kind === 'set_comp' && byRange.resolvedAccessPath?.kind === 'by_index') {
      expect(byRange.resolvedAccessPath.indexName).toBe('by_bucket');
      expect(byRange.resolvedAccessPath.rangeField?.field).toBe('seq');
      expect(byRange.resolvedAccessPath.rangeField?.lower?.op).toBe('>=');
      expect(byRange.resolvedAccessPath.rangeField?.upper?.op).toBe('<=');
    }

    const explicitScan = irArea.queriesByName.get('explicit_scan')!.returnExpr!;
    expect(explicitScan.kind === 'builtin' && explicitScan.resolvedAccessPath?.kind).toBe('scan_all');
  });

  test('E424 next_seq validation, E215 with explicit assign, E320 in ghost, multi-alloc and rollback on refuse', () => {
    const badContexts = parseAndCheck(`
canon 0.9
area demo
state {
  var c: Int = 1
  static s: Int = 1
  ghost var g: Int = 1
  var label: String = ""
}
rule in_rule() -> Int because "Illegal in rule." { next_seq(state.c) }
pub query in_query() -> Int because "Illegal in query." { return next_seq(state.c) }
pub action bad_targets() -> Unit because "Bad targets." {
  state.c := next_seq(state.s) + next_seq(state.g) + next_seq(state.label)
}
pub action bad_lambda(xs: List<Int>) -> List<Int> because "Illegal in combinator lambda." {
  return list_map(xs, fn(x) => next_seq(state.c))
}
`);
    expect(badContexts.codes.filter(c => c === 'E424').length).toBeGreaterThanOrEqual(5);

    const dupAssign = parseAndCheck(`
canon 0.9
area demo
state {
  var c: Int = 1
}
entity Item {
  key id: String
  var seq: Int = 0
}
pub action clash(it: Item) -> Unit because "Clashes next_seq with explicit assign." {
  it.seq := next_seq(state.c)
  state.c := 99
}
`);
    expect(dupAssign.codes).toContain('E215');

    const ghostSeq = parseAndCheck(`
canon 0.9
area demo
state {
  var c: Int = 1
  ghost var last: Int = 0
}
pub action bad_ghost() -> Unit because "Mutates runtime counter inside ghost." {
  ghost {
    state.last := next_seq(state.c)
  }
}
`);
    expect(ghostSeq.codes).toContain('E320');

    const okSrc = `
canon 0.9
area demo
state {
  var c: Int = 10
}
entity Item {
  key id: String
  var seq: Int = 0
}
pub action make_pair(a: String, b: String, abort: Bool) -> Result<(Int, Int), String> ! String
  because "Allocates sequential numbers and rolls back on refuse."
{
  let s1 = next_seq(state.c)
  let s2 = next_seq(state.c)
  refuse when abort => "aborted"
  let i1 = create Item { id: a, seq: s1 }
  let i2 = create Item { id: b, seq: s2 }
  return ok((i1.seq, i2.seq))
}
`;
    const okRes = parseAndCheck(okSrc);
    expect(okRes.diags.filter(d => d.severity === 'error')).toHaveLength(0);
    const area = okRes.checked!.program.areaOrder[0]!;
    const prog = okRes.checked!.program;
    const init = createRuntimeInitialState(area, prog);
    expect('state' in init).toBe(true);
    if (!('state' in init)) return;
    const act = area.callables.get('make_pair')!;
    if (act.kind !== 'action') return;

    const refused = runRuntimeAction(
      act,
      [
        { kind: 'string', value: 'a' },
        { kind: 'string', value: 'b' },
        { kind: 'bool', value: true },
      ],
      init.state,
      area,
      prog,
    );
    expect(refused.status).toBe('refused');
    if (refused.status === 'refused') {
      expect(refused.nextState.state.get('c')).toEqual({ kind: 'int', value: 10n });
    }

    const applied = runRuntimeAction(
      act,
      [
        { kind: 'string', value: 'a' },
        { kind: 'string', value: 'b' },
        { kind: 'bool', value: false },
      ],
      init.state,
      area,
      prog,
    );
    expect(applied.status).toBe('ok');
    if (applied.status === 'ok') {
      expect(applied.nextState.state.get('c')).toEqual({ kind: 'int', value: 12n });
      expect(applied.value).toEqual({
        kind: 'result',
        ok: true,
        value: {
          kind: 'tuple',
          elements: [
            { kind: 'int', value: 10n },
            { kind: 'int', value: 11n },
          ],
        },
      });
    }
  });

  test('for each s in list: formatting, ghost stripping, runtime execution, and duplicate-write detection', () => {
    const src = `
canon 0.9
area demo
entity Item {
  key id: String
  var locked: Bool = false
  ghost var seen: Bool = false
}
pub action lock_all(items: List<Item>) -> Unit because "Locks each survivor in order." {
  for each s in items {
    s.locked := true
    ghost {
      s.seen := true
    }
  }
}
`;
    const res = parseAndCheck(src);
    expect(res.diags.filter(d => d.severity === 'error')).toHaveLength(0);
    const fmt = format(res.parsed.ast!);
    expect(fmt).toContain('for each s in items {');

    const stripped = stripGhostIr(lowerProgram(res.checked!.program));
    const actIr = stripped.areaOrder[0]!.actions.find(a => a.name === 'lock_all')!;
    expect(actIr.effects.length).toBe(1);
    expect(actIr.effects[0]!.kind).toBe('for_each_in');
    if (actIr.effects[0]!.kind === 'for_each_in') {
      expect(actIr.effects[0]!.effects.length).toBe(1); // ghost block stripped
    }

    const area = res.checked!.program.areaOrder[0]!;
    const prog = res.checked!.program;
    const init = createRuntimeInitialState(area, prog);
    expect('state' in init).toBe(true);
    if (!('state' in init)) return;
    init.state.entities.get('Item')!.live.set(
      1,
      new Map([
        ['id', { kind: 'string', value: 'a' }],
        ['locked', { kind: 'bool', value: false }],
        ['seen', { kind: 'bool', value: false }],
      ]),
    );
    const act = area.callables.get('lock_all')!;
    if (act.kind !== 'action') return;
    const dup = runRuntimeAction(
      act,
      [
        {
          kind: 'list',
          elements: [
            { kind: 'handle', entityKind: 'Item', id: 1 },
            { kind: 'handle', entityKind: 'Item', id: 1 },
          ],
        },
      ],
      init.state,
      area,
      prog,
    );
    expect(dup.status).toBe('error');
    if (dup.status === 'error') expect(dup.code).toBe('duplicate_write');
  });

  test('E427 non-acyclic terminal, implicit cycle/max_hops invariant, and defensive none on terminal', () => {
    const badTerm = parseAndCheck(`
canon 0.9
area demo
entity Node {
  key id: String
  var next_node: Node? = none
}
pub query end_of(n: Node) -> Node? because "Missing acyclic marker." {
  return terminal(x in n: x.next_node)
}
`);
    expect(badTerm.codes).toContain('E427');

    const okSrc = `
canon 0.9
area demo
entity Node bound 6 {
  key id: String
  var merged_into: Node? = none
  acyclic merged_into (max_hops: 2)
}
pub action link(a: Node, b: Node) -> Unit because "Link node." {
  a.merged_into := some(b)
}
pub query root_of(n: Node) -> Node? because "Follow acyclic merged_into." {
  return terminal(x in n: x.merged_into)
}
`;
    const res = parseAndCheck(okSrc);
    expect(res.diags.filter(d => d.severity === 'error')).toHaveLength(0);
    const area = res.checked!.program.areaOrder[0]!;
    const prog = res.checked!.program;
    const init = createRuntimeInitialState(area, prog);
    expect('state' in init).toBe(true);
    if (!('state' in init)) return;
    const pool = init.state.entities.get('Node')!;
    pool.live.set(
      1,
      new Map([
        ['id', { kind: 'string', value: 'n1' }],
        ['merged_into', { kind: 'option', value: { kind: 'handle', entityKind: 'Node', id: 2 } }],
      ]),
    );
    pool.live.set(
      2,
      new Map([
        ['id', { kind: 'string', value: 'n2' }],
        ['merged_into', { kind: 'option', value: { kind: 'handle', entityKind: 'Node', id: 3 } }],
      ]),
    );
    pool.live.set(
      3,
      new Map([
        ['id', { kind: 'string', value: 'n3' }],
        ['merged_into', { kind: 'option', value: null }],
      ]),
    );
    pool.live.set(
      4,
      new Map([
        ['id', { kind: 'string', value: 'n4' }],
        ['merged_into', { kind: 'option', value: { kind: 'handle', entityKind: 'Node', id: 1 } }],
      ]),
    );
    const q = area.callables.get('root_of')!;
    if (q.kind !== 'query') return;

    // 2 hops -> ok (n3)
    const ok2 = stepRuntimeQuery(q, [{ kind: 'handle', entityKind: 'Node', id: 1 }], init.state, area, prog);
    expect(ok2.status).toBe('ok');
    if (ok2.status === 'ok') expect(ok2.value).toEqual({ kind: 'option', value: { kind: 'handle', entityKind: 'Node', id: 3 } });

    // 3 hops (> max_hops: 2) -> defensive none
    const over = stepRuntimeQuery(q, [{ kind: 'handle', entityKind: 'Node', id: 4 }], init.state, area, prog);
    expect(over.status).toBe('ok');
    if (over.status === 'ok') expect(over.value).toEqual({ kind: 'option', value: null });

    // Action creating cycle fails implicit invariant E407
    const linkAct = area.callables.get('link')!;
    if (linkAct.kind !== 'action') return;
    const cyc = runRuntimeAction(
      linkAct,
      [
        { kind: 'handle', entityKind: 'Node', id: 3 },
        { kind: 'handle', entityKind: 'Node', id: 1 },
      ],
      init.state,
      area,
      prog,
    );
    expect(cyc.status).toBe('error');
    if (cyc.status === 'error') expect(cyc.code).toBe('E407');
  });

  test('to_list(Set<KeyedEntity>) is allowed in pub code and sorted deterministically by key', () => {
    const src = `
canon 0.9
area demo
entity Item {
  key code: String
  tenant: String
  index by_tenant(tenant)
}
pub query sorted_items(t: String) -> List<Item> because "Returns keyed entities sorted by key." {
  return to_list({ x for x in instances(Item) where x.tenant == t })
}
`;
    const res = parseAndCheck(src);
    expect(res.codes).not.toContain('E327');
    expect(res.diags.filter(d => d.severity === 'error')).toHaveLength(0);
    const area = res.checked!.program.areaOrder[0]!;
    const prog = res.checked!.program;
    const init = createRuntimeInitialState(area, prog);
    expect('state' in init).toBe(true);
    if (!('state' in init)) return;
    const pool = init.state.entities.get('Item')!;
    pool.live.set(
      1,
      new Map([
        ['code', { kind: 'string', value: 'z' }],
        ['tenant', { kind: 'string', value: 't1' }],
      ]),
    );
    pool.live.set(
      2,
      new Map([
        ['code', { kind: 'string', value: 'a' }],
        ['tenant', { kind: 'string', value: 't1' }],
      ]),
    );
    pool.live.set(
      3,
      new Map([
        ['code', { kind: 'string', value: 'm' }],
        ['tenant', { kind: 'string', value: 't1' }],
      ]),
    );
    const q = area.callables.get('sorted_items')!;
    if (q.kind !== 'query') return;
    const out = stepRuntimeQuery(q, [{ kind: 'string', value: 't1' }], init.state, area, prog);
    expect(out.status).toBe('ok');
    if (out.status === 'ok' && out.value.kind === 'list') {
      expect(out.value.elements).toEqual([
        { kind: 'handle', entityKind: 'Item', id: 2 },
        { kind: 'handle', entityKind: 'Item', id: 3 },
        { kind: 'handle', entityKind: 'Item', id: 1 },
      ]);
    }
  });

  test('fragment area merging happens before store-plan checks', () => {
    const res = parseAndCheckMany([
      {
        file: 'app.canon',
        source: `
canon 0.9
area app
entity Record {
  key id: String
  tenant: String
  index by_tenant(tenant)
}
`,
      },
      {
        file: 'app_frag.canon',
        source: `
canon 0.9
fragment area app
pub query bad_frag_scan() -> Set<Record> because "Unindexed scan in fragment." {
  return instances(Record)
}
`,
      },
    ]);
    expect(res.codes).toContain('E426');
  });

  test('end-to-end record_locking scenario with cross-area reads/use, key, index, acyclic, ghost, next_seq, terminal, to_list(to_set(...)), and for each s in survivors', () => {
    const res = parseAndCheckMany([
      {
        file: 'records.canon',
        source: `
canon 0.9
area records
entity Rec bound 6 {
  key id: String
  tenant: String
  group_id: String
  var merged_into: Rec? = none
  var locked: Bool = false
  var lock_seq: Int = 0
  ghost var audit_tag: String = ""
  index by_group(tenant, group_id)
  acyclic merged_into (max_hops: 16)
}
state {
  var next_lock: Int = 1
}
pub action lock_group(t: String, g: String) -> List<Rec>
  because "Resolves acyclic merges, deduplicates survivors, allocates sequence numbers, and locks them."
{
  let members = { r for r in instances(Rec) where r.tenant == t and r.group_id == g }
  let survivors = to_list(to_set(list_map(to_list(members), fn(r) => match terminal(x in r: x.merged_into) {
    | some(let root) => root
    | none => r
  })))
  for each s in survivors {
    s.locked := true
    s.lock_seq := next_seq(state.next_lock)
    ghost {
      s.audit_tag := "locked"
    }
  }
  return survivors
}
`,
      },
      {
        file: 'reports.canon',
        source: `
canon 0.9
area reports
  reads records
  use records::Rec
entity Report {
  key id: String
}
pub query find_rec(k: String) -> Bool because "Key lookup across reads boundary." {
  return exists(r in instances(records::Rec): r.id == k)
}
`,
      },
    ]);
    expect(res.diags.filter(d => d.severity === 'error')).toHaveLength(0);
    const recordsArea = res.checked!.program.areas.get('records')!;
    const prog = res.checked!.program;
    const init = createRuntimeInitialState(recordsArea, prog);
    expect('state' in init).toBe(true);
    if (!('state' in init)) return;
    const pool = init.state.entities.get('Rec')!;
    pool.live.set(
      1,
      new Map([
        ['id', { kind: 'string', value: 'b' }],
        ['tenant', { kind: 'string', value: 't1' }],
        ['group_id', { kind: 'string', value: 'g1' }],
        ['merged_into', { kind: 'option', value: { kind: 'handle', entityKind: 'Rec', id: 2 } }],
        ['locked', { kind: 'bool', value: false }],
        ['lock_seq', { kind: 'int', value: 0n }],
        ['audit_tag', { kind: 'string', value: '' }],
      ]),
    );
    pool.live.set(
      2,
      new Map([
        ['id', { kind: 'string', value: 'a' }],
        ['tenant', { kind: 'string', value: 't1' }],
        ['group_id', { kind: 'string', value: 'g1' }],
        ['merged_into', { kind: 'option', value: null }],
        ['locked', { kind: 'bool', value: false }],
        ['lock_seq', { kind: 'int', value: 0n }],
        ['audit_tag', { kind: 'string', value: '' }],
      ]),
    );
    pool.live.set(
      3,
      new Map([
        ['id', { kind: 'string', value: 'c' }],
        ['tenant', { kind: 'string', value: 't1' }],
        ['group_id', { kind: 'string', value: 'g1' }],
        ['merged_into', { kind: 'option', value: null }],
        ['locked', { kind: 'bool', value: false }],
        ['lock_seq', { kind: 'int', value: 0n }],
        ['audit_tag', { kind: 'string', value: '' }],
      ]),
    );
    const act = recordsArea.callables.get('lock_group')!;
    if (act.kind !== 'action') return;
    const out = runRuntimeAction(
      act,
      [
        { kind: 'string', value: 't1' },
        { kind: 'string', value: 'g1' },
      ],
      init.state,
      recordsArea,
      prog,
    );
    expect(out.status).toBe('ok');
    if (out.status === 'ok') {
      expect(out.value).toEqual({
        kind: 'list',
        elements: [
          { kind: 'handle', entityKind: 'Rec', id: 2 },
          { kind: 'handle', entityKind: 'Rec', id: 3 },
        ],
      });
      expect(out.nextState.state.get('next_lock')).toEqual({ kind: 'int', value: 3n });
      expect(out.nextState.entities.get('Rec')!.live.get(2)!.get('lock_seq')).toEqual({ kind: 'int', value: 1n });
      expect(out.nextState.entities.get('Rec')!.live.get(3)!.get('lock_seq')).toEqual({ kind: 'int', value: 2n });
      expect(out.nextState.entities.get('Rec')!.live.get(1)!.get('locked')).toEqual({ kind: 'bool', value: false });
    }
  });

  test('review regressions: pub rule E423/E426/E427, map_of comp, contiguous eqPrefix, non-keyed acyclic max_hops, next_seq E215/E320 gaps', () => {
    const pubRuleRes = parseAndCheck(`
canon 0.9
area demo
entity Keyed {
  key id: String
  var next_k: Keyed? = none
}
entity Unkeyed {
  var v: Int = 0
}
pub rule bad_scan() -> Set<Keyed> because "Unindexed scan in pub rule." = instances(Keyed)
pub rule bad_term(k: Keyed) -> Keyed? because "Non-acyclic terminal in pub rule." = terminal(x in k: x.next_k)
pub rule bad_unkeyed(u: Unkeyed) -> Int because "Unkeyed entity in pub rule." = u.v
`);
    expect(pubRuleRes.codes).toContain('E426');
    expect(pubRuleRes.codes).toContain('E427');
    expect(pubRuleRes.codes).toContain('E423');

    const mapAndPrefix = parseAndCheck(`
canon 0.9
area demo
entity Item {
  key id: String
  a: String
  b: Int
  v: String
  index by_ab(a, b)
}
pub query map_by_a(av: String) -> Map<String, String> because "Indexed map_of comprehension." {
  return map_of([x.id -> x.v for x in instances(Item) where x.a == av])
}
pub query in_before_eq(as: Set<String>, bv: Int) -> Set<Item> because "eq after in stays in residualFilter." {
  return { x for x in instances(Item) where x.a in as and x.b == bv }
}
`);
    expect(mapAndPrefix.diags.filter(d => d.severity === 'error')).toHaveLength(0);
    const mpIr = getOrLowerArea(mapAndPrefix.checked!.program.areaOrder[0]!, mapAndPrefix.checked!.program);
    const mapExpr = mpIr.queriesByName.get('map_by_a')!.returnExpr!;
    expect(mapExpr.kind === 'map_of' && mapExpr.comp?.resolvedAccessPath?.kind).toBe('by_index');
    const inEqExpr = mpIr.queriesByName.get('in_before_eq')!.returnExpr!;
    expect(inEqExpr.kind === 'set_comp' && inEqExpr.resolvedAccessPath?.kind).toBe('by_index');
    if (inEqExpr.kind === 'set_comp' && inEqExpr.resolvedAccessPath?.kind === 'by_index') {
      expect(inEqExpr.resolvedAccessPath.eqPrefix).toEqual([]);
      expect(inEqExpr.resolvedAccessPath.inField?.field).toBe('a');
      expect(inEqExpr.resolvedAccessPath.residualFilter).toBeDefined();
    }

    const nonKeyedTerm = parseAndCheck(`
canon 0.9
area demo
entity Node bound 6 {
  var parent: Node? = none
  acyclic parent (max_hops: 2)
}
pub query root_of(n: Node) -> Node? because "Caps at declared max_hops in non-keyed area." {
  return terminal(x in n: x.parent)
}
`);
    expect(nonKeyedTerm.diags.filter(d => d.severity === 'error')).toHaveLength(0);
    const nkArea = nonKeyedTerm.checked!.program.areaOrder[0]!;
    const nkProg = nonKeyedTerm.checked!.program;
    const nkInit = createRuntimeInitialState(nkArea, nkProg);
    expect('state' in nkInit).toBe(true);
    if ('state' in nkInit) {
      const pool = nkInit.state.entities.get('Node')!;
      pool.live.set(1, new Map([['parent', { kind: 'option', value: { kind: 'handle', entityKind: 'Node', id: 2 } }]]));
      pool.live.set(2, new Map([['parent', { kind: 'option', value: { kind: 'handle', entityKind: 'Node', id: 3 } }]]));
      pool.live.set(3, new Map([['parent', { kind: 'option', value: { kind: 'handle', entityKind: 'Node', id: 4 } }]]));
      pool.live.set(4, new Map([['parent', { kind: 'option', value: null }]]));
      const q = nkArea.callables.get('root_of')!;
      if (q.kind === 'query') {
        const res = stepRuntimeQuery(q, [{ kind: 'handle', entityKind: 'Node', id: 1 }], nkInit.state, nkArea, nkProg);
        expect(res.status).toBe('ok');
        if (res.status === 'ok') expect(res.value).toEqual({ kind: 'option', value: null });
      }
    }

    const forInClash = parseAndCheck(`
canon 0.9
area demo
state { var c: Int = 1 }
entity Item { key id: String, var v: Int = 0 }
pub action clash_for_in(xs: List<Item>) -> Unit because "Explicit state.c := + next_seq in for each in." {
  state.c := 10
  for each x in xs {
    x.v := next_seq(state.c)
  }
}
`);
    expect(forInClash.codes).toContain('E215');

    const effectClash = parseAndCheck(`
canon 0.9
area demo
state { var c: Int = 1 }
entity Item { key id: String, var v: Int = 0 }
effect alloc_one(x: Item) because "Allocates sequence number." {
  x.v := next_seq(state.c)
}
pub action clash_effect(x: Item) -> Unit because "Explicit state.c := + effect next_seq." {
  state.c := 10
  effect alloc_one(x)
}
`);
    expect(effectClash.codes).toContain('E215');

    const ghostForEachWhere = parseAndCheck(`
canon 0.9
area demo
state { var c: Int = 1 }
entity Item { key id: String, var v: Int = 0, ghost var tag: Int = 0 }
pub action bad_ghost_where() -> Unit because "next_seq inside ghost for each where." {
  ghost {
    for each x: Item where x.v == next_seq(state.c) {
      x.tag := 1
    }
  }
}
`);
    expect(ghostForEachWhere.codes).toContain('E320');
  });
});
