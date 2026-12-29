/**
 * Pure Core classifiers for thin-adapter honesty lints:
 * - `W421`: adapter helper functions whose boolean or literal-union parameters receive the
 *   exact same constant literal across every call site (`callCount >= 2`).
 * - `W422`: adapter action hooks exceeding configurable cyclomatic complexity or branch depth.
 *
 * Pure module: zero `node:*`, `bun:*`, or `typescript` imports.
 */

import { classifyAdapterConstantParam, classifyAdapterHookComplexity } from '../canon_guardrails.rules.canon.ts';
import { effectiveCodeHygieneMode, isCodeHygieneAllowlisted, type HygieneConfig } from '../config-hygiene.ts';
import { makeDiagnostic, makeSpan, type Diagnostic } from '../diagnostics.ts';
import type { ProgramEnv } from '../env.ts';
import { collectBoundAdapterCandidatePaths } from '../hygiene-canon.ts';
import { attachCodeHygieneRatchetKey } from '../hygiene-ratchet.ts';
import { toPosixPath } from '../paths.ts';
import type { TargetAnalysisContext } from '../target.ts';
import { hasValidCanonAllowPragma } from './code-pragmas.ts';

export type AdapterHelperParamKind = 'boolean' | 'union';

export interface AdapterHelperParamDef {
  readonly index: number;
  readonly name: string;
  readonly kind: AdapterHelperParamKind;
}

export interface AdapterHelperCallSite {
  readonly helperName: string;
  readonly line: number;
  /** Map from 0-based parameter index to canonical literal string, or `null` for non-literal/dynamic arguments. */
  readonly argLiterals: Readonly<Record<number, string | null>>;
}

export interface AdapterHelperSummary {
  readonly name: string;
  readonly file: string;
  readonly line: number;
  readonly col?: number;
  readonly params: readonly AdapterHelperParamDef[];
  readonly calls: readonly AdapterHelperCallSite[];
}

export interface AdapterConstantParamFinding {
  readonly file: string;
  readonly line: number;
  readonly col?: number;
  readonly helperName: string;
  readonly paramName: string;
  readonly paramKind: AdapterHelperParamKind;
  readonly constantValue: string;
  readonly callCount: number;
}

export interface AdapterActionHookMetrics {
  readonly actionName: string;
  readonly file: string;
  readonly line: number;
  readonly col?: number;
  readonly cyclomaticComplexity: number;
  readonly branchDepth: number;
}

export interface AdapterActionComplexityFinding {
  readonly file: string;
  readonly line: number;
  readonly col?: number;
  readonly actionName: string;
  readonly cyclomaticComplexity: number;
  readonly branchDepth: number;
  readonly maxComplexity: number;
  readonly maxBranchDepth: number;
}

export const DEFAULT_MAX_ADAPTER_ACTION_COMPLEXITY = 10;
export const DEFAULT_MAX_ADAPTER_ACTION_BRANCH_DEPTH = 4;

/** Flags adapter helper boolean/union parameters that receive the exact same constant literal at every call site (`>= 2` calls). */
export function evaluateAdapterConstantParams(helpers: readonly AdapterHelperSummary[]): readonly AdapterConstantParamFinding[] {
  const findings: AdapterConstantParamFinding[] = [];
  for (const helper of helpers) {
    const callsGe2 = helper.calls.length >= 2;
    for (const param of helper.params) {
      let first: string | null = null;
      let allLiterals = callsGe2;
      let singleDistinct = true;
      for (const call of helper.calls) {
        const val = Object.hasOwn(call.argLiterals, param.index) ? call.argLiterals[param.index] : null;
        if (val === null || val === undefined) {
          allLiterals = false;
          break;
        }
        if (first === null) first = val;
        else if (first !== val) {
          singleDistinct = false;
          break;
        }
      }
      if (classifyAdapterConstantParam(callsGe2, allLiterals, singleDistinct) === 'adapter_const_param_w421' && first !== null) {
        findings.push({
          file: helper.file,
          line: helper.line,
          ...(helper.col !== undefined ? { col: helper.col } : {}),
          helperName: helper.name,
          paramName: param.name,
          paramKind: param.kind,
          constantValue: first,
          callCount: helper.calls.length,
        });
      }
    }
  }
  return findings;
}

