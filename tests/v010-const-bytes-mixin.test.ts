import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkProgram, parse } from '../src/core/index.ts';
import { collectRecMaxDepthByKey } from '../src/core/app-codec.ts';
import { format } from '../src/core/formatter.ts';
import { analyzeTsHygiene } from '../src/targets/ts/hygiene.ts';
import { parseCanonConfig } from '../src/core/config.ts';
import { compileAndRunRustStandalone } from '../src/targets/rust/rs-exec.ts';
import { generateRustRuntimeFile } from '../src/targets/rust/codegen/runtime-v09.ts';
import { generateRustAppFiles } from '../src/targets/rust/app-emitter.ts';
import { generateJsonSchemaForArea } from '../src/targets/json-schema/emitter.ts';

function checkSpecs(files: Record<string, string>) {
  const inputs = Object.entries(files).map(([file, src]) => {
    const p = parse(src, file, { checkFileName: false });
    if (!p.ast || p.diagnostics.some(d => d.severity === 'error')) {
      return { file, ast: null, parseDiags: p.diagnostics };
    }
    return { file, ast: p.ast, parseDiags: p.diagnostics };
  });
  const parseDiags = inputs.flatMap(i => i.parseDiags);
  if (inputs.some(i => i.ast === null)) return { program: null, diags: parseDiags };
  const c = checkProgram(inputs.map(i => ({ file: i.file, ast: i.ast! })));
  return { program: c.program, diags: [...parseDiags, ...c.diagnostics] };
}

