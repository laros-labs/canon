import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  HandleTable,
  createRuntimeInitialState,
  parse,
  parseCanonicalTraceJson,
  type CanonValue,
  type EntityHandle,
} from '../../src/core/index.ts';
import { format } from '../../src/core/formatter.ts';
import { runRuntimeAction, stepRuntimeQuery } from '../../src/core/runtime.ts';
import { canonValueToWire, wireToCanonValue } from '../../src/targets/ts/codec-marshal.ts';
import { generateOracleCode } from '../../src/targets/ts/index.ts';
import {
  ROOT,
  checkSpecSources,
  createMemoProbe,
  runAsyncProbe,
  runCanonCli,
  runStrictTscCheck,
  withTempWorkspace,
} from './probe-helpers.ts';

function jsonDiags(stdout: string): { readonly code: string; readonly message: string; readonly severity?: string; readonly area?: string }[] {
  return JSON.parse(stdout || '[]') as { readonly code: string; readonly message: string; readonly severity?: string; readonly area?: string }[];
}

function evalTsCodecCase(c: string): boolean {
  switch (c) {
    case 'codec_wire_roundtrip_and_variants': {
      const checked = checkSpecSources([
        {
          path: 'codec_unit.canon',
          content: `canon 0.8\narea codec_unit\nenum Mode = fast | slow\nrecord Payload {\n  user_id: Int,\n  opt_note: String?,\n  stamp: Timestamp,\n}\ntype Msg = ping(Int) | pong\n`,
        },
      ]);
      const area = checked.program.areas.get('codec_unit')!;
      const payloadType = area.types.get('Payload')!.semType;
      const msgType = area.types.get('Msg')!.semType;
      const opts = {
        field_case: 'camel' as const,
        fields: { opt_note: 'noteText' },
        option: 'undefined' as const,
        int: 'number' as const,
        wire: 'bytes' as const,
        variants: {
          ping: { tag_field: 'type', tag: 'PING', fields: ['seq'] },
          pong: { tag_field: 'type', tag: 'PONG' },
        },
      };
      const canonRec: CanonValue = {
        kind: 'record',
        typeName: 'Payload',
        fields: [
          { name: 'user_id', value: { kind: 'int', value: 42n } },
          { name: 'opt_note', value: { kind: 'option', value: null } },
          { name: 'stamp', value: { kind: 'timestamp', ticks: 9001n } },
        ],
      };
      const wireRec = canonValueToWire(canonRec, payloadType, opts, area, checked.program) as Record<string, unknown>;
      const rtRec = wireToCanonValue(wireRec, payloadType, opts, area, checked.program);
      const canonPing: CanonValue = {
        kind: 'union',
        typeName: 'Msg',
        variant: 'ping',
        ordinal: 0,
        args: [{ kind: 'int', value: 7n }],
      };
      const wirePing = canonValueToWire(canonPing, msgType, opts, area, checked.program) as Record<string, unknown>;
      const rtPing = wireToCanonValue(wirePing, msgType, opts, area, checked.program);
      return (
        wireRec.userId === 42 &&
        Object.prototype.hasOwnProperty.call(wireRec, 'noteText') &&
        wireRec.noteText === undefined &&
        wireRec.stamp instanceof Uint8Array &&
        JSON.stringify(rtRec, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)) ===
          JSON.stringify(canonRec, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)) &&
        wirePing.type === 'PING' &&
        wirePing.seq === 7 &&
        JSON.stringify(rtPing, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)) ===
          JSON.stringify(canonPing, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))
      );
    }

    case 'runtime_liveness_and_handle_table_finalize': {
      const src = `canon 0.8
area sec
entity SecurityRecord bound 3 { var level: Int }
action inspect_from(from_end: SecurityRecord?) -> Int because "Checks pre-state liveness." {
  return match from_end {
    | none => 0
    | some(let r) => r.level
  }
}
query peek_from(from_end: SecurityRecord?) -> Int because "Queries guard Option<Entity>." {
  return match from_end {
    | none => 0
    | some(let r) => r.level
  }
}
`;
      const checked = checkSpecSources([{ path: 'specs/sec.canon', content: src }]);
      const area = checked.program.areas.get('sec')!;
      const rt = createRuntimeInitialState(area, checked.program);
      if (!('state' in rt)) return false;
      const act = area.callables.get('inspect_from')!;
      const q = area.callables.get('peek_from')!;
      if (act.kind !== 'action' || q.kind !== 'query') return false;
      const deadHandle: CanonValue = { kind: 'option', value: { kind: 'handle', entityKind: 'SecurityRecord', id: 12 } };
      const deadAct = runRuntimeAction(act, [deadHandle], rt.state, area, checked.program);
      const deadQ = stepRuntimeQuery(q, [deadHandle], rt.state, area, checked.program);

      const ht = new HandleTable();
      let finalizeThrew = false;
      try {
        ht.finalizeHydrate({
          atoms: {},
          bounds: {},
          nextEntityIds: {},
          entities: { Item: new Map<EntityHandle, unknown>([['Item#1', { tag: 1n }]]) },
          state: {},
        });
      } catch (e) {
        finalizeThrew = e instanceof Error && /Item#1/.test(e.message);
      }
      return deadAct.status === 'disabled' && deadQ.status === 'disabled' && finalizeThrew;
    }

    default:
      throw new Error(`Unknown TsCodecCase "${c}"`);
  }
}

