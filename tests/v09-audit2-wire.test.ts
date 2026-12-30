import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'bun:test';
import { EmitterRegistry, checkProgram, emitProgram, parse, type CanonEmitter } from '../src/core/index.ts';
import { tsFamilyEmitter } from '../src/targets/ts/family.ts';
import { pythonFamilyEmitter } from '../src/targets/python/family.ts';
import { compileTsClosedDefaultExpr } from '../src/targets/ts/codegen/default-value.ts';
import { compilePyClosedDefault } from '../src/targets/python/codegen/default-value.ts';
import { compilePyDefaultWireExpr } from '../src/targets/python/codegen/app-codec.ts';
import { linkZodIntoDir, resolveTscBin, runPython } from './helpers/runtime-env.ts';

const TSC_BIN = resolveTscBin();

const tmpDirs: string[] = [];
const makeTmp = (prefix: string): string => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

function checkInline(src: string, file = 'p.canon') {
  const parsed = parse(src, file, { checkFileName: false });
  if (parsed.ast === null) throw new Error(`Parse failed: ${JSON.stringify(parsed.diagnostics)}`);
  const checked = checkProgram([{ file, ast: parsed.ast }]);
  return { program: checked.program, diagnostics: [...parsed.diagnostics, ...checked.diagnostics] };
}

function linkZod(dir: string): void {
  linkZodIntoDir(dir);
}

function writeTsConfig(dir: string, outDir: string): void {
  writeFileSync(
    join(dir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        strict: true,
        declaration: true,
        skipLibCheck: true,
        outDir,
        rootDir: dir,
      },
      include: ['./*.ts'],
    }),
    'utf8',
  );
}

function emitFiles(src: string, area: string, target: 'ts-app' | 'ts-zod' | 'python-app' | 'py-pydantic', outDir: string): string[] {
  const { program } = checkInline(src, `${area}.canon`);
  const isTs = target.startsWith('ts-');
  const feat = target.endsWith('-app') ? 'app' : 'validator';
  const id = isTs ? 'ts' : 'python';
  const reg = new EmitterRegistry().register((isTs ? tsFamilyEmitter : pythonFamilyEmitter) as unknown as CanonEmitter);
  const out = emitProgram(program, {
    registry: reg,
    targets: [id],
    targetOptions: { [id]: { features: [feat] } },
  });
  const written: string[] = [];
  for (const f of out[0]?.files ?? []) {
    const abs = join(outDir, f.path);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, f.content, 'utf8');
    written.push(abs);
  }
  return written;
}

