import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CANON_CONFIG } from '../src/core/config.ts';
import { checkProgram, parse } from '../src/core/index.ts';
import { generatePythonAppCode } from '../src/targets/python/app-emitter.ts';
import { generatePythonPydanticCode } from '../src/targets/python/pydantic-emitter.ts';
import { generateTsAppCode } from '../src/targets/ts/app-emitter.ts';
import { generateTsZodCode } from '../src/targets/ts/zod-emitter.ts';

function checkSpec(source: string, file = 'wire_audit.canon') {
  const parsed = parse(source, file);
  const parseErrs = parsed.diagnostics.filter(d => d.severity === 'error');
  expect(parseErrs).toEqual([]);
  expect(parsed.ast).not.toBeNull();
  const checked = checkProgram([{ file, ast: parsed.ast! }]);
  const errs = checked.diagnostics.filter(d => d.severity === 'error');
  expect(errs).toEqual([]);
  return checked.program;
}

const ZOD_PKG_DIR = '/home/marti/repos/laros/packages/metior/node_modules/zod';
const HAS_ZOD = existsSync(ZOD_PKG_DIR);
const UV_BIN = existsSync('/home/marti/.local/bin/uv') ? '/home/marti/.local/bin/uv' : 'uv';

function withTempDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'canon-wire-audit-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function linkZodAndCheckTsc(dir: string, files: Record<string, string>): void {
  if (!HAS_ZOD) throw new Error(`Expected Zod 4 package at ${ZOD_PKG_DIR}`);
  const nm = join(dir, 'node_modules');
  spawnSync('mkdir', ['-p', nm], { encoding: 'utf8' });
  const link = join(nm, 'zod');
  if (!existsSync(link)) symlinkSync(ZOD_PKG_DIR, link);
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content, 'utf8');
  }
  const tsconfig = {
    compilerOptions: {
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'bundler',
      allowImportingTsExtensions: true,
      strict: true,
      noEmit: true,
      declaration: true,
      skipLibCheck: true,
      types: [],
    },
    include: Object.keys(files).filter(f => f.endsWith('.ts')),
  };
  writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify(tsconfig, null, 2), 'utf8');
  const res = spawnSync(join(process.cwd(), 'node_modules/.bin/tsc'), ['-p', join(dir, 'tsconfig.json')], {
    encoding: 'utf8',
  });
  if (res.status !== 0) {
    throw new Error(`tsc --strict --noEmit --declaration failed:\n${res.stdout}\n${res.stderr}`);
  }
}

function runBunModule(dir: string, entryFile: string): string {
  const res = spawnSync(process.execPath, [join(dir, entryFile)], { encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`bun runtime check failed:\n${res.stdout}\n${res.stderr}`);
  }
  return res.stdout.trim();
}

function runPydanticPy(dir: string, pyModules: Record<string, string>, script: string): string {
  for (const [name, content] of Object.entries(pyModules)) {
    writeFileSync(join(dir, name), content, 'utf8');
  }
  const scriptPath = join(dir, '_check.py');
  writeFileSync(scriptPath, script, 'utf8');
  const res = spawnSync(
    UV_BIN,
    ['run', '--offline', '--with', 'pydantic>=2.7', 'python3', scriptPath],
    { encoding: 'utf8', env: { ...process.env, PYTHONPATH: dir } },
  );
  if (res.status !== 0) {
    throw new Error(`Pydantic/Python check failed:\n${res.stdout}\n${res.stderr}`);
  }
  return res.stdout.trim();
}

