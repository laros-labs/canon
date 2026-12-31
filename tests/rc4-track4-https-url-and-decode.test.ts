import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildEmitterProgramBundle } from '../src/core/emitter.ts';
import { checkProgram, parse, type CheckedFileInput } from '../src/core/index.ts';
import { isSmtTypeFragmentSupported } from '../src/core/smt/types.ts';
import { matchesStringFormat, STRING_FORMAT_SAMPLES } from '../src/core/string-formats.ts';
import { generateJsonSchemaForArea } from '../src/targets/json-schema/emitter.ts';
import { emitJsFromProgram } from '../src/targets/js/index.ts';
import { generatePythonAppCode } from '../src/targets/python/app-emitter.ts';
import { generatePythonPydanticCode } from '../src/targets/python/pydantic-emitter.ts';
import { compileRustFamily } from '../src/targets/rust/family.ts';
import { emitTsFamilyFromBundle } from '../src/targets/ts/family.ts';
import { generateTsZodProgram } from '../src/targets/ts/zod-emitter.ts';

function parseOk(src: string, file: string): CheckedFileInput {
  const res = parse(src, file, { checkFileName: false });
  const errs = res.diagnostics.filter(d => d.severity === 'error');
  expect(errs, errs.map(e => `${e.code}: ${e.message}`).join('\n')).toEqual([]);
  return { file, ast: res.ast! };
}

function checkOk(inputs: readonly CheckedFileInput[]) {
  const res = checkProgram([...inputs]);
  const errs = res.diagnostics.filter(d => d.severity === 'error');
  expect(errs, errs.map(e => `${e.code}: ${e.message}`).join('\n')).toEqual([]);
  return res;
}

const VALID_URLS = [
  ...STRING_FORMAT_SAMPLES.https_url,
  'https://example.com',
  'https://127.0.0.1:8443/v1/models',
  'https://[::1]:443/embeddings?dim=1536#top',
  'https://[2001:db8::1]/ok',
  'https://[::ffff:192.0.2.128]/v4mapped',
  'https://api.laros.systems/path/to/res?a=1&b=2#frag',
];

const STRICT_IPV6_AND_PORT_INVALID_URLS = [
  'https://[:]/',
  'https://[:::]/',
  'https://[1:2:3:4:5:6:7:8:9]/',
  'https://[::ffff:999.999.999.999]/',
  'https://[2001::db8::1]/',
  'https://[12345::1]/',
  'https://example.com:0443',
  'https://example.com:000000443',
];

const INVALID_URLS = [
  'http://api.example.com/v1',
  'HTTPS://api.example.com/v1',
  'https://api.example.com/has space',
  'https://api.example.com/\nctrl',
  'https://api.example.com/\x7fdel',
  'https://api.example.com:0/v1',
  'https://api.example.com:65536/v1',
  'https://api.example.com:abc/v1',
  'https://api.example.com:/v1',
  'https://user:secret@api.example.com/v1',
  'https://999.0.0.1/v1',
  'https://-bad.example.com/v1',
  'https:///missing-host',
  'https://[::1:443/unclosed',
  'not-a-url',
];

const SECRET_BAD_URL = 'http://super-secret-leak-token-xyz.invalid:99999/secret';

const SPEC_SRC = `canon 1.0
area net_cfg

pub type HttpsUrl = String(format: https_url)

pub record EndpointItem {
  endpoint: HttpsUrl
}

pub record EndpointConfig {
  endpoint: HttpsUrl
  items: List<EndpointItem>
}

pub rule keep_url(u: HttpsUrl) -> HttpsUrl
  because "Identity rule to anchor HttpsUrl and EndpointConfig codegen."
  = u

pub rule keep_cfg(c: EndpointConfig) -> EndpointConfig
  because "Identity rule to anchor nested EndpointConfig decoders."
  = c
`;