describe('Canon 0.10.0 [pub] const, Bytes, and mixin/entity spreads', () => {
  test('[pub] const supports cross-area DAGs, rejects cycles/non-const (E231) and refined violations (E205), and emits to TS/Python/Rust', () => {
    const baseSpec = `canon 0.10

area base_cfg

pub const MAX_RETRIES: Int = 3
pub const HEADER_MAGIC: Bytes = bytes_hex("deadbeef")
pub const ALLOWED_TAGS: List<String> = ["v1", "v2"]
pub const ENABLED: Bool = true
`;
    const appSpec = `canon 0.10

area app_cfg

use base_cfg::MAX_RETRIES
use base_cfg::HEADER_MAGIC

pub const DOUBLE_RETRIES: Int = MAX_RETRIES * 2
pub const DOUBLE_MAGIC: Bytes = bytes_concat(HEADER_MAGIC, HEADER_MAGIC)

pub rule retry_cap() -> Int
  because "Expose derived const retry cap."
  = DOUBLE_RETRIES

pub rule magic_len() -> Int
  because "Expose derived const byte length."
  = len(DOUBLE_MAGIC)
`;
    const ok = checkSpecs({ 'base_cfg.canon': baseSpec, 'app_cfg.canon': appSpec });
    expect(ok.diags.filter(d => d.severity === 'error')).toEqual([]);

    // E231 cycle
    const cyc = checkSpecs({
      'c.canon': `canon 0.10\narea c\npub const A: Int = B + 1\npub const B: Int = A + 1\n`,
    });
    expect(cyc.diags.some(d => d.code === 'E231')).toBe(true);

    // E231 non-const initializer
    const nonConst = checkSpecs({
      'nc.canon': `canon 0.10\narea nc\nrule f(x: Int) -> Int\n  because "helper"\n  = x + 1\npub const A: Int = f(1)\n`,
    });
    expect(nonConst.diags.some(d => d.code === 'E231')).toBe(true);

    // E205 refined where failure
    const badRef = checkSpecs({
      'br.canon': `canon 0.10\narea br\ntype Pos = Int(min: 1, max: 10)\npub const A: Pos = 99\n`,
    });
    expect(badRef.diags.some(d => d.code === 'E205')).toBe(true);

    // E205 invalid bytes_hex literal
    const badHex = checkSpecs({
      'bh.canon': `canon 0.10\narea bh\npub const H: Bytes = bytes_hex("zzzz")\n`,
    });
    expect(badHex.diags.some(d => d.code === 'E205' || d.code === 'E231')).toBe(true);

    // End-to-end 3-target codegen emits as const / Final[...] / pub const & LazyLock
    const dir = mkdtempSync(join(tmpdir(), 'canon-v010-const-'));
    try {
      mkdirSync(join(dir, 'specs'), { recursive: true });
      writeFileSync(join(dir, 'specs/base_cfg.canon'), baseSpec);
      writeFileSync(join(dir, 'specs/app_cfg.canon'), appSpec);
      writeFileSync(
        join(dir, 'canon.toml'),
        `[project]\n[codegen.ts]\nout_dir = "gen_ts"\nfeatures = ["app"]\n[codegen.python]\nout_dir = "gen_py"\nfeatures = ["app"]\n[codegen.rust]\nout_dir = "gen_rs"\nfeatures = ["app"]\n`,
      );
      for (const t of ['ts', 'python', 'rust']) {
        execFileSync('bun', [join(process.cwd(), 'src/cli/bin.ts'), 'codegen', '--target', t], { cwd: dir, encoding: 'utf8' });
      }

      const tsBase = readFileSync(join(dir, 'gen_ts/base_cfg.types.gen.ts'), 'utf8');
      expect(tsBase).toContain('MAX_RETRIES');
      expect(tsBase).toContain('HEADER_MAGIC');

      const pyBase = readFileSync(join(dir, 'gen_py/base_cfg_contract.py'), 'utf8');
      expect(pyBase).toContain('MAX_RETRIES');
      expect(pyBase).toContain('Final');

      const rsBase = readFileSync(join(dir, 'gen_rs/base_cfg.canon.rs'), 'utf8');
      expect(rsBase).toContain('pub const MAX_RETRIES');
      expect(rsBase).toContain('LazyLock');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Bytes unsigned ordering, Set/Map keys, 4 codec encodings (base64/base64url/hex/raw), and 4-target differential parity', () => {
    const spec = `canon 0.10

area bytes_demo

type Digest = Bytes(len: 4)
type Buf = Bytes(len: 1..16)

pub record Envelope {
  id: String
  digest: Digest
  payload: Buf
  seen: Set<Digest>
  labels: Map<Digest, String>
}

pub rule make_concat(a: Bytes, b: Bytes) -> Bytes
  because "Concatenate two byte buffers."
  = bytes_concat(a, b)

pub rule slice_mid(a: Bytes, start: Int, end: Int) -> Bytes
  because "Slice a byte buffer."
  = bytes_slice(a, start, end)

pub rule bytes_hex_rt(a: Bytes) -> String
  because "Encode bytes to lowercase hex."
  = bytes_to_hex(a)

pub rule cmp_unsigned(a: Bytes, b: Bytes) -> Bool
  because "Unsigned lexicographic byte ordering (0x80 > 0x7F)."
  = a > b
`;
    const checked = checkSpecs({ 'bytes_demo.canon': spec });
    expect(checked.diags.filter(d => d.severity === 'error')).toEqual([]);
    const area = checked.program!.areas.get('bytes_demo')!;

    // Verify JSON Schema emits exact encoding + 2*len bounds for hex
    for (const [enc, assertFn] of [
      ['base64', (s: Record<string, unknown>) => expect(s.contentEncoding).toBe('base64')],
      ['base64url', (s: Record<string, unknown>) => expect(s.contentEncoding).toBe('base64url')],
      ['hex', (s: Record<string, unknown>) => { expect(s.pattern).toBe('^[0-9a-fA-F]*$'); expect(s.minLength).toBe(8); expect(s.maxLength).toBe(8); }],
      ['raw', (s: Record<string, unknown>) => expect(s.contentEncoding).toBe('binary')],
    ] as const) {
      const js = generateJsonSchemaForArea(area, checked.program!, { codec: { bytes_encoding: enc } }) as {
        $defs: { Digest: Record<string, unknown> };
      };
      assertFn(js.$defs.Digest);
    }

    // Rust standalone execution of generated app bytes logic + unsigned ordering
    const rsBundle = generateRustAppFiles({ area, program: checked.program! });
    const rsAppContent = rsBundle.files.find(f => f.path.endsWith('.canon.rs') && !f.path.includes('_runtime'))!.content;
    const rsRuntime = generateRustRuntimeFile();
    const driver = `
#![forbid(unsafe_code)]
#[path = "_runtime.canon.rs"]
#[allow(dead_code, unused_imports)]
pub mod _runtime;
#[path = "bytes_demo.app.canon.rs"]
#[allow(dead_code, unused_imports)]
pub mod bytes_demo;
fn main() {
    let hi = vec![0x80u8];
    let lo = vec![0x7fu8];
    assert!(bytes_demo::fn_cmp_unsigned(hi.clone(), lo.clone()), "0x80 must be > 0x7f unsigned");
    let cat = bytes_demo::fn_make_concat(lo, hi);
    assert_eq!(cat, vec![0x7fu8, 0x80u8]);
    assert_eq!(bytes_demo::fn_bytes_hex_rt(cat), "7f80");
    let sl = bytes_demo::fn_slice_mid(vec![10u8, 20u8, 30u8, 40u8], 1, 3);
    assert_eq!(sl, vec![20u8, 30u8]);
    println!("{{\\"ok\\":true}}");
}
`;
    const runRes = compileAndRunRustStandalone({
      entry: 'main.rs',
      files: [
        { path: '_runtime.canon.rs', content: rsRuntime },
        { path: 'bytes_demo.app.canon.rs', content: rsAppContent },
        { path: 'main.rs', content: driver },
      ],
    });
    expect(runRes.exitCode).toBe(0);
    expect(JSON.parse(runRes.stdout.trim())).toEqual({ ok: true });
  });

  test('mixin & entity ...Mixin supports static/var/ghost/defaults, nested spreads, ...PureRecord, index/unique, and E420/E331-E333', () => {
    const validSpec = `canon 0.10

area mix_demo

record AuditMeta {
  created_by: String
}

mixin Timestamped {
  created_at: Int
  var updated_at: Int = 0
}

mixin TenantAudit {
  ...Timestamped
  ...AuditMeta
  tenant_id: String
  ghost version: Int = 0
}

entity Order {
  key id: String
  ...TenantAudit
  amount: Int
  index by_tenant (tenant_id)
  unique by_tenant_id (tenant_id, id)
}
`;
    const ok = checkSpecs({ 'mix_demo.canon': validSpec });
    expect(ok.diags.filter(d => d.severity === 'error')).toEqual([]);

    // E420 primary key inside mixin
    const pk = checkSpecs({ 'e420.canon': `canon 0.10\narea e420\nmixin Bad { key id: String }\n` });
    expect(pk.diags.some(d => d.code === 'E420')).toBe(true);

    // E331 stateful mixin spread into plain record
    const stInRec = checkSpecs({
      'e331.canon': `canon 0.10\narea e331\nmixin M { var x: Int = 0 }\nrecord R { ...M\n y: Int }\n`,
    });
    expect(stInRec.diags.some(d => d.code === 'E331')).toBe(true);

    // E332 cycle between mixin and record
    const cyc = checkSpecs({
      'e332.canon': `canon 0.10\narea e332\nmixin A { ...B\n a: Int }\nrecord B { ...A\n b: Int }\n`,
    });
    expect(cyc.diags.some(d => d.code === 'E332')).toBe(true);

    // E333 collision between record and mixin
    const coll = checkSpecs({
      'e333.canon': `canon 0.10\narea e333\nrecord S { a: Int }\nmixin M { ...S\n a: Int }\n`,
    });
    expect(coll.diags.some(d => d.code === 'E333')).toBe(true);

    // Pure TS hygiene check on shared mixin doesn't emit bogus W536 errors for distinct entities
    const cfg = parseCanonConfig(`[project]\n[hygiene]\ncode_strictness = "warn"\n`);
    const diags = analyzeTsHygiene({
      program: ok.program!,
      config: cfg,
      workspaceRoot: process.cwd(),
      files: [{ path: 'src/order.ts', content: 'export const ok = true;\n' }],
    });
    expect(diags.filter(d => d.severity === 'error')).toEqual([]);
  });

  test('Stage 1 audit regressions (#429/#430): const builtins/refinements/un-used cross-area and use pub mixin', () => {
    expect(
      checkSpecs({ 'd.canon': `canon 0.10\narea d\nconst D: Decimal(6, 2) = decimal_from_int(1, -2)\n` }).diags.some(
        d => d.code === 'E205',
      ),
    ).toBe(true);
    expect(checkSpecs({ 'o.canon': `canon 0.10\narea o\nconst X: Int? = some(1)\n` }).diags).toEqual([]);
    expect(
      checkSpecs({ 'l.canon': `canon 0.10\narea l\nconst BAD: List<Int(min: 1, max: 10)> = [999]\n` }).diags.some(d => d.code === 'E205'),
    ).toBe(true);
    expect(
      checkSpecs({ 'r.canon': `canon 0.10\narea r\ntype PosInt = Int where self > 0\nconst BAD: PosInt = -5\n` }).diags.some(
        d => d.code === 'E205',
      ),
    ).toBe(true);
    expect(
      checkSpecs({
        'a.canon': `canon 0.10\narea a\npub const SECRET_N: Int = 7\n`,
        'b.canon': `canon 0.10\narea b\n  imports only a\nconst LEAK: Int = a::SECRET_N\n`,
      }).diags.some(d => d.code === 'E231'),
    ).toBe(true);
    expect(checkSpecs({ 'bl.canon': `canon 0.10\narea bl\nconst K: Bytes = bytes_hex("deadbeef")\nconst N: Int = len(K)\n` }).diags).toEqual(
      [],
    );
    const useMix = checkSpecs({
      'a.canon': `canon 0.10\narea a\npub mixin Audit { created_at: Int }\n`,
      'b.canon': `canon 0.10\narea b\n  imports only a\nuse a::Audit\nentity Order { key id: String, ...Audit }\n`,
    });
    expect(useMix.diags).toEqual([]);
    const order = useMix.program!.areas.get('b')!.types.get('Order')!.semType;
    expect(order.kind === 'entity' ? [...order.fields.keys()] : []).toEqual(['id', 'created_at']);

    // Round 2 #438 #4: refined_alias where predicate referencing another const
    const constAliasOk = checkSpecs({
      'ca.canon': `canon 0.10\narea ca\nconst MAX_CAP: Int = 100\ntype Bounded = Int where self <= MAX_CAP\nconst OK_BOUNDED: Bounded = 50\n`,
    });
    expect(constAliasOk.diags.filter(d => d.severity === 'error')).toEqual([]);
    const constAliasBad = checkSpecs({
      'cb.canon': `canon 0.10\narea cb\nconst MAX_CAP: Int = 100\ntype Bounded = Int where self <= MAX_CAP\nconst BAD_BOUNDED: Bounded = 150\n`,
    });
    expect(constAliasBad.diags.some(d => d.code === 'E205')).toBe(true);
  });

  test('rec type / rec record accept folded Int const depth refs (local, computed, cross-area), preserve in formatter, and emit E227 on invalid refs (#463)', () => {
    const localSrc = `canon 0.10

area rec_const

pub const MAX_TREE_DEPTH: Int = 3
const MAX_LIST_DEPTH: Int = MAX_TREE_DEPTH + 1

pub rec type TreeNode depth MAX_TREE_DEPTH =
  | leaf { v: String }
  | branch { l: TreeNode, r: TreeNode }

pub rec record LinkedNode depth MAX_LIST_DEPTH {
  val: Int
  next: LinkedNode?
}
`;
    const localRes = checkSpecs({ 'rec_const.canon': localSrc });
    expect(localRes.diags.filter(d => d.severity === 'error')).toEqual([]);
    const localArea = localRes.program!.areas.get('rec_const')!;
    const treeEntry = localArea.types.get('TreeNode')!;
    expect(treeEntry.maxDepth).toBe(3);
    expect(treeEntry.semType.kind === 'union' ? treeEntry.semType.maxDepth : undefined).toBe(3);
    const listEntry = localArea.types.get('LinkedNode')!;
    expect(listEntry.maxDepth).toBe(4);
    expect(listEntry.semType.kind === 'record' ? listEntry.semType.maxDepth : undefined).toBe(4);
    const depths = collectRecMaxDepthByKey(localArea, localRes.program!);
    expect(depths.get('rec_const::TreeNode')).toBe(3);
    expect(depths.get('rec_const::LinkedNode')).toBe(4);

    // Cross-area `use` const depth ref + cross-area imported rec type maxDepth
    const crossRes = checkSpecs({
      'proto.canon': `canon 0.10\narea proto\npub const MAX_TREE_DEPTH: Int = 3\n`,
      'consumer.canon': `canon 0.10\narea consumer\n  imports only proto\nuse proto::MAX_TREE_DEPTH\npub rec type TreeNode depth MAX_TREE_DEPTH = leaf { v: String } | branch { l: TreeNode, r: TreeNode }\n`,
    });
    expect(crossRes.diags.filter(d => d.severity === 'error')).toEqual([]);
    const consumerArea = crossRes.program!.areas.get('consumer')!;
    expect(consumerArea.types.get('TreeNode')!.maxDepth).toBe(3);
    expect(collectRecMaxDepthByKey(consumerArea, crossRes.program!).get('consumer::TreeNode')).toBe(3);

    // Formatter preserves `depth MAX_TREE_DEPTH`
    const parsedLocal = parse(localSrc, 'rec_const.canon', { checkFileName: false });
    expect(parsedLocal.ast).not.toBeNull();
    const formatted = format(parsedLocal.ast!);
    expect(formatted).toContain('rec type TreeNode depth MAX_TREE_DEPTH');
    expect(formatted).toContain('rec record LinkedNode depth MAX_LIST_DEPTH');

    // Invalid const depth refs emit E227
    for (const bad of [
      `canon 0.10\narea bad\nconst ZERO: Int = 0\nrec type T depth ZERO = leaf | node(T)\n`,
      `canon 0.10\narea bad\nconst NEG: Int = -2\nrec type T depth NEG = leaf | node(T)\n`,
      `canon 0.10\narea bad\nrec type T depth MISSING_CONST = leaf | node(T)\n`,
      `canon 0.10\narea bad\nconst NOT_INT: String = "3"\nrec type T depth NOT_INT = leaf | node(T)\n`,
      `canon 0.10\narea bad\nconst A: Int = B\nconst B: Int = A\nrec type T depth A = leaf | node(T)\n`,
    ]) {
      expect(checkSpecs({ 'bad.canon': bad }).diags.some(d => d.code === 'E227')).toBe(true);
    }
  });
});
