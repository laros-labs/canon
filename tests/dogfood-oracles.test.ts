import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import * as fc from 'fast-check';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { shouldRunTargetAnalysis } from '../src/cli/cmd-check.ts';
import { runGovernanceVerify } from '../src/cli/governance.ts';
import {
  DEFAULT_CANON_CONFIG,
  EmitterRegistry,
  checkProgram,
  diffPrograms,
  emitProgram,
  evaluatePreToolHook,
  format,
  needsBoxedOption,
  ownedPathSpecificity,
  parse,
  validateEmittedPath,
  type CheckedFileInput,
  type SemType,
} from '../src/core/index.ts';
import { tsOracleEmitter, tsTargetPlugin } from '../src/targets/ts/index.ts';
import { resolveEffectiveSeed } from '../src/targets/ts/runner-utils.ts';

const ROOT = resolve(import.meta.dirname, '..');
const TSC_JS = join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');

let oracleTmpDir = '';
let coreMod: any;
let taskMod: any;
let targetsMod: any;
let cliMod: any;
let checkedDogfoodProgram: ReturnType<typeof checkProgram>['program'];

beforeAll(async () => {
  const specPaths = [
    'specs/canon_core.canon',
    'specs/canon_task.canon',
    'specs/canon_targets.canon',
    'specs/canon_cli.canon',
  ];
  const inputs: CheckedFileInput[] = specPaths.map((relPath) => {
    const src = readFileSync(join(ROOT, relPath), 'utf8');
    const parsed = parse(src, relPath);
    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.ast).not.toBeNull();
    expect(format(parsed.ast!)).toBe(src);
    return { file: relPath, ast: parsed.ast! };
  });

  const checked = checkProgram(inputs, { draft: false, strictImportsOnly: true });
  expect(checked.diagnostics).toEqual([]);
  checkedDogfoodProgram = checked.program;

  const emitted = emitProgram(checked.program, {
    registry: new EmitterRegistry().register(tsOracleEmitter),
    targets: ['ts'],
  });
  expect(emitted.length).toBe(1);
  expect(emitted[0]!.files.length).toBe(4);

  oracleTmpDir = mkdtempSync(join(tmpdir(), 'canon-dogfood-oracles-'));
  symlinkSync(join(ROOT, 'node_modules'), join(oracleTmpDir, 'node_modules'), 'dir');

  const outPaths: string[] = [];
  for (const f of emitted[0]!.files) {
    const outPath = join(oracleTmpDir, f.path);
    writeFileSync(outPath, f.content, 'utf8');
    outPaths.push(outPath);
  }

  const tsc = Bun.spawnSync({
    cmd: [
      process.execPath,
      TSC_JS,
      '--noEmit',
      '--strict',
      '--noUncheckedIndexedAccess',
      '--erasableSyntaxOnly',
      '--verbatimModuleSyntax',
      '--noUnusedLocals',
      '--noPropertyAccessFromIndexSignature',
      '--target',
      'ES2023',
      '--module',
      'preserve',
      '--moduleResolution',
      'bundler',
      ...outPaths,
    ],
    cwd: ROOT,
  });
  if (tsc.exitCode !== 0) {
    throw new Error(`Strict tsc failed on dogfood oracles:\n${tsc.stderr.toString()}\n${tsc.stdout.toString()}`);
  }

  coreMod = await import(pathToFileURL(join(oracleTmpDir, 'canon_core.oracle.gen.ts')).href);
  taskMod = await import(pathToFileURL(join(oracleTmpDir, 'canon_task.oracle.gen.ts')).href);
  targetsMod = await import(pathToFileURL(join(oracleTmpDir, 'canon_targets.oracle.gen.ts')).href);
  cliMod = await import(pathToFileURL(join(oracleTmpDir, 'canon_cli.oracle.gen.ts')).href);
}, 25_000);

afterAll(() => {
  if (oracleTmpDir.length > 0) {
    rmSync(oracleTmpDir, { recursive: true, force: true });
  }
});

