import { spawnSync } from 'node:child_process';
import { HandleTable, createRuntimeInitialState, type CanonValue, type EntityHandle } from '../../src/core/index.ts';
import { runRuntimeAction, stepRuntimeQuery } from '../../src/core/runtime.ts';
import { canonValueToWire, wireToCanonValue } from '../../src/targets/ts/codec-marshal.ts';
import { checkSpecSources, createMemoProbe, resolveCliBin, withTempWorkspace } from './probe-helpers.ts';

function jsonDiags(
  stdout: string,
): { readonly code: string; readonly message: string; readonly severity?: string; readonly area?: string }[] {
  const parsed = JSON.parse(stdout || '[]') as
    | { readonly code: string; readonly message: string; readonly severity?: string; readonly area?: string }[]
    | { readonly diagnostics?: { readonly code: string; readonly message: string; readonly severity?: string; readonly area?: string }[] };
  return Array.isArray(parsed) ? parsed : (parsed.diagnostics ?? []);
}

function evalTsCodecCase(c: string): boolean {
  switch (c) {
    case 'codec_wire_roundtrip_and_variants': {
      const checked = checkSpecSources([
        {
          path: 'codec_unit.canon',
          content: `canon 1.0\narea codec_unit\nenum Mode = fast | slow\nrecord Payload {\n  user_id: Int,\n  opt_note: String?,\n  stamp: Timestamp,\n}\ntype Msg = ping(Int) | pong\n`,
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
        variants: { ping: { tag_field: 'type', tag: 'PING', fields: ['seq'] }, pong: { tag_field: 'type', tag: 'PONG' } },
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
      const canonPing: CanonValue = { kind: 'union', typeName: 'Msg', variant: 'ping', ordinal: 0, args: [{ kind: 'int', value: 7n }] };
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
      const src = `canon 1.0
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

    case 'adapter_codec_isolates_workspace_case_and_option': {
      return withTempWorkspace(
        'adapter-codec-iso',
        {
          'canon.toml': `[project]
specs_dir = "specs"
gen_dir = ".canon-gen"
target = "typescript"

[targets.typescript]
tsconfig = "tsconfig.json"
test_runner = "bun"

[codec]
field_case = "camel"
option = "undefined"
int = "number"

[verification]
fc_runs = 8
fc_max_steps = 4
`,
          'tsconfig.json': '{"compilerOptions":{"target":"ES2022","module":"ESNext","moduleResolution":"bundler","strict":true}}\n',
          'specs/tenancy.canon': `canon 1.0

area tenancy
  binds fn normalize_note(rec: TenantInput) -> String = "../src/impl.ts"::normalizeNote
  binds adapter memory = "../src/impl.ts"::memoryAdapter

record TenantInput {
  display_name: String
  opt_note: Option<String>
}

entity Account bound 2 {
  static email_verified: Bool
  var opt_label: Option<String>
}

action open_account(email_verified: Bool, opt_label: Option<String>) -> Unit
  because "Creates an Account without returning a payload."
{
  let a = create Account {
    email_verified: email_verified,
    opt_label: opt_label,
  }
  return unit
}

example "normalize_note checks camel/undefined binds fn"
  because "binds fn still inherits workspace camel + undefined."
{
  let out = normalize_note(TenantInput { display_name: "Ada", opt_note: none })
  expect out == "Ada:"
}
`,
          'src/impl.ts': `export function normalizeNote(rec: { displayName: string; optNote?: string }): string {
  if ('display_name' in (rec as Record<string, unknown>)) {
    throw new Error('Expected camelCase on binds fn under [codec] field_case = "camel"');
  }
  if ('optNote' in rec && rec.optNote !== undefined) {
    throw new Error('Expected undefined on binds fn optNote');
  }
  return rec.displayName + ':' + (rec.optNote ?? '');
}

export const memoryAdapter = {
  name: 'memory',
  async init() {
    setInterval(() => {}, 60_000);
    return { accounts: new Map<string, { email_verified: boolean; opt_label: string | null }>(), nextId: 1 };
  },
  async step(
    d: { accounts: Map<string, { email_verified: boolean; opt_label: string | null }>; nextId: number },
    call: { action: 'open_account'; args: { email_verified?: boolean; opt_label?: string | null } },
    handles: { created: (kind: string, realId: string) => void },
  ) {
    if (typeof call.args.email_verified !== 'boolean' || !('opt_label' in call.args)) {
      throw new Error('Expected preserve (snake_case) args on binds adapter');
    }
    if ('optLabel' in (call.args as Record<string, unknown>)) {
      throw new Error('Unexpected camelCase arg on binds adapter without explicit with { ... }');
    }
    if (call.args.opt_label !== null && typeof call.args.opt_label !== 'string') {
      throw new Error('Expected null for absent option on binds adapter');
    }
    const id = 'acct_' + d.nextId++;
    d.accounts.set(id, { email_verified: call.args.email_verified, opt_label: call.args.opt_label ?? null });
    handles.created('Account', id);
    return { action: 'open_account' };
  },
  async project(
    d: { accounts: Map<string, { email_verified: boolean; opt_label: string | null }> },
    handles: { toSpec: (kind: string, id: string) => string },
  ) {
    const Account = new Map<string, { email_verified: boolean; opt_label: string | null }>();
    for (const [id, row] of d.accounts) Account.set(handles.toSpec('Account', id), row);
    return { entities: { Account }, state: {} };
  },
};
`,
        },
        dir => {
          const { cmd, entry } = resolveCliBin();
          const argv = entry === null ? ['test', '--json'] : [entry, 'test', '--json'];
          const res = spawnSync(cmd, argv, { cwd: dir, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' }, timeout: 20_000 });
          if (res.status !== 0 || res.signal !== null) return false;
          const diags = jsonDiags(res.stdout);
          return diags.filter(d => d.severity === 'error').length === 0;
        },
      );
    }

    default:
      throw new Error(`Unknown TsCodecCase "${c}"`);
  }
}

/** Memoized TS codec & runtime handle probe bound by `canon_targets::live_ts_codec_case`. */
export const liveTsCodecCase = createMemoProbe(evalTsCodecCase);
