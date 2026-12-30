import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { format, parse } from '../src/core/index.ts';
import { resolveWorkspaceLockRoot } from '../src/cli/lockdir-node.ts';

const ROOT = join(import.meta.dir, '..');
const BIN = join(ROOT, 'src/cli/bin.ts');

function runCanon(cwd: string, args: readonly string[]) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8', timeout: 30000 });
}

describe('0.8.6 TypeScript SpecAdapter wire codecs & default int = "number"', () => {
  test('parses and formats binds adapter ... with { ... } idempotently', () => {
    const src = `canon 1.0

area codec_fmt
  binds adapter mem = "../src/ad.ts"::memAdapter with {
    field_case: "camel",
    int: "bigint",
    option: "undefined",
  }

state {
  count: Int = 0
}
`;
    const parsed = parse(src, 'codec_fmt.canon');
    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.ast).not.toBeNull();
    const formatted = format(parsed.ast!);
    expect(formatted).toBe(src);
    expect(format(parse(formatted, 'codec_fmt.canon').ast!)).toBe(formatted);
  });

  test('TS SpecAdapter honors default int="number", field_case="camel", option="undefined", union variants, bigint opt-in, and rejects float 10.9 with E506', () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-ts-adapter-codec-'));
    try {
      mkdirSync(join(dir, 'specs'), { recursive: true });
      mkdirSync(join(dir, 'src'), { recursive: true });
      writeFileSync(
        join(dir, 'canon.toml'),
        `[project]
specs_dir = "specs"
gen_dir = ".canon-gen"
target = "typescript"

[verification]
fc_runs = 15
fc_max_steps = 8
`,
        'utf8',
      );
      writeFileSync(
        join(dir, 'tsconfig.json'),
        '{"compilerOptions":{"target":"ES2022","module":"ESNext","moduleResolution":"bundler","strict":true}}\n',
        'utf8',
      );
      writeFileSync(
        join(dir, 'src/adapter.ts'),
        `export const camelNumberAdapter = {
  name: 'camel_num',
  async init() {
    return { totalCount: 0, lastNote: undefined as string | undefined };
  },
  async hydrate(w: { state: { total_count: number; last_note: string | undefined } }) {
    return { totalCount: w.state.total_count, lastNote: w.state.last_note };
  },
  async step(
    d: { totalCount: number; lastNote: string | undefined },
    call: { action: 'add_item'; args: { payload: { itemCount: number; optLabel?: string } } },
  ) {
    if (typeof call.args.payload.itemCount !== 'number') {
      throw new Error('Expected JS number by default');
    }
    d.totalCount += call.args.payload.itemCount;
    d.lastNote = call.args.payload.optLabel;
    return {
      action: 'add_item',
      result: {
        type: 'accepted',
        newTotal: d.totalCount,
      },
    };
  },
  async query(d: { totalCount: number; lastNote: string | undefined }) {
    return {
      query: 'snapshot',
      result: { itemCount: d.totalCount, optLabel: d.lastNote },
    };
  },
  async project(d: { totalCount: number; lastNote: string | undefined }) {
    return {
      entities: {},
      state: { total_count: d.totalCount, last_note: d.lastNote },
    };
  },
};

export const bigintAdapter = {
  name: 'bigint_opt',
  async init() {
    return { totalCount: 0n, lastNote: null as string | null };
  },
  async step(
    d: { totalCount: bigint; lastNote: string | null },
    call: { action: 'add_item'; args: { payload: { item_count: bigint; opt_label: string | null } } },
  ) {
    if (typeof call.args.payload.item_count !== 'bigint') {
      throw new Error('Expected bigint with int: "bigint"');
    }
    d.totalCount += call.args.payload.item_count;
    d.lastNote = call.args.payload.opt_label;
    return {
      action: 'add_item',
      result: { kind: 'accepted', args: [d.totalCount] },
    };
  },
  async query(d: { totalCount: bigint; lastNote: string | null }) {
    return {
      query: 'snapshot',
      result: { item_count: d.totalCount, opt_label: d.lastNote },
    };
  },
  async project(d: { totalCount: bigint; lastNote: string | null }) {
    return {
      entities: {},
      state: { total_count: d.totalCount, last_note: d.lastNote },
    };
  },
};

export const floatBugAdapter = {
  name: 'float_bug',
  async init() {
    return { totalCount: 0 };
  },
  async step(d: { totalCount: number }, call: { action: 'add_item'; args: { payload: { item_count: number } } }) {
    d.totalCount += call.args.payload.item_count;
    return {
      action: 'add_item',
      result: { kind: 'accepted', args: [d.totalCount + 0.9] },
    };
  },
};
`,
        'utf8',
      );
      writeFileSync(
        join(dir, 'specs/bag.canon'),
        `canon 1.0

area bag
  binds adapter camel_num = "../src/adapter.ts"::camelNumberAdapter with {
    field_case: "camel",
    option: "undefined",
    variants: {
      accepted: { tag_field: "type", tag: "accepted", fields: ["newTotal"] },
    },
  }
  binds adapter bigint_opt = "../src/adapter.ts"::bigintAdapter with {
    int: "bigint",
  }

type SmallInt = Int where self >= 1 and self <= 5

record ItemPayload {
  item_count: Int
  opt_label: Option<String>
}

type AddOutcome = accepted(Int) | rejected(String)

state {
  total_count: Int = 0
  last_note: Option<String> = none
}

action add_item(payload: ItemPayload) -> AddOutcome
  because "Adds payload.item_count and records opt_label."
{
  state.total_count := state.total_count + payload.item_count
  state.last_note := payload.opt_label
  return accepted(next(state.total_count))
}

query snapshot() -> ItemPayload
  because "Reads current total and label."
{
  return ItemPayload {
    item_count: state.total_count,
    opt_label: state.last_note,
  }
}

law total_matches_snapshot [reachable]
  because "Snapshot always reflects total_count."
{
  snapshot().item_count == state.total_count
}
`,
        'utf8',
      );

      const okRes = runCanon(dir, ['test', '--json']);
      if (okRes.status !== 0) {
        throw new Error(`Expected exit 0, got ${okRes.status}\nstdout: ${okRes.stdout}\nstderr: ${okRes.stderr}`);
      }
      expect(okRes.status).toBe(0);

      // Now verify float 10.9 is rejected with E506 (never silently coerced to 10)
      writeFileSync(
        join(dir, 'specs/bag.canon'),
        `canon 1.0

area bag
  binds adapter float_bug = "../src/adapter.ts"::floatBugAdapter

record ItemPayload {
  item_count: Int
  opt_label: Option<String>
}

type AddOutcome = accepted(Int) | rejected(String)

state {
  total_count: Int = 0
}

action add_item(payload: ItemPayload) -> AddOutcome
  because "Adds payload.item_count."
{
  state.total_count := state.total_count + payload.item_count
  return accepted(next(state.total_count))
}
`,
        'utf8',
      );
      const badRes = runCanon(dir, ['test', '--json']);
      expect(badRes.status).toBe(1);
      const diags = (JSON.parse(badRes.stdout) as { diagnostics: { code: string; message: string }[] }).diagnostics;
      expect(diags.some(d => d.code === 'E506' && d.message.includes('safe integer'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('review regressions: lockdir SHA-256 parity, unsafe bound fn integer rejection, boxed Option<Option<Int>>, and atomFields codec', () => {
    // 1. P2: Bun and Node derive the exact same SHA-256 workspace lock key
    const ws = '/tmp/canon-lock-parity-sample';
    const expectedHash = createHash('sha256').update(resolve(ws)).digest('hex').slice(0, 16);
    expect(resolveWorkspaceLockRoot(ws, '/tmp')).toBe(join('/tmp', `canon-locks-${expectedHash}`));

    const dir = mkdtempSync(join(tmpdir(), 'canon-ts-codec-reg-'));
    try {
      mkdirSync(join(dir, 'specs'), { recursive: true });
      mkdirSync(join(dir, 'src'), { recursive: true });
      writeFileSync(
        join(dir, 'canon.toml'),
        `[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n[verification]\nfc_runs = 15\nfc_max_steps = 6\n`,
        'utf8',
      );
      writeFileSync(
        join(dir, 'tsconfig.json'),
        '{"compilerOptions":{"target":"ES2022","module":"ESNext","moduleResolution":"bundler","strict":true}}\n',
        'utf8',
      );

      // 2. P2: Bound fn returning unsafe rounded number 9007199254740993n fails live example
      writeFileSync(join(dir, 'src/unsafe.ts'), `export function badUnsafe(): number { return Number(9007199254740993n); }\n`, 'utf8');
      writeFileSync(
        join(dir, 'specs/unsafe_fn.canon'),
        `canon 1.0\narea unsafe_fn\n  binds fn bad_unsafe() -> Int = "../src/unsafe.ts"::badUnsafe\nexample "rejects unsafe int" because "Must reject rounded unsafe integer." {\n  expect bad_unsafe() == 9007199254740992\n}\n`,
        'utf8',
      );
      const unsafeRes = runCanon(dir, ['test', '--area', 'unsafe_fn', '--json']);
      expect(unsafeRes.status).toBe(1);
      const unsafeDiags = (JSON.parse(unsafeRes.stdout) as { diagnostics: { code: string; message: string }[] }).diagnostics;
      expect(unsafeDiags.some(d => d.message.includes('safe integer'))).toBe(true);

      // 3 & 4. P2: Boxed Option<Option<Int>> distinguishes none vs some(none) AND hydrate marshals atomFields
      writeFileSync(
        join(dir, 'src/nested.ts'),
        `export const nestedAdapter = {
  name: 'nested_ad',
  async init() {
    return { last: 0 };
  },
  async hydrate(world: { atomFields?: { Tag?: Map<string, { weight: number }> }; state: { last: number } }) {
    for (const [, row] of world.atomFields?.Tag?.entries() ?? []) {
      if (typeof row.weight !== 'number') {
        throw new Error('Expected atomField weight to be JS number, got ' + typeof row.weight);
      }
    }
    return { last: world.state.last };
  },
  async step(
    d: { last: number },
    call: { action: 'classify'; args: { x: { tag: 'none' } | { tag: 'some'; value: number | null } } },
  ) {
    const x = call.args.x;
    if (x === null || typeof x !== 'object' || !('tag' in x)) {
      throw new Error('Expected boxed Option<Option<Int>> tag object');
    }
    const code = x.tag === 'none' ? 0 : x.value === null ? 1 : 2;
    d.last = code;
    return { action: 'classify', result: code };
  },
  async project(d: { last: number }) {
    return { entities: {}, state: { last: d.last } };
  },
};
`,
        'utf8',
      );
      writeFileSync(
        join(dir, 'specs/nested_opt.canon'),
        `canon 1.0

area nested_opt
  binds adapter nested_ad = "../src/nested.ts"::nestedAdapter

atom Tag bound 2 {
  weight: Int
}

state {
  last: Int = 0
}

action classify(x: Option<Option<Int>>) -> Int
  because "Distinguishes none (0), some(none) (1), and some(some(v)) (2)."
{
  let code = match x {
    | none => 0
    | some(none) => 1
    | some(some(_)) => 2
  }
  state.last := code
  return code
}

law last_bounded [any]
  because "Triggers hydrate with atomFields."
{
  state.last >= 0 or state.last < 0
}
`,
        'utf8',
      );
      const nestedRes = runCanon(dir, ['test', '--area', 'nested_opt', '--json']);
      if (nestedRes.status !== 0) {
        throw new Error(`nested_opt failed (${nestedRes.status}):\nstdout: ${nestedRes.stdout}\nstderr: ${nestedRes.stderr}`);
      }
      expect(nestedRes.status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('workspace [codec] field_case="camel" and option="undefined" apply to binds fn while binds adapter defaults to preserve/null (with explicit with opt-in and Unit omitted result)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-ts-adapter-iso-'));
    try {
      mkdirSync(join(dir, 'specs'), { recursive: true });
      mkdirSync(join(dir, 'src'), { recursive: true });
      writeFileSync(
        join(dir, 'canon.toml'),
        `[project]
specs_dir = "specs"
gen_dir = ".canon-gen"
target = "typescript"

[codec]
field_case = "camel"
option = "undefined"
int = "number"

[verification]
fc_runs = 15
fc_max_steps = 6
`,
        'utf8',
      );
      writeFileSync(
        join(dir, 'tsconfig.json'),
        '{"compilerOptions":{"target":"ES2022","module":"ESNext","moduleResolution":"bundler","strict":true}}\n',
        'utf8',
      );
      writeFileSync(
        join(dir, 'src/impl.ts'),
        `export function normalizePayload(rec: { itemCount: number; optLabel?: string }): string {
  if ('item_count' in (rec as Record<string, unknown>) || ('optLabel' in rec && rec.optLabel !== undefined)) {
    throw new Error('Expected camelCase + undefined on binds fn');
  }
  return rec.itemCount + ':' + (rec.optLabel ?? '');
}

export const defaultSpecAdapter = {
  name: 'default_spec',
  async init() {
    return { items: new Map<string, { item_count: number; opt_label: string | null }>(), nextId: 1 };
  },
  async step(
    d: { items: Map<string, { item_count: number; opt_label: string | null }>; nextId: number },
    call: { action: 'add_item'; args: { payload: { item_count: number; opt_label: string | null } } },
    handles: { created: (kind: string, id: string) => void },
  ) {
    const p = call.args.payload;
    if ('itemCount' in (p as Record<string, unknown>)) {
      throw new Error('Expected snake_case on default binds adapter');
    }
    if (typeof p.item_count !== 'number' || (p.opt_label !== null && typeof p.opt_label !== 'string')) {
      throw new Error('Expected number and null default on default binds adapter');
    }
    const id = 'item_' + d.nextId++;
    d.items.set(id, { item_count: p.item_count, opt_label: p.opt_label });
    handles.created('ItemEntry', id);
    return { action: 'add_item' };
  },
  async project(
    d: { items: Map<string, { item_count: number; opt_label: string | null }> },
    handles: { toSpec: (kind: string, id: string) => string },
  ) {
    const ItemEntry = new Map<string, { item_count: number; opt_label: string | null }>();
    for (const [id, row] of d.items) ItemEntry.set(handles.toSpec('ItemEntry', id), row);
    return { entities: { ItemEntry }, state: {} };
  },
};

export const explicitCamelAdapter = {
  name: 'explicit_camel',
  async init() {
    return { items: new Map<string, { itemCount: number; optLabel?: string }>(), nextId: 1 };
  },
  async step(
    d: { items: Map<string, { itemCount: number; optLabel?: string }>; nextId: number },
    call: { action: 'add_item'; args: { payload: { itemCount: number; optLabel?: string } } },
    handles: { created: (kind: string, id: string) => void },
  ) {
    const p = call.args.payload;
    if ('item_count' in (p as Record<string, unknown>) || ('optLabel' in p && p.optLabel !== undefined && typeof p.optLabel !== 'string')) {
      throw new Error('Expected camelCase on explicit with adapter');
    }
    const id = 'camel_' + d.nextId++;
    d.items.set(id, { itemCount: p.itemCount, optLabel: p.optLabel });
    handles.created('ItemEntry', id);
    return { action: 'add_item' };
  },
  async project(
    d: { items: Map<string, { itemCount: number; optLabel?: string }> },
    handles: { toSpec: (kind: string, id: string) => string },
  ) {
    const ItemEntry = new Map<string, { itemCount: number; optLabel?: string }>();
    for (const [id, row] of d.items) ItemEntry.set(handles.toSpec('ItemEntry', id), row);
    return { entities: { ItemEntry }, state: {} };
  },
};
`,
        'utf8',
      );
      writeFileSync(
        join(dir, 'specs/tenancy.canon'),
        `canon 1.0

area tenancy
  binds fn normalize_payload(rec: ItemInput) -> String = "../src/impl.ts"::normalizePayload
  binds adapter default_spec = "../src/impl.ts"::defaultSpecAdapter
  binds adapter explicit_camel = "../src/impl.ts"::explicitCamelAdapter with {
    field_case: "camel",
    option: "undefined",
  }

record ItemInput {
  item_count: Int
  opt_label: Option<String>
}

entity ItemEntry bound 2 {
  static item_count: Int
  var opt_label: Option<String>
}

action add_item(payload: ItemInput) -> Unit
  because "Records an ItemEntry without returning a payload."
{
  let e = create ItemEntry {
    item_count: payload.item_count,
    opt_label: payload.opt_label,
  }
  return unit
}

example "binds fn still uses workspace camel/undefined"
  because "Workspace [codec] remains active for binds fn."
{
  expect normalize_payload(ItemInput { item_count: 3, opt_label: none }) == "3:"
}
`,
        'utf8',
      );

      const res = runCanon(dir, ['test', '--json']);
      if (res.status !== 0) {
        throw new Error(`Expected exit 0, got ${res.status}\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
      }
      expect(res.status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('review regressions: boxed option record field as {tag: "none"}, unsorted Set/Map canonicalization, malformed Map E506, and transitive reads imported marshaling', () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-ts-codec-reg2-'));
    try {
      mkdirSync(join(dir, 'specs'), { recursive: true });
      mkdirSync(join(dir, 'src'), { recursive: true });
      writeFileSync(
        join(dir, 'canon.toml'),
        `[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n[verification]\nfc_runs = 10\nfc_max_steps = 4\n`,
        'utf8',
      );
      writeFileSync(
        join(dir, 'tsconfig.json'),
        '{"compilerOptions":{"target":"ES2022","module":"ESNext","moduleResolution":"bundler","strict":true}}\n',
        'utf8',
      );
      writeFileSync(
        join(dir, 'src/adapters.ts'),
        `export const leafCAdapter = {
  name: 'leaf_c',
  async init() { return { count: 0 }; },
  async hydrate(world: {
    imported: { area_b: { state: { b_count: number }; imported: { area_a: { state: { a_count: number } } } } };
    state: { c_count: number };
  }) {
    const aVal = world.imported.area_b.imported.area_a.state.a_count;
    const bVal = world.imported.area_b.state.b_count;
    if (typeof aVal !== 'number' || typeof bVal !== 'number') {
      throw new Error('Expected transitive imported state values to be numbers');
    }
    return { count: world.state.c_count };
  },
  async step(
    d: { count: number },
    call: {
      action: 'echo_wrap' | 'make_set' | 'make_map';
      args: {
        rec?: { nested: { tag: string } };
      };
    },
  ) {
    if (call.action === 'echo_wrap') {
      const n = call.args.rec?.nested;
      if (n === null || typeof n !== 'object' || (n.tag !== 'none' && n.tag !== 'some')) {
        throw new Error('Expected boxed option record field { tag: ... }, got ' + JSON.stringify(n));
      }
      return { action: 'echo_wrap', result: n };
    }
    if (call.action === 'make_set') {
      return { action: 'make_set', result: ['z', 'a', 'z'] };
    }
    d.count += 1;
    return { action: 'make_map', result: [['b', 2], ['a', 1]] };
  },
  async project(d: { count: number }) {
    return { entities: {}, state: { c_count: d.count } };
  },
};

export const badMapAdapter = {
  name: 'bad_map',
  async init() { return {}; },
  async step() {
    return { action: 'get_bad_map', result: [['only_key']] };
  },
};
`,
        'utf8',
      );
      writeFileSync(join(dir, 'specs/area_a.canon'), 'canon 1.0\narea area_a\nstate { a_count: Int = 7 }\n', 'utf8');
      writeFileSync(join(dir, 'specs/area_b.canon'), 'canon 1.0\narea area_b\n  reads area_a\nstate { b_count: Int = 9 }\n', 'utf8');
      writeFileSync(
        join(dir, 'specs/area_c.canon'),
        `canon 1.0
area area_c
  reads area_b
  binds adapter leaf_c = "../src/adapters.ts"::leafCAdapter
record WrapBox {
  nested: Option<Option<Int>>,
}
state {
  c_count: Int = 0,
}
action echo_wrap(rec: WrapBox) -> Option<Option<Int>>
  because "Preserves boxed option across record boundary."
{
  return rec.nested
}
action make_set() -> Set<String>
  because "Returns canonical set regardless of adapter element order."
{
  return {"z", "a"}
}
action make_map() -> Map<String, Int>
  because "Returns canonical map regardless of adapter pair order."
{
  let m0: Map<String, Int> = map_empty()
  state.c_count := state.c_count + 1
  return put(put(m0, "a", 1), "b", 2)
}
law c_reachable [any]
  because "Exercises hydrate with transitive imported state."
{
  state.c_count >= 0
}
`,
        'utf8',
      );

      const okRes = runCanon(dir, ['test', '--area', 'area_c', '--json']);
      if (okRes.status !== 0) {
        throw new Error(`area_c failed (${okRes.status}):\nstdout=${okRes.stdout}\nstderr=${okRes.stderr}`);
      }
      expect(okRes.status).toBe(0);

      // Now verify malformed Map entry triggers E506
      writeFileSync(
        join(dir, 'specs/bad_map.canon'),
        `canon 1.0
area bad_map
  binds adapter bad_ad = "../src/adapters.ts"::badMapAdapter
action get_bad_map() -> Map<String, Int>
  because "Adapter returns single-element pair which must fail E506."
{
  return map_empty()
}
`,
        'utf8',
      );
      const badRes = runCanon(dir, ['test', '--area', 'bad_map', '--json']);
      expect(badRes.status).toBe(1);
      const badDiags = (JSON.parse(badRes.stdout) as { diagnostics: { code: string; message: string }[] }).diagnostics;
      expect(badDiags.some(d => d.code === 'E506')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('final audit regressions: Set/Map comparator parity (record, option, union, nested map) and unboxed Option<Record> with tag field', () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-ts-codec-reg3-'));
    try {
      mkdirSync(join(dir, 'specs'), { recursive: true });
      mkdirSync(join(dir, 'src'), { recursive: true });
      writeFileSync(
        join(dir, 'canon.toml'),
        `[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n[verification]\nfc_runs = 8\nfc_max_steps = 4\n`,
        'utf8',
      );
      writeFileSync(
        join(dir, 'tsconfig.json'),
        '{"compilerOptions":{"target":"ES2022","module":"ESNext","moduleResolution":"bundler","strict":true}}\n',
        'utf8',
      );
      writeFileSync(
        join(dir, 'src/ad.ts'),
        `export const setParityAdapter = {
  name: 'set_parity',
  async init() { return {}; },
  async step(_d: unknown, call: { action: string }) {
    if (call.action === 'pts') return { action: 'pts', result: [{ x: 10 }, { x: 2 }] };
    if (call.action === 'opts') return { action: 'opts', result: [1, null] };
    if (call.action === 'unions') return { action: 'unions', result: [{ kind: 'a_last' }, { kind: 'z_first' }] };
    if (call.action === 'maps') return { action: 'maps', result: [[['b', 2], ['a', 1]], [['a', 0]]] };
    return { action: 'ev_opt', result: { tag: 'none', value: 1 } };
  },
};
`,
        'utf8',
      );
      writeFileSync(
        join(dir, 'specs/set_parity.canon'),
        `canon 1.0
area set_parity
  binds adapter set_ad = "../src/ad.ts"::setParityAdapter

record Pt { x: Int }
type OrderU = z_first | a_last
record TagEvent { tag: String, value: Int }

action pts() -> Set<Pt>
  because "Numeric ordering on Pt{x:2} < Pt{x:10}."
{ return {Pt { x: 2 }, Pt { x: 10 }} }

action opts() -> Set<Option<Int>>
  because "None sorts before some(1)."
{ return {none, some(1)} }

action unions() -> Set<OrderU>
  because "Union ordinal order puts z_first before a_last."
{ return {z_first, a_last} }

action maps() -> Set<Map<String, Int>>
  because "Nested Map sorting in Set."
{
  let empty_m: Map<String, Int> = map_empty()
  let m1 = put(empty_m, "a", 0)
  let m2 = put(put(empty_m, "a", 1), "b", 2)
  return {m1, m2}
}

action ev_opt() -> Option<TagEvent>
  because "Unboxed Option<TagEvent> must not treat record field tag='none' as None."
{
  return some(TagEvent { tag: "none", value: 1 })
}
`,
        'utf8',
      );

      const res = runCanon(dir, ['test', '--json']);
      if (res.status !== 0) {
        throw new Error(`set_parity failed (${res.status}):\nstdout=${res.stdout}\nstderr=${res.stderr}`);
      }
      expect(res.status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
