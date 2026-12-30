import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  checkProgram,
  emitProgram,
  EmitterRegistry,
  parse,
  parseCanonConfig,
  resolveCustomManifestOptions,
  type CanonEmitter,
} from '../src/core/index.ts';
import { tsFamilyEmitter } from '../src/targets/ts/family.ts';

function checkExamplesProgram() {
  const src = readFileSync(resolve('examples/payments.canon'), 'utf8');
  const parsed = parse(src, 'payments.canon');
  expect(parsed.diagnostics).toEqual([]);
  expect(parsed.ast).not.toBeNull();
  const checked = checkProgram([{ file: 'payments.canon', ast: parsed.ast! }]);
  expect(checked.diagnostics).toEqual([]);
  return checked.program;
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `canon-${prefix}-`));
}

describe('Phase 4.1 Pluggable Emitter Contract', () => {
  test('emitProgram supports built-in TS alongside custom multi-file language emitters and catches collisions', () => {
    const program = checkExamplesProgram();

    const registry = new EmitterRegistry().register(tsFamilyEmitter);
    const deduped = emitProgram(program, {
      registry,
      targets: ['ts', 'typescript'],
      targetOptions: { ts: { features: ['oracle'] } },
    });
    expect(deduped).toHaveLength(1);
    expect(deduped[0]!.targetId).toBe('ts');
    expect(registry.resolveAlias('typescript')).toBe('ts');

    const areaOnlyLang: CanonEmitter = {
      id: 'py-custom',
      aliases: ['python-custom'],
      kind: 'emitter_custom',
      emitArea({ area, options }) {
        const prefix = typeof options?.modulePrefix === 'string' ? options.modulePrefix : 'gen';
        return [{ path: `py/${area.areaName}.py`, content: `# prefix=${prefix}\n# area=${area.areaName}\n` }];
      },
    };
    const progManifestLang: CanonEmitter = {
      id: 'manifest',
      kind: 'emitter_custom',
      emitArea() {
        throw new Error('emitArea must not run when emitProgram is defined');
      },
      emitProgram({ bundle }) {
        return [{ path: 'py/__manifest__.json', content: JSON.stringify({ areas: bundle.program.areaOrder.map(a => a.areaName) }) }];
      },
    };

    const outs = emitProgram(program, {
      registry,
      targets: ['ts', areaOnlyLang, progManifestLang],
      targetOptions: {
        ts: { features: ['oracle'] },
        'py-custom': { modulePrefix: 'canon_specs' },
      },
    });

    expect(outs.map(o => o.targetId)).toEqual(['ts', 'py-custom', 'manifest']);
    expect(outs[0]!.files.map(f => f.path)).toEqual(['payments.oracle.gen.ts']);
    expect(outs[1]!.files.map(f => f.path)).toEqual(['py/payments.py']);
    expect(outs[1]!.files[0]!.content).toContain('# prefix=canon_specs');
    expect(JSON.parse(outs[2]!.files[0]!.content)).toEqual({ areas: ['payments'] });

    expect(() => emitProgram(program, { registry, targets: ['unknown-target'] })).toThrow(/Unknown emitter target "unknown-target"/);

    const collider: CanonEmitter = {
      id: 'collide',
      emitArea: ({ area }) => [{ path: `${area.areaName}.oracle.gen.ts`, content: '// clash' }],
    };
    expect(() =>
      emitProgram(program, {
        registry,
        targets: ['ts', collider],
        targetOptions: { ts: { features: ['oracle'] } },
      }),
    ).toThrow(/Duplicate emitted file path "payments\.oracle\.gen\.ts"/);

    const customCfg = parseCanonConfig('[project]\nspec_version = "1.0"\n[codegen.go]\npackage = "payments"\n');
    const goEmitter: CanonEmitter<{ readonly pkg: string }> = {
      id: 'go',
      kind: 'emitter_custom',
      parseManifestOptions: raw => ({ pkg: String(raw.package ?? 'main') }),
      emitProgram: ({ bundle, options }) => [
        { path: `go/${bundle.program.areaOrder[0]!.areaName}.go`, content: `package ${options?.pkg ?? 'main'}\n` },
      ],
    };
    expect(resolveCustomManifestOptions(goEmitter, customCfg.codegen.custom, false)).toEqual({ pkg: 'payments' });
  });

  test('CLI canon codegen supports --emitter, --target, and --list-targets', () => {
    const tmpDir = makeTempDir('cli-emitter');
    try {
      const customModPath = join(tmpDir, 'custom-emitter.mjs');
      writeFileSync(
        customModPath,
        `
export const emitter = {
  id: 'go',
  aliases: ['golang'],
  description: 'Custom Go emitter plugin',
  emitArea({ area }) {
    return [{ path: \`go/\${area.areaName}.gen.go\`, content: \`package \${area.areaName}\\n\` }];
  },
};
`,
        'utf8',
      );

      const listProc = Bun.spawnSync({
        cmd: [process.execPath, 'src/cli/bin.ts', 'codegen', '--emitter', customModPath, '--list-targets'],
        cwd: process.cwd(),
      });
      expect(listProc.exitCode).toBe(0);
      const listStdout = listProc.stdout.toString();
      expect(listStdout).toContain('ts (aliases: typescript) — Unified TypeScript target family');
      expect(listStdout).toContain('go (aliases: golang)');

      // Default targets with --emitter runs TS and loaded custom emitter side-by-side
      const outBothDir = join(tmpDir, 'out-both');
      const bothProc = Bun.spawnSync({
        cmd: [
          process.execPath,
          'src/cli/bin.ts',
          'codegen',
          '--features',
          'oracle',
          '--out-dir',
          outBothDir,
          '--emitter',
          customModPath,
          'examples/payments.canon',
        ],
        cwd: process.cwd(),
      });
      expect(bothProc.exitCode).toBe(0);
      expect(existsSync(join(outBothDir, 'payments.oracle.gen.ts'))).toBe(true);
      expect(existsSync(join(outBothDir, 'go', 'payments.gen.go'))).toBe(true);
      expect(readFileSync(join(outBothDir, 'go', 'payments.gen.go'), 'utf8')).toBe('package payments\n');

      // Explicit --target=go runs only the custom target
      const outGoDir = join(tmpDir, 'out-go');
      const goOnlyProc = Bun.spawnSync({
        cmd: [
          process.execPath,
          'src/cli/bin.ts',
          'codegen',
          `--out-dir=${outGoDir}`,
          `--emitter=${customModPath}`,
          '--target',
          'golang',
          'examples/payments.canon',
        ],
        cwd: process.cwd(),
      });
      expect(goOnlyProc.exitCode).toBe(0);
      expect(existsSync(join(outGoDir, 'payments.oracle.gen.ts'))).toBe(false);
      expect(existsSync(join(outGoDir, 'go', 'payments.gen.go'))).toBe(true);

      // Bad target & bad emitter module return exit code 2
      const badTarget = Bun.spawnSync({
        cmd: [process.execPath, 'src/cli/bin.ts', 'codegen', '--target', 'missing', 'examples/payments.canon'],
        cwd: process.cwd(),
      });
      expect(badTarget.exitCode).toBe(2);

      const badModPath = join(tmpDir, 'bad-emitter.mjs');
      writeFileSync(badModPath, 'export const notAnEmitter = 123;\n', 'utf8');
      const badMod = Bun.spawnSync({
        cmd: [process.execPath, 'src/cli/bin.ts', 'codegen', '--emitter', badModPath, 'examples/payments.canon'],
        cwd: process.cwd(),
      });
      expect(badMod.exitCode).toBe(2);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
