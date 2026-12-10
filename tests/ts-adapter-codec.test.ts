import { describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { format, parse } from '../src/core/index.ts';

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
});