describe('v0.9 audit wire parity (#18, #19, #20, #21)', () => {
  test('#18: Interval<Duration> ISO validates numerically (PT2H < PT10H) with zero undefined helpers under tsc --strict & Zod 4', () => {
    const src = `canon 0.9
area dur_iv
  codec with {
    temporal: "iso_string",
  }

pub record Window {
  span: Interval<Duration>,
  ts_span: Interval<Timestamp>,
}
`;
    const program = checkSpec(src, 'dur_iv.canon');
    const area = program.areas.get('dur_iv')!;
    const zodCode = generateTsZodCode({ area, program, options: { codec: DEFAULT_CANON_CONFIG.codec } });
    expect(zodCode).not.toContain('_canonCmpCodePoint');
    expect(zodCode).toContain('_canonParseIsoDurationMs');
    expect(zodCode).not.toMatch(/\.transform\s*\(/);

    const pyPyd = generatePythonPydanticCode({ area, program, options: { codec: DEFAULT_CANON_CONFIG.codec } });

    withTempDir(dir => {
      linkZodAndCheckTsc(dir, {
        'dur_iv.zod.canon.ts': zodCode,
        'check.ts': `
import { WindowWireSchema } from "./dur_iv.zod.canon.ts";
import { z } from "zod";
const jsonSchema = z.toJSONSchema(WindowWireSchema);
if (!jsonSchema) throw new Error("Missing JSON schema");
if (!WindowWireSchema.safeParse({ span: { start: "PT2H", end: "PT10H" }, ts_span: { start: "2025-01-01T09:00:00Z", end: "2025-01-01T10:00:00Z" } }).success) {
  throw new Error("Expected PT2H..PT10H to pass");
}
if (WindowWireSchema.safeParse({ span: { start: "PT10H", end: "PT2H" }, ts_span: { start: "2025-01-01T09:00:00Z", end: "2025-01-01T10:00:00Z" } }).success) {
  throw new Error("Expected PT10H..PT2H to fail");
}
if (WindowWireSchema.safeParse({ span: { start: "PT", end: "PT2H" }, ts_span: { start: "2025-01-01T09:00:00Z", end: "2025-01-01T10:00:00Z" } }).success) {
  throw new Error("Expected PT to fail");
}
if (WindowWireSchema.safeParse({ span: { start: "PT2H", end: "PT10H" }, ts_span: { start: "2025-01-01T10:00:00Z", end: "2025-01-01T09:00:00Z" } }).success) {
  throw new Error("Expected reversed timestamp interval to fail");
}
console.log("ZOD_18_OK");
`,
      });
      expect(runBunModule(dir, 'check.ts')).toBe('ZOD_18_OK');

      const pyOut = runPydanticPy(
        dir,
        { 'dur_iv_pyd.py': pyPyd },
        `
from pydantic import ValidationError
from dur_iv_pyd import Window

ok = Window.model_validate({"span": {"start": "PT2H", "end": "PT10H"}, "ts_span": {"start": "2025-01-01T09:00:00Z", "end": "2025-01-01T10:00:00Z"}})
assert ok.span.start == "PT2H" and ok.span.end == "PT10H"
for bad in [
    {"span": {"start": "PT10H", "end": "PT2H"}, "ts_span": {"start": "2025-01-01T09:00:00Z", "end": "2025-01-01T10:00:00Z"}},
    {"span": {"start": "PT", "end": "PT2H"}, "ts_span": {"start": "2025-01-01T09:00:00Z", "end": "2025-01-01T10:00:00Z"}},
    {"span": {"start": "PT2H", "end": "PT10H"}, "ts_span": {"start": "2025-01-01T10:00:00+02:00", "end": "2025-01-01T07:59:00Z"}},
]:
    try:
        Window.model_validate(bad)
        raise AssertionError(f"Should have failed: {bad}")
    except ValidationError:
        pass
Window.model_validate({"span": {"start": "PT2H", "end": "PT10H"}, "ts_span": {"start": "2025-01-01T10:00:00+02:00", "end": "2025-01-01T08:00:00Z"}})
print("PY_18_OK")
`,
      );
      expect(pyOut).toBe('PY_18_OK');
    });
  });

  test('#19: untagged named variants with variants.<v>.fields overrides agree across disjointness, Zod 4, ts-app, python-app, and Pydantic 2', () => {
    const src = `canon 0.9
area var_ov

pub type Entry =
  | left { value: Int }
  | right { value: Int }
  codec with {
    union_style: "untagged_exclusive",
    variants: {
      left: { fields: ["left_val"] },
      right: { fields: ["right_val"] },
    },
  }

pub rule id_entry(e: Entry) -> Entry
  because "Round-trip untagged variant with field overrides"
  = e
`;
    const program = checkSpec(src, 'var_ov.canon');
    const area = program.areas.get('var_ov')!;
    const zodCode = generateTsZodCode({ area, program, options: { codec: DEFAULT_CANON_CONFIG.codec } });
    const tsAppCode = generateTsAppCode(area, program, { field_case: 'preserve', option: 'null', int: 'number' });
    const pyAppCode = generatePythonAppCode({ area, program, options: { codec: DEFAULT_CANON_CONFIG.codec } });
    const pyPydCode = generatePythonPydanticCode({ area, program, options: { codec: DEFAULT_CANON_CONFIG.codec } });

    expect(zodCode).not.toMatch(/\.transform\s*\(/);

    withTempDir(dir => {
      linkZodAndCheckTsc(dir, {
        'var_ov.zod.canon.ts': zodCode,
        'var_ov.app.ts': tsAppCode,
        'check.ts': `
import { EntryWireSchema, EntryCodec } from "./var_ov.zod.canon.ts";
import { decodeEntry, id_entry } from "./var_ov.app.ts";

for (const payload of [{ left_val: 7 }, { right_val: 9 }]) {
  const zRes = EntryWireSchema.safeParse(payload);
  if (!zRes.success) throw new Error("Zod rejected " + JSON.stringify(payload) + ": " + zRes.error.message);
  const dec = EntryCodec.decode(zRes.data);
  const enc = EntryCodec.encode(dec);
  if (JSON.stringify(enc) !== JSON.stringify(payload)) throw new Error("Zod codec mismatch");
  const appDec = decodeEntry(payload);
  if (!appDec.ok) throw new Error("ts-app rejected " + JSON.stringify(payload));
  const appOut = id_entry(appDec.value);
  if (JSON.stringify(appOut) !== JSON.stringify(payload)) throw new Error("ts-app round-trip mismatch");
}
if (EntryWireSchema.safeParse({ value: 7 }).success) throw new Error("Zod should reject unmapped field name");
if (decodeEntry({ value: 7 }).ok) throw new Error("ts-app should reject unmapped field name");
if (EntryWireSchema.safeParse({ left_val: 1, right_val: 2 }).success) throw new Error("Zod should reject combined keys");
console.log("TS_19_OK");
`,
      });
      expect(runBunModule(dir, 'check.ts')).toBe('TS_19_OK');

      const pyOut = runPydanticPy(
        dir,
        { 'var_ov_app.py': pyAppCode, 'var_ov_pyd.py': pyPydCode },
        `
from pydantic import TypeAdapter, ValidationError
import var_ov_app as app
from var_ov_pyd import Entry

ta = TypeAdapter(Entry)
for payload in [{"left_val": 7}, {"right_val": 9}]:
    pv = ta.validate_python(payload)
    assert pv.model_dump(by_alias=True) == payload
    dec = app.decode_entry(payload)
    assert dec.ok, dec
    assert app.id_entry(dec.value) == payload

for bad in [{"value": 7}, {"left_val": 1, "right_val": 2}]:
    try:
        ta.validate_python(bad)
        raise AssertionError(f"Pydantic should reject {bad}")
    except ValidationError:
        pass
    assert not app.decode_entry(bad).ok, f"python-app should reject {bad}"
print("PY_19_OK")
`,
      );
      expect(pyOut).toBe('PY_19_OK');
    });
  });

  test('#20: untagged variants containing Decimal(10, 2) compile under tsc --strict --declaration and round-trip on Zod 4', () => {
    const src = `canon 0.9
area dec_var

pub type Price =
  | fixed { amount: Decimal(10, 2) }
  | label { text: String }
  codec with {
    union_style: "untagged_exclusive",
  }
`;
    const program = checkSpec(src, 'dec_var.canon');
    const area = program.areas.get('dec_var')!;
    const zodCode = generateTsZodCode({ area, program, options: { codec: DEFAULT_CANON_CONFIG.codec } });
    expect(zodCode).not.toContain('as unknown as');
    expect(zodCode).not.toMatch(/\.transform\s*\(/);

    withTempDir(dir => {
      linkZodAndCheckTsc(dir, {
        'dec_var.zod.canon.ts': zodCode,
        'check.ts': `
import { PriceWireSchema, PriceCodec } from "./dec_var.zod.canon.ts";

const w1 = PriceWireSchema.parse({ amount: "12.34" });
const d1 = PriceCodec.decode(w1);
const e1 = PriceCodec.encode(d1);
if (JSON.stringify(e1) !== JSON.stringify({ amount: "12.34" })) throw new Error("fixed round-trip failed: " + JSON.stringify(e1));

const w2 = PriceWireSchema.parse({ text: "free" });
const d2 = PriceCodec.decode(w2);
const e2 = PriceCodec.encode(d2);
if (JSON.stringify(e2) !== JSON.stringify({ text: "free" })) throw new Error("label round-trip failed: " + JSON.stringify(e2));

if (PriceWireSchema.safeParse({ amount: "12.3" }).success) throw new Error("Expected wrong scale rejected");
console.log("ZOD_20_OK");
`,
      });
      expect(runBunModule(dir, 'check.ts')).toBe('ZOD_20_OK');
    });
  });

  test('#21: cross-target ISO Duration parity matrix (TS Zod 4 + live Pydantic 2 + python-app) and Python Decimal overflow parity', () => {
    const src = `canon 0.9
area dur_mat
  codec with {
    temporal: "iso_string",
  }

pub record Job {
  ttl: Duration,
}

pub rule id_dur(d: Duration) -> Duration
  because "Round-trip ISO duration"
  = d

pub rule dbl(x: Decimal(38, 2)) -> Decimal(38, 2)
  because "Double 38-digit decimal"
  = sum([x, x])
`;
    const program = checkSpec(src, 'dur_mat.canon');
    const area = program.areas.get('dur_mat')!;
    const zodCode = generateTsZodCode({ area, program, options: { codec: DEFAULT_CANON_CONFIG.codec } });
    const pyPydCode = generatePythonPydanticCode({ area, program, options: { codec: DEFAULT_CANON_CONFIG.codec } });
    const pyAppCode = generatePythonAppCode({ area, program, options: { codec: DEFAULT_CANON_CONFIG.codec } });

    const validSamples = ['PT2H', 'PT1H2M3.5S', '-PT5S', 'P1DT2H', 'PT0S'];
    const invalidSamples: unknown[] = ['', 'P', 'PT', 'P1DT', 'PT1.0001S', 'P1Y', 'abc', 123];

    withTempDir(dir => {
      linkZodAndCheckTsc(dir, {
        'dur_mat.zod.canon.ts': zodCode,
        'check.ts': `
import { JobWireSchema } from "./dur_mat.zod.canon.ts";
const valid = ${JSON.stringify(validSamples)};
const invalid = ${JSON.stringify(invalidSamples)};
for (const s of valid) {
  if (!JobWireSchema.safeParse({ ttl: s }).success) throw new Error("Zod rejected valid duration: " + s);
}
for (const bad of invalid) {
  if (JobWireSchema.safeParse({ ttl: bad }).success) throw new Error("Zod accepted invalid duration: " + JSON.stringify(bad));
}
console.log("ZOD_21_OK");
`,
      });
      expect(runBunModule(dir, 'check.ts')).toBe('ZOD_21_OK');

      const pyOut = runPydanticPy(
        dir,
        { 'dur_mat_pyd.py': pyPydCode, 'dur_mat_app.py': pyAppCode },
        `
from pydantic import ValidationError
from dur_mat_pyd import Job
import dur_mat_app as app

valid = ${JSON.stringify(validSamples)}
invalid = ${JSON.stringify(invalidSamples)}
for s in valid:
    j = Job.model_validate({"ttl": s})
    assert j.ttl == s
    assert app.decode_job({"ttl": s}).ok, f"python-app rejected valid duration {s}"
for bad in invalid:
    try:
        Job.model_validate({"ttl": bad})
        raise AssertionError(f"Pydantic accepted invalid duration: {bad!r}")
    except ValidationError:
        pass
    assert not app.decode_job({"ttl": bad}).ok, f"python-app accepted invalid duration {bad!r}"

assert app.id_dur("PT1H2M3.5S") == "PT3723.5S"
assert app.id_dur("-PT5S") == "-PT5S"

try:
    app.dbl("9" * 36 + ".99")
    raise AssertionError("Expected Python decimal overflow on 39-digit sum")
except ValueError:
    pass
print("PY_21_OK")
`,
      );
      expect(pyOut).toBe('PY_21_OK');
    });
  });
});
