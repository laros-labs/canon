import { resolveWireFieldName } from '../../src/core/config-codec.ts';
import {
  acceptsManifestCustomEmitter,
  checkProgram,
  emitterSupportsFeatureFlags,
  evaluatePreToolHook,
  format,
  isEmitterLockFeatureScoped,
  needsBoxedOption,
  parse,
  validateEmittedPath,
  type EmitterKind,
  type SemType,
} from '../../src/core/index.ts';
import { createMemoProbe } from './probe-helpers.ts';

export interface WireFieldSpecInput {
  readonly fieldCase: 'preserve' | 'camel';
  readonly overrideName?: string;
}

/**
 * Real implementation bound by `canon_core::resolve_wire_field` with
 * `CodecOptions` (`field_case: "camel"`, `option: "undefined"`).
 */
export function resolveWireFieldCamel(canonField: string, spec: WireFieldSpecInput): string {
  return resolveWireFieldName(canonField, {
    field_case: spec.fieldCase,
    ...(spec.overrideName !== undefined ? { fields: { [canonField]: spec.overrideName } } : {}),
  });
}

/** Live parser header check bound by `canon_core::live_supported_header`. */
export function liveSupportedHeader(keyword: string, rawMajor: string, rawMinor: string): boolean {
  const { diagnostics } = parse(`${keyword} ${rawMajor}.${rawMinor}\narea sample\n`, 'sample.canon');
  return !diagnostics.some(d => d.code === 'E103');
}

const CORE_TYPE_SAMPLES: Readonly<Record<string, SemType>> = {
  unit_t: { kind: 'unit' },
  bool_t: { kind: 'bool' },
  int_t: { kind: 'int' },
  string_t: { kind: 'string' },
  enum_t: { kind: 'enum', area: 'a', name: 'E', members: ['x'] },
  option_t: { kind: 'option', elem: { kind: 'int' } },
  result_t: { kind: 'result', ok: { kind: 'int' }, err: { kind: 'string' } },
  list_t: { kind: 'list', elem: { kind: 'int' } },
  set_t: { kind: 'set', elem: { kind: 'int' } },
  map_t: { kind: 'map', key: { kind: 'string' }, value: { kind: 'int' } },
  record_t: { kind: 'record', fields: new Map() },
  union_t: { kind: 'union', area: 'a', name: 'U', variants: new Map() },
  atom_t: { kind: 'atom', area: 'a', name: 'A', fields: new Map() },
  entity_t: { kind: 'entity', area: 'a', name: 'Ent', fields: new Map() },
};

/** Live option boxing check bound by `canon_core::live_needs_boxed_option`. */
export function liveNeedsBoxedOption(kind: string): boolean {
  const semType = CORE_TYPE_SAMPLES[kind];
  if (semType === undefined) throw new Error(`Unknown CoreTypeKind "${kind}"`);
  return needsBoxedOption(semType);
}

function mapHookCode(code?: string): string {
  if (code === undefined) return 'allow_tool';
  if (code === 'SPEC_LOCKED') return 'block_spec_locked';
  if (code === 'NO_VERIFY_BLOCKED') return 'block_no_verify';
  return 'block_invalid_input';
}

/** Live Claude Code + Antigravity PreToolUse hook check bound by `canon_core::live_pre_tool_hook`. */
export function livePreToolHook(
  tool: 'edit_tool' | 'bash_tool' | 'read_only_tool',
  unlock: 'locked' | 'unlocked' | 'malformed_decision_id',
  targetsProtected: boolean,
  hasNoVerify: boolean,
): string {
  const claudePayload =
    tool === 'edit_tool'
      ? JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: targetsProtected ? 'specs/canon_core.canon' : 'src/app.ts' } })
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
        : JSON.stringify({ tool_name: 'Read', tool_input: { file_path: targetsProtected ? 'canon.toml' : 'src/app.ts' } });

  const agyPayload =
    tool === 'edit_tool'
      ? JSON.stringify({
          hookEventName: 'PreToolUse',
          toolCall: { name: 'edit_file', args: { TargetFile: targetsProtected ? 'specs/canon_core.canon' : 'src/app.ts' } },
        })
      : tool === 'bash_tool'
        ? JSON.stringify({
            hookEventName: 'PreToolUse',
            toolCall: {
              name: 'run_command',
              args: {
                CommandLine: hasNoVerify
                  ? targetsProtected
                    ? 'echo hi > specs/canon_core.canon && git commit --no-verify -m x'
                    : 'git commit --no-verify -m x'
                  : targetsProtected
                    ? 'rm -f specs/canon_core.canon'
                    : 'git status',
              },
            },
          })
        : JSON.stringify({
            hookEventName: 'PreToolUse',
            toolCall: { name: 'read_file', args: { Path: targetsProtected ? 'canon.toml' : 'src/app.ts' } },
          });

  const hookOpts = {
    specsDir: 'specs',
    specUnlocked: unlock === 'unlocked',
    ...(unlock === 'malformed_decision_id' ? { decisionUnlock: 'bad id!' } : {}),
  };
  const claudeCode = mapHookCode(evaluatePreToolHook(claudePayload, hookOpts).code);
  const agyCode = mapHookCode(evaluatePreToolHook(agyPayload, hookOpts).code);
  if (claudeCode !== agyCode) {
    throw new Error(`Hook parity mismatch: claude=${claudeCode} vs antigravity=${agyCode}`);
  }
  return claudeCode;
}

