import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CANON_CONFIG, DEFAULT_HYGIENE_CONFIG, checkProgram, parse } from '../src/core/index.ts';
import { needsTargetHygieneCheck } from '../src/cli/check-targets.ts';
import { buildBytesHelperBlocks } from '../src/targets/ts/codegen/bytes-runtime.ts';
import { emitTsView2SafetyHelper } from '../src/targets/ts/codegen/const-view-emit.ts';
import { analyzeUnusedPubCallers } from '../src/targets/ts/pub-callers.ts';
import { zodIntervalWireCmpExpr } from '../src/targets/ts/codegen/zod-v09.ts';
import { resolveInlineAreaSurface } from '../src/targets/ts/codegen/app-inline-surface.ts';
import { tsFamilyEmitter } from '../src/targets/ts/family.ts';

function runInTmp(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'canon-ts-audit-'));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('Canon 0.10.0 Stage 1 TS & check-targets audit fixes (#429/#430)', () => {
  test('P0: Bytes < / <= / > / >= emit cmpBytes unsigned order instead of raw JS comparison', () => {
    const spec = `canon 0.10
area bp
pub rule lt_bytes(x: Bytes, y: Bytes) -> Bool because "Unsigned byte order." = x < y
pub rule le_bytes(x: Bytes, y: Bytes) -> Bool because "Unsigned byte order." = x <= y
pub rule gt_bytes(x: Bytes, y: Bytes) -> Bool because "Unsigned byte order." = x > y
pub rule ge_bytes(x: Bytes, y: Bytes) -> Bool because "Unsigned byte order." = x >= y
`;
    const checked = checkProgram([{ file: 'specs/bp.canon', ast: parse(spec, 'specs/bp.canon', { checkFileName: false }).ast! }]);
    expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const files = tsFamilyEmitter.emitProgram!(checked.program!, {
      codec: { bytes_encoding: 'raw' },
      codegen: { features: ['app'] },
    });
    const content = files.map(f => f.content).join('\n');
    expect(content).toContain('cmpBytes(v_x, v_y) < 0');
    expect(content).toContain('cmpBytes(v_x, v_y) <= 0');
    expect(content).toContain('cmpBytes(v_x, v_y) > 0');
    expect(content).toContain('cmpBytes(v_x, v_y) >= 0');

    runInTmp(dir => {
      for (const f of files) writeFileSync(join(dir, f.path), f.content, 'utf8');
      const out = execFileSync(
        'bun',
        [
          '-e',
          `import { lt_bytes, gt_bytes } from ${JSON.stringify(join(dir, 'bp.contract.gen.ts'))};
           console.log(JSON.stringify({
             nine_lt_ten: lt_bytes(new Uint8Array([9]), new Uint8Array([10])),
             lo_lt_hi: lt_bytes(new Uint8Array([0x7f]), new Uint8Array([0x80])),
             hi_gt_lo: gt_bytes(new Uint8Array([0xff]), new Uint8Array([0x00])),
           }));`,
        ],
        { encoding: 'utf8' },
      );
      expect(JSON.parse(out.trim())).toEqual({ nine_lt_ten: true, lo_lt_hi: true, hi_gt_lo: true });
    });
  });

  test('P0: separates internal _O_<View>/fn_project_<View> from wire <View>/encode_<View>_wire/project_<View> under strict tsc', () => {
    const spec = `canon 0.10
area vp
pub record Child { id: String, secret: String }
pub view ChildView of Child for (is_admin: Bool) because "Safe child." {
  keep id;
  redact secret when is_admin;
}
pub record Acct { id: String, tenant_id: String, balance: Int, digest: Bytes(len: 4), secret: String? }
pub view PubAcct of Acct codec with { option: "omit" } because "Safe acct." {
  keep id as account_id;
  keep tenant_id;
  keep balance;
  keep digest;
  redact secret when self.balance > 0;
}
pub rule get_tenant(a: Acct) -> String because "Reads internal view field." = PubAcct(a).tenant_id
pub entity Doc { key id: String, tenant_id: String, title: String, hidden: String }
pub view PubDoc of Doc for (is_admin: Bool) codec with { option: "omit" } because "Safe doc." {
  keep id as doc_id;
  keep tenant_id;
  keep title;
  drop hidden;
}
pub record Holder { id: String, child: Child }
pub view PubHolder of Holder for (is_admin: Bool) because "Nested optional child view." {
  keep id;
  redact child as ChildView? when is_admin => some(ChildView(self.child, is_admin)) else none;
}
`;
    const checked = checkProgram([{ file: 'specs/vp.canon', ast: parse(spec, 'specs/vp.canon', { checkFileName: false }).ast! }]);
    expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);

    runInTmp(dir => {
      const files = tsFamilyEmitter.emitProgram!(checked.program!, {
        codec: { field_case: 'camel', bytes_encoding: 'hex', int: 'number', decimal: 'string', option: 'omit' },
        codegen: { features: ['app'] },
      });
      for (const f of files) writeFileSync(join(dir, f.path), f.content, 'utf8');
      execFileSync(
        'bunx',
        [
          'tsc',
          '--noEmit',
          '--strict',
          '--allowImportingTsExtensions',
          '--target',
          'es2022',
          '--module',
          'nodenext',
          '--moduleResolution',
          'nodenext',
          '--skipLibCheck',
          ...files.map(f => join(dir, f.path)),
        ],
        { encoding: 'utf8' },
      );
      const out = execFileSync(
        'bun',
        [
          '-e',
          `import { project_PubAcct, encode_PubAcct_wire, get_tenant, project_PubHolder } from ${JSON.stringify(join(dir, 'vp.contract.gen.ts'))};
           const wire = { id: 'a1', tenantId: 't1', balance: 42, digest: 'deadbeef', secret: 'shh' };
           const holder = { id: 'h1', child: { id: 'c1', secret: 'top' } };
           console.log(JSON.stringify({
             acct: project_PubAcct(wire),
             hasEnc: typeof encode_PubAcct_wire === 'function',
             tenant: get_tenant(wire),
             holderGuest: project_PubHolder(holder, false),
             holderAdmin: project_PubHolder(holder, true),
           }));`,
        ],
        { encoding: 'utf8' },
      );
      expect(JSON.parse(out.trim())).toEqual({
        acct: { account_id: 'a1', tenantId: 't1', balance: 42, digest: 'deadbeef', secret: { tag: 'some', value: 'shh' } },
        hasEnc: true,
        tenant: 't1',
        holderGuest: { id: 'h1' },
        holderAdmin: { id: 'h1', child: { id: 'c1', secret: 'top' } },
      });
    });
  });

  test('P1: decodeBytesWire enforces strict RFC 4648 base64 & base64url (padding, alphabet, zero trailing bits)', () => {
    const modJs = new Bun.Transpiler({ loader: 'ts' }).transformSync(
      'const ok = (v: unknown) => ({ ok: true, value: v }); const err = (v: unknown) => ({ ok: false, value: v });\n' +
        buildBytesHelperBlocks()
          .map(b => b.lines.join('\n').replace(/^export function /, 'function '))
          .join('\n') +
        '\nreturn { decodeBytesWire, encodeBytesWire, bytesHex, bytesEq };',
    );
    const h = new Function(modJs)() as {
      decodeBytesWire: (raw: string | Uint8Array, enc: string) => Uint8Array;
      encodeBytesWire: (b: Uint8Array, enc: string) => string | Uint8Array;
      bytesHex: (hex: string) => Uint8Array;
      bytesEq: (a: Uint8Array, b: Uint8Array) => boolean;
    };
    expect(() => h.decodeBytesWire('++//', 'base64url')).toThrow();
    expect(() => h.decodeBytesWire('AA==', 'base64url')).toThrow();
    expect(() => h.decodeBytesWire('YQ======', 'base64')).toThrow();
    expect(() => h.decodeBytesWire('YQ', 'base64')).toThrow();
    expect(() => h.decodeBytesWire('AB==', 'base64')).toThrow();
    expect(() => h.decodeBytesWire('AB', 'base64url')).toThrow();
    const sample = h.bytesHex('007f80ff');
    for (const enc of ['base64', 'base64url', 'hex', 'raw'] as const) {
      expect(h.bytesEq(h.decodeBytesWire(h.encodeBytesWire(sample, enc), enc), sample)).toBe(true);
    }
  });

  test('P1: zodIntervalWireCmpExpr uses decodeBytesWire + cmpBytes for Interval<Bytes>', () => {
    const cmpB64 = zodIntervalWireCmpExpr({ kind: 'bytes' }, { bytes_encoding: 'base64' });
    expect(cmpB64).toContain('cmpBytes(decodeBytesWire(');
    expect(cmpB64).toContain('"base64"');
    const cmpHex = zodIntervalWireCmpExpr({ kind: 'bytes' }, { bytes_encoding: 'hex' });
    expect(cmpHex).toContain('"hex"');
  });

  test('P1: needsTargetHygieneCheck enables target checks for preset progressive and strict', () => {
    const { code_strictness: _omit, ...baseHyg } = DEFAULT_HYGIENE_CONFIG;
    expect(
      needsTargetHygieneCheck({
        ...DEFAULT_CANON_CONFIG,
        hygiene: { ...baseHyg, preset: 'progressive' },
        codegen: { python: { areas: {}, imports: {} } },
      }),
    ).toBe(true);
    expect(
      needsTargetHygieneCheck({
        ...DEFAULT_CANON_CONFIG,
        hygiene: { ...DEFAULT_HYGIENE_CONFIG, preset: 'strict' },
        codegen: { rust: { runtime_roots: [], areas: {}, imports: {} } },
      }),
    ).toBe(true);
  });

  test('P1 (#438 #1): Map<String, ChildView>, Tuple (String, ChildView), and cross-area ChildView emit encode_*_wire (never _fromI_)', () => {
    const child = `canon 0.10
area child
pub record Item { id: String, secret: String }
pub view PubChild of Item for (is_admin: Bool) because "Safe child." {
  keep id as item_id;
  redact secret when is_admin;
}
`;
    const parent = `canon 0.10
area parent
use child::Item
use child::PubChild
pub record LocalItem { id: String, secret: String }
pub view LocalChild of LocalItem for (is_admin: Bool) because "Local child." {
  keep id as local_id;
  redact secret when is_admin;
}
pub record Wrap { id: String, item: Item, litem: LocalItem }
pub view PubWrap of Wrap for (is_admin: Bool) because "Nested collections and cross-area child views." {
  keep id;
  drop item;
  drop litem;
  compute child_map: Map<String, LocalChild> = map_of([]);
  compute child_tup: (String, LocalChild) = (self.id, LocalChild(self.litem, is_admin));
  compute ext_map: Map<String, PubChild> = map_of(["k1" -> PubChild(self.item, is_admin)]);
  compute ext_tup: (String, PubChild) = (self.id, PubChild(self.item, is_admin));
}
pub view MapOnlyWrap of Wrap for (is_admin: Bool) because "Calls cross-area child view solely inside map_of." {
  keep id;
  drop item;
  drop litem;
  compute ext_map: Map<String, PubChild> = map_of(["k1" -> PubChild(self.item, is_admin)]);
}
`;
    const typeOnly = `canon 0.10
area consumer
use child::PubChild
pub record Holder { id: String }
pub view HolderView of Holder because "Uses cross-area child view type without importing source Item." {
  keep id;
  compute ext_map: Map<String, PubChild> = map_of([]);
}
`;
    const mapOnly = `canon 0.10
area maponly
use child::Item
use child::PubChild
pub record Wrap { id: String, item: Item }
pub view MapOnlyView of Wrap for (is_admin: Bool) because "Calls cross-area child view solely inside map_of." {
  keep id;
  drop item;
  compute ext_map: Map<String, PubChild> = map_of(["k1" -> PubChild(self.item, is_admin)]);
}
`;
    const checked = checkProgram([
      { file: 'specs/child.canon', ast: parse(child, 'specs/child.canon', { checkFileName: false }).ast! },
      { file: 'specs/parent.canon', ast: parse(parent, 'specs/parent.canon', { checkFileName: false }).ast! },
      { file: 'specs/consumer.canon', ast: parse(typeOnly, 'specs/consumer.canon', { checkFileName: false }).ast! },
      { file: 'specs/maponly.canon', ast: parse(mapOnly, 'specs/maponly.canon', { checkFileName: false }).ast! },
    ]);
    // Only ignore view taint diagnostics on the synthetic test fixture; verify zero type errors.
    expect(checked.diagnostics.filter(d => d.severity === 'error' && d.code !== 'E343')).toEqual([]);

    runInTmp(dir => {
      const files = tsFamilyEmitter.emitProgram!(checked.program!, {
        codec: { field_case: 'camel', bytes_encoding: 'hex', int: 'number', decimal: 'string', option: 'null' },
        codegen: { features: ['app'] },
      });
      for (const f of files) writeFileSync(join(dir, f.path), f.content, 'utf8');
      const parentCode = files.find(f => f.path === 'parent.contract.gen.ts')!.content;
      expect(parentCode).not.toContain('_fromI_LocalChild');
      expect(parentCode).not.toContain('_fromI_PubChild');
      expect(parentCode).not.toContain('_fromI_child__PubChild');
      expect(parentCode).toContain('encode_LocalChild_wire(');
      expect(parentCode).toContain('encode_child__PubChild_wire(');

      execFileSync(
        'bunx',
        [
          'tsc',
          '--noEmit',
          '--strict',
          '--allowImportingTsExtensions',
          '--target',
          'es2022',
          '--module',
          'nodenext',
          '--moduleResolution',
          'nodenext',
          '--skipLibCheck',
          ...files.map(f => join(dir, f.path)),
        ],
        { encoding: 'utf8' },
      );

      const out = execFileSync(
        'bun',
        [
          '-e',
          `import { project_PubWrap, project_MapOnlyWrap } from ${JSON.stringify(join(dir, 'parent.contract.gen.ts'))};
           import { project_MapOnlyView } from ${JSON.stringify(join(dir, 'maponly.contract.gen.ts'))};
           const w = { id: 'w1', item: { id: 'i1', secret: 's-ext' }, litem: { id: 'l1', secret: 's-loc' } };
           console.log(JSON.stringify({
             guest: project_PubWrap(w, false),
             admin: project_PubWrap(w, true),
             mapOnly: project_MapOnlyWrap(w, true),
             isoMapOnly: project_MapOnlyView({ id: 'w1', item: { id: 'i1', secret: 's-ext' } }, true),
           }));`,
        ],
        { encoding: 'utf8' },
      );
      expect(JSON.parse(out.trim())).toEqual({
        guest: {
          id: 'w1',
          childMap: [],
          childTup: ['w1', { local_id: 'l1', secret: null }],
          extMap: [['k1', { item_id: 'i1', secret: null }]],
          extTup: ['w1', { item_id: 'i1', secret: null }],
        },
        admin: {
          id: 'w1',
          childMap: [],
          childTup: ['w1', { local_id: 'l1', secret: 's-loc' }],
          extMap: [['k1', { item_id: 'i1', secret: 's-ext' }]],
          extTup: ['w1', { item_id: 'i1', secret: 's-ext' }],
        },
        mapOnly: {
          id: 'w1',
          extMap: [['k1', { item_id: 'i1', secret: 's-ext' }]],
        },
        isoMapOnly: {
          id: 'w1',
          extMap: [['k1', { item_id: 'i1', secret: 's-ext' }]],
        },
      });
    });
  });

  test('P1 (#438 #2): emitTsView2SafetyHelper always calls fn_project_<View> even under functionCase camel', () => {
    const spec = `canon 0.10
area cs
pub record Acct { id: String, secret: String }
pub view PubAcct of Acct for (is_admin: Bool) because "2-safety helper." {
  keep id;
  redact secret when is_admin;
}
`;
    const checked = checkProgram([{ file: 'specs/cs.canon', ast: parse(spec, 'specs/cs.canon', { checkFileName: false }).ast! }]);
    expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const area = checked.program!.areas.get('cs')!;
    const surface = resolveInlineAreaSurface(area, checked.program!, undefined, {
      runtime_roots: [],
      areas: {},
      imports: {},
      function_case: 'camel',
    });
    const helper = emitTsView2SafetyHelper(surface.irArea.views![0]!, surface.oracleCtx, 'camel').join('\n');
    expect(helper).toContain('fn_project_PubAcct(');
    expect(helper).not.toContain('fnProjectPubAcct');

    runInTmp(dir => {
      const files = tsFamilyEmitter.emitProgram!(checked.program!, {
        codegen: { features: ['app'], function_case: 'camel' },
      });
      for (const f of files) writeFileSync(join(dir, f.path), f.content, 'utf8');
      const typesCode = files.find(f => f.path === 'cs.types.gen.ts')!.content;
      expect(typesCode).toContain('export function projectPubAcct(');
      expect(typesCode).not.toContain('export function project_PubAcct(');
      const checkFile = join(dir, 'cs.2safety.check.ts');
      writeFileSync(
        checkFile,
        `import { fn_project_PubAcct, type _O_Acct } from './cs.types.gen.ts';\nconst canonEq = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);\n${helper}\n`,
        'utf8',
      );
      execFileSync(
        'bunx',
        [
          'tsc',
          '--noEmit',
          '--strict',
          '--allowImportingTsExtensions',
          '--target',
          'es2022',
          '--module',
          'nodenext',
          '--moduleResolution',
          'nodenext',
          '--skipLibCheck',
          ...files.map(f => join(dir, f.path)),
          checkFile,
        ],
        { encoding: 'utf8' },
      );
    });
  });

  test('P0/P1 (#484 #1 & #3): RawBlob (bytes_encoding raw) stays Uint8Array across actions, queries, grids, records, and containers', () => {
    const proto = `canon 0.10
area proto
pub type RawBlob = Bytes(len: 1..16) codec with { bytes_encoding: "raw" }
`;
    const consumer = `canon 0.10
area consumer
use proto::RawBlob
pub record Packet { payload: RawBlob, opt_payload: Option<RawBlob>, items: List<RawBlob> }
pub record OpenPacket { payload: RawBlob, opt_blob: RawBlob?, ..rest: Map<String, RawBlob> }
pub entity Holder {
  key id: String,
  var blob: RawBlob,
}
pub grid pick_raw(flag: Bool) -> RawBlob {
  when flag => bytes_hex("fffe");
  otherwise => bytes_hex("0102");
}
pub rule echo_list(xs: List<RawBlob>) -> Option<RawBlob> because "Raw bytes in list and option." = list_find(xs, fn(x) => byte_len(x) > 0)
pub rule map_raw(b: RawBlob?, xs: List<RawBlob>) -> List<RawBlob> because "Preserves raw bytes codec in containers." = xs
pub action save_raw(b: RawBlob) -> RawBlob {
  return b;
}
pub action update_holder(h: Holder, b: RawBlob) {
  h.blob := b
}
pub query read_raw(b: RawBlob) -> Packet {
  return Packet { payload: b, opt_payload: some(b), items: [b] };
}
`;
    const checked = checkProgram([
      { file: 'specs/proto.canon', ast: parse(proto, 'specs/proto.canon', { checkFileName: false }).ast! },
      { file: 'specs/consumer.canon', ast: parse(consumer, 'specs/consumer.canon', { checkFileName: false }).ast! },
    ]);
    expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);

    runInTmp(dir => {
      const files = tsFamilyEmitter.emitProgram!(checked.program!, {
        codec: { bytes_encoding: 'base64' },
        codegen: { features: ['app'], function_case: 'snake' },
      });
      for (const f of files) writeFileSync(join(dir, f.path), f.content, 'utf8');
      const typesCode = files.find(f => f.path === 'consumer.types.gen.ts')!.content;
      const rulesCode = files.find(f => f.path === 'consumer.rules.gen.ts')!.content;
      const transCode = files.find(f => f.path === 'consumer.transitions.gen.ts')!.content;
      expect(typesCode).toContain('readonly payload: Uint8Array;');
      expect(typesCode).toContain('readonly opt_payload: Uint8Array | null;');
      expect(typesCode).toContain('readonly items: readonly (Uint8Array)[];');
      expect(typesCode).toContain('export type OpenPacket = { readonly payload: Uint8Array; readonly opt_blob: Uint8Array | null } & { readonly [key: string]: Uint8Array };');
      expect(transCode).toContain('readonly blob: Uint8Array;');
      expect(rulesCode).toContain('export function echo_list(xs: readonly (Uint8Array)[]): (Uint8Array | null)');
      expect(rulesCode).toContain('export function pick_raw(flag: boolean): Uint8Array');
      expect(rulesCode).toContain('export function map_raw(');
      expect(rulesCode).not.toContain('"base64"');
      execFileSync(
        'bunx',
        [
          'tsc',
          '--noEmit',
          '--strict',
          '--allowImportingTsExtensions',
          '--target',
          'es2022',
          '--module',
          'nodenext',
          '--moduleResolution',
          'nodenext',
          '--skipLibCheck',
          ...files.map(f => join(dir, f.path)),
        ],
        { encoding: 'utf8' },
      );
    });
  });

  test('P1 (#484 #2): StorePort emits InMemory store cleanly for Bytes state fields', () => {
    const spec = `canon 0.10
area bstore
pub entity Item { key id: String }
state {
  var acc: Bytes = bytes_empty()
  var tag: Bytes = bytes_hex("aabb")
}
pub action append_tag() {
  state.acc := bytes_concat(state.acc, state.tag)
}
`;
    const checked = checkProgram([{ file: 'specs/bstore.canon', ast: parse(spec, 'specs/bstore.canon', { checkFileName: false }).ast! }]);
    expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    runInTmp(dir => {
      const files = tsFamilyEmitter.emitProgram!(checked.program!, {
        codegen: { features: ['store'] },
      });
      for (const f of files) writeFileSync(join(dir, f.path), f.content, 'utf8');
      const inmem = files.find(f => f.path === 'bstore.inmemory.canon.ts')!.content;
      expect(inmem).toContain('bytesEmpty()');
      expect(inmem).toContain('bytesHex("aabb")');
      execFileSync(
        'bunx',
        [
          'tsc',
          '--noEmit',
          '--strict',
          '--allowImportingTsExtensions',
          '--target',
          'es2022',
          '--module',
          'nodenext',
          '--moduleResolution',
          'nodenext',
          '--skipLibCheck',
          ...files.map(f => join(dir, f.path)),
        ],
        { encoding: 'utf8' },
      );
    });
  });

  test('P1 (#484 #4): pub-callers accepts generic pub TypeDecl and spread pub mixin while flagging unused ones', () => {
    const base = `canon 0.10
area base
pub mixin AuditFields { created_by: String }
pub mixin UnusedMixin { extra: String }
`;
    const doc = `canon 0.10
area doc
use base::AuditFields
pub record Doc { ...AuditFields, id: String }
pub type GenericBox<T> = empty | full(T)
pub type UnusedBox<T> = nil | val(T)
`;
    const checked = checkProgram([
      { file: 'specs/base.canon', ast: parse(base, 'specs/base.canon', { checkFileName: false }).ast! },
      { file: 'specs/doc.canon', ast: parse(doc, 'specs/doc.canon', { checkFileName: false }).ast! },
    ]);
    expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const diags: import('../src/core/diagnostics.ts').Diagnostic[] = [];
    analyzeUnusedPubCallers(
      {
        program: checked.program!,
        config: {
          ...DEFAULT_CANON_CONFIG,
          codegen: { ts: { features: ['app'], runtime_roots: [], areas: {}, imports: {}, unused_pub: 'error' } },
        },
        workspaceRoot: '/tmp/unused-pub-test',
        files: [
          {
            path: 'src/caller.ts',
            content: `import type { Doc, GenericBox } from '../gen/doc.types.gen.ts';\nexport type X = Doc | GenericBox<string>;\n`,
          },
        ],
      },
      ['gen'],
      null,
      diags,
    );
    const msgs = diags.map(d => d.message);
    expect(msgs.some(m => m.includes('"AuditFields"'))).toBe(false);
    expect(msgs.some(m => m.includes('"GenericBox"'))).toBe(false);
    expect(msgs.some(m => m.includes('"UnusedMixin"'))).toBe(true);
    expect(msgs.some(m => m.includes('"UnusedBox"'))).toBe(true);
  });
});