function evalTsRunnerCase(c: string): boolean {
  const coreImport = JSON.stringify(join(ROOT, 'src/core/index.ts'));
  const loaderImport = JSON.stringify(join(ROOT, 'src/targets/ts/oracle-loader.ts'));
  const twinImport = JSON.stringify(join(ROOT, 'src/targets/ts/twin-runner.ts'));
  const lawImport = JSON.stringify(join(ROOT, 'src/targets/ts/law-runners.ts'));
  const concImport = JSON.stringify(join(ROOT, 'src/targets/ts/concurrency-runner.ts'));
  const testRunnerImport = JSON.stringify(join(ROOT, 'src/targets/ts/test-runner.ts'));
  const pluginImport = JSON.stringify(join(ROOT, 'src/targets/ts/plugin.ts'));

  switch (c) {
    case 'constrained_string_refinements_and_tsc': {
      const src = `canon 0.8
area egress
  binds fn merge_warnings(a: List<WarningCode>, b: List<WarningCode>) -> List<WarningCode> = "../src/egress.ts"::mergeWarnings
type WarningCode = String where self == "secret_detected"
type AltCode = String where self == "pii" or self == "secret"
type PrefixToken = String where starts_with(self, "sk_") and ends_with(self, "_v1")
type ImpossibleCode = String where self == "a" and self == "b"
law warn_eq [pure] because "Singleton." { for any w: WarningCode: w == "secret_detected" }
law alt_in_set [pure] because "Disjunction." { for any a: AltCode: a == "pii" or a == "secret" }
law token_shape [pure] because "Affixes." { for any t: PrefixToken: starts_with(t, "sk_") and ends_with(t, "_v1") }
law impossible_terminates [pure] because "Empty." { for any x: ImpossibleCode: x == "never" }
`;
      return withTempWorkspace(
        'r3-str',
        {
          'canon.toml': `[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\n[verification]\nfc_runs = 20\nfc_max_steps = 4\n`,
          'tsconfig.json': JSON.stringify({ compilerOptions: { target: 'ES2023', module: 'ESNext', moduleResolution: 'Bundler' } }),
          'specs/egress.canon': src,
          'src/egress.ts': `export function mergeWarnings(a: string[], b: string[]): string[] { return [...a, ...b]; }\n`,
        },
        (dir) => {
          const chk = checkSpecSources([{ path: 'specs/egress.canon', content: src }]);
          const area = chk.program.areas.get('egress')!;
          const oracleCode = generateOracleCode(area, chk.program);
          writeFileSync(join(dir, 'oracle.check.ts'), oracleCode, 'utf8');
          if (runStrictTscCheck([join(dir, 'oracle.check.ts')], dir) !== '') return false;
          const res = runCanonCli(['test', '--json'], { cwd: dir });
          return res.status === 0 && jsonDiags(res.stdout).filter((d) => d.severity === 'error').length === 0;
        },
        true,
      );
    }

    case 'option_and_list_entity_liveness_cli': {
      const src = `canon 0.8
area security_privacy
  binds adapter mem = "../src/sec-adapter.ts"::secAdapter
entity SecurityRecord bound 3 { var level: Int }
state { last_level: Int = 0 }
action spawn_record(lvl: Int) -> SecurityRecord because "Create record." {
  let r = create SecurityRecord { level: lvl }
  state.last_level := r.level
  return r
}
action inspect_from(from_end: SecurityRecord?) -> Int because "Guards Option<Entity>." {
  state.last_level := match from_end { | none => 0 | some(let r) => r.level }
  return match from_end { | none => 0 | some(let r) => r.level }
}
action inspect_list(items: List<SecurityRecord>) -> Int because "Guards List<Entity>." {
  requires len(items) >= 0
  return match first(items) { | none => 0 | some(let r) => r.level }
}
query peek_from(from_end: SecurityRecord?) -> Int because "Queries guard Option<Entity>." {
  return match from_end { | none => 0 | some(let r) => r.level }
}
law level_nonneg [reachable] because "Completes cleanly." { true }
`;
      const adapterTs = `import type { EntityHandle, InitHandles, SpecAdapter, StepHandles } from ${JSON.stringify(join(ROOT, 'src/core/adapter.ts'))};
export const secAdapter: SpecAdapter<{ readonly map: Map<string, bigint>; nextId: number }, Record<string, unknown>, { action: string; args: Record<string, unknown> }, unknown> = {
  name: 'mem',
  async init(_a, _h: InitHandles) { return { map: new Map<string, bigint>(), nextId: 0 }; },
  async step(state, call, handles: StepHandles) {
    if (call.action === 'spawn_record') {
      const realId = 'rec-' + (++state.nextId);
      state.map.set(realId, BigInt(call.args.lvl as bigint));
      return { action: 'spawn_record', result: handles.created('SecurityRecord', realId) };
    }
    if (call.action === 'inspect_from') {
      const f = call.args.from_end as EntityHandle | null;
      return { action: 'inspect_from', result: f === null ? 0n : state.map.get(handles.toReal(f))! };
    }
    const items = call.args.items as EntityHandle[];
    return { action: 'inspect_list', result: items.length === 0 ? 0n : state.map.get(handles.toReal(items[0]!))! };
  },
};
`;
      return withTempWorkspace(
        'r3-opt',
        {
          'canon.toml': `[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\n[verification]\nfc_runs = 25\nfc_max_steps = 12\n`,
          'tsconfig.json': JSON.stringify({ compilerOptions: { target: 'ES2023', module: 'ESNext', moduleResolution: 'Bundler' } }),
          'specs/security_privacy.canon': src,
          'src/sec-adapter.ts': adapterTs,
        },
        (dir) => {
          const probe = runAsyncProbe<{ ok: boolean }>(
            dir,
            `import { parse, checkProgram } from ${coreImport};
import { generateOracleCode } from ${JSON.stringify(join(ROOT, 'src/targets/ts/index.ts'))};
import { writeAndLoadAreaOracle } from ${loaderImport};
const src = ${JSON.stringify(src)};
const chk = checkProgram([{ file: 'specs/security_privacy.canon', ast: parse(src, 'specs/security_privacy.canon').ast! }]);
const area = chk.program.areas.get('security_privacy')!;
const { oracle } = await writeAndLoadAreaOracle(area, chk.program, ${JSON.stringify(join(dir, '.canon-gen'))}, ${JSON.stringify(dir)});
const s0 = oracle.createInitialState();
const ok =
  oracle.canRunAction(s0, { action: 'inspect_from', args: { from_end: null } }) === true &&
  oracle.canRunAction(s0, { action: 'inspect_from', args: { from_end: 'SecurityRecord#12' } }) === false &&
  oracle.canRunAction(s0, { action: 'inspect_list', args: { items: ['SecurityRecord#12'] } }) === false &&
  oracle.canRunQuery!(s0, { query: 'peek_from', args: { from_end: null } }) === true &&
  oracle.canRunQuery!(s0, { query: 'peek_from', args: { from_end: 'SecurityRecord#12' } }) === false;
console.log(JSON.stringify({ ok }));`,
          );
          if (!probe.ok) return false;
          const cli = runCanonCli(['test', '--runs', '30', '--json'], { cwd: dir });
          return cli.status === 0 && jsonDiags(cli.stdout).length === 0;
        },
        true,
      );
    }

    case 'multivar_pure_linear_oracle_and_cli': {
      const pure5Src = `canon 0.8
area multivar_pure
rule combine5(a: Int, b: Int, c: String, d: String, e: Bool) -> Int because "Linear." = a + b + len(c) + len(d) + (if e then 1 else 0)
law five_var_linear [pure] because "Runs O(numRuns)." {
  for any a: Int, b: Int, c: String, d: String, e: Bool:
    combine5(a, b, c, d, e) == combine5(a, b, c, d, e)
}
`;
      return withTempWorkspace(
        'r4-multi',
        {
          'canon.toml': `[project]\nspecs_dir = "specs"\n[verification]\nfc_runs = 25\n`,
          'tsconfig.json': `{ "compilerOptions": { "strict": true, "target": "ES2023", "module": "Preserve", "moduleResolution": "Bundler" }, "include": ["src"] }`,
          'src/ext.ts': `export function mix4(a: bigint, b: bigint, c: string, d: string): bigint { return a + b + BigInt(c.length + d.length); }\n`,
          'specs/ext_multi.canon': `canon 0.8\narea ext_multi\n  binds fn mix4(a: Int, b: Int, c: String, d: String) -> Int = "../src/ext.ts"::mix4 with { int: "bigint" }\nlaw mix4_symmetric [pure] because "4-var linear." {\n  for any a: Int, b: Int, c: String, d: String: mix4(a, b, c, d) == mix4(b, a, d, c)\n}\n`,
        },
        (dir) => {
          const probe = runAsyncProbe<{ ok: boolean }>(
            dir,
            `import { parse, checkProgram } from ${coreImport};
import { writeAndLoadAreaOracle } from ${loaderImport};
const chk = checkProgram([{ file: 'multivar_pure.canon', ast: parse(${JSON.stringify(pure5Src)}, 'multivar_pure.canon').ast! }]);
const area = chk.program.areas.get('multivar_pure')!;
const { oracle } = await writeAndLoadAreaOracle(area, chk.program, ${JSON.stringify(dir)}, ${JSON.stringify(dir)}, 'tsconfig.json');
const stats = { runs: 0 };
const fail = oracle.checkPureLaws({ numRuns: 40, seed: 7, stats });
console.log(JSON.stringify({ ok: fail === null && stats.runs >= 40 && stats.runs <= 80 }));`,
          );
          if (!probe.ok) return false;
          const res = runCanonCli(['test', '--json'], { cwd: dir });
          return res.status === 0 && jsonDiags(res.stdout).length === 0;
        },
        true,
      );
    }

    case 'binds_fn_import_throw_e501_exit_1': {
      return withTempWorkspace(
        'r4-e501',
        {
          'canon.toml': `[project]\nspecs_dir = "specs"\n[verification]\nfc_runs = 10\n`,
          'tsconfig.json': `{ "compilerOptions": { "strict": true, "target": "ES2023", "module": "Preserve", "moduleResolution": "Bundler" }, "include": ["src"] }`,
          'src/booted.ts': `if (false === false) throw new Error('app.booted required at import time');\nexport function calc(x: string): string { return x; }\n`,
          'specs/fail_bind.canon': `canon 0.8\narea fail_bind\n  binds fn calc(x: String) -> String = "../src/booted.ts"::calc\nlaw calc_id [pure] because "Must not crash." { for any s: String: calc(s) == s }\nexample "ex" because "Clean E501." { expect calc("a") == "a" }\n`,
        },
        (dir) => {
          const res = runCanonCli(['test', '--json'], { cwd: dir });
          return res.status === 1 && jsonDiags(res.stdout).some((d) => d.code === 'E501') && !res.stderr.includes('canon test crash');
        },
        true,
      );
    }

    case 'binds_fn_example_ok_and_e401': {
      return withTempWorkspace(
        'r4-ext-ex',
        {
          'canon.toml': `[project]\nspecs_dir = "specs"\n[verification]\nfc_runs = 10\n`,
          'tsconfig.json': `{ "compilerOptions": { "strict": true, "target": "ES2023", "module": "Preserve", "moduleResolution": "Bundler" }, "include": ["src"] }`,
          'src/math_ext.ts': `export function extDouble(x: bigint): bigint { return x * 2n; }\n`,
          'specs/ext_ex.canon': `canon 0.8\narea ext_ex\n  binds fn ext_double(x: Int) -> Int = "../src/math_ext.ts"::extDouble with { int: "bigint" }\nexample "ext_double" because "Live." {\n  let out = ext_double(21)\n  expect out == 42\n}\n`,
        },
        (dir) => {
          const chk = runCanonCli(['check', '--json'], { cwd: dir });
          const ok = runCanonCli(['test', '--json'], { cwd: dir });
          writeFileSync(join(dir, 'src/math_ext.ts'), 'export function extDouble(x: bigint): bigint { return x * 3n; }\n', 'utf8');
          const fail = runCanonCli(['test', '--json'], { cwd: dir });
          const failDiags = jsonDiags(fail.stdout);
          return (
            chk.status === 0 &&
            jsonDiags(chk.stdout).some((d) => d.code === 'W411') &&
            ok.status === 0 &&
            jsonDiags(ok.stdout).length === 0 &&
            fail.status === 1 &&
            failDiags.some((d) => d.code === 'E401') &&
            !failDiags.some((d) => d.code === 'W411')
          );
        },
        true,
      );
    }

    case 'dead_actions_w412_seed_and_finite_e405': {
      const deep = checkSpecSources([
        {
          path: 'deep_seed.canon',
          content: `canon 0.8\narea deep_seed\nentity Node bound 6 { static rank: Int var ready: Bool }\nstate { opened: Int = 0 }\naction open_step(k: String) -> Node because "Step." {\n  requires len(k) > 2\n  let n = create Node { rank: len(k), ready: false }\n  state.opened := state.opened + 1\n  return n\n}\naction deep_activate(n: Node, code_str: String) because "Seeded." {\n  requires not n.ready and len(code_str) == 5 and n.rank >= 4\n  n.ready := true\n}\naction dead_unreachable() because "Dead." {\n  requires state.opened < 0\n  state.opened := 0\n}\nexample "deep" because "Seeds." {\n  given g = create Node { rank: 7, ready: false }\n  step ok1 = open_step("abcd")\n  step deep_activate(g, "hello")\n  expect g.ready and state.opened == 1\n}\n`,
        },
      ]);
      const finite = checkSpecSources([
        {
          path: 'finite_dead.canon',
          content: `canon 0.8\narea finite_dead\nstate { x: Bool = false }\naction live_act() because "Runs." { state.x := true }\naction bad_finite() because "Impossible." {\n  requires false\n  state.x := false\n}\n`,
        },
      ]);
      const w412s = deep.diagnostics.filter((d) => d.code === 'W412').map((d) => d.message);
      return (
        !w412s.some((m) => m.includes('open_step') || m.includes('deep_activate')) &&
        w412s.some((m) => m.includes('dead_unreachable')) &&
        finite.diagnostics.map((d) => d.code).join(',') === 'E405'
      );
    }

    case 'w230_mutated_field_without_next': {
      const checked = checkSpecSources([
        {
          path: 'stale_ret.canon',
          content: `canon 0.8
area stale_ret
entity Counter bound 2 { var val: Int }
state { total: Int = 0 }
effect bump_counter(c: Counter) because "Mutates." { c.val := c.val + 1 }
action bad_state_ret() -> Int because "Stale." {
  state.total := state.total + 1
  return state.total
}
action bad_entity_ret(c: Counter) -> Int because "Stale." {
  c.val := c.val + 1
  return c.val + 10
}
action bad_effect_ret(c: Counter) -> Int because "Stale." {
  effect bump_counter(c)
  return c.val
}
action bad_foreach_ret(c: Counter) -> Int because "Stale." {
  for each item: Counter { item.val := 5 }
  return c.val
}
action good_next_ret(c: Counter) -> Int because "OK." {
  state.total := state.total + 1
  c.val := c.val + 1
  return next(state.total + c.val)
}
`,
        },
      ]);
      const w230 = checked.diagnostics.filter((d) => d.code === 'W230');
      return (
        w230.length === 4 &&
        ['bad_state_ret', 'bad_entity_ret', 'bad_effect_ret', 'bad_foreach_ret'].every((n) => w230.some((d) => d.message.includes(n))) &&
        checked.diagnostics.filter((d) => d.severity === 'error').length === 0
      );
    }

    case 'contextual_keywords_roundtrip_and_cli': {
      const spec = `canon 0.8
area ctx_kw
  binds schema WireTag = "../src/wire.ts"::WireTagSchema
  binds schema WirePayload = "../src/wire.ts"::WirePayloadSchema with { int: "number" }
  binds fn inspect_payload(p: WirePayload, code: WireTag) -> Bool = "../src/wire.ts"::inspectPayload with { int: "number" }
enum WireTag = record | rec | diff | check | err | code | reads
record WirePayload { record: String rec: Int diff: Bool check: String err: String code: Int reads: Bool }
grid classify_tag(code: WireTag, reads: Bool) -> WireTag because "Grid." {
  | code   | reads | => err    |
  | record | true  | => record |
  | rec    | _     | => rec    |
  | diff   | _     | => diff   |
  | check  | _     | => check  |
  | err    | _     | => err            |
  | code   | _     | => WireTag::code  |
  | reads  | _     | => WireTag::reads |
  | record | false | => err            |
}
rule set_diff_and_param(diff: Set<WireTag>, rec: Set<WireTag>, record: WirePayload) -> Set<WireTag> because "Set diff." = if record.reads then diff diff rec else diff
check positive_code(code: Int) ! WireTag because "Check." { refuse when code < 0 => err }
action update_payload(record: Int) -> WireTag ! WireTag because "Action." {
  check positive_code(record)
  let r = classify_tag(err, true)
  return r
}
example "ctx" because "Verifies all." {
  let p = WirePayload { record: "a", rec: 1, diff: true, check: "ok", err: "none", code: 200, reads: true }
  let tag = classify_tag(code, false)
  let d = set_diff_and_param({err, code}, {code}, p)
  step ok(res) = update_payload(5)
  expect tag == code and d == {err} and res == err and p.record == "a" and inspect_payload(p, err)
}
law ext_ctx_params [pure] because "Pure law." {
  for any record: WirePayload, reads: WireTag: inspect_payload(record, reads) or not inspect_payload(record, reads)
}
`;
      const wireTs = `import { z } from 'zod';
export const WireTagSchema = z.enum(['record', 'rec', 'diff', 'check', 'err', 'code', 'reads']);
export const WirePayloadSchema = z.object({ record: z.string(), rec: z.number(), diff: z.boolean(), check: z.string(), err: z.string(), code: z.number(), reads: z.boolean() });
export function inspectPayload(p: { code: number }, code: string): boolean { return code.length >= 0 && p.code >= 0; }
`;
      const formatted = format(parse(spec, 'specs/ctx_kw.canon').ast!);
      const hardBad = parse('canon 0.8\narea sample\nenum Bad = refuse | ok\n', 'sample.canon');
      return (
        hardBad.diagnostics.some((d) => d.code === 'E104') &&
        withTempWorkspace(
          'r4-ctx',
          {
            'canon.toml': `[project]\nspecs_dir = "specs"\n`,
            'tsconfig.json': `{ "compilerOptions": { "strict": true, "target": "ES2023", "module": "Preserve", "moduleResolution": "Bundler", "baseUrl": ".", "paths": { "zod": ["./src/zod-shim.ts"] } }, "include": ["src"] }`,
            'src/zod-shim.ts': `export const z = {
  enum: (vals: readonly string[]) => ({ safeParse: (v: unknown) => (typeof v === 'string' && vals.includes(v) ? { success: true, data: v } : { success: false, error: { message: 'bad enum' } }) }),
  string: () => ({ kind: 'string' }),
  number: () => ({ kind: 'number' }),
  boolean: () => ({ kind: 'boolean' }),
  object: (_shape: Record<string, unknown>) => ({ safeParse: (v: unknown) => (v !== null && typeof v === 'object' ? { success: true, data: v } : { success: false, error: { message: 'bad object' } }) }),
};
`,
            'src/wire.ts': wireTs,
            'specs/ctx_kw.canon': formatted,
          },
          (dir) => {
            const chk = runCanonCli(['check', '--json'], { cwd: dir });
            const tst = runCanonCli(['test', '--json'], { cwd: dir });
            return chk.status === 0 && jsonDiags(chk.stdout).filter((d) => d.code !== 'W411').length === 0 && tst.status === 0 && jsonDiags(tst.stdout).length === 0;
          },
          true,
        )
      );
    }

    case 'twelve_action_deep_chain_and_e506': {
      const body = `
type SmallCost = Int where self >= 1 and self <= 20
entity Tenant bound 2 { var tag: Int }
entity Vault bound 2 { static tenant: Tenant var budget: Int var spent: Int var killed: Bool }
entity Batch bound 2 { static vault: Vault var seq: Int var closed: Bool }
entity LogRow bound 4 { static batch: Batch static amount: Int }
state { killed_attempts: Int = 0 budget_refusals: Int = 0 log_count: Int = 0 }
action noop_ping() because "D1." { state.killed_attempts := state.killed_attempts }
action open_tenant() -> Tenant because "S1." { let t = create Tenant { tag: 0 } return t }
action tag_tenant(t: Tenant, n: SmallCost) because "D2." { t.tag := n }
action add_vault(t: Tenant) -> Vault because "S2." { let v = create Vault { tenant: t, budget: 10, spent: 0, killed: false } return v }
action set_budget(v: Vault, cap: SmallCost) because "Adjust." { v.budget := cap }
action activate_kill(v: Vault) because "Kill." { v.killed := true }
action clear_kill(v: Vault) because "Clear." { v.killed := false }
action touch_vault(v: Vault, n: SmallCost) because "D3." { v.budget := n + 1 }
action start_batch(v: Vault) -> Batch because "S3." { let b = create Batch { vault: v, seq: 1, closed: false } return b }
action bump_batch(b: Batch) because "D4." { b.seq := b.seq + 1 }
action record_log(b: Batch, cost: SmallCost) -> LogRow because "S5b." {
  requires not b.closed and not b.vault.killed and b.vault.spent + cost <= b.vault.budget
  let v = b.vault
  let row = create LogRow { batch: b, amount: cost }
  v.spent := v.spent + cost
  state.log_count := state.log_count + 1
  return row
}
action judge_and_reserve(b: Batch, cost: SmallCost) -> Bool because "S4-5." {
  requires not b.closed
  let v = b.vault
  let allowed = not v.killed and v.spent + cost <= v.budget
  if v.killed { state.killed_attempts := state.killed_attempts + 1 }
  else {
    if v.spent + cost > v.budget { state.budget_refusals := state.budget_refusals + 1 }
    else {
      v.spent := v.spent + cost
      state.log_count := state.log_count + 1
    }
  }
  return allowed
}
law killed_send_writes_no_log_rows [reachable] because "Killed." {
  for any step: next(state.killed_attempts) > state.killed_attempts implies next(state.log_count) == state.log_count and next(size(instances(LogRow))) == size(instances(LogRow))
}
law budget_refusal_writes_no_log_rows [reachable] because "Budget." {
  for any step: next(state.budget_refusals) > state.budget_refusals implies next(state.log_count) == state.log_count and next(size(instances(LogRow))) == size(instances(LogRow))
}
`;
      const makeAd = (buggy: boolean) => `export const liveEgress = {
  name: 'live_egress',
  async init() { return { seq: 0, vaults: new Map(), batches: new Map() }; },
  async step(d: any, call: { action: string; args: any }, h: any) {
    const a = call.args;
    switch (call.action) {
      case 'noop_ping': case 'tag_tenant': case 'touch_vault': case 'bump_batch': return { action: call.action, result: undefined };
      case 'record_log': d.vaults.get(d.batches.get(a.b).v).spent += a.cost; return { action: 'record_log', result: h.created('LogRow', 'l-' + (++d.seq)) };
      case 'open_tenant': return { action: 'open_tenant', result: h.created('Tenant', 't-' + (++d.seq)) };
      case 'add_vault': { const kh = h.created('Vault', 'v-' + (++d.seq)); d.vaults.set(kh, { budget: 10n, spent: 0n, killed: false }); return { action: 'add_vault', result: kh }; }
      case 'set_budget': d.vaults.get(a.v).budget = a.cap; return { action: 'set_budget', result: undefined };
      case 'activate_kill': d.vaults.get(a.v).killed = true; return { action: 'activate_kill', result: undefined };
      case 'clear_kill': d.vaults.get(a.v).killed = false; return { action: 'clear_kill', result: undefined };
      case 'start_batch': { const bh = h.created('Batch', 'b-' + (++d.seq)); d.batches.set(bh, { v: a.v }); return { action: 'start_batch', result: bh }; }
      case 'judge_and_reserve': {
        const v = d.vaults.get(d.batches.get(a.b).v);
        if (v.killed) return { action: 'judge_and_reserve', result: ${buggy ? 'true' : 'false'} };
        const ok = v.spent + a.cost <= v.budget;
        if (ok) v.spent += a.cost;
        return { action: 'judge_and_reserve', result: ok };
      }
    }
    throw new Error('Unhandled ' + call.action);
  },
  async teardown() {},
};`;
      return withTempWorkspace(
        '4bugs-1',
        {
          'canon.toml': '[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n[verification]\nfc_runs = 25\nfc_max_steps = 12\n',
          'specs/egress.canon': `canon 0.8\narea egress\n${body}`,
          'src/adapter.ts': makeAd(false),
        },
        (dir) => {
          const unbound = runCanonCli(['test', '--runs', '40', '--json'], { cwd: dir });
          if (unbound.status !== 0 || jsonDiags(unbound.stdout).length !== 0) return false;
          writeFileSync(join(dir, 'specs/egress.canon'), `canon 0.8\narea egress\n  binds adapter live_egress = "../src/adapter.ts"::liveEgress\n${body}`, 'utf8');
          writeFileSync(join(dir, 'src/adapter.ts'), makeAd(true), 'utf8');
          const buggy = runCanonCli(['test', '--adapter', 'live_egress', '--runs', '40', '--json'], { cwd: dir });
          writeFileSync(join(dir, 'src/adapter.ts'), makeAd(false), 'utf8');
          const fixed = runCanonCli(['test', '--adapter', 'live_egress', '--runs', '40', '--json'], { cwd: dir });
          return (
            buggy.status === 1 &&
            jsonDiags(buggy.stdout).some((d) => d.code === 'E506' && d.message.includes('judge_and_reserve')) &&
            fixed.status === 0 &&
            jsonDiags(fixed.stdout).length === 0
          );
        },
        true,
      );
    }

    case 'example_trace_prefix_seeding': {
      return withTempWorkspace(
        '4bugs-prefix',
        {
          'canon.toml': '[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n[verification]\nfc_runs = 12\nfc_max_steps = 3\n',
          'specs/deep_seed.canon': `canon 0.8
area deep_seed
  binds adapter ad = "../src/ad.ts"::ad
state { stage: Int = 0 secret_hit: Bool = false }
type StageNum = Int where self >= 1 and self <= 6
action step_to(target: StageNum) because "Advances." {
  requires target == state.stage + 1
  state.stage := target
  if target == 5 { state.secret_hit := true }
}
law reaches_stage_5 [reachable] because "Hits stage 5." {
  for any step: next(state.secret_hit) and not state.secret_hit implies next(state.stage) == 5
}
example "reach stage 4" because "Primes stage 4." {
  step step_to(1)
  step step_to(2)
  step step_to(3)
  step step_to(4)
  expect state.stage == 4
}
`,
          'src/ad.ts': `export const ad = { name: 'ad', async init() { return { stage: 0n }; }, async step(d: { stage: bigint }, c: { args: { target: bigint } }) { d.stage = c.args.target; return { action: 'step_to', result: undefined }; }, async teardown() {} };`,
        },
        (dir) => {
          const res = runCanonCli(['test', '--adapter', 'ad', '--runs', '12', '--json'], { cwd: dir });
          return res.status === 0 && jsonDiags(res.stdout).length === 0;
        },
        true,
      );
    }

    case 'unbound_oracle_reachable_e506_and_w406': {
      return withTempWorkspace(
        'ledger-1',
        {
          'canon.toml': '[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n[verification]\nfc_runs = 25\nfc_max_steps = 10\n',
          'specs/lockbox.canon': `canon 0.8
area lockbox
state { stage: Int = 0 bug_hit: Bool = false ghost: Bool = false }
action step_stage(advance: Bool) because "Advances." {
  requires advance
  state.stage := state.stage + 1
  if state.stage >= 2 { state.bug_hit := true }
}
law no_bug_hit [reachable] because "Must stay false." { for any step: not state.bug_hit }
law unreachable_branch [reachable] because "Vacuous." { for any step: state.ghost implies false }
example "single step" because "Step 1." {
  step step_stage(true)
  expect not state.bug_hit
}
`,
        },
        (dir) => {
          const failRes = runCanonCli(['test', '--json'], { cwd: dir });
          const failDiags = jsonDiags(failRes.stdout);
          const e506 = failDiags.find((d) => d.code === 'E506');
          const fixedSpec = readFileSync(join(dir, 'specs/lockbox.canon'), 'utf8').replace('state.bug_hit := true', 'state.bug_hit := false');
          writeFileSync(join(dir, 'specs/lockbox.canon'), fixedSpec, 'utf8');
          const okRes = runCanonCli(['test', '--json'], { cwd: dir });
          return (
            failRes.status === 1 &&
            e506 !== undefined &&
            e506.message.includes('no_bug_hit') &&
            e506.message.includes('Trace:') &&
            okRes.status === 0 &&
            jsonDiags(okRes.stdout).some((d) => d.code === 'W406' && d.message.includes('unreachable_branch'))
          );
        },
        true,
      );
    }

    case 'dep_arb_seed_from_example_traces': {
      return withTempWorkspace(
        'ledger-2',
        {
          'canon.toml': '[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n[verification]\nfc_runs = 20\nfc_max_steps = 8\n',
          'specs/tenancy.canon': `canon 0.8
area tenancy
entity Account bound 2 { var active: Bool }
entity Tenant bound 2 { var account: Account }
entity Vault bound 2 { var tenant: Tenant var is_secret: Bool }
entity AgentToken bound 2 { var account: Account var enabled: Bool }
action register_account() -> Account because "Account." {
  let a = create Account { active: true }
  return a
}
action create_tenant(a: Account) -> Tenant because "Tenant." {
  let t = create Tenant { account: a }
  return t
}
action create_vault(t: Tenant) -> Vault because "Vault." {
  let v = create Vault { tenant: t, is_secret: false }
  return v
}
action make_vault_secret(v: Vault) because "Secret." { v.is_secret := true }
action issue_agent_token(a: Account) -> AgentToken because "Token." {
  let tok = create AgentToken { account: a, enabled: true }
  return tok
}
action noop_a(a: Account) because "D1." { a.active := a.active }
action noop_b(a: Account) because "D2." { a.active := a.active }
example "setup" because "4-step." {
  step a = register_account()
  step t = create_tenant(a)
  step v = create_vault(t)
  step make_vault_secret(v)
  step tok = issue_agent_token(a)
  expect v.is_secret and tok.enabled
}
`,
          'specs/egress.canon': `canon 0.8
area egress
  reads tenancy
use tenancy::{ Vault, AgentToken }
state { routed: Int = 0 }
action record_check(x: Int) because "Check." { state.routed := x }
law imported_secret_vault_never_routes [reachable] because "Hits secret vault + token." {
  for any step: (exists(v in instances(tenancy::Vault): v.is_secret) and exists(tok in instances(tenancy::AgentToken): tok.enabled)) implies state.routed >= -1000000
}
example "basic" because "Covers." {
  step record_check(1)
  expect state.routed == 1
}
`,
        },
        (dir) => {
          const tenAst = parse(readFileSync(join(dir, 'specs/tenancy.canon'), 'utf8'), 'specs/tenancy.canon').ast!;
          const egAst = parse(readFileSync(join(dir, 'specs/egress.canon'), 'utf8'), 'specs/egress.canon').ast!;
          const chk = checkSpecSources([
            { path: 'specs/tenancy.canon', content: readFileSync(join(dir, 'specs/tenancy.canon'), 'utf8') },
            { path: 'specs/egress.canon', content: readFileSync(join(dir, 'specs/egress.canon'), 'utf8') },
          ]);
          void tenAst;
          void egAst;
          const egressArea = chk.program.areas.get('egress')!;
          const tsCode = generateOracleCode(egressArea, chk.program);
          if (!tsCode.includes('$seedDep_tenancy') || tsCode.includes('as unknown as')) return false;
          const genPath = join(dir, 'egress.oracle.gen.ts');
          writeFileSync(genPath, tsCode, 'utf8');
          if (runStrictTscCheck([genPath], dir) !== '') return false;
          const probe = runAsyncProbe<{ ok: boolean }>(
            dir,
            `import * as fc from 'fast-check';
import * as mod from ${JSON.stringify(genPath)};
const worlds = fc.sample(mod.arbValidWorld(), { numRuns: 40, seed: 7 });
const secretHits = worlds.filter((w: any) => [...w.imported.tenancy.entities.Vault.values()].some((v: any) => v.is_secret === true)).length;
const tokenHits = worlds.filter((w: any) => [...w.imported.tenancy.entities.AgentToken.values()].some((t: any) => t.enabled === true)).length;
console.log(JSON.stringify({ ok: secretHits > 0 && tokenHits > 0 }));`,
          );
          if (!probe.ok) return false;
          const res = runCanonCli(['test', '--json'], { cwd: dir });
          return res.status === 0 && !jsonDiags(res.stdout).some((d) => d.code === 'W406' && d.message.includes('imported_secret_vault_never_routes'));
        },
        true,
      );
    }

    case 'statement_hole_draft_vs_strict_cli': {
      const spec = `canon 0.8
area billing
state { active: Bool = true }
action process_charge(rare_edge: Bool) because "Open hole." {
  if rare_edge { ?("Should rare_edge revoke sessions or ignore?") } else { state.active := false }
}
example "normal" because "Happy." {
  step process_charge(false)
  expect not state.active
}
example "rare" because "Hole." {
  step process_charge(true)
  expect not state.active
}
`;
      const formatted = format(parse(spec, 'specs/billing.canon').ast!);
      return withTempWorkspace(
        'ledger-3',
        {
          'canon.toml': '[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n[verification]\nfc_runs = 5\nfc_max_steps = 4\n',
          'specs/billing.canon': formatted,
        },
        (dir) => {
          const strictChk = runCanonCli(['check', '--json'], { cwd: dir });
          const draftChk = runCanonCli(['check', '--draft', '--json'], { cwd: dir });
          const draftTest = runCanonCli(['test', '--draft', '--json'], { cwd: dir });
          const draftChkD = jsonDiags(draftChk.stdout);
          const draftTestD = jsonDiags(draftTest.stdout);
          return (
            formatted.includes('?("Should rare_edge revoke sessions or ignore?")') &&
            strictChk.status === 1 &&
            jsonDiags(strictChk.stdout).some((d) => d.code === 'E305') &&
            draftChk.status === 0 &&
            !draftChkD.some((d) => d.code === 'E401') &&
            draftChkD.some((d) => d.code === 'W414' && d.message.includes('rare')) &&
            draftTest.status === 0 &&
            draftTestD.some((d) => d.code === 'W414') &&
            !draftTestD.some((d) => d.code === 'E401' || d.code === 'E506')
          );
        },
        true,
      );
    }

    case 'map_comprehension_bulk_update': {
      const spec = `canon 0.8
area access
state { roles: Map<(String, String), String> = map_of([]) }
invariant valid_roles because "OK." { count(map_of([k -> "viewer" for k in keys(state.roles) where k.0 != ""])) >= 0 }
action seed_pair(acc: String, vault: String, role: String) because "Seed." { state.roles := map_of([(acc, vault) -> role]) }
action upgrade_vault_roles(vault: String) because "Bulk update." {
  state.roles := map_of([k -> if k.1 == vault then "admin" else unwrap_or(get(state.roles, k), "viewer") for k in keys(state.roles) where k.0 != ""])
}
example "bulk" because "Verifies." {
  step seed_pair("a1", "v1", "viewer")
  step upgrade_vault_roles("v1")
  expect get(state.roles, ("a1", "v1")) == some("admin")
}
`;
      const formatted = format(parse(spec, 'specs/access.canon').ast!);
      return withTempWorkspace(
        'ledger-5',
        {
          'canon.toml': '[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n[verification]\nfc_runs = 10\nfc_max_steps = 4\n',
          'specs/access.canon': formatted,
        },
        (dir) => {
          const chk = runCanonCli(['check', '--json'], { cwd: dir });
          const gen = runCanonCli(['codegen', '--out-dir', '.canon-gen'], { cwd: dir });
          const genPath = join(dir, '.canon-gen/access.oracle.gen.ts');
          const tst = runCanonCli(['test', '--json'], { cwd: dir });
          return (
            formatted.includes('map_of([k -> if k.1 == vault') &&
            chk.status === 0 &&
            jsonDiags(chk.stdout).length === 0 &&
            gen.status === 0 &&
            !readFileSync(genPath, 'utf8').includes('as unknown as') &&
            runStrictTscCheck([genPath], dir) === '' &&
            tst.status === 0 &&
            jsonDiags(tst.stdout).length === 0
          );
        },
        true,
      );
    }

    case 'deterministic_seed_default_and_override': {
      const makeCfg = (extra = '') =>
        `[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n[verification]\nfc_runs = 12\nfc_max_steps = 5\n${extra}`;
      const spec = `canon 0.8
area counter
  binds adapter counter_live = "../src/counter.ts"::counterAdapter
type SmallDelta = Int where self >= 1 and self <= 50
state { count: Int = 0 }
invariant nonneg because "Nonneg." { state.count >= 0 }
action add(delta: SmallDelta) -> Int because "Adds." {
  let nxt = state.count + delta
  state.count := nxt
  return nxt
}
action sub(delta: SmallDelta) -> Int because "Subs." {
  let nxt = if state.count >= delta then state.count - delta else state.count
  state.count := nxt
  return nxt
}
example "ex" because "Seeded." {
  step a = add(10)
  step b = sub(4)
  expect a == 10 and b == 6 and state.count == 6
}
`;
      return withTempWorkspace(
        'ledger-6',
        { 'canon.toml': makeCfg(), 'specs/counter.canon': spec, 'src/counter.ts': '// placeholder\n' },
        (dir) => {
          const traceFile = join(dir, 'trace.log');
          writeFileSync(
            join(dir, 'src/counter.ts'),
            `import { appendFileSync } from 'node:fs';
const TRACE_FILE = ${JSON.stringify(traceFile)};
export const counterAdapter = {
  name: 'counter_live',
  async init() { appendFileSync(TRACE_FILE, 'init\\n', 'utf8'); return { count: 0n }; },
  async step(drv: { count: bigint }, call: { action: string; args: { delta: bigint } }) {
    appendFileSync(TRACE_FILE, call.action + ':' + String(call.args.delta) + '\\n', 'utf8');
    if (call.action === 'add') drv.count += call.args.delta;
    else if (call.action === 'sub' && drv.count >= call.args.delta) drv.count -= call.args.delta;
    return { action: call.action, result: drv.count };
  },
  async project(drv: { count: bigint }) { return { entities: {}, state: { count: drv.count } }; },
  async teardown() {},
};
`,
            'utf8',
          );
          const readTrace = (args: string[]) => {
            if (existsSync(traceFile)) unlinkSync(traceFile);
            const r = runCanonCli(args, { cwd: dir });
            if (r.status !== 0 || jsonDiags(r.stdout).length !== 0) return null;
            return readFileSync(traceFile, 'utf8');
          };
          const badSeed = runCanonCli(['test', '--seed', 'not_an_int'], { cwd: dir });
          const d1 = readTrace(['test', '--json']);
          const d2 = readTrace(['test', '--json']);
          const s1 = readTrace(['test', '--seed', '999', '--json']);
          const s2 = readTrace(['test', '--seed', '999', '--json']);
          writeFileSync(join(dir, 'canon.toml'), makeCfg('fc_seed = 999\n'), 'utf8');
          const c999 = readTrace(['test', '--json']);
          return (
            badSeed.status === 2 &&
            d1 !== null &&
            d1.length > 20 &&
            d1 === d2 &&
            s1 !== null &&
            s1 === s2 &&
            s1 !== d1 &&
            c999 === s1
          );
        },
        true,
      );
    }

    case 'twin_adapter_match_and_divergent_e506': {
      const vaultSpec = `canon 0.8
area twin_vault
  binds adapter mem_a = "./adapters.ts"::memAdapter
  binds adapter db_a = "./adapters.ts"::dbAdapter
  binds adapter bad_db = "./adapters.ts"::badDbAdapter
entity Vault bound 3 { var bal: Int }
state { total: Int = 0 }
action open_vault() -> Vault because "Opens." {
  let v = create Vault { bal: 0 }
  return v
}
action deposit(v: Vault, amt: Int) -> Int ! String because "Deposits." {
  refuse when amt <= 0 => "non_positive"
  v.bal := v.bal + amt
  state.total := state.total + amt
  return next(v.bal)
}
env action force_wipe() -> Unit because "Env." { state.total := 0 }
query peek_bal(v: Vault) -> Int because "Reads." { return v.bal }
`;
      const adaptersTs = `function mkAdapter(name: string, opts: { supportsEnv?: boolean; divergeOnSecondDeposit?: boolean } = {}) {
  return {
    name,
    supportsEnvActions: Boolean(opts.supportsEnv),
    teardowns: 0,
    async init() { return { seq: 0, map: new Map(), total: 0n }; },
    async step(drv: any, call: any, handles: any) {
      if (call.action === 'open_vault') { const rid = 'id-' + (++drv.seq); drv.map.set(rid, 0n); return { action: 'open_vault', result: handles.created('Vault', rid) }; }
      if (call.action === 'deposit') {
        const rid = handles.toReal(call.args.v); const amt = call.args.amt;
        if (amt <= 0n) return { action: 'deposit', result: { ok: false, value: 'non_positive' } };
        const nextBal = (drv.map.get(rid) ?? 0n) + amt; drv.map.set(rid, nextBal); drv.total += amt;
        if (opts.divergeOnSecondDeposit && drv.total > 0n) drv.total += 1n;
        return { action: 'deposit', result: { ok: true, value: nextBal } };
      }
      if (call.action === 'force_wipe') { if (!opts.supportsEnv) throw new Error('unexpected env'); drv.total = 0n; return { action: 'force_wipe', result: undefined }; }
      throw new Error('Unknown ' + call.action);
    },
    async query(drv: any, call: any, handles: any) { return { query: 'peek_bal', result: drv.map.get(handles.toReal(call.args.v)) ?? 0n }; },
    async project(drv: any, handles: any) {
      const Vault = new Map(); for (const [rid, bal] of drv.map.entries()) Vault.set(handles.toSpec('Vault', rid), { bal });
      return { entities: { Vault }, state: { total: drv.total } };
    },
    async teardown() { this.teardowns++; },
  };
}
export const memAdapter = mkAdapter('mem_a', { supportsEnv: true });
export const dbAdapter = mkAdapter('db_a', { supportsEnv: false });
export const badDbAdapter = mkAdapter('bad_db', { divergeOnSecondDeposit: true });
`;
      return withTempWorkspace(
        'twin-7c',
        { 'twin_vault.canon': vaultSpec, 'adapters.ts': adaptersTs },
        (dir) =>
          runAsyncProbe<{ ok: boolean }>(
            dir,
            `import { parse, checkProgram, DEFAULT_CANON_CONFIG } from ${coreImport};
import { loadAreaBoundAdapters, writeAndLoadAreaOracle } from ${loaderImport};
import { resolveTsTargetConfig } from ${pluginImport};
import { runTwinAdapterTests } from ${twinImport};
const spec = ${JSON.stringify(vaultSpec)};
const chk = checkProgram([{ file: 'twin_vault.canon', ast: parse(spec, 'twin_vault.canon', { checkFileName: false }).ast! }]);
const area = chk.program.areaOrder[0]!;
const cfg = { ...DEFAULT_CANON_CONFIG, verification: { ...DEFAULT_CANON_CONFIG.verification, fc_runs: 8, fc_max_steps: 5 } };
const loaded = await loadAreaBoundAdapters(area, ${JSON.stringify(dir)}, resolveTsTargetConfig(cfg).tsconfig);
const { oracle, oraclePath } = await writeAndLoadAreaOracle(area, chk.program, ${JSON.stringify(join(dir, 'gen'))});
const ctx = { area, program: chk.program, config: cfg, workspaceRoot: ${JSON.stringify(dir)}, oracle, oraclePath, boundAdapters: loaded.adapters };
const mem = loaded.adapters.find((b) => b.specName === 'mem_a')!;
const db = loaded.adapters.find((b) => b.specName === 'db_a')!;
const bad = loaded.adapters.find((b) => b.specName === 'bad_db')!;
const okRes = await runTwinAdapterTests(ctx, mem, db);
const failRes = await runTwinAdapterTests({ ...ctx, cliRuns: 24 }, mem, bad);
const ok =
  okRes.crashes.length === 0 && okRes.diagnostics.length === 0 && okRes.testsRun > 0 &&
  failRes.crashes.length === 0 && failRes.diagnostics.length >= 1 && failRes.diagnostics[0]!.code === 'E506' &&
  failRes.diagnostics[0]!.message.includes('bad_db') &&
  (mem.adapter as any).teardowns > 0 && (bad.adapter as any).teardowns > 0;
console.log(JSON.stringify({ ok }));`,
          ).ok,
        true,
      );
    }

    case 'law_runners_schema_pure_any_and_e510': {
      const spec = `canon 0.8
area pure_any_area
  codec with { field_case: "camel", option: "undefined", int: "number" }
  binds schema Entry = "./bindings.ts"::entryZodSchema
  binds schema StdItem = "./bindings.ts"::itemStdSchema
  binds fn scale_score(x: Int) -> Int = "./bindings.ts"::scaleScore
  binds adapter good_ad = "./bindings.ts"::goodAdapter
  binds adapter stub_ad = "./bindings.ts"::stubAdapter
record Entry { user_score: Int, note: String? }
record StdItem { code_val: Int }
state { count: Int = 0 }
action bump(delta: Int) -> Int because "Bumps." {
  requires delta >= 0
  state.count := state.count + delta
  return state.count
}
law ext_pure_ok [pure] because "Doubles." { for any x: Int: x > 0 implies scale_score(x) == x * 2 }
law vacuous_cond [pure] because "Vacuous." { for any x: Bool: (x and not x) implies scale_score(1) == 2 }
law any_state_ok [any] because "Nonneg." { state.count >= 0 }
law mono_step_good [any on good_ad] because "Mono." { for any step(d: Int) -> r: next(state.count) >= state.count }
law stub_requires_hydrate [any on stub_ad] because "Needs hydrate." { state.count >= 0 }
`;
      const bindings = `export const entryZodSchema = {
  safeParse(v: any) { return v && typeof v === 'object' && typeof v.userScore === 'number' && Number.isInteger(v.userScore) && (v.note === undefined || typeof v.note === 'string') ? { success: true, data: v } : { success: false, error: { message: 'bad' } }; },
};
export const itemStdSchema = {
  '~standard': { version: 1, vendor: 'test', validate(v: any) { return v && typeof v === 'object' && typeof v.codeVal === 'number' ? { value: v } : { issues: [{ message: 'bad' }] }; } },
};
export function scaleScore(n: number) { return n * 2; }
export const goodAdapter = {
  name: 'good_ad',
  async init() { return { count: 0n }; },
  async hydrate(s: any) { return { count: s.state.count }; },
  async project(d: any) { return { entities: {}, state: { count: d.count } }; },
  async step(d: any, call: any) { const pre = d.count; d.count += call.args.delta; return { action: 'bump', result: pre }; },
};
export const stubAdapter = { name: 'stub_ad', async init() { return {}; }, async step() { return 0n; } };
`;
      const badBindings = bindings
        .replace(`typeof v.userScore === 'number'`, `typeof v.wrongField === 'string'`)
        .replace('return n * 2;', 'return n + 1;')
        .replace('d.count += call.args.delta;', 'd.count -= call.args.delta;');
      const missSpec = `canon 0.8\narea missing_schema_area\n  binds schema Item = "./missing.ts"::itemSchema\nrecord Item { id: Int }\n`;
      return withTempWorkspace(
        'laws-7d',
        { 'pure_any_area.canon': spec, 'bindings.ts': bindings },
        (dir) =>
          runAsyncProbe<{ ok: boolean }>(
            dir,
            `import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parse, checkProgram, DEFAULT_CANON_CONFIG } from ${coreImport};
import { loadAreaBoundAdapters, writeAndLoadAreaOracle } from ${loaderImport};
import { runAreaLawTests } from ${lawImport};
async function runDir(sub: string, file: string, src: string, b?: string) {
  const wd = join(${JSON.stringify(dir)}, sub);
  mkdirSync(wd, { recursive: true });
  writeFileSync(join(wd, file), src, 'utf8');
  if (b !== undefined) writeFileSync(join(wd, 'bindings.ts'), b, 'utf8');
  const chk = checkProgram([{ file, ast: parse(src, file, { checkFileName: false }).ast! }]);
  const area = chk.program.areaOrder[0]!;
  const loaded = await loadAreaBoundAdapters(area, wd, 'tsconfig.json');
  const { oracle, oraclePath } = await writeAndLoadAreaOracle(area, chk.program, join(wd, 'gen'));
  return runAreaLawTests({ area, program: chk.program, config: DEFAULT_CANON_CONFIG, workspaceRoot: wd, oracle, oraclePath, cliRuns: 8, boundAdapters: loaded.adapters });
}
const s1 = await runDir('ok', 'pure_any_area.canon', ${JSON.stringify(spec)}, ${JSON.stringify(bindings)});
const s2 = await runDir('bad', 'pure_any_area.canon', ${JSON.stringify(spec)}, ${JSON.stringify(badBindings)});
const s3 = await runDir('miss', 'missing_schema_area.canon', ${JSON.stringify(missSpec)});
const ok =
  s1.crashes.length === 0 &&
  s1.diagnostics.some((d) => d.code === 'W406' && d.message.includes('vacuous_cond')) &&
  s1.diagnostics.some((d) => d.code === 'E510' && d.message.includes('stub_requires_hydrate')) &&
  s1.diagnostics.filter((d) => d.code === 'E501' || d.code === 'E502' || d.code === 'E506').length === 0 &&
  s2.diagnostics.some((d) => d.code === 'E502') &&
  s2.diagnostics.some((d) => d.code === 'E506' && d.message.includes('ext_pure_ok')) &&
  s2.diagnostics.some((d) => d.code === 'E506' && d.message.includes('good_ad')) &&
  s3.diagnostics.some((d) => d.code === 'E501');
console.log(JSON.stringify({ ok }));`,
          ).ok,
        true,
      );
    }

    case 'ts_concurrency_safe_racy_empty_and_typed': {
      const bankSpec = `canon 0.8
area conc_bank
  binds adapter no_hyd = "./bank-adapters.ts"::noHydrateAdapter
  binds adapter safe_bank = "./bank-adapters.ts"::safeBankAdapter
  binds adapter racy_bank = "./bank-adapters.ts"::racyBankAdapter
entity Bucket bound 3 { var units: Int }
type SmallInt = Int where self >= 1 and self <= 5
state { reserved: Int = 0 }
action open_bucket() -> Bucket because "Opens." {
  let b = create Bucket { units: 5 }
  return b
}
action reserve(b: Bucket, n: SmallInt) -> Bool because "Reserves." {
  let can_take = b.units >= n
  if can_take {
    b.units := b.units - n
    state.reserved := state.reserved + n
  }
  return can_take
}
`;
      const bankAd = `export const noHydrateAdapter = { name: 'no_hyd', async init() { return {}; }, async step() { return true; } };
function mkBank(name: string, racy: boolean) {
  return {
    name,
    async init() { return { seq: 0, buckets: new Map(), reserved: 0, lock: Promise.resolve() }; },
    async hydrate(s: any, handles: any) {
      const buckets = new Map(); let maxSeq = 0;
      for (const [h, row] of s.entities.Bucket.entries()) { const rid = 'b-' + h; handles.bind(h, rid); buckets.set(rid, row.units); maxSeq++; }
      return { seq: maxSeq, buckets, reserved: s.state.reserved, lock: Promise.resolve() };
    },
    async project(drv: any, handles: any) {
      const Bucket = new Map(); for (const [rid, units] of drv.buckets.entries()) Bucket.set(handles.toSpec('Bucket', rid), { units });
      return { entities: { Bucket }, state: { reserved: drv.reserved } };
    },
    async step(drv: any, call: any, handles: any) {
      const exec = async () => {
        if (call.action === 'open_bucket') { const rid = 'b-' + (++drv.seq) + '-' + Math.random().toString(36).slice(2, 6); drv.buckets.set(rid, 5); return { action: 'open_bucket', result: handles.created('Bucket', rid) }; }
        if (call.action === 'reserve') {
          const rid = handles.toReal(call.args.b); const n = call.args.n; const avail = drv.buckets.get(rid) ?? 0;
          if (racy) await Promise.resolve();
          if (avail >= n) { drv.buckets.set(rid, avail - n); drv.reserved += n; return { action: 'reserve', result: true }; }
          return { action: 'reserve', result: false };
        }
        throw new Error('Unknown ' + call.action);
      };
      if (racy) return exec();
      const next = drv.lock.then(exec, exec);
      drv.lock = next.then(() => undefined, () => undefined);
      return next;
    },
  };
}
export const safeBankAdapter = mkBank('safe_bank', false);
export const racyBankAdapter = mkBank('racy_bank', true);
`;
      const emptySpec = `canon 0.8\narea ts_empty\n  binds adapter ad = "./ad.ts"::ad\nstate { claimed: Bool = false }\naction claim() -> Bool because "One-shot." {\n  requires not state.claimed\n  state.claimed := true\n  return true\n}\n`;
      const typedSpec = `canon 0.8\narea ts_typed\n  binds adapter safe_str = "./ad.ts"::safeStr\nentity Bucket bound 3 { var label: String }\naction open_literal() -> List<String> because "Returns literals." {\n  let b = create Bucket { label: "x" }\n  return ["Bucket#1", "ok"]\n}\n`;
      return withTempWorkspace(
        'conc-7e',
        {
          'canon.toml': '[project]\nspecs_dir = "specs"\ngen_dir = "gen"\n\n[verification]\nfc_runs = 4\nfc_max_steps = 3\n',
          'specs/conc_bank.canon': bankSpec.replaceAll('./bank-adapters.ts', '../bank-adapters.ts'),
          'bank-adapters.ts': bankAd,
        },
        (dir) => {
          const probe = runAsyncProbe<{ ok: boolean }>(
            dir,
            `import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse, checkProgram, DEFAULT_CANON_CONFIG } from ${coreImport};
import { loadAreaBoundAdapters, writeAndLoadAreaOracle } from ${loaderImport};
import { runConcurrencyTests } from ${concImport};
async function setup(sub: string, file: string, src: string, files: Record<string, string>, extraCfg: any = {}) {
  const wd = join(${JSON.stringify(dir)}, sub);
  mkdirSync(wd, { recursive: true });
  writeFileSync(join(wd, file), src, 'utf8');
  for (const [k, v] of Object.entries(files)) writeFileSync(join(wd, k), v, 'utf8');
  const chk = checkProgram([{ file, ast: parse(src, file, { checkFileName: false }).ast! }]);
  const area = chk.program.areaOrder[0]!;
  const cfg = { ...DEFAULT_CANON_CONFIG, ...extraCfg };
  const loaded = await loadAreaBoundAdapters(area, wd, 'tsconfig.json', undefined, undefined, { config: cfg, program: chk.program });
  const { oracle, oraclePath } = await writeAndLoadAreaOracle(area, chk.program, join(wd, 'gen'));
  return { area, program: chk.program, config: cfg, workspaceRoot: wd, oracle, oraclePath, boundAdapters: loaded.adapters };
}
const bCtx = await setup('bank', 'conc_bank.canon', ${JSON.stringify(bankSpec)}, { 'bank-adapters.ts': ${JSON.stringify(bankAd)} }, {
  verification: { ...DEFAULT_CANON_CONFIG.verification, fc_runs: 6, fc_max_steps: 3, adapters: { racy_bank: { fc_runs: 6, concurrency_trials: 4 }, safe_bank: { fc_runs: 6, concurrency_trials: 3 } } },
});
const noHyd = await runConcurrencyTests(bCtx, bCtx.boundAdapters.find((b) => b.specName === 'no_hyd')!);
const safeRes = await runConcurrencyTests(bCtx, bCtx.boundAdapters.find((b) => b.specName === 'safe_bank')!);
const racyRes = await runConcurrencyTests(bCtx, bCtx.boundAdapters.find((b) => b.specName === 'racy_bank')!);

const eCtx = await setup('empty', 'ts_empty.canon', ${JSON.stringify(emptySpec)}, {
  'ad.ts': 'export const ad = { name: "ad", async init() { return { claimed: false }; }, async hydrate(s: any) { return { claimed: s.state.claimed }; }, async project(d: any) { return { entities: {}, state: { claimed: d.claimed } }; }, async step(d: any) { d.claimed = true; return { action: "claim", result: true }; } };',
});
const emptyRes = await runConcurrencyTests(eCtx, eCtx.boundAdapters[0]!);

const tCtx = await setup('typed', 'ts_typed.canon', ${JSON.stringify(typedSpec)}, {
  'ad.ts': 'export const safeStr = { name: "safe_str", async init() { return { seq: 0, buckets: new Map(), lock: Promise.resolve() }; }, async hydrate(s: any, h: any) { const buckets = new Map(); for (const [eh, row] of s.entities.Bucket.entries()) { const rid = "b-" + eh; h.bind(eh, rid); buckets.set(rid, row.label); } return { seq: buckets.size, buckets, lock: Promise.resolve() }; }, async project(d: any, h: any) { const Bucket = new Map(); for (const [rid, label] of d.buckets.entries()) Bucket.set(h.toSpec("Bucket", rid), { label }); return { entities: { Bucket }, state: {} }; }, async step(d: any, _c: any, h: any) { const next = d.lock.then(async () => { await Promise.resolve(); const rid = "b-" + (++d.seq); d.buckets.set(rid, "x"); h.created("Bucket", rid); return { action: "open_literal", result: ["Bucket#1", "ok"] }; }); d.lock = next.then(() => undefined, () => undefined); return next; } };',
}, { verification: { ...DEFAULT_CANON_CONFIG.verification, fc_runs: 6, fc_max_steps: 3 } });
const typedRes = await runConcurrencyTests(tCtx, tCtx.boundAdapters[0]!);
const ok =
  noHyd.testsRun === 0 && noHyd.diagnostics.some((d) => d.code === 'E510') &&
  safeRes.crashes.length === 0 && safeRes.diagnostics.length === 0 && safeRes.testsRun > 0 &&
  racyRes.crashes.length === 0 && racyRes.diagnostics.some((d) => d.code === 'E506') &&
  emptyRes.testsRun === 0 && emptyRes.diagnostics.some((d) => d.code === 'W406' && d.message.includes('exercised 0 trials')) &&
  typedRes.crashes.length === 0 && typedRes.diagnostics.length === 0 && typedRes.testsRun > 0;
console.log(JSON.stringify({ ok }));`,
          );
          if (!probe.ok) return false;
          const okCli = runCanonCli(['test', '--adapter', 'safe_bank', '--concurrency', '--runs', '4', '--json'], { cwd: dir });
          const badCli = runCanonCli(['test', '--adapter', 'racy_bank', '--concurrency', '--runs', '4', '--json'], { cwd: dir });
          return okCli.status === 0 && badCli.status === 1 && jsonDiags(badCli.stdout).some((d) => d.code === 'E506');
        },
        true,
      );
    }

    case 'step_handles_queries_env_witness_replay': {
      const specSrc = `canon 0.8
area alloc
  binds adapter good = "../src/adapters.ts"::goodAdapter
  binds adapter bad_order = "../src/adapters.ts"::badOrderAdapter
  binds adapter bad_choose = "../src/adapters.ts"::badChooseAdapter
  binds adapter bad_refuse_create = "../src/adapters.ts"::badRefuseCreateAdapter
  binds adapter bad_query = "../src/adapters.ts"::badQueryAdapter
  binds adapter ignore_env = "../src/adapters.ts"::ignoreEnvAdapter
  binds adapter check_env = "../src/adapters.ts"::checkEnvAdapter
enum Err = empty_items | negative_tag
atom Key bound 2
entity Item bound 4 { static key: Key static pick: Int var tag: Int }
state { total: Int = 0 }
query item_tag(i: Item) -> Int because "Reads." { return i.tag }
action spawn_chosen(k: Key, cands: List<Int>) -> List<Item> ! Err because "Chooses." {
  refuse when len(cands) == 0 => empty_items
  let picked = choose x in cands where x > 0
  refuse when picked < 2 => negative_tag
  let created_items = create_each c in [1, 2] => Item { key: k, pick: picked, tag: c }
  state.total := state.total + len(created_items)
  return created_items
}
env action tick() because "Env." { state.total := state.total + 100 }
law positive_total [reachable] because "Nonneg." { state.total >= 0 }
law impossible_trigger [reachable] because "W406." { for any step -> res: state.total == -999999 implies is_ok(res) }
`;
      const witnessObj = {
        area: 'alloc',
        steps: [
          { action: 'spawn_chosen', args: { k: 'Key#1', cands: [{ $int: '2' }, { $int: '5' }] }, witnesses: { x: { $int: '2' } } },
          { query: 'item_tag', args: { i: 'Item#1' }, expectedOutcome: { query: 'item_tag', result: { $int: '1' } } },
        ],
      };
      return withTempWorkspace(
        'p7-7b-7f',
        {
          'canon.toml': `[project]\nspecs_dir = "specs"\ngen_dir = "gen"\n[verification]\nfc_runs = 15\nfc_max_steps = 8\nmax_parallel_slots = 2\n`,
          'specs/alloc.canon': specSrc,
          'src/adapters.ts': '// placeholder\n',
        },
        (dir) => {
          const parsedTrace = parseCanonicalTraceJson(JSON.stringify(witnessObj), 'witness.json');
          if (parsedTrace.steps.length !== 2) return false;
          const probe = runAsyncProbe<{ ok: boolean }>(
            dir,
            `import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse, checkProgram, DEFAULT_CANON_CONFIG, parseCanonicalTraceJson, replayCanonicalTrace } from ${coreImport};
import { loadAreaBoundAdapters, writeAndLoadAreaOracle } from ${loaderImport};
import { runAdapterModelTests } from ${testRunnerImport};
const chk = checkProgram([{ file: 'specs/alloc.canon', ast: parse(${JSON.stringify(specSrc)}, 'specs/alloc.canon').ast! }]);
const area = chk.program.areaOrder[0]!;
const { oraclePath, oracle } = await writeAndLoadAreaOracle(area, chk.program, ${JSON.stringify(join(dir, 'gen'))});
const adapterCode = \`import { ok, err } from \${JSON.stringify(oraclePath)};
function makeAdapter(name: string, opts: any = {}) {
  return {
    name,
    ...(opts.supportsEnv !== undefined ? { supportsEnvActions: opts.supportsEnv } : {}),
    async init() { return { items: new Map(), total: 0n, nextId: 1 }; },
    async step(d: any, call: any, h: any) {
      if (call.action === 'tick') { d.total += opts.wrongEnvStep ? 999n : 100n; return { action: 'tick', result: undefined }; }
      const cands = call.args.cands;
      if (cands.length === 0) { if (opts.createOnRefuse) h.created('Item', 'ghost'); return { action: 'spawn_chosen', result: err('empty_items') }; }
      const positives = cands.filter((x: bigint) => x > 0n);
      const picked = opts.badChoose ? -5n : positives[positives.length - 1]!;
      h.chose('x', picked);
      if (picked < 2n) { if (opts.createOnRefuse) h.created('Item', 'ghost'); return { action: 'spawn_chosen', result: err('negative_tag') }; }
      const specs: string[] = [];
      for (const tag of [1n, 2n]) { const realId = 'item-' + (d.nextId++); const specH = h.created('Item', realId); d.items.set(realId, { key: h.toReal(call.args.k), pick: picked, tag }); specs.push(specH); }
      if (opts.reverseCreates) h.created('Item', 'extra-' + (d.nextId++));
      d.total += 2n;
      return { action: 'spawn_chosen', result: ok(specs) };
    },
    async query(d: any, call: any, h: any) { const row = d.items.get(h.toReal(call.args.i)); return { query: 'item_tag', result: opts.badQuery ? row.tag + 1n : row.tag }; },
    async hydrate(s: any, h: any) {
      const d = { items: new Map(), total: s.state.total, nextId: s.entities.Item.size + 1 };
      for (const [eh, row] of s.entities.Item) { const rid = 'hyd-' + eh.replace('#', '-'); h.bind(eh, rid); d.items.set(rid, { key: h.toReal(row.key), pick: row.pick, tag: row.tag }); }
      return d;
    },
    async teardown() {},
    ...(opts.omitProject ? {} : {
      async project(d: any, h: any) {
        const Item = new Map();
        for (const [rid, row] of d.items) { const sh = h.toSpec('Item', rid); if (sh !== undefined) Item.set(sh, { key: h.toSpec('Key', row.key) ?? row.key, pick: row.pick, tag: row.tag }); }
        return { entities: { Item }, state: { total: d.total } };
      },
    }),
  };
}
export const goodAdapter = makeAdapter('good');
export const badOrderAdapter = makeAdapter('bad_order', { reverseCreates: true });
export const badChooseAdapter = makeAdapter('bad_choose', { badChoose: true });
export const badRefuseCreateAdapter = makeAdapter('bad_refuse_create', { createOnRefuse: true });
export const noProjectAdapter = makeAdapter('no_project', { omitProject: true });
export const badQueryAdapter = makeAdapter('bad_query', { badQuery: true });
export const ignoreEnvAdapter = makeAdapter('ignore_env', { supportsEnv: false, wrongEnvStep: true });
export const checkEnvAdapter = makeAdapter('check_env', { supportsEnv: true, wrongEnvStep: true });
\`;
writeFileSync(${JSON.stringify(join(dir, 'src/adapters.ts'))}, adapterCode, 'utf8');
const loaded = await loadAreaBoundAdapters(area, ${JSON.stringify(dir)}, 'tsconfig.json');
const runOne = (n: string) => runAdapterModelTests({ area, program: chk.program, config: DEFAULT_CANON_CONFIG, workspaceRoot: ${JSON.stringify(dir)}, oracle, oraclePath, cliRuns: 8, boundAdapters: [loaded.adapters.find((a) => a.specName === n)!] }, loaded.adapters.find((a) => a.specName === n)!);
const g = await runOne('good');
const bo = await runOne('bad_order');
const brc = await runOne('bad_refuse_create');
const bc = await runOne('bad_choose');
const bq = await runOne('bad_query');
const noProjMod = await import(${JSON.stringify(join(dir, 'src/adapters.ts'))});
const np = await runAdapterModelTests({ area, program: chk.program, config: DEFAULT_CANON_CONFIG, workspaceRoot: ${JSON.stringify(dir)}, oracle, oraclePath, cliRuns: 4, boundAdapters: [loaded.adapters[0]!] }, { specName: 'no_project', exportName: 'noProjectAdapter', moduleSpec: '../src/adapters.ts', endpoint: loaded.adapters[0]!.endpoint, adapter: noProjMod.noProjectAdapter });
const ie = await runOne('ignore_env');
const ce = await runOne('check_env');
const pt = parseCanonicalTraceJson(${JSON.stringify(JSON.stringify(witnessObj))}, 'witness.json');
const rg = await replayCanonicalTrace({ trace: pt, filePath: 'witness.json', area, oracle, adapter: loaded.adapters.find((a) => a.specName === 'good')!.adapter });
const rbq = await replayCanonicalTrace({ trace: pt, filePath: 'witness.json', area, oracle, adapter: loaded.adapters.find((a) => a.specName === 'bad_query')!.adapter });
const ok =
  loaded.diagnostics.length === 0 &&
  g.diagnostics.filter((d) => d.severity === 'error').length === 0 &&
  g.diagnostics.some((d) => d.code === 'W406' && d.message.includes('impossible_trigger')) &&
  bo.diagnostics.some((d) => d.code === 'E509') &&
  brc.diagnostics.some((d) => d.code === 'E509') &&
  bc.diagnostics.some((d) => d.code === 'E506') &&
  bq.diagnostics.some((d) => d.code === 'E506') &&
  np.diagnostics.some((d) => d.code === 'E510') &&
  ie.diagnostics.filter((d) => d.severity === 'error').length === 0 &&
  ce.diagnostics.some((d) => d.code === 'E506') &&
  rg.diagnostics.length === 0 && rg.stepsReplayed === 2 &&
  rbq.diagnostics.map((d) => d.code).join(',') === 'E506';
console.log(JSON.stringify({ ok }));`,
          );
          if (!probe.ok) return false;
          mkdirSync(join(dir, 'witnesses'), { recursive: true });
          writeFileSync(join(dir, 'witnesses/w1.json'), JSON.stringify(witnessObj), 'utf8');
          const cliOk = runCanonCli(['test', '--json', '--adapter', 'good', '--runs', '4', '--replay-witnesses', 'witnesses'], { cwd: dir });
          const cliFail = runCanonCli(['test', '--adapter', 'bad_choose', '--runs', '4'], { cwd: dir });
          return cliOk.status === 0 && jsonDiags(cliOk.stdout).some((d) => d.code === 'W406') && cliFail.status === 1;
        },
        true,
      );
    }

    default:
      throw new Error(`Unknown TsRunnerCase "${c}"`);
  }
}

/** Memoized TS codec & runtime handle probe bound by `canon_targets::live_ts_codec_case`. */
export const liveTsCodecCase = createMemoProbe(evalTsCodecCase);

/** Memoized TS runner/CLI probe bound by `canon_targets::live_ts_runner_case`. */
export const liveTsRunnerCase = createMemoProbe(evalTsRunnerCase);
