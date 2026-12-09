import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  checkProgram,
  createDefaultEmitterRegistry,
  emitProgram,
  EmitterRegistry,
  isCanonEmitter,
  parse,
  validateEmittedPath,
  type CanonEmitter,
} from '../src/core/index.ts';
import { tsOracleEmitter } from '../src/targets/ts/emitter.ts';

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
  const dir = join(process.cwd(), `.tmp-${prefix}-${Math.random().toString(36).slice(2, 10)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

describe('Phase 4.1 Pluggable Emitter Contract', () => {
  test('validateEmittedPath accepts safe relative paths and rejects unsafe paths', () => {
    expect(() => validateEmittedPath('payments.oracle.gen.ts')).not.toThrow();
    expect(() => validateEmittedPath('rust/src/payments_spec.rs')).not.toThrow();

    for (const bad of [
      '',
      '/etc/passwd',
      '../escape.ts',
      'sub/../escape.ts',
      './dot.ts',
      'sub//double.ts',
      'dir\\file.ts',
      'dir/',
      'C:drive.ts',
      'bad\0path.ts',
    ]) {
      expect(() => validateEmittedPath(bad)).toThrow();
    }
  });

  test('EmitterRegistry validates, registers, resolves aliases, clones, and overrides cleanly', () => {
    expect(isCanonEmitter(tsOracleEmitter)).toBe(true);
    expect(isCanonEmitter(null)).toBe(false);
    expect(isCanonEmitter({ id: 'empty' })).toBe(false);
    expect(isCanonEmitter({ id: '', emitArea: () => [] })).toBe(false);

    const reg = createDefaultEmitterRegistry().register(tsOracleEmitter);
    expect(reg.has('ts')).toBe(true);
    expect(reg.has('typescript')).toBe(true);
    expect(reg.has('ts-oracle')).toBe(true);
    expect(reg.get('typescript')?.id).toBe('ts');

    const rust: CanonEmitter = {
      id: 'rust',
      aliases: ['rs'],
      description: 'Rust model target',
      emitArea: ({ area }) => [{ path: `${area.areaName}.rs`, content: `// ${area.areaName}` }],
    };
    reg.register(rust);
    expect(reg.get('rs')?.id).toBe('rust');

    expect(() => reg.register({ id: 'rust', emitArea: () => [] })).toThrow(/already registered/);
    expect(() => reg.register({ id: 'rust2', aliases: ['rs'], emitArea: () => [] })).toThrow(/conflicts/);

    const cloned = reg.clone();
    expect(cloned.list().map((e) => e.id)).toEqual(['ts', 'rust']);

    reg.register(
      {
        id: 'rust',
        aliases: ['rs-next'],
        emitArea: ({ area }) => [{ path: `${area.areaName}.v2.rs`, content: '// v2' }],
      },
      { override: true },
    );
    expect(reg.get('rs')).toBeUndefined();
    expect(reg.get('rs-next')?.id).toBe('rust');
    expect(cloned.get('rs')?.id).toBe('rust');

    expect(() =>
      reg.register(
        {
          id: 'ts-oracle',
          emitArea: () => [],
        },
        { override: true },
      ),
    ).toThrow(/conflicts with existing alias/);
  });

  test('emitProgram supports built-in TS alongside custom multi-file language emitters and catches collisions', () => {
    const program = checkExamplesProgram();

    const registry = new EmitterRegistry().register(tsOracleEmitter);
    const deduped = emitProgram(program, { registry, targets: ['ts', 'typescript'] });
    expect(deduped).toHaveLength(1);
    expect(deduped[0]!.targetId).toBe('ts');

    const customLang: CanonEmitter = {
      id: 'py',
      aliases: ['python'],
      emitArea({ area, options }) {
        const prefix = typeof options?.modulePrefix === 'string' ? options.modulePrefix : 'gen';
        return [
          {
            path: `py/${area.areaName}.py`,
            content: `# prefix=${prefix}\n# area=${area.areaName}\n`,
          },
        ];
      },
      emitProgram(prog) {
        return [
          {
            path: 'py/__manifest__.json',
            content: JSON.stringify({ areas: prog.areaOrder.map((a) => a.areaName) }),
          },
        ];
      },
    };

    const outs = emitProgram(program, {
      registry,
      targets: ['ts', customLang],
      targetOptions: { py: { modulePrefix: 'canon_specs' } },
    });

    expect(outs.map((o) => o.targetId)).toEqual(['ts', 'py']);
    expect(outs[0]!.files.map((f) => f.path)).toEqual(['payments.oracle.gen.ts']);
    expect(outs[1]!.files.map((f) => f.path)).toEqual(['py/payments.py', 'py/__manifest__.json']);
    expect(outs[1]!.files[0]!.content).toContain('# prefix=canon_specs');
    expect(JSON.parse(outs[1]!.files[1]!.content)).toEqual({ areas: ['payments'] });

    expect(() => emitProgram(program, { registry, targets: ['unknown-target'] })).toThrow(
      /Unknown emitter target "unknown-target"/,
    );

    const collider: CanonEmitter = {
      id: 'collide',
      emitArea: ({ area }) => [{ path: `${area.areaName}.oracle.gen.ts`, content: '// clash' }],
    };
    expect(() => emitProgram(program, { registry, targets: ['ts', collider] })).toThrow(
      /Duplicate emitted file path "payments\.oracle\.gen\.ts"/,
    );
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
      expect(listStdout).toContain('ts (aliases: typescript, ts-oracle)');
      expect(listStdout).toContain('go (aliases: golang)');

      // Default targets with --emitter runs TS and loaded custom emitter side-by-side
      const outBothDir = join(tmpDir, 'out-both');
      const bothProc = Bun.spawnSync({
        cmd: [
          process.execPath,
          'src/cli/bin.ts',
          'codegen',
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