/** Flags adapter action hooks exceeding `maxComplexity` or `maxBranchDepth`. */
export function evaluateAdapterActionComplexity(
  hooks: readonly AdapterActionHookMetrics[],
  thresholds?: { readonly maxComplexity?: number; readonly maxBranchDepth?: number },
): readonly AdapterActionComplexityFinding[] {
  const maxComplexity = thresholds?.maxComplexity ?? DEFAULT_MAX_ADAPTER_ACTION_COMPLEXITY;
  const maxBranchDepth = thresholds?.maxBranchDepth ?? DEFAULT_MAX_ADAPTER_ACTION_BRANCH_DEPTH;
  const findings: AdapterActionComplexityFinding[] = [];
  for (const hook of hooks) {
    if (
      classifyAdapterHookComplexity(hook.cyclomaticComplexity, maxComplexity, hook.branchDepth, maxBranchDepth) ===
      'adapter_hook_bloated_w422'
    ) {
      findings.push({
        file: hook.file,
        line: hook.line,
        ...(hook.col !== undefined ? { col: hook.col } : {}),
        actionName: hook.actionName,
        cyclomaticComplexity: hook.cyclomaticComplexity,
        branchDepth: hook.branchDepth,
        maxComplexity,
        maxBranchDepth,
      });
    }
  }
  return findings;
}

/** Collects all `enum` and `subset` type names declared across `program`. */
export function collectSpecEnumNames(program: ProgramEnv): Set<string> {
  const names = new Set<string>();
  for (const area of program.areaOrder) {
    for (const [name, td] of area.types.entries()) {
      if (td.semType.kind === 'enum' || td.semType.kind === 'subset') names.add(name);
    }
  }
  return names;
}

/** Shared Core emitter for `W421` and `W422` across TypeScript, Python, and Rust. */
export function emitAdapterLintDiagnostics(params: {
  readonly hygiene: HygieneConfig;
  readonly targetLabel: 'TypeScript' | 'Python' | 'Rust';
  readonly pragmaCommentPrefix: '//' | '#';
  readonly helpers: readonly AdapterHelperSummary[];
  readonly hooks: readonly AdapterActionHookMetrics[];
  readonly fileContentsByNorm: ReadonlyMap<string, string>;
  readonly diags: Diagnostic[];
}): void {
  const { hygiene, targetLabel, pragmaCommentPrefix, helpers, hooks, fileContentsByNorm, diags } = params;
  const mode421 = effectiveCodeHygieneMode(hygiene, 'chk_adapter_honesty', 'W421');
  const mode422 = effectiveCodeHygieneMode(hygiene, 'chk_adapter_honesty', 'W422');

  if (mode421 !== 'hygiene_off') {
    const severity = mode421 === 'hygiene_error' ? 'error' : 'warning';
    for (const f of evaluateAdapterConstantParams(helpers)) {
      const normPath = toPosixPath(f.file);
      const symbol = `${f.helperName}::${f.paramName}`;
      if (isCodeHygieneAllowlisted(hygiene.code_hygiene_allowlist, normPath, symbol, 'W421')) continue;
      if (isCodeHygieneAllowlisted(hygiene.code_hygiene_allowlist, normPath, f.helperName, 'W421')) continue;
      const src = fileContentsByNorm.get(normPath);
      if (src !== undefined && hasValidCanonAllowPragma(src, f.line, 'W421', f.col)) continue;
      diags.push(
        attachCodeHygieneRatchetKey(
          makeDiagnostic(
            'W421',
            f.file,
            makeSpan({ line: f.line, col: 1, offset: 0 }, { line: f.line, col: 1, offset: 0 }),
            `${targetLabel} adapter helper "${f.helperName}" parameter "${f.paramName}" (${f.paramKind}) receives constant literal ${f.constantValue} across all ${f.callCount} call sites.`,
            {
              severity,
              hint: `Vary the argument via generated action inputs to cover alternate branches, or suppress with \`${pragmaCommentPrefix} canon-allow: W421 <reason>\`.`,
            },
          ),
          `W421|${normPath}::${symbol}`,
        ),
      );
    }
  }

  if (mode422 !== 'hygiene_off') {
    const severity = mode422 === 'hygiene_error' ? 'error' : 'warning';
    const maxComplexity = hygiene.max_adapter_action_complexity ?? DEFAULT_MAX_ADAPTER_ACTION_COMPLEXITY;
    const maxBranchDepth = hygiene.max_adapter_action_branch_depth ?? DEFAULT_MAX_ADAPTER_ACTION_BRANCH_DEPTH;
    for (const f of evaluateAdapterActionComplexity(hooks, { maxComplexity, maxBranchDepth })) {
      const normPath = toPosixPath(f.file);
      if (isCodeHygieneAllowlisted(hygiene.code_hygiene_allowlist, normPath, f.actionName, 'W422')) continue;
      const src = fileContentsByNorm.get(normPath);
      if (src !== undefined && hasValidCanonAllowPragma(src, f.line, 'W422', f.col)) continue;
      diags.push(
        attachCodeHygieneRatchetKey(
          makeDiagnostic(
            'W422',
            f.file,
            makeSpan({ line: f.line, col: 1, offset: 0 }, { line: f.line, col: 1, offset: 0 }),
            `${targetLabel} adapter action hook "${f.actionName}" exceeds thin-adapter complexity ceiling (cyclomatic ${f.cyclomaticComplexity}/${f.maxComplexity}, branch depth ${f.branchDepth}/${f.maxBranchDepth}).`,
            {
              severity,
              hint: `Keep adapter hooks thin, raise [hygiene].max_adapter_action_complexity / max_adapter_action_branch_depth, or add \`${pragmaCommentPrefix} canon-allow: W422 <reason>\`.`,
            },
          ),
          `W422|${normPath}::${f.actionName}`,
        ),
      );
    }
  }
}