describe('Self-dogfooding Canon specs: generated TS oracles & differential parity', () => {
  test('canon_core: source headers, finite diagnostics, and emitted paths agree with the compiler', () => {
    for (const [keyword, rawMajor, rawMinor] of [['canon', '0', '8'], ['canon', '0', '6'], ['canon', '0', '08'], ['spec', '0', '8']] as const) {
      const { diagnostics } = parse(`${keyword} ${rawMajor}.${rawMinor}\narea sample\n`, 'sample.canon');
      expect(coreMod.supported_header(keyword, rawMajor, rawMinor)).toBe(!diagnostics.some((d) => d.code === 'E103'));
    }

    const invalid = parse(`canon 0.8
area sample
enum Flag = on_flag | off_flag partition Groups { First = on_flag, Second = on_flag }
grid pick_flag(flag: Bool) -> Bool because "This fixture leaves one input uncovered." {
  | flag | => result |
  | true | => true |
}
`, 'sample.canon');
    expect(invalid.diagnostics).toEqual([]);
    const expected = [
      ...coreMod.partition_errors(['on_flag', 'off_flag'], [['on_flag'], ['on_flag']]),
      ...coreMod.decision_slot_errors(false, 0n, false),
    ].map((entry: string) => entry.slice(-4).toUpperCase()).sort();
    const actual: string[] = checkProgram([invalid.ast!]).diagnostics.map((d) => d.code).sort();
    expect(actual).toEqual(expected);

    expect(coreMod.canonical_strings('\u{10000}', '\uE000')).toEqual(['\uE000', '\u{10000}']);
    for (const path of ['gen/core.ts', 'gen/../core.ts', '/core.ts', 'gen//core.ts', 'gen\\core.ts', 'C:/core.ts', '']) {
      const accepted = coreMod.emitted_path_ok(path, path.split('/'), /^[A-Za-z]:/.test(path));
      if (accepted) expect(() => validateEmittedPath(path)).not.toThrow();
      else expect(() => validateEmittedPath(path)).toThrow();
    }
  });

  test('canon_core: option_representation matches needsBoxedOption across all 14 SemType kinds', () => {
    const samples: ReadonlyArray<readonly [string, SemType]> = [
      ['unit_t', { kind: 'unit' }],
      ['bool_t', { kind: 'bool' }],
      ['int_t', { kind: 'int' }],
      ['string_t', { kind: 'string' }],
      ['enum_t', { kind: 'enum', area: 'a', name: 'E', members: ['x'] }],
      ['option_t', { kind: 'option', elem: { kind: 'int' } }],
      ['result_t', { kind: 'result', ok: { kind: 'int' }, err: { kind: 'string' } }],
      ['list_t', { kind: 'list', elem: { kind: 'int' } }],
      ['set_t', { kind: 'set', elem: { kind: 'int' } }],
      ['map_t', { kind: 'map', key: { kind: 'string' }, value: { kind: 'int' } }],
      ['record_t', { kind: 'record', fields: new Map() }],
      ['union_t', { kind: 'union', area: 'a', name: 'U', variants: new Map() }],
      ['atom_t', { kind: 'atom', area: 'a', name: 'A', fields: new Map() }],
      ['entity_t', { kind: 'entity', area: 'a', name: 'Ent', fields: new Map() }],
    ];
    for (const [specKind, semType] of samples) {
      const oracleRepr = coreMod.option_representation(specKind);
      expect(oracleRepr === 'boxed_option').toBe(needsBoxedOption(semType));
    }
  });

  test('canon_core: pre_tool_hook_policy matches live evaluatePreToolHook across all cases', () => {
    const mapCodeToSpec = (code?: string) => {
      if (code === undefined) return 'allow_tool';
      if (code === 'SPEC_LOCKED') return 'block_spec_locked';
      if (code === 'NO_VERIFY_BLOCKED') return 'block_no_verify';
      return 'block_invalid_input';
    };

    for (const tool of ['edit_tool', 'bash_tool', 'read_only_tool'] as const) {
      for (const unlock of ['locked', 'unlocked', 'malformed_decision_id'] as const) {
        for (const targetsProtected of [false, true]) {
          for (const hasNoVerify of [false, true]) {
            const payload =
              tool === 'edit_tool'
                ? JSON.stringify({
                    tool_name: 'Edit',
                    tool_input: { file_path: targetsProtected ? 'specs/canon_core.canon' : 'src/app.ts' },
                  })
                : tool === 'bash_tool'
                  ? JSON.stringify({
                      tool_name: 'Bash',
                      tool_input: {
                        command: hasNoVerify
                          ? targetsProtected
                            ? 'echo hi > specs/canon_core.canon && git commit --no-verify -m x'
                            : 'git commit --no-verify -m x'
                          : targetsProtected
                            ? 'rm -f specs/canon_core.canon'
                            : 'git status',
                      },
                    })
                  : JSON.stringify({
                      tool_name: 'Read',
                      tool_input: { file_path: targetsProtected ? 'canon.toml' : 'src/app.ts' },
                    });

            const live = evaluatePreToolHook(payload, {
              specsDir: 'specs',
              specUnlocked: unlock === 'unlocked',
              ...(unlock === 'malformed_decision_id' ? { decisionUnlock: 'bad id!' } : {}),
            });
            const oracle = coreMod.pre_tool_hook_policy(tool, unlock, targetsProtected, hasNoVerify);
            expect(oracle).toBe(mapCodeToSpec(live.allow ? undefined : live.code));
          }
        }
      }
    }
  });

  test('canon_core: imports_only_policy matches live checkProgram E504/E202/E201 behavior', () => {
    for (const strictMode of [false, true]) {
      const unknownRes = checkProgram(
        [
          {
            file: 'app.canon',
            ast: parse('canon 0.8\narea app\n  imports only missing_area\n', 'app.canon').ast!,
          },
        ],
        { strictImportsOnly: strictMode },
      );
      const unknownVerdict = coreMod.imports_only_policy(strictMode, 'unknown_area');
      expect(unknownRes.diagnostics.some((d) => d.code === 'E201')).toBe(
        unknownVerdict === 'reject_unknown_e201',
      );
    }

    const selfRes = checkProgram([
      {
        file: 'app.canon',
        ast: parse('canon 0.8\narea app\n  imports only app\n', 'app.canon').ast!,
      },
    ]);
    expect(coreMod.imports_only_policy(false, 'self_area')).toBe('reject_self_e504');
    expect(selfRes.diagnostics.some((d) => d.code === 'E504')).toBe(true);
  });

  test('canon_core: EmitterRegistry fast-check trace fuzzing + live parity', () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(fc.integer({ min: 0, max: 2 }), fc.array(fc.integer({ min: 0, max: 2 }), { maxLength: 4 }), fc.boolean()), {
          minLength: 1,
          maxLength: 12,
        }),
        (ops) => {
          let s = coreMod.createInitialState();
          let mem = coreMod.initLawMemory(s);
          expect(coreMod.checkInitialLaws(s, mem)).toBeNull();

          const liveReg = new EmitterRegistry();
          const handleByAtom = new Map<string, string>();
          const atomNames: readonly string[] = s.atoms.TargetName;

          for (const [idIdx, aliasIndices, override] of ops) {
            const idAtom = atomNames[idIdx]!;
            const aliases = aliasIndices.map((index) => atomNames[index]!);
            const handle = handleByAtom.get(idAtom);
            const call = override && handle !== undefined
              ? { action: 'override_emitter' as const, args: { existing: handle, aliases: [...new Set(aliases)] } }
              : { action: 'register_emitter' as const, args: { id: idAtom, aliases: [...new Set(aliases)] } };

            expect(coreMod.canRunAction(s, call)).toBe(true);
            const step = coreMod.stepAction(s, call);
            mem = coreMod.advanceLawMemory(mem, step.nextState);
            expect(coreMod.checkStepLaws(s, call, step.nextState, step.outcome, mem)).toBeNull();

            const register = () => liveReg.register({ id: idAtom, aliases, emitArea: () => [] }, { override });
            if (step.outcome.result.ok) {
              register();
              if (call.action === 'register_emitter') handleByAtom.set(idAtom, step.outcome.result.value);
            } else {
              expect(register).toThrow();
            }
            s = step.nextState;
            const modelByName = new Map<string, string>();
            const entries: Iterable<{ target_id: string; aliases: readonly string[] }> = s.entities.RegisteredEmitter.values();
            for (const { target_id, aliases } of entries) {
              modelByName.set(target_id, target_id);
              for (const alias of aliases) modelByName.set(alias, target_id);
            }
            for (const name of atomNames) expect(liveReg.get(name)?.id).toBe(modelByName.get(name));
          }
        },
      ),
      { numRuns: 50, seed: 20261207 },
    );
  });

  test('canon_cli: semantic diff reports shared flips and new wildcard absorptions', () => {
    const program = (extraVariant: boolean, primaryOutcome: boolean) => {
      const fallbacks = extraVariant ? ['secondary', 'added_route'] : ['secondary'];
      const parsed = parse(`canon 0.8
area sample
enum Route = primary | ${fallbacks.join(' | ')}
grid allow(route: Route) -> Bool because "The decision covers each route explicitly." {
  | route | => result |
  | primary | => ${primaryOutcome} |
  | ${fallbacks.join(', ')} | => false |
}
grid fallback(route: Route) -> Bool because "The wildcard handles future routes." {
  | route | => result |
  | _ | => false |
}
`, 'sample.canon');
      expect(parsed.diagnostics).toEqual([]);
      const checked = checkProgram([parsed.ast!]);
      expect(checked.diagnostics).toEqual([]);
      return checked.program;
    };
    const report = diffPrograms(program(false, true), program(true, false));
    const grid = report.changed_symbols.find((symbol) => symbol.name === 'allow');
    expect(`${grid?.change}_sym`).toBe(cliMod.symbol_change('old grid', 'new grid', true));
    expect(grid?.grid_flips).toEqual([{ inputs: ['primary'], old_outcome: 'true', new_outcome: 'false' }]);
    expect(cliMod.grid_cell_flipped('true', 'false')).toBe(true);
    expect(cliMod.grid_cell_flipped(null, 'false')).toBe(false);
    expect(report.diagnostics.map((diag) => diag.code)).toEqual([cliMod.wildcard_absorbed(true, true)]);
  });

  test('canon_targets: schema binding and added code surface agree with TypeScript analysis', () => {
    const file = 'specs/sample.canon';
    const parsed = parse(`canon 0.8
area sample
  binds schema Status = "../src/sample-schema.ts"::StatusSchema
enum Status = pending | finished
`, file);
    expect(parsed.diagnostics).toEqual([]);
    const { program, diagnostics } = checkProgram([{ file, ast: parsed.ast! }]);
    expect(diagnostics).toEqual([]);
    const context = { program, config: DEFAULT_CANON_CONFIG, workspaceRoot: ROOT };
    const expected = ['pending', 'finished'];
    for (const observed of [null, expected, ['pending', 'skipped']]) {
      const files = observed === null ? [] : [{
        path: 'src/sample-schema.ts',
        content: `import { z } from 'zod'; export const StatusSchema = z.enum(${JSON.stringify(observed)});`,
      }];
      const verdict = targetsMod.schema_binding_verdict(observed !== null, observed !== null, expected, observed);
      const code = targetsMod.schema_diagnostic(verdict);
      expect(tsTargetPlugin.analyzeBoundaries!({ ...context, files }).map((diag) => diag.code)).toEqual(code === null ? [] : [code]);
    }

    const path = 'src/sample-surface.ts';
    const model = targetsMod.added_code_surface(
      { exports: ['keep', 'remove'], types: ['OldType'], tables: [] },
      { exports: ['keep', 'add'], types: ['NewType'], tables: ['items'] },
    );
    const surface = tsTargetPlugin.analyzeCodeSurface!({ ...context, baseRef: 'HEAD', changedFiles: [{
      path,
      baseContent: 'export const keep = 1; export const remove = 2; export type OldType = number;',
      headContent: 'export const keep = 2; export const add = 3; export type NewType = number; const items = pgTable("items");',
    }] });
    expect(surface.newExports).toEqual(model.exports.map((name: string) => `${path}::${name}`));
    expect(surface.newTypes).toEqual(model.types.map((name: string) => `${path}::${name}`));
    expect(surface.newTables).toEqual(model.tables.map((name: string) => `${path}::${name}`));
  });

  test('canon_targets: boundary and hygiene grids match tsTargetPlugin behavior', () => {
    expect(targetsMod.import_boundary_verdict('area_import', false)).toBe('area_violation_e504');
    expect(targetsMod.import_boundary_verdict('sibling_import', false)).toBe('sibling_violation_e511');
    expect(targetsMod.import_boundary_verdict('restricted_pkg_import', false)).toBe('restricted_pkg_e512');
    expect(targetsMod.import_boundary_verdict('restricted_pkg_import', true)).toBe('boundary_ok');
    expect(targetsMod.banned_call_policy(true, true, true)).toBe('boundary_ok');
    expect(targetsMod.banned_call_policy(true, true, false)).toBe('banned_call_e513');
    expect(targetsMod.hygiene_line_budget('generated_file', true, true)).toBe('hygiene_ok');
    expect(targetsMod.hygiene_line_budget('source_file', true, true)).toBe('file_too_long_w514');

    // Differential check against real tsTargetPlugin
    const aSpec = parse('canon 0.8\narea a\n  owns code "src/a/"\n', 'a.canon').ast!;
    const bSpec = parse('canon 0.8\narea b\n  owns code "src/b/"\n', 'b.canon').ast!;
    const prog = checkProgram([
      { file: 'a.canon', ast: aSpec },
      { file: 'b.canon', ast: bSpec },
    ]).program;

    const cfg = {
      ...DEFAULT_CANON_CONFIG,
      boundaries: {
        siblings_isolated: ['src/packs/'],
        only_in: [{ packages: ['secret-pkg'], folders: ['src/a/'] }],
        banned_calls: [{ folders: ['src/a/'], patterns: ['Date.now'] }],
      },
      hygiene: {
        max_code_lines: 3,
        max_test_lines: 3,
        test_patterns: ['tests/**'],
        scan_secrets: false,
      },
    };
    const bDiags = tsTargetPlugin.analyzeBoundaries!({
      program: prog,
      config: cfg,
      workspaceRoot: ROOT,
      files: [
        { path: 'src/a/shadow.ts', content: 'export function f(Date: { now(): number }) { return Date.now(); }\n' },
        { path: 'src/b/bad.ts', content: "import '../a/shadow';\nimport 'secret-pkg';\n" },
        { path: 'src/packs/p1/x.ts', content: "import '../p2/y';\n" },
        { path: 'src/packs/p2/y.ts', content: 'export const y = 1;\n' },
      ],
    });
    expect(bDiags.map((d) => d.code).sort()).toEqual(['E504', 'E511', 'E512']);

    const hDiags = tsTargetPlugin.analyzeHygiene!({
      program: prog,
      config: cfg,
      workspaceRoot: ROOT,
      files: [{ path: 'src/a/long.ts', content: '1\n2\n3\n4\n' }],
    });
    expect(hDiags.map((d) => d.code)).toEqual(['W514']);
    expect(targetsMod.hygiene_severity('file_too_long_w514')).toBe('warning');
  });

  test('canon_cli: fmt validation, writes, and governance/target triggers match live CLI', () => {
    // 1. Differential checks for should_run_target_analysis & governance_entry_verdict
    const plainAst = parse('canon 0.8\narea plain\n', 'plain.canon').ast!;
    const plainProg = checkProgram([{ file: 'plain.canon', ast: plainAst }]).program;
    expect(cliMod.should_run_target_analysis(false, false)).toBe(shouldRunTargetAnalysis(false, plainProg));
    expect(cliMod.should_run_target_analysis(true, false)).toBe(shouldRunTargetAnalysis(true, plainProg));
    expect(cliMod.should_run_target_analysis(false, true)).toBe(
      shouldRunTargetAnalysis(false, checkedDogfoodProgram),
    );

    const govRes = runGovernanceVerify(
      `node -e "process.stdout.write(JSON.stringify({ok:true,diagnostics:[{symbol:'s1',status:'superseded',message:'old'},{symbol:'s2',status:'rejected',message:'no'}]}))"`,
      { cited_decisions: [] },
      ROOT,
    );
    expect(cliMod.governance_entry_verdict('superseded')).toBe('warn_superseded_w702');
    expect(cliMod.governance_entry_verdict('rejected')).toBe('error_unapproved_e701');
    expect(govRes.diagnostics.map((d) => d.code)).toEqual(['W702', 'E701']);
    expect(cliMod.hygiene_blocks_check('file_too_long_w514')).toBe(false);

    // 2. Compare the model's formatting batches with real CLI writes.
    const fmtDir = join(oracleTmpDir, 'fmt-workspace');
    mkdirSync(fmtDir);
    fc.assert(
      fc.property(fc.array(fc.constantFrom('valid_clean', 'valid_dirty', 'syntax_error'), { minLength: 1, maxLength: 3 }), (statuses) => {
        let s = cliMod.createInitialState();
        let mem = cliMod.initLawMemory(s);
        expect(cliMod.checkInitialLaws(s, mem)).toBeNull();

        for (const st of statuses) {
          const q = cliMod.stepAction(s, { action: 'queue_file', args: {} });
          mem = cliMod.advanceLawMemory(mem, q.nextState);
          expect(cliMod.checkStepLaws(s, { action: 'queue_file', args: {} }, q.nextState, q.outcome, mem)).toBeNull();
          const h = q.outcome.result;
          s = q.nextState;

          const vCall = { action: 'validate_file' as const, args: { target: h, result: st } };
          const v = cliMod.stepAction(s, vCall);
          mem = cliMod.advanceLawMemory(mem, v.nextState);
          expect(cliMod.checkStepLaws(s, vCall, v.nextState, v.outcome, mem)).toBeNull();
          s = v.nextState;
        }

        expect(cliMod.canRunAction(s, { action: 'commit_writes', args: {} })).toBe(true);
        const c = cliMod.stepAction(s, { action: 'commit_writes', args: {} });
        mem = cliMod.advanceLawMemory(mem, c.nextState);
        expect(cliMod.checkStepLaws(s, { action: 'commit_writes', args: {} }, c.nextState, c.outcome, mem)).toBeNull();

        if (statuses.includes('syntax_error')) {
          expect(c.outcome.result).toEqual({ ok: false, value: 'invalid_file_in_batch' });
          expect(c.nextState.state.files_written).toBe(0n);
        } else {
          const expectedDirty = BigInt(statuses.filter((x) => x === 'valid_dirty').length);
          expect(c.outcome.result).toEqual({ ok: true, value: expectedDirty });
          expect(c.nextState.state.files_written).toBe(expectedDirty);
        }

        const files = statuses.map((status, index) => {
          const area = `sample_${index}`;
          const filename = `${area}.canon`;
          const formatted = `canon 0.8\n\narea ${area}\n`;
          const original = status === 'valid_clean'
            ? formatted
            : `canon 0.8\narea ${area}\n${status === 'syntax_error' ? 'rule' : ''}\n`;
          writeFileSync(join(fmtDir, filename), original);
          return { filename, formatted, original };
        });
        const cli = join(ROOT, 'src/cli/bin.ts');
        const names = files.map((file) => file.filename);
        const exitNames = ['exit_ok', 'exit_spec_failure', 'exit_usage_or_block'];
        const wouldChange = statuses.includes('valid_dirty');
        const checked = Bun.spawnSync({
          cmd: [process.execPath, cli, 'fmt', '--check', ...names],
          cwd: fmtDir,
        });
        expect(exitNames[checked.exitCode]).toBe(cliMod.fmt_exit_code(c.outcome.result.ok, true, wouldChange, false));
        for (const file of files) expect(readFileSync(join(fmtDir, file.filename), 'utf8')).toBe(file.original);

        const live = Bun.spawnSync({
          cmd: [process.execPath, cli, 'fmt', ...names],
          cwd: fmtDir,
        });
        expect(exitNames[live.exitCode]).toBe(cliMod.fmt_exit_code(c.outcome.result.ok, false, wouldChange, true));
        const writes = live.stdout.toString().split('\n').filter((line) => line.startsWith('formatted '));
        expect(BigInt(writes.length)).toBe(c.nextState.state.files_written);
        for (const file of files) {
          expect(readFileSync(join(fmtDir, file.filename), 'utf8')).toBe(
            c.outcome.result.ok ? file.formatted : file.original,
          );
        }
      }),
      { numRuns: 30, seed: 20261207 },
    );
  });

  test('canon test dogfoods repo specs, twin adapters, concurrency, and witnesses cleanly', () => {
    const res = Bun.spawnSync({
      cmd: [
        process.execPath,
        join(ROOT, 'src/cli/bin.ts'),
        'test',
        '--concurrency',
        '--replay-witnesses',
        'tests/witnesses',
        '--json',
      ],
      cwd: ROOT,
    });
    expect(res.exitCode).toBe(0);
    expect(JSON.parse(res.stdout.toString())).toEqual([]);
  });

  test('cross-area v0.8 dogfood parity: W414/W411/W412, owns specificity, map_of Alloy subset, fc_seed, clone promotion, and task verify exit codes', () => {
    // 1. owns_specificity_score matches live ownedPathSpecificity on exact file, glob, and prefix
    expect(coreMod.owns_specificity_score(BigInt('src/core/commands/file_.ts'.length), 'exact_file_pat')).toBe(
      BigInt(ownedPathSpecificity('src/core/commands/file_.ts')),
    );
    expect(coreMod.owns_specificity_score(BigInt('src/core/commands/file_.ts'.length), 'glob_pat')).toBe(
      BigInt(ownedPathSpecificity('src/core/commands/file_*.ts')),
    );
    expect(coreMod.owns_specificity_score(BigInt('src/core/commands/file_ts/'.length), 'dir_prefix_pat')).toBe(
      BigInt(ownedPathSpecificity('src/core/commands/file_ts/')),
    );
    expect(targetsMod.prefers_first_owner(26n, 'exact_file_pat', 26n, 'glob_pat')).toBe(true);

    // 2. W414 statement ?("...") holes under --draft vs E305/E401 blocking in strict mode
    const gapSrc = `canon 0.8

area draft_gap

state {
  active: Bool = true
}

action do_gap()
  because "Deferred body."
{
  ?("deferred body")
}

example "hits gap"
  because "Hits statement hole."
{
  step do_gap()
  expect not state.active
}
`;
    const gapParsed = parse(gapSrc, 'specs/draft_gap.canon');
    expect(gapParsed.diagnostics).toEqual([]);
    const draftDiags = checkProgram([{ file: 'specs/draft_gap.canon', ast: gapParsed.ast! }], { draft: true }).diagnostics;
    const strictDiags = checkProgram([{ file: 'specs/draft_gap.canon', ast: gapParsed.ast! }], { draft: false }).diagnostics;
    expect(draftDiags.find((d) => d.code === 'W414')?.severity).toBe('warning');
    expect(draftDiags.some((d) => d.severity === 'error')).toBe(false);
    expect(strictDiags.some((d) => d.severity === 'error')).toBe(true);
    expect(cliMod.example_step_blocks_cli(coreMod.example_abort_verdict('unresolved_hole_abort', true, false))).toBe(false);
    expect(cliMod.example_step_blocks_cli(coreMod.example_abort_verdict('unresolved_hole_abort', false, false))).toBe(true);
    expect(coreMod.action_liveness_verdict(true, false)).toBe('action_live');

    // 3. canon_task map_of Alloy subset
    expect(taskMod.map_comp_alloy_encodable('set_backed_domain', true)).toBe(true);
    expect(taskMod.map_comp_alloy_encodable('open_type_domain', true)).toBe(false);

    // 4. effective_fc_seed & cli_test_seed match live resolveEffectiveSeed across all precedence levels
    for (const [cliSeed, adapterSeed, globalSeed] of [
      [999, 77, 55],
      [undefined, 77, 55],
      [undefined, undefined, 55],
      [undefined, undefined, undefined],
    ] as const) {
      const expected = BigInt(resolveEffectiveSeed(cliSeed, adapterSeed, globalSeed));
      const cArg = cliSeed === undefined ? null : BigInt(cliSeed);
      const aArg = adapterSeed === undefined ? null : BigInt(adapterSeed);
      const gArg = globalSeed === undefined ? null : BigInt(globalSeed);
      expect(targetsMod.effective_fc_seed(cArg, aArg, gArg)).toBe(expected);
      expect(cliMod.cli_test_seed(cArg, aArg, gArg)).toBe(expected);
    }

    // 5. Cross-area clone promotion (canon_task -> canon_targets) & binds fn skipping
    expect(targetsMod.clone_finding_severity(true, false, false)).toBe('warning');
    expect(targetsMod.clone_finding_severity(true, false, true)).toBe('error');
    expect(targetsMod.clone_finding_severity(true, true, true)).toBeNull();
    expect(targetsMod.test_binds_law_policy(true, true)).toBe('skip_failed_bind_e501');

    // 6. Cross-area canon task verify exit codes (canon_task + canon_core -> canon_cli)
    expect(cliMod.task_verify_exit_code(true, 'valid_contract', 'repro_verified', 'warnings_only', true)).toBe('exit_ok');
    expect(cliMod.task_verify_exit_code(true, 'invalid_e703', 'repro_verified', 'clean', true)).toBe('exit_spec_failure');
    expect(cliMod.task_verify_exit_code(true, 'valid_contract', 'base_passes_e707', 'clean', true)).toBe('exit_spec_failure');
    expect(cliMod.task_verify_exit_code(true, 'valid_contract', 'head_fails_e708', 'clean', true)).toBe('exit_spec_failure');
    expect(cliMod.task_verify_exit_code(false, 'valid_contract', 'repro_verified', 'clean', true)).toBe('exit_usage_or_block');
  });
});
