import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EmitterRegistry, emitProgram, type CanonEmitter } from '../../src/core/index.ts';
import { tsFamilyEmitter } from '../../src/targets/ts/family.ts';
import { pythonFamilyEmitter } from '../../src/targets/python/family.ts';
import { checkInline, evaluateCoreDefaults } from './v09-track1-binds.ts';
import { linkZodIntoDir, resolveTscBin, runPython } from '../helpers/runtime-env.ts';

const TSC_BIN = resolveTscBin();

const DURATION_LIST = [
  'PT2H',
  'PT1H2M3.5S',
  '-PT5S',
  'P1DT2H',
  'PT0S',
  '',
  'P',
  'PT',
  'P1DT',
  'P1Y',
  '+PT1S',
  'PT1.0000S',
  'PT1.0001S',
  'abc',
];
const DURATION_KEY_MAP: Readonly<Record<string, string>> = {
  pt2h: 'PT2H',
  pt1h2m3_5s: 'PT1H2M3.5S',
  neg_pt5s: '-PT5S',
  p1dt2h: 'P1DT2H',
  pt0s: 'PT0S',
  empty: '',
  bare_p: 'P',
  bare_pt: 'PT',
  p1dt: 'P1DT',
  p1y: 'P1Y',
  plus_pt1s: '+PT1S',
  pt1_0000s: 'PT1.0000S',
  pt1_0001s: 'PT1.0001S',
  abc: 'abc',
};
const INTERVAL_KEY_MAP: Readonly<Record<string, readonly [string, string]>> = {
  numeric_2h_10h_ok: ['PT2H', 'PT10H'],
  numeric_10h_2h_reject: ['PT10H', 'PT2H'],
  equal_ok: ['PT2H', 'PT2H'],
  neg_to_pos_ok: ['-PT5S', 'PT5S'],
};
const DEFAULT_KEY_MAP: Readonly<Record<string, string>> = {
  int_add: 'int_add',
  dec_neg: 'dec_neg',
  dec_scaled: 'dec_scaled',
  bool_not: 'bool_not',
  enum_member: 'enum_mem',
  opt_none: 'opt_none',
};
const stripPrefix = (k: string, prefixes: readonly string[]): string => {
  for (const p of prefixes) if (k.startsWith(p)) return k.slice(p.length);
  return k;
};

const MAIN_SPEC = `canon 1.0
area wf codec with { temporal: "iso_string" }

pub enum Status = active | idle

pub record OptBox {
  a_null: Int?, b_omit: Int?, c_undef: Int?, d_nullish: Int?,
} codec with {
  field_options: { a_null: "null", b_omit: "omit", c_undef: "undefined", d_nullish: "nullish" },
}

pub record StrictRec { x: Int, opt_omit: Int? } codec with { extra_keys: "reject", option: "omit" }
pub record LooseRec { x: Int, opt_null: Int? } codec with { extra_keys: "strip", option: "null" }
pub type ExclUnion =
  | by_amt { total: Decimal(10, 2) }
  | by_lbl { text: String }
  codec with { union_style: "untagged_exclusive", decimal: "string" }

pub record IsoDurBox { d: Duration }
pub record IsoDurIvBox { iv: Interval<Duration> }

pub rule dur_id(d: Duration) -> Duration
  because "Identity rule for Gate 5 decoder closure verification."
  = d

pub type PosUnion = | p_num(Int) | p_str(String) | p_unit
pub type MixedUnion = | m_named { code: Int } | m_pos(String) | m_unit
pub type NamedUnion = | n_one { label: String } | n_two { count: Int }

pub type DefaultsUnion =
  | d_int_add { int_add: Int = 1 + 2 }
  | d_dec_neg { dec_neg: Decimal(10, 2) = -1.5 }
  | d_dec_scaled { dec_scaled: Decimal(10, 2) = 1.5 }
  | d_bool_not { bool_not: Bool = not false }
  | d_enum_mem { enum_mem: Status = active }
  | d_opt_none { opt_none: Int? = none }
`;

const REC_SPEC = `canon 1.0
area rc
pub record RecBox {
  res_set: Result<Set<Int>, String>,
  map_set: Map<String, Set<Int>>,
}
`;