/**
 * Shared Core orchestrator for `W421`/`W422` across TypeScript, Python, and Rust:
 * gates on `[hygiene].adapter_honesty`, resolves bound adapter paths and spec enums once,
 * invokes the target-specific AST extractor, and emits diagnostics via `emitAdapterLintDiagnostics`.
 */
export function runTargetAdapterLints(params: {
  readonly ctx: TargetAnalysisContext;
  readonly targetOrIsPython: boolean | string;
  readonly targetLabel: 'TypeScript' | 'Python' | 'Rust';
  readonly pragmaCommentPrefix: '//' | '#';
  readonly diags: Diagnostic[];
  readonly extract: (opts: {
    readonly run421: boolean;
    readonly run422: boolean;
    readonly adapterPaths: ReadonlySet<string>;
    readonly specEnumNames: ReadonlySet<string>;
  }) => {
    readonly helpers: readonly AdapterHelperSummary[];
    readonly hooks: readonly AdapterActionHookMetrics[];
    readonly fileContentsByNorm: ReadonlyMap<string, string>;
  } | null;
}): void {
  const { ctx, targetOrIsPython, targetLabel, pragmaCommentPrefix, diags, extract } = params;
  const run421 = effectiveCodeHygieneMode(ctx.config.hygiene, 'chk_adapter_honesty', 'W421') !== 'hygiene_off';
  const run422 = effectiveCodeHygieneMode(ctx.config.hygiene, 'chk_adapter_honesty', 'W422') !== 'hygiene_off';
  if (!run421 && !run422) return;
  const adapterPaths = collectBoundAdapterCandidatePaths(ctx.program, targetOrIsPython);
  const specEnumNames = collectSpecEnumNames(ctx.program);
  const extracted = extract({ run421, run422, adapterPaths, specEnumNames });
  if (extracted === null) return;
  emitAdapterLintDiagnostics({
    hygiene: ctx.config.hygiene,
    targetLabel,
    pragmaCommentPrefix,
    helpers: extracted.helpers,
    hooks: extracted.hooks,
    fileContentsByNorm: extracted.fileContentsByNorm,
    diags,
  });
}