/** Live closed-world `imports only` check bound by `canon_core::live_imports_only`. */
export function liveImportsOnly(strictMode: boolean, target: 'self_area' | 'duplicate_area' | 'known_area' | 'unknown_area'): string {
  const inputs =
    target === 'self_area'
      ? [{ file: 'app.canon', ast: parse('canon 1.0\narea app\n  imports only app\n', 'app.canon').ast! }]
      : target === 'duplicate_area'
        ? [
            { file: 'dep.canon', ast: parse('canon 1.0\narea dep\n', 'dep.canon').ast! },
            { file: 'app.canon', ast: parse('canon 1.0\narea app\n  imports only dep, dep\n', 'app.canon').ast! },
          ]
        : target === 'known_area'
          ? [
              { file: 'dep.canon', ast: parse('canon 1.0\narea dep\n', 'dep.canon').ast! },
              { file: 'app.canon', ast: parse('canon 1.0\narea app\n  imports only dep\n', 'app.canon').ast! },
            ]
          : [{ file: 'app.canon', ast: parse('canon 1.0\narea app\n  imports only missing_area\n', 'app.canon').ast! }];

  const codes = new Set(checkProgram(inputs, { strictImportsOnly: strictMode }).diagnostics.map(d => d.code));
  if (codes.has('E504')) return 'reject_self_e504';
  if (codes.has('E202')) return 'reject_dup_e202';
  if (codes.has('E201')) return 'reject_unknown_e201';
  return 'import_ok';
}

/** Live emitted path validator bound by `canon_registry::live_emitted_path_ok`. */
export function liveEmittedPathOk(path: string): boolean {
  try {
    validateEmittedPath(path);
    return true;
  } catch {
    return false;
  }
}

/** Live emitter feature support check bound by `canon_registry::live_emitter_supports_features`. */
export function liveEmitterSupportsFeatures(kind: EmitterKind): boolean {
  return emitterSupportsFeatureFlags(kind);
}

/** Live emitter lock-key scoping check bound by `canon_registry::live_emitter_is_feature_scoped_lock`. */
export function liveEmitterIsFeatureScopedLock(kind: EmitterKind, hasExplicitFeatures: boolean): boolean {
  return isEmitterLockFeatureScoped(kind, hasExplicitFeatures);
}

/** Live open `[codegen.<custom>]` acceptance check bound by `canon_registry::live_emitter_accepts_manifest_custom`. */
export function liveEmitterAcceptsManifestCustom(isBuiltin: boolean, hasRegisteredEmitter: boolean): boolean {
  return acceptsManifestCustomEmitter(isBuiltin, hasRegisteredEmitter);
}

/** Live refined integer literal check bound by `canon_core::live_check_refined_int`. */
export function liveCheckRefinedInt(sample: string): string {
  const exprBySample: Record<string, string> = {
    pos_in_bounds: 'observe(1)',
    neg_in_bounds: 'observe(-1)',
    paren_neg: 'observe((-1))',
    inner_paren_neg: 'observe(-(1))',
    neg_out_of_bounds: 'observe(-5)',
    pos_out_of_bounds: 'observe(5)',
    neg_variable: 'negate_raw(1)',
  };
  const call = exprBySample[sample];
  if (call === undefined) throw new Error(`Unknown RefinedIntSample "${sample}"`);
  const negRule =
    sample === 'neg_variable'
      ? 'rule take_sample(value: Sample) -> Int because "Identity on Sample." = value\nrule negate_raw(x: Int) -> Sample because "Checks non-literal negated Int." = -x\n'
      : '';
  const src = `canon 1.0
area refinement

type Sample = Int where self >= -4 and self <= 4

action observe(value: Sample) -> Int
  because "Returns the supplied sample."
{
  return value
}

${negRule}example "check"
  because "Exercises refined integer checking."
{
  ${sample === 'neg_variable' ? 'expect take_sample(negate_raw(1)) == -1' : `step actual = ${call}\n  expect true`}
}
`;
  const parsed = parse(src, 'refinement.canon');
  if (parsed.diagnostics.some(d => d.severity === 'error')) return 'type_mismatch_e205';
  const diags = checkProgram([{ file: 'refinement.canon', ast: parsed.ast! }]).diagnostics;
  if (diags.some(d => d.code === 'E205')) return 'type_mismatch_e205';
  if (diags.some(d => d.code === 'E402' || d.code === 'E401' || d.code === 'E407')) return 'runtime_disabled_e402';
  return 'refined_ok';
}