describe('v0.9 audit2 wire parity fixes (#10-#14, E315, ov_rename_collide)', () => {
  test('#13 & ov_rename_collide: E315 discriminator collision and variant field_map E312', () => {
    const canonCol = `canon 1.0\narea p\ntype U = | first { tag: Int } | second\n`;
    expect(checkInline(canonCol).diagnostics.some(d => d.code === 'E315')).toBe(true);

    const wireCol = `canon 1.0\narea p\ntype U = | first { event_tag: Int } | second\n  codec with { tag_field: "eventTag", field_case: "camel" }\n`;
    expect(checkInline(wireCol).diagnostics.some(d => d.code === 'E315')).toBe(true);

    const okUnion = `canon 1.0\narea p\ntype U = | first { payload: Int } | second\n`;
    expect(checkInline(okUnion).diagnostics.some(d => d.code === 'E315')).toBe(false);

    const ovCollide = `canon 1.0\narea p\ntype U =\n  | a { user_id: String }\n  | b { other: String }\n  codec with {\n    union_style: "untagged_exclusive",\n    field_case: "camel",\n    extra_keys: "reject",\n    variants: { b: { fields: { other: "userId" } } },\n  }\n`;
    expect(checkInline(ovCollide).diagnostics.some(d => d.code === 'E312')).toBe(true);
  });

  test('#14 epoch_ms guard: zod-types does not emit unused _canonParseIsoDurationMs', () => {
    const dir = makeTmp('canon-b2-epoch-');
    const files = emitFiles(
      `canon 1.0\narea ep codec with { temporal: "epoch_ms" }\npub record Box { d: Duration }\n`,
      'ep',
      'ts-zod',
      dir,
    );
    const src = readFileSync(files[0]!, 'utf8');
    expect(src.includes('_canonParseIsoDurationMs')).toBe(false);
  });

  test('#12 throws explicit error on unsupported closed default expressions', () => {
    const span = { start: { line: 1, col: 1, offset: 0 }, end: { line: 1, col: 1, offset: 0 } };
    const badExpr = {
      kind: 'call' as const,
      callee: { kind: 'ref' as const, name: { segments: [{ name: 'unknown_fn', span }], span }, span },
      args: [],
      span,
    };
    const meta = { areaCodec: {}, byTypeName: new Map() };
    expect(() => compileTsClosedDefaultExpr(badExpr, { kind: 'int' }, meta, {})).toThrow();
    expect(() => compilePyClosedDefault(badExpr, { kind: 'int' }, {}, meta, 'field_arg')).toThrow();
    expect(() => compilePyDefaultWireExpr(badExpr, { kind: 'int' }, { opts: {}, meta })).toThrow();
  });

  test('#10, #11, #12, #14 live TS (Zod 4 + ts-app + tsc --strict --declaration)', () => {
    const dir = makeTmp('canon-b2-ts-');
    linkZod(dir);
    const spec = `canon 1.0
area wf codec with { temporal: "iso_string" }
pub enum Status = active | idle
pub record IsoDurBox { d: Duration }
pub record IsoDurIvBox { iv: Interval<Duration> }
pub rule dur_id(d: Duration) -> Duration because "id" = d
pub type PosUnion = | p_num(Int) | p_str(String) | p_unit
pub type MixedUnion = | m_named { code: Int } | m_pos(String) | m_unit
pub type NamedUnion = | n_one { label: String } | n_two { count: Int }
pub type DefaultsUnion =
  | d_int_add { int_add: Int = 1 + 2 }
  | d_dec_neg { dec_neg: Decimal(10, 2) = -1.5 }
  | d_dec_scaled { dec_scaled: Decimal(10, 2) = 1.5 }
  | d_dec_sum { dec_sum: Decimal(10, 2) = 1.5 + 0.25 }
  | d_int_neg_expr { int_neg: Int = -(1 + 2) }
  | d_int_div { int_div: Int = 10 div 3 }
  | d_int_mod { int_mod: Int = 10 mod 3 }
  | d_if { if_val: Int = if true then 10 else 20 }
  | d_bool_not { bool_not: Bool = not false }
  | d_enum_mem { enum_mem: Status = active }
  | d_opt_none { opt_none: Int? = none }
pub record RecBox {
  res_set: Result<Set<Int>, Set<String>>,
  map_set: Map<String, Set<Int>>,
}
pub type DecSel =
  | by_amt { total: Decimal(10, 2) }
  | by_lbl { text: String }
  codec with { union_style: "untagged_exclusive", decimal: "string" }
`;
    const appFiles = emitFiles(spec, 'wf', 'ts-app', dir);
    const zodFiles = emitFiles(spec, 'wf', 'ts-zod', dir);
    writeTsConfig(dir, join(dir, 'dist'));
    const tsc = spawnSync(TSC_BIN, ['-p', join(dir, 'tsconfig.json')], { encoding: 'utf8' });
    expect(tsc.status, tsc.stdout + tsc.stderr).toBe(0);

    const appBase = appFiles[0]!.slice(dir.length + 1).replace(/\.ts$/, '.js');
    const zodBase = zodFiles[0]!.slice(dir.length + 1).replace(/\.ts$/, '.js');
    const durs = ['PT2H', 'PT1H2M3.5S', '-PT5S', 'P1DT2H', 'PT0S', '', 'P', 'PT', 'P1DT', 'P1Y', '+PT1S', 'PT1.0000S', 'PT1.0001S', 'abc'];
    const harness = `
import * as app from './dist/${appBase}';
import * as zd from './dist/${zodBase}';
const durs = ${JSON.stringify(durs)};
const appDur = Object.fromEntries(durs.map((d) => [d, Boolean(app.decodeIsoDurBox({ d }).ok)]));
const zodDur = Object.fromEntries(durs.map((d) => [d, Boolean(zd.IsoDurBoxSchema.safeParse({ d }).success)]));
const rOk = zd.RecBoxCodec.decode({ res_set: { ok: true, value: [1, 2] }, map_set: [['a', [3, 4]]] });
const rOkEnc = zd.RecBoxCodec.encode(rOk);
const rErr = zd.RecBoxCodec.decode({ res_set: { ok: false, value: ['e'] }, map_set: [] });
const disc = {
  appPos: app.decodePosUnion({ kind: 'p_num', args: [1] }).ok && app.decodePosUnion({ kind: 'p_unit' }).ok,
  appMix: app.decodeMixedUnion({ tag: 'm_named', code: 1 }).ok && app.decodeMixedUnion({ tag: 'm_pos', args: ['a'] }).ok && app.decodeMixedUnion({ tag: 'm_unit' }).ok,
  appNam: app.decodeNamedUnion({ tag: 'n_one', label: 'a' }).ok && app.decodeNamedUnion({ tag: 'n_two', count: 1 }).ok,
  zodPos: zd.PosUnionSchema.safeParse({ kind: 'p_num', args: [1] }).success && zd.PosUnionSchema.safeParse({ kind: 'p_unit' }).success,
  zodMix: zd.MixedUnionSchema.safeParse({ tag: 'm_named', code: 1 }).success && zd.MixedUnionSchema.safeParse({ tag: 'm_pos', args: ['a'] }).success && zd.MixedUnionSchema.safeParse({ tag: 'm_unit' }).success,
  zodNam: zd.NamedUnionSchema.safeParse({ tag: 'n_one', label: 'a' }).success && zd.NamedUnionSchema.safeParse({ tag: 'n_two', count: 1 }).success,
};
const defs = {
  app_add: app.decodeDefaultsUnion({ tag: 'd_int_add' }).value.int_add,
  app_neg: app.decodeDefaultsUnion({ tag: 'd_dec_neg' }).value.dec_neg,
  app_scaled: app.decodeDefaultsUnion({ tag: 'd_dec_scaled' }).value.dec_scaled,
  app_sum: app.decodeDefaultsUnion({ tag: 'd_dec_sum' }).value.dec_sum,
  app_neg_expr: app.decodeDefaultsUnion({ tag: 'd_int_neg_expr' }).value.int_neg,
  app_div: app.decodeDefaultsUnion({ tag: 'd_int_div' }).value.int_div,
  app_mod: app.decodeDefaultsUnion({ tag: 'd_int_mod' }).value.int_mod,
  app_if: app.decodeDefaultsUnion({ tag: 'd_if' }).value.if_val,
  zod_add: zd.DefaultsUnionCodec.decode({ tag: 'd_int_add' }).int_add,
  zod_neg: zd.DefaultsUnionCodec.decode({ tag: 'd_dec_neg' }).dec_neg,
  zod_scaled: zd.DefaultsUnionCodec.decode({ tag: 'd_dec_scaled' }).dec_scaled,
  zod_sum: zd.DefaultsUnionCodec.decode({ tag: 'd_dec_sum' }).dec_sum,
  zod_neg_expr: zd.DefaultsUnionCodec.decode({ tag: 'd_int_neg_expr' }).int_neg,
  zod_div: zd.DefaultsUnionCodec.decode({ tag: 'd_int_div' }).int_div,
  zod_mod: zd.DefaultsUnionCodec.decode({ tag: 'd_int_mod' }).int_mod,
  zod_if: zd.DefaultsUnionCodec.decode({ tag: 'd_if' }).if_val,
};
console.log(JSON.stringify({
  appDur, zodDur, disc,
  rec: {
    okSet: rOk.res_set.ok && rOk.res_set.value instanceof Set && [...rOk.res_set.value].join(',') === '1,2',
    errSet: !rErr.res_set.ok && rErr.res_set.value instanceof Set && [...rErr.res_set.value].join(',') === 'e',
    mapInst: rOk.map_set instanceof Map && rOk.map_set.get('a') instanceof Set && [...rOk.map_set.get('a')].join(',') === '3,4',
    encOk: rOkEnc.res_set.ok && Array.isArray(rOkEnc.res_set.value) && Array.isArray(rOkEnc.map_set) && rOkEnc.map_set[0][0] === 'a' && Array.isArray(rOkEnc.map_set[0][1]),
  },
  defs: JSON.parse(JSON.stringify(defs, (_, x) => typeof x === 'bigint' ? x.toString() : x)),
}));
`;
    const runFile = join(dir, 'run.mjs');
    writeFileSync(runFile, harness, 'utf8');
    const res = spawnSync(process.execPath, [runFile], { cwd: dir, encoding: 'utf8' });
    expect(res.status, res.stdout + res.stderr).toBe(0);
    const data = JSON.parse(res.stdout.trim());
    const expectedDur: Record<string, boolean> = {
      PT2H: true,
      'PT1H2M3.5S': true,
      '-PT5S': true,
      P1DT2H: true,
      PT0S: true,
      '': false,
      P: false,
      PT: false,
      P1DT: false,
      P1Y: false,
      '+PT1S': false,
      'PT1.0000S': false,
      'PT1.0001S': false,
      abc: false,
    };
    expect(data.appDur).toEqual(expectedDur);
    expect(data.zodDur).toEqual(expectedDur);
    expect(data.rec).toEqual({ okSet: true, errSet: true, mapInst: true, encOk: true });
    expect(data.disc).toEqual({ appPos: true, appMix: true, appNam: true, zodPos: true, zodMix: true, zodNam: true });
    expect(data.defs.app_add).toBe(3);
    expect(data.defs.app_neg).toBe('-1.50');
    expect(data.defs.app_scaled).toBe('1.50');
    expect(data.defs.app_sum).toBe('1.75');
    expect(data.defs.app_neg_expr).toBe(-3);
    expect(data.defs.app_div).toBe(3);
    expect(data.defs.app_mod).toBe(1);
    expect(data.defs.app_if).toBe(10);
    expect(data.defs.zod_add).toBe(3);
    expect(data.defs.zod_neg).toEqual({ kind: 'decimal', mantissa: '-150', scale: 2 });
    expect(data.defs.zod_scaled).toEqual({ kind: 'decimal', mantissa: '150', scale: 2 });
    expect(data.defs.zod_sum).toEqual({ kind: 'decimal', mantissa: '175', scale: 2 });
    expect(data.defs.zod_neg_expr).toBe(-3);
    expect(data.defs.zod_div).toBe(3);
    expect(data.defs.zod_mod).toBe(1);
    expect(data.defs.zod_if).toBe(10);
  });

  test('#11, #12, #14 live Python (py-app + Pydantic v2)', () => {
    const dir = makeTmp('canon-b2-py-');
    const spec = `canon 1.0
area wf codec with { temporal: "iso_string" }
pub enum Status = active | idle
pub record IsoDurBox { d: Duration }
pub type PosUnion = | p_num(Int) | p_unit
pub type MixedUnion = | m_named { code: Int } | m_pos(String) | m_unit
pub type NamedUnion = | n_one { label: String } | n_two { count: Int }
pub type DefaultsUnion =
  | d_int_add { int_add: Int = 1 + 2 }
  | d_dec_neg { dec_neg: Decimal(10, 2) = -1.5 }
  | d_dec_scaled { dec_scaled: Decimal(10, 2) = 1.5 }
  | d_dec_sum { dec_sum: Decimal(10, 2) = 1.5 + 0.25 }
  | d_int_neg_expr { int_neg: Int = -(1 + 2) }
  | d_int_div { int_div: Int = 10 div 3 }
  | d_int_mod { int_mod: Int = 10 mod 3 }
  | d_if { if_val: Int = if true then 10 else 20 }
  | d_bool_not { bool_not: Bool = not false }
  | d_enum_mem { enum_mem: Status = active }
  | d_opt_none { opt_none: Int? = none }
`;
    const appFiles = emitFiles(spec, 'wf', 'python-app', dir);
    const pydFiles = emitFiles(spec, 'wf', 'py-pydantic', dir);
    const appMod = appFiles[0]!.slice(dir.length + 1).replace(/\.py$/, '');
    const pydMod = pydFiles[0]!.slice(dir.length + 1).replace(/\.py$/, '');
    const pyScript = `
import json, importlib, sys
from pydantic import TypeAdapter
sys.path.insert(0, ${JSON.stringify(dir)})
app = importlib.import_module(${JSON.stringify(appMod)})
pyd = importlib.import_module(${JSON.stringify(pydMod)})
def ok(fn):
    try: fn(); return True
    except Exception: return False
durs = ['PT2H','PT1H2M3.5S','-PT5S','P1DT2H','PT0S','','P','PT','P1DT','P1Y','+PT1S','PT1.0000S','PT1.0001S','abc']
app_dur = {d: ok(lambda d=d: (r := app.decode_isodurbox({"d": d})) and (r.ok or (_ for _ in ()).throw(ValueError("bad")))) for d in durs}
pyd_dur = {d: ok(lambda d=d: pyd.IsoDurBox.model_validate({"d": d})) for d in durs}
du_ad = TypeAdapter(pyd.DefaultsUnion)
print(json.dumps({
  "appDur": app_dur,
  "pydDur": pyd_dur,
  "defs": {
    "app_add": app.decode_defaultsunion({"tag": "d_int_add"}).value["int_add"],
    "app_neg": app.decode_defaultsunion({"tag": "d_dec_neg"}).value["dec_neg"],
    "app_scaled": app.decode_defaultsunion({"tag": "d_dec_scaled"}).value["dec_scaled"],
    "app_sum": app.decode_defaultsunion({"tag": "d_dec_sum"}).value["dec_sum"],
    "app_neg_expr": app.decode_defaultsunion({"tag": "d_int_neg_expr"}).value["int_neg"],
    "app_div": app.decode_defaultsunion({"tag": "d_int_div"}).value["int_div"],
    "app_mod": app.decode_defaultsunion({"tag": "d_int_mod"}).value["int_mod"],
    "app_if": app.decode_defaultsunion({"tag": "d_if"}).value["if_val"],
    "pyd_add": du_ad.validate_python({"tag": "d_int_add"}).int_add,
    "pyd_neg": str(du_ad.validate_python({"tag": "d_dec_neg"}).dec_neg),
    "pyd_scaled": str(du_ad.validate_python({"tag": "d_dec_scaled"}).dec_scaled),
    "pyd_sum": str(du_ad.validate_python({"tag": "d_dec_sum"}).dec_sum),
    "pyd_neg_expr": du_ad.validate_python({"tag": "d_int_neg_expr"}).int_neg,
    "pyd_div": du_ad.validate_python({"tag": "d_int_div"}).int_div,
    "pyd_mod": du_ad.validate_python({"tag": "d_int_mod"}).int_mod,
    "pyd_if": du_ad.validate_python({"tag": "d_if"}).if_val,
  },
}))
`;
    const runFile = join(dir, 'run.py');
    writeFileSync(runFile, pyScript, 'utf8');
    const res = runPython([runFile], { requireModules: ['pydantic'] });
    expect(res.status, res.stdout + res.stderr).toBe(0);
    const data = JSON.parse(res.stdout.trim());
    const expectedDur: Record<string, boolean> = {
      PT2H: true,
      'PT1H2M3.5S': true,
      '-PT5S': true,
      P1DT2H: true,
      PT0S: true,
      '': false,
      P: false,
      PT: false,
      P1DT: false,
      P1Y: false,
      '+PT1S': false,
      'PT1.0000S': false,
      'PT1.0001S': false,
      abc: false,
    };
    expect(data.appDur).toEqual(expectedDur);
    expect(data.pydDur).toEqual(expectedDur);
    expect(data.defs).toEqual({
      app_add: 3,
      app_neg: '-1.50',
      app_scaled: '1.50',
      app_sum: '1.75',
      app_neg_expr: -3,
      app_div: 3,
      app_mod: 1,
      app_if: 10,
      pyd_add: 3,
      pyd_neg: '-1.50',
      pyd_scaled: '1.50',
      pyd_sum: '1.75',
      pyd_neg_expr: -3,
      pyd_div: 3,
      pyd_mod: 1,
      pyd_if: 10,
    });
  });

  test('Codex b2 #2: closed wire defaults short-circuit and/or/implies across TS and Python', () => {
    const spec = `canon 1.0
area sc
pub type ScUnion =
  | d_and { v: Bool = false and (1 div 0 == 0) }
  | d_or { v: Bool = true or (1 div 0 == 0) }
  | d_imp { v: Bool = false implies (1 div 0 == 0) }
`;
    const dir = mkdtempSync(join(tmpdir(), 'canon-a2-sc-'));
    linkZod(dir);
    const tsApp = emitFiles(spec, 'sc', 'ts-app', dir);
    const tsZod = emitFiles(spec, 'sc', 'ts-zod', dir);
    const pyApp = emitFiles(spec, 'sc', 'python-app', dir);
    const pyPyd = emitFiles(spec, 'sc', 'py-pydantic', dir);

    writeFileSync(
      join(dir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          outDir: 'dist',
          rootDir: '.',
          declaration: true,
        },
        include: ['*.ts'],
      }),
    );
    const tsc = spawnSync(TSC_BIN, ['-p', join(dir, 'tsconfig.json')], { encoding: 'utf8' });
    expect(tsc.status, tsc.stdout + tsc.stderr).toBe(0);

    const appJs = tsApp
      .find(f => !f.includes('runtime'))!
      .slice(dir.length + 1)
      .replace(/\.ts$/, '.js');
    const zodJs = tsZod[0]!.slice(dir.length + 1).replace(/\.ts$/, '.js');
    const runTs = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import * as app from './dist/${appJs}';
import * as zod from './dist/${zodJs}';
const out = {
  app: [app.decodeScUnion({ tag: 'd_and' }).value.v, app.decodeScUnion({ tag: 'd_or' }).value.v, app.decodeScUnion({ tag: 'd_imp' }).value.v],
  zod: [zod.ScUnionSchema.parse({ tag: 'd_and' }).v, zod.ScUnionSchema.parse({ tag: 'd_or' }).v, zod.ScUnionSchema.parse({ tag: 'd_imp' }).v],
};
console.log(JSON.stringify(out));`,
      ],
      { cwd: dir, encoding: 'utf8' },
    );
    expect(runTs.status, runTs.stderr).toBe(0);
    expect(JSON.parse(runTs.stdout.trim())).toEqual({ app: [false, true, true], zod: [false, true, true] });

    const appMod = pyApp[0]!.slice(dir.length + 1).replace(/\.py$/, '');
    const pydMod = pyPyd[0]!.slice(dir.length + 1).replace(/\.py$/, '');
    const runPy = runPython([
      '-c',
      `import json, importlib, sys
from pydantic import TypeAdapter
sys.path.insert(0, ${JSON.stringify(dir)})
app = importlib.import_module(${JSON.stringify(appMod)})
pyd = importlib.import_module(${JSON.stringify(pydMod)})
ad = TypeAdapter(pyd.ScUnion)
print(json.dumps({
  "app": [app.decode_scunion({"tag": "d_and"}).value["v"], app.decode_scunion({"tag": "d_or"}).value["v"], app.decode_scunion({"tag": "d_imp"}).value["v"]],
  "pyd": [ad.validate_python({"tag": "d_and"}).v, ad.validate_python({"tag": "d_or"}).v, ad.validate_python({"tag": "d_imp"}).v],
}))`,
    ]);
    expect(runPy.status, runPy.stderr).toBe(0);
    expect(JSON.parse(runPy.stdout.trim())).toEqual({ app: [false, true, true], pyd: [false, true, true] });
  });

  test('Codex b3 #2/#3: nullary mixed-union defaults and record-style variants.*.fields inherit "tag" across TS and Python', () => {
    const spec = `canon 1.0
area mu
pub type Mixed =
  | empty
  | populated { user_id: String }
  codec with {
    variants: {
      populated: {
        fields: { user_id: "userId" }
      }
    }
  }
pub type Wrapper =
  | wrap { item: Mixed = empty }
`;
    const dir = mkdtempSync(join(tmpdir(), 'canon-a2-b3-'));
    linkZod(dir);
    const tsApp = emitFiles(spec, 'mu', 'ts-app', dir);
    const tsZod = emitFiles(spec, 'mu', 'ts-zod', dir);
    const pyApp = emitFiles(spec, 'mu', 'python-app', dir);
    const pyPyd = emitFiles(spec, 'mu', 'py-pydantic', dir);

    writeFileSync(
      join(dir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          outDir: 'dist',
          rootDir: '.',
          declaration: true,
        },
        include: ['*.ts'],
      }),
    );
    const tsc = spawnSync(TSC_BIN, ['-p', join(dir, 'tsconfig.json')], { encoding: 'utf8' });
    expect(tsc.status, tsc.stdout + tsc.stderr).toBe(0);

    const appJs = tsApp
      .find(f => !f.includes('runtime'))!
      .slice(dir.length + 1)
      .replace(/\.ts$/, '.js');
    const zodJs = tsZod[0]!.slice(dir.length + 1).replace(/\.ts$/, '.js');
    const runTs = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import * as app from './dist/${appJs}';
import * as zod from './dist/${zodJs}';
console.log(JSON.stringify({
  appWrap: app.decodeWrapper({ tag: 'wrap' }),
  appPop: app.decodeMixed({ tag: 'populated', userId: 'u1' }),
  zodWrap: zod.WrapperSchema.parse({ tag: 'wrap' }),
  zodPop: zod.MixedSchema.parse({ tag: 'populated', userId: 'u1' }),
}));`,
      ],
      { cwd: dir, encoding: 'utf8' },
    );
    expect(runTs.status, runTs.stderr).toBe(0);
    const tsData = JSON.parse(runTs.stdout.trim());
    expect(tsData.appWrap.ok).toBe(true);
    expect(tsData.appWrap.value.item).toEqual({ tag: 'empty' });
    expect(tsData.appPop.ok).toBe(true);
    expect(tsData.appPop.value).toEqual({ tag: 'populated', userId: 'u1' });
    expect(tsData.zodWrap.item).toEqual({ tag: 'empty' });
    expect(tsData.zodPop).toEqual({ tag: 'populated', userId: 'u1' });

    const appMod = pyApp[0]!.slice(dir.length + 1).replace(/\.py$/, '');
    const pydMod = pyPyd[0]!.slice(dir.length + 1).replace(/\.py$/, '');
    const runPy = runPython([
      '-c',
      `import json, importlib, sys
from pydantic import TypeAdapter
sys.path.insert(0, ${JSON.stringify(dir)})
app = importlib.import_module(${JSON.stringify(appMod)})
pyd = importlib.import_module(${JSON.stringify(pydMod)})
w_ad = TypeAdapter(pyd.Wrapper)
m_ad = TypeAdapter(pyd.Mixed)
print(json.dumps({
  "appWrap": app.decode_wrapper({"tag": "wrap"}).value["item"],
  "appPop": app.decode_mixed({"tag": "populated", "userId": "u1"}).value,
  "pydWrap": w_ad.validate_python({"tag": "wrap"}).item.model_dump(),
  "pydPop": m_ad.validate_python({"tag": "populated", "userId": "u1"}).model_dump(),
}))`,
    ]);
    expect(runPy.status, runPy.stderr).toBe(0);
    expect(JSON.parse(runPy.stdout.trim())).toEqual({
      appWrap: { tag: 'empty' },
      appPop: { tag: 'populated', userId: 'u1' },
      pydWrap: { tag: 'empty' },
      pydPop: { tag: 'populated', user_id: 'u1' },
    });
  });
});