const DEC_EXCL_SPEC = `canon 1.0
area ud
pub type DecSel =
  | by_amt { total: Decimal(10, 2) }
  | by_lbl { text: String }
  codec with { union_style: "untagged_exclusive", decimal: "string" }
`;

interface TsRunResult {
  readonly optionOk: Record<string, boolean>;
  readonly tsAppDur: Record<string, boolean>;
  readonly tsZodDur: Record<string, boolean>;
  readonly tsZodInterval: Record<string, boolean>;
  readonly tsAppDisc: Record<string, string>;
  readonly tsZodDisc: Record<string, string>;
  readonly tsAppDefaults: Record<string, string>;
  readonly tsZodDefaults: Record<string, string>;
}

interface PyRunResult {
  readonly optionRejectsNone: Record<string, boolean>;
  readonly extraRejected: Record<string, boolean>;
  readonly pyAppDur: Record<string, boolean>;
  readonly pyPydDur: Record<string, boolean>;
  readonly pyPydInterval: Record<string, boolean>;
  readonly pyAppDisc: Record<string, string>;
  readonly pyPydDisc: Record<string, string>;
  readonly pyAppDefaults: Record<string, string>;
  readonly pyPydDefaults: Record<string, string>;
}

interface TsWireCache {
  readonly ts: TsRunResult | null;
  readonly recOk: Record<string, boolean>;
  readonly decExclTscOk: boolean;
}

let sharedDir: string | null = null;
let coreDefaultsCache: Record<string, string> | null = null;
let tsWireCache: TsWireCache | null = null;
let pyWireCache: PyRunResult | null | undefined;

function getSharedDir(): string {
  if (sharedDir !== null) return sharedDir;
  sharedDir = mkdtempSync(join(tmpdir(), 'canon-t1-wire-'));
  process.once('exit', () => {
    try {
      if (sharedDir !== null) rmSync(sharedDir, { recursive: true, force: true });
    } catch {}
  });
  return sharedDir;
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
        noEmitOnError: false,
        outDir,
        rootDir: dir,
      },
      include: ['./*.ts'],
    }),
    'utf8',
  );
}