function evalCoreRegressionCase(c: string): boolean {
  switch (c) {
    case 'w230_mutated_field_next': {
      const warnSrc = `canon 1.0\narea sample\nstate { n: Int = 0 }\naction bump() -> Int because "Returns stale n." {\n  state.n := state.n + 1\n  return state.n\n}\n`;
      const cleanSrc = warnSrc.replace('return state.n', 'return next(state.n)');
      const wDiags = checkProgram([{ file: 'a.canon', ast: parse(warnSrc, 'a.canon').ast! }]).diagnostics;
      const cDiags = checkProgram([{ file: 'b.canon', ast: parse(cleanSrc, 'b.canon').ast! }]).diagnostics;
      return wDiags.some(d => d.code === 'W230') && !cDiags.some(d => d.code === 'W230');
    }
    case 'contextual_keywords': {
      const src = `canon 1.0
area sample
record Box {
  record: Int
  rec: Bool
  diff: String
  check: Int
  err: Int
  code: String
  reads: Int
}
enum Kind = record | rec | diff | check | err | code | reads
rule get_rec(b: Box) -> Int because "Reads contextual fields." = b.record + b.check + b.err + b.reads
grid map_kw(k: Kind) -> Int because "Maps contextual variants." {
  | k | => n |
  | record | => 1 |
  | rec | => 2 |
  | diff | => 3 |
  | check | => 4 |
  | err | => 5 |
  | Kind::code | => 6 |
  | Kind::reads | => 7 |
}
`;
      const p = parse(src, 'sample.canon');
      if (p.diagnostics.length > 0 || p.ast === null) return false;
      if (format(parse(format(p.ast), 'sample.canon').ast!) !== format(p.ast)) return false;
      return checkProgram([{ file: 'sample.canon', ast: p.ast }]).diagnostics.length === 0;
    }
    case 'statement_hole_draft_vs_strict': {
      const src = `canon 1.0
area holes
state { x: Int = 0 }
action do_gap() because "Deferred." {
  if true {
    ?("todo")
  } else {
    state.x := 1
  }
}
example "hits" because "Hits hole." {
  step do_gap()
  expect true
}
`;
      const p = parse(src, 'holes.canon');
      if (p.diagnostics.length > 0 || p.ast === null) return false;
      const draft = checkProgram([{ file: 'holes.canon', ast: p.ast }], { draft: true }).diagnostics;
      const strict = checkProgram([{ file: 'holes.canon', ast: p.ast }], { draft: false }).diagnostics;
      return draft.some(d => d.code === 'W404') && !draft.some(d => d.severity === 'error') && strict.some(d => d.severity === 'error');
    }
    case 'dead_actions_w412_vs_e405': {
      const seededSrc = `canon 1.0
area live
state { step_n: Int = 0 }
action s1() because "First." { requires state.step_n == 0; state.step_n := 1 }
action s2() because "Second." { requires state.step_n == 1; state.step_n := 2 }
example "reach s2" because "Example seeds s2." {
  step s1()
  step s2()
  expect state.step_n == 2
}
`;
      const unreachSrc = `canon 1.0
area dead
action blocked() because "Impossible guard." { requires false }
`;
      const sDiags = checkProgram([{ file: 'live.canon', ast: parse(seededSrc, 'live.canon').ast! }]).diagnostics;
      const dDiags = checkProgram([{ file: 'dead.canon', ast: parse(unreachSrc, 'dead.canon').ast! }]).diagnostics;
      return !sDiags.some(d => d.code === 'W412') && dDiags.some(d => d.code === 'E405' || d.code === 'W412');
    }
    default:
      throw new Error(`Unknown CoreRegressionCase "${c}"`);
  }
}

/** Memoized core compiler regression probe bound by `canon_core::live_core_regression_case`. */
export const liveCoreRegressionCase = createMemoProbe(evalCoreRegressionCase);
