import { describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { checkProgram, parse, type SourceFileInput } from '../src/core/index.ts';
import { resolveAreaAppCodec } from '../src/core/app-codec.ts';
import { ensureAreaPortPlans } from '../src/core/checker/port-check.ts';
import { buildPortOpDescriptor } from '../src/core/glue/port-test-descriptor.ts';
import { compileTsFamily } from '../src/targets/ts/family.ts';

const CLI_BIN = resolve(import.meta.dir, '../dist/cli/bin.js');
const TSC_BIN = resolve(import.meta.dir, '../node_modules/.bin/tsc');

function writeFiles(dir: string, files: readonly { readonly path: string; readonly content: string }[]): void {
  for (const f of files) {
    const full = join(dir, f.path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, f.content, 'utf8');
  }
}

function runCli(cwd: string, args: readonly string[]) {
  return spawnSync(process.execPath, [CLI_BIN, ...args], { cwd, encoding: 'utf8', timeout: 60_000 });
}

function runTsc(cwd: string, tsconfigPath: string): void {
  const res = spawnSync(TSC_BIN, ['-p', tsconfigPath], { cwd, encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`tsc failed:\n${res.stdout}\n${res.stderr}`);
  }
}

function parseAndCheck(files: readonly SourceFileInput[]) {
  const checked = [];
  const diags = [];
  for (const f of files) {
    const p = parse(f.content, f.path);
    diags.push(...p.diagnostics);
    if (p.ast !== null) checked.push({ file: f.path, ast: p.ast });
  }
  const res = checkProgram(checked);
  diags.push(...res.diagnostics);
  return { program: res.program, diagnostics: diags };
}

const WAVE1_SPEC = `canon 1.0

area wave1_glue
  owns glue "src/ext/" implements externs
  binds fn scale_amount for ts = "../src/ext/scale.ts"::scaleAmount

pub enum ItemKind = kind_alpha | kind_beta | kind_gamma
  subset SubKind = kind_beta | kind_gamma

pub enum MyErr = err_invalid | err_denied

pub lattice RiskLevel = risk_low < risk_medium < risk_high

pub type PosAmount = Int where self >= 0

pub record ScaleReq {
  amount: PosAmount
  risk: RiskLevel
  note: String?
}

pub type ScaleHint =
  | hint_none
  | hint_factor(Int)

pub extern fn scale_amount(req: ScaleReq, hint: ScaleHint) -> Result<Int, MyErr>
  ensures res => match res {
    | ok(let v) => v >= 0
    | err(let e) => e == err_invalid or e == err_denied
  }
  because "Deterministic host scaling with unified codec types."

pub rule wrap_scale(amount: PosAmount, risk: RiskLevel, note: String?) -> Result<Int, MyErr>
  because "Rule wrapper calling extern under int=number + option=undefined + enum_strip_prefix."
  = scale_amount(ScaleReq { amount: amount, risk: risk, note: note }, hint_none)

pub port KindPort because "External kind resolver port." {
  @idempotent
  op resolve_kind(operation_id: String, amount: Int, risk: RiskLevel, note: String?) -> Result<SubKind, MyErr>
    ensures res => match res {
      | ok(let k) => k == kind_beta or k == kind_gamma
      | err(let e) => e == err_invalid or e == err_denied
    }
    because "Resolves a stripped subset member or domain error."
}

example "scale_amount positive"
  because "Smoke test for live extern fn execution with unified codecs."
{
  given fn scale_amount(ScaleReq { amount: 3, risk: risk_low, note: none }, hint_none) = ok(6)
  expect wrap_scale(3, risk_low, none) == ok(6)
}
`;

const WAVE1_PROVIDER = `export function scaleAmount(
  req: { readonly amount: number; readonly risk: 'low' | 'medium' | 'high'; readonly note?: string | undefined },
  hint: { readonly kind: 'hint_none' } | { readonly kind: 'hint_factor'; readonly args: readonly [number] },
): { ok: true; value: number } | { ok: false; value: 'invalid' | 'denied' } {
  if (req.amount < 0) return { ok: false, value: 'invalid' };
  if (req.risk === 'high' && req.amount > 100) return { ok: false, value: 'denied' };
  const mult = hint.kind === 'hint_factor' ? hint.args[0] : 2;
  return { ok: true, value: req.amount * mult };
}
`;

describe('Wave 1 (PR #18): unified extern fn & port TS codegen', () => {
  test('runtime=shared passes codegen, check --codegen, live canon test (0 W525/E506), and tsc --strict --declaration with zero duplicates', () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-wave1-shared-'));
    try {
      writeFiles(dir, [
        {
          path: 'canon.toml',
          content: `[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = "src/gen"
target = "ts"

[codec]
int = "number"
option = "undefined"

[hygiene.clones]
generated_type_clones = "error"
[codegen.ts]
features = ["app", "port"]
runtime = "shared"
file_suffix = ".canon.ts"
enum_strip_prefix = true
`,
        },
        { path: 'specs/wave1_glue.canon', content: WAVE1_SPEC },
        { path: 'src/ext/scale.ts', content: WAVE1_PROVIDER },
        {
          path: 'src/ext/kind-port.ts',
          content: `export const kindPortImpl = {
  async resolveKind(_opId: string, amount: number, _risk: string, _note: string | undefined) {
    if (amount < 0) return { ok: false as const, value: 'invalid' as const };
    return { ok: true as const, value: (amount % 2 === 0 ? 'beta' : 'gamma') as 'beta' | 'gamma' };
  },
};
`,
        },
      ]);

      const cg = runCli(dir, ['codegen', '--target', 'ts']);
      expect(cg.stderr + cg.stdout).not.toContain('Error');
      expect(cg.status).toBe(0);

      const chk = runCli(dir, ['check', '--codegen', '--json']);
      expect(chk.status).toBe(0);
      const chkJson = JSON.parse(chk.stdout) as { code: string; severity: string }[];
      expect(chkJson.filter(d => d.code === 'W525')).toEqual([]);
      expect(chkJson.filter(d => d.severity === 'error')).toEqual([]);

      const extCode = readFileSync(join(dir, 'src/gen/wave1_glue.externs.canon.ts'), 'utf8');
      const portCode = readFileSync(join(dir, 'src/gen/wave1_glue.ports.canon.ts'), 'utf8');
      const rtCode = readFileSync(join(dir, 'src/gen/_runtime.canon.ts'), 'utf8');

      // Shared runtime preserves CanonResult and both glue modules import it cleanly.
      expect(rtCode).toContain('export type CanonResult<T, E>');
      for (const code of [extCode, portCode]) {
        expect(code).toContain('import type { CanonResult } from "./_runtime.canon.ts";');
        expect(code).toContain('from "./wave1_glue.types.canon.ts"');
        expect(code).not.toContain('export type MyErr =');
        expect(code).not.toContain('export type SubKind =');
        expect(code).not.toContain('export type RiskLevel =');
        expect(code).not.toContain('export type PosAmount =');
        expect(code).not.toContain('export interface ScaleReq');
        expect(code).not.toContain('export type ScaleHint =');
        expect(code).not.toContain('readonly error:');
        expect(code).not.toContain('src/ext/scale');
        expect(code).not.toContain('kind-port');
        expect(code).not.toMatch(/:\s*bigint\b/);
      }
      expect(extCode).toContain('Result');
      expect(extCode).toContain('CanonResult<number, MyErr>');
      expect(portCode).toContain('CanonResult<SubKind, MyErr>');
      expect(portCode).toContain('amount: number');
      expect(portCode).toContain('note: (string | undefined)');
      expect(portCode).toContain('"beta"');
      expect(portCode).toContain('"gamma"');
      expect(portCode).not.toContain('"kind_beta"');

      // Live canon test with --port-provider and --no-witness-cache: 0 W525 and 0 E506!
      const tst = runCli(dir, ['test', '--no-witness-cache', '--port-provider', 'KindPort=src/ext/kind-port.ts::kindPortImpl', '--json']);
      const tstJson = JSON.parse(tst.stdout) as { diagnostics: { code: string; severity: string; message: string }[] };
      expect(tstJson.diagnostics.filter(d => d.code === 'W525')).toEqual([]);
      expect(tstJson.diagnostics.filter(d => d.code === 'E506')).toEqual([]);
      expect(tst.status).toBe(0);

      // tsc --strict --declaration on all generated .canon.ts files + consumer checking rules wrapper (calls.ts)!
      writeFileSync(
        join(dir, 'src/check-consumer.ts'),
        `import { wrap_scale } from './gen/wave1_glue.rules.canon.ts';
import { createGuardedWave1GlueExterns, type Wave1GlueExterns } from './gen/wave1_glue.externs.canon.ts';
import { createFakeKindPort, guardKindPort, type KindPort } from './gen/wave1_glue.ports.canon.ts';
import type { MyErr, SubKind, RiskLevel } from './gen/wave1_glue.types.canon.ts';
import { scaleAmount } from './ext/scale.ts';

const extImpl: Wave1GlueExterns = { scaleAmount };
const guardedExt = createGuardedWave1GlueExterns(extImpl);
const extRes = guardedExt.scaleAmount({ amount: 5, risk: 'low', note: undefined }, { kind: 'hint_none' });
if (!extRes.ok || extRes.value !== 10) throw new Error('unexpected ext result');

// Calls through rules.canon.ts -> calls.ts (number/undefined/stripped wire boundary)
const ruleRes = wrap_scale(7, 'low', undefined, extImpl);
if (!ruleRes.ok || ruleRes.value !== 14) throw new Error('unexpected wrap_scale result: ' + JSON.stringify(ruleRes));
const ruleDenied = wrap_scale(150, 'high', 'big', extImpl);
if (ruleDenied.ok || ruleDenied.value !== 'denied') throw new Error('unexpected wrap_scale denied: ' + JSON.stringify(ruleDenied));

const rawPort: KindPort = {
  async resolveKind(_opId, amount, _risk, _note) {
    if (amount < 0) return { ok: false, value: 'invalid' as MyErr };
    return { ok: true, value: (amount % 2 === 0 ? 'beta' : 'gamma') as SubKind };
  },
};
const risk: RiskLevel = 'medium';
export const guardedPort = guardKindPort(rawPort);
export const fakePort = createFakeKindPort({ handler: rawPort });
export const checkRisk: RiskLevel = risk;
`,
        'utf8',
      );
      writeFileSync(
        join(dir, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            declaration: true,
            noEmit: true,
            skipLibCheck: true,
            allowImportingTsExtensions: true,
          },
          include: ['src/gen/*.canon.ts', 'src/check-consumer.ts'],
        }),
        'utf8',
      );
      runTsc(dir, join(dir, 'tsconfig.json'));
      execFileSync(process.execPath, [join(dir, 'src/check-consumer.ts')], { cwd: dir, stdio: 'pipe' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('runtime=inline and cross-area [codegen.ts.imports] pass tsc --strict --declaration with zero duplicate named types', () => {
    const sharedSpec = `canon 1.0

area shared_types

pub enum SharedErr = serr_missing | serr_conflict

pub record SharedMeta {
  code: Int
  label: String?
}
`;
    const consumerSpec = `canon 1.0

area consumer
  use shared_types::{ SharedMeta, SharedErr }

pub extern fn fetch_meta(id: Int) -> Result<SharedMeta, SharedErr>
  because "Cross-area extern returning imported record and error enum."

pub port MetaPort because "Cross-area port returning imported record and error enum." {
  op get_meta(operation_id: String, id: Int) -> Result<SharedMeta, SharedErr>
    because "Cross-area port op."
}
`;
    const checked = parseAndCheck([
      { path: 'shared_types.canon', content: sharedSpec },
      { path: 'consumer.canon', content: consumerSpec },
    ]);
    expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);

    // 1) runtime = "inline"
    const inlineFiles = compileTsFamily(checked.program, {
      features: ['app', 'port'],
      codec: { int: 'number', option: 'undefined' },
      codegen: { runtime: 'inline', file_suffix: '.canon.ts', enum_strip_prefix: true },
    });
    const inlineExt = inlineFiles.find(f => f.path.endsWith('consumer.externs.canon.ts'))!;
    const inlinePort = inlineFiles.find(f => f.path.endsWith('consumer.ports.canon.ts'))!;
    expect(inlineExt.content).toContain('import type { CanonResult } from "./consumer.contract.canon.ts";');
    expect(inlinePort.content).toContain('import type { CanonResult } from "./consumer.contract.canon.ts";');
    expect(inlineExt.content).toContain('from "./shared_types.contract.canon.ts"');
    expect(inlinePort.content).toContain('from "./shared_types.contract.canon.ts"');
    expect(inlineExt.content).not.toContain('export type SharedErr =');
    expect(inlinePort.content).not.toContain('export type SharedErr =');
    expect(inlineExt.content).not.toContain('export interface SharedMeta');
    expect(inlinePort.content).not.toContain('export interface SharedMeta');

    const inlineDir = mkdtempSync(join(tmpdir(), 'canon-wave1-inline-'));
    try {
      writeFiles(inlineDir, inlineFiles);
      writeFileSync(
        join(inlineDir, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            declaration: true,
            noEmit: true,
            skipLibCheck: true,
            allowImportingTsExtensions: true,
          },
          include: ['./*.canon.ts'],
        }),
        'utf8',
      );
      runTsc(inlineDir, join(inlineDir, 'tsconfig.json'));
    } finally {
      rmSync(inlineDir, { recursive: true, force: true });
    }

    // 2) cross-area [codegen.ts.imports] alias mapping
    const aliasFiles = compileTsFamily(checked.program, {
      features: ['app', 'port'],
      codec: { int: 'number', option: 'undefined' },
      codegen: {
        runtime: 'shared',
        file_suffix: '.canon.ts',
        enum_strip_prefix: true,
        areas: { shared_types: 'packages/shared/src', consumer: 'packages/app/src' },
        runtime_roots: ['packages/shared/src', 'packages/app/src'],
        imports: { shared_types: '@pkg/shared' },
      },
    });
    const aliasExt = aliasFiles.find(f => f.path.endsWith('consumer.externs.canon.ts'))!;
    const aliasPort = aliasFiles.find(f => f.path.endsWith('consumer.ports.canon.ts'))!;
    expect(aliasExt.content).toContain('from "@pkg/shared/shared_types.types.canon.ts"');
    expect(aliasPort.content).toContain('from "@pkg/shared/shared_types.types.canon.ts"');
    expect(aliasExt.content).not.toContain('export type SharedErr =');
    expect(aliasPort.content).not.toContain('export type SharedErr =');

    const aliasDir = mkdtempSync(join(tmpdir(), 'canon-wave1-alias-'));
    try {
      writeFiles(aliasDir, aliasFiles);
      writeFileSync(
        join(aliasDir, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            declaration: true,
            noEmit: true,
            skipLibCheck: true,
            allowImportingTsExtensions: true,
            paths: { '@pkg/shared/*': ['./packages/shared/src/*'] },
          },
          include: ['./packages/**/*.canon.ts'],
        }),
        'utf8',
      );
      runTsc(aliasDir, join(aliasDir, 'tsconfig.json'));
    } finally {
      rmSync(aliasDir, { recursive: true, force: true });
    }
  });

  test('standalone features=["port"] without "app" honors codec options and CanonResult .value', () => {
    const checked = parseAndCheck([{ path: 'wave1_glue.canon', content: WAVE1_SPEC }]);
    expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);

    const files = compileTsFamily(checked.program, {
      features: ['port'],
      codec: { int: 'number', option: 'undefined' },
      codegen: { enum_strip_prefix: true },
    });
    expect(files.length).toBe(1);
    const portCode = files[0]!.content;
    expect(portCode).toContain(
      'export type CanonResult<T, E> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly value: E };',
    );
    expect(portCode).toContain('export type SubKind = "beta" | "gamma";');
    expect(portCode).toContain('export type MyErr = "invalid" | "denied";');
    expect(portCode).toContain('export type RiskLevel = "low" | "medium" | "high";');
    expect(portCode).toContain('amount: number');
    expect(portCode).toContain('note: (string | undefined)');
    expect(portCode).not.toContain('readonly error:');
    expect(portCode).not.toMatch(/:\s*bigint\b/);
  });

  test('audit #1-#3: unboxed option in record, hex Bytes + Map + Union(Int), camel field_case + ..rest roundtrip under tsc --strict --declaration + runtime', () => {
    const spec = `canon 1.0

area audit_codec

pub record Reply {
  item_count: Int
  note: String?
  tags: Map<String, Int>
  ..rest: Map<String, Int>
}

pub type Payload =
  | empty_p
  | num_p(Int)

pub extern fn transform_all(req: Reply, digest: Bytes, payload: Payload) -> Result<Reply, String>
  because "Exercises unboxed option, hex Bytes, Map, Union(Int), camel field_case, and ..rest."

pub rule call_transform(req: Reply, digest: Bytes, payload: Payload) -> Result<Reply, String>
  because "Calls extern through thin calls.ts emitter over Core extern-codec-plan."
  = transform_all(req, digest, payload)

pub port AuditPort because "Port covering decimal=number, bytes_encoding=hex, Map, Union(Int), Result, and camel record." {
  op sync_batch(operation_id: String, amt: Decimal(18, 2), digest: Bytes, meta: Map<String, Int>, payload: Payload, req: Reply) -> Result<Reply, String>
    because "Covers full Core codec sample adaptation."
}
`;
    const checked = parseAndCheck([{ path: 'audit_codec.canon', content: spec }]);
    expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);

    const files = compileTsFamily(checked.program, {
      features: ['app', 'port'],
      codec: { int: 'number', decimal: 'number', bytes_encoding: 'hex', field_case: 'camel', option: 'null' },
      codegen: { runtime: 'shared', file_suffix: '.canon.ts' },
    });

    const dir = mkdtempSync(join(tmpdir(), 'canon-wave1-audit-'));
    try {
      writeFiles(dir, files);
      const extCode = readFileSync(join(dir, 'audit_codec.externs.canon.ts'), 'utf8');
      expect(extCode).toContain('digest: string');
      expect(extCode).not.toContain('new Uint8Array(digest)');

      writeFileSync(
        join(dir, 'run-audit.ts'),
        `import { call_transform } from './audit_codec.rules.canon.ts';
import type { AuditCodecExterns } from './audit_codec.externs.canon.ts';
import type { Reply, Payload } from './audit_codec.types.canon.ts';

let seenReq: unknown = null;
let seenDigest: unknown = null;
let seenPayload: unknown = null;

const externs: AuditCodecExterns = {
  transformAll(req, digest, payload) {
    seenReq = req;
    seenDigest = digest;
    seenPayload = payload;
    if (typeof digest !== 'string' || !/^[0-9a-f]+$/.test(digest)) {
      return { ok: false, value: 'expected hex digest, got ' + typeof digest };
    }
    if (!Array.isArray(req.tags)) {
      return { ok: false, value: 'expected entry array for Reply.tags (types.canon.ts wire shape)' };
    }
    if (payload.kind === 'num_p' && typeof payload.args[0] !== 'number') {
      return { ok: false, value: 'expected number in union payload, got ' + typeof payload.args[0] };
    }
    const base = req as Reply & Record<string, unknown>;
    if (base.itemCount !== 5) {
      return { ok: false, value: 'expected camel itemCount=5, got ' + String(base.itemCount) };
    }
    if (base.extra_k !== 9) {
      return { ok: false, value: 'expected catchall extra_k=9, got ' + String(base.extra_k) };
    }
    const reply = {
      itemCount: base.itemCount * 2,
      note: base.note === null ? null : 'ok:' + base.note,
      tags: req.tags.map(([k, v]) => [k, v + 1] as const),
      returned_extra: 42,
    } as unknown as Reply;
    return { ok: true, value: reply };
  },
};

const wireReq = { itemCount: 5, note: 'hi', tags: [['a', 1]], extra_k: 9 } as unknown as Reply;
const wirePayload: Payload = { kind: 'num_p', args: [7] };
const out = call_transform(wireReq, '0aff', wirePayload, externs);
if (!out.ok) throw new Error('call_transform failed: ' + out.value);
const outRec = out.value as unknown as Record<string, unknown>;
if (outRec.itemCount !== 10) throw new Error('expected itemCount=10, got ' + String(outRec.itemCount));
// Audit #1: ordinary String? MUST stay unboxed (string | null), NOT { tag, value }!
if (outRec.note !== 'ok:hi') throw new Error('expected unboxed note="ok:hi", got ' + JSON.stringify(outRec.note));
if (typeof outRec.note === 'object') throw new Error('note must NOT be boxed!');
if (outRec.returned_extra !== 42) throw new Error('expected catchall returned_extra=42, got ' + JSON.stringify(outRec));
if (seenDigest !== '0aff') throw new Error('unexpected seenDigest: ' + String(seenDigest));
if ((seenPayload as { args: [unknown] }).args[0] !== 7) throw new Error('unexpected seenPayload: ' + JSON.stringify(seenPayload));
if ((seenReq as Record<string, unknown>).itemCount !== 5) throw new Error('unexpected seenReq: ' + JSON.stringify(seenReq));

// Null note stays null (NOT { tag: 'none' })
const outNull = call_transform({ itemCount: 5, note: null, tags: [], extra_k: 9 } as unknown as Reply, '0aff', { kind: 'empty_p' }, externs);
if (!outNull.ok) throw new Error('call_transform null failed: ' + outNull.value);
if ((outNull.value as unknown as Record<string, unknown>).note !== null) {
  throw new Error('expected unboxed null note, got ' + JSON.stringify((outNull.value as unknown as Record<string, unknown>).note));
}
`,
        'utf8',
      );
      writeFileSync(
        join(dir, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            declaration: true,
            noEmit: true,
            skipLibCheck: true,
            allowImportingTsExtensions: true,
          },
          include: ['./*.canon.ts', './run-audit.ts'],
        }),
        'utf8',
      );
      runTsc(dir, join(dir, 'tsconfig.json'));
      execFileSync(process.execPath, [join(dir, 'run-audit.ts')], { cwd: dir, stdio: 'pipe' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // Audit #4: buildPortOpDescriptor driven by Core AppCodecMeta adapts decimal, hex bytes, Map, Union(Int), Result, and camel Record.
    const area = checked.program.areas.get('audit_codec')!;
    const portPlans = [...ensureAreaPortPlans(area, checked.program).values()];
    const op = portPlans[0]!.ops[0]!;
    const codecMeta = resolveAreaAppCodec(
      area,
      { int: 'number', decimal: 'number', bytes_encoding: 'hex', field_case: 'camel', option: 'null' },
      'typescript',
      checked.program,
    );
    const desc = buildPortOpDescriptor(op, 'ts', null, codecMeta) as {
      validCandidates: unknown[][];
      okCandidates: { ok: boolean; value: Record<string, unknown> }[];
      errCandidates: { ok: boolean; value: unknown }[];
    };
    const cand1 = desc.validCandidates[1]!;
    expect(typeof cand1[1]).toBe('number'); // decimal = "number"
    expect(typeof cand1[2]).toBe('string'); // bytes_encoding = "hex"
    expect(cand1[2]).toMatch(/^[0-9a-f]+$/);
    const mapCand = cand1[3] as { __canonTag: string; v: [unknown, unknown][] };
    expect(mapCand.__canonTag).toBe('map');
    expect(typeof mapCand.v[0]![1]).toBe('number'); // Map value int = "number"
    const unionCand = cand1[4] as { tag: string; value: unknown };
    expect(unionCand.tag).toBe('num_p');
    expect(typeof unionCand.value).toBe('number'); // Union int payload = "number"
    const recCand = cand1[5] as Record<string, unknown>;
    expect('itemCount' in recCand).toBe(true); // field_case = "camel"
    expect('item_count' in recCand).toBe(false);
    expect(typeof recCand.itemCount).toBe('number');
    expect(desc.okCandidates[0]!.ok).toBe(true);
    expect('itemCount' in desc.okCandidates[0]!.value).toBe(true);
    expect(desc.errCandidates[0]!.ok).toBe(false);
    expect('value' in desc.errCandidates[0]!).toBe(true);
  });
});