describe('RC4 Track 4 — String(format: https_url) & public DecodeError/DecodeResult audit', () => {
  test('Core matchesStringFormat, JSON Schema, and SMT conservativeness', () => {
    for (const u of VALID_URLS) expect(matchesStringFormat(u, 'https_url'), `expected valid: ${u}`).toBe(true);
    for (const u of [...INVALID_URLS, ...STRICT_IPV6_AND_PORT_INVALID_URLS]) {
      expect(matchesStringFormat(u, 'https_url'), `expected invalid: ${u}`).toBe(false);
    }

    const checked = checkOk([parseOk(SPEC_SRC, 'net_cfg.canon')]);
    const area = checked.program.areas.get('net_cfg')!;
    const schema = generateJsonSchemaForArea(area, checked.program) as { $defs: Record<string, { format?: string; pattern?: string }> };
    const urlDef = schema.$defs['HttpsUrl']!;
    expect(urlDef.format).toBe('uri');
    expect(urlDef.pattern).toBeDefined();
    expect(urlDef.pattern!.startsWith('^https://')).toBe(true);
    const re = new RegExp(urlDef.pattern!);
    for (const u of VALID_URLS) expect(re.test(u), `JSON Schema regex should accept ${u}`).toBe(true);
    expect(re.test('http://api.example.com/v1')).toBe(false);
    expect(re.test('https://api.example.com/has space')).toBe(false);
    expect(re.test('https://example.com:0443')).toBe(false);
    expect(re.test('https://example.com:000000443')).toBe(false);

    // SMT must stay conservative (never claim full RFC 3986 URL proof).
    expect(isSmtTypeFragmentSupported('frag_unsupported_type')).toBe(false);
  });

  test('TS, JS (checkJs), Zod, and public DecodeError/DecodeResult exports + deterministic paths + no value leak', async () => {
    const checked = checkOk([parseOk(SPEC_SRC, 'net_cfg.canon')]);
    const bundle = buildEmitterProgramBundle(checked.program, undefined, 'ts');
    const tsFiles = emitTsFamilyFromBundle(bundle, {
      features: ['app'],
      codegen: { features: ['app'], exports: 'pub_only' },
    });
    const jsFiles = emitJsFromProgram(checked.program, {
      features: ['app'],
      codegen: { features: ['app'], exports: 'pub_only' },
    });
    const zodFiles = generateTsZodProgram(checked.program, {
      codegen: { exports: 'auto', zod_codecs: 'inline' },
    });

    const tsTypes = tsFiles.find(f => f.path === 'net_cfg.types.canon.ts')!;
    const tsRuntime = tsFiles.find(f => f.path === '_runtime.canon.ts')!;
    const jsTypes = jsFiles.find(f => f.path === 'net_cfg.types.canon.js')!;
    const jsRuntime = jsFiles.find(f => f.path === '_runtime.canon.js')!;
    expect(tsTypes).toBeDefined();
    expect(tsRuntime).toBeDefined();
    expect(tsRuntime.content).toContain('export interface DecodeError');
    expect(tsRuntime.content).toContain('export type DecodeResult<T>');
    expect(tsTypes.content).toContain('export type { DecodeError, DecodeResult }');
    expect(jsRuntime).toBeDefined();
    expect(jsTypes).toBeDefined();
    expect(jsRuntime.content).toContain('DecodeError');
    expect(jsRuntime.content).toContain('DecodeResult');
    expect(jsTypes.content).toContain('DecodeError');
    expect(jsTypes.content).toContain('DecodeResult');

    const dir = mkdtempSync(join(tmpdir(), 'canon-rc4-t4-ts-'));
    const jsDir = mkdtempSync(join(tmpdir(), 'canon-rc4-t4-js-'));
    const zodDir = mkdtempSync(join(tmpdir(), 'canon-rc4-t4-zod-'));
    try {
      for (const f of tsFiles) writeFileSync(join(dir, f.path), f.content, 'utf8');
      for (const f of jsFiles) writeFileSync(join(jsDir, f.path), f.content, 'utf8');
      for (const f of zodFiles) writeFileSync(join(zodDir, f.path), f.content, 'utf8');
      const repoNm = join(process.cwd(), 'node_modules');
      if (existsSync(repoNm)) spawnSync('ln', ['-s', repoNm, join(zodDir, 'node_modules')]);

      const tscBin = join(process.cwd(), 'node_modules/.bin/tsc');
      if (existsSync(tscBin)) {
        const tsRes = spawnSync(
          tscBin,
          ['--noEmit', '--strict', '--target', 'ES2022', '--module', 'ESNext', '--moduleResolution', 'bundler', '--allowImportingTsExtensions', ...tsFiles.map(f => join(dir, f.path))],
          { encoding: 'utf8' },
        );
        expect(tsRes.status, `TS tsc failed:\n${tsRes.stdout}\n${tsRes.stderr}`).toBe(0);
        const jsRes = spawnSync(
          tscBin,
          ['--noEmit', '--strict', '--allowJs', '--checkJs', '--target', 'ES2022', '--module', 'ESNext', '--moduleResolution', 'bundler', ...jsFiles.filter(f => f.path.endsWith('.js') || f.path.endsWith('.d.ts')).map(f => join(jsDir, f.path))],
          { encoding: 'utf8' },
        );
        expect(jsRes.status, `JS checkJs failed:\n${jsRes.stdout}\n${jsRes.stderr}`).toBe(0);
      }

      const tsMod = await import(pathToFileURL(join(dir, 'net_cfg.types.canon.ts')).href);
      const jsMod = await import(pathToFileURL(join(jsDir, 'net_cfg.types.canon.js')).href);
      const zodMod = await import(pathToFileURL(join(zodDir, 'net_cfg.zod.canon.ts')).href);

      for (const u of VALID_URLS) {
        expect(tsMod.decodeHttpsUrl(u).ok, `TS decode should accept ${u}`).toBe(true);
        expect(jsMod.decodeHttpsUrl(u).ok, `JS decode should accept ${u}`).toBe(true);
        expect(zodMod.HttpsUrlWireSchema.safeParse(u).success, `Zod should accept ${u}`).toBe(true);
      }
      for (const u of [...INVALID_URLS, ...STRICT_IPV6_AND_PORT_INVALID_URLS]) {
        expect(tsMod.decodeHttpsUrl(u).ok, `TS decode should reject ${u}`).toBe(false);
        expect(jsMod.decodeHttpsUrl(u).ok, `JS decode should reject ${u}`).toBe(false);
        expect(zodMod.HttpsUrlWireSchema.safeParse(u).success, `Zod should reject ${u}`).toBe(false);
      }

      // Deterministic DecodeError paths and no secret-value echoing.
      const rootErr = tsMod.decodeHttpsUrl(SECRET_BAD_URL);
      expect(rootErr.ok).toBe(false);
      expect(rootErr.errors[0].path).toBe('');
      expect(rootErr.errors[0].message).not.toContain(SECRET_BAD_URL);
      expect(rootErr.errors[0].message).not.toContain('super-secret-leak-token-xyz');

      const fieldErr = tsMod.decodeEndpointConfig({ endpoint: SECRET_BAD_URL, items: [] });
      expect(fieldErr.ok).toBe(false);
      expect(fieldErr.errors[0].path).toBe('endpoint');
      expect(fieldErr.errors[0].message).not.toContain('super-secret-leak-token-xyz');

      const nestedErr = tsMod.decodeEndpointConfig({ endpoint: VALID_URLS[0], items: [{ endpoint: SECRET_BAD_URL }] });
      expect(nestedErr.ok).toBe(false);
      expect(nestedErr.errors[0].path).toBe('items[0].endpoint');
      expect(nestedErr.errors[0].message).not.toContain('super-secret-leak-token-xyz');

      const jsNestedErr = jsMod.decodeEndpointConfig({ endpoint: VALID_URLS[0], items: [{ endpoint: SECRET_BAD_URL }] });
      expect(jsNestedErr.ok).toBe(false);
      expect(jsNestedErr.errors[0].path).toBe('items[0].endpoint');
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(jsDir, { recursive: true, force: true });
      rmSync(zodDir, { recursive: true, force: true });
    }
  });

  test('Python app + pydantic parity and no secret-value leak', () => {
    const checked = checkOk([parseOk(SPEC_SRC, 'net_cfg.canon')]);
    const area = checked.program.areas.get('net_cfg')!;
    const pyApp = generatePythonAppCode({ area, program: checked.program, options: {} });
    const pyPydantic = generatePythonPydanticCode({ area, program: checked.program, options: {} });
    const dir = mkdtempSync(join(tmpdir(), 'canon-rc4-t4-py-'));
    try {
      writeFileSync(join(dir, 'net_cfg_app.py'), pyApp, 'utf8');
      writeFileSync(join(dir, 'net_cfg_models.py'), pyPydantic, 'utf8');
      const hasPydantic = spawnSync('python3', ['-c', 'import pydantic'], { encoding: 'utf8' }).status === 0;
      const driver = [
        'import json, sys',
        `sys.path.insert(0, ${JSON.stringify(dir)})`,
        'import net_cfg_app as m',
        `valids = json.loads(${JSON.stringify(JSON.stringify(VALID_URLS))})`,
        `invalids = json.loads(${JSON.stringify(JSON.stringify([...INVALID_URLS, ...STRICT_IPV6_AND_PORT_INVALID_URLS]))})`,
        'for u in valids:',
        '    assert m._check_string_format(u, "https_url"), f"app rejected {u}"',
        'for u in invalids:',
        '    assert not m._check_string_format(u, "https_url"), f"app accepted {u}"',
        ...(hasPydantic
          ? [
              'import net_cfg_models as pm',
              'for u in valids: pm.EndpointConfig(endpoint=u, items=[])',
              'for u in invalids:',
              '    try:',
              '        pm.EndpointConfig(endpoint=u, items=[])',
              '        raise AssertionError(f"pydantic accepted {u}")',
              '    except Exception:',
              '        pass',
              'try:',
              `    pm.EndpointConfig(endpoint=${JSON.stringify(VALID_URLS[0])}, items=[{"endpoint": ${JSON.stringify(SECRET_BAD_URL)}}])`,
              '    raise AssertionError("expected failure")',
              'except Exception as e:',
              '    assert "super-secret-leak-token-xyz" not in str(e)',
            ]
          : []),
        'print("PY_OK")',
      ].join('\n');
      const pyRes = spawnSync('python3', ['-c', driver], { encoding: 'utf8' });
      expect(pyRes.status, `Python failed:\n${pyRes.stdout}\n${pyRes.stderr}`).toBe(0);
      expect(pyRes.stdout).toContain('PY_OK');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Rust Edition 2024 (-D warnings): https_url parity, DecodeError paths, and no secret-value leak', () => {
    const checked = checkOk([parseOk(SPEC_SRC, 'net_cfg.canon')]);
    const rsFiles = compileRustFamily(checked.program, {
      features: ['app'],
      codegen: { features: ['app'] },
    });
    const dir = mkdtempSync(join(tmpdir(), 'canon-rc4-t4-rs-'));
    try {
      for (const f of rsFiles) writeFileSync(join(dir, f.path), f.content, 'utf8');
      const rtFile = rsFiles.find(f => f.path.includes('runtime'))!.path;
      const areaFile = rsFiles.find(f => f.path.includes('net_cfg'))!.path;
      const mainRs = `#![allow(dead_code)]
#[path = ${JSON.stringify(rtFile)}]
mod _runtime;
#[path = ${JSON.stringify(areaFile)}]
mod net_cfg;
use _runtime::WireValue;

fn main() {
    let valids: &[&str] = &[${VALID_URLS.map(u => JSON.stringify(u)).join(', ')}];
    let invalids: &[&str] = &[${INVALID_URLS.map(u => JSON.stringify(u)).join(', ')}];
    for u in valids {
        assert!(net_cfg::from_wire_https_url(&WireValue::Str((*u).to_string()), "").is_ok(), "rust rejected valid url: {u}");
    }
    for u in invalids {
        let err = net_cfg::from_wire_https_url(&WireValue::Str((*u).to_string()), "").unwrap_err();
        assert!(!err.message.contains(u), "leaked rejected value");
    }
    let field_bad = WireValue::Object(vec![
        ("endpoint".to_string(), WireValue::Str(${JSON.stringify(SECRET_BAD_URL)}.to_string())),
        ("items".to_string(), WireValue::Array(vec![])),
    ]);
    let field_err = net_cfg::from_wire_endpoint_config(&field_bad, "").unwrap_err();
    assert_eq!(field_err.path, "endpoint");
    assert!(!field_err.message.contains("super-secret-leak-token-xyz"));
    let bad = WireValue::Object(vec![
        ("endpoint".to_string(), WireValue::Str(${JSON.stringify(VALID_URLS[0])}.to_string())),
        ("items".to_string(), WireValue::Array(vec![
            WireValue::Object(vec![
                ("endpoint".to_string(), WireValue::Str(${JSON.stringify(SECRET_BAD_URL)}.to_string())),
            ])
        ])),
    ]);
    let err = net_cfg::from_wire_endpoint_config(&bad, "").unwrap_err();
    assert_eq!(err.path, "items[0].endpoint");
    assert!(!err.message.contains("super-secret-leak-token-xyz"));
    println!("RS_OK");
}
`;
      const rsPath = join(dir, 'main.rs');
      const binPath = join(dir, 'main');
      writeFileSync(rsPath, mainRs, 'utf8');
      const comp = spawnSync('rustc', ['--edition', '2024', '-D', 'warnings', rsPath, '-o', binPath], { encoding: 'utf8' });
      expect(comp.status, `rustc failed:\n${comp.stderr}`).toBe(0);
      const run = spawnSync(binPath, [], { encoding: 'utf8' });
      expect(run.status, `rust bin failed:\n${run.stderr}`).toBe(0);
      expect(run.stdout).toContain('RS_OK');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