function emitFiles(src: string, area: string, target: 'ts-app' | 'ts-zod' | 'python-app' | 'py-pydantic', outDir: string): string[] {
  const checked = checkInline(src, `${area}.canon`);
  if (checked.program === null) return [];
  const isTs = target.startsWith('ts-');
  const feat = target.endsWith('-app') ? 'app' : 'validator';
  const id = isTs ? 'ts' : 'python';
  const reg = new EmitterRegistry().register((isTs ? tsFamilyEmitter : pythonFamilyEmitter) as unknown as CanonEmitter);
  const out = emitProgram(checked.program, {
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

function compileAndRunMainTs(dir: string): TsRunResult | null {
  const tsDir = join(dir, 'ts-main');
  mkdirSync(tsDir, { recursive: true });
  linkZod(tsDir);
  const appFiles = emitFiles(MAIN_SPEC, 'wf', 'ts-app', tsDir);
  const zodFiles = emitFiles(MAIN_SPEC, 'wf', 'ts-zod', tsDir);
  if (appFiles.length === 0 || zodFiles.length === 0) return null;
  const appBase = appFiles[0]!.slice(tsDir.length + 1).replace(/\.ts$/, '.js');
  const zodBase = zodFiles[0]!.slice(tsDir.length + 1).replace(/\.ts$/, '.js');
  const zodSrc = readFileSync(zodFiles[0]!, 'utf8');
  const wirePure = zodSrc
    .split('\n')
    .filter(l => l.includes('WireSchema ='))
    .every(l => !l.includes('.transform('));
  writeTsConfig(tsDir, join(tsDir, 'dist'));
  spawnSync(TSC_BIN, ['-p', join(tsDir, 'tsconfig.json')], { encoding: 'utf8' });
  const harness = `
import { z } from 'zod';
import * as app from './dist/${appBase}';
import * as zd from './dist/${zodBase}';
const durs = ${JSON.stringify(DURATION_LIST)};
const ivPairs = ${JSON.stringify([
    ['PT2H', 'PT10H'],
    ['PT10H', 'PT2H'],
    ['PT2H', 'PT2H'],
    ['-PT5S', 'PT5S'],
  ])};
const fmtVal = (v) => {
  if (v === null) return 'null';
  if (v === undefined) return 'undefined';
  if (typeof v === 'bigint') return v.toString();
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') return String(v);
  if (typeof v === 'string') return v;
  if (typeof v === 'object') {
    if ('tag' in v && v.tag === 'none') return 'null';
    if ('tag' in v && v.tag === 'some') return fmtVal(v.value);
    if ('mantissa' in v && 'scale' in v) {
      const s = v.scale; const raw = BigInt(v.mantissa); const neg = raw < 0n;
      const abs = (neg ? -raw : raw).toString().padStart(s + 1, '0');
      return (neg ? '-' : '') + (s === 0 ? abs : abs.slice(0, -s) + '.' + abs.slice(-s));
    }
    return JSON.stringify(v, (_, x) => typeof x === 'bigint' ? x.toString() : x);
  }
  return String(v);
};
const tryRun = (fn) => { try { return { ok: true, val: fn() }; } catch (e) { return { ok: false, err: String(e) }; } };
const wirePure = ${JSON.stringify(wirePure)};
let jsonSchemaOk = false;
try { jsonSchemaOk = Boolean(z.toJSONSchema(zd.OptBoxWireSchema)); } catch {}
const optionOk = {
  opt_null: wirePure && jsonSchemaOk && zd.OptBoxWireSchema.safeParse({ a_null: null }).success && !zd.OptBoxWireSchema.safeParse({}).success,
  opt_omit: wirePure && jsonSchemaOk && zd.OptBoxWireSchema.safeParse({ a_null: 1 }).success && !zd.OptBoxWireSchema.safeParse({ a_null: 1, b_omit: null }).success && !zd.OptBoxWireSchema.safeParse({ a_null: 1, b_omit: undefined }).success,
  opt_undefined: wirePure && jsonSchemaOk && zd.OptBoxWireSchema.safeParse({ a_null: 1 }).success && !zd.OptBoxWireSchema.safeParse({ a_null: 1, c_undef: null }).success,
  opt_nullish: wirePure && jsonSchemaOk && zd.OptBoxWireSchema.safeParse({ a_null: 1, d_nullish: null }).success && zd.OptBoxWireSchema.safeParse({ a_null: 1 }).success,
};
const tsAppDur = {}; const tsZodDur = {};
for (const d of durs) {
  const ar = app.decodeIsoDurBox({ d });
  tsAppDur[d] = Boolean(ar && ar.ok && tryRun(() => app.dur_id(ar.value.d)).ok);
  const zr = zd.IsoDurBoxSchema.safeParse({ d });
  tsZodDur[d] = Boolean(zr.success && tryRun(() => app.dur_id(zr.data.d)).ok);
}
const tsZodInterval = {};
for (const [lo, hi] of ivPairs) {
  tsZodInterval[lo + '..' + hi] = Boolean(zd.IsoDurIvBoxSchema.safeParse({ iv: { start: lo, end: hi } }).success);
}
const detectDisc = (fn, mks) => {
  const per = mks.map((mk) => ['tag', 'kind'].filter((k) => tryRun(() => fn(mk(k))).ok));
  if (per.every((ks) => ks.includes('tag') && !ks.includes('kind'))) return 'tag';
  if (per.every((ks) => ks.includes('kind') && !ks.includes('tag'))) return 'kind';
  if (per.some((ks) => ks.length > 0)) return 'split';
  return 'none';
};
const appDec = (n) => (x) => { const r = app['decode' + n](x); if (!r.ok) throw new Error('decode failed'); return r.value; };
const zodDec = (n) => (x) => {
  const s = zd[n + 'Codec'] || zd[n + 'Schema'];
  if (!s) throw new Error('missing schema ' + n);
  const r = s.safeParse(x);
  if (!r.success) throw r.error;
  return r.data;
};
const posMks = [(k) => ({ [k]: 'p_num', args: [1] }), (k) => ({ [k]: 'p_unit' })];
const mixMks = [(k) => ({ [k]: 'm_named', code: 1 }), (k) => ({ [k]: 'm_pos', args: ['a'] }), (k) => ({ [k]: 'm_unit' })];
const namMks = [(k) => ({ [k]: 'n_one', label: 'a' }), (k) => ({ [k]: 'n_two', count: 1 })];
const tsAppDisc = {
  shape_all_positional: detectDisc(appDec('PosUnion'), posMks),
  shape_mixed_named_positional: detectDisc(appDec('MixedUnion'), mixMks),
  shape_all_named: detectDisc(appDec('NamedUnion'), namMks),
};
const tsZodDisc = {
  shape_all_positional: detectDisc(zodDec('PosUnion'), posMks),
  shape_mixed_named_positional: detectDisc(zodDec('MixedUnion'), mixMks),
  shape_all_named: detectDisc(zodDec('NamedUnion'), namMks),
};
const defVariants = [['d_int_add','int_add'],['d_dec_neg','dec_neg'],['d_dec_scaled','dec_scaled'],['d_bool_not','bool_not'],['d_enum_mem','enum_mem'],['d_opt_none','opt_none']];
const extractDefsEach = (fn) => {
  const out = {};
  for (const [tag, k] of defVariants) {
    const r = tryRun(() => fn({ tag }));
    out[k] = r.ok && r.val && typeof r.val === 'object' ? (k in r.val ? fmtVal(r.val[k]) : 'undefined') : '__err';
  }
  return out;
};
console.log(JSON.stringify({
  optionOk, tsAppDur, tsZodDur, tsZodInterval, tsAppDisc, tsZodDisc,
  tsAppDefaults: extractDefsEach(appDec('DefaultsUnion')),
  tsZodDefaults: extractDefsEach(zodDec('DefaultsUnion')),
}));
`;
  const runFile = join(tsDir, 'run.mjs');
  writeFileSync(runFile, harness, 'utf8');
  const res = spawnSync(process.execPath, [runFile], { cwd: tsDir, encoding: 'utf8' });
  if (res.status !== 0) return null;
  try {
    return JSON.parse(res.stdout.trim()) as TsRunResult;
  } catch {
    return null;
  }
}

function runRecSetCheck(dir: string): Record<string, boolean> {
  const recDir = join(dir, 'ts-rec');
  mkdirSync(recDir, { recursive: true });
  linkZod(recDir);
  const zodFiles = emitFiles(REC_SPEC, 'rc', 'ts-zod', recDir);
  if (zodFiles.length === 0) return { rec_result_set_int: false, rec_map_str_set_int: false };
  writeTsConfig(recDir, join(recDir, 'dist'));
  const tsc = spawnSync(TSC_BIN, ['-p', join(recDir, 'tsconfig.json')], { encoding: 'utf8' });
  if (tsc.status !== 0) return { rec_result_set_int: false, rec_map_str_set_int: false };
  const zodBase = zodFiles[0]!.slice(recDir.length + 1).replace(/\.ts$/, '.js');
  const harness = `
import * as zd from './dist/${zodBase}';
const r = zd.RecBoxCodec.safeDecode({ res_set: { ok: true, value: [1, 2] }, map_set: [['a', [3, 4]]] });
const resOk = r.success && r.data.res_set?.ok === true && r.data.res_set.value instanceof Set;
const mapOk = r.success && r.data.map_set instanceof Map && r.data.map_set.get('a') instanceof Set;
console.log(JSON.stringify({ rec_result_set_int: resOk, rec_map_str_set_int: mapOk }));
`;
  const runFile = join(recDir, 'run.mjs');
  writeFileSync(runFile, harness, 'utf8');
  const res = spawnSync(process.execPath, [runFile], { cwd: recDir, encoding: 'utf8' });
  if (res.status !== 0) return { rec_result_set_int: false, rec_map_str_set_int: false };
  try {
    return JSON.parse(res.stdout.trim()) as Record<string, boolean>;
  } catch {
    return { rec_result_set_int: false, rec_map_str_set_int: false };
  }
}

function runDecExclTscCheck(dir: string): boolean {
  const udDir = join(dir, 'ts-ud');
  mkdirSync(udDir, { recursive: true });
  linkZod(udDir);
  const appFiles = emitFiles(DEC_EXCL_SPEC, 'ud', 'ts-app', udDir);
  const zodFiles = emitFiles(DEC_EXCL_SPEC, 'ud', 'ts-zod', udDir);
  if (appFiles.length === 0 || zodFiles.length === 0) return false;
  writeTsConfig(udDir, join(udDir, 'dist'));
  return spawnSync(TSC_BIN, ['-p', join(udDir, 'tsconfig.json'), '--noEmit'], { encoding: 'utf8' }).status === 0;
}

function runPyMainCheck(dir: string): PyRunResult | null {
  const pyDir = join(dir, 'py-main');
  mkdirSync(pyDir, { recursive: true });
  const appFiles = emitFiles(MAIN_SPEC, 'wf', 'python-app', pyDir);
  const pydFiles = emitFiles(MAIN_SPEC, 'wf', 'py-pydantic', pyDir);
  if (appFiles.length === 0 || pydFiles.length === 0) return null;
  const appMod = appFiles[0]!.slice(pyDir.length + 1).replace(/\.py$/, '');
  const pydMod = pydFiles[0]!.slice(pyDir.length + 1).replace(/\.py$/, '');
  const pyScript = `
import json, decimal, importlib, sys
from pydantic import TypeAdapter
sys.path.insert(0, ${JSON.stringify(pyDir)})
app = importlib.import_module(${JSON.stringify(appMod)})
pyd = importlib.import_module(${JSON.stringify(pydMod)})

def ok(fn):
    try:
        fn()
        return True
    except Exception:
        return False

def fmt(v):
    if v is None: return "null"
    if isinstance(v, bool): return "true" if v else "false"
    if isinstance(v, int): return str(v)
    if isinstance(v, decimal.Decimal): return str(v)
    if hasattr(v, "value"): return str(v.value)
    return str(v)

opt_rejects = {
    "opt_null": not ok(lambda: pyd.OptBox.model_validate({"a_null": None})),
    "opt_omit": not ok(lambda: pyd.OptBox.model_validate({"a_null": 1, "b_omit": None})),
    "opt_undefined": not ok(lambda: pyd.OptBox.model_validate({"a_null": 1, "c_undef": None})),
    "opt_nullish": not ok(lambda: pyd.OptBox.model_validate({"a_null": 1, "d_nullish": None})),
}
excl_ad = TypeAdapter(pyd.ExclUnion)
extra_rejected = {
    "false:false": not ok(lambda: pyd.LooseRec.model_validate({"x": 1, "opt_null": None, "extra_k": 9})),
    "false:true": not ok(lambda: pyd.StrictRec.model_validate({"x": 1, "extra_k": 9})),
    "true:false": not ok(lambda: excl_ad.validate_python({"total": "1.00", "text": "a"})),
    "true:true": not ok(lambda: excl_ad.validate_python({"total": "1.00", "extra_k": 9})),
}
durs = ${JSON.stringify(DURATION_LIST)}
py_app_dur = {d: ok(lambda d=d: (r := app.decode_isodurbox({"d": d})) and (r.ok or (_ for _ in ()).throw(ValueError("bad")))) for d in durs}
py_pyd_dur = {d: ok(lambda d=d: pyd.IsoDurBox.model_validate({"d": d})) for d in durs}
iv_pairs = [("PT2H","PT10H"),("PT10H","PT2H"),("PT2H","PT2H"),("-PT5S","PT5S")]
py_pyd_iv = {f"{a}..{b}": ok(lambda a=a,b=b: pyd.IsoDurIvBox.model_validate({"iv":{"start":a,"end":b}})) for a,b in iv_pairs}

def detect(fn, mks):
    per = [[k for k in ("tag", "kind") if ok(lambda k=k, mk=mk: fn(mk(k)))] for mk in mks]
    if all("tag" in ks and "kind" not in ks for ks in per): return "tag"
    if all("kind" in ks and "tag" not in ks for ks in per): return "kind"
    if any(ks for ks in per): return "split"
    return "none"

def call_pyd(name):
    ad = TypeAdapter(getattr(pyd, name))
    return lambda x: ad.validate_python(x)

def call_app(fn_name):
    fn = getattr(app, fn_name)
    def run(x):
        r = fn(x)
        if not r.ok: raise ValueError(r.errors)
        return r.value
    return run

shapes = {
    "pshape_all_positional": ("decode_posunion", "PosUnion", [lambda k: {k: "p_num", "args": [1]}, lambda k: {k: "p_unit"}]),
    "pshape_mixed_named_positional": ("decode_mixedunion", "MixedUnion", [lambda k: {k: "m_named", "code": 1}, lambda k: {k: "m_pos", "args": ["a"]}, lambda k: {k: "m_unit"}]),
    "pshape_all_named": ("decode_namedunion", "NamedUnion", [lambda k: {k: "n_one", "label": "a"}, lambda k: {k: "n_two", "count": 1}]),
}
py_app_disc = {s: detect(call_app(sn), mks) for s,(sn,_,mks) in shapes.items()}
py_pyd_disc = {s: detect(call_pyd(pn), mks) for s,(_,pn,mks) in shapes.items()}

def_variants = [("d_int_add","int_add"),("d_dec_neg","dec_neg"),("d_dec_scaled","dec_scaled"),("d_bool_not","bool_not"),("d_enum_mem","enum_mem"),("d_opt_none","opt_none")]
def extract_defs(fn):
    out = {}
    for tag, k in def_variants:
        try:
            v = fn({"tag": tag})
            val = v[k] if isinstance(v, dict) and k in v else (getattr(v, k) if hasattr(v, k) else "__missing")
            out[k] = "__missing" if val == "__missing" else fmt(val)
        except Exception:
            out[k] = "__err"
    return out

print(json.dumps({
    "optionRejectsNone": opt_rejects, "extraRejected": extra_rejected,
    "pyAppDur": py_app_dur, "pyPydDur": py_pyd_dur, "pyPydInterval": py_pyd_iv,
    "pyAppDisc": py_app_disc, "pyPydDisc": py_pyd_disc,
    "pyAppDefaults": extract_defs(call_app("decode_defaultsunion")),
    "pyPydDefaults": extract_defs(call_pyd("DefaultsUnion")),
}))
`;
  const runFile = join(pyDir, 'run.py');
  writeFileSync(runFile, pyScript, 'utf8');
  const res = runPython([runFile], { requireModules: ['pydantic'] });
  if (res.status !== 0) return null;
  try {
    return JSON.parse(res.stdout.trim()) as PyRunResult;
  } catch {
    return null;
  }
}

function getCoreDefaults(): Record<string, string> {
  if (coreDefaultsCache === null) coreDefaultsCache = evaluateCoreDefaults(MAIN_SPEC, 'wf', 'DefaultsUnion');
  return coreDefaultsCache;
}

function getTsCache(): TsWireCache {
  if (tsWireCache !== null) return tsWireCache;
  const dir = getSharedDir();
  tsWireCache = { ts: compileAndRunMainTs(dir), recOk: runRecSetCheck(dir), decExclTscOk: runDecExclTscCheck(dir) };
  return tsWireCache;
}

function getPyCache(): PyRunResult | null {
  if (pyWireCache !== undefined) return pyWireCache;
  pyWireCache = runPyMainCheck(getSharedDir());
  return pyWireCache;
}

const PY_SHAPE_MAP: Readonly<Record<string, string>> = {
  shape_all_positional: 'pshape_all_positional',
  shape_mixed_named_positional: 'pshape_mixed_named_positional',
  shape_all_named: 'pshape_all_named',
};
const durVal = (d: string): string | undefined => DURATION_KEY_MAP[stripPrefix(d, ['dur_', 'pdur_'])];
const ivKey = (iv: string): string | undefined => {
  const p = INTERVAL_KEY_MAP[stripPrefix(iv, ['iv_', 'piv_'])];
  return p === undefined ? undefined : `${p[0]}..${p[1]}`;
};
const defField = (d: string): string | undefined => DEFAULT_KEY_MAP[stripPrefix(d, ['dvc_', 'pdvc_', 'core_def_'])];

export const liveZodOptionRuntimeOk = (m: string): boolean => getTsCache().ts?.optionOk[m] === true;
export function liveGate5DurationOk(d: string, target: string): boolean {
  const val = durVal(d);
  if (val === undefined) return false;
  if (target === 'wt_ts_app') return getTsCache().ts?.tsAppDur[val] === true;
  if (target === 'wt_ts_zod') return getTsCache().ts?.tsZodDur[val] === true;
  if (target === 'wt_py_app') return getPyCache()?.pyAppDur[val] === true;
  if (target === 'wt_py_pydantic') return getPyCache()?.pyPydDur[val] === true;
  return false;
}
export function liveGate5IntervalOk(iv: string): boolean {
  const key = ivKey(iv);
  if (key === undefined) return false;
  return getTsCache().ts?.tsZodInterval[key] === true && getPyCache()?.pyPydInterval[key] === true;
}
export const liveGate5RecursiveSetOk = (rc: string): boolean => getTsCache().recOk[rc] === true;
export function liveGate5UnionDiscriminator(s: string, target: string): string {
  const pyKey = PY_SHAPE_MAP[s] ?? s;
  if (target === 'wt_ts_app') return getTsCache().ts?.tsAppDisc[s] ?? 'missing';
  if (target === 'wt_ts_zod') return getTsCache().ts?.tsZodDisc[s] ?? 'missing';
  if (target === 'wt_py_app') return getPyCache()?.pyAppDisc[pyKey] ?? 'missing';
  if (target === 'wt_py_pydantic') return getPyCache()?.pyPydDisc[pyKey] ?? 'missing';
  return 'missing';
}
export const liveGate5UntaggedDecimalTscOk = (): boolean => getTsCache().decExclTscOk;
export function liveGate7DefaultValue(d: string, target: string): string {
  const f = defField(d);
  if (f === undefined) return '__unknown';
  if (target === 'dt_core' || target === 'wt_core') return getCoreDefaults()[f] ?? '__missing';
  if (target === 'dt_ts_app' || target === 'wt_ts_app') return getTsCache().ts?.tsAppDefaults[f] ?? '__missing';
  if (target === 'dt_ts_zod' || target === 'wt_ts_zod') return getTsCache().ts?.tsZodDefaults[f] ?? '__missing';
  if (target === 'dt_py_app' || target === 'wt_py_app') return getPyCache()?.pyAppDefaults[f] ?? '__missing';
  if (target === 'dt_py_pydantic' || target === 'wt_py_pydantic') return getPyCache()?.pyPydDefaults[f] ?? '__missing';
  return '__unknown';
}
export const livePyRejectsExplicitNone = (m: string): boolean => getPyCache()?.optionRejectsNone[m] === true;
export const livePyExtraKeyRejected = (excl: boolean, strict: boolean): boolean =>
  getPyCache()?.extraRejected[`${excl}:${strict}`] === true;
export function livePyDurationOk(d: string, usePydantic: boolean): boolean {
  const val = durVal(d);
  if (val === undefined) return false;
  return (usePydantic ? getPyCache()?.pyPydDur[val] : getPyCache()?.pyAppDur[val]) === true;
}
export function livePyIntervalOk(iv: string): boolean {
  const key = ivKey(iv);
  return key !== undefined && getPyCache()?.pyPydInterval[key] === true;
}
export const livePyUnionDiscriminator = (s: string, usePydantic: boolean): string =>
  (usePydantic ? getPyCache()?.pyPydDisc[s] : getPyCache()?.pyAppDisc[s]) ?? 'missing';
export function livePyDefaultValue(d: string, usePydantic: boolean): string {
  const f = defField(d);
  if (f === undefined) return '__unknown';
  return (usePydantic ? getPyCache()?.pyPydDefaults[f] : getPyCache()?.pyAppDefaults[f]) ?? '__missing';
}
