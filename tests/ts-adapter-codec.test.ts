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
    const src = `canon 0.8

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
        `canon 0.8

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
        `canon 0.8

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
      const diags = JSON.parse(badRes.stdout) as { code: string; message: string }[];
      expect(diags.some((d) => d.code === 'E506' && d.message.includes('safe integer'))).toBe(true);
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
      writeFileSync(
        join(dir, 'src/unsafe.ts'),
        `export function badUnsafe(): number { return Number(9007199254740993n); }\n`,
        'utf8',
      );
      writeFileSync(
        join(dir, 'specs/unsafe_fn.canon'),
        `canon 0.8\narea unsafe_fn\n  binds fn bad_unsafe() -> Int = "../src/unsafe.ts"::badUnsafe\nexample "rejects unsafe int" because "Must reject rounded unsafe integer." {\n  expect bad_unsafe() == 9007199254740992\n}\n`,
        'utf8',
      );
      const unsafeRes = runCanon(dir, ['test', '--area', 'unsafe_fn', '--json']);
      expect(unsafeRes.status).toBe(1);
      const unsafeDiags = JSON.parse(unsafeRes.stdout) as { code: string; message: string }[];
      expect(unsafeDiags.some((d) => d.message.includes('safe integer'))).toBe(true);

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
        `canon 0.8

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
});
