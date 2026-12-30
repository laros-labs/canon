import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  buildEmitterProgramBundle,
  checkProgram,
  parse,
  parseCanonConfig,
  type EmitterProgramBundle,
} from '../src/core/index.ts';
import type { EmitterProgramBundle as SdkEmitterProgramBundle } from '../src/core/emitter-sdk.ts';
import { emitJsFromProgram } from '../src/targets/ts/js-emit-helper.ts';

const ROOT = resolve(import.meta.dirname, '..');

function checkInline(src: string, file = 'specs/t4_sample.canon') {
  const parsed = parse(src, file);
  expect(parsed.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  const checked = checkProgram([{ file, ast: parsed.ast! }]);
  expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  return checked.program;
}

describe('Track T4 — RC-08 JS ESM-only suffixes & RC-09 EmitterProgramBundle public surface', () => {
  test('RC-08: parseCanonConfig rejects .cjs suffixes under [codegen.js] and accepts .js/.mjs', () => {
    const suffixKeys = [
      'file_suffix',
      'validator_file_suffix',
      'zod_codec_file_suffix',
      'store_file_suffix',
      'adapter_file_suffix',
    ] as const;

    for (const key of suffixKeys) {
      const toml = `[project]\nspec_version = "1.0"\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "js"\n\n[codegen.js]\n${key} = ".canon.cjs"\n`;
      expect(() => parseCanonConfig(toml)).toThrow();
    }

    const okToml = `[project]\nspec_version = "1.0"\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "js"\n\n[codegen.js]\nfile_suffix = ".canon.mjs"\nvalidator_file_suffix = ".zod.canon.mjs"\n`;
    const cfg = parseCanonConfig(okToml);
    expect(cfg.codegen.js?.file_suffix).toBe('.canon.mjs');
    expect(cfg.codegen.js?.validator_file_suffix).toBe('.zod.canon.mjs');
  });

  test('RC-08: direct emitJsFromProgram rejects .cjs and emits node --check clean .canon.js & .canon.mjs ESM modules', () => {
    const program = checkInline(`canon 1.0
area js_esm
pub record Item {
  id: Int
}
pub rule double_id(item: Item) -> Int
  because "Doubles id."
  = item.id * 2
`, 'specs/js_esm.canon');

    for (const key of ['file_suffix', 'validator_file_suffix', 'store_file_suffix', 'adapter_file_suffix'] as const) {
      expect(() =>
        emitJsFromProgram(program, {
          codegen: { [key]: '.canon.cjs' },
        }),
      ).toThrow(/\.js" or "\.mjs"/);
    }

    const defaultFiles = emitJsFromProgram(program);
    expect(defaultFiles.some(f => f.path.endsWith('.canon.js'))).toBe(true);
    expect(defaultFiles.some(f => f.path.endsWith('.cjs'))).toBe(false);

    const mjsFiles = emitJsFromProgram(program, {
      codegen: { file_suffix: '.canon.mjs' },
    });
    expect(mjsFiles.some(f => f.path.endsWith('.canon.mjs'))).toBe(true);
    expect(mjsFiles.some(f => f.path.endsWith('.cjs'))).toBe(false);

    const tmp = mkdtempSync(join(tmpdir(), 'canon-rc08-'));
    try {
      for (const batch of [defaultFiles, mjsFiles]) {
        for (const f of batch) {
          const outPath = join(tmp, f.path);
          mkdirSync(dirname(outPath), { recursive: true });
          writeFileSync(outPath, f.content, 'utf8');
          const res = spawnSync('node', ['--check', outPath], { encoding: 'utf8' });
          expect(res.status, `node --check failed for ${f.path}: ${res.stderr}`).toBe(0);
        }
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('RC-09: EmitterProgramBundle from emitter-sdk matches runtime bundle & docs/ARCHITECTURE.md', () => {
    const program = checkInline(`canon 1.0\narea sdk_shape\npub const X: Int because "Const." = 1\n`, 'specs/sdk_shape.canon');
    const bundle: SdkEmitterProgramBundle = buildEmitterProgramBundle(program, undefined, 'ts');

    // Type-level exact key check (compilation fails if executionPlan or unexpected keys are referenced/missing)
    type ExpectedKeys = 'program' | 'targetId' | 'ir' | 'wirePlans' | 'externPlans' | 'portPlans' | 'codec';
    type MissingFromSdk = Exclude<ExpectedKeys, keyof SdkEmitterProgramBundle>;
    type ExtraInSdk = Exclude<keyof SdkEmitterProgramBundle, ExpectedKeys>;
    const _noMissing: MissingFromSdk extends never ? true : never = true;
    const _noExtra: ExtraInSdk extends never ? true : never = true;
    const _sameAsCore: SdkEmitterProgramBundle extends EmitterProgramBundle
      ? EmitterProgramBundle extends SdkEmitterProgramBundle
        ? true
        : never
      : never = true;
    expect(_noMissing && _noExtra && _sameAsCore).toBe(true);

    expect(Object.keys(bundle).sort()).toEqual(['externPlans', 'ir', 'portPlans', 'program', 'targetId', 'wirePlans']);
    expect('executionPlan' in bundle).toBe(false);

    const archDoc = readFileSync(join(ROOT, 'docs/ARCHITECTURE.md'), 'utf8');
    expect(archDoc).not.toContain('executionPlan');
    expect(archDoc).toContain('`EmitterProgramBundle` (`program`, `targetId`, `ir`, `wirePlans`, `externPlans`, `portPlans`, `codec`)');
  });
});
