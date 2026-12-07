import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import * as fc from 'fast-check';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { shouldRunTargetAnalysis } from '../src/cli/cmd-check.ts';
import { runGovernanceVerify } from '../src/cli/governance.ts';
import {
  DEFAULT_CANON_CONFIG,
  EmitterRegistry,
  checkProgram,
  emitProgram,
  evaluatePreToolHook,
  format,
  needsBoxedOption,
  parse,
  type CheckedFileInput,
  type SemType,
} from '../src/core/index.ts';
import { tsTargetPlugin } from '../src/targets/ts/index.ts';

const ROOT = resolve(import.meta.dirname, '..');
const TSC_JS = join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');

let oracleTmpDir = '';
let coreMod: any;
let targetsMod: any;
let cliMod: any;
let checkedDogfoodProgram: ReturnType<typeof checkProgram>['program'];

beforeAll(async () => {
  const specPaths = [
    'specs/canon_core.canon',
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

  const emitted = emitProgram(checked.program, { targets: ['ts'] });
  expect(emitted.length).toBe(1);
  expect(emitted[0]!.files.length).toBe(3);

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
  targetsMod = await import(pathToFileURL(join(oracleTmpDir, 'canon_targets.oracle.gen.ts')).href);
  cliMod = await import(pathToFileURL(join(oracleTmpDir, 'canon_cli.oracle.gen.ts')).href);
}, 25_000);

afterAll(() => {
  if (oracleTmpDir.length > 0) {
    rmSync(oracleTmpDir, { recursive: true, force: true });
  }
});

describe('Self-dogfooding Canon specs: generated TS oracles & differential parity', () => {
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
            ast: parse('canon 0.5\narea app\n  imports only missing_area\n', 'app.canon').ast!,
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
        ast: parse('canon 0.5\narea app\n  imports only app\n', 'app.canon').ast!,
      },
    ]);
    expect(coreMod.imports_only_policy(false, 'self_area')).toBe('reject_self_e504');
    expect(selfRes.diagnostics.some((d) => d.code === 'E504')).toBe(true);
  });

  test('canon_core: EmitterRegistry fast-check trace fuzzing + live parity', () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(fc.integer({ min: 0, max: 2 }), fc.option(fc.integer({ min: 0, max: 2 }), { nil: null })), {
          minLength: 1,
          maxLength: 12,
        }),
        (ops) => {
          let s = coreMod.createInitialState();
          let mem = coreMod.initLawMemory(s);
          expect(coreMod.checkInitialLaws(s, mem)).toBeNull();

          const liveReg = new EmitterRegistry();
          const idByAtom = new Map<string, string>();
          const handleByAtom = new Map<string, string>();
          const atomNames: readonly string[] = s.atoms.TargetName;

          for (const [idIdx, aliasIdx] of ops) {
            const idAtom = atomNames[idIdx]!;
            const aliasAtom = aliasIdx !== null ? atomNames[aliasIdx]! : null;
            const call =
              handleByAtom.has(idAtom) && !liveReg.has(idAtom) === false && handleByAtom.get(idAtom) !== undefined
                ? { action: 'override_emitter' as const, args: { existing: handleByAtom.get(idAtom)!, new_alias: aliasAtom } }
                : { action: 'register_emitter' as const, args: { id: idAtom, alias: aliasAtom } };

            if (!coreMod.canRunAction(s, call)) continue;
            const step = coreMod.stepAction(s, call);
            mem = coreMod.advanceLawMemory(mem, step.nextState);
            expect(coreMod.checkStepLaws(s, call, step.nextState, step.outcome, mem)).toBeNull();

            // Mirror same operation against real EmitterRegistry
            const realAliases = aliasAtom !== null ? [aliasAtom] : [];
            const realEmitter = { id: idAtom, aliases: realAliases, emitArea: () => [] };
            if (call.action === 'register_emitter') {
              if (step.outcome.result.ok) {
                liveReg.register(realEmitter);
                handleByAtom.set(idAtom, step.outcome.result.value);
                idByAtom.set(idAtom, idAtom);
              } else {
                expect(() => liveReg.register(realEmitter)).toThrow();
              }
            } else {
              if (step.outcome.result.ok) {
                liveReg.register(realEmitter, { override: true });
              } else {
                expect(() => liveReg.register(realEmitter, { override: true })).toThrow();
              }
            }
            s = step.nextState;
          }
        },
      ),
      { numRuns: 50, seed: 20261207 },
    );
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
    const aSpec = parse('canon 0.5\narea a\n  owns code "src/a/"\n', 'a.canon').ast!;
    const bSpec = parse('canon 0.5\narea b\n  owns code "src/b/"\n', 'b.canon').ast!;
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

  test('canon_cli: atomic fmt fast-check fuzzing + governance/target triggers match live CLI', () => {
    // 1. Differential checks for should_run_target_analysis & governance_entry_verdict
    const plainAst = parse('canon 0.5\narea plain\n', 'plain.canon').ast!;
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

    // 2. Fast-check fuzzing of two-phase atomic fmt state machine
    fc.assert(
      fc.property(fc.array(fc.constantFrom('valid_clean', 'valid_dirty', 'syntax_error'), { minLength: 1, maxLength: 3 }), (statuses) => {
        let s = cliMod.createInitialState();
        let mem = cliMod.initLawMemory(s);
        expect(cliMod.checkInitialLaws(s, mem)).toBeNull();

        const handles: string[] = [];
        for (const st of statuses) {
          const q = cliMod.stepAction(s, { action: 'queue_file', args: {} });
          mem = cliMod.advanceLawMemory(mem, q.nextState);
          expect(cliMod.checkStepLaws(s, { action: 'queue_file', args: {} }, q.nextState, q.outcome, mem)).toBeNull();
          const h = q.outcome.result;
          handles.push(h);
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
      }),
      { numRuns: 30, seed: 20261207 },
    );
  });
});
